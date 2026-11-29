//! Account workspaces ("账号仓") on macOS: each workspace gets its own data directories
//! for the desktop apps and CLIs, so accounts never share a login, cache or device id.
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

/// Starts `app` inside the workspace. The caller has already checked the gates.
pub(crate) fn launch(
    data: &Path,
    vault: &AccountVault,
    app: VaultAppTarget,
    proxy_host: &str,
) -> io::Result<String> {
    let ws = workspace(data, &vault.id)?;
    let mut env = proxy_env(vault, proxy_host);
    env.push(("CG_VAULT_ID".into(), vault.id.clone()));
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
                "#!/bin/zsh\n# NOVA Guard 账号仓「{}」· {title}。由 NOVA 生成，可重复双击使用。\n",
                vault.name.replace(['\n', '\r'], " ")
            );
            for (k, v) in &env {
                script.push_str(&format!("export {k}={}\n", quote(Path::new(v))?));
            }
            script.push_str(&format!(
                "cd {}\nexec {} --mac-run {client}\n",
                quote(&ws)?,
                quote(&console_executable()?)?
            ));
            let file = ws.join(format!("启动 {title}.command"));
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
            Command::new(exe)
                .args(&args)
                .envs(env)
                .current_dir(&ws)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .process_group(0)
                .spawn()?;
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
