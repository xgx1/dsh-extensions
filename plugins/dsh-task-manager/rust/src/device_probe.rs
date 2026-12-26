//! device_probe.rs — read-only device/headset reachability probes for waitOn alerts.
//!
//! Only TCP connect (2s timeout) is performed here: no adb side effects, no writes to the
//! device. External jobs can push authoritative state through POST /device-status which
//! takes precedence over the probe.

use crate::models::DeviceWait;
use serde::{Deserialize, Serialize};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceObservation {
    pub device_id: String,
    pub online: bool,
    /// When the current offline streak started (epoch ms) or last online check.
    pub since: i64,
    pub checked_at: i64,
    /// "probe" | "push" | "unknown"
    pub source: String,
}

/// Resolve the TCP endpoint a waitOn device should be probed at.
/// - tcp: target is host:port
/// - adb: target is host[:port] (default 5555, the adb TCP port)
/// - none: no probe (external push only)
pub fn endpoint_for(wait: &DeviceWait) -> Option<String> {
    let target = wait.probe_target.trim();
    if target.is_empty() {
        return None;
    }
    match wait.probe_kind.as_str() {
        "tcp" => Some(target.to_string()),
        "adb" => {
            if target.contains(':') {
                Some(target.to_string())
            } else {
                Some(format!("{target}:5555"))
            }
        }
        _ => None,
    }
}

/// Connect-timeout TCP probe: true iff a TCP connection is established within timeout.
pub fn tcp_probe(target: &str, timeout: Duration) -> bool {
    let Ok(addrs) = target.to_socket_addrs() else {
        return false;
    };
    for addr in addrs {
        if TcpStream::connect_timeout(&addr, timeout).is_ok() {
            return true;
        }
    }
    false
}

/// Probe one waitOn spec. None = no probe configured (unknown).
pub fn probe_wait(wait: &DeviceWait, timeout: Duration) -> Option<bool> {
    endpoint_for(wait).map(|ep| tcp_probe(&ep, timeout))
}

/// Pure state machine for turning repeated failures into an offline observation:
/// two consecutive failed probes are required before a device counts as offline;
/// a single success clears the streak immediately.
pub fn fold_probe_result(
    device_id: &str,
    previous: Option<&DeviceObservation>,
    probe_ok: Option<bool>,
    now: i64,
    misses_before: u32,
) -> (DeviceObservation, u32) {
    match probe_ok {
        Some(true) => (
            DeviceObservation {
                device_id: device_id.to_string(),
                online: true,
                since: now,
                checked_at: now,
                source: "probe".into(),
            },
            0,
        ),
        Some(false) => {
            let misses = misses_before + 1;
            // The offline streak starts at the FIRST miss (an "unknown" observation).
            let carry = previous
                .filter(|p| !p.online || p.source == "unknown")
                .map(|p| p.since);
            let since = carry.unwrap_or(now);
            (
                DeviceObservation {
                    device_id: device_id.to_string(),
                    online: misses < 2,
                    since,
                    checked_at: now,
                    source: if misses < 2 { "unknown" } else { "probe" }.into(),
                },
                misses,
            )
        }
        None => (
            DeviceObservation {
                device_id: device_id.to_string(),
                online: true,
                since: now,
                checked_at: now,
                source: "unknown".into(),
            },
            0,
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_resolution_covers_tcp_adb_and_none() {
        let mk = |kind: &str, target: &str| DeviceWait {
            device_id: "d".into(),
            label: "L".into(),
            probe_kind: kind.into(),
            probe_target: target.into(),
            since: None,
            grace_minutes: None,
            hint: None,
            urgent: false,
        };
        assert_eq!(
            endpoint_for(&mk("tcp", "192.168.1.5:5555")).as_deref(),
            Some("192.168.1.5:5555")
        );
        assert_eq!(
            endpoint_for(&mk("adb", "192.168.1.5")).as_deref(),
            Some("192.168.1.5:5555")
        );
        assert_eq!(
            endpoint_for(&mk("adb", "192.168.1.5:5555")).as_deref(),
            Some("192.168.1.5:5555")
        );
        assert_eq!(endpoint_for(&mk("none", "x")), None);
        assert_eq!(endpoint_for(&mk("tcp", "")), None);
    }

    #[test]
    fn unknown_requires_two_misses_before_offline() {
        let now = 1_000;
        let (o1, m1) = fold_probe_result("d", None, Some(false), now, 0);
        assert!(o1.online, "first miss is still unknown/online");
        assert_eq!(m1, 1);
        let (o2, m2) = fold_probe_result("d", Some(&o1), Some(false), now + 1000, m1);
        assert!(!o2.online);
        assert_eq!(m2, 2);
        // The offline streak start (since) is preserved between misses.
        assert_eq!(o2.since, o1.since);
        // Any success clears it immediately.
        let (o3, m3) = fold_probe_result("d", Some(&o2), Some(true), now + 2000, m2);
        assert!(o3.online);
        assert_eq!(m3, 0);
    }

    #[test]
    fn tcp_probe_reports_closed_port_as_false_without_panicking() {
        // Port 1 on loopback is closed and connect fails fast; must not panic.
        let ok = tcp_probe("127.0.0.1:1", Duration::from_millis(200));
        assert!(!ok);
        // Malformed target resolves to no address, also false.
        assert!(!tcp_probe("not a host:port", Duration::from_millis(50)));
    }
}
