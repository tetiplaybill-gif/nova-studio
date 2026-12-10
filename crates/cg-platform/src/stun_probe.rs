//! M3: Zero-dependency native RFC 5389 UDP STUN WebRTC exposure probe.
//!
//! Sends a standard 20-byte RFC 5389 `Binding Request` over an ephemeral UDP socket to detect
//! whether direct outbound UDP exposes a public server-reflexive IP that diverges from the
//! configured proxy egress (WebRTC / STUN leak).

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, ToSocketAddrs, UdpSocket};
use std::time::{Duration, Instant};

use cg_protocol::{ProbeComparison, StunLeakReport, StunProbeCounts};

const STUN_MAGIC_COOKIE: u32 = 0x2112_A442;
const STUN_BINDING_REQUEST: u16 = 0x0001;
const STUN_BINDING_SUCCESS: u16 = 0x0101;
const ATTR_MAPPED_ADDRESS: u16 = 0x0001;
const ATTR_XOR_MAPPED_ADDRESS: u16 = 0x0020;

const DEFAULT_STUN_TIMEOUT_MS: u64 = 3000;
const FIRST_RETRY: Duration = Duration::from_millis(500);
const MIN_STUN_TIMEOUT_MS: u64 = 200;
const MAX_STUN_TIMEOUT_MS: u64 = 5000;

/// Public RFC 5389 STUN servers probed concurrently within the bounded timeout budget.
pub const STUN_ENDPOINTS: &[&str] = &["stun.cloudflare.com:3478", "stun.l.google.com:19302"];

/// Outcome of a single direct UDP STUN Binding Request probe.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StunProbeOutcome {
    /// Direct UDP was blocked (e.g. by WFP/firewall) or timed out without exposing a reflexive IP.
    BlockedOrUnreachable,
    /// Direct UDP reached a STUN responder and received a server-reflexive address.
    ReflexiveIp(IpAddr),
}

/// Construct a standard 20-byte RFC 5389 STUN `Binding Request` packet with zero attributes.
pub fn encode_binding_request(tx_id: [u8; 12]) -> [u8; 20] {
    let mut pkt = [0u8; 20];
    pkt[0..2].copy_from_slice(&STUN_BINDING_REQUEST.to_be_bytes());
    pkt[2..4].copy_from_slice(&0u16.to_be_bytes()); // Message Length = 0
    pkt[4..8].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
    pkt[8..20].copy_from_slice(&tx_id);
    pkt
}

/// Parse an RFC 5389 STUN `Binding Success Response`, preferring `XOR-MAPPED-ADDRESS` (IPv4 & IPv6)
/// and falling back to `MAPPED-ADDRESS` when no XOR attribute is present.
pub fn decode_binding_response(buf: &[u8], expected_tx_id: &[u8; 12]) -> Option<IpAddr> {
    if buf.len() < 20 {
        return None;
    }
    let msg_type = u16::from_be_bytes([buf[0], buf[1]]);
    let msg_len = u16::from_be_bytes([buf[2], buf[3]]) as usize;
    let cookie = u32::from_be_bytes([buf[4], buf[5], buf[6], buf[7]]);
    let end = 20usize.checked_add(msg_len)?;
    if msg_type != STUN_BINDING_SUCCESS
        || cookie != STUN_MAGIC_COOKIE
        || &buf[8..20] != expected_tx_id
        || !msg_len.is_multiple_of(4)
        || buf.len() != end
    {
        return None;
    }

    let mut mapped = None;
    let mut xor_mapped = None;
    let mut offset = 20;
    while offset < end {
        let header = buf.get(offset..offset + 4)?;
        let typ = u16::from_be_bytes([header[0], header[1]]);
        let len = u16::from_be_bytes([header[2], header[3]]) as usize;
        offset += 4;
        let value = buf.get(offset..offset + len)?;
        offset += (len + 3) & !3;
        if offset > end {
            return None;
        }
        if !matches!(typ, ATTR_MAPPED_ADDRESS | ATTR_XOR_MAPPED_ADDRESS) {
            continue;
        }
        let xor = typ == ATTR_XOR_MAPPED_ADDRESS;
        let address = match (value.get(1), value.len()) {
            (Some(1), 8) => {
                let addr = u32::from_be_bytes(value[4..8].try_into().ok()?);
                IpAddr::V4(Ipv4Addr::from(if xor {
                    addr ^ STUN_MAGIC_COOKIE
                } else {
                    addr
                }))
            }
            (Some(2), 20) => {
                let mut addr: [u8; 16] = value[4..20].try_into().ok()?;
                if xor {
                    let mask = STUN_MAGIC_COOKIE
                        .to_be_bytes()
                        .into_iter()
                        .chain(expected_tx_id.iter().copied());
                    for (octet, key) in addr.iter_mut().zip(mask) {
                        *octet ^= key;
                    }
                }
                IpAddr::V6(Ipv6Addr::from(addr))
            }
            (Some(1 | 2), _) => return None,
            _ => continue,
        };
        if xor {
            xor_mapped.get_or_insert(address);
        } else {
            mapped.get_or_insert(address);
        }
    }
    xor_mapped.or(mapped)
}

pub(crate) fn resolve_endpoint_dual_stack_bounded(
    endpoint: &str,
    timeout: Duration,
) -> (Option<std::net::SocketAddr>, Option<std::net::SocketAddr>) {
    if let Ok(sa) = endpoint.parse::<std::net::SocketAddr>() {
        return if sa.is_ipv4() {
            (Some(sa), None)
        } else {
            (None, Some(sa))
        };
    }
    if timeout.is_zero() {
        return (None, None);
    }
    let owned = endpoint.to_string();
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut v4 = None;
        let mut v6 = None;
        if let Ok(iter) = owned.to_socket_addrs() {
            for addr in iter {
                if addr.is_ipv4() && v4.is_none() {
                    v4 = Some(addr);
                } else if addr.is_ipv6() && v6.is_none() {
                    v6 = Some(addr);
                }
                if v4.is_some() && v6.is_some() {
                    break;
                }
            }
        }
        let _ = tx.send((v4, v6));
    });
    rx.recv_timeout(timeout).ok().unwrap_or((None, None))
}

#[derive(Default)]
struct SocketSample {
    ip: Option<IpAddr>,
    sends: u8,
    rejected: u16,
    route_suppressed: bool,
}

fn probe_single_stun_socket(
    sock: &UdpSocket,
    target: std::net::SocketAddr,
    deadline: Instant,
    authorize: &(impl Fn(&UdpSocket, std::net::SocketAddr) -> bool + Sync),
) -> SocketSample {
    let mut sample = SocketSample::default();
    let mut id = [0; 12];
    if crate::crypto_win::random_bytes(&mut id).is_err() {
        return sample;
    }
    let packet = encode_binding_request(id);
    let mut buf = [0u8; 4096];
    // One retransmission of the *same* transaction, with a single hard deadline.
    for round in 0..2 {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        if !authorize(sock, target) {
            sample.route_suppressed = true;
            break;
        }
        if sock.set_write_timeout(Some(deadline - now)).is_err()
            || sock.send_to(&packet, target).is_err()
        {
            break;
        }
        sample.sends += 1;
        let read_until = if round == 0 {
            deadline.min(now + FIRST_RETRY)
        } else {
            deadline
        };
        loop {
            let remaining = read_until.saturating_duration_since(Instant::now());
            if remaining.is_zero() || sock.set_read_timeout(Some(remaining)).is_err() {
                break;
            }
            match sock.recv_from(&mut buf) {
                Ok((len, peer)) => {
                    if peer == target {
                        if let Some(ip) = decode_binding_response(&buf[..len], &id) {
                            sample.ip = Some(ip.to_canonical());
                            return sample;
                        }
                    }
                    sample.rejected = sample.rejected.saturating_add(1);
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
    }
    sample
}

#[derive(Default)]
struct StunObservations {
    counts: StunProbeCounts,
    ips: Vec<IpAddr>,
}

fn collect_stun_observations(
    endpoints: &[&str],
    timeout: Duration,
    authorize: &(impl Fn(&UdpSocket, std::net::SocketAddr) -> bool + Sync),
) -> StunObservations {
    let bounded = timeout.clamp(
        Duration::from_millis(MIN_STUN_TIMEOUT_MS),
        Duration::from_millis(MAX_STUN_TIMEOUT_MS),
    );
    let deadline = Instant::now() + bounded;
    let mut out = StunObservations::default();
    // At most two pinned endpoints x two families. One slow route never consumes the
    // other family's or another provider's receive budget.
    std::thread::scope(|scope| {
        let jobs: Vec<_> = endpoints
            .iter()
            .map(|endpoint| {
                scope.spawn(move || {
                    let (v4, v6) = resolve_endpoint_dual_stack_bounded(
                        endpoint,
                        bounded.min(Duration::from_secs(1)),
                    );
                    std::thread::scope(|io| {
                        let jobs: Vec<_> = [v4, v6]
                            .into_iter()
                            .flatten()
                            .map(|target| {
                                io.spawn(move || {
                                    let bind = if target.is_ipv4() {
                                        "0.0.0.0:0"
                                    } else {
                                        "[::]:0"
                                    };
                                    let result = UdpSocket::bind(bind).ok().map(|sock| {
                                        probe_single_stun_socket(&sock, target, deadline, authorize)
                                    });
                                    (target.is_ipv4(), result.unwrap_or_default())
                                })
                            })
                            .collect();
                        jobs.into_iter()
                            .filter_map(|job| job.join().ok())
                            .collect::<Vec<_>>()
                    })
                })
            })
            .collect();
        for (ipv4, sample) in jobs.into_iter().filter_map(|job| job.join().ok()).flatten() {
            if ipv4 {
                out.counts.ipv4_targets += 1;
            } else {
                out.counts.ipv6_targets += 1;
            }
            out.counts.packets_sent += sample.sends;
            out.counts.route_suppressed += u8::from(sample.route_suppressed);
            out.counts.rejected_datagrams = out
                .counts
                .rejected_datagrams
                .saturating_add(sample.rejected);
            if let Some(ip) = sample.ip {
                if ip.is_ipv4() {
                    out.counts.ipv4_replies += 1;
                } else {
                    out.counts.ipv6_replies += 1;
                }
                out.ips.push(ip);
            }
        }
    });
    out
}

pub fn probe_stun_dual_stack_with_timeout(
    _tx_seed: u64,
    timeout: Duration,
) -> (Option<IpAddr>, Option<IpAddr>) {
    let observations = collect_stun_observations(STUN_ENDPOINTS, timeout, &|_, _| true);
    (
        observations.ips.iter().copied().find(IpAddr::is_ipv4),
        observations.ips.iter().copied().find(IpAddr::is_ipv6),
    )
}

/// Execute a single non-intrusive UDP STUN reflection probe within a strict overall `timeout`
/// wall-clock budget (including bounded dual-stack DNS resolution across all fallback endpoints).
pub fn probe_stun_reflexive_ip_with_timeout(tx_seed: u64, timeout: Duration) -> StunProbeOutcome {
    let (v4, v6) = probe_stun_dual_stack_with_timeout(tx_seed, timeout);
    match v4.or(v6) {
        Some(ip) => StunProbeOutcome::ReflexiveIp(ip),
        None => StunProbeOutcome::BlockedOrUnreachable,
    }
}

/// Execute a single non-intrusive UDP STUN reflection probe (bounded shared timeout).
pub fn probe_stun_reflexive_ip(tx_seed: u64) -> StunProbeOutcome {
    probe_stun_reflexive_ip_with_timeout(tx_seed, Duration::from_millis(DEFAULT_STUN_TIMEOUT_MS))
}

/// Only compare public observations with a same-family reference. A timeout, a
/// local-only reply or lack of an HTTP baseline is not a firewall verdict.
pub fn evaluate_stun_outcome(
    outcome: StunProbeOutcome,
    expected_proxy_ip: Option<&str>,
    now_secs: u64,
) -> StunLeakReport {
    let mut report = StunLeakReport {
        checked_at: now_secs,
        ..Default::default()
    };
    let StunProbeOutcome::ReflexiveIp(raw) = outcome else {
        report.summary = "UDP 探测未收到有效回复；无法区分超时、不可达或被防火墙阻断".into();
        return report;
    };
    // IPv4-mapped addresses denote IPv4; native IPv6 (including NAT64) is a separate path.
    let ip = raw.to_canonical();
    report.stun_reachable_direct = true;
    report.reflexive_ip = Some(ip.to_string());
    let reference = expected_proxy_ip
        .and_then(|s| s.trim().parse::<IpAddr>().ok())
        .map(|ip| ip.to_canonical())
        .filter(|addr| {
            addr.is_ipv4() == ip.is_ipv4() && !crate::netwatch_win::is_local_addr(*addr)
        });
    report.summary = if crate::netwatch_win::is_local_addr(ip) {
        "UDP 探测仅返回本地地址，无法核对公网出口"
    } else if let Some(reference) = reference {
        report.leaked = reference != ip;
        report.matched_egress = !report.leaked;
        if report.leaked {
            "UDP 探针与同地址族 HTTP 探针的出口不同；不等同于已观察到应用直连"
        } else {
            "已测 UDP 与同地址族 HTTP 出口一致；仅代表本次探测"
        }
    } else {
        "已收到 UDP 公网反射地址，但缺少同地址族 HTTP 参照，无法判断路径"
    }
    .into();
    report
}

fn compare_stun_observations(
    samples: impl IntoIterator<Item = IpAddr>,
    primary: Option<&str>,
    ipv6: Option<&str>,
    now: u64,
) -> StunLeakReport {
    let results = samples.into_iter().map(|ip| {
        let expected = if ip.to_canonical().is_ipv6() {
            ipv6.or(primary)
        } else {
            primary
        };
        evaluate_stun_outcome(StunProbeOutcome::ReflexiveIp(ip), expected, now)
    });
    results
        .max_by_key(|r| match r.comparison() {
            ProbeComparison::Mismatch => 2,
            ProbeComparison::Unverified => 1,
            ProbeComparison::Consistent => 0,
        })
        .unwrap_or_else(|| evaluate_stun_outcome(StunProbeOutcome::BlockedOrUnreachable, None, now))
}

fn report_stun_observations(
    observed: StunObservations,
    v4: Option<&str>,
    v6: Option<&str>,
    now: u64,
) -> StunLeakReport {
    let mut report = compare_stun_observations(observed.ips, v4, v6, now);
    let c = observed.counts;
    if !report.stun_reachable_direct {
        let outcome = if c.ipv4_targets == 0 && c.ipv6_targets == 0 {
            "未解析到探测目标"
        } else if c.packets_sent == 0 && c.route_suppressed > 0 {
            "目标不在已核验的隧道路由上或无法绑定；未发送 UDP"
        } else if c.packets_sent == 0 {
            "未能发出 UDP 请求"
        } else if c.rejected_datagrams != 0 {
            "已收到数据，但不是有效的 STUN 回包"
        } else {
            "限时内未收到回包，原因未确定"
        };
        report.summary = format!(
            "IPv4 {} 个目标、IPv6 {} 个；发包 {} 次。{outcome}",
            c.ipv4_targets, c.ipv6_targets, c.packets_sent
        );
    } else {
        report.summary = format!(
            "IPv4 回包 {}、IPv6 回包 {}。{}",
            c.ipv4_replies, c.ipv6_replies, report.summary
        );
    }
    if c.route_suppressed > 0 && c.packets_sent > 0 {
        report.summary.push_str(&format!(
            "；{} 个目标因路由未核实未发送或未重试",
            c.route_suppressed
        ));
    }
    report.counts = Some(c);
    report
}

pub fn probe_webrtc_stun_leak_dual_stack(
    primary: Option<&str>,
    ipv6: Option<&str>,
    timeout_ms: u64,
    now: u64,
) -> StunLeakReport {
    let observed = collect_stun_observations(
        STUN_ENDPOINTS,
        Duration::from_millis(timeout_ms),
        &|_, _| true,
    );
    report_stun_observations(observed, primary, ipv6, now)
}

/// Daemon entry point. On Windows a sampled IPv4 default route is not sufficient
/// evidence for an arbitrary IPv4 or IPv6 destination, especially after VPN changes.
pub fn probe_webrtc_stun_on_tunnel(
    tunnel: &crate::probe_http::AuditTunnel,
    primary: Option<&str>,
    ipv6: Option<&str>,
    timeout_ms: u64,
    now: u64,
) -> StunLeakReport {
    #[cfg(windows)]
    {
        let Some(tunnel) = tunnel.identity else {
            return StunLeakReport {
                checked_at: now,
                counts: Some(StunProbeCounts {
                    tunnel_unavailable: true,
                    ..Default::default()
                }),
                summary: "未核验本次隧道；没有解析 UDP 目标或发送数据包".into(),
                ..Default::default()
            };
        };
        let observations = collect_stun_observations(
            STUN_ENDPOINTS,
            Duration::from_millis(timeout_ms),
            &|socket, target| tunnel.pin_udp(socket, target),
        );
        report_stun_observations(observations, primary, ipv6, now)
    }
    #[cfg(not(windows))]
    {
        let _ = tunnel;
        probe_webrtc_stun_leak_dual_stack(primary, ipv6, timeout_ms, now)
    }
}

/// Compatible single-reference entry point.
pub fn probe_webrtc_stun_leak(
    expected_proxy_ip: Option<&str>,
    timeout_ms: u64,
    now_secs: u64,
) -> StunLeakReport {
    probe_webrtc_stun_leak_dual_stack(expected_proxy_ip, None, timeout_ms, now_secs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn route_denied_or_changed_does_not_send_or_retransmit() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let server = UdpSocket::bind("127.0.0.1:0").unwrap();
        let target = server.local_addr().unwrap().to_string();
        let denied = collect_stun_observations(&[&target], Duration::from_secs(1), &|_, _| false);
        assert_eq!(denied.counts.packets_sent, 0);
        assert_eq!(denied.counts.route_suppressed, 1);
        let report = report_stun_observations(denied, None, None, 1);
        assert_eq!(report.observation_label(), "隧道路由未核实，未发包");
        assert_eq!(report.comparison(), ProbeComparison::Unverified);
        let calls = AtomicUsize::new(0);
        let changed = collect_stun_observations(&[&target], Duration::from_millis(900), &|_, _| {
            calls.fetch_add(1, Ordering::SeqCst) == 0
        });
        assert_eq!(changed.counts.packets_sent, 1);
        assert_eq!(changed.counts.route_suppressed, 1);
        server.set_nonblocking(true).unwrap();
        let mut packet = [0u8; 64];
        assert_eq!(server.recv_from(&mut packet).unwrap().0, 20);
        assert_eq!(
            server.recv_from(&mut packet).unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
    }

    fn compare_stun_paths(
        samples: (Option<IpAddr>, Option<IpAddr>),
        v4: Option<&str>,
        v6: Option<&str>,
        now: u64,
    ) -> StunLeakReport {
        compare_stun_observations([samples.0, samples.1].into_iter().flatten(), v4, v6, now)
    }

    fn build_stun_response(tx_id: [u8; 12], attrs: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(20 + attrs.len());
        out.extend_from_slice(&STUN_BINDING_SUCCESS.to_be_bytes());
        out.extend_from_slice(&(attrs.len() as u16).to_be_bytes());
        out.extend_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        out.extend_from_slice(&tx_id);
        out.extend_from_slice(attrs);
        out
    }

    fn build_xor_mapped_v4_attr(ip: Ipv4Addr, port: u16) -> Vec<u8> {
        let mut attr = Vec::with_capacity(12);
        attr.extend_from_slice(&ATTR_XOR_MAPPED_ADDRESS.to_be_bytes());
        attr.extend_from_slice(&8u16.to_be_bytes());
        attr.push(0x00); // reserved
        attr.push(0x01); // IPv4
        let x_port = port ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
        attr.extend_from_slice(&x_port.to_be_bytes());
        let x_ip = u32::from(ip) ^ STUN_MAGIC_COOKIE;
        attr.extend_from_slice(&x_ip.to_be_bytes());
        attr
    }

    fn build_xor_mapped_v6_attr(ip: Ipv6Addr, port: u16, tx_id: &[u8; 12]) -> Vec<u8> {
        let mut attr = Vec::with_capacity(24);
        attr.extend_from_slice(&ATTR_XOR_MAPPED_ADDRESS.to_be_bytes());
        attr.extend_from_slice(&20u16.to_be_bytes());
        attr.push(0x00); // reserved
        attr.push(0x02); // IPv6
        let x_port = port ^ ((STUN_MAGIC_COOKIE >> 16) as u16);
        attr.extend_from_slice(&x_port.to_be_bytes());
        let mut mask = [0u8; 16];
        mask[0..4].copy_from_slice(&STUN_MAGIC_COOKIE.to_be_bytes());
        mask[4..16].copy_from_slice(tx_id);
        let octets = ip.octets();
        for i in 0..16 {
            attr.push(octets[i] ^ mask[i]);
        }
        attr
    }

    #[test]
    fn encodes_valid_20_byte_rfc5389_binding_request() {
        let tx_id = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
        let pkt = encode_binding_request(tx_id);
        assert_eq!(pkt.len(), 20);
        assert_eq!(&pkt[0..2], &[0x00, 0x01]);
        assert_eq!(&pkt[2..4], &[0x00, 0x00]);
        assert_eq!(&pkt[4..8], &[0x21, 0x12, 0xA4, 0x42]);
        assert_eq!(&pkt[8..20], &tx_id);
    }

    #[test]
    fn decodes_xor_mapped_ipv4_and_ipv6_and_padded_fallback() {
        let tx_id = [0xAA, 0xBB, 0xCC, 0xDD, 1, 2, 3, 4, 5, 6, 7, 8];

        // 1. IPv4 XOR-MAPPED-ADDRESS
        let v4 = Ipv4Addr::new(203, 0, 113, 42);
        let resp_v4 = build_stun_response(tx_id, &build_xor_mapped_v4_attr(v4, 54321));
        assert_eq!(
            decode_binding_response(&resp_v4, &tx_id),
            Some(IpAddr::V4(v4))
        );

        // 2. IPv6 XOR-MAPPED-ADDRESS
        let v6: Ipv6Addr = "2001:db8:85a3::8a2e:370:7334".parse().unwrap();
        let resp_v6 = build_stun_response(tx_id, &build_xor_mapped_v6_attr(v6, 44321, &tx_id));
        assert_eq!(
            decode_binding_response(&resp_v6, &tx_id),
            Some(IpAddr::V6(v6))
        );

        // 3. Odd-length unknown attribute (5 bytes + 3 padding) followed by MAPPED-ADDRESS fallback
        let mut attrs = Vec::new();
        attrs.extend_from_slice(&0x8022u16.to_be_bytes()); // SOFTWARE
        attrs.extend_from_slice(&5u16.to_be_bytes());
        attrs.extend_from_slice(b"HELLO");
        attrs.extend_from_slice(&[0, 0, 0]); // RFC 5389 4-byte padding
        attrs.extend_from_slice(&ATTR_MAPPED_ADDRESS.to_be_bytes());
        attrs.extend_from_slice(&8u16.to_be_bytes());
        attrs.extend_from_slice(&[0x00, 0x01, 0x12, 0x34, 198, 51, 100, 7]);
        let resp_fallback = build_stun_response(tx_id, &attrs);
        assert_eq!(
            decode_binding_response(&resp_fallback, &tx_id),
            Some(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 7)))
        );
    }

    #[test]
    fn rejects_malformed_or_mismatched_stun_packets() {
        let tx_id = [9u8; 12];
        let v4 = Ipv4Addr::new(1, 2, 3, 4);
        let valid = build_stun_response(tx_id, &build_xor_mapped_v4_attr(v4, 1000));

        // Too short
        assert!(decode_binding_response(&valid[..19], &tx_id).is_none());
        // Wrong tx_id
        assert!(decode_binding_response(&valid, &[8u8; 12]).is_none());
        // Wrong magic cookie
        let mut bad_cookie = valid.clone();
        bad_cookie[4] ^= 0xFF;
        assert!(decode_binding_response(&bad_cookie, &tx_id).is_none());
        // Wrong message type
        let mut bad_type = valid.clone();
        bad_type[0] = 0x01;
        bad_type[1] = 0x11; // Error response
        assert!(decode_binding_response(&bad_type, &tx_id).is_none());
        // Truncated payload shorter than declared msg_len
        assert!(decode_binding_response(&valid[..valid.len() - 1], &tx_id).is_none());
    }

    #[test]
    fn loopback_binding_uses_a_new_transaction_for_each_request() {
        let peer = UdpSocket::bind("127.0.0.1:0").unwrap();
        let target = peer.local_addr().unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let public: Ipv4Addr = "73.120.45.10".parse().unwrap();
        let responder = std::thread::spawn(move || {
            let mut ids = Vec::new();
            for _ in 0..2 {
                let mut data = [0; 20];
                let (len, from) = peer.recv_from(&mut data).unwrap();
                assert_eq!(len, 20);
                let id: [u8; 12] = data[8..20].try_into().unwrap();
                let response = build_stun_response(id, &build_xor_mapped_v4_attr(public, 3000));
                peer.send_to(&response, from).unwrap();
                ids.push(id);
            }
            assert_ne!(ids[0], ids[1]);
        });
        let client = UdpSocket::bind("127.0.0.1:0").unwrap();
        for _ in 0..2 {
            assert_eq!(
                probe_single_stun_socket(
                    &client,
                    target,
                    Instant::now() + Duration::from_secs(1),
                    &|_, _| true
                )
                .ip,
                Some(IpAddr::V4(public))
            );
        }
        responder.join().unwrap();
    }

    #[test]
    fn compares_each_family_against_its_own_verified_reference() {
        use ProbeComparison::*;
        let a = "73.120.45.10";
        let b = "2606:4700::1111";
        let samples = (Some(a.parse().unwrap()), Some(b.parse().unwrap()));
        assert_eq!(
            compare_stun_paths(samples, Some(a), Some(b), 100).comparison(),
            Consistent
        );
        assert_eq!(
            compare_stun_paths(samples, Some(a), None, 100).comparison(),
            Unverified
        );
        assert_eq!(
            compare_stun_paths(samples, Some(a), Some("2606:4700::2222"), 100).comparison(),
            Mismatch
        );
        assert_eq!(
            compare_stun_paths(samples, Some("73.120.45.11"), None, 100).comparison(),
            Mismatch
        );
        assert_eq!(
            compare_stun_paths((None, None), Some(a), Some(b), 100).comparison(),
            Unverified
        );
        assert_eq!(
            compare_stun_paths((Some(a.parse().unwrap()), None), Some("invalid"), None, 100)
                .comparison(),
            Unverified
        );
    }

    #[test]
    fn retries_lost_udp_packet_with_same_transaction_and_counts_real_replies() {
        let server = UdpSocket::bind("127.0.0.1:0").unwrap();
        let target = server.local_addr().unwrap().to_string();
        let public = Ipv4Addr::new(1, 1, 1, 1);
        let job = std::thread::spawn(move || {
            server
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut packet = [0; 64];
            let (_, first) = server.recv_from(&mut packet).unwrap();
            let id: [u8; 12] = packet[8..20].try_into().unwrap();
            let (_, second) = server.recv_from(&mut packet).unwrap();
            assert_eq!(first, second);
            assert_eq!(&packet[8..20], &id);
            server
                .send_to(
                    &build_stun_response(id, &build_xor_mapped_v4_attr(public, 443)),
                    second,
                )
                .unwrap();
        });
        let measured =
            collect_stun_observations(&[&target], Duration::from_millis(1750), &|_, _| true);
        job.join().unwrap();
        let report = report_stun_observations(measured, Some("1.1.1.1"), None, 100);
        assert_eq!(report.comparison(), ProbeComparison::Consistent);
        let counts = report.counts.unwrap();
        assert_eq!(
            (
                counts.ipv4_targets,
                counts.ipv6_targets,
                counts.packets_sent
            ),
            (1, 0, 2)
        );
        assert_eq!((counts.ipv4_replies, counts.ipv6_replies), (1, 0));
    }

    #[test]
    fn no_reply_differs_from_no_target_and_invalid_reply_even_with_positive_send_count() {
        let server = UdpSocket::bind("127.0.0.1:0").unwrap();
        let target = server.local_addr().unwrap().to_string();
        let report = report_stun_observations(
            collect_stun_observations(&[&target], Duration::from_millis(230), &|_, _| true),
            Some("1.1.1.1"),
            None,
            100,
        );
        assert_eq!(report.comparison(), ProbeComparison::Unverified);
        assert_eq!(report.observation_label(), "未收到回包");
        assert_eq!(report.counts.unwrap().packets_sent, 1);
        let make = |counts| {
            report_stun_observations(
                StunObservations {
                    counts,
                    ips: vec![],
                },
                None,
                None,
                100,
            )
        };
        assert_eq!(make(Default::default()).observation_label(), "未解析到目标");
        assert_eq!(
            make(StunProbeCounts {
                ipv4_targets: 1,
                ..Default::default()
            })
            .observation_label(),
            "未能发包"
        );
        assert_eq!(
            make(StunProbeCounts {
                ipv4_targets: 1,
                packets_sent: 1,
                rejected_datagrams: 1,
                ..Default::default()
            })
            .observation_label(),
            "无有效回包"
        );
        let mixed = report_stun_observations(
            StunObservations {
                ips: vec!["1.1.1.1".parse().unwrap(), "8.8.8.8".parse().unwrap()],
                ..Default::default()
            },
            Some("1.1.1.1"),
            None,
            100,
        );
        assert_eq!(mixed.comparison(), ProbeComparison::Mismatch);
    }

    #[test]
    fn evaluates_stun_leak_outcomes_accurately() {
        let blocked = evaluate_stun_outcome(
            StunProbeOutcome::BlockedOrUnreachable,
            Some("68.105.28.44"),
            1000,
        );
        assert_eq!(blocked.comparison(), ProbeComparison::Unverified);
        assert!(!blocked.stun_reachable_direct);
        assert!(!blocked.leaked);
        assert!(blocked.reflexive_ip.is_none());

        // Matching proxy IP -> TUN covers UDP -> no leak
        let matched = evaluate_stun_outcome(
            StunProbeOutcome::ReflexiveIp(IpAddr::V4(Ipv4Addr::new(68, 105, 28, 44))),
            Some("68.105.28.44"),
            1001,
        );
        assert!(matched.stun_reachable_direct);
        assert!(!matched.leaked);
        assert_eq!(matched.reflexive_ip.as_deref(), Some("68.105.28.44"));

        // IPv4-mapped IPv6 matches IPv4 proxy IP -> no leak
        let v4_mapped: IpAddr = "::ffff:68.105.28.44".parse().unwrap();
        let matched_v6 = evaluate_stun_outcome(
            StunProbeOutcome::ReflexiveIp(v4_mapped),
            Some("68.105.28.44"),
            1002,
        );
        assert!(!matched_v6.leaked);

        // Divergent public IP -> REAL WebRTC STUN leak!
        let leaked = evaluate_stun_outcome(
            StunProbeOutcome::ReflexiveIp(IpAddr::V4(Ipv4Addr::new(114, 242, 10, 5))),
            Some("68.105.28.44"),
            1003,
        );
        assert!(leaked.stun_reachable_direct);
        assert!(leaked.leaked);
        assert_eq!(leaked.reflexive_ip.as_deref(), Some("114.242.10.5"));

        // Local/RFC1918 IP is never flagged as public ISP leak
        let local = evaluate_stun_outcome(
            StunProbeOutcome::ReflexiveIp(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 10))),
            Some("68.105.28.44"),
            1004,
        );
        assert_eq!(local.comparison(), ProbeComparison::Unverified);
        assert!(!local.leaked);
    }
}
