//! Apple's Keychain and authenticated encryption for local notification settings.
use crate::{PlatformError, PlatformResult};
use std::ffi::c_void;

const MAX_PLAINTEXT: usize = 64 * 1024;
const PREFIX: &[u8] = b"NOVAKC1\0";
unsafe extern "C" {
    fn nova_mac_ephemeral_key() -> *const c_void;
    fn nova_mac_seal(
        chain: *const c_void,
        key: *const c_void,
        encrypt: bool,
        input: *const u8,
        len: usize,
        output: *mut u8,
        cap: usize,
        written: *mut usize,
    ) -> i32;
}
fn crypt(
    chain: *const c_void,
    key: *const c_void,
    encrypt: bool,
    input: &[u8],
) -> PlatformResult<Vec<u8>> {
    let input = if encrypt {
        input
    } else {
        input
            .strip_prefix(PREFIX)
            .ok_or_else(|| PlatformError::InvalidInput("无法识别通知凭据的加密格式".into()))?
    };
    if input.len() > MAX_PLAINTEXT + if encrypt { 0 } else { 256 } {
        return Err(PlatformError::InvalidInput("通知凭据长度超出限制".into()));
    }
    let mut bytes = Vec::with_capacity(input.len() + 256 + PREFIX.len());
    if encrypt {
        bytes.extend_from_slice(PREFIX);
    }
    let offset = bytes.len();
    bytes.resize(offset + input.len() + 256, 0);
    let mut size = 0;
    let buffer = &mut bytes[offset..];
    let status = unsafe {
        nova_mac_seal(
            chain,
            key,
            encrypt,
            input.as_ptr(),
            input.len(),
            buffer.as_mut_ptr(),
            buffer.len(),
            &mut size,
        )
    };
    if status != 0 {
        return Err(PlatformError::Io(format!(
            "无法使用登录钥匙串中的通知凭据（macOS {status}）"
        )));
    }
    bytes.truncate(offset + size);
    Ok(bytes)
}
pub(crate) fn protect(input: &[u8]) -> PlatformResult<Vec<u8>> {
    crypt(std::ptr::null(), std::ptr::null(), true, input)
}
pub(crate) fn unprotect(input: &[u8]) -> PlatformResult<Vec<u8>> {
    crypt(std::ptr::null(), std::ptr::null(), false, input)
}

/// Settings are normally sealed by the login Keychain. An explicitly transient
/// key is useful for isolated tests that must not touch the user's Keychain.
pub struct NotificationKey(*const c_void);
// SecKey is immutable and the operating-system functions are thread-safe.
unsafe impl Send for NotificationKey {}
unsafe impl Sync for NotificationKey {}
impl NotificationKey {
    pub fn login() -> Self {
        Self(std::ptr::null())
    }
    pub fn ephemeral() -> PlatformResult<Self> {
        let ptr = unsafe { nova_mac_ephemeral_key() };
        if ptr.is_null() {
            Err(PlatformError::Io("无法创建临时测试密钥".into()))
        } else {
            Ok(Self(ptr))
        }
    }
    pub fn seal(&self, plain: &str) -> PlatformResult<String> {
        use base64::{engine::general_purpose::STANDARD, Engine};
        crypt(std::ptr::null(), self.0, true, plain.as_bytes()).map(|b| STANDARD.encode(b))
    }
    pub fn open(&self, encoded: &str) -> PlatformResult<String> {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let raw = STANDARD
            .decode(encoded)
            .map_err(|_| PlatformError::InvalidInput("通知凭据编码损坏".into()))?;
        let plain = crypt(std::ptr::null(), self.0, false, &raw)?;
        String::from_utf8(plain).map_err(|_| PlatformError::InvalidInput("通知凭据数据损坏".into()))
    }
}
impl Drop for NotificationKey {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe extern "C" {
                fn CFRelease(obj: *const c_void);
            }
            unsafe {
                CFRelease(self.0);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::{c_char, CString};

    #[test]
    fn private_test_keychain_survives_reopen_and_rejects_tampering() {
        // Use an explicit, randomly named disposable keychain for every operation.
        // Never change the default keychain or write a credential to the login keychain.
        unsafe extern "C" {
            fn SecKeychainCreate(
                path: *const c_char,
                size: u32,
                pass: *const u8,
                prompt: u8,
                access: *const c_void,
                out: *mut *const c_void,
            ) -> i32;
            fn SecKeychainOpen(path: *const c_char, out: *mut *const c_void) -> i32;
            fn SecKeychainDelete(chain: *const c_void) -> i32;
            fn CFRelease(object: *const c_void);
        }
        struct TempKeychain(*const c_void);
        impl Drop for TempKeychain {
            fn drop(&mut self) {
                unsafe {
                    SecKeychainDelete(self.0);
                    CFRelease(self.0);
                }
            }
        }
        let path = std::env::temp_dir().join(format!(
            "nova-test-{}.keychain",
            crate::crypto_win::random_hex(8).unwrap()
        ));
        let path = CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
        let pass = crate::crypto_win::random_hex(16).unwrap();
        let null = std::ptr::null();
        let mut chain = null;
        assert_eq!(
            unsafe {
                SecKeychainCreate(
                    path.as_ptr(),
                    pass.len() as u32,
                    pass.as_ptr(),
                    0,
                    null,
                    &mut chain,
                )
            },
            0
        );
        let scratch = TempKeychain(chain);
        let secret = b"fixture only";
        let sealed = crypt(scratch.0, null, true, secret).unwrap();
        assert!(!sealed.windows(secret.len()).any(|bytes| bytes == secret));
        let mut other = null;
        assert_eq!(unsafe { SecKeychainOpen(path.as_ptr(), &mut other) }, 0);
        let plain = crypt(other, null, false, &sealed);
        unsafe { CFRelease(other) };
        assert_eq!(plain.unwrap(), secret);
        let mut modified = sealed.clone();
        *modified.last_mut().unwrap() ^= 1;
        assert!(crypt(scratch.0, null, false, &modified).is_err());
        assert!(crypt(scratch.0, null, false, b"untagged data").is_err());
        assert!(crypt(scratch.0, null, true, &vec![0; MAX_PLAINTEXT + 1]).is_err());
    }
}
