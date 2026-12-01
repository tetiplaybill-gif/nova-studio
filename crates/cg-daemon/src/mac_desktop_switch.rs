//! Native desktop account transactions. Every operation requires an explicit click;
//! no detected exit address is ever adopted into configuration.
use crate::{
    coordinator::CoordinatorHandle,
    engine_runtime::{PlatformProbeRunner, ProbeRunner},
    mac_desktop_accounts::DesktopAccounts,
    mac_service,
};
use cg_protocol::{
    desktop_accounts::{exact_ips, require_exact_ip, DesktopAccountAction as Action},
    AccountVault, GuardSnapshot, Lifecycle, PipeRequest as Req, PipeResponse as Resp,
};
use std::{io, path::Path};

fn failure(message: impl Into<String>) -> io::Error {
    io::Error::other(message.into())
}

fn permitted(s: &GuardSnapshot) -> io::Result<()> {
    if s.lifecycle != Lifecycle::Armed
        || s.lockdown_manual
        || s.local_launch_hold
        || s.is_paused_at(mac_service::now_secs())
    {
        return Err(failure(
            "请先开启守护并解除手动启动锁／暂停，未启动新的 Claude 账号",
        ));
    }
    Ok(())
}

/// The probe runs over the same detected system proxy/TUN path as the native app.
/// Unknown access, failed HTTP, and missing addresses are all rejection, not fallback.
fn probe_exit(s: &GuardSnapshot, vault: &AccountVault) -> io::Result<String> {
    exact_ips(&vault.pinned_ips).map_err(failure)?;
    if vault.dedicated_proxy_port.is_some() {
        return Err(failure(
            "Claude 桌面账号切换使用整机 VPN 出口，请移除此仓的独立端口设置后重试",
        ));
    }
    let mut target = s
        .config
        .targets
        .iter()
        .find(|t| t.id == "claude" && t.enabled)
        .cloned()
        .ok_or_else(|| failure("请先启用 Claude 的出口检测目标"))?;
    target.expect_ips = vault.pinned_ips.clone();
    target.expect_regions.clear();
    target.timeout_secs = target.timeout_secs.clamp(3, 8);
    let (access, results) = PlatformProbeRunner.inspect_and_probe(
        &cg_platform::default_platform_driver(),
        &s.config,
        s.cfg_rev,
        &[target],
        true,
        false,
        mac_service::now_secs(),
    );
    let result = results
        .iter()
        .find(|(id, _)| id == "claude")
        .map(|(_, r)| r);
    verified_probe(&vault.pinned_ips, &access, result)
}

fn verified_probe(
    ips: &[String],
    access: &cg_protocol::AccessEvidence,
    result: Option<&cg_protocol::ProbeResult>,
) -> io::Result<String> {
    if !access.is_known() {
        return Err(failure(
            "无法确认 Claude 使用的系统 VPN／代理路径，已阻止登录",
        ));
    }
    let result = result
        .filter(|r| r.reachable && r.status.is_some_and(|s| (200..300).contains(&s)))
        .ok_or_else(|| failure("Claude 出口检测未成功，已阻止登录；不会使用上一次 IP 代替"))?;
    require_exact_ip(ips, result.ip.as_deref()).map_err(failure)?;
    Ok(result.ip.clone().unwrap())
}

/// The Claude target is updated from the selected vault's manually entered IPs, along with
/// any other enabled built-in IP target (`local` / `codex`) that was mirroring the exact same
/// previous global static IP from onboarding. Distinct or empty rules on other targets are preserved.
fn selected_policy(s: &GuardSnapshot, v: &AccountVault) -> io::Result<cg_protocol::Config> {
    let ips: Vec<String> = exact_ips(&v.pinned_ips)
        .map_err(failure)?
        .into_iter()
        .map(|ip| ip.to_string())
        .collect();
    let mut config = s.config.clone();
    let prev_claude_ips = config
        .targets
        .iter()
        .find(|t| t.id == "claude" && t.enabled)
        .map(|t| t.expect_ips.clone())
        .ok_or_else(|| failure("Claude 检测目标未启用"))?;
    for t in &mut config.targets {
        if t.id == "claude" && t.enabled {
            t.expect_ips = ips.clone();
            t.expect_regions.clear();
        } else if t.enabled
            && matches!(t.id.as_str(), "local" | "codex")
            && !prev_claude_ips.is_empty()
            && t.expect_ips == prev_claude_ips
        {
            t.expect_ips = ips.clone();
            t.expect_regions.clear();
        }
    }
    Ok(config)
}

fn accepted(reply: Resp) -> io::Result<()> {
    match reply {
        Resp::Ack { receipt, .. }
            if receipt
                .as_ref()
                .is_none_or(|r| r.status == cg_protocol::OperationStatus::Verified) =>
        {
            Ok(())
        }
        Resp::Snapshot { .. } => Ok(()),
        Resp::Error { message, .. } => Err(failure(message)),
        _ => Err(failure("守护服务未确认本次操作，保留阻断")),
    }
}

fn ready_snapshot(coord: &CoordinatorHandle, data: &Path) -> io::Result<GuardSnapshot> {
    let mut s = mac_service::local_snapshot(coord, data);
    permitted(&s)?;
    let all_pass = s.config.targets.iter().filter(|t| t.enabled).all(|t| {
        s.targets
            .iter()
            .any(|r| r.id == t.id && r.state == cg_protocol::TargetState::Pass)
    });
    if s.checking || !all_pass {
        return Err(failure(
            "当前出口未通过全部已启用的白名单；不会修改其他应用规则，Claude 保持关闭",
        ));
    }
    if s.is_tripped() || s.lockdown || s.protection != cg_protocol::ProtectionState::Monitoring {
        // Recovery itself requires a new successful check; never clear the old trip first.
        accepted(mac_service::dispatch(coord, data, Req::RecoverSafeFlowA))?;
        s = mac_service::local_snapshot(coord, data);
    }
    permitted(&s)?;
    if s.lockdown || s.is_tripped() || s.protection != cg_protocol::ProtectionState::Monitoring {
        return Err(failure("守护仍处于熔断／降级状态，未启动 Claude"));
    }
    Ok(s)
}

/// This function is called with the process-wide launch/configuration mutex held.
pub(crate) fn execute(
    coord: &CoordinatorHandle,
    data: &Path,
    id: &str,
    action: Action,
    confirmed: bool,
) -> Resp {
    let rejected =
        |e: io::Error| mac_service::rejected(cg_protocol::ErrorCode::IllegalState, &e.to_string());
    if !confirmed {
        return rejected(failure(
            "请先保存 Claude 中的任务，再确认关闭窗口并核验账号与 IP",
        ));
    }
    let snap = mac_service::local_snapshot(coord, data);
    let Some(vault) = snap
        .config
        .vaults
        .iter()
        .find(|v| v.id == id && v.enabled)
        .cloned()
    else {
        return rejected(failure("找不到启用的账号仓"));
    };
    if let Err(e) =
        permitted(&snap).and_then(|_| exact_ips(&vault.pinned_ips).map(|_| ()).map_err(failure))
    {
        return rejected(e);
    }
    let store = match DesktopAccounts::production(data) {
        Ok(v) => v,
        Err(e) => return rejected(e),
    };
    if action == Action::RestorePrevious && store.previous().ok().flatten().as_deref() != Some(id) {
        return rejected(failure(
            "请在原账号卡片上恢复；不得使用目标账号的 IP 恢复原资料",
        ));
    }
    let result = (|| -> io::Result<(bool, String)> {
        if action == Action::Switch && !store.can_resume(id) {
            store.request_switch(id)?;
        }
        // No route/identity change while the old app still owns the profile.
        crate::mac_vault::stop_claude(cg_protocol::VaultAppTarget::ClaudeDesktop)?;
        let observed = probe_exit(&snap, &vault)?;
        let before = mac_service::local_snapshot(coord, data);
        permitted(&before)?;
        if before.cfg_rev != snap.cfg_rev {
            return Err(failure("核验期间设置已改变，请重试"));
        }
        let config = selected_policy(&before, &vault)?;
        if config != before.config {
            accepted(coord.dispatch(Req::SaveConfig { config }))?;
        }
        accepted(coord.dispatch(Req::RecheckNow { target_id: None }))?;
        let ready = ready_snapshot(coord, data)?;
        let fresh = probe_exit(&ready, &vault)?;
        // A restarted external client aborts even if the IP is good.
        cg_platform::macos::ensure_selected_stopped("claude", false)
            .map_err(|_| failure("Claude 已被重新打开，未移动资料"))?;
        match action {
            Action::RegisterCurrent => {
                store.register_current(id, &vault.pinned_ips, Some(&fresh))?
            }
            Action::Switch if store.can_resume(id) => {
                store.resume(id, &vault.pinned_ips, Some(&fresh))?
            }
            Action::Switch => store.switch(id, &vault.pinned_ips, Some(&fresh))?,
            Action::ConfirmLogin => store.confirm_login(id, &vault.pinned_ips, Some(&fresh))?,
            Action::RestorePrevious => {
                store.restore_previous(&vault.pinned_ips, Some(&fresh))?;
            }
        }
        let known = store.verify_local_identity(id)?;
        let final_snap = ready_snapshot(coord, data)?;
        if final_snap.cfg_rev != ready.cfg_rev {
            return Err(failure("资料已保留，但设置发生变化，未启动 Claude"));
        }
        // Last independent probe immediately before native launch, never reuse prior IP.
        let final_ip = probe_exit(&final_snap, &vault)?;
        if observed != fresh || fresh != final_ip {
            return Err(failure("核验期间公网出口发生变化，已停止启动，请重试"));
        }
        permitted(&mac_service::local_snapshot(coord, data))?;
        cg_platform::macos::ensure_selected_stopped("claude", false)
            .map_err(|_| failure("Claude 已被重新打开，未启动目标账号"))?;
        crate::mac_vault::launch_native_claude(id)?;
        if known {
            store.confirm_login(id, &vault.pinned_ips, Some(&final_ip))?;
        }
        store.mark_opened()?;
        Ok((
            known,
            if known {
                "指定 IP、资料归属及启动已核验；请在 Claude 确认登录仍有效".into()
            } else {
                "指定 IP 已核验，首次登录窗口已打开；请在 Claude 登录目标账号，再点击「确认已登录」"
                    .into()
            },
        ))
    })();
    match result {
        Ok((known, message)) => {
            let status = if known {
                cg_protocol::OperationStatus::Verified
            } else {
                cg_protocol::OperationStatus::Partial
            };
            let mut receipt = cg_protocol::OperationReceipt::new(
                format!("native-claude-{}", mac_service::now_secs()),
                status,
            );
            receipt.verified_scope = message.clone();
            if !known {
                receipt.error = Some(message.clone());
            }
            receipt.push_item("native_profile_and_ip", status, message);
            Resp::Ack {
                receipt: Some(receipt),
                snapshot: Some(Box::new(mac_service::local_snapshot(coord, data))),
            }
        }
        Err(e) => {
            // Latch before returning, preserve both directories and stop any partial launch.
            let _ = store.block(&e.to_string());
            let _ = crate::mac_vault::stop_claude(cg_protocol::VaultAppTarget::ClaudeDesktop);
            rejected(e)
        }
    }
}

/// Periodic additional account gate. It never starts an app or changes an IP rule.
/// macOS without a signed content filter cannot promise zero packets between samples.
pub(crate) fn reconcile(coord: &CoordinatorHandle, data: &Path) {
    let Ok(_guard) = mac_service::VAULT_LAUNCH.try_lock() else {
        return;
    };
    let Ok(store) = DesktopAccounts::production(data) else {
        return;
    };
    if !store.has_records() {
        return;
    }
    let status = store.status();
    let s = mac_service::local_snapshot(coord, data);
    let check = (|| -> io::Result<()> {
        if !store.may_keep_running()? {
            return Err(failure("账号切换尚未通过核验，Claude 保持关闭"));
        }
        permitted(&s)?;
        let id = status
            .active_vault_id
            .as_deref()
            .ok_or_else(|| failure("当前账号未登记"))?;
        let v = s
            .config
            .vaults
            .iter()
            .find(|v| v.id == id && v.enabled)
            .ok_or_else(|| failure("当前账号已被停用或移除"))?;
        let ips = store
            .active_ips()?
            .ok_or_else(|| failure("当前账号缺少绑定 IP"))?;
        if exact_ips(&ips).map_err(failure)? != exact_ips(&v.pinned_ips).map_err(failure)? {
            return Err(failure("账号 IP 设置已修改，请重新核验后启动"));
        }
        let target = s
            .targets
            .iter()
            .find(|t| t.id == "claude")
            .ok_or_else(|| failure("缺少 Claude 出口检测结果"))?;
        if target.checked_at.is_none_or(|at| {
            mac_service::now_secs().saturating_sub(at)
                > s.config.clamped_interval_secs().saturating_add(10).min(30)
        }) || target.state != cg_protocol::TargetState::Pass
        {
            return Err(failure("Claude 出口未通过最新核验，已阻止继续使用此账号"));
        }
        require_exact_ip(&ips, target.ip.as_deref()).map_err(failure)?;
        store.verify_running_identity()
    })();
    if let Err(e) = check {
        if !status.blocked || store.may_keep_running().unwrap_or(false) {
            let _ = store.block(&e.to_string());
        }
        let _ = crate::mac_vault::stop_claude(cg_protocol::VaultAppTarget::ClaudeDesktop);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn failed_unknown_or_mismatched_probe_never_reuses_address() {
        let ips = vec!["8.8.8.8".into()];
        let mut access = cg_protocol::AccessEvidence {
            level: cg_protocol::AccessLevel::Tun,
            ..Default::default()
        };
        let mut probe = cg_protocol::ProbeResult {
            reachable: true,
            status: Some(200),
            ip: Some("8.8.8.8".into()),
            ..Default::default()
        };
        assert_eq!(
            verified_probe(&ips, &access, Some(&probe)).unwrap(),
            "8.8.8.8"
        );
        probe.ip = Some("8.8.4.4".into());
        assert!(verified_probe(&ips, &access, Some(&probe)).is_err());
        probe.ip = Some("8.8.8.8".into());
        probe.status = Some(503);
        assert!(verified_probe(&ips, &access, Some(&probe)).is_err());
        probe.status = Some(200);
        access.level = cg_protocol::AccessLevel::Unknown;
        assert!(verified_probe(&ips, &access, Some(&probe)).is_err());
        assert!(verified_probe(&ips, &access, None).is_err());
        assert_eq!(ips, ["8.8.8.8"]);
    }
    #[test]
    fn selected_policy_uses_only_manual_binding_and_preserves_other_rules() {
        let s = GuardSnapshot::default();
        let mut v: AccountVault =
            serde_json::from_value(serde_json::json!({"id":"alpha","name":"A"})).unwrap();
        v.pinned_ips = vec!["8.8.8.8".into()];
        let result = selected_policy(&s, &v).unwrap();
        let claude = result.targets.iter().find(|t| t.id == "claude").unwrap();
        assert_eq!(claude.expect_ips, v.pinned_ips);
        assert!(claude.expect_regions.is_empty());
        let mut original = s.config.clone();
        *original
            .targets
            .iter_mut()
            .find(|t| t.id == "claude")
            .unwrap() = claude.clone();
        assert_eq!(original, result);

        // When `local` and `codex` mirror the previous global static IP from onboarding,
        // switching vaults updates them in lockstep while preserving any distinct custom target IP.
        let mut s2 = GuardSnapshot::default();
        for t in &mut s2.config.targets {
            t.enabled = true;
            if t.id == "local" || t.id == "claude" {
                t.expect_ips = vec!["1.1.1.1".into()];
            } else if t.id == "codex" {
                t.expect_ips = vec!["9.9.9.9".into()];
            }
        }
        let r2 = selected_policy(&s2, &v).unwrap();
        assert_eq!(
            r2.targets
                .iter()
                .find(|t| t.id == "local")
                .unwrap()
                .expect_ips,
            vec!["8.8.8.8".to_string()]
        );
        assert_eq!(
            r2.targets
                .iter()
                .find(|t| t.id == "claude")
                .unwrap()
                .expect_ips,
            vec!["8.8.8.8".to_string()]
        );
        assert_eq!(
            r2.targets
                .iter()
                .find(|t| t.id == "codex")
                .unwrap()
                .expect_ips,
            vec!["9.9.9.9".to_string()]
        );
    }
}
