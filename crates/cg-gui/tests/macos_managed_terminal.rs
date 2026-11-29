#![cfg(target_os = "macos")]
use cg_protocol::{
    AgentKind, AgentRuntimeStatus, GuardSnapshot, PipeRequest, PipeResponse, local_socket,
};
use std::{
    fs,
    os::unix::{fs::PermissionsExt, net::UnixListener},
    path::Path,
    process::Command,
    thread,
    time::{SystemTime, UNIX_EPOCH},
};

fn run(home: &Path, client: &str) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_nova-guard-gui"))
        .env("HOME", home)
        .args(["--mac-run", client, "two words", "$(echo unexpected)"])
        .output()
        .unwrap()
}

#[test]
fn requires_fresh_permission_and_preserves_literal_client_arguments() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let home = std::env::temp_dir().join(format!("nova-cli-{}-{unique}", std::process::id()));
    let data = home.join("Library/Application Support/NOVA Guard/Engine");
    fs::create_dir_all(&data).unwrap();
    for d in [&data, data.parent().unwrap()] {
        fs::set_permissions(d, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let program = home.join("test-client");
    fs::write(&program, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n").unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
    assert!(!run(&home, "codex").status.success());
    let socket = local_socket::path_for(&data).unwrap();
    let listener = UnixListener::bind(&socket).unwrap();
    let server = thread::spawn(move || {
        for (agent, allow) in [
            ("claude-code", false),
            ("claude-code", true),
            ("codex", true),
        ] {
            let (mut peer, _) = listener.accept().unwrap();
            let request: PipeRequest = cg_protocol::read_frame(&mut peer).unwrap();
            let target = if agent == "claude-code" {
                "claude"
            } else {
                "codex"
            };
            assert!(
                matches!(request,PipeRequest::CheckLaunchGate { agent_id:Some(id) } if id==target)
            );
            let mut snapshot = GuardSnapshot::default();
            snapshot.agents = vec![AgentRuntimeStatus {
                id: agent.into(),
                kind: AgentKind::Cli,
                installed: true,
                install_paths: vec![program.to_str().unwrap().into()],
                ..Default::default()
            }];
            let answer = PipeResponse::LaunchGate {
                allowed: allow,
                reason: "fixture verdict".into(),
                snapshot: Some(Box::new(snapshot)),
            };
            cg_protocol::write_frame(&mut peer, &answer).unwrap();
        }
    });
    let denied = run(&home, "claude-code");
    assert!(!denied.status.success() && denied.stdout.is_empty());
    assert!(String::from_utf8_lossy(&denied.stderr).contains("fixture verdict"));
    for id in ["claude-code", "codex"] {
        let result = run(&home, id);
        assert!(result.status.success(), "{:?}", result.status);
        assert_eq!(result.stdout, b"two words\n$(echo unexpected)\n");
    }
    server.join().unwrap();
    fs::remove_dir_all(home).unwrap();
}
