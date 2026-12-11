"""A tiny localhost static server for the bundled GeoLibre web app.

The widget renders the full GeoLibre single-page app inside an ``<iframe>``. A
multi-chunk Vite SPA needs a real HTTP origin to resolve its dynamically
imported chunks, so the package serves the bundled ``static/app`` directory from
a background ``ThreadingHTTPServer`` bound to loopback. The server is a
process-wide singleton: every widget instance shares the one origin.

Note: because it binds to 127.0.0.1, the iframe URL is only reachable when the
browser runs on the same host as the kernel (local Jupyter, VS Code). Remote
setups reach the app a different way: Google Colab routes through its port proxy,
and JupyterHub / remote servers load the bundle from the Jupyter Server extension
in ``_extension.py`` instead of this localhost server.
"""

from __future__ import annotations

import atexit
import logging
import os
import secrets
import sys
import threading
from collections import OrderedDict, deque
from dataclasses import dataclass
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote, urlsplit

_lock = threading.Lock()
_server: ThreadingHTTPServer | None = None
_base_url: str | None = None
_port: int | None = None

# URL path prefix under which kernel-side local files (e.g. a local GeoTIFF for
# add_raster) are exposed by the static server, keyed by an unguessable token so
# only files the user explicitly registered are reachable. Trailing slash so the
# token starts immediately after it.
_LOCAL_FILE_PREFIX = "/_geolibre_local/"
_RASTER_TILE_PREFIX = "/_geolibre_tiles/"
# token -> absolute filesystem path for files registered via register_local_file.
_local_files: dict[str, Path] = {}
# token -> set of owner identifiers referencing each local-file token.
_local_file_owners: dict[str, set[str]] = {}
# token -> (path, bands, colormap, rescale) for Colab-safe XYZ rendering.
_raster_tiles: dict[
    str, tuple[Path, tuple[int, ...] | None, str | None, tuple[tuple[float, float], ...] | None]
] = {}
# token -> set of owner identifiers referencing each raster-tile token.
_raster_tile_owners: dict[str, set[str]] = {}
# Lock-free queue for GC finalizer token releases so weakref.finalize callbacks
# never acquire _lock on a thread that may already hold it.
_pending_token_releases: deque[tuple[str, str, str]] = deque()
# Chunk size for streaming a (possibly ranged) local file response.
_STREAM_CHUNK = 64 * 1024

# Maximum number of idle rio_tiler.io.Reader instances retained across all tokens.
_MAX_CACHED_READERS = 32
# Maximum number of idle Reader handles pooled per token for parallel tile reads.
_MAX_READERS_PER_TOKEN = 4


@dataclass
class _PooledReader:
    """One pooled ``rio_tiler.io.Reader`` handle checked out exclusively by one thread."""

    reader: Any
    path: Path
    mtime_ns: int
    size: int
    generation: int = 0


_reader_cache_lock = threading.Lock()
# Monotonic generation bumped when _close_cached_readers runs so late checkins close
# instead of repopulating a shut-down pool.
_reader_pool_generation = 0
# token -> list of idle _PooledReader handles, OrderedDict ordered by recency across tokens.
_reader_cache: OrderedDict[str, list[_PooledReader]] = OrderedDict()


_logger = logging.getLogger(__name__)


def _close_pooled_reader(entry: _PooledReader) -> None:
    """Close a pooled ``Reader`` instance safely."""
    try:
        close_fn = getattr(entry.reader, "close", None)
        if callable(close_fn):
            close_fn()
        else:
            exit_fn = getattr(entry.reader, "__exit__", None)
            if callable(exit_fn):
                exit_fn(None, None, None)
    except Exception as exc:  # pragma: no cover - best-effort GDAL close
        _logger.warning("Failed to close pooled raster Reader for %s: %s", entry.path, exc)


def _evict_cached_reader(token: str) -> None:
    """Remove and close all idle cached ``Reader`` handles for ``token``, if present."""
    with _reader_cache_lock:
        entries = _reader_cache.pop(token, [])
    for entry in entries:
        _close_pooled_reader(entry)


def _close_cached_readers() -> None:
    """Close and clear every idle cached ``Reader`` instance across all tokens."""
    global _reader_pool_generation
    _drain_pending_token_releases()
    with _reader_cache_lock:
        _reader_pool_generation += 1
        entries = [entry for bucket in _reader_cache.values() for entry in bucket]
        _reader_cache.clear()
    for entry in entries:
        _close_pooled_reader(entry)


atexit.register(_close_cached_readers)


def _checkout_reader(token: str, file_path: Path, reader_cls: type[Any]) -> _PooledReader:
    """Check out an idle ``Reader`` for ``token`` or open a fresh one outside the lock.

    Each checked-out handle is owned exclusively by the calling thread for the
    duration of ``reader.tile(...)``, preserving GDAL thread safety while
    allowing concurrent tile requests on the same raster to execute in parallel.
    """
    stat = os.stat(file_path)
    mtime_ns = stat.st_mtime_ns
    size = stat.st_size

    stale: list[_PooledReader] = []
    chosen: _PooledReader | None = None
    with _reader_cache_lock:
        generation = _reader_pool_generation
        bucket = _reader_cache.get(token)
        if bucket is not None:
            fresh: list[_PooledReader] = []
            for entry in bucket:
                if entry.path == file_path and entry.mtime_ns == mtime_ns and entry.size == size:
                    fresh.append(entry)
                else:
                    stale.append(entry)
            if fresh:
                chosen = fresh.pop()
                if fresh:
                    _reader_cache[token] = fresh
                    _reader_cache.move_to_end(token)
                else:
                    del _reader_cache[token]
            else:
                del _reader_cache[token]

    for old_entry in stale:
        _close_pooled_reader(old_entry)

    if chosen is not None:
        return chosen

    new_reader = reader_cls(file_path)
    return _PooledReader(
        reader=new_reader,
        path=file_path,
        mtime_ns=mtime_ns,
        size=size,
        generation=generation,
    )


def _checkin_reader(token: str, entry: _PooledReader) -> None:
    """Return a checked-out ``Reader`` to the pool, or close it if stale or over cap."""
    try:
        stat = os.stat(entry.path)
    except OSError:
        _close_pooled_reader(entry)
        return
    if stat.st_mtime_ns != entry.mtime_ns or stat.st_size != entry.size:
        _close_pooled_reader(entry)
        return

    _drain_pending_token_releases()
    to_close: list[_PooledReader] = []
    with _lock, _reader_cache_lock:
        registered = _raster_tiles.get(token)
        if (
            entry.generation != _reader_pool_generation
            or registered is None
            or registered[0] != entry.path
        ):
            to_close.append(entry)
        else:
            bucket = _reader_cache.get(token, [])
            fresh: list[_PooledReader] = []
            for existing in bucket:
                if (
                    existing.path == entry.path
                    and existing.mtime_ns == entry.mtime_ns
                    and existing.size == entry.size
                ):
                    fresh.append(existing)
                else:
                    to_close.append(existing)
            if len(fresh) >= _MAX_READERS_PER_TOKEN:
                to_close.append(entry)
                _reader_cache[token] = fresh
                _reader_cache.move_to_end(token)
            else:
                fresh.append(entry)
                _reader_cache[token] = fresh
                _reader_cache.move_to_end(token)

            total_idle = sum(len(handles) for handles in _reader_cache.values())
            while total_idle > _MAX_CACHED_READERS and _reader_cache:
                oldest_token, oldest_bucket = next(iter(_reader_cache.items()))
                to_close.append(oldest_bucket.pop(0))
                total_idle -= 1
                if not oldest_bucket:
                    del _reader_cache[oldest_token]

    for old_entry in to_close:
        _close_pooled_reader(old_entry)


class _QuietHandler(SimpleHTTPRequestHandler):
    """Serve the app bundle plus registered local files, quietly.

    Adds a ``/_geolibre_local/<token>/...`` route on top of the static app
    directory so a kernel-side file (a local GeoTIFF handed to ``add_raster``)
    can be fetched by the in-iframe app. The route honours HTTP ``Range``
    requests, which the GeoTIFF reader (``geotiff.js``) relies on for partial
    reads; the stdlib handler does not implement Range for the static tree.
    """

    def log_message(self, *args: object) -> None:  # noqa: D401 - silence logs
        pass

    def _match_local_file(self) -> Path | None:
        """Return the registered file for a ``/_geolibre_local/<token>`` request.

        Returns:
            The absolute path registered under the request's token, or ``None``
            when the path is not a local-file route or the token is unknown.
        """
        path = unquote(self.path.split("?", 1)[0].split("#", 1)[0])
        if not path.startswith(_LOCAL_FILE_PREFIX):
            return None
        token = path[len(_LOCAL_FILE_PREFIX) :].split("/", 1)[0]
        with _lock:
            return _local_files.get(token)

    def _serve_local_file(self, file_path: Path, *, head_only: bool) -> None:
        """Serve a registered local file, honouring a single-range ``Range`` header.

        Args:
            file_path: Absolute path of the registered file to serve.
            head_only: When True, send headers only (a HEAD request).
        """
        try:
            handle = open(file_path, "rb")  # noqa: SIM115 - closed in finally
        except OSError:
            self.send_error(404, "File not found")
            return
        try:
            size = os.fstat(handle.fileno()).st_size
            start, end, status = 0, size - 1, 200
            range_header = self.headers.get("Range")
            # Set only once a range actually parses, so an unparsable unit
            # (e.g. "items=0-1") does not attach a Content-Range to the
            # full-file 200 it falls back to.
            range_matched = False
            if range_header and range_header.startswith("bytes="):
                parsed = self._parse_single_range(range_header, size)
                if parsed is None:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.end_headers()
                    return
                start, end = parsed
                range_matched = True
                status = 206
            length = end - start + 1
            self.send_response(status)
            self.send_header("Content-Type", self.guess_type(str(file_path)))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(length))
            # Same-origin in local Jupyter/VS Code; the wildcard keeps the fetch
            # working if the app is served from a different origin (the file
            # server is loopback-only and serves only registered tokens).
            self.send_header("Access-Control-Allow-Origin", "*")
            if range_matched:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()
            if head_only:
                return
            handle.seek(start)
            remaining = length
            while remaining > 0:
                chunk = handle.read(min(_STREAM_CHUNK, remaining))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)
        finally:
            handle.close()

    def _match_raster_tile(
        self,
    ) -> (
        tuple[
            str,
            Path,
            tuple[int, ...] | None,
            str | None,
            tuple[tuple[float, float], ...] | None,
            int,
            int,
            int,
        ]
        | None
    ):
        """Resolve a tokenized ``z/x/y.png`` request to its raster settings."""
        path = unquote(urlsplit(self.path).path)
        if not path.startswith(_RASTER_TILE_PREFIX):
            return None
        parts = path[len(_RASTER_TILE_PREFIX) :].split("/")
        if len(parts) != 4 or not parts[3].endswith(".png"):
            return None
        token, z_raw, x_raw, y_raw = parts
        try:
            z, x, y = int(z_raw), int(x_raw), int(y_raw[:-4])
        except ValueError:
            return None
        with _lock:
            registered = _raster_tiles.get(token)
        if registered is None:
            return None
        return (token, *registered, z, x, y)

    def _serve_raster_tile(self, matched: tuple, *, head_only: bool) -> None:
        """Render one PNG tile from a registered kernel-side raster."""
        token, file_path, bands, colormap, rescale, z, x, y = matched
        try:
            from rio_tiler.colormap import cmap
            from rio_tiler.errors import TileOutsideBounds
            from rio_tiler.io import Reader

            entry = _checkout_reader(token, file_path, Reader)
            try:
                image = entry.reader.tile(x, y, z, indexes=bands)
            except TileOutsideBounds:
                _checkin_reader(token, entry)
                raise
            except Exception:
                _close_pooled_reader(entry)
                raise
            _checkin_reader(token, entry)
            if rescale:
                image.rescale(rescale)
            color_map = cmap.get(colormap) if colormap and len(image.data) == 1 else None
            payload = image.render(img_format="PNG", colormap=color_map)
        except ImportError:
            self.send_error(500, "rio-tiler is required for Colab raster tiles")
            return
        except TileOutsideBounds:
            self.send_response(204)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            return
        except Exception as exc:  # pragma: no cover - rio-tiler error text varies
            self.send_error(500, f"Could not render raster tile: {exc}")
            return
        self.send_response(200)
        self.send_header("Content-Type", "image/png")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        if not head_only:
            self.wfile.write(payload)

    @staticmethod
    def _parse_single_range(range_header: str, size: int) -> tuple[int, int] | None:
        """Parse the first byte range of a ``Range: bytes=`` header.

        Args:
            range_header: The raw ``Range`` header value (``bytes=...``).
            size: Total size of the file in bytes.

        Returns:
            A ``(start, end)`` inclusive byte range clamped to the file, or
            ``None`` if the range is unsatisfiable (caller should reply 416).
        """
        spec = range_header.split("=", 1)[1].split(",", 1)[0].strip()
        first, _, last = spec.partition("-")
        try:
            if first == "":
                # Suffix range "-N": the final N bytes.
                length = int(last)
                if length <= 0:
                    return None
                start = max(0, size - length)
                end = size - 1
            else:
                start = int(first)
                end = int(last) if last else size - 1
        except ValueError:
            return None
        if start > end or start >= size:
            return None
        return start, min(end, size - 1)

    def do_GET(self) -> None:  # noqa: N802 - http.server naming
        tile = self._match_raster_tile()
        if tile is not None:
            self._serve_raster_tile(tile, head_only=False)
            return
        matched = self._match_local_file()
        if matched is not None:
            self._serve_local_file(matched, head_only=False)
            return
        super().do_GET()

    def do_HEAD(self) -> None:  # noqa: N802 - http.server naming
        tile = self._match_raster_tile()
        if tile is not None:
            self._serve_raster_tile(tile, head_only=True)
            return
        matched = self._match_local_file()
        if matched is not None:
            self._serve_local_file(matched, head_only=True)
            return
        super().do_HEAD()

    def do_OPTIONS(self) -> None:  # noqa: N802 - http.server naming
        # Modern browsers treat a simple ``Range: bytes=…`` as a CORS-safelisted
        # request header (no preflight), but answer OPTIONS anyway so older
        # browsers / proxies that do preflight the ranged COG fetch don't get the
        # stdlib's 501 and silently fail to render the local raster.
        self.send_response(200)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Range")
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        self.send_header("Content-Length", "0")
        self.end_headers()


class _QuietServer(ThreadingHTTPServer):
    """A server that swallows the broken-pipe noise of early-closed requests.

    Browsers routinely abort asset requests (e.g. on reload), which would
    otherwise print connection-reset tracebacks into the notebook/kernel log.
    """

    daemon_threads = True

    def handle_error(self, request: object, client_address: object) -> None:
        # Silently discard connection resets and broken pipes; these are
        # expected when browsers abort in-flight asset requests. Any other
        # exception is a genuine handler bug, so surface it as usual.
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionResetError, BrokenPipeError)):
            return
        super().handle_error(request, client_address)

    def server_close(self) -> None:
        try:
            super().server_close()
        finally:
            _close_cached_readers()


def ensure_bundle(static_dir: Path) -> None:
    """Verify the bundled app is present, raising a helpful error if not.

    Args:
        static_dir: Directory expected to contain the built app
            (``index.html`` and its assets).

    Raises:
        FileNotFoundError: If ``index.html`` is missing from ``static_dir``.
    """
    if not (static_dir / "index.html").is_file():
        raise FileNotFoundError(
            f"The bundled GeoLibre app was not found at {static_dir}. "
            "Reinstall the geolibre wheel, or run `npm run build:embed` from a "
            "checkout of the GeoLibre repository."
        )


def serve_app(static_dir: Path) -> str:
    """Start (once) the static server for ``static_dir`` and return its base URL.

    Args:
        static_dir: Directory containing the built app (``index.html`` etc.).
            On the second and subsequent calls this argument is ignored; the
            singleton server started by the first call is reused.

    Returns:
        The base URL of the running server, ending with ``/``.

    Raises:
        FileNotFoundError: If the bundled app is not present.
    """
    global _server, _base_url, _port

    with _lock:
        # _base_url, _server, and _port are always set together, so one check
        # covers all three. Validate the bundle only at first boot; later calls
        # reuse the running server regardless of `static_dir`, so a subsequently
        # missing/different path 404s rather than raising (acceptable: the
        # singleton always serves the same `_STATIC_APP` directory).
        if _base_url is None:
            ensure_bundle(static_dir)
            handler = partial(_QuietHandler, directory=str(static_dir))
            server = _QuietServer(("127.0.0.1", 0), handler)
            thread = threading.Thread(
                target=server.serve_forever,
                name="geolibre-static-server",
                daemon=True,
            )
            thread.start()
            host, port = server.server_address[:2]
            _server = server
            _base_url = f"http://{host}:{port}/"
            _port = port
        return _base_url


def register_local_file(path: str | os.PathLike[str]) -> str:
    """Register a kernel-side local file and return a URL the app can fetch.

    The bundled static server gains a ``/_geolibre_local/<token>/<name>`` route
    backed by ``path``, so the in-iframe app can read a file that lives on the
    kernel host (for example a local GeoTIFF passed to ``add_raster``). The token
    is unguessable and lives only for this kernel session, so the URL is not
    durable: a project saved with such a URL will 404 when reopened later.

    The static server must already be running (the :class:`~geolibre.Map`
    constructor starts it). The URL is only reachable when the browser runs on
    the same host as the kernel (local Jupyter, VS Code), matching the static
    server's loopback binding.

    Args:
        path: Filesystem path to the file to serve.

    Returns:
        An absolute URL on the static server that serves the file.

    Raises:
        ValueError: If the path does not point to an existing file.
        RuntimeError: If the static server has not been started yet.
    """
    _drain_pending_token_releases()
    file_path = Path(path).expanduser().resolve()
    if not file_path.is_file():
        raise ValueError(f"Local file not found: {path}")
    with _lock:
        if _base_url is None:
            raise RuntimeError("The GeoLibre static server is not running; create a Map first.")
        # Reuse an existing token for the same file so repeated add_raster calls
        # in a long-running notebook don't grow the registry without bound.
        token = next(
            (tok for tok, registered in _local_files.items() if registered == file_path),
            None,
        )
        if token is None:
            token = secrets.token_urlsafe(16)
            _local_files[token] = file_path
        base = _base_url
    return f"{base}{_LOCAL_FILE_PREFIX.lstrip('/')}{token}/{quote(file_path.name)}"


def register_raster_tiles(
    path: str | os.PathLike[str],
    *,
    bands: list[int] | None = None,
    colormap: str | None = None,
    rescale: list[list[float]] | None = None,
) -> str:
    """Register a raster and return a tokenized XYZ URL on the app server."""
    _drain_pending_token_releases()
    file_path = Path(path).expanduser().resolve()
    if not file_path.is_file():
        raise ValueError(f"Local file not found: {path}")
    normalized_bands = tuple(bands) if bands else None
    normalized_rescale = tuple(tuple(pair) for pair in rescale) if rescale else None
    settings = (file_path, normalized_bands, colormap, normalized_rescale)
    with _lock:
        if _base_url is None:
            raise RuntimeError("The GeoLibre static server is not running; create a Map first.")
        token = next(
            (tok for tok, registered in _raster_tiles.items() if registered == settings), None
        )
        if token is None:
            token = secrets.token_urlsafe(16)
            _raster_tiles[token] = settings
        base = _base_url
    return f"{base}{_RASTER_TILE_PREFIX.lstrip('/')}{token}/{{z}}/{{x}}/{{y}}.png"


def extract_server_token(url: Any) -> tuple[str, str] | None:
    """Extract ``(kind, token)`` from a local-file or raster-tile server URL.

    Returns:
        ``("local", token)``, ``("tiles", token)``, or ``None`` if ``url`` is
        not a tokenized GeoLibre server route.
    """
    if not isinstance(url, str):
        return None
    path = unquote(urlsplit(url).path)
    if path.startswith(_LOCAL_FILE_PREFIX):
        token = path[len(_LOCAL_FILE_PREFIX) :].split("/", 1)[0]
        return ("local", token) if token else None
    if path.startswith(_RASTER_TILE_PREFIX):
        token = path[len(_RASTER_TILE_PREFIX) :].split("/", 1)[0]
        return ("tiles", token) if token else None
    return None


def queue_token_release(kind: str, token: str, owner: str) -> None:
    """Enqueue an owner release without acquiring locks (safe from GC finalizers)."""
    _pending_token_releases.append((kind, token, owner))


def _drain_pending_token_releases() -> None:
    """Apply any queued finalizer token releases and evict newly unowned tile readers."""
    if not _pending_token_releases:
        return
    pending: list[tuple[str, str, str]] = []
    while True:
        try:
            pending.append(_pending_token_releases.popleft())
        except IndexError:
            break
    if not pending:
        return
    evicted_readers: list[_PooledReader] = []
    with _lock, _reader_cache_lock:
        for kind, token, owner in pending:
            if kind == "local":
                owners = _local_file_owners.get(token)
                if owners is not None:
                    owners.discard(owner)
                    if not owners:
                        _local_files.pop(token, None)
                        _local_file_owners.pop(token, None)
            elif kind == "tiles":
                owners = _raster_tile_owners.get(token)
                if owners is not None:
                    owners.discard(owner)
                    if not owners:
                        if _raster_tiles.pop(token, None) is not None:
                            evicted_readers.extend(_reader_cache.pop(token, []))
                        _raster_tile_owners.pop(token, None)
    for entry in evicted_readers:
        _close_pooled_reader(entry)


def retain_token(kind: str, token: str, owner: str) -> None:
    """Associate ``owner`` with an existing server token for ref-counted cleanup."""
    _drain_pending_token_releases()
    with _lock:
        if kind == "local" and token in _local_files:
            _local_file_owners.setdefault(token, set()).add(owner)
        elif kind == "tiles" and token in _raster_tiles:
            _raster_tile_owners.setdefault(token, set()).add(owner)


def release_token(kind: str, token: str, owner: str) -> bool:
    """Release ``owner`` from a token, unregistering it when no owners remain.

    Returns:
        ``True`` if the token was unregistered because its last owner left.
    """
    _drain_pending_token_releases()
    removed_local = False
    removed_tile = False
    evicted_readers: list[_PooledReader] = []
    with _lock, _reader_cache_lock:
        if kind == "local":
            owners = _local_file_owners.get(token)
            if owners is not None:
                owners.discard(owner)
                if not owners:
                    removed_local = _local_files.pop(token, None) is not None
                    _local_file_owners.pop(token, None)
        elif kind == "tiles":
            owners = _raster_tile_owners.get(token)
            if owners is not None:
                owners.discard(owner)
                if not owners:
                    removed_tile = _raster_tiles.pop(token, None) is not None
                    _raster_tile_owners.pop(token, None)
                    if removed_tile:
                        evicted_readers.extend(_reader_cache.pop(token, []))
    for entry in evicted_readers:
        _close_pooled_reader(entry)
    return removed_local or removed_tile


def unregister_token(token: str, *, kind: str | None = None, only_if_unowned: bool = False) -> bool:
    """Drop ``token`` from the registries and close any cached readers."""
    _drain_pending_token_releases()
    removed_local = False
    removed_tile = False
    evicted_readers: list[_PooledReader] = []
    with _lock, _reader_cache_lock:
        if kind in (None, "local") and (not only_if_unowned or not _local_file_owners.get(token)):
            removed_local = _local_files.pop(token, None) is not None
            _local_file_owners.pop(token, None)
        if kind in (None, "tiles") and (not only_if_unowned or not _raster_tile_owners.get(token)):
            removed_tile = _raster_tiles.pop(token, None) is not None
            _raster_tile_owners.pop(token, None)
            if removed_tile:
                evicted_readers.extend(_reader_cache.pop(token, []))
    for entry in evicted_readers:
        _close_pooled_reader(entry)
    return removed_local or removed_tile


def unregister_local_file(path: str | os.PathLike[str]) -> None:
    """Drop the registration for ``path``, if it has one.

    The counterpart of :func:`register_local_file`, so a caller that owns the
    file's lifetime (``Map`` deleting a GeoTIFF it materialized from an xarray
    object) can also drop the token instead of leaving a dead entry behind. Each
    materialization writes to a fresh temporary path, so without this the
    registry (which ``register_local_file`` scans linearly to dedup) would grow
    for the life of the kernel.

    Args:
        path: A path previously passed to :func:`register_local_file`. It is
            resolved the same way, so the caller can pass what it handed in.
            A path that is not registered is ignored.
    """
    _drain_pending_token_releases()
    try:
        file_path = Path(path).expanduser().resolve()
    except OSError:  # pragma: no cover - best-effort during interpreter exit
        return
    tile_tokens_to_evict: list[str] = []
    with _lock:
        for token, registered in list(_local_files.items()):
            if registered == file_path:
                del _local_files[token]
                _local_file_owners.pop(token, None)
        for token, registered in list(_raster_tiles.items()):
            if registered[0] == file_path:
                del _raster_tiles[token]
                _raster_tile_owners.pop(token, None)
                tile_tokens_to_evict.append(token)
    for token in tile_tokens_to_evict:
        _evict_cached_reader(token)


def app_port() -> int | None:
    """Return the port the static app server is listening on, if started.

    The port lets the front-end route through a host proxy (for example
    ``google.colab.kernel.proxyPort``) when the browser cannot reach the
    kernel's ``localhost`` directly.
    """
    return _port
