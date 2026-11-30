//! Non-secret state for exclusive Claude Desktop account switching.
//! A restored profile is not proof that the upstream login is still valid.
use serde::{Deserialize, Serialize};
use std::net::IpAddr;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopAccountAction {
    RegisterCurrent,
    Switch,
    ConfirmLogin,
    RestorePrevious,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAccountSummary {
    pub vault_id: String,
    pub registered: bool,
    pub active: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAccountsStatus {
    pub active_vault_id: Option<String>,
    pub pending_vault_id: Option<String>,
    pub blocked: bool,
    pub phase: String,
    pub message: String,
    pub accounts: Vec<DesktopAccountSummary>,
}

/// Desktop account bindings use individual addresses, never CIDR/region fallbacks.
pub fn exact_ips(ips: &[String]) -> Result<Vec<IpAddr>, &'static str> {
    if ips.is_empty() {
        return Err("请先填写此 Claude 账号绑定的固定公网 IP");
    }
    let mut out = Vec::new();
    for raw in ips {
        let ip: IpAddr = raw
            .trim()
            .parse()
            .map_err(|_| "账号绑定只能填写完整 IP，不能填写网段或地区")?;
        let public = match ip {
            IpAddr::V4(v) => {
                let [a, b, c, _] = v.octets();
                !v.is_private()
                    && !v.is_loopback()
                    && !v.is_link_local()
                    && !v.is_broadcast()
                    && a != 0
                    && a < 224
                    && !(a == 100 && (64..=127).contains(&b))
                    && !(a == 192 && b == 0 && [0, 2].contains(&c))
                    && !(a == 198 && ([18, 19].contains(&b) || (b == 51 && c == 100)))
                    && !(a == 203 && b == 0 && c == 113)
            }
            IpAddr::V6(v) => {
                let s = v.segments();
                (s[0] & 0xe000) == 0x2000 && !(s[0] == 0x2001 && (s[1] < 0x0200 || s[1] == 0x0db8))
            }
        };
        if !public {
            return Err("账号绑定需要有效的公网出口 IP");
        }
        if !out.contains(&ip) {
            out.push(ip);
        }
    }
    Ok(out)
}

pub fn require_exact_ip(ips: &[String], observed: Option<&str>) -> Result<(), &'static str> {
    let allowed = exact_ips(ips)?;
    let ip: IpAddr = observed
        .and_then(|s| s.trim().parse().ok())
        .ok_or("无法确认 Claude 的公网出口，已阻止登录和账号切换")?;
    if !allowed.contains(&ip) {
        return Err("公网出口与此账号设置的 IP 不一致，已熔断；未放行新的 Claude 账号");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn never_adopts_observed_address_or_accepts_region_or_network() {
        let ips = vec!["8.8.8.8".into()];
        assert!(require_exact_ip(&ips, Some("8.8.8.8")).is_ok());
        for observed in [None, Some(""), Some("US"), Some("8.8.4.4")] {
            assert!(require_exact_ip(&ips, observed).is_err());
        }
        assert!(require_exact_ip(&[], Some("192.0.2.10")).is_err());
        assert!(require_exact_ip(&["192.0.2.0/24".into()], Some("192.0.2.10")).is_err());
        assert_eq!(ips, ["8.8.8.8"]);
        assert!(require_exact_ip(&["2606:4700::1111".into()], Some("2606:4700:0:0::1111")).is_ok());
        assert!(require_exact_ip(&["2606:4700::1111".into()], Some("2606:4700::1001")).is_err());
        for local in [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.1.1",
            "100.64.0.1",
            "224.0.0.1",
            "192.0.2.1",
            "::1",
            "fd00::1",
            "fe80::1",
            "2001:db8::1",
        ] {
            assert!(exact_ips(&[local.into()]).is_err(), "{local}");
        }
    }
}
