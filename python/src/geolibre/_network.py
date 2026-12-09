"""Shared public-only IP-pinning, no-proxy HTTP(S) transport helpers.

Used by both :mod:`geolibre.project.fetch` (synchronous ``urllib`` opener with
pinned TCP connections and proxies disabled) and :mod:`geolibre.mcp.network`
(async ``httpcore`` backend), so both paths enforce the same public-address
policy without requiring the optional ``mcp`` or ``httpcore`` extras for core
``geolibre`` usage.
"""

from __future__ import annotations

import http.client
import ipaddress
import socket
import ssl
from typing import Any, Callable, Iterable
from urllib.request import (
    HTTPDefaultErrorHandler,
    HTTPErrorProcessor,
    HTTPHandler,
    HTTPRedirectHandler,
    HTTPSHandler,
    OpenerDirector,
    ProxyHandler,
    UnknownHandler,
)

NAT64_WELL_KNOWN = ipaddress.IPv6Network("64:ff9b::/96")
NAT64_LOCAL = ipaddress.IPv6Network("64:ff9b:1::/48")


class NonPublicAddressError(ValueError):
    """Raised when a host resolves to a non-public IP address."""

    def __init__(
        self,
        address: ipaddress.IPv4Address | ipaddress.IPv6Address,
        message: str | None = None,
    ) -> None:
        self.address = address
        super().__init__(message or f"Refusing to connect to a non-public address ({address})")


def is_public_ip(address: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """Return True only for globally routable unicast IP addresses."""
    if isinstance(address, ipaddress.IPv6Address):
        if address.ipv4_mapped is not None:
            return is_public_ip(address.ipv4_mapped)
        if address in NAT64_WELL_KNOWN:
            return is_public_ip(ipaddress.IPv4Address(int(address) & 0xFFFFFFFF))
        if (
            address in NAT64_LOCAL
            or address.sixtofour is not None
            or address.teredo is not None
            or address.is_site_local
        ):
            return False
        # ISATAP embeds an IPv4 address in the interface identifier.
        if int(address) & 0xFFFFFFFF00000000 in {0x00005EFE00000000, 0x02005EFE00000000}:
            return False
    return address.is_global and not address.is_multicast and not address.is_reserved


def extract_public_addresses(
    records: Iterable[tuple[Any, ...]],
    *,
    error_context: str = "",
) -> list[ipaddress.IPv4Address | ipaddress.IPv6Address]:
    """Validate and deduplicate IP addresses returned by ``getaddrinfo``.

    Every resolved address must be globally routable; if any address is
    non-public or the record list is empty, this fails closed.

    Args:
        records: Iterable of ``getaddrinfo`` result tuples.
        error_context: Optional redacted URL or host label for error messages.

    Returns:
        Deduplicated list of checked public IP address objects.

    Raises:
        NonPublicAddressError: If any resolved IP is not globally routable.
        ValueError: If no addresses were resolved.
    """
    addresses: list[ipaddress.IPv4Address | ipaddress.IPv6Address] = []
    seen: set[ipaddress.IPv4Address | ipaddress.IPv6Address] = set()
    suffix = f": {error_context}" if error_context else ""
    for row in records:
        raw_ip = str(row[4][0]).split("%", 1)[0]
        address = ipaddress.ip_address(raw_ip)
        if not is_public_ip(address):
            raise NonPublicAddressError(
                address,
                f"Refusing to fetch from a non-public address ({address}){suffix}",
            )
        if address not in seen:
            seen.add(address)
            addresses.append(address)
    if not addresses:
        raise ValueError(f"Could not resolve host{suffix}")
    return addresses


def resolve_public_addresses(
    host: str,
    port: int | None = None,
    *,
    getaddrinfo: Callable[..., Any] = socket.getaddrinfo,
    error_context: str = "",
) -> list[ipaddress.IPv4Address | ipaddress.IPv6Address]:
    """Resolve ``host`` once and verify every address is globally routable.

    Args:
        host: Hostname or IP literal to resolve.
        port: Optional TCP port passed to ``getaddrinfo``.
        getaddrinfo: Resolver callable (defaults to :func:`socket.getaddrinfo`).
        error_context: Optional redacted URL label for error messages.

    Returns:
        Deduplicated list of checked public IP address objects.

    Raises:
        NonPublicAddressError: If any address is non-public.
        ValueError: If DNS resolution fails or returns no addresses.
    """
    suffix = f": {error_context}" if error_context else ""
    try:
        records = getaddrinfo(host, port)
    except socket.gaierror as exc:
        raise ValueError(f"Could not resolve host for URL{suffix}") from exc
    return extract_public_addresses(records, error_context=error_context)


def _connect_pinned_addresses(
    host: str,
    port: int,
    timeout: Any,
    source_address: Any,
    *,
    getaddrinfo: Callable[..., Any],
    create_connection: Callable[..., socket.socket],
) -> socket.socket:
    """Resolve ``host`` once, check all IPs, and connect directly to a checked IP."""
    addresses = resolve_public_addresses(host, port, getaddrinfo=getaddrinfo)
    last_error: OSError | None = None
    for address in addresses:
        try:
            return create_connection((str(address), port), timeout, source_address)
        except OSError as exc:
            last_error = exc
    if last_error is not None:
        raise last_error
    raise OSError(f"Could not connect to {host}:{port}")


class PinnedHTTPConnection(http.client.HTTPConnection):
    """HTTPConnection that resolves once and connects strictly to checked public IPs."""

    def __init__(
        self,
        host: str,
        port: int | None = None,
        timeout: Any = socket._GLOBAL_DEFAULT_TIMEOUT,
        source_address: tuple[str, int] | None = None,
        blocksize: int = 8192,
        *,
        getaddrinfo: Callable[..., Any] | None = None,
        create_connection: Callable[..., socket.socket] | None = None,
    ) -> None:
        super().__init__(
            host,
            port=port,
            timeout=timeout,
            source_address=source_address,
            blocksize=blocksize,
        )
        self._pinned_getaddrinfo = getaddrinfo or socket.getaddrinfo
        self._pinned_create_connection = create_connection or socket.create_connection

    def connect(self) -> None:
        """Connect to a checked public IP while keeping ``self.host`` for the Host header."""
        self.sock = _connect_pinned_addresses(
            self.host,
            self.port,
            self.timeout,
            self.source_address,
            getaddrinfo=self._pinned_getaddrinfo,
            create_connection=self._pinned_create_connection,
        )


class PinnedHTTPSConnection(http.client.HTTPSConnection):
    """HTTPSConnection that pins TCP to a checked public IP while keeping SNI and Host."""

    def __init__(
        self,
        host: str,
        port: int | None = None,
        *,
        timeout: Any = socket._GLOBAL_DEFAULT_TIMEOUT,
        source_address: tuple[str, int] | None = None,
        context: ssl.SSLContext | None = None,
        blocksize: int = 8192,
        getaddrinfo: Callable[..., Any] | None = None,
        create_connection: Callable[..., socket.socket] | None = None,
    ) -> None:
        super().__init__(
            host,
            port=port,
            timeout=timeout,
            source_address=source_address,
            context=context or ssl.create_default_context(),
            blocksize=blocksize,
        )
        self._pinned_getaddrinfo = getaddrinfo or socket.getaddrinfo
        self._pinned_create_connection = create_connection or socket.create_connection

    def connect(self) -> None:
        """Connect to a checked public IP and wrap TLS with ``server_hostname=self.host``."""
        raw_sock = _connect_pinned_addresses(
            self.host,
            self.port,
            self.timeout,
            self.source_address,
            getaddrinfo=self._pinned_getaddrinfo,
            create_connection=self._pinned_create_connection,
        )
        try:
            self.sock = self._context.wrap_socket(raw_sock, server_hostname=self.host)
        except BaseException:
            raw_sock.close()
            raise


class PinnedHTTPHandler(HTTPHandler):
    """urllib HTTPHandler backed by :class:`PinnedHTTPConnection`."""

    def __init__(
        self,
        debuglevel: int = 0,
        *,
        getaddrinfo: Callable[..., Any] | None = None,
        create_connection: Callable[..., socket.socket] | None = None,
    ) -> None:
        super().__init__(debuglevel=debuglevel)
        self._getaddrinfo = getaddrinfo
        self._create_connection = create_connection

    def _connection_factory(self, host: str, **kwargs: Any) -> PinnedHTTPConnection:
        return PinnedHTTPConnection(
            host,
            getaddrinfo=self._getaddrinfo,
            create_connection=self._create_connection,
            **kwargs,
        )

    def http_open(self, req: Any) -> http.client.HTTPResponse:
        return self.do_open(self._connection_factory, req)


class PinnedHTTPSHandler(HTTPSHandler):
    """urllib HTTPSHandler backed by :class:`PinnedHTTPSConnection`."""

    def __init__(
        self,
        debuglevel: int = 0,
        context: ssl.SSLContext | None = None,
        *,
        getaddrinfo: Callable[..., Any] | None = None,
        create_connection: Callable[..., socket.socket] | None = None,
    ) -> None:
        super().__init__(debuglevel=debuglevel, context=context or ssl.create_default_context())
        self._getaddrinfo = getaddrinfo
        self._create_connection = create_connection

    def _connection_factory(self, host: str, **kwargs: Any) -> PinnedHTTPSConnection:
        return PinnedHTTPSConnection(
            host,
            getaddrinfo=self._getaddrinfo,
            create_connection=self._create_connection,
            **kwargs,
        )

    def https_open(self, req: Any) -> http.client.HTTPResponse:
        return self.do_open(self._connection_factory, req, context=self._context)


def build_pinned_opener(
    *,
    redirect_handler: HTTPRedirectHandler | None = None,
    getaddrinfo: Callable[..., Any] | None = None,
    create_connection: Callable[..., socket.socket] | None = None,
    ssl_context: ssl.SSLContext | None = None,
) -> OpenerDirector:
    """Build a no-proxy, IP-pinning HTTP/HTTPS-only ``OpenerDirector``.

    Proxies from environment variables or OS settings are disabled via
    ``ProxyHandler({})``, non-HTTP(S) handlers (``file://``, ``ftp://``,
    ``data:``) are omitted, and every TCP connection resolves DNS once and
    connects directly to a verified public IP while preserving the original
    ``Host`` header and TLS SNI hostname.
    """
    opener = OpenerDirector()
    handlers: list[Any] = [
        ProxyHandler({}),
        UnknownHandler(),
        PinnedHTTPHandler(getaddrinfo=getaddrinfo, create_connection=create_connection),
        PinnedHTTPSHandler(
            context=ssl_context,
            getaddrinfo=getaddrinfo,
            create_connection=create_connection,
        ),
        HTTPDefaultErrorHandler(),
        HTTPErrorProcessor(),
    ]
    if redirect_handler is not None:
        handlers.append(redirect_handler)
    for handler in handlers:
        opener.add_handler(handler)
    return opener
