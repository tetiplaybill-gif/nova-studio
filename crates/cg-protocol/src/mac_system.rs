//! Wire contract for the NOVA Guard system component on macOS.
//!
//! The component is a small root LaunchDaemon installed once with the administrator
//! password (no Apple Developer signing is involved). It only performs the operations
//! that need root: loading NOVA's own `pf` anchor and setting the system time zone.
//! Requests are single JSON lines over a Unix socket; the daemon accepts them only from
//! the user who installed it.
use serde::{Deserialize, Serialize};
use std::{
    io::{self, BufRead, BufReader, Write},
    os::unix::net::UnixStream,
    path::Path,
    time::Duration,
};

pub const LABEL: &str = "cc.cdkai.nova.guard.system";
pub const SOCKET: &str = "/var/run/cc.cdkai.nova.guard.system.sock";
pub const BINARY: &str = "/Library/PrivilegedHelperTools/cc.cdkai.nova.guard.system";
pub const PLIST: &str = "/Library/LaunchDaemons/cc.cdkai.nova.guard.system.plist";
pub const STATE_DIR: &str = "/Library/Application Support/NOVA Guard System";
/// `pf` sub-anchor evaluated by the stock `anchor "com.apple/*"` line of /etc/pf.conf.
pub const ANCHOR: &str = "com.apple/250.NovaGuard";
/// Bump when the request set or the rule semantics change, so the console offers an update.
pub const PROTOCOL: u32 = 1;

/// Which NOVA rules should be active. All-false means "no NOVA rules".
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FilterPlan {
    /// Block outbound QUIC (UDP 443) to the internet.
    pub quic: bool,
    /// Block plain DNS and DNS-over-TLS (53 / 853) to non-local resolvers.
    pub dns: bool,
    /// Block outbound IPv6 to the internet.
    pub ipv6: bool,
    /// Kill switch: block every outbound connection that is not local.
    pub cut: bool,
    /// Re-apply the kill switch at boot until NOVA clears it (fail-closed).
    pub boot_cut: bool,
}

impl FilterPlan {
    pub fn is_empty(&self) -> bool {
        !(self.quic || self.dns || self.ipv6 || self.cut)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum SystemRequest {
    Status,
    Filter {
        plan: FilterPlan,
    },
    /// IANA zone, e.g. `America/Los_Angeles`. `auto_location` restores or turns off
    /// "Set time zone automatically", which would otherwise override the change.
    Timezone {
        name: String,
        auto_location: bool,
    },
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SystemResponse {
    pub ok: bool,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub protocol: u32,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub applied: FilterPlan,
    #[serde(default)]
    pub pf_enabled: bool,
    #[serde(default)]
    pub timezone: String,
    #[serde(default)]
    pub auto_timezone: Option<bool>,
}

/// `NOVA_SYSTEM_COMPONENT=off` keeps test hosts and timing probes away from the real,
/// machine-wide component.
pub fn installed() -> bool {
    if std::env::var_os("NOVA_SYSTEM_COMPONENT").is_some_and(|v| v == "off") {
        return false;
    }
    Path::new(PLIST).is_file() && Path::new(BINARY).is_file()
}

pub fn call(req: &SystemRequest) -> io::Result<SystemResponse> {
    let mut s = UnixStream::connect(SOCKET)?;
    s.set_read_timeout(Some(Duration::from_secs(20)))?;
    s.set_write_timeout(Some(Duration::from_secs(5)))?;
    let mut line = serde_json::to_string(req).map_err(io::Error::other)?;
    line.push('\n');
    s.write_all(line.as_bytes())?;
    let mut out = String::new();
    if BufReader::new(io::Read::take(s, 64 * 1024)).read_line(&mut out)? == 0 {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "系统组件未返回结果",
        ));
    }
    let resp: SystemResponse = serde_json::from_str(&out).map_err(io::Error::other)?;
    if resp.ok {
        Ok(resp)
    } else {
        Err(io::Error::other(resp.message))
    }
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// Shell script run once with administrator rights to install or update the component.
/// `helper` is the bundle's `Contents/Helpers/nova-guard-macos`; it is *copied* to a
/// root-owned location so a user-writable bundle can never change what runs as root.
pub fn install_script(helper: &str, owner_uid: u32, version: &str) -> String {
    let plist = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>{LABEL}</string>
<key>ProgramArguments</key><array><string>{BINARY}</string><string>--system</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ProcessType</key><string>Interactive</string>
</dict></plist>
"#
    );
    format!(
        r#"set -e
umask 022
/bin/launchctl bootout system/{LABEL} >/dev/null 2>&1 || true
/usr/bin/install -d -o root -g wheel -m 755 /Library/PrivilegedHelperTools
/usr/bin/install -o root -g wheel -m 755 {helper} {bin}
/usr/bin/install -d -o root -g wheel -m 755 {state}
/bin/echo {owner_uid} > {state}/owner
/bin/echo {version} > {state}/version
/usr/sbin/chown root:wheel {state}/owner {state}/version
/bin/cat > {plist_path} <<'NOVA_PLIST'
{plist}NOVA_PLIST
/usr/sbin/chown root:wheel {plist_path}
/bin/chmod 644 {plist_path}
/bin/launchctl bootstrap system {plist_path}
"#,
        helper = sh_quote(helper),
        bin = sh_quote(BINARY),
        state = sh_quote(STATE_DIR),
        plist_path = sh_quote(PLIST),
    )
}

/// Removes the component. The daemon clears NOVA's rules when it receives SIGTERM;
/// the anchor flush below covers a daemon that was not running.
pub fn uninstall_script() -> String {
    format!(
        r#"/bin/launchctl bootout system/{LABEL} >/dev/null 2>&1 || true
/sbin/pfctl -a {anchor} -F all >/dev/null 2>&1 || true
/bin/rm -f {plist} {bin} {sock}
/bin/rm -rf {state}
"#,
        anchor = sh_quote(ANCHOR),
        plist = sh_quote(PLIST),
        bin = sh_quote(BINARY),
        sock = sh_quote(SOCKET),
        state = sh_quote(STATE_DIR),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn requests_are_tagged_json_lines() {
        let r = SystemRequest::Timezone {
            name: "America/Los_Angeles".into(),
            auto_location: false,
        };
        let j = serde_json::to_string(&r).unwrap();
        assert_eq!(
            j,
            r#"{"op":"timezone","name":"America/Los_Angeles","auto_location":false}"#
        );
        let f = serde_json::to_string(&SystemRequest::Filter {
            plan: FilterPlan {
                cut: true,
                ..Default::default()
            },
        })
        .unwrap();
        assert!(f.starts_with(r#"{"op":"filter","plan":{"#));
        assert!(FilterPlan::default().is_empty());
        assert!(
            !FilterPlan {
                boot_cut: true,
                ipv6: true,
                ..Default::default()
            }
            .is_empty()
        );
    }
    #[test]
    fn install_script_quotes_bundle_path_and_copies_to_root_location() {
        let s = install_script(
            "/Users/a b/App's/NOVA Guard.app/Contents/Helpers/nova-guard-macos",
            501,
            "5.0.0",
        );
        assert!(
            s.contains(r"'/Users/a b/App'\''s/NOVA Guard.app/Contents/Helpers/nova-guard-macos'")
        );
        assert!(s.contains("/Library/PrivilegedHelperTools/cc.cdkai.nova.guard.system"));
        assert!(s.contains("<string>--system</string>"));
        assert!(s.contains("/bin/echo 501 >"));
    }
}
