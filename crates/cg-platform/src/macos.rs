//! macOS user-session observations used by the shared console and policy engine.
pub use crate::macos_seal::NotificationKey;
use crate::{
    access_win::{self, AccessEvidenceRaw, AccessInfo, AccessPath},
    netwatch_win::TcpConn,
    process_win::{LaunchTarget, ProcessIdentity, SweepMode, SweepReport},
    FirewallEngine, PlatformCapabilities, PlatformDriver, PlatformError, PlatformResult,
    UnsupportedFirewallEngine,
};
use cg_protocol::EnvInfo;
use std::{
    fs,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Default)]
pub struct MacPlatformDriver;
static FIREWALL: UnsupportedFirewallEngine = UnsupportedFirewallEngine::new();

fn unavailable<T>(feature: &str) -> PlatformResult<T> {
    let detail = match feature {
        "service_notification" => "系统通知由已获通知权限的前台或菜单栏应用递送",
        "service_launch" => "桌面应用须在登录用户的图形会话中启动",
        "default_location" => "此版本只读取 macOS 环境，不修改系统位置",
        _ => "此操作不能由当前 Mac 后台进程执行",
    };
    Err(PlatformError::unsupported(feature, detail))
}
fn read_command(path: &str, args: &[&str]) -> PlatformResult<String> {
    let out = Command::new(path)
        .args(args)
        .output()
        .map_err(|e| PlatformError::Io(e.to_string()))?;
    if !out.status.success() {
        return Err(PlatformError::Io(format!(
            "{path} 读取失败 ({})",
            out.status
        )));
    }
    String::from_utf8(out.stdout).map_err(|e| PlatformError::Io(e.to_string()))
}
fn value<'a>(s: &'a str, key: &str) -> Option<&'a str> {
    s.lines()
        .filter_map(|line| line.trim().split_once(':'))
        .find_map(|(k, v)| (k.trim() == key).then(|| v.trim()))
}
fn proxy(s: &str) -> AccessEvidenceRaw {
    let mut servers = Vec::new();
    for (key, label) in [("HTTP", "http"), ("HTTPS", "https"), ("SOCKS", "socks")] {
        if value(s, &format!("{key}Enable")) != Some("1") {
            continue;
        }
        if let (Some(host), Some(port)) = (
            value(s, &format!("{key}Proxy")),
            value(s, &format!("{key}Port"))
                .and_then(|v| v.parse::<u16>().ok())
                .filter(|n| *n > 0),
        ) {
            let host = if host.contains(':') && !host.starts_with('[') {
                format!("[{host}]")
            } else {
                host.to_string()
            };
            servers.push(format!("{label}={host}:{port}"));
        } else {
            servers.push(format!("{label}=unknown"));
        }
    }
    let exceptions = s
        .split_once("ExceptionsList : <array> {")
        .and_then(|(_, body)| body.split_once('}'))
        .map(|(entries, _)| {
            entries
                .lines()
                .filter_map(|line| line.split_once(':').map(|(_, v)| v.trim()))
                .collect::<Vec<_>>()
                .join(";")
        });
    AccessEvidenceRaw {
        enable: !servers.is_empty(),
        server: (!servers.is_empty()).then(|| servers.join(";")),
        autoconfig: if value(s, "ProxyAutoConfigEnable") == Some("1") {
            Some(value(s, "ProxyAutoConfigURLString").unwrap_or("PAC").into())
        } else if value(s, "ProxyAutoDiscoveryEnable") == Some("1") {
            Some("WPAD".into())
        } else {
            None
        },
        overrides: exceptions,
    }
}
fn bundle(id: &str) -> Option<PathBuf> {
    let names: &[&str] = match id {
        "claude" => &["Claude"],
        "chatgpt" => &["ChatGPT", "Codex"],
        "antigravity" => &["Antigravity"],
        _ => return None,
    };
    [
        Some(PathBuf::from("/Applications")),
        std::env::var_os("HOME").map(|v| PathBuf::from(v).join("Applications")),
    ]
    .into_iter()
    .flatten()
    .flat_map(|base| names.iter().map(move |n| base.join(format!("{n}.app"))))
    .find(|p| p.is_dir())
}
fn plist(bundle: &Path, key: &str) -> Option<String> {
    let info = bundle.join("Contents/Info.plist");
    let v = read_command(
        "/usr/bin/plutil",
        &["-extract", key, "raw", "-o", "-", info.to_str()?],
    )
    .ok()?;
    let v = v.trim();
    (!v.is_empty()).then(|| v.to_owned())
}
fn manifest_version(path: &Path, expected_name: Option<&str>) -> Option<String> {
    use std::io::Read;
    let mut text = String::new();
    std::fs::File::open(path)
        .ok()?
        .take(256 * 1024 + 1)
        .read_to_string(&mut text)
        .ok()?;
    if text.len() > 256 * 1024 {
        return None;
    }
    let manifest: serde_json::Value = serde_json::from_str(&text).ok()?;
    if expected_name.is_some_and(|name| manifest["name"].as_str() != Some(name)) {
        return None;
    }
    let version = manifest["version"].as_str()?.trim();
    (version.len() <= 80
        && version.as_bytes().first().is_some_and(u8::is_ascii_digit)
        && version.contains('.')
        && version
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".+-".contains(&c)))
    .then(|| version.to_owned())
}
fn installed_cli_version(id: &str, pkg: &str) -> Option<String> {
    for exe in MacPlatformDriver.discover_cli_exes(id).ok()? {
        let Ok(exe) = fs::canonicalize(exe) else {
            continue;
        };
        for dir in exe.ancestors().skip(1).take(6) {
            if let Some(v) = manifest_version(&dir.join("package.json"), Some(pkg)) {
                return Some(v);
            }
            if id == "codex"
                && dir.file_name().is_some_and(|n| n == "codex-cli")
                && exe.starts_with(dir.join("CodexCLI.app/Contents/MacOS"))
            {
                if let Some(v) = manifest_version(&dir.join("codex-package.json"), None) {
                    return Some(v);
                }
            }
        }
        if id == "claude-code" && exe.parent().is_some_and(|p| p.ends_with("claude/versions")) {
            let tag = exe.file_name()?.to_str()?;
            if tag.split('.').count() == 3
                && tag
                    .split('.')
                    .all(|s| !s.is_empty() && s.parse::<u32>().is_ok())
            {
                return Some(tag.into());
            }
        }
    }
    None
}

pub fn label_mac_updates(catalog: &mut cg_protocol::UpdateSummary) {
    catalog.claude_desktop.repo = "Anthropic macOS 官方版本源".into();
    catalog.codex_desktop.repo = "本机 macOS 应用包".into();
}

pub fn local_versions() -> crate::update_check::LocalClientVersions {
    let version = |id| bundle(id).and_then(|p| plist(&p, "CFBundleShortVersionString"));
    let homes: Vec<_> = std::env::var_os("HOME")
        .map(PathBuf::from)
        .into_iter()
        .collect();
    let plugin = |names: &[&str]| {
        crate::process_win::installed_antigravity_plugin_version_in_homes(names, &homes)
    };
    crate::update_check::LocalClientVersions {
        claude_code: installed_cli_version("claude-code", "@anthropic-ai/claude-code"),
        codex_cli: installed_cli_version("codex", "@openai/codex"),
        ag_usage_monitor: plugin(&["usage-monitor", "antigravity-usage-monitor"]),
        ag_capsule: plugin(&["agy-capsule"]),
        claude_desktop: version("claude"),
        codex_desktop: version("chatgpt"),
        antigravity_ide: version("antigravity"),
        ..Default::default()
    }
}
/// Read executable names only. Terminal arguments and environment variables stay private.
pub fn running_clients(
    agents: &[cg_protocol::AgentRuntimeStatus],
) -> PlatformResult<std::collections::HashMap<u32, String>> {
    // Native installers commonly expose a symlink to a versioned binary.
    // proc_pidpath returns the resolved executable. Resolve once per inventory scan.
    let executables: Vec<_> = agents
        .iter()
        .flat_map(|a| {
            a.install_paths
                .iter()
                .filter_map(move |path| fs::canonicalize(path).ok().map(|p| (p, a)))
        })
        .collect();
    let mut result = std::collections::HashMap::new();
    for proc in user_processes()? {
        let pid = proc.pid as u32;
        let path = proc.exe.as_path();
        // Match CLI executables before the containing graphical app bundle.
        let found = executables
            .iter()
            .find(|(exe, _)| exe == path)
            .map(|(_, a)| *a)
            .or_else(|| {
                agents.iter().find(|a| {
                    a.install_paths.iter().any(|p| {
                        let exe = Path::new(p);
                        exe.ancestors()
                            .find(|d| d.extension().is_some_and(|e| e == "app"))
                            .is_some_and(|app| path.starts_with(app.join("Contents/Frameworks")))
                    })
                })
            });
        if let Some(agent) = found {
            result.insert(pid, agent.id.clone());
        }
    }
    Ok(result)
}
fn tcp(s: &str) -> Vec<TcpConn> {
    let mut pid = None;
    let mut out = Vec::new();
    for line in s.lines() {
        if let Some(p) = line.strip_prefix('p') {
            pid = p.parse().ok();
            continue;
        }
        if let (Some(pid), Some((_, peer))) =
            (pid, line.strip_prefix('n').and_then(|n| n.split_once("->")))
        {
            if let Ok(addr) = peer.trim().parse::<SocketAddr>() {
                out.push(TcpConn {
                    pid,
                    remote: addr.ip(),
                    port: addr.port(),
                })
            }
        }
    }
    out
}
impl PlatformDriver for MacPlatformDriver {
    fn capabilities(&self) -> PlatformCapabilities {
        PlatformCapabilities {
            access_path_inspection: true,
            leak_watch: true,
            ..PlatformCapabilities::unsupported_non_windows("macos")
        }
    }
    fn firewall(&self) -> &dyn FirewallEngine {
        &FIREWALL
    }
    fn is_elevated(&self) -> PlatformResult<bool> {
        unsafe extern "C" {
            fn geteuid() -> u32;
        }
        Ok(unsafe { geteuid() } == 0)
    }
    fn read_access_evidence(&self) -> PlatformResult<AccessEvidenceRaw> {
        read_command("/usr/sbin/scutil", &["--proxy"]).map(|s| proxy(&s))
    }
    fn detect_tun_adapter(&self) -> PlatformResult<Option<String>> {
        let route = read_command("/sbin/route", &["-n", "get", "default"])?;
        Ok(value(&route, "interface")
            .filter(|v| v.starts_with("utun") || v.starts_with("tun") || v.starts_with("ppp"))
            .map(str::to_owned))
    }
    fn inspect_access_path(&self, hosts: &[String]) -> PlatformResult<(AccessPath, AccessInfo)> {
        let path = access_win::verdict(
            &self.read_access_evidence()?,
            self.detect_tun_adapter()?,
            hosts,
        );
        let info = AccessInfo::from(&path);
        Ok((path, info))
    }
    fn scan_tcp_connections(&self) -> PlatformResult<Vec<TcpConn>> {
        let out = Command::new("/usr/sbin/lsof")
            .args(["-nP", "-a", "-iTCP", "-sTCP:ESTABLISHED", "-Fpn"])
            .output()
            .map_err(|e| PlatformError::Io(e.to_string()))?;
        if !out.status.success()
            && !(out.status.code() == Some(1) && out.stderr.is_empty() && out.stdout.is_empty())
        {
            return Err(PlatformError::Io("读取当前用户的 TCP 连接失败".into()));
        }
        Ok(tcp(&String::from_utf8_lossy(&out.stdout)))
    }
    fn discover_agent_exes(&self, id: &str) -> PlatformResult<Vec<PathBuf>> {
        let b = match bundle(id) {
            Some(b) => b,
            None => return Ok(vec![]),
        };
        let exe = plist(&b, "CFBundleExecutable")
            .filter(|s| Path::new(s).file_name() == Some(s.as_ref()))
            .ok_or_else(|| PlatformError::Io("应用缺少可执行文件名".into()))?;
        Ok(Some(b.join("Contents/MacOS").join(exe))
            .filter(|p| p.is_file())
            .into_iter()
            .collect())
    }
    fn discover_cli_exes(&self, id: &str) -> PlatformResult<Vec<PathBuf>> {
        let name = match id {
            "claude-code" => "claude",
            "codex" => "codex",
            _ => return Ok(vec![]),
        };
        let mut candidates: Vec<_> = ["/opt/homebrew/bin", "/usr/local/bin"]
            .iter()
            .map(|d| Path::new(d).join(name))
            .collect();
        if let Some(home) = std::env::var_os("HOME") {
            candidates.push(PathBuf::from(home).join(".local/bin").join(name))
        }
        if id == "codex" {
            if let Some(b) = bundle("chatgpt") {
                candidates
                    .push(b.join("Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"));
            }
        }
        candidates.retain(|p| p.is_file());
        Ok(candidates)
    }
    fn read_env_info(&self) -> PlatformResult<EnvInfo> {
        let link = fs::read_link("/etc/localtime").map_err(|e| PlatformError::Io(e.to_string()))?;
        let path = link.to_string_lossy();
        let tz = path
            .split("zoneinfo/")
            .last()
            .unwrap_or_default()
            .to_owned();
        let offset = read_command("/bin/date", &["+%z"])?;
        let n: i32 = offset
            .trim()
            .parse()
            .map_err(|_| PlatformError::Io("无法读取时区偏移".into()))?;
        let locale = read_command("/usr/bin/defaults", &["read", "-g", "AppleLocale"])
            .unwrap_or_else(|_| std::env::var("LANG").unwrap_or_default());
        let locale = locale.trim().split(['@', '.']).next().unwrap_or_default();
        let mut fields = locale.split(['_', '-']);
        Ok(EnvInfo {
            tz_key: tz.clone(),
            tz_label: tz,
            utc_offset_min: n / 100 * 60 + n % 100,
            locale: locale.into(),
            lang: fields.next().unwrap_or_default().into(),
            region: fields
                .find(|s| s.len() == 2)
                .unwrap_or_default()
                .to_uppercase(),
        })
    }
    fn check_updates(
        &self,
        route: &crate::probe_http::ProbeRoute,
        version: &str,
        ag: &cg_protocol::AntigravityProxyStatus,
        component: Option<&str>,
        prev: &cg_protocol::UpdateSummary,
        now: u64,
    ) -> cg_protocol::UpdateSummary {
        use crate::update_check as uc;
        use cg_protocol::UpdateCheckPhase as Phase;
        let mut out = prev.clone();
        uc::hydrate_summary_locals(&mut out, version, ag, &local_versions());
        for slot in [
            &mut out.claudeguard,
            &mut out.antigravity_proxy,
            &mut out.claude_desktop,
            &mut out.claude_code,
            &mut out.codex_desktop,
            &mut out.codex_cli,
            &mut out.antigravity_ide,
            &mut out.antigravity_cn,
            &mut out.ag_usage_monitor,
            &mut out.ag_capsule,
        ] {
            if component.is_some_and(|id| {
                id != slot.id
                    && !(id == "antigravity_plugins"
                        && matches!(
                            slot.id.as_str(),
                            "antigravity_cn" | "ag_usage_monitor" | "ag_capsule"
                        ))
            }) {
                continue;
            }
            slot.checked_at = Some(now);
            slot.asset_url = None;
            slot.latest_version = None;
            slot.release_url = None;
            let timeout = std::time::Duration::from_secs(5);
            let info = match slot.id.as_str() {
                "claudeguard" => uc::fetch_nova_guard_release(route, timeout)
                    .map(|r| (r.version, Some(r.html_url))),
                "claude_desktop" => uc::fetch_claude_macos_latest(route, timeout)
                    .map(|v| (v, Some("https://claude.ai/download".into()))),
                "ag_usage_monitor" | "ag_capsule" => {
                    let repo = if slot.id == "ag_capsule" {
                        uc::AG_CAPSULE_REPO
                    } else {
                        uc::AG_USAGE_MONITOR_REPO
                    };
                    uc::fetch_github_latest_release(route, repo, &[], timeout)
                        .map(|r| (r.version, Some(r.html_url)))
                }
                "codex_cli" | "claude_code" => uc::fetch_npm_latest(
                    route,
                    if slot.id == "codex_cli" {
                        "@openai/codex"
                    } else {
                        "@anthropic-ai/claude-code"
                    },
                    timeout,
                )
                .map(|r| (r.version, r.release_url)),
                _ => {
                    // No public macOS version feed: these apps update themselves, so this is
                    // "not applicable" rather than a failed check (it used to show up as red).
                    slot.phase = if slot.installed_version.is_some() {
                        Phase::Idle
                    } else {
                        Phase::NotInstalled
                    };
                    slot.note = "由应用自身检查更新".into();
                    continue;
                }
            };
            match info {
                Ok((remote, url)) => {
                    slot.phase = match slot.installed_version.as_deref() {
                        None => Phase::NotInstalled,
                        Some(v) if uc::is_version_newer(&remote, v) => Phase::UpdateAvailable,
                        Some(_) => Phase::UpToDate,
                    };
                    slot.latest_version = Some(remote);
                    slot.release_url = url;
                    slot.note.clear();
                }
                Err(e) => {
                    slot.phase = Phase::Failed;
                    slot.note = e.to_string();
                }
            }
        }
        label_mac_updates(&mut out);
        out
    }
    fn kill_gui_agent(&self, _: &str) -> PlatformResult<Vec<ProcessIdentity>> {
        unavailable("process_guard")
    }
    fn kill_cli_agent(&self, _: &str) -> PlatformResult<Vec<ProcessIdentity>> {
        unavailable("process_guard")
    }
    fn sweep_all_orphans(&self) -> PlatformResult<SweepReport> {
        sweep_registered_orphans()
    }
    fn sweep_claude(&self, _: SweepMode) -> PlatformResult<SweepReport> {
        unavailable("process_guard")
    }
    fn launch_app_normal_privilege(&self, _: &LaunchTarget) -> PlatformResult<()> {
        unavailable("service_launch")
    }
    fn send_toast(&self, _: &str, _: &str) -> PlatformResult<()> {
        unavailable("service_notification")
    }
    fn protect_secret(&self, plain: &[u8]) -> PlatformResult<Vec<u8>> {
        crate::macos_seal::protect(plain)
    }
    fn unprotect_secret(&self, sealed: &[u8]) -> PlatformResult<Vec<u8>> {
        crate::macos_seal::unprotect(sealed)
    }
    fn read_default_location(&self) -> PlatformResult<(Option<String>, Option<String>)> {
        unavailable("default_location")
    }
    fn write_default_location(&self, _: &str, _: &str) -> PlatformResult<()> {
        unavailable("default_location")
    }
    fn delete_default_location(&self) -> PlatformResult<()> {
        unavailable("default_location")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_proxy_enable_pac_and_exceptions() {
        let raw = proxy(
            "HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 8123\nProxyAutoConfigEnable : 0\nExceptionsList : <array> {\n  0 : localhost\n}",
        );
        assert!(raw.enable);
        assert_eq!(raw.server.as_deref(), Some("http=127.0.0.1:8123"));
        assert_eq!(raw.overrides.as_deref(), Some("localhost"));
        assert!(proxy("ProxyAutoDiscoveryEnable : 1").autoconfig.is_some());
    }
    #[test]
    fn socket_list_tracks_remote_owner_and_ipv6() {
        let v = tcp("p123\nn127.0.0.1:8123->192.0.2.2:443\np234\nn[::1]:345->[2001:db8::1]:443");
        assert_eq!(v.len(), 2);
        assert_eq!(v[1].pid, 234);
        assert!(v[1].remote.is_ipv6());
    }
}

#[derive(Debug)]
struct UserProcess {
    pid: i32,
    parent: i32,
    exe: PathBuf,
}
fn user_processes() -> PlatformResult<Vec<UserProcess>> {
    use std::{ffi::OsString, os::unix::ffi::OsStringExt};
    unsafe extern "C" {
        fn geteuid() -> u32;
        fn proc_pidpath(pid: i32, buffer: *mut std::ffi::c_void, size: u32) -> i32;
    }
    let uid = unsafe { geteuid() }.to_string();
    let ps = read_command("/bin/ps", &["-U", &uid, "-o", "pid=,ppid="])?;
    Ok(ps
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let pid = fields.next()?.parse().ok()?;
            let parent = fields.next()?.parse().ok()?;
            // ps comm may contain the launcher symlink, or a truncated name.
            // proc_pidpath returns the active image used by the kernel signal check.
            let mut path = [0u8; 4096];
            if unsafe { proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) } <= 0 {
                return None;
            }
            let end = path.iter().position(|byte| *byte == 0)?;
            Some(UserProcess {
                pid,
                parent,
                exe: PathBuf::from(OsString::from_vec(path[..end].to_vec())),
            })
        })
        .collect())
}
fn stop_process(process: &UserProcess, orphan: bool) -> PlatformResult<Option<ProcessIdentity>> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    unsafe extern "C" {
        fn nova_stop_owned_process(
            pid: i32,
            exe: *const std::ffi::c_char,
            orphan: i32,
            started: *mut u64,
        ) -> i32;
    }
    let exe = CString::new(process.exe.as_os_str().as_bytes())
        .map_err(|_| PlatformError::InvalidInput("无效进程路径".into()))?;
    let mut started = 0;
    let result = unsafe {
        nova_stop_owned_process(process.pid, exe.as_ptr(), i32::from(orphan), &mut started)
    };
    match result {
        0 => Ok(Some(ProcessIdentity {
            pid: process.pid as u32,
            start_time: started,
            exe_path: process.exe.to_string_lossy().into_owned(),
        })),
        3 => Ok(None), // ESRCH: process already exited.
        n => Err(PlatformError::Io(format!(
            "macOS 未确认进程 {} 退出（{}）",
            process.pid,
            std::io::Error::from_raw_os_error(n)
        ))),
    }
}

fn is_renderer_helper(exe: &Path, app: &Path) -> bool {
    if !exe.starts_with(app.join("Contents/Frameworks")) {
        return false;
    }
    let Some(name) = exe.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let Some(bin) = exe.parent() else {
        return false;
    };
    bin.ends_with("Contents/MacOS")
        && [
            " Helper",
            " Helper (Renderer)",
            " Helper (GPU)",
            " Helper (Plugin)",
        ]
        .iter()
        .any(|suffix| name.ends_with(suffix))
        && bin
            .parent()
            .and_then(Path::parent)
            .and_then(Path::file_stem)
            == exe.file_name()
}
/// Stop exact, revalidated executables owned by this user; callers must scope the client and action.
pub fn stop_selected(id: &str, cli: bool) -> PlatformResult<Vec<ProcessIdentity>> {
    let paths = if cli {
        MacPlatformDriver.discover_cli_exes(id)?
    } else {
        MacPlatformDriver.discover_agent_exes(id)?
    };
    let targets: Vec<_> = paths
        .into_iter()
        .filter_map(|p| fs::canonicalize(p).ok())
        .collect();
    stop_exact_executables(&targets)
}

fn stop_exact_executables(targets: &[PathBuf]) -> PlatformResult<Vec<ProcessIdentity>> {
    if targets.is_empty() {
        return Ok(vec![]);
    }
    let processes = user_processes()?;
    let mut stopped = Vec::new();
    for proc in &processes {
        if targets.contains(&proc.exe) {
            if let Some(result) = stop_process(proc, false)? {
                stopped.push(result);
            }
        }
    }
    Ok(stopped)
}

/// A successful signal is not a completed account switch. Include desktop renderer helpers;
/// do not kill an orphan or a new process just to make this check pass.
pub fn ensure_selected_stopped(id: &str, cli: bool) -> PlatformResult<()> {
    let paths = if cli {
        MacPlatformDriver.discover_cli_exes(id)?
    } else {
        MacPlatformDriver.discover_agent_exes(id)?
    };
    let paths: Vec<_> = paths
        .into_iter()
        .filter_map(|p| fs::canonicalize(p).ok())
        .collect();
    for _ in 0..25 {
        let active = user_processes()?.iter().any(|p| {
            paths.iter().any(|exe| {
                p.exe == *exe
                    || (!cli
                        && exe
                            .ancestors()
                            .find(|dir| dir.extension().is_some_and(|e| e == "app"))
                            .is_some_and(|app| is_renderer_helper(&p.exe, app)))
            })
        });
        if !active {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(80));
    }
    Err(PlatformError::Io(
        "旧 Claude 仍在运行，请保存任务并退出后重试；未切换出口或启动新账号".into(),
    ))
}

fn sweep_registered_orphans() -> PlatformResult<SweepReport> {
    let processes = user_processes()?;
    let mut report = SweepReport::default();
    let mut visited = std::collections::HashSet::new();
    for id in ["claude", "chatgpt", "antigravity"] {
        for target in MacPlatformDriver.discover_agent_exes(id)? {
            let Some(app) = target
                .ancestors()
                .find(|p| p.extension().is_some_and(|e| e == "app"))
            else {
                continue;
            };
            let target = fs::canonicalize(&target).unwrap_or(target.clone());
            if processes.iter().any(|p| p.exe == target) {
                continue;
            }
            for proc in &processes {
                if proc.parent != 1
                    || !is_renderer_helper(&proc.exe, app)
                    || !visited.insert(proc.pid)
                {
                    continue;
                }
                report.scanned += 1;
                // A client restarting between enumeration and signal keeps its helpers.
                if user_processes()?.iter().any(|p| p.exe == target) {
                    continue;
                }
                match stop_process(proc, true) {
                    Ok(Some(_)) => {
                        report.killed += 1;
                        report.desktop_killed += 1;
                    }
                    Ok(None) => {}
                    Err(e) => return Err(e),
                }
            }
        }
    }
    report.note = "仅检查已识别应用的孤立渲染辅助进程，已核对进程归属".into();
    Ok(report)
}

#[cfg(test)]
mod process_tests {
    use super::*;
    #[test]
    fn claude_switch_stop_scope_preserves_other_clients() {
        let root = std::env::temp_dir().join(format!(
            "nova-switch-process-{}",
            crate::crypto_win::random_hex(8).unwrap()
        ));
        fs::create_dir(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let chosen = root.join("chosen-client");
        let unrelated = root.join("other-client");
        fs::copy("/bin/sleep", &chosen).unwrap();
        fs::copy("/bin/sleep", &unrelated).unwrap();
        let mut old = Command::new(&chosen).arg("15").spawn().unwrap();
        let mut other = Command::new(&unrelated).arg("15").spawn().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(80));
        let outcome = stop_exact_executables(&[chosen]);
        let old_exited = old.try_wait().unwrap().is_some();
        let other_alive = other.try_wait().unwrap().is_none();
        let _ = old.kill();
        let _ = old.wait();
        let _ = other.kill();
        let _ = other.wait();
        fs::remove_dir_all(root).unwrap();
        assert_eq!(outcome.unwrap().len(), 1);
        assert!(old_exited && other_alive);
    }
    #[test]
    fn stops_only_the_owned_fixture_with_verified_path() {
        // This executable and process belong to this test; installed clients are never stopped.
        let dir = std::env::temp_dir().join(format!(
            "nova-stop-test-{}",
            crate::crypto_win::random_hex(8).unwrap()
        ));
        fs::create_dir(&dir).unwrap();
        let exe = dir.canonicalize().unwrap().join("local-fixture");
        fs::copy("/bin/sleep", &exe).unwrap();
        let launcher = dir.join("test-client");
        std::os::unix::fs::symlink(&exe, &launcher).unwrap();
        let mut child = Command::new(&launcher).arg("20").spawn().unwrap();
        let pid = child.id() as i32;
        let result = (|| {
            let p = user_processes()?
                .into_iter()
                .find(|p| p.pid == pid)
                .ok_or_else(|| PlatformError::Io("fixture missing".into()))?;
            let mismatch = UserProcess {
                pid,
                parent: p.parent,
                exe: dir.join("unrelated").join("local-fixture"),
            };
            assert!(stop_process(&mismatch, false).is_err());
            assert!(child.try_wait().unwrap().is_none());
            assert!(stop_process(&p, true).is_err());
            assert!(child.try_wait().unwrap().is_none());
            let terminated = stop_process(&p, false)?;
            assert_eq!(terminated.as_ref().map(|p| p.pid), Some(pid as u32));
            Ok::<_, PlatformError>(())
        })();
        if child.try_wait().unwrap().is_none() {
            let _ = child.kill();
        }
        let _ = child.wait();
        let _ = fs::remove_dir_all(dir);
        result.unwrap();
    }
    #[test]
    fn orphan_helper_requires_nested_bundle_and_exact_executable() {
        let app = Path::new("/Applications/Test.app");
        assert!(is_renderer_helper(&app.join("Contents/Frameworks/Test Helper (Renderer).app/Contents/MacOS/Test Helper (Renderer)"), app));
        assert!(!is_renderer_helper(
            &app.join("Contents/Frameworks/Test Helper.app/Contents/MacOS/Other Helper"),
            app
        ));
        assert!(!is_renderer_helper(
            Path::new("/private/tmp/Test Helper.app/Contents/MacOS/Test Helper"),
            app
        ));
    }
}
