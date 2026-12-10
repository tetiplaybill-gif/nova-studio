//! Bind diagnostic traffic to the interface observed at the start of this audit.
//! Never add OS routes or firewall rules to make a measurement succeed.

use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::os::windows::io::AsRawSocket;
use windows::core::PCWSTR;
use windows::Win32::NetworkManagement::IpHelper::{
    ConvertInterfaceAliasToLuid, ConvertInterfaceIndexToLuid, GetBestInterfaceEx, GetBestRoute2,
    MIB_IPFORWARD_ROW2,
};
use windows::Win32::NetworkManagement::Ndis::NET_LUID_LH;
use windows::Win32::Networking::WinSock::{
    setsockopt, AF_INET, AF_INET6, IPPROTO_IP, IPPROTO_IPV6, IPV6_UNICAST_IF, IP_UNICAST_IF,
    SOCKADDR, SOCKADDR_INET, SOCKET,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Tunnel(u64);

fn interface_for(target: SocketAddr) -> Option<(u32, Tunnel)> {
    let destination = SOCKADDR_INET::from(target);
    let mut index = 0;
    let mut luid = NET_LUID_LH::default();
    // Both are read-only queries; the union and out-parameters live through the calls.
    unsafe {
        if GetBestInterfaceEx(
            (&destination as *const SOCKADDR_INET).cast::<SOCKADDR>(),
            &mut index,
        ) != 0
            || index == 0
        {
            return None;
        }
        ConvertInterfaceIndexToLuid(index, &mut luid).ok().ok()?;
        Some((index, Tunnel(luid.Value)))
    }
}

impl Tunnel {
    pub(crate) fn for_alias(alias: &str) -> Option<Self> {
        let alias = alias.trim();
        if alias.is_empty()
            || alias.contains(char::is_control)
            || alias.encode_utf16().count() > 256
        {
            return None;
        }
        let wide: Vec<u16> = alias.encode_utf16().chain(Some(0)).collect();
        let mut luid = NET_LUID_LH::default();
        unsafe {
            ConvertInterfaceAliasToLuid(PCWSTR(wide.as_ptr()), &mut luid)
                .ok()
                .ok()?;
            (luid.Value != 0).then_some(Self(luid.Value))
        }
    }

    pub(crate) fn pin_udp(self, socket: &UdpSocket, target: SocketAddr) -> bool {
        let Some((index, actual)) = interface_for(target) else {
            return false;
        };
        if self != actual {
            return false;
        }
        let (level, option, bytes) = if target.is_ipv4() {
            (IPPROTO_IP.0, IP_UNICAST_IF, index.to_be_bytes())
        } else {
            (IPPROTO_IPV6.0, IPV6_UNICAST_IF, index.to_ne_bytes())
        };
        let handle = SOCKET(socket.as_raw_socket() as usize);
        // Winsock uses network byte order for IPv4 and host byte order for IPv6.
        unsafe { setsockopt(handle, level, option, Some(&bytes)) == 0 }
    }

    fn source_for(self, target: SocketAddr) -> Option<IpAddr> {
        let (index, actual) = interface_for(target)?;
        if actual != self {
            return None;
        }
        let destination = SOCKADDR_INET::from(target);
        let mut row = MIB_IPFORWARD_ROW2::default();
        let mut source = SOCKADDR_INET::default();
        let luid = NET_LUID_LH { Value: self.0 };
        unsafe {
            GetBestRoute2(
                Some(&luid),
                index,
                None,
                &destination,
                0,
                &mut row,
                &mut source,
            )
            .ok()
            .ok()?;
            if row.InterfaceLuid.Value != self.0 {
                return None;
            }
            let ip = match source.si_family {
                AF_INET if target.is_ipv4() => IpAddr::V4(source.Ipv4.sin_addr.into()),
                AF_INET6 if target.is_ipv6() => IpAddr::V6(source.Ipv6.sin6_addr.into()),
                _ => return None,
            };
            (!ip.is_unspecified()).then_some(ip)
        }
    }
}

use crate::probe_http::HttpProbeResponse;
use crate::traits::{PlatformError, PlatformResult};
use std::io::Read;
use std::os::windows::{ffi::OsStringExt, process::CommandExt};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use windows::Win32::System::SystemInformation::GetSystemDirectoryW;

fn no_tunnel_route() -> PlatformError {
    PlatformError::Network("目标不在已核验隧道，未取得可用隧道路由".into())
}

/// Only the diagnostic public-IP reflectors and the exact-address geography lookup.
/// Use Windows' bundled HTTPS client because the project's ureq version cannot bind
/// outgoing TCP sockets. Never use PATH, user curlrc, a proxy, redirects, or insecure TLS.
pub(crate) fn family_https(
    tunnel: Tunnel,
    url: &str,
    budget: Duration,
    family: Option<bool>,
) -> PlatformResult<HttpProbeResponse> {
    let start = Instant::now();
    let (host, tail) = url
        .strip_prefix("https://")
        .and_then(|s| s.split_once('/'))
        .ok_or_else(|| PlatformError::InvalidInput("无效的检测地址".into()))?;
    match (host, tail) {
        ("[2606:4700:4700::1111]" | "1.1.1.1", "cdn-cgi/trace")
        | ("api6.ipify.org" | "api.ipify.org", "") => {}
        ("api.ipquery.io", address) if address.parse::<IpAddr>().is_ok() => {}
        _ => return Err(PlatformError::InvalidInput("非预期的检测地址".into())),
    }
    let (v4, v6) = crate::stun_probe::resolve_endpoint_dual_stack_bounded(
        &format!("{host}:443"),
        budget.min(Duration::from_secs(1)),
    );
    if v4.is_none() && v6.is_none() {
        return Err(PlatformError::Network("DNS 未取得探针地址".into()));
    }
    let (remote, source) = [v4, v6]
        .into_iter()
        .flatten()
        .filter(|addr| family.is_none_or(|v| addr.is_ipv6() == v))
        .find_map(|addr| tunnel.source_for(addr).map(|src| (addr, src)))
        .ok_or_else(no_tunnel_route)?;
    let remaining = budget.saturating_sub(start.elapsed());
    if remaining < Duration::from_millis(1) {
        return Err(PlatformError::Network("探测超时".into()));
    }
    let mut dir = [0u16; 512];
    let len = unsafe { GetSystemDirectoryW(Some(&mut dir)) } as usize;
    if len == 0 || len >= dir.len() {
        return Err(PlatformError::Io("无法读取 Windows 系统目录".into()));
    }
    let program =
        std::path::PathBuf::from(std::ffi::OsString::from_wide(&dir[..len])).join("curl.exe");
    const CAP: usize = 64 * 1024;
    let mut cmd = Command::new(program);
    cmd.args([
        "--disable",
        "--silent",
        "--noproxy",
        "*",
        "--proxy",
        "",
        "--proto",
        "=https",
        "--max-redirs",
        "0",
        "--max-filesize",
        "65536",
        "--max-time",
    ])
    .arg(format!("{:.3}", remaining.as_secs_f64()))
    .arg("--interface")
    .arg(source.to_string())
    .arg(if remote.is_ipv4() { "--ipv4" } else { "--ipv6" });
    if !host.starts_with('[') {
        let address = match remote.ip() {
            IpAddr::V4(ip) => ip.to_string(),
            IpAddr::V6(ip) => format!("[{ip}]"),
        };
        cmd.arg("--resolve").arg(format!("{host}:443:{address}"));
    }
    cmd.args(["--write-out", "\\n%{http_code}", "--url", url])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(0x08000000);
    if tunnel.source_for(remote) != Some(source) {
        return Err(no_tunnel_route());
    }
    let mut child = cmd
        .spawn()
        .map_err(|_| PlatformError::Io("无法启动系统 HTTPS 探针".into()))?;
    let mut bytes = Vec::new();
    let read = child
        .stdout
        .take()
        .expect("piped stdout")
        .take((CAP + 5) as u64)
        .read_to_end(&mut bytes);
    if read.is_err() || bytes.len() > CAP + 4 {
        let _ = child.kill();
    }
    let status = child
        .wait()
        .map_err(|_| PlatformError::Io("HTTPS 探针未正常结束".into()))?;
    if !status.success() || read.is_err() || bytes.len() > CAP + 4 {
        return Err(PlatformError::Network(
            match status.code() {
                Some(28) => "HTTPS 探测超时",
                Some(35 | 60) => "TLS 未建立",
                Some(45) => "未取得可用隧道路由",
                _ => "未取得有效的 HTTPS 样本",
            }
            .into(),
        ));
    }
    if tunnel.source_for(remote) != Some(source) {
        return Err(no_tunnel_route());
    }
    let split = bytes
        .iter()
        .rposition(|ch| *ch == b'\n')
        .ok_or_else(|| PlatformError::Network("无效的 HTTPS 响应".into()))?;
    let (body, code) = (&bytes[..split], &bytes[split + 1..]);
    let status = std::str::from_utf8(code)
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|s| (100..600).contains(s))
        .ok_or_else(|| PlatformError::Network("无效的 HTTP 状态".into()))?;
    Ok(HttpProbeResponse {
        status,
        body: String::from_utf8_lossy(body).into_owned(),
        latency_ms: start.elapsed().as_millis() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Record what the hosted runner can actually see. This does not pretend
    /// that a hosted NIC is a consumer VPN, or that a timeout is a block.
    #[test]
    #[ignore = "explicit hosted-runner public diagnostic, never run on the customer's PC"]
    fn windows_live_radar_evidence() {
        use crate::{
            ip_intel::measure_dual_stack_on_access,
            probe_http::{AuditTunnel, ProbeRoute},
            stun_probe::probe_webrtc_stun_on_tunnel,
        };
        assert_eq!(
            std::env::var("RUNNER_ENVIRONMENT").as_deref(),
            Ok("github-hosted")
        );
        let (_, path) = interface_for("1.1.1.1:443".parse().unwrap()).expect("runner IPv4 route");
        let tunnel = AuditTunnel {
            identity: Some(path),
        };
        let mut report = cg_protocol::IpPurityReport::default();
        let refs = measure_dual_stack_on_access(
            &mut report,
            &ProbeRoute::Direct,
            Duration::from_secs(8),
            Some(&tunnel),
        );
        let udp =
            probe_webrtc_stun_on_tunnel(&tunnel, refs.v4.as_deref(), refs.v6.as_deref(), 3000, 1);
        let counts = udp.counts.as_ref().unwrap();
        println!("NOVA_RADAR_EVIDENCE http_v4={} http_v6={} dual={} v4_udp_targets={} v6_udp_targets={} sent={} v4_udp_replies={} v6_udp_replies={} route_suppressed={} udp={}",
            refs.v4.is_some(),refs.v6.is_some(),report.dual_stack_label(),counts.ipv4_targets,counts.ipv6_targets,counts.packets_sent,
            counts.ipv4_replies,counts.ipv6_replies,counts.route_suppressed,udp.observation_label());
        assert!(
            refs.v4.is_some(),
            "no actual IPv4 HTTPS sample: {}",
            report.dual_stack_probe_note
        );
        if refs.v6.is_none() {
            assert_eq!(
                report.dual_stack_comparison(),
                cg_protocol::ProbeComparison::Unverified
            );
        }
        if counts.ipv4_replies == 0 && counts.ipv6_replies == 0 {
            assert!(!udp.leaked && !udp.matched_egress);
            assert_eq!(udp.comparison(), cg_protocol::ProbeComparison::Unverified);
        }
    }

    #[test]
    fn windows_kernel_selects_the_destination_luid_and_pins_both_socket_families() {
        for local in ["127.0.0.1:0", "[::1]:0"] {
            let receiver = UdpSocket::bind(local).unwrap();
            receiver
                .set_read_timeout(Some(Duration::from_secs(1)))
                .unwrap();
            let remote = receiver.local_addr().unwrap();
            let (_, path) = interface_for(remote).expect("loopback route");
            let sender = UdpSocket::bind(local).unwrap();
            assert!(!Tunnel(path.0 ^ 1).pin_udp(&sender, remote));
            assert_eq!(Tunnel(path.0 ^ 1).source_for(remote), None);
            assert!(path.pin_udp(&sender, remote));
            assert_eq!(path.source_for(remote), Some(remote.ip()));
            sender.send_to(b"N", remote).unwrap();
            let mut buffer = [0; 1];
            assert_eq!(receiver.recv_from(&mut buffer).unwrap().0, 1);
            assert_eq!(&buffer, b"N");
        }
        assert_eq!(Tunnel::for_alias(""), None);
        assert_eq!(Tunnel::for_alias("nonexistent NOVA test interface"), None);
    }
}
