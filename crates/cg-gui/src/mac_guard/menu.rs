//! Standard macOS menu bar (app / edit / window) and the ⌘ shortcuts Mac users expect.
use crate::tray_win::{TrayChannel, TrayEvent};
use crate::widgets::text_input::{DraftCopy, DraftCut, DraftPaste, DraftSelectAll};
use gpui::{App, KeyBinding, Menu, MenuItem, OsAction, actions};

actions!(
    nova_mac,
    [
        MacQuit,
        MacHide,
        MacHideOthers,
        MacShowAll,
        MacOpenConsole,
        MacToggleHud,
        MacRecheck,
        MacCloseWindow,
        MacMinimize
    ]
);

pub(crate) fn install(cx: &mut App, tray: TrayChannel) {
    cx.bind_keys([
        KeyBinding::new("cmd-q", MacQuit, None),
        KeyBinding::new("cmd-h", MacHide, None),
        KeyBinding::new("alt-cmd-h", MacHideOthers, None),
        KeyBinding::new("cmd-w", MacCloseWindow, None),
        KeyBinding::new("cmd-m", MacMinimize, None),
        KeyBinding::new("cmd-0", MacOpenConsole, None),
    ]);
    cx.on_action(|_: &MacQuit, cx: &mut App| {
        // Stop the per-session guard host together with the app. The tray keeps the
        // separate "quit interface only" option for background monitoring.
        let _ = super::transport::session_mode(false);
        cx.quit();
    });
    cx.on_action(|_: &MacHide, cx: &mut App| cx.hide());
    cx.on_action(|_: &MacHideOthers, cx: &mut App| cx.hide_other_apps());
    cx.on_action(|_: &MacShowAll, cx: &mut App| cx.unhide_other_apps());
    let t = tray.clone();
    cx.on_action(move |_: &MacOpenConsole, _: &mut App| t.send(TrayEvent::OpenConsole));
    let t = tray.clone();
    cx.on_action(move |_: &MacToggleHud, _: &mut App| t.send(TrayEvent::ToggleHud));
    cx.on_action(move |_: &MacRecheck, _: &mut App| tray.send(TrayEvent::RecheckNow));
    cx.on_action(|_: &MacCloseWindow, cx: &mut App| {
        if let Some(w) = cx.active_window() {
            let _ = w.update(cx, |_, window, _| window.remove_window());
        }
    });
    cx.on_action(|_: &MacMinimize, cx: &mut App| {
        if let Some(w) = cx.active_window() {
            let _ = w.update(cx, |_, window, _| window.minimize_window());
        }
    });
    cx.set_menus([
        Menu::new("NOVA Guard").items([
            MenuItem::action("打开主控制台", MacOpenConsole),
            MenuItem::action("显示 / 隐藏快捷 HUD", MacToggleHud),
            MenuItem::action("立即重检出口", MacRecheck),
            MenuItem::separator(),
            MenuItem::action("隐藏 NOVA Guard", MacHide),
            MenuItem::action("隐藏其他", MacHideOthers),
            MenuItem::action("全部显示", MacShowAll),
            MenuItem::separator(),
            MenuItem::action("退出 NOVA Guard", MacQuit),
        ]),
        Menu::new("编辑").items([
            MenuItem::os_action("剪切", DraftCut, OsAction::Cut),
            MenuItem::os_action("拷贝", DraftCopy, OsAction::Copy),
            MenuItem::os_action("粘贴", DraftPaste, OsAction::Paste),
            MenuItem::os_action("全选", DraftSelectAll, OsAction::SelectAll),
        ]),
        Menu::new("窗口").items([
            MenuItem::action("最小化", MacMinimize),
            MenuItem::action("关闭窗口", MacCloseWindow),
        ]),
    ]);
}
