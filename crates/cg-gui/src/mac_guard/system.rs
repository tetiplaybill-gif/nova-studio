use crate::tray_win::{TrayChannel, TrayEvent};
use std::sync::OnceLock;

unsafe extern "C" {
    fn nova_file_is_package(path: *const std::ffi::c_char) -> bool;
    fn nova_notification_access(request: bool) -> i32;
    fn nova_is_preview_bundle() -> bool;
    fn nova_mac_menu(callback: extern "C" fn(i32), vault: extern "C" fn(*const std::ffi::c_char));
    fn nova_tray_vaults(json: *const std::ffi::c_char);
    fn nova_tray_status(paused: bool, tip: *const std::ffi::c_char);
    fn nova_notice_text(title: *const std::ffi::c_char, body: *const std::ffi::c_char);
    fn nova_tray_hotkeys(
        enabled: bool,
        pkey: i32,
        pmods: i32,
        hkey: i32,
        hmods: i32,
        label: *const std::ffi::c_char,
    ) -> i32;
}
pub fn preview_bundle() -> bool {
    unsafe { nova_is_preview_bundle() }
}
pub(crate) fn file_is_package(path: &str) -> bool {
    std::ffi::CString::new(path).is_ok_and(|p| unsafe { nova_file_is_package(p.as_ptr()) })
}
pub(crate) fn notification_access(request: bool) -> Result<&'static str, &'static str> {
    match unsafe { nova_notification_access(request) } {
        1 => Ok("macOS 已允许横幅或提醒，实际展示仍受专注模式影响。"),
        2 => Ok("macOS 已允许通知中心投递，横幅提醒已关闭。"),
        3 => Ok("macOS 已授权，但横幅和通知中心展示均已关闭。"),
        4 => Err("尚未申请系统通知权限。"),
        0 => Err("macOS 已关闭 NOVA Guard 通知。请在「系统设置 → 通知 → NOVA Guard」允许通知。"),
        -2 => Err("等待通知授权超时，可再次点击检查权限。"),
        _ => Err("无法读取系统通知权限，请从 NOVA Guard.app 打开通知设置。"),
    }
}
static MENU: OnceLock<TrayChannel> = OnceLock::new();
extern "C" fn event(tag: i32) {
    if let Some(channel) = MENU.get() {
        let e = match tag {
            1 => TrayEvent::OpenConsole,
            2 => TrayEvent::ToggleHud,
            3 => TrayEvent::RecheckNow,
            4 => TrayEvent::TogglePause,
            5 => TrayEvent::SweepOrphans,
            6 => TrayEvent::PanicLockdown,
            7 => TrayEvent::QuitGuiOnly,
            8 => TrayEvent::SafeExit,
            _ => return,
        };
        channel.send(e);
    }
}
extern "C" fn vault_action(id: *const std::ffi::c_char) {
    if id.is_null() {
        return;
    }
    if let (Some(c), Ok(s)) = (MENU.get(), unsafe { std::ffi::CStr::from_ptr(id) }.to_str()) {
        if cg_protocol::is_valid_vault_id(s) {
            c.send(TrayEvent::LaunchVault(s.into()))
        }
    }
}
pub(crate) fn tray_status(paused: bool, tip: &str) {
    if let Ok(t) = std::ffi::CString::new(tip) {
        unsafe { nova_tray_status(paused, t.as_ptr()) }
    }
}
pub(crate) fn tray_vaults(items: Vec<crate::tray_win::TrayVaultMenuItem>) {
    let list: Vec<_> = items
        .iter()
        .take(16)
        .map(|it| serde_json::json!({"id":it.vault_id,"label":it.label,"enabled":it.enabled}))
        .collect();
    if let Ok(j) = std::ffi::CString::new(serde_json::json!(list).to_string()) {
        unsafe { nova_tray_vaults(j.as_ptr()) }
    }
}
pub(crate) fn notice(t: &str, b: &str) {
    if let (Ok(t), Ok(b)) = (std::ffi::CString::new(t), std::ffi::CString::new(b)) {
        unsafe { nova_notice_text(t.as_ptr(), b.as_ptr()) }
    }
}
static HOTKEYS: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(0);
fn mac_chord(s: &str) -> (i32, i32) {
    let Some((mods, key)) = crate::tray_win::parse_hotkey_chord(s) else {
        return (-1, 0);
    };
    const LETTERS: [i32; 26] = [
        0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46, 45, 31, 35, 12, 15, 1, 17, 32, 9, 13, 7, 16,
        6,
    ];
    const DIGITS: [i32; 10] = [29, 18, 19, 20, 21, 23, 22, 26, 28, 25];
    const FKEYS: [i32; 20] = [
        122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111, 105, 107, 113, 106, 64, 79, 80, 90,
    ];
    let key = match key {
        65..=90 => LETTERS[(key - 65) as usize],
        48..=57 => DIGITS[(key - 48) as usize],
        112..=131 => FKEYS[(key - 112) as usize],
        _ => -1,
    };
    let mut flags = 0;
    for (m, c) in [(1, 2048), (2, 4096), (4, 512), (8, 256)] {
        if mods & m != 0 {
            flags |= c
        }
    }
    (key, flags)
}
pub(crate) fn tray_hotkeys(enabled: bool, p: &str, h: &str) {
    let (pk, pm) = mac_chord(p);
    let (hk, hm) = mac_chord(h);
    if let Ok(label) = std::ffi::CString::new(p) {
        let r = unsafe { nova_tray_hotkeys(enabled, pk, pm, hk, hm, label.as_ptr()) };
        HOTKEYS.store(
            if enabled {
                r | 4 | if p.is_empty() { 0 } else { 8 }
            } else {
                0
            },
            std::sync::atomic::Ordering::Relaxed,
        )
    }
}
pub(crate) fn hotkeys() -> crate::tray_win::HotkeyRegistrationReport {
    let r = HOTKEYS.load(std::sync::atomic::Ordering::Relaxed);
    crate::tray_win::HotkeyRegistrationReport {
        panic_ok: r & 1 != 0,
        hud_ok: r & 2 != 0,
        conflict_note: if r & 4 != 0 && (r & 2 == 0 || (r & 8 != 0 && r & 1 == 0)) {
            "部分快捷键未能向系统注册".into()
        } else {
            String::new()
        },
    }
}
pub fn install_menu(channel: TrayChannel) {
    let _ = MENU.set(channel);
    unsafe { nova_mac_menu(event, vault_action) };
}
