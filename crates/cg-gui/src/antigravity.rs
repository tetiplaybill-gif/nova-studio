//! Antigravity quota per account, Gemini included (Google closed Gemini CLI sign-in for personal
//! plans, so Gemini quota now comes through Antigravity). Read from each running Antigravity's
//! own local language server, CodexBar's local source.
//!
//! NOVA only contacts 127.0.0.1. Each account's Antigravity reaches Google through its own
//! proxy (the 账号仓 launch passes `--proxy-server`), so reading quota never moves an account
//! to another IP. Which account a server belongs to comes from the `--user-data-dir` that the
//! 账号仓 launch gave its app, found on the server's own process ancestry.

use crate::usage::{Snapshot, Window};
use serde_json::Value;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};

const USER_STATUS: &str = "/exa.language_server_pb.LanguageServerService/GetUserStatus";
const QUOTA_SUMMARY: &str =
    "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary";
const BODY: &str = r#"{"metadata":{"ideName":"antigravity","extensionName":"antigravity","ideVersion":"unknown","locale":"en"}}"#;

#[derive(Clone, Debug, PartialEq)]
pub struct Proc {
    pub pid: u32,
    pub ppid: u32,
    pub cmd: String,
}

/// A running Antigravity language server and how to talk to it.
#[derive(Clone, PartialEq)]
pub struct Server {
    pub pid: u32,
    pub csrf: String,
    pub ext_port: Option<u16>,
    pub ext_csrf: Option<String>,
}

impl std::fmt::Debug for Server {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Server")
            .field("pid", &self.pid)
            .field("ext_port", &self.ext_port)
            .finish_non_exhaustive()
    }
}

/// Who a language server belongs to.
#[derive(Clone, Debug, PartialEq)]
pub enum Owner {
    /// Antigravity opened normally (no `--user-data-dir`): the system login.
    System,
    /// Opened inside this 账号仓.
    Vault(String),
    /// Some other custom profile: not attributed to anyone.
    Other,
}

/// `--name value` or `--name=value`.
pub fn flag(cmd: &str, name: &str) -> Option<String> {
    let mut parts = cmd.split_whitespace().map(|p| p.trim_matches('"'));
    while let Some(p) = parts.next() {
        if p == name {
            return parts
                .next()
                .filter(|v| !v.is_empty() && !v.starts_with("--"))
                .map(str::to_string);
        }
        if let Some(v) = p.strip_prefix(name).and_then(|r| r.strip_prefix('='))
            && !v.is_empty()
        {
            return Some(v.to_string());
        }
    }
    None
}

/// CodexBar's test: a `language_server…` executable from an Antigravity install.
pub fn is_language_server(cmd: &str) -> bool {
    let lower = cmd.to_ascii_lowercase();
    if !lower.contains("antigravity") {
        return false;
    }
    for needle in ["language_server", "language-server"] {
        let mut from = 0;
        while let Some(i) = lower[from..].find(needle) {
            let start = from + i;
            let before_ok = start > 0 && matches!(lower.as_bytes()[start - 1], b'/' | b'\\');
            let rest = &lower[start + needle.len()..];
            let tail = rest
                .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.'))
                .unwrap_or(rest.len());
            let suffix = &rest[..tail];
            let suffix_ok = suffix.is_empty()
                || suffix == ".exe"
                || (suffix.starts_with(['_', '-'])
                    && suffix
                        .trim_end_matches(".exe")
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'));
            if before_ok && suffix_ok {
                return true;
            }
            from = start + needle.len();
        }
    }
    false
}

pub fn server(p: &Proc) -> Option<Server> {
    if !is_language_server(&p.cmd) {
        return None;
    }
    Some(Server {
        pid: p.pid,
        csrf: flag(&p.cmd, "--csrf_token").or_else(|| local_csrf(p.pid))?,
        ext_port: flag(&p.cmd, "--extension_server_port").and_then(|v| v.parse().ok()),
        ext_csrf: flag(&p.cmd, "--extension_server_csrf_token"),
    })
}

/// Current macOS releases pass the local-server token in the child's environment instead
/// of argv. Only inspect an installed Antigravity language server owned by this user. The
/// token stays in memory and is sent only to that process's loopback listening sockets.
#[cfg(target_os = "macos")]
fn local_csrf(pid: u32) -> Option<String> {
    unsafe extern "C" {
        fn sysctl(
            name: *mut i32,
            len: u32,
            old: *mut std::ffi::c_void,
            old_len: *mut usize,
            new: *mut std::ffi::c_void,
            new_len: usize,
        ) -> i32;
        fn proc_pidpath(pid: i32, buffer: *mut std::ffi::c_void, size: u32) -> i32;
        fn getuid() -> u32;
    }
    let pid = i32::try_from(pid).ok().filter(|p| *p > 0)?;
    let uid = output(Command::new("/bin/ps").args(["-p", &pid.to_string(), "-o", "uid="]))?;
    if uid.trim().parse::<u32>().ok()? != unsafe { getuid() } {
        return None;
    }
    let mut path = vec![0u8; 4096];
    let n = unsafe { proc_pidpath(pid, path.as_mut_ptr().cast(), path.len() as u32) };
    if n <= 0 {
        return None;
    }
    let path = std::str::from_utf8(&path[..n as usize])
        .ok()?
        .trim_end_matches('\0');
    if !path.contains("/Antigravity.app/Contents/") || !is_language_server(path) {
        return None;
    }
    let mut mib = [1, 49, pid]; // CTL_KERN, KERN_PROCARGS2
    let mut bytes = vec![0u8; 1024 * 1024];
    let mut len = bytes.len();
    let result = unsafe {
        sysctl(
            mib.as_mut_ptr(),
            3,
            bytes.as_mut_ptr().cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    let token = if result == 0 && len <= bytes.len() {
        csrf_from_procargs(&bytes[..len])
    } else {
        None
    };
    bytes.fill(0);
    token
}

#[cfg(not(target_os = "macos"))]
fn local_csrf(_pid: u32) -> Option<String> {
    None
}

/// KERN_PROCARGS2: native argc, executable + NUL padding, argc arguments, environment.
#[cfg(any(target_os = "macos", test))]
fn csrf_from_procargs(bytes: &[u8]) -> Option<String> {
    let argc = i32::from_ne_bytes(bytes.get(..4)?.try_into().ok()?);
    if !(1..=16384).contains(&argc) {
        return None;
    }
    let mut pos = 4 + bytes.get(4..)?.iter().position(|b| *b == 0)? + 1;
    while bytes.get(pos) == Some(&0) {
        pos += 1;
    }
    for _ in 0..argc {
        pos += bytes.get(pos..)?.iter().position(|b| *b == 0)? + 1;
    }
    let prefix = b"ANTIGRAVITY_SERVER_CSRF_TOKEN=";
    bytes.get(pos..)?.split(|b| *b == 0).find_map(|part| {
        let token = part.strip_prefix(prefix)?;
        if token.is_empty()
            || token.len() > 4096
            || !token.iter().all(|b| (0x21..=0x7e).contains(b))
        {
            return None;
        }
        std::str::from_utf8(token).ok().map(str::to_string)
    })
}

/// Whether `cmd` carries exactly `--user-data-dir=<dir>` (with optional quotes around value or flag).
fn has_user_data_dir(cmd: &str, dir: &str, fold_case: bool) -> bool {
    let (cmd, dir) = if fold_case {
        (cmd.to_lowercase(), dir.to_lowercase())
    } else {
        (cmd.to_string(), dir.to_string())
    };
    for quoted in [false, true] {
        let needle = if quoted {
            format!("--user-data-dir=\"{dir}\"")
        } else {
            format!("--user-data-dir={dir}")
        };
        let hit = cmd.match_indices(&needle).any(|(i, _)| {
            let before_ok =
                i == 0 || matches!(cmd[..i].chars().next_back(), Some(' ' | '"' | '\t'));
            let after_ok = if quoted {
                matches!(
                    cmd[i + needle.len()..].chars().next(),
                    None | Some(' ' | '\t')
                )
            } else {
                matches!(
                    cmd[i + needle.len()..].chars().next(),
                    None | Some(' ' | '"' | '\t')
                )
            };
            before_ok && after_ok
        });
        if hit {
            return true;
        }
    }
    false
}

/// Walks the server's ancestry (Electron children carry the main window's flags) and matches
/// the first `--user-data-dir` against each account's Antigravity folder.
pub fn owner(procs: &[Proc], pid: u32, dirs: &[(String, String)], fold_case: bool) -> Owner {
    let mut current = pid;
    for _ in 0..16 {
        let Some(p) = procs.iter().find(|p| p.pid == current) else {
            break;
        };
        if p.cmd.contains("--user-data-dir") {
            return dirs
                .iter()
                .find(|(_, dir)| has_user_data_dir(&p.cmd, dir, fold_case))
                .map(|(id, _)| Owner::Vault(id.clone()))
                .unwrap_or(Owner::Other);
        }
        if p.ppid == 0 || p.ppid == p.pid {
            break;
        }
        current = p.ppid;
    }
    Owner::System
}

// ---------------------------------------------------------------- parsing

fn code_ok(v: &Value) -> Result<(), String> {
    match v.get("code") {
        None | Some(Value::Null) => Ok(()),
        Some(Value::Number(n)) if n.as_i64() == Some(0) => Ok(()),
        Some(Value::String(s))
            if matches!(s.to_ascii_lowercase().as_str(), "ok" | "success" | "0") =>
        {
            Ok(())
        }
        Some(other) => Err(format!("Antigravity 返回错误（{other}）")),
    }
}

fn text<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .filter_map(|k| v.get(*k).and_then(Value::as_str))
        .map(str::trim)
        .find(|s| !s.is_empty())
}

fn reset_secs(v: Option<&Value>) -> Option<i64> {
    let s = v?.as_str()?.trim();
    chrono::DateTime::parse_from_rfc3339(s)
        .map(|d| d.timestamp())
        .ok()
        .or_else(|| s.parse::<f64>().ok().map(|x| x as i64))
}

fn window(title: String, remaining: f64, reset: Option<i64>) -> Window {
    Window {
        title,
        used: ((1.0 - remaining) * 100.0).clamp(0.0, 100.0),
        resets_at: reset,
        window_mins: None,
        session: false,
    }
}

fn family(title: &str) -> &'static str {
    let t = title.to_ascii_lowercase();
    if t.contains("gemini") {
        "gemini"
    } else if t.contains("claude") {
        "claude"
    } else if t.contains("gpt") {
        "gpt"
    } else {
        "other"
    }
}

/// Keep every reported quota, including unused families; zero use is still real data.
fn arrange(mut rows: Vec<Window>) -> Vec<Window> {
    let mut seen = std::collections::HashSet::new();
    rows.retain(|w| seen.insert(w.title.clone()));
    rows.sort_by_key(|w| (family(&w.title) != "gemini", family(&w.title)));
    rows
}

/// `GetUserStatus`: account, plan and per-model quota.
pub fn parse_user_status(body: &str, now: i64) -> Result<Snapshot, String> {
    let v: Value =
        serde_json::from_str(body).map_err(|_| "Antigravity 额度无法读取".to_string())?;
    code_ok(&v)?;
    let us = v.get("userStatus").ok_or("Antigravity 未返回账户状态")?;
    let plan = us
        .get("userTier")
        .and_then(|t| text(t, &["name"]))
        .or_else(|| {
            us.pointer("/planStatus/planInfo").and_then(|p| {
                text(
                    p,
                    &[
                        "planDisplayName",
                        "displayName",
                        "productName",
                        "planName",
                        "planShortName",
                    ],
                )
            })
        })
        .map(str::to_string);
    let rows = us
        .pointer("/cascadeModelConfigData/clientModelConfigs")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let q = m.get("quotaInfo")?;
            let remaining = q.get("remainingFraction")?.as_f64()?;
            let label = text(m, &["label"])?.to_string();
            if !remaining.is_finite() || !(0.0..=1.0).contains(&remaining) {
                return None;
            }
            Some(window(label, remaining, reset_secs(q.get("resetTime"))))
        })
        .collect();
    Ok(Snapshot {
        email: text(us, &["email"]).map(str::to_string),
        plan,
        windows: arrange(rows),
        fetched_at: now,
        ..Snapshot::default()
    })
}

/// `RetrieveUserQuotaSummary`: grouped buckets (e.g. 5-hour / weekly) on newer plans. Empty when
/// the server has none.
pub fn parse_quota_summary(body: &str) -> Vec<Window> {
    let Ok(v) = serde_json::from_str::<Value>(body) else {
        return Vec::new();
    };
    if code_ok(&v).is_err() {
        return Vec::new();
    }
    let root = v.get("response").or_else(|| v.get("summary")).unwrap_or(&v);
    let mut rows = Vec::new();
    for g in root
        .get("groups")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let group = text(g, &["displayName", "name"]).unwrap_or("额度");
        for b in g
            .get("buckets")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if b.get("disabled").and_then(Value::as_bool) == Some(true) {
                continue;
            }
            let remaining = b
                .get("remainingFraction")
                .or_else(|| b.pointer("/remaining/remainingFraction"))
                .and_then(Value::as_f64);
            let (Some(remaining), Some(id)) = (remaining, text(b, &["bucketId", "id"])) else {
                continue;
            };
            if !remaining.is_finite() || !(0.0..=1.0).contains(&remaining) {
                continue;
            }
            let name = text(b, &["displayName", "name"]).unwrap_or(id);
            let title = if name.eq_ignore_ascii_case(group) {
                name.to_string()
            } else {
                format!("{group} · {name}")
            };
            rows.push(window(title, remaining, reset_secs(b.get("resetTime"))));
        }
    }
    arrange(rows)
}

// ---------------------------------------------------------------- system access

fn quiet(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.stdin(Stdio::null()).stderr(Stdio::null())
}

fn output(cmd: &mut Command) -> Option<String> {
    let out = quiet(cmd).output().ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

pub fn parse_ps(text: &str) -> Vec<Proc> {
    text.lines()
        .filter_map(|l| {
            fn token(s: &str) -> (&str, &str) {
                let s = s.trim_start();
                s.split_once(char::is_whitespace).unwrap_or((s, ""))
            }
            let (pid, rest) = token(l);
            let (ppid, cmd) = token(rest);
            Some(Proc {
                pid: pid.parse().ok()?,
                ppid: ppid.parse().ok()?,
                cmd: cmd.trim().to_string(),
            })
        })
        .collect()
}

pub fn parse_tabbed(text: &str) -> Vec<Proc> {
    text.lines()
        .filter_map(|l| {
            let mut it = l.splitn(3, '\t');
            Some(Proc {
                pid: it.next()?.trim().parse().ok()?,
                ppid: it.next()?.trim().parse().ok()?,
                cmd: it.next().unwrap_or("").trim().to_string(),
            })
        })
        .collect()
}

fn processes() -> Result<Vec<Proc>, String> {
    #[cfg(windows)]
    {
        // Keep intermediate parent processes so `owner()` ancestry walk still resolves if a
        // wrapper/shell process sits between Antigravity.exe and language_server.
        let script = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; \
            Get-CimInstance Win32_Process | \
            ForEach-Object { \"{0}`t{1}`t{2}\" -f $_.ProcessId,$_.ParentProcessId,($_.CommandLine -replace '[\\r\\n]+',' ') }";
        output(Command::new("powershell.exe").args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ]))
        .map(|t| parse_tabbed(&t))
        .ok_or_else(|| "无法列出正在运行的 Antigravity".into())
    }
    #[cfg(not(windows))]
    {
        output(Command::new("/bin/ps").args(["-axww", "-o", "pid=,ppid=,command="]))
            .map(|t| parse_ps(&t))
            .ok_or_else(|| "无法列出正在运行的 Antigravity".into())
    }
}

pub fn parse_lsof_ports(text: &str) -> Vec<u16> {
    let mut ports: Vec<u16> = text
        .lines()
        .filter(|l| l.contains("(LISTEN)"))
        .filter_map(|l| {
            let addr = l.split_whitespace().rev().nth(1)?;
            addr.rsplit_once(':')?.1.parse().ok()
        })
        .collect();
    ports.sort_unstable();
    ports.dedup();
    ports
}

pub fn parse_netstat_ports(text: &str, pid: u32) -> Vec<u16> {
    let mut ports: Vec<u16> = text
        .lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            if f.len() < 5 || !f[0].eq_ignore_ascii_case("tcp") || f[3] != "LISTENING" {
                return None;
            }
            if f[4].parse::<u32>().ok()? != pid {
                return None;
            }
            f[1].rsplit_once(':')?.1.parse().ok()
        })
        .collect();
    ports.sort_unstable();
    ports.dedup();
    ports
}

fn listening_ports(pid: u32) -> Vec<u16> {
    #[cfg(windows)]
    {
        output(Command::new("netstat").args(["-ano", "-p", "TCP"]))
            .map(|t| parse_netstat_ports(&t, pid))
            .unwrap_or_default()
    }
    #[cfg(not(windows))]
    {
        ["/usr/sbin/lsof", "/usr/bin/lsof"]
            .iter()
            .find(|p| std::path::Path::new(p).is_file())
            .and_then(|lsof| {
                output(Command::new(lsof).args([
                    "-nP",
                    "-iTCP",
                    "-sTCP:LISTEN",
                    "-a",
                    "-p",
                    &pid.to_string(),
                ]))
            })
            .map(|t| parse_lsof_ports(&t))
            .unwrap_or_default()
    }
}

/// One POST to the local server. The token goes through curl's stdin config, never the
/// command line. Self-signed TLS is accepted only because the host is fixed to 127.0.0.1.
fn post_local(scheme: &str, port: u16, path: &str, csrf: &str) -> Option<String> {
    use crate::account::{curl_program, curl_quote};
    let url = format!("{scheme}://127.0.0.1:{port}{path}");
    let mut cfg = format!(
        "url = {}\nsilent\nmax-time = 6\nconnect-timeout = 2\nnoproxy = \"*\"\nproto = \"=http,https\"\ninsecure\nwrite-out = \"\\n%{{http_code}}\"\n",
        curl_quote(&url)
    );
    for h in [
        "Content-Type: application/json".to_string(),
        "Connect-Protocol-Version: 1".to_string(),
        format!("X-Codeium-Csrf-Token: {csrf}"),
    ] {
        cfg.push_str(&format!("header = {}\n", curl_quote(&h)));
    }
    cfg.push_str(&format!("data = {}\n", curl_quote(BODY)));
    let mut cmd = Command::new(curl_program());
    cmd.args(["-q", "-K", "-"]).stdout(Stdio::piped());
    for var in [
        "http_proxy",
        "https_proxy",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "all_proxy",
    ] {
        cmd.env_remove(var);
    }
    let mut child = quiet(&mut cmd).stdin(Stdio::piped()).spawn().ok()?;
    child.stdin.take()?.write_all(cfg.as_bytes()).ok()?;
    let out = child.wait_with_output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let (body, code) = text.rsplit_once('\n')?;
    (code.trim() == "200").then(|| body.to_string())
}

/// Finds the endpoint that answers `GetUserStatus`, then adds the grouped summary if any.
fn read_server(s: &Server, now: i64) -> Result<Snapshot, String> {
    let mut targets: Vec<(&str, u16, &str)> = Vec::new();
    for port in listening_ports(s.pid) {
        targets.push(("https", port, s.csrf.as_str()));
        targets.push(("http", port, s.csrf.as_str()));
    }
    if let Some(port) = s.ext_port {
        if let Some(t) = s.ext_csrf.as_deref() {
            targets.push(("http", port, t));
        }
        targets.push(("http", port, s.csrf.as_str()));
    }
    let mut last = "Antigravity 尚未就绪，稍后自动重试".to_string();
    for (scheme, port, csrf) in targets {
        let Some(body) = post_local(scheme, port, USER_STATUS, csrf) else {
            continue;
        };
        match parse_user_status(&body, now) {
            Ok(mut snap) => {
                if let Some(summary) = post_local(scheme, port, QUOTA_SUMMARY, csrf) {
                    let grouped = parse_quota_summary(&summary);
                    if !grouped.is_empty() {
                        snap.windows = grouped;
                    }
                }
                if !snap.windows.is_empty() {
                    return Ok(snap);
                }
                last = "Antigravity 已连接，但尚未返回额度；请在客户端确认登录后刷新".into();
            }
            Err(e) => last = e,
        }
    }
    Err(last)
}

pub type Readings = Vec<(Owner, Result<Snapshot, String>)>;

/// Quota for every running Antigravity, by owner. `dirs` maps each 账号仓 id to its
/// Antigravity folder. Accounts whose Antigravity is closed are simply absent.
pub fn read_all(dirs: &[(String, PathBuf)], now: i64) -> Result<Readings, String> {
    let procs = processes()?;
    let dirs: Vec<(String, String)> = dirs
        .iter()
        .map(|(id, d)| (id.clone(), d.to_string_lossy().into_owned()))
        .collect();
    let mut out: Vec<(Owner, Result<Snapshot, String>)> = Vec::new();
    for p in procs.iter().filter(|p| is_language_server(&p.cmd)) {
        let who = owner(&procs, p.pid, &dirs, cfg!(windows));
        if who == Owner::Other {
            continue;
        }
        let read = server(p)
            .ok_or_else(|| {
                "Antigravity 已运行，但无法取得本地服务授权；请在同一系统用户下重新打开客户端后刷新"
                    .to_string()
            })
            .and_then(|s| read_server(&s, now));
        match out.iter_mut().find(|(o, _)| *o == who) {
            // Several windows of one account: keep the reading with the most quota rows.
            Some((_, prev)) => {
                let better = match (&*prev, &read) {
                    (Err(_), Ok(_)) => true,
                    (Ok(a), Ok(b)) => b.windows.len() > a.windows.len(),
                    _ => false,
                };
                if better {
                    *prev = read;
                }
            }
            None => out.push((who, read)),
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Opt-in, read-only local quota acceptance; no generation requests or raw responses.
    #[test]
    #[ignore]
    fn real_antigravity_usage() {
        let readings = read_all(&[], crate::usage::now()).unwrap();
        assert!(!readings.is_empty(), "no running local Antigravity server");
        for (_, result) in readings {
            let snapshot = result.unwrap();
            assert!(!snapshot.windows.is_empty(), "no quota returned");
            println!(
                "LIVE_ANTIGRAVITY_USAGE: ok, {} quota windows, identity={}, plan={}",
                snapshot.windows.len(),
                snapshot.email.is_some(),
                snapshot.plan.is_some()
            );
        }
    }

    const LS_MAC: &str = "/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm --enable_lsp --csrf_token 1f2e-aa --extension_server_port 53110 --extension_server_csrf_token 9c9c --app_data_dir antigravity";

    #[test]
    fn finds_language_servers_and_flags() {
        let p = Proc {
            pid: 9,
            ppid: 5,
            cmd: LS_MAC.into(),
        };
        let s = server(&p).unwrap();
        assert_eq!(s.csrf, "1f2e-aa");
        assert_eq!(s.ext_port, Some(53110));
        assert_eq!(s.ext_csrf.as_deref(), Some("9c9c"));
        let win = r#""C:\Users\王\AppData\Local\Programs\Antigravity\resources\app\extensions\antigravity\bin\language_server_windows_x64.exe" --csrf_token=abc"#;
        assert_eq!(
            server(&Proc {
                pid: 1,
                ppid: 0,
                cmd: win.into()
            })
            .unwrap()
            .csrf,
            "abc"
        );
        // Not a language server, or not Antigravity's, or no token.
        assert!(!is_language_server(
            "/Applications/Antigravity.app/Contents/MacOS/Electron"
        ));
        assert!(!is_language_server(
            "/usr/bin/my_language_server_wrapper.sh x"
        ));
        assert!(!is_language_server(
            "/opt/other/bin/language_server --csrf_token x"
        ));
        assert!(
            server(&Proc {
                pid: 1,
                ppid: 0,
                cmd: LS_MAC.replace("--csrf_token 1f2e-aa", "")
            })
            .is_none()
        );
    }

    #[test]
    fn owner_follows_user_data_dir_up_the_tree() {
        let ws = "/Users/w/Library/Application Support/NOVA Guard/Workspaces/work/Antigravity";
        let procs = vec![
            Proc {
                pid: 1,
                ppid: 0,
                cmd: "launchd".into(),
            },
            Proc {
                pid: 100,
                ppid: 1,
                cmd: format!(
                    "/Applications/Antigravity.app/Contents/MacOS/Electron --user-data-dir={ws} --extensions-dir={ws}/extensions"
                ),
            },
            Proc {
                pid: 101,
                ppid: 100,
                cmd: format!("Antigravity Helper (Plugin) --type=utility --user-data-dir={ws}"),
            },
            Proc {
                pid: 102,
                ppid: 101,
                cmd: LS_MAC.into(),
            },
            Proc {
                pid: 200,
                ppid: 1,
                cmd: "/Applications/Antigravity.app/Contents/MacOS/Electron".into(),
            },
            Proc {
                pid: 202,
                ppid: 200,
                cmd: LS_MAC.into(),
            },
            Proc {
                pid: 300,
                ppid: 1,
                cmd: format!("Electron --user-data-dir={ws}2"),
            },
            Proc {
                pid: 302,
                ppid: 300,
                cmd: LS_MAC.into(),
            },
        ];
        let dirs = vec![("work".to_string(), ws.to_string())];
        assert_eq!(
            owner(&procs, 102, &dirs, false),
            Owner::Vault("work".into())
        );
        assert_eq!(owner(&procs, 202, &dirs, false), Owner::System);
        // A longer path that merely starts with the account folder is someone else.
        assert_eq!(owner(&procs, 302, &dirs, false), Owner::Other);
        let win = vec![
            Proc { pid: 10, ppid: 4, cmd: r#""C:\P\Antigravity.exe" "--user-data-dir=C:\Users\W\AppData\Local\NovaGuard\Vaults\home\antigravity_ide""#.into() },
            Proc { pid: 11, ppid: 10, cmd: LS_MAC.into() },
            Proc { pid: 20, ppid: 4, cmd: r#""C:\P\Antigravity.exe" --user-data-dir="C:\Users\W\AppData\Local\NovaGuard\Vaults\home\antigravity_ide""#.into() },
            Proc { pid: 21, ppid: 20, cmd: r#"C:\Windows\System32\cmd.exe /c language_server"#.into() },
            Proc { pid: 22, ppid: 21, cmd: LS_MAC.into() },
        ];
        let wdirs = vec![(
            "home".to_string(),
            r"c:\users\w\appdata\local\novaguard\vaults\home\antigravity_ide".to_string(),
        )];
        assert_eq!(owner(&win, 11, &wdirs, true), Owner::Vault("home".into()));
        assert_eq!(owner(&win, 22, &wdirs, true), Owner::Vault("home".into()));
    }

    #[test]
    fn parses_user_status_gemini_first_and_keeps_untouched_families() {
        let body = r#"{"userStatus":{"email":"a@b.com","userTier":{"name":"Google AI Pro"},
          "planStatus":{"planInfo":{"planDisplayName":"Pro"}},
          "cascadeModelConfigData":{"clientModelConfigs":[
            {"label":"Claude Sonnet 4.5","modelOrAlias":{"model":"c"},"quotaInfo":{"remainingFraction":1.0,"resetTime":"2026-12-01T00:00:00Z"}},
            {"label":"Gemini 3 Pro","modelOrAlias":{"model":"g"},"quotaInfo":{"remainingFraction":0.25,"resetTime":"2026-12-01T05:00:00Z"}},
            {"label":"Gemini 3 Flash","modelOrAlias":{"model":"f"},"quotaInfo":{"remainingFraction":1.0}},
            {"label":"No quota","modelOrAlias":{"model":"n"}}
          ]}}}"#;
        let s = parse_user_status(body, 7).unwrap();
        assert_eq!(s.email.as_deref(), Some("a@b.com"));
        assert_eq!(s.plan.as_deref(), Some("Google AI Pro"));
        let titles: Vec<_> = s.windows.iter().map(|w| w.title.as_str()).collect();
        assert_eq!(
            titles,
            ["Gemini 3 Pro", "Gemini 3 Flash", "Claude Sonnet 4.5"]
        );
        assert!((s.windows[0].used - 75.0).abs() < 1e-9);
        assert_eq!(s.windows[0].resets_at, Some(1_796_101_200));
        assert!(parse_user_status(r#"{"code":"permission_denied"}"#, 0).is_err());
    }

    #[test]
    fn parses_grouped_summary() {
        let body = r#"{"response":{"groups":[{"displayName":"Gemini","buckets":[
            {"bucketId":"g5h","displayName":"5 小时","remainingFraction":0.5},
            {"bucketId":"gw","displayName":"每周","remaining":{"remainingFraction":0.9}},
            {"bucketId":"off","displayName":"x","remainingFraction":0.1,"disabled":true}]}]}}"#;
        let w = parse_quota_summary(body);
        let titles: Vec<_> = w.iter().map(|w| w.title.as_str()).collect();
        assert_eq!(titles, ["Gemini · 5 小时", "Gemini · 每周"]);
        assert!(parse_quota_summary("{}").is_empty());
    }

    #[test]
    fn parses_process_and_port_listings() {
        let ps = "  1     0 launchd\n 102   101 /x/language_server --csrf_token t\n";
        let p = parse_ps(ps);
        assert_eq!(
            p[1],
            Proc {
                pid: 102,
                ppid: 101,
                cmd: "/x/language_server --csrf_token t".into()
            }
        );
        assert_eq!(parse_tabbed("5\t4\tC:\\a b.exe --x\n6\t5\t\n").len(), 2);
        let lsof = "COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\nlanguage 102 w 10u IPv4 0x1 0t0 TCP 127.0.0.1:53120 (LISTEN)\nlanguage 102 w 11u IPv6 0x2 0t0 TCP [::1]:53121 (LISTEN)\n";
        assert_eq!(parse_lsof_ports(lsof), [53120, 53121]);
        let ns = "  TCP    127.0.0.1:53120   0.0.0.0:0   LISTENING   102\n  TCP    127.0.0.1:9   0.0.0.0:0   LISTENING   7\n  TCP    127.0.0.1:53999   127.0.0.1:1   ESTABLISHED   102\n";
        assert_eq!(parse_netstat_ports(ns, 102), [53120]);
    }

    #[test]
    fn procargs_reads_only_environment_and_rejects_malformed_records() {
        let mut bytes = 3i32.to_ne_bytes().to_vec();
        bytes.extend_from_slice(b"/Applications/Antigravity.app/Contents/Resources/bin/language_server\0\0\0language_server\0--standalone\0\0PATH=/bin\0ANTIGRAVITY_SERVER_CSRF_TOKEN=local-test-token\0\0");
        assert_eq!(
            csrf_from_procargs(&bytes).as_deref(),
            Some("local-test-token")
        );
        assert!(csrf_from_procargs(&bytes[..20]).is_none());
        let mut arg_only = 2i32.to_ne_bytes().to_vec();
        arg_only.extend_from_slice(
            b"/bin/app\0app\0ANTIGRAVITY_SERVER_CSRF_TOKEN=argument-not-env\0PATH=/bin\0",
        );
        assert!(csrf_from_procargs(&arg_only).is_none());
        let mut bad = bytes.clone();
        bad[..4].copy_from_slice(&(-1i32).to_ne_bytes());
        assert!(csrf_from_procargs(&bad).is_none());
        assert!(
            !format!(
                "{:?}",
                Server {
                    pid: 1,
                    csrf: "secret".into(),
                    ext_port: None,
                    ext_csrf: Some("private".into())
                }
            )
            .contains("secret")
        );
    }
}
