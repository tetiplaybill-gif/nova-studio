//! Antigravity proxy on macOS. Windows injects a DLL so the language server honours the
//! proxy; on a Mac the editor's own `http.proxy` setting plus proxy variables at launch
//! achieve the same, without modifying the application bundle.
use cg_protocol::{AntigravityProxyState, AntigravityProxyStatus};
use serde_json::{Map, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};

fn bundle() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    [
        Some(PathBuf::from("/Applications")),
        home.map(|h| h.join("Applications")),
    ]
    .into_iter()
    .flatten()
    .map(|b| b.join("Antigravity.app"))
    .find(|p| p.is_dir())
}

pub fn settings_path() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|h| {
        PathBuf::from(h).join("Library/Application Support/Antigravity/User/settings.json")
    })
}

fn proxy_url(host: &str, port: u16) -> String {
    let host = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_owned()
    };
    format!("http://{host}:{port}")
}

/// Settings files may carry `//` comments and trailing commas (VS Code JSONC).
fn strip_jsonc(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let (mut in_str, mut esc) = (false, false);
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if in_str {
            out.push(c);
            if esc {
                esc = false
            } else if c == '\\' {
                esc = true
            } else if c == '"' {
                in_str = false
            }
            continue;
        }
        match c {
            '"' => {
                in_str = true;
                out.push(c)
            }
            '/' if chars.peek() == Some(&'/') => {
                for n in chars.by_ref() {
                    if n == '\n' {
                        out.push('\n');
                        break;
                    }
                }
            }
            '/' if chars.peek() == Some(&'*') => {
                chars.next();
                let mut prev = ' ';
                for n in chars.by_ref() {
                    if prev == '*' && n == '/' {
                        break;
                    }
                    prev = n;
                }
            }
            _ => out.push(c),
        }
    }
    // trailing commas before } or ]
    let mut cleaned = String::with_capacity(out.len());
    let bytes: Vec<char> = out.chars().collect();
    for (i, c) in bytes.iter().enumerate() {
        if *c == ',' {
            let next = bytes[i + 1..].iter().find(|n| !n.is_whitespace());
            if matches!(next, Some('}') | Some(']')) {
                continue;
            }
        }
        cleaned.push(*c);
    }
    cleaned
}

fn read_settings(path: &Path) -> Result<Map<String, Value>, String> {
    match fs::read_to_string(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        Err(e) => Err(format!("无法读取 Antigravity 设置：{e}")),
        Ok(text) if text.trim().is_empty() => Ok(Map::new()),
        Ok(text) => match serde_json::from_str::<Value>(&strip_jsonc(&text)) {
            Ok(Value::Object(map)) => Ok(map),
            _ => Err("Antigravity 的 settings.json 格式无法识别，为避免损坏未作修改".into()),
        },
    }
}

pub fn status(host: &str, port: u16, now: u64) -> AntigravityProxyStatus {
    let mut st = AntigravityProxyStatus {
        checked_at: now,
        ..Default::default()
    };
    let Some(app) = bundle() else {
        st.summary = "未检测到 Antigravity".into();
        return st;
    };
    st.installed = true;
    st.antigravity_dir = Some(app.display().to_string());
    // Mac has no DLL; report the component as present so the shared card reads correctly.
    st.dll_present = true;
    st.dll_valid = true;
    st.antigravity_version = std::process::Command::new("/usr/bin/plutil")
        .args(["-extract", "CFBundleShortVersionString", "raw", "-o", "-"])
        .arg(app.join("Contents/Info.plist"))
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
        .filter(|v| !v.is_empty());
    let Some(path) = settings_path() else {
        st.state = AntigravityProxyState::MissingOrInvalidConfig;
        return st;
    };
    match read_settings(&path) {
        Err(e) => {
            st.state = AntigravityProxyState::MissingOrInvalidConfig;
            st.summary = e;
        }
        Ok(map) => {
            let configured = map
                .get("http.proxy")
                .and_then(Value::as_str)
                .unwrap_or_default();
            st.config_present = !configured.is_empty();
            if let Some((h, p)) = configured.trim_start_matches("http://").rsplit_once(':') {
                st.proxy_type = Some("http".into());
                st.proxy_host = Some(h.trim_matches(['[', ']']).to_owned());
                st.proxy_port = p.trim_end_matches('/').parse().ok();
            }
            st.port_matches_guard = configured.trim_end_matches('/') == proxy_url(host, port);
            st.child_injection =
                Some(map.get("http.proxySupport").and_then(Value::as_str) == Some("override"));
            st.state = if !st.config_present {
                AntigravityProxyState::MissingOrInvalidConfig
            } else if !st.port_matches_guard {
                AntigravityProxyState::PortMismatch
            } else {
                AntigravityProxyState::Healthy
            };
            st.summary = match st.state {
                AntigravityProxyState::Healthy => format!("已固定使用 {}", proxy_url(host, port)),
                AntigravityProxyState::PortMismatch => {
                    format!("设置中的代理 {configured} 与守护端口不一致")
                }
                _ => "Antigravity 尚未设置代理，会按系统路径直连".into(),
            };
        }
    }
    st
}

/// Writes `http.proxy` / `http.proxySupport` into the user's Antigravity settings,
/// keeping every other setting. A copy of the original is kept once.
pub fn repair(host: &str, port: u16) -> Result<String, String> {
    if bundle().is_none() {
        return Err("未检测到 Antigravity".into());
    }
    let path = settings_path().ok_or("无法确定用户目录")?;
    let mut map = read_settings(&path)?;
    if let Ok(original) = fs::read(&path) {
        let backup = path.with_file_name("settings.json.nova-backup");
        if !backup.exists() {
            fs::write(&backup, original).map_err(|e| e.to_string())?;
        }
    }
    map.insert("http.proxy".into(), Value::String(proxy_url(host, port)));
    map.insert("http.proxySupport".into(), Value::String("override".into()));
    map.insert("http.proxyStrictSSL".into(), Value::Bool(true));
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(&Value::Object(map)).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.nova-tmp");
    fs::write(&tmp, text + "\n").map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(format!(
        "已为 Antigravity 固定代理 {}，重启 Antigravity 后生效",
        proxy_url(host, port)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn jsonc_comments_and_trailing_commas_are_accepted() {
        let raw = "{\n // editor\n \"a\": \"x//y\", /* note */\n \"b\": [1,2,],\n}\n";
        let v: Value = serde_json::from_str(&strip_jsonc(raw)).unwrap();
        assert_eq!(v["a"], "x//y");
        assert_eq!(v["b"].as_array().unwrap().len(), 2);
    }
}
