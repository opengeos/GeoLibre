"""Strict offline mode for the sidecar.

The desktop app launches the sidecar with ``GEOLIBRE_NETWORK_MODE`` set to the
policy the webview enforces (``online`` or ``strict-offline``); a container
deployment sets the same variable. In strict mode every outbound socket the
sidecar could open is refused before it is attempted:

* the ``/ml`` proxy may only reach a loopback ``samgeo-api`` (the child it
  launched itself), never an external ``GEOLIBRE_SAMGEO_URL``;
* the uv runtime bootstrap never downloads an archive;
* conversion, raster and vector inputs reject remote paths (``http(s)://``,
  ``/vsicurl/``, ``s3://`` …) so GDAL cannot fetch them either, and the GDAL
  network drivers are disabled through the environment at import time.

``/health`` reports the active mode so the app can confirm the sidecar it is
talking to runs under the same policy.
"""

from __future__ import annotations

import ipaddress
import os
import re
import urllib.parse

NETWORK_MODE_ENV = "GEOLIBRE_NETWORK_MODE"
MODE_ONLINE = "online"
MODE_STRICT_OFFLINE = "strict-offline"

_REMOTE_PATH = re.compile(
    r"^\s*(?:/vsi(?:curl|s3|gs|az|adls|oss|swift|hdfs|webhdfs)(?:_streaming)?/"
    r"|[a-z][a-z0-9+.-]*://)",
    re.IGNORECASE,
)
_LOCAL_SCHEMES = frozenset({"file"})


class EgressBlockedError(RuntimeError):
    """Raised when strict offline mode refuses an outbound request."""


def network_mode() -> str:
    """The configured mode; anything but ``strict-offline`` reads as online."""
    value = os.environ.get(NETWORK_MODE_ENV, "").strip().lower()
    return MODE_STRICT_OFFLINE if value == MODE_STRICT_OFFLINE else MODE_ONLINE


def is_strict_offline() -> bool:
    return network_mode() == MODE_STRICT_OFFLINE


def is_loopback_url(url: str) -> bool:
    """Whether ``url`` points at this machine (loopback name or address)."""
    try:
        parsed = urllib.parse.urlsplit(url)
    except ValueError:
        return False
    host = (parsed.hostname or "").lower()
    if not host:
        return False
    if host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def check_egress(url: str) -> None:
    """Raise :class:`EgressBlockedError` when strict mode forbids ``url``."""
    if not is_strict_offline() or is_loopback_url(url):
        return
    raise EgressBlockedError(f"Blocked by strict offline mode: {_redact(url)}")


def is_remote_path(path: str) -> bool:
    """Whether a dataset path would make GDAL or a reader open a network connection."""
    if not _REMOTE_PATH.match(path):
        return False
    scheme = path.strip().split("://", 1)[0].lower() if "://" in path else ""
    return scheme not in _LOCAL_SCHEMES


def check_local_path(path: str) -> None:
    """Raise :class:`EgressBlockedError` for a remote dataset path in strict mode."""
    if is_strict_offline() and is_remote_path(path):
        raise EgressBlockedError(f"Blocked by strict offline mode: remote path {_redact(path)}")


def apply_gdal_environment() -> None:
    """Turn GDAL's network drivers off for this process in strict mode.

    Only sets variables the operator did not set, so an explicit choice wins.
    """
    if not is_strict_offline():
        return
    # No HTTP driver at all: /vsicurl/ and friends fail fast instead of hanging.
    os.environ.setdefault("CPL_VSIL_CURL_ALLOWED_EXTENSIONS", "none")
    os.environ.setdefault("GDAL_HTTP_TIMEOUT", "1")
    os.environ.setdefault("GDAL_HTTP_MAX_RETRY", "0")
    os.environ.setdefault("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")
    # PROJ must not fetch grids either.
    os.environ.setdefault("PROJ_NETWORK", "OFF")


def _redact(url: str) -> str:
    try:
        parsed = urllib.parse.urlsplit(url)
    except ValueError:
        return url
    host = parsed.hostname or ""
    netloc = f"{host}:{parsed.port}" if parsed.port else host
    return urllib.parse.urlunsplit((parsed.scheme, netloc, parsed.path, "", ""))
