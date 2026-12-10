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
    fn start(exe: &Path, ip: IpAddr, local_port: Option<u16>) -> Self {
        let mut command = Command::new(exe);
        command.arg(ip.to_string());
        if let Some(port) = local_port {
            command.arg(port.to_string());
        }
        let mut child = command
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

/// A local proxy remains online while Guard holds only its protected caller.
fn check_local_proxy_hold(
    fw: &WfpFirewallEngine,
    dir: &Path,
    ready: &WfpRuntimePostureSpec,
    addr: &str,
) {
    use std::net::{TcpListener, TcpStream};
    let listener = TcpListener::bind(addr).unwrap();
    let local = listener.local_addr().unwrap();
    let (stop, done) = mpsc::channel();
    let server = std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            if done.try_recv().is_ok() {
                break;
            }
            std::thread::spawn(move || {
                let writer = stream.try_clone().unwrap();
                let mut out = std::io::BufWriter::new(writer);
                for line in BufReader::new(stream).lines().map_while(Result::ok) {
                    if line != "PING" || writeln!(out, "OK").and_then(|_| out.flush()).is_err() {
                        break;
                    }
                }
            });
        }
    });
    let mut protected = Fixture::start(
        &dir.join("ProtectedEgressFixture.exe"),
        local.ip(),
        Some(local.port()),
    );
    let mut control = Fixture::start(
        &dir.join("ControlEgressFixture.exe"),
        local.ip(),
        Some(local.port()),
    );
    protected.check("OPEN", "OK", "baseline local proxy socket");
    control.check("OPEN", "OK", "baseline unrelated local socket");
    let mut hold = ready.clone();
    hold.locked_or_quarantined_apps = hold.guarded_apps.clone();
    fw.sync_tunnel_only_filters(&hold)
        .expect("commit per-app egress hold");
    protected.check(
        "PING",
        "FAILED",
        "existing local proxy socket while exit is not verified",
    );
    protected.check(
        "OPEN",
        "FAILED",
        "new local proxy socket while exit is not verified",
    );
    control.check("PING", "OK", "existing unrelated loopback socket");
    control.check("OPEN", "OK", "new unrelated loopback socket");
    fw.sync_tunnel_only_filters(ready).expect("commit recovery");
    protected.check(
        "OPEN",
        "OK",
        "local proxy works for the same process after recovery",
    );
    stop.send(()).unwrap();
    let _wake = TcpStream::connect(local).unwrap();
    server.join().unwrap();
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
    let mut guarded = Fixture::start(&exe, ip, None);
    let mut control = Fixture::start(&dir.join("ControlEgressFixture.exe"), ip, None);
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
    for addr in ["127.0.0.1:0", "[::1]:0"] {
        check_local_proxy_hold(&fw, &dir, &spec, addr);
    }
    fw.sync_tunnel_only_filters(&WfpRuntimePostureSpec::default())
        .expect("remove test posture");
}
