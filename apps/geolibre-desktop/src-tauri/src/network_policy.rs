//! The network egress policy, mirrored into the desktop process.
//!
//! The webview enforces the deployment's `network` section on its own
//! requests (`fetch`, XHR, WebSocket, MapLibre, a runtime CSP), but the Rust
//! side opens sockets of its own: the guarded HTTP commands, the PostGIS tile
//! pool, TCP GNSS receivers, the Martin and uv downloads, the updater, AWS
//! STS/SSO and the signed S3 protocol. Without a copy of the policy here, a
//! strict-offline desktop could still reach the network through any of them.
//!
//! The policy is process-wide state: seeded from the machine-wide
//! `deployment.json` before the webview exists, then replaced by the webview
//! (`set_network_policy`) whenever the resolved policy changes. The operator's
//! `GEOLIBRE_NETWORK_MODE` can only tighten what either source asks for.
//!
//! Residual: the institutional check on resolved addresses runs when a URL is
//! validated, not on every connect, so a name that changes its answer between
//! the two (DNS rebinding) is not re-judged here; the webview's own check and
//! the sidecar's resolver check still apply to the requests they issue.

use serde_json::Value;
use std::net::IpAddr;
use std::sync::RwLock;

/// Environment variable an operator sets to tighten the mode (shared with the
/// sidecar, which receives the same value).
pub(crate) const NETWORK_MODE_ENV: &str = "GEOLIBRE_NETWORK_MODE";

/// Error surfaced when a request would leave the policy's reach.
pub(crate) const BLOCKED_MESSAGE: &str = "Blocked by the network policy";

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Default)]
pub(crate) enum NetworkMode {
    #[default]
    Online,
    Institutional,
    StrictOffline,
}

impl NetworkMode {
    pub(crate) fn parse(value: Option<&str>) -> Self {
        match value.map(str::trim) {
            Some("strict-offline") => Self::StrictOffline,
            Some("institutional") => Self::Institutional,
            _ => Self::Online,
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Online => "online",
            Self::Institutional => "institutional",
            Self::StrictOffline => "strict-offline",
        }
    }
}

/// The stricter of the requested mode and the operator's environment: the
/// environment may tighten a deployment, never loosen it.
pub(crate) fn effective_mode(requested: Option<&str>, env_value: Option<&str>) -> NetworkMode {
    let requested = NetworkMode::parse(requested);
    match env_value.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => requested.max(NetworkMode::parse(Some(value))),
        None => requested,
    }
}

#[derive(Clone, Debug, Default)]
struct Policy {
    mode: NetworkMode,
    /// Normalised origins (`scheme://host[:port]`, lower-case, default port dropped).
    allowed_origins: Vec<String>,
    /// Bare hosts of the allowed origins, for TCP targets that have no scheme.
    allowed_hosts: Vec<(String, Option<u16>)>,
}

static POLICY: RwLock<Policy> = RwLock::new(Policy {
    mode: NetworkMode::Online,
    allowed_origins: Vec::new(),
    allowed_hosts: Vec::new(),
});

fn read_policy() -> Policy {
    POLICY
        .read()
        .map(|guard| guard.clone())
        .unwrap_or_else(|poisoned| poisoned.into_inner().clone())
}

fn normalise_origin(origin: &str) -> Option<(String, String, Option<u16>)> {
    let parsed = reqwest::Url::parse(origin.trim()).ok()?;
    if !matches!(parsed.scheme(), "http" | "https" | "ws" | "wss") {
        return None;
    }
    let host = parsed.host_str()?.trim_end_matches('.').to_ascii_lowercase();
    Some((
        parsed.origin().ascii_serialization().to_ascii_lowercase(),
        host,
        parsed.port(),
    ))
}

/// Replace the policy. Called by the webview on every change and by the seed
/// from the machine-wide deployment file.
pub(crate) fn set_policy(mode: NetworkMode, allowed_origins: &[String]) {
    let mode = mode.max(effective_mode(None, std::env::var(NETWORK_MODE_ENV).ok().as_deref()));
    let mut origins = Vec::new();
    let mut hosts = Vec::new();
    for origin in allowed_origins {
        if let Some((normalised, host, port)) = normalise_origin(origin) {
            origins.push(normalised);
            hosts.push((host, port));
        }
    }
    let next = Policy {
        mode,
        allowed_origins: origins,
        allowed_hosts: hosts,
    };
    match POLICY.write() {
        Ok(mut guard) => *guard = next,
        Err(poisoned) => *poisoned.into_inner() = next,
    }
}

pub(crate) fn current_mode() -> NetworkMode {
    read_policy().mode
}

/// Seed the policy from the machine-wide deployment file so native commands
/// issued before the webview has resolved its policy are already covered.
pub(crate) fn seed_from_machine_policy(policy_text: Option<&str>) {
    let Some(text) = policy_text else {
        set_policy(NetworkMode::Online, &[]);
        return;
    };
    let Ok(policy) = serde_json::from_str::<Value>(text) else {
        set_policy(NetworkMode::Online, &[]);
        return;
    };
    let network = policy.get("network");
    let mode = NetworkMode::parse(network.and_then(|n| n.get("mode")).and_then(Value::as_str));
    let origins: Vec<String> = network
        .and_then(|n| n.get("allowedOrigins"))
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    set_policy(mode, &origins);
}

fn is_loopback_host(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    host == "localhost"
        || host.ends_with(".localhost")
        || host == "::1"
        || host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// Addresses institutional mode treats as the local network: private
/// (RFC 1918), carrier-grade NAT, link-local and IPv6 unique-local ranges.
/// Loopback is not among them (the sidecar and local servers live there).
pub(crate) fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_private()
                || v4.is_link_local()
                || (o[0] == 100 && (64..128).contains(&o[1]))
                || v4.is_unspecified()
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_private_ip(IpAddr::V4(mapped));
            }
            let first = v6.segments()[0];
            (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80 || v6.is_unspecified()
        }
    }
}

/// Names institutional mode treats as the local network: single labels and
/// the usual intranet suffixes.
fn is_local_name(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if !host.contains('.') {
        return true;
    }
    const SUFFIXES: [&str; 9] = [
        ".local",
        ".localdomain",
        ".internal",
        ".intranet",
        ".lan",
        ".home",
        ".home.arpa",
        ".corp",
        ".private",
    ];
    SUFFIXES.iter().any(|suffix| host.ends_with(suffix))
}

fn host_is_allowed(policy: &Policy, host: &str, port: Option<u16>) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    policy
        .allowed_hosts
        .iter()
        .any(|(allowed, allowed_port)| {
            *allowed == host && (allowed_port.is_none() || port.is_none() || *allowed_port == port)
        })
}

fn blocked(mode: NetworkMode, what: &str) -> String {
    format!("{BLOCKED_MESSAGE}: {what} is not reachable in {} mode", mode.as_str())
}

/// Judge a URL a native command is about to request. Same-process local
/// protocols never reach here; loopback is always allowed; an allowed origin
/// is allowed in every mode; otherwise strict offline refuses, institutional
/// refuses local-network names and addresses, online allows.
pub(crate) fn check_url(url: &reqwest::Url) -> Result<(), String> {
    let policy = read_policy();
    if policy.mode == NetworkMode::Online {
        return Ok(());
    }
    let Some(host) = url.host_str() else {
        return Ok(());
    };
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if is_loopback_host(bare) {
        return Ok(());
    }
    let origin = url.origin().ascii_serialization().to_ascii_lowercase();
    if policy.allowed_origins.iter().any(|allowed| *allowed == origin) {
        return Ok(());
    }
    match policy.mode {
        NetworkMode::StrictOffline => Err(blocked(policy.mode, &origin)),
        NetworkMode::Institutional => {
            let local = match bare.parse::<IpAddr>() {
                Ok(ip) => is_private_ip(ip),
                Err(_) => is_local_name(bare),
            };
            if local {
                Err(blocked(policy.mode, &origin))
            } else {
                Ok(())
            }
        }
        NetworkMode::Online => Ok(()),
    }
}

pub(crate) fn check_url_str(url: &str) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url).map_err(|error| format!("Invalid URL: {error}"))?;
    check_url(&parsed)
}

/// Judge a bare TCP target (a database server, an NMEA receiver). `port` 0
/// means unknown. Matched against the allowed origins' hosts, since a TCP
/// target has no scheme.
pub(crate) fn check_host(host: &str, port: u16) -> Result<(), String> {
    let policy = read_policy();
    if policy.mode == NetworkMode::Online {
        return Ok(());
    }
    let bare = host.trim().trim_start_matches('[').trim_end_matches(']');
    if is_loopback_host(bare) {
        return Ok(());
    }
    let port = (port != 0).then_some(port);
    if host_is_allowed(&policy, bare, port) {
        return Ok(());
    }
    let label = match port {
        Some(port) => format!("{bare}:{port}"),
        None => bare.to_string(),
    };
    match policy.mode {
        NetworkMode::StrictOffline => Err(blocked(policy.mode, &label)),
        NetworkMode::Institutional => {
            let local = match bare.parse::<IpAddr>() {
                Ok(ip) => is_private_ip(ip),
                Err(_) => is_local_name(bare),
            };
            if local {
                Err(blocked(policy.mode, &label))
            } else {
                Ok(())
            }
        }
        NetworkMode::Online => Ok(()),
    }
}

/// Judge an address a host name resolved to. Only institutional mode cares:
/// a public-looking name that resolves into the local network is refused
/// unless the host itself is allowed.
pub(crate) fn check_resolved(host: &str, ip: IpAddr) -> Result<(), String> {
    let policy = read_policy();
    if policy.mode != NetworkMode::Institutional || ip.is_loopback() || !is_private_ip(ip) {
        return Ok(());
    }
    if host_is_allowed(&policy, host, None) {
        return Ok(());
    }
    Err(blocked(policy.mode, &format!("{host} ({ip})")))
}

/// Refuse a feature that only ever talks to a public service (the updater,
/// AWS STS/SSO) in strict offline mode; institutional mode allows it.
pub(crate) fn check_public_service(what: &str) -> Result<(), String> {
    let mode = current_mode();
    if mode == NetworkMode::StrictOffline {
        Err(blocked(mode, what))
    } else {
        Ok(())
    }
}

/// The webview's resolved policy: called at start-up and on every change.
#[tauri::command]
pub(crate) fn set_network_policy(mode: String, allowed_origins: Option<Vec<String>>) {
    set_policy(
        NetworkMode::parse(Some(&mode)),
        &allowed_origins.unwrap_or_default(),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::ENV_LOCK;

    fn url(value: &str) -> reqwest::Url {
        reqwest::Url::parse(value).unwrap()
    }

    #[test]
    fn environment_only_tightens_the_mode() {
        assert_eq!(effective_mode(None, None), NetworkMode::Online);
        assert_eq!(
            effective_mode(Some("strict-offline"), Some("online")),
            NetworkMode::StrictOffline
        );
        assert_eq!(
            effective_mode(Some("online"), Some("institutional")),
            NetworkMode::Institutional
        );
        assert_eq!(
            effective_mode(Some("institutional"), Some("strict-offline")),
            NetworkMode::StrictOffline
        );
        assert_eq!(effective_mode(Some("nonsense"), Some("  ")), NetworkMode::Online);
    }

    #[test]
    fn strict_offline_refuses_everything_but_loopback_and_allowed_origins() {
        let _guard = ENV_LOCK.lock().unwrap();
        std::env::remove_var(NETWORK_MODE_ENV);
        set_policy(
            NetworkMode::StrictOffline,
            &["https://tiles.example.com".to_string(), "http://minio.lan:9000".to_string()],
        );
        assert!(check_url(&url("http://127.0.0.1:8765/health")).is_ok());
        assert!(check_url(&url("http://localhost:3000/tile.png")).is_ok());
        assert!(check_url(&url("http://mbtiles.localhost/x")).is_ok());
        assert!(check_url(&url("https://TILES.example.com/z/x/y.png")).is_ok());
        assert!(check_url(&url("https://tiles.example.com:8443/")).is_err());
        assert!(check_url(&url("http://minio.lan:9000/bucket/key")).is_ok());
        assert!(check_url(&url("https://api.openai.com/v1")).is_err());
        assert!(check_url(&url("https://github.com/maplibre/martin/releases")).is_err());
        assert!(check_host("db.example.com", 5432).is_err());
        assert!(check_host("minio.lan", 9000).is_ok());
        assert!(check_host("minio.lan", 9001).is_err());
        assert!(check_host("tiles.example.com", 5432).is_ok());
        assert!(check_host("127.0.0.1", 5432).is_ok());
        assert!(check_host("[::1]", 2947).is_ok());
        assert!(check_public_service("The desktop updater").is_err());
        set_policy(NetworkMode::Online, &[]);
    }

    #[test]
    fn institutional_refuses_the_local_network_unless_allowed() {
        let _guard = ENV_LOCK.lock().unwrap();
        std::env::remove_var(NETWORK_MODE_ENV);
        set_policy(
            NetworkMode::Institutional,
            &["http://gis.corp:8080".to_string()],
        );
        assert!(check_url(&url("https://tiles.openstreetmap.org/1/1/1.png")).is_ok());
        assert!(check_url(&url("http://10.0.0.5/tiles")).is_err());
        assert!(check_url(&url("http://192.168.1.20:8080/")).is_err());
        assert!(check_url(&url("http://100.64.1.1/")).is_err());
        assert!(check_url(&url("http://[fd00::1]/")).is_err());
        assert!(check_url(&url("http://fileserver/share")).is_err());
        assert!(check_url(&url("http://nas.local/")).is_err());
        assert!(check_url(&url("http://gis.corp:8080/wfs")).is_ok());
        assert!(check_url(&url("http://gis.corp/wfs")).is_err());
        assert!(check_url(&url("http://127.0.0.1:8765/")).is_ok());
        assert!(check_host("10.1.2.3", 5432).is_err());
        assert!(check_host("db.example.com", 5432).is_ok());
        assert!(check_resolved("public.example.com", "10.0.0.9".parse().unwrap()).is_err());
        assert!(check_resolved("public.example.com", "93.184.216.34".parse().unwrap()).is_ok());
        assert!(check_resolved("gis.corp", "10.0.0.9".parse().unwrap()).is_ok());
        assert!(check_public_service("The desktop updater").is_ok());
        set_policy(NetworkMode::Online, &[]);
    }

    #[test]
    fn online_allows_everything_and_the_environment_tightens_the_webview() {
        let _guard = ENV_LOCK.lock().unwrap();
        std::env::remove_var(NETWORK_MODE_ENV);
        set_policy(NetworkMode::Online, &[]);
        assert!(check_url(&url("http://10.0.0.5/")).is_ok());
        assert!(check_host("db.example.com", 5432).is_ok());
        std::env::set_var(NETWORK_MODE_ENV, "strict-offline");
        set_network_policy("online".to_string(), None);
        assert_eq!(current_mode(), NetworkMode::StrictOffline);
        assert!(check_url(&url("https://example.com/")).is_err());
        std::env::remove_var(NETWORK_MODE_ENV);
        set_policy(NetworkMode::Online, &[]);
    }

    #[test]
    fn seed_reads_the_machine_policy_network_section() {
        let _guard = ENV_LOCK.lock().unwrap();
        std::env::remove_var(NETWORK_MODE_ENV);
        seed_from_machine_policy(Some(
            r#"{"version":1,"network":{"mode":"strict-offline","allowedOrigins":["https://tiles.example.com"]}}"#,
        ));
        assert_eq!(current_mode(), NetworkMode::StrictOffline);
        assert!(check_url(&url("https://tiles.example.com/a")).is_ok());
        assert!(check_url(&url("https://other.example.com/a")).is_err());
        seed_from_machine_policy(Some("not json"));
        assert_eq!(current_mode(), NetworkMode::Online);
        seed_from_machine_policy(None);
        assert_eq!(current_mode(), NetworkMode::Online);
    }
}
