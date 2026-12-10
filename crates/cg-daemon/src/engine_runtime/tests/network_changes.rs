use super::*;
use crate::network_events::NetworkNotice;
use std::path::Path;

const ALLOWED_IP: &str = "198.51.100.18";
const DIFFERENT_IP: &str = "198.51.100.19";
type Answer = mpsc::SyncSender<&'static str>;

struct ControlledExit {
    calls: mpsc::Sender<Answer>,
    proxy: String,
}

impl ProbeRunner for ControlledExit {
    fn inspect_and_probe(
        &self,
        _: &dyn PlatformDriver,
        _: &Config,
        revision: u64,
        targets: &[Target],
        _: bool,
        _: bool,
        now: u64,
    ) -> (AccessEvidence, Vec<(String, ProbeResult)>) {
        let (tx, rx) = mpsc::sync_channel(1);
        let _ = self.calls.send(tx);
        let ip = rx.recv_timeout(Duration::from_secs(45)).ok();
        let access = AccessEvidence {
            level: AccessLevel::SystemProxy,
            proxy_addr: Some(self.proxy.clone()),
            observed_at: now,
            revision,
            ..Default::default()
        };
        let rows = targets
            .iter()
            .filter(|t| t.enabled)
            .map(|t| {
                let probe = match ip {
                    Some(ip) => ProbeResult {
                        reachable: true,
                        status: Some(200),
                        country: Some("US".into()),
                        ip: Some(ip.into()),
                        ..Default::default()
                    },
                    None => ProbeResult::failed("fixture ended"),
                };
                (t.id.clone(), probe)
            })
            .collect();
        (access, rows)
    }
}

fn wait_for(
    coord: &CoordinatorHandle,
    reason: &str,
    predicate: impl Fn(&GuardSnapshot) -> bool,
) -> GuardSnapshot {
    let start = Instant::now();
    loop {
        let s = coord.snapshot();
        if predicate(&s) {
            return s;
        }
        assert!(
            start.elapsed() < Duration::from_secs(12),
            "{reason}: generation {}, checking {}, posture {:?}, target {:?}",
            s.network_generation,
            s.checking,
            s.wfp.posture_error,
            s.targets
                .iter()
                .find(|t| t.id == "claude")
                .map(|t| (&t.state, &t.reason))
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn has_exit(s: &GuardSnapshot, ip: &str, state: TargetState) -> bool {
    !s.checking
        && s.checked_at.is_some()
        && s.targets
            .iter()
            .any(|t| t.id == "claude" && t.state == state && t.ip.as_deref() == Some(ip))
}

fn complete(
    coord: &CoordinatorHandle,
    calls: &mpsc::Receiver<Answer>,
    ip: &'static str,
    state: TargetState,
) -> GuardSnapshot {
    // A single Windows transition may deliver both route and address notices.
    // Answer only the pending round(s); wait for the *committed* result.
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let snap = coord.snapshot();
        if has_exit(&snap, ip, state) && snap.wfp.posture_error.is_empty() {
            return snap;
        }
        assert!(
            Instant::now() < deadline,
            "no committed result: generation {}, posture {:?}, targets {:?}",
            snap.network_generation,
            snap.wfp.posture_error,
            snap.targets
                .iter()
                .map(|t| (&t.id, t.state, &t.reason))
                .collect::<Vec<_>>()
        );
        if let Ok(reply) = calls.recv_timeout(Duration::from_millis(25)) {
            let _ = reply.send(ip);
        }
    }
}

fn setup(
    dir: &Path,
    driver: ControllableDriver,
    proxy: String,
) -> (CoordinatorHandle, mpsc::Receiver<Answer>) {
    let (calls, incoming) = mpsc::channel();
    let coord = boot_actor(
        dir,
        Arc::new(driver),
        Arc::new(ControlledExit { calls, proxy }),
        Arc::new(MockRecoveryExecutor::new(MockRecoveryState::default())),
    );
    let mut config = make_cfg("US");
    config.preset = PolicyPreset::StrictStaticIp;
    config.enforce_access_path = true;
    config.monitor_only = false;
    config.trip_threshold = 8;
    config.leak_shield_quic = false;
    config.guarded_agents = vec!["claude".into()];
    for t in &mut config.targets {
        if !t.is_reachability() {
            t.expect_ips = vec![ALLOWED_IP.into()];
            t.expect_regions.clear();
        }
    }
    assert!(matches!(
        coord.dispatch(PipeRequest::CompleteOnboarding { config }),
        PipeResponse::Ack { .. }
    ));
    complete(&coord, &incoming, ALLOWED_IP, TargetState::Pass);
    (coord, incoming)
}

#[test]
fn new_generation_supersedes_inflight_pass_and_requires_a_fresh_full_round() {
    let dir = tempfile::tempdir().unwrap();
    let (coord, calls) = setup(
        dir.path(),
        ControllableDriver::new(),
        "192.0.2.8:443".into(),
    );
    coord.notify_network(NetworkNotice::Topology);
    let old = calls
        .recv_timeout(Duration::from_secs(3))
        .expect("event starts probe without periodic tick");
    let first = wait_for(&coord, "hold", |s| {
        s.checked_at.is_none() && !s.wfp.posture_error.is_empty()
    });
    assert!(matches!(
        coord.fast_hook_gate("claude-code", None, None),
        PipeResponse::FastGateVerdict { allowed: false, .. }
    ));
    coord.notify_network(NetworkNotice::Topology);
    wait_for(&coord, "second change", |s| {
        s.network_generation != first.network_generation
    });
    old.send(ALLOWED_IP).unwrap();
    let current = calls
        .recv_timeout(Duration::from_secs(3))
        .expect("newest round not lost");
    assert!(coord.snapshot().checked_at.is_none());
    current.send(DIFFERENT_IP).unwrap();
    let bad = wait_for(&coord, "wrong exit in same country", |s| {
        has_exit(s, DIFFERENT_IP, TargetState::Fail)
    });
    assert!(!bad
        .targets
        .iter()
        .any(|t| t.id == "claude" && t.state == TargetState::Pass));
    coord.notify_system_suspending();
    wait_for(&coord, "suspend", |s| s.checked_at.is_none());
    assert!(
        calls.try_recv().is_err(),
        "must not authorize a sleeping machine"
    );
    coord.notify_system_resumed();
    complete(&coord, &calls, ALLOWED_IP, TargetState::Pass);
    coord.notify_network(NetworkNotice::Subscription(false));
    wait_for(&coord, "missing subscription", |s| {
        s.wfp.posture_error.contains("监听不可用")
    });
    assert!(matches!(
        coord.fast_hook_gate("claude-code", None, None),
        PipeResponse::FastGateVerdict { allowed: false, .. }
    ));
    coord.notify_network(NetworkNotice::Subscription(true));
    complete(&coord, &calls, ALLOWED_IP, TargetState::Pass);
    coord.shutdown();
}

#[test]
fn topology_notifications_do_not_override_pause_or_monitor_only() {
    let dir = tempfile::tempdir().unwrap();
    let (coord, calls) = setup(
        dir.path(),
        ControllableDriver::new(),
        "192.0.2.8:443".into(),
    );
    let barrier = || {
        let _ = coord.dispatch(PipeRequest::QueryLogs {
            since_ts: None,
            until_ts: None,
            limit: Some(1),
            query: None,
            level: None,
        });
    };
    assert!(matches!(
        coord.dispatch(PipeRequest::Pause {
            duration_secs: Some(300)
        }),
        PipeResponse::Ack { .. }
    ));
    barrier();
    coord.notify_network(NetworkNotice::Topology);
    barrier();
    let paused = coord.snapshot();
    assert!(paused.is_paused_at(now_unix_secs()));
    assert!(paused.wfp.posture_error.is_empty());
    assert!(matches!(
        coord.fast_hook_gate("claude-code", None, None),
        PipeResponse::FastGateVerdict { allowed: true, .. }
    ));
    let mut cfg = paused.config;
    cfg.monitor_only = true;
    assert!(matches!(
        coord.dispatch(PipeRequest::SaveConfig { config: cfg }),
        PipeResponse::Ack { .. }
    ));
    let _ = coord.dispatch(PipeRequest::Pause {
        duration_secs: None,
    });
    // This isolated actor has no periodic timer. Saving a config while
    // paused does not itself start a round; use the normal explicit recheck.
    let request = coord.clone();
    let check =
        std::thread::spawn(move || request.dispatch(PipeRequest::RecheckNow { target_id: None }));
    complete(&coord, &calls, ALLOWED_IP, TargetState::Pass);
    assert!(matches!(check.join().unwrap(), PipeResponse::Ack { .. }));
    let generation = coord.snapshot().network_generation;
    coord.notify_network(NetworkNotice::Subscription(false));
    coord.notify_network(NetworkNotice::Topology);
    barrier();
    assert!(coord.snapshot().config.monitor_only);
    assert!(coord.snapshot().wfp.posture_error.is_empty());
    assert_eq!(coord.snapshot().network_generation, generation);
    coord.shutdown();
}

#[cfg(windows)]
mod windows {
    use super::*;
    use ::windows::Win32::NetworkManagement::IpHelper::{
        CreateIpForwardEntry2, DeleteIpForwardEntry2, GetBestInterfaceEx, InitializeIpForwardEntry,
        MIB_IPFORWARD_ROW2,
    };
    use ::windows::Win32::Networking::WinSock::{MIB_IPPROTO_NETMGMT, SOCKADDR_INET};
    use std::net::{SocketAddr, ToSocketAddrs};

    mod socket {
        include!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../scripts/fixtures/windows_socket_client.rs"
        ));
    }

    // Modify ONLY a previously nonexistent documentation-prefix /32 route
    // on loopback, in ActiveStore on a disposable runner; never the default route.
    struct TestRoute(Option<MIB_IPFORWARD_ROW2>);
    impl TestRoute {
        fn add() -> Self {
            assert_eq!(
                std::env::var("RUNNER_ENVIRONMENT").as_deref(),
                Ok("github-hosted")
            );
            let mut row = MIB_IPFORWARD_ROW2::default();
            let local = SOCKADDR_INET::from("127.0.0.1:0".parse::<SocketAddr>().unwrap());
            unsafe {
                InitializeIpForwardEntry(&mut row);
                assert_eq!(
                    GetBestInterfaceEx(
                        (&local as *const SOCKADDR_INET).cast(),
                        &mut row.InterfaceIndex
                    ),
                    0
                );
                row.DestinationPrefix.Prefix =
                    SOCKADDR_INET::from("192.0.2.217:0".parse::<SocketAddr>().unwrap());
                row.DestinationPrefix.PrefixLength = 32;
                row.NextHop = SOCKADDR_INET::from("0.0.0.0:0".parse::<SocketAddr>().unwrap());
                row.Metric = 4271;
                row.Protocol = MIB_IPPROTO_NETMGMT;
                CreateIpForwardEntry2(&row)
                    .ok()
                    .expect("add isolated documentation route");
            }
            Self(Some(row))
        }
        fn remove(&mut self) {
            unsafe {
                DeleteIpForwardEntry2(self.0.as_ref().unwrap())
                    .ok()
                    .expect("remove only owned test route")
            };
            self.0 = None;
        }
    }
    impl Drop for TestRoute {
        fn drop(&mut self) {
            if let Some(row) = &self.0 {
                let _ = unsafe { DeleteIpForwardEntry2(row) };
            }
        }
    }

    #[test]
    #[ignore = "native IP Helper and WFP; disposable Windows CI only"]
    fn actual_route_notification_to_existing_socket_hold_and_verified_recovery() {
        assert_eq!(
            std::env::var("RUNNER_ENVIRONMENT").as_deref(),
            Ok("github-hosted")
        );
        let dir = tempfile::tempdir().unwrap();
        let fixtures = PathBuf::from(std::env::var_os("NOVA_TEST_FIXTURE_DIR").unwrap());
        let protected = fixtures.join("ProtectedEgressFixture.exe");
        let ip = ("api.github.com", 443)
            .to_socket_addrs()
            .unwrap()
            .find(|a| a.is_ipv4())
            .unwrap()
            .ip();
        let mut driver = ControllableDriver::new();
        driver.native_test_firewall = Some(cg_platform::WindowsPlatformDriver::new());
        driver
            .gui_exes
            .lock()
            .unwrap()
            .insert("claude".into(), vec![protected.clone()]);
        let (coord, calls) = setup(dir.path(), driver, format!("{ip}:443"));
        let watcher = crate::network_watch_win::NetworkWatch::start(coord.clone());
        let startup = calls
            .recv_timeout(Duration::from_secs(10))
            .expect("all three OS subscriptions registered");
        startup.send(ALLOWED_IP).unwrap();
        complete(&coord, &calls, ALLOWED_IP, TargetState::Pass);
        let mut app = socket::Fixture::start(&protected, ip, None);
        let mut control =
            socket::Fixture::start(&fixtures.join("ControlEgressFixture.exe"), ip, None);
        app.check("OPEN", "OK", "initial approved protected connection");
        control.check("OPEN", "OK", "initial unrelated connection");
        let before = Instant::now();
        let mut route = TestRoute::add();
        let pending = calls
            .recv_timeout(Duration::from_secs(10))
            .expect("Windows delivered actual route addition without any polling tick");
        let held = wait_for(&coord, "per-app hold committed", |s| {
            s.checked_at.is_none() && !s.wfp.posture_error.is_empty()
        });
        assert!(held
            .wfp
            .strict_app_coverage
            .as_ref()
            .is_some_and(|ids| ids.iter().any(|id| id == "claude")));
        let hold_ms = before.elapsed().as_millis();
        app.check("PING", "FAILED", "previously open protected TLS socket");
        app.check("OPEN", "FAILED", "new protected TLS socket");
        control.check("PING", "OK", "existing unrelated TLS socket");
        control.check("OPEN", "OK", "new unrelated TLS socket");
        pending.send(DIFFERENT_IP).unwrap();
        complete(&coord, &calls, DIFFERENT_IP, TargetState::Fail);
        app.check(
            "OPEN",
            "FAILED",
            "same-country IP outside whitelist still held",
        );
        route.remove();
        complete(&coord, &calls, ALLOWED_IP, TargetState::Pass);
        app.check(
            "OPEN",
            "OK",
            "original process reconnects after matching whitelist",
        );
        println!("NOVA_WINDOWS_CHANGE native_route=true hold_ms={hold_ms} existing=blocked new=blocked unrelated=online mismatch=held recovery=pass");
        drop(watcher);
        coord.shutdown();
    }
}
