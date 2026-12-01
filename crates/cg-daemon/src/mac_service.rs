use crate::{
    config_store::ConfigStore,
    coordinator::{start_coordinator_with, CoordinatorHandle},
    engine_runtime::{PlatformProbeRunner, RealEngineActor},
    journal::PlatformRecoveryExecutor,
};
use cg_platform::{default_platform_driver, PlatformDriver};
use cg_protocol::{
    local_socket, read_frame, write_frame, AccountVault, Config, ErrorCode, PipeRequest as Req,
    PipeResponse as Resp,
};
use serde::Deserialize;
use std::{
    fs::{self, File, OpenOptions, Permissions},
    io::{self, Read},
    net::IpAddr,
    os::unix::{
        fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
        io::AsRawFd,
        net::{UnixListener, UnixStream},
    },
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

unsafe extern "C" {
    fn geteuid() -> u32;
    fn umask(mask: u16) -> u16;
    fn getpeereid(s: i32, uid: *mut u32, gid: *mut u32) -> i32;
}
fn same_user(s: &UnixStream) -> bool {
    let (mut uid, mut gid) = (u32::MAX, u32::MAX);
    unsafe { getpeereid(s.as_raw_fd(), &mut uid, &mut gid) == 0 && uid == geteuid() }
}
fn err(msg: impl Into<String>) -> io::Error {
    io::Error::other(msg.into())
}
pub(crate) fn rejected(code: ErrorCode, msg: &str) -> Resp {
    Resp::Error {
        code,
        message: msg.into(),
        receipt: None,
    }
}

#[derive(Deserialize)]
struct PreviousSettings {
    version: u32,
    armed: bool,
    locked: bool,
    rules: Vec<String>,
    notify: bool,
    profiles: Vec<PreviousProfile>,
}
#[derive(Deserialize)]
struct PreviousProfile {
    id: String,
    name: String,
    archived: bool,
}

fn initialize(data: &Path) -> io::Result<()> {
    let store = ConfigStore::new(data);
    if store.path().try_exists()? {
        let meta = fs::symlink_metadata(store.path())?;
        if !meta.is_file() || meta.uid() != unsafe { geteuid() } {
            return Err(err("本机配置文件权限异常"));
        }
        return match store.load_readonly() {
            crate::config_store::LoadedConfig::Loaded(_) => Ok(()),
            _ => Err(err("无法读取本机配置，原文件已保留")),
        };
    }
    let mut cfg = Config {
        monitor_only: true,
        kill_on_fail: false,
        kill_cli_on_fail: false,
        quarantine_on_fail: false,
        sweep_on_exit: false,
        lockdown_on_uncovered: false,
        leak_shield_quic: false,
        wsl_bridge_enabled: false,
        require_antigravity_proxy: false,
        auto_repair_antigravity_proxy: false,
        ..Config::default()
    };
    let previous = data
        .parent()
        .ok_or_else(|| err("缺少用户目录"))?
        .join("state.json");
    if previous.try_exists()? {
        let meta = fs::symlink_metadata(&previous)?;
        if !meta.is_file() || meta.uid() != unsafe { geteuid() } || meta.len() > 2 * 1024 * 1024 {
            return Err(err("原配置文件异常，保留原文件并停止迁移"));
        }
        let old: PreviousSettings =
            serde_json::from_reader(File::open(previous)?).map_err(io::Error::other)?;
        if old.version != 1 {
            return Err(err("原配置版本无法识别，保留原文件并停止迁移"));
        }
        let mut ips = Vec::new();
        let mut countries = Vec::new();
        for item in old.rules {
            if let Ok(ip) = item.parse::<IpAddr>() {
                ips.push(ip.to_string());
            } else if cg_protocol::is_known_region(&item) {
                countries.push(item);
            } else {
                return Err(err("原配置含无效规则，保留原文件并停止迁移"));
            }
        }
        if old.armed && ips.is_empty() && countries.is_empty() {
            return Err(err("已启用的启动规则为空"));
        }
        cfg.first_run = ips.is_empty() && countries.is_empty();
        if !ips.is_empty() {
            cfg.preset = cg_protocol::PolicyPreset::StrictStaticIp;
            if !countries.is_empty() {
                fs::write(
                    data.join("imported-regions.json"),
                    serde_json::to_vec(&(&ips, &countries)).map_err(io::Error::other)?,
                )?;
            }
        }
        cfg.enforce_access_path = false;
        cfg.targets = cg_protocol::default_builtin_targets(&ips, &countries);
        cfg.notify.enabled = old.notify;
        cfg.vaults = old
            .profiles
            .into_iter()
            .map(|v| {
                if !cg_protocol::is_valid_vault_id(&v.id) {
                    return Err(err("原工作区编号无法迁移"));
                }
                let mut a: AccountVault = serde_json::from_value(
                    serde_json::json!({"id":v.id,"name":v.name,"enabled":!v.archived}),
                )
                .map_err(io::Error::other)?;
                a.normalize();
                Ok(a)
            })
            .collect::<io::Result<_>>()?;
        if !old.armed && !cfg.first_run {
            crate::disarm::mark_disarmed(data, "保留原先的暂停设置").map_err(err)?;
        }
        if old.locked {
            fs::write(data.join("legacy-launch-hold"), b"1")?;
        }
    }
    store.save_verified(&cfg).map(|_| ()).map_err(err)
}

/// Personal workspace metadata is saved by the shared single-writer actor. Existing
/// user content stays on disk when the entry is removed.
pub(crate) fn workspace_change(
    data: &Path,
    current: &Config,
    request: &Req,
) -> Option<Result<Config, String>> {
    let mut next = current.clone();
    match request {
        Req::UpsertVault { vault } => {
            let mut vault = vault.clone();
            vault.normalize();
            if !cg_protocol::is_valid_vault_id(&vault.id) {
                return Some(Err("账号仓编号无效".into()));
            }
            let root = data.parent()?.join("Workspaces");
            if let Err(e) = local_socket::private_directory(&root)
                .and_then(|_| local_socket::private_directory(&root.join(&vault.id)))
            {
                return Some(Err(e.to_string()));
            }
            if let Some(existing) = next.vaults.iter_mut().find(|v| v.id == vault.id) {
                *existing = vault
            } else {
                next.vaults.push(vault)
            }
        }
        Req::DeleteVault {
            vault_id,
            purge_disk_data: false,
        } => {
            if !next.vaults.iter().any(|v| &v.id == vault_id) {
                return Some(Err("未找到账号仓".into()));
            }
            next.vaults.retain(|v| &v.id != vault_id);
        }
        _ => return None,
    }
    Some(Ok(next))
}
const LOCKDOWN_MARKER: &str = "lockdown-active";
/// Latched automatic trip (exit failed the rules). Cleared by recovery, re-arm or disarm.
const TRIP_MARKER: &str = "trip-active";

/// The shared engine does not isolate on macOS, so the Mac host derives the trip from
/// the same inputs: enabled targets failing `trip_threshold` times in a row.
fn trip_condition(snap: &cg_protocol::GuardSnapshot) -> bool {
    let cfg = &snap.config;
    snap.targets.iter().any(|t| {
        t.state == cg_protocol::TargetState::Fail
            && t.fail_streak >= cfg.trip_threshold.max(1)
            && cfg.target(&t.id).is_some_and(|c| c.enabled)
            // "出口 IP 不变时不熔断": timeouts and unverifiable results never trip; only an
            // affirmative out-of-policy address or region does.
            && (!cfg.suppress_trip_when_ip_unchanged || verified_mismatch(t))
    })
}
fn marker(data: &Path, name: &str) -> bool {
    data.join(name).exists()
}
fn set_marker(data: &Path, name: &str, on: bool) -> io::Result<()> {
    let path = data.join(name);
    if on {
        OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)
            .map(drop)
    } else {
        match fs::remove_file(path) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }
}
// Reuse the legacy marker so an existing hold survives an upgrade. Presence is
// enough: a corrupt or unreadable marker must never accidentally authorize launch.
fn launch_held(data: &Path) -> bool {
    match fs::symlink_metadata(data.join("legacy-launch-hold")) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => false,
        _ => true,
    }
}
fn set_launch_hold(data: &Path, on: bool) -> io::Result<()> {
    let path = data.join("legacy-launch-hold");
    if on {
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
        {
            Ok(file) => file.sync_all()?,
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
    } else {
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
    }
    File::open(data)?.sync_all()
}
fn with_local_state(mut reply: Resp, data: &Path) -> Resp {
    let snapshot = match &mut reply {
        Resp::Snapshot { snapshot }
        | Resp::Ack {
            snapshot: Some(snapshot),
            ..
        }
        | Resp::LaunchGate {
            snapshot: Some(snapshot),
            ..
        } => Some(snapshot),
        _ => None,
    };
    if let Some(s) = snapshot {
        s.desktop_accounts = crate::mac_desktop_accounts::DesktopAccounts::production(data)
            .map(|a| a.status())
            .unwrap_or_else(|_| cg_protocol::desktop_accounts::DesktopAccountsStatus {
                blocked: true,
                phase: "recovery_required".into(),
                message: "无法核验本机账号资料路径".into(),
                ..Default::default()
            });
        s.local_launch_hold = launch_held(data);
        let manual = marker(data, LOCKDOWN_MARKER);
        let tripped = marker(data, TRIP_MARKER);
        s.lockdown_manual |= manual;
        s.lockdown |= manual || tripped;
        if tripped && s.launch_error.is_empty() {
            s.launch_error =
                "出口未通过规则，已触发熔断。确认出口恢复后在「熔断」页恢复保护。".into();
        }
        s.network_isolation_supported = cg_protocol::mac_system::installed();
        let active_claude_pids: Vec<u32> = if s.desktop_accounts.active_vault_id.is_some()
            && s.agents
                .iter()
                .any(|a| a.id == "claude" && a.running_count > 0)
        {
            cg_platform::macos::running_clients(&s.agents)
                .map(|map| {
                    let mut pids: Vec<u32> = map
                        .into_iter()
                        .filter_map(|(pid, id)| (id == "claude").then_some(pid))
                        .collect();
                    pids.sort_unstable();
                    pids
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        for v in &mut s.vaults {
            let (mut pids, mut apps) = crate::mac_vault::running(&v.id);
            if s.desktop_accounts.active_vault_id.as_deref() == Some(v.id.as_str())
                && !active_claude_pids.is_empty()
            {
                for &pid in &active_claude_pids {
                    if !pids.contains(&pid) {
                        pids.push(pid);
                    }
                }
                if !apps.iter().any(|a| a == "Claude") {
                    apps.push("Claude".into());
                }
            }
            if let Ok(ws) = crate::mac_vault::workspace(data, &v.id) {
                v.vault_dir = ws.to_string_lossy().into_owned();
            }
            if !pids.is_empty() {
                v.state = cg_protocol::VaultRuntimeState::ActiveRunning;
                v.running_pids = pids;
                v.running_apps = apps;
                v.summary = format!(
                    "运行中（{} 个进程：{}）",
                    v.running_pids.len(),
                    v.running_apps.join(", ")
                );
            }
        }
        if let Some(plan) = APPLIED.lock().ok().and_then(|p| *p) {
            s.leak_shield.quic_blocked = plan.quic;
            s.leak_shield.dns_doh_blocked = plan.dns;
            s.leak_shield.ipv6_blocked = plan.ipv6;
            s.leak_shield.active_rules = [plan.quic, plan.dns, plan.ipv6, plan.cut]
                .iter()
                .filter(|b| **b)
                .count();
            s.leak_shield.enabled = s.leak_shield.active_rules > 0;
            s.leak_shield.summary = if plan.cut {
                "pf 断网保护生效中".into()
            } else {
                "由 NOVA 系统组件通过 pf 执行".into()
            };
        }
        let hooked = crate::mac_terminal_hook::installed(data);
        s.hooks.claude_code_hook_installed = hooked;
        s.hooks.pwsh_profile_wrapped = hooked;
        s.hooks.summary = if hooked {
            "终端保护已开启：claude / codex 命令运行前核验出口与启动锁".into()
        } else {
            "终端保护未开启".into()
        };
        cg_platform::macos::label_mac_updates(&mut s.updates);
    }
    reply
}
fn unsupported_preference(old: &Config, new: &Config) -> Option<&'static str> {
    use cg_protocol::CutMode;
    let needs_system = (!old.wfp_boot_guard && new.wfp_boot_guard)
        || (old.cut_mode != new.cut_mode && new.cut_mode != CutMode::Off)
        || (!old.leak_shield_quic && new.leak_shield_quic)
        || (!old.leak_shield_dns_doh && new.leak_shield_dns_doh)
        || (!old.leak_shield_ipv6 && new.leak_shield_ipv6)
        || (!old.env_align_tz && new.env_align_tz);
    if needs_system && !cg_protocol::mac_system::installed() {
        return Some(
            "这项保护需要 NOVA 系统组件。请在「防泄露」页点「安装系统组件」，输入一次管理员密码即可。",
        );
    }
    if new.cut_mode == CutMode::Nics && old.cut_mode != CutMode::Nics {
        return Some("Mac 使用防火墙全局断网，不停用网卡。请选择「防火墙断网」。");
    }
    if old.firewall_backend != new.firewall_backend {
        return Some("Mac 使用系统自带的 pf 防火墙，没有 WFP 引擎可选。");
    }
    if !old.wsl_bridge_enabled && new.wsl_bridge_enabled {
        return Some("WSL 桥接只适用于 Windows。");
    }
    if !old.env_align_location && new.env_align_location {
        return Some("macOS 不允许应用写入系统定位；时区可以自动同步。");
    }
    None
}
/// Match affirmative, out-of-policy network measurements only. Timeouts and
/// reachability probes cannot establish that an application's egress changed.
pub(crate) fn verified_mismatch(status: &cg_protocol::TargetStatus) -> bool {
    use cg_protocol::{AnchorKind, TargetState};
    if status.state != TargetState::Fail || status.anchor_kind == AnchorKind::Reachability {
        return false;
    }
    let Some(ip) = status.ip.as_deref().and_then(|s| s.parse::<IpAddr>().ok()) else {
        return false;
    };
    let by_ip = !status.expect_ips.is_empty();
    let by_country = !status.expect_regions.is_empty();
    if by_ip
        && status
            .expect_ips
            .iter()
            .any(|s| s.parse::<IpAddr>().ok() == Some(ip))
    {
        return false;
    }
    if by_country {
        let Some(country) = status
            .country
            .as_deref()
            .filter(|v| cg_protocol::is_known_region(v))
        else {
            return false;
        };
        if status
            .expect_regions
            .iter()
            .any(|s| s.eq_ignore_ascii_case(country))
        {
            return false;
        }
    }
    by_ip || by_country
}

pub(crate) fn stop_for_verified_mismatch(
    state: &mut cg_core::engine::EngineState,
    previous: &[cg_protocol::TargetStatus],
    now: u64,
) {
    use cg_protocol::{Lifecycle, LogLevel};
    let cfg = &state.config;
    if state.lifecycle != Lifecycle::Armed
        || cfg.monitor_only
        || state.system_shutting_down
        || state.is_paused(now)
        || state.is_in_resume_grace(now)
        || (!cfg.mac_exit_gui_on_mismatch && !cfg.mac_exit_cli_on_mismatch)
    {
        return;
    }
    let mut results = Vec::new();
    for family in &cfg.guarded_agents {
        let violating = state.target_statuses.iter().any(|t| {
            t.checked_at == Some(now)
                && t.fail_streak >= cfg.trip_threshold.max(2)
                && cfg.target(&t.id).and_then(|c| c.bind_agent.as_deref()) == Some(family.as_str())
                && verified_mismatch(t)
                && previous
                    .iter()
                    .any(|p| p.id == t.id && verified_mismatch(p) && p.checked_at < t.checked_at)
                && !(cfg.suppress_trip_when_ip_unchanged
                    && state
                        .last_pass_ips
                        .get(&t.id)
                        .and_then(|ip| ip.parse::<IpAddr>().ok())
                        == t.ip.as_deref().and_then(|ip| ip.parse().ok()))
        });
        if !violating {
            continue;
        }
        let cli = match family.as_str() {
            "claude" => Some("claude-code"),
            "chatgpt" => Some("codex"),
            _ => None,
        };
        for (id, is_cli) in [
            (
                cfg.mac_exit_gui_on_mismatch.then_some(family.as_str()),
                false,
            ),
            (cli.filter(|_| cfg.mac_exit_cli_on_mismatch), true),
        ] {
            let Some(id) = id else { continue };
            match cg_platform::macos::stop_selected(id, is_cli) {
                Ok(stopped) if !stopped.is_empty() => results.push((
                    LogLevel::Audit,
                    format!(
                        "{id} 连续实测出口不符合规则，已确认 {} 个当前用户进程退出",
                        stopped.len()
                    ),
                )),
                Err(_) => results.push((
                    LogLevel::Warn,
                    format!("{id} 本轮未能确认进程退出，请查看进程实况"),
                )),
                _ => {}
            }
        }
    }
    for (level, note) in results {
        state.push_log(now, level, "mac_process_guard", &note);
    }
}
pub(crate) static VAULT_LAUNCH: std::sync::Mutex<()> = std::sync::Mutex::new(());

pub(crate) fn local_snapshot(coord: &CoordinatorHandle, data: &Path) -> cg_protocol::GuardSnapshot {
    match with_local_state(
        Resp::Snapshot {
            snapshot: Box::new(coord.snapshot()),
        },
        data,
    ) {
        Resp::Snapshot { snapshot } => *snapshot,
        _ => unreachable!("snapshot projection preserves response kind"),
    }
}

/// Order is part of the account isolation contract: no new route while the old client is
/// alive; no new client until the fresh per-account gate passed. Never replay a failed launch.
fn complete_claude_switch(
    stop: impl FnOnce() -> Result<(), String>,
    verify: impl FnOnce() -> Result<(), String>,
    launch: impl FnOnce() -> Result<String, String>,
) -> Result<String, String> {
    stop()?;
    verify()?;
    launch()
}

/// Switching a selector is not evidence that the exit changed. Always ask the ordinary
/// per-vault gate again after a fresh probe, and leave all application launches to the caller.
fn prepare_vault_route(
    snap: &cg_protocol::GuardSnapshot,
    vault: &AccountVault,
    app: cg_protocol::VaultAppTarget,
    mut call: impl FnMut(Req) -> Resp,
) -> Result<(), String> {
    let gate = || Req::FastHookGate {
        agent_id: app.agent_id().into(),
        vault_id: Some(vault.id.clone()),
        hook_event: None,
    };
    let verdict = |r: Resp| match r {
        Resp::FastGateVerdict { allowed: true, .. } => Ok(()),
        Resp::FastGateVerdict { reason, .. }
        | Resp::Error {
            message: reason, ..
        } => Err(reason),
        _ => Err("守护服务未返回账号仓许可".to_string()),
    };
    let first = verdict(call(gate()));
    if first.is_ok() {
        return first;
    }
    let mismatch = snap.vaults.iter().any(|v| {
        v.id == vault.id
            && v.state == cg_protocol::VaultRuntimeState::EgressMismatch
            && v.cooldown_remaining_secs == 0
    });
    if !vault.auto_align_mihomo_on_vault_launch
        || !mismatch
        || snap.lifecycle != cg_protocol::Lifecycle::Armed
        || snap.lockdown
        || snap.is_tripped()
        || snap.local_launch_hold
        || snap.is_paused_at(now_secs())
    {
        return first;
    }
    let group = vault
        .preferred_mihomo_group
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or("请先为账号仓选择代理策略组")?;
    let node = vault
        .preferred_mihomo_node
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or("请先为账号仓选择代理节点")?;
    // A shared selector can also move other open accounts. Never silently reroute them.
    if snap.vaults.iter().any(|v| {
        !v.running_pids.is_empty()
            && snap
                .config
                .vaults
                .iter()
                .find(|c| c.id == v.id)
                .is_none_or(|c| {
                    c.dedicated_proxy_port.is_none()
                        || c.preferred_mihomo_group.as_deref() == Some(group)
                })
    }) {
        return Err(
            "仍有账号仓使用这条共享代理，请先停止这些账号仓，或为各账号配置独立代理端口".into(),
        );
    }
    match call(Req::SwitchProxyNode {
        group: group.into(),
        node: node.into(),
        close_connections: false,
    }) {
        Resp::Ack { .. } => {}
        Resp::Error { message, .. } => return Err(format!("代理切换未完成：{message}")),
        _ => return Err("代理没有确认切换，未启动客户端".into()),
    }
    match call(Req::RecheckNow { target_id: None }) {
        Resp::Ack { .. } | Resp::Snapshot { .. } => {}
        Resp::Error { message, .. } => return Err(format!("切换后的出口核验未完成：{message}")),
        _ => return Err("切换后的出口核验未完成，未启动客户端".into()),
    }
    verdict(call(gate())).map_err(|e| format!("已请求切换代理，但账号出口仍未放行：{e}"))
}

fn recovery_confirmed(req: &Req, reply: &Resp) -> bool {
    let s = match reply {
        Resp::Ack {
            snapshot: Some(s), ..
        }
        | Resp::Snapshot { snapshot: s } => s,
        _ => return false,
    };
    if matches!(req, Req::DisarmAndRestoreFlowB { .. }) {
        return s.lifecycle == cg_protocol::Lifecycle::Disarmed;
    }
    matches!(req, Req::RecoverSafeFlowA | Req::Rearm)
        && s.lifecycle == cg_protocol::Lifecycle::Armed
        && s.protection == cg_protocol::ProtectionState::Monitoring
        && !s.checking
        && !s.is_tripped()
        && !s.lockdown
        && s.checked_at.is_some_and(|at| {
            now_secs().saturating_sub(at) <= s.config.hook_freshness_ttl_secs.clamp(10, 300)
        })
        && s.config.targets.iter().filter(|t| t.enabled).all(|t| {
            s.targets
                .iter()
                .any(|st| st.id == t.id && st.state == cg_protocol::TargetState::Pass)
        })
}

fn finish_recovery(data: &Path, req: &Req, reply: &Resp) -> io::Result<()> {
    if recovery_confirmed(req, reply) {
        set_marker(data, TRIP_MARKER, false)?;
    }
    Ok(())
}

pub(crate) fn dispatch(coord: &CoordinatorHandle, data: &Path, req: Req) -> Resp {
    use Req::*;
    let unsupported = |msg: &str| rejected(ErrorCode::Unsupported, msg);
    // Configuration must not change halfway through an exclusive profile transaction.
    let _config_lock = if matches!(
        &req,
        SaveConfig { .. } | CompleteOnboarding { .. } | UpsertVault { .. } | DeleteVault { .. }
    ) {
        match VAULT_LAUNCH.try_lock() {
            Ok(lock) => Some(lock),
            Err(_) => return rejected(ErrorCode::Busy, "账号正在切换，请待核验结束后修改设置"),
        }
    } else {
        None
    };
    if let DeleteVault { vault_id, .. } = &req {
        if crate::mac_desktop_accounts::DesktopAccounts::production(data)
            .is_ok_and(|a| a.status().accounts.iter().any(|v| &v.vault_id == vault_id))
        {
            return rejected(
                ErrorCode::IllegalState,
                "此仓含已登记的 Claude 资料，不能删除；可停用并保留资料",
            );
        }
    }
    match &req {
        ClaudeDesktopAccount {
            vault_id,
            action,
            confirmed,
        } => {
            let Ok(_lock) = VAULT_LAUNCH.try_lock() else {
                return rejected(ErrorCode::Busy, "另一个账号正在启动或切换，请稍候");
            };
            return crate::mac_desktop_switch::execute(coord, data, vault_id, *action, *confirmed);
        }
        SwitchClaudeAccount {
            app: cg_protocol::VaultAppTarget::ClaudeDesktop,
            ..
        }
        | LaunchVault {
            app: cg_protocol::VaultAppTarget::ClaudeDesktop,
            ..
        } => {
            return rejected(ErrorCode::IllegalState,"旧的 Claude 独立目录启动已停用，请使用「登记当前账号／切换桌面账号」完成 IP 与资料核验");
        }
        CheckLaunchGate {
            agent_id: Some(agent),
        }
        | FastHookGate {
            agent_id: agent, ..
        } if agent == "claude" && local_snapshot(coord, data).desktop_accounts.blocked => {
            return rejected(
                ErrorCode::IllegalState,
                "Claude 桌面账号尚未通过指定 IP 与资料核验，已熔断启动",
            );
        }
        RecoverSafeFlowA
            if marker(data, TRIP_MARKER)
                && coord.snapshot().protection == cg_protocol::ProtectionState::Monitoring =>
        {
            // The Mac reconciliation layer can latch a trip independently of the core
            // engine. Recover that latch only after a new successful observation, never
            // by clearing it ahead of the core operation (which would reject Monitoring).
            let checked = coord.dispatch(Req::RecheckNow { target_id: None });
            if !recovery_confirmed(&req, &checked) {
                return rejected(
                    ErrorCode::IllegalState,
                    "出口尚未重新核验通过，已保留熔断保护。请确认代理恢复后重试；全局断网可由你选择「解除防护并还原」。",
                );
            }
            return match finish_recovery(data, &req, &checked) {
                Ok(()) => checked,
                Err(_) => rejected(ErrorCode::IoFailed, "核验通过，但本机熔断锁未能清除"),
            };
        }
        SaveConfig { config } | CompleteOnboarding { config } => {
            if crate::mac_desktop_accounts::DesktopAccounts::production(data).is_ok_and(|a| {
                a.status()
                    .accounts
                    .iter()
                    .any(|a| !config.vaults.iter().any(|v| v.id == a.vault_id))
            }) {
                return rejected(
                    ErrorCode::IllegalState,
                    "新设置不能移除已经登记 Claude 资料的账号仓；可先停用并保留资料",
                );
            }
            if let Some(reason) = unsupported_preference(&coord.snapshot().config, config) {
                return unsupported(reason);
            }
        }
        SetLocalLaunchHold { on } => {
            if !*on {
                let _ = set_marker(data, LOCKDOWN_MARKER, false);
            }
            return match set_launch_hold(data, *on) {
                Ok(()) => Resp::Ack {
                    receipt: None,
                    snapshot: Some(Box::new(coord.snapshot())),
                },
                Err(_) => rejected(
                    ErrorCode::IoFailed,
                    "无法保存本机启动锁，请检查 NOVA 数据目录权限",
                ),
            };
        }
        SwitchClaudeAccount {
            vault_id,
            app,
            confirmed,
        } => {
            let Ok(_switch) = VAULT_LAUNCH.try_lock() else {
                return rejected(ErrorCode::Busy, "另一个账号正在切换或启动，请稍候");
            };
            let snap = local_snapshot(coord, data);
            let Some(vault) = snap
                .config
                .vaults
                .iter()
                .find(|v| &v.id == vault_id)
                .cloned()
            else {
                return rejected(ErrorCode::NotFound, "找不到这个账号仓");
            };
            if let Err(e) = cg_protocol::accounts::validate_claude_switch(&vault, *app, *confirmed)
            {
                return rejected(ErrorCode::ValidationFailed, e);
            }
            if snap.lifecycle != cg_protocol::Lifecycle::Armed
                || snap.lockdown
                || snap.local_launch_hold
                || snap.is_tripped()
                || snap.is_paused_at(now_secs())
                || snap.protection == cg_protocol::ProtectionState::Degraded
                || snap
                    .vaults
                    .iter()
                    .any(|v| v.id == vault.id && v.cooldown_remaining_secs > 0)
            {
                return rejected(
                    ErrorCode::IllegalState,
                    "守护未放行或账号仍在冷静期，未关闭当前 Claude",
                );
            }
            if let Err(e) = crate::mac_vault::preflight_claude(data, &vault, *app) {
                return rejected(ErrorCode::IoFailed, &e.to_string());
            }
            let first = dispatch(
                coord,
                data,
                FastHookGate {
                    agent_id: app.agent_id().into(),
                    vault_id: Some(vault_id.clone()),
                    hook_event: None,
                },
            );
            // A non-controllable VPN must be aligned by the user, never guessed or silently
            // replaced. Do this check before closing their working client.
            let can_align = vault.auto_align_mihomo_on_vault_launch
                && vault
                    .preferred_mihomo_group
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty())
                && vault
                    .preferred_mihomo_node
                    .as_deref()
                    .is_some_and(|s| !s.trim().is_empty());
            if !matches!(first, Resp::FastGateVerdict { allowed: true, .. }) && !can_align {
                return rejected(
                    ErrorCode::IllegalState,
                    "目标账号的绑定 IP 尚未通过。请先连接对应出口，或配置独立端口／可控节点；当前 Claude 保持运行",
                );
            }
            if !matches!(first, Resp::FastGateVerdict { allowed: true, .. }) {
                if !snap.mihomo.available {
                    return rejected(
                        ErrorCode::IllegalState,
                        "未检测到可用的代理节点控制接口，请先连接目标账号绑定的 IP；当前 Claude 保持运行",
                    );
                }
                match cg_platform::macos::running_clients(&snap.agents) {
                    Ok(running) if running.values().all(|id| id == app.agent_id()) => {}
                    Ok(_) => {
                        return rejected(
                            ErrorCode::IllegalState,
                            "当前仍有其他 AI 客户端运行，自动切换共享出口可能影响它们。请先连接目标出口或停止这些客户端，再切换账号",
                        );
                    }
                    Err(_) => {
                        return rejected(
                            ErrorCode::IoFailed,
                            "暂时无法确认共享通道的使用情况，未关闭 Claude 或切换代理",
                        );
                    }
                }
            }
            let result = complete_claude_switch(
                || crate::mac_vault::stop_claude(*app).map_err(|e| e.to_string()),
                || {
                    match dispatch(coord, data, RecheckNow { target_id: None }) {
                        Resp::Ack { .. } | Resp::Snapshot { .. } => {}
                        _ => return Err("旧 Claude 已退出，但出口复检未完成；未启动新账号".into()),
                    }
                    let current = local_snapshot(coord, data);
                    if current.cfg_rev != snap.cfg_rev {
                        return Err("切换期间账号配置已改变，请重新核验".into());
                    }
                    prepare_vault_route(&current, &vault, *app, |r| dispatch(coord, data, r))
                },
                || {
                    let current = local_snapshot(coord, data);
                    if current.cfg_rev != snap.cfg_rev
                        || current.local_launch_hold
                        || current.lockdown
                        || current.is_tripped()
                        || current.is_paused_at(now_secs())
                        || current.lifecycle != cg_protocol::Lifecycle::Armed
                    {
                        return Err("切换期间守护状态改变，未启动新账号".into());
                    }
                    crate::mac_vault::launch(data, &vault, *app, &current.config.proxy_host, true)
                        .map_err(|e| e.to_string())
                },
            );
            return match result {
                Ok(message) => {
                    let mut receipt = cg_protocol::OperationReceipt::new(
                        format!("claude-switch-{}-{}", vault.id, now_secs()),
                        cg_protocol::OperationStatus::Verified,
                    );
                    receipt.verified_scope = format!("{}:{}", vault.id, app.agent_id());
                    receipt.push_item(
                        "account_switch",
                        cg_protocol::OperationStatus::Verified,
                        message,
                    );
                    Resp::Ack {
                        receipt: Some(receipt),
                        snapshot: Some(Box::new(coord.snapshot())),
                    }
                }
                Err(e) => rejected(ErrorCode::IllegalState, &e),
            };
        }
        LaunchVault { vault_id, app, .. } => {
            let Ok(_launch) = VAULT_LAUNCH.try_lock() else {
                return rejected(ErrorCode::Busy, "另一个账号仓正在核验或启动，请稍候");
            };
            let mut snap = coord.snapshot();
            snap.local_launch_hold |= launch_held(data);
            snap.lockdown |= marker(data, LOCKDOWN_MARKER) || marker(data, TRIP_MARKER);
            let Some(vault) = snap
                .config
                .vaults
                .iter()
                .find(|v| &v.id == vault_id)
                .cloned()
            else {
                return rejected(ErrorCode::InvalidRequest, "找不到这个账号仓");
            };
            if !vault.enabled {
                return rejected(ErrorCode::IllegalState, "这个账号仓已停用");
            }
            if let Err(reason) =
                prepare_vault_route(&snap, &vault, *app, |r| dispatch(coord, data, r))
            {
                return rejected(ErrorCode::IllegalState, &format!("账号仓未放行：{reason}"));
            }
            let current = coord.snapshot();
            if current.cfg_rev != snap.cfg_rev
                || launch_held(data)
                || marker(data, LOCKDOWN_MARKER)
                || marker(data, TRIP_MARKER)
            {
                return rejected(
                    ErrorCode::IllegalState,
                    "核验期间策略已改变或启动被锁定，请重新核验",
                );
            }
            return match crate::mac_vault::launch(
                data,
                &vault,
                *app,
                &snap.config.proxy_host,
                false,
            ) {
                Ok(_) => Resp::Ack {
                    receipt: None,
                    snapshot: Some(Box::new(coord.snapshot())),
                },
                Err(e) => rejected(ErrorCode::IoFailed, &e.to_string()),
            };
        }
        RepairAntigravityProxy => {
            let cfg = coord.snapshot().config;
            return match cg_platform::macos_antigravity::repair(&cfg.proxy_host, cfg.proxy_port) {
                Ok(_) => Resp::Ack {
                    receipt: None,
                    snapshot: Some(Box::new(coord.snapshot())),
                },
                Err(e) => rejected(ErrorCode::IoFailed, &e),
            };
        }
        StopVault { vault_id } => {
            crate::mac_vault::stop(vault_id);
            if crate::mac_desktop_accounts::DesktopAccounts::production(data)
                .ok()
                .and_then(|a| a.status().active_vault_id)
                .as_deref()
                == Some(vault_id.as_str())
            {
                let _ = crate::mac_vault::stop_claude(cg_protocol::VaultAppTarget::ClaudeDesktop);
            }
            return Resp::Ack {
                receipt: None,
                snapshot: Some(Box::new(local_snapshot(coord, data))),
            };
        }
        SyncLeakShield if cg_protocol::mac_system::installed() => {
            return match push_plan(desired_plan(&coord.snapshot(), data)) {
                Ok(_) => Resp::Ack {
                    receipt: None,
                    snapshot: Some(Box::new(coord.snapshot())),
                },
                Err(e) => rejected(ErrorCode::IoFailed, &format!("系统组件未能加载规则：{e}")),
            };
        }
        ConfigureCliHooks {
            install_claude_code,
            install_pwsh_profile,
            ..
        } => {
            let install = *install_claude_code || *install_pwsh_profile;
            return match crate::mac_terminal_hook::configure(data, install) {
                Ok(_) => Resp::Ack {
                    receipt: None,
                    snapshot: Some(Box::new(coord.snapshot())),
                },
                Err(e) => rejected(ErrorCode::IoFailed, &e.to_string()),
            };
        }
        SetManualLockdown { on: true } | TriggerPanicLockdown => {
            // Mac lockdown: lock every managed launch, quit the guarded clients of this user
            // and, when the system component is installed and a cut mode is chosen, cut the
            // network with pf (applied by the reconcile loop from the marker below).
            if coord.snapshot().lifecycle == cg_protocol::Lifecycle::Unconfigured {
                return rejected(ErrorCode::IllegalState, "完成首次配置前不能紧急封锁");
            }
            if set_marker(data, LOCKDOWN_MARKER, true).is_err()
                || set_launch_hold(data, true).is_err()
            {
                return rejected(
                    ErrorCode::IoFailed,
                    "无法保存本机启动锁，请检查 NOVA 数据目录权限",
                );
            }
            let agents = coord.snapshot().config.guarded_agents.clone();
            let mut failed = Vec::new();
            for family in &agents {
                let cli = match family.as_str() {
                    "claude" => Some("claude-code"),
                    "chatgpt" => Some("codex"),
                    _ => None,
                };
                for (id, is_cli) in [(Some(family.as_str()), false), (cli, true)] {
                    let Some(id) = id else { continue };
                    if cg_platform::macos::stop_selected(id, is_cli).is_err() {
                        failed.push(id.to_owned());
                    }
                }
            }
            if !failed.is_empty() {
                return rejected(
                    ErrorCode::IoFailed,
                    &format!(
                        "已锁定受管启动，但未能确认以下客户端退出：{}。请在「熔断 → 防线与进程实况」查看。",
                        failed.join("、")
                    ),
                );
            }
            return Resp::Ack {
                receipt: None,
                snapshot: Some(Box::new(coord.snapshot())),
            };
        }
        SetManualLockdown { on: false }
            if launch_held(data) || marker(data, LOCKDOWN_MARKER) || marker(data, TRIP_MARKER) =>
        {
            let _ = set_marker(data, LOCKDOWN_MARKER, false);
            let _ = set_marker(data, TRIP_MARKER, false);
            return match set_launch_hold(data, false) {
                Ok(()) => Resp::Ack {
                    receipt: None,
                    snapshot: Some(Box::new(coord.snapshot())),
                },
                Err(_) => rejected(ErrorCode::IoFailed, "旧版启动锁未能解除"),
            };
        }
        CheckLaunchGate { .. } | FastHookGate { .. } if launch_held(data) => {
            return rejected(
                ErrorCode::IllegalState,
                "NOVA 受管启动已锁定，可在「熔断 → 策略与开关」解除启动锁",
            );
        }
        _ => {}
    }
    if let Some(reason) = local_socket::unavailable_reason(&req) {
        return unsupported(reason);
    }
    let recovery = matches!(
        req,
        Req::RecoverSafeFlowA | Req::Rearm | Req::DisarmAndRestoreFlowB { .. }
    );
    let gate = matches!(req, Req::CheckLaunchGate { .. } | Req::FastHookGate { .. });
    let disarm = matches!(req, Req::DisarmAndRestoreFlowB { .. });
    let reply = coord.dispatch(req.clone());
    if recovery {
        if finish_recovery(data, &req, &reply).is_err() {
            return rejected(
                ErrorCode::IoFailed,
                "出口已核验，但未能清除本机熔断锁，请检查数据目录权限",
            );
        }
    }
    if disarm && matches!(reply, Resp::Ack { .. } | Resp::Snapshot { .. }) {
        let _ = set_marker(data, LOCKDOWN_MARKER, false);
    }
    if disarm && matches!(reply, Resp::Ack { .. }) && launch_held(data) {
        if set_launch_hold(data, false).is_err() {
            return rejected(ErrorCode::IoFailed, "未能解除原启动锁");
        }
    }
    if gate
        && matches!(
            reply,
            Resp::FastGateVerdict { allowed: true, .. } | Resp::LaunchGate { allowed: true, .. }
        )
    {
        if launch_held(data) {
            return rejected(ErrorCode::IllegalState, "核验期间已锁定受管启动");
        }
        let state = coord.snapshot();
        if state.config.enforce_access_path {
            let hosts = cg_core::access::monitored_hosts(&state.config);
            let observed = cg_platform::macos::MacPlatformDriver.inspect_access_path(&hosts);
            if !observed.is_ok_and(|(_, path)| path.is_known()) {
                return rejected(
                    ErrorCode::IllegalState,
                    "启动已拒绝：目前无法确认系统代理或默认隧道路由。请检查 macOS 网络设置后重试。",
                );
            }
        }
        let file = data.join("imported-regions.json");
        if file.exists() {
            let Ok((ips, regions)) = File::open(file).and_then(|f| {
                serde_json::from_reader::<_, (Vec<String>, Vec<String>)>(f)
                    .map_err(io::Error::other)
            }) else {
                return rejected(ErrorCode::IoFailed, "无法读取原启动规则");
            };
            let snapshot = &state;
            if snapshot.lifecycle == cg_protocol::Lifecycle::Armed
                && snapshot.config.targets.iter().any(|t| {
                    t.enabled
                        && t.expect_ips == ips
                        && t.expect_regions == regions
                        && t.anchor_kind != cg_protocol::AnchorKind::Reachability
                        && !snapshot
                            .targets
                            .iter()
                            .find(|st| st.id == t.id)
                            .and_then(|st| st.country.as_ref())
                            .is_some_and(|cc| regions.contains(cc))
                })
            {
                return rejected(
                    ErrorCode::IllegalState,
                    "当前出口未同时满足原配置中的地区与 IP 规则",
                );
            }
        }
    }
    reply
}

#[derive(Default)]
struct Lifetime {
    frontend_closed: AtomicBool,
    keep: AtomicBool,
}
fn handle(
    s: UnixStream,
    coord: &CoordinatorHandle,
    data: &Path,
    life: &Lifetime,
) -> io::Result<()> {
    if !same_user(&s) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "无权访问当前登录用户的守护服务",
        ));
    }
    // Darwin inherits O_NONBLOCK from the listener, even for a connected peer.
    s.set_nonblocking(false)?;
    s.set_read_timeout(Some(Duration::from_secs(5)))?;
    s.set_write_timeout(Some(Duration::from_secs(8)))?;
    let mut s = s;
    let req = read_frame(&mut s).map_err(io::Error::other)?;
    match req {
        local_socket::UserRequest::Guard(req) => {
            write_frame(&mut s, &with_local_state(dispatch(coord, data, *req), data))
        }
        local_socket::UserRequest::Session(op) => {
            life.keep.store(
                matches!(op, local_socket::SessionControl::KeepMonitoring),
                Ordering::Release,
            );
            write_frame(&mut s, &true)
        }
    }
    .map_err(io::Error::other)
}
fn bind(data: &Path) -> io::Result<(File, UnixListener, PathBuf)> {
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(data.join("session.lock"))?;
    lock.try_lock().map_err(io::Error::other)?;
    let socket = local_socket::path_for(data)?;
    match fs::symlink_metadata(&socket) {
        Ok(meta) if meta.file_type().is_socket() && meta.uid() == unsafe { geteuid() } => {
            if UnixStream::connect(&socket).is_ok() {
                return Err(err("用户服务已运行"));
            }
            fs::remove_file(&socket)?;
        }
        Ok(_) => return Err(err("控制套接字位置已被其他文件使用")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let listener = UnixListener::bind(&socket)?;
    fs::set_permissions(&socket, Permissions::from_mode(0o600))?;
    listener.set_nonblocking(true)?;
    Ok((lock, listener, socket))
}
/// Rules the system component last confirmed, shown in the console's shield status.
static APPLIED: std::sync::Mutex<Option<cg_protocol::mac_system::FilterPlan>> =
    std::sync::Mutex::new(None);

fn push_plan(
    plan: cg_protocol::mac_system::FilterPlan,
) -> io::Result<cg_protocol::mac_system::FilterPlan> {
    use cg_protocol::mac_system::{call, SystemRequest};
    let applied = call(&SystemRequest::Filter { plan }).map(|r| r.applied);
    if let Ok(mut slot) = APPLIED.lock() {
        *slot = applied.as_ref().ok().copied();
    }
    applied
}

/// State of the reconcile loop that drives the root system component.
#[derive(Default)]
struct SystemSync {
    sent: Option<cg_protocol::mac_system::FilterPlan>,
    refreshed: Option<Instant>,
    tz_attempted: String,
    last_error: String,
    ag_repaired: bool,
}

pub(crate) fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// What NOVA's pf anchor should contain right now.
fn desired_plan(
    snap: &cg_protocol::GuardSnapshot,
    data: &Path,
) -> cg_protocol::mac_system::FilterPlan {
    use cg_protocol::{mac_system::FilterPlan, CutMode, Lifecycle};
    let cfg = &snap.config;
    let armed = snap.lifecycle == Lifecycle::Armed;
    let active = armed && !snap.is_paused_at(now_secs());
    let enforcing = active && !cfg.monitor_only;
    let manual = marker(data, LOCKDOWN_MARKER);
    let cut_enabled = cfg.cut_mode != CutMode::Off;
    let uncovered = enforcing && cfg.lockdown_on_uncovered && snap.access.is_uncovered();
    FilterPlan {
        quic: active && cfg.leak_shield_quic,
        dns: active && cfg.leak_shield_dns_doh,
        ipv6: active && cfg.leak_shield_ipv6,
        cut: cut_enabled && (manual || uncovered || (armed && marker(data, TRIP_MARKER))),
        boot_cut: armed && !cfg.monitor_only && cut_enabled && cfg.wfp_boot_guard,
    }
}

fn reconcile_system(coord: &CoordinatorHandle, data: &Path, sync: &mut SystemSync) {
    use cg_protocol::mac_system::installed;
    let snap = coord.snapshot();
    let now = now_secs();
    let enforcing = snap.lifecycle == cg_protocol::Lifecycle::Armed
        && !snap.config.monitor_only
        && !snap.is_paused_at(now);
    let tripping = enforcing && trip_condition(&snap);
    if tripping && !marker(data, TRIP_MARKER) && set_marker(data, TRIP_MARKER, true).is_ok() {
        eprintln!("[nova] exit failed the rules; trip latched");
    }
    // Trip actions that need no root: quit the guarded clients while the trip lasts.
    if enforcing && (tripping || marker(data, TRIP_MARKER)) {
        for family in &snap.config.guarded_agents {
            if snap.config.quarantine_on_fail || snap.config.kill_on_fail {
                let _ = cg_platform::macos::stop_selected(family, false);
            }
            let cli = match family.as_str() {
                "claude" => Some("claude-code"),
                "chatgpt" => Some("codex"),
                _ => None,
            };
            if let Some(cli) = cli.filter(|_| snap.config.kill_cli_on_fail) {
                let _ = cg_platform::macos::stop_selected(cli, true);
            }
        }
    }
    if snap.config.auto_repair_antigravity_proxy && !sync.ag_repaired {
        let st = cg_platform::macos_antigravity::status(
            &snap.config.proxy_host,
            snap.config.proxy_port,
            now,
        );
        if st.installed && !st.state.is_healthy() {
            sync.ag_repaired = cg_platform::macos_antigravity::repair(
                &snap.config.proxy_host,
                snap.config.proxy_port,
            )
            .is_ok();
        }
    }
    if !installed() {
        return;
    }
    let plan = desired_plan(&snap, data);
    let stale = sync
        .refreshed
        .is_none_or(|t| t.elapsed() > Duration::from_secs(60));
    if sync.sent != Some(plan) || stale {
        match push_plan(plan) {
            Ok(applied) => {
                if sync.sent != Some(plan) && (plan.cut || sync.sent.is_some_and(|p| p.cut)) {
                    eprintln!(
                        "[nova] pf kill switch {}",
                        if plan.cut { "on" } else { "off" }
                    );
                }
                sync.sent = Some(applied);
                sync.refreshed = Some(Instant::now());
                sync.last_error.clear();
            }
            Err(e) => {
                sync.sent = None;
                sync.last_error = e.to_string();
            }
        }
    }
    // Automatic time zone: follow the verified exit while the option is on.
    if snap.config.env_align_tz && snap.lifecycle == cg_protocol::Lifecycle::Armed {
        let target = cg_core::envcheck::pick_egress(&snap.targets)
            .and_then(|(country, colo)| {
                cg_core::geo::resolve(colo.as_deref(), country.as_deref()).or_else(|| {
                    (country.as_deref() == Some("US"))
                        .then(|| cg_core::geo::by_colo("LAX"))
                        .flatten()
                })
            })
            .map(cg_core::geo::iana_tz)
            .unwrap_or_default();
        let current = crate::mac_system::current_zone();
        if !target.is_empty() && current != target && sync.tz_attempted != target {
            sync.tz_attempted = target.to_owned();
            let _ = coord.dispatch(Req::ApplyEnvAlignment {
                align_tz: true,
                align_location: false,
            });
        } else if current == target {
            sync.tz_attempted.clear();
        }
    }
}

/// On a normal exit keep only what must stay fail-closed (an active kill switch or the
/// boot-time cut); shields that need the running guard are removed.
fn release_system(coord: &CoordinatorHandle, data: &Path) {
    use cg_protocol::mac_system::{call, installed, FilterPlan, SystemRequest};
    if !installed() {
        return;
    }
    let want = desired_plan(&coord.snapshot(), data);
    let keep = FilterPlan {
        cut: want.cut,
        boot_cut: want.boot_cut,
        ..Default::default()
    };
    let _ = call(&SystemRequest::Filter { plan: keep });
}

fn observe(coord: &CoordinatorHandle, driver: &dyn PlatformDriver) {
    use cg_platform::{access_win::AccessInfo, netwatch_win};
    use cg_protocol::LeakReport;
    let snap = coord.snapshot();
    let mut agents = snap.agents.clone();
    for a in &mut agents {
        let paths = if a.kind == cg_protocol::AgentKind::Gui {
            driver.discover_agent_exes(&a.id)
        } else {
            driver.discover_cli_exes(&a.id)
        };
        if let Ok(paths) = paths {
            a.install_paths = paths
                .into_iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect();
            a.installed = !a.install_paths.is_empty();
        }
    }
    let pids = cg_platform::macos::running_clients(&agents);
    if let Ok(map) = &pids {
        for a in &mut agents {
            a.running_count = map.values().filter(|id| *id == &a.id).count();
        }
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let info = AccessInfo::from(&snap.access);
    let mut collection_failed = false;
    let leak = if !snap.config.leak_watch || snap.access.tun_iface.is_some() {
        LeakReport::not_applicable(
            &info.path,
            if snap.config.leak_watch {
                "当前由 TUN 网卡承载流量"
            } else {
                "直连泄露观察已关闭"
            },
            now,
        )
    } else {
        match (pids, driver.scan_tcp_connections()) {
            (Ok(pids), Ok(conns)) => {
                let port = snap
                    .access
                    .proxy_addr
                    .as_deref()
                    .and_then(|s| s.rsplit_once(':'))
                    .and_then(|(_, p)| p.parse().ok())
                    .unwrap_or(snap.config.proxy_port);
                netwatch_win::fold(&conns, &pids, port, &info, now)
            }
            _ => {
                collection_failed = true;
                LeakReport::not_applicable(
                    &info.path,
                    "无法读取本机的连接或进程，泄露状态未知",
                    now,
                )
            }
        }
    };
    let env = match driver.read_env_info() {
        Ok(e) => cg_core::envcheck::evaluate(&snap.config, e, &snap.targets),
        Err(e) => cg_protocol::EnvCheck {
            note: e.to_string(),
            ..Default::default()
        },
    };
    let mut self_check = snap.self_check;
    self_check.leak_radar_active = leak.applicable;
    if let Some(item) = self_check
        .items
        .iter_mut()
        .find(|item| item.id == "leak_radar")
    {
        use cg_protocol::SelfCheckStatus;
        item.status = if !snap.config.leak_watch {
            SelfCheckStatus::Disabled
        } else if collection_failed {
            SelfCheckStatus::Degraded
        } else if !leak.applicable {
            SelfCheckStatus::Unknown
        } else {
            SelfCheckStatus::Healthy
        };
        item.detail = if leak.applicable {
            format!("lsof 已采集受管应用的 {} 条连接", leak.agent_conns)
        } else {
            leak.note.clone()
        };
    }
    coord.try_send_telemetry(crate::coordinator::TelemetryBundle {
        cfg_rev: snap.cfg_rev,
        runtime_epoch: snap.runtime_epoch,
        agents,
        leak,
        env,
        leak_shield: snap.leak_shield,
        mihomo: cg_platform::mihomo_win::inspect_mihomo(),
        antigravity_proxy: cg_platform::macos_antigravity::status(
            &snap.config.proxy_host,
            snap.config.proxy_port,
            now,
        ),
        self_check,
        updates: None,
        wfp: snap.wfp,
        risk_assessment: None,
        hooks: snap.hooks,
        suspicious_oauth_processes: Vec::new(),
        now_secs: now,
    });
}
pub fn run() -> io::Result<()> {
    unsafe {
        umask(0o077);
    }
    let mut args = std::env::args_os().skip(1);
    let data = match (args.next(), args.next(), args.next()) {
        (Some(k), Some(v), None) if k == "--data-dir" && Path::new(&v).is_absolute() => {
            PathBuf::from(v)
        }
        _ => return Err(err("缺少有效的本机配置目录")),
    };
    local_socket::private_directory(&data)?;
    let started = Instant::now();
    let trace = std::env::var_os("NOVA_TRACE_STARTUP").is_some();
    let mark = |what: &str| {
        if trace {
            eprintln!(
                "[nova-startup] {:>6} ms  {what}",
                started.elapsed().as_millis()
            );
        }
    };
    let (_lock, listener, socket) = bind(&data)?;
    mark("socket bound");
    initialize(&data)?;
    // A crash/restart must not treat a persisted 'opened' flag as a fresh IP check.
    if let Ok(accounts) = crate::mac_desktop_accounts::DesktopAccounts::production(&data) {
        accounts.startup_lock()?;
    }
    mark("settings ready");
    let driver: Arc<dyn PlatformDriver> = Arc::new(default_platform_driver());
    let (coord, ()) = start_coordinator_with(|tx| {
        let boot = RealEngineActor::bootstrap(
            data.clone(),
            driver.clone(),
            Arc::new(PlatformProbeRunner),
            Arc::new(PlatformRecoveryExecutor::new(driver.clone())),
            tx,
        );
        (boot.initial_snapshot, Box::new(boot.actor), ())
    });
    mark("engine bootstrapped; accepting requests");
    let alive = Arc::new(AtomicBool::new(true));
    let life = Arc::new(Lifetime::default());
    let stdin_life = life.clone();
    thread::spawn(move || {
        let mut b = [0u8; 128];
        let mut stdin = io::stdin().lock();
        while let Ok(n) = stdin.read(&mut b) {
            if n == 0 {
                break;
            }
        }
        stdin_life.frontend_closed.store(true, Ordering::Release);
    });
    let observing = alive.clone();
    let observing_coord = coord.clone();
    let observing_data = data.clone();
    thread::spawn(move || {
        let mut sync = SystemSync::default();
        while observing.load(Ordering::Acquire) {
            observe(&observing_coord, &*driver);
            reconcile_system(&observing_coord, &observing_data, &mut sync);
            for tick in 0..75 {
                if !observing.load(Ordering::Acquire) {
                    return;
                }
                if tick % 10 == 0 {
                    crate::mac_desktop_switch::reconcile(&observing_coord, &observing_data);
                }
                thread::sleep(Duration::from_millis(200));
            }
        }
    });
    let running = Arc::new(AtomicUsize::new(0));
    let mut next = Instant::now();
    let mut first_accept = false;
    while !life.frontend_closed.load(Ordering::Acquire) || life.keep.load(Ordering::Acquire) {
        if Instant::now() >= next {
            coord.try_tick();
            next = Instant::now()
                + Duration::from_secs(coord.snapshot().config.clamped_interval_secs().max(1));
        }
        match listener.accept() {
            Ok((s, _)) if running.load(Ordering::Acquire) < 12 => {
                if !first_accept {
                    first_accept = true;
                    mark("first console connection accepted");
                }
                running.fetch_add(1, Ordering::AcqRel);
                let n = running.clone();
                let coord = coord.clone();
                let data = data.clone();
                let life = life.clone();
                thread::spawn(move || {
                    let _ = handle(s, &coord, &data, &life);
                    n.fetch_sub(1, Ordering::AcqRel);
                });
            }
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(25))
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    alive.store(false, Ordering::Release);
    drop(listener);
    let _ = fs::remove_file(socket);
    release_system(&coord, &data);
    coord.shutdown();
    Ok(())
}

#[cfg(test)]
mod breaker_tests {
    use super::*;
    use cg_protocol::{default_builtin_targets, AnchorKind, TargetState, TargetStatus};

    #[test]
    fn claude_switch_stops_before_verifying_and_never_launches_after_failure() {
        use std::cell::RefCell;
        for failure in [None, Some("stop"), Some("verify"), Some("launch")] {
            let events = RefCell::new(Vec::new());
            let step = |name| {
                events.borrow_mut().push(name);
                if failure == Some(name) {
                    Err(name.to_owned())
                } else {
                    Ok(())
                }
            };
            let result = complete_claude_switch(
                || step("stop"),
                || step("verify"),
                || step("launch").map(|_| "opened".into()),
            );
            assert_eq!(result.is_ok(), failure.is_none());
            let expected = match failure {
                Some("stop") => vec!["stop"],
                Some("verify") => vec!["stop", "verify"],
                _ => vec!["stop", "verify", "launch"],
            };
            assert_eq!(*events.borrow(), expected);
        }
    }

    #[test]
    fn process_policy_requires_an_observed_violation() {
        let target = default_builtin_targets(&["192.0.2.1".into()], &[]).remove(1);
        let mut sample = TargetStatus::from_target(&target, TargetState::Fail);
        assert!(!verified_mismatch(&sample));
        sample.ip = Some("192.0.2.1".into());
        assert!(!verified_mismatch(&sample));
        sample.ip = Some("192.0.2.2".into());
        assert!(verified_mismatch(&sample));
        sample.expect_regions = vec!["US".into()];
        assert!(!verified_mismatch(&sample));
        sample.country = Some("US".into());
        assert!(!verified_mismatch(&sample));
        sample.country = Some("GB".into());
        assert!(verified_mismatch(&sample));
        sample.state = TargetState::Unverified;
        assert!(!verified_mismatch(&sample));
        sample.state = TargetState::Fail;
        sample.anchor_kind = AnchorKind::Reachability;
        assert!(!verified_mismatch(&sample));
    }

    fn vault_fixture() -> (cg_protocol::GuardSnapshot, AccountVault) {
        let vault: AccountVault = serde_json::from_value(serde_json::json!({
            "id":"claude-work", "name":"Work", "enabled":true,
            "pinned_ips":["192.0.2.2"], "preferred_mihomo_group":"Work",
            "preferred_mihomo_node":"US-work", "auto_align_mihomo_on_vault_launch":true
        }))
        .unwrap();
        let mut snap = cg_protocol::GuardSnapshot::default();
        snap.lifecycle = cg_protocol::Lifecycle::Armed;
        snap.protection = cg_protocol::ProtectionState::Monitoring;
        snap.config.vaults = vec![vault.clone()];
        snap.vaults = vec![cg_protocol::VaultRuntimeStatus {
            id: vault.id.clone(),
            state: cg_protocol::VaultRuntimeState::EgressMismatch,
            ..Default::default()
        }];
        (snap, vault)
    }

    fn gate_reply(allowed: bool) -> Resp {
        Resp::FastGateVerdict {
            allowed,
            decision: if allowed {
                cg_protocol::HookDecision::Allow
            } else {
                cg_protocol::HookDecision::Block
            },
            reason: "fixture gate".into(),
            safety_score: 95,
            latency_path: "fixture".into(),
        }
    }

    #[test]
    fn vault_switch_requires_fresh_post_switch_gate() {
        let (snap, vault) = vault_fixture();
        for final_allowed in [true, false] {
            let mut requests = Vec::new();
            let result = prepare_vault_route(
                &snap,
                &vault,
                cg_protocol::VaultAppTarget::ClaudeDesktop,
                |r| {
                    requests.push(r.clone());
                    match r {
                        Req::FastHookGate { .. } => gate_reply(requests.len() > 1 && final_allowed),
                        Req::SwitchProxyNode {
                            close_connections,
                            group,
                            node,
                        } => {
                            assert!(!close_connections);
                            assert_eq!((group.as_str(), node.as_str()), ("Work", "US-work"));
                            Resp::Ack {
                                receipt: None,
                                snapshot: None,
                            }
                        }
                        Req::RecheckNow { .. } => Resp::Ack {
                            receipt: None,
                            snapshot: None,
                        },
                        _ => panic!("unexpected request"),
                    }
                },
            );
            assert_eq!(result.is_ok(), final_allowed);
            assert_eq!(requests.len(), 4);
            assert!(matches!(requests[2], Req::RecheckNow { .. }));
        }
    }

    #[test]
    fn vault_switch_stops_on_failure_and_preserves_other_active_accounts() {
        let (mut snap, vault) = vault_fixture();
        let mut n = 0;
        let res = prepare_vault_route(
            &snap,
            &vault,
            cg_protocol::VaultAppTarget::ClaudeDesktop,
            |r| {
                n += 1;
                match r {
                    Req::FastHookGate { .. } => gate_reply(false),
                    Req::SwitchProxyNode { .. } => rejected(ErrorCode::IoFailed, "offline"),
                    _ => panic!("must not probe or launch after a failed switch"),
                }
            },
        );
        assert!(res.is_err());
        assert_eq!(n, 2);
        snap.vaults[0].running_pids = vec![123];
        let mut n = 0;
        assert!(prepare_vault_route(
            &snap,
            &vault,
            cg_protocol::VaultAppTarget::ClaudeDesktop,
            |_| {
                n += 1;
                gate_reply(false)
            }
        )
        .is_err());
        assert_eq!(n, 1);
        snap.local_launch_hold = true;
        snap.vaults[0].running_pids.clear();
        assert!(prepare_vault_route(
            &snap,
            &vault,
            cg_protocol::VaultAppTarget::ClaudeDesktop,
            |_| gate_reply(false)
        )
        .is_err());
    }

    #[test]
    fn rejected_or_pending_recovery_keeps_filter_latched() {
        let dir = std::env::temp_dir().join(format!(
            "nova-recovery-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        set_marker(&dir, TRIP_MARKER, true).unwrap();
        let (mut snap, _) = vault_fixture();
        snap.config.cut_mode = cg_protocol::CutMode::Firewall;
        for reply in [
            rejected(ErrorCode::Busy, "busy"),
            rejected(ErrorCode::IoFailed, "timeout"),
            Resp::Ack {
                receipt: None,
                snapshot: Some(Box::new(snap.clone())),
            },
        ] {
            finish_recovery(&dir, &Req::RecoverSafeFlowA, &reply).unwrap();
            assert!(desired_plan(&snap, &dir).cut);
        }
        snap.checked_at = Some(now_secs());
        for target in snap.config.targets.iter().filter(|t| t.enabled) {
            snap.targets
                .push(TargetStatus::from_target(target, TargetState::Pass));
        }
        finish_recovery(
            &dir,
            &Req::RecoverSafeFlowA,
            &Resp::Ack {
                receipt: None,
                snapshot: Some(Box::new(snap.clone())),
            },
        )
        .unwrap();
        assert!(!marker(&dir, TRIP_MARKER));
        fs::remove_dir_all(dir).unwrap();
    }
}
