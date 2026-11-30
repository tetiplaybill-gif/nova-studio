use super::store::Store;
use crate::ipc::TransportError;
use cg_protocol::{PipeRequest, PipeResponse, local_socket};
use std::{
    fs, io,
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

/// A copy of the GUI client shares one child handle. Keep its stdin open until the app exits.
#[derive(Default)]
pub(crate) struct MacService {
    child: Mutex<Option<Child>>,
}
pub(super) fn control_path() -> io::Result<(PathBuf, PathBuf)> {
    let root = Store::standard().map_err(io::Error::other)?.0;
    local_socket::private_directory(&root)?;
    let data = root.join("Engine");
    local_socket::private_directory(&data)?;
    let socket = local_socket::path_for(&data)?;
    Ok((data, socket))
}
fn connect_or_absent(socket: &Path) -> io::Result<Option<UnixStream>> {
    match UnixStream::connect(socket) {
        Ok(s) => Ok(Some(s)),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
            ) =>
        {
            Ok(None)
        }
        Err(e) => Err(e),
    }
}
impl MacService {
    fn connect(&self) -> io::Result<UnixStream> {
        let (data, socket) = control_path()?;
        if let Some(s) = connect_or_absent(&socket)? {
            return Ok(s);
        }
        let mut slot = self
            .child
            .lock()
            .map_err(|_| io::Error::other("本机服务锁不可用"))?;
        if let Some(s) = connect_or_absent(&socket)? {
            return Ok(s);
        }
        let finished = match slot.as_mut() {
            Some(c) => c.try_wait()?.is_some(),
            None => true,
        };
        if finished {
            let exe = std::env::current_exe()?;
            let contents = exe
                .parent()
                .and_then(Path::parent)
                .ok_or_else(|| io::Error::other("应用路径无效"))?;
            let helper = contents.join("Helpers/nova-guard-macos");
            if !helper.is_file() {
                return Err(io::Error::other("应用包缺少本机守护服务"));
            }
            *slot = Some(
                Command::new(helper)
                    .arg("--data-dir")
                    .arg(data)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()?,
            );
        }
        let end = Instant::now() + Duration::from_secs(12);
        loop {
            if let Some(s) = connect_or_absent(&socket)? {
                return Ok(s);
            }
            if let Some(status) = slot.as_mut().map(Child::try_wait).transpose()?.flatten() {
                return Err(io::Error::other(format!(
                    "本机守护服务启动失败（{status}）"
                )));
            }
            if Instant::now() >= end {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "本机守护服务未就绪",
                ));
            }
            thread::sleep(Duration::from_millis(35));
        }
    }
    pub(crate) fn exchange(&self, req: &PipeRequest) -> Result<PipeResponse, TransportError> {
        let stream = self
            .connect()
            .map_err(|e| TransportError::DaemonOffline(e.to_string()))?;
        // No automatic replay past the first write, including when saving settings.
        local_socket::call(stream, req, Duration::from_secs(100)).map_err(|e| match e.kind() {
            io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => {
                TransportError::Timeout(e.to_string())
            }
            _ => TransportError::Protocol(e.to_string()),
        })
    }
}
pub(crate) fn session_mode(keep: bool) -> Result<(), String> {
    let (_, path) = control_path().map_err(|e| e.to_string())?;
    let s = UnixStream::connect(path).map_err(|e| e.to_string())?;
    let op = if keep {
        local_socket::SessionControl::KeepMonitoring
    } else {
        local_socket::SessionControl::Release
    };
    if local_socket::session_call(s, op).map_err(|e| e.to_string())? {
        Ok(())
    } else {
        Err("本机守护服务未确认操作".into())
    }
}
pub(crate) fn current_gate(id: &str) -> Result<(), String> {
    approved_snapshot(id).map(|_| ())
}
pub(crate) fn check_launch_gate_on(
    stream: UnixStream,
    id: &str,
) -> Result<(bool, String, Option<Box<cg_protocol::GuardSnapshot>>), String> {
    let req = PipeRequest::CheckLaunchGate {
        agent_id: Some(id.into()),
    };
    match local_socket::call(stream, &req, Duration::from_secs(100)).map_err(|e| e.to_string())? {
        PipeResponse::LaunchGate {
            allowed,
            reason,
            snapshot,
        } => Ok((allowed, reason, snapshot)),
        PipeResponse::Error {
            message: reason, ..
        } => Err(reason),
        _ => Err("守护服务没有返回启动许可".into()),
    }
}
pub(crate) fn approved_snapshot(id: &str) -> Result<Box<cg_protocol::GuardSnapshot>, String> {
    let (_, socket) = control_path().map_err(|e| e.to_string())?;
    let s = UnixStream::connect(socket).map_err(|_| "本机守护服务尚未就绪".to_string())?;
    match check_launch_gate_on(s, id)? {
        (true, _, Some(snapshot)) => Ok(snapshot),
        (_, reason, _) => Err(reason),
    }
}
/// Checks `id`'s egress contract (pinned IP / region / ASN) for `agent` (`codex` or
/// `claude-code`). Dedicated-port vaults don't depend on the system proxy, so `CheckLaunchGate`
/// is only required when the vault shares the global proxy.
pub(crate) fn vault_gate(
    id: &str,
    agent: &str,
    gate: &str,
) -> Result<cg_protocol::GuardSnapshot, String> {
    vault_gate_with(None, id, agent, gate)
}
pub(crate) fn vault_gate_with(
    first_stream: Option<UnixStream>,
    id: &str,
    agent: &str,
    gate: &str,
) -> Result<cg_protocol::GuardSnapshot, String> {
    let (_, socket) = control_path().map_err(|e| e.to_string())?;
    let mut first = first_stream;
    let mut ask = |req| {
        let s = match first.take() {
            Some(s) => s,
            None => UnixStream::connect(&socket).map_err(|_| "本机守护服务尚未就绪".to_string())?,
        };
        local_socket::call(s, &req, Duration::from_secs(100)).map_err(|e| e.to_string())
    };
    let verdict = ask(PipeRequest::FastHookGate {
        agent_id: agent.into(),
        vault_id: Some(id.into()),
        hook_event: None,
    })?;
    match verdict {
        PipeResponse::FastGateVerdict { allowed: true, .. } => {}
        PipeResponse::FastGateVerdict { reason, .. }
        | PipeResponse::Error {
            message: reason, ..
        } => return Err(reason),
        _ => return Err("守护服务未返回账号仓许可".into()),
    }
    let snapshot = match ask(PipeRequest::GetSnapshot)? {
        PipeResponse::Snapshot { snapshot } => *snapshot,
        PipeResponse::Error {
            message: reason, ..
        } => return Err(reason),
        _ => return Err("守护服务未返回账户设置".into()),
    };
    if snapshot
        .config
        .vaults
        .iter()
        .find(|v| v.id == id)
        .is_some_and(|v| v.dedicated_proxy_port.is_some())
    {
        return Ok(snapshot);
    }
    match ask(PipeRequest::CheckLaunchGate {
        agent_id: Some(gate.into()),
    })? {
        PipeResponse::LaunchGate {
            allowed: true,
            snapshot: Some(s),
            ..
        } => Ok(*s),
        PipeResponse::LaunchGate { reason, .. }
        | PipeResponse::Error {
            message: reason, ..
        } => Err(reason),
        _ => Err("守护服务未返回账户设置".into()),
    }
}
pub(crate) fn launch_desktop(id: &str, paths: &[String]) -> Result<String, String> {
    let candidates: &[&str] = match id {
        "claude" => &["Claude"],
        "chatgpt" => &["ChatGPT", "Codex"],
        "antigravity" => &["Antigravity"],
        _ => return Err("本机没有此客户端的启动入口".into()),
    };
    let roots = [
        Some(PathBuf::from("/Applications")),
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Applications")),
    ];
    let bundle = roots
        .into_iter()
        .flatten()
        .flat_map(|base| {
            candidates
                .iter()
                .map(move |n| base.join(format!("{n}.app")))
        })
        .find(|b| {
            b.is_dir()
                && paths.iter().any(|p| {
                    Path::new(p).starts_with(b.join("Contents/MacOS"))
                        && fs::metadata(p).is_ok_and(|m| m.is_file())
                })
        })
        .ok_or("未找到守护服务检测到的本机应用")?;
    current_gate(id)?;
    let status = Command::new("/usr/bin/open")
        .arg("-a")
        .arg(&bundle)
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err("macOS 拒绝打开该客户端".into());
    }
    Ok(format!(
        "已提交启动 {}",
        bundle.file_stem().unwrap_or_default().to_string_lossy()
    ))
}
