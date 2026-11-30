use super::{Result, transport};
use cg_protocol::{AgentKind, GuardSnapshot};
use std::{
    ffi::OsString,
    fs,
    os::unix::{fs::PermissionsExt, process::CommandExt},
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Clone, Copy)]
pub(crate) enum Client {
    Claude,
    Codex,
}

impl Client {
    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::Claude => "claude-code",
            Self::Codex => "codex",
        }
    }
    fn gate(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Claude => "Claude Code",
            Self::Codex => "Codex",
        }
    }
    fn parse(id: Option<&std::ffi::OsStr>) -> Result<Self> {
        match id.and_then(|s| s.to_str()) {
            Some("claude-code") => Ok(Self::Claude),
            Some("codex") => Ok(Self::Codex),
            _ => Err("请指定 claude-code 或 codex。".into()),
        }
    }
    pub(crate) fn installed(self, snapshot: &GuardSnapshot) -> bool {
        snapshot
            .agents
            .iter()
            .any(|a| a.kind == AgentKind::Cli && a.id == self.id() && a.installed)
    }
    pub(crate) fn program(self, snapshot: &GuardSnapshot) -> Result<PathBuf> {
        let agent = snapshot
            .agents
            .iter()
            .find(|a| a.kind == AgentKind::Cli && a.id == self.id() && a.installed);
        agent
            .into_iter()
            .flat_map(|a| &a.install_paths)
            .map(Path::new)
            .find(|p| {
                p.is_absolute()
                    && fs::metadata(p)
                        .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
            })
            .map(Path::to_owned)
            .ok_or_else(|| format!("未检测到可执行的 {} CLI。", self.name()))
    }
    pub(crate) fn terminal_command(self) -> Result<String> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let exe = exe
            .to_str()
            .ok_or("此安装路径无法复制为文本，请使用打开终端。")?;
        Ok(format!(
            "'{}' --mac-run {}",
            exe.replace('\'', "'\\''"),
            self.id()
        ))
    }
    pub(crate) fn open(self) -> Result<()> {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let contents = exe
            .parent()
            .and_then(Path::parent)
            .ok_or("无法定位应用包")?;
        let launcher = contents
            .join("Resources/terminal")
            .join(format!("{}.command", self.id()));
        if !launcher.is_file() {
            return Err("安装包缺少终端启动器".into());
        }
        let ok = Command::new("/usr/bin/open")
            .args(["-a", "Terminal"])
            .arg(launcher)
            .status()
            .map_err(|e| e.to_string())?
            .success();
        ok.then_some(()).ok_or_else(|| "macOS 未能打开终端".into())
    }
}

/// The guard host lives with the menu-bar app. When a protected terminal command runs
/// while NOVA Guard is closed, start the app in the menu bar and wait for its host
/// instead of failing with a connection error.
fn ensure_service() -> Result<()> {
    let (_, socket) = transport::control_path().map_err(|e| e.to_string())?;
    if std::os::unix::net::UnixStream::connect(&socket).is_ok() {
        return Ok(());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let bundle = exe
        .ancestors()
        .find(|p| p.extension().is_some_and(|e| e == "app"))
        .ok_or("NOVA Guard 未运行，请先打开 NOVA Guard。")?;
    eprintln!("NOVA Guard 未运行，正在菜单栏启动守护并核验出口…");
    let started = Command::new("/usr/bin/open")
        .args(["-g", "-j"])
        .arg(bundle)
        .args(["--args", "--tray"])
        .status()
        .map_err(|e| e.to_string())?
        .success();
    if !started {
        return Err("macOS 未能启动 NOVA Guard，请手动打开后重试。".into());
    }
    let end = std::time::Instant::now() + std::time::Duration::from_secs(90);
    while std::time::Instant::now() < end {
        if std::os::unix::net::UnixStream::connect(&socket).is_ok() {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    Err("NOVA Guard 守护服务 90 秒内未就绪，已拒绝启动。".into())
}

pub fn run(args: &[OsString]) -> Result<String> {
    let client = Client::parse(args.first().map(OsString::as_os_str))?;
    ensure_service()?;
    let mut snapshot = transport::approved_snapshot(client.gate())?;
    let mut cmd = Command::new(client.program(&snapshot)?);
    if let Some(id) = chosen_account(client, &snapshot)? {
        // The account's pinned IP must hold before its login is used.
        *snapshot = transport::vault_gate(&id, client.id(), client.gate())?;
        let vault = snapshot
            .config
            .vaults
            .iter()
            .find(|v| v.enabled && v.id == id)
            .ok_or_else(|| format!("账号仓「{id}」已停用或不存在，已拒绝启动。"))?;
        let workspace = super::Store::standard()?.0.join("Workspaces");
        super::private_dir(&workspace)?;
        let workspace = workspace.join(&id);
        super::private_dir(&workspace)?;
        let homes = cg_protocol::accounts::homes_in(&workspace, true);
        super::private_dir(match client {
            Client::Codex => &homes.codex,
            Client::Claude => &homes.claude_code,
        })?;
        cmd.envs(cg_protocol::accounts::cli_env(
            vault,
            &homes,
            client.id(),
            &snapshot.config.proxy_host,
        ));
        if matches!(client, Client::Codex) {
            // Keep the login in this account's folder, never the shared Keychain item.
            cmd.args(["-c", r#"cli_auth_credentials_store="file""#]);
        }
    }
    let err = cmd.args(&args[1..]).exec();
    Err(format!("{} 启动失败：{err}", client.name()))
}

/// `CG_VAULT_ID` (set inside an account's own terminal) wins; otherwise, for Codex, the
/// default account. `None` means the system login (`~/.codex`, `~/.claude`).
fn chosen_account(client: Client, snapshot: &GuardSnapshot) -> Result<Option<String>> {
    if let Some(id) = std::env::var("CG_VAULT_ID")
        .ok()
        .map(|s| s.trim().to_ascii_lowercase())
    {
        if id.is_empty() {
            return Ok(None);
        }
        if !cg_protocol::is_valid_vault_id(&id) {
            return Err("CG_VAULT_ID 不是有效的账号仓编号，已拒绝启动。".into());
        }
        return Ok(Some(id));
    }
    if !matches!(client, Client::Codex) {
        return Ok(None);
    }
    Ok(cg_protocol::accounts::default_codex_vault(&snapshot.config).map(|v| v.id.clone()))
}
