#![cfg(target_os = "macos")]
use cg_protocol::{local_socket, read_frame, PipeRequest, PipeResponse};
use std::{
    fs,
    io::Write,
    os::unix::{fs::PermissionsExt, net::UnixStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};
struct Session {
    child: Child,
    socket: PathBuf,
}
impl Session {
    fn start(data: &Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_nova-guard-macos"))
            .env("NOVA_SYSTEM_COMPONENT", "off")
            .arg("--data-dir")
            .arg(data)
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let socket = local_socket::path_for(data).unwrap();
        let start = Instant::now();
        loop {
            match UnixStream::connect(&socket) {
                Ok(_) => break,
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
                    ) => {}
                Err(e) => panic!("could not connect to test daemon: {e}"),
            }
            assert!(child.try_wait().unwrap().is_none());
            assert!(start.elapsed() < Duration::from_secs(8));
            thread::sleep(Duration::from_millis(20))
        }
        Self { child, socket }
    }
    fn call(&self, req: PipeRequest) -> PipeResponse {
        let s = UnixStream::connect(&self.socket).unwrap();
        local_socket::call(s, &req, Duration::from_secs(25)).unwrap()
    }
    fn snapshot(&self) -> cg_protocol::GuardSnapshot {
        match self.call(PipeRequest::GetSnapshot) {
            PipeResponse::Snapshot { snapshot } => *snapshot,
            r => panic!("{:?}", std::mem::discriminant(&r)),
        }
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        let status = self.child.wait().unwrap();
        if !std::thread::panicking() {
            assert!(status.success());
        }
    }
}
fn setup() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().canonicalize().unwrap().join("Engine");
    local_socket::private_directory(&data).unwrap();
    (dir, data)
}
fn legacy() -> serde_json::Value {
    serde_json::json!({"version":1,"armed":true,"locked":false,"rules":["US"],"notify":false,"profiles":[{"id":"personal","name":"个人","archived":false}]})
}

#[test]
fn claude_switch_rejects_invalid_requests_before_touching_clients() {
    use cg_protocol::VaultAppTarget::*;
    let (_dir, data) = setup();
    let session = Session::start(&data);
    let vault: cg_protocol::AccountVault = serde_json::from_value(serde_json::json!({
        "id":"switch-fixture", "name":"Isolated switch fixture", "enabled":true,
        "pinned_ips":["192.0.2.30"]
    }))
    .unwrap();
    assert!(matches!(
        session.call(PipeRequest::UpsertVault { vault }),
        PipeResponse::Ack { .. }
    ));
    for (id, app, confirmed, expected) in [
        ("missing", ClaudeCodeCli, true, "找不到"),
        ("switch-fixture", ClaudeCodeCli, false, "确认"),
        ("switch-fixture", CodexCli, true, "只能"),
        ("switch-fixture", ClaudeCodeCli, true, "守护未放行"),
        ("switch-fixture", ClaudeDesktop, true, "已停用"),
    ] {
        let result = session.call(PipeRequest::SwitchClaudeAccount {
            vault_id: id.into(),
            app,
            confirmed,
        });
        assert!(
            matches!(result, PipeResponse::Error { message, .. } if message.contains(expected))
        );
    }
    for action in [
        cg_protocol::desktop_accounts::DesktopAccountAction::Switch,
        cg_protocol::desktop_accounts::DesktopAccountAction::RegisterCurrent,
    ] {
        assert!(matches!(session.call(PipeRequest::ClaudeDesktopAccount{
            vault_id:"switch-fixture".into(),action,confirmed:false
        }),PipeResponse::Error{message,..} if message.contains("确认")));
        assert!(!data.join("DesktopAccounts").exists());
    }
    assert!(matches!(session.call(PipeRequest::LaunchVault{
        vault_id:"switch-fixture".into(),app:ClaudeDesktop,extra_args:vec![]
    }),PipeResponse::Error{message,..} if message.contains("已停用")));
    assert!(!data
        .parent()
        .unwrap()
        .join("Workspaces/switch-fixture/Claude Desktop")
        .exists());
}
#[test]
fn shared_actor_accepts_fragmented_requests_and_returns_entire_snapshot() {
    let (_dir, data) = setup();
    let session = Session::start(&data);
    let mut stream = UnixStream::connect(&session.socket).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(12)))
        .unwrap();
    let frame = cg_protocol::encode_frame(&PipeRequest::GetSnapshot).unwrap();
    stream.write_all(&frame[..2]).unwrap();
    thread::sleep(Duration::from_millis(80));
    stream.write_all(&frame[2..]).unwrap();
    let reply: PipeResponse = read_frame(&mut stream).unwrap();
    match reply {
        PipeResponse::Snapshot { snapshot } => {
            assert_eq!(snapshot.platform, "macos");
            assert!(!snapshot.network_isolation_supported);
            assert!(snapshot.config.first_run);
            assert!(serde_json::to_vec(&snapshot).unwrap().len() > 8192);
        }
        _ => panic!("snapshot expected"),
    }
    assert_eq!(
        fs::metadata(&session.socket).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert!(matches!(
        session.call(PipeRequest::TriggerPanicLockdown),
        PipeResponse::Error {
            code: cg_protocol::ErrorCode::IllegalState,
            ..
        }
    ));
    assert!(!data.join("lockdown-active").exists());
}
#[test]
fn migration_edits_and_restart_preserve_settings_and_original_workspace_files() {
    let (dir, data) = setup();
    let original = serde_json::to_vec(&legacy()).unwrap();
    fs::write(dir.path().join("state.json"), &original).unwrap();
    let s = Session::start(&data);
    let snapshot = s.snapshot();
    assert!(!snapshot.config.first_run);
    assert!(snapshot
        .config
        .targets
        .iter()
        .any(|t| t.expect_regions.iter().any(|r| r == "US")));
    assert_eq!(snapshot.config.vaults[0].name, "个人");
    let vault = serde_json::from_value(serde_json::json!({"id":"sample","name":"验收"})).unwrap();
    assert!(matches!(
        s.call(PipeRequest::UpsertVault { vault }),
        PipeResponse::Ack { .. }
    ));
    let file = dir.path().join("Workspaces/sample/example.txt");
    fs::write(&file, "local test").unwrap();
    drop(s);
    let s = Session::start(&data);
    assert!(s.snapshot().config.vaults.iter().any(|v| v.id == "sample"));
    assert!(matches!(
        s.call(PipeRequest::DeleteVault {
            vault_id: "sample".into(),
            purge_disk_data: false
        }),
        PipeResponse::Ack { .. }
    ));
    assert_eq!(fs::read_to_string(file).unwrap(), "local test");
    assert_eq!(fs::read(dir.path().join("state.json")).unwrap(), original);
    assert!(matches!(
        s.call(PipeRequest::QueryLogs {
            since_ts: None,
            until_ts: None,
            limit: Some(20),
            query: None,
            level: None
        }),
        PipeResponse::Logs { .. }
    ));
}
#[test]
fn respects_legacy_lock_and_never_claims_kernel_enforcement() {
    let (dir, data) = setup();
    let mut old = legacy();
    old["locked"] = true.into();
    fs::write(dir.path().join("state.json"), old.to_string()).unwrap();
    let s = Session::start(&data);
    assert!(matches!(
        s.call(PipeRequest::CheckLaunchGate {
            agent_id: Some("claude".into())
        }),
        PipeResponse::Error {
            code: cg_protocol::ErrorCode::IllegalState,
            ..
        }
    ));
    assert!(matches!(
        s.call(PipeRequest::SetManualLockdown { on: false }),
        PipeResponse::Ack { .. }
    ));
    assert!(!data.join("legacy-launch-hold").exists());
    assert!(matches!(
        s.call(PipeRequest::SyncLeakShield),
        PipeResponse::Error {
            code: cg_protocol::ErrorCode::Unsupported,
            ..
        }
    ));
    assert!(!s.snapshot().network_isolation_supported);
}

#[test]
fn closing_the_tray_can_leave_a_real_worker_and_stop_it_on_explicit_exit() {
    let (_dir, data) = setup();
    let mut session = Session::start(&data);
    let control =
        |op| local_socket::session_call(UnixStream::connect(&session.socket).unwrap(), op).unwrap();
    assert!(control(local_socket::SessionControl::KeepMonitoring));
    drop(session.child.stdin.take());
    thread::sleep(Duration::from_millis(150));
    assert_eq!(session.snapshot().platform, "macos");
    assert!(control(local_socket::SessionControl::Release));
}

#[test]
fn lists_real_backups_and_exports_diagnostics_and_health_card_to_private_data() {
    let (dir, data) = setup();
    let service = Session::start(&data);
    let list = || match service.call(PipeRequest::ListCleanRoomBackups) {
        PipeResponse::CleanRoomBackups { backups } => backups,
        other => panic!(
            "unexpected backup reply {:?}",
            std::mem::discriminant(&other)
        ),
    };
    assert!(list().is_empty());
    let backups = data.join("CleanRoomBackups");
    fs::create_dir(&backups).unwrap();
    let file = backups.join("acceptance.cgbak");
    fs::write(&file, b"synthetic archive").unwrap();
    for id in ["acceptance", "absent", "linked"] {
        fs::write(
            backups.join(format!("{id}.meta.json")),
            serde_json::json!({
                "backupId":id,"filePath":"/path/from/previous/computer","createdAt":50
            })
            .to_string(),
        )
        .unwrap();
    }
    std::os::unix::fs::symlink(&file, backups.join("linked.cgbak")).unwrap();
    let entries = list();
    assert_eq!(entries.len(), 1);
    assert_eq!(Path::new(&entries[0].file_path), file);
    let card = |png| match service.call(PipeRequest::BuildHealthCard { export_png: png }) {
        PipeResponse::HealthCard { card } => *card,
        _ => panic!("expected health card"),
    };
    assert!(card(false).saved_png_path.is_none());
    let png = PathBuf::from(card(true).saved_png_path.unwrap());
    assert!(png.starts_with(data.join("diagnostics")));
    assert!(fs::read(png).unwrap().starts_with(b"\x89PNG\r\n\x1a\n"));
    let reply = service.call(PipeRequest::ExportDiagnostics);
    let path = match reply {
        PipeResponse::Ack {
            receipt: Some(receipt),
            ..
        } => PathBuf::from(receipt.verified_scope),
        _ => panic!("expected real archive"),
    };
    assert!(path.starts_with(data.join("diagnostics")));
    assert!(fs::read(path).unwrap().starts_with(b"PK"));
    assert!(dir.path().is_dir());
}

#[test]
fn local_launch_hold_survives_restart_blocks_both_gates_and_unlocks() {
    let (_dir, data) = setup();
    let s = Session::start(&data);
    assert!(!s.snapshot().local_launch_hold);
    let set = |s: &Session, on| match s.call(PipeRequest::SetLocalLaunchHold { on }) {
        PipeResponse::Ack {
            snapshot: Some(snapshot),
            ..
        } => {
            assert_eq!(snapshot.local_launch_hold, on);
            assert!(!snapshot.network_isolation_supported);
        }
        _ => panic!("failed to update local launch hold"),
    };
    set(&s, true);
    set(&s, true);
    drop(s);
    let s = Session::start(&data);
    assert!(s.snapshot().local_launch_hold);
    for req in [
        PipeRequest::CheckLaunchGate {
            agent_id: Some("codex".into()),
        },
        PipeRequest::FastHookGate {
            agent_id: "codex".into(),
            vault_id: None,
            hook_event: None,
        },
    ] {
        assert!(matches!(
            s.call(req),
            PipeResponse::Error {
                code: cg_protocol::ErrorCode::IllegalState,
                ..
            }
        ));
    }
    set(&s, false);
    set(&s, false);
    assert!(!s.snapshot().local_launch_hold);
}

#[test]
fn preferences_cannot_advertise_windows_enforcement_after_a_save() {
    let (_dir, data) = setup();
    let s = Session::start(&data);
    let mut cfg = s.snapshot().config;
    assert!(!cfg.wfp_boot_guard && !cfg.wsl_bridge_enabled && !cfg.leak_shield_quic);
    cfg.wfp_boot_guard = true;
    assert!(matches!(
        s.call(PipeRequest::SaveConfig {
            config: cfg.clone()
        }),
        PipeResponse::Error {
            code: cg_protocol::ErrorCode::Unsupported,
            ..
        }
    ));
    assert!(!s.snapshot().config.wfp_boot_guard);
    cfg.wfp_boot_guard = false;
    cfg.wsl_bridge_enabled = true;
    assert!(matches!(
        s.call(PipeRequest::SaveConfig {
            config: cfg.clone()
        }),
        PipeResponse::Error {
            code: cg_protocol::ErrorCode::Unsupported,
            ..
        }
    ));
    cfg.wsl_bridge_enabled = false;
    cfg.privacy_mask_ip = !cfg.privacy_mask_ip;
    assert!(matches!(
        s.call(PipeRequest::SaveConfig {
            config: cfg.clone()
        }),
        PipeResponse::Ack { .. }
    ));
    assert_eq!(s.snapshot().config.privacy_mask_ip, cfg.privacy_mask_ip);
    assert!(s.snapshot().config.first_run);
    assert!(matches!(
        s.call(PipeRequest::CompleteOnboarding {
            config: cfg.clone()
        }),
        PipeResponse::Error {
            code: cg_protocol::ErrorCode::ValidationFailed,
            ..
        }
    ));
    for target in &mut cfg.targets {
        if target.enabled && target.anchor_kind != cg_protocol::AnchorKind::Reachability {
            target.expect_regions = vec!["US".into()];
        }
    }
    assert!(matches!(
        s.call(PipeRequest::CompleteOnboarding { config: cfg }),
        PipeResponse::Ack { .. }
    ));
    assert!(!s.snapshot().config.first_run);
}
