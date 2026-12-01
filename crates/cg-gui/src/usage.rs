//! AI usage cards: Claude and Codex plan limits plus local cost estimates.
//!
//! The data sources, windows, wording and pace maths follow the open-source CodexBar
//! project (MIT, see THIRD_PARTY_NOTICES.md) so the cards behave the same way, rebuilt in
//! Rust so macOS and Windows share one implementation.
//!
//! Every request to Anthropic or OpenAI goes through the proxy the guard has verified, never
//! directly, so reading usage cannot expose the machine's real address. Cost figures come
//! from the local Claude Code and Codex session logs and never leave the machine.
use crate::account::{curl_program, curl_quote};
use chrono::{DateTime, Local, NaiveDate, Utc};
use serde_json::Value;
use std::collections::HashSet;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Provider {
    Claude,
    Codex,
    /// Includes Gemini quota (read through Antigravity).
    Antigravity,
}

impl Provider {
    pub fn name(self) -> &'static str {
        match self {
            Provider::Claude => "Claude",
            Provider::Codex => "Codex",
            Provider::Antigravity => "Antigravity",
        }
    }
    /// Accent colours from CodexBar's provider branding.
    pub fn accent(self) -> u32 {
        match self {
            Provider::Claude => 0xCC7C5E,
            Provider::Codex => 0x49A3B0,
            Provider::Antigravity => 0x60BA7E,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Window {
    pub title: String,
    /// 0..=100, share of the window already used.
    pub used: f64,
    pub resets_at: Option<i64>,
    pub window_mins: Option<i64>,
    /// Session windows phrase the forecast as "projected empty".
    pub session: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ExtraUsage {
    pub used: f64,
    pub limit: f64,
    pub currency: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Snapshot {
    /// Read through the Claude Desktop app's claude.ai session (no Claude Code login here).
    pub via_desktop: bool,
    pub email: Option<String>,
    pub plan: Option<String>,
    pub windows: Vec<Window>,
    pub credits: Option<f64>,
    pub credits_unlimited: bool,
    pub extra: Option<ExtraUsage>,
    pub fetched_at: i64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct CostTotals {
    pub today_usd: f64,
    pub today_tokens: u64,
    pub month_usd: f64,
    pub month_tokens: u64,
    pub has_logs: bool,
}

pub fn now() -> i64 {
    Utc::now().timestamp()
}

// ---------------------------------------------------------------- formatting (CodexBar wording, zh-Hans)

/// "剩余 62%" / "已使用 38%" (`%.0f%% %@` → `%2$@ %1$.0f%%`).
pub fn percent_label(used: f64, show_used: bool) -> String {
    let (value, suffix) = if show_used {
        (used, "已使用")
    } else {
        (100.0 - used, "剩余")
    };
    let v = value.clamp(0.0, 100.0);
    if v > 0.0 && v < 1.0 {
        format!("{suffix} <1%")
    } else {
        format!("{suffix} {:.0}%", v)
    }
}

/// Fill width for the bar, matching the label.
pub fn fill_percent(used: f64, show_used: bool) -> f64 {
    (if show_used { used } else { 100.0 - used }).clamp(0.0, 100.0)
}

fn countdown_minutes(target: i64, now: i64) -> i64 {
    let secs = target - now;
    if secs < 1 {
        0
    } else {
        ((secs as f64) / 60.0).ceil().max(1.0) as i64
    }
}

/// Countdown without a preposition: "2小时 3分钟", "3天 4小时", "45分钟".
pub fn duration_text(total_minutes: i64) -> String {
    if total_minutes <= 0 {
        return "现在".into();
    }
    let days = total_minutes / (24 * 60);
    let hours = (total_minutes / 60) % 24;
    let minutes = total_minutes % 60;
    if days > 0 {
        if hours > 0 {
            return format!("{days}天 {hours}小时");
        }
        if minutes > 0 {
            return format!("{days}天 {minutes}分钟");
        }
        return format!("{days}天");
    }
    if hours > 0 {
        if minutes > 0 {
            return format!("{hours}小时 {minutes}分钟");
        }
        return format!("{hours}小时");
    }
    format!("{total_minutes}分钟")
}

/// "2小时 3分钟后重置" (`Resets in %@` → `%@后重置`).
pub fn reset_text(resets_at: Option<i64>, now: i64) -> Option<String> {
    let at = resets_at?;
    let mins = countdown_minutes(at, now);
    Some(if mins == 0 {
        "即将重置".into()
    } else {
        format!("{}后重置", duration_text(mins))
    })
}

/// "刚刚更新" / "5 分钟前更新" / "2 小时前更新".
pub fn updated_text(fetched_at: i64, now: i64) -> String {
    let age = (now - fetched_at).max(0);
    if age < 60 {
        "刚刚更新".into()
    } else if age < 3600 {
        format!("{} 分钟前更新", age / 60)
    } else {
        format!("{} 小时前更新", age / 3600)
    }
}

pub fn usd(value: f64) -> String {
    let v = (value * 100.0).round() / 100.0;
    let neg = v < 0.0;
    let whole = v.abs().trunc() as u64;
    let cents = ((v.abs() - v.abs().trunc()) * 100.0).round() as u64;
    let mut digits = whole.to_string();
    let mut grouped = String::new();
    while digits.len() > 3 {
        let tail = digits.split_off(digits.len() - 3);
        grouped = format!(",{tail}{grouped}");
    }
    format!(
        "{}${digits}{grouped}.{cents:02}",
        if neg { "-" } else { "" }
    )
}

/// CodexBar's compact token counts: 950, 1.2K, 45K, 3.2M, 1.1B.
pub fn tokens(value: u64) -> String {
    for (threshold, divisor, suffix) in [
        (999_500_000u64, 1e9, "B"),
        (999_500, 1e6, "M"),
        (1000, 1e3, "K"),
    ] {
        if value >= threshold {
            let scaled = value as f64 / divisor;
            let mut s = if scaled >= 10.0 {
                format!("{:.0}", scaled)
            } else {
                format!("{:.1}", scaled)
            };
            if s.ends_with(".0") {
                s.truncate(s.len() - 2);
            }
            return format!("{s}{suffix}");
        }
    }
    value.to_string()
}

pub fn cost_lines(c: &CostTotals) -> (String, String) {
    (
        format!(
            "今日：{} · {} token",
            usd(c.today_usd),
            tokens(c.today_tokens)
        ),
        format!(
            "近 30 天：{} · {} token",
            usd(c.month_usd),
            tokens(c.month_tokens)
        ),
    )
}

// ---------------------------------------------------------------- pace (CodexBar UsagePace)

#[derive(Clone, Debug, PartialEq)]
pub struct Pace {
    /// Expected used percent at this point of the window.
    pub expected: f64,
    /// Positive: using faster than an even rate.
    pub delta: f64,
    pub eta_secs: Option<f64>,
    pub lasts_to_reset: bool,
}

pub fn pace(w: &Window, now: i64) -> Option<Pace> {
    let resets = w.resets_at?;
    let minutes = w.window_mins.unwrap_or(if w.session { 300 } else { 10080 });
    if minutes <= 0 {
        return None;
    }
    let duration = (minutes * 60) as f64;
    let until = (resets - now) as f64;
    if until <= 0.0 || until > duration {
        return None;
    }
    let elapsed = (duration - until).clamp(0.0, duration);
    // CodexBar hides pace until 3% of the window has passed.
    if elapsed / duration < 0.03 {
        return None;
    }
    let expected = (elapsed / duration * 100.0).clamp(0.0, 100.0);
    let actual = w.used.clamp(0.0, 100.0);
    let delta = actual - expected;
    let (mut eta, mut lasts) = (None, false);
    if actual >= 100.0 {
        eta = Some(0.0);
    } else if actual > 0.0 {
        let rate = actual / elapsed;
        let candidate = (100.0 - actual) / rate;
        if candidate >= until {
            lasts = true
        } else {
            eta = Some(candidate)
        }
    } else {
        lasts = true;
    }
    Some(Pace {
        expected,
        delta,
        eta_secs: eta,
        lasts_to_reset: lasts,
    })
}

/// "余量 5% · 持续到重置", "超额 4% · 预计 2天 后耗尽", "节奏正常 · …".
pub fn pace_text(p: &Pace) -> String {
    if p.eta_secs == Some(0.0) && !p.lasts_to_reset {
        return "本周期额度已用完，等待重置".to_string();
    }
    let d = p.delta.abs().round() as i64;
    let stage = if d == 0 || p.delta.abs() <= 2.0 {
        "节奏正常".to_string()
    } else if p.delta > 0.0 {
        format!("超额 {d}%")
    } else {
        format!("余量 {d}%")
    };
    let right = if p.lasts_to_reset {
        Some("持续到重置".to_string())
    } else {
        p.eta_secs.map(|s| {
            let mins = (s / 60.0).ceil() as i64;
            if mins <= 0 {
                "即将耗尽".to_string()
            } else {
                format!("预计 {} 后耗尽", duration_text(mins))
            }
        })
    };
    match right {
        Some(r) => format!("{stage} · {r}"),
        None => stage,
    }
}

/// Pace marker position on the bar (same orientation as the fill) and whether it is a deficit.
pub fn pace_marker(p: &Pace, show_used: bool) -> (f64, bool) {
    let pos = if show_used {
        p.expected
    } else {
        100.0 - p.expected
    };
    (pos.clamp(0.0, 100.0), p.delta > 2.0)
}

// ---------------------------------------------------------------- HTTP through the verified proxy

fn get(
    url: &str,
    headers: &[(&str, String)],
    proxy: Option<&str>,
) -> Result<(u16, String), String> {
    let mut cfg = format!(
        "url = {}\nsilent\nshow-error\nmax-time = 25\nconnect-timeout = 10\nproto = \"=https\"\nwrite-out = \"\\n%{{http_code}}\"\n",
        curl_quote(url)
    );
    match proxy {
        Some(p) => cfg.push_str(&format!("proxy = {}\nnoproxy = \"\"\n", curl_quote(p))),
        None => cfg.push_str("noproxy = \"*\"\n"),
    }
    for (k, v) in headers {
        cfg.push_str(&format!("header = {}\n", curl_quote(&format!("{k}: {v}"))));
    }
    let mut cmd = Command::new(curl_program());
    cmd.args(["-q", "-K", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Never let an ambient proxy variable reroute the request around the verified path.
    for var in [
        "http_proxy",
        "https_proxy",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "all_proxy",
        "NO_PROXY",
        "no_proxy",
    ] {
        cmd.env_remove(var);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd.spawn().map_err(|e| format!("无法发起请求：{e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(cfg.as_bytes())
            .map_err(|e| format!("无法发起请求：{e}"))?;
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("请求失败：{e}"))?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let (body, code) = text.rsplit_once('\n').unwrap_or(("", text.as_str()));
    match code.trim().parse::<u16>() {
        Ok(status) if status > 0 => Ok((status, body.to_string())),
        _ => Err("网络请求失败，请检查代理是否可用".into()),
    }
}

fn home() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE").map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

pub fn codex_home() -> Option<PathBuf> {
    match std::env::var_os("CODEX_HOME") {
        Some(v) if !v.is_empty() => Some(PathBuf::from(v)),
        _ => home().map(|h| h.join(".codex")),
    }
}

fn claude_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(v) = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|v| !v.is_empty()) {
        for part in std::env::split_paths(&v) {
            dirs.push(part);
        }
    }
    if let Some(h) = home() {
        dirs.push(h.join(".claude"));
        dirs.push(h.join(".config").join("claude"));
    }
    dirs
}

fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let (mut buf, mut bits) = (0u32, 0u32);
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            b'=' => break,
            _ => return None,
        } as u32;
        buf = (buf << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    Some(out)
}

fn jwt_payload(token: &str) -> Option<Value> {
    let part = token.split('.').nth(1)?;
    serde_json::from_slice(&b64url_decode(part)?).ok()
}

fn plan_label(raw: &str) -> String {
    match raw.to_ascii_lowercase().as_str() {
        "plus" => "Plus".into(),
        "pro" => "Pro".into(),
        "max" => "Max".into(),
        "team" => "Team".into(),
        "business" => "Business".into(),
        "enterprise" => "Enterprise".into(),
        "edu" | "education" => "Edu".into(),
        "free" => "Free".into(),
        "go" => "Go".into(),
        other => {
            let mut c = other.chars();
            c.next()
                .map(|f| f.to_uppercase().collect::<String>() + c.as_str())
                .unwrap_or_default()
        }
    }
}

// ---------------------------------------------------------------- Codex
/// CodexBar `CodexPlanFormatting.displayName`.
pub fn codex_plan_label(raw: &str) -> String {
    let t = raw.trim();
    match t.to_ascii_lowercase().as_str() {
        "pro" => return "Pro 20x".into(),
        "prolite" | "pro_lite" | "pro-lite" | "pro lite" => return "Pro 5x".into(),
        _ => {}
    }
    t.split(|c: char| c == '_' || c == '-' || c.is_whitespace())
        .filter(|w| !w.is_empty())
        .map(|w| {
            let lower = w.to_ascii_lowercase();
            if lower == "cbp" || lower == "k12" {
                return lower.to_ascii_uppercase();
            }
            if w == w.to_ascii_uppercase() && w.chars().any(char::is_alphabetic) {
                return w.to_string();
            }
            let mut c = w.chars();
            match c.next() {
                Some(f) if f.is_lowercase() => f.to_uppercase().collect::<String>() + c.as_str(),
                Some(f) => f.to_string() + c.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn codex_window(w: &Value, title: &str, session: bool) -> Option<Window> {
    if w.is_null() {
        return None;
    }
    let used = w.get("used_percent").and_then(Value::as_f64).unwrap_or(0.0);
    let reset = w.get("reset_at").and_then(Value::as_i64).filter(|t| *t > 0);
    let mins = w
        .get("limit_window_seconds")
        .and_then(Value::as_i64)
        .filter(|s| *s > 0)
        .map(|s| s / 60);
    Some(Window {
        title: title.into(),
        used: used.clamp(0.0, 100.0),
        resets_at: reset,
        window_mins: mins,
        session,
    })
}

/// CodexBar `CodexAdditionalRateLimitMapper`: model-specific limits (e.g. Codex Spark).
fn codex_additional_windows(v: &Value) -> Vec<Window> {
    let mut out: Vec<Window> = Vec::new();
    let mut ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    let Some(list) = v.get("additional_rate_limits").and_then(Value::as_array) else {
        return out;
    };
    for e in list {
        let pick = |k: &str| {
            e.get(k)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        };
        let (name, feature) = (pick("limit_name"), pick("metered_feature"));
        let rl = e.get("rate_limit");
        let spark = [name, feature]
            .iter()
            .flatten()
            .any(|s| s.to_lowercase().contains("spark"));
        if spark {
            for (key, fallback_weekly) in [("primary_window", false), ("secondary_window", true)] {
                let Some(w) = rl.and_then(|r| r.get(key)).filter(|w| !w.is_null()) else {
                    continue;
                };
                let mins = w
                    .get("limit_window_seconds")
                    .and_then(Value::as_i64)
                    .unwrap_or(0)
                    / 60;
                let weekly = if mins > 0 && mins <= 360 {
                    false
                } else if mins >= 6 * 1440 {
                    true
                } else {
                    fallback_weekly
                };
                let (id, title) = if weekly {
                    ("codex-spark-weekly", "Codex Spark 每周")
                } else {
                    ("codex-spark", "Codex Spark 5 小时")
                };
                if ids.insert(id.to_string())
                    && let Some(win) = codex_window(w, title, !weekly)
                {
                    out.push(win);
                }
            }
            continue;
        }
        let Some(source) = feature.or(name) else {
            continue;
        };
        let id: String = source
            .to_lowercase()
            .chars()
            .map(|c| if c.is_alphanumeric() { c } else { '-' })
            .collect::<String>()
            .split('-')
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("-");
        if id.is_empty() || !ids.insert(format!("codex-{id}")) {
            continue;
        }
        let w = rl.and_then(|r| {
            r.get("primary_window")
                .filter(|w| !w.is_null())
                .or_else(|| r.get("secondary_window"))
        });
        if let Some(win) =
            w.and_then(|w| codex_window(w, name.or(feature).unwrap_or("Codex extra limit"), false))
        {
            out.push(win);
        }
    }
    out
}

pub fn parse_codex_usage(body: &str, now: i64) -> Result<Snapshot, String> {
    let v: Value =
        serde_json::from_str(body).map_err(|_| "Codex 用量返回了无法识别的内容".to_string())?;
    let mut s = Snapshot {
        fetched_at: now,
        ..Default::default()
    };
    s.plan = v
        .get("plan_type")
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
        .map(codex_plan_label);
    let rl = v.get("rate_limit");
    for (key, title, session) in [
        ("primary_window", "会话", true),
        ("secondary_window", "每周", false),
    ] {
        if let Some(w) = rl.and_then(|r| r.get(key)).filter(|w| !w.is_null()) {
            let used = w.get("used_percent").and_then(Value::as_f64).unwrap_or(0.0);
            let reset = w.get("reset_at").and_then(Value::as_i64).filter(|t| *t > 0);
            let mins = w
                .get("limit_window_seconds")
                .and_then(Value::as_i64)
                .map(|s| s / 60);
            // Codex labels its primary window by length (5h session vs weekly-only plans).
            let session = session && mins.is_none_or(|m| m < 24 * 60);
            let title = if session { title } else { "每周" };
            s.windows.push(Window {
                title: title.into(),
                used: used.clamp(0.0, 100.0),
                resets_at: reset,
                window_mins: mins,
                session,
            });
        }
    }
    s.windows.extend(codex_additional_windows(&v));
    if let Some(c) = v.get("credits").filter(|c| !c.is_null()) {
        s.credits_unlimited = c.get("unlimited").and_then(Value::as_bool).unwrap_or(false);
        s.credits = c
            .get("balance")
            .and_then(|b| b.as_f64().or_else(|| b.as_str()?.parse().ok()))
            .filter(|_| {
                c.get("has_credits")
                    .and_then(Value::as_bool)
                    .unwrap_or(true)
            });
    }
    Ok(s)
}

/// A 账号仓's own login folders (whether or not they have been used yet). Does not create them.
pub fn vault_homes(id: &str) -> Option<cg_protocol::accounts::AccountHomes> {
    if !cg_protocol::is_valid_vault_id(id) {
        return None;
    }
    #[cfg(target_os = "macos")]
    {
        let root = crate::mac_guard::workspaces_root().ok()?.join(id);
        Some(cg_protocol::accounts::homes_in(&root, true))
    }
    #[cfg(windows)]
    {
        let base = std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| home().map(|h| h.join("AppData").join("Local")))?;
        let root = base.join("NovaGuard").join("Vaults").join(id);
        Some(cg_protocol::accounts::homes_in(&root, false))
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        None
    }
}

/// Where a 账号仓 keeps its own Codex login.
pub fn vault_codex_home(id: &str) -> Option<PathBuf> {
    vault_homes(id).map(|h| h.codex)
}

/// Local cost estimate for one Codex home.
pub fn scan_codex_costs_for(home: &Path) -> CostTotals {
    scan_codex_costs_in(
        &[home.join("sessions"), home.join("archived_sessions")],
        Local::now(),
    )
}

pub fn fetch_codex(proxy: Option<&str>) -> Result<Snapshot, String> {
    let home = codex_home().ok_or("找不到 Codex 配置目录")?;
    fetch_codex_in(&home, proxy)
}

/// Codex usage for the login kept in `home` (the system `~/.codex` or a 账号仓's folder).
pub fn fetch_codex_in(home: &Path, proxy: Option<&str>) -> Result<Snapshot, String> {
    let path = home.join("auth.json");
    let text = std::fs::read_to_string(&path)
        .map_err(|_| "未找到 Codex 登录信息，请先运行 codex 登录".to_string())?;
    let auth: Value =
        serde_json::from_str(&text).map_err(|_| "Codex 登录信息无法读取".to_string())?;
    let tokens = auth.get("tokens").ok_or("Codex 未使用 ChatGPT 账户登录")?;
    let access = tokens
        .get("access_token")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
        .ok_or("Codex 登录信息不完整，请重新运行 codex 登录")?;
    let account = tokens.get("account_id").and_then(Value::as_str);
    let email = tokens
        .get("id_token")
        .and_then(Value::as_str)
        .and_then(jwt_payload)
        .and_then(|p| p.get("email").and_then(Value::as_str).map(str::to_string));
    let mut headers = vec![
        ("Authorization", format!("Bearer {access}")),
        ("Accept", "application/json".into()),
        (
            "User-Agent",
            format!("NOVA-Guard/{}", env!("CARGO_PKG_VERSION")),
        ),
    ];
    if let Some(a) = account {
        headers.push(("ChatGPT-Account-Id", a.to_string()));
    }
    let (status, body) = get(
        "https://chatgpt.com/backend-api/wham/usage",
        &headers,
        proxy,
    )?;
    match status {
        200 => parse_codex_usage(&body, now()).map(|mut s| {
            s.email = email;
            s
        }),
        401 | 403 => Err("Codex 登录已过期，运行一次 codex 即可刷新".into()),
        429 => Err("请求过于频繁，稍后自动重试".into()),
        _ => Err(format!("Codex 用量暂不可用（{status}）")),
    }
}

// ---------------------------------------------------------------- Claude

#[derive(Clone, PartialEq)]
pub struct ClaudeCredentials {
    pub access_token: String,
    pub expires_at_ms: Option<i64>,
    pub plan: Option<String>,
}

/// Never prints the token.
impl std::fmt::Debug for ClaudeCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClaudeCredentials")
            .field("access_token", &"[redacted]")
            .field("expires_at_ms", &self.expires_at_ms)
            .field("plan", &self.plan)
            .finish()
    }
}

pub fn parse_claude_credentials(text: &str) -> Option<ClaudeCredentials> {
    let v: Value = serde_json::from_str(text.trim()).ok()?;
    let o = v.get("claudeAiOauth")?;
    Some(ClaudeCredentials {
        access_token: o.get("accessToken")?.as_str()?.to_string(),
        expires_at_ms: o.get("expiresAt").and_then(Value::as_i64),
        plan: o
            .get("subscriptionType")
            .and_then(Value::as_str)
            .filter(|p| !p.is_empty())
            .map(plan_label),
    })
}

/// Claude Code keeps its sign-in in `~/.claude/.credentials.json`, or in the macOS login
/// Keychain. Reading the Keychain shows a one-time macOS prompt, so it waits for consent.
/// No Claude Code login on this computer; the Claude Desktop source may be used instead.
pub const NO_CLAUDE_CODE: &str = "NO_CLAUDE_CODE";

/// Whether Claude Code keeps a login in the macOS Keychain. Reads attributes only, so it
/// never shows a prompt.
#[cfg(target_os = "macos")]
fn claude_code_keychain_item_exists(service: &str) -> bool {
    Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", service])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

pub fn load_claude_credentials(allow_keychain: bool) -> Result<ClaudeCredentials, String> {
    let dirs = claude_dirs();
    let mut services = vec!["Claude Code-credentials".to_string()];
    for dir in &dirs {
        let svc = claude_keychain_service(dir);
        if !services.contains(&svc) {
            services.push(svc);
        }
    }
    load_claude_credentials_in_services(&dirs, &services, allow_keychain)
}

/// Matches the per-CLAUDE_CONFIG_DIR service used by Claude Code. The exact absolute
/// directory string is the launcher's value; never search other accounts' Keychain items.
fn claude_keychain_service(dir: &Path) -> String {
    let hash = crate::account::sha256(dir.to_string_lossy().as_bytes());
    let suffix: String = hash[..4].iter().map(|b| format!("{b:02x}")).collect();
    format!("Claude Code-credentials-{suffix}")
}

fn load_claude_credentials_in(
    dirs: &[PathBuf],
    service: &str,
    allow_keychain: bool,
) -> Result<ClaudeCredentials, String> {
    load_claude_credentials_in_services(dirs, &[service.to_string()], allow_keychain)
}

fn load_claude_credentials_in_services(
    dirs: &[PathBuf],
    services: &[String],
    allow_keychain: bool,
) -> Result<ClaudeCredentials, String> {
    for dir in dirs {
        if let Ok(text) = std::fs::read_to_string(dir.join(".credentials.json"))
            && let Some(c) = parse_claude_credentials(&text)
        {
            return Ok(c);
        }
    }
    #[cfg(target_os = "macos")]
    for service in services {
        if claude_code_keychain_item_exists(service) {
            if !allow_keychain {
                return Err("KEYCHAIN_CONSENT".into());
            }
            let out = Command::new("/usr/bin/security")
                .args(["find-generic-password", "-s", service, "-w"])
                .stderr(Stdio::null())
                .output()
                .map_err(|e| format!("无法读取钥匙串：{e}"))?;
            if out.status.success()
                && let Some(c) = parse_claude_credentials(&String::from_utf8_lossy(&out.stdout))
            {
                return Ok(c);
            }
        }
    }
    let _ = (services, allow_keychain);
    Err(NO_CLAUDE_CODE.into())
}

/// Checks whether `~/.claude/settings.json` points Claude Code at a custom third-party
/// `ANTHROPIC_BASE_URL` (which uses an API relay token rather than Claude.ai OAuth).
pub fn claude_has_custom_base_url() -> bool {
    for dir in claude_dirs() {
        let Ok(text) = std::fs::read_to_string(dir.join("settings.json")) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        if let Some(url) = v.pointer("/env/ANTHROPIC_BASE_URL").and_then(Value::as_str) {
            let trimmed = url.trim();
            if !trimmed.is_empty() && !trimmed.contains("api.anthropic.com") {
                return true;
            }
        }
    }
    false
}

/// Where Claude usage comes from, in CodexBar's order: Claude Code's login, then the
/// Claude Desktop app's session (only with the user's consent).
#[derive(Debug, PartialEq)]
pub enum ClaudeSource {
    Code(ClaudeCredentials),
    Desktop,
}

pub fn pick_claude_source(
    code: Result<ClaudeCredentials, String>,
    desktop_installed: bool,
    allow_desktop: bool,
) -> Result<ClaudeSource, String> {
    match code {
        Ok(c) => Ok(ClaudeSource::Code(c)),
        Err(e) if e == NO_CLAUDE_CODE => {
            if !desktop_installed {
                Err("未找到 Claude 登录信息：请运行 claude 登录，或安装并登录 Claude 桌面端".into())
            } else if !allow_desktop {
                Err(crate::claude_desktop::CONSENT.into())
            } else {
                Ok(ClaudeSource::Desktop)
            }
        }
        Err(e) => Err(e),
    }
}

fn iso_to_epoch(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s.trim())
        .ok()
        .map(|d| d.timestamp())
}

pub fn parse_claude_usage(body: &str, now: i64) -> Result<Snapshot, String> {
    let v: Value =
        serde_json::from_str(body).map_err(|_| "Claude 用量返回了无法识别的内容".to_string())?;
    let mut s = Snapshot {
        fetched_at: now,
        ..Default::default()
    };
    for (key, title, mins, session) in [
        ("five_hour", "会话", 300, true),
        ("seven_day", "每周", 10080, false),
        ("seven_day_sonnet", "Sonnet", 10080, false),
        ("seven_day_opus", "Opus", 10080, false),
    ] {
        if let Some(w) = v.get(key).filter(|w| !w.is_null()) {
            let Some(used) = w.get("utilization").and_then(Value::as_f64) else {
                continue;
            };
            let reset = w
                .get("resets_at")
                .and_then(Value::as_str)
                .and_then(iso_to_epoch);
            s.windows.push(Window {
                title: title.into(),
                used: used.clamp(0.0, 100.0),
                resets_at: reset,
                window_mins: Some(mins),
                session,
            });
        }
    }
    if let Some(e) = v.get("extra_usage").filter(|e| {
        e.get("is_enabled")
            .and_then(Value::as_bool)
            .unwrap_or(false)
    }) && let (Some(used), Some(limit)) = (
        e.get("used_credits").and_then(Value::as_f64),
        e.get("monthly_limit").and_then(Value::as_f64),
    ) {
        // OAuth extra usage is reported in cents.
        s.extra = Some(ExtraUsage {
            used: used / 100.0,
            limit: limit / 100.0,
            currency: e
                .get("currency")
                .and_then(Value::as_str)
                .unwrap_or("USD")
                .to_string(),
        });
    }
    if s.windows.is_empty() && s.extra.is_none() {
        return Err("Claude 已连接，但没有返回可识别的订阅额度；请在客户端检查账户套餐".into());
    }
    Ok(s)
}

fn claude_user_agent() -> String {
    let version = Command::new(if cfg!(windows) {
        "claude.cmd"
    } else {
        "claude"
    })
    .arg("--version")
    .stderr(Stdio::null())
    .output()
    .ok()
    .and_then(|o| {
        String::from_utf8_lossy(&o.stdout)
            .split_whitespace()
            .next()
            .map(str::to_string)
    })
    .filter(|v| v.chars().next().is_some_and(|c| c.is_ascii_digit()))
    .unwrap_or_else(|| "2.1.0".into());
    format!("claude-cli/{version} (external, cli)")
}

pub fn fetch_claude(
    proxy: Option<&str>,
    allow_keychain: bool,
    allow_desktop: bool,
) -> Result<Snapshot, String> {
    let creds = match pick_claude_source(
        load_claude_credentials(allow_keychain),
        crate::claude_desktop::installed(),
        allow_desktop,
    )? {
        ClaudeSource::Code(c) => c,
        ClaudeSource::Desktop => return fetch_claude_desktop(proxy),
    };
    fetch_claude_oauth(creds, proxy)
}

pub fn fetch_claude_account(
    id: &str,
    app: cg_protocol::VaultAppTarget,
    proxy: Option<&str>,
    allow_keychain: bool,
    allow_desktop: bool,
) -> Result<Snapshot, String> {
    let homes = vault_homes(id).ok_or("账号仓目录无效")?;
    match app {
        cg_protocol::VaultAppTarget::ClaudeCodeCli => {
            let service = claude_keychain_service(&homes.claude_code);
            let creds = load_claude_credentials_in(&[homes.claude_code], &service, allow_keychain)
                .map_err(|e| {
                    if e == NO_CLAUDE_CODE {
                        "这个账号仓尚未登录 Claude Code，请在新打开的终端完成登录后刷新".into()
                    } else {
                        e
                    }
                })?;
            fetch_claude_oauth(creds, proxy)
        }
        cg_protocol::VaultAppTarget::ClaudeDesktop => {
            if !allow_desktop {
                return Err(crate::claude_desktop::CONSENT.into());
            }
            #[cfg(target_os = "macos")]
            {
                let root = std::env::var_os("HOME")
                    .map(std::path::PathBuf::from)
                    .ok_or("无法确认本机账号目录")?
                    .join("Library/Application Support/Claude");
                let is_selected = || {
                    std::fs::read(root.join(".nova-desktop-owner.json"))
                        .ok()
                        .and_then(|b| serde_json::from_slice::<String>(&b).ok())
                        .as_deref()
                        == Some(id)
                };
                if !is_selected() {
                    return Err("此 Claude 桌面账号尚未启用，不能读取其他账号的额度".into());
                }
                let key = crate::claude_desktop::session_key_in(std::slice::from_ref(&root))?;
                if !is_selected() {
                    return Err("账号已切换，本次额度读取已取消".into());
                }
                fetch_claude_desktop_with_key(&key, proxy)
            }
            #[cfg(windows)]
            {
                let root = homes
                    .claude_desktop
                    .parent()
                    .and_then(|p| p.parent())
                    .ok_or("无法确认账号仓目录")?;
                let dirs = crate::claude_desktop::profile_dirs();
                let binding =
                    || cg_protocol::accounts::windows_desktop_usage_binding(root, id, &dirs);
                let before = binding()?;
                let key = crate::claude_desktop::session_key_in_scoped(
                    std::slice::from_ref(&before.profile_dir),
                    &format!("vault:{id}:{:?}", before.revision),
                )?;
                if binding()? != before {
                    return Err("账号已切换，本次额度读取已取消".into());
                }
                let usage = fetch_claude_desktop_with_key(&key, proxy)?;
                if binding()? != before {
                    return Err("账号已切换，本次额度结果已丢弃".into());
                }
                Ok(usage)
            }
            #[cfg(not(any(target_os = "macos", windows)))]
            {
                Err("此平台不支持 Claude 桌面账号额度".into())
            }
        }
        _ => Err("不支持这个 Claude 账号类型".into()),
    }
}

fn fetch_claude_oauth(creds: ClaudeCredentials, proxy: Option<&str>) -> Result<Snapshot, String> {
    if creds.expires_at_ms.is_some_and(|ms| ms / 1000 <= now()) {
        return Err("Claude 登录已过期，打开一次 Claude Code 即可刷新".into());
    }
    let headers = vec![
        ("Authorization", format!("Bearer {}", creds.access_token)),
        ("Accept", "application/json".into()),
        ("anthropic-beta", "oauth-2025-04-20".into()),
        ("User-Agent", claude_user_agent()),
    ];
    let (status, body) = get("https://api.anthropic.com/api/oauth/usage", &headers, proxy)?;
    let mut snap = match status {
        200 => parse_claude_usage(&body, now())?,
        401 => return Err("Claude 登录已过期，打开一次 Claude Code 即可刷新".into()),
        403 => return Err("此 Claude 账户无法读取用量".into()),
        429 => return Err("请求过于频繁，稍后自动重试".into()),
        _ => return Err(format!("Claude 用量暂不可用（{status}）")),
    };
    snap.plan = creds.plan;
    if let Ok((200, profile)) = get(
        "https://api.anthropic.com/api/oauth/profile",
        &headers,
        proxy,
    ) {
        snap.email = serde_json::from_str::<Value>(&profile).ok().and_then(|p| {
            p.pointer("/account/email")
                .and_then(Value::as_str)
                .map(str::to_string)
        });
    }
    Ok(snap)
}

/// Claude usage through the Claude Desktop app's claude.ai session (CodexBar's web source):
/// organizations -> usage, plus account for email and plan.
pub fn fetch_claude_desktop(proxy: Option<&str>) -> Result<Snapshot, String> {
    let key = crate::claude_desktop::session_key()?;
    fetch_claude_desktop_with_key(&key, proxy)
}

/// Do not mistake a browser challenge for an expired account and repeatedly erase a valid
/// local session. The response body is classified only; it must never appear in logs/UI.
pub(crate) fn claude_web_error(status: u16, body: &str) -> String {
    let html = body.trim_start().starts_with('<');
    match status {
        401 | 403 if !html => "Claude 桌面端登录已失效，请打开 Claude 桌面端重新登录".into(),
        403 | 503 if html => {
            let mut msg = format!(
                "Claude 网页用量接口触发安全验证（HTTP {status}），自动读取暂不可用。可打开官方用量页查看，或使用官方 Claude Code OAuth 登录后刷新。"
            );
            if claude_has_custom_base_url() {
                msg.push_str(
                    "（当前本机 Claude Code 配置了自定义中转地址，未包含官方 OAuth 订阅凭据）",
                );
            }
            msg
        }
        429 => "请求过于频繁，稍后自动重试".into(),
        _ => format!("Claude 用量暂不可用（HTTP {status}）"),
    }
}

pub(crate) fn fetch_claude_desktop_with_key(
    key: &str,
    proxy: Option<&str>,
) -> Result<Snapshot, String> {
    use crate::claude_desktop as cd;
    let headers = vec![
        ("Cookie", format!("sessionKey={key}")),
        ("Accept", "application/json".into()),
        ("Content-Type", "application/json".into()),
        ("Origin", "https://claude.ai".into()),
        ("Referer", "https://claude.ai/settings/usage".into()),
        (
            "User-Agent",
            format!("NOVA Guard/{}", env!("CARGO_PKG_VERSION")),
        ),
    ];
    let fail = |status: u16, body: &str| -> String {
        let html = body.trim_start().starts_with('<');
        if matches!(status, 401 | 403) && !html {
            cd::forget();
        }
        claude_web_error(status, body)
    };
    let (status, body) = get("https://claude.ai/api/organizations", &headers, proxy)?;
    if status != 200 {
        return Err(fail(status, &body));
    }
    let orgs: Value =
        serde_json::from_str(&body).map_err(|_| "claude.ai 返回了无法识别的内容".to_string())?;
    let org = cd::pick_org(&orgs)
        .filter(|o| !o.is_empty() && o.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        .ok_or("此 Claude 账户没有可用的组织")?;
    let (status, body) = get(
        &format!("https://claude.ai/api/organizations/{org}/usage"),
        &headers,
        proxy,
    )?;
    if status != 200 {
        return Err(fail(status, &body));
    }
    let mut snap = parse_claude_usage(&body, now())?;
    snap.via_desktop = true;
    if let Ok((200, account)) = get("https://claude.ai/api/account", &headers, proxy)
        && let Ok(v) = serde_json::from_str::<Value>(&account)
    {
        let (email, plan) = cd::parse_account(&v, &org);
        snap.email = email;
        snap.plan = plan;
    }
    Ok(snap)
}

// ---------------------------------------------------------------- local cost estimate (session logs)

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Price {
    input: f64,
    cache_read: Option<f64>,
    cache_write: Option<f64>,
    output: f64,
    threshold: Option<u64>,
    input_above: Option<f64>,
    cache_read_above: Option<f64>,
    cache_write_above: Option<f64>,
    output_above: Option<f64>,
}

// Generated from CodexBar's CostUsagePricing.swift (USD per token).
pub(crate) const CODEX: &[(&str, Price)] = &[
    (
        "gpt-5",
        Price {
            input: 1.25e-06,
            cache_read: Some(1.25e-07),
            cache_write: None,
            output: 1e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "gpt-5-codex",
        Price {
            input: 1.25e-06,
            cache_read: Some(1.25e-07),
            cache_write: None,
            output: 1e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "gpt-5-mini",
        Price {
            input: 2.5e-07,
            cache_read: Some(2.5e-08),
            cache_write: None,
            output: 2e-06,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "gpt-5-nano",
        Price {
            input: 5e-08,
            cache_read: Some(5e-09),
            cache_write: None,
            output: 4e-07,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "gpt-5-pro",
        Price {
            input: 1.5e-05,
            cache_read: None,
            cache_write: None,
            output: 0.00012,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "gpt-5.1",
        Price {
            input: 1.25e-06,
            cache_read: Some(1.25e-07),
            cache_write: None,
            output: 1e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "gpt-5.1-codex",
        Price {
            input: 1.25e-06,
            cache_read: Some(1.25e-07),
            cache_write: None,
            output: 1e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "gpt-5.1-codex-max",
        Price {
            input: 1.25e-06,
            cache_read: Some(1.25e-07),
            cache_write: None,
            output: 1e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "gpt-5.1-codex-mini",
        Price {
            input: 2.5e-07,
            cache_read: Some(2.5e-08),
            cache_write: None,
            output: 2e-06,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "gpt-5.2",
        Price {
            input: 1.75e-06,
            cache_read: Some(1.75e-07),
            cache_write: None,
            output: 1.4e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "gpt-5.2-codex",
        Price {
            input: 1.75e-06,
            cache_read: Some(1.75e-07),
            cache_write: None,
            output: 1.4e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "gpt-5.2-pro",
        Price {
            input: 2.1e-05,
            cache_read: None,
            cache_write: None,
            output: 0.000168,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "gpt-5.3-codex",
        Price {
            input: 1.75e-06,
            cache_read: Some(1.75e-07),
            cache_write: None,
            output: 1.4e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "gpt-5.3-codex-spark",
        Price {
            input: 0.0,
            cache_read: Some(0.0),
            cache_write: None,
            output: 0.0,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "gpt-5.4",
        Price {
            input: 2.5e-06,
            cache_read: Some(2.5e-07),
            cache_write: None,
            output: 1.5e-05,
            threshold: Some(272000),
            input_above: Some(5e-06),
            cache_read_above: Some(5e-07),
            cache_write_above: None,
            output_above: Some(2.25e-05),
        },
    ),
    (
        "gpt-5.4-mini",
        Price {
            input: 7.5e-07,
            cache_read: Some(7.5e-08),
            cache_write: None,
            output: 4.5e-06,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "gpt-5.4-nano",
        Price {
            input: 2e-07,
            cache_read: Some(2e-08),
            cache_write: None,
            output: 1.25e-06,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "gpt-5.4-pro",
        Price {
            input: 3e-05,
            cache_read: None,
            cache_write: None,
            output: 0.00018,
            threshold: Some(272000),
            input_above: Some(6e-05),
            cache_read_above: None,
            cache_write_above: None,
            output_above: Some(0.00027),
        },
    ),
    (
        "gpt-5.5",
        Price {
            input: 5e-06,
            cache_read: Some(5e-07),
            cache_write: None,
            output: 3e-05,
            threshold: Some(272000),
            input_above: Some(1e-05),
            cache_read_above: Some(1e-06),
            cache_write_above: None,
            output_above: Some(4.5e-05),
        },
    ),
    (
        "gpt-5.5-pro",
        Price {
            input: 3e-05,
            cache_read: None,
            cache_write: None,
            output: 0.00018,
            threshold: Some(272000),
            input_above: Some(6e-05),
            cache_read_above: None,
            cache_write_above: None,
            output_above: Some(0.00027),
        },
    ),
    (
        "gpt-6-astra",
        Price {
            input: 1e-05,
            cache_read: Some(1e-06),
            cache_write: Some(1.25e-05),
            output: 5e-05,
            threshold: Some(272000),
            input_above: Some(2e-05),
            cache_read_above: Some(2e-06),
            cache_write_above: Some(2.5e-05),
            output_above: Some(7.5e-05),
        },
    ),
    (
        "gpt-6.1-sol",
        Price {
            input: 2e-06,
            cache_read: Some(1e-07),
            cache_write: Some(2.5e-06),
            output: 1e-05,
            threshold: Some(272000),
            input_above: Some(4e-06),
            cache_read_above: Some(2e-07),
            cache_write_above: Some(5e-06),
            output_above: Some(1.5e-05),
        },
    ),
    (
        "gpt-6.1-terra",
        Price {
            input: 1e-06,
            cache_read: Some(5e-08),
            cache_write: Some(1.25e-06),
            output: 5e-06,
            threshold: Some(272000),
            input_above: Some(2e-06),
            cache_read_above: Some(1e-07),
            cache_write_above: Some(2.5e-06),
            output_above: Some(7.5e-06),
        },
    ),
    (
        "gpt-6-sol",
        Price {
            input: 2e-06,
            cache_read: Some(2e-07),
            cache_write: Some(2.5e-06),
            output: 1e-05,
            threshold: Some(272000),
            input_above: Some(4e-06),
            cache_read_above: Some(4e-07),
            cache_write_above: Some(5e-06),
            output_above: Some(1.5e-05),
        },
    ),
    (
        "gpt-6-luna",
        Price {
            input: 1e-07,
            cache_read: Some(1e-08),
            cache_write: Some(1.25e-07),
            output: 5e-07,
            threshold: Some(272000),
            input_above: Some(2e-07),
            cache_read_above: Some(2e-08),
            cache_write_above: Some(2.5e-07),
            output_above: Some(7.5e-07),
        },
    ),
    (
        "gpt-6.2-astra",
        Price {
            input: 8e-06,
            cache_read: Some(4e-07),
            cache_write: Some(1e-05),
            output: 4e-05,
            threshold: Some(272000),
            input_above: Some(1.6e-05),
            cache_read_above: Some(8e-07),
            cache_write_above: Some(2e-05),
            output_above: Some(6e-05),
        },
    ),
    (
        "gpt-6.2-sol",
        Price {
            input: 2e-06,
            cache_read: Some(1e-07),
            cache_write: Some(2.5e-06),
            output: 1e-05,
            threshold: Some(272000),
            input_above: Some(4e-06),
            cache_read_above: Some(2e-07),
            cache_write_above: Some(5e-06),
            output_above: Some(1.5e-05),
        },
    ),
    (
        "gpt-5.6-sol",
        Price {
            input: 4e-06,
            cache_read: Some(4e-07),
            cache_write: Some(5e-06),
            output: 2e-05,
            threshold: Some(272000),
            input_above: Some(8e-06),
            cache_read_above: Some(8e-07),
            cache_write_above: Some(1e-05),
            output_above: Some(3e-05),
        },
    ),
    (
        "gpt-5.6-terra",
        Price {
            input: 2e-06,
            cache_read: Some(2e-07),
            cache_write: Some(2.5e-06),
            output: 1.2e-05,
            threshold: Some(272000),
            input_above: Some(4e-06),
            cache_read_above: Some(4e-07),
            cache_write_above: Some(5e-06),
            output_above: Some(1.8e-05),
        },
    ),
    (
        "gpt-5.6-luna",
        Price {
            input: 2e-07,
            cache_read: Some(2e-08),
            cache_write: Some(2.5e-07),
            output: 1.2e-06,
            threshold: Some(272000),
            input_above: Some(4e-07),
            cache_read_above: Some(4e-08),
            cache_write_above: Some(5e-07),
            output_above: Some(1.8e-06),
        },
    ),
    (
        "gpt-5.6-cyber",
        Price {
            input: 1.25e-05,
            cache_read: Some(1.25e-06),
            cache_write: Some(1.5625e-05),
            output: 7.5e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "gpt-5.5-cyber",
        Price {
            input: 1.25e-05,
            cache_read: Some(1.25e-06),
            cache_write: None,
            output: 7.5e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
];
pub(crate) const CLAUDE: &[(&str, Price)] = &[
    (
        "claude-fable-5",
        Price {
            input: 1e-05,
            cache_read: Some(1e-06),
            cache_write: Some(1.25e-05),
            output: 5e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "claude-haiku-4-5-20251001",
        Price {
            input: 1e-06,
            cache_read: Some(1e-07),
            cache_write: Some(1.25e-06),
            output: 5e-06,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "claude-haiku-4-5",
        Price {
            input: 1e-06,
            cache_read: Some(1e-07),
            cache_write: Some(1.25e-06),
            output: 5e-06,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "claude-mythos-5",
        Price {
            input: 1e-05,
            cache_read: Some(1e-06),
            cache_write: Some(1.25e-05),
            output: 5e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "claude-mythos-5-1",
        Price {
            input: 1e-05,
            cache_read: Some(2.5e-07),
            cache_write: Some(1.25e-05),
            output: 5e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "claude-mythos-5-2",
        Price {
            input: 8e-06,
            cache_read: Some(2e-07),
            cache_write: Some(1e-05),
            output: 4e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "claude-opus-4-5-20251101",
        Price {
            input: 5e-06,
            cache_read: Some(5e-07),
            cache_write: Some(6.25e-06),
            output: 2.5e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "claude-opus-4-5",
        Price {
            input: 5e-06,
            cache_read: Some(5e-07),
            cache_write: Some(6.25e-06),
            output: 2.5e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "claude-opus-4-6-20260205",
        Price {
            input: 5e-06,
            cache_read: Some(5e-07),
            cache_write: Some(6.25e-06),
            output: 2.5e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "claude-opus-4-6",
        Price {
            input: 5e-06,
            cache_read: Some(5e-07),
            cache_write: Some(6.25e-06),
            output: 2.5e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "claude-opus-4-7",
        Price {
            input: 5e-06,
            cache_read: Some(5e-07),
            cache_write: Some(6.25e-06),
            output: 2.5e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "claude-opus-4-8",
        Price {
            input: 5e-06,
            cache_read: Some(5e-07),
            cache_write: Some(6.25e-06),
            output: 2.5e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "claude-sonnet-4-5",
        Price {
            input: 3e-06,
            cache_read: Some(3e-07),
            cache_write: Some(3.75e-06),
            output: 1.5e-05,
            threshold: Some(200000),
            input_above: Some(6e-06),
            cache_read_above: Some(6e-07),
            cache_write_above: Some(7.5e-06),
            output_above: Some(2.25e-05),
        },
    ),
    (
        "claude-sonnet-4-6",
        Price {
            input: 3e-06,
            cache_read: Some(3e-07),
            cache_write: Some(3.75e-06),
            output: 1.5e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "claude-sonnet-4-5-20250929",
        Price {
            input: 3e-06,
            cache_read: Some(3e-07),
            cache_write: Some(3.75e-06),
            output: 1.5e-05,
            threshold: Some(200000),
            input_above: Some(6e-06),
            cache_read_above: Some(6e-07),
            cache_write_above: Some(7.5e-06),
            output_above: Some(2.25e-05),
        },
    ),
    (
        "claude-opus-4-20250514",
        Price {
            input: 1.5e-05,
            cache_read: Some(1.5e-06),
            cache_write: Some(1.875e-05),
            output: 7.5e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "claude-opus-4-1",
        Price {
            input: 1.5e-05,
            cache_read: Some(1.5e-06),
            cache_write: Some(1.875e-05),
            output: 7.5e-05,
            threshold: None,
            input_above: None,
            cache_read_above: None,
            cache_write_above: None,
            output_above: None,
        },
    ),
    (
        "claude-sonnet-4-20250514",
        Price {
            input: 3e-06,
            cache_read: Some(3e-07),
            cache_write: Some(3.75e-06),
            output: 1.5e-05,
            threshold: Some(200000),
            input_above: Some(6e-06),
            cache_read_above: Some(6e-07),
            cache_write_above: Some(7.5e-06),
            output_above: Some(2.25e-05),
        },
    ),
];

fn lookup(table: &[(&str, Price)], key: &str) -> Option<Price> {
    table.iter().find(|(k, _)| *k == key).map(|(_, p)| *p)
}

fn strip_date_suffix(s: &str) -> Option<&str> {
    // -YYYY-MM-DD
    let b = s.as_bytes();
    if b.len() > 11
        && b[b.len() - 11] == b'-'
        && b[b.len() - 6] == b'-'
        && b[b.len() - 3] == b'-'
        && s[s.len() - 10..]
            .chars()
            .filter(|c| c.is_ascii_digit())
            .count()
            == 8
    {
        return Some(&s[..s.len() - 11]);
    }
    None
}

pub(crate) fn normalize_codex_model(raw: &str) -> String {
    let t = raw.trim().trim_start_matches("openai/");
    match t {
        "gpt-5.6" | "gpt-daybreak-blue-latest" => return "gpt-5.6-sol".into(),
        "gpt-reserve" => return "gpt-5.6-luna".into(),
        "gpt-daybreak-red-latest" => return "gpt-5.6-cyber".into(),
        _ => {}
    }
    if lookup(CODEX, t).is_some() {
        return t.into();
    }
    if let Some(base) = strip_date_suffix(t).filter(|b| lookup(CODEX, b).is_some()) {
        return base.into();
    }
    t.into()
}

pub(crate) fn normalize_claude_model(raw: &str) -> String {
    let mut t = raw.trim().trim_start_matches("anthropic.").to_string();
    if t.contains("claude-")
        && let Some(i) = t.rfind('.')
        && t[i + 1..].starts_with("claude-")
    {
        t = t[i + 1..].to_string();
    }
    if let Some(i) = t.rfind("-v")
        && t[i + 2..].contains(':')
        && t[i + 2..].chars().all(|c| c.is_ascii_digit() || c == ':')
    {
        t.truncate(i);
    }
    if t.len() > 9 {
        let (base, tail) = t.split_at(t.len() - 9);
        if tail.starts_with('-')
            && tail[1..].chars().all(|c| c.is_ascii_digit())
            && lookup(CLAUDE, base).is_some()
        {
            return base.to_string();
        }
    }
    t
}

pub(crate) fn codex_cost(model: &str, input: u64, cached: u64, output: u64) -> f64 {
    let Some(p) = lookup(CODEX, &normalize_codex_model(model)) else {
        return 0.0;
    };
    let cached = cached.min(input);
    let non_cached = input - cached;
    let long = p.threshold.is_some_and(|t| input > t);
    let in_rate = if long {
        p.input_above.unwrap_or(p.input)
    } else {
        p.input
    };
    let cached_rate = if long {
        p.cache_read_above.or(p.cache_read).unwrap_or(in_rate)
    } else {
        p.cache_read.unwrap_or(p.input)
    };
    let out_rate = if long {
        p.output_above.unwrap_or(p.output)
    } else {
        p.output
    };
    non_cached as f64 * in_rate + cached as f64 * cached_rate + output as f64 * out_rate
}

pub(crate) fn claude_cost(
    model: &str,
    input: u64,
    cache_read: u64,
    cache_create: u64,
    cache_create_1h: u64,
    output: u64,
) -> f64 {
    let Some(p) = lookup(CLAUDE, &normalize_claude_model(model)) else {
        return 0.0;
    };
    let one_hour = cache_create_1h.min(cache_create);
    let five_min = cache_create - one_hour;
    let long = p.threshold.is_some_and(|t| {
        input
            .saturating_add(cache_read)
            .saturating_add(cache_create)
            > t
    });
    let in_rate = if long {
        p.input_above.unwrap_or(p.input)
    } else {
        p.input
    };
    let read_rate = if long {
        p.cache_read_above.or(p.cache_read)
    } else {
        p.cache_read
    }
    .unwrap_or(p.input);
    let write_rate = if long {
        p.cache_write_above.or(p.cache_write)
    } else {
        p.cache_write
    }
    .unwrap_or(p.input);
    let out_rate = if long {
        p.output_above.unwrap_or(p.output)
    } else {
        p.output
    };
    input as f64 * in_rate
        + cache_read as f64 * read_rate
        + five_min as f64 * write_rate
        + one_hour as f64 * in_rate * 2.0
        + output as f64 * out_rate
}

const SCAN_DAYS: i64 = 30;

fn recent_jsonl(root: &Path, since: std::time::SystemTime, out: &mut Vec<PathBuf>, depth: u32) {
    if depth > 8 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for e in entries.flatten() {
        let Ok(ft) = e.file_type() else { continue };
        let p = e.path();
        if ft.is_dir() {
            recent_jsonl(&p, since, out, depth + 1);
        } else if ft.is_file()
            && p.extension().is_some_and(|x| x == "jsonl")
            && e.metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|m| m >= since)
        {
            out.push(p);
        }
    }
}

struct Buckets {
    today: NaiveDate,
    first: NaiveDate,
    totals: CostTotals,
}

impl Buckets {
    fn new(now_local: DateTime<Local>) -> Self {
        let today = now_local.date_naive();
        Self {
            today,
            first: today - chrono::Duration::days(SCAN_DAYS - 1),
            totals: CostTotals::default(),
        }
    }
    fn add(&mut self, ts: &str, usd: f64, tokens: u64) {
        let Some(day) = DateTime::parse_from_rfc3339(ts)
            .ok()
            .map(|d| d.with_timezone(&Local).date_naive())
        else {
            return;
        };
        if day < self.first || day > self.today {
            return;
        }
        self.totals.month_usd += usd;
        self.totals.month_tokens += tokens;
        if day == self.today {
            self.totals.today_usd += usd;
            self.totals.today_tokens += tokens;
        }
    }
}

fn since_cutoff() -> std::time::SystemTime {
    std::time::SystemTime::now() - std::time::Duration::from_secs(((SCAN_DAYS + 1) * 86400) as u64)
}

fn num(v: Option<&Value>) -> u64 {
    v.and_then(|x| x.as_u64().or_else(|| x.as_f64().map(|f| f.max(0.0) as u64)))
        .unwrap_or(0)
}

pub fn scan_codex_costs_in(roots: &[PathBuf], now_local: DateTime<Local>) -> CostTotals {
    // Fork-, resume- and replay-aware accounting ported from CodexBar (see codex_scan.rs).
    let mut b = Buckets::new(now_local);
    let (rows, has_logs) = crate::codex_scan::scan(roots, since_cutoff());
    b.totals.has_logs = has_logs;
    for r in rows {
        let d = r.delta;
        let usd = codex_cost(&r.model, d.input, d.cached, d.output);
        b.add(&r.timestamp, usd, d.input + d.output);
    }
    b.totals
}

pub fn scan_claude_costs_in(roots: &[PathBuf], now_local: DateTime<Local>) -> CostTotals {
    let mut b = Buckets::new(now_local);
    let mut files = Vec::new();
    for r in roots {
        recent_jsonl(r, since_cutoff(), &mut files, 0);
    }
    b.totals.has_logs = !files.is_empty();
    let mut seen: HashSet<String> = HashSet::new();
    for path in files {
        let Ok(f) = std::fs::File::open(&path) else {
            continue;
        };
        for line in BufReader::new(f).lines().map_while(Result::ok) {
            if !line.contains("\"assistant\"") || !line.contains("\"usage\"") {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if v.get("type").and_then(Value::as_str) != Some("assistant") {
                continue;
            }
            let Some(msg) = v.get("message") else {
                continue;
            };
            let Some(usage) = msg.get("usage").filter(|u| u.is_object()) else {
                continue;
            };
            let model = msg.get("model").and_then(Value::as_str).unwrap_or("");
            if model.is_empty() || model == "<synthetic>" {
                continue;
            }
            // Streaming writes the same message several times; count each request once.
            if let Some(id) = msg.get("id").and_then(Value::as_str) {
                let req = v
                    .get("requestId")
                    .or_else(|| v.get("request_id"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !seen.insert(format!("{id}:{req}")) {
                    continue;
                }
            }
            let input = num(usage.get("input_tokens"));
            let output = num(usage.get("output_tokens"));
            let read = num(usage.get("cache_read_input_tokens"));
            let create = num(usage.get("cache_creation_input_tokens"));
            let one_hour = num(usage.pointer("/cache_creation/ephemeral_1h_input_tokens"));
            let Some(ts) = v.get("timestamp").and_then(Value::as_str) else {
                continue;
            };
            b.add(
                ts,
                claude_cost(model, input, read, create, one_hour, output),
                input + output + read + create,
            );
        }
    }
    b.totals
}

pub fn scan_costs(provider: Provider) -> CostTotals {
    let now_local = Local::now();
    match provider {
        Provider::Antigravity => CostTotals::default(),
        Provider::Codex => {
            let roots: Vec<PathBuf> = codex_home()
                .map(|h| vec![h.join("sessions"), h.join("archived_sessions")])
                .unwrap_or_default();
            scan_codex_costs_in(&roots, now_local)
        }
        Provider::Claude => {
            let roots: Vec<PathBuf> = claude_dirs()
                .into_iter()
                .map(|d| d.join("projects"))
                .collect();
            scan_claude_costs_in(&roots, now_local)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_account_credentials_are_directory_scoped() {
        let root = std::env::temp_dir().join(format!(
            "nova-claude-creds-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&root).unwrap();
        let first = root.join("first");
        let second = root.join("second");
        std::fs::create_dir(&first).unwrap();
        std::fs::create_dir(&second).unwrap();
        // Synthetic fixture only; no real user credentials are read or changed.
        for (dir, value) in [(&first, "TEST-ACCOUNT-ONE"), (&second, "TEST-ACCOUNT-TWO")] {
            std::fs::write(
                dir.join(".credentials.json"),
                serde_json::json!({
                    "claudeAiOauth": {"accessToken": value, "subscriptionType":"pro"}
                })
                .to_string(),
            )
            .unwrap();
            let loaded =
                load_claude_credentials_in(std::slice::from_ref(dir), "NOVA-Test-Only", false)
                    .unwrap();
            assert_eq!(loaded.access_token, value);
        }
        assert_ne!(
            claude_keychain_service(&first),
            claude_keychain_service(&second)
        );
        assert_ne!(claude_keychain_service(&first), "Claude Code-credentials");
        assert_eq!(
            load_claude_credentials_in(
                &[root.join("missing")],
                "NOVA-Test-Only-Nonexistent",
                false
            )
            .err()
            .as_deref(),
            Some(NO_CLAUDE_CODE)
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Explicit local acceptance only: reads subscription usage, never invokes a model.
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore]
    fn real_claude_oauth_usage() {
        assert_eq!(std::env::var("NOVA_USAGE_LIVE_AUDIT").as_deref(), Ok("1"));
        let data = PathBuf::from(std::env::var_os("HOME").unwrap())
            .join("Library/Application Support/NOVA Guard/Engine");
        let socket = cg_protocol::local_socket::path_for(&data).unwrap();
        let stream = std::os::unix::net::UnixStream::connect(socket).unwrap();
        let reply = cg_protocol::local_socket::call(
            stream,
            &cg_protocol::PipeRequest::GetSnapshot,
            std::time::Duration::from_secs(5),
        )
        .unwrap();
        let cg_protocol::PipeResponse::Snapshot { snapshot } = reply else {
            panic!("no guard snapshot")
        };
        let route = crate::usage_ui::usage_route(&snapshot, now() as u64).unwrap();
        assert!(
            load_claude_credentials(true).is_ok(),
            "Claude Code login required"
        );
        let s = fetch_claude(route.as_deref(), true, false).expect("Claude OAuth usage");
        assert!(!s.windows.is_empty());
        println!(
            "LIVE_CLAUDE_OAUTH: ok, {} quota windows, identity={}, plan={}",
            s.windows.len(),
            s.email.is_some(),
            s.plan.is_some()
        );
    }

    #[test]
    fn claude_errors_distinguish_challenge_and_missing_usage() {
        assert!(
            claude_web_error(403, "<!DOCTYPE html><title>Just a moment</title>")
                .contains("安全验证")
        );
        assert!(!claude_web_error(403, "<html/>").contains("已失效"));
        assert!(claude_web_error(401, "{}").contains("已失效"));
        assert!(parse_claude_usage("{}", 0).is_err());
        assert!(parse_claude_usage(r#"{"five_hour":{"utilization":0}}"#, 0).is_ok());
    }

    #[test]
    fn claude_source_prefers_code_and_gates_desktop_on_consent() {
        let creds = ClaudeCredentials {
            access_token: "t".into(),
            expires_at_ms: None,
            plan: None,
        };
        assert!(matches!(
            pick_claude_source(Ok(creds), true, false),
            Ok(ClaudeSource::Code(_))
        ));
        let missing = || Err::<ClaudeCredentials, _>(NO_CLAUDE_CODE.to_string());
        assert_eq!(
            pick_claude_source(missing(), true, false),
            Err(crate::claude_desktop::CONSENT.into())
        );
        assert_eq!(
            pick_claude_source(missing(), true, true),
            Ok(ClaudeSource::Desktop)
        );
        assert!(
            pick_claude_source(missing(), false, true)
                .unwrap_err()
                .contains("claude 登录")
        );
        // Claude Code's own consent request is never replaced by the desktop source.
        assert_eq!(
            pick_claude_source(Err("KEYCHAIN_CONSENT".into()), true, true),
            Err("KEYCHAIN_CONSENT".into())
        );
    }

    #[test]
    fn wording_matches_codexbar_zh() {
        assert_eq!(percent_label(38.0, false), "剩余 62%");
        assert_eq!(percent_label(38.0, true), "已使用 38%");
        assert_eq!(percent_label(99.6, false), "剩余 <1%");
        assert_eq!(duration_text(123), "2小时 3分钟");
        assert_eq!(duration_text(60 * 24 * 3 + 240), "3天 4小时");
        assert_eq!(duration_text(45), "45分钟");
        assert_eq!(
            reset_text(Some(1000 + 7380), 1000).unwrap(),
            "2小时 3分钟后重置"
        );
        assert_eq!(updated_text(100, 130), "刚刚更新");
        assert_eq!(updated_text(100, 100 + 600), "10 分钟前更新");
        assert_eq!(usd(1234.5), "$1,234.50");
        assert_eq!(usd(0.004), "$0.00");
        assert_eq!(tokens(950), "950");
        assert_eq!(tokens(1200), "1.2K");
        assert_eq!(tokens(45_000), "45K");
        assert_eq!(tokens(3_200_000), "3.2M");
        assert_eq!(tokens(999_600), "1M");
    }

    #[test]
    fn pace_follows_codexbar_rules() {
        // Weekly window, half elapsed, 60% used: 10% in deficit, runs out before reset.
        let now = 1_000_000;
        let w = Window {
            title: "每周".into(),
            used: 60.0,
            resets_at: Some(now + 5040 * 60),
            window_mins: Some(10080),
            session: false,
        };
        let p = pace(&w, now).unwrap();
        assert!((p.expected - 50.0).abs() < 0.01);
        assert!(!p.lasts_to_reset);
        assert_eq!(
            pace_text(&p),
            "超额 10% · 预计 2天 9小时 后耗尽".replace(
                "2天 9小时",
                &duration_text((p.eta_secs.unwrap() / 60.0).ceil() as i64)
            )
        );
        assert!(pace_text(&p).starts_with("超额 10%"));
        let (pos, deficit) = pace_marker(&p, false);
        assert!((pos - 50.0).abs() < 0.01 && deficit);
        let exhausted = Window {
            used: 100.0,
            ..w.clone()
        };
        assert_eq!(
            pace_text(&pace(&exhausted, now).unwrap()),
            "本周期额度已用完，等待重置"
        );
        // Light use lasts to reset.
        let light = Window {
            used: 20.0,
            ..w.clone()
        };
        assert_eq!(
            pace_text(&pace(&light, now).unwrap()),
            "余量 30% · 持续到重置"
        );
        // Hidden in the first 3% of the window.
        let early = Window {
            resets_at: Some(now + 10000 * 60),
            ..w
        };
        assert!(pace(&early, now).is_none());
    }

    #[test]
    fn parses_codex_and_claude_payloads() {
        let codex = r#"{"plan_type":"plus","rate_limit":{"primary_window":{"used_percent":42,"reset_at":2000,"limit_window_seconds":18000},
            "secondary_window":{"used_percent":7,"reset_at":9000,"limit_window_seconds":604800}},"credits":{"has_credits":true,"unlimited":false,"balance":"12.5"}}"#;
        let s = parse_codex_usage(codex, 1000).unwrap();
        assert_eq!(s.plan.as_deref(), Some("Plus"));
        assert_eq!(s.windows.len(), 2);
        assert_eq!(s.windows[0].title, "会话");
        assert!(s.windows[0].session);
        assert_eq!(s.windows[1].title, "每周");
        assert_eq!(s.credits, Some(12.5));

        let claude = r#"{"five_hour":{"utilization":12.0,"resets_at":"2026-11-29T10:00:00.000+00:00"},
            "seven_day":{"utilization":40,"resets_at":"2026-12-02T00:00:00Z"},"seven_day_opus":null,
            "extra_usage":{"is_enabled":true,"monthly_limit":5000,"used_credits":1250,"currency":"USD"}}"#;
        let s = parse_claude_usage(claude, 0).unwrap();
        assert_eq!(
            s.windows
                .iter()
                .map(|w| w.title.as_str())
                .collect::<Vec<_>>(),
            ["会话", "每周"]
        );
        assert_eq!(s.windows[0].resets_at, Some(1795946400));
        assert_eq!(
            s.extra,
            Some(ExtraUsage {
                used: 12.5,
                limit: 50.0,
                currency: "USD".into()
            })
        );

        let c = parse_claude_credentials(r#"{"claudeAiOauth":{"accessToken":"sk-ant-oat","expiresAt":1,"subscriptionType":"max"}}"#).unwrap();
        assert_eq!(c.plan.as_deref(), Some("Max"));
        let jwt = format!("x.{}.y", crate::account::b64url(br#"{"email":"a@b.c"}"#));
        assert_eq!(jwt_payload(&jwt).unwrap()["email"], "a@b.c");
    }

    #[test]
    fn pricing_and_model_normalisation() {
        assert_eq!(normalize_codex_model("openai/gpt-5-codex"), "gpt-5-codex");
        assert_eq!(normalize_codex_model("gpt-5.2-2026-01-15"), "gpt-5.2");
        assert_eq!(
            normalize_claude_model("claude-sonnet-4-5-20250929"),
            "claude-sonnet-4-5"
        );
        assert_eq!(
            normalize_claude_model("claude-opus-4-6-20990101"),
            "claude-opus-4-6"
        );
        assert_eq!(
            normalize_claude_model("us.anthropic.claude-opus-4-1-v1:0"),
            "claude-opus-4-1"
        );
        // gpt-5: 1M uncached in $1.25, 1M cached $0.125, 1M out $10
        let c = codex_cost("gpt-5", 2_000_000, 1_000_000, 1_000_000);
        assert!((c - 11.375).abs() < 1e-9, "{c}");
        // sonnet 4.5 under threshold: 1000 in, 1000 out
        let c = claude_cost("claude-sonnet-4-5", 1000, 0, 0, 0, 1000);
        assert!((c - 0.018).abs() < 1e-9, "{c}");
        assert_eq!(claude_cost("unknown-model", 1, 1, 1, 0, 1), 0.0);
    }

    #[test]
    fn scans_local_logs_once_per_request() {
        let dir = std::env::temp_dir().join(format!("nova-usage-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("codex/2026/11/29")).unwrap();
        std::fs::create_dir_all(dir.join("claude/proj")).unwrap();
        let now = Local::now();
        let ts = now.with_timezone(&Utc).to_rfc3339();
        let mut f = std::fs::File::create(dir.join("codex/2026/11/29/s.jsonl")).unwrap();
        writeln!(
            f,
            r#"{{"timestamp":"{ts}","type":"turn_context","payload":{{"model":"gpt-5"}}}}"#
        )
        .unwrap();
        for total in [1000, 1000, 3000] {
            writeln!(f, r#"{{"timestamp":"{ts}","type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"input_tokens":{total},"cached_input_tokens":0,"output_tokens":0}}}}}}}}"#).unwrap();
        }
        let c = scan_codex_costs_in(&[dir.join("codex")], now);
        assert!(c.has_logs);
        assert_eq!(c.today_tokens, 3000);
        assert!((c.today_usd - 3000.0 * 1.25e-6).abs() < 1e-12);

        let mut f = std::fs::File::create(dir.join("claude/proj/x.jsonl")).unwrap();
        for _ in 0..3 {
            writeln!(f, r#"{{"type":"assistant","timestamp":"{ts}","requestId":"r1","message":{{"id":"m1","model":"claude-sonnet-4-5","usage":{{"input_tokens":1000,"output_tokens":1000}}}}}}"#).unwrap();
        }
        let c = scan_claude_costs_in(&[dir.join("claude")], now);
        assert_eq!(c.month_tokens, 2000);
        assert!((c.month_usd - 0.018).abs() < 1e-9);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
