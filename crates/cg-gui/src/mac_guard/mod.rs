pub mod filter;
pub(crate) mod menu;
mod store;
pub(crate) mod system;
pub mod system_component;
pub mod terminal;
pub(crate) mod transport;
#[cfg(feature = "local-codex-usage")]
pub(crate) mod usage;
use std::{
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
};
use store::Store;
pub(crate) use system::install_menu;
type Result<T> = std::result::Result<T, String>;
pub(crate) fn workspace_directory(id: &str) -> Result<PathBuf> {
    if !cg_protocol::is_valid_vault_id(id) {
        return Err("工作区编号无效".into());
    }
    let root = Store::standard()?.0;
    let workspaces = root.join("Workspaces");
    let workspace = workspaces.join(id);
    for dir in [&root, &workspaces, &workspace] {
        private_dir(dir)?;
    }
    Ok(workspace)
}
pub(crate) fn create_workspace_shortcut(id: &str) -> Result<()> {
    write_workspace_alias(&workspace_directory(id)?, None)
}

fn write_workspace_alias(source: &Path, directory: Option<&Path>) -> Result<()> {
    use std::{
        ffi::{CString, c_char},
        os::unix::ffi::OsStrExt,
    };
    unsafe extern "C" {
        fn nova_workspace_alias(source: *const c_char, directory: *const c_char) -> i32;
    }
    let path = |p: &Path| CString::new(p.as_os_str().as_bytes()).map_err(|_| "目录无效".to_owned());
    let source = path(source)?;
    let directory = directory.map(path).transpose()?;
    match unsafe {
        nova_workspace_alias(
            source.as_ptr(),
            directory.as_ref().map_or(std::ptr::null(), |p| p.as_ptr()),
        )
    } {
        0 => Ok(()),
        1 => Err("桌面上已有同名文件，请先改名后重试。".into()),
        _ => Err("无法创建 Finder 替身，请检查桌面访问权限与可用空间。".into()),
    }
}
pub(crate) fn backup_directory() -> Result<PathBuf> {
    let store = Store::standard()?.0;
    let data = store.join("Engine");
    let backups = data.join("CleanRoomBackups");
    for dir in [&store, &data, &backups] {
        private_dir(dir)?;
    }
    Ok(backups)
}

/// LaunchServices must only receive a local path. Directory packages are revealed
/// in Finder as objects, never launched as though the user had opened an app.
fn finder_args(raw: &str) -> Result<Vec<std::ffi::OsString>> {
    let path = Path::new(raw);
    if !path.is_absolute() || raw.chars().any(char::is_control) {
        return Err("Finder 需要有效的本机绝对路径".into());
    }
    let meta =
        std::fs::symlink_metadata(path).map_err(|_| "Finder 找不到这个文件或目录".to_string())?;
    let directory = meta.is_dir() && !system::file_is_package(raw);
    let mut args = if directory {
        vec!["-a".into(), "Finder".into()]
    } else {
        vec!["-R".into()]
    };
    args.push(path.as_os_str().to_owned());
    Ok(args)
}
pub(crate) fn show_in_finder(raw: &str) -> Result<()> {
    let result = Command::new("/usr/bin/open")
        .args(finder_args(raw)?)
        .status()
        .map_err(|e| format!("无法打开 Finder：{e}"))?;
    result
        .success()
        .then_some(())
        .ok_or_else(|| "Finder 未能定位该项目".into())
}

/// Parent of every 账号仓 folder (`…/NOVA Guard/Workspaces`). Does not create it.
pub(crate) fn workspaces_root() -> Result<std::path::PathBuf> {
    Ok(Store::standard()?.0.join("Workspaces"))
}

/// The daemon's own check of a 账号仓's pinned IP / region / ASN for Codex.
pub(crate) fn codex_account_gate(id: &str) -> Result<()> {
    transport::vault_gate(id, "codex", "codex").map(|_| ())
}

fn private_dir(path: &Path) -> Result<()> {
    cg_protocol::local_socket::private_directory(path).map_err(|e| e.to_string())
}
fn codex_bin() -> Option<PathBuf> {
    [
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
        "/opt/homebrew/bin/codex",
        "/usr/local/bin/codex",
    ]
    .iter()
    .map(PathBuf::from)
    .find(|p| p.is_file())
}
fn codex_command(workspace: &Path) -> Result<Command> {
    let data = workspace.join("Codex");
    private_dir(&data)?;
    let mut c = Command::new(codex_bin().ok_or("未找到本机 Codex CLI。")?);
    c.current_dir(workspace)
        .env("CODEX_HOME", &data)
        .env("CODEX_SQLITE_HOME", &data)
        .env_remove("OPENAI_API_KEY")
        .env_remove("CODEX_API_KEY")
        .args(["-c", r#"cli_auth_credentials_store="file""#]);
    Ok(c)
}
/// Used by Terminal.app and by local acceptance, before starting the graphical event loop.
pub fn cli(args: &[String]) -> Option<Result<String>> {
    match args.first().map(String::as_str) {
        Some("--mac-notification-status") if args.len() == 1 => Some(
            system::notification_access(false)
                .map(str::to_owned)
                .map_err(str::to_owned),
        ),
        Some("--mac-check") if args.len() == 1 => {
            Some(transport::current_gate("codex").map(|()| "守护服务允许启动".into()))
        }
        Some("--mac-codex") if args.len() == 2 => Some((|| {
            let id = &args[1];
            if !cg_protocol::is_valid_vault_id(id) {
                return Err("工作区编号无效".into());
            }
            let snapshot = transport::vault_gate(id, "codex", "codex")?;
            if !snapshot
                .config
                .vaults
                .iter()
                .any(|v| v.enabled && &v.id == id)
            {
                return Err("账号仓不可用".into());
            }
            let store = Store::standard()?;
            let base = store.0.join("Workspaces");
            private_dir(&base)?;
            let workspace = base.join(id);
            private_dir(&workspace)?;
            let mut cmd = codex_command(&workspace)?;
            Err(format!("Codex 启动失败：{}", cmd.exec()))
        })()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn workspace_alias_resolves_on_reuse_and_preserves_collisions() {
        let root = std::env::temp_dir().join(format!("nova-alias-test-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let workspace = root.join("分镜 1");
        std::fs::create_dir(&workspace).unwrap();
        let desktop = root.join("Desktop");
        std::fs::create_dir(&desktop).unwrap();
        write_workspace_alias(&workspace, Some(&desktop)).unwrap();
        write_workspace_alias(&workspace, Some(&desktop)).unwrap();
        let alias = desktop.join("NOVA - 分镜 1");
        assert!(alias.is_file());
        std::fs::rename(&alias, desktop.join("existing alias")).unwrap();
        std::fs::write(&alias, "existing notes").unwrap();
        assert!(write_workspace_alias(&workspace, Some(&desktop)).is_err());
        assert_eq!(std::fs::read_to_string(alias).unwrap(), "existing notes");
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn finder_reveals_files_and_packages_and_rejects_urls() {
        let exe = std::env::current_exe().unwrap();
        assert_eq!(finder_args(exe.to_str().unwrap()).unwrap()[0], "-R");
        assert_eq!(finder_args("/Applications").unwrap()[0], "-a");
        assert!(finder_args("https://example.invalid").is_err());
        assert!(finder_args(r"C:\ProgramData\NovaGuard").is_err());
        assert!(finder_args("/not/a/real/nova/path").is_err());
    }
}
