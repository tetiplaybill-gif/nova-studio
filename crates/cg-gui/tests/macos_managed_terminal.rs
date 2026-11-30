#![cfg(target_os = "macos")]
use cg_protocol::{
    AccountVault, AgentKind, AgentRuntimeStatus, GuardSnapshot, HookDecision, MsixIsolationMode,
    PipeRequest, PipeResponse, local_socket,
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
        .env_remove("CG_VAULT_ID")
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
            let snapshot = GuardSnapshot {
                agents: vec![AgentRuntimeStatus {
                    id: agent.into(),
                    kind: AgentKind::Cli,
                    installed: true,
                    install_paths: vec![program.to_str().unwrap().into()],
                    ..Default::default()
                }],
                ..Default::default()
            };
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

#[test]
fn dedicated_port_vault_bypasses_global_launch_gate_and_sets_vault_env() {
    let unique = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let home = std::env::temp_dir().join(format!("nova-vault-{}-{unique}", std::process::id()));
    let data = home.join("Library/Application Support/NOVA Guard/Engine");
    fs::create_dir_all(&data).unwrap();
    for d in [&data, data.parent().unwrap()] {
        fs::set_permissions(d, fs::Permissions::from_mode(0o700)).unwrap();
    }
    let program = home.join("test-codex");
    fs::write(
        &program,
        "#!/bin/sh\nprintf '%s|%s|%s|%s\\n' \"$CG_VAULT_ID\" \"$CODEX_HOME\" \"$HTTPS_PROXY\" \"$*\"\n",
    )
    .unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();

    let mut snapshot = GuardSnapshot::default();
    snapshot.config.default_codex_vault = Some("jp-work".into());
    snapshot.config.vaults = vec![AccountVault {
        id: "jp-work".into(),
        name: "JP Work".into(),
        accent_hex: "#5B69D0".into(),
        enabled: true,
        pinned_regions: vec!["JP".into()],
        pinned_ips: vec![],
        pinned_asn: None,
        dedicated_proxy_port: Some(7892),
        preferred_mihomo_group: None,
        preferred_mihomo_node: None,
        auto_align_mihomo_on_vault_launch: false,
        min_safety_score: 75,
        cooldown_after_ip_change_secs: 900,
        share_ide_extensions: true,
        msix_isolation_mode: MsixIsolationMode::default(),
    }];
    snapshot.agents = vec![AgentRuntimeStatus {
        id: "codex".into(),
        kind: AgentKind::Cli,
        installed: true,
        install_paths: vec![program.to_str().unwrap().into()],
        ..Default::default()
    }];

    let socket = local_socket::path_for(&data).unwrap();
    let listener = UnixListener::bind(&socket).unwrap();
    let snap_for_thread = snapshot.clone();
    let server = thread::spawn(move || {
        // Expect 3 requests total for default dedicated-port vault when global gate denies:
        // 1. CheckLaunchGate("codex") -> allowed: false with snapshot carrying default_codex_vault
        // 2. FastHookGate("codex", Some("jp-work")) -> allowed: true
        // 3. GetSnapshot -> snapshot (dedicated_proxy_port is Some, so no second CheckLaunchGate!)
        let mut seen = Vec::new();
        for _ in 0..3 {
            let (mut peer, _) = listener.accept().unwrap();
            let req: PipeRequest = cg_protocol::read_frame(&mut peer).unwrap();
            let reply = match &req {
                PipeRequest::CheckLaunchGate { agent_id } => {
                    assert_eq!(agent_id.as_deref(), Some("codex"));
                    seen.push("check");
                    PipeResponse::LaunchGate {
                        allowed: false,
                        reason: "global system proxy is US".into(),
                        snapshot: Some(Box::new(snap_for_thread.clone())),
                    }
                }
                PipeRequest::FastHookGate {
                    agent_id, vault_id, ..
                } => {
                    assert_eq!(agent_id, "codex");
                    assert_eq!(vault_id.as_deref(), Some("jp-work"));
                    seen.push("fast");
                    PipeResponse::FastGateVerdict {
                        allowed: true,
                        decision: HookDecision::Allow,
                        safety_score: 95,
                        reason: "ok".into(),
                        latency_path: "fast".into(),
                    }
                }
                PipeRequest::GetSnapshot => {
                    seen.push("snap");
                    PipeResponse::Snapshot {
                        snapshot: Box::new(snap_for_thread.clone()),
                    }
                }
                other => panic!("unexpected request: {other:?}"),
            };
            cg_protocol::write_frame(&mut peer, &reply).unwrap();
        }
        assert_eq!(seen, ["check", "fast", "snap"]);
    });

    let result = run(&home, "codex");
    assert!(
        result.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    let out = String::from_utf8_lossy(&result.stdout);
    let expected_codex_home = data
        .parent()
        .unwrap()
        .join("Workspaces/jp-work/Codex")
        .to_string_lossy()
        .into_owned();
    assert!(
        out.contains("jp-work|") && out.contains(&expected_codex_home),
        "unexpected stdout: {out}"
    );
    assert!(
        out.contains("|http://127.0.0.1:7892|-c cli_auth_credentials_store=\"file\" two words $(echo unexpected)"),
        "unexpected stdout: {out}"
    );
    server.join().unwrap();
    fs::remove_dir_all(home).unwrap();
}
