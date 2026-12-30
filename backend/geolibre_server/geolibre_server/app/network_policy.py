"""Network egress policy for the sidecar.

The desktop app launches the sidecar with ``GEOLIBRE_NETWORK_MODE`` set to the
policy the webview enforces; a container deployment sets the same variable.
Three modes exist:

* ``online`` — any host, as upstream GeoLibre behaves;
* ``institutional`` — the public internet only: every outbound socket must
  resolve to a public address, so private, link-local, carrier-grade NAT and
  cloud-metadata ranges are refused before a connection is attempted
  (SSRF policy). Loopback stays open for the children the sidecar
  launches itself;
* ``strict-offline`` — nothing but loopback.

Independently of the mode, a *remote dataset path* (``/vsicurl/``,
``/vsis3/``, ``https://``, ``s3://`` …) handed to GDAL or a reader is only
accepted when its host is listed in ``GEOLIBRE_REMOTE_DATASET_HOSTS`` (a
comma-separated list of ``host[:port]`` entries, ``*.suffix`` patterns, or
``*`` for any host). Without that list every remote dataset path is refused
and GDAL's network drivers are disabled through the environment at import
time, so a local VRT or sidecar file cannot make the sidecar fetch either.

``/health`` reports the active mode and dataset policy so the app can confirm
the sidecar it is talking to runs under the same policy.
"""

from __future__ import annotations

import ipaddress
import os
import re
import socket
import urllib.parse
from collections.abc import Callable
from ipaddress import IPv4Address, IPv6Address

NETWORK_MODE_ENV = "GEOLIBRE_NETWORK_MODE"
REMOTE_DATASET_HOSTS_ENV = "GEOLIBRE_REMOTE_DATASET_HOSTS"
MODE_ONLINE = "online"
MODE_STRICT_OFFLINE = "strict-offline"
MODE_INSTITUTIONAL = "institutional"
NETWORK_MODES = (MODE_ONLINE, MODE_STRICT_OFFLINE, MODE_INSTITUTIONAL)

# A network VSI handler anywhere in the path: leading (``/vsicurl/…``), chained
# behind a local one (``/vsizip//vsicurl/…``, ``/vsitar/{/vsis3/…}/…``) or in
# the query form (``/vsicurl?url=…``).
_REMOTE_VSI = re.compile(
    r"/(vsi(?:curl|s3|gs|az|adls|oss|swift|hdfs|webhdfs))(?:_streaming)?([/?])",
    re.IGNORECASE,
)
_LEADING_SCHEME = re.compile(r"^\s*([a-z][a-z0-9+.-]*)://", re.IGNORECASE)
# GDAL drivers that open their own connection from a ``DRIVER:`` prefix: OGC
# services, plain HTTP, vector tiles, STAC, cloud catalogs and database servers.
_REMOTE_DRIVER_PREFIX = re.compile(
    r"^\s*(WMS|WMTS|WCS|WFS|OAPIF|OGCAPI|HTTP|HTTPS|FTP|MVT|EEDA|EEDAI|STACIT|STACTA"
    r"|PLScenes|NGW|Carto|AmigoCloud|Elasticsearch|ES|CSW|DAAS"
    r"|PG|PGB|PostgreSQL|MSSQL|MSSQLSpatial|MySQL|ODBC|OCI|IDB):(?!//)",
    re.IGNORECASE,
)
# An inline service description handed to GDAL instead of a path.
_REMOTE_XML = re.compile(
    r"^\s*<\s*(GDAL_WMS|WMS|GDAL_WMTS|WMTS|Capabilities|VRTDataset)\b", re.IGNORECASE
)
_XML_SERVER_URL = re.compile(r"<\s*ServerUrl\s*>\s*([^<\s]+)", re.IGNORECASE)
_CONNECTION_HOST = re.compile(r"(?:^|[\s;])host(?:addr)?\s*=\s*'?([^\s;']+)", re.IGNORECASE)
_CONNECTION_PORT = re.compile(r"(?:^|[\s;])port\s*=\s*'?(\d{1,5})", re.IGNORECASE)
# GDAL drivers skipped in strict offline mode: everything that fetches on its own.
GDAL_NETWORK_DRIVERS = (
    "WMS WMTS WCS WFS OAPIF OGCAPI HTTP MVT EEDA EEDAI STACIT STACTA PLScenes NGW Carto "
    "AmigoCloud Elasticsearch CSW DAAS PostGISRaster PostgreSQL MSSQLSpatial MySQL ODBC OCI IDB"
)
_LOCAL_SCHEMES = frozenset({"file"})
# Well-known NAT64 prefix: the low 32 bits are the IPv4 destination.
_NAT64 = ipaddress.ip_network("64:ff9b::/96")
# Entries of GEOLIBRE_REMOTE_DATASET_HOSTS: ``host``, ``host:port``, ``*.suffix`` or ``*``.
_HOST_ENTRY = re.compile(
    r"^(?:\*|(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*"
    r"(?::(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?)$"
)

Resolver = Callable[[str], list[str]]


class EgressBlockedError(RuntimeError):
    """Raised when the network policy refuses an outbound request."""


def network_mode() -> str:
    """The configured mode; anything unknown reads as online."""
    value = os.environ.get(NETWORK_MODE_ENV, "").strip().lower()
    return value if value in (MODE_STRICT_OFFLINE, MODE_INSTITUTIONAL) else MODE_ONLINE


def is_strict_offline() -> bool:
    return network_mode() == MODE_STRICT_OFFLINE


def is_institutional() -> bool:
    return network_mode() == MODE_INSTITUTIONAL


def is_loopback_url(url: str) -> bool:
    """Whether ``url`` points at this machine (loopback name or address)."""
    try:
        parsed = urllib.parse.urlsplit(url)
    except ValueError:
        return False
    return _is_loopback_host(parsed.hostname or "")


def _is_loopback_host(host: str) -> bool:
    host = host.lower().strip("[]")
    if not host:
        return False
    if host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


# --------------------------------------------------------------------------------------
# Public-address verification (institutional mode)


def _default_resolver(host: str) -> list[str]:
    infos = socket.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
    seen: dict[str, None] = {}
    for info in infos:
        seen.setdefault(str(info[4][0]).split("%", 1)[0], None)
    return list(seen)


_resolver: Resolver = _default_resolver


def set_resolver_for_tests(resolver: Resolver | None) -> None:
    """Swap the DNS resolver (tests only); ``None`` restores ``getaddrinfo``."""
    global _resolver
    _resolver = resolver or _default_resolver


def is_public_address(value: str) -> bool:
    """Whether an IP literal is on the public internet.

    IPv4-mapped, 6to4 and NAT64 IPv6 addresses are judged by the IPv4 address
    they carry, so ``::ffff:10.0.0.1`` is as private as ``10.0.0.1``.
    """
    try:
        addr: IPv4Address | IPv6Address = ipaddress.ip_address(value.strip("[]"))
    except ValueError:
        return False
    if isinstance(addr, IPv6Address):
        embedded = addr.ipv4_mapped or addr.sixtofour
        if embedded is None and addr in _NAT64:
            embedded = IPv4Address(int(addr) & 0xFFFFFFFF)
        if embedded is not None:
            addr = embedded
    return addr.is_global and not addr.is_multicast


def resolve_public_addresses(host: str) -> list[str]:
    """Resolve ``host`` and return its addresses; raise when any is not public.

    A literal address is judged directly. A name that does not resolve is
    refused too: a host that cannot be verified is not reachable by policy.
    """
    bare = host.strip("[]")
    try:
        ipaddress.ip_address(bare)
    except ValueError:
        try:
            addresses = _resolver(bare)
        except (OSError, UnicodeError) as exc:
            raise EgressBlockedError(
                f"Blocked by institutional network policy: could not resolve {bare} "
                f"to verify it is public ({exc})"
            ) from exc
        if not addresses:
            raise EgressBlockedError(
                f"Blocked by institutional network policy: {bare} resolved to no address"
            )
    else:
        addresses = [bare]
    for address in addresses:
        if not is_public_address(address):
            raise EgressBlockedError(
                f"Blocked by institutional network policy: {bare} is not a public "
                f"internet address ({address})"
            )
    return addresses


# --------------------------------------------------------------------------------------
# Remote dataset allowlist


def remote_dataset_hosts() -> tuple[str, ...]:
    """Lower-cased, deduplicated entries of ``GEOLIBRE_REMOTE_DATASET_HOSTS``.

    Entries that are not a ``host[:port]``, ``*.suffix`` or ``*`` are ignored
    rather than widening the list.
    """
    raw = os.environ.get(REMOTE_DATASET_HOSTS_ENV, "")
    entries: dict[str, None] = {}
    for item in raw.split(","):
        entry = item.strip().lower()
        if entry and _HOST_ENTRY.match(entry):
            entries.setdefault(entry, None)
    return tuple(entries)


def remote_dataset_policy() -> str:
    """``none`` (no remote datasets), ``allowlist`` or ``any`` (``*`` listed)."""
    if is_strict_offline():
        return "none"
    hosts = remote_dataset_hosts()
    if not hosts:
        return "none"
    return "any" if "*" in hosts else "allowlist"


def _host_matches(entry: str, host: str, port: int | None) -> bool:
    """Whether allowlist ``entry`` names ``host`` (and ``port`` when the entry has one)."""
    if entry == "*":
        return False  # the wildcard is handled by the caller: it is not an explicit grant
    entry_host, _, entry_port = entry.rpartition(":") if ":" in entry else (entry, "", "")
    if entry_port and (port is None or str(port) != entry_port):
        return False
    if entry_host.startswith("*."):
        suffix = entry_host[1:]
        return host.endswith(suffix) and len(host) > len(suffix)
    return host == entry_host


def host_explicitly_allowed(host: str, port: int | None = None) -> bool:
    """Whether ``host`` is named by an entry of the dataset allowlist (not by ``*``)."""
    host = host.lower().strip("[]").rstrip(".")
    return any(_host_matches(entry, host, port) for entry in remote_dataset_hosts())


def remote_path_target(path: str) -> tuple[str, str | None, int | None]:
    """Classify a remote dataset path: ``("url", host, port)`` or ``("bucket", name, None)``.

    ``/vsicurl/<url>`` and bare URLs reach the URL's host; ``/vsis3/<bucket>/…``
    and ``s3://<bucket>/…`` (and the other cloud drivers) reach the configured
    cloud endpoint for that bucket or container.
    """
    text = path.strip()
    vsi = _REMOTE_VSI.search(text)
    if vsi:
        driver = vsi.group(1).lower()
        rest = text[vsi.end() :]
        if "{" in text[: vsi.start()]:
            # Brace chaining: /vsitar/{/vsicurl/https://…/a.tar}/inner
            rest = rest.split("}", 1)[0]
        if vsi.group(2) == "?":
            # Query form: /vsicurl?url=https://…&max_retry=…
            params = urllib.parse.parse_qs(rest, keep_blank_values=True)
            rest = (params.get("url") or [""])[0]
        if driver == "vsicurl":
            return _url_target(rest)
        return ("bucket", rest.split("/", 1)[0].lower() or None, None)
    prefix = _REMOTE_DRIVER_PREFIX.match(text)
    if prefix:
        rest = text[prefix.end() :].strip()
        if "://" in rest:
            return _url_target(rest)
        host = _CONNECTION_HOST.search(rest)
        port = _CONNECTION_PORT.search(rest)
        return (
            "url",
            host.group(1).lower().rstrip(".") if host else None,
            int(port.group(1)) if port else None,
        )
    if _REMOTE_XML.match(text):
        server = _XML_SERVER_URL.search(text)
        return _url_target(server.group(1)) if server else ("url", None, None)
    if "://" in text:
        scheme = text.split("://", 1)[0].lower()
        if scheme in {"http", "https", "ftp", "ftps"}:
            return _url_target(text)
        return ("bucket", text.split("://", 1)[1].split("/", 1)[0].lower() or None, None)
    return ("url", None, None)


def _url_target(url: str) -> tuple[str, str | None, int | None]:
    try:
        parsed = urllib.parse.urlsplit(url)
        host = parsed.hostname
        port = parsed.port
    except ValueError:
        return ("url", None, None)
    return ("url", host.lower().rstrip(".") if host else None, port)


# --------------------------------------------------------------------------------------
# Checks


def check_egress(url: str) -> None:
    """Raise :class:`EgressBlockedError` when the mode forbids a request to ``url``."""
    mode = network_mode()
    if mode == MODE_ONLINE or is_loopback_url(url):
        return
    if mode == MODE_STRICT_OFFLINE:
        raise EgressBlockedError(f"Blocked by strict offline mode: {_redact(url)}")
    try:
        parsed = urllib.parse.urlsplit(url)
        host = parsed.hostname
        port = parsed.port
    except ValueError:
        host, port = None, None
    if not host:
        raise EgressBlockedError(
            f"Blocked by institutional network policy: no host in {_redact(url)}"
        )
    # An operator who lists a LAN data server as a dataset host trusts it.
    if host_explicitly_allowed(host, port):
        return
    resolve_public_addresses(host)


def is_remote_path(path: str) -> bool:
    """Whether a dataset path would make GDAL or a reader open a network connection.

    Covers a network VSI handler anywhere in the path (also chained behind
    ``/vsizip/``-style local handlers, or in the ``/vsicurl?url=`` form), a
    ``scheme://`` URL other than ``file://``, a ``DRIVER:`` prefix of a GDAL
    driver that connects on its own (OGC services, HTTP, PostgreSQL …) and an
    inline ``<GDAL_WMS>`` service description.
    """
    text = path.strip()
    if _REMOTE_VSI.search(text) or _REMOTE_DRIVER_PREFIX.match(text) or _REMOTE_XML.match(text):
        return True
    scheme = _LEADING_SCHEME.match(text)
    return bool(scheme) and scheme.group(1).lower() not in _LOCAL_SCHEMES


def check_local_path(path: str) -> None:
    """Raise :class:`EgressBlockedError` for a remote dataset path the policy refuses.

    Strict offline refuses every remote path. Otherwise the path's host must
    be named in ``GEOLIBRE_REMOTE_DATASET_HOSTS``; with ``*`` any host passes,
    except that institutional mode still requires a public address for URLs.
    """
    if not is_remote_path(path):
        return
    if is_strict_offline():
        raise EgressBlockedError(f"Blocked by strict offline mode: remote path {_redact(path)}")
    hosts = remote_dataset_hosts()
    if not hosts:
        raise EgressBlockedError(
            f"Blocked by network policy: remote dataset {_redact(path)} "
            f"(no host is listed in {REMOTE_DATASET_HOSTS_ENV})"
        )
    kind, target, port = remote_path_target(path)
    if target is None:
        raise EgressBlockedError(
            f"Blocked by network policy: cannot tell which host {_redact(path)} reaches"
        )
    if host_explicitly_allowed(target, port):
        return
    if "*" not in hosts:
        raise EgressBlockedError(
            f"Blocked by network policy: {target} is not listed in {REMOTE_DATASET_HOSTS_ENV}"
        )
    if kind == "url" and is_institutional():
        resolve_public_addresses(target)


def apply_gdal_environment() -> None:
    """Keep GDAL's network drivers in step with the policy for this process.

    Only sets variables the operator did not set, so an explicit choice wins.
    Strict offline skips every GDAL driver that fetches on its own
    (``GDAL_SKIP``) and makes ``/vsicurl/``-style opens fail before a request
    through the extension allowlist (a path ending in ``.none`` is the one
    residual the allowlist cannot express; ``check_local_path`` refuses it
    earlier). Otherwise the ``/vsicurl/`` allowlist stays closed as long as no
    remote dataset host is trusted, so a dataset that references ``/vsicurl/``
    internally cannot make the sidecar fetch.
    """
    if is_strict_offline():
        # Network drivers off, and /vsicurl/ opens refused before any request.
        os.environ.setdefault("GDAL_SKIP", GDAL_NETWORK_DRIVERS)
        os.environ.setdefault("CPL_VSIL_CURL_ALLOWED_EXTENSIONS", "none")
        os.environ.setdefault("GDAL_HTTP_TIMEOUT", "1")
        os.environ.setdefault("GDAL_HTTP_MAX_RETRY", "0")
        os.environ.setdefault("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")
        # PROJ must not fetch grids either.
        os.environ.setdefault("PROJ_NETWORK", "OFF")
        return
    if remote_dataset_policy() == "none":
        os.environ.setdefault("CPL_VSIL_CURL_ALLOWED_EXTENSIONS", "none")
        os.environ.setdefault("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")


def _redact(url: str) -> str:
    try:
        parsed = urllib.parse.urlsplit(url)
    except ValueError:
        return url
    host = parsed.hostname or ""
    netloc = f"{host}:{parsed.port}" if parsed.port else host
    return urllib.parse.urlunsplit((parsed.scheme, netloc, parsed.path, "", ""))
