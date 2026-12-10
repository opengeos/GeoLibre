//! Shared HTTP client builders and RFC 3986 percent-encoding helpers.
//!
//! Consolidates repeated `reqwest::blocking::Client::builder()` configurations
//! and hand-rolled percent-encoders/decoders onto the `percent-encoding` crate.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};

use crate::app_error::AppError;

pub(crate) const DEFAULT_USER_AGENT: &str = "GeoLibre Desktop";

/// Path to a PEM bundle of extra CA certificate(s) to trust for server
/// verification, on top of the OS trust store (issue #1220).
pub(crate) const HTTP_CA_CERT_ENV: &str = "GEOLIBRE_HTTP_CA_CERT";
/// Path to the client certificate to present for mutual TLS. A `.pem` file
/// (certificate chain plus an unencrypted PKCS#8 private key) or a PKCS#12
/// bundle (`.p12`/`.pfx`, optionally passphrase-protected).
pub(crate) const HTTP_CLIENT_CERT_ENV: &str = "GEOLIBRE_HTTP_CLIENT_CERT";
/// Passphrase for a PKCS#12 client certificate. Its presence also forces the
/// PKCS#12 code path for a client cert that lacks a recognised extension.
pub(crate) const HTTP_CLIENT_CERT_PASSWORD_ENV: &str = "GEOLIBRE_HTTP_CLIENT_CERT_PASSWORD";

/// RFC 3986 unreserved characters (`A-Z`, `a-z`, `0-9`, `-`, `.`, `_`, `~`) left
/// unescaped; every other byte is uppercase percent-encoded (`%XX`).
const RFC3986_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

/// Percent-encode `value` per RFC 3986 (used by AWS SigV4 and OAuth queries).
pub(crate) fn percent_encode_rfc3986(value: &str) -> String {
    utf8_percent_encode(value, RFC3986_ENCODE_SET).to_string()
}

/// Percent-decode `value` (lossy UTF-8, preserving invalid `%` sequences verbatim).
pub(crate) fn percent_decode_lossy(value: &str) -> String {
    percent_decode_str(value).decode_utf8_lossy().into_owned()
}

/// Decode `application/x-www-form-urlencoded` query values (`+` -> space, then
/// percent-decode lossy UTF-8 without panicking on multibyte bytes after `%`).
pub(crate) fn form_url_decode_lossy(value: &str) -> String {
    let plus_as_space = value.replace('+', " ");
    percent_decode_lossy(&plus_as_space)
}

/// A client certificate for mutual TLS, tagged by the backend it needs.
///
/// The rustls backend (our default) reads a PEM identity directly. PKCS#12
/// bundles, which is what Windows exports and what carries a passphrase, are
/// only parseable by the native-tls backend, so those requests switch backends
/// for that one client (issue #1220).
pub(crate) enum ClientIdentity {
    /// PEM identity (certificate chain plus an unencrypted PKCS#8 key), rustls.
    Pem(reqwest::Identity),
    /// PKCS#12 identity, native-tls. Not available on Android, which does not
    /// ship the native-tls backend (openssl-sys has no NDK cross build).
    #[cfg(not(target_os = "android"))]
    Pkcs12(reqwest::Identity),
}

/// Whether a client certificate should be read as PKCS#12 rather than PEM.
///
/// A `.p12`/`.pfx` extension or a supplied passphrase selects PKCS#12; anything
/// else is treated as PEM.
pub(crate) fn client_cert_is_pkcs12(path: &Path, has_password: bool) -> bool {
    if has_password {
        return true;
    }
    matches!(
        path.extension()
            .and_then(|extension| extension.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("p12") | Some("pfx")
    )
}

/// A passphrase without a certificate path is a misconfiguration: the passphrase
/// alone configures nothing, so it is surfaced as an error rather than silently
/// dropped (issue #1220).
#[cfg(test)]
pub(crate) fn client_cert_password_without_path(has_cert_path: bool, has_password: bool) -> bool {
    has_password && !has_cert_path
}

/// Load extra CA certificate(s) from a PEM bundle file, rejecting empty bundles.
pub(crate) fn extra_ca_certificates_from_path(
    path: &Path,
) -> Result<Vec<reqwest::Certificate>, String> {
    let pem = fs::read(path)
        .map_err(|error| format!("Could not read CA certificate {}: {error}", path.display()))?;
    let certs = reqwest::Certificate::from_pem_bundle(&pem)
        .map_err(|error| format!("Could not parse CA certificate {}: {error}", path.display()))?;
    if certs.is_empty() {
        return Err(format!(
            "Could not parse CA certificate {}: file contains no PEM certificates",
            path.display()
        ));
    }
    Ok(certs)
}

/// Load extra CA certificate(s) named by [`HTTP_CA_CERT_ENV`], if any. A
/// set-but-empty value (common from `CA_CERT=${SECRET:-}` env interpolation) is
/// treated as unset rather than read as the path `""`.
pub(crate) fn extra_ca_certificates() -> Result<Vec<reqwest::Certificate>, String> {
    let Some(path) = env::var_os(HTTP_CA_CERT_ENV).filter(|value| !value.is_empty()) else {
        return Ok(Vec::new());
    };
    extra_ca_certificates_from_path(Path::new(&path))
}

/// Load a mutual-TLS client identity from an optional path and optional passphrase.
pub(crate) fn load_client_identity_from(
    cert_path: Option<&Path>,
    password: Option<&str>,
) -> Result<Option<ClientIdentity>, String> {
    let Some(path) = cert_path else {
        if password.is_some() {
            return Err(format!(
                "{HTTP_CLIENT_CERT_PASSWORD_ENV} is set but {HTTP_CLIENT_CERT_ENV} is not; \
                 set the client certificate path or unset the passphrase"
            ));
        }
        return Ok(None);
    };
    let bytes = fs::read(path).map_err(|error| {
        format!(
            "Could not read client certificate {}: {error}",
            path.display()
        )
    })?;
    if client_cert_is_pkcs12(path, password.is_some()) {
        #[cfg(not(target_os = "android"))]
        {
            let identity = reqwest::Identity::from_pkcs12_der(&bytes, password.unwrap_or(""))
                .map_err(|error| {
                    format!(
                        "Could not load PKCS#12 client certificate {}: {error}",
                        path.display()
                    )
                })?;
            Ok(Some(ClientIdentity::Pkcs12(identity)))
        }
        // Android lacks the native-tls backend that parses PKCS#12, so surface a
        // clear error rather than silently misreading the bundle as PEM.
        #[cfg(target_os = "android")]
        {
            Err(format!(
                "PKCS#12 client certificates are not supported on this platform: {}",
                path.display()
            ))
        }
    } else {
        let identity = reqwest::Identity::from_pem(&bytes).map_err(|error| {
            format!(
                "Could not load PEM client certificate {}: {error}",
                path.display()
            )
        })?;
        Ok(Some(ClientIdentity::Pem(identity)))
    }
}

/// Load the mutual-TLS client identity named by [`HTTP_CLIENT_CERT_ENV`], if any.
pub(crate) fn client_identity() -> Result<Option<ClientIdentity>, String> {
    // Treat missing or empty as unset: env interpolation in Docker/K8s/.env
    // tooling (e.g. `PASSWORD=${SECRET:-}`) commonly yields "" rather than
    // leaving the variable unset, which must not force the PKCS#12 path or trip
    // the stray-passphrase error below. A non-UTF-8 value is surfaced as an error
    // rather than dropped, since the PKCS#12 loader takes a `&str` passphrase.
    let password = match env::var(HTTP_CLIENT_CERT_PASSWORD_ENV) {
        Ok(value) if value.is_empty() => None,
        Ok(value) => Some(value),
        Err(env::VarError::NotPresent) => None,
        Err(env::VarError::NotUnicode(_)) => {
            return Err(format!(
                "{HTTP_CLIENT_CERT_PASSWORD_ENV} is not valid UTF-8"
            ));
        }
    };
    // A set-but-empty cert path is likewise treated as unset, so it does not
    // bypass the stray-passphrase guard below or fail later on `fs::read("")`.
    let cert_path = env::var_os(HTTP_CLIENT_CERT_ENV)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    load_client_identity_from(cert_path.as_deref(), password.as_deref())
}

/// Apply enterprise custom CA certificates (`GEOLIBRE_HTTP_CA_CERT`) and
/// optional mutual-TLS client identity (`GEOLIBRE_HTTP_CLIENT_CERT` /
/// `GEOLIBRE_HTTP_CLIENT_CERT_PASSWORD`) to an async `reqwest::ClientBuilder`.
pub(crate) fn apply_tls_config_async(
    mut builder: reqwest::ClientBuilder,
) -> Result<reqwest::ClientBuilder, String> {
    for certificate in extra_ca_certificates()? {
        builder = builder.add_root_certificate(certificate);
    }
    Ok(match client_identity()? {
        // PKCS#12 identities are only understood by native-tls, which also reads
        // the OS trust store on every platform; switch this one client over.
        // (Not reachable on Android, where client_identity errors out.)
        #[cfg(not(target_os = "android"))]
        Some(ClientIdentity::Pkcs12(identity)) => builder.use_native_tls().identity(identity),
        Some(ClientIdentity::Pem(identity)) => builder.use_rustls_tls().identity(identity),
        None => builder.use_rustls_tls(),
    })
}

/// Apply enterprise custom CA certificates (`GEOLIBRE_HTTP_CA_CERT`) and
/// optional mutual-TLS client identity (`GEOLIBRE_HTTP_CLIENT_CERT` /
/// `GEOLIBRE_HTTP_CLIENT_CERT_PASSWORD`) to a blocking
/// `reqwest::blocking::ClientBuilder`.
pub(crate) fn apply_tls_config_blocking(
    mut builder: reqwest::blocking::ClientBuilder,
) -> Result<reqwest::blocking::ClientBuilder, String> {
    for certificate in extra_ca_certificates()? {
        builder = builder.add_root_certificate(certificate);
    }
    Ok(match client_identity()? {
        #[cfg(not(target_os = "android"))]
        Some(ClientIdentity::Pkcs12(identity)) => builder.use_native_tls().identity(identity),
        Some(ClientIdentity::Pem(identity)) => builder.use_rustls_tls().identity(identity),
        None => builder.use_rustls_tls(),
    })
}

/// Build a blocking `reqwest` client with GeoLibre's standard User-Agent,
/// timeout, and enterprise CA / mTLS configuration.
pub(crate) fn blocking_client(timeout: Duration) -> Result<reqwest::blocking::Client, AppError> {
    let builder = reqwest::blocking::Client::builder()
        .timeout(timeout)
        .user_agent(DEFAULT_USER_AGENT);
    apply_tls_config_blocking(builder)
        .map_err(AppError::Http)?
        .build()
        .map_err(|error| AppError::Http(error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc3986_encoding_matches_sigv4_and_oauth() {
        assert_eq!(
            percent_encode_rfc3986("AZaz09-._~ /:+"),
            "AZaz09-._~%20%2F%3A%2B"
        );
    }

    #[test]
    fn decode_handles_multibyte_and_plus() {
        assert_eq!(form_url_decode_lossy("hello+world%21"), "hello world!");
        assert_eq!(percent_decode_lossy("bad%é"), "bad%é");
    }
}
