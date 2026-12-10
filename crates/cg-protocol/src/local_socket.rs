//! Private macOS transport for the same framed request/response protocol as Windows.
use crate::{PipeRequest, PipeResponse, read_frame, write_frame};
use std::{
    fs,
    hash::{DefaultHasher, Hash, Hasher},
    io,
    os::unix::{
        fs::{DirBuilderExt, MetadataExt},
        net::UnixStream,
    },
    path::{Path, PathBuf},
    time::Duration,
};
unsafe extern "C" {
    fn geteuid() -> u32;
}
pub fn private_directory(path: &Path) -> io::Result<()> {
    match fs::DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e),
    }
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir() || meta.mode() & 0o077 != 0 || meta.uid() != unsafe { geteuid() } {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "NOVA 控制目录权限异常",
        ));
    }
    Ok(())
}
pub fn path_for(data: &Path) -> io::Result<PathBuf> {
    let direct = data.join("control.sock");
    if direct.as_os_str().as_encoded_bytes().len() < 100 {
        return Ok(direct);
    }
    let mut hash = DefaultHasher::new();
    data.hash(&mut hash);
    let dir = std::env::temp_dir().join(format!("nova-{:016x}", hash.finish()));
    private_directory(&dir)?;
    Ok(dir.join("s"))
}
// Host lifecycle is local to a user session. The Windows wire API stays unchanged.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(tag = "mac_session", rename_all = "snake_case")]
pub enum SessionControl {
    KeepMonitoring,
    Release,
}
#[derive(serde::Deserialize)]
#[serde(untagged)]
pub enum UserRequest {
    Guard(Box<PipeRequest>),
    Session(SessionControl),
}
pub fn session_call(mut stream: UnixStream, op: SessionControl) -> io::Result<bool> {
    let deadline = Some(Duration::from_secs(2));
    stream.set_read_timeout(deadline)?;
    stream.set_write_timeout(deadline)?;
    write_frame(&mut stream, &op).map_err(io::Error::other)?;
    read_frame(&mut stream).map_err(io::Error::other)
}
pub fn call(
    mut stream: UnixStream,
    req: &PipeRequest,
    timeout: Duration,
) -> io::Result<PipeResponse> {
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    write_frame(&mut stream, req).map_err(io::Error::other)?;
    read_frame(&mut stream).map_err(io::Error::other)
}

/// Keep the console and service on the same operation contract. New requests
/// must be classified here before a Mac build can pass.
pub fn unavailable_reason(request: &PipeRequest) -> Option<&'static str> {
    use PipeRequest::*;
    let why = match request {
        SetManualLockdown { .. } | TriggerPanicLockdown => "当前没有需要解除的封锁。",
        SyncLeakShield if crate::mac_system::isolated() => crate::mac_system::ISOLATION_NOTICE,
        SyncLeakShield => {
            "需要 NOVA 系统组件。请在「防泄露」页点「安装系统组件」，输入一次管理员密码。"
        }
        ClearWfpBlockedEvents => "WFP 拦截日志由 Windows 内核生成；此 Mac 没有 WFP 日志可清除。",
        ConfigureCliHooks { .. } => "终端保护由 NOVA Guard 的 Mac 服务处理。",
        SyncWslBridge => "WSL 联动需要 Windows Subsystem for Linux，macOS 没有该子系统。",
        GenerateVaultShortcuts { .. } => "Mac 使用「创建桌面工作区替身」。",
        DeleteVault {
            purge_disk_data: true,
            ..
        } => "此 Mac 包支持移除工作区记录。清除磁盘文件请先在 Finder 核对工作区内容。",
        SetLocalLaunchHold { .. }
        | GetSnapshot
        | RecheckNow { .. }
        | SetPolicyPreset { .. }
        | SaveConfig { .. }
        | Pause { .. }
        | RecoverSafeFlowA
        | DisarmAndRestoreFlowB { .. }
        | Rearm
        | CheckLaunchGate { .. }
        | SweepOrphans
        | ForceKillAgent { .. }
        | ProbeOnboarding
        | CompleteOnboarding { .. }
        | QueryLogs { .. }
        | CheckUpdates { .. }
        | SaveIpIntelKey { .. }
        | SaveFeishuConfig { .. }
        | TestFeishu { .. }
        | SwitchProxyNode { .. }
        | ExportDiagnostics
        | NotifySystemShutdown
        | FastHookGate { .. }
        | UpsertVault { .. }
        | DeleteVault {
            purge_disk_data: false,
            ..
        }
        | ListCleanRoomBackups
        | ClearGeoVelocityCooldown
        | BuildHealthCard { .. }
        | RunDeepRiskAudit
        | RepairAntigravityProxy
        | ScanCleanRoom { .. }
        | ExecuteCleanRoom { .. }
        | RestoreCleanRoomBackup { .. }
        | LaunchVault { .. }
        | LaunchVaultBrowser { .. }
        | SwitchClaudeAccount { .. }
        | ClaudeDesktopAccount { .. }
        | StopVault { .. }
        | ApplyEnvAlignment { .. }
        | RollbackEnvAlignment => return None,
    };
    Some(why)
}
