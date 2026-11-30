use cg_protocol::{
    AccessLevel, GuardSnapshot, Lifecycle, PipeRequest, PipeResponse, ProtectionState, TargetState,
    local_socket,
};
use std::{
    ffi::{CString, c_char},
    net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs},
    os::unix::net::UnixStream,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

unsafe extern "C" {
    fn nova_filter_available() -> i32;
    fn nova_filter_enable();
    fn nova_filter_disable();
    fn nova_filter_route() -> u64;
    fn nova_filter_publish(mask: u32, host: *const c_char, port: u32, epoch: u64, deadline: f64);
    fn nova_filter_online() -> i32;
    fn nova_filter_clock() -> f64;
}

pub fn available() -> bool {
    unsafe { nova_filter_available() != 0 }
}
pub fn enable() {
    unsafe { nova_filter_enable() }
}
pub fn disable() {
    unsafe { nova_filter_disable() }
}
pub fn online() -> bool {
    unsafe { nova_filter_online() != 0 }
}

fn call(req: &PipeRequest) -> Option<PipeResponse> {
    let (_, path) = super::transport::control_path().ok()?;
    let stream = UnixStream::connect(path).ok()?;
    local_socket::call(stream, req, Duration::from_millis(900)).ok()
}
fn seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn evidence_mask(s: &GuardSnapshot, now: u64, changed: u64) -> u32 {
    let fresh = |t: u64| t > changed && t <= now && now - t <= 8;
    if s.lifecycle != Lifecycle::Armed
        || s.protection != ProtectionState::Monitoring
        || s.config.first_run
        || s.lockdown
        || s.local_launch_hold
        || s.tripped.is_some()
        || s.paused_until.is_some_and(|t| t > now)
        || s.access.level != AccessLevel::SystemProxy
        || s.cfg_rev != s.access.revision
        || !fresh(s.access.observed_at)
    {
        return 0;
    }
    let mut mask = 0;
    for (family, agent) in [(1, "claude"), (2, "chatgpt")] {
        let mut pinned = false;
        let bound = s
            .config
            .targets
            .iter()
            .filter(|t| t.enabled && t.bind_agent.as_deref() == Some(agent));
        let passed = bound.into_iter().all(|t| {
            let Some(status) = s.targets.iter().find(|row| row.id == t.id) else {
                return false;
            };
            if status.state != TargetState::Pass || !status.checked_at.is_some_and(fresh) {
                return false;
            }
            if t.is_reachability() {
                return true;
            }
            // Exact IP only. A different exit in an allowed country/CIDR must still trip.
            let actual = status
                .ip
                .as_deref()
                .and_then(|ip| ip.parse::<IpAddr>().ok());
            let expected = match t.expect_ips.as_slice() {
                [ip] => ip.trim().parse::<IpAddr>().ok(),
                _ => None,
            };
            if expected.is_none() || actual != expected {
                return false;
            }
            pinned = true;
            true
        });
        if passed && pinned {
            mask |= family;
        }
    }
    mask
}
fn proxy_address(addr: &str) -> Option<SocketAddr> {
    let endpoint = addr.strip_prefix("http://").unwrap_or(addr);
    // The filter is restricted to this concrete proxy destination, including its port.
    endpoint.to_socket_addrs().ok()?.find(|addr| {
        addr.port() != 0 && TcpStream::connect_timeout(addr, Duration::from_millis(150)).is_ok()
    })
}
fn publish(mask: u32, addr: Option<SocketAddr>, epoch: u64, deadline: f64) {
    let host = CString::new(addr.map(|a| a.ip().to_string()).unwrap_or_default()).unwrap();
    unsafe {
        nova_filter_publish(
            mask,
            host.as_ptr(),
            addr.map_or(0, |a| u32::from(a.port())),
            epoch,
            deadline,
        );
    }
}
pub fn start() {
    if !available() {
        return;
    }
    thread::spawn(|| {
        let mut epoch = 0;
        let mut changed = seconds();
        let mut proxy_up = false;
        let mut last_probe: Option<Instant> = None;
        loop {
            let observed = unsafe { nova_filter_route() };
            let deadline = unsafe { nova_filter_clock() } + 1.6;
            if epoch != observed {
                changed = seconds();
                epoch = observed;
                last_probe = None;
            }
            if epoch != 0 && online() {
                let mut decision = (0, None);
                if let Some(PipeResponse::Snapshot { snapshot }) = call(&PipeRequest::GetSnapshot) {
                    let addr = snapshot
                        .access
                        .proxy_addr
                        .as_deref()
                        .and_then(proxy_address);
                    if addr.is_some() && !proxy_up {
                        changed = seconds();
                        last_probe = None;
                    }
                    proxy_up = addr.is_some();
                    if proxy_up {
                        decision = (evidence_mask(&snapshot, seconds(), changed), addr);
                    }
                    publish(decision.0, decision.1, epoch, deadline);
                    if !snapshot.checking
                        && last_probe.is_none_or(|t| t.elapsed() >= Duration::from_secs(3))
                    {
                        last_probe = Some(Instant::now());
                        let _ = call(&PipeRequest::RecheckNow { target_id: None });
                    }
                } else {
                    proxy_up = false;
                    publish(0, None, epoch, deadline);
                }
            } else {
                proxy_up = false;
                publish(0, None, epoch, deadline);
            }
            thread::sleep(Duration::from_millis(if online() { 400 } else { 1500 }));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use cg_protocol::TargetStatus;
    fn healthy() -> GuardSnapshot {
        let mut s = GuardSnapshot {
            lifecycle: Lifecycle::Armed,
            protection: ProtectionState::Monitoring,
            ..Default::default()
        };
        s.config.first_run = false;
        s.config.targets = cg_protocol::default_builtin_targets(&["192.0.2.1".into()], &[]);
        s.access.level = AccessLevel::SystemProxy;
        s.access.observed_at = 98;
        s.access.revision = 1;
        s.cfg_rev = 1;
        s.targets = s
            .config
            .targets
            .iter()
            .map(|t| {
                let mut row = TargetStatus::from_target(t, TargetState::Pass);
                row.checked_at = Some(99);
                row.ip = Some("192.0.2.1".into());
                row
            })
            .collect();
        s
    }
    #[test]
    fn verified_exit_change_blocks_one_family_until_restored() {
        let mut s = healthy();
        assert_eq!(evidence_mask(&s, 100, 95), 3);
        let i = s.targets.iter().position(|t| t.id == "claude").unwrap();
        s.targets[i].ip = Some("192.0.2.2".into());
        assert_eq!(evidence_mask(&s, 100, 95), 2);
        s.targets[i].ip = Some("192.0.2.1".into());
        assert_eq!(evidence_mask(&s, 100, 95), 3);
    }
    #[test]
    fn expired_future_or_pre_route_change_observations_cannot_grant() {
        let mut s = healthy();
        assert_eq!(evidence_mask(&s, 108, 95), 0);
        assert_eq!(evidence_mask(&s, 100, 98), 0);
        assert_eq!(evidence_mask(&s, 96, 95), 0);
        s.cfg_rev += 1;
        assert_eq!(evidence_mask(&s, 100, 95), 0);
    }
    #[test]
    fn unverified_proxy_and_regional_only_config_fail_closed() {
        let mut s = healthy();
        s.access.level = AccessLevel::Unknown;
        assert_eq!(evidence_mask(&s, 100, 95), 0);
        s.access.level = AccessLevel::SystemProxy;
        for t in &mut s.config.targets {
            t.expect_ips.clear();
        }
        assert_eq!(evidence_mask(&s, 100, 95), 0);
    }
}
