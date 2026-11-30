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
fn connect_service() -> Result<std::os::unix::net::UnixStream> {
    let (_, socket) = transport::control_path().map_err(|e| e.to_string())?;
    if let Ok(stream) = std::os::unix::net::UnixStream::connect(&socket) {
        return Ok(stream);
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
        if let Ok(stream) = std::os::unix::net::UnixStream::connect(&socket) {
            return Ok(stream);
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    Err("NOVA Guard 守护服务 90 秒内未就绪，已拒绝启动。".into())
}

enum VaultEnv {
    Unset,
    Disabled,
    Selected(String),
}

fn read_vault_env() -> Result<VaultEnv> {
    let Ok(raw) = std::env::var("CG_VAULT_ID") else {
        return Ok(VaultEnv::Unset);
    };
    let id = raw.trim().to_ascii_lowercase();
    if id.is_empty() {
        return Ok(VaultEnv::Disabled);
    }
    if !cg_protocol::is_valid_vault_id(&id) {
        return Err("CG_VAULT_ID 不是有效的账号仓编号，已拒绝启动。".into());
    }
    Ok(VaultEnv::Selected(id))
}

pub fn run(args: &[OsString]) -> Result<String> {
    let client = Client::parse(args.first().map(OsString::as_os_str))?;
    let env_vault = read_vault_env()?;
    let switch_lease = match std::env::var(cg_protocol::mac_launch::TICKET_ENV) {
        Ok(id) => {
            let VaultEnv::Selected(vault) = &env_vault else {
                return Err("账号切换启动缺少目标账号，已拒绝执行。".into());
            };
            if !matches!(client, Client::Claude) {
                return Err("账号切换启动只能用于 Claude Code。".into());
            }
            Some(
                cg_protocol::mac_launch::LaunchLease::claim(
                    &super::Store::standard()?.0.join("Engine"),
                    &id,
                    vault,
                )
                .map_err(|e| e.to_string())?,
            )
        }
        Err(std::env::VarError::NotPresent) => None,
        Err(_) => return Err("账号切换启动标识无效。".into()),
    };
    let stream = connect_service()?;
    let (snapshot, account_id) = match env_vault {
        VaultEnv::Selected(id) => (
            Box::new(transport::vault_gate_with(
                Some(stream),
                &id,
                client.id(),
                client.gate(),
            )?),
            Some(id),
        ),
        VaultEnv::Disabled => (
            match transport::check_launch_gate_on(stream, client.gate())? {
                (true, _, Some(s)) => s,
                (_, reason, _) => return Err(reason),
            },
            None,
        ),
        VaultEnv::Unset => match transport::check_launch_gate_on(stream, client.gate())? {
            (true, _, Some(s)) => match chosen_account(client, &s) {
                Some(id) => (
                    Box::new(transport::vault_gate(&id, client.id(), client.gate())?),
                    Some(id),
                ),
                None => (s, None),
            },
            (false, reason, Some(s)) if matches!(client, Client::Codex) => {
                match cg_protocol::accounts::default_codex_vault(&s.config)
                    .filter(|v| v.dedicated_proxy_port.is_some())
                {
                    Some(v) => (
                        Box::new(transport::vault_gate(&v.id, client.id(), client.gate())?),
                        Some(v.id.clone()),
                    ),
                    None => return Err(reason),
                }
            }
            (_, reason, _) => return Err(reason),
        },
    };
    let mut cmd = Command::new(client.program(&snapshot)?);
    if let Some(id) = account_id {
        // The account's pinned IP must hold before its login is used.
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
    // Keep the single-use lease alive through exec. Its close-on-exec file lock
    // prevents a later switch from overtaking a delayed Terminal wrapper.
    if let Some(lease) = &switch_lease {
        lease.check_before_exec().map_err(|e| e.to_string())?;
    }
    let err = cmd
        .env_remove(cg_protocol::mac_launch::TICKET_ENV)
        .args(&args[1..])
        .exec();
    Err(format!("{} 启动失败：{err}", client.name()))
}

/// For Codex, selects the default 账号仓 when `CG_VAULT_ID` is unset. `None` means the system
/// login (`~/.codex`, `~/.claude`).
fn chosen_account(client: Client, snapshot: &GuardSnapshot) -> Option<String> {
    if !matches!(client, Client::Codex) {
        return None;
    }
    cg_protocol::accounts::default_codex_vault(&snapshot.config).map(|v| v.id.clone())
}
