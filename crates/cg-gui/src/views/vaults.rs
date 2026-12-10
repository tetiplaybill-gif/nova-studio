//! Mode B — Frost Ceramic v5 `多账号主权隔离仓` view (Module M4).
//!
//! Layout:
//! - Vault Sovereignty Header card (total / active count, `+ 新建主权账号仓`)
//! - Collapsible Draft-Isolated Create/Edit Sovereign Vault drawer (backed by `DraftStore.vault_draft`,
//!   100% immune to 1s background snapshot polling, with 1-click「采纳当前实时出口作为基线」)
//! - 2-column Bento grid of Sovereign Account Vault cards showing pinned regions/IPs/ASN, live state
//!   pill, 1-click safe-launch buttons (`Claude`, `Claude Code`, `ChatGPT`, `Codex CLI`, `Antigravity`),
//!   `生成桌面快捷方式`, `停止此仓`, `编辑`, and `删除`.

use crate::app::{ActionScope, AppController, ConsoleWindowView};
use crate::demo::now_unix_secs;
use crate::motion::PageChoreo;
use crate::protocol::{
    AccountVault, MSIX_ISOLATION_MODES, PipeRequest, UiLabelExt, VaultAppTarget, VaultRuntimeState,
    VaultRuntimeStatus, mask_ip_str,
};
use crate::state::format_relative_secs;
use crate::theme::{BadgeTone, ThemePalette};
use crate::views::shared::{
    canonical_agent_label, labeled_field, page_guide_card, switch_row_gated,
};
use crate::widgets::controls::{
    ButtonKind, action_button, bento_card_bloom, icon_action_button, inset_box, mono_tabular,
    segmented_capsule_item, segmented_capsule_track, status_dot, tone_tag,
};
use gpui::{Context, Div, Entity, FontWeight, MouseButton, div, prelude::*, px, rgb};

fn vault_state_tone(state: VaultRuntimeState) -> BadgeTone {
    match state {
        VaultRuntimeState::ActiveRunning => BadgeTone::Pass,
        VaultRuntimeState::Ready => BadgeTone::Muted,
        VaultRuntimeState::CoolingDown => BadgeTone::Warn,
        VaultRuntimeState::EgressMismatch => BadgeTone::Fail,
        VaultRuntimeState::Disabled => BadgeTone::Muted,
    }
}

fn vault_state_label(rt: &VaultRuntimeStatus) -> String {
    match rt.state {
        VaultRuntimeState::ActiveRunning => {
            format!("守护运行中 · {} 进程", rt.running_pids.len().max(1))
        }
        VaultRuntimeState::CoolingDown => {
            let mins = rt.cooldown_remaining_secs / 60;
            let secs = rt.cooldown_remaining_secs % 60;
            format!("换 IP 冷却中 {mins:02}:{secs:02}")
        }
        other => other.label().to_string(),
    }
}

fn desktop_vault_badge(
    desktop: &cg_protocol::desktop_accounts::DesktopAccountsStatus,
    rt: &VaultRuntimeStatus,
    id: &str,
    switching: bool,
    registered: bool,
) -> (BadgeTone, String) {
    if switching {
        return (BadgeTone::Warn, "正在核验并切换 Claude…".into());
    }
    if desktop.blocked {
        return (BadgeTone::Fail, "资料待恢复 · 暂停启动".into());
    }
    if rt.state == VaultRuntimeState::EgressMismatch || rt.state == VaultRuntimeState::CoolingDown {
        return (vault_state_tone(rt.state), vault_state_label(rt));
    }
    if desktop.active_vault_id.as_deref() == Some(id) {
        if desktop.phase == "launch_unconfirmed"
            && rt.state != VaultRuntimeState::ActiveRunning
            && rt.running_pids.is_empty()
        {
            return (BadgeTone::Warn, "资料已就位 · 启动未确认".into());
        }
        if rt.state == VaultRuntimeState::ActiveRunning || !rt.running_pids.is_empty() {
            return (
                BadgeTone::Pass,
                format!("当前账号 · 运行中 ({})", rt.running_pids.len().max(1)),
            );
        }
        return (BadgeTone::Muted, "当前账号 · 已关闭".into());
    }
    if registered && rt.state == VaultRuntimeState::Ready {
        return (BadgeTone::Muted, "资料已封存 · 可切换".into());
    }
    if rt.state == VaultRuntimeState::Ready {
        return (BadgeTone::Muted, "尚未登记 Claude 登录".into());
    }
    (vault_state_tone(rt.state), vault_state_label(rt))
}

fn format_vault_ips(ips: &[String], privacy_mask: bool) -> String {
    if ips.is_empty() {
        return "按地区匹配".into();
    }
    ips.iter()
        .map(|ip| {
            if privacy_mask {
                mask_ip_str(ip)
            } else {
                ip.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn vault_accent_dot_color(accent_hex: &str, p: &ThemePalette) -> u32 {
    let hex = accent_hex.trim().trim_start_matches('#');
    if hex.len() == 6
        && let Ok(val) = u32::from_str_radix(hex, 16)
    {
        return val;
    }
    p.accent_soft_text
}

pub fn render_vaults_page(
    ctrl: Entity<AppController>,
    choreo: PageChoreo,
    p: &'static ThemePalette,
    cx: &mut Context<ConsoleWindowView>,
) -> Div {
    let ctrl_r = ctrl.read(cx);
    let snap = ctrl_r.snapshot.clone();
    let connected = ctrl_r.connected;
    let busy = ctrl_r.busy_action;
    let claude_switch_busy = ctrl_r.is_scope_busy(&ActionScope::ClaudeAccountSwitch);
    let privacy_mask = ctrl_r.privacy_mask;
    let show_drawer = ctrl_r.show_vault_drawer;
    let draft = ctrl_r.drafts.vault_draft.clone();
    let vault_dirty = ctrl_r.drafts.vault_dirty;
    let discard_armed = ctrl_r.is_confirm_armed("vault-discard-draft");
    let validation_err = ctrl_r.drafts.vault_validation_error.clone();
    let mihomo = snap.as_ref().map(|s| s.mihomo.clone()).unwrap_or_default();
    let native_mac = snap.as_ref().is_some_and(|s| s.platform == "macos");
    let desktop = snap
        .as_ref()
        .map(|s| s.desktop_accounts.clone())
        .unwrap_or_default();
    let can_act = connected && !busy;
    let now = now_unix_secs();

    let cfg_vaults: Vec<AccountVault> = snap
        .as_ref()
        .map(|s| s.config.vaults.clone())
        .unwrap_or_default();
    let rt_vaults: Vec<VaultRuntimeStatus> =
        snap.as_ref().map(|s| s.vaults.clone()).unwrap_or_default();

    let total_vaults = cfg_vaults.len().max(rt_vaults.len());
    let active_vaults = rt_vaults
        .iter()
        .filter(|v| v.state == VaultRuntimeState::ActiveRunning)
        .count();
    let active_claude_name = desktop.active_vault_id.as_deref().map(|aid| {
        cfg_vaults
            .iter()
            .find(|v| v.id == aid)
            .map(|v| v.name.clone())
            .unwrap_or_else(|| aid.to_string())
    });

    let dirty_gate_on = snap
        .as_ref()
        .is_some_and(|s| ctrl_r.effective_toggle("vault-dirty-ip", s.config.block_datacenter_asn));
    let ctrl_dirty = ctrl.clone();
    let ctrl_new = ctrl.clone();
    let header_card = bento_card_bloom(p, 17.0, 13.0, choreo.tile(0, 0))
        .flex_1()
        .flex_row()
        .items_center()
        .justify_between()
        .gap(px(12.))
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(3.))
                .min_w(px(0.))
                .flex_1()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .flex_wrap()
                        .gap(px(8.))
                        .child(
                            div()
                                .text_size(px(13.5))
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(rgb(p.text_primary))
                                .child("账号与固定出口"),
                        )
                        .child(tone_tag("按指定 IP 核验", BadgeTone::Muted, p))
                        .child(tone_tag(
                            if dirty_gate_on {
                                "防脏 IP 硬门禁已开"
                            } else {
                                "防脏 IP 门禁未开"
                            },
                            if dirty_gate_on {
                                BadgeTone::Pass
                            } else {
                                BadgeTone::Warn
                            },
                            p,
                        ))
                        .when_some(active_claude_name, |row, name| {
                            row.child(tone_tag(
                                format!("当前 Claude：{name}"),
                                BadgeTone::Pass,
                                p,
                            ))
                        }),
                )
                .child(
                    mono_tabular(format!("一仓一固定 IP · 支持独立隔离浏览器登录防 Cookie/WebRTC 串号 · 已建 {total_vaults} 个空间 · 运行中 {active_vaults} 个"))
                    .truncate()
                    .text_size(px(11.))
                    .text_color(rgb(p.text_secondary)),
                ),
        )
        .child(
            div()
                .flex()
                .items_center()
                .flex_shrink_0()
                .gap(px(8.))
                .child(
                    action_button(
                        "vault-dirty-gate-toggle",
                        if dirty_gate_on {
                            "防脏 IP：已开"
                        } else {
                            "开启防脏 IP 门禁"
                        },
                        if dirty_gate_on {
                            ButtonKind::Secondary
                        } else {
                            ButtonKind::Ghost
                        },
                        can_act,
                        p,
                    )
                    .when(can_act, |b| {
                        b.on_mouse_up(
                            MouseButton::Left,
                            cx.listener(move |_, _, _, cx| {
                                let next = !dirty_gate_on;
                                ctrl_dirty.update(cx, |c, cx| {
                                    c.save_toggle_patch(
                                        "vault-dirty-ip",
                                        next,
                                        move |x| x.block_datacenter_asn = next,
                                        if next {
                                            "防脏 IP 硬门禁已开启：机房/代理池/高滥用 IP 无法切号或启动"
                                        } else {
                                            "已关闭防脏 IP 硬门禁"
                                        },
                                        cx,
                                    );
                                });
                            }),
                        )
                    }),
                )
                .child(
                    icon_action_button(
                        "vault-open-new",
                        "icons/ui/plus.svg",
                        if show_drawer && !draft.editing_existing {
                            "收起表单"
                        } else {
                            "新建账号空间"
                        },
                        ButtonKind::Primary,
                        connected,
                        p,
                    )
                    .when(connected, |b| {
                        b.on_mouse_up(
                            MouseButton::Left,
                            cx.listener(move |_, _, _, cx| {
                                ctrl_new.update(cx, |c, cx| {
                                    if c.show_vault_drawer && !c.drafts.vault_draft.editing_existing
                                    {
                                        c.close_vault_drawer(cx);
                                    } else {
                                        c.open_new_vault_drawer(cx);
                                    }
                                });
                            }),
                        )
                    }),
                ),
        );

    // Inline Create/Edit Draft-Isolated Form Drawer
    let drawer_el = show_drawer.then(|| {
        let inputs = &ctrl.read(cx).inputs;
        let in_id = inputs.vault_id.clone();
        let in_name = inputs.vault_name.clone();
        let in_regions = inputs.vault_regions.clone();
        let in_ips = inputs.vault_ips.clone();
        let in_asn = inputs.vault_asn.clone();
        let in_port = inputs.vault_proxy_port.clone();
        let in_group = inputs.vault_mihomo_group.clone();
        let in_node = inputs.vault_mihomo_node.clone();
        let in_score = inputs.vault_min_score.clone();
        let in_cool = inputs.vault_cooldown.clone();

        let ctrl_adopt = ctrl.clone();
        let ctrl_adopt_strict = ctrl.clone();
        let ctrl_save = ctrl.clone();
        let ctrl_cancel = ctrl.clone();
        let ctrl_share = ctrl.clone();
        let ctrl_align = ctrl.clone();
        let ctrl_enabled = ctrl.clone();
        let is_saving = ctrl
            .read(cx)
            .is_scope_busy(&ActionScope::VaultOp(draft.id.clone()));

        let msix_items = MSIX_ISOLATION_MODES.into_iter().map(|mode| {
            let active = draft.msix_isolation_mode == mode;
            let ctrl_m = ctrl.clone();
            segmented_capsule_item(
                gpui::ElementId::Name(format!("vault-msix-{mode:?}").into()),
                mode.label(),
                active,
                p,
            )
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(move |_, _, _, cx| {
                    ctrl_m.update(cx, |c, cx| {
                        c.drafts.vault_draft.msix_isolation_mode = mode;
                        c.drafts.vault_dirty = true;
                        cx.notify();
                    });
                }),
            )
        });

        let accent_swatches = [
            ("#5B69D0", "星靛"),
            ("#16A34A", "翠绿"),
            ("#2B4F8D", "深蓝"),
            ("#D97706", "琥珀"),
            ("#DC2626", "朱红"),
        ]
        .into_iter()
        .map(|(hex, lbl)| {
            let active = draft.accent_hex.eq_ignore_ascii_case(hex);
            let ctrl_a = ctrl.clone();
            let dot_col = vault_accent_dot_color(hex, p);
            div()
                .id(gpui::ElementId::Name(format!("vault-accent-{hex}").into()))
                .cursor_pointer()
                .flex()
                .items_center()
                .gap(px(5.))
                .h(px(26.))
                .px(px(9.))
                .rounded(px(7.))
                .bg(rgb(if active {
                    p.accent_soft_bg
                } else {
                    p.inset_bg
                }))
                .border_1()
                .border_color(rgb(if active {
                    p.accent_soft_border
                } else {
                    p.card_border
                }))
                .text_size(px(11.))
                .font_weight(if active {
                    FontWeight::SEMIBOLD
                } else {
                    FontWeight::MEDIUM
                })
                .text_color(rgb(if active {
                    p.accent_soft_text
                } else {
                    p.text_secondary
                }))
                .child(status_dot(dot_col, 7.0))
                .child(lbl)
                .on_mouse_up(
                    MouseButton::Left,
                    cx.listener(move |_, _, _, cx| {
                        ctrl_a.update(cx, |c, cx| {
                            c.drafts.vault_draft.accent_hex = hex.into();
                            c.drafts.vault_dirty = true;
                            cx.notify();
                        });
                    }),
                )
        });

        bento_card_bloom(p, 17.0, 14.0, choreo.tile(0, 1))
            .w_full()
            .gap(px(10.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(10.))
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap(px(2.))
                            .child(
                                div()
                                    .flex()
                                    .items_center()
                                    .gap(px(8.))
                                    .child(
                                        div()
                                            .text_size(px(13.))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(rgb(p.text_primary))
                                            .child(if draft.editing_existing {
                                                "编辑账号防封空间"
                                            } else {
                                                "新建账号防封空间"
                                            }),
                                    )
                                    .when(vault_dirty, |row| {
                                        row.child(tone_tag("未保存", BadgeTone::Warn, p))
                                    }),
                            )
                            .child(
                                div()
                                    .text_size(px(10.5))
                                    .text_color(rgb(p.text_muted))
                                    .child(if cfg!(target_os = "macos") { "按 Esc 关闭、⌘S 保存；推荐使用「绑定当前节点地区」避免动态节点换 IP 被误拦。" } else { "按 Esc 关闭、Ctrl+S 保存；推荐使用「绑定当前节点地区」避免动态节点换 IP 被误拦。" }),
                            ),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .flex_shrink_0()
                            .gap(px(6.))
                            .child(
                                icon_action_button(
                                    "vault-adopt-egress",
                                    "icons/ui/globe.svg",
                                    "一键绑定当前节点地区（推荐）",
                                    ButtonKind::Primary,
                                    connected,
                                    p,
                                )
                                .h(px(28.))
                                .when(connected, |b| {
                                    b.on_mouse_up(
                                        MouseButton::Left,
                                        cx.listener(move |_, _, _, cx| {
                                            ctrl_adopt.update(cx, |c, cx| {
                                                c.adopt_egress_into_vault_draft(cx);
                                            });
                                        }),
                                    )
                                }),
                            )
                            .child(
                                action_button(
                                    "vault-adopt-strict-ip",
                                    "严格绑定当前静态 IP",
                                    ButtonKind::Secondary,
                                    connected,
                                    p,
                                )
                                .h(px(28.))
                                .when(connected, |b| {
                                    b.on_mouse_up(
                                        MouseButton::Left,
                                        cx.listener(move |_, _, _, cx| {
                                            ctrl_adopt_strict.update(cx, |c, cx| {
                                                c.adopt_egress_strict_ip_into_vault_draft(cx);
                                            });
                                        }),
                                    )
                                }),
                            ),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_row()
                    .gap(px(10.))
                    .child(if draft.editing_existing {
                        div()
                            .flex()
                            .flex_col()
                            .flex_1()
                            .min_w(px(0.))
                            .gap(px(4.))
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(rgb(p.text_secondary))
                                    .child("隔离仓 ID（创建后固定防克隆）"),
                            )
                            .child(
                                inset_box(p)
                                    .h(px(32.))
                                    .px(px(10.))
                                    .justify_center()
                                    .child(
                                        mono_tabular(format!("{}（已锁定）", draft.id))
                                            .truncate()
                                            .text_size(px(11.5))
                                            .text_color(rgb(p.text_muted)),
                                    ),
                            )
                    } else {
                        labeled_field("隔离仓 ID (a-z/0-9/-/_)", in_id, p)
                    })
                    .child(labeled_field("显示名称", in_name, p))
                    .child(labeled_field("锁定地区 (ISO-2 如 US, JP)", in_regions, p)),
            )
            .child(
                div()
                    .flex()
                    .flex_row()
                    .gap(px(10.))
                    .child(labeled_field("锁定静态 IP / CIDR（可选）", in_ips, p))
                    .child(labeled_field("锁定 ASN（如 7922，可选）", in_asn, p))
                    .child(labeled_field("独立代理端口（可选）", in_port, p)),
            )
            .child(
                div()
                    .flex()
                    .flex_row()
                    .gap(px(10.))
                    .child(labeled_field("关联 Mihomo 策略组（可选）", in_group, p))
                    .child(labeled_field("偏好 Mihomo 节点（可选）", in_node, p))
                    .child(labeled_field("最低安全分 (0-100)", in_score, p))
                    .child(labeled_field("换 IP 冷却秒数", in_cool, p)),
            )
            .when(
                mihomo.available
                    || !mihomo.candidates.is_empty()
                    || !mihomo.active_group.is_empty(),
                |card| {
                    let active_grp = mihomo.active_group.trim().to_string();
                    let active_nd = mihomo.active_node.trim().to_string();
                    let can_adopt_cur = !active_grp.is_empty() || !active_nd.is_empty();
                    let ctrl_adopt_mh = ctrl.clone();
                    let grp_for_cur = (!active_grp.is_empty()).then(|| active_grp.clone());
                    let nd_for_cur = (!active_nd.is_empty()).then(|| active_nd.clone());

                    let node_chips =
                        mihomo
                            .candidates
                            .iter()
                            .take(12)
                            .enumerate()
                            .map(|(n_idx, cand)| {
                                let selected_node =
                                    draft.preferred_mihomo_node.trim() == cand.name.trim();
                                let cname = cand.name.clone();
                                let grp_auto = (!active_grp.is_empty()
                                    && draft.preferred_mihomo_group.trim().is_empty())
                                .then(|| active_grp.clone());
                                let ctrl_chip = ctrl.clone();
                                let chip_hover = p.sidebar_hover_bg;
                                let (delay_txt, delay_col) = match cand.delay_ms.filter(|&d| d > 0)
                                {
                                    None => ("--".to_string(), p.text_muted),
                                    Some(d) if d <= 200 => (format!("{d}ms"), p.badge_pass.text),
                                    Some(d) if d <= 450 => (format!("{d}ms"), p.badge_warn.text),
                                    Some(d) => (format!("{d}ms"), p.badge_fail.text),
                                };
                                div()
                                    .id(gpui::ElementId::Name(
                                        format!("vault-mh-node-{n_idx}").into(),
                                    ))
                                    .cursor_pointer()
                                    .flex()
                                    .items_center()
                                    .gap(px(4.5))
                                    .px(px(8.))
                                    .py(px(3.5))
                                    .rounded(px(7.))
                                    .bg(rgb(if selected_node {
                                        p.accent_soft_bg
                                    } else {
                                        p.card_bg
                                    }))
                                    .border_1()
                                    .border_color(rgb(if selected_node {
                                        p.accent_soft_border
                                    } else {
                                        p.card_border
                                    }))
                                    .hover(move |s| s.bg(rgb(chip_hover)))
                                    .text_size(px(10.5))
                                    .font_weight(if selected_node {
                                        FontWeight::SEMIBOLD
                                    } else {
                                        FontWeight::MEDIUM
                                    })
                                    .text_color(rgb(if selected_node {
                                        p.accent_soft_text
                                    } else {
                                        p.text_primary
                                    }))
                                    .child(cand.name.clone())
                                    .child(
                                        mono_tabular(delay_txt)
                                            .text_size(px(9.5))
                                            .text_color(rgb(delay_col)),
                                    )
                                    .on_mouse_up(
                                        MouseButton::Left,
                                        cx.listener(move |_, _, _, cx| {
                                            let g = grp_auto.clone();
                                            let n = cname.clone();
                                            ctrl_chip.update(cx, |c, cx| {
                                                c.set_vault_mihomo_selection(g, Some(n), cx);
                                            });
                                        }),
                                    )
                            });

                    card.child(
                        inset_box(p)
                            .px(px(11.))
                            .py(px(8.))
                            .gap(px(6.))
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
                                            .min_w(px(0.))
                                            .flex_1()
                                            .child(status_dot(p.badge_pass.dot, 5.5))
                                            .child(
                                                div()
                                                    .truncate()
                                                    .text_size(px(11.))
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(rgb(p.text_secondary))
                                                    .child(format!(
                                                        "Mihomo 点选（免手输 Emoji 节点名）· 当前 {} → {}",
                                                        if active_grp.is_empty() {
                                                            "策略组"
                                                        } else {
                                                            &active_grp
                                                        },
                                                        if active_nd.is_empty() {
                                                            "未识别"
                                                        } else {
                                                            &active_nd
                                                        }
                                                    )),
                                            ),
                                    )
                                    .when(can_adopt_cur, |row| {
                                        row.child(
                                            action_button(
                                                "vault-adopt-mihomo-cur",
                                                "采纳当前节点",
                                                ButtonKind::Secondary,
                                                true,
                                                p,
                                            )
                                            .h(px(24.))
                                            .px(px(8.5))
                                            .text_size(px(10.5))
                                            .on_mouse_up(
                                                MouseButton::Left,
                                                cx.listener(move |_, _, _, cx| {
                                                    let g = grp_for_cur.clone();
                                                    let n = nd_for_cur.clone();
                                                    ctrl_adopt_mh.update(cx, |c, cx| {
                                                        c.set_vault_mihomo_selection(g, n, cx);
                                                        c.set_toast(
                                                            "已采纳当前 Mihomo 策略组与活跃节点",
                                                            true,
                                                            cx,
                                                        );
                                                    });
                                                }),
                                            ),
                                        )
                                    }),
                            )
                            .when(!mihomo.candidates.is_empty(), |box_d| {
                                box_d.child(
                                    div().flex().flex_wrap().gap(px(5.5)).children(node_chips),
                                )
                            }),
                    )
                },
            )
            .child(
                div()
                    .flex()
                    .flex_row()
                    .items_center()
                    .justify_between()
                    .gap(px(14.))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .flex_wrap()
                            .gap(px(6.))
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(rgb(p.text_muted))
                                    .child("色标"),
                            )
                            .children(accent_swatches),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(rgb(p.text_muted))
                                    .child("商店版 Claude 防串号保护"),
                            )
                            .child(
                                div()
                                    .w(px(280.))
                                    .child(segmented_capsule_track(p).children(msix_items)),
                            ),
                    ),
            )
            .child(
                inset_box(p)
                    .px(px(12.))
                    .py(px(4.))
                    .child(
                        switch_row_gated(
                            "vault-sw-enabled",
                            "启用此主权隔离仓",
                            "停用后将禁止从此仓拉起任何客户端",
                            draft.enabled,
                            true,
                            p,
                            cx.listener(move |_, _, _, cx| {
                                ctrl_enabled.update(cx, |c, cx| {
                                    c.drafts.vault_draft.enabled = !c.drafts.vault_draft.enabled;
                                    c.drafts.vault_dirty = true;
                                    cx.notify();
                                });
                            }),
                        )
                        .border_b_1()
                        .border_color(rgb(p.card_border)),
                    )
                    .child(
                        switch_row_gated(
                            "vault-sw-share-ext",
                            "共享宿主机 IDE 扩展目录",
                            "Antigravity 等 IDE 复用插件本体但物理隔离登录态与机器码",
                            draft.share_ide_extensions,
                            true,
                            p,
                            cx.listener(move |_, _, _, cx| {
                                ctrl_share.update(cx, |c, cx| {
                                    c.drafts.vault_draft.share_ide_extensions =
                                        !c.drafts.vault_draft.share_ide_extensions;
                                    c.drafts.vault_dirty = true;
                                    cx.notify();
                                });
                            }),
                        )
                        .border_b_1()
                        .border_color(rgb(p.card_border)),
                    )
                    .child(switch_row_gated(
                        "vault-sw-auto-mihomo",
                        "启动时自动对齐 Mihomo 节点（默认关闭）",
                        "显式开启后，拉起此仓前将请求本地 Mihomo API 切至偏好节点",
                        draft.auto_align_mihomo_on_vault_launch,
                        true,
                        p,
                        cx.listener(move |_, _, _, cx| {
                            ctrl_align.update(cx, |c, cx| {
                                c.drafts.vault_draft.auto_align_mihomo_on_vault_launch =
                                    !c.drafts.vault_draft.auto_align_mihomo_on_vault_launch;
                                c.drafts.vault_dirty = true;
                                cx.notify();
                            });
                        }),
                    )),
            )
            .when_some(validation_err, |card, err| {
                card.child(
                    div()
                        .px(px(10.))
                        .py(px(7.))
                        .rounded(px(8.))
                        .bg(gpui::rgba(p.badge_fail.bg))
                        .border_1()
                        .border_color(gpui::rgba(p.hero_tripped.border))
                        .text_size(px(11.5))
                        .text_color(rgb(p.badge_fail.text))
                        .child(err),
                )
            })
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_end()
                    .gap(px(8.))
                    .child(
                        action_button(
                            "vault-cancel-btn",
                            if vault_dirty && discard_armed {
                                "确认放弃修改"
                            } else {
                                "取消"
                            },
                            if vault_dirty && discard_armed {
                                ButtonKind::DangerSoft
                            } else {
                                ButtonKind::Secondary
                            },
                            true,
                            p,
                        )
                        .on_mouse_up(
                            MouseButton::Left,
                            cx.listener(move |_, _, _, cx| {
                                ctrl_cancel.update(cx, |c, cx| c.close_vault_drawer(cx));
                            }),
                        ),
                    )
                    .child(
                        action_button(
                            "vault-save-btn",
                            if is_saving { "保存中…" } else { "保存隔离仓" },
                            ButtonKind::Primary,
                            can_act && !is_saving,
                            p,
                        )
                        .when(can_act && !is_saving, |b| {
                            b.on_mouse_up(
                                MouseButton::Left,
                                cx.listener(move |_, _, _, cx| {
                                    ctrl_save.update(cx, |c, cx| c.save_vault_draft(cx));
                                }),
                            )
                        }),
                    ),
            )
    });

    // Build 2-column Bento grid of Sovereign Account Vault cards
    let mut vault_cards: Vec<Div> = cfg_vaults
        .iter()
        .enumerate()
        .map(|(idx, v)| {
            let rt = rt_vaults
                .iter()
                .find(|r| r.id == v.id)
                .cloned()
                .unwrap_or_else(|| VaultRuntimeStatus {
                    id: v.id.clone(),
                    name: v.name.clone(),
                    accent_hex: v.accent_hex.clone(),
                    state: if v.enabled {
                        VaultRuntimeState::Ready
                    } else {
                        VaultRuntimeState::Disabled
                    },
                    egress_matches_contract: true,
                    ..VaultRuntimeStatus::default()
                });
            let is_desktop_active = desktop.active_vault_id.as_deref() == Some(v.id.as_str());
            let is_desktop_registered = desktop
                .accounts
                .iter()
                .any(|a| a.vault_id == v.id && a.registered);
            let is_running =
                rt.state == VaultRuntimeState::ActiveRunning || !rt.running_pids.is_empty();
            let (tone, pill_txt) = desktop_vault_badge(
                &desktop, &rt, &v.id, claude_switch_busy, is_desktop_registered,
            );
            let dot_col = vault_accent_dot_color(&v.accent_hex, p);
            let del_key = format!("vault-del-{}", v.id);
            let del_armed = ctrl.read(cx).is_confirm_armed(&del_key);

            let region_str = if v.pinned_regions.is_empty() {
                "不限合规国".into()
            } else {
                v.pinned_regions.join(" / ")
            };
            let ip_str = format_vault_ips(&v.pinned_ips, privacy_mask);
            let asn_str = v
                .pinned_asn
                .map(|a| format!("AS{a}"))
                .unwrap_or_else(|| "自动纯净度".into());
            let mihomo_str = v
                .preferred_mihomo_node
                .as_deref()
                .map(|n| {
                    if v.auto_align_mihomo_on_vault_launch {
                        format!("{n} (自动对齐)")
                    } else {
                        format!("{n} (仅核验)")
                    }
                })
                .unwrap_or_else(|| "默认全局通道".into());

            // A vault with processes running is active right now even if no exit probe has
            // been recorded yet; "尚未检测 / 尚未活跃" next to "运行中" read as a contradiction.
            let running_now = !rt.running_apps.is_empty();
            let last_seen = if rt.last_active_at.is_none() && running_now {
                "正在运行".to_string()
            } else {
                format_relative_secs(rt.last_active_at, now)
            };
            let last_exit = match (rt.last_country.as_deref(), rt.last_ip_masked.as_deref()) {
                (Some(cc), Some(ip)) => format!("{cc} · {ip}"),
                (Some(cc), None) => cc.to_string(),
                _ if running_now => "等待出口核验".into(),
                _ => "尚未活跃".into(),
            };

            let mihomo_can_align = v.auto_align_mihomo_on_vault_launch
                && v.preferred_mihomo_group.as_deref().is_some_and(|g| !g.trim().is_empty())
                && v.preferred_mihomo_node
                    .as_deref()
                    .is_some_and(|n| !n.trim().is_empty());
            let launch_targets = [
                (VaultAppTarget::ClaudeDesktop, "Claude"),
                (VaultAppTarget::ClaudeCodeCli, "Claude Code"),
                (VaultAppTarget::ChatgptDesktop, "ChatGPT"),
                (VaultAppTarget::CodexCli, "Codex CLI"),
                (VaultAppTarget::AntigravityIde, "Antigravity"),
            ];
            let can_launch_vault = can_act
                && v.enabled
                && rt.state != VaultRuntimeState::CoolingDown
                && (rt.state != VaultRuntimeState::EgressMismatch || mihomo_can_align);
            let can_switch_claude = can_act
                && v.enabled
                && rt.state != VaultRuntimeState::CoolingDown
                && !v.pinned_ips.is_empty();

            let switch_buttons = [
                (
                    VaultAppTarget::ClaudeDesktop,
                    if desktop.pending_vault_id.as_deref() == Some(v.id.as_str()) {
                        "继续恢复此 Claude 账号"
                    } else if is_desktop_active {
                        "重新打开此 Claude 账号"
                    } else if is_desktop_registered {
                        "切换到此 Claude 账号"
                    } else if desktop.active_vault_id.is_none() {
                        "登记本机当前 Claude 到此仓"
                    } else {
                        "首次切入并登录此 Claude 账号"
                    },
                    "Claude 桌面窗口",
                ),
                (VaultAppTarget::ClaudeCodeCli, "切换 Claude Code", "Claude Code 终端任务"),
            ].into_iter().filter(|(target, _, _)| !native_mac || *target != VaultAppTarget::ClaudeDesktop).map(|(target, label, closing)| {
                let ctl = ctrl.clone();
                let id = v.id.clone();
                let name = v.name.clone();
                let key = format!("claude-switch-{}-{target:?}", v.id);
                let armed = ctrl.read(cx).is_confirm_armed(&key);
                let available = if target == VaultAppTarget::ClaudeDesktop {
                    can_switch_claude && (!desktop.blocked || desktop.pending_vault_id.as_deref() == Some(v.id.as_str()))
                } else {
                    can_launch_vault && !v.pinned_ips.is_empty()
                };
                let btn_kind = if armed {
                    ButtonKind::Danger
                } else if target == VaultAppTarget::ClaudeDesktop && !is_desktop_active {
                    ButtonKind::Primary
                } else {
                    ButtonKind::Secondary
                };
                action_button(
                    gpui::ElementId::Name(key.clone().into()),
                    if armed { "确认退出旧窗口并切换" } else { label },
                    btn_kind,
                    available, p,
                ).h(px(34.)).px(px(12.)).text_size(px(11.5))
                    .when(available, |b| b.on_mouse_up(MouseButton::Left, cx.listener(move |_, _, _, cx| {
                        ctl.update(cx, |c, cx| {
                            if c.arm_or_consume_confirm(&key, cx) {
                                c.send_request_msg(PipeRequest::SwitchClaudeAccount {
                                    vault_id: id.clone(), app: target, confirmed: true,
                                }, None, cx);
                            } else {
                                c.set_toast(format!("先保存任务：再次点击会退出所有已打开的{closing}，自动封存上一账号资料并核验绑定 IP 后打开「{name}」。其他类型客户端不会被关闭。"), false, cx);
                            }
                        });
                    })))
            });

            let win_desktop_strip = (!native_mac).then(|| {
                let (title, hint, title_col) = if desktop.blocked {
                    ("Claude 桌面 · 资料恢复未完成", desktop.message.as_str(), p.badge_fail.text)
                } else if is_desktop_active && !is_running && desktop.phase == "launch_unconfirmed" {
                    ("Claude 桌面 · 启动待核验", desktop.message.as_str(), p.accent_soft_text)
                } else if is_desktop_active && is_running {
                    (
                        "Claude 桌面 · 进程运行中（请核对登录账号）",
                        "运行中只代表客户端进程已确认；首次请在 Claude 中核对账号，登录过期时仍需本人验证。",
                        p.badge_pass.text,
                    )
                } else if is_desktop_active {
                    (
                        "Claude 桌面 · 当前已切入此空间",
                        "官方 Claude 资料目录当前归属此空间，点击下方按钮即可直接重新打开。",
                        p.accent_soft_text,
                    )
                } else if is_desktop_registered {
                    (
                        "Claude 桌面 · 资料已安全封存",
                        "切换至此空间时会自动关闭当前 Claude、封存旧资料并还原此空间登录态。",
                        p.text_primary,
                    )
                } else {
                    (
                        "Claude 桌面 · 尚未切入",
                        "先把本机当前登录登记到账号 A；关闭 Claude 并切换 VPN 到账号 B 的绑定 IP，再切入 B 首次登录。不要在 A 中退出登录。",
                        p.text_secondary,
                    )
                };
                inset_box(p)
                    .px(px(10.))
                    .py(px(7.))
                    .gap(px(2.5))
                    .child(
                        div()
                            .text_size(px(11.5))
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(title_col))
                            .child(title),
                    )
                    .child(
                        div()
                            .text_size(px(10.5))
                            .text_color(rgb(p.text_muted))
                            .child(hint.to_owned()),
                    )
            });

            let desktop_controls = native_mac.then(|| {
                use cg_protocol::desktop_accounts::DesktopAccountAction as Act;
                let active=desktop.active_vault_id.as_deref()==Some(v.id.as_str());
                let registered=desktop.accounts.iter().any(|a|a.vault_id==v.id && a.registered);
                let mut actions=Vec::new();
                if desktop.active_vault_id.is_none() { actions.push((Act::RegisterCurrent,"登记当前 Claude")); }
                else { actions.push((Act::Switch,if active {"核验并打开桌面账号"} else {"切换桌面账号"})); }
                if active && desktop.pending_vault_id.is_some() { actions.push((Act::ConfirmLogin,"确认已登录")); }
                if registered && desktop.pending_vault_id.is_some() { actions.push((Act::RestorePrevious,"恢复原账号")); }
                let buttons=actions.into_iter().map(|(action,label)| {
                    let ctl=ctrl.clone(); let id=v.id.clone();
                    let key=format!("native-claude-{}-{action:?}",v.id);
                    let armed=ctrl.read(cx).is_confirm_armed(&key);
                    let enabled=can_act && v.enabled && !v.pinned_ips.is_empty();
                    action_button(gpui::ElementId::Name(key.clone().into()),if armed {"确认关闭窗口并核验"} else {label},
                        if armed {ButtonKind::Danger} else {ButtonKind::Secondary},enabled,p)
                        .min_h(px(36.)).px(px(12.)).text_size(px(11.5))
                        .when(enabled,|b| b.on_mouse_up(MouseButton::Left,cx.listener(move |_,_,_,cx| {
                            ctl.update(cx,|c,cx| {
                                if c.arm_or_consume_confirm(&key,cx) {
                                    c.send_request_msg(PipeRequest::ClaudeDesktopAccount{vault_id:id.clone(),action,confirmed:true},None,cx);
                                } else {
                                    c.set_toast("请先保存任务：再次点击将关闭 Claude 的全部桌面窗口。只有实际公网出口与本仓设置的 IP 一致，才会登记或恢复资料并打开客户端。首次登录请在 Claude 完成，随后确认。",false,cx);
                                }
                            });
                        })))
                });
                inset_box(p).gap(px(8.)).child(div().text_size(px(12.)).font_weight(FontWeight::SEMIBOLD)
                    .child(if active {"Claude 桌面 · 当前资料"} else if registered {"Claude 桌面 · 资料已封存"} else {"Claude 桌面 · 尚未登记"}))
                    .when(active || desktop.pending_vault_id.as_deref()==Some(v.id.as_str()),|c| c.child(
                        div().text_size(px(11.)).text_color(rgb(if desktop.blocked {p.badge_warn.text} else {p.text_secondary})).child(desktop.message.clone())))
                    .child(div().flex().flex_wrap().gap(px(6.)).children(buttons))
                    .when(active || desktop.active_vault_id.is_none(), |c| c
                        .child(div().text_size(px(11.)).text_color(rgb(p.text_secondary)).child("先登记当前账号。切换时先点按钮关闭 Claude，再在现有 VPN 切到此仓的固定 IP 后重试；只有核验通过才恢复资料并更新 Claude 白名单。"))
                    .child(div().text_size(px(11.)).text_color(rgb(p.text_muted)).child("切换期间请勿从 Dock 另开 Claude。此功能核验受管启动；未安装系统网络扩展时，外部手动启动仅能由轮询发现后关闭。")))
            });

            let bind_ip_btn = v.pinned_ips.is_empty().then(|| {
                let ctrl_b = ctrl.clone();
                let vid_b = v.id.clone();
                action_button(
                    gpui::ElementId::Name(format!("vault-bind-ip-{}", v.id).into()),
                    "点此填写绑定出口 IP",
                    ButtonKind::Primary,
                    connected,
                    p,
                )
                .h(px(34.))
                .px(px(12.))
                .text_size(px(11.5))
                .when(connected, |b| {
                    b.on_mouse_up(
                        MouseButton::Left,
                        cx.listener(move |_, _, _, cx| {
                            let id = vid_b.clone();
                            ctrl_b.update(cx, |c, cx| {
                                c.open_edit_vault_drawer(&id, cx);
                            });
                        }),
                    )
                })
            });

            let launch_btns = launch_targets.into_iter().filter(|(target, _)| {
                *target != VaultAppTarget::ClaudeDesktop
            }).map(|(target, label)| {
                let ctrl_l = ctrl.clone();
                let vid = v.id.clone();
                let btn_lbl = if rt.state == VaultRuntimeState::EgressMismatch
                    && mihomo_can_align
                    && target == VaultAppTarget::ClaudeDesktop
                {
                    "一键切节点启动 Claude"
                } else {
                    label
                };
                icon_action_button(
                    gpui::ElementId::Name(format!("vault-launch-{}-{target:?}", v.id).into()),
                    "icons/ui/play.svg",
                    btn_lbl,
                    ButtonKind::Secondary,
                    can_launch_vault,
                    p,
                )
                .h(px(25.))
                .px(px(8.5))
                .text_size(px(10.5))
                .when(can_launch_vault, |b| {
                    b.on_mouse_up(
                        MouseButton::Left,
                        cx.listener(move |_, _, _, cx| {
                            let id = vid.clone();
                            ctrl_l.update(cx, |c, cx| {
                                c.send_request_msg(
                                    PipeRequest::LaunchVault {
                                        vault_id: id,
                                        app: target,
                                        extra_args: Vec::new(),
                                    },
                                    Some(format!("已在账号空间启动 {}", target.label())),
                                    cx,
                                );
                            });
                        }),
                    )
                })
            });

            // Closed-loop 1-click inline recovery bar when vault is blocked by EgressMismatch or CoolingDown
            let recovery_bar = if rt.state == VaultRuntimeState::EgressMismatch {
                let ctrl_rc = ctrl.clone();
                let ctrl_ed = ctrl.clone();
                let vid_ed = v.id.clone();
                Some(
                    inset_box(p)
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(8.))
                        .px(px(10.))
                        .py(px(6.5))
                        .bg(gpui::rgba(p.badge_fail.bg))
                        .border_color(gpui::rgba(p.hero_tripped.border))
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.))
                                .truncate()
                                .text_size(px(10.5))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(rgb(p.badge_fail.text))
                                .child(if mihomo_can_align {
                                    "当前节点不符 · 点击下方客户端将自动切回绑定节点"
                                } else {
                                    "当前代理节点与本空间绑定地区/IP不符，已自动拦停"
                                }),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .flex_shrink_0()
                                .gap(px(5.))
                                .child(
                                    action_button(
                                        gpui::ElementId::Name(
                                            format!("vault-mismatch-recheck-{}", v.id).into(),
                                        ),
                                        "重检节点",
                                        ButtonKind::Secondary,
                                        can_act,
                                        p,
                                    )
                                    .h(px(23.))
                                    .px(px(7.5))
                                    .text_size(px(10.))
                                    .when(can_act, |b| {
                                        b.on_mouse_up(
                                            MouseButton::Left,
                                            cx.listener(move |_, _, _, cx| {
                                                ctrl_rc.update(cx, |c, cx| {
                                                    c.send_request(
                                                        PipeRequest::RecheckNow { target_id: None },
                                                        Some("已完成当前节点复查"),
                                                        cx,
                                                    );
                                                });
                                            }),
                                        )
                                    }),
                                )
                                .child(
                                    action_button(
                                        gpui::ElementId::Name(
                                            format!("vault-mismatch-edit-{}", v.id).into(),
                                        ),
                                        "改绑地区",
                                        ButtonKind::Ghost,
                                        connected,
                                        p,
                                    )
                                    .h(px(23.))
                                    .px(px(7.5))
                                    .text_size(px(10.))
                                    .when(connected, |b| {
                                        b.on_mouse_up(
                                            MouseButton::Left,
                                            cx.listener(move |_, _, _, cx| {
                                                let id = vid_ed.clone();
                                                ctrl_ed.update(cx, |c, cx| {
                                                    c.open_edit_vault_drawer(&id, cx);
                                                });
                                            }),
                                        )
                                    }),
                                ),
                        ),
                )
            } else if rt.state == VaultRuntimeState::CoolingDown {
                let ctrl_cool = ctrl.clone();
                Some(
                    inset_box(p)
                        .flex_row()
                        .items_center()
                        .justify_between()
                        .gap(px(8.))
                        .px(px(10.))
                        .py(px(6.5))
                        .bg(gpui::rgba(p.badge_warn.bg))
                        .child(
                            div()
                                .flex_1()
                                .min_w(px(0.))
                                .truncate()
                                .text_size(px(10.5))
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(rgb(p.badge_warn.text))
                                .child("刚切换节点地区，防异地登录风控冷却保护中"),
                        )
                        .child(
                            action_button(
                                gpui::ElementId::Name(
                                    format!("vault-clear-cooldown-{}", v.id).into(),
                                ),
                                "确认本人换线 · 立即放行",
                                ButtonKind::Secondary,
                                can_act,
                                p,
                            )
                            .h(px(23.))
                            .px(px(8.))
                            .text_size(px(10.))
                            .when(can_act, |b| {
                                b.on_mouse_up(
                                    MouseButton::Left,
                                    cx.listener(move |_, _, _, cx| {
                                        ctrl_cool.update(cx, |c, cx| {
                                            c.send_request(
                                                PipeRequest::ClearGeoVelocityCooldown,
                                                Some("已解除换线冷却保护，可立即启动"),
                                                cx,
                                            );
                                        });
                                    }),
                                )
                            }),
                        ),
                )
            } else {
                None
            };

            let ctrl_browser = ctrl.clone();
            let vid_browser = v.id.clone();
            let vname_browser = v.name.clone();
            let isolated_browser_btn = icon_action_button(
                gpui::ElementId::Name(format!("vault-isolated-browser-{}", v.id).into()),
                "icons/ui/globe.svg",
                "隔离浏览器登录 (防串号)",
                ButtonKind::Secondary,
                can_launch_vault,
                p,
            )
            .h(px(25.))
            .px(px(9.))
            .text_size(px(10.5))
            .when(can_launch_vault, |b| {
                b.on_mouse_up(
                    MouseButton::Left,
                    cx.listener(move |_, _, _, cx| {
                        let id = vid_browser.clone();
                        let name = vname_browser.clone();
                        ctrl_browser.update(cx, |c, cx| {
                            c.send_request_msg(
                                PipeRequest::LaunchVaultBrowser {
                                    vault_id: id,
                                    url: Some("https://claude.ai/login".into()),
                                },
                                Some(format!("已为「{name}」启动独立隔离浏览器（独立 Cookie + 禁 QUIC/WebRTC）")),
                                cx,
                            );
                        });
                    }),
                )
            });

            let ctrl_lnk = ctrl.clone();
            let vid_lnk = v.id.clone();
            let ctrl_stop = ctrl.clone();
            let vid_stop = v.id.clone();
            let ctrl_edit = ctrl.clone();
            let vid_edit = v.id.clone();
            let ctrl_del = ctrl.clone();
            let vid_del = v.id.clone();

            let card = bento_card_bloom(p, 16.0, 14.0, choreo.tile(1 + idx / 2, idx % 2))
                .flex_1()
                .justify_between()
                .gap(px(10.))
                .when(is_desktop_active, |c| {
                    c.border_color(rgb(p.accent_soft_text))
                })
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(9.))
                        // Card header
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
                                        .gap(px(8.))
                                        .min_w(px(0.))
                                        .flex_1()
                                        .child(status_dot(dot_col, 9.0))
                                        .child(
                                            div()
                                                .flex()
                                                .flex_col()
                                                .min_w(px(0.))
                                                .child(
                                                    div()
                                                        .truncate()
                                                        .text_size(px(13.))
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .text_color(rgb(p.text_primary))
                                                        .child(v.name.clone()),
                                                )
                                                .child(
                                                    mono_tabular(format!(
                                                        "ID: {} · 最低安全分 ≥{}",
                                                        v.id, v.min_safety_score
                                                    ))
                                                    .truncate()
                                                    .text_size(px(10.5))
                                                    .text_color(rgb(p.text_muted)),
                                                ),
                                        ),
                                )
                                .child(tone_tag(pill_txt, tone, p)),
                        )
                        // Contract strip
                        .child(
                            div()
                                .flex()
                                .flex_row()
                                .gap(px(6.))
                                .child(
                                    inset_box(p)
                                        .flex_1()
                                        .flex_basis(px(0.))
                                        .px(px(9.))
                                        .py(px(6.5))
                                        .gap(px(2.))
                                        .child(
                                            div()
                                                .text_size(px(10.))
                                                .text_color(rgb(p.text_muted))
                                                .child("锁定地区 / ASN"),
                                        )
                                        .child(
                                            mono_tabular(format!("{region_str} · {asn_str}"))
                                                .truncate()
                                                .text_size(px(11.))
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(rgb(p.text_primary)),
                                        ),
                                )
                                .child(
                                    inset_box(p)
                                        .flex_1()
                                        .flex_basis(px(0.))
                                        .px(px(9.))
                                        .py(px(6.5))
                                        .gap(px(2.))
                                        .child(
                                            div()
                                                .text_size(px(10.))
                                                .text_color(rgb(p.text_muted))
                                                .child("锁定 IP / CIDR"),
                                        )
                                        .child(
                                            mono_tabular(ip_str)
                                                .truncate()
                                                .text_size(px(11.))
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(rgb(p.text_primary)),
                                        ),
                                )
                                .child(
                                    inset_box(p)
                                        .flex_1()
                                        .flex_basis(px(0.))
                                        .px(px(9.))
                                        .py(px(6.5))
                                        .gap(px(2.))
                                        .child(
                                            div()
                                                .text_size(px(10.))
                                                .text_color(rgb(p.text_muted))
                                                .child("Mihomo 联动"),
                                        )
                                        .child(
                                            mono_tabular(mihomo_str)
                                                .truncate()
                                                .text_size(px(11.))
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(rgb(p.text_secondary)),
                                        ),
                                ),
                        )
                        // Spatiotemporal summary
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap(px(8.))
                                .child(
                                    mono_tabular(format!(
                                        "最近活跃：{last_seen} · 上次出口：{last_exit}"
                                    ))
                                    .truncate()
                                    .text_size(px(10.5))
                                    .text_color(rgb(p.text_secondary)),
                                )
                                .when(!rt.running_apps.is_empty(), |row| {
                                    let friendly_running = rt
                                        .running_apps
                                        .iter()
                                        .map(|id| canonical_agent_label(id, id))
                                        .collect::<Vec<_>>()
                                        .join(", ");
                                    row.child(
                                        mono_tabular(format!("运行中：{friendly_running}"))
                                            .text_size(px(10.5))
                                            .text_color(rgb(p.badge_pass.text)),
                                    )
                                }),
                        )
                        .when_some(recovery_bar, |col, bar| col.child(bar))
                        .when(!rt.summary.is_empty(), |col| {
                            col.child(
                                div()
                                    .text_size(px(10.5))
                                    .text_color(rgb(p.text_muted))
                                    .child(rt.summary.clone()),
                            )
                        })
                        // 1-click safe launch row (core managed GUI & CLI clients)
                        .when_some(desktop_controls, |col, controls| col.child(controls))
                        .when_some(win_desktop_strip, |col, strip| col.child(strip))
                        .child(
                            div()
                                .flex()
                                .flex_wrap()
                                .gap(px(6.))
                                .when_some(bind_ip_btn, |row, btn| row.child(btn))
                                .children(switch_buttons),
                        )
                        .child(div().text_size(px(10.5)).text_color(rgb(p.text_muted)).child(
                            if v.pinned_ips.is_empty() {
                                "先编辑账号仓并填写绑定 IP，才能切换 Claude 账号。"
                            } else {
                                "Claude Code 首次需登录；会话有效时可再次使用。以下入口用于其他受管应用。"
                            }
                        ))
                        .child(
                            div()
                                .flex()
                                .flex_wrap()
                                .gap(px(5.5))
                                .child(isolated_browser_btn)
                                .children(launch_btns),
                        ),
                )
                // Footer operations
                .child(
                    div()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .justify_between()
                        .gap(px(6.))
                        .pt(px(8.))
                        .border_t_1()
                        .border_color(rgb(p.card_border))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(6.))
                                .child(
                                    icon_action_button(
                                        gpui::ElementId::Name(
                                            format!("vault-lnk-{}", v.id).into(),
                                        ),
                                        "icons/ui/ext.svg",
                                        if native_mac { "创建桌面工作区替身" } else { "生成桌面快捷方式" },
                                        ButtonKind::Secondary,
                                        can_act,
                                        p,
                                    )
                                    .h(px(26.))
                                    .px(px(9.))
                                    .text_size(px(11.))
                                    .when(can_act, |b| {
                                        b.on_mouse_up(
                                            MouseButton::Left,
                                            cx.listener(move |_, _, _, cx| {
                                                let id = vid_lnk.clone();
                                                #[cfg(target_os = "macos")]
                                                if native_mac {
                                                    ctrl_lnk.update(cx, |c,cx| c.create_workspace_shortcut(id,cx));
                                                    return;
                                                }
                                                ctrl_lnk.update(cx, |c, cx| {
                                                    c.send_request(
                                                        PipeRequest::GenerateVaultShortcuts {
                                                            vault_id: id,
                                                        },
                                                        Some("已生成桌面直启快捷方式"),
                                                        cx,
                                                    );
                                                });
                                            }),
                                        )
                                    }),
                                )
                                .child({
                                    let ctrl_dir = ctrl.clone();
                                    #[cfg(target_os = "macos")]
                                    let vid = v.id.clone();
                                    #[cfg(not(target_os = "macos"))]
                                    let vdir = format!(r"%LOCALAPPDATA%\NovaGuard\Vaults\{}", v.id);
                                    action_button(
                                        gpui::ElementId::Name(
                                            format!("vault-open-dir-{}", v.id).into(),
                                        ),
                                        if native_mac { "在 Finder 中打开" } else { "打开隔离目录" },
                                        ButtonKind::Ghost,
                                        true,
                                        p,
                                    )
                                    .h(px(26.))
                                    .px(px(8.5))
                                    .text_size(px(11.))
                                    .on_mouse_up(
                                        MouseButton::Left,
                                        cx.listener(move |_, _, _, cx| {
                                            #[cfg(target_os = "macos")]
                                            let d = match crate::mac_guard::workspace_directory(&vid) {
                                                Ok(path) => path.to_string_lossy().into_owned(),
                                                Err(e) => { ctrl_dir.update(cx, |c, cx| c.set_toast(e, false, cx)); return; }
                                            };
                                            #[cfg(not(target_os = "macos"))]
                                            let d = vdir.clone();
                                            ctrl_dir.update(cx, |c, cx| {
                                                c.open_path_in_explorer_async(d, cx);
                                            });
                                        }),
                                    )
                                })
                                .child(
                                    action_button(
                                        gpui::ElementId::Name(
                                            format!("vault-stop-{}", v.id).into(),
                                        ),
                                        "停止此仓",
                                        ButtonKind::DangerSoft,
                                        can_act && is_running,
                                        p,
                                    )
                                    .h(px(26.))
                                    .px(px(9.))
                                    .text_size(px(11.))
                                    .when(can_act && is_running, |b| {
                                        b.on_mouse_up(
                                            MouseButton::Left,
                                            cx.listener(move |_, _, _, cx| {
                                                let id = vid_stop.clone();
                                                ctrl_stop.update(cx, |c, cx| {
                                                    c.send_request(
                                                        PipeRequest::StopVault { vault_id: id },
                                                        Some("已安全停止该隔离仓全部进程"),
                                                        cx,
                                                    );
                                                });
                                            }),
                                        )
                                    }),
                                ),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap(px(6.))
                                .child(
                                    action_button(
                                        gpui::ElementId::Name(
                                            format!("vault-edit-{}", v.id).into(),
                                        ),
                                        "编辑",
                                        ButtonKind::Ghost,
                                        connected,
                                        p,
                                    )
                                    .h(px(26.))
                                    .px(px(9.))
                                    .text_size(px(11.))
                                    .when(connected, |b| {
                                        b.on_mouse_up(
                                            MouseButton::Left,
                                            cx.listener(move |_, _, _, cx| {
                                                let id = vid_edit.clone();
                                                ctrl_edit.update(cx, |c, cx| {
                                                    c.open_edit_vault_drawer(&id, cx);
                                                });
                                            }),
                                        )
                                    }),
                                )
                                .child(
                                    action_button(
                                        gpui::ElementId::Name(
                                            format!("vault-del-{}", v.id).into(),
                                        ),
                                        if del_armed { "确认删除？" } else { "删除" },
                                        if del_armed {
                                            ButtonKind::Danger
                                        } else {
                                            ButtonKind::Ghost
                                        },
                                        can_act,
                                        p,
                                    )
                                    .h(px(26.))
                                    .px(px(9.))
                                    .text_size(px(11.))
                                    .when(can_act, |b| {
                                        b.on_mouse_up(
                                            MouseButton::Left,
                                            cx.listener(move |_, _, _, cx| {
                                                let id = vid_del.clone();
                                                let key = del_key.clone();
                                                ctrl_del.update(cx, |c, cx| {
                                                    if c.arm_or_consume_confirm(&key, cx) {
                                                        c.send_request(
                                                            PipeRequest::DeleteVault {
                                                                vault_id: id,
                                                                purge_disk_data: false,
                                                            },
                                                            Some("已移除隔离仓配置（磁盘数据已安全保留）"),
                                                            cx,
                                                        );
                                                    }
                                                });
                                            }),
                                        )
                                    }),
                                ),
                        ),
                );
            div().flex_1().flex_basis(px(0.)).min_w(px(0.)).flex().child(card)
        })
        .collect();

    let mut grid_rows = Vec::new();
    while !vault_cards.is_empty() {
        let take_n = vault_cards.len().min(2);
        let pair: Vec<Div> = vault_cards.drain(0..take_n).collect();
        grid_rows.push(div().flex().flex_row().w_full().gap(px(11.)).children(pair));
    }

    let empty_placeholder = grid_rows.is_empty().then(|| {
        inset_box(p)
            .w_full()
            .py(px(28.))
            .items_center()
            .justify_center()
            .gap(px(6.))
            .child(
                div()
                    .text_size(px(12.5))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(p.text_primary))
                    .child("尚未创建多账号主权隔离仓"),
            )
            .child(
                div()
                    .text_size(px(11.))
                    .text_color(rgb(p.text_muted))
                    .child("点击右上角「新建账号空间」，给每个 Claude 账号分别创建空间并绑定出口 IP。无需复制密码或登录凭据。"),
            )
    });

    let guide = page_guide_card(
        "Claude 账号切换怎么用",
        "选择账号 · 核验绑定 IP · 打开对应登录空间",
        &[
            (
                "1. 创建账号空间并绑定 IP",
                "先连接这个账号的出口，再新建空间并选择严格绑定当前静态 IP。不同账号分别保存，可配置独立代理端口。",
            ),
            (
                "2. 每个空间首次登录一次",
                "点切换后在 Claude 官方窗口完成登录。桌面版和 Claude Code 分别保存登录，不复制其他空间的凭据。",
            ),
            (
                "3. 保存任务后点选切换",
                "确认后退出所选 Claude 客户端，重新核验目标 IP 后打开对应空间。IP 不符且无法自动对齐时拒绝切换；不会代替你选择未知节点。",
            ),
        ],
        p,
    );

    div()
        .flex()
        .flex_col()
        .w_full()
        .min_w(px(0.))
        .gap(px(11.))
        .child(div().w_full().flex().child(header_card))
        .when_some(drawer_el, |col, d| col.child(d))
        .children(grid_rows)
        .when_some(empty_placeholder, |col, e| col.child(e))
        .child(choreo.tile(2, 0).apply(guide))
}

#[cfg(test)]
mod desktop_status_tests {
    use super::*;
    #[test]
    fn blocked_or_unconfirmed_profile_never_looks_ready_or_verified() {
        let mut desktop = cg_protocol::desktop_accounts::DesktopAccountsStatus {
            active_vault_id: Some("account-a".into()),
            ..Default::default()
        };
        let rt = VaultRuntimeStatus {
            state: VaultRuntimeState::Ready,
            ..Default::default()
        };
        desktop.blocked = true;
        assert!(
            desktop_vault_badge(&desktop, &rt, "account-a", false, true)
                .1
                .contains("待恢复")
        );
        desktop.blocked = false;
        desktop.phase = "launch_unconfirmed".into();
        assert!(
            desktop_vault_badge(&desktop, &rt, "account-a", false, true)
                .1
                .contains("未确认")
        );
        assert!(
            desktop_vault_badge(&desktop, &rt, "account-a", true, true)
                .1
                .contains("正在")
        );
        let mut running = rt.clone();
        running.running_pids = vec![12345];
        assert!(
            desktop_vault_badge(&desktop, &running, "account-a", false, true)
                .1
                .contains("运行中")
        );
        desktop.active_vault_id = None;
        assert!(
            desktop_vault_badge(&desktop, &rt, "account-b", false, false)
                .1
                .contains("尚未登记")
        );
    }
}
