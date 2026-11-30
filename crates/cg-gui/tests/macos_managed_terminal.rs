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
        .env_remove(cg_protocol::mac_launch::TICKET_ENV)
        .args(["--mac-run", client, "two words", "$(echo unexpected)"])
        .output()
        .unwrap()
}

#[test]
fn claude_switch_ticket_cancels_late_launch_and_is_consumed_before_exec() {
    use cg_protocol::mac_launch::{PendingLaunch, TICKET_ENV, cancel_pending};
    use std::io::{BufRead, BufReader, Write};
    use std::process::Stdio;
    use std::time::Duration;
    let home = std::env::temp_dir().join(format!(
        "nova-switch-cli-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let data = home.join("Library/Application Support/NOVA Guard/Engine");
    fs::create_dir_all(&data).unwrap();
    for dir in [&data, data.parent().unwrap()] {
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).unwrap();
        local_socket::private_directory(dir).unwrap();
    }
    let program = home.join("test-claude");
    fs::write(&program, "#!/bin/sh\nprintf '%s|%s|%s\\n' \"$CG_VAULT_ID\" \"$CLAUDE_CONFIG_DIR\" \"${NOVA_CLAUDE_SWITCH_TICKET-unset}\"\nread finish\n").unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
    let launch = |id: &str| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_nova-guard-gui"));
        cmd.env("HOME", &home)
            .env("CG_VAULT_ID", "alpha")
            .env(TICKET_ENV, id)
            .args(["--mac-run", "claude-code"]);
        cmd
    };
    let canceled = PendingLaunch::issue(&data, "alpha", Duration::from_secs(20)).unwrap();
    cancel_pending(&data).unwrap();
    let rejected = launch(canceled.id()).output().unwrap();
    assert!(!rejected.status.success());
    assert!(String::from_utf8_lossy(&rejected.stderr).contains("取消"));
    let vault: AccountVault = serde_json::from_value(serde_json::json!({
        "id": "alpha", "name": "Alpha", "enabled": true,
        "pinned_ips": ["192.0.2.1"], "dedicated_proxy_port": 7892
    }))
    .unwrap();
    let snapshot = GuardSnapshot {
        config: cg_protocol::Config {
            vaults: vec![vault],
            ..Default::default()
        },
        agents: vec![AgentRuntimeStatus {
            id: "claude-code".into(),
            kind: AgentKind::Cli,
            installed: true,
            install_paths: vec![program.to_str().unwrap().into()],
            ..Default::default()
        }],
        ..Default::default()
    };
    let listener = UnixListener::bind(local_socket::path_for(&data).unwrap()).unwrap();
    let server = thread::spawn(move || {
        for i in 0..2 {
            let (mut peer, _) = listener.accept().unwrap();
            peer.set_read_timeout(Some(Duration::from_secs(10)))
                .unwrap();
            let req: PipeRequest = cg_protocol::read_frame(&mut peer).unwrap();
            let reply = if i == 0 {
                assert!(
                    matches!(req, PipeRequest::FastHookGate { agent_id, vault_id: Some(id), .. }
                    if agent_id == "claude-code" && id == "alpha")
                );
                PipeResponse::FastGateVerdict {
                    allowed: true,
                    decision: HookDecision::Allow,
                    safety_score: 95,
                    reason: "fixture".into(),
                    latency_path: "fast".into(),
                }
            } else {
                assert!(matches!(req, PipeRequest::GetSnapshot));
                PipeResponse::Snapshot {
                    snapshot: Box::new(snapshot.clone()),
                }
            };
            cg_protocol::write_frame(&mut peer, &reply).unwrap();
        }
    });
    let pending = PendingLaunch::issue(&data, "alpha", Duration::from_secs(20)).unwrap();
    let mut child = launch(pending.id())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    assert!(
        line.starts_with("alpha|") && line.trim_end().ends_with("|unset"),
        "{line}"
    );
    assert!(line.contains("Workspaces/alpha/Claude Code"));
    // The client is still running, but exec closed the lease FD. A later switch
    // can now proceed and its normal process scan can see this client.
    cancel_pending(&data).unwrap();
    child.stdin.take().unwrap().write_all(b"finish\n").unwrap();
    assert!(child.wait().unwrap().success());
    server.join().unwrap();
    let replay = launch(pending.id()).output().unwrap();
    assert!(!replay.status.success());
    drop(pending);
    drop(canceled);
    fs::remove_dir_all(home).unwrap();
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
