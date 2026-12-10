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
import os
import secrets
import sys
import threading
from collections import OrderedDict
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
# Chunk size for streaming a (possibly ranged) local file response.
_STREAM_CHUNK = 64 * 1024

# Maximum number of open rio_tiler.io.Reader instances retained across tokens.
_MAX_CACHED_READERS = 32


@dataclass
class _CachedReader:
    """One cached ``rio_tiler.io.Reader`` entry guarded by a per-token lock."""

    reader: Any
    path: Path
    mtime_ns: int
    size: int
    lock: threading.Lock
    closed: bool = False


_reader_cache_lock = threading.Lock()
_reader_cache: OrderedDict[str, _CachedReader] = OrderedDict()


def _close_cached_entry(entry: _CachedReader) -> None:
    """Close a cached ``Reader`` safely after acquiring its per-token lock."""
    with entry.lock:
        if entry.closed:
            return
        entry.closed = True
        try:
            entry.reader.close()
        except Exception:  # pragma: no cover - best-effort GDAL close
            pass


def _evict_cached_reader(token: str) -> None:
    """Remove and close the cached ``Reader`` for ``token``, if present."""
    with _reader_cache_lock:
        entry = _reader_cache.pop(token, None)
    if entry is not None:
        _close_cached_entry(entry)


def _close_all_cached_readers() -> None:
    """Close and clear every cached ``Reader`` instance."""
    with _reader_cache_lock:
        entries = list(_reader_cache.values())
        _reader_cache.clear()
    for entry in entries:
        _close_cached_entry(entry)


atexit.register(_close_all_cached_readers)


def _get_or_open_reader(token: str, file_path: Path, reader_cls: type[Any]) -> _CachedReader:
    """Return a cached ``Reader`` for ``token``, reopening if the file changed.

    Invalidates cached entries when ``mtime_ns`` or ``st_size`` changes, enforces
    bounded LRU capacity (closing evicted readers), and ensures concurrent tile
    requests for different tokens do not block each other while opening files.
    """
    stat = os.stat(file_path)
    mtime_ns = stat.st_mtime_ns
    size = stat.st_size

    stale: list[_CachedReader] = []
    with _reader_cache_lock:
        cached = _reader_cache.get(token)
        if cached is not None:
            if (
                cached.path == file_path
                and cached.mtime_ns == mtime_ns
                and cached.size == size
                and not cached.closed
            ):
                _reader_cache.move_to_end(token)
                return cached
            stale.append(_reader_cache.pop(token))

    for old_entry in stale:
        _close_cached_entry(old_entry)

    new_reader = reader_cls(file_path)
    new_entry = _CachedReader(
        reader=new_reader,
        path=file_path,
        mtime_ns=mtime_ns,
        size=size,
        lock=threading.Lock(),
    )

    to_close: list[_CachedReader] = []
    chosen = new_entry
    with _lock, _reader_cache_lock:
        if token not in _raster_tiles:
            # Token was unregistered while the reader was opening.
            to_close.append(new_entry)
            chosen = new_entry
        else:
            existing = _reader_cache.get(token)
            if (
                existing is not None
                and existing.path == file_path
                and existing.mtime_ns == mtime_ns
                and existing.size == size
                and not existing.closed
            ):
                _reader_cache.move_to_end(token)
                to_close.append(new_entry)
                chosen = existing
            else:
                if existing is not None:
                    to_close.append(_reader_cache.pop(token))
                _reader_cache[token] = new_entry
                _reader_cache.move_to_end(token)
                while len(_reader_cache) > _MAX_CACHED_READERS:
                    _, evicted = _reader_cache.popitem(last=False)
                    to_close.append(evicted)

    for entry in to_close:
        _close_cached_entry(entry)
    return chosen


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
        if len(matched) == 8:
            token, file_path, bands, colormap, rescale, z, x, y = matched
        else:
            token = None
            file_path, bands, colormap, rescale, z, x, y = matched
        try:
            from rio_tiler.colormap import cmap
            from rio_tiler.errors import TileOutsideBounds
            from rio_tiler.io import Reader

            image = None
            if token is not None:
                for _attempt in range(2):
                    entry = _get_or_open_reader(token, file_path, Reader)
                    with entry.lock:
                        if entry.closed:
                            continue
                        image = entry.reader.tile(x, y, z, indexes=bands)
                        break
            if image is None:
                with Reader(file_path) as source:
                    image = source.tile(x, y, z, indexes=bands)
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
            _close_all_cached_readers()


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


def register_local_file(path: str | os.PathLike[str], *, owner: str | None = None) -> str:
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
        owner: Optional owner identifier used for reference-counted cleanup.

    Returns:
        An absolute URL on the static server that serves the file.

    Raises:
        ValueError: If the path does not point to an existing file.
        RuntimeError: If the static server has not been started yet.
    """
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
        if owner is not None:
            _local_file_owners.setdefault(token, set()).add(owner)
        base = _base_url
    return f"{base}{_LOCAL_FILE_PREFIX.lstrip('/')}{token}/{quote(file_path.name)}"


def register_raster_tiles(
    path: str | os.PathLike[str],
    *,
    bands: list[int] | None = None,
    colormap: str | None = None,
    rescale: list[list[float]] | None = None,
    owner: str | None = None,
) -> str:
    """Register a raster and return a tokenized XYZ URL on the app server."""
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
        if owner is not None:
            _raster_tile_owners.setdefault(token, set()).add(owner)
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


def retain_token(kind: str, token: str, owner: str) -> None:
    """Associate ``owner`` with an existing server token for ref-counted cleanup."""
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
    evict_tile_token: str | None = None
    unregistered = False
    with _lock:
        if kind == "local":
            owners = _local_file_owners.get(token)
            if owners is not None:
                owners.discard(owner)
                if not owners:
                    del _local_file_owners[token]
                    unregistered = _local_files.pop(token, None) is not None
        elif kind == "tiles":
            owners = _raster_tile_owners.get(token)
            if owners is not None:
                owners.discard(owner)
                if not owners:
                    del _raster_tile_owners[token]
                    unregistered = _raster_tiles.pop(token, None) is not None
                    evict_tile_token = token
    if evict_tile_token is not None:
        _evict_cached_reader(evict_tile_token)
    return unregistered


def unregister_token(token: str) -> bool:
    """Unconditionally drop ``token`` from the registries and close any cached reader."""
    removed_local = False
    removed_tile = False
    with _lock:
        removed_local = _local_files.pop(token, None) is not None
        _local_file_owners.pop(token, None)
        removed_tile = _raster_tiles.pop(token, None) is not None
        _raster_tile_owners.pop(token, None)
    if removed_tile:
        _evict_cached_reader(token)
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


def stop_server() -> None:
    """Stop the singleton static server (if running) and close cached readers."""
    global _server, _base_url, _port
    with _lock:
        server = _server
        _server = None
        _base_url = None
        _port = None
        _local_files.clear()
        _local_file_owners.clear()
        _raster_tiles.clear()
        _raster_tile_owners.clear()
    if server is not None:
        server.shutdown()
        server.server_close()
    else:
        _close_all_cached_readers()


def app_port() -> int | None:
    """Return the port the static app server is listening on, if started.

    The port lets the front-end route through a host proxy (for example
    ``google.colab.kernel.proxyPort``) when the browser cannot reach the
    kernel's ``localhost`` directly.
    """
    return _port
