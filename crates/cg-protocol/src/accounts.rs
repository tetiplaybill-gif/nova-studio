//! Multi-account ("账号仓") layout shared by the GUI, the macOS terminal gate and the Windows
//! CLI gate: where each account keeps its own logins, and the environment that points a CLI at
//! them. Each binary resolves the platform root itself (macOS preview builds use their own).

use crate::config::Config;
use crate::v5::AccountVault;
use std::path::{Path, PathBuf};

/// One account's private login folders.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountHomes {
    pub codex: PathBuf,
    pub codex_sqlite: PathBuf,
    pub claude_code: PathBuf,
    pub claude_desktop: PathBuf,
    pub antigravity: PathBuf,
}

/// Folder names under a vault root. They match what each platform's launcher already
/// creates, so existing logins inside 账号仓 keep working.
pub fn homes_in(vault_root: &Path, macos: bool) -> AccountHomes {
    if macos {
        AccountHomes {
            codex: vault_root.join("Codex"),
            codex_sqlite: vault_root.join("Codex"),
            claude_code: vault_root.join("Claude Code"),
            claude_desktop: vault_root.join("Claude Desktop"),
            antigravity: vault_root.join("Antigravity"),
        }
    } else {
        AccountHomes {
            codex: vault_root.join("codex_home"),
            codex_sqlite: vault_root.join("codex_home").join("sqlite"),
            claude_code: vault_root.join("claude_code_home"),
            claude_desktop: vault_root.join("claude_desktop"),
            antigravity: vault_root.join("antigravity_ide"),
        }
    }
}

/// Reject before stopping any process. A region alone is not a bound account IP.
pub fn validate_claude_switch(
    vault: &AccountVault,
    app: crate::VaultAppTarget,
    confirmed: bool,
) -> Result<(), &'static str> {
    if !matches!(
        app,
        crate::VaultAppTarget::ClaudeDesktop | crate::VaultAppTarget::ClaudeCodeCli
    ) {
        return Err("此入口只能切换 Claude 桌面版或 Claude Code");
    }
    if !confirmed {
        return Err("请先保存任务，并确认关闭所选 Claude 客户端后切换账号");
    }
    if !crate::is_valid_vault_id(&vault.id) || !vault.enabled {
        return Err("账号仓不存在或已停用");
    }
    crate::desktop_accounts::exact_ips(&vault.pinned_ips)?;
    Ok(())
}

/// A retained Desktop account cannot silently share another account's bound public exit.
pub fn validate_desktop_account_binding(
    vault: &AccountVault,
    vaults: &[AccountVault],
    desktop: &crate::desktop_accounts::DesktopAccountsStatus,
) -> Result<(), &'static str> {
    if desktop.blocked && desktop.pending_vault_id.as_deref() != Some(&vault.id) {
        return Err("Claude 资料需要恢复，请先处理原切换目标，未关闭当前客户端");
    }
    let requested = crate::desktop_accounts::exact_ips(&vault.pinned_ips)?;
    for account in desktop
        .accounts
        .iter()
        .filter(|a| a.registered && a.vault_id != vault.id)
    {
        if let Some(other) = vaults.iter().find(|v| v.id == account.vault_id) {
            let bound = crate::desktop_accounts::exact_ips(&other.pinned_ips)?;
            if requested.iter().any(|ip| bound.contains(ip)) {
                return Err("该公网 IP 已绑定另一个 Claude 桌面账号，请为目标账号设置独立 IP");
            }
        }
    }
    Ok(())
}

/// Windows Desktop uses the official profile directory, not the legacy user-data-dir folder.
/// This token-free binding also detects a switch while a quota read is in flight.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DesktopUsageBinding {
    pub profile_dir: PathBuf,
    pub revision: Vec<u8>,
}

pub fn windows_desktop_usage_binding(
    root: &Path,
    id: &str,
    candidates: &[PathBuf],
) -> Result<DesktopUsageBinding, String> {
    if !crate::is_valid_vault_id(id) {
        return Err("账号仓标识无效".into());
    }
    let raw = std::fs::read(root.join(".claude_desktop_accounts.json"))
        .map_err(|_| "请先在账号仓登记或切换此 Claude 桌面账号".to_string())?;
    if raw.len() > 1024 * 1024 {
        return Err("Claude 账号仓状态不可读取".into());
    }
    let state: serde_json::Value = serde_json::from_slice(&raw)
        .map_err(|_| "Claude 账号仓状态损坏，请先恢复资料".to_string())?;
    if state.get("pending").is_some_and(|v| !v.is_null()) {
        return Err("Claude 正在切换或等待资料恢复，暂不读取额度".into());
    }
    if state.get("activeVaultId").and_then(|v| v.as_str()) != Some(id) {
        return Err("请先切入此 Claude 桌面账号并核验绑定 IP，再读取额度".into());
    }
    let expected_local = state
        .get("localDataDir")
        .and_then(|v| v.as_str())
        .map(PathBuf::from);
    let expected = state
        .get("liveDir")
        .and_then(|v| v.as_str())
        .map(PathBuf::from);
    let has_owner = |dir: &Path| {
        std::fs::read(dir.join(".nova-desktop-owner.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<String>(&b).ok())
            .as_deref()
            == Some(id)
    };
    if let Some(local_dir) = expected_local.as_ref() {
        let local_matches: Vec<_> = candidates
            .iter()
            .filter(|dir| *dir == local_dir && has_owner(dir))
            .collect();
        if local_matches.len() == 1 {
            return Ok(DesktopUsageBinding {
                profile_dir: local_matches[0].clone(),
                revision: raw,
            });
        }
    }
    let matches: Vec<_> = candidates
        .iter()
        .filter(|dir| expected.as_ref().is_none_or(|p| p == *dir) && has_owner(dir))
        .collect();
    if matches.len() != 1 {
        return Err("无法唯一确认此账号的 Claude 登录目录，未读取其他账号".into());
    }
    Ok(DesktopUsageBinding {
        profile_dir: matches[0].clone(),
        revision: raw,
    })
}

/// The enabled default Codex account, if one is set.
pub fn default_codex_vault(cfg: &Config) -> Option<&AccountVault> {
    let id = cfg.default_codex_vault.as_deref()?;
    cfg.vaults.iter().find(|v| v.id == id && v.enabled)
}

/// Environment for running `agent` (`"codex"` or `"claude-code"`) as `vault`'s account.
/// Only the agent's own login folder is set, plus the vault's dedicated proxy port if any.
pub fn cli_env(
    vault: &AccountVault,
    homes: &AccountHomes,
    agent: &str,
    proxy_host: &str,
) -> Vec<(String, String)> {
    let path = |p: &Path| p.to_string_lossy().into_owned();
    let mut env = vec![("CG_VAULT_ID".to_string(), vault.id.clone())];
    match agent {
        "codex" => {
            env.push(("CODEX_HOME".into(), path(&homes.codex)));
            env.push(("CODEX_SQLITE_HOME".into(), path(&homes.codex_sqlite)));
        }
        "claude-code" => env.push(("CLAUDE_CONFIG_DIR".into(), path(&homes.claude_code))),
        _ => {}
    }
    if let Some(port) = vault.dedicated_proxy_port.filter(|p| *p > 0) {
        let host = proxy_host.trim();
        let host = if host.is_empty() {
            "127.0.0.1".to_string()
        } else if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]")
        } else {
            host.to_string()
        };
        let http = format!("http://{host}:{port}");
        for k in ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"] {
            env.push((k.into(), http.clone()));
        }
        env.push(("ALL_PROXY".into(), format!("socks5h://{host}:{port}")));
        env.push(("NO_PROXY".into(), "localhost,127.0.0.1,::1".into()));
    }
    env
}

/// Whether a Codex home holds a ChatGPT login (not just an API key).
pub fn codex_logged_in(home: &Path) -> bool {
    std::fs::read_to_string(home.join("auth.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| {
            v.pointer("/tokens/access_token")
                .and_then(|t| t.as_str())
                .map(|t| !t.is_empty())
        })
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault(id: &str, port: Option<u16>) -> AccountVault {
        let mut v: AccountVault =
            serde_json::from_value(serde_json::json!({"id": id, "name": id})).unwrap();
        v.dedicated_proxy_port = port;
        v
    }

    #[test]
    fn desktop_accounts_cannot_reuse_a_registered_accounts_public_ip() {
        let mut a = vault("account-a", None);
        a.pinned_ips = vec!["1.1.1.1".into()];
        let mut b = vault("account-b", None);
        b.pinned_ips = a.pinned_ips.clone();
        let mut status = crate::desktop_accounts::DesktopAccountsStatus::default();
        status
            .accounts
            .push(crate::desktop_accounts::DesktopAccountSummary {
                vault_id: a.id.clone(),
                registered: true,
                active: true,
            });
        assert!(validate_desktop_account_binding(&b, &[a.clone(), b.clone()], &status).is_err());
        b.pinned_ips = vec!["8.8.8.8".into()];
        assert!(validate_desktop_account_binding(&b, &[a, b.clone()], &status).is_ok());
        status.blocked = true;
        assert!(validate_desktop_account_binding(&b, &[], &status).is_err());
        status.pending_vault_id = Some(b.id.clone());
        assert!(validate_desktop_account_binding(&b, &[], &status).is_ok());
    }

    #[test]
    fn desktop_usage_binding_rejects_other_account_and_pending_switch() {
        let dir = std::env::temp_dir().join(format!(
            "nova-usage-binding-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let live = dir.join("Claude");
        std::fs::create_dir_all(&live).unwrap();
        std::fs::write(live.join(".nova-desktop-owner.json"), r#""account-a""#).unwrap();
        let state = dir.join(".claude_desktop_accounts.json");
        std::fs::write(
            &state,
            serde_json::to_vec(&serde_json::json!({"activeVaultId":"account-a", "liveDir":live}))
                .unwrap(),
        )
        .unwrap();
        let selected =
            windows_desktop_usage_binding(&dir, "account-a", std::slice::from_ref(&live)).unwrap();
        assert_eq!(selected.profile_dir, live);
        assert!(
            windows_desktop_usage_binding(&dir, "account-b", std::slice::from_ref(&live)).is_err()
        );
        std::fs::write(
            &state,
            br#"{"activeVaultId":"account-a","pending":{"target":"account-b"}}"#,
        )
        .unwrap();
        assert!(
            windows_desktop_usage_binding(&dir, "account-a", std::slice::from_ref(&live)).is_err()
        );
        std::fs::write(&state, "corrupt").unwrap();
        assert!(windows_desktop_usage_binding(&dir, "account-a", &[live]).is_err());
    }

    #[test]
    fn layout_matches_existing_launchers() {
        let mac = homes_in(Path::new("/w/acc"), true);
        assert_eq!(mac.codex, Path::new("/w/acc/Codex"));
        assert_eq!(mac.claude_code, Path::new("/w/acc/Claude Code"));
        let win = homes_in(Path::new("/v/acc"), false);
        assert_eq!(win.codex, Path::new("/v/acc/codex_home"));
        assert_eq!(win.codex_sqlite, Path::new("/v/acc/codex_home/sqlite"));
        assert_eq!(win.claude_code, Path::new("/v/acc/claude_code_home"));
        assert_eq!(mac.claude_desktop, Path::new("/w/acc/Claude Desktop"));
        assert_eq!(win.claude_desktop, Path::new("/v/acc/claude_desktop"));
    }

    #[test]
    fn claude_switch_requires_consent_bound_ip_and_claude_target() {
        use crate::VaultAppTarget::*;
        let mut v = vault("work", None);
        assert!(validate_claude_switch(&v, ClaudeDesktop, true).is_err());
        v.pinned_ips = vec!["1.1.1.10".into()];
        assert!(validate_claude_switch(&v, ClaudeDesktop, false).is_err());
        for app in [ChatgptDesktop, AntigravityIde, CodexCli] {
            assert!(validate_claude_switch(&v, app, true).is_err());
        }
        for app in [ClaudeDesktop, ClaudeCodeCli] {
            assert!(validate_claude_switch(&v, app, true).is_ok());
        }
        v.enabled = false;
        assert!(validate_claude_switch(&v, ClaudeCodeCli, true).is_err());
        let req: crate::PipeRequest = serde_json::from_str(
            r#"{"op":"switch_claude_account","vault_id":"work","app":"claude_desktop"}"#,
        )
        .unwrap();
        assert!(matches!(
            req,
            crate::PipeRequest::SwitchClaudeAccount {
                confirmed: false,
                ..
            }
        ));
    }

    #[test]
    fn env_sets_only_the_agents_home_and_vault_proxy() {
        let h = homes_in(Path::new("/w/a"), true);
        let e = cli_env(&vault("a", None), &h, "codex", "127.0.0.1");
        let keys: Vec<_> = e.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(keys, ["CG_VAULT_ID", "CODEX_HOME", "CODEX_SQLITE_HOME"]);
        let e = cli_env(&vault("a", Some(7892)), &h, "claude-code", "::1");
        assert!(e.contains(&(
            "CLAUDE_CONFIG_DIR".into(),
            h.claude_code.to_string_lossy().into_owned(),
        )));
        assert!(e.contains(&("HTTPS_PROXY".into(), "http://[::1]:7892".into())));
        assert!(!e.iter().any(|(k, _)| k == "CODEX_HOME"));
    }

    #[test]
    fn default_must_exist_and_be_enabled() {
        let mut cfg = Config {
            vaults: vec![vault("work", None)],
            default_codex_vault: Some(" WORK ".into()),
            ..Default::default()
        };
        cfg.migrate();
        assert_eq!(cfg.default_codex_vault.as_deref(), Some("work"));
        assert_eq!(
            default_codex_vault(&cfg).map(|v| v.id.as_str()),
            Some("work")
        );
        cfg.vaults[0].enabled = false;
        assert!(default_codex_vault(&cfg).is_none());
        cfg.migrate();
        assert_eq!(cfg.default_codex_vault, None);
        let mut gone = Config {
            default_codex_vault: Some("missing".into()),
            ..Default::default()
        };
        gone.migrate();
        assert_eq!(gone.default_codex_vault, None);
    }

    #[test]
    fn codex_login_detection() {
        let d = std::env::temp_dir().join(format!("nova-acc-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        assert!(!codex_logged_in(&d));
        std::fs::write(
            d.join("auth.json"),
            r#"{"OPENAI_API_KEY":"sk-x","tokens":null}"#,
        )
        .unwrap();
        assert!(!codex_logged_in(&d));
        std::fs::write(
            d.join("auth.json"),
            r#"{"tokens":{"access_token":"a","refresh_token":"r"}}"#,
        )
        .unwrap();
        assert!(codex_logged_in(&d));
        let _ = std::fs::remove_dir_all(&d);
    }
}
