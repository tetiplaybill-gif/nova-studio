//! Overview "AI 用量" cards (Claude + Codex), same layout and behaviour on macOS and Windows.
//! Data and formatting live in `usage.rs`.
use crate::app::{AppController, ConsoleWindowView};
use crate::theme::{BadgeTone, ThemePalette};
use crate::usage::{self, CostTotals, Provider, Snapshot};
use crate::widgets::controls::{
    ButtonKind, action_button, bento_card, spinning_ui_icon, status_pill,
};
use cg_protocol::{AccessLevel, GuardSnapshot, Lifecycle, ProtectionState};
use gpui::{Context, Div, Entity, FontWeight, MouseButton, div, prelude::*, px, relative, rgb};
use serde::{Deserialize, Serialize};
use std::time::Duration;

/// CodexBar's fixed 5-minute cadence.
const REFRESH_SECS: u64 = 300;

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

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
struct Prefs {
    #[serde(default)]
    show_used: bool,
    #[serde(default)]
    claude_keychain_ok: bool,
    #[serde(default)]
    claude_desktop_ok: bool,
}

pub struct UsageCards {
    pub claude: CardState,
    pub codex: CardState,
    pub show_used: bool,
    claude_keychain_ok: bool,
    claude_desktop_ok: bool,
    generation: u64,
    started: bool,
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
            show_used: prefs.show_used,
            claude_keychain_ok: prefs.claude_keychain_ok,
            claude_desktop_ok: prefs.claude_desktop_ok,
            generation: 0,
            started: false,
        }
    }
    fn save(&self) {
        let prefs = Prefs {
            show_used: self.show_used,
            claude_keychain_ok: self.claude_keychain_ok,
            claude_desktop_ok: self.claude_desktop_ok,
        };
        if let (Some(p), Ok(t)) = (prefs_path(), serde_json::to_string(&prefs)) {
            let _ = std::fs::write(p, t);
        }
    }
    fn card_mut(&mut self, p: Provider) -> &mut CardState {
        match p {
            Provider::Claude => &mut self.claude,
            Provider::Codex => &mut self.codex,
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

impl AppController {
    /// Start the periodic refresh once the console is unlocked.
    pub fn usage_ensure_started(&mut self, cx: &mut Context<Self>) {
        if self.usage.started || self.client.is_demo() || !self.account.phase.unlocks_console() {
            return;
        }
        self.usage.started = true;
        self.usage_refresh(cx);
    }

    pub fn usage_refresh(&mut self, cx: &mut Context<Self>) {
        if self.client.is_demo() {
            return;
        }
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
            self.usage.card_mut(provider).loading = true;
            let route = route.clone();
            cx.spawn(async move |this, cx| {
                let (fetched, cost) = cx
                    .background_executor()
                    .spawn(async move {
                        let fetched = route.and_then(|proxy| match provider {
                            Provider::Claude => {
                                usage::fetch_claude(proxy.as_deref(), keychain_ok, desktop_ok)
                            }
                            Provider::Codex => usage::fetch_codex(proxy.as_deref()),
                        });
                        (fetched, usage::scan_costs(provider))
                    })
                    .await;
                let _ = this.update(cx, |c, cx| {
                    if c.usage.generation != generation {
                        return;
                    }
                    let mut stop_desktop = false;
                    let card = c.usage.card_mut(provider);
                    card.loading = false;
                    card.cost = Some(cost);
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

fn render_card(
    provider: Provider,
    state: &CardState,
    show_used: bool,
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
        (err.clone(), true)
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
                                        .child(provider.name()),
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
                                .items_center()
                                .gap(px(6.))
                                .when(state.loading, |d| {
                                    d.child(spinning_ui_icon(
                                        if provider == Provider::Claude {
                                            "usage-spin-claude"
                                        } else {
                                            "usage-spin-codex"
                                        },
                                        "icons/ui/refresh.svg",
                                        11.0,
                                        p.text_muted,
                                        true,
                                    ))
                                })
                                .child(
                                    div()
                                        .text_size(px(11.5))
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
    card
}

/// The full "AI 用量" section for Overview.
pub fn render_usage_section(
    ctrl: Entity<AppController>,
    p: &'static ThemePalette,
    cx: &mut Context<ConsoleWindowView>,
) -> Div {
    let (claude, codex, show_used, busy) = {
        let r = ctrl.read(cx);
        (
            r.usage.claude.clone(),
            r.usage.codex.clone(),
            r.usage.show_used,
            r.usage.claude.loading || r.usage.codex.loading,
        )
    };
    let ctrl_refresh = ctrl.clone();
    let ctrl_toggle = ctrl.clone();
    let claude_card = render_card(Provider::Claude, &claude, show_used, &ctrl, p, cx);
    let codex_card = render_card(Provider::Codex, &codex, show_used, &ctrl, p, cx);
    div()
        .flex()
        .flex_col()
        .gap(px(8.))
        .w_full()
        .child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .gap(px(8.))
                .child(
                    div()
                        .flex()
                        .items_baseline()
                        .gap(px(8.))
                        .child(
                            div()
                                .text_size(px(13.))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(rgb(p.text_primary))
                                .child("AI 用量"),
                        )
                        .child(muted("每 5 分钟刷新 · 经已核验的代理读取", p)),
                )
                .child(
                    div()
                        .flex()
                        .gap(px(8.))
                        .child(
                            action_button(
                                "usage-toggle",
                                if show_used {
                                    "显示剩余"
                                } else {
                                    "显示已使用"
                                },
                                ButtonKind::Ghost,
                                true,
                                p,
                            )
                            .on_mouse_up(
                                MouseButton::Left,
                                cx.listener(move |_, _, _, cx| {
                                    ctrl_toggle.update(cx, |c, cx| c.usage_toggle_used(cx));
                                }),
                            ),
                        )
                        .child(
                            action_button(
                                "usage-refresh",
                                if busy { "正在刷新" } else { "刷新" },
                                ButtonKind::Secondary,
                                !busy,
                                p,
                            )
                            .on_mouse_up(
                                MouseButton::Left,
                                cx.listener(move |_, _, _, cx| {
                                    ctrl_refresh.update(cx, |c, cx| c.usage_refresh(cx));
                                }),
                            ),
                        ),
                ),
        )
        .child(
            div()
                .flex()
                .items_start()
                .gap(px(11.))
                .w_full()
                .child(claude_card)
                .child(codex_card),
        )
}
