//! M4: Sovereign Multi-Account Isolated Vaults filesystem, machine-id seeding,
//! MSIX lockfile strategy, launch planning, and shortcut generator.

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

use cg_protocol::{is_valid_vault_id, AccountVault, MsixIsolationMode, VaultAppTarget};
use serde::{Deserialize, Serialize};

use crate::crypto_win;

/// Directory name used to archive soft-deleted vaults safely without data loss.
pub const ARCHIVED_VAULTS_DIR: &str = "_archived";

/// All isolated physical paths belonging to a single Sovereign Account Vault.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultPaths {
    pub vault_id: String,
    pub vault_root: PathBuf,
    pub meta_json: PathBuf,
    pub state_json: PathBuf,
    pub geo_ledger_json: PathBuf,
    pub claude_desktop: PathBuf,
    pub chatgpt_desktop: PathBuf,
    pub antigravity_ide: PathBuf,
    pub antigravity_extensions: PathBuf,
    pub claude_code_home: PathBuf,
    pub codex_home: PathBuf,
    pub codex_sqlite_home: PathBuf,
    pub shortcuts_dir: PathBuf,
}

impl VaultPaths {
    /// Derive deterministic isolated paths rooted under `vault_root`.
    pub fn from_root(vault_id: &str, vault_root: PathBuf) -> Self {
        let antigravity_ide = vault_root.join("antigravity_ide");
        let codex_home = vault_root.join("codex_home");
        Self {
            vault_id: vault_id.to_string(),
            meta_json: vault_root.join("meta.json"),
            state_json: vault_root.join("vault_state.json"),
            geo_ledger_json: vault_root.join("geo_ledger.json"),
            claude_desktop: vault_root.join("claude_desktop"),
            chatgpt_desktop: vault_root.join("chatgpt_desktop"),
            antigravity_extensions: antigravity_ide.join("extensions"),
            antigravity_ide,
            claude_code_home: vault_root.join("claude_code_home"),
            codex_sqlite_home: codex_home.join("sqlite"),
            codex_home,
            shortcuts_dir: vault_root.join("shortcuts"),
            vault_root,
        }
    }

    fn all_isolated_dirs(&self) -> Vec<&Path> {
        vec![
            &self.vault_root,
            &self.claude_desktop,
            &self.chatgpt_desktop,
            &self.antigravity_ide,
            &self.antigravity_extensions,
            &self.claude_code_home,
            &self.codex_home,
            &self.codex_sqlite_home,
            &self.shortcuts_dir,
        ]
    }
}

/// Persisted metadata written to `<vault_root>\meta.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultDiskMeta {
    pub schema_version: u32,
    pub id: String,
    pub name: String,
    pub accent_hex: String,
    pub pinned_regions: Vec<String>,
    pub pinned_ips: Vec<String>,
    pub pinned_asn: Option<u32>,
    pub dedicated_proxy_port: Option<u16>,
    pub share_ide_extensions: bool,
    pub msix_isolation_mode: MsixIsolationMode,
}

/// Execution strategy for MSIX-packaged Electron desktop apps.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "strategy", rename_all = "snake_case")]
pub enum MsixLaunchStrategy {
    /// Non-MSIX app (CLI or standard unpackaged IDE).
    NotApplicable,
    /// Direct unpackaged binary launch with `--user-data-dir` + post-launch lockfile verification.
    DirectUnpackagedWithLockVerify { lock_candidates: Vec<PathBuf> },
    /// Strict single-instance exclusive profile swap lock (prevents concurrent cross-account VFS bleed).
    ExclusiveSwapLock {
        active_lock_file: PathBuf,
        package_cache_hint: String,
    },
}

/// Complete launch specification produced for one `(vault, app)` pair.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultLaunchSpec {
    pub vault_id: String,
    pub app: VaultAppTarget,
    pub user_data_dir: Option<PathBuf>,
    pub extensions_dir: Option<PathBuf>,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub working_dir: Option<PathBuf>,
    pub effective_proxy_port: u16,
    pub msix_isolation_mode: MsixIsolationMode,
    pub msix_strategy: MsixLaunchStrategy,
}

/// Rejects any NTFS junction, mount point, or symbolic link (`FILE_ATTRIBUTE_REPARSE_POINT`)
/// across EVERY existing ancestor component and the target path itself, while also blocking
/// `..` traversal components and embedded NUL characters.
pub fn ensure_no_reparse_points_chain(path: &Path) -> Result<(), String> {
    if path.as_os_str().is_empty() {
        return Err("路径为空，已拒绝磁盘操作".into());
    }
    if path.to_string_lossy().contains('\0') {
        return Err("路径包含非法 NUL 字符，已拒绝磁盘操作".into());
    }

    let mut cur = PathBuf::new();
    let mut missing_seen = false;
    for comp in path.components() {
        if matches!(comp, Component::ParentDir) {
            return Err(format!(
                "安全拦截：路径包含父级穿越组件 `..`（{}），已拒绝操作",
                path.display()
            ));
        }
        cur.push(comp.as_os_str());
        if matches!(
            comp,
            Component::Prefix(_) | Component::RootDir | Component::CurDir
        ) {
            continue;
        }
        if missing_seen {
            continue;
        }
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!(
                        "安全拦截：检测到符号链接路径（{}），已拒绝操作",
                        cur.display()
                    ));
                }
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
                    if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                        return Err(format!(
                            "安全拦截：检测到 NTFS 重解析点/目录联接（{}），已拒绝操作",
                            cur.display()
                        ));
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                missing_seen = true;
            }
            Err(e) => {
                return Err(format!("校验路径安全性失败（{}）：{e}", cur.display()));
            }
        }
    }
    Ok(())
}

/// Safely creates directory tree component-by-component, rejecting reparse points at every level.
pub fn safe_create_dir_all_no_reparse(path: &Path) -> Result<(), String> {
    ensure_no_reparse_points_chain(path)?;
    let mut cur = PathBuf::new();
    for comp in path.components() {
        cur.push(comp.as_os_str());
        if matches!(
            comp,
            Component::Prefix(_) | Component::RootDir | Component::CurDir
        ) {
            continue;
        }
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if is_reparse_or_symlink(&meta) {
                    return Err(format!(
                        "安全拦截：目录链路中检测到重解析点（{}）",
                        cur.display()
                    ));
                }
                if !meta.is_dir() {
                    return Err(format!("目标路径已存在同名非目录文件：{}", cur.display()));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&cur)
                    .map_err(|err| format!("创建目录失败（{}）：{err}", cur.display()))?;
                // Re-verify immediately after creation.
                ensure_no_reparse_points_chain(&cur)?;
            }
            Err(e) => {
                return Err(format!("检查目录失败（{}）：{e}", cur.display()));
            }
        }
    }
    Ok(())
}

/// Clears `FILE_ATTRIBUTE_READONLY` on a verified non-reparse file or directory so Clean-Room
/// sanitization and atomic writes never abort halfway with `PermissionDenied`.
pub(crate) fn clear_readonly_if_needed(path: &Path) {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if !is_reparse_or_symlink(&meta) && meta.permissions().readonly() {
            let mut perms = meta.permissions();
            #[allow(clippy::permissions_set_readonly_false)]
            perms.set_readonly(false);
            let _ = std::fs::set_permissions(path, perms);
        }
    }
}

/// Safely removes a file or directory tree without EVER recursing through NTFS junctions or symlinks.
pub fn safe_remove_path_no_reparse(path: &Path) -> Result<(), String> {
    ensure_no_reparse_points_chain(path.parent().unwrap_or(path))?;
    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("读取目标元数据失败（{}）：{e}", path.display())),
    };
    if is_reparse_or_symlink(&meta) {
        return Err(format!(
            "安全拦截：目标路径为符号链接或重解析点（{}），拒绝递归删除",
            path.display()
        ));
    }
    if meta.is_file() {
        clear_readonly_if_needed(path);
        std::fs::remove_file(path)
            .map_err(|e| format!("删除文件失败（{}）：{e}", path.display()))?;
        return Ok(());
    }
    if meta.is_dir() {
        clear_readonly_if_needed(path);
        let entries = std::fs::read_dir(path)
            .map_err(|e| format!("读取目录失败（{}）：{e}", path.display()))?;
        for entry_res in entries {
            let entry =
                entry_res.map_err(|e| format!("遍历目录项失败（{}）：{e}", path.display()))?;
            let child = entry.path();
            let cmeta = std::fs::symlink_metadata(&child)
                .map_err(|e| format!("读取子项元数据失败（{}）：{e}", child.display()))?;
            if is_reparse_or_symlink(&cmeta) {
                // Remove only the link/junction stub itself; NEVER recurse into its target!
                if cmeta.is_dir() {
                    let _ = std::fs::remove_dir(&child);
                } else {
                    let _ = std::fs::remove_file(&child);
                }
            } else if cmeta.is_dir() {
                safe_remove_path_no_reparse(&child)?;
            } else {
                clear_readonly_if_needed(&child);
                std::fs::remove_file(&child)
                    .map_err(|e| format!("删除子文件失败（{}）：{e}", child.display()))?;
            }
        }
        std::fs::remove_dir(path)
            .map_err(|e| format!("删除空目录失败（{}）：{e}", path.display()))?;
    }
    Ok(())
}

pub(crate) fn is_reparse_or_symlink(meta: &std::fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// Atomically writes `bytes` to `target_path` using a `create_new(true)` CSPRNG temp file in the
/// same directory and `MoveFileExW(MOVEFILE_REPLACE_EXISTING)` after verifying zero reparse points.
pub(crate) fn atomic_write_no_reparse(target_path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;

    let parent = target_path
        .parent()
        .ok_or_else(|| format!("目标路径缺少父目录：{}", target_path.display()))?;
    safe_create_dir_all_no_reparse(parent)?;
    ensure_no_reparse_points_chain(target_path)?;

    let file_name = target_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");

    let mut tmp_opt = None;
    for _ in 0..8 {
        let suffix =
            crypto_win::random_hex(8).unwrap_or_else(|_| format!("{}", std::process::id()));
        let cand = parent.join(format!(".{file_name}.cg-tmp-{suffix}"));
        ensure_no_reparse_points_chain(&cand)?;
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&cand)
        {
            Ok(f) => {
                tmp_opt = Some((cand, f));
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("创建临时文件失败（{}）：{e}", cand.display())),
        }
    }
    let Some((tmp_path, mut tmp_file)) = tmp_opt else {
        return Err(format!("创建独占临时文件失败：{}", target_path.display()));
    };

    if let Err(e) = tmp_file.write_all(bytes).and_then(|()| tmp_file.sync_all()) {
        drop(tmp_file);
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("写入临时文件失败（{}）：{e}", tmp_path.display()));
    }
    drop(tmp_file);

    // Re-check target path before replacing without following symlinks.
    ensure_no_reparse_points_chain(target_path)?;
    clear_readonly_if_needed(target_path);

    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };
        let src_w: Vec<u16> = tmp_path.as_os_str().encode_wide().chain(Some(0)).collect();
        let dst_w: Vec<u16> = target_path
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect();
        if let Err(e) = unsafe {
            MoveFileExW(
                PCWSTR(src_w.as_ptr()),
                PCWSTR(dst_w.as_ptr()),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        } {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!(
                "原子替换文件失败（{}）：{e}",
                target_path.display()
            ));
        }
    }
    #[cfg(not(windows))]
    {
        if let Err(e) = std::fs::rename(&tmp_path, target_path) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!(
                "原子替换文件失败（{}）：{e}",
                target_path.display()
            ));
        }
    }
    Ok(())
}

/// Validate a `vault_id` strictly using `cg_protocol::is_valid_vault_id`.
pub fn validate_vault_id(vault_id: &str) -> Result<(), String> {
    if !is_valid_vault_id(vault_id) {
        return Err(format!(
            "非法的账号仓标识 `{vault_id}`：仅允许 2-32 位小写字母、数字、`-`、`_`，且禁止保留设备名与路径穿越"
        ));
    }
    Ok(())
}

/// Computes `<home>\AppData\Local\NovaGuard\Vaults` for a resolved interactive user home.
pub fn vaults_root_for_user_home(home: &Path) -> PathBuf {
    home.join("AppData")
        .join("Local")
        .join("NovaGuard")
        .join("Vaults")
}

fn is_service_profile_path(path: &Path) -> bool {
    let low = path
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    low.contains(r"\windows\system32\config\systemprofile")
        || low.contains(r"\windows\syswow64\config\systemprofile")
        || low.contains(r"\windows\serviceprofiles\")
}

/// Resolves the default `%LOCALAPPDATA%\NovaGuard\Vaults` root directory, routing to the
/// interactive user's profile when invoked from Session 0 (`LocalSystem`) or a service profile.
pub fn default_vaults_root() -> Result<PathBuf, String> {
    let root = if crate::access_win::is_session_zero() {
        let home = crate::process_win::user_home_dirs()
            .into_iter()
            .next()
            .ok_or_else(|| {
                "服务会话未检测到交互式用户主目录，无法定位主权隔离仓目录".to_string()
            })?;
        vaults_root_for_user_home(&home)
    } else {
        let env_local = std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .filter(|p| !is_service_profile_path(p))
            .or_else(|| {
                std::env::var_os("USERPROFILE")
                    .filter(|v| !v.is_empty())
                    .map(PathBuf::from)
                    .filter(|h| !is_service_profile_path(h))
                    .map(|h| h.join("AppData").join("Local"))
            });
        match env_local {
            Some(base) => base.join("NovaGuard").join("Vaults"),
            None => {
                let home = crate::process_win::user_home_dirs()
                    .into_iter()
                    .next()
                    .ok_or_else(|| "无法解析 LOCALAPPDATA 或 USERPROFILE 环境变量".to_string())?;
                vaults_root_for_user_home(&home)
            }
        }
    };
    ensure_no_reparse_points_chain(&root)?;
    Ok(root)
}

/// Safely resolves `%LOCALAPPDATA%\NovaGuard\Vaults\<vault_id>` with strict ID and reparse validation.
pub fn resolve_vault_root(vault_id: &str) -> Result<PathBuf, String> {
    let base = default_vaults_root()?;
    resolve_vault_root_under(&base, vault_id)
}

/// Safely resolves `<vaults_root>\<vault_id>` with strict ID and ancestor reparse-point validation.
pub fn resolve_vault_root_under(vaults_root: &Path, vault_id: &str) -> Result<PathBuf, String> {
    validate_vault_id(vault_id)?;
    ensure_no_reparse_points_chain(vaults_root)?;
    let vault_root = vaults_root.join(vault_id);
    ensure_no_reparse_points_chain(&vault_root)?;
    Ok(vault_root)
}

/// Creates the complete Sovereign Vault directory layout under `%LOCALAPPDATA%\NovaGuard\Vaults\<id>`,
/// writes `meta.json`, and seeds unique randomized IDE telemetry fingerprints (`storage.json`).
pub fn ensure_vault_layout(vault: &AccountVault) -> Result<VaultPaths, String> {
    let base = default_vaults_root()?;
    ensure_vault_layout_in(&base, vault)
}

/// Testable variant of [`ensure_vault_layout`] anchored at an explicit `vaults_root`.
pub fn ensure_vault_layout_in(
    vaults_root: &Path,
    vault: &AccountVault,
) -> Result<VaultPaths, String> {
    let vault_root = resolve_vault_root_under(vaults_root, &vault.id)?;
    let paths = VaultPaths::from_root(&vault.id, vault_root);

    for dir in paths.all_isolated_dirs() {
        safe_create_dir_all_no_reparse(dir)?;
    }

    // Seed unique randomized machine IDs for Antigravity IDE (idempotent: preserves existing IDs).
    seed_isolated_ide_telemetry_ids(&paths.antigravity_ide)?;

    // Seed a fresh uncorrelated anonymousId (and sanitized `mcpServers`-only from host `.claude.json`
    // when available) in Claude Code isolated home, without ever copying `oauthAccount` / `userID`.
    let host_claude_json = infer_user_home_from_vaults_root(vaults_root)
        .map(|h| h.join(".claude.json"))
        .filter(|p| p.is_file());
    seed_isolated_claude_code_state_with_host(
        &paths.claude_code_home,
        host_claude_json.as_deref(),
    )?;

    // Seed `<codex_home>\config.toml` with `cli_auth_credentials_store = "file"` so Codex CLI
    // never shares Windows Credential Manager tokens across Sovereign Vaults.
    seed_isolated_codex_config(&paths.codex_home)?;

    // Persist vault metadata atomically.
    let meta = VaultDiskMeta {
        schema_version: 1,
        id: vault.id.clone(),
        name: vault.name.clone(),
        accent_hex: vault.accent_hex.clone(),
        pinned_regions: vault.pinned_regions.clone(),
        pinned_ips: vault.pinned_ips.clone(),
        pinned_asn: vault.pinned_asn,
        dedicated_proxy_port: vault.dedicated_proxy_port,
        share_ide_extensions: vault.share_ide_extensions,
        msix_isolation_mode: vault.msix_isolation_mode,
    };
    let meta_bytes = serde_json::to_vec_pretty(&meta)
        .map_err(|e| format!("序列化账号仓 meta.json 失败：{e}"))?;
    atomic_write_no_reparse(&paths.meta_json, &meta_bytes)?;

    Ok(paths)
}

/// Seeds unique cryptographically random `telemetry.machineId`, `telemetry.macMachineId`,
/// `telemetry.devDeviceId`, and `telemetry.sqmId` into `<ide_user_data_dir>\User\globalStorage\storage.json`.
///
/// Idempotent: preserves existing telemetry keys and unrelated user settings if already present.
pub fn seed_isolated_ide_telemetry_ids(ide_user_data_dir: &Path) -> Result<PathBuf, String> {
    let storage_dir = ide_user_data_dir.join("User").join("globalStorage");
    safe_create_dir_all_no_reparse(&storage_dir)?;
    let storage_path = storage_dir.join("storage.json");
    ensure_no_reparse_points_chain(&storage_path)?;

    let mut root_obj = if storage_path.exists() {
        let raw = std::fs::read(&storage_path).map_err(|e| {
            format!(
                "读取 IDE storage.json 失败（{}）：{e}",
                storage_path.display()
            )
        })?;
        serde_json::from_slice::<serde_json::Value>(&raw)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    } else {
        serde_json::Map::new()
    };

    let mut changed = !storage_path.exists();
    if !has_non_empty_str(&root_obj, "telemetry.machineId") {
        root_obj.insert(
            "telemetry.machineId".into(),
            serde_json::Value::String(crypto_win::random_hex(32)?),
        );
        changed = true;
    }
    if !has_non_empty_str(&root_obj, "telemetry.macMachineId") {
        root_obj.insert(
            "telemetry.macMachineId".into(),
            serde_json::Value::String(crypto_win::random_hex(32)?),
        );
        changed = true;
    }
    if !has_non_empty_str(&root_obj, "telemetry.devDeviceId") {
        root_obj.insert(
            "telemetry.devDeviceId".into(),
            serde_json::Value::String(crypto_win::random_uuid_v4()?),
        );
        changed = true;
    }
    if !has_non_empty_str(&root_obj, "telemetry.sqmId") {
        let sqm = format!("{{{}}}", crypto_win::random_uuid_v4()?.to_ascii_uppercase());
        root_obj.insert("telemetry.sqmId".into(), serde_json::Value::String(sqm));
        changed = true;
    }

    if changed {
        let payload = serde_json::to_vec_pretty(&serde_json::Value::Object(root_obj))
            .map_err(|e| format!("序列化 storage.json 失败：{e}"))?;
        atomic_write_no_reparse(&storage_path, &payload)?;
    }

    Ok(storage_path)
}

fn infer_user_home_from_vaults_root(vaults_root: &Path) -> Option<PathBuf> {
    // `<home>\AppData\Local\NovaGuard\Vaults` -> `<home>`
    let cg = vaults_root.parent()?;
    if !cg
        .file_name()
        .is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case("NovaGuard"))
    {
        return None;
    }
    let local = cg.parent()?;
    let appdata = local.parent()?;
    if !local
        .file_name()
        .is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case("local"))
        || !appdata
            .file_name()
            .is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case("appdata"))
    {
        return None;
    }
    appdata.parent().map(Path::to_path_buf)
}

/// Seeds `<claude_code_home>\.claude.json` with a fresh CSPRNG `anonymousId` and, when
/// `host_claude_json` is present, copies ONLY `mcpServers` (never `oauthAccount`, `userID`,
/// `projects`, or telemetry caches).
pub fn seed_isolated_claude_code_state_with_host(
    claude_code_home: &Path,
    host_claude_json: Option<&Path>,
) -> Result<PathBuf, String> {
    safe_create_dir_all_no_reparse(claude_code_home)?;
    let state_path = claude_code_home.join(".claude.json");
    ensure_no_reparse_points_chain(&state_path)?;

    let host_mcp = host_claude_json
        .filter(|p| ensure_no_reparse_points_chain(p).is_ok() && p.is_file())
        .and_then(|p| std::fs::read(p).ok())
        .and_then(|raw| serde_json::from_slice::<serde_json::Value>(&raw).ok())
        .and_then(|val| val.get("mcpServers").cloned())
        .filter(|mcp| mcp.as_object().is_some_and(|o| !o.is_empty()));

    if !state_path.exists() {
        let mut obj = serde_json::Map::new();
        obj.insert(
            "anonymousId".into(),
            serde_json::Value::String(crypto_win::random_uuid_v4()?),
        );
        if let Some(mcp) = host_mcp {
            obj.insert("mcpServers".into(), mcp);
        }
        let bytes = serde_json::to_vec_pretty(&serde_json::Value::Object(obj))
            .map_err(|e| format!("序列化仓内 .claude.json 失败：{e}"))?;
        atomic_write_no_reparse(&state_path, &bytes)?;
    } else if let Some(mcp) = host_mcp {
        if let Ok(raw) = std::fs::read(&state_path) {
            if let Ok(serde_json::Value::Object(mut obj)) = serde_json::from_slice(&raw) {
                if !obj.contains_key("mcpServers") {
                    obj.insert("mcpServers".into(), mcp);
                    let bytes = serde_json::to_vec_pretty(&serde_json::Value::Object(obj))
                        .map_err(|e| format!("更新仓内 .claude.json mcpServers 失败：{e}"))?;
                    atomic_write_no_reparse(&state_path, &bytes)?;
                }
            }
        }
    }
    Ok(state_path)
}

/// Seeds `<codex_home>\config.toml` with `cli_auth_credentials_store = "file"` while preserving
/// all existing TOML keys and sections, preventing OS keyring cross-vault token bleed.
pub fn seed_isolated_codex_config(codex_home: &Path) -> Result<PathBuf, String> {
    safe_create_dir_all_no_reparse(codex_home)?;
    let cfg_path = codex_home.join("config.toml");
    ensure_no_reparse_points_chain(&cfg_path)?;

    if !cfg_path.exists() {
        atomic_write_no_reparse(&cfg_path, b"cli_auth_credentials_store = \"file\"\n")?;
        return Ok(cfg_path);
    }

    let existing = std::fs::read_to_string(&cfg_path).map_err(|e| {
        format!(
            "读取仓内 Codex config.toml 失败（{}）：{e}",
            cfg_path.display()
        )
    })?;
    let mut in_table = false;
    let mut has_store_key = false;
    for raw_line in existing.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if trimmed.starts_with('[') {
            in_table = true;
            continue;
        }
        if !in_table {
            if let Some((k, _)) = trimmed.split_once('=') {
                if k.trim() == "cli_auth_credentials_store" {
                    has_store_key = true;
                    break;
                }
            }
        }
    }

    if !has_store_key {
        let updated = format!("cli_auth_credentials_store = \"file\"\n{existing}");
        atomic_write_no_reparse(&cfg_path, updated.as_bytes())?;
    }
    Ok(cfg_path)
}

fn has_non_empty_str(map: &serde_json::Map<String, serde_json::Value>, key: &str) -> bool {
    map.get(key)
        .and_then(|v| v.as_str())
        .is_some_and(|s| !s.trim().is_empty())
}

/// Plans isolated CLI arguments, environment variables, proxy overrides, and MSIX isolation strategy
/// for launching `app` inside `vault`.
pub fn plan_vault_launch_env_and_args(
    vault: &AccountVault,
    app: VaultAppTarget,
    proxy_host: &str,
    default_proxy_port: u16,
    extra_args: &[String],
) -> Result<VaultLaunchSpec, String> {
    let base = default_vaults_root()?;
    let home = if crate::access_win::is_session_zero() {
        crate::process_win::user_home_dirs().into_iter().next()
    } else {
        std::env::var_os("USERPROFILE")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .filter(|h| !is_service_profile_path(h))
            .or_else(|| crate::process_win::user_home_dirs().into_iter().next())
    };
    plan_vault_launch_env_and_args_in(
        &base,
        home.as_deref(),
        vault,
        app,
        proxy_host,
        default_proxy_port,
        extra_args,
    )
}

/// Testable variant of [`plan_vault_launch_env_and_args`] using explicit `vaults_root` & `user_home`.
pub fn plan_vault_launch_env_and_args_in(
    vaults_root: &Path,
    user_home: Option<&Path>,
    vault: &AccountVault,
    app: VaultAppTarget,
    proxy_host: &str,
    default_proxy_port: u16,
    extra_args: &[String],
) -> Result<VaultLaunchSpec, String> {
    let vault_root = resolve_vault_root_under(vaults_root, &vault.id)?;
    let paths = VaultPaths::from_root(&vault.id, vault_root);

    let host = proxy_host.trim();
    if host.contains('\0') || host.contains('\n') || host.contains('\r') {
        return Err("代理主机地址包含非法控制字符".into());
    }
    for arg in extra_args {
        if arg.contains('\0') {
            return Err("启动附加参数包含非法 NUL 字符".into());
        }
    }

    let effective_proxy_port = vault
        .dedicated_proxy_port
        .filter(|&p| p > 0)
        .unwrap_or(default_proxy_port);

    let mut env = BTreeMap::new();
    env.insert("CG_VAULT_ID".into(), vault.id.clone());

    if !host.is_empty() && effective_proxy_port > 0 {
        let url_host = if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]")
        } else {
            host.to_string()
        };
        let http_proxy = format!("http://{url_host}:{effective_proxy_port}");
        let socks_proxy = format!("socks5h://{url_host}:{effective_proxy_port}");
        env.insert("HTTP_PROXY".into(), http_proxy.clone());
        env.insert("HTTPS_PROXY".into(), http_proxy.clone());
        env.insert("http_proxy".into(), http_proxy.clone());
        env.insert("https_proxy".into(), http_proxy);
        env.insert("ALL_PROXY".into(), socks_proxy);
        env.insert("NO_PROXY".into(), "localhost,127.0.0.1,::1".into());
    }

    let mut args = Vec::new();
    let mut user_data_dir = None;
    let mut extensions_dir = None;
    let mut msix_strategy = MsixLaunchStrategy::NotApplicable;

    match app {
        VaultAppTarget::ClaudeDesktop => {
            user_data_dir = Some(paths.claude_desktop.clone());
            args.push(format!(
                "--user-data-dir={}",
                paths.claude_desktop.display()
            ));
            msix_strategy = build_msix_strategy(
                vaults_root,
                "claude",
                &paths.claude_desktop,
                vault.msix_isolation_mode,
                r"Packages\Claude_*\LocalCache\Roaming\Claude",
            );
        }
        VaultAppTarget::ChatgptDesktop => {
            user_data_dir = Some(paths.chatgpt_desktop.clone());
            args.push(format!(
                "--user-data-dir={}",
                paths.chatgpt_desktop.display()
            ));
            msix_strategy = build_msix_strategy(
                vaults_root,
                "chatgpt",
                &paths.chatgpt_desktop,
                vault.msix_isolation_mode,
                r"Packages\OpenAI.Codex_* | OpenAI.ChatGPT-Desktop_*\LocalCache\Roaming",
            );
        }
        VaultAppTarget::AntigravityIde => {
            configure_vscode_family_launch(
                &paths.antigravity_ide,
                &paths.antigravity_extensions,
                user_home,
                ".antigravity",
                vault.share_ide_extensions,
                &mut user_data_dir,
                &mut extensions_dir,
                &mut args,
            );
        }
        VaultAppTarget::ClaudeCodeCli => {
            env.insert(
                "CLAUDE_CONFIG_DIR".into(),
                paths.claude_code_home.to_string_lossy().to_string(),
            );
        }
        VaultAppTarget::CodexCli => {
            env.insert(
                "CODEX_HOME".into(),
                paths.codex_home.to_string_lossy().to_string(),
            );
            env.insert(
                "CODEX_SQLITE_HOME".into(),
                paths.codex_sqlite_home.to_string_lossy().to_string(),
            );
        }
    }

    for extra in extra_args {
        args.push(extra.clone());
    }

    Ok(VaultLaunchSpec {
        vault_id: vault.id.clone(),
        app,
        user_data_dir,
        extensions_dir,
        args,
        env,
        working_dir: Some(paths.vault_root),
        effective_proxy_port,
        msix_isolation_mode: vault.msix_isolation_mode,
        msix_strategy,
    })
}

#[allow(clippy::too_many_arguments)]
fn configure_vscode_family_launch(
    ide_dir: &Path,
    isolated_ext_dir: &Path,
    user_home: Option<&Path>,
    dot_dir_name: &str,
    share_ide_extensions: bool,
    user_data_dir: &mut Option<PathBuf>,
    extensions_dir: &mut Option<PathBuf>,
    args: &mut Vec<String>,
) {
    *user_data_dir = Some(ide_dir.to_path_buf());
    args.push(format!("--user-data-dir={}", ide_dir.display()));

    let chosen_ext = if share_ide_extensions {
        user_home
            .map(|h| h.join(dot_dir_name).join("extensions"))
            .filter(|p| ensure_no_reparse_points_chain(p).is_ok())
            .unwrap_or_else(|| isolated_ext_dir.to_path_buf())
    } else {
        isolated_ext_dir.to_path_buf()
    };
    args.push(format!("--extensions-dir={}", chosen_ext.display()));
    *extensions_dir = Some(chosen_ext);
}

fn build_msix_strategy(
    vaults_root: &Path,
    agent_id: &str,
    user_data_dir: &Path,
    mode: MsixIsolationMode,
    package_cache_hint: &str,
) -> MsixLaunchStrategy {
    match mode {
        MsixIsolationMode::AutoVerifyLock => MsixLaunchStrategy::DirectUnpackagedWithLockVerify {
            lock_candidates: vec![
                user_data_dir.join("lockfile"),
                user_data_dir.join("SingletonLock"),
                user_data_dir.join("SingletonCookie"),
            ],
        },
        MsixIsolationMode::ExclusiveSwapLock => MsixLaunchStrategy::ExclusiveSwapLock {
            active_lock_file: vaults_root.join(format!(".msix_active_{agent_id}.lock")),
            package_cache_hint: package_cache_hint.to_string(),
        },
    }
}

/// Returns `true` when `exe_path` resides inside a Windows Store / MSIX container path.
pub fn detect_msix_install_path(exe_path: &Path) -> bool {
    let norm = exe_path
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    norm.contains(r"\windowsapps\") || norm.contains(r"\appdata\local\packages\")
}

/// Checks whether Chromium/Electron created or holds a profile lockfile inside `user_data_dir`,
/// proving `--user-data-dir` isolation actually took effect on disk.
pub fn verify_vault_lockfile_active(user_data_dir: &Path) -> bool {
    if ensure_no_reparse_points_chain(user_data_dir).is_err() {
        return false;
    }
    for name in ["lockfile", "SingletonLock", "SingletonCookie"] {
        let p = user_data_dir.join(name);
        if let Ok(meta) = std::fs::symlink_metadata(&p) {
            if !is_reparse_or_symlink(&meta) {
                return true;
            }
        }
    }
    false
}

fn is_gui_agent_currently_running(agent_id: &str) -> bool {
    let mut sys = sysinfo::System::new();
    sys.refresh_processes_specifics(sysinfo::ProcessRefreshKind::new());
    let aid = agent_id.trim().to_ascii_lowercase();
    sys.processes().values().any(|p| {
        let name = p.name().to_ascii_lowercase();
        match aid.as_str() {
            "claude" => name == "claude.exe",
            "chatgpt" => {
                matches!(
                    name.as_str(),
                    "chatgpt.exe" | "chatgpt classic.exe" | "codex.exe"
                )
            }
            "antigravity" => matches!(name.as_str(), "antigravity.exe" | "antigravity ide.exe"),
            _ => false,
        }
    })
}

/// Acquires an exclusive single-instance MSIX lock for `(agent_id, vault_id)`.
/// Rejects launch if another vault currently owns a live MSIX container; automatically expires
/// stale locks left behind after normal client exit or crash once past the 15s startup grace.
pub fn acquire_msix_exclusive_lock(
    vaults_root: &Path,
    agent_id: &str,
    vault_id: &str,
    now_secs: u64,
) -> Result<PathBuf, String> {
    acquire_msix_exclusive_lock_with_liveness(
        vaults_root,
        agent_id,
        vault_id,
        now_secs,
        is_gui_agent_currently_running,
    )
}

pub fn acquire_msix_exclusive_lock_with_liveness(
    vaults_root: &Path,
    agent_id: &str,
    vault_id: &str,
    now_secs: u64,
    is_agent_alive: impl FnOnce(&str) -> bool,
) -> Result<PathBuf, String> {
    const STARTUP_LOCK_GRACE_SECS: u64 = 15;

    validate_vault_id(vault_id)?;
    let safe_agent = sanitize_filename_component(agent_id);
    if safe_agent.is_empty() {
        return Err("非法的 MSIX 应用标识".into());
    }
    safe_create_dir_all_no_reparse(vaults_root)?;
    let lock_path = vaults_root.join(format!(".msix_active_{safe_agent}.lock"));
    ensure_no_reparse_points_chain(&lock_path)?;

    if lock_path.exists() {
        let raw = std::fs::read_to_string(&lock_path).unwrap_or_default();
        let mut lines = raw.lines();
        let holder = lines.next().map(str::trim).filter(|s| !s.is_empty());
        let lock_ts = lines
            .next()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .unwrap_or(0);
        if let Some(holder) = holder {
            if holder != vault_id {
                let past_startup_grace =
                    now_secs >= lock_ts.saturating_add(STARTUP_LOCK_GRACE_SECS);
                if !past_startup_grace || is_agent_alive(&safe_agent) {
                    return Err(format!(
                        "检测到 MSIX 版客户端受系统沙箱单实例限制，当前由账号仓 `{holder}` 独占运行，请先关闭后再启动 `{vault_id}`"
                    ));
                }
            }
        }
    }

    let payload = format!("{vault_id}\n{now_secs}\n");
    atomic_write_no_reparse(&lock_path, payload.as_bytes())?;
    Ok(lock_path)
}

/// Releases an exclusive single-instance MSIX lock if currently held by `vault_id`.
pub fn release_msix_exclusive_lock(
    vaults_root: &Path,
    agent_id: &str,
    vault_id: &str,
) -> Result<(), String> {
    validate_vault_id(vault_id)?;
    let safe_agent = sanitize_filename_component(agent_id);
    let lock_path = vaults_root.join(format!(".msix_active_{safe_agent}.lock"));
    ensure_no_reparse_points_chain(&lock_path)?;
    if !lock_path.exists() {
        return Ok(());
    }
    let raw = std::fs::read_to_string(&lock_path).unwrap_or_default();
    let holder = raw.lines().next().map(str::trim).unwrap_or("");
    if holder.is_empty() || holder == vault_id {
        std::fs::remove_file(&lock_path)
            .map_err(|e| format!("释放 MSIX 独占锁失败（{}）：{e}", lock_path.display()))?;
    }
    Ok(())
}

/// Generates PowerShell/CMD vault shims and desktop `.lnk` direct-launch shortcuts (via Win32
/// `IShellLinkW`, falling back cleanly to `.cmd` if COM shortcut creation is unavailable).
pub fn generate_vault_shortcuts(
    vault: &AccountVault,
    cli_exe: &Path,
    desktop_dir: &Path,
) -> Result<Vec<PathBuf>, String> {
    let base = default_vaults_root()?;
    generate_vault_shortcuts_in(&base, vault, cli_exe, desktop_dir)
}

/// Testable variant of [`generate_vault_shortcuts`] anchored at an explicit `vaults_root`.
pub fn generate_vault_shortcuts_in(
    vaults_root: &Path,
    vault: &AccountVault,
    cli_exe: &Path,
    desktop_dir: &Path,
) -> Result<Vec<PathBuf>, String> {
    let paths = ensure_vault_layout_in(vaults_root, vault)?;
    ensure_no_reparse_points_chain(desktop_dir)?;
    safe_create_dir_all_no_reparse(desktop_dir)?;

    let cli_str = cli_exe.to_string_lossy();
    if cli_str.trim().is_empty() || cli_str.contains('\0') {
        return Err("无效的 nova-guard-cli 可执行文件路径".into());
    }

    let safe_label = {
        let s = sanitize_filename_component(&vault.name);
        if s.is_empty() {
            vault.id.clone()
        } else {
            s
        }
    };

    let mut generated = Vec::new();

    // 1. PowerShell 7 / Windows PowerShell 5.1 compatible vault environment init script (UTF-8 BOM + CRLF).
    // Always export HTTP_PROXY / HTTPS_PROXY / ALL_PROXY so CLI tools never bypass SystemProxy when TUN is off.
    let ps1_path = paths.shortcuts_dir.join("vault-shell-init.ps1");
    let (shell_proxy_host, shell_proxy_port) = match vault.dedicated_proxy_port.filter(|&p| p > 0) {
        Some(port) => ("127.0.0.1".to_string(), port),
        None => {
            let sys_ev = crate::access_win::read_proxy_evidence();
            if sys_ev.enable {
                if let crate::access_win::ProxyParse::Http(addr) =
                    crate::access_win::parse_proxy_server(sys_ev.server.as_deref())
                {
                    if let Some((h, p_str)) = addr.rsplit_once(':') {
                        if let Ok(p) = p_str.parse::<u16>() {
                            if p > 0 {
                                (h.to_string(), p)
                            } else {
                                ("127.0.0.1".to_string(), 7890)
                            }
                        } else {
                            ("127.0.0.1".to_string(), 7890)
                        }
                    } else {
                        ("127.0.0.1".to_string(), 7890)
                    }
                } else {
                    let p = crate::mihomo_win::discover_local_proxy_ports()
                        .into_iter()
                        .next()
                        .unwrap_or(7890);
                    ("127.0.0.1".to_string(), p)
                }
            } else {
                let p = crate::mihomo_win::discover_local_proxy_ports()
                    .into_iter()
                    .next()
                    .unwrap_or(7890);
                ("127.0.0.1".to_string(), p)
            }
        }
    };
    let ps_host = escape_ps_single_quoted(&shell_proxy_host);
    let proxy_line = format!(
        "$env:HTTP_PROXY = 'http://{ps_host}:{shell_proxy_port}'\r\n\
         $env:HTTPS_PROXY = 'http://{ps_host}:{shell_proxy_port}'\r\n\
         $env:ALL_PROXY = 'socks5h://{ps_host}:{shell_proxy_port}'\r\n\
         $env:NO_PROXY = 'localhost,127.0.0.1,::1'\r\n"
    );
    let ps1_body = format!(
        "# NOVA Guard v5 主权账号仓终端环境脚本\r\n\
         # Vault: {id} ({name})\r\n\
         $env:CG_VAULT_ID = '{id_esc}'\r\n\
         $env:CLAUDE_CONFIG_DIR = '{claude_dir}'\r\n\
         $env:CODEX_HOME = '{codex_dir}'\r\n\
         $env:CODEX_SQLITE_HOME = '{codex_sql}'\r\n\
         {proxy_line}\
         Write-Host \"[NovaGuard Vault] 已切换至主权隔离仓: {name_esc} ({id_esc})\" -ForegroundColor Cyan\r\n",
        id = vault.id,
        name = safe_label,
        id_esc = escape_ps_single_quoted(&vault.id),
        name_esc = escape_ps_single_quoted(&safe_label),
        claude_dir = escape_ps_single_quoted(&paths.claude_code_home.to_string_lossy()),
        codex_dir = escape_ps_single_quoted(&paths.codex_home.to_string_lossy()),
        codex_sql = escape_ps_single_quoted(&paths.codex_sqlite_home.to_string_lossy()),
        proxy_line = proxy_line,
    );
    let mut ps1_bytes = vec![0xEF, 0xBB, 0xBF];
    ps1_bytes.extend_from_slice(ps1_body.as_bytes());
    atomic_write_no_reparse(&ps1_path, &ps1_bytes)?;
    generated.push(ps1_path);

    // 2. CMD launch shim inside the vault's shortcuts directory.
    let shim_cmd_path = paths.shortcuts_dir.join("launch-vault.cmd");
    let shim_cmd = format!(
        "@echo off\r\n\
         setlocal\r\n\
         set \"APP=%~1\"\r\n\
         if \"%APP%\"==\"\" set \"APP=claude_desktop\"\r\n\
         \"{cli}\" vault launch --vault \"{id}\" --app \"%APP%\"\r\n",
        cli = cli_str.replace('"', ""),
        id = vault.id,
    );
    atomic_write_no_reparse(&shim_cmd_path, shim_cmd.as_bytes())?;
    generated.push(shim_cmd_path);

    // 3. Desktop direct-launch shortcuts (.lnk via Win32 COM IShellLinkW with original app icons, or .cmd fallback)
    //    covering all installed apps in the 5-core suite (always emitting Claude & Claude Code baseline).
    let claude_exe = crate::process_win::discover_agent_exes("claude")
        .into_iter()
        .next();
    let claude_code_exe = crate::process_win::discover_cli_exes("claude-code")
        .into_iter()
        .next();
    let chatgpt_exe = crate::process_win::discover_agent_exes("chatgpt")
        .into_iter()
        .next();
    let codex_exe = crate::process_win::discover_cli_exes("codex")
        .into_iter()
        .next();
    let antigravity_exe = crate::process_win::discover_agent_exes("antigravity")
        .into_iter()
        .next();

    let suite = [
        (
            "Claude",
            "claude_desktop",
            "启动 Claude Desktop 主权隔离仓",
            claude_exe,
            true,
        ),
        (
            "Claude Code",
            "claude_code_cli",
            "启动 Claude Code 主权隔离仓",
            claude_code_exe,
            true,
        ),
        (
            "ChatGPT",
            "chatgpt_desktop",
            "启动 ChatGPT Desktop 主权隔离仓",
            chatgpt_exe,
            false,
        ),
        (
            "Codex CLI",
            "codex_cli",
            "启动 Codex CLI 主权隔离仓",
            codex_exe,
            false,
        ),
        (
            "Antigravity",
            "antigravity_ide",
            "启动 Antigravity 主权隔离仓",
            antigravity_exe,
            false,
        ),
    ];

    for (prefix, app_flag, desc, discovered_exe, baseline) in suite {
        if !baseline && discovered_exe.is_none() {
            continue;
        }
        let icon_exe = discovered_exe.as_deref().filter(|p| {
            p.extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("exe"))
        });
        let base_name = format!("{prefix} ({safe_label})");
        let lnk_path = desktop_dir.join(format!("{base_name}.lnk"));
        let args = format!("vault launch --vault {} --app {}", vault.id, app_flag);
        let full_desc = format!("NovaGuard - {desc} ({})", vault.id);

        ensure_no_reparse_points_chain(&lnk_path)?;
        match create_windows_shell_link(
            &lnk_path,
            cli_exe,
            &args,
            &paths.vault_root,
            icon_exe,
            &full_desc,
        ) {
            Ok(()) => {
                generated.push(lnk_path);
            }
            Err(_) => {
                let fallback_cmd = desktop_dir.join(format!("{base_name}.cmd"));
                let body = format!(
                    "@echo off\r\n\"{cli}\" {args}\r\n",
                    cli = cli_str.replace('"', ""),
                    args = args,
                );
                atomic_write_no_reparse(&fallback_cmd, body.as_bytes())?;
                generated.push(fallback_cmd);
            }
        }
    }

    Ok(generated)
}

#[cfg(windows)]
fn create_windows_shell_link(
    lnk_path: &Path,
    target_exe: &Path,
    arguments: &str,
    working_dir: &Path,
    icon_exe: Option<&Path>,
    description: &str,
) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{Interface, PCWSTR};
    use windows::Win32::System::Com::{CoCreateInstance, IPersistFile, CLSCTX_INPROC_SERVER};
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};

    ensure_no_reparse_points_chain(lnk_path)?;
    let _imp = crate::access_win::ImpersonateInteractiveUserGuard::impersonate_if_session_zero()?;
    let _com = crate::com::ComGuard::init_mta().map_err(|e| e.to_string())?;

    let to_wide = |s: &std::ffi::OsStr| -> Vec<u16> { s.encode_wide().chain(Some(0)).collect() };
    let wide_exe = to_wide(target_exe.as_os_str());
    let wide_args = to_wide(std::ffi::OsStr::new(arguments));
    let wide_wd = to_wide(working_dir.as_os_str());
    let wide_desc = to_wide(std::ffi::OsStr::new(description));
    let wide_lnk = to_wide(lnk_path.as_os_str());
    let wide_icon = icon_exe.map(|p| to_wide(p.as_os_str()));

    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| format!("CoCreateInstance(ShellLink) failed: {e}"))?;
        link.SetPath(PCWSTR::from_raw(wide_exe.as_ptr()))
            .map_err(|e| format!("IShellLinkW::SetPath failed: {e}"))?;
        link.SetArguments(PCWSTR::from_raw(wide_args.as_ptr()))
            .map_err(|e| format!("IShellLinkW::SetArguments failed: {e}"))?;
        link.SetWorkingDirectory(PCWSTR::from_raw(wide_wd.as_ptr()))
            .map_err(|e| format!("IShellLinkW::SetWorkingDirectory failed: {e}"))?;
        link.SetDescription(PCWSTR::from_raw(wide_desc.as_ptr()))
            .map_err(|e| format!("IShellLinkW::SetDescription failed: {e}"))?;
        if let Some(ref ic) = wide_icon {
            let _ = link.SetIconLocation(PCWSTR::from_raw(ic.as_ptr()), 0);
        }

        let persist: IPersistFile = link
            .cast()
            .map_err(|e| format!("QueryInterface(IPersistFile) failed: {e}"))?;
        persist
            .Save(PCWSTR::from_raw(wide_lnk.as_ptr()), true)
            .map_err(|e| format!("IPersistFile::Save failed: {e}"))?;
    }
    Ok(())
}

#[cfg(not(windows))]
fn create_windows_shell_link(
    _lnk_path: &Path,
    _target_exe: &Path,
    _arguments: &str,
    _working_dir: &Path,
    _icon_exe: Option<&Path>,
    _description: &str,
) -> Result<(), String> {
    Err("IShellLinkW shortcuts are only available on Windows".into())
}

/// Removes or safely archives a Sovereign Vault's files on disk.
///
/// When `purge_disk_data == false`, moves the vault directory cleanly into
/// `Vaults\_archived\<vault_id>-<timestamp>` so no user data is lost accidentally.
pub fn remove_vault_files(
    vault_id: &str,
    purge_disk_data: bool,
) -> Result<Option<PathBuf>, String> {
    let base = default_vaults_root()?;
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    remove_vault_files_in(&base, vault_id, purge_disk_data, now_secs)
}

/// Testable variant of [`remove_vault_files`] anchored at an explicit `vaults_root`.
pub fn remove_vault_files_in(
    vaults_root: &Path,
    vault_id: &str,
    purge_disk_data: bool,
    now_secs: u64,
) -> Result<Option<PathBuf>, String> {
    let vault_dir = resolve_vault_root_under(vaults_root, vault_id)?;
    if !vault_dir.exists() {
        return Ok(None);
    }

    if purge_disk_data {
        safe_remove_path_no_reparse(&vault_dir)?;
        return Ok(None);
    }

    let archive_root = vaults_root.join(ARCHIVED_VAULTS_DIR);
    safe_create_dir_all_no_reparse(&archive_root)?;
    let mut dest = archive_root.join(format!("{vault_id}-{now_secs}"));
    if dest.exists() {
        let suffix = crypto_win::random_hex(3).unwrap_or_else(|_| "dup".into());
        dest = archive_root.join(format!("{vault_id}-{now_secs}-{suffix}"));
    }
    ensure_no_reparse_points_chain(&dest)?;
    std::fs::rename(&vault_dir, &dest).map_err(|e| {
        format!(
            "归档账号仓目录失败（{} -> {}）：{e}",
            vault_dir.display(),
            dest.display()
        )
    })?;
    Ok(Some(dest))
}

fn sanitize_filename_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(48));
    for ch in raw.chars() {
        if ch.is_control()
            || matches!(
                ch,
                '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | '\0'
            )
        {
            continue;
        }
        out.push(ch);
        if out.chars().count() >= 48 {
            break;
        }
    }
    out.trim_matches([' ', '.']).to_string()
}

fn escape_ps_single_quoted(raw: &str) -> String {
    raw.replace('\'', "''")
}

// =========================================================================
// Windows Official Claude Desktop Exclusive Profile Swapping
// =========================================================================

const CLAUDE_DESKTOP_STATE_FILE: &str = ".claude_desktop_accounts.json";
const CLAUDE_DESKTOP_OWNER_FILE: &str = ".nova-desktop-owner.json";
const CLAUDE_DESKTOP_ARCHIVE_DIR: &str = "claude_desktop_profile";
const CLAUDE_DESKTOP_ROAMING_ARCHIVE_DIR: &str = "claude_desktop_roaming_profile";
const CLAUDE_DESKTOP_LOCAL_DATA_ARCHIVE_DIR: &str = "claude_desktop_local_data_profile";

/// Tracks which vault currently owns the official Windows Claude Desktop profile directories
/// (`%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude`, companion `%APPDATA%\Claude`,
/// and 2026 migrated `%LOCALAPPDATA%\Claude-Data\claude_*`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeDesktopProfileState {
    #[serde(default)]
    pub active_vault_id: Option<String>,
    #[serde(default)]
    pub registered_vaults: Vec<String>,
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default)]
    pub live_dir: Option<PathBuf>,
    #[serde(default)]
    pub local_data_dir: Option<PathBuf>,
    #[serde(default)]
    pub pending: Option<ClaudeProfileTransaction>,
    #[serde(default)]
    pub launch_error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeProfileTransaction {
    previous: Option<String>,
    target: String,
    live_dir: PathBuf,
    #[serde(default)]
    roaming_dir: Option<PathBuf>,
    #[serde(default)]
    local_data_dir: Option<PathBuf>,
    phase: String,
    entries: Vec<String>,
    #[serde(default)]
    roaming_entries: Vec<String>,
    #[serde(default)]
    local_data_entries: Vec<String>,
    restored: bool,
    adopted: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ClaudeProfileSwapReport {
    pub previous_vault_id: Option<String>,
    pub active_vault_id: String,
    pub restored_existing_profile: bool,
    pub adopted_existing_login: bool,
    pub live_dir: PathBuf,
}

/// Read-only process attribution may ignore an invalid state; mutation and UI must not.
pub fn read_claude_desktop_profile_state(vaults_root: &Path) -> ClaudeDesktopProfileState {
    checked_claude_desktop_profile_state(vaults_root).unwrap_or_default()
}

pub fn checked_claude_desktop_profile_state(
    vaults_root: &Path,
) -> Result<ClaudeDesktopProfileState, String> {
    let path = vaults_root.join(CLAUDE_DESKTOP_STATE_FILE);
    ensure_no_reparse_points_chain(&path)?;
    let raw = match std::fs::read(&path) {
        Ok(raw) if raw.len() <= 1024 * 1024 => raw,
        Ok(_) => return Err("Claude 账号仓状态文件过大，已阻止切换".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Default::default()),
        Err(_) => return Err("无法读取 Claude 账号仓状态，已阻止切换".into()),
    };
    let state: ClaudeDesktopProfileState = serde_json::from_slice(&raw)
        .map_err(|_| "Claude 账号仓状态损坏，已保留资料并阻止切换".to_string())?;
    for id in state
        .active_vault_id
        .iter()
        .chain(state.registered_vaults.iter())
    {
        validate_vault_id(id)?;
    }
    if let Some(tx) = &state.pending {
        validate_vault_id(&tx.target)?;
        if let Some(id) = &tx.previous {
            validate_vault_id(id)?;
        }
        if !matches!(tx.phase.as_str(), "archive" | "restore" | "commit")
            || tx
                .entries
                .iter()
                .chain(tx.roaming_entries.iter())
                .chain(tx.local_data_entries.iter())
                .any(|n| {
                    let mut parts = Path::new(n).components();
                    !matches!(parts.next(), Some(Component::Normal(_))) || parts.next().is_some()
                })
        {
            return Err("Claude 账号仓恢复记录无效，已阻止切换".into());
        }
    }
    Ok(state)
}

fn save_claude_desktop_profile_state(
    vaults_root: &Path,
    state: &ClaudeDesktopProfileState,
) -> Result<(), String> {
    safe_create_dir_all_no_reparse(vaults_root)?;
    let path = vaults_root.join(CLAUDE_DESKTOP_STATE_FILE);
    let payload = serde_json::to_vec_pretty(state)
        .map_err(|e| format!("序列化 Claude 桌面资料状态失败：{e}"))?;
    atomic_write_no_reparse(&path, &payload)
}

fn read_owner_marker(live_dir: &Path) -> Result<Option<String>, String> {
    let path = live_dir.join(CLAUDE_DESKTOP_OWNER_FILE);
    ensure_no_reparse_points_chain(&path)?;
    let raw = match std::fs::read(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("无法读取 Claude 资料归属标记".into()),
    };
    let id: String = serde_json::from_slice(&raw)
        .map_err(|_| "Claude 资料归属标记损坏，未改动账号资料".to_string())?;
    validate_vault_id(&id)?;
    Ok(Some(id))
}

fn write_owner_marker(live_dir: &Path, vault_id: &str) -> Result<(), String> {
    let payload =
        serde_json::to_vec(vault_id).map_err(|e| format!("序列化 Claude 资料归属标记失败：{e}"))?;
    atomic_write_no_reparse(&live_dir.join(CLAUDE_DESKTOP_OWNER_FILE), &payload)
}

fn is_non_auth_tolerated_dir(name_l: &str) -> bool {
    matches!(name_l, "logs" | "crashpad" | "vm_bundles") || name_l.starts_with(".user-data-left")
}

/// Logs/Crashpad can be held by the official background service. They remain in the live
/// directory; every other entry is moved without overwriting or copy-and-delete fallbacks.
fn profile_entries(dir: &Path) -> Result<Vec<String>, String> {
    ensure_no_reparse_points_chain(dir)?;
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut names = Vec::new();
    for entry in std::fs::read_dir(dir).map_err(|e| format!("无法读取 Claude 资料目录：{e}"))?
    {
        let entry = entry.map_err(|e| format!("无法读取 Claude 资料条目：{e}"))?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| "Claude 资料文件名不可识别，已停止切换".to_string())?;
        if is_non_auth_tolerated_dir(&name.to_ascii_lowercase()) {
            continue;
        }
        ensure_no_reparse_points_chain(&entry.path())?;
        names.push(name);
    }
    names.sort();
    Ok(names)
}

/// Windows rename must reject an existing destination atomically. An exists() check
/// followed by std::fs::rename can otherwise replace a file created by a racing client.
fn rename_profile_entry_no_replace(src: &Path, dst: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::core::PCWSTR;
        use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH};
        let from: Vec<u16> = src.as_os_str().encode_wide().chain(Some(0)).collect();
        let to: Vec<u16> = dst.as_os_str().encode_wide().chain(Some(0)).collect();
        // Deliberately omit MOVEFILE_REPLACE_EXISTING and MOVEFILE_COPY_ALLOWED.
        unsafe {
            MoveFileExW(
                PCWSTR(from.as_ptr()),
                PCWSTR(to.as_ptr()),
                MOVEFILE_WRITE_THROUGH,
            )
        }
        .map_err(|e| std::io::Error::from_raw_os_error(e.code().0 & 0xffff))
    }
    #[cfg(not(windows))]
    {
        // Fixture backend only; the native Mac account store uses its own transaction service.
        if dst.try_exists()? {
            return Err(std::io::ErrorKind::AlreadyExists.into());
        }
        std::fs::rename(src, dst)
    }
}

fn resume_profile_moves(src: &Path, dst: &Path, entries: &[String]) -> Result<(), String> {
    if entries.is_empty() && profile_entries(src)?.is_empty() {
        return Ok(());
    }
    safe_create_dir_all_no_reparse(dst)?;
    for name in entries {
        let from = src.join(name);
        let to = dst.join(name);
        ensure_no_reparse_points_chain(&from)?;
        ensure_no_reparse_points_chain(&to)?;
        match (from.exists(), to.exists()) {
            (false, true) => continue, // This atomic move completed before a crash.
            (true, false) => rename_profile_entry_no_replace(&from, &to).map_err(|_| format!(
                "Claude 资料条目「{name}」仍被占用、目标存在冲突或不在同一磁盘。已保留恢复记录；完全退出 Claude 后重试同一账号，不会覆盖已有资料。"
            ))?,
            _ => return Err(format!("Claude 资料条目「{name}」存在冲突或缺失，已停止恢复，未覆盖任何资料")),
        }
    }
    // A reappearing Claude must not create unarchived auth data during the move.
    if !profile_entries(src)?.is_empty() {
        return Err("切换时 Claude 资料再次发生变化，已阻止启动；请完全退出 Claude 后重试".into());
    }
    Ok(())
}

fn archive_path(root: &Path, id: &str) -> Result<PathBuf, String> {
    Ok(resolve_vault_root_under(root, id)?.join(CLAUDE_DESKTOP_ARCHIVE_DIR))
}

fn roaming_archive_path(root: &Path, id: &str) -> Result<PathBuf, String> {
    Ok(resolve_vault_root_under(root, id)?.join(CLAUDE_DESKTOP_ROAMING_ARCHIVE_DIR))
}

fn local_data_archive_path(root: &Path, id: &str) -> Result<PathBuf, String> {
    Ok(resolve_vault_root_under(root, id)?.join(CLAUDE_DESKTOP_LOCAL_DATA_ARCHIVE_DIR))
}

/// When `live_dir` is an MSIX package virtualized profile
/// (`<home>\AppData\Local\Packages\Claude_<pub>\LocalCache\Roaming\Claude`), derives the
/// 2026 migrated local userData directory (`<home>\AppData\Local\Claude-Data\claude_<pub>`).
///
/// Modern Windows Claude Desktop MSIX migrates `Network\Cookies`, `Local State`, `config.json`,
/// and `Partitions\` out of `LocalCache\Roaming\Claude` into `%LOCALAPPDATA%\Claude-Data\claude_<pub>`
/// (leaving a `.user-data-left.claude_<pub>` marker behind). Only activates when the `Claude-Data`
/// root or target directory exists (or an archive already exists), avoiding unused directories on
/// older non-migrated installs.
fn companion_local_data_dir(live_dir: &Path) -> Option<PathBuf> {
    let claude_name = live_dir.file_name()?.to_str()?;
    if !claude_name.eq_ignore_ascii_case("claude") {
        return None;
    }
    let roaming = live_dir.parent()?;
    if !roaming
        .file_name()?
        .to_str()?
        .eq_ignore_ascii_case("roaming")
    {
        return None;
    }
    let local_cache = roaming.parent()?;
    if !local_cache
        .file_name()?
        .to_str()?
        .eq_ignore_ascii_case("localcache")
    {
        return None;
    }
    let pkg = local_cache.parent()?;
    let pkg_name = pkg.file_name()?.to_str()?;
    let pkg_lower = pkg_name.to_ascii_lowercase();
    if !pkg_lower.starts_with("claude_") {
        return None;
    }
    let packages = pkg.parent()?;
    if !packages
        .file_name()?
        .to_str()?
        .eq_ignore_ascii_case("packages")
    {
        return None;
    }
    let local = packages.parent()?;
    if !local.file_name()?.to_str()?.eq_ignore_ascii_case("local") {
        return None;
    }
    // Find existing `Claude-Data` (case-insensitively) under AppData\Local.
    let claude_data_root = std::fs::read_dir(local)
        .ok()
        .and_then(|rd| {
            rd.flatten().find_map(|e| {
                let n = e.file_name().to_string_lossy().to_string();
                (n.eq_ignore_ascii_case("claude-data") && e.path().is_dir()).then(|| e.path())
            })
        })
        .unwrap_or_else(|| local.join("Claude-Data"));
    if !claude_data_root.is_dir() {
        return None;
    }
    let exact_sub = std::fs::read_dir(&claude_data_root)
        .ok()
        .and_then(|rd| {
            rd.flatten().find_map(|e| {
                let n = e.file_name().to_string_lossy().to_string();
                (n.eq_ignore_ascii_case(&pkg_lower) && e.path().is_dir()).then(|| e.path())
            })
        })
        .unwrap_or_else(|| claude_data_root.join(&pkg_lower));
    Some(exact_sub)
}

/// When `live_dir` is an MSIX package virtualized profile
/// (`<home>\AppData\Local\Packages\Claude_<pub>\LocalCache\Roaming\Claude`), derives the
/// companion host `%APPDATA%\Claude` (`<home>\AppData\Roaming\Claude`).
///
/// Windows MSIX Desktop Bridge transparently merges `%APPDATA%\Claude` beneath
/// `LocalCache\Roaming\Claude` whenever files are absent from `LocalCache` (or writes directly
/// to `%APPDATA%\Claude` when write virtualization is disabled). Swapping both directories
/// atomically prevents a fresh vault from inheriting the previous account's cookies/session.
fn companion_roaming_dir(live_dir: &Path) -> Option<PathBuf> {
    let claude_name = live_dir.file_name()?.to_str()?;
    if !claude_name.eq_ignore_ascii_case("claude") {
        return None;
    }
    let roaming = live_dir.parent()?;
    if !roaming
        .file_name()?
        .to_str()?
        .eq_ignore_ascii_case("roaming")
    {
        return None;
    }
    let local_cache = roaming.parent()?;
    if !local_cache
        .file_name()?
        .to_str()?
        .eq_ignore_ascii_case("localcache")
    {
        return None;
    }
    let pkg = local_cache.parent()?;
    if !pkg
        .file_name()?
        .to_str()?
        .to_ascii_lowercase()
        .starts_with("claude_")
    {
        return None;
    }
    let packages = pkg.parent()?;
    if !packages
        .file_name()?
        .to_str()?
        .eq_ignore_ascii_case("packages")
    {
        return None;
    }
    let local = packages.parent()?;
    if !local.file_name()?.to_str()?.eq_ignore_ascii_case("local") {
        return None;
    }
    let appdata = local.parent()?;
    if !appdata
        .file_name()?
        .to_str()?
        .eq_ignore_ascii_case("appdata")
    {
        return None;
    }
    Some(appdata.join("Roaming").join("Claude"))
}

fn resume_profile_transaction(
    root: &Path,
    state: &mut ClaudeDesktopProfileState,
    now: u64,
) -> Result<ClaudeProfileSwapReport, String> {
    loop {
        let tx = state.pending.clone().ok_or("缺少 Claude 切换恢复记录")?;
        match tx.phase.as_str() {
            "archive" => {
                let from = tx.previous.as_deref().ok_or("缺少原账号归属")?;
                resume_profile_moves(&tx.live_dir, &archive_path(root, from)?, &tx.entries)?;
                if let Some(roaming_dir) = &tx.roaming_dir {
                    let r_archive = roaming_archive_path(root, from)?;
                    resume_profile_moves(roaming_dir, &r_archive, &tx.roaming_entries)?;
                    if !tx.roaming_entries.is_empty() && read_owner_marker(&r_archive)?.is_none() {
                        write_owner_marker(&r_archive, from)?;
                    }
                }
                if let Some(local_data_dir) = &tx.local_data_dir {
                    let l_archive = local_data_archive_path(root, from)?;
                    resume_profile_moves(local_data_dir, &l_archive, &tx.local_data_entries)?;
                    if !tx.local_data_entries.is_empty() && read_owner_marker(&l_archive)?.is_none()
                    {
                        write_owner_marker(&l_archive, from)?;
                    }
                }
                let entries = profile_entries(&archive_path(root, &tx.target)?)?;
                let roaming_entries = match &tx.roaming_dir {
                    Some(_) => profile_entries(&roaming_archive_path(root, &tx.target)?)?,
                    None => Vec::new(),
                };
                let local_data_entries = match &tx.local_data_dir {
                    Some(_) => profile_entries(&local_data_archive_path(root, &tx.target)?)?,
                    None => Vec::new(),
                };
                state.pending.as_mut().unwrap().phase = "restore".into();
                state.pending.as_mut().unwrap().entries = entries;
                state.pending.as_mut().unwrap().roaming_entries = roaming_entries;
                state.pending.as_mut().unwrap().local_data_entries = local_data_entries;
                save_claude_desktop_profile_state(root, state)?;
            }
            "restore" => {
                resume_profile_moves(&archive_path(root, &tx.target)?, &tx.live_dir, &tx.entries)?;
                if let Some(roaming_dir) = &tx.roaming_dir {
                    resume_profile_moves(
                        &roaming_archive_path(root, &tx.target)?,
                        roaming_dir,
                        &tx.roaming_entries,
                    )?;
                }
                if let Some(local_data_dir) = &tx.local_data_dir {
                    resume_profile_moves(
                        &local_data_archive_path(root, &tx.target)?,
                        local_data_dir,
                        &tx.local_data_entries,
                    )?;
                }
                state.pending.as_mut().unwrap().phase = "commit".into();
                state.pending.as_mut().unwrap().entries.clear();
                state.pending.as_mut().unwrap().roaming_entries.clear();
                state.pending.as_mut().unwrap().local_data_entries.clear();
                save_claude_desktop_profile_state(root, state)?;
            }
            "commit" => {
                safe_create_dir_all_no_reparse(&tx.live_dir)?;
                write_owner_marker(&tx.live_dir, &tx.target)?;
                if let Some(roaming_dir) = &tx.roaming_dir {
                    safe_create_dir_all_no_reparse(roaming_dir)?;
                    write_owner_marker(roaming_dir, &tx.target)?;
                }
                if let Some(local_data_dir) = &tx.local_data_dir {
                    safe_create_dir_all_no_reparse(local_data_dir)?;
                    write_owner_marker(local_data_dir, &tx.target)?;
                }
                state.active_vault_id = Some(tx.target.clone());
                state.live_dir = Some(tx.live_dir.clone());
                if tx.local_data_dir.is_some() {
                    state.local_data_dir = tx.local_data_dir.clone();
                }
                for id in tx.previous.iter().chain(std::iter::once(&tx.target)) {
                    if !state.registered_vaults.contains(id) {
                        state.registered_vaults.push(id.clone());
                    }
                }
                state.updated_at = now;
                state.launch_error =
                    Some("资料已就位，尚未确认 Claude 启动；请重试打开此账号".into());
                state.pending = None;
                save_claude_desktop_profile_state(root, state)?;
                return Ok(ClaudeProfileSwapReport {
                    previous_vault_id: tx.previous,
                    active_vault_id: tx.target,
                    restored_existing_profile: tx.restored,
                    adopted_existing_login: tx.adopted,
                    live_dir: tx.live_dir,
                });
            }
            _ => return Err("未知 Claude 资料切换阶段".into()),
        }
    }
}

pub fn record_claude_desktop_launch(
    root: &Path,
    id: &str,
    error: Option<&str>,
) -> Result<(), String> {
    let mut state = checked_claude_desktop_profile_state(root)?;
    if state.pending.is_some() || state.active_vault_id.as_deref() != Some(id) {
        return Err("Claude 资料归属已变化，不能确认启动成功".into());
    }
    state.launch_error = error.map(str::to_owned);
    save_claude_desktop_profile_state(root, &state)
}

/// Locates the live Windows Claude Desktop profile directory that official `Claude.exe` actually
/// reads (`%LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming\Claude` for MSIX installs, or
/// `%APPDATA%\Claude` for classic Squirrel/Electron installs).
pub fn resolve_claude_desktop_live_dir(
    user_home: &Path,
    exe_path: Option<&Path>,
) -> Option<PathBuf> {
    let classic_dir = user_home.join("AppData").join("Roaming").join("Claude");
    let packages_dir = user_home.join("AppData").join("Local").join("Packages");
    let mut msix_candidates: Vec<PathBuf> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&packages_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.to_ascii_lowercase().starts_with("claude_") && entry.path().is_dir() {
                msix_candidates.push(
                    entry
                        .path()
                        .join("LocalCache")
                        .join("Roaming")
                        .join("Claude"),
                );
            }
        }
    }
    msix_candidates.sort();

    if let Some(exe) = exe_path {
        if detect_msix_install_path(exe) {
            // The executable's package identity selects its profile; sorting all installed
            // families can silently restore the wrong account when stable/beta coexist.
            let raw = exe.to_string_lossy();
            if let Some(package) = raw
                .split(['/', '\\'])
                .find(|s| s.to_ascii_lowercase().starts_with("claude_") && s.contains("__"))
            {
                let publisher = package.rsplit("__").next()?;
                if publisher.is_empty() || !publisher.chars().all(|c| c.is_ascii_alphanumeric()) {
                    return None;
                }
                return Some(
                    packages_dir
                        .join(format!("Claude_{publisher}"))
                        .join("LocalCache")
                        .join("Roaming")
                        .join("Claude"),
                );
            }
            return (msix_candidates.len() == 1).then(|| msix_candidates[0].clone());
        }
        return Some(classic_dir);
    }

    let existing: Vec<_> = msix_candidates.iter().filter(|p| p.is_dir()).collect();
    if existing.len() > 1 || (!existing.is_empty() && classic_dir.is_dir()) {
        return None;
    }
    if let Some(dir) = existing.first() {
        return Some((*dir).clone());
    }
    if classic_dir.is_dir() {
        return Some(classic_dir);
    }
    if msix_candidates.len() > 1 {
        return None;
    }
    Some(msix_candidates.into_iter().next().unwrap_or(classic_dir))
}

/// Only called after every Claude process has stopped and a fresh bound IP check passed.
/// The journal is committed BEFORE moving data. A retry resumes the SAME target and never
/// overwrites auth files; locked files or crashes leave an explicit recoverable blocked state.
pub fn swap_claude_desktop_profile_in(
    vaults_root: &Path,
    live_dir: &Path,
    target_vault_id: &str,
    now_secs: u64,
) -> Result<ClaudeProfileSwapReport, String> {
    validate_vault_id(target_vault_id)?;
    safe_create_dir_all_no_reparse(vaults_root)?;
    ensure_no_reparse_points_chain(live_dir)?;
    let roaming_dir = companion_roaming_dir(live_dir);
    if let Some(ref rd) = roaming_dir {
        ensure_no_reparse_points_chain(rd)?;
    }
    let local_data_dir = companion_local_data_dir(live_dir);
    if let Some(ref ld) = local_data_dir {
        ensure_no_reparse_points_chain(ld)?;
    }
    let mut state = checked_claude_desktop_profile_state(vaults_root)?;
    if let Some(tx) = &state.pending {
        if tx.target != target_vault_id || tx.live_dir != live_dir {
            return Err("上次 Claude 切换未完成，请先重试原目标账号；未启动其他账号".into());
        }
        return resume_profile_transaction(vaults_root, &mut state, now_secs);
    }
    let owner = read_owner_marker(live_dir)?;
    if owner != state.active_vault_id {
        return Err("Claude 资料归属与账号仓记录不一致，已阻止覆盖和启动，请先恢复原资料".into());
    }
    if let Some(ref rd) = roaming_dir {
        if let Some(roaming_owner) = read_owner_marker(rd)? {
            if Some(&roaming_owner) != owner.as_ref() {
                return Err(
                    "Roaming Claude 资料归属与账号仓记录不一致，已阻止覆盖和启动，请先恢复原资料"
                        .into(),
                );
            }
        }
    }
    if let Some(ref ld) = local_data_dir {
        if let Some(local_owner) = read_owner_marker(ld)? {
            if Some(&local_owner) != owner.as_ref() {
                return Err(
                    "Claude-Data 资料归属与账号仓记录不一致，已阻止覆盖和启动，请先恢复原资料"
                        .into(),
                );
            }
        }
    }
    if state.live_dir.as_deref().is_some_and(|p| p != live_dir) {
        return Err("Claude 安装位置或资料目录已改变，不能自动切换到另一套登录资料".into());
    }
    let archive = archive_path(vaults_root, target_vault_id)?;
    let r_archive = roaming_archive_path(vaults_root, target_vault_id)?;
    let l_archive = local_data_archive_path(vaults_root, target_vault_id)?;
    if owner.as_deref() == Some(target_vault_id) {
        if !profile_entries(&archive)?.is_empty()
            || (roaming_dir.is_some() && !profile_entries(&r_archive)?.is_empty())
            || (local_data_dir.is_some() && !profile_entries(&l_archive)?.is_empty())
        {
            return Err("当前账号同时存在封存与运行资料，已阻止覆盖，请先核对资料".into());
        }
        if let Some(ref rd) = roaming_dir {
            if rd.exists() && read_owner_marker(rd)?.is_none() {
                write_owner_marker(rd, target_vault_id)?;
            }
        }
        if let Some(ref ld) = local_data_dir {
            if ld.exists() && read_owner_marker(ld)?.is_none() {
                write_owner_marker(ld, target_vault_id)?;
            }
            state.local_data_dir = Some(ld.clone());
        }
        state.live_dir = Some(live_dir.to_path_buf());
        state.launch_error = Some("资料已就位，正在等待 Claude 启动核验".into());
        save_claude_desktop_profile_state(vaults_root, &state)?;
        return Ok(ClaudeProfileSwapReport {
            previous_vault_id: owner,
            active_vault_id: target_vault_id.into(),
            restored_existing_profile: true,
            adopted_existing_login: false,
            live_dir: live_dir.into(),
        });
    }
    let entries = profile_entries(live_dir)?;
    let target_entries = profile_entries(&archive)?;
    let roaming_entries = match roaming_dir.as_deref() {
        Some(rd) => profile_entries(rd)?,
        None => Vec::new(),
    };
    let target_roaming_entries = match roaming_dir.as_deref() {
        Some(_) => profile_entries(&r_archive)?,
        None => Vec::new(),
    };
    let local_data_entries = match local_data_dir.as_deref() {
        Some(ld) => profile_entries(ld)?,
        None => Vec::new(),
    };
    let target_local_data_entries = match local_data_dir.as_deref() {
        Some(_) => profile_entries(&l_archive)?,
        None => Vec::new(),
    };
    let restored = !target_entries.is_empty()
        || !target_roaming_entries.is_empty()
        || !target_local_data_entries.is_empty();
    if !target_entries.is_empty()
        && read_owner_marker(&archive)?.as_deref() != Some(target_vault_id)
    {
        return Err("封存 Claude 资料归属无法确认，已阻止启动".into());
    }
    if !target_roaming_entries.is_empty()
        && read_owner_marker(&r_archive)?.as_deref() != Some(target_vault_id)
    {
        return Err("封存 Roaming Claude 资料归属无法确认，已阻止启动".into());
    }
    if !target_local_data_entries.is_empty()
        && read_owner_marker(&l_archive)?.as_deref() != Some(target_vault_id)
    {
        return Err("封存 Claude-Data 资料归属无法确认，已阻止启动".into());
    }
    let adopted = owner.is_none()
        && (!entries.is_empty() || !roaming_entries.is_empty() || !local_data_entries.is_empty());
    if adopted && (!state.registered_vaults.is_empty() || restored) {
        return Err("发现未登记的 Claude 登录资料，已保留原文件，不能归入其他账号".into());
    }
    if let Some(id) = &owner {
        if !profile_entries(&archive_path(vaults_root, id)?)?.is_empty()
            || (roaming_dir.is_some()
                && !profile_entries(&roaming_archive_path(vaults_root, id)?)?.is_empty())
            || (local_data_dir.is_some()
                && !profile_entries(&local_data_archive_path(vaults_root, id)?)?.is_empty())
        {
            return Err("原账号封存目录已有资料，已阻止覆盖；可能存在旧版未完成的切换".into());
        }
    }
    let phase = if adopted {
        "commit"
    } else if owner.is_some() {
        "archive"
    } else {
        "restore"
    };
    state.pending = Some(ClaudeProfileTransaction {
        previous: owner,
        target: target_vault_id.into(),
        live_dir: live_dir.into(),
        roaming_dir,
        local_data_dir,
        phase: phase.into(),
        entries: if phase == "archive" {
            entries
        } else {
            target_entries
        },
        roaming_entries: if phase == "archive" {
            roaming_entries
        } else {
            target_roaming_entries
        },
        local_data_entries: if phase == "archive" {
            local_data_entries
        } else {
            target_local_data_entries
        },
        restored: restored || adopted,
        adopted,
    });
    save_claude_desktop_profile_state(vaults_root, &state)?;
    resume_profile_transaction(vaults_root, &mut state, now_secs)
}

/// Builds a unified `DesktopAccountsStatus` projection on Windows so the GUI can clearly display
/// which vault is currently the active Claude Desktop account vs archived vaults.
pub fn build_desktop_accounts_status(
    vaults_root: &Path,
    vaults: &[AccountVault],
) -> cg_protocol::desktop_accounts::DesktopAccountsStatus {
    let state = match checked_claude_desktop_profile_state(vaults_root) {
        Ok(state) => state,
        Err(message) => {
            return cg_protocol::desktop_accounts::DesktopAccountsStatus {
                blocked: true,
                phase: "recovery_required".into(),
                message,
                ..Default::default()
            };
        }
    };
    let accounts = vaults
        .iter()
        .map(|v| {
            let archive_exists = resolve_vault_root_under(vaults_root, &v.id)
                .map(|r| {
                    r.join(CLAUDE_DESKTOP_ARCHIVE_DIR).is_dir()
                        || r.join(CLAUDE_DESKTOP_ROAMING_ARCHIVE_DIR).is_dir()
                        || r.join(CLAUDE_DESKTOP_LOCAL_DATA_ARCHIVE_DIR).is_dir()
                })
                .unwrap_or(false);
            let is_active = state.active_vault_id.as_deref() == Some(v.id.as_str());
            let registered =
                is_active || archive_exists || state.registered_vaults.iter().any(|r| r == &v.id);
            cg_protocol::desktop_accounts::DesktopAccountSummary {
                vault_id: v.id.clone(),
                registered,
                active: is_active,
            }
        })
        .collect();
    let message = match state.active_vault_id.as_deref() {
        Some(active_id) => {
            let name = vaults
                .iter()
                .find(|v| v.id == active_id)
                .map(|v| v.name.as_str())
                .unwrap_or(active_id);
            format!("当前 Claude 桌面资料归属「{name}」")
        }
        None => {
            "首次请把本机当前 Claude 登录登记到对应账号仓，再切换另一个账号仓完成首次登录".into()
        }
    };
    cg_protocol::desktop_accounts::DesktopAccountsStatus {
        active_vault_id: state.active_vault_id,
        pending_vault_id: state.pending.as_ref().map(|tx| tx.target.clone()),
        blocked: state.pending.is_some(),
        phase: if state.pending.is_some() {
            "recovery_required"
        } else if state.launch_error.is_some() {
            "launch_unconfirmed"
        } else {
            "ready"
        }
        .into(),
        message: if state.pending.is_some() {
            "Claude 资料切换尚未完成；完全退出 Claude 后，重试同一目标账号以继续恢复".into()
        } else {
            state.launch_error.unwrap_or(message)
        },
        accounts,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_vault(id: &str, name: &str) -> AccountVault {
        AccountVault {
            id: id.into(),
            name: name.into(),
            accent_hex: "#5B69D0".into(),
            enabled: true,
            pinned_regions: vec!["US".into()],
            pinned_ips: vec![],
            pinned_asn: Some(7922),
            dedicated_proxy_port: None,
            preferred_mihomo_group: None,
            preferred_mihomo_node: None,
            auto_align_mihomo_on_vault_launch: false,
            min_safety_score: 80,
            cooldown_after_ip_change_secs: 900,
            share_ide_extensions: true,
            msix_isolation_mode: MsixIsolationMode::AutoVerifyLock,
        }
    }

    fn temp_test_dir(tag: &str) -> PathBuf {
        let nonce = crypto_win::random_hex(6).unwrap_or_else(|_| "001122".into());
        let dir = std::env::temp_dir().join(format!("cg-vault-test-{tag}-{nonce}"));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn vault_id_and_traversal_validation_rejects_malicious_inputs() {
        let root = temp_test_dir("traversal");
        for bad in [
            "",
            "a",
            "../escape",
            "..\\escape",
            "foo/bar",
            "foo\\bar",
            "WorkUpper",
            "con",
            "nul",
            "com1",
            "lpt9",
            "-leading-dash",
        ] {
            assert!(
                resolve_vault_root_under(&root, bad).is_err(),
                "must reject vault_id `{bad}`"
            );
            let bad_vault = sample_vault(bad, "Bad");
            assert!(ensure_vault_layout_in(&root, &bad_vault).is_err());
            assert!(remove_vault_files_in(&root, bad, false, 1000).is_err());
        }
        assert!(ensure_no_reparse_points_chain(Path::new(r"C:\Temp\..\Windows")).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn ensure_vault_layout_creates_isolated_dirs_and_unique_machine_ids() {
        let root = temp_test_dir("layout");
        let v1 = sample_vault("work-us", "Work US");
        let v2 = sample_vault("personal-jp", "Personal JP");

        let p1 = ensure_vault_layout_in(&root, &v1).expect("create v1 layout");
        let p2 = ensure_vault_layout_in(&root, &v2).expect("create v2 layout");

        for dir in [
            &p1.claude_desktop,
            &p1.chatgpt_desktop,
            &p1.antigravity_ide,
            &p1.antigravity_extensions,
            &p1.claude_code_home,
            &p1.codex_home,
            &p1.codex_sqlite_home,
        ] {
            assert!(dir.is_dir(), "expected dir {}", dir.display());
        }
        assert!(p1.meta_json.is_file());

        let read_storage = |ide_dir: &Path| -> serde_json::Value {
            let p = ide_dir
                .join("User")
                .join("globalStorage")
                .join("storage.json");
            let raw = std::fs::read_to_string(&p).expect("read storage.json");
            serde_json::from_str(&raw).expect("parse storage.json")
        };

        let s1 = read_storage(&p1.antigravity_ide);
        let s2 = read_storage(&p2.antigravity_ide);
        assert_eq!(
            s1["telemetry.machineId"].as_str().unwrap().len(),
            64,
            "machineId must be 64-char hex"
        );
        assert_eq!(s1["telemetry.macMachineId"].as_str().unwrap().len(), 64);
        assert!(s1["telemetry.sqmId"].as_str().unwrap().starts_with('{'));
        assert_ne!(s1["telemetry.machineId"], s2["telemetry.machineId"]);
        assert_ne!(s1["telemetry.macMachineId"], s2["telemetry.macMachineId"]);
        assert_ne!(s1["telemetry.sqmId"], s2["telemetry.sqmId"]);

        // Re-running ensure_vault_layout_in must be idempotent and keep existing IDs stable.
        ensure_vault_layout_in(&root, &v1).expect("re-run layout");
        let s1_again = read_storage(&p1.antigravity_ide);
        assert_eq!(s1["telemetry.machineId"], s1_again["telemetry.machineId"]);
        assert_eq!(s1["telemetry.sqmId"], s1_again["telemetry.sqmId"]);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn plan_vault_launch_handles_cli_ide_dedicated_proxy_and_msix_modes() {
        let root = temp_test_dir("plan");
        let fake_home = root.join("home");
        std::fs::create_dir_all(&fake_home).unwrap();

        let mut v = sample_vault("team-us-01", "Team US");
        v.dedicated_proxy_port = Some(7892);
        v.msix_isolation_mode = MsixIsolationMode::ExclusiveSwapLock;

        // Claude Desktop with dedicated port + ExclusiveSwapLock
        let cd = plan_vault_launch_env_and_args_in(
            &root,
            Some(&fake_home),
            &v,
            VaultAppTarget::ClaudeDesktop,
            "127.0.0.1",
            7890,
            &["--disable-quic".into()],
        )
        .expect("plan claude desktop");
        assert_eq!(cd.effective_proxy_port, 7892);
        assert_eq!(
            cd.env.get("HTTPS_PROXY").map(String::as_str),
            Some("http://127.0.0.1:7892")
        );
        assert!(cd.args.iter().any(|a| a.starts_with("--user-data-dir=")));
        assert!(cd.args.iter().any(|a| a == "--disable-quic"));
        assert!(matches!(
            cd.msix_strategy,
            MsixLaunchStrategy::ExclusiveSwapLock { .. }
        ));

        // Antigravity IDE sharing host extensions dir vs isolated extensions dir
        let ag_shared = plan_vault_launch_env_and_args_in(
            &root,
            Some(&fake_home),
            &v,
            VaultAppTarget::AntigravityIde,
            "127.0.0.1",
            7890,
            &[],
        )
        .expect("plan ag shared");
        assert_eq!(
            ag_shared.extensions_dir,
            Some(fake_home.join(".antigravity").join("extensions"))
        );

        v.share_ide_extensions = false;
        let ag_iso = plan_vault_launch_env_and_args_in(
            &root,
            Some(&fake_home),
            &v,
            VaultAppTarget::AntigravityIde,
            "127.0.0.1",
            7890,
            &[],
        )
        .expect("plan ag iso");
        assert_eq!(
            ag_iso.extensions_dir,
            Some(
                root.join("team-us-01")
                    .join("antigravity_ide")
                    .join("extensions")
            )
        );

        // CLI env isolation matrix
        let cc = plan_vault_launch_env_and_args_in(
            &root,
            Some(&fake_home),
            &v,
            VaultAppTarget::ClaudeCodeCli,
            "127.0.0.1",
            7890,
            &[],
        )
        .expect("plan claude code");
        assert!(cc.env.contains_key("CLAUDE_CONFIG_DIR"));
        assert_eq!(
            cc.env.get("CG_VAULT_ID").map(String::as_str),
            Some("team-us-01")
        );

        let codex = plan_vault_launch_env_and_args_in(
            &root,
            Some(&fake_home),
            &v,
            VaultAppTarget::CodexCli,
            "127.0.0.1",
            7890,
            &[],
        )
        .expect("plan codex");
        assert!(codex.env.contains_key("CODEX_HOME"));
        assert!(codex.env.contains_key("CODEX_SQLITE_HOME"));

        // Reject NUL in extra args
        assert!(plan_vault_launch_env_and_args_in(
            &root,
            Some(&fake_home),
            &v,
            VaultAppTarget::ClaudeCodeCli,
            "127.0.0.1",
            7890,
            &["bad\0arg".into()],
        )
        .is_err());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn msix_exclusive_lock_blocks_second_vault_and_releases_cleanly() {
        let root = temp_test_dir("msix-lock");
        let lock = acquire_msix_exclusive_lock(&root, "claude", "vault-a", 1000)
            .expect("vault-a acquires lock");
        assert!(lock.is_file());

        // Same vault re-acquiring is idempotent.
        acquire_msix_exclusive_lock(&root, "claude", "vault-a", 1005).expect("vault-a re-acquire");

        // Second vault must be hard-blocked.
        assert!(acquire_msix_exclusive_lock(&root, "claude", "vault-b", 1010).is_err());

        // Releasing from wrong vault does not remove vault-a's lock.
        release_msix_exclusive_lock(&root, "claude", "vault-b").expect("ignore wrong owner");
        assert!(lock.is_file());

        // Releasing from vault-a unlocks for vault-b.
        release_msix_exclusive_lock(&root, "claude", "vault-a").expect("release vault-a");
        assert!(!lock.exists());
        acquire_msix_exclusive_lock(&root, "claude", "vault-b", 1020)
            .expect("vault-b now acquires lock");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn shortcuts_and_archive_vs_purge_removal_work_safely() {
        let root = temp_test_dir("shortcuts");
        let desktop = root.join("desktop");
        std::fs::create_dir_all(&desktop).unwrap();

        let v = sample_vault("jp-max", "主力 Max (JP)");
        let cli = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("nova-guard-cli.exe"));
        let created =
            generate_vault_shortcuts_in(&root, &v, &cli, &desktop).expect("generate shortcuts");
        assert!(
            created.len() >= 4,
            "expected ps1, cmd, and desktop shortcuts"
        );

        let ps1 = root
            .join("jp-max")
            .join("shortcuts")
            .join("vault-shell-init.ps1");
        let raw_ps1 = std::fs::read(&ps1).expect("read ps1");
        assert!(
            raw_ps1.starts_with(&[0xEF, 0xBB, 0xBF]),
            "ps1 must have UTF-8 BOM"
        );
        let ps1_text = String::from_utf8_lossy(&raw_ps1[3..]);
        assert!(ps1_text.contains("\r\n"), "ps1 must use CRLF");
        assert!(ps1_text.contains("CLAUDE_CONFIG_DIR"));

        // Soft remove moves to _archived/<id>-<ts> preserving all data!
        let archived = remove_vault_files_in(&root, "jp-max", false, 1_700_000_123)
            .expect("archive vault")
            .expect("archived path");
        assert!(archived.is_dir());
        assert!(archived.join("meta.json").is_file());
        assert!(!root.join("jp-max").exists());

        // Create second vault and hard purge.
        let v2 = sample_vault("temp-purge", "Temp Purge");
        ensure_vault_layout_in(&root, &v2).expect("create v2");
        assert!(root.join("temp-purge").is_dir());
        let purged =
            remove_vault_files_in(&root, "temp-purge", true, 1_700_000_200).expect("purge vault");
        assert!(purged.is_none());
        assert!(!root.join("temp-purge").exists());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn codex_file_store_sanitized_claude_seed_ipv6_proxy_and_stale_lock_expiry() {
        let sandbox = temp_test_dir("seed-ipv6-lock");
        let fake_home = sandbox.join("host_home");
        let root = fake_home
            .join("AppData")
            .join("Local")
            .join("NovaGuard")
            .join("Vaults");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            fake_home.join(".claude.json"),
            r#"{"userID":"host-secret-id","oauthAccount":{"email":"a@b.com"},"mcpServers":{"fs":{"command":"node"}}}"#,
        )
        .unwrap();

        let v = sample_vault("dev-v6", "Dev IPv6");
        let plan = plan_vault_launch_env_and_args_in(
            &root,
            Some(&fake_home),
            &v,
            VaultAppTarget::ClaudeCodeCli,
            "::1",
            7890,
            &[],
        )
        .expect("plan ipv6 vault");
        assert_eq!(
            plan.env.get("HTTPS_PROXY").map(String::as_str),
            Some("http://[::1]:7890")
        );

        let vp = ensure_vault_layout_in(&root, &v).expect("vault paths");
        let codex_toml = std::fs::read_to_string(vp.codex_home.join("config.toml")).unwrap();
        assert!(codex_toml.contains(r#"cli_auth_credentials_store = "file""#));

        let seeded_claude: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(vp.claude_code_home.join(".claude.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(seeded_claude["mcpServers"]["fs"]["command"], "node");
        assert!(seeded_claude.get("userID").is_none());
        assert!(seeded_claude.get("oauthAccount").is_none());

        // Stale MSIX lock auto-expires after 15s when zero live processes are running.
        acquire_msix_exclusive_lock_with_liveness(&root, "claude", "vault-a", 1000, |_| false)
            .expect("vault-a lock");
        assert!(
            acquire_msix_exclusive_lock_with_liveness(&root, "claude", "vault-b", 1010, |_| false)
                .is_err(),
            "within 15s grace must still block"
        );
        assert!(
            acquire_msix_exclusive_lock_with_liveness(&root, "claude", "vault-b", 1020, |_| true)
                .is_err(),
            "live process must still block even past 15s"
        );
        acquire_msix_exclusive_lock_with_liveness(&root, "claude", "vault-b", 1020, |_| false)
            .expect("stale lock >= 15s with no live process must auto-expire");

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn resolve_claude_desktop_live_dir_distinguishes_msix_and_classic() {
        let sandbox = temp_test_dir("claude-live-dir");
        let home = sandbox.join("home");
        let classic = home.join("AppData").join("Roaming").join("Claude");
        let msix_pkg = home
            .join("AppData")
            .join("Local")
            .join("Packages")
            .join("Claude_pzs8sxrjxfjjc");
        let msix_live = msix_pkg.join("LocalCache").join("Roaming").join("Claude");
        std::fs::create_dir_all(&classic).unwrap();
        std::fs::create_dir_all(&msix_pkg).unwrap();

        let msix_exe = PathBuf::from(r"C:\Program Files\WindowsApps\Claude_1.0\app\Claude.exe");
        let squirrel_exe =
            PathBuf::from(r"C:\Users\Alice\AppData\Local\AnthropicClaude\app-1.0\Claude.exe");

        // Explicit MSIX exe picks MSIX LocalCache path even before first launch creates it.
        assert_eq!(
            resolve_claude_desktop_live_dir(&home, Some(&msix_exe)),
            Some(msix_live.clone())
        );
        // Explicit Squirrel exe picks classic %APPDATA%\Claude.
        assert_eq!(
            resolve_claude_desktop_live_dir(&home, Some(&squirrel_exe)),
            Some(classic.clone())
        );
        // With exe=None and no existing MSIX profile dir yet, prefers existing classic dir.
        assert_eq!(
            resolve_claude_desktop_live_dir(&home, None),
            Some(classic.clone())
        );
        // With both profiles present an unknown executable must not guess the login directory.
        std::fs::create_dir_all(&msix_live).unwrap();
        assert_eq!(resolve_claude_desktop_live_dir(&home, None), None);
        // Explicit Squirrel exe still picks classic.
        assert_eq!(
            resolve_claude_desktop_live_dir(&home, Some(&squirrel_exe)),
            Some(classic)
        );

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn desktop_profile_crash_resume_preserves_both_logins_at_each_move() {
        for phase in ["archive", "restore", "commit"] {
            let base = temp_test_dir(&format!("desktop-resume-{phase}"));
            let root = base.join("Vaults");
            let live = base.join("Claude");
            std::fs::create_dir_all(&live).unwrap();
            std::fs::write(live.join("Cookies"), "account-A").unwrap();
            std::fs::write(live.join("config.json"), "settings-A").unwrap();
            swap_claude_desktop_profile_in(&root, &live, "account-a", 1).unwrap();
            swap_claude_desktop_profile_in(&root, &live, "account-b", 2).unwrap();
            std::fs::write(live.join("Cookies"), "account-B").unwrap();
            std::fs::write(live.join("config.json"), "settings-B").unwrap();
            let a = archive_path(&root, "account-a").unwrap();
            let b = archive_path(&root, "account-b").unwrap();
            let mut state = checked_claude_desktop_profile_state(&root).unwrap();
            let entries = profile_entries(&live).unwrap();
            state.pending = Some(ClaudeProfileTransaction {
                previous: Some("account-b".into()),
                target: "account-a".into(),
                live_dir: live.clone(),
                roaming_dir: None,
                local_data_dir: None,
                phase: "archive".into(),
                entries: entries.clone(),
                roaming_entries: Vec::new(),
                local_data_entries: Vec::new(),
                restored: true,
                adopted: false,
            });
            save_claude_desktop_profile_state(&root, &state).unwrap();
            if phase == "archive" {
                safe_create_dir_all_no_reparse(&b).unwrap();
                std::fs::rename(live.join(&entries[0]), b.join(&entries[0])).unwrap();
            } else {
                resume_profile_moves(&live, &b, &entries).unwrap();
                let entries = profile_entries(&a).unwrap();
                state.pending.as_mut().unwrap().phase = "restore".into();
                state.pending.as_mut().unwrap().entries = entries.clone();
                save_claude_desktop_profile_state(&root, &state).unwrap();
                if phase == "restore" {
                    std::fs::rename(a.join(&entries[0]), live.join(&entries[0])).unwrap();
                } else {
                    resume_profile_moves(&a, &live, &entries).unwrap();
                    state.pending.as_mut().unwrap().phase = "commit".into();
                    state.pending.as_mut().unwrap().entries.clear();
                    save_claude_desktop_profile_state(&root, &state).unwrap();
                    write_owner_marker(&live, "account-a").unwrap();
                }
            }
            assert!(build_desktop_accounts_status(&root, &[]).blocked);
            assert!(swap_claude_desktop_profile_in(&root, &live, "account-c", 3).is_err());
            swap_claude_desktop_profile_in(&root, &live, "account-a", 4).unwrap();
            assert_eq!(
                std::fs::read_to_string(live.join("Cookies")).unwrap(),
                "account-A"
            );
            assert_eq!(
                std::fs::read_to_string(live.join("config.json")).unwrap(),
                "settings-A"
            );
            assert_eq!(
                std::fs::read_to_string(b.join("Cookies")).unwrap(),
                "account-B"
            );
            assert_eq!(
                std::fs::read_to_string(b.join("config.json")).unwrap(),
                "settings-B"
            );
            assert!(!build_desktop_accounts_status(&root, &[]).blocked);
            assert_eq!(
                build_desktop_accounts_status(&root, &[]).phase,
                "launch_unconfirmed"
            );
        }
    }

    #[test]
    fn desktop_profile_conflict_and_corruption_never_overwrite_login() {
        let base = temp_test_dir("desktop-corrupt");
        let root = base.join("Vaults");
        let live = base.join("Claude");
        std::fs::create_dir_all(&live).unwrap();
        std::fs::write(live.join("Cookies"), "original").unwrap();
        swap_claude_desktop_profile_in(&root, &live, "account-a", 1).unwrap();
        write_owner_marker(&live, "account-b").unwrap();
        assert!(swap_claude_desktop_profile_in(&root, &live, "account-b", 2).is_err());
        std::fs::write(root.join(CLAUDE_DESKTOP_STATE_FILE), "invalid-json").unwrap();
        assert!(build_desktop_accounts_status(&root, &[]).blocked);
        assert!(swap_claude_desktop_profile_in(&root, &live, "account-c", 3).is_err());
        assert_eq!(
            std::fs::read_to_string(live.join("Cookies")).unwrap(),
            "original"
        );
    }

    #[test]
    fn desktop_profile_native_move_never_replaces_an_existing_destination() {
        let base = temp_test_dir("desktop-exclusive-rename");
        let src = base.join("source");
        let dst = base.join("destination");
        std::fs::write(&src, "account-A").unwrap();
        std::fs::write(&dst, "account-B").unwrap();
        assert!(rename_profile_entry_no_replace(&src, &dst).is_err());
        assert_eq!(std::fs::read_to_string(&src).unwrap(), "account-A");
        assert_eq!(std::fs::read_to_string(&dst).unwrap(), "account-B");
    }

    #[test]
    fn desktop_profile_partial_move_is_resumable_without_deleting_destination() {
        let base = temp_test_dir("desktop-file-lock");
        let src = base.join("src");
        let dst = base.join("dst");
        std::fs::create_dir_all(&src).unwrap();
        std::fs::create_dir_all(&dst).unwrap();
        std::fs::write(src.join("Cookies"), "cookie-A").unwrap();
        std::fs::write(src.join("config.json"), "config-A").unwrap();
        std::fs::write(dst.join("config.json"), "preserve-conflict").unwrap();
        let names = profile_entries(&src).unwrap();
        assert!(resume_profile_moves(&src, &dst, &names).is_err());
        assert_eq!(
            std::fs::read_to_string(dst.join("Cookies")).unwrap(),
            "cookie-A"
        );
        assert_eq!(
            std::fs::read_to_string(src.join("config.json")).unwrap(),
            "config-A"
        );
        assert_eq!(
            std::fs::read_to_string(dst.join("config.json")).unwrap(),
            "preserve-conflict"
        );
        // Preserve the conflicting synthetic file outside the transaction, then resume.
        std::fs::rename(dst.join("config.json"), base.join("preserved-conflict")).unwrap();
        resume_profile_moves(&src, &dst, &names).unwrap();
        assert!(profile_entries(&src).unwrap().is_empty());
        assert_eq!(
            std::fs::read_to_string(dst.join("config.json")).unwrap(),
            "config-A"
        );
    }

    #[test]
    fn desktop_profile_msix_uses_the_executable_package_family() {
        let base = temp_test_dir("desktop-msix-families");
        for family in ["Claude_first", "Claude_second"] {
            std::fs::create_dir_all(
                base.join("AppData/Local/Packages")
                    .join(family)
                    .join("LocalCache/Roaming/Claude"),
            )
            .unwrap();
        }
        assert!(resolve_claude_desktop_live_dir(&base, None).is_none());
        let exe =
            Path::new(r"C:\Program Files\WindowsApps\Claude_1.0.0.0_x64__second\app\Claude.exe");
        let actual = resolve_claude_desktop_live_dir(&base, Some(exe)).unwrap();
        assert!(actual.ends_with("Claude_second/LocalCache/Roaming/Claude"));
    }

    #[test]
    fn swap_claude_desktop_profile_isolates_two_spaces_round_trip() {
        let sandbox = temp_test_dir("claude-swap-roundtrip");
        let vaults_root = sandbox.join("Vaults");
        let live_dir = sandbox
            .join("Packages")
            .join("Claude_pzs8sxrjxfjjc")
            .join("LocalCache")
            .join("Roaming")
            .join("Claude");
        std::fs::create_dir_all(&live_dir).unwrap();
        // Original pre-existing Account 1 profile before NOVA Guard managed it.
        std::fs::write(live_dir.join("config.json"), r#"{"account":"acct-1"}"#).unwrap();
        std::fs::write(live_dir.join("Cookies"), "cookie-1").unwrap();

        let v1 = sample_vault("space-1", "空间一");
        let v2 = sample_vault("space-2", "空间二");
        ensure_vault_layout_in(&vaults_root, &v1).unwrap();
        ensure_vault_layout_in(&vaults_root, &v2).unwrap();

        // 1. Space 1 adopts the pre-existing original Account 1 login.
        let r1 = swap_claude_desktop_profile_in(&vaults_root, &live_dir, "space-1", 1000)
            .expect("adopt space-1");
        assert!(r1.adopted_existing_login);
        assert!(r1.restored_existing_profile);
        assert_eq!(r1.active_vault_id, "space-1");
        assert_eq!(
            std::fs::read_to_string(live_dir.join("Cookies")).unwrap(),
            "cookie-1"
        );

        // 2. Switch Space 1 -> Space 2 archives Account 1 and opens a clean profile for Account 2.
        let r2 = swap_claude_desktop_profile_in(&vaults_root, &live_dir, "space-2", 1010)
            .expect("switch to space-2");
        assert!(!r2.adopted_existing_login);
        assert!(!r2.restored_existing_profile);
        assert_eq!(r2.previous_vault_id.as_deref(), Some("space-1"));
        assert_eq!(r2.active_vault_id, "space-2");
        assert!(
            !live_dir.join("Cookies").exists(),
            "space-2 must start clean"
        );
        assert_eq!(
            std::fs::read_to_string(
                vaults_root
                    .join("space-1")
                    .join("claude_desktop_profile")
                    .join("Cookies")
            )
            .unwrap(),
            "cookie-1"
        );

        // Simulate user logging into Account 2 in Space 2.
        std::fs::write(live_dir.join("config.json"), r#"{"account":"acct-2"}"#).unwrap();
        std::fs::write(live_dir.join("Cookies"), "cookie-2").unwrap();

        // 3. Switch Space 2 -> Space 1 archives Account 2 and restores Account 1 verbatim.
        let r3 = swap_claude_desktop_profile_in(&vaults_root, &live_dir, "space-1", 1020)
            .expect("switch back to space-1");
        assert!(r3.restored_existing_profile);
        assert_eq!(r3.previous_vault_id.as_deref(), Some("space-2"));
        assert_eq!(
            std::fs::read_to_string(live_dir.join("Cookies")).unwrap(),
            "cookie-1"
        );
        assert_eq!(
            std::fs::read_to_string(
                vaults_root
                    .join("space-2")
                    .join("claude_desktop_profile")
                    .join("Cookies")
            )
            .unwrap(),
            "cookie-2"
        );

        // 4. Switch Space 1 -> Space 2 restores Account 2 verbatim.
        let r4 = swap_claude_desktop_profile_in(&vaults_root, &live_dir, "space-2", 1030)
            .expect("switch back to space-2");
        assert!(r4.restored_existing_profile);
        assert_eq!(
            std::fs::read_to_string(live_dir.join("Cookies")).unwrap(),
            "cookie-2"
        );

        // 5. Re-launching already active Space 2 keeps Account 2 intact.
        let r5 = swap_claude_desktop_profile_in(&vaults_root, &live_dir, "space-2", 1040)
            .expect("reopen space-2");
        assert!(r5.restored_existing_profile);
        assert_eq!(r5.previous_vault_id.as_deref(), Some("space-2"));
        assert_eq!(
            std::fs::read_to_string(live_dir.join("Cookies")).unwrap(),
            "cookie-2"
        );

        // 6. Status projection reports space-2 active and both vaults registered.
        let status = build_desktop_accounts_status(&vaults_root, &[v1, v2]);
        assert_eq!(status.active_vault_id.as_deref(), Some("space-2"));
        assert_eq!(status.accounts.len(), 2);
        assert!(status.accounts[0].registered && !status.accounts[0].active);
        assert!(status.accounts[1].registered && status.accounts[1].active);

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn windows_msix_dual_dir_swap_prevents_roaming_vfs_fallback_leak() {
        let sandbox = std::env::temp_dir().join(format!(
            "cg_vault_msix_dual_dir_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let home = sandbox.join("Users").join("Alice");
        let msix_live = home
            .join("AppData")
            .join("Local")
            .join("Packages")
            .join("Claude_pzs8sxrjxfjjc")
            .join("LocalCache")
            .join("Roaming")
            .join("Claude");
        let roaming_live = home.join("AppData").join("Roaming").join("Claude");
        let vaults_root = sandbox.join("Vaults");

        std::fs::create_dir_all(&msix_live).unwrap();
        std::fs::create_dir_all(&roaming_live).unwrap();
        // Account 1 exists in BOTH MSIX LocalCache and host %APPDATA%\Claude (VFS fallback source!)
        std::fs::write(msix_live.join("Cookies"), "msix-cookie-1").unwrap();
        std::fs::write(roaming_live.join("Cookies"), "roaming-cookie-1").unwrap();

        // 1. Adopt Account 1 into space-1
        let r1 = swap_claude_desktop_profile_in(&vaults_root, &msix_live, "space-1", 2000)
            .expect("adopt space-1");
        assert!(r1.adopted_existing_login);
        assert_eq!(
            std::fs::read_to_string(roaming_live.join("Cookies")).unwrap(),
            "roaming-cookie-1"
        );

        // 2. Switch to fresh space-2: BOTH LocalCache AND %APPDATA%\Claude must be cleared!
        let r2 = swap_claude_desktop_profile_in(&vaults_root, &msix_live, "space-2", 2010)
            .expect("switch to space-2");
        assert!(!r2.restored_existing_profile);
        assert!(!msix_live.join("Cookies").exists());
        assert!(
            !roaming_live.join("Cookies").exists(),
            "host %APPDATA%\\Claude must be archived so MSIX VFS cannot fall back to Account 1"
        );

        // Account 2 logs in (writes to both/either)
        std::fs::write(msix_live.join("Cookies"), "msix-cookie-2").unwrap();
        std::fs::write(roaming_live.join("Cookies"), "roaming-cookie-2").unwrap();

        // 3. Switch back to space-1: restores Account 1 in BOTH dirs
        let r3 = swap_claude_desktop_profile_in(&vaults_root, &msix_live, "space-1", 2020)
            .expect("switch back to space-1");
        assert!(r3.restored_existing_profile);
        assert_eq!(
            std::fs::read_to_string(msix_live.join("Cookies")).unwrap(),
            "msix-cookie-1"
        );
        assert_eq!(
            std::fs::read_to_string(roaming_live.join("Cookies")).unwrap(),
            "roaming-cookie-1"
        );

        // 4. Switch back to space-2: restores Account 2 in BOTH dirs
        let r4 = swap_claude_desktop_profile_in(&vaults_root, &msix_live, "space-2", 2030)
            .expect("switch back to space-2");
        assert!(r4.restored_existing_profile);
        assert_eq!(
            std::fs::read_to_string(msix_live.join("Cookies")).unwrap(),
            "msix-cookie-2"
        );
        assert_eq!(
            std::fs::read_to_string(roaming_live.join("Cookies")).unwrap(),
            "roaming-cookie-2"
        );

        let _ = std::fs::remove_dir_all(&sandbox);
    }

    #[test]
    fn windows_2026_claude_data_migration_swap_isolates_two_accounts_and_preserves_marker() {
        let sandbox = std::env::temp_dir().join(format!(
            "cg_vault_2026_claude_data_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let home = sandbox.join("Users").join("Administrator");
        let msix_live = home
            .join("AppData")
            .join("Local")
            .join("Packages")
            .join("Claude_pzs8sxrjxfjjc")
            .join("LocalCache")
            .join("Roaming")
            .join("Claude");
        let roaming_live = home.join("AppData").join("Roaming").join("Claude");
        let claude_data_live = home
            .join("AppData")
            .join("Local")
            .join("Claude-Data")
            .join("claude_pzs8sxrjxfjjc");
        let vaults_root = sandbox.join("Vaults");

        std::fs::create_dir_all(&msix_live).unwrap();
        std::fs::create_dir_all(&roaming_live).unwrap();
        std::fs::create_dir_all(claude_data_live.join("Network")).unwrap();
        std::fs::create_dir_all(claude_data_live.join("vm_bundles")).unwrap();
        // Exact 2026 Windows Claude Desktop layout:
        // - LocalCache\Roaming\Claude only holds `.user-data-left.claude_pzs8sxrjxfjjc`
        // - Actual auth lives in AppData\Local\Claude-Data\claude_pzs8sxrjxfjjc
        std::fs::write(msix_live.join(".user-data-left.claude_pzs8sxrjxfjjc"), "{}").unwrap();
        std::fs::write(
            claude_data_live.join("Network").join("Cookies"),
            "acct-1-cookie",
        )
        .unwrap();
        std::fs::write(claude_data_live.join("Local State"), "acct-1-state").unwrap();
        std::fs::write(claude_data_live.join("config.json"), "acct-1-cfg").unwrap();
        std::fs::write(
            claude_data_live.join("vm_bundles").join("rootfs.vhdx"),
            "shared-vm",
        )
        .unwrap();

        // 1. Adopt existing 2026 Claude-Data login into space-1
        let r1 = swap_claude_desktop_profile_in(&vaults_root, &msix_live, "space-1", 3000)
            .expect("adopt space-1");
        assert!(r1.adopted_existing_login);
        assert!(msix_live
            .join(".user-data-left.claude_pzs8sxrjxfjjc")
            .exists());

        // 2. Switch to fresh space-2: Claude-Data must be emptied for a brand-new login,
        // while `.user-data-left.*` and `vm_bundles` stay intact!
        let r2 = swap_claude_desktop_profile_in(&vaults_root, &msix_live, "space-2", 3010)
            .expect("switch to space-2");
        assert!(!r2.restored_existing_profile);
        assert!(
            !claude_data_live.join("Network").join("Cookies").exists(),
            "space-2 must start completely clean with no Account 1 cookies"
        );
        assert!(!claude_data_live.join("Local State").exists());
        assert!(!claude_data_live.join("config.json").exists());
        assert!(msix_live
            .join(".user-data-left.claude_pzs8sxrjxfjjc")
            .exists());
        assert!(claude_data_live
            .join("vm_bundles")
            .join("rootfs.vhdx")
            .exists());

        // Account 2 logs into Claude-Data
        std::fs::create_dir_all(claude_data_live.join("Network")).unwrap();
        std::fs::write(
            claude_data_live.join("Network").join("Cookies"),
            "acct-2-cookie",
        )
        .unwrap();
        std::fs::write(claude_data_live.join("Local State"), "acct-2-state").unwrap();

        // 3. Switch back to space-1: Account 1 cookies/state restored verbatim!
        let r3 = swap_claude_desktop_profile_in(&vaults_root, &msix_live, "space-1", 3020)
            .expect("switch back to space-1");
        assert!(r3.restored_existing_profile);
        assert_eq!(
            std::fs::read_to_string(claude_data_live.join("Network").join("Cookies")).unwrap(),
            "acct-1-cookie"
        );
        assert_eq!(
            std::fs::read_to_string(claude_data_live.join("Local State")).unwrap(),
            "acct-1-state"
        );

        // 4. Switch back to space-2: Account 2 cookies/state restored verbatim!
        let r4 = swap_claude_desktop_profile_in(&vaults_root, &msix_live, "space-2", 3030)
            .expect("switch back to space-2");
        assert!(r4.restored_existing_profile);
        assert_eq!(
            std::fs::read_to_string(claude_data_live.join("Network").join("Cookies")).unwrap(),
            "acct-2-cookie"
        );

        let _ = std::fs::remove_dir_all(&sandbox);
    }
}
