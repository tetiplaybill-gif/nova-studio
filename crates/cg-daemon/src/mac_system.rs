//! NOVA Guard system component (root LaunchDaemon) and the user-session client helpers.
//!
//! The daemon exposes exactly two privileged operations to the installing user:
//! loading NOVA's own `pf` anchor (QUIC / DNS / IPv6 blocking and the kill switch) and
//! setting the system time zone. Everything else stays in the per-user host.
use cg_protocol::mac_system::{
    FilterPlan, SystemRequest, SystemResponse, ANCHOR, PROTOCOL, SOCKET, STATE_DIR,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, BufRead, BufReader, Read, Write},
    os::unix::{
        fs::PermissionsExt,
        io::AsRawFd,
        net::{UnixListener, UnixStream},
    },
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};

unsafe extern "C" {
    fn geteuid() -> u32;
    fn getpeereid(s: i32, uid: *mut u32, gid: *mut u32) -> i32;
}

const ZONEINFO: &str = "/var/db/timezone/zoneinfo";
const AUTO_TZ_PREFS: &str = "/Library/Preferences/com.apple.timezone.auto";

#[derive(Default, Serialize, Deserialize)]
struct State {
    plan: FilterPlan,
    token: Option<String>,
}

fn state_path() -> std::path::PathBuf {
    Path::new(STATE_DIR).join("state.json")
}
fn load_state() -> State {
    fs::read(state_path())
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}
fn save_state(s: &State) {
    if let Ok(b) = serde_json::to_vec(s) {
        let tmp = state_path().with_extension("tmp");
        if fs::write(&tmp, b).is_ok() {
            let _ = fs::rename(tmp, state_path());
        }
    }
}

fn run(cmd: &str, args: &[&str], stdin: Option<&str>) -> io::Result<(bool, String)> {
    let mut child = Command::new(cmd)
        .args(args)
        .stdin(if stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    if let (Some(text), Some(mut pipe)) = (stdin, child.stdin.take()) {
        pipe.write_all(text.as_bytes())?;
    }
    let out = child.wait_with_output()?;
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(&out.stderr));
    Ok((out.status.success(), text))
}

/// Rules for NOVA's anchor. Local, LAN, link-local, multicast and the 198.18/15 range
/// used by proxy TUN "fake IP" DNS stay reachable so local proxies keep working.
pub(crate) fn render_rules(plan: &FilterPlan) -> String {
    let mut r = String::from(
        "table <nova_local> const { 127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, \
169.254.0.0/16, 100.64.0.0/10, 198.18.0.0/15, 224.0.0.0/4, 255.255.255.255/32, \
::1, fe80::/10, fc00::/7, ff00::/8 }\npass out quick on lo0 all\n",
    );
    if plan.cut {
        r.push_str("block drop out quick from any to ! <nova_local>\n");
    }
    if plan.quic {
        r.push_str("block drop out quick proto udp from any to ! <nova_local> port 443\n");
    }
    if plan.dns {
        r.push_str(
            "block drop out quick proto { tcp udp } from any to ! <nova_local> port { 53 853 }\n",
        );
    }
    if plan.ipv6 {
        r.push_str("block drop out quick inet6 from any to ! <nova_local>\n");
    }
    r
}

fn pf_enabled() -> bool {
    run("/sbin/pfctl", &["-s", "info"], None)
        .is_ok_and(|(ok, t)| ok && t.contains("Status: Enabled"))
}

fn checked_pf(args: &[&str]) -> io::Result<String> {
    let (ok, output) = run("/sbin/pfctl", args, None)?;
    if !ok {
        return Err(io::Error::other(
            "macOS 未完成防火墙操作，保护状态未更新，请检查系统组件",
        ));
    }
    Ok(output)
}

/// The stock /etc/pf.conf evaluates `anchor "com.apple/*"`. Load it only when no main
/// ruleset is present at all, so rules installed by other software are never replaced.
fn ensure_main_ruleset() -> io::Result<()> {
    let (ok, rules) = run("/sbin/pfctl", &["-s", "rules"], None)?;
    if !needs_default_ruleset(ok, &rules)? {
        return Ok(());
    }
    let (ok, out) = run("/sbin/pfctl", &["-f", "/etc/pf.conf"], None)?;
    if ok {
        Ok(())
    } else {
        Err(io::Error::other(format!(
            "加载系统默认 pf 规则失败：{}",
            out.trim()
        )))
    }
}

fn needs_default_ruleset(query_ok: bool, rules: &str) -> io::Result<bool> {
    if !query_ok {
        return Err(io::Error::other(
            "无法读取现有 pf 规则，已保留原规则并停止加载",
        ));
    }
    if rules.contains("anchor \"com.apple/*\"") {
        return Ok(false);
    }
    let has_rules = rules
        .lines()
        .any(|l| !l.trim().is_empty() && !l.contains("ALTQ"));
    if has_rules {
        return Err(io::Error::other(
            "pf 的主规则已被其他软件接管（缺少 com.apple 锚点），为避免覆盖其规则未加载 NOVA 规则",
        ));
    }
    Ok(true)
}

fn apply(state: &mut State, plan: FilterPlan) -> io::Result<()> {
    if plan.is_empty() {
        checked_pf(&["-a", ANCHOR, "-F", "all"])?;
        if let Some(token) = state.token.as_deref() {
            checked_pf(&["-X", token])?;
            state.token = None;
        }
    } else {
        ensure_main_ruleset()?;
        let (ok, out) = run(
            "/sbin/pfctl",
            &["-a", ANCHOR, "-f", "-"],
            Some(&render_rules(&plan)),
        )?;
        if !ok {
            return Err(io::Error::other(format!("pf 规则加载失败：{}", out.trim())));
        }
        if state.token.is_none() || !pf_enabled() {
            let out = checked_pf(&["-E"])?;
            state.token = out
                .lines()
                .find_map(|l| l.split_once("Token :").map(|(_, t)| t.trim().to_owned()))
                .filter(|t| !t.is_empty());
            if !pf_enabled() {
                return Err(io::Error::other("无法启用 macOS pf 防火墙"));
            }
        }
        if plan.cut && !state.plan.cut {
            // Connections already tracked by pf would otherwise survive the kill switch.
            checked_pf(&["-F", "states"])?;
        }
    }
    state.plan = plan;
    save_state(state);
    Ok(())
}

fn valid_zone(name: &str) -> bool {
    !name.is_empty()
        && name.len() < 64
        && !name.starts_with('/')
        && !name
            .split('/')
            .any(|p| p.is_empty() || p == "." || p == "..")
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "/_+-".contains(c))
        && Path::new(ZONEINFO).join(name).is_file()
}

pub(crate) fn current_zone() -> String {
    fs::read_link("/etc/localtime")
        .ok()
        .and_then(|p| {
            p.to_str()
                .and_then(|s| s.split("zoneinfo/").nth(1))
                .map(str::to_owned)
        })
        .unwrap_or_default()
}

fn auto_timezone() -> Option<bool> {
    run(
        "/usr/bin/defaults",
        &["read", AUTO_TZ_PREFS, "Active"],
        None,
    )
    .ok()
    .filter(|(ok, _)| *ok)
    .map(|(_, t)| t.trim() == "1")
}

fn set_zone(name: &str, auto_location: bool) -> io::Result<()> {
    if !valid_zone(name) {
        return Err(io::Error::other(format!("无效的时区：{name}")));
    }
    let flag = if auto_location { "true" } else { "false" };
    let _ = run(
        "/usr/bin/defaults",
        &["write", AUTO_TZ_PREFS, "Active", "-bool", flag],
        None,
    );
    if current_zone() != name {
        let _ = run("/usr/sbin/systemsetup", &["-settimezone", name], None);
    }
    if current_zone() != name {
        // Same change systemsetup makes; used when it is unavailable on this macOS.
        let target = Path::new(ZONEINFO).join(name);
        let tmp = Path::new("/etc/.localtime.nova");
        let _ = fs::remove_file(tmp);
        std::os::unix::fs::symlink(&target, tmp)?;
        fs::rename(tmp, "/etc/localtime")?;
        let _ = run(
            "/usr/bin/notifyutil",
            &["-p", "com.apple.system.timezone"],
            None,
        );
    }
    if current_zone() == name {
        Ok(())
    } else {
        Err(io::Error::other("系统未接受新的时区设置"))
    }
}

fn status(state: &State, message: String) -> SystemResponse {
    SystemResponse {
        ok: true,
        message,
        protocol: PROTOCOL,
        version: env!("CARGO_PKG_VERSION").into(),
        applied: state.plan,
        pf_enabled: pf_enabled(),
        timezone: current_zone(),
        auto_timezone: auto_timezone(),
    }
}

fn serve(stream: UnixStream, owner: u32, state: &mut State) -> io::Result<()> {
    let (mut uid, mut gid) = (u32::MAX, u32::MAX);
    if unsafe { getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) } != 0
        || (uid != owner && uid != 0)
    {
        return Ok(());
    }
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut line = String::new();
    BufReader::new((&stream).take(64 * 1024)).read_line(&mut line)?;
    let reply = match serde_json::from_str::<SystemRequest>(&line) {
        Err(_) => SystemResponse {
            message: "无法识别的请求".into(),
            ..Default::default()
        },
        Ok(SystemRequest::Status) => status(state, String::new()),
        Ok(SystemRequest::Filter { plan }) => match apply(state, plan) {
            Ok(()) => status(state, "规则已生效".into()),
            Err(e) => SystemResponse {
                message: e.to_string(),
                ..status(state, String::new())
            }
            .failed(),
        },
        Ok(SystemRequest::Timezone {
            name,
            auto_location,
        }) => match set_zone(&name, auto_location) {
            Ok(()) => status(state, format!("系统时区已设为 {name}")),
            Err(e) => SystemResponse {
                message: e.to_string(),
                ..status(state, String::new())
            }
            .failed(),
        },
    };
    let mut out = serde_json::to_string(&reply).map_err(io::Error::other)?;
    out.push('\n');
    (&stream).write_all(out.as_bytes())
}

trait Failed {
    fn failed(self) -> Self;
}
impl Failed for SystemResponse {
    fn failed(mut self) -> Self {
        self.ok = false;
        self
    }
}

/// Entry point for `nova-guard-macos --system` (launchd, root).
pub fn run_system() -> io::Result<()> {
    if unsafe { geteuid() } != 0 {
        return Err(io::Error::other("系统组件必须由 launchd 以 root 身份运行"));
    }
    let owner: u32 = fs::read_to_string(Path::new(STATE_DIR).join("owner"))?
        .trim()
        .parse()
        .map_err(|_| io::Error::other("系统组件缺少有效的所属用户"))?;
    let mut state = load_state();
    // Only the boot-time kill switch survives a restart; other rules are re-sent by the
    // user's NOVA Guard while it runs.
    let boot = FilterPlan {
        cut: state.plan.boot_cut,
        boot_cut: state.plan.boot_cut,
        ..Default::default()
    };
    if let Err(e) = apply(&mut state, boot) {
        eprintln!("nova system: {e}");
    }
    let _ = fs::remove_file(SOCKET);
    let listener = UnixListener::bind(SOCKET)?;
    fs::set_permissions(SOCKET, fs::Permissions::from_mode(0o666))?;
    for stream in listener.incoming() {
        match stream {
            Ok(s) => {
                if let Err(e) = serve(s, owner, &mut state) {
                    eprintln!("nova system: {e}");
                }
            }
            Err(e) => eprintln!("nova system: {e}"),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn failed_pf_query_never_allows_loading_the_main_ruleset() {
        assert!(super::needs_default_ruleset(false, "").is_err());
        assert!(super::needs_default_ruleset(false, "anchor \"com.apple/*\"").is_err());
        assert!(super::needs_default_ruleset(true, "block drop all").is_err());
        assert!(!super::needs_default_ruleset(true, "anchor \"com.apple/*\"").unwrap());
        assert!(super::needs_default_ruleset(true, "").unwrap());
    }
    use super::*;
    #[test]
    fn rules_follow_the_plan() {
        let none = render_rules(&FilterPlan::default());
        assert!(!none.contains("block"));
        let all = render_rules(&FilterPlan {
            quic: true,
            dns: true,
            ipv6: true,
            cut: true,
            boot_cut: false,
        });
        assert_eq!(all.matches("block drop out quick").count(), 4);
        assert!(all.contains("port { 53 853 }"));
        assert!(all.contains("198.18.0.0/15"));
        let quic = render_rules(&FilterPlan {
            quic: true,
            ..Default::default()
        });
        assert!(quic.contains("proto udp from any to ! <nova_local> port 443"));
        assert!(!quic.contains("inet6 from"));
    }
    #[test]
    fn zone_names_are_validated() {
        assert!(!valid_zone("../../etc/passwd"));
        assert!(!valid_zone("/etc/localtime"));
        assert!(!valid_zone("America//X"));
        assert!(!valid_zone("America/Los Angeles"));
    }
}
