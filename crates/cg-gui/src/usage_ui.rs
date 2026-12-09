//! Dedicated CodexBar-style "AI 用量" view + compact Overview summary strip, same layout and
//! behaviour on macOS and Windows. Data and formatting live in `usage.rs`.
use crate::app::{AppController, ConsoleWindowView};
use crate::assets::{brand_icon, ui_icon};
use crate::state::NavSection;
use crate::theme::{BadgeTone, ThemePalette};
use crate::usage::{self, CostTotals, ExtraUsage, Provider, Snapshot, Window};
use crate::widgets::controls::{
    ButtonKind, action_button, bento_card, spinning_ui_icon, status_pill,
};
use cg_protocol::{AccessLevel, GuardSnapshot, Lifecycle, ProtectionState};
use gpui::{Context, Div, Entity, FontWeight, MouseButton, div, prelude::*, px, relative, rgb};
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum UsageTab {
    #[default]
    Claude,
    Codex,
    Antigravity,
}

/// CodexBar's fixed 5-minute cadence.
const REFRESH_SECS: u64 = 300;
/// CodexBar shows at most six Codex accounts; the system login is one of them.
const MAX_ACCOUNTS: usize = 5;

/// One running Antigravity: the system login (`id: None`) or a 账号仓.
#[derive(Clone)]
pub struct AntigravityCard {
    pub id: Option<String>,
    pub name: String,
    pub state: CardState,
}

/// A 账号仓 with its own Codex login.
#[derive(Clone)]
pub struct AccountCard {
    pub id: String,
    pub name: String,
    pub state: CardState,
}

#[derive(Clone, Default)]
pub struct CardState {
    pub snap: Option<Snapshot>,
    pub error: Option<String>,
    pub cost: Option<CostTotals>,
    pub loading: bool,
    pub needs_keychain: bool,
    /// Asking consent to read the Claude Desktop app's session.
    pub needs_desktop: bool,
    /// The user declined the system prompt; no automatic retries.
    pub desktop_denied: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClaudeAccount {
    pub vault_id: String,
    pub app: cg_protocol::VaultAppTarget,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Prefs {
    #[serde(default)]
    show_used: bool,
    #[serde(default)]
    claude_keychain_ok: bool,
    #[serde(default)]
    claude_desktop_ok: bool,
    #[serde(default)]
    claude_account: Option<ClaudeAccount>,
}

#[derive(Clone, PartialEq, Eq)]
struct VaultSignature {
    default_codex: Option<String>,
    vaults: Vec<cg_protocol::AccountVault>,
}

impl VaultSignature {
    fn from_snapshot(s: &GuardSnapshot) -> Self {
        Self {
            default_codex: s.config.default_codex_vault.clone(),
            vaults: s.config.vaults.clone(),
        }
    }
}

pub struct UsageCards {
    pub claude: CardState,
    pub codex: CardState,
    /// Signed-in 账号仓 Codex logins, in 账号仓 order.
    pub accounts: Vec<AccountCard>,
    /// Enabled 账号仓 without a Codex login yet: `(id, name)`.
    pub unsigned: Vec<(String, String)>,
    /// Running Antigravity windows by account (system first).
    pub antigravity: Vec<AntigravityCard>,
    /// Enabled 账号仓 whose Antigravity is not open: `(id, name)`.
    pub antigravity_closed: Vec<(String, String)>,
    pub antigravity_loading: bool,
    pub antigravity_error: Option<String>,
    pub show_used: bool,
    pub selected_tab: UsageTab,
    /// `None` = system Codex login; `Some(id)` = a signed-in 账号仓.
    pub selected_codex_id: Option<String>,
    /// Index into `antigravity` cards for the CodexBar-style single-panel view.
    pub selected_ag_id: Option<String>,
    pub claude_account: Option<ClaudeAccount>,
    pub claude_switching: bool,
    claude_keychain_ok: bool,
    claude_desktop_ok: bool,
    generation: u64,
    started: bool,
    last_vaults: Option<VaultSignature>,
    route_ready: bool,
}

fn prefs_path() -> Option<std::path::PathBuf> {
    crate::account::private_dir().map(|d| d.join("usage.json"))
}

impl UsageCards {
    pub fn new() -> Self {
        let prefs: Prefs = prefs_path()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        Self {
            claude: CardState::default(),
            codex: CardState::default(),
            accounts: Vec::new(),
            unsigned: Vec::new(),
            antigravity: Vec::new(),
            antigravity_closed: Vec::new(),
            antigravity_loading: false,
            antigravity_error: None,
            show_used: prefs.show_used,
            selected_tab: UsageTab::Claude,
            selected_codex_id: None,
            selected_ag_id: None,
            claude_account: prefs.claude_account,
            claude_switching: false,
            claude_keychain_ok: prefs.claude_keychain_ok,
            claude_desktop_ok: prefs.claude_desktop_ok,
            generation: 0,
            started: false,
            last_vaults: None,
            route_ready: false,
        }
    }
    fn save(&self) {
        let prefs = Prefs {
            show_used: self.show_used,
            claude_keychain_ok: self.claude_keychain_ok,
            claude_desktop_ok: self.claude_desktop_ok,
            claude_account: self.claude_account.clone(),
        };
        if let (Some(p), Ok(t)) = (prefs_path(), serde_json::to_string(&prefs)) {
            let _ = std::fs::write(p, t);
        }
    }
    fn card_mut(&mut self, p: Provider) -> &mut CardState {
        match p {
            Provider::Claude => &mut self.claude,
            // Antigravity cards live in `antigravity`; refresh never routes them here.
            Provider::Codex | Provider::Antigravity => &mut self.codex,
        }
    }
}

impl Default for UsageCards {
    fn default() -> Self {
        Self::new()
    }
}

/// Usage requests go through the guard's verified path: the system proxy it checked, or the
/// TUN it confirmed. Anything else waits, so reading usage can never leak the real address.
pub fn usage_route(s: &GuardSnapshot, now: u64) -> Result<Option<String>, String> {
    let healthy = s.lifecycle == Lifecycle::Armed
        && s.protection == ProtectionState::Monitoring
        && !s.is_tripped()
        && !s.is_paused_at(now)
        && !s.lockdown;
    if !healthy {
        return Err("守护未处于正常保护状态，暂停读取额度".into());
    }
    match (s.access.level, s.access.proxy_addr.as_deref()) {
        (AccessLevel::SystemProxy, Some(addr)) if !addr.trim().is_empty() => {
            let addr = addr.trim();
            Ok(Some(if addr.contains("://") {
                addr.to_string()
            } else {
                format!("http://{addr}")
            }))
        }
        (AccessLevel::Tun, _) => Ok(None),
        _ => Err("等待守护核验代理后读取额度".into()),
    }
}

/// How to reach Codex for one 账号仓, so the token is only ever used from that account's IP:
/// its dedicated port; or, without one, the verified route when the account has no IP rules
/// or its rules are confirmed. The flag asks for the daemon's own gate first (macOS, where the
/// snapshot cannot confirm the rules).
fn account_route(
    s: &GuardSnapshot,
    vault: &cg_protocol::AccountVault,
    base: &Result<Option<String>, String>,
) -> Result<(Option<String>, bool), String> {
    let base = base.clone()?;
    if let Some(port) = vault.dedicated_proxy_port.filter(|p| *p > 0) {
        let host = s.config.proxy_host.trim();
        let host = if host.is_empty() {
            "127.0.0.1".to_string()
        } else if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]")
        } else {
            host.to_string()
        };
        return Ok((Some(format!("http://{host}:{port}")), false));
    }
    let pinned = !vault.pinned_ips.is_empty()
        || !vault.pinned_regions.is_empty()
        || vault.pinned_asn.is_some();
    if !pinned {
        return Ok((base, false));
    }
    if cfg!(target_os = "macos") {
        return Ok((base, true));
    }
    let confirmed = s
        .vaults
        .iter()
        .any(|r| r.id == vault.id && r.egress_matches_contract);
    if confirmed {
        Ok((base, false))
    } else {
        Err("等待核验此账号的出口 IP".into())
    }
}

#[cfg(target_os = "macos")]
fn account_gate(id: &str) -> Result<(), String> {
    crate::mac_guard::codex_account_gate(id)
}
#[cfg(not(target_os = "macos"))]
fn account_gate(_id: &str) -> Result<(), String> {
    Ok(())
}

fn should_auto_refresh(
    usage: &UsageCards,
    cur_vaults: Option<&VaultSignature>,
    cur_route_ready: bool,
) -> bool {
    if !usage.started {
        return true;
    }
    if let Some(sig) = cur_vaults
        && usage.last_vaults.as_ref() != Some(sig)
    {
        return true;
    }
    !usage.route_ready && cur_route_ready
}

impl AppController {
    pub fn begin_claude_account_switch(&mut self) {
        self.usage.generation += 1;
        self.usage.claude_switching = true;
        self.usage.claude = CardState {
            loading: true,
            ..Default::default()
        };
        crate::claude_desktop::forget();
    }

    /// Called only after a successful daemon receipt. Clear old measurements before refresh,
    /// so a first-login profile can never display the previous account's quota.
    pub fn select_claude_account(
        &mut self,
        account: Option<ClaudeAccount>,
        cx: &mut Context<Self>,
    ) {
        self.usage.claude_account = account;
        self.usage.claude = CardState::default();
        crate::claude_desktop::forget();
        self.usage.save();
        self.usage_refresh(cx);
    }

    /// Start periodic refresh once unlocked, and re-refresh when the first snapshot arrives,
    /// the vault list changes, or the guard route becomes ready.
    pub fn usage_ensure_started(&mut self, cx: &mut Context<Self>) {
        if self.client.is_demo() {
            self.usage_seed_demo_if_needed();
            return;
        }
        if !self.account.phase.unlocks_console() {
            return;
        }
        let cur_vaults = self.snapshot.as_deref().map(VaultSignature::from_snapshot);
        let cur_route_ready = self
            .snapshot
            .as_deref()
            .is_some_and(|s| usage_route(s, crate::demo::now_unix_secs()).is_ok());
        if !should_auto_refresh(&self.usage, cur_vaults.as_ref(), cur_route_ready) {
            self.usage.route_ready = cur_route_ready;
            return;
        }
        self.usage.started = true;
        self.usage.last_vaults = cur_vaults;
        self.usage.route_ready = cur_route_ready;
        self.usage_refresh(cx);
    }

    pub fn usage_select_tab(&mut self, tab: UsageTab, cx: &mut Context<Self>) {
        self.usage.selected_tab = tab;
        cx.notify();
    }

    pub fn usage_select_codex(&mut self, id: Option<String>, cx: &mut Context<Self>) {
        self.usage.selected_codex_id = id;
        cx.notify();
    }

    pub fn usage_select_ag(&mut self, id: Option<String>, cx: &mut Context<Self>) {
        self.usage.selected_ag_id = id;
        cx.notify();
    }

    fn usage_seed_demo_if_needed(&mut self) {
        if self.usage.started {
            return;
        }
        self.usage.started = true;
        let now = usage::now();
        self.usage.claude = CardState {
            snap: Some(Snapshot {
                via_desktop: false,
                email: Some("demo@example.com".into()),
                plan: Some("Max".into()),
                windows: vec![
                    Window {
                        title: "会话".into(),
                        used: 12.0,
                        resets_at: Some(now + 3 * 3600 + 53 * 60),
                        window_mins: Some(300),
                        session: true,
                    },
                    Window {
                        title: "每周".into(),
                        used: 18.0,
                        resets_at: Some(now + 3 * 86400 + 20 * 3600),
                        window_mins: Some(10080),
                        session: false,
                    },
                    Window {
                        title: "Sonnet".into(),
                        used: 6.0,
                        resets_at: Some(now + 3 * 86400 + 20 * 3600),
                        window_mins: Some(10080),
                        session: false,
                    },
                ],
                credits: None,
                credits_unlimited: false,
                extra: Some(ExtraUsage {
                    used: 0.0,
                    limit: 2000.0,
                    currency: "USD".into(),
                }),
                fetched_at: now,
            }),
            cost: Some(CostTotals {
                today_usd: 1.42,
                today_tokens: 480_000,
                month_usd: 86.50,
                month_tokens: 42_500_000,
                has_logs: true,
            }),
            ..CardState::default()
        };
        self.usage.codex = CardState {
            snap: Some(Snapshot {
                via_desktop: false,
                email: Some("demo@example.com".into()),
                plan: Some("Pro".into()),
                windows: vec![
                    Window {
                        title: "会话".into(),
                        used: 24.0,
                        resets_at: Some(now + 4 * 3600 + 12 * 60),
                        window_mins: Some(300),
                        session: true,
                    },
                    Window {
                        title: "每周".into(),
                        used: 41.0,
                        resets_at: Some(now + 2 * 86400 + 13 * 3600),
                        window_mins: Some(10080),
                        session: false,
                    },
                ],
                credits: None,
                credits_unlimited: false,
                extra: None,
                fetched_at: now,
            }),
            cost: Some(CostTotals {
                today_usd: 0.38,
                today_tokens: 1_900_000,
                month_usd: 64.20,
                month_tokens: 185_000_000,
                has_logs: true,
            }),
            ..CardState::default()
        };
        self.usage.antigravity = vec![AntigravityCard {
            id: None,
            name: "本机".into(),
            state: CardState {
                snap: Some(Snapshot {
                    via_desktop: false,
                    email: Some("demo@example.com".into()),
                    plan: Some("Google AI Pro".into()),
                    windows: vec![
                        Window {
                            title: "Gemini 3 Pro".into(),
                            used: 10.0,
                            resets_at: Some(now + 6 * 86400 + 19 * 3600),
                            window_mins: Some(10080),
                            session: false,
                        },
                        Window {
                            title: "Gemini 3 Flash".into(),
                            used: 4.0,
                            resets_at: Some(now + 6 * 86400 + 19 * 3600),
                            window_mins: Some(10080),
                            session: false,
                        },
                    ],
                    credits: None,
                    credits_unlimited: false,
                    extra: None,
                    fetched_at: now,
                }),
                ..CardState::default()
            },
        }];
    }

    pub fn usage_refresh(&mut self, cx: &mut Context<Self>) {
        if self.client.is_demo() {
            return;
        }
        self.usage.last_vaults = self.snapshot.as_deref().map(VaultSignature::from_snapshot);
        self.usage.route_ready = self
            .snapshot
            .as_deref()
            .is_some_and(|s| usage_route(s, crate::demo::now_unix_secs()).is_ok());
        self.usage.generation += 1;
        let generation = self.usage.generation;
        let route = self
            .snapshot
            .as_deref()
            .map(|s| usage_route(s, crate::demo::now_unix_secs()))
            .unwrap_or_else(|| Err("等待守护连接".into()));
        let keychain_ok = self.usage.claude_keychain_ok;
        let desktop_ok = self.usage.claude_desktop_ok;
        for provider in [Provider::Claude, Provider::Codex] {
            if provider == Provider::Claude && self.usage.claude_switching {
                continue;
            }
            self.usage.card_mut(provider).loading = true;
            let route = route.clone();
            let selected = self.usage.claude_account.clone();
            let account_route = selected.as_ref().map(|selected| {
                let s = self.snapshot.as_deref().ok_or("等待守护连接")?;
                if s.platform == "macos"
                    && selected.app == cg_protocol::VaultAppTarget::ClaudeDesktop
                    && (s.desktop_accounts.active_vault_id.as_deref()
                        != Some(selected.vault_id.as_str())
                        || s.desktop_accounts.blocked)
                {
                    return Err("桌面账号尚未通过资料与 IP 核验，暂不读取额度".into());
                }
                let vault = s
                    .config
                    .vaults
                    .iter()
                    .find(|v| v.id == selected.vault_id && v.enabled)
                    .ok_or("所选 Claude 账号仓已停用或移除，请重新选择账号")?;
                // Dedicated-port accounts are checked by their own daemon gate below;
                // an unrelated global proxy failure must not force another account's route.
                let base = if vault.dedicated_proxy_port.is_some_and(|p| p > 0) {
                    Ok(None)
                } else {
                    route.clone()
                };
                account_route(s, vault, &base).map(|(proxy, _)| proxy)
            });
            let client = self.client.clone();
            cx.spawn(async move |this, cx| {
                let (fetched, cost) = cx
                    .background_executor()
                    .spawn(async move {
                        let fetch_route = if provider == Provider::Claude && selected.is_some() {
                            account_route.unwrap_or_else(|| Err("等待账号出口核验".into()))
                        } else {
                            route
                        };
                        let fetched = fetch_route.and_then(|proxy| match provider {
                            Provider::Claude => {
                                if let Some(selected) = &selected {
                                    match client
                                        .exchange(cg_protocol::PipeRequest::FastHookGate {
                                            agent_id: selected.app.agent_id().into(),
                                            vault_id: Some(selected.vault_id.clone()),
                                            hook_event: None,
                                        })
                                        .map_err(|_| "暂时无法核验所选账号的出口 IP".to_string())?
                                    {
                                        cg_protocol::PipeResponse::FastGateVerdict {
                                            allowed: true,
                                            ..
                                        } => {}
                                        cg_protocol::PipeResponse::FastGateVerdict {
                                            reason,
                                            ..
                                        }
                                        | cg_protocol::PipeResponse::Error {
                                            message: reason,
                                            ..
                                        } => return Err(reason),
                                        _ => return Err("等待所选账号的出口 IP 通过核验".into()),
                                    }
                                    usage::fetch_claude_account(
                                        &selected.vault_id,
                                        selected.app,
                                        proxy.as_deref(),
                                        keychain_ok,
                                        desktop_ok,
                                    )
                                } else {
                                    usage::fetch_claude(proxy.as_deref(), keychain_ok, desktop_ok)
                                }
                            }
                            Provider::Codex => usage::fetch_codex(proxy.as_deref()),
                            Provider::Antigravity => Err(String::new()),
                        });
                        let cost = if provider == Provider::Claude && selected.is_some() {
                            None // System-wide logs cannot be attributed to this account.
                        } else {
                            Some(usage::scan_costs(provider))
                        };
                        (fetched, cost)
                    })
                    .await;
                let _ = this.update(cx, |c, cx| {
                    if c.usage.generation != generation {
                        return;
                    }
                    let mut stop_desktop = false;
                    let card = c.usage.card_mut(provider);
                    card.loading = false;
                    card.cost = cost;
                    card.needs_keychain = false;
                    card.needs_desktop = false;
                    match fetched {
                        Ok(s) => {
                            card.snap = Some(s);
                            card.error = None;
                            card.desktop_denied = false;
                        }
                        Err(e) if e == "KEYCHAIN_CONSENT" => {
                            card.needs_keychain = true;
                            card.error = None;
                        }
                        Err(e) if e == crate::claude_desktop::CONSENT => {
                            card.needs_desktop = true;
                            card.error = None;
                        }
                        // Declined the system prompt: show the button again and never prompt
                        // on a timer.
                        Err(e) if e == crate::claude_desktop::DENIED => {
                            card.needs_desktop = true;
                            card.desktop_denied = true;
                            card.snap = None;
                            card.error = None;
                            stop_desktop = true;
                        }
                        // Keep the last measurement and show why the refresh failed.
                        Err(e) => card.error = Some(e),
                    }
                    if stop_desktop {
                        c.usage.claude_desktop_ok = false;
                        c.usage.save();
                    }
                    cx.notify();
                });
            })
            .detach();
        }
        self.usage_refresh_accounts(generation, &route, cx);
        self.usage_refresh_antigravity(generation, cx);
        cx.notify();
        cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(Duration::from_secs(REFRESH_SECS))
                .await;
            let _ = this.update(cx, |c, cx| {
                if c.usage.generation == generation {
                    c.usage_refresh(cx);
                }
            });
        })
        .detach();
    }

    /// Rebuilds the 账号仓 Codex list (keeping each card's last reading) and refreshes each one
    /// through its own route.
    fn usage_refresh_accounts(
        &mut self,
        generation: u64,
        route: &Result<Option<String>, String>,
        cx: &mut Context<Self>,
    ) {
        let Some(snap) = self.snapshot.clone() else {
            return;
        };
        let mut old = std::mem::take(&mut self.usage.accounts);
        let mut jobs = Vec::new();
        self.usage.unsigned.clear();
        for v in snap.config.vaults.iter().filter(|v| v.enabled) {
            let Some(home) = usage::vault_codex_home(&v.id) else {
                continue;
            };
            if !cg_protocol::accounts::codex_logged_in(&home) {
                self.usage.unsigned.push((v.id.clone(), v.name.clone()));
                continue;
            }
            if self.usage.accounts.len() >= MAX_ACCOUNTS {
                continue;
            }
            let state = old
                .iter()
                .position(|a| a.id == v.id)
                .map(|i| old.swap_remove(i).state)
                .unwrap_or_default();
            self.usage.accounts.push(AccountCard {
                id: v.id.clone(),
                name: v.name.clone(),
                state: CardState {
                    loading: true,
                    ..state
                },
            });
            jobs.push((v.id.clone(), home, account_route(&snap, v, route)));
        }
        for (id, home, plan) in jobs {
            cx.spawn(async move |this, cx| {
                let gate_id = id.clone();
                let (fetched, cost) = cx
                    .background_executor()
                    .spawn(async move {
                        let fetched = plan.and_then(|(proxy, check)| {
                            if check {
                                account_gate(&gate_id)?;
                            }
                            usage::fetch_codex_in(&home, proxy.as_deref())
                        });
                        (fetched, usage::scan_codex_costs_for(&home))
                    })
                    .await;
                let _ = this.update(cx, |c, cx| {
                    if c.usage.generation != generation {
                        return;
                    }
                    if let Some(a) = c.usage.accounts.iter_mut().find(|a| a.id == id) {
                        a.state.loading = false;
                        a.state.cost = Some(cost);
                        match fetched {
                            Ok(s) => {
                                a.state.snap = Some(s);
                                a.state.error = None;
                            }
                            Err(e) => a.state.error = Some(e),
                        }
                    }
                    cx.notify();
                });
            })
            .detach();
        }
    }

    /// Reads every running Antigravity's local quota (Gemini included) in one pass. Only
    /// 127.0.0.1 is contacted, so this needs no verified route.
    fn usage_refresh_antigravity(&mut self, generation: u64, cx: &mut Context<Self>) {
        let vaults: Vec<(String, String)> = self
            .snapshot
            .as_deref()
            .map(|s| {
                s.config
                    .vaults
                    .iter()
                    .filter(|v| v.enabled)
                    .map(|v| (v.id.clone(), v.name.clone()))
                    .collect()
            })
            .unwrap_or_default();
        let dirs: Vec<(String, std::path::PathBuf)> = vaults
            .iter()
            .filter_map(|(id, _)| usage::vault_homes(id).map(|h| (id.clone(), h.antigravity)))
            .collect();
        self.usage.antigravity_loading = true;
        cx.spawn(async move |this, cx| {
            let read = cx
                .background_executor()
                .spawn(async move { crate::antigravity::read_all(&dirs, usage::now()) })
                .await;
            let _ = this.update(cx, |c, cx| {
                if c.usage.generation != generation {
                    return;
                }
                let u = &mut c.usage;
                u.antigravity_loading = false;
                let found = match read {
                    Ok(found) => {
                        u.antigravity_error = None;
                        found
                    }
                    Err(e) => {
                        u.antigravity_error = Some(e);
                        cx.notify();
                        return;
                    }
                };
                let mut old = std::mem::take(&mut u.antigravity);
                let mut cards = Vec::new();
                let mut order: Vec<(Option<String>, String)> = vec![(None, "本机".into())];
                order.extend(vaults.iter().map(|(id, n)| (Some(id.clone()), n.clone())));
                u.antigravity_closed.clear();
                for (id, name) in order {
                    let owner = match &id {
                        None => crate::antigravity::Owner::System,
                        Some(v) => crate::antigravity::Owner::Vault(v.clone()),
                    };
                    let Some((_, result)) = found.iter().find(|(o, _)| *o == owner) else {
                        if let Some(v) = id {
                            u.antigravity_closed.push((v, name));
                        }
                        continue;
                    };
                    let mut state = old
                        .iter()
                        .position(|a| a.id == id)
                        .map(|i| old.swap_remove(i).state)
                        .unwrap_or_default();
                    match result {
                        Ok(s) => {
                            state.snap = Some(s.clone());
                            state.error = None;
                        }
                        Err(e) => state.error = Some(e.clone()),
                    }
                    cards.push(AntigravityCard { id, name, state });
                }
                u.antigravity = cards;
                cx.notify();
            });
        })
        .detach();
    }

    /// Opens Antigravity inside the 账号仓 (through its IP gate and its own proxy).
    pub fn usage_open_antigravity(&mut self, id: String, cx: &mut Context<Self>) {
        self.send_request_msg(
            cg_protocol::PipeRequest::LaunchVault {
                vault_id: id,
                app: cg_protocol::VaultAppTarget::AntigravityIde,
                extra_args: Vec::new(),
            },
            Some("已在账号仓打开 Antigravity，额度会在下次刷新时出现".into()),
            cx,
        );
    }

    /// Plain `codex` in a terminal uses this account's login (`None` = the system login).
    pub fn usage_set_default_codex(&mut self, id: Option<String>, cx: &mut Context<Self>) {
        let msg = if id.is_some() {
            "已设为默认 Codex 账号，新开的 codex 将使用此账号"
        } else {
            "codex 已改回使用本机系统登录"
        };
        self.save_config_patch(move |cfg| cfg.default_codex_vault = id, msg, cx);
    }

    /// Opens Codex inside the 账号仓 (through its IP gate) so the user can sign in there.
    pub fn usage_sign_in_codex(&mut self, id: String, cx: &mut Context<Self>) {
        self.send_request_msg(
            cg_protocol::PipeRequest::LaunchVault {
                vault_id: id,
                app: cg_protocol::VaultAppTarget::CodexCli,
                extra_args: Vec::new(),
            },
            Some("已在账号仓打开 Codex，按提示登录后点「刷新」".into()),
            cx,
        );
    }

    /// Selects the vault's isolated Claude Code account and opens Claude Code inside that
    /// 账号仓 (with an isolated `CLAUDE_CONFIG_DIR`, unaffected by `~/.claude/settings.json`
    /// relay overrides) so the user can complete official OAuth login and read live usage.
    pub fn usage_sign_in_claude(&mut self, id: String, cx: &mut Context<Self>) {
        self.select_claude_account(
            Some(ClaudeAccount {
                vault_id: id.clone(),
                app: cg_protocol::VaultAppTarget::ClaudeCodeCli,
            }),
            cx,
        );
        self.send_request_msg(
            cg_protocol::PipeRequest::LaunchVault {
                vault_id: id,
                app: cg_protocol::VaultAppTarget::ClaudeCodeCli,
                extra_args: Vec::new(),
            },
            Some("已在账号仓打开隔离的 Claude Code，请完成官方 OAuth 登录后点击「刷新」".into()),
            cx,
        );
    }

    pub fn usage_toggle_used(&mut self, cx: &mut Context<Self>) {
        self.usage.show_used = !self.usage.show_used;
        self.usage.save();
        cx.notify();
    }

    pub fn usage_allow_keychain(&mut self, cx: &mut Context<Self>) {
        self.usage.claude_keychain_ok = true;
        self.usage.save();
        self.usage_refresh(cx);
    }

    /// Consent to read Claude usage through the Claude Desktop app's session.
    pub fn usage_allow_desktop(&mut self, cx: &mut Context<Self>) {
        self.usage.claude_desktop_ok = true;
        self.usage.claude.desktop_denied = false;
        self.usage.save();
        crate::claude_desktop::forget();
        self.usage_refresh(cx);
    }

    /// Withdraw that consent and drop the in-memory session.
    pub fn usage_stop_desktop(&mut self, cx: &mut Context<Self>) {
        self.usage.claude_desktop_ok = false;
        self.usage.save();
        crate::claude_desktop::forget();
        self.usage.claude.snap = None;
        self.usage_refresh(cx);
    }
}

// ---------------------------------------------------------------- views

fn muted(text: impl Into<gpui::SharedString>, p: &ThemePalette) -> Div {
    div()
        .text_size(px(11.5))
        .line_height(px(16.))
        .text_color(rgb(p.text_muted))
        .child(text.into())
}

fn progress_bar(fill: f64, accent: u32, pace: Option<(f64, bool)>, p: &ThemePalette) -> Div {
    let track = if p.is_dark { 0x3A3A40 } else { 0xE4E4E8 };
    let mut bar = div()
        .relative()
        .w_full()
        .h(px(6.))
        .rounded(px(3.))
        .bg(rgb(track))
        .overflow_hidden()
        .child(
            div()
                .absolute()
                .top_0()
                .left_0()
                .h_full()
                .rounded(px(3.))
                .w(relative((fill / 100.0) as f32))
                .bg(rgb(accent)),
        );
    if let Some((pos, deficit)) = pace {
        let stripe = if deficit { 0xE5484D } else { 0x30A46C };
        bar = bar.child(
            div()
                .absolute()
                .top_0()
                .h_full()
                .w(px(2.))
                .left(relative((pos / 100.0) as f32))
                .bg(rgb(stripe)),
        );
    }
    bar
}

fn metric_row(w: &usage::Window, accent: u32, show_used: bool, now: i64, p: &ThemePalette) -> Div {
    let pace = usage::pace(w, now);
    let mut row = div()
        .flex()
        .flex_col()
        .gap(px(6.))
        .child(
            div()
                .flex()
                .items_baseline()
                .justify_between()
                .gap(px(8.))
                .child(
                    div()
                        .text_size(px(13.))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(rgb(p.text_primary))
                        .child(format!(
                            "{} {}",
                            w.title,
                            usage::percent_label(w.used, show_used)
                        )),
                )
                .when_some(usage::reset_text(w.resets_at, now), |d, t| {
                    d.child(muted(t, p))
                }),
        )
        .child(progress_bar(
            usage::fill_percent(w.used, show_used),
            accent,
            pace.as_ref().map(|x| usage::pace_marker(x, show_used)),
            p,
        ));
    if let Some(pace) = pace {
        row = row.child(muted(usage::pace_text(&pace), p));
    }
    row
}

fn divider(p: &ThemePalette) -> Div {
    div().h(px(1.)).w_full().bg(rgb(p.card_border))
}

#[allow(clippy::too_many_arguments)]
fn render_card(
    provider: Provider,
    title: String,
    key: &str,
    state: &CardState,
    show_used: bool,
    footer: Option<Div>,
    ctrl: &Entity<AppController>,
    p: &'static ThemePalette,
    cx: &mut Context<ConsoleWindowView>,
) -> Div {
    let now = usage::now();
    let accent = provider.accent();
    let snap = state.snap.as_ref();
    let (subtitle, tone_err) = if state.loading && snap.is_none() {
        ("正在读取…".to_string(), false)
    } else if let Some(err) = &state.error {
        (
            if let Some(s) = snap {
                format!(
                    "{err} · 保留上次读取：{}",
                    usage::updated_text(s.fetched_at, now)
                )
            } else {
                err.clone()
            },
            // A Cloudflare-style challenge is expected on claude.ai, not a fault: keep it calm.
            !err.contains("安全验证"),
        )
    } else if let Some(s) = snap {
        (usage::updated_text(s.fetched_at, now), false)
    } else if state.needs_keychain {
        ("需要授权读取 Claude 登录信息".to_string(), false)
    } else if state.needs_desktop {
        ("需要授权读取 Claude 桌面端登录".to_string(), false)
    } else {
        ("尚无用量".to_string(), false)
    };

    let mut card = bento_card(p)
        .p(px(14.))
        .gap(px(10.))
        .min_w(px(0.))
        .flex_1()
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(3.))
                .child(
                    div()
                        .flex()
                        .items_baseline()
                        .justify_between()
                        .gap(px(8.))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(7.))
                                .child(div().w(px(8.)).h(px(8.)).rounded(px(4.)).bg(rgb(accent)))
                                .child(
                                    div()
                                        .text_size(px(14.5))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(rgb(p.text_primary))
                                        .child(title),
                                ),
                        )
                        .when_some(snap.and_then(|s| s.email.clone()), |d, e| {
                            d.child(
                                div()
                                    .min_w(px(0.))
                                    .truncate()
                                    .text_size(px(12.))
                                    .text_color(rgb(p.text_secondary))
                                    .child(e),
                            )
                        }),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(8.))
                        .child(
                            div()
                                .flex()
                                .flex_1()
                                .min_w(px(0.))
                                .items_start()
                                .gap(px(6.))
                                .when(state.loading, |d| {
                                    d.child(spinning_ui_icon(
                                        gpui::ElementId::Name(format!("usage-spin-{key}").into()),
                                        "icons/ui/refresh.svg",
                                        11.0,
                                        p.text_muted,
                                        true,
                                    ))
                                })
                                .child(
                                    div()
                                        .flex_1()
                                        .min_w(px(0.))
                                        .text_size(px(11.5))
                                        .line_height(px(16.5))
                                        .text_color(rgb(if tone_err {
                                            p.badge_fail.text
                                        } else {
                                            p.text_muted
                                        }))
                                        .child(subtitle),
                                ),
                        )
                        .when_some(snap.and_then(|s| s.plan.clone()), |d, plan| {
                            d.child(status_pill(plan, BadgeTone::Muted, p))
                        }),
                ),
        )
        .child(divider(p));

    match snap {
        Some(s) if !s.windows.is_empty() => {
            for w in &s.windows {
                card = card.child(metric_row(w, accent, show_used, now, p));
            }
            if s.via_desktop {
                let ctrl = ctrl.clone();
                card = card.child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap(px(8.))
                        .child(muted("经 Claude 桌面端的登录读取", p))
                        .child(
                            action_button(
                                "usage-desktop-stop",
                                "停止读取",
                                ButtonKind::Ghost,
                                true,
                                p,
                            )
                            .on_mouse_up(
                                MouseButton::Left,
                                cx.listener(move |_, _, _, cx| {
                                    ctrl.update(cx, |c, cx| c.usage_stop_desktop(cx));
                                }),
                            ),
                        ),
                );
            }
        }
        _ => {
            if state.needs_keychain {
                let ctrl = ctrl.clone();
                card = card
                    .child(muted("Claude Code 把登录信息保存在钥匙串中。允许后，macOS 会询问一次，请选择「始终允许」。", p))
                    .child(div().flex().child(action_button("usage-keychain", "允许读取 Claude 登录信息", ButtonKind::Secondary, true, p)
                        .on_mouse_up(MouseButton::Left, cx.listener(move |_, _, _, cx| { ctrl.update(cx, |c, cx| c.usage_allow_keychain(cx)); }))));
            } else if state.needs_desktop {
                let ctrl = ctrl.clone();
                let note = if state.desktop_denied {
                    "已拒绝访问。如需显示用量，请再次点击下方按钮，并在系统弹窗中选择「始终允许」。"
                } else if cfg!(target_os = "macos") {
                    "这台电脑没有 Claude Code 登录，可以改为读取 Claude 桌面端的登录来查询额度：只在本机解密，经已核验的代理向 claude.ai 查询，不上传、不保存。允许后 macOS 会询问一次是否允许 NOVA Guard 访问「Claude Safe Storage」，请选择「始终允许」。"
                } else {
                    "这台电脑没有 Claude Code 登录，可以改为读取 Claude 桌面端的登录来查询额度：只在本机解密，经已核验的代理向 claude.ai 查询，不上传、不保存。"
                };
                card = card.child(muted(note, p)).child(
                    div().flex().child(
                        action_button(
                            "usage-desktop",
                            "允许读取 Claude 桌面端登录",
                            ButtonKind::Secondary,
                            true,
                            p,
                        )
                        .on_mouse_up(
                            MouseButton::Left,
                            cx.listener(move |_, _, _, cx| {
                                ctrl.update(cx, |c, cx| c.usage_allow_desktop(cx));
                            }),
                        ),
                    ),
                );
            } else if !state.loading {
                card = card.child(muted("尚无额度数据", p));
            }
        }
    }

    if provider == Provider::Claude && state.error.is_some() {
        card = card.child(
            div().flex().child(
                action_button(
                    "usage-claude-official",
                    "打开 Claude 官方用量页",
                    ButtonKind::Secondary,
                    true,
                    p,
                )
                .on_mouse_up(
                    MouseButton::Left,
                    cx.listener(|_, _, _, cx| {
                        cx.open_url("https://claude.ai/settings/usage");
                    }),
                ),
            ),
        );
    }

    if let Some(s) = snap {
        if provider == Provider::Codex && (s.credits.is_some() || s.credits_unlimited) {
            let value = if s.credits_unlimited {
                "无限".to_string()
            } else {
                format!("{:.2}", s.credits.unwrap_or(0.0))
            };
            card = card.child(divider(p)).child(
                div()
                    .flex()
                    .justify_between()
                    .child(
                        div()
                            .text_size(px(13.))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(rgb(p.text_primary))
                            .child("额度"),
                    )
                    .child(
                        div()
                            .text_size(px(13.))
                            .text_color(rgb(p.text_secondary))
                            .child(value),
                    ),
            );
        }
        if let Some(e) = &s.extra {
            let used_pct = if e.limit > 0.0 {
                (e.used / e.limit * 100.0).clamp(0.0, 100.0)
            } else {
                0.0
            };
            let fill = if show_used {
                used_pct
            } else {
                100.0 - used_pct
            };
            let money = |v: f64| {
                if e.currency == "USD" {
                    usage::usd(v)
                } else {
                    format!("{v:.2} {}", e.currency)
                }
            };
            card = card.child(divider(p)).child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.))
                    .child(
                        div()
                            .flex()
                            .items_baseline()
                            .justify_between()
                            .child(
                                div()
                                    .text_size(px(13.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(rgb(p.text_primary))
                                    .child("额外用量"),
                            )
                            .child(muted(format!("{} / {}", money(e.used), money(e.limit)), p)),
                    )
                    .child(progress_bar(fill, accent, None, p)),
            );
        }
    }

    if let Some(cost) = &state.cost {
        card = card.child(divider(p)).child(
            div()
                .flex()
                .flex_col()
                .gap(px(3.))
                .child(
                    div()
                        .text_size(px(13.))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(rgb(p.text_primary))
                        .child("费用"),
                )
                .when(cost.has_logs, |d| {
                    let (today, month) = usage::cost_lines(cost);
                    d.child(
                        div()
                            .text_size(px(12.))
                            .text_color(rgb(p.text_secondary))
                            .child(today),
                    )
                    .child(
                        div()
                            .text_size(px(12.))
                            .text_color(rgb(p.text_secondary))
                            .child(month),
                    )
                    .child(muted("根据本地日志估算，可能与实际账单不同", p))
                })
                .when(!cost.has_logs, |d| {
                    d.child(muted("近 30 天没有本地使用记录", p))
                }),
        );
    }
    if let Some(f) = footer {
        card = card.child(divider(p)).child(f);
    }
    card
}

/// "默认账号" badge, or a button making this login the one plain `codex` uses.
fn default_footer(
    id: Option<String>,
    is_default: bool,
    key: &str,
    ctrl: &Entity<AppController>,
    p: &'static ThemePalette,
    cx: &mut Context<ConsoleWindowView>,
) -> Div {
    let row = div().flex().items_center().justify_between().gap(px(8.));
    if is_default {
        return row
            .child(muted("终端里的 codex 使用此账号", p))
            .child(status_pill("默认", BadgeTone::Pass, p));
    }
    let ctrl = ctrl.clone();
    row.child(muted("", p)).child(
        action_button(
            gpui::ElementId::Name(format!("usage-default-{key}").into()),
            "设为默认",
            ButtonKind::Ghost,
            true,
            p,
        )
        .on_mouse_up(
            MouseButton::Left,
            cx.listener(move |_, _, _, cx| {
                let id = id.clone();
                ctrl.update(cx, |c, cx| c.usage_set_default_codex(id, cx));
            }),
        ),
    )
}

fn primary_fill_pct(state: &CardState, show_used: bool) -> Option<f64> {
    let w = state.snap.as_ref()?.windows.first()?;
    Some(usage::fill_percent(w.used, show_used))
}

fn short_metric_badge(state: &CardState, show_used: bool) -> String {
    if state.loading && state.snap.is_none() {
        return "读取中…".into();
    }
    if let Some(w) = state.snap.as_ref().and_then(|s| s.windows.first()) {
        return usage::percent_label(w.used, show_used);
    }
    if state.error.is_some() {
        return "需查看".into();
    }
    "未读取".into()
}

/// Compact 1-row AI usage summary strip shown at the bottom of Overview.
/// Clicking any provider pill jumps straight to the dedicated CodexBar-style "AI 用量" page.
pub fn render_overview_usage_strip(
    ctrl: Entity<AppController>,
    p: &'static ThemePalette,
    cx: &mut Context<ConsoleWindowView>,
) -> Div {
    let (claude, codex, ag_first, show_used) = {
        let r = ctrl.read(cx);
        (
            r.usage.claude.clone(),
            r.usage.codex.clone(),
            r.usage.antigravity.first().map(|a| a.state.clone()),
            r.usage.show_used,
        )
    };
    let is_dark = p.is_dark;
    let ag_state = ag_first.unwrap_or_default();
    let pills = [
        (
            UsageTab::Claude,
            "claude",
            "Claude",
            Provider::Claude.accent(),
            &claude,
        ),
        (
            UsageTab::Codex,
            "codex",
            "Codex",
            Provider::Codex.accent(),
            &codex,
        ),
        (
            UsageTab::Antigravity,
            "antigravity",
            "Antigravity",
            Provider::Antigravity.accent(),
            &ag_state,
        ),
    ]
    .into_iter()
    .map(|(tab, icon_key, label, accent, st)| {
        let ctl = ctrl.clone();
        let badge = short_metric_badge(st, show_used);
        let fill = primary_fill_pct(st, show_used).unwrap_or(0.0);
        div()
            .id(gpui::ElementId::Name(format!("ov-usage-{icon_key}").into()))
            .flex()
            .items_center()
            .gap(px(8.))
            .px(px(10.))
            .py(px(6.))
            .rounded(px(10.))
            .bg(rgb(p.inset_bg))
            .border_1()
            .border_color(rgb(p.inset_border))
            .cursor_pointer()
            .hover(|s| s.border_color(rgb(p.primary_btn_bg)))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(move |_, _, _, cx| {
                    ctl.update(cx, |c, cx| {
                        c.usage_select_tab(tab, cx);
                        c.set_nav(NavSection::Usage, cx);
                    });
                }),
            )
            .child(brand_icon(icon_key, 18.0, 5.0, is_dark))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(3.))
                    .child(
                        div()
                            .flex()
                            .items_baseline()
                            .gap(px(6.))
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(p.text_primary))
                                    .child(label),
                            )
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(rgb(p.text_secondary))
                                    .child(badge),
                            ),
                    )
                    .child(
                        div()
                            .w(px(76.))
                            .h(px(3.))
                            .rounded(px(2.))
                            .bg(rgb(p.card_border))
                            .overflow_hidden()
                            .child(
                                div()
                                    .h_full()
                                    .w(relative((fill / 100.0) as f32))
                                    .rounded(px(2.))
                                    .bg(rgb(accent)),
                            ),
                    ),
            )
    });

    let ctrl_open = ctrl.clone();
    bento_card(p)
        .p(px(12.))
        .flex_row()
        .items_center()
        .justify_between()
        .gap(px(10.))
        .child(
            div()
                .flex()
                .flex_wrap()
                .items_center()
                .gap(px(8.))
                .child(
                    div()
                        .text_size(px(12.5))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgb(p.text_primary))
                        .pr(px(4.))
                        .child("AI 用量"),
                )
                .children(pills),
        )
        .child(
            action_button("ov-open-usage", "查看详情 →", ButtonKind::Ghost, true, p).on_mouse_up(
                MouseButton::Left,
                cx.listener(move |_, _, _, cx| {
                    ctrl_open.update(cx, |c, cx| c.set_nav(NavSection::Usage, cx));
                }),
            ),
        )
}

/// Dedicated CodexBar-style "AI 用量" page: top provider tab bar with brand icons + mini live
/// usage bars, optional account switcher pills, and one focused detail panel below.
pub fn render_usage_page(
    ctrl: Entity<AppController>,
    p: &'static ThemePalette,
    cx: &mut Context<ConsoleWindowView>,
) -> Div {
    let (
        selected_tab,
        selected_codex_id,
        selected_ag_id,
        claude,
        codex,
        accounts,
        unsigned,
        ag_cards,
        ag_closed,
        ag_error,
        ag_loading,
        default_id,
        show_used,
        busy,
        selected_claude,
    ) = {
        let r = ctrl.read(cx);
        let default_id = r.snapshot.as_deref().and_then(|s| {
            cg_protocol::accounts::default_codex_vault(&s.config).map(|v| v.id.clone())
        });
        (
            r.usage.selected_tab,
            r.usage.selected_codex_id.clone(),
            r.usage.selected_ag_id.clone(),
            r.usage.claude.clone(),
            r.usage.codex.clone(),
            r.usage.accounts.clone(),
            r.usage.unsigned.clone(),
            r.usage.antigravity.clone(),
            r.usage.antigravity_closed.clone(),
            r.usage.antigravity_error.clone(),
            r.usage.antigravity_loading,
            default_id,
            r.usage.show_used,
            r.usage.claude.loading
                || r.usage.codex.loading
                || r.usage.antigravity_loading
                || r.usage.accounts.iter().any(|a| a.state.loading),
            r.usage.claude_account.clone(),
        )
    };
    let is_dark = p.is_dark;

    // Resolve active Codex & Antigravity cards for mini-bars and main panel.
    let active_codex_account = selected_codex_id
        .as_deref()
        .and_then(|id| accounts.iter().find(|a| a.id == id));
    let active_codex_state = active_codex_account.map(|a| &a.state).unwrap_or(&codex);
    let active_ag_card = selected_ag_id
        .as_deref()
        .and_then(|id| ag_cards.iter().find(|a| a.id.as_deref() == Some(id)))
        .or_else(|| ag_cards.first());
    let empty_ag = CardState::default();
    let active_ag_state = active_ag_card.map(|a| &a.state).unwrap_or(&empty_ag);

    // CodexBar-style top provider switcher bar (icon + name + mini usage bar).
    let tab_specs = [
        (
            UsageTab::Claude,
            "claude",
            "Claude",
            Provider::Claude.accent(),
            &claude,
        ),
        (
            UsageTab::Codex,
            "codex",
            "Codex",
            Provider::Codex.accent(),
            active_codex_state,
        ),
        (
            UsageTab::Antigravity,
            "antigravity",
            "Antigravity",
            Provider::Antigravity.accent(),
            active_ag_state,
        ),
    ];

    let provider_tabs = tab_specs
        .into_iter()
        .map(|(tab, icon_key, label, accent, st)| {
            let active = selected_tab == tab;
            let ctl = ctrl.clone();
            let fill = primary_fill_pct(st, show_used).unwrap_or(0.0);
            let tile_bg = if active { p.primary_btn_bg } else { p.inset_bg };
            let tile_border = if active {
                p.primary_btn_bg
            } else {
                p.inset_border
            };
            let text_col = if active {
                p.primary_btn_text
            } else {
                p.text_primary
            };
            let bar_track = if active { 0x4E73E8 } else { p.card_border };
            let bar_fill = if active { p.primary_btn_text } else { accent };
            div()
                .id(gpui::ElementId::Name(
                    format!("usage-tab-{icon_key}").into(),
                ))
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .flex_1()
                .min_w(px(100.))
                .py(px(10.))
                .px(px(12.))
                .gap(px(5.))
                .rounded(px(12.))
                .bg(rgb(tile_bg))
                .border_1()
                .border_color(rgb(tile_border))
                .cursor_pointer()
                .when(!active, |d| {
                    d.hover(|s| s.border_color(rgb(p.primary_btn_bg)))
                })
                .on_mouse_up(
                    MouseButton::Left,
                    cx.listener(move |_, _, _, cx| {
                        ctl.update(cx, |c, cx| c.usage_select_tab(tab, cx));
                    }),
                )
                .child(brand_icon(icon_key, 24.0, 6.0, is_dark || active))
                .child(
                    div()
                        .text_size(px(12.))
                        .font_weight(if active {
                            FontWeight::SEMIBOLD
                        } else {
                            FontWeight::MEDIUM
                        })
                        .text_color(rgb(text_col))
                        .child(label),
                )
                .child(
                    div()
                        .w(px(48.))
                        .h(px(3.))
                        .rounded(px(2.))
                        .bg(rgb(bar_track))
                        .overflow_hidden()
                        .child(
                            div()
                                .h_full()
                                .w(relative((fill / 100.0) as f32))
                                .rounded(px(2.))
                                .bg(rgb(bar_fill)),
                        ),
                )
        })
        .collect::<Vec<_>>();

    let enabled_vaults: Vec<(String, String)> = ctrl
        .read(cx)
        .snapshot
        .as_deref()
        .map(|s| {
            s.config
                .vaults
                .iter()
                .filter(|v| v.enabled)
                .map(|v| (v.id.clone(), v.name.clone()))
                .collect()
        })
        .unwrap_or_default();

    // Optional account sub-switcher strip for the active provider.
    let account_strip: Option<Div> = match selected_tab {
        UsageTab::Claude if !enabled_vaults.is_empty() => {
            let mut row = div().flex().flex_wrap().items_center().gap(px(6.));
            let sys_active = selected_claude.is_none();
            let ctl_sys = ctrl.clone();
            let switching = ctrl.read(cx).usage.claude_switching;
            row = row.child(
                action_button(
                    "usage-claude-sys",
                    "本机默认",
                    if sys_active {
                        ButtonKind::Primary
                    } else {
                        ButtonKind::Ghost
                    },
                    !switching,
                    p,
                )
                .on_mouse_up(
                    MouseButton::Left,
                    cx.listener(move |_, _, _, cx| {
                        ctl_sys.update(cx, |c, cx| {
                            if !c.usage.claude_switching {
                                c.select_claude_account(None, cx);
                            }
                        });
                    }),
                ),
            );
            for (id, name) in &enabled_vaults {
                let is_cur = selected_claude.as_ref().is_some_and(|s| {
                    s.vault_id == *id && s.app == cg_protocol::VaultAppTarget::ClaudeCodeCli
                });
                let ctl = ctrl.clone();
                let id_cl = id.clone();
                row = row.child(
                    action_button(
                        gpui::ElementId::Name(format!("usage-claude-vault-{id}").into()),
                        format!("{name} · Code"),
                        if is_cur {
                            ButtonKind::Primary
                        } else {
                            ButtonKind::Ghost
                        },
                        !switching,
                        p,
                    )
                    .on_mouse_up(
                        MouseButton::Left,
                        cx.listener(move |_, _, _, cx| {
                            let id_cl = id_cl.clone();
                            ctl.update(cx, |c, cx| {
                                if !c.usage.claude_switching {
                                    c.select_claude_account(
                                        Some(ClaudeAccount {
                                            vault_id: id_cl,
                                            app: cg_protocol::VaultAppTarget::ClaudeCodeCli,
                                        }),
                                        cx,
                                    );
                                }
                            });
                        }),
                    ),
                );
            }
            Some(row)
        }
        UsageTab::Codex if !accounts.is_empty() || !unsigned.is_empty() => {
            let mut row = div().flex().flex_wrap().items_center().gap(px(6.));
            let sys_active = active_codex_account.is_none();
            let ctl_sys = ctrl.clone();
            row = row.child(
                action_button(
                    "usage-codex-sys",
                    "本机登录",
                    if sys_active {
                        ButtonKind::Primary
                    } else {
                        ButtonKind::Ghost
                    },
                    true,
                    p,
                )
                .on_mouse_up(
                    MouseButton::Left,
                    cx.listener(move |_, _, _, cx| {
                        ctl_sys.update(cx, |c, cx| c.usage_select_codex(None, cx));
                    }),
                ),
            );
            for a in &accounts {
                let is_cur = active_codex_account.is_some_and(|c| c.id == a.id);
                let ctl = ctrl.clone();
                let id = a.id.clone();
                row = row.child(
                    action_button(
                        gpui::ElementId::Name(format!("usage-codex-v-{}", a.id).into()),
                        a.name.clone(),
                        if is_cur {
                            ButtonKind::Primary
                        } else {
                            ButtonKind::Ghost
                        },
                        true,
                        p,
                    )
                    .on_mouse_up(
                        MouseButton::Left,
                        cx.listener(move |_, _, _, cx| {
                            let id = id.clone();
                            ctl.update(cx, |c, cx| c.usage_select_codex(Some(id), cx));
                        }),
                    ),
                );
            }
            for (id, name) in &unsigned {
                let ctl = ctrl.clone();
                let id = id.clone();
                row = row.child(
                    action_button(
                        gpui::ElementId::Name(format!("usage-signin-{id}").into()),
                        format!("+ {name} · 登录"),
                        ButtonKind::Ghost,
                        true,
                        p,
                    )
                    .on_mouse_up(
                        MouseButton::Left,
                        cx.listener(move |_, _, _, cx| {
                            let id = id.clone();
                            ctl.update(cx, |c, cx| c.usage_sign_in_codex(id, cx));
                        }),
                    ),
                );
            }
            Some(row)
        }
        UsageTab::Antigravity if ag_cards.len() > 1 || !ag_closed.is_empty() => {
            let mut row = div().flex().flex_wrap().items_center().gap(px(6.));
            for a in &ag_cards {
                let is_cur = active_ag_card.is_some_and(|c| c.id == a.id);
                let ctl = ctrl.clone();
                let id = a.id.clone();
                let btn_id = match &a.id {
                    Some(v) => format!("usage-ag-tab-{v}"),
                    None => "usage-ag-tab-sys".into(),
                };
                row = row.child(
                    action_button(
                        gpui::ElementId::Name(btn_id.into()),
                        a.name.clone(),
                        if is_cur {
                            ButtonKind::Primary
                        } else {
                            ButtonKind::Ghost
                        },
                        true,
                        p,
                    )
                    .on_mouse_up(
                        MouseButton::Left,
                        cx.listener(move |_, _, _, cx| {
                            let id = id.clone();
                            ctl.update(cx, |c, cx| c.usage_select_ag(id, cx));
                        }),
                    ),
                );
            }
            for (id, name) in &ag_closed {
                let ctl = ctrl.clone();
                let id = id.clone();
                row = row.child(
                    action_button(
                        gpui::ElementId::Name(format!("usage-ag-open-{id}").into()),
                        format!("{name} · 打开"),
                        ButtonKind::Ghost,
                        true,
                        p,
                    )
                    .on_mouse_up(
                        MouseButton::Left,
                        cx.listener(move |_, _, _, cx| {
                            let id = id.clone();
                            ctl.update(cx, |c, cx| c.usage_open_antigravity(id, cx));
                        }),
                    ),
                );
            }
            Some(row)
        }
        _ => None,
    };

    // Main focused CodexBar detail panel for the active provider.
    let detail_card = match selected_tab {
        UsageTab::Claude => {
            let selected_claude_title = selected_claude.as_ref().map(|selected| {
                let name = ctrl
                    .read(cx)
                    .snapshot
                    .as_deref()
                    .and_then(|s| s.config.vaults.iter().find(|v| v.id == selected.vault_id))
                    .map(|v| v.name.clone())
                    .unwrap_or_else(|| "账号仓已移除".into());
                format!(
                    "Claude · {name} · {}",
                    if selected.app.is_cli() {
                        "Code"
                    } else {
                        "桌面"
                    }
                )
            });
            let login_target_vault: Option<(String, String)> = if claude.snap.is_none() {
                selected_claude
                    .as_ref()
                    .and_then(|s| {
                        enabled_vaults
                            .iter()
                            .find(|(id, _)| *id == s.vault_id)
                            .cloned()
                    })
                    .or_else(|| enabled_vaults.first().cloned())
            } else {
                None
            };
            let claude_footer = if login_target_vault.is_some() || selected_claude.is_some() {
                let mut row = div().flex().flex_wrap().items_center().gap(px(8.));
                if let Some((vid, vname)) = login_target_vault {
                    let ctl = ctrl.clone();
                    row = row.child(
                        action_button(
                            "claude-vault-oauth-login",
                            format!("在「{vname}」登录官方 Claude Code"),
                            ButtonKind::Primary,
                            !ctrl.read(cx).usage.claude_switching,
                            p,
                        )
                        .on_mouse_up(
                            MouseButton::Left,
                            cx.listener(move |_, _, _, cx| {
                                let vid = vid.clone();
                                ctl.update(cx, |c, cx| c.usage_sign_in_claude(vid, cx));
                            }),
                        ),
                    );
                }
                if selected_claude.is_some() {
                    let ctl = ctrl.clone();
                    row = row.child(
                        action_button(
                            "claude-default-usage",
                            "查看本机默认登录额度",
                            ButtonKind::Ghost,
                            !ctrl.read(cx).usage.claude_switching,
                            p,
                        )
                        .on_mouse_up(
                            MouseButton::Left,
                            cx.listener(move |_, _, _, cx| {
                                ctl.update(cx, |c, cx| {
                                    if !c.usage.claude_switching {
                                        c.select_claude_account(None, cx);
                                    }
                                });
                            }),
                        ),
                    );
                }
                Some(row)
            } else {
                None
            };
            render_card(
                Provider::Claude,
                if let Some(title) = selected_claude_title {
                    title
                } else if claude.snap.as_ref().is_some_and(|s| s.via_desktop) {
                    "Claude · 桌面端".into()
                } else if claude.snap.is_some() {
                    "Claude · Code 登录".into()
                } else {
                    Provider::Claude.name().into()
                },
                "claude",
                &claude,
                show_used,
                claude_footer,
                &ctrl,
                p,
                cx,
            )
        }
        UsageTab::Codex => {
            let multi = !accounts.is_empty() || !unsigned.is_empty();
            if let Some(a) = active_codex_account {
                let key = format!("vault-{}", a.id);
                let footer = default_footer(
                    Some(a.id.clone()),
                    default_id.as_deref() == Some(a.id.as_str()),
                    &key,
                    &ctrl,
                    p,
                    cx,
                );
                render_card(
                    Provider::Codex,
                    format!("Codex · {}", a.name),
                    &key,
                    &a.state,
                    show_used,
                    Some(footer),
                    &ctrl,
                    p,
                    cx,
                )
            } else {
                let system_footer = multi
                    .then(|| default_footer(None, default_id.is_none(), "system", &ctrl, p, cx));
                render_card(
                    Provider::Codex,
                    if multi {
                        "Codex · 本机登录".into()
                    } else {
                        Provider::Codex.name().into()
                    },
                    "codex",
                    &codex,
                    show_used,
                    system_footer,
                    &ctrl,
                    p,
                    cx,
                )
            }
        }
        UsageTab::Antigravity => {
            if let Some(a) = active_ag_card {
                let key = match &a.id {
                    Some(id) => format!("ag-{id}"),
                    None => "ag-system".into(),
                };
                render_card(
                    Provider::Antigravity,
                    format!("Antigravity · {}", a.name),
                    &key,
                    &a.state,
                    show_used,
                    Some(muted("本地直读已打开的 Antigravity，不经网络", p)),
                    &ctrl,
                    p,
                    cx,
                )
            } else {
                let note = if let Some(e) = ag_error {
                    e
                } else if ag_loading {
                    "正在查找已打开的 Antigravity…".into()
                } else {
                    "打开 Antigravity 后即可在此查看 Gemini 模型额度（本地读取，不经网络）".into()
                };
                bento_card(p)
                    .p(px(18.))
                    .gap(px(8.))
                    .child(
                        div()
                            .text_size(px(14.5))
                            .font_weight(FontWeight::BOLD)
                            .text_color(rgb(p.text_primary))
                            .child("Antigravity（含 Gemini）"),
                    )
                    .child(muted(note, p))
            }
        }
    };

    // CodexBar-style bottom utility action rows.
    let ctrl_toggle = ctrl.clone();
    let ctrl_refresh = ctrl.clone();
    let ctrl_vaults = ctrl.clone();
    let official_url = match selected_tab {
        UsageTab::Claude => Some(("打开 Claude 官方用量页", "https://claude.ai/settings/usage")),
        UsageTab::Codex => Some((
            "打开 OpenAI 用量页",
            "https://chatgpt.com/codex/settings/usage",
        )),
        UsageTab::Antigravity => None,
    };

    let mut actions_card = bento_card(p)
        .p(px(6.))
        .gap(px(2.))
        .child(codexbar_action_row(
            "usage-act-toggle",
            "icons/ui/eye.svg",
            if show_used {
                "切换为显示剩余百分比"
            } else {
                "切换为显示已使用百分比"
            },
            p,
            cx.listener(move |_, _, _, cx| {
                ctrl_toggle.update(cx, |c, cx| c.usage_toggle_used(cx));
            }),
        ))
        .child(codexbar_action_row(
            "usage-act-refresh",
            "icons/ui/refresh.svg",
            if busy {
                "正在刷新全部额度…"
            } else {
                "立即刷新全部额度（每 5 分钟自动更新）"
            },
            p,
            cx.listener(move |_, _, _, cx| {
                ctrl_refresh.update(cx, |c, cx| c.usage_refresh(cx));
            }),
        ));

    if let Some((label, url)) = official_url {
        actions_card = actions_card.child(codexbar_action_row(
            "usage-act-dashboard",
            "icons/ui/ext.svg",
            label,
            p,
            cx.listener(move |_, _, _, cx| {
                cx.open_url(url);
            }),
        ));
    }

    actions_card = actions_card.child(codexbar_action_row(
        "usage-act-vaults",
        "icons/ui/lock.svg",
        "管理多账号仓与登录切换…",
        p,
        cx.listener(move |_, _, _, cx| {
            ctrl_vaults.update(cx, |c, cx| c.set_nav(NavSection::Vaults, cx));
        }),
    ));

    div()
        .flex()
        .flex_col()
        .items_center()
        .w_full()
        .py(px(4.))
        .child(
            div()
                .flex()
                .flex_col()
                .w_full()
                .max_w(px(560.))
                .gap(px(10.))
                .child(
                    bento_card(p)
                        .p(px(8.))
                        .flex_row()
                        .items_center()
                        .gap(px(8.))
                        .children(provider_tabs),
                )
                .when_some(account_strip, |col, strip| col.child(strip))
                .child(detail_card)
                .child(actions_card),
        )
}

fn codexbar_action_row(
    id: &'static str,
    icon_path: &'static str,
    label: &'static str,
    p: &'static ThemePalette,
    on_click: impl Fn(&gpui::MouseUpEvent, &mut gpui::Window, &mut gpui::App) + 'static,
) -> gpui::Stateful<Div> {
    let hover_bg = p.sidebar_hover_bg;
    div()
        .id(id)
        .flex()
        .items_center()
        .gap(px(9.))
        .px(px(10.))
        .py(px(8.))
        .rounded(px(8.))
        .cursor_pointer()
        .hover(move |s| s.bg(rgb(hover_bg)))
        .on_mouse_up(MouseButton::Left, on_click)
        .child(ui_icon(icon_path, 14.0, p.text_secondary))
        .child(
            div()
                .text_size(px(12.5))
                .text_color(rgb(p.text_primary))
                .child(label),
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use cg_protocol::{AccountVault, MsixIsolationMode};

    #[test]
    fn claude_account_selection_migrates_without_changing_other_preferences() {
        let mut old: Prefs =
            serde_json::from_str(r#"{"show_used":true,"claude_keychain_ok":true}"#).unwrap();
        assert!(old.claude_account.is_none());
        old.claude_account = Some(ClaudeAccount {
            vault_id: "work".into(),
            app: cg_protocol::VaultAppTarget::ClaudeCodeCli,
        });
        let restored: Prefs = serde_json::from_str(&serde_json::to_string(&old).unwrap()).unwrap();
        assert_eq!(restored.claude_account, old.claude_account);
        assert!(restored.show_used && restored.claude_keychain_ok);
        assert!(!restored.claude_desktop_ok);
    }

    fn sample_vault(id: &str, enabled: bool) -> AccountVault {
        AccountVault {
            id: id.into(),
            name: id.into(),
            accent_hex: "#5B69D0".into(),
            enabled,
            pinned_regions: vec!["JP".into()],
            pinned_ips: vec![],
            pinned_asn: None,
            dedicated_proxy_port: Some(7892),
            preferred_mihomo_group: None,
            preferred_mihomo_node: None,
            auto_align_mihomo_on_vault_launch: false,
            min_safety_score: 75,
            cooldown_after_ip_change_secs: 900,
            share_ide_extensions: true,
            msix_isolation_mode: MsixIsolationMode::default(),
        }
    }

    #[test]
    fn auto_refresh_triggers_when_first_snapshot_or_vault_change_arrives() {
        let mut u = UsageCards::new();
        assert!(should_auto_refresh(&u, None, false));
        u.started = true;
        // Same missing snapshot state shouldn't spam refresh.
        assert!(!should_auto_refresh(&u, None, false));

        // First GuardSnapshot arrives after account unlock -> must refresh vaults & Antigravity.
        let mut s = GuardSnapshot::default();
        s.config.vaults.push(sample_vault("work", true));
        let sig1 = VaultSignature::from_snapshot(&s);
        assert!(should_auto_refresh(&u, Some(&sig1), false));

        u.last_vaults = Some(sig1.clone());
        assert!(!should_auto_refresh(&u, Some(&sig1), false));

        // Guard finishes verifying route -> refresh once.
        assert!(should_auto_refresh(&u, Some(&sig1), true));
        u.route_ready = true;
        assert!(!should_auto_refresh(&u, Some(&sig1), true));

        // Adding or toggling a vault triggers a fresh scan.
        s.config.vaults[0].enabled = false;
        let sig2 = VaultSignature::from_snapshot(&s);
        assert!(should_auto_refresh(&u, Some(&sig2), true));
    }
}
