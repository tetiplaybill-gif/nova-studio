//! Account workspaces ("账号仓") on macOS: each workspace gets its own data directories
//! for supported apps and CLIs. Native Claude uses an exclusive official profile instead;
//! signed Claude builds may ignore arbitrary user-data environment overrides.
use cg_platform::{macos::MacPlatformDriver, PlatformDriver};
use cg_protocol::{AccountVault, VaultAppTarget};
use std::{
    fs, io,
    os::unix::{fs::PermissionsExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};

unsafe extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
    fn getuid() -> u32;
}

pub(crate) fn workspace(data: &Path, id: &str) -> io::Result<PathBuf> {
    if !cg_protocol::is_valid_vault_id(id) {
        return Err(io::Error::other("工作区编号无效"));
    }
    let root = data
        .parent()
        .ok_or_else(|| io::Error::other("缺少 NOVA 数据目录"))?;
    let ws = root.join("Workspaces").join(id);
    for dir in [root.join("Workspaces"), ws.clone()] {
        cg_protocol::local_socket::private_directory(&dir)?;
    }
    Ok(ws)
}

fn sub(ws: &Path, name: &str) -> io::Result<PathBuf> {
    let d = ws.join(name);
    cg_protocol::local_socket::private_directory(&d)?;
    Ok(d)
}

fn bundle(names: &[&str]) -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    [
        Some(PathBuf::from("/Applications")),
        home.map(|h| h.join("Applications")),
    ]
    .into_iter()
    .flatten()
    .flat_map(|base| names.iter().map(move |n| base.join(format!("{n}.app"))))
    .find(|p| p.is_dir())
}

fn executable(bundle: &Path) -> io::Result<PathBuf> {
    let out = Command::new("/usr/bin/plutil")
        .args(["-extract", "CFBundleExecutable", "raw", "-o", "-"])
        .arg(bundle.join("Contents/Info.plist"))
        .output()?;
    let name = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    let exe = bundle.join("Contents/MacOS").join(&name);
    if name.is_empty() || name.contains('/') || !exe.is_file() {
        return Err(io::Error::other("无法确定应用的可执行文件"));
    }
    Ok(exe)
}

fn quote(p: &Path) -> io::Result<String> {
    let s = p
        .to_str()
        .filter(|s| !s.chars().any(char::is_control))
        .ok_or_else(|| io::Error::other("路径含无法使用的字符"))?;
    Ok(format!("'{}'", s.replace('\'', r"'\''")))
}

fn proxy_env(vault: &AccountVault, host: &str) -> Vec<(String, String)> {
    let Some(port) = vault.dedicated_proxy_port.filter(|p| *p > 0) else {
        return Vec::new();
    };
    let host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_owned()
    };
    let http = format!("http://{host}:{port}");
    vec![
        ("HTTP_PROXY".into(), http.clone()),
        ("HTTPS_PROXY".into(), http.clone()),
        ("http_proxy".into(), http.clone()),
        ("https_proxy".into(), http),
        ("ALL_PROXY".into(), format!("socks5h://{host}:{port}")),
        ("NO_PROXY".into(), "localhost,127.0.0.1,::1".into()),
    ]
}

fn console_executable() -> io::Result<PathBuf> {
    std::env::current_exe()?
        .parent()
        .and_then(Path::parent)
        .map(|c| c.join("MacOS/nova-guard-gui"))
        .filter(|p| p.is_file())
        .ok_or_else(|| io::Error::other("只能从 NOVA Guard.app 启动账号仓"))
}

/// Check install and profile permissions before the old account is asked to exit.
pub(crate) fn preflight_claude(
    data: &Path,
    vault: &AccountVault,
    app: VaultAppTarget,
) -> io::Result<()> {
    let paths = if app == VaultAppTarget::ClaudeCodeCli {
        console_executable()?;
        MacPlatformDriver.discover_cli_exes("claude-code")
    } else {
        MacPlatformDriver.discover_agent_exes("claude")
    }
    .map_err(|e| io::Error::other(e.to_string()))?;
    if paths.is_empty() {
        return Err(io::Error::other(
            "未找到所选 Claude 客户端，请先安装后再切换",
        ));
    }
    let ws = workspace(data, &vault.id)?;
    sub(
        &ws,
        if app.is_cli() {
            "Claude Code"
        } else {
            "Claude Desktop"
        },
    )?;
    if app == VaultAppTarget::ClaudeCodeCli {
        cg_protocol::mac_launch::cancel_pending(data)?;
    }
    Ok(())
}

pub(crate) fn stop_claude(app: VaultAppTarget) -> io::Result<()> {
    // Native code verifies UID, executable and PID generation, sends SIGTERM only, and
    // waits for exit. A refused exit aborts the switch before any proxy change.
    cg_platform::macos::stop_selected(app.agent_id(), app.is_cli())
        .map_err(|e| io::Error::other(format!("旧 Claude 尚未安全退出，未切换账号：{e}")))?;
    cg_platform::macos::ensure_selected_stopped(app.agent_id(), app.is_cli())
        .map_err(|e| io::Error::other(e.to_string()))?;
    if let Ok(mut slot) = CACHE.lock() {
        *slot = None;
    }
    Ok(())
}

/// Launch only the official default profile after the exclusive directory transaction.
/// No user-data override: signed desktop releases ignore those overrides.
pub(crate) fn launch_native_claude(vault_id: &str) -> io::Result<()> {
    if !cg_protocol::is_valid_vault_id(vault_id) {
        return Err(io::Error::other("账号编号无效"));
    }
    cg_platform::macos::ensure_selected_stopped("claude", false)
        .map_err(|_| io::Error::other("Claude 仍在运行，禁止并行打开另一个账号"))?;
    let bundle = bundle(&["Claude"]).ok_or_else(|| io::Error::other("未找到 Claude 桌面应用"))?;
    let mut command = Command::new(executable(&bundle)?);
    // Do not let the caller's CLI credentials, proxy environment or developer options
    // redirect the native client away from the verified system route/profile.
    for key in [
        "CLAUDE_USER_DATA_DIR",
        "CLAUDE_CONFIG_DIR",
        "CLAUDE_CDP_AUTH",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "SSLKEYLOGFILE",
    ] {
        command.env_remove(key);
    }
    let mut child = command
        .env("CG_VAULT_ID", vault_id)
        .current_dir(&bundle)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()?;
    for _ in 0..10 {
        std::thread::sleep(Duration::from_millis(100));
        if child.try_wait()?.is_some() {
            return Err(io::Error::other(
                "Claude 提前退出，未确认账号窗口打开；资料保持原位",
            ));
        }
    }
    // Reap this child without blocking subsequent switches.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    if let Ok(mut slot) = CACHE.lock() {
        *slot = None;
    }
    Ok(())
}

fn claude_code_started(vault_id: &str) -> io::Result<bool> {
    let paths = MacPlatformDriver
        .discover_cli_exes("claude-code")
        .map_err(|e| io::Error::other(e.to_string()))?;
    let agent = cg_protocol::AgentRuntimeStatus {
        id: "claude-code".into(),
        kind: cg_protocol::AgentKind::Cli,
        install_paths: paths
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect(),
        ..Default::default()
    };
    let verified = cg_platform::macos::running_clients(&[agent])
        .map_err(|e| io::Error::other(e.to_string()))?;
    Ok(scan()
        .into_iter()
        .any(|(pid, id, _)| id == vault_id && verified.contains_key(&(pid as u32))))
}

/// Starts `app` inside the workspace. The caller has already checked the gates.
pub(crate) fn launch(
    data: &Path,
    vault: &AccountVault,
    app: VaultAppTarget,
    proxy_host: &str,
    switching: bool,
) -> io::Result<String> {
    if app == VaultAppTarget::ClaudeDesktop {
        return Err(io::Error::other("Claude 桌面请使用「登记当前账号／切换桌面账号」；旧独立目录启动方式已停用，避免误用原账号"));
    }
    let ws = workspace(data, &vault.id)?;
    let mut env = proxy_env(vault, proxy_host);
    env.push(("CG_VAULT_ID".into(), vault.id.clone()));
    let ticket = if switching && app == VaultAppTarget::ClaudeCodeCli {
        Some(cg_protocol::mac_launch::PendingLaunch::issue(
            data,
            &vault.id,
            Duration::from_secs(12),
        )?)
    } else {
        None
    };
    if let Some(ticket) = &ticket {
        env.push((
            cg_protocol::mac_launch::TICKET_ENV.into(),
            ticket.id().into(),
        ));
    }
    match app {
        VaultAppTarget::ClaudeCodeCli | VaultAppTarget::CodexCli => {
            let (client, title) = if app == VaultAppTarget::ClaudeCodeCli {
                env.push((
                    "CLAUDE_CONFIG_DIR".into(),
                    sub(&ws, "Claude Code")?.to_string_lossy().into_owned(),
                ));
                ("claude-code", "Claude Code")
            } else {
                // Same directory the earlier Mac build used, so existing Codex logins stay.
                let codex = sub(&ws, "Codex")?;
                env.push(("CODEX_HOME".into(), codex.to_string_lossy().into_owned()));
                env.push((
                    "CODEX_SQLITE_HOME".into(),
                    codex.to_string_lossy().into_owned(),
                ));
                ("codex", "Codex")
            };
            let mut script = format!(
                "#!/bin/zsh\n# NOVA Guard 账号仓「{}」· {title}。{}\n",
                vault.name.replace(['\n', '\r'], " "),
                if ticket.is_some() {
                    "本次切换专用，超时后请回到 NOVA Guard 重试。"
                } else {
                    "由 NOVA 生成，可重复双击使用。"
                }
            );
            script.push_str(&format!("unset {}\n", cg_protocol::mac_launch::TICKET_ENV));
            for (k, v) in &env {
                script.push_str(&format!("export {k}={}\n", quote(Path::new(v))?));
            }
            script.push_str(&format!(
                "cd {}\nexec {} --mac-run {client}\n",
                quote(&ws)?,
                quote(&console_executable()?)?
            ));
            let file = ws.join(format!(
                "{} {title}.command",
                if ticket.is_some() { "切换" } else { "启动" }
            ));
            fs::write(&file, script)?;
            fs::set_permissions(&file, fs::Permissions::from_mode(0o700))?;
            let ok = Command::new("/usr/bin/open")
                .args(["-a", "Terminal"])
                .arg(&file)
                .status()?
                .success();
            if !ok {
                return Err(io::Error::other("macOS 未能打开终端"));
            }
            if app == VaultAppTarget::ClaudeCodeCli {
                let deadline = Instant::now() + Duration::from_secs(12);
                loop {
                    if claude_code_started(&vault.id)? {
                        break;
                    }
                    if Instant::now() >= deadline {
                        return Err(io::Error::other(if ticket.is_some() {
                            "终端已打开，但本次账号切换未及时完成。请查看终端提示后重试；过期的切换命令不会继续启动"
                        } else {
                            "终端已打开，但尚未确认此账号的 Claude Code 进程启动。请查看终端提示；未报告启动成功"
                        }));
                    }
                    std::thread::sleep(Duration::from_millis(150));
                }
            }
            Ok(format!("已在账号仓「{}」打开 {title} 终端", vault.name))
        }
        VaultAppTarget::ClaudeDesktop
        | VaultAppTarget::ChatgptDesktop
        | VaultAppTarget::AntigravityIde => {
            let (names, dir, title): (&[&str], &str, &str) = match app {
                VaultAppTarget::ClaudeDesktop => (&["Claude"], "Claude Desktop", "Claude"),
                VaultAppTarget::ChatgptDesktop => {
                    (&["ChatGPT", "Codex"], "ChatGPT Desktop", "ChatGPT")
                }
                _ => (&["Antigravity"], "Antigravity", "Antigravity"),
            };
            let bundle = bundle(names)
                .ok_or_else(|| io::Error::other(format!("未在「应用程序」中找到 {title}")))?;
            let exe = executable(&bundle)?;
            let user_data = sub(&ws, dir)?;
            let mut args = vec![format!("--user-data-dir={}", user_data.display())];
            if app == VaultAppTarget::AntigravityIde {
                let shared = std::env::var_os("HOME")
                    .map(|h| PathBuf::from(h).join(".antigravity/extensions"))
                    .filter(|p| vault.share_ide_extensions && p.is_dir());
                let ext = match shared {
                    Some(p) => p,
                    None => sub(&user_data, "extensions")?,
                };
                args.push(format!("--extensions-dir={}", ext.display()));
            }
            if let Some(port) = vault.dedicated_proxy_port.filter(|p| *p > 0) {
                args.push(format!("--proxy-server=http://{proxy_host}:{port}"));
            }
            if app == VaultAppTarget::ChatgptDesktop {
                env.push((
                    "CODEX_HOME".into(),
                    sub(&ws, "Codex")?.to_string_lossy().into_owned(),
                ));
            }
            let mut child = Command::new(exe)
                .args(&args)
                .envs(env)
                .current_dir(&ws)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .process_group(0)
                .spawn()?;
            for _ in 0..5 {
                std::thread::sleep(Duration::from_millis(100));
                if child.try_wait()?.is_some() {
                    return Err(io::Error::other(
                        "客户端启动后提前退出，未确认账号空间打开；请检查安装版本与已有窗口",
                    ));
                }
            }
            if let Ok(mut slot) = CACHE.lock() {
                *slot = None;
            }
            Ok(format!(
                "已在账号仓「{}」启动 {title}（独立数据目录）",
                vault.name
            ))
        }
    }
}

/// `(pid, label)` of this user's processes tagged with `CG_VAULT_ID=<id>`.
fn scan() -> Vec<(i32, String, String)> {
    let Ok(out) = Command::new("/bin/ps")
        .args(["-axwwE", "-o", "pid=,uid=,command="])
        .output()
    else {
        return Vec::new();
    };
    let me = unsafe { getuid() };
    let own = std::process::id() as i32;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| {
            let mut it = line.split_whitespace();
            let pid: i32 = it.next()?.parse().ok()?;
            let uid: u32 = it.next()?.parse().ok()?;
            if uid != me || pid == own {
                return None;
            }
            let rest: Vec<&str> = it.collect();
            let id = rest
                .iter()
                .find_map(|t| t.strip_prefix("CG_VAULT_ID="))?
                .to_owned();
            let cmd = rest.first().copied().unwrap_or_default();
            let label = if cmd.contains("Claude.app") {
                "Claude"
            } else if cmd.contains("Antigravity.app") {
                "Antigravity"
            } else if cmd.contains("ChatGPT.app") || cmd.contains("Codex.app") {
                "ChatGPT"
            } else if cmd.ends_with("/claude") || cmd.contains("claude") {
                "Claude Code"
            } else if cmd.contains("codex") {
                "Codex CLI"
            } else {
                ""
            };
            Some((pid, id, label.to_owned()))
        })
        .collect()
}

static CACHE: Mutex<Option<(Instant, Vec<(i32, String, String)>)>> = Mutex::new(None);

pub(crate) fn running(id: &str) -> (Vec<u32>, Vec<String>) {
    let list = {
        let mut slot = CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if slot
            .as_ref()
            .is_none_or(|(t, _)| t.elapsed() > Duration::from_secs(3))
        {
            *slot = Some((Instant::now(), scan()));
        }
        slot.as_ref().map(|(_, l)| l.clone()).unwrap_or_default()
    };
    let mut pids = Vec::new();
    let mut apps: Vec<String> = Vec::new();
    for (pid, vid, label) in list {
        if vid == id {
            pids.push(pid as u32);
            if !label.is_empty() && !apps.contains(&label) {
                apps.push(label);
            }
        }
    }
    (pids, apps)
}

pub(crate) fn stop(id: &str) -> usize {
    let targets: Vec<i32> = scan()
        .into_iter()
        .filter(|(_, v, _)| v == id)
        .map(|(p, _, _)| p)
        .collect();
    if let Ok(mut slot) = CACHE.lock() {
        *slot = None;
    }
    targets
        .iter()
        .filter(|pid| unsafe { kill(**pid, 15) } == 0)
        .count()
}
