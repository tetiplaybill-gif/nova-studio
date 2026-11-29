use super::{Result, terminal::Client, transport};
use cg_protocol::{AccessLevel, GuardSnapshot, Lifecycle, ProtectionState};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver},
    thread,
    time::{Duration, Instant},
};

const MAX_FRAME: u64 = 512 * 1024;
const TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageWindow {
    used_percent: f64,
    pub(crate) window_duration_mins: u64,
    pub(crate) resets_at: Option<u64>,
}

impl UsageWindow {
    pub(crate) fn remaining(&self) -> f64 {
        100.0 - self.used_percent
    }
}

#[derive(Deserialize)]
struct RateLimits {
    primary: Option<UsageWindow>,
    secondary: Option<UsageWindow>,
}

pub(crate) struct Usage {
    pub(crate) windows: Vec<UsageWindow>,
    pub(crate) observed_at: u64,
}

pub(crate) fn eligible(s: &GuardSnapshot) -> bool {
    s.lifecycle == Lifecycle::Armed
        && s.protection == ProtectionState::Monitoring
        && !s.local_launch_hold
        && !s.lockdown
        && !s.is_tripped()
        && !s.is_paused_at(crate::demo::now_unix_secs())
        && s.access.level == AccessLevel::SystemProxy
        && s.access.proxy_addr.is_some()
}

pub(crate) fn refresh() -> Result<Usage> {
    let snapshot = transport::approved_snapshot("codex")
        .map_err(|_| "守护尚未确认 Codex 的联网条件".to_owned())?;
    if !eligible(&snapshot) {
        return Err("等待已核验的系统 HTTP 代理".into());
    }
    let endpoint = snapshot.access.proxy_addr.as_deref().unwrap_or_default();
    let proxy = if endpoint.starts_with("http://") {
        endpoint.to_owned()
    } else {
        format!("http://{endpoint}")
    };
    let program = Client::Codex.program(&snapshot)?;
    let program = program
        .canonicalize()
        .map_err(|_| "无法识别 Codex CLI 的可执行文件")?;
    let verified = Command::new("/usr/bin/codesign")
        .args([
            "--verify",
            "--strict",
            "-R=anchor apple generic and identifier \"codex\" and certificate leaf[subject.OU] = \"2DC432GLL2\"",
        ])
        .arg(&program)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success());
    if !verified {
        return Err("请使用可验证签名的官方 Codex CLI".into());
    }
    let mut child = Command::new(program)
        .arg("app-server")
        .env_remove("http_proxy")
        .env_remove("https_proxy")
        .env_remove("all_proxy")
        .env_remove("no_proxy")
        .env("HTTP_PROXY", &proxy)
        .env("HTTPS_PROXY", &proxy)
        .env("ALL_PROXY", &proxy)
        .env("NO_PROXY", "")
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "无法启动 Codex 额度查询")?;
    let result = query(&mut child);
    // Each manual refresh owns a single helper. Close it even on timeout or malformed responses.
    if child.try_wait().ok().flatten().is_none() {
        let _ = child.kill();
    }
    let _ = child.wait();
    result
}

fn query(child: &mut Child) -> Result<Usage> {
    let mut input = child.stdin.take().ok_or("额度查询输入不可用")?;
    let mut output = BufReader::new(child.stdout.take().ok_or("额度查询输出不可用")?);
    let (tx, rx) = mpsc::sync_channel(8);
    thread::spawn(move || {
        loop {
            let mut line = Vec::new();
            match output.by_ref().take(MAX_FRAME).read_until(b'\n', &mut line) {
                Ok(n) if n > 0 && line.last() == Some(&b'\n') => {}
                _ => break,
            }
            if let Ok(message) = serde_json::from_slice::<Value>(&line)
                && tx.send(message).is_err()
            {
                break;
            }
        }
    });
    let deadline = Instant::now() + TIMEOUT;
    let mut send =
        |value: Value| writeln!(input, "{value}").map_err(|_| "额度查询进程已退出".to_owned());
    send(
        json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"nova_guard","title":"NOVA Guard","version":env!("CARGO_PKG_VERSION")}}}),
    )?;
    answer(&rx, 1, deadline)?;
    send(json!({"method":"initialized"}))?;
    send(json!({"id":2,"method":"account/read","params":{"refreshToken":false}}))?;
    let account = answer(&rx, 2, deadline)?;
    if account["account"]["type"].as_str() != Some("chatgpt") {
        return Err("请先在 Codex 中登录 ChatGPT 订阅账号".into());
    }
    send(json!({"id":3,"method":"account/rateLimits/read"}))?;
    let result = answer(&rx, 3, deadline)?;
    Ok(Usage {
        windows: parse_windows(&result)?,
        observed_at: crate::demo::now_unix_secs(),
    })
}

fn answer(rx: &Receiver<Value>, id: u64, deadline: Instant) -> Result<Value> {
    while let Ok(mut message) = rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
    {
        if Instant::now() >= deadline {
            break;
        }
        if message["id"].as_u64() == Some(id) {
            return message
                .as_object_mut()
                .and_then(|m| m.remove("result"))
                .ok_or_else(|| "额度不可用，请在 Codex 中检查订阅账号是否已登录".into());
        }
    }
    Err("额度查询超时或连接中断".into())
}

fn parse_windows(result: &Value) -> Result<Vec<UsageWindow>> {
    let bucket = result
        .get("rateLimitsByLimitId")
        .and_then(|b| b.get("codex"))
        .or_else(|| {
            result.get("rateLimits").filter(|b| {
                b.get("limitId")
                    .and_then(Value::as_str)
                    .is_none_or(|id| id == "codex")
            })
        })
        .ok_or("此账号未返回 Codex 额度")?;
    let parsed: RateLimits =
        serde_json::from_value(bucket.clone()).map_err(|_| "额度响应格式无效")?;
    let windows: Vec<_> = [parsed.primary, parsed.secondary]
        .into_iter()
        .flatten()
        .filter(|w| (0.0..=100.0).contains(&w.used_percent) && w.window_duration_mins > 0)
        .collect();
    if windows.is_empty() {
        return Err("此账号未返回有效的 Codex 额度窗口".into());
    }
    Ok(windows)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_primary_and_weekly_windows_without_mixing_buckets() {
        let data = json!({
            "rateLimits":{"limitId":"different","primary":{"usedPercent":1,"windowDurationMins":15}},
            "rateLimitsByLimitId":{"codex":{
                "primary":{"usedPercent":25,"windowDurationMins":300,"resetsAt":42},
                "secondary":{"usedPercent":59,"windowDurationMins":10080,"resetsAt":123}
            }}
        });
        let w = parse_windows(&data).unwrap();
        assert_eq!(w[0].remaining(), 75.0);
        assert_eq!(w[1].remaining(), 41.0);
        assert_eq!(w[1].resets_at, Some(123));
    }

    #[test]
    fn reads_only_account_status_and_rate_limits_over_stdio() {
        let fixture = r#"
set -e
IFS= read -r initialize
case "$initialize" in *'"method":"initialize"'*) ;; *) exit 1 ;; esac
printf '%s\n' '{"id":1,"result":{}}'
IFS= read -r initialized
case "$initialized" in *'"method":"initialized"'*) ;; *) exit 1 ;; esac
IFS= read -r account
case "$account" in *'"method":"account/read"'*'"refreshToken":false'*) ;; *) exit 1 ;; esac
printf '%s\n' '{"id":2,"result":{"account":{"type":"chatgpt"}}}'
IFS= read -r limits
case "$limits" in *'"method":"account/rateLimits/read"'*) ;; *) exit 1 ;; esac
printf '%s\n' '{"id":3,"result":{"rateLimits":{"primary":{"usedPercent":72,"windowDurationMins":300}}}}'
"#;
        let mut child = Command::new("/bin/sh")
            .args(["-c", fixture])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let usage = query(&mut child);
        assert!(child.wait().unwrap().success());
        assert_eq!(usage.unwrap().windows[0].remaining(), 28.0);
    }

    #[test]
    fn invalid_or_unrelated_quota_is_unavailable() {
        for data in [
            json!({}),
            json!({"rateLimits":{"limitId":"different","primary":{"usedPercent":100,"windowDurationMins":300}}}),
            json!({"rateLimits":{"primary":{"usedPercent":-1,"windowDurationMins":300}}}),
        ] {
            assert!(parse_windows(&data).is_err());
        }
    }
}
