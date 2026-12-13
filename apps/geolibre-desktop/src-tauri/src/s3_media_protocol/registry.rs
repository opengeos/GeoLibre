//! Session-scoped capability handle registry and credential caching for `geolibre-s3://`.

use super::media_http::sanitize_error_with_config;
use super::signing::now_ms;
use super::url_policy::{
    build_s3_target_url, is_ambient_credential_source, is_standard_aws_s3_endpoint,
    normalize_ambient_endpoint_origin, validate_ambient_custom_endpoint, validate_bucket_name,
    validate_object_key, validate_s3_target_url, validate_signing_region,
};
use super::{
    DEFAULT_HANDLE_TTL_SECS, DEFAULT_MAX_RANGE_RESPONSE_BYTES, DEFAULT_MAX_UNRANGED_RESPONSE_BYTES,
    DEFAULT_S3_REGION, MAX_HANDLE_TTL_SECS, MAX_REGISTERED_OBJECTS, MIN_HANDLE_TTL_SECS,
    STATIC_CREDENTIAL_TTL, TOKEN_REFRESH_SKEW_MS,
};
use crate::aws_credentials::{
    resolve_credentials_blocking, AwsKeysInput, AwsResolvedCredentials, AwsRoleInput,
};
use crate::http_client::percent_encode_rfc3986;
use crate::sigv4::hex_lower;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

// ---------------------------------------------------------------------------
// Capability handle registry and credential management
// ---------------------------------------------------------------------------

/// Input payload for `register_s3_media_object`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterS3MediaObjectRequest {
    pub bucket: String,
    pub key: String,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub endpoint: Option<String>,
    #[serde(default)]
    pub path_style: bool,
    #[serde(default)]
    pub requester_pays: bool,
    /// Must be explicitly `true` to connect to loopback or private LAN MinIO/S3
    /// endpoints. Ignored when `endpoint` is empty.
    #[serde(default)]
    pub allow_private_endpoint: bool,
    /// Optional connection ID tag so `clear_s3_media_objects` can revoke handles
    /// belonging to a single connection.
    #[serde(default)]
    pub connection_id: Option<String>,
    /// Credential source: `"profile"`, `"environment"`, `"instance"`, `"keys"`,
    /// or `"anonymous"`.
    pub source: String,
    #[serde(default)]
    pub profile: Option<String>,
    #[serde(default)]
    pub keys: Option<AwsKeysInput>,
    #[serde(default)]
    pub role: Option<AwsRoleInput>,
    /// Optional handle lifetime in seconds (clamped to 60s..24h).
    #[serde(default)]
    pub ttl_secs: Option<u64>,
}

/// Non-secret handle metadata returned to the webview after registration.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredS3MediaObject {
    /// Unguessable 256-bit hex capability handle.
    pub handle: String,
    /// Protocol path (`/object/<handle>/<basename>` or `/object/<handle>`).
    pub path: String,
    /// Epoch milliseconds when this handle expires.
    pub expires_at_ms: i64,
    /// Signing region selected for this object.
    pub region: String,
    /// Handles evicted from the registry (by expiry or LRU capacity) during this
    /// registration so the frontend cache can drop stale entries immediately.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub evicted_handles: Vec<String>,
}

#[derive(Clone)]
pub(super) struct S3CredentialConfig {
    pub(super) source: String,
    pub(super) profile: Option<String>,
    pub(super) keys: Option<AwsKeysInput>,
    pub(super) role: Option<AwsRoleInput>,
    pub(super) requested_region: Option<String>,
}

impl std::fmt::Debug for S3CredentialConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("S3CredentialConfig")
            .field("source", &self.source)
            .field("profile", &self.profile)
            .field("keys", &self.keys.as_ref().map(|_| "[REDACTED]"))
            .field("role", &self.role)
            .field("requested_region", &self.requested_region)
            .finish()
    }
}

impl S3CredentialConfig {
    pub(super) fn is_anonymous(&self) -> bool {
        self.source == "anonymous"
    }

    pub(super) fn is_refreshable(&self) -> bool {
        !self.is_anonymous() && (self.source != "keys" || self.role.is_some())
    }
}

#[derive(Clone)]
pub(super) struct CachedCredentials {
    creds: AwsResolvedCredentials,
    fetched_at: Instant,
}

impl CachedCredentials {
    pub(super) fn needs_refresh(&self, refreshable: bool, now_epoch_ms: i64) -> bool {
        if !refreshable {
            return false;
        }
        if let Some(expiration_ms) = self.creds.expiration {
            return expiration_ms - TOKEN_REFRESH_SKEW_MS <= now_epoch_ms;
        }
        self.fetched_at.elapsed() >= STATIC_CREDENTIAL_TTL
    }
}

pub(super) struct RegisteredObjectEntry {
    pub(super) bucket: String,
    pub(super) key: String,
    pub(super) region: Mutex<String>,
    pub(super) endpoint: Option<String>,
    pub(super) path_style: bool,
    pub(super) requester_pays: bool,
    pub(super) allow_private_endpoint: bool,
    pub(super) connection_id: Option<String>,
    pub(super) credential_config: S3CredentialConfig,
    pub(super) cached_credentials: Mutex<Option<CachedCredentials>>,
    /// Serializes credential refreshes on this entry so concurrent range reads
    /// coalesce onto one STS/SSO/process refresh instead of storming the provider.
    pub(super) refresh_lock: Mutex<()>,
    pub(super) expires_at: Instant,
    pub(super) last_used: AtomicU64,
}

pub(super) type CredentialResolverFn =
    dyn Fn(&S3CredentialConfig) -> Result<AwsResolvedCredentials, String> + Send + Sync + 'static;

pub(super) fn default_credential_resolver(
    config: &S3CredentialConfig,
) -> Result<AwsResolvedCredentials, String> {
    resolve_credentials_blocking(
        &config.source,
        config.profile.clone(),
        config.keys.clone(),
        config.role.clone(),
        config.requested_region.clone(),
    )
}

#[derive(Default)]
pub(super) struct RegistryState {
    entries: HashMap<String, Arc<RegisteredObjectEntry>>,
    global_clear_gen: u64,
    connection_clear_gen: HashMap<String, u64>,
    ambient_origin_clear_gen: HashMap<String, u64>,
}

pub(super) fn entry_ambient_custom_origin(source: &str, endpoint: Option<&str>) -> Option<String> {
    if !is_ambient_credential_source(source) {
        return None;
    }
    let ep = endpoint.map(str::trim).filter(|value| !value.is_empty())?;
    if is_standard_aws_s3_endpoint(ep) {
        return None;
    }
    normalize_ambient_endpoint_origin(ep).ok()
}

pub(super) struct S3MediaRegistryInner {
    capacity: usize,
    max_range_response_bytes: u64,
    max_unranged_response_bytes: u64,
    tick: AtomicU64,
    state: Mutex<RegistryState>,
    resolver: Arc<CredentialResolverFn>,
}

/// Managed Tauri state holding session-scoped S3 object capability handles and
/// their Rust-side credential caches.
#[derive(Clone)]
pub(crate) struct S3MediaRegistry {
    inner: Arc<S3MediaRegistryInner>,
}

impl Default for S3MediaRegistry {
    fn default() -> Self {
        Self {
            inner: Arc::new(S3MediaRegistryInner {
                capacity: MAX_REGISTERED_OBJECTS,
                max_range_response_bytes: DEFAULT_MAX_RANGE_RESPONSE_BYTES,
                max_unranged_response_bytes: DEFAULT_MAX_UNRANGED_RESPONSE_BYTES,
                tick: AtomicU64::new(1),
                state: Mutex::new(RegistryState::default()),
                resolver: Arc::new(default_credential_resolver),
            }),
        }
    }
}

pub(super) fn generate_capability_handle() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| format!("Could not generate handle: {error}"))?;
    Ok(hex_lower(&bytes))
}

pub(super) fn sanitize_display_basename(key: &str) -> Option<String> {
    let trimmed = key.trim_end_matches('/');
    let basename = trimmed.rsplit('/').next()?.trim();
    if basename.is_empty()
        || basename == "."
        || basename == ".."
        || basename.len() > 255
        || basename.chars().any(char::is_control)
    {
        return None;
    }
    Some(basename.to_string())
}

pub(super) fn format_object_path(handle: &str, key: &str) -> String {
    match sanitize_display_basename(key) {
        Some(name) => format!("/object/{handle}/{}", percent_encode_rfc3986(&name)),
        None => format!("/object/{handle}"),
    }
}

impl S3MediaRegistry {
    #[cfg(test)]
    pub(super) fn with_resolver_and_limits(
        capacity: usize,
        max_range_response_bytes: u64,
        max_unranged_response_bytes: u64,
        resolver: Arc<CredentialResolverFn>,
    ) -> Self {
        Self {
            inner: Arc::new(S3MediaRegistryInner {
                capacity: capacity.max(1),
                max_range_response_bytes,
                max_unranged_response_bytes,
                tick: AtomicU64::new(1),
                state: Mutex::new(RegistryState::default()),
                resolver,
            }),
        }
    }

    pub(super) fn max_response_bytes(&self, is_ranged: bool) -> u64 {
        if is_ranged {
            self.inner.max_range_response_bytes
        } else {
            self.inner.max_unranged_response_bytes
        }
    }

    /// Validate `request`, resolve initial credentials inside Rust, and mint an
    /// unguessable capability handle.
    #[cfg(test)]
    pub(crate) fn register(
        &self,
        request: RegisterS3MediaObjectRequest,
    ) -> Result<RegisteredS3MediaObject, String> {
        self.register_with_ambient_allowlist(request, &HashSet::new())
    }

    /// Validate `request` against the Rust-owned ambient endpoint allowlist,
    /// resolve initial credentials inside Rust, and mint an unguessable
    /// capability handle.
    #[cfg(test)]
    pub(crate) fn register_with_ambient_allowlist(
        &self,
        request: RegisterS3MediaObjectRequest,
        allowed_ambient_origins: &HashSet<String>,
    ) -> Result<RegisteredS3MediaObject, String> {
        self.register_with_ambient_allowlist_loader(request, || allowed_ambient_origins.clone())
    }

    /// Capture revocation generations BEFORE loading the ambient allowlist
    /// snapshot so a revocation completing while the allowlist is being read
    /// or credentials are resolving can never be bypassed by a stale snapshot.
    pub(crate) fn register_with_ambient_allowlist_loader(
        &self,
        request: RegisterS3MediaObjectRequest,
        load_allowlist: impl FnOnce() -> HashSet<String>,
    ) -> Result<RegisteredS3MediaObject, String> {
        let bucket = request.bucket.trim().to_string();
        // Preserve the raw key (including any leading `/` from double-slash S3
        // URLs such as `https://bucket.s3.amazonaws.com//tiles.pmtiles`).
        let key = request.key;
        validate_bucket_name(&bucket)?;
        validate_object_key(&key)?;

        let source = request.source.trim().to_ascii_lowercase();
        if !matches!(
            source.as_str(),
            "profile" | "environment" | "instance" | "keys" | "anonymous"
        ) {
            return Err(format!("Unsupported S3 credential source \"{source}\"."));
        }

        let endpoint = request
            .endpoint
            .map(|value| value.trim().trim_end_matches('/').to_string())
            .filter(|value| !value.is_empty());
        let has_custom_endpoint = endpoint.is_some();
        let is_custom_non_aws = endpoint
            .as_deref()
            .is_some_and(|ep| !is_standard_aws_s3_endpoint(ep));
        // Private/loopback endpoints are only permitted for custom non-AWS
        // endpoints when `allow_private_endpoint` is true (standard AWS S3
        // endpoints always enforce public IPs).
        let allow_private_endpoint = is_custom_non_aws && request.allow_private_endpoint;

        let connection_id = request
            .connection_id
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());

        let requested_region = request
            .region
            .map(|value| value.trim().to_ascii_lowercase())
            .filter(|value| !value.is_empty());
        if let Some(region) = requested_region.as_deref() {
            validate_signing_region(region, has_custom_endpoint)?;
        }

        let ambient_custom_origin = entry_ambient_custom_origin(&source, endpoint.as_deref());

        // Capture clear generations BEFORE reading the ambient allowlist
        // snapshot or resolving credentials so a `clear()` or ambient endpoint
        // revocation that runs at any point afterward prevents publishing a
        // stale handle.
        let (start_global_gen, start_conn_gen, start_ambient_origin_gen) = {
            let guard = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let conn_gen = connection_id
                .as_deref()
                .and_then(|id| guard.connection_clear_gen.get(id).copied())
                .unwrap_or(0);
            let ambient_gen = ambient_custom_origin
                .as_deref()
                .and_then(|origin| guard.ambient_origin_clear_gen.get(origin).copied())
                .unwrap_or(0);
            (guard.global_clear_gen, conn_gen, ambient_gen)
        };

        if ambient_custom_origin.is_some() {
            let allowed_ambient_origins = load_allowlist();
            validate_ambient_custom_endpoint(
                &source,
                endpoint.as_deref(),
                &allowed_ambient_origins,
            )?;
        }

        let credential_config = S3CredentialConfig {
            source,
            profile: request
                .profile
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty()),
            keys: request.keys,
            role: request.role,
            requested_region: requested_region.clone(),
        };

        let initial_cached = if credential_config.is_anonymous() {
            None
        } else {
            let resolved = (self.inner.resolver)(&credential_config).map_err(|error| {
                sanitize_error_with_config(&error, None, Some(&credential_config))
            })?;
            Some(CachedCredentials {
                creds: resolved,
                fetched_at: Instant::now(),
            })
        };

        let effective_region = requested_region
            .or_else(|| {
                initial_cached
                    .as_ref()
                    .and_then(|cached| cached.creds.region.clone())
                    .map(|value| value.trim().to_ascii_lowercase())
                    .filter(|value| validate_signing_region(value, has_custom_endpoint).is_ok())
            })
            .unwrap_or_else(|| DEFAULT_S3_REGION.to_string());

        let target = build_s3_target_url(
            &bucket,
            &key,
            &effective_region,
            endpoint.as_deref(),
            request.path_style,
        )?;
        validate_s3_target_url(
            &target.url,
            has_custom_endpoint,
            allow_private_endpoint,
            !credential_config.is_anonymous(),
        )?;

        let ttl_secs = request
            .ttl_secs
            .unwrap_or(DEFAULT_HANDLE_TTL_SECS)
            .clamp(MIN_HANDLE_TTL_SECS, MAX_HANDLE_TTL_SECS);
        let now_instant = Instant::now();
        let expires_at = now_instant + Duration::from_secs(ttl_secs);
        let expires_at_ms = now_ms().saturating_add((ttl_secs as i64).saturating_mul(1000));
        let handle = generate_capability_handle()?;
        let path = format_object_path(&handle, &key);

        let entry = Arc::new(RegisteredObjectEntry {
            bucket,
            key,
            region: Mutex::new(effective_region.clone()),
            endpoint,
            path_style: request.path_style,
            requester_pays: request.requester_pays,
            allow_private_endpoint,
            connection_id: connection_id.clone(),
            credential_config,
            cached_credentials: Mutex::new(initial_cached),
            refresh_lock: Mutex::new(()),
            expires_at,
            last_used: AtomicU64::new(self.inner.tick.fetch_add(1, Ordering::Relaxed)),
        });

        let mut evicted_handles = Vec::new();
        {
            let mut guard = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let current_conn_gen = connection_id
                .as_deref()
                .and_then(|id| guard.connection_clear_gen.get(id).copied())
                .unwrap_or(0);
            let current_ambient_gen = ambient_custom_origin
                .as_deref()
                .and_then(|origin| guard.ambient_origin_clear_gen.get(origin).copied())
                .unwrap_or(0);
            if guard.global_clear_gen != start_global_gen
                || current_conn_gen != start_conn_gen
                || current_ambient_gen != start_ambient_origin_gen
            {
                return Err(
                    "S3 media registration was cancelled because credentials were cleared."
                        .to_string(),
                );
            }
            guard.entries.retain(|existing_handle, existing| {
                if existing.expires_at > now_instant {
                    true
                } else {
                    evicted_handles.push(existing_handle.clone());
                    false
                }
            });
            while guard.entries.len() >= self.inner.capacity {
                if let Some(lru_key) = guard
                    .entries
                    .iter()
                    .min_by_key(|(_, existing)| existing.last_used.load(Ordering::Relaxed))
                    .map(|(handle_key, _)| handle_key.clone())
                {
                    guard.entries.remove(&lru_key);
                    evicted_handles.push(lru_key);
                } else {
                    break;
                }
            }
            guard.entries.insert(handle.clone(), entry);
        }

        Ok(RegisteredS3MediaObject {
            handle,
            path,
            expires_at_ms,
            region: effective_region,
            evicted_handles,
        })
    }

    pub(crate) fn revoke(&self, handle: &str) -> bool {
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.entries.remove(handle.trim()).is_some()
    }

    /// Evict all active handles that pair ambient AWS credentials (`profile`,
    /// `environment`, `instance`) with the custom non-AWS endpoint origin
    /// matching `endpoint`, and advance its clear generation so any in-flight
    /// registration for that origin is also rejected.
    pub(crate) fn revoke_ambient_endpoint_origin(&self, endpoint: &str) -> usize {
        let Ok(origin) = normalize_ambient_endpoint_origin(endpoint) else {
            return 0;
        };
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let counter = guard
            .ambient_origin_clear_gen
            .entry(origin.clone())
            .or_insert(0);
        *counter = counter.saturating_add(1);
        let before = guard.entries.len();
        guard.entries.retain(|_, entry| {
            entry_ambient_custom_origin(&entry.credential_config.source, entry.endpoint.as_deref())
                .as_deref()
                != Some(origin.as_str())
        });
        before.saturating_sub(guard.entries.len())
    }

    pub(crate) fn clear(&self, connection_id: Option<&str>) -> usize {
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match connection_id {
            Some(raw) => {
                let target_id = raw.trim();
                // Reserve global clear for an omitted `connection_id`; a
                // supplied blank string is a no-op so unrelated handles stay valid.
                if target_id.is_empty() {
                    return 0;
                }
                let counter = guard
                    .connection_clear_gen
                    .entry(target_id.to_string())
                    .or_insert(0);
                *counter = counter.saturating_add(1);
                let before = guard.entries.len();
                guard
                    .entries
                    .retain(|_, entry| entry.connection_id.as_deref() != Some(target_id));
                before.saturating_sub(guard.entries.len())
            }
            None => {
                guard.global_clear_gen = guard.global_clear_gen.saturating_add(1);
                let count = guard.entries.len();
                guard.entries.clear();
                count
            }
        }
    }

    pub(super) fn lookup(&self, handle: &str) -> Option<Arc<RegisteredObjectEntry>> {
        let now = Instant::now();
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = guard.entries.get(handle)?.clone();
        if entry.expires_at <= now {
            guard.entries.remove(handle);
            return None;
        }
        entry.last_used.store(
            self.inner.tick.fetch_add(1, Ordering::Relaxed),
            Ordering::Relaxed,
        );
        Some(entry)
    }

    pub(super) fn credentials_for(
        &self,
        entry: &RegisteredObjectEntry,
        force_refresh: bool,
    ) -> Result<Option<AwsResolvedCredentials>, String> {
        if entry.credential_config.is_anonymous() {
            return Ok(None);
        }
        let refreshable = entry.credential_config.is_refreshable();
        let started_at = Instant::now();
        if !force_refresh {
            let guard = entry
                .cached_credentials
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(cached) = guard.as_ref() {
                if !cached.needs_refresh(refreshable, now_ms()) {
                    return Ok(Some(cached.creds.clone()));
                }
            }
        }
        // Single-flight credential refresh on this entry so parallel COG/PMTiles
        // range reads coalesce onto one STS/SSO/process refresh.
        let _refresh_guard = entry
            .refresh_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        {
            let guard = entry
                .cached_credentials
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(cached) = guard.as_ref() {
                let refreshed_by_peer = cached.fetched_at >= started_at;
                if (!force_refresh || refreshed_by_peer)
                    && !cached.needs_refresh(refreshable, now_ms())
                {
                    return Ok(Some(cached.creds.clone()));
                }
            }
        }
        let fresh = (self.inner.resolver)(&entry.credential_config).map_err(|error| {
            sanitize_error_with_config(&error, None, Some(&entry.credential_config))
        })?;
        let mut guard = entry
            .cached_credentials
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(CachedCredentials {
            creds: fresh.clone(),
            fetched_at: Instant::now(),
        });
        Ok(Some(fresh))
    }

    pub(super) async fn credentials_for_async(
        &self,
        entry: &Arc<RegisteredObjectEntry>,
        force_refresh: bool,
    ) -> Result<Option<AwsResolvedCredentials>, String> {
        if entry.credential_config.is_anonymous() {
            return Ok(None);
        }
        let refreshable = entry.credential_config.is_refreshable();
        if !force_refresh {
            let guard = entry
                .cached_credentials
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(cached) = guard.as_ref() {
                if !cached.needs_refresh(refreshable, now_ms()) {
                    return Ok(Some(cached.creds.clone()));
                }
            }
        }
        let registry = self.clone();
        let entry = Arc::clone(entry);
        tauri::async_runtime::spawn_blocking(move || {
            registry.credentials_for(&entry, force_refresh)
        })
        .await
        .map_err(|error| format!("S3 credential refresh task failed: {error}"))?
    }
}
