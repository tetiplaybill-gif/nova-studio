//! Optional lookup-only credential; ciphertext is isolated from config exports and IPC snapshots.
use cg_protocol::IpIntelKey;
use std::{fs, io::ErrorKind, path::Path};

const FILE: &str = "ip-intel-key.sealed";

pub(crate) fn save(dir: &Path, value: Option<&IpIntelKey>) -> Result<(), String> {
    let path = dir.join(FILE);
    let Some(value) = value else {
        return match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            Err(_) => Err("无法清除查询密钥".into()),
        };
    };
    let key = value.0.trim();
    if !(8..=256).contains(&key.len())
        || !key
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
    {
        return Err("查询密钥格式无效，请粘贴密钥本身".into());
    }
    crate::journal::ensure_secure_data_dir(dir)?;
    #[cfg(target_os = "macos")]
    let sealed = crate::feishu::notification_key().seal(key);
    #[cfg(not(target_os = "macos"))]
    let sealed = cg_platform::crypto_win::protect_str_base64(
        key,
        cg_platform::crypto_win::DpapiScope::LocalMachine,
    );
    let sealed = sealed.map_err(|_| "无法使用系统凭据存储加密，请检查系统授权")?;
    crate::egress_ledger::atomic_write_in_dir(dir, &path, sealed.as_bytes())
}

pub(crate) fn read(dir: &Path) -> Result<Option<IpIntelKey>, ()> {
    let path = dir.join(FILE);
    match fs::metadata(&path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Ok(meta) if meta.is_file() && meta.len() <= 16384 => (),
        _ => return Err(()),
    }
    let bytes = fs::read_to_string(path).map_err(|_| ())?;
    #[cfg(target_os = "macos")]
    let result = crate::feishu::notification_key().open(&bytes);
    #[cfg(not(target_os = "macos"))]
    let result = cg_platform::crypto_win::unprotect_str_base64(&bytes);
    result.map(|v| Some(IpIntelKey(v))).map_err(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn optional_key_is_sealed_and_never_present_in_debug_or_plaintext() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        let key = IpIntelKey("ro_fixture_only_012345".into());
        assert!(read(dir).unwrap().is_none());
        assert!(save(dir, Some(&IpIntelKey("bad header\n".into()))).is_err());
        save(dir, Some(&key)).unwrap();
        assert!(!fs::read_to_string(dir.join(FILE)).unwrap().contains(&key.0));
        assert!(!format!("{key:?}").contains(&key.0));
        assert_eq!(read(dir).unwrap(), Some(key));
        save(dir, None).unwrap();
        assert!(read(dir).unwrap().is_none());
    }
}
