//! Account gate: controller actions and the views that lock the console until the user
//! signs in and owns an active residential IP. See `account.rs` for the logic.
use crate::account::{self, Cache, CheckOutcome, Phase, PollOutcome};
use crate::app::{AppController, ConsoleWindowView};
use crate::theme::{BadgeTone, ThemePalette};
use crate::widgets::controls::{
    ButtonKind, action_button, bento_card, card_header, float_shadow, spinning_ui_icon, status_pill,
};
use gpui::{Context, Div, Entity, FontWeight, MouseButton, div, prelude::*, px, rgb};
use std::time::Duration;

/// Gate state held by the controller.
pub struct AccountGate {
    pub phase: Phase,
    pub cache: Option<Cache>,
    pub error: Option<String>,
    pub busy: bool,
    pub(crate) token: Option<String>,
    /// Bumped to cancel an in-flight pairing poll or recheck loop.
    pub(crate) generation: u64,
    /// Whitelist sync is attempted once per check, so a rejected save never loops.
    whitelist_synced_gen: Option<u64>,
}

impl AccountGate {
    pub fn new(demo: bool) -> Self {
        Self {
            phase: if demo { Phase::Ready } else { Phase::Checking },
            cache: None,
            error: None,
            busy: false,
            token: None,
            generation: 0,
            whitelist_synced_gen: None,
        }
    }
    pub fn email(&self) -> Option<&str> {
        self.cache
            .as_ref()
            .map(|c| c.me.account.email.as_str())
            .filter(|e| !e.is_empty())
    }
    pub fn purchase_url(&self) -> String {
        self.cache
            .as_ref()
            .map(|c| c.me.purchase_url.clone())
            .filter(|u| {
                u.starts_with("https://")
                    || u.starts_with("http://127.0.0.1")
                    || u.starts_with("http://localhost")
            })
            .unwrap_or_else(|| format!("{}/?category=proxy", account::base_url()))
    }
}

impl AppController {
    /// Load the saved sign-in (off the UI thread) and start the periodic entitlement check.
    pub fn account_init(&mut self, cx: &mut Context<Self>) {
        if self.client.is_demo() {
            self.account.phase = Phase::Ready;
            return;
        }
        let generation = self.account.generation;
        cx.spawn(async move |this, cx| {
            let (token, cache) = cx
                .background_executor()
                .spawn(async { (account::load_token(), account::load_cache()) })
                .await;
            let _ = this.update(cx, |c, cx| {
                if c.account.generation != generation {
                    return;
                }
                c.account.phase =
                    account::phase_at_launch(token.is_some(), cache.as_ref(), account::now_secs());
                c.account.cache = cache;
                c.account.token = token;
                cx.notify();
                if c.account.token.is_some() {
                    c.account_check(cx);
                }
            });
        })
        .detach();
    }

    /// Ask the website who is signed in and which IPs are active, then reschedule.
    pub fn account_check(&mut self, cx: &mut Context<Self>) {
        let Some(token) = self.account.token.clone() else {
            self.account.phase = Phase::SignedOut;
            cx.notify();
            return;
        };
        self.account.generation += 1;
        let generation = self.account.generation;
        self.account.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let outcome = cx
                .background_executor()
                .spawn(async move { account::check(&token) })
                .await;
            let next = this.update(cx, |c, cx| {
                if c.account.generation != generation {
                    return None;
                }
                c.account.busy = false;
                let now = account::now_secs();
                let phase = account::phase_after_check(c.account.cache.as_ref(), &outcome, now);
                match &outcome {
                    CheckOutcome::Ok(me) => {
                        let auto_ips = c
                            .account
                            .cache
                            .as_ref()
                            .map(|x| x.auto_ips.clone())
                            .unwrap_or_default();
                        let cache = Cache {
                            me: me.clone(),
                            checked_at: now,
                            auto_ips,
                        };
                        account::save_cache(&cache);
                        c.account.cache = Some(cache);
                        c.account.error = None;
                    }
                    CheckOutcome::SignedOut => {
                        c.account.token = None;
                        c.account.cache = None;
                        c.account.error = Some("登录已失效，请重新登录".into());
                        cx.background_executor()
                            .spawn(async {
                                account::delete_token();
                                account::clear_cache();
                            })
                            .detach();
                    }
                    CheckOutcome::Failed(err) => c.account.error = Some(err.clone()),
                }
                c.account.phase = phase;
                c.sync_account_whitelist(cx);
                c.usage_ensure_started(cx);
                cx.notify();
                c.account.token.as_ref().map(|_| match &outcome {
                    CheckOutcome::Ok(me) => me.recheck(),
                    _ => 120,
                })
            });
            if let Ok(Some(wait)) = next {
                cx.background_executor()
                    .timer(Duration::from_secs(wait))
                    .await;
                let _ = this.update(cx, |c, cx| {
                    if c.account.generation == generation {
                        c.account_check(cx);
                    }
                });
            }
        })
        .detach();
    }

    /// Start a browser pairing and wait for the website to approve it.
    pub fn account_sign_in(&mut self, cx: &mut Context<Self>) {
        if self.account.busy {
            return;
        }
        self.account.generation += 1;
        let generation = self.account.generation;
        self.account.busy = true;
        self.account.error = None;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let started = cx
                .background_executor()
                .spawn(async { account::start_pairing() })
                .await;
            let pairing = this.update(cx, |c, cx| {
                if c.account.generation != generation {
                    return None;
                }
                c.account.busy = false;
                match started {
                    Ok(p) => {
                        c.open_url_async(p.verification_uri.clone(), cx);
                        c.account.phase = Phase::Pairing(p.clone());
                        cx.notify();
                        Some(p)
                    }
                    Err(e) => {
                        c.account.error = Some(e);
                        c.account.phase = Phase::SignedOut;
                        cx.notify();
                        None
                    }
                }
            });
            let Ok(Some(pairing)) = pairing else { return };
            loop {
                cx.background_executor()
                    .timer(Duration::from_secs(pairing.interval))
                    .await;
                let still = this
                    .update(cx, |c, _| c.account.generation == generation)
                    .unwrap_or(false);
                if !still {
                    return;
                }
                let p = pairing.clone();
                let polled = cx
                    .background_executor()
                    .spawn(async move {
                        match account::poll_pairing(&p) {
                            PollOutcome::Token(t) => account::save_token(&t)
                                .map(|_| PollOutcome::Token(t))
                                .unwrap_or_else(PollOutcome::Failed),
                            other => other,
                        }
                    })
                    .await;
                match polled {
                    PollOutcome::Pending => continue,
                    PollOutcome::Token(token) => {
                        let _ = this.update(cx, |c, cx| {
                            if c.account.generation != generation {
                                return;
                            }
                            c.account.token = Some(token);
                            c.account.cache = None;
                            c.account.phase = Phase::Checking;
                            c.account_check(cx);
                        });
                        return;
                    }
                    PollOutcome::Failed(msg) => {
                        let _ = this.update(cx, |c, cx| {
                            if c.account.generation != generation {
                                return;
                            }
                            c.account.error = Some(msg);
                            c.account.phase = Phase::SignedOut;
                            cx.notify();
                        });
                        return;
                    }
                }
            }
        })
        .detach();
    }

    pub fn account_cancel_pairing(&mut self, cx: &mut Context<Self>) {
        self.account.generation += 1;
        self.account.busy = false;
        self.account.phase = Phase::SignedOut;
        cx.notify();
    }

    pub fn account_sign_out(&mut self, cx: &mut Context<Self>) {
        self.account.generation += 1;
        let token = self.account.token.take();
        self.account.cache = None;
        self.account.phase = Phase::SignedOut;
        self.account.busy = false;
        self.account.error = None;
        // Whitelist entries stay: removing an IP the proxy still uses would trip the guard.
        cx.background_executor()
            .spawn(async move {
                if let Some(t) = token {
                    account::logout(&t);
                }
                account::delete_token();
                account::clear_cache();
            })
            .detach();
        cx.notify();
    }

    pub fn account_open_purchase(&mut self, cx: &mut Context<Self>) {
        let url = self.account.purchase_url();
        self.open_url_async(url, cx);
    }

    pub fn account_reopen_browser(&mut self, cx: &mut Context<Self>) {
        if let Phase::Pairing(p) = &self.account.phase {
            let url = p.verification_uri.clone();
            self.open_url_async(url, cx);
        }
    }

    /// Keep each target's whitelist in step with the account's active residential IPs.
    pub fn sync_account_whitelist(&mut self, cx: &mut Context<Self>) {
        let Some(cache) = self.account.cache.as_ref() else {
            return;
        };
        if !matches!(self.account.phase, Phase::Ready | Phase::NeedsPurchase) {
            return;
        }
        let active: Vec<String> = cache
            .me
            .entitlement
            .ips
            .iter()
            .map(|i| i.ip.clone())
            .collect();
        // Add-only: an IP is never removed automatically, because a whitelist that no longer
        // matches the live exit would trip the guard and close the user's apps.
        self.apply_account_ips(active, Vec::new(), cx);
    }

    fn apply_account_ips(
        &mut self,
        active: Vec<String>,
        previous: Vec<String>,
        cx: &mut Context<Self>,
    ) {
        if self.account.whitelist_synced_gen == Some(self.account.generation) {
            return;
        }
        let Some(base) = self.base_config_for_patch() else {
            return;
        };
        // Recovery metadata is authoritative: don't widen IP rules while ownership is unknown.
        if self.snapshot.as_ref().is_some_and(|s| {
            s.desktop_accounts.blocked || s.desktop_accounts.pending_vault_id.is_some()
        }) {
            return;
        }
        self.account.whitelist_synced_gen = Some(self.account.generation);
        let claude_binding = self
            .snapshot
            .as_ref()
            .and_then(|snap| snap.desktop_accounts.active_vault_id.as_deref())
            .and_then(|id| base.vaults.iter().find(|v| v.id == id))
            .map(|vault| vault.pinned_ips.clone());
        let mut probe = base.targets.clone();
        if !account::merge_whitelists_with_claude_binding(
            &mut probe,
            &active,
            &previous,
            claude_binding.as_deref(),
        ) {
            if let Some(c) = self.account.cache.as_mut()
                && c.auto_ips != active
            {
                c.auto_ips = active;
                account::save_cache(c);
            }
            return;
        }
        if let Some(c) = self.account.cache.as_mut() {
            c.auto_ips = active.clone();
            account::save_cache(c);
        }
        let msg = format!("已将你的住宅 IP {} 加入白名单", active.join("、"));
        self.save_config_patch_msg(
            move |cfg| {
                account::merge_whitelists_with_claude_binding(
                    &mut cfg.targets,
                    &active,
                    &previous,
                    claude_binding.as_deref(),
                );
            },
            msg,
            cx,
        );
    }
}

// ---------------------------------------------------------------- views

fn title(text: impl Into<gpui::SharedString>, p: &ThemePalette) -> Div {
    div()
        .text_size(px(20.))
        .font_weight(FontWeight::BOLD)
        .text_color(rgb(p.text_primary))
        .child(text.into())
}

fn body(text: impl Into<gpui::SharedString>, p: &ThemePalette) -> Div {
    div()
        .text_size(px(12.5))
        .line_height(px(19.))
        .text_color(rgb(p.text_secondary))
        .child(text.into())
}

fn button(
    (id, label, kind, enabled): (&'static str, &'static str, ButtonKind, bool),
    ctrl: &Entity<AppController>,
    p: &'static ThemePalette,
    cx: &mut Context<ConsoleWindowView>,
    action: fn(&mut AppController, &mut Context<AppController>),
) -> gpui::Stateful<Div> {
    let ctrl = ctrl.clone();
    let b = action_button(id, label, kind, enabled, p);
    if !enabled {
        return b;
    }
    b.on_mouse_up(
        MouseButton::Left,
        cx.listener(move |_, _, _, cx| {
            ctrl.update(cx, action);
        }),
    )
}

/// Full-window lock screen shown while the console is gated.
pub fn render_account_gate(
    ctrl: Entity<AppController>,
    p: &'static ThemePalette,
    cx: &mut Context<ConsoleWindowView>,
) -> gpui::Stateful<Div> {
    let (phase, error, busy, email) = {
        let r = ctrl.read(cx);
        (
            r.account.phase.clone(),
            r.account.error.clone(),
            r.account.busy,
            r.account.email().map(str::to_string),
        )
    };

    let mut card = bento_card(p)
        .id("account-gate-card")
        .w(px(460.))
        .max_w_full()
        .p(px(26.))
        .gap(px(14.))
        .border_color(rgb(p.line_strong))
        .shadow(float_shadow(p))
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(10.))
                .child(
                    div()
                        .text_size(px(13.))
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgb(p.text_muted))
                        .child("NOVA Guard"),
                )
                .when_some(email.clone(), |d, e| {
                    d.child(status_pill(e, BadgeTone::Pass, p))
                }),
        );

    let spinner = |id: &'static str, label: &'static str| {
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .child(spinning_ui_icon(
                id,
                "icons/ui/refresh.svg",
                13.0,
                p.text_secondary,
                true,
            ))
            .child(
                div()
                    .text_size(px(12.))
                    .text_color(rgb(p.text_secondary))
                    .child(label),
            )
    };

    match &phase {
        Phase::Checking | Phase::Ready => {
            card = card
                .child(title("正在验证账户", p))
                .child(spinner("acct-check-spin", "正在连接 NOVA…"));
        }
        Phase::SignedOut => {
            card = card
                .child(title("登录 NOVA Guard", p))
                .child(body(
                    "使用 NOVA 账户登录后即可使用。登录在浏览器中完成，本应用不会接触你的密码。",
                    p,
                ))
                .child(body(
                    "NOVA Guard 需要账户中有有效的住宅 IP。还没有的话，可以先去购买。",
                    p,
                ))
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap(px(10.))
                        .pt(px(4.))
                        .child(button(
                            (
                                "acct-login",
                                if busy {
                                    "正在打开浏览器…"
                                } else {
                                    "在浏览器中登录"
                                },
                                ButtonKind::Primary,
                                !busy,
                            ),
                            &ctrl,
                            p,
                            cx,
                            AppController::account_sign_in,
                        ))
                        .child(button(
                            ("acct-buy", "购买住宅 IP", ButtonKind::Secondary, true),
                            &ctrl,
                            p,
                            cx,
                            AppController::account_open_purchase,
                        )),
                );
        }
        Phase::Pairing(pairing) => {
            card = card
                .child(title("在浏览器中确认登录", p))
                .child(body("已在浏览器中打开授权页面。请确认页面上的配对码与下方一致，然后点击「允许登录」。", p))
                .child(
                    div().flex().justify_center().py(px(10.)).rounded(px(12.)).bg(rgb(p.inset_bg)).border_1().border_color(rgb(p.inset_border))
                        .child(div().text_size(px(30.)).font_weight(FontWeight::BOLD).text_color(rgb(p.text_primary)).child(pairing.user_code.clone())),
                )
                .child(spinner("acct-pair-spin", "等待网站确认…"))
                .child(
                    div().flex().flex_wrap().gap(px(10.))
                        .child(button(("acct-reopen", "重新打开授权页面", ButtonKind::Secondary, true), &ctrl, p, cx, AppController::account_reopen_browser))
                        .child(button(("acct-cancel", "取消", ButtonKind::Ghost, true), &ctrl, p, cx, AppController::account_cancel_pairing)),
                );
        }
        Phase::NeedsPurchase => {
            card = card
                .child(title("需要有效的住宅 IP", p))
                .child(body("你的账户还没有有效的住宅 IP，或已到期。购买或续费后 NOVA Guard 会自动解锁，并把该 IP 加入白名单。", p))
                .child(
                    div().flex().flex_wrap().gap(px(10.)).pt(px(4.))
                        .child(button(("acct-buy2", "购买住宅 IP", ButtonKind::Primary, true), &ctrl, p, cx, AppController::account_open_purchase))
                        .child(button(("acct-refresh", if busy { "正在刷新…" } else { "我已购买，刷新" }, ButtonKind::Secondary, !busy), &ctrl, p, cx, AppController::account_check))
                        .child(button(("acct-out", "退出登录", ButtonKind::Ghost, true), &ctrl, p, cx, AppController::account_sign_out)),
                );
        }
        Phase::Offline(err) => {
            card = card
                .child(title("无法验证账户", p))
                .child(body(format!("{err}。请检查网络后重试。"), p))
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .gap(px(10.))
                        .pt(px(4.))
                        .child(button(
                            (
                                "acct-retry",
                                if busy { "正在重试…" } else { "重试" },
                                ButtonKind::Primary,
                                !busy,
                            ),
                            &ctrl,
                            p,
                            cx,
                            AppController::account_check,
                        ))
                        .child(button(
                            ("acct-out2", "退出登录", ButtonKind::Ghost, true),
                            &ctrl,
                            p,
                            cx,
                            AppController::account_sign_out,
                        )),
                );
        }
    }

    if let Some(err) = error.filter(|_| matches!(phase, Phase::SignedOut | Phase::NeedsPurchase)) {
        card = card.child(
            div()
                .text_size(px(12.))
                .text_color(rgb(p.badge_fail.text))
                .child(err),
        );
    }
    card = card.child(
        div()
            .pt(px(6.))
            .border_t_1()
            .border_color(rgb(p.card_border))
            .child(
                div()
                    .pt(px(10.))
                    .text_size(px(11.))
                    .text_color(rgb(p.text_muted))
                    .child("后台守护不受登录状态影响，会继续保护你的网络出口。"),
            ),
    );

    div()
        .id("account-gate")
        .absolute()
        .inset_0()
        .occlude()
        .on_mouse_down(MouseButton::Left, |_, _, _| {})
        .bg(rgb(p.frame_bg))
        .flex()
        .items_center()
        .justify_center()
        .p(px(20.))
        .child(card)
}

/// Small "NOVA 账户" card for the Updates page: who is signed in, active IPs, sign out.
pub fn render_account_card(
    ctrl: Entity<AppController>,
    p: &'static ThemePalette,
    cx: &mut Context<ConsoleWindowView>,
) -> Div {
    let (email, ips, checked_at, mask) = {
        let r = ctrl.read(cx);
        let c = r.account.cache.as_ref();
        (
            r.account.email().unwrap_or("—").to_string(),
            c.map(|c| c.me.entitlement.ips.clone()).unwrap_or_default(),
            c.map(|c| c.checked_at).unwrap_or(0),
            r.privacy_mask,
        )
    };
    let age = account::now_secs().saturating_sub(checked_at);
    let checked = if checked_at == 0 {
        "尚未验证".to_string()
    } else if age < 120 {
        "刚刚验证".into()
    } else {
        format!("{} 分钟前验证", age / 60)
    };

    let mut list = div().flex().flex_col().gap(px(6.));
    for ip in &ips {
        let until = ip
            .expires_at
            .as_deref()
            .and_then(|s| s.get(..10))
            .map(|d| format!("到期 {d}"))
            .unwrap_or_default();
        list = list.child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .gap(px(8.))
                .child(
                    div()
                        .text_size(px(12.5))
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(rgb(p.text_primary))
                        .child(account_ip_line(&ip.ip, &ip.label, mask)),
                )
                .child(
                    div()
                        .text_size(px(11.))
                        .text_color(rgb(p.text_muted))
                        .child(until),
                ),
        );
    }

    bento_card(p)
        .p(px(16.))
        .gap(px(10.))
        .child(card_header("NOVA 账户", checked, p))
        .child(
            div()
                .text_size(px(13.))
                .text_color(rgb(p.text_primary))
                .child(email),
        )
        .child(list)
        .child(body("你购买的住宅 IP 会自动加入每个目标的白名单。", p))
        .child(
            div()
                .flex()
                .flex_wrap()
                .gap(px(10.))
                .child(button(
                    (
                        "acct-card-buy",
                        "购买或续费住宅 IP",
                        ButtonKind::Secondary,
                        true,
                    ),
                    &ctrl,
                    p,
                    cx,
                    AppController::account_open_purchase,
                ))
                .child(button(
                    ("acct-card-refresh", "刷新", ButtonKind::Ghost, true),
                    &ctrl,
                    p,
                    cx,
                    AppController::account_check,
                ))
                .child(button(
                    ("acct-card-out", "退出登录", ButtonKind::Ghost, true),
                    &ctrl,
                    p,
                    cx,
                    AppController::account_sign_out,
                )),
        )
}

/// One IP row for the account card: the server label often repeats the address
/// ("住宅 IP · 1.2.3.4"), so drop that echo, and honour the 已脱敏 privacy toggle.
fn account_ip_line(ip: &str, label: &str, mask: bool) -> String {
    let ip = ip.trim();
    let label = label
        .split('·')
        .map(str::trim)
        .filter(|part| !part.is_empty() && *part != ip)
        .collect::<Vec<_>>()
        .join(" · ");
    let shown = if mask {
        crate::protocol::mask_ip_str(ip)
    } else {
        ip.to_string()
    };
    if label.is_empty() {
        shown
    } else {
        format!("{shown} · {label}")
    }
}

#[cfg(test)]
mod account_ip_line_tests {
    use super::account_ip_line;

    #[test]
    fn drops_repeated_ip_and_masks_when_private() {
        assert_eq!(
            account_ip_line("173.44.251.164", "住宅 IP · 173.44.251.164", false),
            "173.44.251.164 · 住宅 IP"
        );
        assert_eq!(
            account_ip_line("173.44.251.164", "住宅 IP · 173.44.251.164", true),
            "173.44.*.* · 住宅 IP"
        );
        assert_eq!(account_ip_line("10.0.0.1", "", true), "10.0.*.*");
    }
}
