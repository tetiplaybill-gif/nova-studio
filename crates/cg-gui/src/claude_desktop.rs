//! Claude subscription usage through the Claude Desktop app's own claude.ai session, the same
//! source CodexBar calls "Claude Desktop" (MIT). Used when this computer has no Claude Code login.
//!
//! Everything stays on this computer. The session cookie is decrypted in memory, sent only to
//! claude.ai over the guard-verified route, cached until the cookie database changes, and never
//! logged or written to disk. Reading needs the user's explicit consent in the usage card.

use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

/// Usage card asks for consent before the first read.
pub const CONSENT: &str = "DESKTOP_CONSENT";
/// The user declined the system prompt; stop asking until they press the button again.
pub const DENIED: &str = "DESKTOP_DENIED";

/// Decrypted session, memory only. Locked briefly, so the UI thread may touch it.
struct CachedSession {
    key: String,
    revision: Vec<CookieRevision>,
    scope: String,
}

#[derive(Clone, PartialEq, Eq)]
struct CookieRevision {
    path: PathBuf,
    len: u64,
    modified: std::time::SystemTime,
}

static SESSION: Mutex<Option<CachedSession>> = Mutex::new(None);
/// Serializes slow reads (they may wait on a macOS prompt); background threads only.
static READING: Mutex<()> = Mutex::new(());
/// Set when the user declines the system prompt, so periodic refreshes never ask again.
static DENIED_LATCH: AtomicBool = AtomicBool::new(false);
/// Bumped by `forget`; a read that started earlier is not cached.
static EPOCH: AtomicU64 = AtomicU64::new(0);

fn cookie_revision(dirs: &[PathBuf]) -> Option<Vec<CookieRevision>> {
    let mut revision = Vec::new();
    for db in dirs.iter().filter_map(|dir| cookie_db_in(dir)) {
        let mut wal = db.as_os_str().to_owned();
        wal.push("-wal");
        for path in [db, PathBuf::from(wal)] {
            match std::fs::metadata(&path) {
                Ok(m) => revision.push(CookieRevision {
                    path,
                    len: m.len(),
                    modified: m.modified().ok()?,
                }),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return None,
            }
        }
    }
    (!revision.is_empty()).then_some(revision)
}

fn cached(revision: &Option<Vec<CookieRevision>>, scope: &str) -> Option<String> {
    let revision = revision.as_ref()?;
    SESSION.lock().ok().and_then(|s| {
        s.as_ref()
            .filter(|s| &s.revision == revision && s.scope == scope)
            .map(|s| s.key.clone())
    })
}

/// Drop the in-memory session and any earlier refusal (consent given again, consent withdrawn,
/// or claude.ai rejected the session). Cheap; safe on the UI thread.
pub fn forget() {
    if let Ok(mut s) = SESSION.lock() {
        *s = None;
    }
    EPOCH.fetch_add(1, Ordering::SeqCst);
    DENIED_LATCH.store(false, Ordering::SeqCst);
}

/// Folders where Claude Desktop keeps its profile, most specific first.
pub fn profile_dirs() -> Vec<PathBuf> {
    #[allow(unused_mut)]
    let mut out = Vec::new();
    #[cfg(target_os = "macos")]
    if let Some(h) = std::env::var_os("HOME") {
        out.push(PathBuf::from(h).join("Library/Application Support/Claude"));
    }
    #[cfg(windows)]
    {
        // 2026 Windows Claude Desktop MSIX migrates userData into %LOCALAPPDATA%\Claude-Data\claude_*.
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            let local_root = PathBuf::from(&local);
            if let Ok(rd) = std::fs::read_dir(local_root.join("Claude-Data")) {
                let mut migrated: Vec<_> = rd
                    .flatten()
                    .map(|e| e.path())
                    .filter(|p| {
                        p.is_dir()
                            && p.file_name()
                                .and_then(|n| n.to_str())
                                .is_some_and(|n| n.to_ascii_lowercase().starts_with("claude_"))
                    })
                    .collect();
                migrated.sort();
                out.extend(migrated);
            }
            // Legacy MSIX builds redirect %APPDATA% into the package's LocalCache.
            if let Ok(rd) = std::fs::read_dir(local_root.join("Packages")) {
                let mut pkgs: Vec<_> = rd
                    .flatten()
                    .map(|e| e.path())
                    .filter(|p| {
                        p.file_name()
                            .and_then(|n| n.to_str())
                            .is_some_and(|n| n.starts_with("Claude_"))
                    })
                    .map(|p| p.join(r"LocalCache\Roaming\Claude"))
                    .collect();
                pkgs.sort();
                out.extend(pkgs);
            }
        }
        if let Some(roaming) = std::env::var_os("APPDATA") {
            out.push(PathBuf::from(roaming).join("Claude"));
        }
    }
    out
}

/// Cookie database inside a profile folder (newer Chromium keeps it under `Network`).
pub fn cookie_db_in(dir: &Path) -> Option<PathBuf> {
    [dir.join("Network").join("Cookies"), dir.join("Cookies")]
        .into_iter()
        .find(|p| p.is_file())
}

pub fn installed() -> bool {
    profile_dirs().iter().any(|d| cookie_db_in(d).is_some())
}

/// The decrypted session key, from memory when this run already read it. At most one read
/// runs at a time, and after a refusal no read (and so no system prompt) happens until `forget`.
pub fn session_key() -> Result<String, String> {
    session_key_in(&profile_dirs())
}

/// Only the requested account's directories are eligible. No default-profile fallback.
pub fn session_key_in(dirs: &[PathBuf]) -> Result<String, String> {
    session_key_in_scoped(dirs, "default")
}

pub fn session_key_in_scoped(dirs: &[PathBuf], scope: &str) -> Result<String, String> {
    let revision = cookie_revision(dirs);
    if let Some(k) = cached(&revision, scope) {
        return Ok(k);
    }
    let _reading = READING.lock().unwrap_or_else(|p| p.into_inner());
    let revision = cookie_revision(dirs);
    if let Some(k) = cached(&revision, scope) {
        return Ok(k);
    }
    if DENIED_LATCH.load(Ordering::SeqCst) {
        return Err(DENIED.into());
    }
    let epoch = EPOCH.load(Ordering::SeqCst);
    let res = read_session_key_in(dirs);
    match &res {
        Ok(k) if EPOCH.load(Ordering::SeqCst) == epoch && cookie_revision(dirs) == revision => {
            if let Ok(mut s) = SESSION.lock() {
                *s = revision.map(|revision| CachedSession {
                    key: k.clone(),
                    revision,
                    scope: scope.to_owned(),
                });
            }
        }
        Err(e) if e == DENIED => DENIED_LATCH.store(true, Ordering::SeqCst),
        _ => {}
    }
    res
}

fn read_session_key_in(dirs: &[PathBuf]) -> Result<String, String> {
    let dirs: Vec<&PathBuf> = dirs.iter().filter(|d| cookie_db_in(d).is_some()).collect();
    if dirs.is_empty() {
        return Err("未找到 Claude 桌面端的登录数据，请安装并登录 Claude 桌面端".into());
    }
    let mut last = String::new();
    for dir in dirs {
        match platform::read(dir) {
            Ok(k) => return Ok(k),
            Err(e) if e == DENIED => return Err(e),
            Err(e) => last = e,
        }
    }
    Err(last)
}

// ---------------------------------------------------------------- cookie rows (shared)

/// One `sessionKey` row from the cookie database.
#[derive(Clone, Debug, PartialEq)]
pub struct CookieRow {
    pub host: String,
    pub encrypted: Vec<u8>,
    pub plain: Vec<u8>,
    /// Chromium time: microseconds since 1601-01-01, 0 for a session cookie.
    pub expires: i64,
}

pub const COOKIE_QUERY: &str = "select host_key, hex(encrypted_value), hex(value), expires_utc \
     from cookies where name = 'sessionKey' and host_key in ('.claude.ai', 'claude.ai') \
     order by expires_utc desc";

fn chromium_now() -> i64 {
    (chrono::Utc::now().timestamp() + 11_644_473_600) * 1_000_000
}

pub fn parse_hex(s: &str) -> Option<Vec<u8>> {
    let s = s.trim();
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

/// `host|HEX|HEX|expires` lines from `sqlite3 -separator '|'`.
pub fn parse_rows(out: &str) -> Vec<CookieRow> {
    out.lines()
        .filter_map(|l| {
            let mut f = l.trim_end_matches('\r').split('|');
            Some(CookieRow {
                host: f.next()?.to_string(),
                encrypted: parse_hex(f.next()?)?,
                plain: parse_hex(f.next()?)?,
                expires: f.next()?.trim().parse().unwrap_or(0),
            })
        })
        .collect()
}

/// Live rows first; `.claude.ai` before `claude.ai`; later expiry first.
pub fn usable_rows(mut rows: Vec<CookieRow>, now: i64) -> Result<Vec<CookieRow>, String> {
    if rows.is_empty() {
        return Err("Claude 桌面端尚未登录，请打开 Claude 桌面端并登录".into());
    }
    rows.retain(|r| r.expires == 0 || r.expires > now);
    if rows.is_empty() {
        return Err("Claude 桌面端登录已过期，请打开 Claude 桌面端重新登录".into());
    }
    rows.sort_by(|a, b| {
        (b.host == ".claude.ai")
            .cmp(&(a.host == ".claude.ai"))
            .then(b.expires.cmp(&a.expires))
    });
    Ok(rows)
}

/// Newer Chromium (cookie DB version 24+) prefixes the plaintext with SHA-256(host_key).
/// Like CodexBar, only a printable `sk-ant-` token counts, so a wrong key can never pass.
pub fn pick_session_key(plain: &[u8]) -> Option<String> {
    let token = |b: &[u8]| -> Option<String> {
        (b.len() >= 20 && b.starts_with(b"sk-ant-") && b.iter().all(|c| (0x21..=0x7e).contains(c)))
            .then(|| String::from_utf8_lossy(b).into_owned())
    };
    token(plain).or_else(|| plain.get(32..).and_then(token))
}

/// Shared by both platforms: rows -> first decryptable session key.
fn first_key(
    rows: Vec<CookieRow>,
    mut decrypt: impl FnMut(&[u8]) -> Result<Vec<u8>, String>,
) -> Result<String, String> {
    let rows = usable_rows(rows, chromium_now())?;
    let mut last = "无法解密 Claude 桌面端的登录信息".to_string();
    for r in rows {
        if let Some(k) = pick_session_key(&r.plain) {
            return Ok(k);
        }
        if r.encrypted.is_empty() {
            continue;
        }
        match decrypt(&r.encrypted) {
            Ok(mut plain) => {
                let k = pick_session_key(&plain);
                plain.fill(0);
                if let Some(k) = k {
                    return Ok(k);
                }
            }
            Err(e) if e == DENIED => return Err(e),
            Err(e) => last = e,
        }
    }
    Err(last)
}

/// Private throwaway copy of the database (+ WAL) so the running app's file is never touched.
fn private_dir_builder() -> std::fs::DirBuilder {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        let mut b = std::fs::DirBuilder::new();
        b.mode(0o700);
        b
    }
    #[cfg(not(unix))]
    std::fs::DirBuilder::new()
}

fn private_copy(db: &Path) -> Result<PathBuf, String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!("nova-cd-{}-{stamp}", std::process::id()));
    let b = private_dir_builder();
    b.create(&dir)
        .map_err(|e| format!("无法创建临时目录：{e}"))?;
    let name = db.file_name().unwrap_or_default();
    if let Err(e) = std::fs::copy(db, dir.join(name)) {
        let _ = std::fs::remove_dir_all(&dir);
        // Windows: a running Claude Desktop may hold the file open exclusively.
        if e.raw_os_error() == Some(32) {
            return Err("Claude 桌面端正在使用登录数据，请退出 Claude 桌面端后点「刷新」".into());
        }
        return Err(format!("无法读取 Claude 桌面端的登录数据：{e}"));
    }
    for ext in ["-wal", "-journal"] {
        let mut s = db.as_os_str().to_owned();
        s.push(ext);
        let side = PathBuf::from(s);
        if side.is_file() {
            let mut n = name.to_owned();
            n.push(ext);
            let _ = std::fs::copy(&side, dir.join(n));
        }
    }
    Ok(dir)
}

// ---------------------------------------------------------------- claude.ai web API (shared)

/// CodexBar: the org with chat capability, else one that is not API-only, else the first.
pub fn pick_org(orgs: &Value) -> Option<String> {
    let list = orgs.as_array()?;
    let caps = |o: &Value| -> Vec<String> {
        o.get("capabilities")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_lowercase)
                    .collect()
            })
            .unwrap_or_default()
    };
    let uuid = |o: &Value| o.get("uuid").and_then(Value::as_str).map(str::to_string);
    list.iter()
        .find(|o| caps(o).iter().any(|c| c == "chat"))
        .or_else(|| {
            list.iter().find(|o| {
                let c = caps(o);
                c.is_empty() || c.iter().any(|x| x != "api")
            })
        })
        .or_else(|| list.first())
        .and_then(uuid)
}

fn words(s: &str) -> Vec<String> {
    s.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(str::to_string)
        .collect()
}

/// CodexBar `ClaudePlan.webLoginMethod(rateLimitTier:billingType:seatTier:)`.
pub fn web_plan(tier: Option<&str>, billing: Option<&str>, seat: Option<&str>) -> Option<String> {
    let t = tier.unwrap_or("").trim().to_lowercase();
    let b = billing.unwrap_or("").trim().to_lowercase();
    let plan = if t.contains("max") {
        Some("Claude Max")
    } else if t.contains("pro") {
        Some("Claude Pro")
    } else if t.contains("team") {
        Some("Claude Team")
    } else if t.contains("enterprise") {
        Some("Claude Enterprise")
    } else if b.contains("stripe") && t.contains("claude") {
        Some("Claude Pro")
    } else {
        None
    };
    // Max carries its usage multiplier: "default_claude_max_20x" -> "Claude Max 20x".
    let branded = |p: &str| -> String {
        if p == "Claude Max" {
            let w = words(&t);
            if let Some(m) = w
                .iter()
                .position(|x| x == "max")
                .and_then(|i| w.get(i + 1))
                .filter(|m| m.ends_with('x') && m[..m.len() - 1].parse::<u32>().is_ok())
            {
                return format!("Claude Max {m}");
            }
        }
        p.to_string()
    };
    if let Some(p) = plan.filter(|p| *p != "Claude Team") {
        return Some(branded(p));
    }
    match seat.map(|s| s.trim().to_lowercase()).as_deref() {
        Some("team_standard") => Some("Claude Team Standard".into()),
        Some("team_tier_1") => Some("Claude Team Premium".into()),
        _ => plan.map(branded),
    }
}

/// `/api/account` -> (email, plan) for the selected organization.
pub fn parse_account(v: &Value, org: &str) -> (Option<String>, Option<String>) {
    let email = v
        .get("email_address")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let ms = v.get("memberships").and_then(Value::as_array);
    let m = ms.and_then(|a| {
        a.iter()
            .find(|m| m.pointer("/organization/uuid").and_then(Value::as_str) == Some(org))
            .or_else(|| a.first())
    });
    let s = |p: &str| m.and_then(|m| m.pointer(p)).and_then(Value::as_str);
    let plan = web_plan(
        s("/organization/rate_limit_tier"),
        s("/organization/billing_type"),
        s("/seat_tier"),
    );
    (email, plan)
}

// ---------------------------------------------------------------- platform: macOS

#[cfg(target_os = "macos")]
use mac as platform;
#[cfg(windows)]
use win as platform;
#[cfg(not(any(target_os = "macos", windows)))]
mod platform {
    pub fn read(_: &std::path::Path) -> Result<String, String> {
        Err("此平台不支持读取 Claude 桌面端".into())
    }
}

#[cfg(any(target_os = "macos", test))]
#[allow(dead_code)]
pub(crate) mod mac {
    use super::*;

    /// Electron keeps the cookie encryption password under "<App> Safe Storage".
    pub const SERVICES: &[&str] = &["Claude Safe Storage", "Claude Desktop Safe Storage"];

    pub fn read(dir: &Path) -> Result<String, String> {
        read_with(dir, derive_key)
    }

    /// `key` derives the AES key; called at most once, and only if a row needs decrypting.
    pub fn read_with(
        dir: &Path,
        key: impl FnOnce() -> Result<[u8; 16], String>,
    ) -> Result<String, String> {
        let db = cookie_db_in(dir).ok_or("未找到 Claude 桌面端的登录数据")?;
        let tmp = private_copy(&db)?;
        let copy = tmp.join(db.file_name().unwrap_or_default());
        let out = std::process::Command::new("/usr/bin/sqlite3")
            .args(["-noheader", "-separator", "|"])
            .arg(&copy)
            .arg(COOKIE_QUERY)
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output();
        let _ = std::fs::remove_dir_all(&tmp);
        let out = out.map_err(|e| format!("无法读取 Claude 桌面端的登录数据：{e}"))?;
        if !out.status.success() {
            return Err("无法读取 Claude 桌面端的登录数据".into());
        }
        let rows = parse_rows(&String::from_utf8_lossy(&out.stdout));
        let mut provider = Some(key);
        let mut derived: Option<[u8; 16]> = None;
        let res = first_key(rows, |enc| {
            let k = match derived {
                Some(k) => k,
                None => {
                    let make = provider.take().ok_or("无法派生 Claude 桌面端的解密密钥")?;
                    let k = make()?;
                    derived = Some(k);
                    k
                }
            };
            decrypt_v10(&k, enc)
        });
        if let Some(mut k) = derived {
            k.fill(0);
        }
        res
    }

    fn derive_key() -> Result<[u8; 16], String> {
        let mut last = "未找到 Claude 桌面端的加密钥匙，请先打开并登录 Claude 桌面端".to_string();
        for svc in SERVICES {
            match keychain::password(svc) {
                Ok(mut pw) => {
                    let k = pbkdf2_sha1(&pw);
                    pw.fill(0);
                    return k;
                }
                Err(keychain::Error::NotFound) => continue,
                Err(keychain::Error::Denied) => return Err(DENIED.into()),
                Err(keychain::Error::Other(code)) => {
                    last = format!("无法读取钥匙串（{code}）");
                }
            }
        }
        Err(last)
    }

    /// Chromium on macOS: PBKDF2-HMAC-SHA1(password, "saltysalt", 1003) -> AES-128 key.
    pub fn pbkdf2_sha1(password: &[u8]) -> Result<[u8; 16], String> {
        let mut out = [0u8; 16];
        let st = unsafe {
            cc::CCKeyDerivationPBKDF(
                2, // kCCPBKDF2
                password.as_ptr(),
                password.len(),
                b"saltysalt".as_ptr(),
                9,
                1, // kCCPRFHmacAlgSHA1
                1003,
                out.as_mut_ptr(),
                out.len(),
            )
        };
        if st == 0 {
            Ok(out)
        } else {
            Err("无法派生 Claude 桌面端的解密密钥".into())
        }
    }

    /// `v10` + AES-128-CBC, IV of 16 spaces, PKCS#7 padding.
    pub fn decrypt_v10(key: &[u8; 16], enc: &[u8]) -> Result<Vec<u8>, String> {
        let body = enc
            .strip_prefix(b"v10")
            .or_else(|| enc.strip_prefix(b"v11"))
            .ok_or("Claude 桌面端使用了未知的加密格式")?;
        if body.is_empty() || body.len() % 16 != 0 {
            return Err("Claude 桌面端的登录信息已损坏".into());
        }
        let iv = [b' '; 16];
        let mut out = vec![0u8; body.len() + 16];
        let mut moved = 0usize;
        let st = unsafe {
            cc::CCCrypt(
                1, // kCCDecrypt
                0, // kCCAlgorithmAES
                1, // kCCOptionPKCS7Padding
                key.as_ptr(),
                16,
                iv.as_ptr(),
                body.as_ptr(),
                body.len(),
                out.as_mut_ptr(),
                out.len(),
                &mut moved,
            )
        };
        if st != 0 {
            out.fill(0);
            return Err("无法解密 Claude 桌面端的登录信息".into());
        }
        out.truncate(moved);
        Ok(out)
    }

    #[cfg(target_os = "macos")]
    mod cc {
        // CommonCrypto lives in libSystem, which every macOS binary links.
        unsafe extern "C" {
            pub fn CCKeyDerivationPBKDF(
                algorithm: u32,
                password: *const u8,
                password_len: usize,
                salt: *const u8,
                salt_len: usize,
                prf: u32,
                rounds: u32,
                derived_key: *mut u8,
                derived_key_len: usize,
            ) -> i32;
            pub fn CCCrypt(
                op: u32,
                alg: u32,
                options: u32,
                key: *const u8,
                key_len: usize,
                iv: *const u8,
                data_in: *const u8,
                data_in_len: usize,
                data_out: *mut u8,
                data_out_avail: usize,
                data_out_moved: *mut usize,
            ) -> i32;
        }
    }

    #[cfg(not(target_os = "macos"))]
    mod cc {
        // Lets the pure tests build elsewhere; never called off macOS.
        #[allow(non_snake_case, clippy::too_many_arguments)]
        pub unsafe fn CCKeyDerivationPBKDF(
            _: u32,
            _: *const u8,
            _: usize,
            _: *const u8,
            _: usize,
            _: u32,
            _: u32,
            _: *mut u8,
            _: usize,
        ) -> i32 {
            -1
        }
        #[allow(non_snake_case, clippy::too_many_arguments)]
        pub unsafe fn CCCrypt(
            _: u32,
            _: u32,
            _: u32,
            _: *const u8,
            _: usize,
            _: *const u8,
            _: *const u8,
            _: usize,
            _: *mut u8,
            _: usize,
            _: *mut usize,
        ) -> i32 {
            -1
        }
    }

    /// Reads from inside NOVA Guard itself, so the macOS prompt names NOVA Guard and
    /// "Always Allow" trusts only this app (never the general-purpose `security` tool).
    pub mod keychain {
        pub enum Error {
            NotFound,
            Denied,
            Other(i32),
        }

        #[cfg(target_os = "macos")]
        pub fn password(service: &str) -> Result<Vec<u8>, Error> {
            use core_foundation::base::{CFType, TCFType};
            use core_foundation::boolean::CFBoolean;
            use core_foundation::data::CFData;
            use core_foundation::dictionary::CFDictionary;
            use core_foundation::string::CFString;
            use core_foundation_sys::base::CFTypeRef;
            use core_foundation_sys::dictionary::CFDictionaryRef;
            use core_foundation_sys::string::CFStringRef;

            #[link(name = "Security", kind = "framework")]
            unsafe extern "C" {
                static kSecClass: CFStringRef;
                static kSecClassGenericPassword: CFStringRef;
                static kSecAttrService: CFStringRef;
                static kSecReturnData: CFStringRef;
                static kSecMatchLimit: CFStringRef;
                static kSecMatchLimitOne: CFStringRef;
                fn SecItemCopyMatching(query: CFDictionaryRef, result: *mut CFTypeRef) -> i32;
            }
            unsafe {
                let k = |r: CFStringRef| CFString::wrap_under_get_rule(r);
                let pairs: Vec<(CFString, CFType)> = vec![
                    (k(kSecClass), k(kSecClassGenericPassword).as_CFType()),
                    (k(kSecAttrService), CFString::new(service).as_CFType()),
                    (k(kSecReturnData), CFBoolean::true_value().as_CFType()),
                    (k(kSecMatchLimit), k(kSecMatchLimitOne).as_CFType()),
                ];
                let query = CFDictionary::from_CFType_pairs(&pairs);
                let mut out: CFTypeRef = std::ptr::null();
                match SecItemCopyMatching(query.as_concrete_TypeRef(), &mut out) {
                    0 if !out.is_null() => {
                        let data = CFData::wrap_under_create_rule(out as _);
                        Ok(data.bytes().to_vec())
                    }
                    -25300 => Err(Error::NotFound),
                    // errSecUserCanceled / errSecAuthFailed: the user declined the prompt.
                    -128 | -25293 => Err(Error::Denied),
                    // e.g. errSecInteractionNotAllowed (-25308): no prompt could be shown.
                    code => Err(Error::Other(code)),
                }
            }
        }

        #[cfg(not(target_os = "macos"))]
        pub fn password(_: &str) -> Result<Vec<u8>, Error> {
            Err(Error::NotFound)
        }
    }
}

// ---------------------------------------------------------------- platform: Windows

#[cfg(windows)]
pub(crate) mod win {
    use super::*;

    pub fn read(dir: &Path) -> Result<String, String> {
        let db = cookie_db_in(dir).ok_or("未找到 Claude 桌面端的登录数据")?;
        let state = std::fs::read_to_string(dir.join("Local State")).map_err(|_| {
            "未找到 Claude 桌面端的加密钥匙，请先打开并登录 Claude 桌面端".to_string()
        })?;
        let mut key = local_state_key(&state)?;
        let tmp = private_copy(&db)?;
        let copy = tmp.join(db.file_name().unwrap_or_default());
        let rows = sqlite::rows(&copy, COOKIE_QUERY);
        let _ = std::fs::remove_dir_all(&tmp);
        let res = first_key(rows?, |enc| decrypt_v10(&key, enc));
        key.fill(0);
        res
    }

    /// `os_crypt.encrypted_key` = base64("DPAPI" + DPAPI-sealed AES-256 key).
    pub fn local_state_key(state: &str) -> Result<[u8; 32], String> {
        use base64::Engine as _;
        let v: Value =
            serde_json::from_str(state).map_err(|_| "Claude 桌面端的配置无法识别".to_string())?;
        let b64 = v
            .pointer("/os_crypt/encrypted_key")
            .and_then(Value::as_str)
            .ok_or("Claude 桌面端尚未生成加密钥匙，请先打开并登录 Claude 桌面端")?;
        let raw = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|_| "Claude 桌面端的加密钥匙无法识别".to_string())?;
        let sealed = raw
            .strip_prefix(b"DPAPI")
            .ok_or("Claude 桌面端的加密钥匙格式未知")?;
        let mut plain =
            crate::account::win_dpapi(sealed, false).ok_or("无法解开 Claude 桌面端的加密钥匙")?;
        let key: Result<[u8; 32], _> = plain.as_slice().try_into();
        plain.fill(0);
        key.map_err(|_| "Claude 桌面端的加密钥匙长度不正确".to_string())
    }

    /// `v10` + 12-byte nonce + AES-256-GCM ciphertext + 16-byte tag.
    pub fn decrypt_v10(key: &[u8; 32], enc: &[u8]) -> Result<Vec<u8>, String> {
        use windows::Win32::Security::Cryptography::*;
        if enc.starts_with(b"v20") {
            return Err("此版本 Claude 桌面端使用了系统级加密，暂不支持读取".into());
        }
        let body = enc
            .strip_prefix(b"v10")
            .ok_or("Claude 桌面端使用了未知的加密格式")?;
        if body.len() < 12 + 16 {
            return Err("Claude 桌面端的登录信息已损坏".into());
        }
        let (nonce, rest) = body.split_at(12);
        let (ct, tag) = rest.split_at(rest.len() - 16);
        let mut nonce = nonce.to_vec();
        let mut tag = tag.to_vec();
        let mut out = vec![0u8; ct.len()];
        unsafe {
            let mut alg = BCRYPT_ALG_HANDLE::default();
            if BCryptOpenAlgorithmProvider(
                &mut alg,
                BCRYPT_AES_ALGORITHM,
                None,
                BCRYPT_OPEN_ALGORITHM_PROVIDER_FLAGS(0),
            )
            .0 < 0
            {
                return Err("无法初始化解密".into());
            }
            let mode: Vec<u8> = "ChainingModeGCM\0"
                .encode_utf16()
                .flat_map(|u| u.to_le_bytes())
                .collect();
            let mut result = Err("无法解密 Claude 桌面端的登录信息".to_string());
            if BCryptSetProperty(alg.into(), BCRYPT_CHAINING_MODE, &mode, 0).0 >= 0 {
                let mut hkey = BCRYPT_KEY_HANDLE::default();
                if BCryptGenerateSymmetricKey(alg, &mut hkey, None, key, 0).0 >= 0 {
                    let info = BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO {
                        cbSize: std::mem::size_of::<BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO>() as u32,
                        dwInfoVersion: BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO_VERSION,
                        pbNonce: nonce.as_mut_ptr(),
                        cbNonce: nonce.len() as u32,
                        pbTag: tag.as_mut_ptr(),
                        cbTag: tag.len() as u32,
                        ..Default::default()
                    };
                    let mut n = 0u32;
                    let st = BCryptDecrypt(
                        hkey,
                        Some(ct),
                        Some(&info as *const _ as *const core::ffi::c_void),
                        None,
                        Some(&mut out),
                        &mut n,
                        BCRYPT_FLAGS(0),
                    );
                    if st.0 >= 0 {
                        out.truncate(n as usize);
                        result = Ok(std::mem::take(&mut out));
                    }
                    let _ = BCryptDestroyKey(hkey);
                }
            }
            let _ = BCryptCloseAlgorithmProvider(alg, 0);
            out.fill(0);
            result
        }
    }

    /// Windows ships SQLite as `winsqlite3.dll` in System32; loaded on demand.
    mod sqlite {
        use super::*;
        use std::ffi::{CStr, CString, c_char, c_int, c_void};
        use windows::Win32::Foundation::{FreeLibrary, HANDLE};
        use windows::Win32::System::LibraryLoader::{
            GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW,
        };
        use windows::core::{PCSTR, w};

        type Open = unsafe extern "system" fn(
            *const c_char,
            *mut *mut c_void,
            c_int,
            *const c_char,
        ) -> c_int;
        type Prepare = unsafe extern "system" fn(
            *mut c_void,
            *const c_char,
            c_int,
            *mut *mut c_void,
            *mut *const c_char,
        ) -> c_int;
        type Step = unsafe extern "system" fn(*mut c_void) -> c_int;
        type ColText = unsafe extern "system" fn(*mut c_void, c_int) -> *const u8;
        type Done = unsafe extern "system" fn(*mut c_void) -> c_int;

        pub fn rows(db: &Path, sql: &str) -> Result<Vec<CookieRow>, String> {
            unsafe {
                let lib = LoadLibraryExW(
                    w!("winsqlite3.dll"),
                    HANDLE::default(),
                    LOAD_LIBRARY_SEARCH_SYSTEM32,
                )
                .map_err(|_| "此 Windows 缺少系统 SQLite 组件".to_string())?;
                let f = |n: &[u8]| GetProcAddress(lib, PCSTR(n.as_ptr()));
                let (Some(open), Some(prep), Some(step), Some(text), Some(fin), Some(close)) = (
                    f(b"sqlite3_open_v2\0"),
                    f(b"sqlite3_prepare_v2\0"),
                    f(b"sqlite3_step\0"),
                    f(b"sqlite3_column_text\0"),
                    f(b"sqlite3_finalize\0"),
                    f(b"sqlite3_close\0"),
                ) else {
                    let _ = FreeLibrary(lib);
                    return Err("此 Windows 的系统 SQLite 组件不完整".into());
                };
                let open: Open = std::mem::transmute(open);
                let prep: Prepare = std::mem::transmute(prep);
                let step: Step = std::mem::transmute(step);
                let text: ColText = std::mem::transmute(text);
                let fin: Done = std::mem::transmute(fin);
                let close: Done = std::mem::transmute(close);
                let path = CString::new(db.to_string_lossy().as_bytes())
                    .map_err(|_| "路径无效".to_string())?;
                let sql = CString::new(sql).map_err(|_| "查询无效".to_string())?;
                let mut conn: *mut c_void = std::ptr::null_mut();
                let mut out = Vec::new();
                // SQLITE_OPEN_READWRITE on our private copy so a WAL file can be replayed.
                let ok = open(path.as_ptr(), &mut conn, 0x2, std::ptr::null()) == 0;
                if ok {
                    let mut stmt: *mut c_void = std::ptr::null_mut();
                    if prep(conn, sql.as_ptr(), -1, &mut stmt, std::ptr::null_mut()) == 0 {
                        let col = |i: c_int| {
                            let p = text(stmt, i);
                            if p.is_null() {
                                String::new()
                            } else {
                                CStr::from_ptr(p as *const c_char)
                                    .to_string_lossy()
                                    .into_owned()
                            }
                        };
                        while step(stmt) == 100 {
                            let line = format!("{}|{}|{}|{}", col(0), col(1), col(2), col(3));
                            out.extend(parse_rows(&line));
                        }
                        fin(stmt);
                    }
                }
                if !conn.is_null() {
                    close(conn);
                }
                let _ = FreeLibrary(lib);
                if ok {
                    Ok(out)
                } else {
                    Err("无法读取 Claude 桌面端的登录数据".into())
                }
            }
        }
    }
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;

    const SK: &str = "sk-ant-sid01-TESTONLY-abcdefghijklmnopqrstuvwxyz0123456789-AAAA";

    #[test]
    fn rows_parse_and_order() {
        let out = "claude.ai|76313041|| 13400000000000000\n.claude.ai|763130||13500000000000000\nbad line\n";
        let rows = parse_rows(out);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].encrypted, b"v10A");
        let now = 13_000_000_000_000_000;
        let ordered = usable_rows(rows.clone(), now).unwrap();
        assert_eq!(ordered[0].host, ".claude.ai");
        assert!(
            usable_rows(rows, 14_000_000_000_000_000)
                .unwrap_err()
                .contains("过期")
        );
        assert!(
            usable_rows(Vec::new(), now)
                .unwrap_err()
                .contains("尚未登录")
        );
    }

    #[test]
    fn session_key_with_or_without_host_hash() {
        assert_eq!(pick_session_key(SK.as_bytes()).as_deref(), Some(SK));
        let mut hashed = vec![0x9fu8; 32];
        hashed.extend_from_slice(SK.as_bytes());
        assert_eq!(pick_session_key(&hashed).as_deref(), Some(SK));
        assert_eq!(pick_session_key(b"short"), None);
        assert_eq!(
            pick_session_key(b"readable-but-not-a-claude-session-token"),
            None
        );
    }

    #[test]
    fn plain_value_is_used_without_decrypting() {
        let rows = vec![CookieRow {
            host: ".claude.ai".into(),
            encrypted: Vec::new(),
            plain: SK.as_bytes().to_vec(),
            expires: 0,
        }];
        let k = first_key(rows, |_| panic!("should not decrypt")).unwrap();
        assert_eq!(k, SK);
    }

    #[test]
    fn denial_stops_without_trying_other_rows() {
        let row = CookieRow {
            host: ".claude.ai".into(),
            encrypted: b"v10xxxxxxxxxxxxxxxx".to_vec(),
            plain: Vec::new(),
            expires: 0,
        };
        let mut calls = 0;
        let e = first_key(vec![row.clone(), row], |_| {
            calls += 1;
            Err(DENIED.to_string())
        })
        .unwrap_err();
        assert_eq!(e, DENIED);
        assert_eq!(calls, 1);
    }

    #[test]
    fn org_selection_matches_codexbar() {
        let v: Value = serde_json::from_str(r#"[{"uuid":"api","capabilities":["api"]},{"uuid":"chat","capabilities":["chat","claude_pro"]}]"#).unwrap();
        assert_eq!(pick_org(&v).as_deref(), Some("chat"));
        let v: Value = serde_json::from_str(
            r#"[{"uuid":"api","capabilities":["api"]},{"uuid":"other","capabilities":["x"]}]"#,
        )
        .unwrap();
        assert_eq!(pick_org(&v).as_deref(), Some("other"));
        let v: Value = serde_json::from_str(r#"[{"uuid":"api","capabilities":["api"]}]"#).unwrap();
        assert_eq!(pick_org(&v).as_deref(), Some("api"));
        assert_eq!(pick_org(&Value::Null), None);
    }

    #[test]
    fn plans_match_codexbar() {
        assert_eq!(
            web_plan(Some("default_claude_max_20x"), None, None).as_deref(),
            Some("Claude Max 20x")
        );
        assert_eq!(
            web_plan(Some("default_claude_max_5x"), None, None).as_deref(),
            Some("Claude Max 5x")
        );
        assert_eq!(
            web_plan(Some("default_claude_pro"), None, None).as_deref(),
            Some("Claude Pro")
        );
        assert_eq!(
            web_plan(Some("default_claude_ai"), Some("stripe_subscription"), None).as_deref(),
            Some("Claude Pro")
        );
        assert_eq!(
            web_plan(Some("team"), None, Some("team_tier_1")).as_deref(),
            Some("Claude Team Premium")
        );
        assert_eq!(
            web_plan(Some("team"), None, None).as_deref(),
            Some("Claude Team")
        );
        assert_eq!(web_plan(None, None, None), None);
        assert_eq!(
            web_plan(None, None, Some("team_standard")).as_deref(),
            Some("Claude Team Standard")
        );
        let acct: Value = serde_json::from_str(r#"{"email_address":" a@b.c ","memberships":[{"organization":{"uuid":"x","rate_limit_tier":"default_claude_pro"}},{"organization":{"uuid":"org","rate_limit_tier":"default_claude_max_20x"}}]}"#).unwrap();
        assert_eq!(
            parse_account(&acct, "org"),
            (Some("a@b.c".into()), Some("Claude Max 20x".into()))
        );
    }

    /// Vectors from Python `cryptography` and cross-checked with OpenSSL.
    #[cfg(target_os = "macos")]
    #[test]
    fn mac_decrypts_chromium_v10() {
        let key = mac::pbkdf2_sha1(b"test-safe-storage-password").unwrap();
        assert_eq!(
            key.to_vec(),
            parse_hex("8d980c26091f4ec99749af7dd4090b2e").unwrap()
        );
        let plain = parse_hex("7631300b110ae5ed0f730b2fe01f230a44392e92095b122510c75d0630ce170895ffb6d5c7541a75810c506f3ed6451970cf7c8413fe5a910117c2c905c6b0c4bbaad6").unwrap();
        assert_eq!(mac::decrypt_v10(&key, &plain).unwrap(), SK.as_bytes());
        let hashed = parse_hex("7631301a83e9ff505e195f09abc1fe95e7122a60c4aa99ea77cc364e80d15a09840e5f2e743b0a0d5d9444ec72f3583cccd2739b863143e4715a1f36758d6295bdfbcfce9c3e3795650cf27b6db219934485520a29a17c2e78d3b80537a75fac7ad012").unwrap();
        let out = mac::decrypt_v10(&key, &hashed).unwrap();
        assert_eq!(pick_session_key(&out).as_deref(), Some(SK));
        assert!(
            mac::decrypt_v10(&[0u8; 16], &plain).is_err()
                || pick_session_key(&mac::decrypt_v10(&[0u8; 16], &plain).unwrap()).is_none()
        );
    }

    /// On a Mac with Claude Desktop signed in: `cargo test -- --ignored real_claude_desktop`.
    /// Decrypts locally only (no network) and prints nothing secret.
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore]
    fn real_claude_desktop_session_decrypts() {
        let dir = profile_dirs()
            .into_iter()
            .find(|d| cookie_db_in(d).is_some())
            .expect("Claude Desktop profile");
        let pw = match mac::keychain::password(mac::SERVICES[0]) {
            Ok(pw) => {
                println!("REAL_DESKTOP_KEYCHAIN: ok ({} bytes)", pw.len());
                pw
            }
            Err(mac::keychain::Error::NotFound) => {
                panic!("REAL_DESKTOP_KEYCHAIN: not found (-25300)")
            }
            Err(mac::keychain::Error::Denied) => {
                panic!("REAL_DESKTOP_KEYCHAIN: declined (-128/-25293)")
            }
            Err(mac::keychain::Error::Other(c)) => panic!("REAL_DESKTOP_KEYCHAIN: status {c}"),
        };
        let key =
            mac::read_with(&dir, || mac::pbkdf2_sha1(&pw)).expect("decrypt the session locally");
        assert!(key.starts_with("sk-ant-"));
        println!(
            "REAL_DESKTOP_OK: session decrypted locally ({} chars)",
            key.len()
        );
        if std::env::var("NOVA_USAGE_LIVE_AUDIT").as_deref() == Ok("1") {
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
            let route =
                crate::usage_ui::usage_route(&snapshot, crate::usage::now() as u64).unwrap();
            let result = crate::usage::fetch_claude_desktop_with_key(&key, route.as_deref());
            match result {
                Ok(s) => println!(
                    "LIVE_CLAUDE_USAGE: ok, {} quota windows, identity={}, plan={}",
                    s.windows.len(),
                    s.email.is_some(),
                    s.plan.is_some()
                ),
                Err(e) => panic!("LIVE_CLAUDE_USAGE: {e}"),
            }
        }
    }

    #[test]
    fn cookie_revision_observes_login_changes_and_wal_updates() {
        let dir = std::env::temp_dir().join(format!(
            "nova-cookie-revision-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&dir).unwrap();
        let dirs = vec![dir.clone()];
        assert!(cookie_revision(&dirs).is_none());
        std::fs::write(dir.join("Cookies"), b"fixture-a").unwrap();
        let a = cookie_revision(&dirs);
        assert!(a.is_some());
        assert!(a == cookie_revision(&dirs));
        std::fs::write(dir.join("Cookies-wal"), b"new-account-fixture").unwrap();
        let b = cookie_revision(&dirs);
        assert!(a != b);
        std::fs::write(dir.join("Cookies-wal"), b"new-account-fixture-longer").unwrap();
        assert!(b != cookie_revision(&dirs));
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(cookie_revision(&dirs).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn windows_decrypts_chromium_v10_gcm() {
        let key: [u8; 32] = core::array::from_fn(|i| i as u8);
        let enc = parse_hex("763130070707070707070707070707f3bc9079b58dc17a2f9b790e6f9ba361f9195b06a3b295edca9fc0395dc88f7b542fdc1fef34d9e16b9a91ccef439c75ef07fd058c8c6069fe8c84840ad0ea9a2ec99d5ce6b85bb33faf423690fb69a0f4096013829b7d03d7034a1f29664696912b6c44ac2ebab92b1df38692dfeb").unwrap();
        let out = win::decrypt_v10(&key, &enc).unwrap();
        assert_eq!(pick_session_key(&out).as_deref(), Some(SK));
        let mut bad = enc.clone();
        *bad.last_mut().unwrap() ^= 1;
        assert!(win::decrypt_v10(&key, &bad).is_err());
        assert!(
            win::decrypt_v10(&key, b"v20abc")
                .unwrap_err()
                .contains("系统级")
        );
    }
}
