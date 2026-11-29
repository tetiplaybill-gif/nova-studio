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
fn rejected(code: ErrorCode, msg: &str) -> Resp {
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
        for v in &mut s.vaults {
            let (pids, apps) = crate::mac_vault::running(&v.id);
            if let Ok(ws) = crate::mac_vault::workspace(data, &v.id) {
                v.vault_dir = ws.to_string_lossy().into_owned();
            }
            if !pids.is_empty() {
                v.state = cg_protocol::VaultRuntimeState::ActiveRunning;
                v.running_pids = pids;
                v.running_apps = apps;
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
        return Some("这项保护需要 NOVA 系统组件。请在「防泄露」页点「安装系统组件」，输入一次管理员密码即可。");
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
fn dispatch(coord: &CoordinatorHandle, data: &Path, req: Req) -> Resp {
    use Req::*;
    let unsupported = |msg: &str| rejected(ErrorCode::Unsupported, msg);
    match &req {
        SaveConfig { config } | CompleteOnboarding { config } => {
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
        LaunchVault { vault_id, app, .. } => {
            let snap = coord.snapshot();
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
            // Same gate as every managed launch, plus the workspace's own pinned exit rules.
            match dispatch(
                coord,
                data,
                Req::FastHookGate {
                    agent_id: app.agent_id().into(),
                    vault_id: Some(vault_id.clone()),
                    hook_event: None,
                },
            ) {
                Resp::FastGateVerdict { allowed: true, .. } => {}
                Resp::FastGateVerdict { reason, .. }
                | Resp::Error {
                    message: reason, ..
                } => {
                    return rejected(ErrorCode::IllegalState, &format!("账号仓未放行：{reason}"));
                }
                _ => return rejected(ErrorCode::IllegalState, "守护服务未返回账号仓许可"),
            }
            return match crate::mac_vault::launch(data, &vault, *app, &snap.config.proxy_host) {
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
            return Resp::Ack {
                receipt: None,
                snapshot: Some(Box::new(coord.snapshot())),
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
                    &format!("已锁定受管启动，但未能确认以下客户端退出：{}。请在「熔断 → 防线与进程实况」查看。", failed.join("、")),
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
    if matches!(
        req,
        Req::RecoverSafeFlowA | Req::Rearm | Req::DisarmAndRestoreFlowB { .. }
    ) {
        let _ = set_marker(data, TRIP_MARKER, false);
    }
    let gate = matches!(req, Req::CheckLaunchGate { .. } | Req::FastHookGate { .. });
    let disarm = matches!(req, Req::DisarmAndRestoreFlowB { .. });
    let reply = coord.dispatch(req);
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

fn now_secs() -> u64 {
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
        mihomo: snap.mihomo,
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
            for _ in 0..75 {
                if !observing.load(Ordering::Acquire) {
                    return;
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
    use super::verified_mismatch;
    use cg_protocol::{default_builtin_targets, AnchorKind, TargetState, TargetStatus};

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
}
