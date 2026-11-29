//! Install / update / remove the NOVA Guard system component from the console.
//! macOS shows its own administrator-password dialog; no Apple Developer signing is used.
use super::Result;
use cg_protocol::mac_system::{self, SystemRequest};
use std::{
    io::Write,
    path::Path,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ComponentState {
    Missing,
    Outdated,
    Ready,
}

pub fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

pub fn state() -> ComponentState {
    if !mac_system::installed() {
        return ComponentState::Missing;
    }
    let recorded = std::fs::read_to_string(Path::new(mac_system::STATE_DIR).join("version"))
        .unwrap_or_default();
    if recorded.trim() != format!("{}+{}", version(), mac_system::PROTOCOL) {
        return ComponentState::Outdated;
    }
    ComponentState::Ready
}

fn applescript_string(text: &str) -> String {
    format!("\"{}\"", text.replace('\\', "\\\\").replace('"', "\\\""))
}

fn run_as_admin(script: &str, prompt: &str) -> Result<()> {
    let program = format!(
        "do shell script {} with prompt {} with administrator privileges",
        applescript_string(script),
        applescript_string(prompt)
    );
    let mut child = Command::new("/usr/bin/osascript")
        .arg("-")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法请求管理员权限：{e}"))?;
    child
        .stdin
        .take()
        .ok_or("无法请求管理员权限")?
        .write_all(program.as_bytes())
        .map_err(|e| e.to_string())?;
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if out.status.success() {
        return Ok(());
    }
    let err = String::from_utf8_lossy(&out.stderr);
    if err.contains("-128") {
        Err("已取消，系统组件未改动。".into())
    } else {
        Err(format!("系统组件操作失败：{}", err.trim()))
    }
}

pub fn install() -> Result<String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let helper = exe
        .parent()
        .and_then(Path::parent)
        .map(|c| c.join("Helpers/nova-guard-macos"))
        .filter(|p| p.is_file())
        .ok_or("请从 NOVA Guard.app 安装系统组件")?;
    let helper = helper.to_str().ok_or("应用路径包含无法处理的字符")?;
    unsafe extern "C" {
        fn getuid() -> u32;
    }
    let uid = unsafe { getuid() };
    let tag = format!("{}+{}", version(), mac_system::PROTOCOL);
    run_as_admin(
        &mac_system::install_script(helper, uid, &tag),
        "NOVA Guard 要安装系统组件，用于同步时区和加载防火墙规则（断网保护、QUIC/DNS/IPv6 防漏）。",
    )?;
    let end = Instant::now() + Duration::from_secs(10);
    loop {
        match mac_system::call(&SystemRequest::Status) {
            Ok(s) => {
                return Ok(format!(
                    "系统组件已就绪（当前时区 {}）",
                    if s.timezone.is_empty() {
                        "未知"
                    } else {
                        &s.timezone
                    }
                ));
            }
            Err(e) if Instant::now() >= end => {
                return Err(format!("系统组件已安装，但尚未响应：{e}"));
            }
            Err(_) => std::thread::sleep(Duration::from_millis(250)),
        }
    }
}

pub fn uninstall() -> Result<String> {
    run_as_admin(
        &mac_system::uninstall_script(),
        "NOVA Guard 要移除系统组件，并清除它加载的全部防火墙规则。",
    )?;
    Ok("已移除系统组件，NOVA 的防火墙规则已清除".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn applescript_strings_escape_quotes_and_backslashes() {
        assert_eq!(applescript_string(r#"a "b" \c"#), r#""a \"b\" \\c""#);
    }
}
