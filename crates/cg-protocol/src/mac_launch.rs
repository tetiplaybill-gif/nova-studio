//! One-shot account-switch launches. Terminal can defer opening a .command file;
//! an expired or superseded launch must never start an old account afterwards.
//! This contains coordination data only, never login credentials.

use serde::{Deserialize, Serialize};
use std::{
    fs::{File, OpenOptions},
    io::{self, Read, Seek, SeekFrom, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub const TICKET_ENV: &str = "NOVA_CLAUDE_SWITCH_TICKET";
const FILE_NAME: &str = "claude-switch-launch.json";

#[derive(Serialize, Deserialize)]
struct Ticket {
    id: String,
    vault_id: String,
    expires_ms: u128,
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn locked(data: &Path) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(0x100) // Darwin O_NOFOLLOW; module is macOS-only.
        .open(data.join(FILE_NAME))?;
    let meta = file.metadata()?;
    if !meta.is_file()
        || meta.nlink() != 1
        || meta.mode() & 0o077 != 0
        || meta.uid() != data.metadata()?.uid()
    {
        return Err(io::Error::other("账号启动协调文件权限异常，已拒绝切换"));
    }
    file.try_lock().map_err(|_| {
        io::Error::other("前一个 Claude Code 启动仍在核验，请待终端完成或退出后重试")
    })?;
    Ok(file)
}

fn read(file: &mut File) -> io::Result<Option<Ticket>> {
    file.seek(SeekFrom::Start(0))?;
    let mut bytes = Vec::new();
    Read::by_ref(file).take(4097).read_to_end(&mut bytes)?;
    if bytes.is_empty() {
        return Ok(None);
    }
    if bytes.len() > 4096 {
        return Err(io::Error::other("账号启动记录过大"));
    }
    serde_json::from_slice(&bytes).map_err(io::Error::other)
}

fn write(file: &mut File, ticket: Option<&Ticket>) -> io::Result<()> {
    let bytes = serde_json::to_vec(&ticket).map_err(io::Error::other)?;
    file.seek(SeekFrom::Start(0))?;
    file.set_len(0)?;
    file.write_all(&bytes)?;
    file.flush()
}

/// Called before closing clients or changing a route. If a terminal wrapper still
/// owns the launch lease, fail rather than racing its pending exec.
pub fn cancel_pending(data: &Path) -> io::Result<()> {
    let mut file = locked(data)?;
    let res = write(&mut file, None);
    let _ = file.unlock();
    res
}

pub struct PendingLaunch {
    data: PathBuf,
    id: String,
}

impl PendingLaunch {
    pub fn issue(data: &Path, vault_id: &str, valid_for: Duration) -> io::Result<Self> {
        if !crate::is_valid_vault_id(vault_id) {
            return Err(io::Error::other("账号仓编号无效"));
        }
        let id = format!(
            "{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        );
        let mut file = locked(data)?;
        let res = write(
            &mut file,
            Some(&Ticket {
                id: id.clone(),
                vault_id: vault_id.into(),
                expires_ms: now_ms().saturating_add(valid_for.as_millis()),
            }),
        );
        let _ = file.unlock();
        res?;
        Ok(Self {
            data: data.into(),
            id,
        })
    }

    pub fn id(&self) -> &str {
        &self.id
    }
}

impl Drop for PendingLaunch {
    fn drop(&mut self) {
        // Never clear a later launch. If the terminal owns the lease, it checks
        // expiry again immediately before exec; the next switch also needs it.
        if let Ok(mut file) = locked(&self.data) {
            if read(&mut file)
                .ok()
                .flatten()
                .is_some_and(|t| t.id == self.id)
            {
                let _ = write(&mut file, None);
            }
            let _ = file.unlock();
        }
    }
}

pub struct LaunchLease {
    // std File is close-on-exec. Keep it locked until exec replaces this process,
    // so cancellation/new switches cannot pass between approval and execution.
    _file: File,
    expires_ms: u128,
}

impl LaunchLease {
    pub fn claim(data: &Path, id: &str, vault_id: &str) -> io::Result<Self> {
        let mut file = locked(data)?;
        let ticket = read(&mut file)?.ok_or_else(stale)?;
        if ticket.id != id || ticket.vault_id != vault_id || now_ms() >= ticket.expires_ms {
            return Err(stale());
        }
        write(&mut file, None)?; // consume once, including if a later gate rejects
        Ok(Self {
            _file: file,
            expires_ms: ticket.expires_ms,
        })
    }

    pub fn check_before_exec(&self) -> io::Result<()> {
        if now_ms() >= self.expires_ms {
            Err(stale())
        } else {
            Ok(())
        }
    }
}

fn stale() -> io::Error {
    io::Error::other("本次账号切换已超时、取消或已执行，请回到 NOVA Guard 重新选择账号")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    struct Sandbox(PathBuf);
    impl Sandbox {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!(
                "nova-launch-test-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            std::fs::create_dir(&p).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o700)).unwrap();
            Self(p)
        }
    }
    impl Drop for Sandbox {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn canceled_superseded_expired_and_wrong_account_launches_are_rejected() {
        let s = Sandbox::new();
        let first = PendingLaunch::issue(&s.0, "alpha", Duration::from_secs(10)).unwrap();
        let second = PendingLaunch::issue(&s.0, "beta", Duration::from_secs(10)).unwrap();
        assert!(LaunchLease::claim(&s.0, first.id(), "alpha").is_err());
        assert!(LaunchLease::claim(&s.0, second.id(), "alpha").is_err());
        drop(first); // must not erase second
        let lease = LaunchLease::claim(&s.0, second.id(), "beta").unwrap();
        lease.check_before_exec().unwrap();
        drop(lease);
        assert!(LaunchLease::claim(&s.0, second.id(), "beta").is_err());
        let pending = PendingLaunch::issue(&s.0, "alpha", Duration::from_secs(10)).unwrap();
        cancel_pending(&s.0).unwrap();
        assert!(LaunchLease::claim(&s.0, pending.id(), "alpha").is_err());
        let expired = PendingLaunch::issue(&s.0, "alpha", Duration::ZERO).unwrap();
        assert!(LaunchLease::claim(&s.0, expired.id(), "alpha").is_err());
    }

    #[test]
    fn active_wrapper_blocks_switch_and_second_claim_until_exec_or_exit() {
        let s = Sandbox::new();
        let pending = PendingLaunch::issue(&s.0, "alpha", Duration::from_secs(10)).unwrap();
        let mut lease = LaunchLease::claim(&s.0, pending.id(), "alpha").unwrap();
        assert!(cancel_pending(&s.0).is_err());
        assert!(PendingLaunch::issue(&s.0, "beta", Duration::from_secs(10)).is_err());
        assert!(LaunchLease::claim(&s.0, pending.id(), "alpha").is_err());
        lease.expires_ms = 0;
        assert!(lease.check_before_exec().is_err());
        drop(lease);
        cancel_pending(&s.0).unwrap();
    }

    #[test]
    fn does_not_follow_a_coordination_symlink() {
        let s = Sandbox::new();
        let target = s.0.join("untouched");
        std::fs::write(&target, "keep").unwrap();
        std::os::unix::fs::symlink(&target, s.0.join(FILE_NAME)).unwrap();
        assert!(cancel_pending(&s.0).is_err());
        assert_eq!(std::fs::read_to_string(target).unwrap(), "keep");
    }
}
