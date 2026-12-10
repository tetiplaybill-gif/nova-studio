//! WFP data-plane acceptance on a disposable Windows-hosted runner, using two
//! distinct binaries. Never change a customer's firewall or use a Claude account.
#![cfg(windows)]
use cg_platform::wfp_win::{WfpFirewallEngine, WfpRuntimePostureSpec};
use std::{
    io::{BufRead, BufReader, Write},
    net::{IpAddr, ToSocketAddrs},
    path::Path,
    process::{Child, ChildStdout, Command, Stdio},
    sync::mpsc::{self, Receiver},
    time::Duration,
};

struct Fixture {
    child: Child,
    lines: Receiver<String>,
}

impl Fixture {
    fn start(exe: &Path, ip: IpAddr) -> Self {
        let mut child = Command::new(exe)
            .arg(ip.to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("start test socket client");
        let out: ChildStdout = child.stdout.take().unwrap();
        let (tx, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        Self { child, lines }
    }
    fn check(&mut self, cmd: &str, expected: &str, reason: &str) {
        let input = self.child.stdin.as_mut().unwrap();
        writeln!(input, "{cmd}").unwrap();
        input.flush().unwrap();
        assert_eq!(
            self.lines
                .recv_timeout(Duration::from_secs(15))
                .expect("fixture response"),
            expected,
            "{reason}"
        );
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
#[ignore = "only on a disposable Windows runner; explicitly executed by Windows CI"]
fn existing_flow_new_connections_recovery_and_unrelated_application() {
    assert_eq!(
        std::env::var("RUNNER_ENVIRONMENT").as_deref(),
        Ok("github-hosted")
    );
    let dir = std::path::PathBuf::from(
        std::env::var_os("NOVA_TEST_FIXTURE_DIR").expect("compiled native fixture"),
    );
    let exe = dir.join("ProtectedEgressFixture.exe");
    let ip = ("api.github.com", 443)
        .to_socket_addrs()
        .unwrap()
        .find(|sa| sa.is_ipv4())
        .expect("public CI test endpoint")
        .ip();
    let mut guarded = Fixture::start(&exe, ip);
    let mut control = Fixture::start(&dir.join("ControlEgressFixture.exe"), ip);
    guarded.check("OPEN", "OK", "baseline protected socket");
    control.check("OPEN", "OK", "baseline control socket");
    let fw = WfpFirewallEngine::open().expect("real Windows filtering platform");
    let mut spec = WfpRuntimePostureSpec {
        guarded_apps: vec![("fixture".into(), vec![exe])],
        strict_tunnel_only: true,
        active_proxy_endpoint: Some((ip, 443)),
        ..Default::default()
    };
    let verified_endpoint = spec.active_proxy_endpoint;
    let ready = fw
        .sync_tunnel_only_filters(&spec)
        .expect("install scoped route");
    assert_eq!(ready.strict_app_coverage, Some(vec!["fixture".into()]));
    guarded.check("PING", "OK", "same socket on the allowed endpoint");
    for missing_endpoint in [true, false] {
        if missing_endpoint {
            spec.active_proxy_endpoint = None;
        } else {
            spec.locked_or_quarantined_apps = spec.guarded_apps.clone();
        }
        fw.sync_tunnel_only_filters(&spec).expect("commit deny");
        guarded.check(
            "PING",
            "FAILED",
            "existing socket must not transfer another response",
        );
        guarded.check("OPEN", "FAILED", "new socket must also be blocked");
        control.check(
            "PING",
            "OK",
            "existing unrelated application must stay online",
        );
        control.check("OPEN", "OK", "unrelated new connections must stay online");
        spec.active_proxy_endpoint = verified_endpoint;
        spec.locked_or_quarantined_apps.clear();
        fw.sync_tunnel_only_filters(&spec)
            .expect("commit verified recovery");
        guarded.check(
            "OPEN",
            "OK",
            "same live process can reconnect after verified recovery",
        );
    }
    fw.sync_tunnel_only_filters(&WfpRuntimePostureSpec::default())
        .expect("remove test posture");
}
