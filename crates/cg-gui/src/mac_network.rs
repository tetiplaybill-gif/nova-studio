//! Read-only network observations for the macOS console. Nothing here writes network settings.
use crate::app::{AppController, ConsoleWindowView, LaunchArgs, open_console_window};
use crate::assets::brand_mark;
use crate::demo::DemoScenario;
use crate::ipc::TransportEndpoint;
use crate::state::NavSection;
use crate::theme::ThemePalette;
use crate::widgets::controls::{ButtonKind, action_button, bento_card, inset_box, mono_tabular};
use gpui::{Context, Div, Entity, FontWeight, MouseButton, div, prelude::*, px, rgb};
use std::net::IpAddr;
use std::process::{Command, Stdio};
use std::time::Duration;

#[derive(Default)]
pub struct NetworkState {
    local: Option<(String, IpAddr)>,
    public: Option<(IpAddr, Option<String>)>,
    loading: bool,
    local_checked: bool,
    preview: Option<gpui::WeakEntity<AppController>>,
}

fn system_output(program: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() || out.stdout.len() > 256 * 1024 {
        return None;
    }
    String::from_utf8(out.stdout).ok()
}

fn interface_address(config: &str, default_route: &str) -> Option<(String, IpAddr)> {
    let mut best = None;
    let mut best_score = 0;
    let mut lines = config.lines().peekable();
    while let Some(header) = lines.next() {
        let Some((name, _)) = header.split_once(':') else {
            continue;
        };
        let mut details =
            std::iter::from_fn(|| lines.next_if(|line| line.starts_with(char::is_whitespace)));
        let ethernet = name
            .strip_prefix("en")
            .is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()));
        if !ethernet {
            details.for_each(drop);
            continue;
        }
        let mut active = false;
        let mut candidate = None;
        let mut candidate_score = 0;
        for line in &mut details {
            if line.trim() == "status: active" {
                active = true;
            }
            let mut fields = line.split_whitespace();
            if !matches!(fields.next(), Some("inet" | "inet6")) {
                continue;
            }
            let Some(addr) = fields.next() else { continue };
            let unscoped = addr.split('%').next().unwrap_or(addr);
            let Ok(ip) = unscoped.parse::<IpAddr>() else {
                continue;
            };
            if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
                continue;
            }
            let link_local = match ip {
                IpAddr::V4(addr) => addr.is_link_local(),
                IpAddr::V6(addr) => addr.is_unicast_link_local(),
            };
            let score = 1
                + 4 * usize::from(!link_local)
                + 2 * usize::from(name == default_route)
                + usize::from(ip.is_ipv4());
            if score > candidate_score {
                candidate_score = score;
                candidate = Some(ip);
            }
        }
        if active && candidate_score > best_score {
            best_score = candidate_score;
            best = candidate.map(|ip| (name.to_owned(), ip));
        }
    }
    best
}

fn read_local() -> Option<(String, IpAddr)> {
    let routes = system_output("/sbin/route", &["-n", "get", "default"]).unwrap_or_default();
    let interface = routes
        .lines()
        .find_map(|s| s.trim().strip_prefix("interface:"))
        .unwrap_or("")
        .trim();
    interface_address(&system_output("/sbin/ifconfig", &["-a"])?, interface)
}

fn parse_trace(body: &str) -> Option<(IpAddr, Option<String>)> {
    let field = |key: &str| {
        body.lines()
            .filter_map(|l| l.split_once('='))
            .find(|(k, _)| *k == key)
            .map(|(_, v)| v.trim())
    };
    let ip: IpAddr = field("ip")?.parse().ok()?;
    if ip.is_unspecified() || ip.is_loopback() || ip.is_multicast() {
        return None;
    }
    match ip {
        IpAddr::V4(v4)
            if v4.is_private()
                || v4.is_link_local()
                || v4.is_documentation()
                || v4.is_broadcast()
                || v4.octets()[0] == 0
                || (v4.octets()[0] == 100 && (64..=127).contains(&v4.octets()[1])) =>
        {
            return None;
        }
        IpAddr::V6(v6)
            if v6.is_unicast_link_local()
                || v6.is_unique_local()
                || v6.segments()[..2] == [0x2001, 0xdb8] =>
        {
            return None;
        }
        _ => {}
    }
    let country =
        field("loc").filter(|s| s.len() == 2 && s.bytes().all(|b| b.is_ascii_uppercase()));
    Some((ip, country.map(str::to_owned)))
}

fn read_public() -> Option<(IpAddr, Option<String>)> {
    // nscurl uses NSURLSession, including the user's macOS system proxy and trust settings.
    let trace = system_output(
        "/usr/bin/nscurl",
        &[
            "--max-time",
            "5",
            "https://www.cloudflare.com/cdn-cgi/trace",
        ],
    )?;
    parse_trace(&trace)
}

pub fn refresh(ctrl: &mut AppController, cx: &mut Context<AppController>) {
    let Some(state) = ctrl.mac_network.as_mut() else {
        return;
    };
    if state.loading {
        return;
    }
    state.loading = true;
    state.local_checked = false;
    state.local = None;
    state.public = None;
    cx.notify();
    cx.spawn(async move |this, cx| {
        let local = cx.background_executor().spawn(async { read_local() }).await;
        let _ = this.update(cx, |ctrl, cx| {
            if let Some(state) = &mut ctrl.mac_network {
                state.local = local;
                state.local_checked = true;
                cx.notify();
            }
        });
        let public = cx
            .background_executor()
            .spawn(async { read_public() })
            .await;
        let _ = this.update(cx, |ctrl, cx| {
            if let Some(state) = &mut ctrl.mac_network {
                state.public = public;
                state.loading = false;
                cx.notify();
            }
        });
    })
    .detach();
}

pub fn start_monitoring(ctrl: &mut AppController, cx: &mut Context<AppController>) {
    refresh(ctrl, cx);
    cx.spawn(async move |this, cx| {
        loop {
            cx.background_executor()
                .timer(Duration::from_secs(60))
                .await;
            if this
                .update(cx, |ctrl, cx| {
                    if ctrl.nav_section == NavSection::Overview && ctrl.console_window.is_some() {
                        refresh(ctrl, cx);
                    }
                })
                .is_err()
            {
                break;
            }
        }
    })
    .detach();
}

pub fn header(p: &ThemePalette) -> Div {
    div()
        .flex()
        .items_center()
        .gap(px(10.))
        .h(px(32.))
        .child(brand_mark(28., p.is_dark))
        .child(
            div()
                .font_weight(FontWeight::BOLD)
                .child(cg_protocol::brand::DISPLAY_NAME),
        )
        .child(
            div()
                .text_size(px(12.))
                .text_color(rgb(p.text_secondary))
                .child("Mac · 只读检测"),
        )
}

fn address_card(label: &str, value: String, detail: String, p: &ThemePalette) -> Div {
    inset_box(p)
        .flex_1()
        .min_w(px(0.))
        .flex()
        .flex_col()
        .p(px(18.))
        .gap(px(9.))
        .child(
            div()
                .text_size(px(12.))
                .text_color(rgb(p.text_secondary))
                .child(label.to_owned()),
        )
        .child(
            mono_tabular(value)
                .text_size(px(20.))
                .font_weight(FontWeight::SEMIBOLD),
        )
        .child(
            div()
                .text_size(px(12.))
                .text_color(rgb(p.text_secondary))
                .child(detail),
        )
}

pub fn render_page(
    ctrl: Entity<AppController>,
    section: NavSection,
    p: &'static ThemePalette,
    cx: &mut Context<ConsoleWindowView>,
) -> Div {
    let state = ctrl
        .read(cx)
        .mac_network
        .as_ref()
        .expect("Mac network mode");
    let masked = ctrl.read(cx).privacy_mask;
    let show_address = |ip: &IpAddr| {
        if masked {
            "••••••".to_owned()
        } else {
            ip.to_string()
        }
    };
    let preview_ctrl = ctrl.clone();
    let preview = action_button(
        "mac-network-demo",
        "打开 Windows 界面演示",
        ButtonKind::Secondary,
        true,
        p,
    )
    .on_mouse_down(MouseButton::Left, move |_, _, cx| {
        let existing = preview_ctrl
            .read(cx)
            .mac_network
            .as_ref()
            .and_then(|network| network.preview.as_ref()?.upgrade());
        let window_ctrl = if let Some(existing) = existing {
            existing.update(cx, |c, cx| c.set_nav(section, cx));
            existing
        } else {
            let launch = LaunchArgs {
                local_network: false,
                endpoint: TransportEndpoint::Demo(DemoScenario::Pass),
                initial_nav: section,
                initial_theme: Some(preview_ctrl.read(cx).theme_mode),
                ..Default::default()
            };
            let demo = cx.new(|cx| AppController::new(&launch, None, cx));
            preview_ctrl.update(cx, |c, _| {
                if let Some(network) = &mut c.mac_network {
                    network.preview = Some(demo.downgrade());
                }
            });
            demo
        };
        open_console_window(window_ctrl, cx);
    });
    if section != NavSection::Overview {
        return bento_card(p)
            .p(px(24.))
            .gap(px(14.))
            .child(
                div()
                    .text_size(px(22.))
                    .font_weight(FontWeight::BOLD)
                    .child(section.label()),
            )
            .child("这项功能由 Windows 守护服务提供。可以在 Mac 上预览操作界面。")
            .child(div().flex().child(preview));
    }
    let lan = state
        .local
        .as_ref()
        .map(|(_, ip)| show_address(ip))
        .unwrap_or_else(|| {
            if state.local_checked {
                "未检测到活跃接口"
            } else {
                "读取中…"
            }
            .to_owned()
        });
    let wan = state
        .public
        .as_ref()
        .map(|(ip, _)| show_address(ip))
        .unwrap_or_else(|| {
            if state.loading {
                "检测中…"
            } else {
                "未取得公网地址"
            }
            .to_owned()
        });
    let wan_info = match &state.public {
        Some((_, Some(country))) => format!("出口地区 · {country}"),
        Some(_) => "出口地区未返回".into(),
        None if state.loading => "正通过 HTTPS 检测出口".into(),
        None => "检查网络连接或系统代理后可重新检测".into(),
    };
    let refresh_ctrl = ctrl.clone();
    let status = if state.loading {
        "正在检测"
    } else {
        "本次检测已完成"
    };
    bento_card(p)
        .p(px(24.))
        .gap(px(18.))
        .child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .child(
                    div()
                        .text_size(px(24.))
                        .font_weight(FontWeight::BOLD)
                        .child("本机网络"),
                )
                .child(
                    div()
                        .text_size(px(12.))
                        .text_color(rgb(p.text_secondary))
                        .child(status),
                ),
        )
        .child(
            div()
                .flex()
                .gap(px(12.))
                .child(address_card(
                    "局域网 IP",
                    lan,
                    state
                        .local
                        .as_ref()
                        .map(|(name, _)| format!("网络接口 · {name}"))
                        .unwrap_or_else(|| "Wi-Fi 或有线网络".into()),
                    p,
                ))
                .child(address_card("公网出口 IP", wan, wan_info, p)),
        )
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(8.))
                .child(
                    action_button(
                        "mac-network-refresh",
                        "重新检测",
                        ButtonKind::Primary,
                        !state.loading,
                        p,
                    )
                    .on_mouse_down(MouseButton::Left, move |_, _, cx| {
                        refresh_ctrl.update(cx, refresh)
                    }),
                )
                .child(
                    action_button(
                        "mac-network-privacy",
                        if masked {
                            "显示地址"
                        } else {
                            "隐藏地址"
                        },
                        ButtonKind::Secondary,
                        true,
                        p,
                    )
                    .on_mouse_down(MouseButton::Left, move |_, _, cx| {
                        ctrl.update(cx, |c, cx| c.toggle_privacy_mask(cx))
                    }),
                )
                .child(preview),
        )
        .child(
            div()
                .text_size(px(12.))
                .text_color(rgb(p.text_secondary))
                .child("公网地址取自本次系统 HTTPS 请求的出口。总览每分钟刷新。"),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_launch_reads_local_network_and_explicit_demo_is_isolated() {
        assert!(LaunchArgs::default().local_network);
        for pair in [["--demo", "pass"], ["--pipe", "test-pipe"]] {
            let launch = crate::app::parse_args(pair.into_iter().map(str::to_owned)).unwrap();
            assert!(!launch.local_network);
        }
    }

    #[test]
    fn finds_active_lan_even_when_the_default_route_is_a_tunnel() {
        let physical = "en5: flags=1\n\tinet 192.168.3.4 netmask xx\n\tstatus: inactive\nen0: flags=1\n\tinet6 fe80::1%en0 prefixlen 64\n\tinet 192.168.4.5 netmask xx\n\tstatus: active\nutun3: flags=1\n\tinet 10.8.0.4\n\tstatus: active\n";
        let result = interface_address(physical, "utun3").unwrap();
        assert_eq!(result, ("en0".into(), "192.168.4.5".parse().unwrap()));
        assert!(interface_address("lo0: flags=1\n\tinet 127.0.0.1\n", "lo0").is_none());
    }

    #[test]
    fn reads_ipv4_and_ipv6_trace_and_leaves_failures_unknown() {
        assert_eq!(
            parse_trace("ip=1.1.1.1\nloc=US\n").unwrap().1.as_deref(),
            Some("US")
        );
        assert!(
            parse_trace("ip=2606:4700:4700::1111\nloc=unknown\n")
                .unwrap()
                .1
                .is_none()
        );
        assert!(parse_trace("ip=192.168.1.2").is_none());
        assert!(parse_trace("ip=203.0.113.8").is_none());
        assert!(parse_trace("ip=invalid\nloc=US\n").is_none());
        assert!(parse_trace("<html>offline</html>").is_none());
    }
}
