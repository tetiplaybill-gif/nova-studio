//! M2: 4-tier rate-limit-proof IP purity intelligence, dual-stack IPv6 leak detection,
//! and DNS geographic coherence probe.
//!
//! Security & privacy invariants:
//! - ALL outbound HTTP requests strictly route through `ProbeRoute` via `crate::probe_http::probe_url`
//!   (ZERO ambient env proxy, ZERO silent direct fallback).
//! - When `ProbeRoute::Skip(_)` is passed (e.g. `AccessPath::Uncovered` or `Unknown`), ZERO network
//!   sockets are opened (fail-closed) and a pure offline report is returned.
//! - A 30-minute bounded (64-entry) in-memory TTL cache keyed by normalized IP prevents upstream
//!   rate-limit spam across polling cycles.

use std::collections::HashMap;
use std::net::{IpAddr, ToSocketAddrs};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use cg_protocol::{
    AsnClassification, DnsCoherenceReport, IntelLookupStatus, IpPurityReport, IpReputationEvidence,
};

use crate::probe_http::{probe_url, ProbeRoute};
use crate::traits::{PlatformError, PlatformResult};

/// Default in-memory IP intelligence cache TTL (30 minutes).
pub const IP_INTEL_CACHE_TTL_SECS: u64 = 1_800;
/// Maximum cached IP entries retained in memory before oldest-entry eviction.
pub const IP_INTEL_CACHE_MAX_ENTRIES: usize = 64;
/// Default per-tier HTTP timeout for IP purity / DNS coherence probes.
pub const DEFAULT_IP_INTEL_TIMEOUT: Duration = Duration::from_secs(6);
/// Maximum response size accepted from IP intel / EDNS JSON endpoints (256 KiB).
const MAX_INTEL_BODY_BYTES: usize = 256 * 1024;

/// Sorted offline ASN table (`(asn, classification, canonical_org)`) enabling O(log N) binary search
/// when external JSON providers rate-limit (HTTP 429) or when running in offline/fail-closed mode.
const OFFLINE_KNOWN_ASNS: &[(u32, AsnClassification, &str)] = &[
    (
        174,
        AsnClassification::DatacenterHosting,
        "Cogent Communications",
    ),
    (
        701,
        AsnClassification::IspResidential,
        "Verizon Business / Fios",
    ),
    (
        906,
        AsnClassification::DatacenterHosting,
        "DMIT Cloud Services",
    ),
    (2516, AsnClassification::IspResidential, "KDDI Corporation"),
    (
        2856,
        AsnClassification::IspResidential,
        "British Telecommunications",
    ),
    (3215, AsnClassification::IspResidential, "Orange S.A."),
    (
        3320,
        AsnClassification::IspResidential,
        "Deutsche Telekom AG",
    ),
    (
        3462,
        AsnClassification::IspResidential,
        "Chunghwa Telecom (HiNet)",
    ),
    (
        4134,
        AsnClassification::IspResidential,
        "ChinaNet (China Telecom)",
    ),
    (4657, AsnClassification::IspResidential, "StarHub Ltd"),
    (
        4713,
        AsnClassification::IspResidential,
        "NTT Communications (OCN)",
    ),
    (4760, AsnClassification::IspResidential, "HKT Limited"),
    (
        4766,
        AsnClassification::IspResidential,
        "Korea Telecom (KT)",
    ),
    (4809, AsnClassification::IspResidential, "China Telecom CN2"),
    (4837, AsnClassification::IspResidential, "China Unicom"),
    (
        5089,
        AsnClassification::IspResidential,
        "Virgin Media Limited",
    ),
    (
        6939,
        AsnClassification::DatacenterHosting,
        "Hurricane Electric",
    ),
    (
        7018,
        AsnClassification::IspResidential,
        "AT&T Services, Inc.",
    ),
    (
        7473,
        AsnClassification::IspResidential,
        "Singapore Telecommunications (Singtel)",
    ),
    (
        7922,
        AsnClassification::IspResidential,
        "Comcast Cable Communications",
    ),
    (
        8075,
        AsnClassification::DatacenterHosting,
        "Microsoft Corporation (Azure)",
    ),
    (
        9009,
        AsnClassification::DatacenterHosting,
        "M247 Europe SRL",
    ),
    (9318, AsnClassification::IspResidential, "SK Broadband"),
    (
        9808,
        AsnClassification::IspResidential,
        "China Mobile Communications",
    ),
    (
        12876,
        AsnClassification::DatacenterHosting,
        "Scaleway S.A.S.",
    ),
    (
        13335,
        AsnClassification::DatacenterHosting,
        "Cloudflare, Inc.",
    ),
    (
        14061,
        AsnClassification::DatacenterHosting,
        "DigitalOcean, LLC",
    ),
    (
        14618,
        AsnClassification::DatacenterHosting,
        "Amazon.com, Inc. (AWS)",
    ),
    (
        15169,
        AsnClassification::DatacenterHosting,
        "Google LLC (GCP)",
    ),
    (16276, AsnClassification::DatacenterHosting, "OVH SAS"),
    (
        16509,
        AsnClassification::DatacenterHosting,
        "Amazon.com, Inc. (AWS)",
    ),
    (
        17676,
        AsnClassification::IspResidential,
        "SoftBank BB Corp.",
    ),
    (
        20115,
        AsnClassification::IspResidential,
        "Charter Communications (Spectrum)",
    ),
    (
        20473,
        AsnClassification::DatacenterHosting,
        "The Constant Company (Vultr)",
    ),
    (
        21928,
        AsnClassification::MobileCellular,
        "T-Mobile USA, Inc.",
    ),
    (
        22773,
        AsnClassification::IspResidential,
        "Cox Communications",
    ),
    (
        24940,
        AsnClassification::DatacenterHosting,
        "Hetzner Online GmbH",
    ),
    (
        25820,
        AsnClassification::DatacenterHosting,
        "IT7 Networks (BandwagonHost)",
    ),
    (
        28753,
        AsnClassification::DatacenterHosting,
        "Leaseweb Deutschland GmbH",
    ),
    (
        31898,
        AsnClassification::DatacenterHosting,
        "Oracle Corporation (OCI)",
    ),
    (36007, AsnClassification::DatacenterHosting, "Kamatera Inc"),
    (
        36352,
        AsnClassification::DatacenterHosting,
        "ColoCrossing / RackNerd",
    ),
    (
        37963,
        AsnClassification::DatacenterHosting,
        "Hangzhou Alibaba Advertising (Aliyun)",
    ),
    (
        45090,
        AsnClassification::DatacenterHosting,
        "Shenzhen Tencent Computer Systems",
    ),
    (
        45102,
        AsnClassification::DatacenterHosting,
        "Alibaba (US) Technology (Aliyun)",
    ),
    (51167, AsnClassification::DatacenterHosting, "Contabo GmbH"),
    (54574, AsnClassification::DatacenterHosting, "DMIT Inc."),
    (
        58453,
        AsnClassification::IspResidential,
        "China Mobile International",
    ),
    (
        60781,
        AsnClassification::DatacenterHosting,
        "Leaseweb Netherlands B.V.",
    ),
    (
        63949,
        AsnClassification::DatacenterHosting,
        "Akamai Connected Cloud (Linode)",
    ),
    (
        132203,
        AsnClassification::DatacenterHosting,
        "Tencent Building (Tencent Cloud)",
    ),
    (
        136907,
        AsnClassification::DatacenterHosting,
        "Huawei Cloud Service",
    ),
    (
        138915,
        AsnClassification::DatacenterHosting,
        "Akari Networks",
    ),
    (
        212238,
        AsnClassification::DatacenterHosting,
        "Datacamp Limited",
    ),
    (396982, AsnClassification::DatacenterHosting, "Google Cloud"),
];

/// Normalize an IP literal into a canonical lowercase cache key (returns `None` if invalid).
pub fn normalize_ip_key(raw: &str) -> Option<String> {
    let parsed: IpAddr = raw.trim().parse().ok()?;
    let canon = crate::netwatch_win::canonical_ip(parsed);
    Some(canon.to_string().to_ascii_lowercase())
}

fn normalize_country_code(raw: Option<&str>) -> Option<String> {
    let s = raw?.trim().to_ascii_uppercase();
    if s.len() == 2 && s.bytes().all(|b| b.is_ascii_alphabetic()) && s != "XX" {
        Some(s)
    } else {
        None
    }
}

fn country_code_from_name(name: &str) -> Option<String> {
    COUNTRY_NAME_HINTS
        .iter()
        .find(|(label, _)| name.trim().eq_ignore_ascii_case(label))
        .map(|(_, code)| (*code).to_string())
}

fn lookup_response_ip(
    root: &serde_json::Value,
    expected_ip: Option<&str>,
) -> PlatformResult<String> {
    let ip = root
        .get("ip")
        .and_then(serde_json::Value::as_str)
        .and_then(normalize_ip_key)
        .ok_or_else(|| PlatformError::Network("IP 归属响应未提供有效 IP".into()))?;
    if let Some(expected) = expected_ip {
        if normalize_ip_key(expected).as_deref() != Some(ip.as_str()) {
            return Err(PlatformError::Network("IP 归属响应与查询出口不匹配".into()));
        }
    }
    Ok(ip)
}

fn iana_zone(value: Option<&serde_json::Value>) -> Option<String> {
    let zone = value?.as_str()?.trim();
    if zone.is_empty()
        || zone.len() > 80
        || !zone.split('/').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_+-".contains(&b))
        })
    {
        return None;
    }
    Some(zone.to_owned())
}

fn coords_to_tenths(lat: Option<f64>, lon: Option<f64>) -> (Option<i16>, Option<i16>) {
    let lat_t = lat
        .filter(|v| v.is_finite() && (-90.0..=90.0).contains(v))
        .map(|v| (v * 10.0).round().clamp(-900.0, 900.0) as i16);
    let lon_t = lon
        .filter(|v| v.is_finite() && (-180.0..=180.0).contains(v))
        .map(|v| (v * 10.0).round().clamp(-1800.0, 1800.0) as i16);
    (lat_t, lon_t)
}

/// Pure offline ASN & organization classifier using binary search over `OFFLINE_KNOWN_ASNS`
/// plus case-insensitive organization keyword heuristics.
pub fn classify_offline_asn(
    asn: Option<u32>,
    org: &str,
) -> (AsnClassification, Option<&'static str>) {
    if let Some(num) = asn {
        if let Ok(idx) = OFFLINE_KNOWN_ASNS.binary_search_by_key(&num, |entry| entry.0) {
            let (_, cls, canonical) = OFFLINE_KNOWN_ASNS[idx];
            return (cls, Some(canonical));
        }
    }

    let low = org.trim().to_ascii_lowercase();
    if low.is_empty() {
        return (AsnClassification::Unknown, None);
    }

    if low.contains("tor exit")
        || low.contains("mullvad")
        || low.contains("nordvpn")
        || low.contains("expressvpn")
        || low.contains("protonvpn")
        || low.contains("surfshark")
        || low.contains("private internet access")
        || low.contains("cloudflare warp")
        || low.contains("proxy")
        || low.contains("vpn")
    {
        return (AsnClassification::PublicProxyVpnTor, None);
    }

    if low.contains("amazon")
        || low.contains("aws")
        || low.contains("google cloud")
        || low.contains("microsoft")
        || low.contains("azure")
        || low.contains("digitalocean")
        || low.contains("vultr")
        || low.contains("choopa")
        || low.contains("hetzner")
        || low.contains("ovh")
        || low.contains("linode")
        || low.contains("oracle")
        || low.contains("aliyun")
        || low.contains("alibaba")
        || low.contains("tencent")
        || low.contains("huawei cloud")
        || low.contains("datacamp")
        || low.contains("m247")
        || low.contains("dmit")
        || low.contains("bandwagon")
        || low.contains("it7")
        || low.contains("racknerd")
        || low.contains("contabo")
        || low.contains("scaleway")
        || low.contains("leaseweb")
        || low.contains("hosting")
        || low.contains("cloud")
        || low.contains("datacenter")
        || low.contains("data center")
        || low.contains("vps")
        || low.contains("server")
    {
        return (AsnClassification::DatacenterHosting, None);
    }

    if low.contains("university")
        || low.contains("college")
        || low.contains("academic")
        || low.contains("education")
        || low.contains("research")
        || low.contains("government")
    {
        return (AsnClassification::EducationGov, None);
    }

    if low.contains("mobile")
        || low.contains("wireless")
        || low.contains("cellular")
        || low.contains("t-mobile")
        || low.contains("vodafone")
    {
        return (AsnClassification::MobileCellular, None);
    }

    if low.contains("comcast")
        || low.contains("verizon")
        || low.contains("at&t")
        || low.contains("charter")
        || low.contains("spectrum")
        || low.contains("cox ")
        || low.contains("broadband")
        || low.contains("telecom")
        || low.contains("cable")
        || low.contains("fiber")
        || low.contains("residential")
        || low.contains("kddi")
        || low.contains("softbank")
        || low.contains("ntt")
        || low.contains("singtel")
        || low.contains("starhub")
        || low.contains("hinet")
        || low.contains("chunghwa")
        || low.contains("deutsche telekom")
    {
        return (AsnClassification::IspResidential, None);
    }

    (AsnClassification::Unknown, None)
}

/// Parse an `api.ipapi.is` `abuser_score` field (either string `"0.0125 (Low)"` or float `0.0125`)
/// into basis points (`0..=10000`, where `100` = `1.00%`).
pub fn parse_abuser_score_bps(val: &serde_json::Value) -> Option<u32> {
    let ratio = if let Some(n) = val.as_f64() {
        Some(n)
    } else if let Some(s) = val.as_str() {
        let token = s.split_whitespace().next().unwrap_or("").trim();
        token.parse::<f64>().ok()
    } else {
        None
    }?;
    if !ratio.is_finite() || !(0.0..=1.0).contains(&ratio) {
        return None;
    }
    Some((ratio * 10_000.0).round().clamp(0.0, 10_000.0) as u32)
}

fn parse_asn_value(val: &serde_json::Value) -> Option<u32> {
    if let Some(u) = val.as_u64() {
        return u32::try_from(u).ok().filter(|&n| n > 0);
    }
    if let Some(s) = val.as_str() {
        let trimmed = s.trim();
        let digits = trimmed
            .strip_prefix("AS")
            .or_else(|| trimmed.strip_prefix("as"))
            .unwrap_or(trimmed);
        return digits.parse::<u32>().ok().filter(|&n| n > 0);
    }
    None
}

fn compute_abuse_risk_score(
    abuser_bps: u32,
    is_datacenter: bool,
    is_proxy_or_vpn: bool,
    is_tor: bool,
    is_abuser: bool,
    is_bogon_or_relay: bool,
    classification: AsnClassification,
) -> u8 {
    let mut score: u32 = match abuser_bps {
        0..=15 => abuser_bps / 3,
        16..=100 => 5 + (abuser_bps - 15) / 8,
        101..=500 => 16 + (abuser_bps - 100) / 14,
        _ => 45 + ((abuser_bps - 500) / 50).min(30),
    };
    if is_datacenter || classification == AsnClassification::DatacenterHosting {
        score += 22;
    }
    if is_proxy_or_vpn || classification == AsnClassification::PublicProxyVpnTor {
        score += 35;
    }
    if is_abuser {
        score += 25;
    }
    if is_bogon_or_relay {
        score += 20;
    }
    if is_tor {
        score = score.max(92);
    }
    score.min(100) as u8
}

fn map_entity_type_str(raw: Option<&str>) -> Option<AsnClassification> {
    match raw?.trim().to_ascii_lowercase().as_str() {
        "isp" => Some(AsnClassification::IspResidential),
        "business" | "banking" => Some(AsnClassification::BusinessIsp),
        "education" | "government" => Some(AsnClassification::EducationGov),
        "hosting" => Some(AsnClassification::DatacenterHosting),
        _ => None,
    }
}

/// Tier 1 pure JSON parser for `https://api.ipapi.is/?q=<ip>`.
pub fn parse_ipapi_is_json(
    json_body: &str,
    expected_ip: Option<&str>,
    fallback_country: Option<&str>,
    now_secs: u64,
) -> PlatformResult<IpPurityReport> {
    let root: serde_json::Value = serde_json::from_str(json_body)
        .map_err(|e| PlatformError::Network(format!("ipapi.is JSON 解析失败：{e}")))?;
    if root.get("error").is_some() {
        let msg = root
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("upstream error");
        return Err(PlatformError::Network(format!("ipapi.is 返回错误：{msg}")));
    }

    let ip = lookup_response_ip(&root, expected_ip)?;

    let is_datacenter = root
        .get("is_datacenter")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let is_proxy = root
        .get("is_proxy")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let is_vpn = root
        .get("is_vpn")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let is_tor = root
        .get("is_tor")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let is_bogon = root
        .get("is_bogon")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let is_mobile = root
        .get("is_mobile")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let is_abuser = root
        .get("is_abuser")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let is_proxy_or_vpn = is_proxy || is_vpn || is_tor;

    let asn_obj = root.get("asn");
    let company_obj = root.get("company");
    // The keyless API now returns a flat document with e.g. "asn": "AS12322 Free SAS".
    // Keep support for authenticated nested documents and the older keyless schema.
    let (flat_asn, flat_org) = asn_obj
        .and_then(serde_json::Value::as_str)
        .map(split_asn_org)
        .unwrap_or_default();

    let asn = asn_obj
        .and_then(|a| a.get("asn"))
        .and_then(parse_asn_value)
        .or(flat_asn)
        .or_else(|| root.get("asn_num").and_then(parse_asn_value));
    let asn_org_raw = asn_obj
        .and_then(|a| a.get("org"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            flat_asn
                .filter(|_| !flat_org.is_empty())
                .map(|_| flat_org.as_str())
        })
        .or_else(|| root.get("asn_org").and_then(serde_json::Value::as_str))
        .or_else(|| {
            company_obj
                .and_then(|c| c.get("name"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("");

    let asn_type_str = asn_obj
        .and_then(|a| a.get("type"))
        .and_then(|v| v.as_str())
        .or_else(|| {
            company_obj
                .and_then(|c| c.get("type"))
                .and_then(|v| v.as_str())
        });

    let asn_bps = asn_obj
        .and_then(|a| a.get("abuser_score"))
        .and_then(parse_abuser_score_bps);
    let company_bps = company_obj
        .and_then(|c| c.get("abuser_score"))
        .and_then(parse_abuser_score_bps);
    let abuse_rate = asn_bps.max(company_bps);
    let abuser_score_bps = abuse_rate.unwrap_or_default();
    let proxy_flags_reported = ["is_proxy", "is_vpn", "is_tor"]
        .iter()
        .all(|field| root.get(*field).is_some_and(serde_json::Value::is_boolean));

    let (offline_cls, offline_org) = classify_offline_asn(asn, asn_org_raw);
    let asn_org = if !asn_org_raw.is_empty() {
        asn_org_raw.to_string()
    } else {
        offline_org.unwrap_or_default().to_string()
    };

    let classification = if is_tor || is_proxy_or_vpn {
        AsnClassification::PublicProxyVpnTor
    } else if is_datacenter {
        AsnClassification::DatacenterHosting
    } else if is_mobile {
        AsnClassification::MobileCellular
    } else if let Some(mapped) = map_entity_type_str(asn_type_str) {
        mapped
    } else {
        offline_cls
    };

    let loc = root.get("location");
    let flat_country = root.get("country").and_then(serde_json::Value::as_str);
    let country = normalize_country_code(
        loc.and_then(|l| l.get("country_code"))
            .and_then(|v| v.as_str()),
    )
    .or_else(|| normalize_country_code(root.get("cc").and_then(serde_json::Value::as_str)))
    .or_else(|| normalize_country_code(flat_country))
    .or_else(|| flat_country.and_then(country_code_from_name))
    .or_else(|| normalize_country_code(fallback_country));
    let city = loc
        .and_then(|l| l.get("city"))
        .and_then(|v| v.as_str())
        .or_else(|| root.get("city").and_then(serde_json::Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let (lat_tenths, lon_tenths) = coords_to_tenths(
        loc.and_then(|l| l.get("latitude"))
            .and_then(|v| v.as_f64())
            .or_else(|| root.get("lat").and_then(serde_json::Value::as_f64)),
        loc.and_then(|l| l.get("longitude"))
            .and_then(|v| v.as_f64())
            .or_else(|| root.get("lon").and_then(serde_json::Value::as_f64)),
    );

    let effective_dc = is_datacenter || classification == AsnClassification::DatacenterHosting;
    let abuse_risk_score = compute_abuse_risk_score(
        abuser_score_bps,
        effective_dc,
        is_proxy_or_vpn,
        is_tor,
        is_abuser,
        is_bogon,
        classification,
    );

    Ok(IpPurityReport {
        ip: Some(ip),
        country,
        city,
        lat_tenths,
        lon_tenths,
        asn,
        asn_org,
        classification,
        abuse_risk_score,
        abuser_score_bps,
        reputation: IpReputationEvidence {
            egress_timezone: iana_zone(root.get("timezone"))
                .or_else(|| iana_zone(loc.and_then(|v| v.get("timezone")))),
            asn_abuse_bps: asn_bps,
            company_abuse_bps: company_bps,
            network_status: if abuse_rate.is_some() {
                IntelLookupStatus::Available
            } else {
                IntelLookupStatus::MissingField
            },
            ..Default::default()
        },
        abuse_rate_reported: abuse_rate.is_some(),
        proxy_flags_reported,
        is_datacenter: effective_dc,
        is_proxy_or_vpn,
        is_tor,
        is_bogon_or_relay: is_bogon,
        dual_stack_split_detected: false,
        ipv6_egress_country: None,
        ipv4_egress_country: None,
        dual_stack_probe_note: String::new(),
        source_tag: "ipapi.is".to_string(),
        checked_at: now_secs,
    })
}

/// Split an ASN/organization string (e.g. `"AS7922 Comcast Cable Communications, LLC"`)
/// into `(Option<u32>, String)`.
fn split_asn_org(raw: &str) -> (Option<u32>, String) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (None, String::new());
    }
    let mut parts = trimmed.splitn(2, char::is_whitespace);
    let first = parts.next().unwrap_or("");
    let rest = parts.next().unwrap_or("").trim();
    if let Some(num_str) = first
        .strip_prefix("AS")
        .or_else(|| first.strip_prefix("as"))
    {
        if let Ok(asn) = num_str.parse::<u32>() {
            if asn > 0 {
                return (Some(asn), rest.to_string());
            }
        }
    }
    (None, trimmed.to_string())
}

/// Tier 2 pure JSON parser for `https://ipinfo.io/<ip>/json`, enriched with offline ASN lookup.
pub fn parse_ipinfo_io_json(
    json_body: &str,
    expected_ip: Option<&str>,
    fallback_country: Option<&str>,
    now_secs: u64,
) -> PlatformResult<IpPurityReport> {
    let root: serde_json::Value = serde_json::from_str(json_body)
        .map_err(|e| PlatformError::Network(format!("ipinfo.io JSON 解析失败：{e}")))?;
    if root.get("error").is_some() {
        return Err(PlatformError::Network("ipinfo.io 返回错误状态".to_string()));
    }

    let ip = lookup_response_ip(&root, expected_ip)?;
    let country = normalize_country_code(root.get("country").and_then(|v| v.as_str()))
        .or_else(|| normalize_country_code(fallback_country));
    let city = root
        .get("city")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let (lat_tenths, lon_tenths) = root
        .get("loc")
        .and_then(|v| v.as_str())
        .and_then(|s| s.split_once(','))
        .map(|(la, lo)| {
            coords_to_tenths(la.trim().parse::<f64>().ok(), lo.trim().parse::<f64>().ok())
        })
        .unwrap_or((None, None));

    let org_raw = root.get("org").and_then(|v| v.as_str()).unwrap_or("");
    let (asn, parsed_org) = split_asn_org(org_raw);
    let (offline_cls, offline_name) = classify_offline_asn(asn, &parsed_org);
    let asn_org = if !parsed_org.is_empty() {
        parsed_org
    } else {
        offline_name.unwrap_or_default().to_string()
    };

    let is_bogon = root.get("bogon").and_then(|v| v.as_bool()).unwrap_or(false);
    let privacy = root.get("privacy");
    let proxy_flags_reported = privacy.is_some_and(|p| {
        ["vpn", "proxy", "tor"]
            .iter()
            .all(|field| p.get(*field).is_some_and(serde_json::Value::is_boolean))
    });
    let p_vpn = privacy
        .and_then(|p| p.get("vpn"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let p_proxy = privacy
        .and_then(|p| p.get("proxy"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let p_tor = privacy
        .and_then(|p| p.get("tor"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let p_relay = privacy
        .and_then(|p| p.get("relay"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let p_hosting = privacy
        .and_then(|p| p.get("hosting"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let is_proxy_or_vpn =
        p_vpn || p_proxy || p_tor || offline_cls == AsnClassification::PublicProxyVpnTor;
    let is_datacenter = p_hosting || offline_cls == AsnClassification::DatacenterHosting;
    let classification = if is_proxy_or_vpn {
        AsnClassification::PublicProxyVpnTor
    } else if is_datacenter {
        AsnClassification::DatacenterHosting
    } else {
        offline_cls
    };

    let abuse_risk_score = compute_abuse_risk_score(
        0,
        is_datacenter,
        is_proxy_or_vpn,
        p_tor,
        false,
        is_bogon || p_relay,
        classification,
    );

    Ok(IpPurityReport {
        ip: Some(ip),
        country,
        city,
        lat_tenths,
        lon_tenths,
        asn,
        asn_org,
        classification,
        abuse_risk_score,
        abuser_score_bps: 0,
        reputation: Default::default(),
        abuse_rate_reported: false,
        proxy_flags_reported,
        is_datacenter,
        is_proxy_or_vpn,
        is_tor: p_tor,
        is_bogon_or_relay: is_bogon || p_relay,
        dual_stack_split_detected: false,
        ipv6_egress_country: None,
        ipv4_egress_country: None,
        dual_stack_probe_note: String::new(),
        source_tag: "ipinfo.io".to_string(),
        checked_at: now_secs,
    })
}

/// IPQuery returns an address-level index, not an abuse percentage or an ASN reputation.
fn parse_ipquery(body: &str, expected_ip: &str, now: u64) -> PlatformResult<IpPurityReport> {
    let v: serde_json::Value = serde_json::from_str(body)
        .map_err(|_| PlatformError::Network("IP 信誉响应不是有效 JSON".into()))?;
    let ip = lookup_response_ip(&v, Some(expected_ip))?;
    let risk = &v["risk"];
    let asn = parse_asn_value(&v["isp"]["asn"]);
    let org = ["org", "isp"].iter().find_map(|k| {
        v["isp"][k]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    });
    let mut out = build_offline_purity_report(
        Some(&ip),
        v["location"]["country_code"].as_str(),
        asn,
        org,
        "ipquery.io",
        now,
    );
    let flags = |key: &str| risk[key].as_bool();
    out.reputation.egress_timezone = iana_zone(v["location"].get("timezone"));
    out.reputation.ipquery_score = risk["risk_score"]
        .as_u64()
        .filter(|v| *v <= 100)
        .map(|v| v as u8);
    out.reputation.ipquery_status = if out.reputation.ipquery_score.is_some() {
        IntelLookupStatus::Available
    } else {
        IntelLookupStatus::MissingField
    };
    out.reputation.ipquery_proxy = flags("is_proxy");
    out.reputation.ipquery_vpn = flags("is_vpn");
    out.reputation.ipquery_tor = flags("is_tor");
    out.proxy_flags_reported = ["is_proxy", "is_tor", "is_vpn"]
        .iter()
        .all(|key| flags(key).is_some());
    out.is_tor = flags("is_tor") == Some(true);
    out.is_proxy_or_vpn |=
        out.is_tor || flags("is_vpn") == Some(true) || flags("is_proxy") == Some(true);
    out.is_datacenter |= flags("is_datacenter") == Some(true);
    if out.is_proxy_or_vpn {
        out.classification = AsnClassification::PublicProxyVpnTor;
    } else if out.is_datacenter {
        out.classification = AsnClassification::DatacenterHosting;
    } else if flags("is_mobile") == Some(true) {
        out.classification = AsnClassification::MobileCellular;
    }
    out.city = v["location"]["city"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    (out.lat_tenths, out.lon_tenths) = coords_to_tenths(
        v["location"]["latitude"].as_f64(),
        v["location"]["longitude"].as_f64(),
    );
    Ok(out)
}

fn lookup_failure(status: u16) -> IntelLookupStatus {
    match status {
        429 => IntelLookupStatus::Limited,
        401 | 403 => IntelLookupStatus::Rejected,
        500..=599 => IntelLookupStatus::Unreachable,
        _ => IntelLookupStatus::InvalidResponse,
    }
}

/// Tier 3 pure key-value parser for Cloudflare `cdn-cgi/trace`.
pub fn parse_cdn_cgi_trace(
    body: &str,
    fallback_ip: Option<&str>,
    fallback_country: Option<&str>,
    now_secs: u64,
) -> PlatformResult<IpPurityReport> {
    let mut kv: HashMap<&str, &str> = HashMap::new();
    for line in body.lines() {
        if let Some((k, v)) = line.split_once('=') {
            kv.insert(k.trim(), v.trim());
        }
    }
    let ip_raw = kv.get("ip").copied();
    let loc_raw = kv.get("loc").copied();
    if ip_raw.is_none() && loc_raw.is_none() {
        return Err(PlatformError::Network(
            "cdn-cgi/trace 响应缺少 ip/loc 字段".to_string(),
        ));
    }

    let ip = ip_raw
        .and_then(normalize_ip_key)
        .or_else(|| fallback_ip.and_then(normalize_ip_key));
    let is_tor = loc_raw.is_some_and(|l| l.eq_ignore_ascii_case("T1"));
    let country = if is_tor {
        normalize_country_code(fallback_country)
    } else {
        normalize_country_code(loc_raw).or_else(|| normalize_country_code(fallback_country))
    };

    let warp_active = kv
        .get("warp")
        .copied()
        .is_some_and(|w| matches!(w.to_ascii_lowercase().as_str(), "on" | "plus"));
    let is_proxy_or_vpn = is_tor || warp_active;
    let classification = if is_proxy_or_vpn {
        AsnClassification::PublicProxyVpnTor
    } else {
        AsnClassification::Unknown
    };
    let asn_org = if warp_active {
        "Cloudflare WARP".to_string()
    } else if is_tor {
        "Tor Exit Node".to_string()
    } else {
        String::new()
    };

    let abuse_risk_score = compute_abuse_risk_score(
        0,
        false,
        is_proxy_or_vpn,
        is_tor,
        false,
        warp_active,
        classification,
    );

    Ok(IpPurityReport {
        ip,
        country,
        city: None,
        lat_tenths: None,
        lon_tenths: None,
        asn: None,
        asn_org,
        classification,
        abuse_risk_score,
        abuser_score_bps: 0,
        reputation: Default::default(),
        abuse_rate_reported: false,
        proxy_flags_reported: false,
        is_datacenter: false,
        is_proxy_or_vpn,
        is_tor,
        is_bogon_or_relay: warp_active,
        dual_stack_split_detected: false,
        ipv6_egress_country: None,
        ipv4_egress_country: None,
        dual_stack_probe_note: String::new(),
        source_tag: "cdn-cgi/trace".to_string(),
        checked_at: now_secs,
    })
}

/// Tier 4 pure offline ASN & org report builder (zero network calls).
pub fn build_offline_purity_report(
    observed_ip: Option<&str>,
    observed_country: Option<&str>,
    asn: Option<u32>,
    asn_org: Option<&str>,
    source_tag: &str,
    now_secs: u64,
) -> IpPurityReport {
    let ip = observed_ip.and_then(normalize_ip_key);
    let country = normalize_country_code(observed_country);
    let org_in = asn_org.map(str::trim).unwrap_or("");
    let (classification, canonical_org) = classify_offline_asn(asn, org_in);
    let resolved_org = if !org_in.is_empty() {
        org_in.to_string()
    } else {
        canonical_org.unwrap_or_default().to_string()
    };
    let is_datacenter = classification == AsnClassification::DatacenterHosting;
    let is_proxy_or_vpn = classification == AsnClassification::PublicProxyVpnTor;
    let abuse_risk_score = compute_abuse_risk_score(
        0,
        is_datacenter,
        is_proxy_or_vpn,
        false,
        false,
        false,
        classification,
    );

    IpPurityReport {
        ip,
        country,
        city: None,
        lat_tenths: None,
        lon_tenths: None,
        asn,
        asn_org: resolved_org,
        classification,
        abuse_risk_score,
        abuser_score_bps: 0,
        reputation: Default::default(),
        abuse_rate_reported: false,
        proxy_flags_reported: false,
        is_datacenter,
        is_proxy_or_vpn,
        is_tor: false,
        is_bogon_or_relay: false,
        dual_stack_split_detected: false,
        ipv6_egress_country: None,
        ipv4_egress_country: None,
        dual_stack_probe_note: String::new(),
        source_tag: source_tag.to_string(),
        checked_at: now_secs,
    }
}

#[derive(Clone, Debug)]
struct CachedPurityEntry {
    cached_at: u64,
    last_accessed_at: u64,
    report: IpPurityReport,
}

/// Bounded in-memory TTL cache keyed by normalized IP literal.
#[derive(Debug)]
pub struct IpIntelCache {
    ttl_secs: u64,
    max_entries: usize,
    entries: HashMap<String, CachedPurityEntry>,
}

impl Default for IpIntelCache {
    fn default() -> Self {
        Self::new(IP_INTEL_CACHE_TTL_SECS, IP_INTEL_CACHE_MAX_ENTRIES)
    }
}

impl IpIntelCache {
    pub fn new(ttl_secs: u64, max_entries: usize) -> Self {
        Self {
            ttl_secs,
            max_entries: max_entries.max(1),
            entries: HashMap::new(),
        }
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }

    /// Look up a fresh cached report for `raw_ip` at `now_secs`.
    pub fn get(&mut self, raw_ip: &str, now_secs: u64) -> Option<IpPurityReport> {
        let key = normalize_ip_key(raw_ip)?;
        let fresh = {
            let entry = self.entries.get(&key)?;
            if now_secs < entry.cached_at {
                return None;
            }
            let p = &entry.report;
            let complete = p.reputation.ipquery_score.is_some()
                && p.proxy_flags_reported
                && (!p.reputation.network_lookup_authenticated || p.abuse_rate_reported);
            let lifetime = if complete {
                self.ttl_secs
            } else {
                self.ttl_secs.min(120)
            };
            now_secs
                .checked_sub(entry.cached_at)
                .is_some_and(|age| age < lifetime)
        };
        if !fresh {
            self.entries.remove(&key);
            return None;
        }
        if let Some(entry) = self.entries.get_mut(&key) {
            entry.last_accessed_at = now_secs;
            return Some(entry.report.clone());
        }
        None
    }

    /// Insert or refresh a report keyed by `raw_ip`, evicting expired or least-recently-used entries
    /// once `max_entries` is reached.
    pub fn put(&mut self, raw_ip: &str, report: IpPurityReport, now_secs: u64) {
        let Some(key) = normalize_ip_key(raw_ip) else {
            return;
        };
        if self
            .entries
            .get(&key)
            .is_some_and(|entry| entry.cached_at > now_secs)
        {
            return;
        }
        if !self.entries.contains_key(&key) && self.entries.len() >= self.max_entries {
            self.entries
                .retain(|_, v| now_secs >= v.cached_at && now_secs - v.cached_at < self.ttl_secs);
            if self.entries.len() >= self.max_entries {
                if let Some(oldest_key) = self
                    .entries
                    .iter()
                    .min_by_key(|(_, v)| (v.last_accessed_at, v.cached_at))
                    .map(|(k, _)| k.clone())
                {
                    self.entries.remove(&oldest_key);
                }
            }
        }
        self.entries.insert(
            key,
            CachedPurityEntry {
                cached_at: now_secs,
                last_accessed_at: now_secs,
                report,
            },
        );
    }
}

fn global_ip_intel_cache() -> &'static Mutex<IpIntelCache> {
    static CACHE: OnceLock<Mutex<IpIntelCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(IpIntelCache::default()))
}

/// Clear the process-global 30-minute IP purity cache (e.g. on manual deep refresh or node switch).
pub fn clear_ip_intel_cache() {
    let mut guard = global_ip_intel_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.clear();
}

fn has_attribution(report: &IpPurityReport) -> bool {
    report.asn.is_some() && !report.asn_org.is_empty() && report.country.is_some()
}

fn supplement_attribution(report: &mut IpPurityReport, fallback: IpPurityReport) {
    if report.ip.is_none() || report.ip != fallback.ip {
        return;
    }
    let same_owner = report.asn.is_none() || fallback.asn.is_none() || report.asn == fallback.asn;
    if report.country.is_none() || fallback.country.is_none() || report.country == fallback.country
    {
        report.reputation.egress_timezone = report
            .reputation
            .egress_timezone
            .take()
            .or(fallback.reputation.egress_timezone);
    }
    if fallback.reputation.ipquery_status != IntelLookupStatus::NotRequested {
        report.reputation.ipquery_status = fallback.reputation.ipquery_status;
        report.reputation.ipquery_score = fallback.reputation.ipquery_score;
        report.reputation.ipquery_proxy = fallback.reputation.ipquery_proxy;
        report.reputation.ipquery_vpn = fallback.reputation.ipquery_vpn;
        report.reputation.ipquery_tor = fallback.reputation.ipquery_tor;
    }
    // Both responses have been matched to the same public IP. Never combine different
    // ASN owners or discard a risk flag from the primary lookup.
    if (report.asn.is_none() && fallback.asn.is_some())
        || (report.asn == fallback.asn && report.asn_org.is_empty())
    {
        report.asn = fallback.asn;
        report.asn_org = fallback.asn_org;
    }
    report.country = report.country.take().or(fallback.country);
    report.city = report.city.take().or(fallback.city);
    if report.lat_tenths.is_none() || report.lon_tenths.is_none() {
        if let (Some(lat), Some(lon)) = (fallback.lat_tenths, fallback.lon_tenths) {
            report.lat_tenths = Some(lat);
            report.lon_tenths = Some(lon);
        }
    }
    report.is_datacenter |= fallback.is_datacenter;
    report.is_proxy_or_vpn |= fallback.is_proxy_or_vpn;
    report.is_tor |= fallback.is_tor;
    report.is_bogon_or_relay |= fallback.is_bogon_or_relay;
    report.proxy_flags_reported |= fallback.proxy_flags_reported;
    if same_owner && fallback.abuse_rate_reported {
        report.abuse_rate_reported = true;
        report.reputation.asn_abuse_bps = report
            .reputation
            .asn_abuse_bps
            .or(fallback.reputation.asn_abuse_bps);
        report.reputation.company_abuse_bps = report
            .reputation
            .company_abuse_bps
            .or(fallback.reputation.company_abuse_bps);
        report.abuser_score_bps = report.abuser_score_bps.max(fallback.abuser_score_bps);
    }
    report.abuse_risk_score = report.abuse_risk_score.max(fallback.abuse_risk_score);
    if report.is_proxy_or_vpn {
        report.classification = AsnClassification::PublicProxyVpnTor;
    } else if report.is_datacenter {
        report.classification = AsnClassification::DatacenterHosting;
    } else if report.classification == AsnClassification::Unknown && report.asn == fallback.asn {
        report.classification = fallback.classification;
    }
}

/// Pure testable 4-tier IP intelligence orchestrator with injected HTTP fetcher and cache.
///
/// Guarantees:
/// - `ProbeRoute::Skip(_)` immediately returns an offline fail-closed report with ZERO HTTP calls.
/// - Cache hit within TTL returns immediately with ZERO HTTP calls.
/// - Tier 1 (`api.ipapi.is`) -> Tier 2 (`ipinfo.io`) -> Tier 3 (`cdn-cgi/trace`) -> Tier 4 (offline).
pub fn fetch_ip_purity_with_fetcher<F>(
    route: &ProbeRoute,
    observed_ip: Option<&str>,
    observed_country: Option<&str>,
    now_secs: u64,
    cache: &mut IpIntelCache,
    mut http_get: F,
) -> IpPurityReport
where
    F: FnMut(&str) -> PlatformResult<(u16, String)>,
{
    let norm_ip = observed_ip.and_then(normalize_ip_key);

    if observed_ip.is_some()
        && norm_ip.as_ref().is_none_or(|ip| {
            ip.parse::<IpAddr>()
                .is_ok_and(crate::netwatch_win::is_local_addr)
        })
    {
        return build_offline_purity_report(None, None, None, None, "nonpublic_address", now_secs);
    }
    if matches!(route, ProbeRoute::Skip(_)) {
        return build_offline_purity_report(
            norm_ip.as_deref(),
            observed_country,
            None,
            None,
            "offline_fail_closed",
            now_secs,
        );
    }

    if let Some(ref ip_key) = norm_ip {
        if let Some(cached) = cache.get(ip_key, now_secs) {
            return cached;
        }
    }

    // Tier 1: api.ipapi.is
    let tier1_url = match norm_ip.as_deref() {
        Some(ip) => format!("https://api.ipapi.is/?q={ip}"),
        None => "https://api.ipapi.is/".to_string(),
    };
    let (mut report, network_status) = match http_get(&tier1_url) {
        Ok((200, body)) => {
            match parse_ipapi_is_json(&body, norm_ip.as_deref(), observed_country, now_secs) {
                Ok(p) => {
                    let status = p.reputation.network_status;
                    (Some(p), status)
                }
                Err(_) => (None, IntelLookupStatus::InvalidResponse),
            }
        }
        Ok((status, _)) => (None, lookup_failure(status)),
        Err(_) => (None, IntelLookupStatus::Unreachable),
    };

    // An HTTP 200 without ownership details isn't a complete lookup. Query the same
    // address at the fallback provider instead of caching an "unknown ASN" result.
    if !report.as_ref().is_some_and(has_attribution) {
        let lookup_ip = norm_ip
            .as_deref()
            .or_else(|| report.as_ref().and_then(|item| item.ip.as_deref()));
        let tier2_url = match lookup_ip {
            Some(ip) => format!("https://ipinfo.io/{ip}/json"),
            None => "https://ipinfo.io/json".to_string(),
        };
        if let Ok((200, body)) = http_get(&tier2_url) {
            if let Ok(fallback) = parse_ipinfo_io_json(&body, lookup_ip, observed_country, now_secs)
            {
                match &mut report {
                    Some(primary) => supplement_attribution(primary, fallback),
                    None => report = Some(fallback),
                }
            }
        }
    }

    // Tier 3 only supplies location and limited risk flags, never ASN information.
    if report.as_ref().is_none_or(|item| item.country.is_none()) {
        let lookup_ip = norm_ip
            .as_deref()
            .or_else(|| report.as_ref().and_then(|item| item.ip.as_deref()));
        if let Ok((200, body)) = http_get("https://1.1.1.1/cdn-cgi/trace") {
            if let Ok(trace) = parse_cdn_cgi_trace(&body, None, observed_country, now_secs) {
                if trace.ip.is_some() && lookup_ip.is_none_or(|ip| trace.ip.as_deref() == Some(ip))
                {
                    match &mut report {
                        Some(primary) => supplement_attribution(primary, trace),
                        None => report = Some(trace),
                    }
                }
            }
        }
    }

    // Attribution is not reputation. Query the actual observed address even when ASN succeeded.
    let lookup_ip = norm_ip
        .as_ref()
        .or_else(|| report.as_ref().and_then(|p| p.ip.as_ref()))
        .cloned();
    let mut ipquery_status = IntelLookupStatus::NotRequested;
    if let Some(ip) = lookup_ip.filter(|ip| {
        ip.parse::<IpAddr>()
            .is_ok_and(|addr| !crate::netwatch_win::is_local_addr(addr))
    }) {
        ipquery_status = match http_get(&format!("https://api.ipquery.io/{ip}")) {
            Ok((200, body)) => match parse_ipquery(&body, &ip, now_secs) {
                Ok(sample) => {
                    let status = sample.reputation.ipquery_status;
                    match &mut report {
                        Some(p) => supplement_attribution(p, sample),
                        None => report = Some(sample),
                    }
                    status
                }
                Err(_) => IntelLookupStatus::InvalidResponse,
            },
            Ok((status, _)) => lookup_failure(status),
            Err(_) => IntelLookupStatus::Unreachable,
        };
    }
    let mut report = report.unwrap_or_else(|| {
        build_offline_purity_report(
            norm_ip.as_deref(),
            observed_country,
            None,
            None,
            "offline_fallback",
            now_secs,
        )
    });
    report.reputation.ipquery_status = ipquery_status;
    report.reputation.network_status = network_status;
    if let Some(key) = report.ip.as_deref().filter(|_| has_attribution(&report)) {
        cache.put(key, report.clone(), now_secs);
    }
    report
}

/// Only transport failures and server failures get one retry. Never route around auth,
/// quota decisions, redirects, or a successful response without premium fields.
fn query_ipapi<F>(country: Option<&str>, mut query: F) -> PlatformResult<(u16, String)>
where
    F: FnMut(&'static str) -> PlatformResult<(u16, String)>,
{
    let primary = query("https://api.ipapi.is/");
    let retry = match &primary {
        Ok((status, _)) => matches!(status, 500 | 502 | 503 | 504),
        Err(PlatformError::Network(reason)) => {
            let text = reason.to_ascii_lowercase();
            !text.contains("重定向") && !text.contains("certificate") && !text.contains("证书")
        }
        _ => false,
    };
    if !retry {
        return primary;
    }
    let origin = match country {
        Some("JP" | "KR" | "SG" | "AU" | "NZ" | "MY" | "PH" | "IN" | "ID") => {
            "https://sg.ipapi.is/"
        }
        Some("US" | "CA" | "MX" | "BR" | "CL" | "AR") => "https://us.ipapi.is/",
        _ => "https://de.ipapi.is/",
    };
    query(origin)
}

/// 4-tier rate-limit-proof IP intelligence fetcher strictly routed via `ProbeRoute` (ZERO direct fallback).
pub fn fetch_ip_purity_via_route(
    route: &ProbeRoute,
    observed_ip: Option<&str>,
    observed_country: Option<&str>,
    now_secs: u64,
) -> IpPurityReport {
    fetch_ip_purity_with_max_cache_age(
        route,
        observed_ip,
        observed_country,
        now_secs,
        IP_INTEL_CACHE_TTL_SECS,
    )
}

pub fn fetch_ip_purity_with_max_cache_age(
    route: &ProbeRoute,
    observed_ip: Option<&str>,
    observed_country: Option<&str>,
    now_secs: u64,
    max_age: u64,
) -> IpPurityReport {
    fetch_ip_purity_with_key(
        route,
        observed_ip,
        observed_country,
        now_secs,
        max_age,
        None,
    )
}

pub fn fetch_ip_purity_with_key(
    route: &ProbeRoute,
    observed_ip: Option<&str>,
    observed_country: Option<&str>,
    now_secs: u64,
    max_age: u64,
    lookup_key: Option<&str>,
) -> IpPurityReport {
    if matches!(route, ProbeRoute::Skip(_)) {
        return build_offline_purity_report(
            observed_ip,
            observed_country,
            None,
            None,
            "offline_fail_closed",
            now_secs,
        );
    }

    let norm_ip = observed_ip.and_then(normalize_ip_key);
    if let Some(ref ip_key) = norm_ip {
        let mut guard = global_ip_intel_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = guard.get(ip_key, now_secs).filter(|report| {
            report.reputation.network_lookup_authenticated == lookup_key.is_some()
                && now_secs
                    .checked_sub(report.checked_at)
                    .is_some_and(|age| age < max_age)
        }) {
            return cached;
        }
    }

    // Perform network I/O outside the global cache mutex so concurrent callers never block on HTTP.
    let mut local_scratch = IpIntelCache::new(IP_INTEL_CACHE_TTL_SECS, 2);
    let mut report = fetch_ip_purity_with_fetcher(
        route,
        norm_ip.as_deref(),
        observed_country,
        now_secs,
        &mut local_scratch,
        |url| {
            if url.starts_with("https://api.ipapi.is/") {
                return query_ipapi(observed_country, |origin| {
                    let response = crate::probe_http::lookup_ipapi_at(
                        route,
                        origin,
                        norm_ip.as_deref(),
                        lookup_key,
                        DEFAULT_IP_INTEL_TIMEOUT,
                        MAX_INTEL_BODY_BYTES,
                    )?;
                    Ok((response.status, response.body))
                });
            }
            let resp = probe_url(route, url, DEFAULT_IP_INTEL_TIMEOUT, MAX_INTEL_BODY_BYTES)?;
            Ok((resp.status, resp.body))
        },
    );

    report.reputation.network_lookup_authenticated = lookup_key.is_some();
    if let Some(key) = report.ip.as_deref().filter(|_| has_attribution(&report)) {
        let mut guard = global_ip_intel_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.put(key, report.clone(), now_secs);
    }
    report
}

// ---------- Dual-Stack IPv6 Leak Helper ----------

/// Pure dual-stack split detector: returns `true` when both IPv4 and IPv6 egress countries are
/// known ISO alpha-2 codes and diverge (e.g. IPv4 routes via `US`/`JP` while IPv6 leaks via `CN`).
pub fn detect_dual_stack_ipv6_split(
    ipv4_country: Option<&str>,
    ipv6_country: Option<&str>,
) -> bool {
    let Some(v4) = normalize_country_code(ipv4_country) else {
        return false;
    };
    let Some(v6) = normalize_country_code(ipv6_country) else {
        return false;
    };
    v4 != v6
}

/// Merge an observed IPv6 egress country into an `IpPurityReport`, updating `dual_stack_split_detected`.
pub fn attach_dual_stack_ipv6_check(report: &mut IpPurityReport, ipv6_country: Option<String>) {
    let norm_v6 = normalize_country_code(ipv6_country.as_deref());
    report.dual_stack_split_detected =
        detect_dual_stack_ipv6_split(report.observed_ipv4_country(), norm_v6.as_deref());
    report.ipv6_egress_country = norm_v6;
}

const V4_TRACE: &str = "https://1.1.1.1/cdn-cgi/trace";
const V6_TRACE: &str = "https://[2606:4700:4700::1111]/cdn-cgi/trace";
const V6_REFLECTOR: &str = "https://api6.ipify.org/";
const V4_REFLECTOR: &str = "https://api.ipify.org/";

#[derive(Default)]
pub struct DualStackReferences {
    pub v4: Option<String>,
    pub v6: Option<String>,
}

struct FamilyObservation {
    ip: Option<IpAddr>,
    country: Option<String>,
    detail: String,
}

fn public_family_address(text: &str, ipv6: bool) -> Option<IpAddr> {
    let addr = text.trim().parse::<IpAddr>().ok()?.to_canonical();
    (addr.is_ipv6() == ipv6 && !crate::netwatch_win::is_local_addr(addr)).then_some(addr)
}

fn safe_transport_reason(error: &PlatformError) -> &'static str {
    let text = error.to_string().to_ascii_lowercase();
    if text.contains("timed out") || text.contains("timeout") || text.contains("超时") {
        "超时"
    } else if text.contains("dns") || text.contains("resolve") || text.contains("lookup address") {
        "域名解析失败"
    } else if text.contains("隧道路由") {
        "目标无已核验的隧道路由"
    } else if text.contains("unreachable") || text.contains("no route") {
        "无可用路由"
    } else if text.contains("certificate") || text.contains("tls") {
        "TLS 未建立"
    } else {
        "连接未建立"
    }
}

/// Only store the observed address family. A proxy ACCEPT/HTTP 200 or an IPv4 answer
/// from an IPv6 test endpoint is not IPv6 evidence. Every fallback uses the same route.
fn observe_other_family(
    ipv6: bool,
    timeout: Duration,
    mut fetch: impl FnMut(&str, Duration) -> PlatformResult<crate::probe_http::HttpProbeResponse>,
) -> FamilyObservation {
    let deadline = std::time::Instant::now() + timeout;
    let mut notes = Vec::new();
    let mut ip = None;
    let mut country = None;
    let endpoints: &[(&str, &str)] = if ipv6 {
        &[("Cloudflare", V6_TRACE), ("ipify", V6_REFLECTOR)]
    } else {
        &[("Cloudflare", V4_TRACE), ("ipify", V4_REFLECTOR)]
    };
    for (index, &(name, url)) in endpoints.iter().enumerate() {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            notes.push("探测时间用尽".to_owned());
            break;
        }
        // Leave time for the independent reflector and for an exact-address geography lookup.
        let trace = matches!(url, V4_TRACE | V6_TRACE);
        let budget = remaining / (endpoints.len() - index + usize::from(!trace)) as u32;
        match fetch(url, budget) {
            Ok(resp) if resp.status == 200 => {
                if trace {
                    if let Ok(trace) = parse_cdn_cgi_trace(&resp.body, None, None, 0) {
                        ip = trace
                            .ip
                            .as_deref()
                            .and_then(|s| public_family_address(s, ipv6));
                        if ip.is_some() {
                            country = trace.country;
                        }
                    }
                } else {
                    ip = public_family_address(&resp.body, ipv6);
                }
                if ip.is_some() {
                    break;
                }
                notes.push(format!("{name} 未返回本地址族公网 IP"));
            }
            Ok(resp) => notes.push(format!("{name} HTTP {}", resp.status)),
            Err(err) => notes.push(format!("{name} {}", safe_transport_reason(&err))),
        }
    }
    if let Some(addr) = ip.filter(|_| country.is_none()) {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if !remaining.is_zero() {
            let canonical = addr.to_string();
            let location = fetch(&format!("https://api.ipquery.io/{canonical}"), remaining);
            if let Ok(resp) = location {
                if resp.status == 200 {
                    country = parse_ipquery(&resp.body, &canonical, 0)
                        .ok()
                        .and_then(|p| p.country);
                }
            }
        }
    }
    let detail = match (&country, ip) {
        (Some(cc), _) => cc.clone(),
        (None, Some(_)) => "已测到公网地址，未取得该地址的地区".into(),
        (None, None) => notes.join("、"),
    };
    FamilyObservation {
        ip,
        country,
        detail,
    }
}

/// Compare both families even when the regular HTTP probe selected IPv6 first.
/// Do not persist these additional addresses; STUN needs them only during the same audit.
pub fn measure_dual_stack(
    report: &mut IpPurityReport,
    route: &ProbeRoute,
    timeout: Duration,
) -> DualStackReferences {
    measure_dual_stack_via(report, route, timeout, |url, duration| {
        probe_url(route, url, duration, 64 * 1024)
    })
}

/// On Windows use two fresh samples bound to the same captured tunnel. An old
/// primary address from a different network is not a reference for this audit.
pub fn measure_dual_stack_on_access(
    report: &mut IpPurityReport,
    route: &ProbeRoute,
    timeout: Duration,
    tunnel: Option<&crate::probe_http::AuditTunnel>,
) -> DualStackReferences {
    #[cfg(windows)]
    if let (Some(tunnel), ProbeRoute::Direct) = (tunnel, route) {
        let Some(path) = tunnel.identity else {
            report.dual_stack_probe_note = "本次未核验隧道接口；未发送双栈请求".into();
            report.ipv4_egress_country = None;
            attach_dual_stack_ipv6_check(report, None);
            return DualStackReferences::default();
        };
        let measure = |v6| {
            observe_other_family(v6, timeout, |url, budget| {
                let family = match url {
                    V6_TRACE | V6_REFLECTOR => Some(true),
                    V4_TRACE | V4_REFLECTOR => Some(false),
                    _ => None,
                };
                crate::windows_probe_route::family_https(path, url, budget, family)
            })
        };
        let (v4, v6) = std::thread::scope(|scope| {
            let other = scope.spawn(|| measure(true));
            (
                measure(false),
                other.join().unwrap_or(FamilyObservation {
                    ip: None,
                    country: None,
                    detail: "探针中断".into(),
                }),
            )
        });
        return apply_tunnel_families(report, v4, v6);
    }
    let _ = tunnel;
    measure_dual_stack(report, route, timeout)
}

#[cfg(any(windows, test))]
fn apply_tunnel_families(
    report: &mut IpPurityReport,
    mut v4: FamilyObservation,
    mut v6: FamilyObservation,
) -> DualStackReferences {
    // A primary geo lookup can contribute a country only for the very same
    // address that the pinned reflector independently observed this time.
    let primary = report
        .ip
        .as_deref()
        .and_then(|s| s.parse::<IpAddr>().ok())
        .map(|a| a.to_canonical());
    for sample in [&mut v4, &mut v6] {
        if sample.ip.is_some() && sample.ip == primary && sample.country.is_none() {
            if let Some(cc) = normalize_country_code(report.country.as_deref()) {
                sample.detail.clone_from(&cc);
                sample.country = Some(cc);
            }
        }
    }
    report.dual_stack_probe_note = format!("IPv4：{}；IPv6：{}", v4.detail, v6.detail);
    report.ipv4_egress_country = v4.country;
    attach_dual_stack_ipv6_check(report, v6.country);
    DualStackReferences {
        v4: v4.ip.map(|a| a.to_string()),
        v6: v6.ip.map(|a| a.to_string()),
    }
}

fn measure_dual_stack_via(
    report: &mut IpPurityReport,
    route: &ProbeRoute,
    timeout: Duration,
    fetch: impl FnMut(&str, Duration) -> PlatformResult<crate::probe_http::HttpProbeResponse>,
) -> DualStackReferences {
    let primary = report
        .ip
        .as_deref()
        .and_then(|s| s.parse::<IpAddr>().ok())
        .map(|ip| ip.to_canonical())
        .filter(|ip| !crate::netwatch_win::is_local_addr(*ip));
    report.ipv4_egress_country = None;
    attach_dual_stack_ipv6_check(report, None);
    let mut refs = DualStackReferences::default();
    if matches!(route, ProbeRoute::Skip(_)) {
        report.dual_stack_probe_note = "当前路径未授权联网探测；未发送请求".into();
        return refs;
    }
    let Some(primary) = primary else {
        report.dual_stack_probe_note = "尚未取得 HTTP 公网出口，无法比较两栈".into();
        return refs;
    };
    let other = observe_other_family(primary.is_ipv4(), timeout, fetch);
    let primary_cc = normalize_country_code(report.country.as_deref());
    let primary_detail = primary_cc.as_deref().unwrap_or("已取得地址，地区未知");
    let v6_country = if primary.is_ipv4() {
        refs.v4 = Some(primary.to_string());
        refs.v6 = other.ip.map(|ip| ip.to_string());
        report.dual_stack_probe_note = format!("IPv4：{primary_detail}；IPv6：{}", other.detail);
        report.ipv4_egress_country = primary_cc;
        other.country
    } else {
        refs.v6 = Some(primary.to_string());
        refs.v4 = other.ip.map(|ip| ip.to_string());
        report.dual_stack_probe_note = format!("IPv4：{}；IPv6：{primary_detail}", other.detail);
        report.ipv4_egress_country = other.country;
        primary_cc
    };
    attach_dual_stack_ipv6_check(report, v6_country);
    refs
}

/// Backwards-compatible single-family probe for other consumers.
pub fn probe_ipv6_egress_via_route(
    route: &ProbeRoute,
    timeout: Duration,
) -> Option<(String, Option<String>)> {
    if matches!(route, ProbeRoute::Skip(_)) {
        return None;
    }
    let tested = observe_other_family(true, timeout, |url, budget| {
        probe_url(route, url, budget, 64 * 1024)
    });
    Some((tested.ip?.to_string(), tested.country))
}

// ---------- DNS Geographic Coherence Probe ----------

const COUNTRY_NAME_HINTS: &[(&str, &str)] = &[
    ("china", "CN"),
    ("hong kong", "HK"),
    ("macau", "MO"),
    ("taiwan", "TW"),
    ("united states", "US"),
    ("japan", "JP"),
    ("singapore", "SG"),
    ("united kingdom", "GB"),
    ("germany", "DE"),
    ("france", "FR"),
    ("netherlands", "NL"),
    ("canada", "CA"),
    ("australia", "AU"),
    ("south korea", "KR"),
    ("korea", "KR"),
    ("ireland", "IE"),
    ("switzerland", "CH"),
    ("sweden", "SE"),
    ("india", "IN"),
    ("russia", "RU"),
];

/// Extract a 2-letter ISO country code from an `edns.ip-api.com/json` response (`dns.geo` string).
pub fn parse_edns_resolver_country(json_body: &str) -> Option<String> {
    let root: serde_json::Value = serde_json::from_str(json_body).ok()?;
    let dns = root.get("dns")?;
    if let Some(cc) = normalize_country_code(dns.get("countryCode").and_then(|v| v.as_str())) {
        return Some(cc);
    }
    let geo = dns.get("geo").and_then(|v| v.as_str())?.trim();
    let head = geo.split(" - ").next().unwrap_or(geo).trim();
    if let Some(cc) = normalize_country_code(Some(head)) {
        return Some(cc);
    }
    let low = head.to_ascii_lowercase();
    for &(name, code) in COUNTRY_NAME_HINTS {
        if low == name || low.contains(name) {
            return Some(code.to_string());
        }
    }
    None
}

/// Check whether local OS DNS resolution for a monitored AI domain returns a TUN Fake-IP
/// (`198.18.0.0/15` or `fdfe:dcba:9876::/48`), proving local DNS is intercepted by Clash/Mihomo/sing-box.
/// Bounded to 800ms so a hung TUN DNS resolver can never stall daemon rounds for 15–22s.
pub fn detect_local_fake_ip_dns() -> bool {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let hit = ("claude.ai", 443)
            .to_socket_addrs()
            .ok()
            .is_some_and(|addrs| {
                addrs
                    .into_iter()
                    .any(|sa| crate::netwatch_win::is_fake_ip_addr(sa.ip()))
            });
        let _ = tx.send(hit);
    });
    rx.recv_timeout(Duration::from_millis(800)).unwrap_or(false)
}

/// Pure evaluator folding observed DNS resolver countries, expected proxy country, Fake-IP state,
/// and runtime access posture into a protocol `DnsCoherenceReport`.
pub fn evaluate_dns_coherence_with_posture(
    resolver_countries: Vec<String>,
    expected_country: Option<&str>,
    fake_ip_active: bool,
    access_level: cg_protocol::AccessLevel,
    electron_hygiene_enforced: bool,
    now_secs: u64,
) -> DnsCoherenceReport {
    let expected = normalize_country_code(expected_country);
    let mut normalized: Vec<String> = Vec::new();
    for raw in resolver_countries {
        if let Some(cc) = normalize_country_code(Some(&raw)) {
            if !normalized.contains(&cc) {
                normalized.push(cc);
            }
        }
    }

    // Routing settings describe intent, not where the measured lookup resolved.
    let coherent = expected.as_ref().is_some_and(|cc| {
        !normalized.is_empty() && normalized.iter().all(|observed| observed == cc)
    });
    let measured_cn_mismatch =
        expected.as_deref().is_some_and(|cc| cc != "CN") && normalized.iter().any(|cc| cc == "CN");
    let split_posture = fake_ip_active
        || (access_level == cg_protocol::AccessLevel::SystemProxy && electron_hygiene_enforced);
    // Keep the stricter existing local-policy cap separate from this test-domain observation.
    let domestic_resolver_detected = measured_cn_mismatch && !split_posture;
    let summary = if normalized.is_empty() {
        "未取得递归解析器位置，无法确认本次 DNS 路径".to_string()
    } else if let Some(cc) = expected {
        format!(
            "探测域名的递归解析地区 {}，HTTP 出口 {cc}，{}。仅代表此探测域名，不代表所有应用",
            normalized.join("/"),
            if coherent {
                "地区一致"
            } else {
                "地区不一致"
            }
        )
    } else {
        format!(
            "递归解析地区 {}，HTTP 出口地区未核验，无法比较",
            normalized.join("/")
        )
    };

    DnsCoherenceReport {
        checked_at: now_secs,
        coherent,
        domestic_resolver_detected,
        fake_ip_active,
        resolver_countries: normalized,
        summary,
    }
}

/// Pure evaluator folding observed DNS resolver countries, expected proxy country, and Fake-IP state
/// into a protocol `DnsCoherenceReport`.
pub fn evaluate_dns_coherence(
    resolver_countries: Vec<String>,
    expected_country: Option<&str>,
    fake_ip_active: bool,
    now_secs: u64,
) -> DnsCoherenceReport {
    evaluate_dns_coherence_with_posture(
        resolver_countries,
        expected_country,
        fake_ip_active,
        cg_protocol::AccessLevel::Tun,
        false,
        now_secs,
    )
}

fn probe_dns_coherence_impl(
    route: &ProbeRoute,
    expected_country: Option<&str>,
    timeout: Duration,
    access_level: cg_protocol::AccessLevel,
    electron_hygiene_enforced: bool,
    now_secs: u64,
) -> DnsCoherenceReport {
    // 1. Check `ProbeRoute::Skip` FIRST — never call OS DNS (`claude.ai`) when uncovered/skipped!
    if let ProbeRoute::Skip(reason) = route {
        return DnsCoherenceReport {
            checked_at: now_secs,
            coherent: false,
            domestic_resolver_detected: false,
            fake_ip_active: false,
            resolver_countries: Vec::new(),
            summary: format!("未执行外网 DNS 地理探测（{reason}）"),
        };
    }

    // 2. Only check local Fake-IP DNS (`claude.ai`) when a verified TUN adapter is active,
    //    preventing plaintext ISP DNS queries for `claude.ai` under SystemProxy!
    let fake_ip_active = if access_level == cg_protocol::AccessLevel::Tun {
        detect_local_fake_ip_dns()
    } else {
        false
    };

    // 3. Query randomized `<rand32>.edns.ip-api.com/json` (official ip-api EDNS protocol) so
    //    upstream DNS caches never mask real recursive resolver geography; do NOT fall back to
    //    `1.1.1.1/cdn-cgi/trace` (which measures HTTP TCP egress, not DNS resolver location!).
    let rand_sub = crate::crypto_win::random_hex(16)
        .unwrap_or_else(|_| format!("{now_secs:016x}{:016x}", std::process::id()));
    let edns_url = format!("https://{rand_sub}.edns.ip-api.com/json");

    let mut countries = Vec::new();
    if let Ok(resp) = probe_url(route, &edns_url, timeout, 64 * 1024) {
        if resp.status == 200 {
            if let Some(cc) = parse_edns_resolver_country(&resp.body) {
                countries.push(cc);
            }
        }
    }

    evaluate_dns_coherence_with_posture(
        countries,
        expected_country,
        fake_ip_active,
        access_level,
        electron_hygiene_enforced,
        now_secs,
    )
}

/// Posture-aware DNS geographic coherence probe for `cg-daemon` risk scoring.
pub fn probe_dns_coherence_for_posture(
    route: &ProbeRoute,
    expected_egress_country: Option<&str>,
    timeout_ms: u64,
    access_level: cg_protocol::AccessLevel,
    electron_hygiene_enforced: bool,
) -> DnsCoherenceReport {
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let timeout = Duration::from_millis(timeout_ms.clamp(500, 10_000));
    probe_dns_coherence_impl(
        route,
        expected_egress_country,
        timeout,
        access_level,
        electron_hygiene_enforced,
        now_secs,
    )
}

/// Probe DNS geographic coherence strictly honoring `ProbeRoute` (ZERO direct fallback on `Skip`).
pub fn probe_dns_coherence(
    route: &ProbeRoute,
    expected_country: Option<&str>,
    now_secs: u64,
) -> DnsCoherenceReport {
    let inferred_level = match route {
        ProbeRoute::Proxy(_) => cg_protocol::AccessLevel::SystemProxy,
        ProbeRoute::Direct => cg_protocol::AccessLevel::Tun,
        ProbeRoute::Skip(_) => cg_protocol::AccessLevel::Uncovered,
    };
    probe_dns_coherence_impl(
        route,
        expected_country,
        DEFAULT_IP_INTEL_TIMEOUT,
        inferred_level,
        false,
        now_secs,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_response(body: &str) -> PlatformResult<crate::probe_http::HttpProbeResponse> {
        Ok(crate::probe_http::HttpProbeResponse {
            status: 200,
            body: body.into(),
            latency_ms: 1,
        })
    }

    #[test]
    fn independent_tunnel_samples_do_not_borrow_stale_primary_region() {
        let mut report = IpPurityReport {
            ip: Some("1.1.1.1".into()),
            country: Some("US".into()),
            ..Default::default()
        };
        let sample = |ip: &str, country: Option<&str>| FamilyObservation {
            ip: ip.parse().ok(),
            country: country.map(str::to_owned),
            detail: "fixture".into(),
        };
        let refs = apply_tunnel_families(
            &mut report,
            sample("", None),
            sample("2606:4700::1111", Some("US")),
        );
        assert!(refs.v4.is_none());
        assert_eq!(report.dual_stack_label(), "缺 IPv4 地区");
        apply_tunnel_families(
            &mut report,
            sample("8.8.8.8", None),
            sample("2606:4700::1111", Some("US")),
        );
        assert_eq!(report.observed_ipv4_country(), None);
        apply_tunnel_families(
            &mut report,
            sample("1.1.1.1", None),
            sample("2606:4700::1111", Some("GB")),
        );
        assert!(report.dual_stack_split_detected);
    }

    #[test]
    fn family_probe_recovers_using_ipv6_only_source_and_exact_address_location() {
        let mut seen = Vec::new();
        let v6 = "2606:4700::1111";
        let r = observe_other_family(true, Duration::from_secs(2), |url, budget| {
            assert!(budget > Duration::ZERO && budget <= Duration::from_secs(2));
            seen.push(url.to_owned());
            match url {
                V6_TRACE => sample_response("ip=8.8.8.8\nloc=GB"),
                V6_REFLECTOR => sample_response(v6),
                _ => {
                    sample_response(r#"{"ip":"2606:4700::1111","location":{"country_code":"US"}}"#)
                }
            }
        });
        assert_eq!(
            seen,
            [
                V6_TRACE,
                V6_REFLECTOR,
                "https://api.ipquery.io/2606:4700::1111"
            ]
        );
        assert_eq!(r.ip, v6.parse().ok());
        assert_eq!(r.country.as_deref(), Some("US"));
        let foreign = observe_other_family(false, Duration::from_secs(1), |url, _| {
            if url == V4_REFLECTOR {
                sample_response("1.1.1.1")
            } else {
                sample_response(r#"{"ip":"8.8.8.8","location":{"country_code":"US"}}"#)
            }
        });
        assert_eq!(foreign.ip, "1.1.1.1".parse().ok());
        assert!(foreign.country.is_none());
    }

    #[test]
    fn family_timeout_and_private_or_wrong_family_results_do_not_prove_isolation() {
        let r = observe_other_family(true, Duration::from_secs(1), |url, _| {
            if url == V6_TRACE {
                Err(PlatformError::Network("timed out".into()))
            } else {
                sample_response("::ffff:8.8.8.8")
            }
        });
        assert!(r.ip.is_none() && r.country.is_none());
        assert!(r.detail.contains("Cloudflare 超时") && r.detail.contains("ipify 未返回"));
        assert!(public_family_address("fd00::10", true).is_none());
        let mut report = IpPurityReport {
            ip: Some("2606:4700::1111".into()),
            country: Some("US".into()),
            ..Default::default()
        };
        attach_dual_stack_ipv6_check(&mut report, Some("US".into()));
        assert_eq!(
            report.dual_stack_comparison(),
            cg_protocol::ProbeComparison::Unverified
        );
        report.ipv4_egress_country = Some("GB".into());
        attach_dual_stack_ipv6_check(&mut report, Some("US".into()));
        assert_eq!(
            report.dual_stack_comparison(),
            cg_protocol::ProbeComparison::Mismatch
        );
        let refs = measure_dual_stack(
            &mut report,
            &ProbeRoute::Skip("guard".into()),
            Duration::from_secs(1),
        );
        assert!(refs.v4.is_none() && refs.v6.is_none());
        assert!(!report.dual_stack_split_detected && report.ipv6_egress_country.is_none());
    }

    #[test]
    fn offline_asn_table_is_strictly_sorted_for_binary_search() {
        for pair in OFFLINE_KNOWN_ASNS.windows(2) {
            assert!(
                pair[0].0 < pair[1].0,
                "OFFLINE_KNOWN_ASNS must be strictly ascending: {} >= {}",
                pair[0].0,
                pair[1].0
            );
        }
        assert_eq!(
            classify_offline_asn(Some(7922), "").0,
            AsnClassification::IspResidential
        );
        assert_eq!(
            classify_offline_asn(Some(16509), "").0,
            AsnClassification::DatacenterHosting
        );
        assert_eq!(
            classify_offline_asn(None, "Example Cloud VPS Hosting").0,
            AsnClassification::DatacenterHosting
        );
    }

    #[test]
    fn parses_ipapi_is_residential_and_datacenter_tor_payloads() {
        let residential_json = r#"{
            "ip": "68.105.28.44",
            "is_bogon": false,
            "is_mobile": false,
            "is_datacenter": false,
            "is_tor": false,
            "is_proxy": false,
            "is_vpn": false,
            "is_abuser": false,
            "asn": {
                "asn": 7922,
                "org": "Comcast Cable Communications, LLC",
                "type": "isp",
                "abuser_score": "0.0008 (Very Low)"
            },
            "location": {
                "country_code": "US",
                "city": "San Jose",
                "latitude": 37.3382,
                "longitude": -121.8863
            }
        }"#;
        let rep = parse_ipapi_is_json(residential_json, None, None, 10_000).unwrap();
        assert_eq!(rep.ip.as_deref(), Some("68.105.28.44"));
        assert_eq!(rep.country.as_deref(), Some("US"));
        assert_eq!(rep.city.as_deref(), Some("San Jose"));
        assert_eq!(rep.lat_tenths, Some(373));
        assert_eq!(rep.lon_tenths, Some(-1219));
        assert_eq!(rep.asn, Some(7922));
        assert_eq!(rep.classification, AsnClassification::IspResidential);
        assert_eq!(rep.abuser_score_bps, 8);
        assert!(rep.abuse_risk_score <= 15);
        assert!(!rep.is_datacenter);
        assert!(!rep.is_proxy_or_vpn);
        assert!(!rep.is_tor);
        assert_eq!(rep.source_tag, "ipapi.is");

        let tor_dc_json = r#"{
            "ip": "185.220.101.4",
            "is_bogon": false,
            "is_datacenter": true,
            "is_tor": true,
            "is_proxy": true,
            "is_vpn": false,
            "is_abuser": true,
            "asn": {
                "asn": 24940,
                "org": "Hetzner Online GmbH",
                "type": "hosting",
                "abuser_score": "0.045 (High)"
            },
            "location": {
                "country_code": "de",
                "city": "Falkenstein",
                "latitude": 50.4779,
                "longitude": 12.3713
            }
        }"#;
        let bad = parse_ipapi_is_json(tor_dc_json, None, None, 10_001).unwrap();
        assert_eq!(bad.country.as_deref(), Some("DE"));
        assert_eq!(bad.classification, AsnClassification::PublicProxyVpnTor);
        assert_eq!(bad.abuser_score_bps, 450);
        assert!(bad.is_tor);
        assert!(bad.is_proxy_or_vpn);
        assert!(bad.is_datacenter);
        assert!(bad.abuse_risk_score >= 92);
    }

    #[test]
    fn parses_flat_keyless_attribution_without_inventing_reputation() {
        let current = r#"{
            "ip":"82.66.115.249","company":"Network address holder","asn":"AS12322 Free SAS",
            "country":"France","city":"Rennes","lat":48.11198,"lon":-1.67429,"is_bogon":false
        }"#;
        let report = parse_ipapi_is_json(current, Some("82.66.115.249"), None, 200).unwrap();
        assert_eq!(report.asn, Some(12322));
        assert_eq!(report.asn_org, "Free SAS");
        assert_eq!(report.country.as_deref(), Some("FR"));
        assert_eq!(report.city.as_deref(), Some("Rennes"));
        assert_eq!(
            (report.lat_tenths, report.lon_tenths),
            (Some(481), Some(-17))
        );
        assert_eq!(report.network_abuse_rate_bps(), None);
        assert_eq!(report.risk_index(), None);
        assert!(!report.proxy_flags_reported);

        let previous = r#"{
            "ip":"82.66.115.249","asn_num":12322,"asn_org":"Free SAS","cc":"fr"
        }"#;
        let old_report = parse_ipapi_is_json(previous, None, None, 200).unwrap();
        assert_eq!(old_report.asn, report.asn);
        assert_eq!(old_report.country, report.country);
    }

    #[test]
    fn incomplete_primary_attribution_uses_same_ip_fallback_without_losing_risk_flags() {
        let ip = "82.66.115.249";
        let route = ProbeRoute::Direct;
        let mut cache = IpIntelCache::default();
        let mut requests = 0;
        let report = fetch_ip_purity_with_fetcher(
            &route,
            Some(ip),
            Some("FR"),
            1000,
            &mut cache,
            |url| {
                requests += 1;
                if url == "https://api.ipapi.is/?q=82.66.115.249" {
                    Ok((
                        200,
                        r#"{"ip":"82.66.115.249","asn":null,"is_tor":true}"#.into(),
                    ))
                } else if url == "https://api.ipquery.io/82.66.115.249" {
                    Ok((200, r#"{"ip":"82.66.115.249","risk":{"risk_score":0,"is_tor":false,"is_vpn":false,"is_proxy":false}}"#.into()))
                } else {
                    assert_eq!(url, "https://ipinfo.io/82.66.115.249/json");
                    Ok((
                        200,
                        r#"{"ip":"82.66.115.249","org":"AS12322 Free SAS","country":"FR"}"#.into(),
                    ))
                }
            },
        );
        assert_eq!(requests, 3);
        assert_eq!(report.reputation.ipquery_score, Some(0));
        assert_eq!(report.asn, Some(12322));
        assert!(report.is_tor);
        assert!(report.is_proxy_or_vpn);
        assert_eq!(report.classification, AsnClassification::PublicProxyVpnTor);
        assert_eq!(cache.get(ip, 1001), Some(report));
    }

    #[test]
    fn mismatched_or_incomplete_attribution_cannot_fill_the_cache() {
        let ip = "82.66.115.249";
        let mut cache = IpIntelCache::default();
        let report = fetch_ip_purity_with_fetcher(
            &ProbeRoute::Direct,
            Some(ip),
            Some("FR"),
            1000,
            &mut cache,
            |url| {
                if url.contains("api.ipapi.is") {
                    Ok((
                        200,
                        r#"{"ip":"82.66.115.249","asn":null,"country":"France"}"#.into(),
                    ))
                } else {
                    Ok((
                        200,
                        r#"{"ip":"8.8.8.8","org":"AS15169 Google LLC","country":"US"}"#.into(),
                    ))
                }
            },
        );
        assert_eq!(report.ip.as_deref(), Some(ip));
        assert_eq!(report.country.as_deref(), Some("FR"));
        assert_eq!(report.asn, None);
        assert!(cache.get(ip, 1001).is_none());
        assert!(
            parse_ipapi_is_json(r#"{"asn":"AS12322 Free SAS"}"#, Some(ip), None, 1000).is_err()
        );
    }

    #[test]
    fn parses_ipinfo_io_json_with_offline_asn_enrichment() {
        let json = r#"{
            "ip": "54.183.12.9",
            "city": "San Jose",
            "region": "California",
            "country": "US",
            "loc": "37.3394,-121.8950",
            "org": "AS16509 Amazon.com, Inc."
        }"#;
        let rep = parse_ipinfo_io_json(json, None, None, 20_000).unwrap();
        assert_eq!(rep.ip.as_deref(), Some("54.183.12.9"));
        assert_eq!(rep.country.as_deref(), Some("US"));
        assert_eq!(rep.city.as_deref(), Some("San Jose"));
        assert_eq!(rep.lat_tenths, Some(373));
        assert_eq!(rep.lon_tenths, Some(-1219));
        assert_eq!(rep.asn, Some(16509));
        assert_eq!(rep.asn_org, "Amazon.com, Inc.");
        assert_eq!(rep.classification, AsnClassification::DatacenterHosting);
        assert!(rep.is_datacenter);
        assert_eq!(rep.source_tag, "ipinfo.io");
    }

    #[test]
    fn reputation_zero_missing_wrong_ip_and_provenance_remain_distinct() {
        let ip = "1.1.1.1";
        for (raw, expected) in [
            ("0", Some(0)),
            ("100", Some(100)),
            ("101", None),
            ("-1", None),
            ("null", None),
            ("1.2", None),
        ] {
            let body = format!(r#"{{"ip":"{ip}","risk":{{"risk_score":{raw},"is_tor":false}}}}"#);
            let result = parse_ipquery(&body, ip, 10).unwrap();
            assert_eq!(result.reputation.ipquery_score, expected);
            assert_eq!(result.risk_index(), expected);
            assert!(!result.proxy_flags_reported);
            assert_eq!(result.network_abuse_rate_bps(), None);
            assert!(parse_ipquery(&body, "8.8.8.8", 10).is_err());
        }
        for v in [
            serde_json::json!(1.01),
            serde_json::json!(-1),
            serde_json::json!("NaN"),
        ] {
            assert_eq!(parse_abuser_score_bps(&v), None);
        }
        let primary = r#"{"ip":"1.1.1.1","asn":{"asn":13335,"org":"Cloudflare","abuser_score":"0.02"},"company":{"abuser_score":"0"},"location":{"country_code":"US"}}"#;
        let p = parse_ipapi_is_json(primary, Some(ip), None, 10).unwrap();
        assert_eq!(p.reputation.asn_abuse_bps, Some(200));
        assert_eq!(p.reputation.company_abuse_bps, Some(0));
        assert_eq!(p.network_rate_label(), "ASN 滥用率 2.00%");
    }

    #[test]
    fn same_provider_failover_is_only_for_availability_not_auth_or_quota() {
        for status in [200, 302, 400, 401, 403, 429] {
            let mut calls = Vec::new();
            let (actual, _) = query_ipapi(Some("US"), |origin| {
                calls.push(origin);
                Ok((status, String::new()))
            })
            .unwrap();
            assert_eq!(status, actual);
            assert_eq!(calls, ["https://api.ipapi.is/"]);
        }
        let mut calls = Vec::new();
        let (status, _) = query_ipapi(Some("US"), |origin| {
            calls.push(origin);
            if calls.len() == 1 {
                Err(PlatformError::Network("timeout".into()))
            } else {
                Ok((200, String::new()))
            }
        })
        .unwrap();
        assert_eq!(status, 200);
        assert_eq!(calls, ["https://api.ipapi.is/", "https://us.ipapi.is/"]);
    }

    #[test]
    fn incomplete_reputation_retries_and_recovers_without_fake_values() {
        let mut cache = IpIntelCache::default();
        let request = |now, cache: &mut IpIntelCache, status| {
            fetch_ip_purity_with_fetcher(
                &ProbeRoute::Direct,
                Some("1.1.1.1"),
                None,
                now,
                cache,
                |url| {
                    if url.contains("ipapi.is") {
                        Ok((
                            200,
                            r#"{"ip":"1.1.1.1","asn":"AS13335 Cloudflare","country":"US"}"#.into(),
                        ))
                    } else {
                        assert_eq!(url, "https://api.ipquery.io/1.1.1.1");
                        Ok((status, r#"{"ip":"1.1.1.1","risk":{"risk_score":0,"is_tor":false,"is_vpn":false,"is_proxy":false}}"#.into()))
                    }
                },
            )
        };
        let first = request(1000, &mut cache, 429);
        assert_eq!(first.reputation.ipquery_status, IntelLookupStatus::Limited);
        assert_eq!(first.reputation.ipquery_score, None);
        assert_eq!(request(1050, &mut cache, 200), first);
        let recovered = request(1120, &mut cache, 200);
        assert_eq!(recovered.reputation.ipquery_score, Some(0));
        assert!(recovered.proxy_flags_reported);
        assert_eq!(recovered.network_abuse_rate_bps(), None);
        cache.put("1.1.1.1", first, 1000);
        assert_eq!(cache.get("1.1.1.1", 1121), Some(recovered));
    }

    #[test]
    fn cache_ttl_and_four_tier_fallback_respect_fail_closed_route() {
        let mut cache = IpIntelCache::new(1800, 2);

        // 1. Fail-closed ProbeRoute::Skip makes ZERO HTTP requests
        let mut calls = 0usize;
        let skipped = fetch_ip_purity_with_fetcher(
            &ProbeRoute::Skip("uncovered".into()),
            Some("68.105.28.44"),
            Some("US"),
            1000,
            &mut cache,
            |_| {
                calls += 1;
                Ok((200, "{}".into()))
            },
        );
        assert_eq!(calls, 0);
        assert_eq!(skipped.source_tag, "offline_fail_closed");

        // 1b. Tier 3 (`1.1.1.1/cdn-cgi/trace`) split-route IP mismatch MUST be rejected, and Tier 4
        //     `offline_fallback` MUST NOT poison the 30-minute cache!
        let mut split_cache = IpIntelCache::new(1800, 4);
        let fallback_rep = fetch_ip_purity_with_fetcher(
            &ProbeRoute::Proxy("http://127.0.0.1:7890".into()),
            Some("68.105.28.44"),
            Some("US"),
            1000,
            &mut split_cache,
            |url| {
                if url.contains("1.1.1.1/cdn-cgi/trace") {
                    Ok((200, "ip=114.114.114.114\nloc=CN\n".into()))
                } else {
                    Ok((429, "rate limited".into()))
                }
            },
        );
        assert_eq!(fallback_rep.source_tag, "offline_fallback");
        assert_eq!(fallback_rep.ip.as_deref(), Some("68.105.28.44"));
        assert_eq!(fallback_rep.country.as_deref(), Some("US"));
        assert!(split_cache.get("68.105.28.44", 1001).is_none());

        // A split DNS path remains observable, but this test cannot attribute it to the app.
        let sys_proxy_dns = evaluate_dns_coherence_with_posture(
            vec!["CN".into()],
            Some("US"),
            false,
            cg_protocol::AccessLevel::SystemProxy,
            true,
            1000,
        );
        assert!(!sys_proxy_dns.coherent);
        assert_eq!(
            sys_proxy_dns.comparison(Some("US")),
            cg_protocol::ProbeComparison::Mismatch
        );
        assert!(!sys_proxy_dns.domestic_resolver_detected);

        // Without Electron hygiene in SystemProxy or in Tun mode without Fake-IP, CN resolver IS flagged!
        let tun_leak_dns = evaluate_dns_coherence_with_posture(
            vec!["CN".into()],
            Some("US"),
            false,
            cg_protocol::AccessLevel::Tun,
            true,
            1000,
        );
        assert!(!tun_leak_dns.coherent);
        assert!(tun_leak_dns.domestic_resolver_detected);

        // 2. Tier 1 returns 429 -> falls back to Tier 2 (ipinfo.io) and caches for 30 min
        let route = ProbeRoute::Proxy("http://127.0.0.1:7890".into());
        let mut seen_urls = Vec::new();
        let rep = fetch_ip_purity_with_fetcher(
            &route,
            Some("68.105.28.44"),
            Some("US"),
            1000,
            &mut cache,
            |url| {
                seen_urls.push(url.to_string());
                if url.contains("api.ipapi.is") {
                    Ok((429, "rate limited".into()))
                } else if url.contains("ipinfo.io") {
                    Ok((
                        200,
                        r#"{"ip":"68.105.28.44","country":"US","city":"Phoenix","loc":"33.4484,-112.0740","org":"AS7922 Comcast Cable"}"#.into(),
                    ))
                } else if url == "https://api.ipquery.io/68.105.28.44" {
                    Ok((200, r#"{"ip":"68.105.28.44","risk":{"risk_score":0,"is_vpn":false,"is_tor":false,"is_proxy":false}}"#.into()))
                } else {
                    Err(PlatformError::Network("unexpected".into()))
                }
            },
        );
        assert_eq!(seen_urls.len(), 3);
        assert_eq!(rep.source_tag, "ipinfo.io");
        assert_eq!(rep.classification, AsnClassification::IspResidential);

        // 3. Within 30m TTL (at t=2799) -> cache hit, 0 HTTP calls!
        let mut hit_calls = 0usize;
        let cached = fetch_ip_purity_with_fetcher(
            &route,
            Some(" 68.105.28.44 "),
            Some("US"),
            2799,
            &mut cache,
            |_| {
                hit_calls += 1;
                Err(PlatformError::Network("should not be called".into()))
            },
        );
        assert_eq!(hit_calls, 0);
        assert_eq!(cached.source_tag, "ipinfo.io");
        assert_eq!(cached.asn, Some(7922));

        // 4. After 30m TTL (at t=2800) -> expires; if all HTTP tiers fail -> Tier 3/4 fallback!
        let mut exp_calls = 0usize;
        let expired = fetch_ip_purity_with_fetcher(
            &route,
            Some("68.105.28.44"),
            Some("US"),
            2800,
            &mut cache,
            |url| {
                exp_calls += 1;
                if url.contains("cdn-cgi/trace") {
                    Ok((200, "ip=68.105.28.44\nloc=US\nwarp=off\n".into()))
                } else {
                    Ok((429, "rate limited".into()))
                }
            },
        );
        assert_eq!(exp_calls, 4);
        assert_eq!(expired.source_tag, "cdn-cgi/trace");

        // 5. LRU eviction respects max_entries = 2
        cache.put("1.1.1.1", expired.clone(), 2801);
        cache.put("8.8.8.8", expired.clone(), 2802);
        assert_eq!(cache.len(), 2);
        assert!(cache.get("68.105.28.44", 2803).is_none());
        assert!(cache.get("8.8.8.8", 2803).is_some());
    }

    #[test]
    fn dual_stack_ipv6_split_and_dns_coherence_evaluation() {
        assert!(detect_dual_stack_ipv6_split(Some("US"), Some("CN")));
        assert!(!detect_dual_stack_ipv6_split(Some("US"), Some("US")));
        assert!(!detect_dual_stack_ipv6_split(Some("US"), None));

        assert_eq!(
            parse_edns_resolver_country(
                r#"{"dns":{"ip":"1.1.1.1","geo":"United States - Cloudflare"}}"#
            )
            .as_deref(),
            Some("US")
        );
        assert_eq!(
            parse_edns_resolver_country(
                r#"{"dns":{"ip":"114.114.114.114","geo":"China - ChinaNet"}}"#
            )
            .as_deref(),
            Some("CN")
        );

        let leak = evaluate_dns_coherence(vec!["CN".into()], Some("US"), false, 5000);
        assert!(leak.domestic_resolver_detected);
        assert!(!leak.coherent);

        let fake_ip = evaluate_dns_coherence(vec!["CN".into()], Some("US"), true, 5001);
        assert!(!fake_ip.domestic_resolver_detected);
        assert!(!fake_ip.coherent);
        assert!(fake_ip.fake_ip_active);

        let ok = evaluate_dns_coherence(vec!["US".into()], Some("US"), false, 5002);
        assert!(!ok.domestic_resolver_detected);
        assert!(ok.coherent);

        for (countries, expected, fake) in [
            (vec!["US".into(), "DE".into()], Some("US"), false),
            (vec!["US".into(), "CN".into()], Some("US"), true),
            (vec![], Some("US"), true),
            (vec!["CN".into()], None, false),
        ] {
            let observed = evaluate_dns_coherence(countries, expected, fake, 5003);
            assert!(!observed.coherent);
            assert!(!observed.domestic_resolver_detected);
        }
        let split = evaluate_dns_coherence_with_posture(
            vec!["CN".into()],
            Some("US"),
            false,
            cg_protocol::AccessLevel::SystemProxy,
            true,
            5003,
        );
        assert_eq!(
            split.comparison(Some("US")),
            cg_protocol::ProbeComparison::Mismatch
        );
        assert!(!split.domestic_resolver_detected);
        let unavailable = evaluate_dns_coherence(Vec::new(), Some("US"), false, 5003);
        assert!(!unavailable.coherent);
        assert!(!unavailable.domestic_resolver_detected);
    }
}
