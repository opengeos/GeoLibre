"""Shared database target, error, JSON, and feature-diff helpers."""

from __future__ import annotations

import hashlib
import ipaddress
import json
import math
import os
import re
import threading
import time
from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, Callable, Iterable, Iterator, Optional

from fastapi import HTTPException

# Editable database layers (PostGIS, SQL Server) are read whole into one
# GeoJSON response and diffed whole on write-back, so they need a cap, but a
# far higher one than the geoprocessing payload cap in vector_ops: a 1.2M-point
# table reads in about ten seconds. Deployments can move it with the env var.
DB_MAX_FEATURES_ENV = "GEOLIBRE_DB_MAX_FEATURES"
DEFAULT_DB_MAX_FEATURES = 1_000_000

# Explicit opt-in only. Desktop spawns a loopback-bound, token-authenticated
# sidecar for the same local user; shared deployments leave the variable
# unset and remain closed by default.
UNRESTRICTED = "*"
# Usernames may be empty (Postgres can use PGUSER); greedy matching redacts
# through the last @ so a literal @ inside a password cannot leak its suffix.
_PASSWORD_URL_RE = re.compile(r"(://[^:/\s@]*:)[^\s]+@")
# Keep substring matching to redact compound driver keys like db_password.
# Braced ODBC values may contain escaped closing braces (`}}`).
_PASSWORD_KV_RE = re.compile(
    r"(?i)((?:password|pwd|client_secret|access_token)\s*=\s*)"
    r"('[^']*'|\{(?:[^}]|\}\})*\}|[^\s]+)"
)


def normalize_host(host: str) -> str:
    """Normalize an IP/DNS host for exact allowlist matching."""
    candidate = host.strip()
    if candidate.startswith("[") and candidate.endswith("]"):
        candidate = candidate[1:-1]
    # Check after unwrapping so a bracketed-empty host is rejected.
    if not candidate or candidate.startswith("/"):
        raise ValueError("host must be a TCP hostname or IP address")
    try:
        return str(ipaddress.ip_address(candidate))
    except ValueError:
        # DNS names are case-insensitive; a final dot only marks the DNS root.
        return candidate.rstrip(".").lower()


def parse_host_allowlist(value: str) -> Optional[set[tuple[str, Optional[int]]]]:
    """Parse comma-separated host[:port] entries.

    ``None`` means the explicit unrestricted ``*`` setting; a host-only entry
    allows any port on that host.

    Raises:
        ValueError: An entry is malformed or ``*`` is mixed with hosts.
    """
    entries = [entry.strip() for entry in value.split(",") if entry.strip()]
    # Mixing * with hosts looks like a narrowing but actually disables the
    # restriction, so reject the ambiguous configuration.
    if UNRESTRICTED in entries:
        if len(entries) > 1:
            raise ValueError(f"'{UNRESTRICTED}' must be the only entry")
        return None
    targets: set[tuple[str, Optional[int]]] = set()
    for entry in entries:
        host, port = entry, None
        if entry.startswith("["):
            closing = entry.find("]")
            if closing < 0:
                raise ValueError("invalid bracketed IPv6 address")
            host, suffix = entry[1:closing], entry[closing + 1 :]
            if suffix:
                if not suffix.startswith(":"):
                    raise ValueError("invalid characters after IPv6 address")
                port = int(suffix[1:])
        elif entry.count(":") == 1:
            host, port_text = entry.rsplit(":", 1)
            port = int(port_text)
        elif entry.count(":") > 1:
            # Unbracketed IPv6 with a port is ambiguous with a valid IPv6
            # address; requiring brackets prevents silently widening access.
            raise ValueError("IPv6 entries must be bracketed, e.g. [2001:db8::1]:5432")
        if port is not None and not 1 <= port <= 65535:
            raise ValueError("port must be between 1 and 65535")
        targets.add((normalize_host(host), port))
    return targets


def allowlist_from_env(
    env_var: str, disabled_detail: str
) -> Optional[set[tuple[str, Optional[int]]]]:
    """Read an exact-host allowlist from the environment.

    Returns ``None`` for the explicit unrestricted ``*`` setting. Raises
    HTTP 403 when unset/empty and HTTP 500 for an invalid configuration.
    """
    try:
        allowed = parse_host_allowlist(os.environ.get(env_var, ""))
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=500, detail=f"{env_var} is invalid") from exc
    if allowed == set():
        raise HTTPException(status_code=403, detail=disabled_detail)
    return allowed


def host_port_allowed(
    allowed: set[tuple[str, Optional[int]]], host: str, port: Optional[int]
) -> bool:
    """Check exact host/port; host-only entries allow any port.

    A ``None`` target port (used for SQL Server named instances) matches only
    an allowlist entry with no port.
    """
    host = normalize_host(host)
    return (host, port) in allowed or (host, None) in allowed


def scrub_secrets(message: str, secrets: Iterable[str] = ()) -> str:
    """Redact URL credentials, credential-like key/value pairs, and known literals."""
    # Match compound names too (e.g. db_password=); drivers may use them in
    # connection error text.
    scrubbed = _PASSWORD_URL_RE.sub(r"\1****@", message)
    scrubbed = _PASSWORD_KV_RE.sub(r"\1****", scrubbed)
    for secret in secrets:
        if secret:
            scrubbed = scrubbed.replace(secret, "****")
    return scrubbed


def json_safe(value: Any) -> Any:
    """Convert database values to JSON-safe equivalents.

    Integers outside JavaScript's safe range become strings so clients do not
    round primary keys and then submit a key that cannot match the source row.
    """
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, int):
        return value if -(2**53) < value < 2**53 else str(value)
    if isinstance(value, dict):
        return {key: json_safe(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_safe(item) for item in value]
    if isinstance(value, (bytes, memoryview)):
        return bytes(value).hex()
    return str(value)


def db_max_features() -> int:
    """Return the feature cap for editable database layers.

    Read on every call rather than at import, so the value can be set at runtime.

    Returns:
        The positive integer in ``GEOLIBRE_DB_MAX_FEATURES``, or
        :data:`DEFAULT_DB_MAX_FEATURES` when it is unset or blank.

    Raises:
        HTTPException: 500 when the variable is not a positive integer below
            the bigint range.
    """
    raw = os.environ.get(DB_MAX_FEATURES_ENV, "").strip()
    if not raw:
        return DEFAULT_DB_MAX_FEATURES
    try:
        value = int(raw)
    except ValueError:
        value = 0
    # The cap is bound into LIMIT / TOP (?), so it must fit a bigint.
    if value <= 0 or value >= 2**63 - 1:
        raise HTTPException(status_code=500, detail=f"{DB_MAX_FEATURES_ENV} is invalid")
    return value


def feature_limit_error(
    limit: int, action: str, hint: str = "", subject: str = "Table"
) -> HTTPException:
    """Build the HTTP 413 raised when a table or payload exceeds the cap.

    Args:
        limit: The cap that was exceeded.
        action: What was refused, e.g. ``"editable layers"``.
        hint: An optional extra sentence naming an alternative.
        subject: What exceeded the cap, ``"Table"`` or ``"Layer"``.

    Returns:
        The exception, naming the setting that raises the cap.
    """
    parts = (
        f"{subject} exceeds the {limit}-feature limit for {action}.",
        hint.strip(),
        f"To allow more, set {DB_MAX_FEATURES_ENV} on the processing server.",
    )
    return HTTPException(status_code=413, detail=" ".join(part for part in parts if part))


def require_features(geojson: Optional[dict]) -> list[dict]:
    """Validate that a GeoJSON payload contains a non-empty, bounded feature list."""
    features = geojson.get("features") if geojson else None
    if not isinstance(features, list) or not features:
        raise HTTPException(status_code=400, detail="No features to write.")
    limit = db_max_features()
    if len(features) > limit:
        raise feature_limit_error(limit, "editable write-back", subject="Layer")
    return features


@dataclass(frozen=True)
class RowChange:
    """One planned insert or update, including which stored values need writing."""

    key: Any
    geometry: Optional[dict]
    values: dict[str, Any]
    geometry_changed: bool = True


@dataclass(frozen=True)
class FeatureDiff:
    """Ordered row changes for a write: updates, inserts, deletes, and skips."""

    updates: list[RowChange]
    inserts: list[RowChange]
    deletes: list[Any]
    skipped_fields: list[str]


def plan_feature_diff(
    features: list[dict],
    *,
    primary_key: str,
    writable_columns: list[str],
    existing_rows: dict[Any, tuple[Optional[dict], dict[str, Any]]],
    pk_is_generated: bool,
    insert_explicit_key: bool,
    baseline_keys: Optional[list],
    capabilities: Optional[dict[str, bool]],
    table_label: str,
    unchanged_geometry_keys: Optional[list] = None,
    changed_columns: Optional[dict[Any, list[str]]] = None,
) -> FeatureDiff:
    """Plan row-level changes without executing database-specific SQL.

    A feature's key is its primary-key property, falling back to ``feature.id``
    when an editor cleared the property; that key both matches existing rows and
    is inserted explicitly when ``insert_explicit_key`` allows. Deletes are
    scoped to the supplied baseline so concurrent inserts survive. Updates carry
    only changed writable columns and omit geometry when it is unchanged or its
    key is listed in ``unchanged_geometry_keys``. When ``changed_columns`` names
    a key, its update is further limited to those client-edited columns, so a
    stale loaded value cannot overwrite a newer stored one; inserts still use
    every submitted writable property. Capabilities are caller-provided
    consistency hints, not authorization; database grants remain the access-control
    boundary.
    """
    writable = set(writable_columns)
    existing = set(existing_rows)
    unchanged = set(unchanged_geometry_keys or [])
    edited_columns = {key: set(columns) for key, columns in (changed_columns or {}).items()}
    kept: set[Any] = set()
    updates: list[RowChange] = []
    inserts: list[RowChange] = []
    skipped: set[str] = set()
    # Callers may forward layer capabilities to prevent accidental edits, but
    # requests can omit or replace them; database grants must enforce access.
    caps = capabilities or {}
    for feature in features:
        properties = feature.get("properties") or {}
        skipped.update(key for key in properties if key not in writable and key != primary_key)
        columns = [column for column in writable_columns if column in properties]
        geometry = feature.get("geometry")
        # Editors may clear a key property while preserving feature.id for
        # matching an existing row.
        property_key = properties.get(primary_key)
        key = property_key if property_key is not None else feature.get("id")
        if key is not None and key in existing:
            kept.add(key)
            stored_geometry, stored_values = existing_rows[key]
            geometry_changed = key not in unchanged and geometry != stored_geometry
            edited = edited_columns.get(key)
            values = {
                column: properties[column]
                for column in columns
                if (edited is None or column in edited)
                and properties[column] != stored_values.get(column)
            }
            if not geometry_changed and not values:
                # The client submits the whole layer; skipping unchanged rows
                # avoids needless UPDATE triggers and MVCC churn.
                continue
            if not caps.get("update", True):
                raise HTTPException(
                    status_code=403, detail="Layer capability excludes feature updates."
                )
            updates.append(RowChange(key, geometry, values, geometry_changed))
        else:
            # A non-null key that is absent from the table is inserted
            # explicitly so client-assigned keys survive; identity/default
            # columns are left to the database when the key is dropped.
            values = {column: properties[column] for column in columns}
            explicit_key = key if key is not None and insert_explicit_key else None
            if explicit_key is None and not pk_is_generated:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"Feature without a '{primary_key}' value cannot be inserted: "
                        f"{table_label}'s primary key has no default or identity."
                    ),
                )
            if not caps.get("create", True):
                raise HTTPException(
                    status_code=403, detail="Layer capability excludes feature creation."
                )
            if explicit_key is not None:
                kept.add(explicit_key)
            inserts.append(RowChange(explicit_key, geometry, values))
    deletable = existing if baseline_keys is None else existing & set(baseline_keys)
    deletes = sorted(deletable - kept, key=str)
    if deletes and not caps.get("delete", True):
        raise HTTPException(status_code=403, detail="Layer capability excludes feature deletion.")
    return FeatureDiff(updates, inserts, deletes, sorted(skipped))


def validate_bbox(bbox: Optional[list[float]]) -> Optional[tuple[float, float, float, float]]:
    """Validate an optional WGS84 bounding box ``[min_x, min_y, max_x, max_y]``."""
    if bbox is None:
        return None
    if len(bbox) != 4:
        raise HTTPException(
            status_code=400, detail="bbox must contain 4 numbers: [min_x, min_y, max_x, max_y]"
        )
    vals = [float(v) for v in bbox]
    if any(not math.isfinite(v) for v in vals):
        raise HTTPException(status_code=400, detail="bbox coordinates must be finite numbers")
    min_x, min_y, max_x, max_y = vals
    if min_x >= max_x or min_y >= max_y:
        raise HTTPException(status_code=400, detail="bbox requires min_x < max_x and min_y < max_y")
    return min_x, min_y, max_x, max_y


def row_state_hash(geometry: Any, properties: dict[str, Any]) -> str:
    """Compute a deterministic SHA-256 digest of a stored feature's geometry and attributes."""
    canonical = json.dumps(
        {"geometry": geometry, "properties": properties},
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def check_optimistic_concurrency(
    existing_rows: dict[Any, tuple[Any, dict[str, Any]]],
    expected_row_hashes: Optional[dict[str, str]],
    target_keys: Iterable[Any],
    *,
    hash_fn: Callable[[Any, dict[str, Any]], str] = row_state_hash,
) -> None:
    """Raise HTTP 409 when any modified or deleted row changed concurrently since read."""
    if not expected_row_hashes:
        return
    conflicts: list[str] = []
    for key in target_keys:
        key_str = str(key)
        expected = expected_row_hashes.get(key_str)
        if expected is None:
            continue
        current = existing_rows.get(key)
        if current is None:
            conflicts.append(key_str)
            continue
        current_geom, current_props = current
        if hash_fn(current_geom, current_props) != expected:
            conflicts.append(key_str)
    if conflicts:
        sample = ", ".join(conflicts[:5])
        raise HTTPException(
            status_code=409,
            detail=(
                f"Concurrent modification detected on feature(s): {sample}. "
                "Reload the layer and retry."
            ),
        )


# ---------------------------------------------------------------------------
# Bounded, tenant-partitioned DB connection pool
# ---------------------------------------------------------------------------

DB_POOL_MAX_PER_KEY_ENV = "GEOLIBRE_DB_POOL_MAX_PER_KEY"
DB_POOL_MAX_TOTAL_ENV = "GEOLIBRE_DB_POOL_MAX_TOTAL"
DB_POOL_IDLE_TTL_ENV = "GEOLIBRE_DB_POOL_IDLE_TTL_SECS"
DEFAULT_DB_POOL_MAX_PER_KEY = 4
DEFAULT_DB_POOL_MAX_TOTAL = 32
DEFAULT_DB_POOL_IDLE_TTL_SECS = 300.0


def pool_config_from_env() -> tuple[int, int, float]:
    """Read optional DB pool bounds ``(max_per_key, max_total, idle_ttl_secs)``."""

    def _int_env(name: str, default: int) -> int:
        raw = os.environ.get(name, "").strip()
        if not raw:
            return default
        try:
            value = int(raw)
        except ValueError:
            return default
        return max(0, value)

    def _float_env(name: str, default: float) -> float:
        raw = os.environ.get(name, "").strip()
        if not raw:
            return default
        try:
            value = float(raw)
        except ValueError:
            return default
        return value if math.isfinite(value) and value >= 0 else default

    return (
        _int_env(DB_POOL_MAX_PER_KEY_ENV, DEFAULT_DB_POOL_MAX_PER_KEY),
        _int_env(DB_POOL_MAX_TOTAL_ENV, DEFAULT_DB_POOL_MAX_TOTAL),
        _float_env(DB_POOL_IDLE_TTL_ENV, DEFAULT_DB_POOL_IDLE_TTL_SECS),
    )


@dataclass
class _PooledConnection:
    conn: Any
    tenant_id: Optional[str]
    connection_key: str
    last_used: float


class TenantConnectionPool:
    """Bounded, thread-safe DB connection pool strictly partitioned by tenant.

    Connections are keyed by ``(tenant_id, connection_key)`` so two tenants
    pointing at the same database host or DSN never share a connection. Idle
    connections expire lazily after ``idle_ttl_seconds`` (enforced on
    ``acquire``, ``release``, and ``stats`` with no background reaper thread)
    and are evicted oldest-first when ``max_total`` is reached. Broken or dirty
    connections are always closed rather than returned to the pool.
    """

    def __init__(
        self,
        *,
        max_per_key: int = DEFAULT_DB_POOL_MAX_PER_KEY,
        max_total: int = DEFAULT_DB_POOL_MAX_TOTAL,
        idle_ttl_seconds: float = DEFAULT_DB_POOL_IDLE_TTL_SECS,
        is_healthy: Optional[Callable[[Any], bool]] = None,
        probe_on_checkout: Optional[Callable[[Any], bool]] = None,
        probe_idle_after_seconds: float = 0.0,
        reset_conn: Optional[Callable[[Any], None]] = None,
        close_conn: Optional[Callable[[Any], None]] = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.max_per_key = max(0, int(max_per_key))
        self.max_total = max(0, int(max_total))
        self.idle_ttl_seconds = max(0.0, float(idle_ttl_seconds))
        self._is_healthy = is_healthy
        self._probe_on_checkout = probe_on_checkout
        self.probe_idle_after_seconds = max(0.0, float(probe_idle_after_seconds))
        self._reset_conn = reset_conn
        self._close_conn = close_conn or (lambda conn: conn.close())
        self._clock = clock
        self._lock = threading.Lock()
        self._buckets: dict[tuple[Optional[str], str], deque[_PooledConnection]] = {}
        self._global_generation = 0
        self._tenant_generations: dict[Optional[str], int] = {}
        self._key_generations: dict[tuple[Optional[str], str], int] = {}
        self._total_idle = 0
        self._hits = 0
        self._misses = 0
        self._evictions = 0

    @staticmethod
    def hash_key(raw: str) -> str:
        """Hash a raw DSN/connection key so credentials never appear in pool keys."""
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    def _safe_close(self, conn: Any) -> None:
        try:
            self._close_conn(conn)
        except Exception:  # noqa: BLE001 - best-effort cleanup on close
            pass

    def _evict_expired_locked(self, now: float) -> list[Any]:
        expired: list[Any] = []
        empty_keys: list[tuple[Optional[str], str]] = []
        for bucket_key, bucket in self._buckets.items():
            while bucket and (now - bucket[0].last_used) > self.idle_ttl_seconds:
                entry = bucket.popleft()
                self._total_idle -= 1
                self._evictions += 1
                expired.append(entry.conn)
            if not bucket:
                empty_keys.append(bucket_key)
        for bucket_key in empty_keys:
            self._buckets.pop(bucket_key, None)
        return expired

    def _evict_oldest_locked(self) -> Optional[Any]:
        oldest_key: Optional[tuple[Optional[str], str]] = None
        oldest_time: Optional[float] = None
        for bucket_key, bucket in self._buckets.items():
            if not bucket:
                continue
            head_time = bucket[0].last_used
            if oldest_time is None or head_time < oldest_time:
                oldest_time = head_time
                oldest_key = bucket_key
        if oldest_key is None:
            return None
        bucket = self._buckets[oldest_key]
        entry = bucket.popleft()
        self._total_idle -= 1
        self._evictions += 1
        if not bucket:
            self._buckets.pop(oldest_key, None)
        return entry.conn

    def _current_generation_locked(
        self, bucket_key: tuple[Optional[str], str]
    ) -> tuple[int, int, int]:
        return (
            self._global_generation,
            self._tenant_generations.get(bucket_key[0], 0),
            self._key_generations.get(bucket_key, 0),
        )

    def _bump_tenant_generation_locked(self, tenant_id: Optional[str]) -> None:
        if len(self._tenant_generations) >= 4096 and tenant_id not in self._tenant_generations:
            self._global_generation += 1
            self._tenant_generations.clear()
            self._key_generations.clear()
            return
        self._tenant_generations[tenant_id] = self._tenant_generations.get(tenant_id, 0) + 1

    def _bump_key_generation_locked(self, bucket_key: tuple[Optional[str], str]) -> None:
        if len(self._key_generations) >= 4096 and bucket_key not in self._key_generations:
            self._global_generation += 1
            self._tenant_generations.clear()
            self._key_generations.clear()
            return
        self._key_generations[bucket_key] = self._key_generations.get(bucket_key, 0) + 1

    def _acquire_with_generation(
        self,
        tenant_id: Optional[str],
        connection_key: str,
        factory: Callable[[], Any],
    ) -> tuple[Any, tuple[int, int, int]]:
        bucket_key = (tenant_id, connection_key)
        while True:
            to_close: list[Any] = []
            candidate: Any = None
            candidate_idle_for = 0.0

            with self._lock:
                now = self._clock()
                gen = self._current_generation_locked(bucket_key)
                to_close.extend(self._evict_expired_locked(now))
                bucket = self._buckets.get(bucket_key)
                while bucket:
                    entry = bucket.pop()
                    self._total_idle -= 1
                    if not bucket:
                        self._buckets.pop(bucket_key, None)
                    # Structural tenant isolation invariant.
                    if entry.tenant_id != tenant_id or entry.connection_key != connection_key:
                        to_close.append(entry.conn)
                        continue
                    if self._is_healthy is not None:
                        try:
                            healthy = bool(self._is_healthy(entry.conn))
                        except Exception:  # noqa: BLE001
                            healthy = False
                        if not healthy:
                            to_close.append(entry.conn)
                            continue
                    candidate = entry.conn
                    candidate_idle_for = max(0.0, now - entry.last_used)
                    break
                if candidate is None:
                    self._misses += 1

            for conn in to_close:
                self._safe_close(conn)

            if candidate is None:
                return factory(), gen

            # Run any network liveness probe outside self._lock so a dropped or
            # slow socket never blocks other tenants, skipping the probe for
            # freshly-used connections below probe_idle_after_seconds.
            if (
                self._probe_on_checkout is not None
                and candidate_idle_for >= self.probe_idle_after_seconds
            ):
                try:
                    alive = bool(self._probe_on_checkout(candidate))
                except Exception:  # noqa: BLE001
                    alive = False
                if not alive:
                    self._safe_close(candidate)
                    continue

            with self._lock:
                self._hits += 1
            return candidate, gen

    def acquire(
        self,
        tenant_id: Optional[str],
        connection_key: str,
        factory: Callable[[], Any],
    ) -> Any:
        """Check out a healthy connection for ``(tenant_id, connection_key)`` or create one."""
        conn, _gen = self._acquire_with_generation(tenant_id, connection_key, factory)
        return conn

    def release(
        self,
        tenant_id: Optional[str],
        connection_key: str,
        conn: Any,
        *,
        broken: bool = False,
        generation: Optional[tuple[int, int, int]] = None,
    ) -> None:
        """Return *conn* to the tenant's bucket, or close it if dirty/unhealthy/retired/full."""
        if broken or self.max_per_key <= 0 or self.max_total <= 0:
            self._safe_close(conn)
            return

        if self._is_healthy is not None:
            try:
                if not self._is_healthy(conn):
                    self._safe_close(conn)
                    return
            except Exception:  # noqa: BLE001
                self._safe_close(conn)
                return

        if self._reset_conn is not None:
            try:
                self._reset_conn(conn)
            except Exception:  # noqa: BLE001
                self._safe_close(conn)
                return

        bucket_key = (tenant_id, connection_key)
        to_close: list[Any] = []
        pooled = False

        with self._lock:
            now = self._clock()
            to_close.extend(self._evict_expired_locked(now))
            # If the key/tenant/pool was retired while this connection was checked
            # out, close it instead of returning it to an unreachable bucket.
            if generation is not None and self._current_generation_locked(bucket_key) != generation:
                to_close.append(conn)
            else:
                bucket = self._buckets.get(bucket_key)
                if bucket is not None and len(bucket) >= self.max_per_key:
                    to_close.append(conn)
                else:
                    while self._total_idle >= self.max_total:
                        evicted = self._evict_oldest_locked()
                        if evicted is None:
                            break
                        to_close.append(evicted)
                    # Re-lookup after eviction: evicting the sole entry of
                    # bucket_key removes it from self._buckets.
                    bucket = self._buckets.get(bucket_key)
                    if bucket is None:
                        bucket = deque()
                        self._buckets[bucket_key] = bucket
                    bucket.append(
                        _PooledConnection(
                            conn=conn,
                            tenant_id=tenant_id,
                            connection_key=connection_key,
                            last_used=now,
                        )
                    )
                    self._total_idle += 1
                    pooled = True

        for stale in to_close:
            self._safe_close(stale)
        if not pooled and conn not in to_close:
            self._safe_close(conn)

    @contextmanager
    def connection(
        self,
        tenant_id: Optional[str],
        connection_key: str,
        factory: Callable[[], Any],
    ) -> Iterator[Any]:
        """Context manager that checks out a pooled connection and releases or closes it."""
        conn, gen = self._acquire_with_generation(tenant_id, connection_key, factory)
        broken = False
        try:
            yield conn
        except BaseException:
            broken = True
            raise
        finally:
            self.release(tenant_id, connection_key, conn, broken=broken, generation=gen)

    def close_key(self, tenant_id: Optional[str], connection_key: str) -> int:
        """Close idle connections for ``(tenant_id, connection_key)`` and retire in-flight ones."""
        bucket_key = (tenant_id, connection_key)
        with self._lock:
            self._bump_key_generation_locked(bucket_key)
            bucket = self._buckets.pop(bucket_key, None)
            if not bucket:
                return 0
            conns = [entry.conn for entry in bucket]
            self._total_idle -= len(conns)
        for conn in conns:
            self._safe_close(conn)
        return len(conns)

    def close_tenant(self, tenant_id: Optional[str]) -> int:
        """Close all idle connections belonging to *tenant_id* and retire in-flight ones."""
        conns: list[Any] = []
        with self._lock:
            self._bump_tenant_generation_locked(tenant_id)
            keys = [k for k in self._buckets if k[0] == tenant_id]
            for key in keys:
                bucket = self._buckets.pop(key)
                conns.extend(entry.conn for entry in bucket)
                self._total_idle -= len(bucket)
        for conn in conns:
            self._safe_close(conn)
        return len(conns)

    def close_all(self) -> int:
        """Close every idle connection across all tenants and retire in-flight ones."""
        conns: list[Any] = []
        with self._lock:
            self._global_generation += 1
            self._tenant_generations.clear()
            self._key_generations.clear()
            for bucket in self._buckets.values():
                conns.extend(entry.conn for entry in bucket)
            self._buckets.clear()
            self._total_idle = 0
        for conn in conns:
            self._safe_close(conn)
        return len(conns)

    def stats(self) -> dict[str, int]:
        """Evict expired idle entries and return a snapshot of pool counters."""
        with self._lock:
            expired = self._evict_expired_locked(self._clock())
            snapshot = {
                "total_idle": self._total_idle,
                "buckets": len(self._buckets),
                "hits": self._hits,
                "misses": self._misses,
                "evictions": self._evictions,
            }
        for conn in expired:
            self._safe_close(conn)
        return snapshot
