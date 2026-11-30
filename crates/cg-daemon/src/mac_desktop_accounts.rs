//! Exclusive, crash-recoverable switching of the *official* Claude Desktop data folder.
//! No Cookie, token or password is read/copied into NOVA configuration. Directories are
//! renamed on the same volume, with no replacement of an existing destination.
use cg_protocol::desktop_accounts::{
    require_exact_ip, DesktopAccountSummary, DesktopAccountsStatus,
};
use serde::{Deserialize, Serialize};
use std::{
    ffi::CString,
    fs::{self, File},
    io::{self, Read, Write},
    os::unix::{ffi::OsStrExt, fs::MetadataExt},
    path::{Path, PathBuf},
};

const OWNER: &str = ".nova-desktop-owner.json";
const LIMIT: u64 = 4 * 1024 * 1024;
unsafe extern "C" {
    fn geteuid() -> u32;
    fn renamex_np(from: *const std::ffi::c_char, to: *const std::ffi::c_char, flags: u32) -> i32;
}
fn failure(s: &str) -> io::Error {
    io::Error::other(s)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Account {
    vault_id: String,
    account_uuid: Option<String>,
    ips: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Pending {
    from: String,
    to: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct State {
    version: u8,
    active: Option<String>,
    accounts: Vec<Account>,
    pending: Option<Pending>,
    #[serde(default)]
    requested: Option<String>,
    #[serde(default)]
    opened: bool,
    blocked: bool,
    message: String,
}
impl Default for State {
    fn default() -> Self {
        Self {
            version: 1,
            active: None,
            accounts: vec![],
            pending: None,
            requested: None,
            opened: false,
            blocked: false,
            message: String::new(),
        }
    }
}

pub(crate) struct DesktopAccounts {
    root: PathBuf,
    profile: PathBuf,
    quiescent: fn() -> io::Result<()>,
}

fn owned(path: &Path, directory: bool) -> io::Result<()> {
    let m = fs::symlink_metadata(path)?;
    if m.file_type().is_symlink()
        || m.is_dir() != directory
        || (!directory && !m.is_file())
        || m.uid() != unsafe { geteuid() }
        || m.mode() & 0o022 != 0
    {
        return Err(failure("账号资料路径的类型或权限异常，未移动任何资料"));
    }
    Ok(())
}

fn read_json<T: for<'a> Deserialize<'a>>(path: &Path) -> io::Result<T> {
    owned(path, false)?;
    if fs::metadata(path)?.len() > LIMIT {
        return Err(failure("账号资料文件过大，已停止读取"));
    }
    let mut bytes = Vec::new();
    File::open(path)?.take(LIMIT + 1).read_to_end(&mut bytes)?;
    serde_json::from_slice(&bytes).map_err(|_| failure("账号资料记录无法解析，原文件已保留"))
}

fn write_json(path: &Path, value: &impl Serialize) -> io::Result<()> {
    let parent = path.parent().ok_or_else(|| failure("账号资料路径无效"))?;
    owned(parent, true)?;
    if path.try_exists()? {
        owned(path, false)?;
    }
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    serde_json::to_writer(&mut tmp, value).map_err(|_| failure("无法保存账号资料记录"))?;
    tmp.flush()?;
    tmp.as_file().sync_all()?;
    tmp.persist(path).map_err(|e| e.error)?;
    File::open(parent)?.sync_all()
}

fn move_exclusive(from: &Path, to: &Path) -> io::Result<()> {
    owned(from, true)?;
    owned(
        from.parent().ok_or_else(|| failure("原资料路径无效"))?,
        true,
    )?;
    owned(
        to.parent().ok_or_else(|| failure("目标资料路径无效"))?,
        true,
    )?;
    let f = CString::new(from.as_os_str().as_bytes()).map_err(|_| failure("资料路径无效"))?;
    let t = CString::new(to.as_os_str().as_bytes()).map_err(|_| failure("资料路径无效"))?;
    // Darwin RENAME_EXCL. Never overwrite a directory created by a competing launch.
    if unsafe { renamex_np(f.as_ptr(), t.as_ptr(), 0x00000004) } != 0 {
        return Err(failure(
            "资料目录移动未完成（可能存在占用、路径冲突或跨磁盘）；原目录不会被覆盖",
        ));
    }
    File::open(from.parent().unwrap())?.sync_all()?;
    File::open(to.parent().unwrap())?.sync_all()
}

fn owner(path: &Path) -> io::Result<Option<String>> {
    if !path.try_exists()? {
        return Ok(None);
    }
    owned(path, true)?;
    let marker = path.join(OWNER);
    if !marker.try_exists()? {
        return Ok(None);
    }
    let id: String = read_json(&marker)?;
    if !cg_protocol::is_valid_vault_id(&id) {
        return Err(failure("账号资料归属记录无效"));
    }
    Ok(Some(id))
}

/// This is *local* identity evidence, not a claim that the remote session is valid.
pub(crate) fn identity_in(profile: &Path) -> io::Result<String> {
    owned(profile, true)?;
    #[derive(Deserialize)]
    struct Identity {
        #[serde(rename = "lastKnownAccountUuid")]
        id: Option<String>,
    }
    let v: Identity = read_json(&profile.join("config.json"))?;
    let id = v
        .id
        .as_deref()
        .filter(|s| {
            s.len() == 36
                && s.chars().enumerate().all(|(i, c)| {
                    if [8, 13, 18, 23].contains(&i) {
                        c == '-'
                    } else {
                        c.is_ascii_hexdigit()
                    }
                })
        })
        .ok_or_else(|| failure("未读取到 Claude 的本机账号身份；请在官方桌面端完成登录后再确认"))?;
    Ok(id.to_ascii_lowercase())
}

impl DesktopAccounts {
    pub(crate) fn production(data: &Path) -> io::Result<Self> {
        let home = std::env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or_else(|| failure("缺少本机用户目录"))?;
        let profile = home.join("Library/Application Support/Claude");
        let root = data.join("DesktopAccounts");
        // Refuse a relocated/symlinked default path instead of touching another profile.
        for p in [
            home.clone(),
            home.join("Library"),
            home.join("Library/Application Support"),
        ] {
            owned(&p, true)?;
        }
        Ok(Self {
            root,
            profile,
            quiescent: || {
                cg_platform::macos::ensure_selected_stopped("claude", false)
                    .map_err(|_| failure("Claude 又被打开，已停止资料移动；请保存并关闭窗口后重试"))
            },
        })
    }
    fn setup(&self) -> io::Result<()> {
        cg_protocol::local_socket::private_directory(&self.root)?;
        cg_protocol::local_socket::private_directory(&self.root.join("profiles"))
    }
    fn load(&self) -> io::Result<State> {
        let file = self.root.join("state.json");
        if !self.root.try_exists()? {
            return Ok(State::default());
        }
        owned(&self.root, true)?;
        if !file.try_exists()? {
            return Ok(State::default());
        }
        let s: State = read_json(&file)?;
        if s.version != 1
            || s.accounts.len() > 128
            || s.accounts
                .iter()
                .any(|a| !cg_protocol::is_valid_vault_id(&a.vault_id))
            || s.active
                .as_ref()
                .is_some_and(|id| !s.accounts.iter().any(|a| &a.vault_id == id))
            || s.requested
                .as_ref()
                .is_some_and(|id| !cg_protocol::is_valid_vault_id(id))
            || s.pending.as_ref().is_some_and(|p| {
                p.from == p.to
                    || !s.accounts.iter().any(|a| a.vault_id == p.from)
                    || !s.accounts.iter().any(|a| a.vault_id == p.to)
            })
        {
            return Err(failure("账号切换记录无效，已保留资料并禁止启动"));
        }
        Ok(s)
    }
    fn save(&self, s: &State) -> io::Result<()> {
        self.setup()?;
        write_json(&self.root.join("state.json"), s)
    }
    fn move_profile(&self, from: &Path, to: &Path) -> io::Result<()> {
        (self.quiescent)()?;
        move_exclusive(from, to)
    }
    fn slot(&self, id: &str) -> io::Result<PathBuf> {
        if !cg_protocol::is_valid_vault_id(id) {
            return Err(failure("账号编号无效"));
        }
        Ok(self.root.join("profiles").join(id))
    }
    fn binding(s: &State, id: &str, ips: &[String], uuid: Option<&str>) -> io::Result<()> {
        let addresses = cg_protocol::desktop_accounts::exact_ips(ips).map_err(failure)?;
        for a in &s.accounts {
            if a.vault_id == id {
                continue;
            }
            if uuid.is_some() && a.account_uuid.as_deref() == uuid {
                return Err(failure("此 Claude 账号已登记在其他账号仓，不能重复绑定"));
            }
            if cg_protocol::desktop_accounts::exact_ips(&a.ips)
                .map_err(failure)?
                .iter()
                .any(|i| addresses.contains(i))
            {
                return Err(failure(
                    "此固定 IP 已绑定另一个 Claude 账号，请使用不同出口",
                ));
            }
        }
        Ok(())
    }
    pub(crate) fn status(&self) -> DesktopAccountsStatus {
        match self.load() {
            Ok(s) => DesktopAccountsStatus {
                active_vault_id: s.active.clone(),
                pending_vault_id: s
                    .pending
                    .as_ref()
                    .map(|p| p.to.clone())
                    .or(s.requested.clone()),
                blocked: s.blocked || s.pending.is_some(),
                phase: if s.pending.is_some() {
                    "pending"
                } else if s.blocked {
                    "blocked"
                } else if s.active.is_some() {
                    "active"
                } else {
                    "unregistered"
                }
                .into(),
                message: s.message,
                accounts: s
                    .accounts
                    .iter()
                    .map(|a| DesktopAccountSummary {
                        vault_id: a.vault_id.clone(),
                        registered: a.account_uuid.is_some(),
                        active: s.active.as_deref() == Some(a.vault_id.as_str()),
                    })
                    .collect(),
            },
            Err(_) => DesktopAccountsStatus {
                blocked: true,
                phase: "recovery_required".into(),
                message: "账号切换记录无法读取，保留所有资料并禁止启动；请检查本机存储".into(),
                ..Default::default()
            },
        }
    }
    pub(crate) fn block(&self, reason: &str) -> io::Result<()> {
        let mut s = self.load()?;
        s.blocked = true;
        s.opened = false;
        s.message = reason.into();
        self.save(&s)
    }
    pub(crate) fn request_switch(&self, id: &str) -> io::Result<()> {
        self.slot(id)?;
        let mut s = self.load()?;
        if s.pending.is_some() {
            return Err(failure("请先完成上次登录或恢复原账号"));
        }
        s.requested = Some(id.into());
        s.blocked = true;
        s.opened = false;
        s.message = "已停止账号切换，等待此账号指定的公网 IP；请在现有 VPN 中切换后重试".into();
        self.save(&s)
    }
    pub(crate) fn mark_opened(&self) -> io::Result<()> {
        let mut s = self.load()?;
        s.opened = true;
        self.save(&s)
    }
    pub(crate) fn may_keep_running(&self) -> io::Result<bool> {
        let s = self.load()?;
        Ok(s.opened || (!s.blocked && s.pending.is_none()))
    }
    pub(crate) fn has_records(&self) -> bool {
        self.root.join("state.json").exists()
    }
    pub(crate) fn startup_lock(&self) -> io::Result<()> {
        if !self.has_records() {
            return Ok(());
        }
        self.block("服务已重启，需重新核验所选账号的指定出口后启动 Claude")
    }
    pub(crate) fn verify_running_identity(&self) -> io::Result<()> {
        let s = self.load()?;
        let id = s
            .active
            .as_deref()
            .ok_or_else(|| failure("尚未登记当前 Claude 账号"))?;
        if self.verify_local_identity(id)? {
            return Ok(());
        }
        // During first login there may be no identity yet. If one appears, it must not
        // be the account already assigned to another profile.
        if let Ok(uuid) = identity_in(&self.profile) {
            let ips = s
                .accounts
                .iter()
                .find(|a| a.vault_id == id)
                .ok_or_else(|| failure("账号绑定缺失"))?
                .ips
                .clone();
            Self::binding(&s, id, &ips, Some(&uuid))?;
        }
        Ok(())
    }
    pub(crate) fn active_ips(&self) -> io::Result<Option<Vec<String>>> {
        let s = self.load()?;
        Ok(s.accounts
            .iter()
            .find(|a| Some(&a.vault_id) == s.active.as_ref())
            .map(|a| a.ips.clone()))
    }
    pub(crate) fn register_current(
        &self,
        id: &str,
        ips: &[String],
        observed: Option<&str>,
    ) -> io::Result<()> {
        require_exact_ip(ips, observed).map_err(failure)?;
        (self.quiescent)()?;
        self.slot(id)?;
        let mut s = self.load()?;
        if s.pending.is_some() || s.active.as_deref().is_some_and(|a| a != id) {
            return Err(failure("请先完成或恢复正在处理的账号，再登记当前登录"));
        }
        let uuid = identity_in(&self.profile)?;
        Self::binding(&s, id, ips, Some(&uuid))?;
        if let Some(a) = s.accounts.iter().find(|a| a.vault_id == id) {
            if a.account_uuid.as_deref().is_some_and(|old| old != uuid) {
                return Err(failure("当前登录身份与此账号仓原绑定不一致，未覆盖原绑定"));
            }
        }
        if owner(&self.profile)?.as_deref().is_some_and(|o| o != id) {
            return Err(failure("本地资料属于另一个账号仓，未重新绑定"));
        }
        self.setup()?;
        // Do not copy credentials. This small ownership marker contains only a vault ID.
        write_json(&self.profile.join(OWNER), &id)?;
        s.accounts.retain(|a| a.vault_id != id);
        s.accounts.push(Account {
            vault_id: id.into(),
            account_uuid: Some(uuid),
            ips: ips.to_vec(),
        });
        s.active = Some(id.into());
        s.blocked = false;
        s.requested = None;
        s.opened = false;
        s.message = "已登记本机账号资料和指定 IP；未复制登录凭据".into();
        self.save(&s)
    }
    /// Caller must have stopped *all* native Claude processes and holds the launch mutex.
    pub(crate) fn switch(
        &self,
        id: &str,
        ips: &[String],
        observed: Option<&str>,
    ) -> io::Result<()> {
        if let Err(e) = require_exact_ip(ips, observed) {
            self.block(e)?;
            return Err(failure(e));
        }
        self.slot(id)?;
        let mut s = self.load()?;
        if s.pending.is_some() {
            return Err(failure("上次切换尚未完成，请先确认登录或恢复原账号"));
        }
        let from = s
            .active
            .clone()
            .ok_or_else(|| failure("请先登记当前 Claude 账号；不会覆盖未登记的原登录资料"))?;
        if owner(&self.profile)?.as_deref() != Some(&from) {
            return Err(failure("当前资料归属无法确认，未移动资料"));
        }
        let actual = identity_in(&self.profile)?;
        let a = s
            .accounts
            .iter()
            .find(|a| a.vault_id == from)
            .ok_or_else(|| failure("缺少当前账号记录"))?;
        if a.account_uuid.as_deref() != Some(&actual) {
            return Err(failure("Claude 当前登录身份已改变，请先核对账号，未切换"));
        }
        Self::binding(&s, id, ips, None)?;
        if from == id {
            if let Some(a) = s.accounts.iter_mut().find(|a| a.vault_id == id) {
                a.ips = ips.to_vec();
            }
            s.blocked = false;
            s.requested = None;
            s.message = "当前资料已属于所选账号，出口已核验".into();
            return self.save(&s);
        }
        self.setup()?;
        let old = self.slot(&from)?;
        let next = self.slot(id)?;
        if old.try_exists()? {
            return Err(failure("原账号封存位置已有资料，已停止，未覆盖任何文件"));
        }
        if next.try_exists()? && owner(&next)?.as_deref() != Some(id) {
            return Err(failure("目标资料归属无法确认，未移动资料"));
        }
        if let Some(a) = s.accounts.iter_mut().find(|a| a.vault_id == id) {
            a.ips = ips.to_vec();
        } else {
            s.accounts.push(Account {
                vault_id: id.into(),
                account_uuid: None,
                ips: ips.to_vec(),
            });
        }
        s.pending = Some(Pending {
            from: from.clone(),
            to: id.into(),
        });
        s.blocked = true;
        s.requested = None;
        s.opened = false;
        s.message = "账号切换进行中；中断后必须先恢复或重新核验".into();
        self.save(&s)?; // WAL before either rename; restart never auto-launches.
        self.move_profile(&self.profile, &old)?;
        if !next.try_exists()? {
            cg_protocol::local_socket::private_directory(&next)?;
            write_json(&next.join(OWNER), &id)?;
        }
        self.move_profile(&next, &self.profile)?;
        s.active = Some(id.into());
        s.message = "目标资料已恢复；首次使用请在 Claude 完成官方登录，再点「确认已登录」".into();
        self.save(&s)
    }
    pub(crate) fn verify_local_identity(&self, id: &str) -> io::Result<bool> {
        let s = self.load()?;
        if s.active.as_deref() != Some(id) || owner(&self.profile)?.as_deref() != Some(id) {
            return Err(failure("实际资料目录与所选账号不一致，禁止启动"));
        }
        let a = s
            .accounts
            .iter()
            .find(|a| a.vault_id == id)
            .ok_or_else(|| failure("账号尚未登记"))?;
        let Some(expected) = &a.account_uuid else {
            return Ok(false);
        };
        if identity_in(&self.profile)? != *expected {
            return Err(failure("目标资料中的账号身份不符，禁止登录新账号"));
        }
        Ok(true)
    }
    pub(crate) fn confirm_login(
        &self,
        id: &str,
        ips: &[String],
        observed: Option<&str>,
    ) -> io::Result<()> {
        require_exact_ip(ips, observed).map_err(failure)?;
        let mut s = self.load()?;
        if s.active.as_deref() != Some(id) || owner(&self.profile)?.as_deref() != Some(id) {
            return Err(failure("当前资料不属于此账号，不能确认登录"));
        }
        let uuid = identity_in(&self.profile)?;
        Self::binding(&s, id, ips, Some(&uuid))?;
        let a = s
            .accounts
            .iter_mut()
            .find(|a| a.vault_id == id)
            .ok_or_else(|| failure("缺少账号记录"))?;
        if a.account_uuid.as_deref().is_some_and(|u| u != uuid) {
            return Err(failure(
                "检测到其他 Claude 账号，未覆盖原绑定；请恢复原账号",
            ));
        }
        a.account_uuid = Some(uuid);
        a.ips = ips.to_vec();
        s.pending = None;
        s.requested = None;
        s.blocked = false;
        s.opened = true;
        s.message = "已确认本机账号身份及指定出口；会话有效性以 Claude 客户端为准".into();
        self.save(&s)
    }
    /// A failed launch may be retried without clearing a first-login transaction.
    pub(crate) fn can_resume(&self, id: &str) -> bool {
        self.load().is_ok_and(|s| {
            s.active.as_deref() == Some(id) && s.pending.as_ref().is_some_and(|p| p.to == id)
        })
    }
    pub(crate) fn resume(
        &self,
        id: &str,
        ips: &[String],
        observed: Option<&str>,
    ) -> io::Result<()> {
        require_exact_ip(ips, observed).map_err(failure)?;
        if !self.can_resume(id) {
            return Err(failure("没有可以继续的目标账号切换"));
        }
        self.verify_local_identity(id)?;
        let mut s = self.load()?;
        Self::binding(&s, id, ips, None)?;
        s.accounts
            .iter_mut()
            .find(|a| a.vault_id == id)
            .ok_or_else(|| failure("缺少账号记录"))?
            .ips = ips.to_vec();
        s.opened = false;
        self.save(&s)
    }
    pub(crate) fn previous(&self) -> io::Result<Option<String>> {
        let s = self.load()?;
        Ok(s.pending.map(|p| p.from).or(s.active))
    }
    pub(crate) fn restore_previous(
        &self,
        ips: &[String],
        observed: Option<&str>,
    ) -> io::Result<String> {
        require_exact_ip(ips, observed).map_err(failure)?;
        let mut s = self.load()?;
        let p = match s.pending.clone() {
            Some(p) => p,
            None if s.requested.is_some() => {
                let id = s
                    .active
                    .clone()
                    .ok_or_else(|| failure("没有已登记的原账号"))?;
                self.verify_local_identity(&id)?;
                Self::binding(&s, &id, ips, None)?;
                s.accounts
                    .iter_mut()
                    .find(|a| a.vault_id == id)
                    .ok_or_else(|| failure("缺少原账号记录"))?
                    .ips = ips.to_vec();
                s.blocked = false;
                s.requested = None;
                s.opened = false;
                s.message = "已取消待处理切换，原资料未移动".into();
                self.save(&s)?;
                return Ok(id);
            }
            None => return Err(failure("没有需要恢复的账号切换")),
        };
        Self::binding(&s, &p.from, ips, None)?;
        let from = self.slot(&p.from)?;
        let to = self.slot(&p.to)?;
        match owner(&self.profile)? {
            Some(id) if id == p.to => self.move_profile(&self.profile, &to)?,
            Some(id) if id == p.from => {}
            None if !self.profile.try_exists()? => {}
            _ => return Err(failure("当前目录归属不明确，已停止自动恢复；所有资料保留")),
        }
        if !self.profile.try_exists()? {
            if owner(&from)?.as_deref() != Some(&p.from) {
                return Err(failure("找不到可确认归属的原账号资料"));
            }
            self.move_profile(&from, &self.profile)?;
        }
        let expected = s
            .accounts
            .iter()
            .find(|a| a.vault_id == p.from)
            .and_then(|a| a.account_uuid.as_deref());
        if expected != Some(identity_in(&self.profile)?.as_str()) {
            return Err(failure("原账号身份未通过恢复校验，保留阻断"));
        }
        s.accounts
            .iter_mut()
            .find(|a| a.vault_id == p.from)
            .ok_or_else(|| failure("缺少原账号记录"))?
            .ips = ips.to_vec();
        s.active = Some(p.from.clone());
        s.pending = None;
        s.requested = None;
        s.blocked = false;
        s.opened = false;
        s.message = "已恢复原账号资料并核验指定出口".into();
        self.save(&s)?;
        Ok(p.from)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (tempfile::TempDir, DesktopAccounts) {
        let t = tempfile::tempdir().unwrap();
        let base = t.path().canonicalize().unwrap();
        let d = DesktopAccounts {
            root: base.join("Accounts"),
            profile: base.join("Claude"),
            quiescent: || Ok(()),
        };
        cg_protocol::local_socket::private_directory(&d.profile).unwrap();
        write_json(
            &d.profile.join("config.json"),
            &serde_json::json!({"lastKnownAccountUuid":"11111111-1111-4111-8111-111111111111"}),
        )
        .unwrap();
        fs::write(d.profile.join("preserve.txt"), b"original account content").unwrap();
        (t, d)
    }
    fn ips(last: u8) -> Vec<String> {
        vec![format!("9.9.9.{last}")]
    }
    fn register(d: &DesktopAccounts) {
        d.register_current("alpha", &ips(1), Some("9.9.9.1"))
            .unwrap();
    }
    #[test]
    fn wrong_ip_never_moves_profile_or_rebinds_whitelist() {
        let (_t, d) = fixture();
        register(&d);
        for observed in [None, Some("9.9.9.1"), Some("9.9.9.9")] {
            assert!(d.switch("beta", &ips(2), observed).is_err());
            assert_eq!(
                fs::read(d.profile.join("preserve.txt")).unwrap(),
                b"original account content"
            );
            assert!(!d.slot("alpha").unwrap().exists());
            assert_eq!(d.active_ips().unwrap(), Some(ips(1)));
            assert!(d.status().blocked);
        }
    }
    #[test]
    fn two_accounts_roundtrip_without_copying_or_overwriting_content() {
        let (_t, d) = fixture();
        register(&d);
        d.switch("beta", &ips(2), Some("9.9.9.2")).unwrap();
        assert!(d.status().blocked);
        assert!(!d.verify_local_identity("beta").unwrap());
        write_json(
            &d.profile.join("config.json"),
            &serde_json::json!({"lastKnownAccountUuid":"22222222-2222-4222-8222-222222222222"}),
        )
        .unwrap();
        fs::write(d.profile.join("beta.txt"), b"second account content").unwrap();
        d.confirm_login("beta", &ips(2), Some("9.9.9.2")).unwrap();
        for _ in 0..3 {
            d.switch("alpha", &ips(1), Some("9.9.9.1")).unwrap();
            assert!(d.verify_local_identity("alpha").unwrap());
            assert!(d.profile.join("preserve.txt").exists());
            assert!(!d.profile.join("beta.txt").exists());
            d.confirm_login("alpha", &ips(1), Some("9.9.9.1")).unwrap();
            d.switch("beta", &ips(2), Some("9.9.9.2")).unwrap();
            assert!(d.verify_local_identity("beta").unwrap());
            assert!(!d.profile.join("preserve.txt").exists());
            assert!(d.profile.join("beta.txt").exists());
            d.confirm_login("beta", &ips(2), Some("9.9.9.2")).unwrap();
        }
    }
    #[test]
    fn interruption_and_wrong_login_preserve_original_for_verified_rollback() {
        let (_t, d) = fixture();
        register(&d);
        d.switch("beta", &ips(2), Some("9.9.9.2")).unwrap();
        // Simulate a process restart: pending transaction stays blocked.
        let d = DesktopAccounts {
            root: d.root,
            profile: d.profile,
            quiescent: || Ok(()),
        };
        assert!(d.status().blocked);
        write_json(
            &d.profile.join("config.json"),
            &serde_json::json!({"lastKnownAccountUuid":"11111111-1111-4111-8111-111111111111"}),
        )
        .unwrap();
        assert!(d.confirm_login("beta", &ips(2), Some("9.9.9.2")).is_err());
        assert!(d.restore_previous(&ips(1), Some("9.9.9.2")).is_err());
        d.restore_previous(&ips(1), Some("9.9.9.1")).unwrap();
        assert_eq!(
            fs::read(d.profile.join("preserve.txt")).unwrap(),
            b"original account content"
        );
        assert!(d.slot("beta").unwrap().join("config.json").exists());
    }
    #[test]
    fn crash_between_renames_is_recoverable_and_never_autostarts() {
        let (_t, d) = fixture();
        register(&d);
        let mut s = d.load().unwrap();
        s.accounts.push(Account {
            vault_id: "beta".into(),
            account_uuid: None,
            ips: ips(2),
        });
        s.pending = Some(Pending {
            from: "alpha".into(),
            to: "beta".into(),
        });
        s.blocked = true;
        d.save(&s).unwrap();
        move_exclusive(&d.profile, &d.slot("alpha").unwrap()).unwrap();
        assert!(d.status().blocked);
        d.restore_previous(&ips(1), Some("9.9.9.1")).unwrap();
        assert!(d.profile.join("preserve.txt").exists());
    }
    #[test]
    fn duplicate_ip_unowned_directory_and_symlink_fail_closed() {
        let (t, d) = fixture();
        register(&d);
        assert!(d.switch("beta", &ips(1), Some("9.9.9.1")).is_err());
        std::os::unix::fs::symlink(t.path(), d.slot("beta").unwrap()).unwrap();
        assert!(d.switch("beta", &ips(2), Some("9.9.9.2")).is_err());
        assert!(d.profile.join("preserve.txt").exists());
        assert!(d.switch("../bad", &ips(3), Some("9.9.9.3")).is_err());
    }
    #[test]
    fn requested_switch_is_latched_until_original_or_target_ip_is_verified() {
        let (_t, d) = fixture();
        register(&d);
        d.request_switch("beta").unwrap();
        assert_eq!(d.status().pending_vault_id.as_deref(), Some("beta"));
        assert!(!d.may_keep_running().unwrap());
        assert!(d.restore_previous(&ips(1), Some("9.9.9.2")).is_err());
        assert!(d.status().blocked);
        d.restore_previous(&ips(1), Some("9.9.9.1")).unwrap();
        assert!(!d.status().blocked);
        assert!(!d.slot("alpha").unwrap().exists());
    }
    #[test]
    fn restart_and_reappearing_process_never_reuse_previous_permission() {
        let (_t, mut d) = fixture();
        register(&d);
        d.mark_opened().unwrap();
        d.startup_lock().unwrap();
        assert!(!d.may_keep_running().unwrap());
        d.quiescent = || Err(failure("simulated running native process"));
        assert!(d.switch("beta", &ips(2), Some("9.9.9.2")).is_err());
        assert!(d.profile.join("preserve.txt").exists());
        assert!(d.status().blocked);
        d.quiescent = || Ok(());
        d.restore_previous(&ips(1), Some("9.9.9.1")).unwrap();
        assert!(d.verify_local_identity("alpha").unwrap());
    }
    #[test]
    fn every_directory_transaction_crash_stage_retains_both_accounts() {
        for stage in 0..=3 {
            let (_t, d) = fixture();
            register(&d);
            let next = d.slot("beta").unwrap();
            cg_protocol::local_socket::private_directory(&next).unwrap();
            write_json(&next.join(OWNER), &"beta").unwrap();
            fs::write(next.join("beta.txt"), b"retained target data").unwrap();
            let mut state = d.load().unwrap();
            state.accounts.push(Account {
                vault_id: "beta".into(),
                account_uuid: None,
                ips: ips(2),
            });
            state.pending = Some(Pending {
                from: "alpha".into(),
                to: "beta".into(),
            });
            state.blocked = true;
            d.save(&state).unwrap();
            if stage >= 1 {
                move_exclusive(&d.profile, &d.slot("alpha").unwrap()).unwrap();
            }
            if stage >= 2 {
                move_exclusive(&next, &d.profile).unwrap();
            }
            if stage >= 3 {
                state.active = Some("beta".into());
                d.save(&state).unwrap();
            }
            assert!(d.status().blocked);
            d.restore_previous(&ips(1), Some("9.9.9.1")).unwrap();
            assert_eq!(
                fs::read(d.profile.join("preserve.txt")).unwrap(),
                b"original account content"
            );
            assert_eq!(
                fs::read(next.join("beta.txt")).unwrap(),
                b"retained target data"
            );
        }
    }
    #[test]
    fn collision_and_corrupt_state_never_replace_existing_data() {
        let (_t, d) = fixture();
        register(&d);
        let original = d.slot("alpha").unwrap();
        cg_protocol::local_socket::private_directory(&original).unwrap();
        fs::write(original.join("reserved.txt"), b"do not overwrite").unwrap();
        assert!(d.switch("beta", &ips(2), Some("9.9.9.2")).is_err());
        assert_eq!(
            fs::read(original.join("reserved.txt")).unwrap(),
            b"do not overwrite"
        );
        fs::write(d.root.join("state.json"), b"invalid json").unwrap();
        assert!(d.status().blocked);
        assert!(d.may_keep_running().is_err());
        assert!(d.restore_previous(&ips(1), Some("9.9.9.1")).is_err());
        assert!(d.profile.join("preserve.txt").exists());
    }
}
