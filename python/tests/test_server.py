"""Tests for the static server's kernel-side local-file route (Range support).

The route backs add_raster's local-GeoTIFF support: the in-iframe GeoTIFF
reader needs HTTP Range, which the stdlib static handler does not implement.
"""

from __future__ import annotations

import urllib.error
import urllib.request
from pathlib import Path

import pytest

from geolibre import _server


@pytest.fixture
def served(tmp_path, monkeypatch):
    """Boot the static server against a stub bundle and yield helpers.

    Resets the module-level server singleton so the test owns a fresh server,
    then registers a known-content file and yields its URL plus the payload.
    The server is shut down on teardown so its background thread/socket does not
    leak across the suite.
    """
    # Force a fresh singleton: other tests/imports may have started one already.
    monkeypatch.setattr(_server, "_server", None)
    monkeypatch.setattr(_server, "_base_url", None)
    monkeypatch.setattr(_server, "_port", None)
    monkeypatch.setattr(_server, "_local_files", {})
    monkeypatch.setattr(_server, "_local_file_owners", {})
    monkeypatch.setattr(_server, "_raster_tiles", {})
    monkeypatch.setattr(_server, "_raster_tile_owners", {})
    monkeypatch.setattr(_server, "_reader_cache", _server.OrderedDict())

    bundle = tmp_path / "app"
    bundle.mkdir()
    (bundle / "index.html").write_text("<html></html>", encoding="utf-8")
    _server.serve_app(bundle)

    payload = bytes(range(256)) * 40  # 10_240 deterministic bytes
    raster = tmp_path / "dem.tif"
    raster.write_bytes(payload)
    url = _server.register_local_file(raster)
    try:
        yield url, payload
    finally:
        # serve_app set the module-level singleton to this test's server; stop it
        # before monkeypatch restores the originals.
        server = _server._server
        if server is not None:
            server.shutdown()
            server.server_close()


def _get(url, headers=None):
    request = urllib.request.Request(url, headers=headers or {})
    with urllib.request.urlopen(request, timeout=5) as response:  # noqa: S310 - loopback
        return response.status, dict(response.headers), response.read()


def test_full_get_returns_whole_file(served):
    url, payload = served
    status, headers, body = _get(url)
    assert status == 200
    assert body == payload
    assert headers["Accept-Ranges"] == "bytes"


def test_range_request_returns_206_slice(served):
    url, payload = served
    status, headers, body = _get(url, {"Range": "bytes=100-199"})
    assert status == 206
    assert headers["Content-Range"] == f"bytes 100-199/{len(payload)}"
    assert body == payload[100:200]


def test_suffix_range(served):
    url, payload = served
    status, _headers, body = _get(url, {"Range": "bytes=-50"})
    assert status == 206
    assert body == payload[-50:]


def test_open_ended_range(served):
    url, payload = served
    status, headers, body = _get(url, {"Range": "bytes=10200-"})
    assert status == 206
    assert headers["Content-Range"] == f"bytes 10200-{len(payload) - 1}/{len(payload)}"
    assert body == payload[10200:]


def test_non_bytes_range_unit_serves_the_whole_file(served):
    """An unparsable range unit falls back to a plain 200, with no Content-Range."""
    status, headers, body = _get(served[0], {"Range": "items=0-99"})
    assert status == 200
    assert body == served[1]
    # Content-Range belongs on 206/416 only; emitting it here would contradict
    # the full-file body.
    assert "Content-Range" not in headers


def test_unsatisfiable_range_returns_416(served):
    url, payload = served
    with pytest.raises(urllib.error.HTTPError) as excinfo:
        _get(url, {"Range": "bytes=999999-"})
    assert excinfo.value.code == 416
    assert excinfo.value.headers["Content-Range"] == f"bytes */{len(payload)}"


def test_unknown_token_404s(served):
    url, _payload = served
    base = url.split("/_geolibre_local/", 1)[0]
    with pytest.raises(urllib.error.HTTPError) as excinfo:
        _get(f"{base}/_geolibre_local/deadbeeftoken/x.tif")
    assert excinfo.value.code == 404


def test_register_same_file_reuses_token(served):
    url, _payload = served
    # Re-registering the same file returns the identical URL (no registry growth).
    path = url.split("/_geolibre_local/", 1)[1].split("/", 1)[0]
    again = _server.register_local_file(
        next(p for tok, p in _server._local_files.items() if tok == path)
    )
    assert again == url
    assert len(_server._local_files) == 1


def test_registered_raster_tile_returns_png(served, tmp_path):
    rasterio = pytest.importorskip("rasterio")
    pytest.importorskip("rio_tiler")
    np = pytest.importorskip("numpy")
    from rasterio.transform import from_bounds

    raster = tmp_path / "world.tif"
    with rasterio.open(
        raster,
        "w",
        driver="GTiff",
        width=8,
        height=8,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_bounds(-180, -85, 180, 85, 8, 8),
    ) as dst:
        dst.write(np.arange(64, dtype="float32").reshape(1, 8, 8))

    template = _server.register_raster_tiles(raster, bands=[1], colormap="turbo", rescale=[[0, 63]])
    status, headers, body = _get(template.format(z=0, x=0, y=0))
    assert status == 200
    assert headers["Content-Type"] == "image/png"
    assert body.startswith(b"\x89PNG\r\n\x1a\n")


def test_unregister_local_file_drops_the_token(served, tmp_path):
    url, _payload = served
    assert len(_server._local_files) == 1
    registered = next(iter(_server._local_files.values()))

    _server.unregister_local_file(registered)
    assert _server._local_files == {}

    # The route is gone once the token is dropped.
    with pytest.raises(urllib.error.HTTPError) as excinfo:
        _get(url)
    assert excinfo.value.code == 404


def test_unregister_unknown_file_is_a_no_op(served, tmp_path):
    _server.unregister_local_file(tmp_path / "never-registered.tif")
    assert len(_server._local_files) == 1


def test_options_preflight_allows_range(served):
    url, _payload = served
    request = urllib.request.Request(url, method="OPTIONS")
    with urllib.request.urlopen(request, timeout=5) as response:  # noqa: S310 - loopback
        assert response.status == 200
        assert response.headers["Access-Control-Allow-Origin"] == "*"
        assert "Range" in response.headers["Access-Control-Allow-Headers"]


def test_register_missing_file_raises(served):
    with pytest.raises(ValueError, match="not found"):
        _server.register_local_file(Path("/no/such/raster.tif"))


def test_register_requires_running_server(monkeypatch, tmp_path):
    monkeypatch.setattr(_server, "_base_url", None)
    existing = tmp_path / "f.tif"
    existing.write_bytes(b"x")
    with pytest.raises(RuntimeError, match="not running"):
        _server.register_local_file(existing)


def _write_test_geotiff(path: Path, value: float = 1.0, width: int = 8) -> None:
    rasterio = pytest.importorskip("rasterio")
    np = pytest.importorskip("numpy")
    from rasterio.transform import from_bounds

    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=width,
        height=8,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_bounds(-180, -85, 180, 85, width, 8),
    ) as dst:
        dst.write(np.full((1, 8, width), value, dtype="float32"))


def test_reader_cache_reuses_instance_and_invalidates_on_file_change(served, tmp_path, monkeypatch):
    pytest.importorskip("rasterio")
    rio_io = pytest.importorskip("rio_tiler.io")
    real_reader = rio_io.Reader
    opened: list[object] = []
    closed: list[object] = []

    class TrackingReader:
        def __init__(self, path):
            self._inner = real_reader(path)
            opened.append(self)

        def tile(self, *args, **kwargs):
            return self._inner.tile(*args, **kwargs)

        def close(self):
            closed.append(self)
            self._inner.close()

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            self.close()

    monkeypatch.setattr(rio_io, "Reader", TrackingReader)

    raster = tmp_path / "cached.tif"
    _write_test_geotiff(raster, value=10.0)
    template = _server.register_raster_tiles(raster, bands=[1], colormap="turbo", rescale=[[0, 63]])

    # Two tile requests against the same token reuse a single Reader instance.
    for z, x, y in ((0, 0, 0), (1, 0, 0)):
        status, _headers, body = _get(template.format(z=z, x=x, y=y))
        assert status == 200
        assert body.startswith(b"\x89PNG\r\n\x1a\n")
    assert len(opened) == 1
    assert len(closed) == 0

    # Modifying the file (new size and mtime) invalidates the cache entry and closes the old Reader.
    _write_test_geotiff(raster, value=42.0, width=16)
    status, _headers, body = _get(template.format(z=0, x=0, y=0))
    assert status == 200
    assert body.startswith(b"\x89PNG\r\n\x1a\n")
    assert len(opened) == 2
    assert len(closed) == 1
    assert closed[0] is opened[0]


def test_reader_cache_lru_eviction_closes_evicted_reader(served, tmp_path, monkeypatch):
    pytest.importorskip("rasterio")
    rio_io = pytest.importorskip("rio_tiler.io")
    real_reader = rio_io.Reader
    closed_paths: list[Path] = []

    class TrackingReader:
        def __init__(self, path):
            self._path = Path(path)
            self._inner = real_reader(path)

        def tile(self, *args, **kwargs):
            return self._inner.tile(*args, **kwargs)

        def close(self):
            closed_paths.append(self._path)
            self._inner.close()

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            self.close()

    monkeypatch.setattr(rio_io, "Reader", TrackingReader)
    monkeypatch.setattr(_server, "_MAX_CACHED_READERS", 2)

    files = [tmp_path / f"r{i}.tif" for i in range(3)]
    templates = []
    for idx, fpath in enumerate(files):
        _write_test_geotiff(fpath, value=float(idx + 1))
        templates.append(_server.register_raster_tiles(fpath, bands=[1]))

    # Open r0 and r1, then touch r0 so r1 becomes the LRU entry.
    _get(templates[0].format(z=0, x=0, y=0))
    _get(templates[1].format(z=0, x=0, y=0))
    _get(templates[0].format(z=0, x=0, y=0))
    assert closed_paths == []

    # Opening r2 exceeds capacity 2 and evicts + closes r1.
    _get(templates[2].format(z=0, x=0, y=0))
    assert len(_server._reader_cache) == 2
    assert closed_paths == [files[1].resolve()]


def test_map_remove_and_clear_layers_unregister_tokens_and_close_readers(
    served, tmp_path, monkeypatch
):
    import geolibre.geolibre as gmod
    from geolibre import Map

    pytest.importorskip("rasterio")
    rio_io = pytest.importorskip("rio_tiler.io")
    real_reader = rio_io.Reader
    closed_tokens: list[Path] = []

    class TrackingReader:
        def __init__(self, path):
            self._path = Path(path)
            self._inner = real_reader(path)

        def tile(self, *args, **kwargs):
            return self._inner.tile(*args, **kwargs)

        def close(self):
            closed_tokens.append(self._path)
            self._inner.close()

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            self.close()

    monkeypatch.setattr(rio_io, "Reader", TrackingReader)
    monkeypatch.setattr(gmod, "serve_app", lambda *_a, **_k: _server._base_url)
    monkeypatch.setattr(gmod, "app_port", lambda: _server._port or 0)

    raster_a = tmp_path / "a.tif"
    raster_b = tmp_path / "b.tif"
    _write_test_geotiff(raster_a, value=5.0)
    _write_test_geotiff(raster_b, value=15.0)

    # Local-file token ref-counting across duplicate_layer + remove_layer
    m = Map()
    monkeypatch.setattr(m, "_running_on_colab", lambda: False)
    layer_a1 = m.add_cog(raster_a, name="A1")
    layer_a2 = m.duplicate_layer(layer_a1, name="A2")
    url_a = m.get_layer(layer_a1)._layer()["source"]["url"]
    token_a = _server.extract_server_token(url_a)[1]
    assert token_a in _server._local_files

    # Removing the first copy keeps the token alive for the duplicate.
    m.remove_layer(layer_a1)
    assert token_a in _server._local_files

    # Removing the second copy drops the last owner and unregisters the token.
    m.remove_layer(layer_a2)
    assert token_a not in _server._local_files

    # Colab tile token + Reader cache cleanup on clear_layers
    monkeypatch.setattr(m, "_running_on_colab", lambda: True)
    layer_b = m.add_cog(raster_b, name="B", bands=[1])
    tile_url = m.get_layer(layer_b)._layer()["source"]["tiles"][0]
    token_b = _server.extract_server_token(tile_url)[1]
    status, _headers, body = _get(tile_url.format(z=0, x=0, y=0))
    assert status == 200
    assert body.startswith(b"\x89PNG\r\n\x1a\n")
    assert token_b in _server._reader_cache

    m.clear_layers()
    assert token_b not in _server._raster_tiles
    assert token_b not in _server._reader_cache
    assert raster_b.resolve() in closed_tokens
    m.close()


def test_reader_pool_runs_concurrent_same_token_tiles_in_parallel_and_reuses_handles(
    served, tmp_path, monkeypatch
):
    import concurrent.futures
    import threading

    pytest.importorskip("rasterio")
    rio_io = pytest.importorskip("rio_tiler.io")
    real_reader = rio_io.Reader
    barrier = threading.Barrier(2, timeout=5.0)
    opened: list[object] = []
    closed: list[object] = []
    use_barrier = True
    state_lock = threading.Lock()

    class ParallelTrackingReader:
        def __init__(self, path):
            self._inner = real_reader(path)
            with state_lock:
                opened.append(self)

        def tile(self, *args, **kwargs):
            if use_barrier:
                barrier.wait()
            return self._inner.tile(*args, **kwargs)

        def close(self):
            with state_lock:
                closed.append(self)
            self._inner.close()

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            self.close()

    monkeypatch.setattr(rio_io, "Reader", ParallelTrackingReader)

    raster = tmp_path / "parallel.tif"
    _write_test_geotiff(raster, value=7.0)
    template = _server.register_raster_tiles(raster, bands=[1], colormap="turbo", rescale=[[0, 10]])
    token = _server.extract_server_token(template)[1]

    # Two concurrent requests for the same token must enter tile() together without blocking.
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(_get, template.format(z=0, x=0, y=0))
        f2 = pool.submit(_get, template.format(z=1, x=0, y=0))
        s1, _, b1 = f1.result(timeout=10)
        s2, _, b2 = f2.result(timeout=10)

    assert s1 == 200 and b1.startswith(b"\x89PNG\r\n\x1a\n")
    assert s2 == 200 and b2.startswith(b"\x89PNG\r\n\x1a\n")
    assert len(opened) == 2
    assert len(_server._reader_cache[token]) == 2
    assert closed == []

    # Subsequent sequential requests reuse the pooled handles without opening more.
    use_barrier = False
    for z, x, y in ((0, 0, 0), (1, 1, 0)):
        status, _, body = _get(template.format(z=z, x=x, y=y))
        assert status == 200
        assert body.startswith(b"\x89PNG\r\n\x1a\n")
    assert len(opened) == 2

    # Internal cleanup closes all pooled readers and stop_server is not exposed.
    assert not hasattr(_server, "stop_server")
    _server._close_cached_readers()
    assert len(_server._reader_cache) == 0
    assert len(closed) == 2

    # Late checkin from a pre-shutdown generation closes instead of repopulating the pool.
    checked_out = _server._checkout_reader(token, raster.resolve(), ParallelTrackingReader)
    _server._close_cached_readers()
    closed_before = len(closed)
    _server._checkin_reader(token, checked_out)
    assert len(_server._reader_cache) == 0
    assert len(closed) == closed_before + 1


def test_map_load_project_reconciles_token_ownership(served, tmp_path, monkeypatch):
    import geolibre.geolibre as gmod
    from geolibre import Map

    monkeypatch.setattr(gmod, "serve_app", lambda *_a, **_k: _server._base_url)
    monkeypatch.setattr(gmod, "app_port", lambda: _server._port or 0)

    raster = tmp_path / "shared.tif"
    raster.write_bytes(b"tiff-bytes")

    map_a = Map()
    map_b = Map()
    monkeypatch.setattr(map_a, "_running_on_colab", lambda: False)
    layer_id = map_a.add_cog(raster, name="Shared")
    url = map_a.get_layer(layer_id)._layer()["source"]["url"]
    token = _server.extract_server_token(url)[1]
    assert token in _server._local_files

    # Loading map_a's project into map_b retains the token for map_b.
    map_b.load_project(map_a.to_project(keep_credentials=True))
    map_a.remove_layer(layer_id)
    assert token in _server._local_files

    # Replacing map_b's project with an empty project drops the last owner.
    map_b.load_project(
        {"version": 1, "name": "Empty", "mapView": {"center": [0, 0], "zoom": 2}, "layers": []}
    )
    assert token not in _server._local_files
    map_a.close()
    map_b.close()


def test_finalizer_token_release_is_lock_free_and_drains_cleanly(served, tmp_path):
    from geolibre._map_support import _queue_map_token_releases

    raster = tmp_path / "gc_lock_free.tif"
    raster.write_bytes(b"tiff-bytes")
    url = _server.register_local_file(raster)
    kind, token = _server.extract_server_token(url)
    _server.retain_token(kind, token, "map-gc:layer-1")
    layer_tokens = {"layer-1": {(kind, token)}}

    # Must not deadlock even if GC runs the finalizer while the same thread holds _lock.
    with _server._lock:
        _queue_map_token_releases(layer_tokens, "map-gc")
    assert layer_tokens == {}
    assert token in _server._local_files

    # The next server entry point drains the queue and drops the unowned token.
    _server._drain_pending_token_releases()
    assert token not in _server._local_files


def test_add_cog_retains_token_before_project_observer_fires(served, tmp_path, monkeypatch):
    import geolibre.geolibre as gmod
    from geolibre import Map

    monkeypatch.setattr(gmod, "serve_app", lambda *_a, **_k: _server._base_url)
    monkeypatch.setattr(gmod, "app_port", lambda: _server._port or 0)

    raster = tmp_path / "observer_race.tif"
    raster.write_bytes(b"tiff-bytes")

    map_a = Map()
    map_b = Map()
    monkeypatch.setattr(map_a, "_running_on_colab", lambda: False)
    monkeypatch.setattr(map_b, "_running_on_colab", lambda: False)

    layer_a = map_a.add_cog(raster, name="A")
    url_a = map_a.get_layer(layer_a)._layer()["source"]["url"]
    token = _server.extract_server_token(url_a)[1]
    assert token in _server._local_files

    closed_a = []

    def _on_project_change(_change):
        if not closed_a:
            closed_a.append(True)
            map_a.close()

    map_b.observe(_on_project_change, names=["project"])
    map_b.add_cog(raster, name="B")

    assert closed_a == [True]
    # Because map_b retained the token before _update_project fired observers,
    # map_a.close() did not unregister the shared token.
    assert token in _server._local_files
    map_b.close()
    assert token not in _server._local_files


def test_token_ownership_handles_raising_and_mutating_observers(served, tmp_path, monkeypatch):
    import geolibre.geolibre as gmod
    from geolibre import Map

    monkeypatch.setattr(gmod, "serve_app", lambda *_a, **_k: _server._base_url)
    monkeypatch.setattr(gmod, "app_port", lambda: _server._port or 0)

    raster = tmp_path / "observer_commit.tif"
    raster.write_bytes(b"tiff-bytes")

    m = Map()
    monkeypatch.setattr(m, "_running_on_colab", lambda: False)

    fail_next = [True]

    def _raising_observer(_change):
        if fail_next[0]:
            fail_next[0] = False
            raise RuntimeError("observer boom")

    m.observe(_raising_observer, names=["project"])

    # 1. Observer raises after add_cog commits: layer stays in project and keeps its token.
    with pytest.raises(RuntimeError, match="observer boom"):
        m.add_cog(raster, name="KeepOnError")
    assert len(m.project["layers"]) == 1
    layer_1_id = m.project["layers"][0]["id"]
    token = _server.extract_server_token(m.project["layers"][0]["source"]["url"])[1]
    assert token in _server._local_files
    assert layer_1_id in m._layer_tokens

    # 2. Observer raises after duplicate_layer commits: duplicate keeps its token.
    fail_next[0] = True
    with pytest.raises(RuntimeError, match="observer boom"):
        m.duplicate_layer(layer_1_id, name="DupKeep")
    assert len(m.project["layers"]) == 2
    layer_2_id = m.project["layers"][1]["id"]
    assert layer_2_id in m._layer_tokens

    # 3. Observer raises after remove_layer commits: removed layer releases its token.
    fail_next[0] = True
    with pytest.raises(RuntimeError, match="observer boom"):
        m.remove_layer(layer_2_id)
    assert len(m.project["layers"]) == 1
    assert layer_2_id not in m._layer_tokens
    assert token in _server._local_files

    # 4. Observer adds a new COG sharing the same token during clear_layers:
    #    outgoing layer_1_id is released while the observer's new COG stays registered.
    m.unobserve(_raising_observer, names=["project"])
    readded_ids: list[str] = []

    def _readd_on_empty(change):
        new_proj = change.get("new") or {}
        if not new_proj.get("layers") and not readded_ids:
            readded_ids.append(m.add_cog(raster, name="ReaddedByObserver"))

    m.observe(_readd_on_empty, names=["project"])
    m.clear_layers()
    assert len(readded_ids) == 1
    assert len(m.project["layers"]) == 1
    assert m.project["layers"][0]["id"] == readded_ids[0]
    assert layer_1_id not in m._layer_tokens
    assert readded_ids[0] in m._layer_tokens
    assert token in _server._local_files

    # 5. Observer raises after clear_layers commits: outgoing token is released.
    m.unobserve(_readd_on_empty, names=["project"])
    fail_next[0] = True
    m.observe(_raising_observer, names=["project"])
    with pytest.raises(RuntimeError, match="observer boom"):
        m.clear_layers()
    assert m.project["layers"] == []
    assert token not in _server._local_files
    m.close()


def test_tile_handler_closes_pooled_reader_on_non_oob_error(served, tmp_path, monkeypatch):
    import sys
    import types
    import urllib.error
    import urllib.request

    raster = tmp_path / "broken_tile.tif"
    raster.write_bytes(b"tiff-bytes")
    tile_url = _server.register_raster_tiles(raster)
    _, token = _server.extract_server_token(tile_url)

    closed: list[object] = []

    class FakeTileOutsideBounds(Exception):
        pass

    class FakeReader:
        def __init__(self, path: str) -> None:
            self.path = path

        def tile(self, x: int, y: int, z: int, indexes=None):
            raise RuntimeError("GDAL I/O failure")

        def close(self) -> None:
            closed.append(self)

    fake_rio = types.ModuleType("rio_tiler")
    fake_io = types.ModuleType("rio_tiler.io")
    fake_errors = types.ModuleType("rio_tiler.errors")
    fake_cmap = types.ModuleType("rio_tiler.colormap")
    fake_io.Reader = FakeReader  # type: ignore[attr-defined]
    fake_errors.TileOutsideBounds = FakeTileOutsideBounds  # type: ignore[attr-defined]
    fake_cmap.cmap = types.SimpleNamespace(get=lambda _name: None)  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "rio_tiler", fake_rio)
    monkeypatch.setitem(sys.modules, "rio_tiler.io", fake_io)
    monkeypatch.setitem(sys.modules, "rio_tiler.errors", fake_errors)
    monkeypatch.setitem(sys.modules, "rio_tiler.colormap", fake_cmap)

    req_url = tile_url.replace("{z}", "0").replace("{x}", "0").replace("{y}", "0")
    with pytest.raises(urllib.error.HTTPError) as exc_info:
        urllib.request.urlopen(req_url, timeout=5)
    assert exc_info.value.code == 500
    assert len(closed) == 1
    assert token not in _server._reader_cache
