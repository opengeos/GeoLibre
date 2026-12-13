"""Identity-provider connections that cannot reach the server's own network.

Any signed-in user can create an organization and point its identity provider
at any URL, so unguarded IdP requests would let them probe internal services
(SSRF). The check runs on the address each socket actually connects to: the
host is resolved once, every non-public address is dropped, and the connection
goes to a checked address, so DNS cannot swap in another address between check
and connect. TLS still verifies the certificate against the URL's hostname.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import contextvars
import ipaddress
import socket
import ssl
import time
import typing
from contextlib import contextmanager
from ipaddress import IPv4Address, IPv4Network, IPv6Address, IPv6Network

import anyio
import httpcore
import httpx

# Well-known NAT64 prefix: the low 32 bits are the IPv4 destination.
_NAT64 = ipaddress.ip_network("64:ff9b::/96")

Address = IPv4Address | IPv6Address
Networks = tuple[IPv4Network | IPv6Network, ...]

_outbound_deadline: contextvars.ContextVar[float | None] = contextvars.ContextVar(
    "_outbound_deadline", default=None
)


@contextmanager
def outbound_deadline(deadline: float | None):
    """Scope a monotonic wall-clock deadline to ``GuardedBackend`` socket I/O."""
    token = _outbound_deadline.set(deadline)
    try:
        yield
    finally:
        _outbound_deadline.reset(token)


def _clamp_timeout(
    timeout: float | None,
    timeout_error: type[httpcore.TimeoutException],
) -> float | None:
    deadline = _outbound_deadline.get()
    if deadline is None:
        return timeout
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise timeout_error("request deadline exceeded")
    return remaining if timeout is None else min(timeout, remaining)


class _DeadlineNetworkStream(httpcore.NetworkStream):
    """Wrap an ``httpcore.NetworkStream`` so every socket I/O respects ``_outbound_deadline``."""

    def __init__(self, inner: httpcore.NetworkStream):
        self._inner = inner

    def read(self, max_bytes: int, timeout: float | None = None) -> bytes:
        return self._inner.read(max_bytes, timeout=_clamp_timeout(timeout, httpcore.ReadTimeout))

    def write(self, buffer: bytes, timeout: float | None = None) -> None:
        self._inner.write(buffer, timeout=_clamp_timeout(timeout, httpcore.WriteTimeout))

    def close(self) -> None:
        self._inner.close()

    def start_tls(
        self,
        ssl_context: ssl.SSLContext,
        server_hostname: str | None = None,
        timeout: float | None = None,
    ) -> httpcore.NetworkStream:
        tls_stream = self._inner.start_tls(
            ssl_context,
            server_hostname=server_hostname,
            timeout=_clamp_timeout(timeout, httpcore.ConnectTimeout),
        )
        return _DeadlineNetworkStream(tls_stream)

    def get_extra_info(self, info: str) -> typing.Any:
        return self._inner.get_extra_info(info)


class _AsyncDeadlineNetworkStream(httpcore.AsyncNetworkStream):
    """Wrap an async network stream so every socket I/O respects ``_outbound_deadline``."""

    def __init__(self, inner: httpcore.AsyncNetworkStream):
        self._inner = inner

    async def read(self, max_bytes: int, timeout: float | None = None) -> bytes:
        return await self._inner.read(
            max_bytes, timeout=_clamp_timeout(timeout, httpcore.ReadTimeout)
        )

    async def write(self, buffer: bytes, timeout: float | None = None) -> None:
        await self._inner.write(buffer, timeout=_clamp_timeout(timeout, httpcore.WriteTimeout))

    async def aclose(self) -> None:
        await self._inner.aclose()

    async def start_tls(
        self,
        ssl_context: ssl.SSLContext,
        server_hostname: str | None = None,
        timeout: float | None = None,
    ) -> httpcore.AsyncNetworkStream:
        tls_stream = await self._inner.start_tls(
            ssl_context,
            server_hostname=server_hostname,
            timeout=_clamp_timeout(timeout, httpcore.ConnectTimeout),
        )
        return _AsyncDeadlineNetworkStream(tls_stream)

    def get_extra_info(self, info: str) -> typing.Any:
        return self._inner.get_extra_info(info)


def _internal(address: Address) -> bool:
    if isinstance(address, IPv6Address):
        if address.ipv4_mapped is not None:
            return _internal(address.ipv4_mapped)
        if address in _NAT64:
            return _internal(IPv4Address(int(address) & 0xFFFFFFFF))
        # 6to4 and Teredo tunnel to an embedded IPv4 address; site-local is
        # deprecated private space that ``is_global`` misses.
        if address.sixtofour is not None or address.teredo is not None or address.is_site_local:
            return True
    # Not globally reachable covers loopback, private, link-local, CGNAT
    # (100.64.0.0/10), documentation, unspecified, and reserved ranges.
    return address.is_multicast or address.is_reserved or not address.is_global


def address_allowed(address: Address, allowed: Networks) -> bool:
    """True when *address* is public or inside an operator-allowed network."""
    forms = [address]
    if isinstance(address, IPv6Address):
        if address.ipv4_mapped is not None:
            forms.append(address.ipv4_mapped)
        elif address in _NAT64:
            # Mirror _internal: an allowed IPv4 network admits its NAT64 form too.
            forms.append(IPv4Address(int(address) & 0xFFFFFFFF))
    if any(form in network for form in forms for network in allowed):
        return True
    return not _internal(address)


def _filter_resolved_addresses(
    host: str,
    resolved: list[tuple[typing.Any, ...]],
    allowed: Networks,
) -> list[Address]:
    """Deduplicate ``getaddrinfo`` records and keep only addresses allowed by policy."""
    addresses = list(dict.fromkeys(ipaddress.ip_address(info[4][0]) for info in resolved))
    permitted = [address for address in addresses if address_allowed(address, allowed)]
    if not permitted:
        raise httpcore.ConnectError(f"{host} resolves only to blocked addresses")
    return permitted


class GuardedBackend(httpcore.NetworkBackend):
    """A network backend that connects only to addresses ``address_allowed`` accepts."""

    def __init__(self, allowed: Networks, inner: httpcore.NetworkBackend | None = None):
        self._allowed = allowed
        self._inner = inner or httpcore.SyncBackend()

    def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,
        local_address: str | None = None,
        socket_options: typing.Iterable[httpcore.SOCKET_OPTION] | None = None,
    ) -> httpcore.NetworkStream:
        # Fail fast before DNS resolution when an outbound deadline has already elapsed.
        _clamp_timeout(timeout, httpcore.ConnectTimeout)
        try:
            resolved = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise httpcore.ConnectError(f"cannot resolve {host}") from exc
        permitted = _filter_resolved_addresses(host, resolved, self._allowed)
        error: httpcore.ConnectError | httpcore.ConnectTimeout | None = None
        for address in permitted:
            try:
                effective_timeout = _clamp_timeout(timeout, httpcore.ConnectTimeout)
                stream = self._inner.connect_tcp(
                    str(address),
                    port,
                    timeout=effective_timeout,
                    local_address=local_address,
                    socket_options=socket_options,
                )
                return _DeadlineNetworkStream(stream)
            except (httpcore.ConnectError, httpcore.ConnectTimeout) as exc:
                error = exc
                deadline = _outbound_deadline.get()
                if deadline is not None and time.monotonic() >= deadline:
                    raise httpcore.ConnectTimeout("request deadline exceeded") from exc
        assert error is not None
        raise error

    def connect_unix_socket(
        self,
        path: str,
        timeout: float | None = None,
        socket_options: typing.Iterable[httpcore.SOCKET_OPTION] | None = None,
    ) -> httpcore.NetworkStream:
        raise httpcore.ConnectError("unix sockets are not allowed")

    def sleep(self, seconds: float) -> None:
        self._inner.sleep(seconds)


class AsyncGuardedBackend(httpcore.AsyncNetworkBackend):
    """Async network backend that connects only to addresses ``address_allowed`` accepts.

    Resolves DNS off the event loop once, drops non-permitted addresses, pins the
    TCP connection to a validated IP literal (preventing DNS rebinding while TLS
    still validates SNI/certificate against the original URL hostname), and clamps
    every async socket operation to ``_outbound_deadline``.
    """

    def __init__(
        self,
        allowed: Networks,
        inner: httpcore.AsyncNetworkBackend | None = None,
        *,
        max_dns_concurrency: int = 32,
    ):
        self._allowed = allowed
        self._inner = inner or httpcore.AnyIOBackend()
        self._max_dns_concurrency = max(1, max_dns_concurrency)
        self._dns_executor: concurrent.futures.ThreadPoolExecutor | None = None

    def _get_dns_executor(self) -> concurrent.futures.ThreadPoolExecutor:
        if self._dns_executor is None:
            self._dns_executor = concurrent.futures.ThreadPoolExecutor(
                max_workers=self._max_dns_concurrency,
                thread_name_prefix="egress-dns",
            )
        return self._dns_executor

    def close_dns_executor(self) -> None:
        """Shut down the bounded DNS thread pool without waiting for stuck lookups."""
        executor = self._dns_executor
        self._dns_executor = None
        if executor is not None:
            executor.shutdown(wait=False, cancel_futures=True)

    async def _resolve_host(
        self,
        host: str,
        port: int,
        timeout: float | None,
    ) -> list[tuple[typing.Any, ...]]:
        # Use a dedicated bounded ThreadPoolExecutor on asyncio so repeated DNS
        # timeouts cannot grow live resolver threads past max_dns_concurrency.
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None
        if loop is not None:
            future = loop.run_in_executor(
                self._get_dns_executor(),
                lambda: socket.getaddrinfo(host, port, type=socket.SOCK_STREAM),
            )
            if timeout is not None:
                return await asyncio.wait_for(future, timeout=timeout)
            return await future
        if timeout is not None:
            with anyio.fail_after(timeout):
                return await anyio.to_thread.run_sync(
                    lambda: socket.getaddrinfo(host, port, type=socket.SOCK_STREAM),
                    abandon_on_cancel=True,
                )
        return await anyio.to_thread.run_sync(
            lambda: socket.getaddrinfo(host, port, type=socket.SOCK_STREAM),
            abandon_on_cancel=True,
        )

    async def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: float | None = None,
        local_address: str | None = None,
        socket_options: typing.Iterable[httpcore.SOCKET_OPTION] | None = None,
    ) -> httpcore.AsyncNetworkStream:
        resolve_timeout = _clamp_timeout(timeout, httpcore.ConnectTimeout)
        try:
            resolved = await self._resolve_host(host, port, resolve_timeout)
        except TimeoutError as exc:
            raise httpcore.ConnectTimeout("request deadline exceeded") from exc
        except OSError as exc:
            raise httpcore.ConnectError(f"cannot resolve {host}") from exc
        permitted = _filter_resolved_addresses(host, resolved, self._allowed)
        error: httpcore.ConnectError | httpcore.ConnectTimeout | None = None
        for address in permitted:
            try:
                effective_timeout = _clamp_timeout(timeout, httpcore.ConnectTimeout)
                stream = await self._inner.connect_tcp(
                    str(address),
                    port,
                    timeout=effective_timeout,
                    local_address=local_address,
                    socket_options=socket_options,
                )
                return _AsyncDeadlineNetworkStream(stream)
            except (httpcore.ConnectError, httpcore.ConnectTimeout) as exc:
                error = exc
                deadline = _outbound_deadline.get()
                if deadline is not None and time.monotonic() >= deadline:
                    raise httpcore.ConnectTimeout("request deadline exceeded") from exc
        assert error is not None
        raise error

    async def connect_unix_socket(
        self,
        path: str,
        timeout: float | None = None,
        socket_options: typing.Iterable[httpcore.SOCKET_OPTION] | None = None,
    ) -> httpcore.AsyncNetworkStream:
        raise httpcore.ConnectError("unix sockets are not allowed")

    async def sleep(self, seconds: float) -> None:
        await self._inner.sleep(seconds)


class GuardedTransport(httpx.HTTPTransport):
    """``httpx.HTTPTransport`` over a pool whose connections pass ``GuardedBackend``.

    ``HTTPTransport`` accepts no network backend, so its pool is rebuilt with
    one; request mapping and error translation stay httpx's own. ``_pool`` is
    private httpx API (see docs/maintenance.md): if it disappears, building the
    transport fails instead of silently keeping the unguarded pool.
    """

    def __init__(self, ssl_context: ssl.SSLContext, allowed: Networks):
        super().__init__(verify=ssl_context, trust_env=False)
        unguarded = getattr(self, "_pool", None)
        if not isinstance(unguarded, httpcore.ConnectionPool):
            raise RuntimeError(
                "httpx.HTTPTransport no longer keeps its pool in `_pool`; "
                "the identity-provider egress guard cannot be installed"
            )
        unguarded.close()
        self._pool = httpcore.ConnectionPool(
            ssl_context=ssl_context,
            max_connections=100,
            max_keepalive_connections=20,
            keepalive_expiry=5.0,
            network_backend=GuardedBackend(allowed),
        )


class AsyncGuardedTransport(httpx.AsyncHTTPTransport):
    """``httpx.AsyncHTTPTransport`` over a pool whose connections pass ``AsyncGuardedBackend``."""

    def __init__(self, ssl_context: ssl.SSLContext, allowed: Networks):
        super().__init__(verify=ssl_context, trust_env=False)
        unguarded = getattr(self, "_pool", None)
        if not isinstance(unguarded, httpcore.AsyncConnectionPool):
            raise RuntimeError(
                "httpx.AsyncHTTPTransport no longer keeps its pool in `_pool`; "
                "the async egress guard cannot be installed"
            )
        self._backend = AsyncGuardedBackend(allowed)
        self._pool = httpcore.AsyncConnectionPool(
            ssl_context=ssl_context,
            max_connections=100,
            max_keepalive_connections=20,
            keepalive_expiry=5.0,
            network_backend=self._backend,
        )

    async def aclose(self) -> None:
        try:
            await super().aclose()
        finally:
            self._backend.close_dns_executor()
