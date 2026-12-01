//! NOVA account sign-in for the desktop console (macOS and Windows).
//!
//! The console is locked until the user signs in with their NOVA account and owns an
//! active residential IP. Signing in is a browser pairing: the app shows a code, the
//! user approves it on the website, and the app redeems the approval with a PKCE
//! verifier for a device token. The token can only read the account's own entitlement.
//!
//! Only the console is gated. The background guard service keeps protecting regardless,
//! so an expired order or a network outage never leaves the machine unprotected.
//!
//! HTTP goes through the system `curl` (shipped with macOS and Windows 10+), with the
//! request written to its stdin so the token never appears on a command line.
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

pub const DEFAULT_BASE: &str = "https://cdkai.cc";
#[cfg(target_os = "macos")]
const KEYCHAIN_SERVICE: &str = "cc.cdkai.nova.guard.account";
/// Used when the server has never told us its grace period.
const DEFAULT_GRACE_SECS: u64 = 72 * 3600;
const DEFAULT_RECHECK_SECS: u64 = 900;

/// `NOVA_ACCOUNT_URL` points a test build at a local copy of the website.
pub fn base_url() -> String {
    match std::env::var("NOVA_ACCOUNT_URL") {
        Ok(v) if is_allowed_base(&v) => v.trim_end_matches('/').to_string(),
        _ => DEFAULT_BASE.to_string(),
    }
}

fn is_allowed_base(v: &str) -> bool {
    v.starts_with("https://")
        || v.starts_with("http://127.0.0.1")
        || v.starts_with("http://localhost")
}

pub fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ---------------------------------------------------------------- wire types

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EntitledIp {
    pub id: String,
    #[serde(default)]
    pub label: String,
    pub ip: String,
    #[serde(default)]
    pub expires_at: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entitlement {
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub ips: Vec<EntitledIp>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountInfo {
    #[serde(default)]
    pub email: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Me {
    pub account: AccountInfo,
    pub entitlement: Entitlement,
    #[serde(default)]
    pub purchase_url: String,
    #[serde(default)]
    pub recheck_seconds: u64,
    #[serde(default)]
    pub grace_seconds: u64,
}

impl Me {
    pub fn grace(&self) -> u64 {
        if self.grace_seconds == 0 {
            DEFAULT_GRACE_SECS
        } else {
            self.grace_seconds.min(14 * 86400)
        }
    }
    pub fn recheck(&self) -> u64 {
        if self.recheck_seconds == 0 {
            DEFAULT_RECHECK_SECS
        } else {
            self.recheck_seconds.clamp(60, 86400)
        }
    }
}

/// Last successful check, kept so a short outage does not lock the console.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Cache {
    pub me: Me,
    pub checked_at: u64,
    /// IPs this app added to the targets' whitelists, so they can be removed on expiry.
    #[serde(default)]
    pub auto_ips: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pairing {
    pub request_id: String,
    pub user_code: String,
    pub verification_uri: String,
    pub verifier: String,
    pub expires_at: u64,
    pub interval: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Phase {
    /// Token present, first check running.
    Checking,
    SignedOut,
    Pairing(Pairing),
    /// Signed in, but no active residential IP.
    NeedsPurchase,
    Ready,
    /// The check failed and the grace period has run out (or there was never a good check).
    Offline(String),
}

impl Phase {
    pub fn unlocks_console(&self) -> bool {
        matches!(self, Phase::Ready)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CheckOutcome {
    Ok(Me),
    SignedOut,
    Failed(String),
}

/// Pure decision used after every entitlement check.
pub fn phase_after_check(cache: Option<&Cache>, outcome: &CheckOutcome, now: u64) -> Phase {
    match outcome {
        CheckOutcome::Ok(me) if me.entitlement.active => Phase::Ready,
        CheckOutcome::Ok(_) => Phase::NeedsPurchase,
        CheckOutcome::SignedOut => Phase::SignedOut,
        CheckOutcome::Failed(err) => match cache {
            Some(c) if within_grace(c, now) => {
                if c.me.entitlement.active {
                    Phase::Ready
                } else {
                    Phase::NeedsPurchase
                }
            }
            _ => Phase::Offline(err.clone()),
        },
    }
}

/// Phase shown at launch, before the first network check finishes.
pub fn phase_at_launch(has_token: bool, cache: Option<&Cache>, now: u64) -> Phase {
    if !has_token {
        return Phase::SignedOut;
    }
    match cache {
        Some(c) if within_grace(c, now) && c.me.entitlement.active => Phase::Ready,
        _ => Phase::Checking,
    }
}

fn within_grace(c: &Cache, now: u64) -> bool {
    now >= c.checked_at.saturating_sub(300) && now.saturating_sub(c.checked_at) <= c.me.grace()
}

/// Add the account's active IPs to every target's whitelist and drop IPs this app added
/// earlier that are no longer active. Entries the user typed are never touched.
/// Returns `true` when anything changed.
pub fn merge_whitelists(
    targets: &mut [cg_protocol::model::Target],
    active: &[String],
    previously_added: &[String],
) -> bool {
    let mut changed = false;
    for t in targets.iter_mut() {
        let before = t.expect_ips.clone();
        t.expect_ips
            .retain(|ip| !(previously_added.contains(ip) && !active.contains(ip)));
        for ip in active {
            if !t.expect_ips.iter().any(|e| e.trim() == ip) {
                t.expect_ips.push(ip.clone());
            }
        }
        changed |= t.expect_ips != before;
    }
    changed
}

/// Subscription refresh must never broaden an active Desktop account's fixed-IP rule.
pub fn merge_whitelists_with_claude_binding(
    targets: &mut [cg_protocol::model::Target],
    active: &[String],
    previous: &[String],
    claude_binding: Option<&[String]>,
) -> bool {
    let mut changed = false;
    for target in targets {
        if target.id == "claude"
            && let Some(binding) = claude_binding
        {
            changed |= target.expect_ips != binding || !target.expect_regions.is_empty();
            target.expect_ips = binding.to_vec();
            target.expect_regions.clear();
        } else {
            changed |= merge_whitelists(std::slice::from_mut(target), active, previous);
        }
    }
    changed
}

// ---------------------------------------------------------------- HTTP

pub(crate) fn curl_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' | '\r' => out.push(' '),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub(crate) fn curl_program() -> &'static str {
    if cfg!(windows) {
        "curl.exe"
    } else {
        "/usr/bin/curl"
    }
}

/// Returns `(status, body)`. Any transport problem becomes `Err` with a short message.
fn http(
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Option<&serde_json::Value>,
) -> Result<(u16, String), String> {
    let url = format!("{}{}", base_url(), path);
    let mut cfg = String::new();
    cfg.push_str(&format!("url = {}\n", curl_quote(&url)));
    cfg.push_str(&format!("request = {}\n", curl_quote(method)));
    cfg.push_str("header = \"Accept: application/json\"\n");
    cfg.push_str(&format!(
        "user-agent = {}\n",
        curl_quote(&format!("NOVA-Guard/{}", env!("CARGO_PKG_VERSION")))
    ));
    if let Some(token) = bearer {
        cfg.push_str(&format!(
            "header = {}\n",
            curl_quote(&format!("Authorization: Bearer {token}"))
        ));
    }
    if let Some(json) = body {
        cfg.push_str("header = \"Content-Type: application/json\"\n");
        cfg.push_str(&format!(
            "data-binary = {}\n",
            curl_quote(&json.to_string())
        ));
    }
    cfg.push_str(
        "silent\nshow-error\nmax-time = 20\nconnect-timeout = 10\nproto = \"=https,http\"\n",
    );
    cfg.push_str("write-out = \"\\n%{http_code}\"\n");

    let mut cmd = Command::new(curl_program());
    cmd.args(["-q", "-K", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().map_err(|e| format!("无法启动网络请求：{e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(cfg.as_bytes())
            .map_err(|e| format!("网络请求失败：{e}"))?;
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("网络请求失败：{e}"))?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let (body, code) = text.rsplit_once('\n').unwrap_or(("", text.as_str()));
    let status: u16 = code.trim().parse().unwrap_or(0);
    if status == 0 {
        let err = String::from_utf8_lossy(&out.stderr);
        let err = err.trim();
        return Err(if err.is_empty() {
            "无法连接 NOVA 服务器".into()
        } else {
            format!(
                "无法连接 NOVA 服务器（{}）",
                err.chars().take(120).collect::<String>()
            )
        });
    }
    Ok((status, body.to_string()))
}

fn error_code(body: &str) -> Option<String> {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()?
        .get("error")?
        .as_str()
        .map(str::to_string)
}

/// Begin a browser pairing. Returns the code to show and the link to open.
pub fn start_pairing() -> Result<Pairing, String> {
    let verifier = b64url(&random_bytes(32)?);
    let challenge = b64url(&sha256(verifier.as_bytes()));
    let body = serde_json::json!({
        "code_challenge": challenge,
        "device_name": device_name(),
        "platform": if cfg!(windows) { "windows" } else { "macos" },
    });
    let (status, text) = http("POST", "/api/nova-guard/start", None, Some(&body))?;
    if status != 200 {
        return Err(match status {
            429 => "请求过于频繁，请稍后再试".into(),
            _ => format!("登录服务暂不可用（{status}）"),
        });
    }
    #[derive(Deserialize)]
    struct Start {
        request_id: String,
        user_code: String,
        verification_uri: String,
        expires_in: u64,
        interval: u64,
    }
    let s: Start =
        serde_json::from_str(&text).map_err(|_| "登录服务返回了无法识别的内容".to_string())?;
    Ok(Pairing {
        request_id: s.request_id,
        user_code: s.user_code,
        verification_uri: s.verification_uri,
        verifier,
        expires_at: now_secs() + s.expires_in.min(1800),
        interval: s.interval.clamp(2, 30),
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PollOutcome {
    Pending,
    Token(String),
    Failed(String),
}

pub fn poll_pairing(p: &Pairing) -> PollOutcome {
    if now_secs() >= p.expires_at {
        return PollOutcome::Failed("配对码已过期，请重新登录".into());
    }
    let body = serde_json::json!({ "request_id": p.request_id });
    match http(
        "POST",
        "/api/nova-guard/token",
        Some(&p.verifier),
        Some(&body),
    ) {
        Err(_) => PollOutcome::Pending, // keep polling through brief outages
        Ok((202, _)) => PollOutcome::Pending,
        Ok((200, text)) => match serde_json::from_str::<serde_json::Value>(&text)
            .ok()
            .and_then(|v| v.get("token")?.as_str().map(str::to_string))
        {
            Some(t) if valid_token(&t) => PollOutcome::Token(t),
            _ => PollOutcome::Failed("登录服务返回了无法识别的内容".into()),
        },
        Ok((_, text)) => PollOutcome::Failed(match error_code(&text).as_deref() {
            Some("access_denied") => "已在网站上拒绝此次登录".into(),
            Some("expired_token") => "配对码已过期，请重新登录".into(),
            Some("device_limit") => "此账户登录的设备已达上限，请在网站上移除一台设备后重试".into(),
            _ => "登录未完成，请重新登录".into(),
        }),
    }
}

pub fn check(token: &str) -> CheckOutcome {
    match http("GET", "/api/nova-guard/me", Some(token), None) {
        Err(e) => CheckOutcome::Failed(e),
        Ok((200, text)) => match serde_json::from_str::<Me>(&text) {
            Ok(me) => CheckOutcome::Ok(me),
            Err(_) => CheckOutcome::Failed("账户服务返回了无法识别的内容".into()),
        },
        Ok((401, _)) => CheckOutcome::SignedOut,
        Ok((status, _)) => CheckOutcome::Failed(format!("账户服务暂不可用（{status}）")),
    }
}

pub fn logout(token: &str) {
    let _ = http(
        "POST",
        "/api/nova-guard/logout",
        Some(token),
        Some(&serde_json::json!({})),
    );
}

pub fn valid_token(t: &str) -> bool {
    t.len() == 68
        && t.starts_with("ngd_")
        && t[4..]
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn device_name() -> String {
    let raw = {
        #[cfg(target_os = "macos")]
        {
            Command::new("/usr/sbin/scutil")
                .args(["--get", "ComputerName"])
                .output()
                .ok()
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                .unwrap_or_default()
        }
        #[cfg(not(target_os = "macos"))]
        {
            std::env::var("COMPUTERNAME").unwrap_or_default()
        }
    };
    let clean: String = raw
        .chars()
        .filter(|c| !c.is_control() && *c != '<' && *c != '>')
        .take(60)
        .collect();
    let clean = clean.trim().to_string();
    if clean.is_empty() {
        if cfg!(windows) {
            "Windows 电脑".into()
        } else {
            "Mac".into()
        }
    } else {
        clean
    }
}

// ---------------------------------------------------------------- storage

fn state_dir() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME")
            .map(|h| PathBuf::from(h).join("Library/Application Support/NOVA Guard/Account"))
    }
    #[cfg(windows)]
    {
        std::env::var_os("APPDATA").map(|a| PathBuf::from(a).join("NovaGuard").join("Account"))
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".nova-guard/account"))
    }
}

pub(crate) fn private_dir() -> Option<PathBuf> {
    let dir = state_dir()?;
    std::fs::create_dir_all(&dir).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    Some(dir)
}

pub fn load_cache() -> Option<Cache> {
    let text = std::fs::read_to_string(state_dir()?.join("account.json")).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn save_cache(c: &Cache) {
    let Some(dir) = private_dir() else { return };
    let tmp = dir.join("account.json.tmp");
    if let Ok(text) = serde_json::to_string_pretty(c)
        && std::fs::write(&tmp, text).is_ok()
    {
        let _ = std::fs::rename(&tmp, dir.join("account.json"));
    }
}

pub fn clear_cache() {
    if let Some(dir) = state_dir() {
        let _ = std::fs::remove_file(dir.join("account.json"));
    }
}

#[cfg(target_os = "macos")]
pub fn load_token() -> Option<String> {
    let out = Command::new("/usr/bin/security")
        .args([
            "find-generic-password",
            "-s",
            KEYCHAIN_SERVICE,
            "-a",
            "device",
            "-w",
        ])
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let t = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.status.success() && valid_token(&t)).then_some(t)
}

#[cfg(target_os = "macos")]
pub fn save_token(token: &str) -> Result<(), String> {
    if !valid_token(token) {
        return Err("登录凭据格式无效".into());
    }
    // `security -i` reads the command from stdin, keeping the token off the command line.
    let mut child = Command::new("/usr/bin/security")
        .arg("-i")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法写入钥匙串：{e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let line = format!(
            "add-generic-password -U -s {KEYCHAIN_SERVICE} -a device -l \"NOVA Guard 账户\" -w {token}\nquit\n"
        );
        stdin
            .write_all(line.as_bytes())
            .map_err(|e| format!("无法写入钥匙串：{e}"))?;
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("无法写入钥匙串：{e}"))?;
    if load_token().as_deref() == Some(token) {
        Ok(())
    } else {
        Err(format!(
            "无法写入钥匙串：{}",
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    }
}

#[cfg(target_os = "macos")]
pub fn delete_token() {
    let _ = Command::new("/usr/bin/security")
        .args([
            "delete-generic-password",
            "-s",
            KEYCHAIN_SERVICE,
            "-a",
            "device",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(windows)]
pub fn load_token() -> Option<String> {
    let sealed = std::fs::read(state_dir()?.join("device.bin")).ok()?;
    let t = String::from_utf8(win_dpapi(&sealed, false)?).ok()?;
    valid_token(&t).then_some(t)
}

#[cfg(windows)]
pub fn save_token(token: &str) -> Result<(), String> {
    if !valid_token(token) {
        return Err("登录凭据格式无效".into());
    }
    let dir = private_dir().ok_or("无法创建账户目录")?;
    let sealed = win_dpapi(token.as_bytes(), true).ok_or("无法加密登录凭据")?;
    std::fs::write(dir.join("device.bin"), sealed).map_err(|e| format!("无法保存登录凭据：{e}"))
}

#[cfg(windows)]
pub fn delete_token() {
    if let Some(dir) = state_dir() {
        let _ = std::fs::remove_file(dir.join("device.bin"));
    }
}

/// Current-user DPAPI: the sealed token is useless to other Windows accounts.
#[cfg(windows)]
pub(crate) fn win_dpapi(data: &[u8], protect: bool) -> Option<Vec<u8>> {
    use windows::Win32::Foundation::{HLOCAL, LocalFree};
    use windows::Win32::Security::Cryptography::{
        CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len() as u32,
        pbData: data.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        let ok = if protect {
            CryptProtectData(
                &input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok.is_err() || output.pbData.is_null() {
            return None;
        }
        let bytes = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        let _ = LocalFree(HLOCAL(output.pbData as _));
        Some(bytes)
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn load_token() -> Option<String> {
    None
}
#[cfg(not(any(target_os = "macos", windows)))]
pub fn save_token(_: &str) -> Result<(), String> {
    Err("unsupported".into())
}
#[cfg(not(any(target_os = "macos", windows)))]
pub fn delete_token() {}

// ---------------------------------------------------------------- crypto helpers

#[cfg(unix)]
fn random_bytes(n: usize) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let mut buf = vec![0u8; n];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut buf))
        .map_err(|e| format!("无法生成随机数：{e}"))?;
    Ok(buf)
}

#[cfg(windows)]
fn random_bytes(n: usize) -> Result<Vec<u8>, String> {
    use windows::Win32::Security::Cryptography::{
        BCRYPT_USE_SYSTEM_PREFERRED_RNG, BCryptGenRandom,
    };
    let mut buf = vec![0u8; n];
    unsafe { BCryptGenRandom(None, &mut buf, BCRYPT_USE_SYSTEM_PREFERRED_RNG) }
        .ok()
        .map_err(|e| format!("无法生成随机数：{e}"))?;
    Ok(buf)
}

pub fn b64url(data: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        let chars = [(n >> 18) & 63, (n >> 12) & 63, (n >> 6) & 63, n & 63];
        for c in chars.iter().take(chunk.len() + 1) {
            out.push(A[*c as usize] as char);
        }
    }
    out
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut msg = data.to_vec();
    let bits = (data.len() as u64).wrapping_mul(8);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bits.to_be_bytes());
    for block in msg.chunks(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[4 * i],
                block[4 * i + 1],
                block[4 * i + 2],
                block[4 * i + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ (!e & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (slot, v) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(v);
        }
    }
    let mut out = [0u8; 32];
    for (i, v) in h.iter().enumerate() {
        out[4 * i..4 * i + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn me(active: bool) -> Me {
        Me {
            entitlement: Entitlement {
                active,
                ips: vec![],
            },
            grace_seconds: 3600,
            ..Default::default()
        }
    }

    #[test]
    fn sha256_and_b64url_match_reference_vectors() {
        let hex: String = sha256(b"abc").iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(
            hex,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let hex: String = sha256(b"").iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(
            hex,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        let hex: String = sha256(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        assert_eq!(
            hex,
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
        // RFC 7636 appendix B
        let v = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(
            b64url(&sha256(v.as_bytes())),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert_eq!(b64url(b"f"), "Zg");
        assert_eq!(b64url(b"fo"), "Zm8");
        assert_eq!(b64url(b"foo"), "Zm9v");
        assert_eq!(b64url(&[0u8; 32]).len(), 43);
    }

    #[test]
    fn launch_and_check_phases() {
        let fresh = Cache {
            me: me(true),
            checked_at: 10_000,
            auto_ips: vec![],
        };
        assert_eq!(
            phase_at_launch(false, Some(&fresh), 10_100),
            Phase::SignedOut
        );
        assert_eq!(phase_at_launch(true, Some(&fresh), 10_100), Phase::Ready);
        assert_eq!(phase_at_launch(true, Some(&fresh), 20_000), Phase::Checking);
        assert_eq!(phase_at_launch(true, None, 10_100), Phase::Checking);

        let fail = CheckOutcome::Failed("x".into());
        assert_eq!(phase_after_check(Some(&fresh), &fail, 10_100), Phase::Ready);
        assert_eq!(
            phase_after_check(Some(&fresh), &fail, 20_000),
            Phase::Offline("x".into())
        );
        assert_eq!(
            phase_after_check(None, &fail, 10_100),
            Phase::Offline("x".into())
        );
        // A clock set far back must not extend the grace period.
        assert_eq!(
            phase_after_check(Some(&fresh), &fail, 1_000),
            Phase::Offline("x".into())
        );
        assert_eq!(
            phase_after_check(Some(&fresh), &CheckOutcome::SignedOut, 10_100),
            Phase::SignedOut
        );
        assert_eq!(
            phase_after_check(None, &CheckOutcome::Ok(me(false)), 0),
            Phase::NeedsPurchase
        );
        assert_eq!(
            phase_after_check(None, &CheckOutcome::Ok(me(true)), 0),
            Phase::Ready
        );
        assert!(Phase::Ready.unlocks_console());
        assert!(!Phase::NeedsPurchase.unlocks_console());
    }

    #[test]
    fn whitelist_merge_keeps_user_entries_and_retires_expired_auto_ips() {
        let mut t: cg_protocol::model::Target = serde_json::from_value(serde_json::json!({
            "id": "claude", "name": "Claude", "anchor_url": "https://claude.ai", "expect_ips": ["10.0.0.0/8", "1.1.1.1"]
        })).unwrap();
        let mut targets = vec![t.clone()];
        assert!(merge_whitelists(
            &mut targets,
            &["2.2.2.2".into()],
            &["1.1.1.1".into()]
        ));
        assert_eq!(targets[0].expect_ips, vec!["10.0.0.0/8", "2.2.2.2"]);
        assert!(!merge_whitelists(
            &mut targets,
            &["2.2.2.2".into()],
            &["2.2.2.2".into()]
        ));
        t.expect_ips = vec!["2.2.2.2 ".into()];
        let mut targets = vec![t];
        assert!(!merge_whitelists(&mut targets, &["2.2.2.2".into()], &[]));
    }

    #[test]
    fn entitlement_refresh_cannot_add_other_accounts_ip_to_active_claude() {
        let target: cg_protocol::model::Target = serde_json::from_value(serde_json::json!({
            "id":"claude", "name":"Claude", "anchor_url":"https://claude.ai",
            "expect_ips":["1.1.1.1"], "expect_regions":["US"]
        }))
        .unwrap();
        let mut targets = vec![target];
        merge_whitelists_with_claude_binding(
            &mut targets,
            &["1.1.1.1".into(), "8.8.8.8".into()],
            &[],
            Some(&["1.1.1.1".into()]),
        );
        assert_eq!(targets[0].expect_ips, vec!["1.1.1.1"]);
        assert!(targets[0].expect_regions.is_empty());
    }

    #[test]
    fn tokens_and_quoting() {
        assert!(valid_token(&format!("ngd_{}", "a1".repeat(32))));
        assert!(!valid_token(&format!("ngd_{}", "A1".repeat(32))));
        assert!(!valid_token("ngd_short"));
        assert_eq!(curl_quote(r#"a"b\c"#), r#""a\"b\\c""#);
        assert!(is_allowed_base("https://cdkai.cc"));
        assert!(is_allowed_base("http://127.0.0.1:8000"));
        assert!(!is_allowed_base("http://evil.example"));
    }
}
