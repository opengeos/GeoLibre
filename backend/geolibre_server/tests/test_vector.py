import stat
import sys
from typing import NoReturn

import pytest
from fastapi import HTTPException

from geolibre_server import vector_ops
from geolibre_server.app import fs_sandbox
from geolibre_server.app.vector import (
    VectorToolRequest,
    WriteVectorRequest,
    vector_run,
    vector_status,
    vector_write,
)
from geolibre_server.vector_ops import _DISPATCH

try:
    import geopandas  # noqa: F401

    HAS_GEOPANDAS = True
except Exception:  # pragma: no cover - depends on the optional extra
    HAS_GEOPANDAS = False

requires_geopandas = pytest.mark.skipif(
    not HAS_GEOPANDAS, reason="geopandas optional extra not installed"
)


def _square(name: str, x: float = 0.0, y: float = 0.0) -> dict:
    return {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"name": name},
                "geometry": {
                    "type": "Polygon",
                    "coordinates": [
                        [
                            [x, y],
                            [x, y + 1],
                            [x + 1, y + 1],
                            [x + 1, y],
                            [x, y],
                        ]
                    ],
                },
            }
        ],
    }


SQUARE = _square("a")
OVERLAP = _square("b", x=0.5, y=0.5)


def test_dispatch_covers_all_tools() -> None:
    """The backend must implement every client-side vector tool id."""
    expected = {
        "buffer",
        "centroids",
        "convex-hull",
        "dissolve",
        "bounding-box",
        "simplify",
        "clip",
        "intersection",
        "difference",
        "union",
        "spatial-join",
        "attribute-join",
        "select-by-value",
        "select-by-location",
        "reproject",
        "explode",
        "aggregate",
        "smooth",
        "voronoi",
        "check-validity",
        "fix-geometries",
    }
    assert set(_DISPATCH) == expected


def test_status_returns_availability_shape() -> None:
    status = vector_status()
    assert set(status) == {"available", "message", "engine_version"}
    assert isinstance(status["available"], bool)
    assert isinstance(status["message"], str)
    # The engine version travels with availability, or is None.
    if status["available"]:
        assert isinstance(status["engine_version"], str)
        assert status["engine_version"].startswith("geopandas ")
        assert "shapely " in status["engine_version"]
    else:
        assert status["engine_version"] is None


def test_status_reports_no_version_without_geopandas(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(vector_ops, "geopandas_import_error", lambda: "No module named 'geopandas'")
    status = vector_status()
    assert status["available"] is False
    assert status["engine_version"] is None


@requires_geopandas
def test_buffer_500m_point_area_within_tolerance() -> None:
    """A 500 m point buffer at a low latitude (16.9°N).

    GeoPandas buffers in the estimated UTM zone (EPSG:32638), so the planar
    area measured back in that zone must be within 0.1 % of pi * 500^2 (the
    64-segment polygon approximation of a circle is 0.16 % short of the true
    disc, so the check is on the polygon the engine actually produced).
    """
    import math

    import geopandas as gpd
    from shapely.geometry import shape

    point = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "properties": {"name": "Site A"},
                "geometry": {"type": "Point", "coordinates": [42.5511, 16.8892]},
            }
        ],
    }
    result, messages = _DISPATCH["buffer"](
        point, None, {"distance": 500, "units": "meters", "side": "outside"}
    )
    assert len(result["features"]) == 1
    assert result["features"][0]["geometry"]["type"] == "Polygon"
    assert any("Buffered 1 feature" in m for m in messages)
    polygon = gpd.GeoSeries([shape(result["features"][0]["geometry"])], crs="EPSG:4326")
    area = float(polygon.to_crs("EPSG:32638").area.iloc[0])
    # Shapely's default 16 quadrant segments give a 64-gon: area = n/2 r^2 sin(2 pi/n).
    expected = 32 * 500**2 * math.sin(2 * math.pi / 64)
    assert abs(area - expected) / expected < 0.001, (area, expected)
    assert abs(area - math.pi * 500**2) / (math.pi * 500**2) < 0.002


def test_run_without_geopandas_raises_503(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(vector_ops, "geopandas_import_error", lambda: "No module named 'geopandas'")
    with pytest.raises(HTTPException) as exc:
        vector_run(VectorToolRequest(tool_id="buffer", geojson=SQUARE))
    assert exc.value.status_code == 503


@requires_geopandas
def test_buffer_returns_feature_collection() -> None:
    result = vector_run(
        VectorToolRequest(
            tool_id="buffer",
            geojson=SQUARE,
            parameters={"distance": 1, "units": "kilometers"},
        )
    )
    fc = result["geojson"]
    assert fc["type"] == "FeatureCollection"
    assert len(fc["features"]) == 1
    assert result["messages"]


@requires_geopandas
def test_intersection_overlay() -> None:
    result = vector_run(VectorToolRequest(tool_id="intersection", geojson=SQUARE, overlay=OVERLAP))
    fc = result["geojson"]
    assert fc["type"] == "FeatureCollection"
    assert len(fc["features"]) >= 1


@requires_geopandas
def test_unknown_tool_returns_400() -> None:
    with pytest.raises(HTTPException) as exc:
        vector_run(VectorToolRequest(tool_id="nonsense", geojson=SQUARE))
    assert exc.value.status_code == 400


@requires_geopandas
@pytest.mark.parametrize(
    "tool_id",
    ["centroids", "convex-hull", "dissolve", "bounding-box", "simplify"],
)
def test_single_layer_tools_return_feature_collection(tool_id: str) -> None:
    result = vector_run(VectorToolRequest(tool_id=tool_id, geojson=SQUARE))
    fc = result["geojson"]
    assert fc["type"] == "FeatureCollection"
    assert len(fc["features"]) >= 1


@requires_geopandas
@pytest.mark.parametrize("tool_id", ["clip", "difference", "union"])
def test_overlay_tools_return_feature_collection(tool_id: str) -> None:
    result = vector_run(VectorToolRequest(tool_id=tool_id, geojson=SQUARE, overlay=OVERLAP))
    fc = result["geojson"]
    assert fc["type"] == "FeatureCollection"
    assert len(fc["features"]) >= 1


@requires_geopandas
def test_union_dissolves_to_single_feature() -> None:
    # The sidecar union must match the client engine (one merged geometry).
    result = vector_run(VectorToolRequest(tool_id="union", geojson=SQUARE, overlay=OVERLAP))
    assert len(result["geojson"]["features"]) == 1


@requires_geopandas
def test_buffer_rejects_negative_distance() -> None:
    with pytest.raises(HTTPException) as exc:
        vector_run(VectorToolRequest(tool_id="buffer", geojson=SQUARE, parameters={"distance": -1}))
    assert exc.value.status_code == 400


@requires_geopandas
def test_buffer_rejects_unknown_unit() -> None:
    with pytest.raises(HTTPException) as exc:
        vector_run(
            VectorToolRequest(
                tool_id="buffer",
                geojson=SQUARE,
                parameters={"distance": 1, "units": "furlongs"},
            )
        )
    assert exc.value.status_code == 400


@requires_geopandas
def test_dissolve_rejects_unknown_field() -> None:
    with pytest.raises(HTTPException) as exc:
        vector_run(
            VectorToolRequest(tool_id="dissolve", geojson=SQUARE, parameters={"field": "missing"})
        )
    assert exc.value.status_code == 400


@requires_geopandas
def test_run_rejects_oversized_input(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(vector_ops, "MAX_FEATURES", 2)
    big = {"type": "FeatureCollection", "features": [{}, {}, {}]}
    with pytest.raises(HTTPException) as exc:
        vector_run(VectorToolRequest(tool_id="buffer", geojson=big))
    assert exc.value.status_code == 413


# --- Write-back (POST /vector/write) ---------------------------------------


def _edited(name: str) -> dict:
    """A one-feature FeatureCollection standing in for an edited layer (WGS84)."""
    return _square(name)


def test_write_without_geopandas_raises_503(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(vector_ops, "geopandas_import_error", lambda: "No module named 'geopandas'")
    with pytest.raises(HTTPException) as exc:
        vector_write(WriteVectorRequest(path="/tmp/x.gpkg", geojson=_edited("a")))
    assert exc.value.status_code == 503


@requires_geopandas
def test_write_rejects_unsupported_extension(tmp_path) -> None:
    src = tmp_path / "data.shp"
    src.write_bytes(b"stub")
    with pytest.raises(HTTPException) as exc:
        vector_write(WriteVectorRequest(path=str(src), geojson=_edited("a")))
    assert exc.value.status_code == 400


@requires_geopandas
def test_write_rejects_missing_file(tmp_path) -> None:
    missing = tmp_path / "nope.geojson"
    with pytest.raises(HTTPException) as exc:
        vector_write(WriteVectorRequest(path=str(missing), geojson=_edited("a")))
    assert exc.value.status_code == 400


@requires_geopandas
def test_write_rejects_empty_features(tmp_path) -> None:
    src = tmp_path / "data.geojson"
    src.write_text('{"type":"FeatureCollection","features":[]}')
    with pytest.raises(HTTPException) as exc:
        vector_write(
            WriteVectorRequest(
                path=str(src),
                geojson={"type": "FeatureCollection", "features": []},
            )
        )
    assert exc.value.status_code == 400


@requires_geopandas
def test_write_rejects_oversized_input(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    src = tmp_path / "data.geojson"
    src.write_text('{"type":"FeatureCollection","features":[]}')
    monkeypatch.setattr(vector_ops, "MAX_FEATURES", 1)
    big = {"type": "FeatureCollection", "features": [_edited("a")["features"][0]] * 3}
    with pytest.raises(HTTPException) as exc:
        vector_write(WriteVectorRequest(path=str(src), geojson=big))
    assert exc.value.status_code == 413


@requires_geopandas
def test_write_geojson_overwrites_in_place(tmp_path) -> None:
    import geopandas as gpd

    src = tmp_path / "layer.geojson"
    gpd.GeoDataFrame.from_features(_edited("original")["features"], crs="EPSG:4326").to_file(
        src, driver="GeoJSON"
    )

    result = vector_write(WriteVectorRequest(path=str(src), geojson=_edited("edited")))
    assert result["feature_count"] == 1
    reread = gpd.read_file(src)
    assert list(reread["name"]) == ["edited"]


@requires_geopandas
@pytest.mark.skipif(sys.platform == "win32", reason="POSIX permission bits")
@pytest.mark.parametrize("mode", [0o600, 0o640, 0o664])
def test_write_geojson_preserves_file_mode(tmp_path, mode: int) -> None:
    # The atomic write replaces the file with a freshly created temp file; the
    # target's permission bits must carry over rather than reset to the
    # umask default (a private 0600 layer must not come back world-readable).
    import geopandas as gpd

    src = tmp_path / "layer.geojson"
    gpd.GeoDataFrame.from_features(_edited("original")["features"], crs="EPSG:4326").to_file(
        src, driver="GeoJSON"
    )
    src.chmod(mode)

    vector_write(WriteVectorRequest(path=str(src), geojson=_edited("edited")))
    assert stat.S_IMODE(src.stat().st_mode) == mode


@requires_geopandas
def test_write_geopackage_single_layer_round_trips(tmp_path) -> None:
    import geopandas as gpd

    src = tmp_path / "layer.gpkg"
    gpd.GeoDataFrame.from_features(_edited("original")["features"], crs="EPSG:4326").to_file(
        src, layer="places", driver="GPKG"
    )

    result = vector_write(WriteVectorRequest(path=str(src), geojson=_edited("edited")))
    assert result["feature_count"] == 1
    assert result["layer"] == "places"
    reread = gpd.read_file(src, layer="places")
    assert list(reread["name"]) == ["edited"]


@requires_geopandas
def test_write_geopackage_preserves_sibling_layers(tmp_path) -> None:
    import geopandas as gpd

    src = tmp_path / "multi.gpkg"
    gpd.GeoDataFrame.from_features(_square("keep")["features"], crs="EPSG:4326").to_file(
        src, layer="untouched", driver="GPKG"
    )
    gpd.GeoDataFrame.from_features(_square("before")["features"], crs="EPSG:4326").to_file(
        src, layer="target", driver="GPKG"
    )

    result = vector_write(
        WriteVectorRequest(path=str(src), geojson=_edited("after"), layer="target")
    )
    assert result["layer"] == "target"
    # The written layer changed and the sibling table survived untouched.
    assert list(gpd.read_file(src, layer="target")["name"]) == ["after"]
    assert list(gpd.read_file(src, layer="untouched")["name"]) == ["keep"]


@requires_geopandas
def test_write_geopackage_rejects_unknown_layer(tmp_path) -> None:
    import geopandas as gpd

    src = tmp_path / "layer.gpkg"
    gpd.GeoDataFrame.from_features(_edited("a")["features"], crs="EPSG:4326").to_file(
        src, layer="places", driver="GPKG"
    )

    with pytest.raises(HTTPException) as exc:
        vector_write(WriteVectorRequest(path=str(src), geojson=_edited("b"), layer="ghost"))
    assert exc.value.status_code == 404


@requires_geopandas
def test_write_geopackage_rejects_aspatial_layer(tmp_path, monkeypatch) -> None:
    import geopandas as gpd
    import pandas as pd

    src = tmp_path / "layer.gpkg"
    gpd.GeoDataFrame.from_features(_edited("a")["features"], crs="EPSG:4326").to_file(
        src, layer="places", driver="GPKG"
    )

    def mock_list_layers(_path: str) -> pd.DataFrame:
        return pd.DataFrame(
            {"name": ["places", "aspatial_data"], "geometry_type": ["Polygon", None]}
        )

    monkeypatch.setattr(gpd, "list_layers", mock_list_layers)

    with pytest.raises(HTTPException) as exc:
        vector_write(WriteVectorRequest(path=str(src), geojson=_edited("b"), layer="aspatial_data"))
    assert exc.value.status_code == 400
    assert exc.value.detail == "Layer 'aspatial_data' is an aspatial table and cannot be written"


@requires_geopandas
def test_write_geopackage_rejects_aspatial_only_file(tmp_path, monkeypatch) -> None:
    # With no layer specified there is nothing to auto-select: every table is
    # aspatial, so the write is refused rather than silently handing OGR the
    # first (aspatial) table.
    import geopandas as gpd
    import pandas as pd

    src = tmp_path / "attrs.gpkg"
    gpd.GeoDataFrame.from_features(_edited("a")["features"], crs="EPSG:4326").to_file(
        src, layer="places", driver="GPKG"
    )

    def mock_list_layers(_path: str) -> pd.DataFrame:
        return pd.DataFrame({"name": ["aspatial_data"], "geometry_type": [None]})

    monkeypatch.setattr(gpd, "list_layers", mock_list_layers)

    with pytest.raises(HTTPException) as exc:
        vector_write(WriteVectorRequest(path=str(src), geojson=_edited("b")))
    assert exc.value.status_code == 400
    assert exc.value.detail == "No feature layer to write in attrs.gpkg"


@requires_geopandas
def test_write_geopackage_defaults_to_first_feature_layer(tmp_path) -> None:
    # With no layer specified, write-back targets the first feature layer, the
    # same layer the reader loads — leaving later layers untouched.
    import geopandas as gpd

    src = tmp_path / "multi.gpkg"
    gpd.GeoDataFrame.from_features(_square("a")["features"], crs="EPSG:4326").to_file(
        src, layer="one", driver="GPKG"
    )
    gpd.GeoDataFrame.from_features(_square("b")["features"], crs="EPSG:4326").to_file(
        src, layer="two", driver="GPKG"
    )

    result = vector_write(WriteVectorRequest(path=str(src), geojson=_edited("c")))
    assert result["layer"] == "one"
    assert list(gpd.read_file(src, layer="one")["name"]) == ["c"]
    assert list(gpd.read_file(src, layer="two")["name"]) == ["b"]


@requires_geopandas
def test_write_geopackage_preserves_source_crs(tmp_path) -> None:
    import geopandas as gpd

    src = tmp_path / "proj.gpkg"
    # A source stored in Web Mercator: the app would display it reprojected to
    # WGS84, and the edits come back as WGS84 — write-back must restore 3857.
    gpd.GeoDataFrame.from_features(_square("a")["features"], crs="EPSG:4326").to_crs(
        "EPSG:3857"
    ).to_file(src, layer="places", driver="GPKG")

    vector_write(WriteVectorRequest(path=str(src), geojson=_edited("edited")))
    reread = gpd.read_file(src, layer="places")
    assert reread.crs.to_epsg() == 3857


@requires_geopandas
def test_run_does_not_leak_exception_detail(monkeypatch: pytest.MonkeyPatch) -> None:
    """Broad exceptions must not surface internal paths or secrets in the detail."""
    sensitive_path = "/var/secret/key.pem"
    monkeypatch.setattr(vector_ops, "geopandas_import_error", lambda: None)

    def _boom(*_args: object, **_kwargs: object) -> NoReturn:
        raise RuntimeError(f"Cannot read {sensitive_path}")  # noqa: TRY003

    monkeypatch.setattr(vector_ops, "run_vector_tool", _boom)
    with pytest.raises(HTTPException) as exc:
        vector_run(VectorToolRequest(tool_id="buffer", geojson=SQUARE))
    assert exc.value.status_code == 400
    assert sensitive_path not in str(exc.value.detail)
    assert exc.value.detail == "Vector tool failed due to an internal error."


@requires_geopandas
def test_write_does_not_leak_exception_detail(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Write-back broad exceptions must not surface internal detail."""
    import geopandas as gpd

    from geolibre_server.app import vector as vector_mod

    src = tmp_path / "layer.geojson"
    gpd.GeoDataFrame.from_features(_edited("a")["features"], crs="EPSG:4326").to_file(
        src, driver="GeoJSON"
    )
    sensitive_path = "/etc/shadow"

    def _boom(*_args: object, **_kwargs: object) -> NoReturn:
        raise RuntimeError(f"leaked {sensitive_path}")  # noqa: TRY003

    monkeypatch.setattr(vector_mod, "_write_geojson", _boom)
    with pytest.raises(HTTPException) as exc:
        vector_write(WriteVectorRequest(path=str(src), geojson=_edited("b")))
    assert exc.value.status_code == 400
    assert sensitive_path not in str(exc.value.detail)
    assert exc.value.detail == "Write-back failed due to an internal error."


@requires_geopandas
def test_write_respects_conversion_allowlist(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    import geopandas as gpd

    allowed = tmp_path / "allowed"
    allowed.mkdir()
    outside = tmp_path / "outside"
    outside.mkdir()
    src = outside / "layer.geojson"
    gpd.GeoDataFrame.from_features(_edited("a")["features"], crs="EPSG:4326").to_file(
        src, driver="GeoJSON"
    )

    monkeypatch.setattr(fs_sandbox, "ALLOWED_ROOTS", [str(allowed.resolve())])
    with pytest.raises(HTTPException) as exc:
        vector_write(WriteVectorRequest(path=str(src), geojson=_edited("b")))
    assert exc.value.status_code == 403


def _points(rows: list[tuple[int | None, str, float]]) -> dict:
    features = []
    for fid, name, x in rows:
        feature = {
            "type": "Feature",
            "properties": {"name": name},
            "geometry": {"type": "Point", "coordinates": [x, 1.0]},
        }
        if fid is not None:
            feature["id"] = fid
        features.append(feature)
    return {"type": "FeatureCollection", "features": features}


def _gpkg_rows(path, table: str, fid_column: str = "fid") -> list[tuple]:
    import sqlite3

    with sqlite3.connect(path) as conn:
        return conn.execute(f'SELECT "{fid_column}", name FROM "{table}" ORDER BY 1').fetchall()


@requires_geopandas
def test_write_geopackage_preserves_feature_ids_as_row_ids(tmp_path) -> None:
    """The offline edit outbox keeps row identities across saves."""
    import geopandas as gpd

    src = tmp_path / "wells.gpkg"
    gpd.GeoDataFrame.from_features(
        _points([(None, "a", 0), (None, "b", 1), (None, "c", 2)])["features"], crs="EPSG:4326"
    ).to_file(src, layer="wells", driver="GPKG", FID="ogc_fid")

    # Row 2 deleted, row 3 renamed, a new row with a client-assigned id.
    edited = _points([(1, "a", 0), (3, "c2", 2), (9, "new", 5)])
    result = vector_write(WriteVectorRequest(path=str(src), geojson=edited, preserve_fids=True))
    assert result["feature_count"] == 3
    assert _gpkg_rows(src, "wells", "ogc_fid") == [(1, "a"), (3, "c2"), (9, "new")]


@requires_geopandas
def test_write_preserve_fids_needs_integer_ids_and_a_geopackage(tmp_path) -> None:
    import geopandas as gpd

    src = tmp_path / "wells.gpkg"
    gpd.GeoDataFrame.from_features(_points([(None, "a", 0)])["features"], crs="EPSG:4326").to_file(
        src, layer="wells", driver="GPKG"
    )
    for bad in ([(None, "a", 0)], [(1, "a", 0), (1, "b", 1)]):
        with pytest.raises(HTTPException) as exc:
            vector_write(
                WriteVectorRequest(path=str(src), geojson=_points(bad), preserve_fids=True)
            )
        assert exc.value.status_code == 400
    geojson_src = tmp_path / "wells.geojson"
    geojson_src.write_text('{"type":"FeatureCollection","features":[]}')
    with pytest.raises(HTTPException) as exc:
        vector_write(
            WriteVectorRequest(
                path=str(geojson_src), geojson=_points([(1, "a", 0)]), preserve_fids=True
            )
        )
    assert exc.value.status_code == 400


@requires_geopandas
def test_write_refuses_when_the_file_changed_since_it_was_read(tmp_path) -> None:
    import hashlib

    import geopandas as gpd

    src = tmp_path / "wells.gpkg"
    gpd.GeoDataFrame.from_features(_points([(None, "a", 0)])["features"], crs="EPSG:4326").to_file(
        src, layer="wells", driver="GPKG"
    )
    read_hash = hashlib.sha256(src.read_bytes()).hexdigest()
    ok = vector_write(
        WriteVectorRequest(
            path=str(src), geojson=_points([(1, "mine", 0)]), expected_sha256=read_hash
        )
    )
    assert ok["feature_count"] == 1
    # The file now differs from what that client read: a second save with the
    # stale hash must not overwrite it.
    with pytest.raises(HTTPException) as exc:
        vector_write(
            WriteVectorRequest(
                path=str(src), geojson=_points([(1, "stale", 0)]), expected_sha256=read_hash
            )
        )
    assert exc.value.status_code == 409
    assert _gpkg_rows(src, "wells") == [(1, "mine")]


@requires_geopandas
def test_preserve_fids_handles_uri_special_characters_in_the_file_name(tmp_path) -> None:
    import geopandas as gpd

    src = tmp_path / "wells?v2 %20#a.gpkg"
    gpd.GeoDataFrame.from_features(
        _points([(None, "a", 0), (None, "b", 1)])["features"], crs="EPSG:4326"
    ).to_file(src, layer="wells", driver="GPKG", FID="ogc_fid")
    vector_write(
        WriteVectorRequest(
            path=str(src), geojson=_points([(1, "a", 0), (7, "c", 2)]), preserve_fids=True
        )
    )
    assert _gpkg_rows(src, "wells", "ogc_fid") == [(1, "a"), (7, "c")]


@requires_geopandas
def test_write_refuses_a_file_changed_while_it_was_being_written(tmp_path, monkeypatch) -> None:
    import hashlib

    import geopandas as gpd

    from geolibre_server.app import vector as vector_module

    src = tmp_path / "wells.gpkg"
    gpd.GeoDataFrame.from_features(_points([(None, "a", 0)])["features"], crs="EPSG:4326").to_file(
        src, layer="wells", driver="GPKG"
    )
    read_hash = hashlib.sha256(src.read_bytes()).hexdigest()
    real_atomic = vector_module._atomic_write

    def racing_atomic(target, write, before_replace=None):
        def write_then_external_save(tmp):
            write(tmp)
            with src.open("ab") as handle:  # another program saves meanwhile
                handle.write(b"\0")

        real_atomic(target, write_then_external_save, before_replace)

    monkeypatch.setattr(vector_module, "_atomic_write", racing_atomic)
    with pytest.raises(HTTPException) as exc:
        vector_write(
            WriteVectorRequest(
                path=str(src), geojson=_points([(1, "mine", 0)]), expected_sha256=read_hash
            )
        )
    assert exc.value.status_code == 409


@requires_geopandas
def test_geoparquet_crs_read_from_footer_metadata_without_loading_table(
    tmp_path, monkeypatch
) -> None:
    import geopandas as gpd
    from shapely.geometry import Point

    from geolibre_server.app import vector as vector_module

    src = tmp_path / "projected.parquet"
    gpd.GeoDataFrame(
        {"name": ["a", "b"]},
        geometry=[Point(0, 0), Point(1, 1)],
        crs="EPSG:3857",
    ).to_parquet(src)

    # Prove _reproject_to_existing_crs does NOT call gpd.read_parquet at all.
    def _boom(*_args, **_kwargs):
        raise AssertionError("read_parquet must not be called when footer geo metadata is valid")

    monkeypatch.setattr(gpd, "read_parquet", _boom)

    wgs84 = gpd.GeoDataFrame({"name": ["x"]}, geometry=[Point(-83.9, 35.9)], crs="EPSG:4326")
    reprojected = vector_module._reproject_to_existing_crs(wgs84, src, is_parquet=True)
    assert reprojected.crs.to_epsg() == 3857

    # CRS=None in footer metadata also resolves without calling gpd.read_parquet.
    no_crs_path = tmp_path / "no_crs.parquet"
    gpd.GeoDataFrame({"name": ["a"]}, geometry=[Point(0, 0)], crs=None).to_parquet(no_crs_path)
    kept = vector_module._reproject_to_existing_crs(wgs84, no_crs_path, is_parquet=True)
    assert kept.crs.to_epsg() == 4326


@requires_geopandas
def test_geoparquet_crs_falls_back_when_footer_metadata_missing(tmp_path, monkeypatch) -> None:
    import geopandas as gpd
    import pyarrow as pa
    import pyarrow.parquet as pq
    from shapely.geometry import Point

    from geolibre_server.app import vector as vector_module

    # Write a plain parquet file without 'geo' metadata to exercise fallback path.
    plain = tmp_path / "plain.parquet"
    pq.write_table(pa.table({"id": [1]}), str(plain))
    assert vector_module._read_geoparquet_crs(plain) == (False, None)

    called = {"count": 0}
    expected_crs = gpd.GeoDataFrame(geometry=[Point(0, 0)], crs="EPSG:3857").crs

    class _FakeHead:
        crs = expected_crs

    def _fake_read_parquet(path):
        called["count"] += 1
        assert path == str(plain)
        return _FakeHead()

    monkeypatch.setattr(gpd, "read_parquet", _fake_read_parquet)
    wgs84 = gpd.GeoDataFrame({"name": ["x"]}, geometry=[Point(-83.9, 35.9)], crs="EPSG:4326")
    reprojected = vector_module._reproject_to_existing_crs(wgs84, plain, is_parquet=True)
    assert called["count"] == 1
    assert reprojected.crs.to_epsg() == 3857


def test_unified_path_lock_registry_is_weakref_reclaimed_and_reentrant(tmp_path) -> None:
    import gc

    from geolibre_server.app import vector as vector_module

    registry = vector_module._PathLockRegistry()
    target = tmp_path / "layer.shp"
    target.write_bytes(b"")
    alias = tmp_path / "sub" / ".." / "layer.shp"
    (tmp_path / "sub").mkdir()

    lock_a = registry.acquire(target)
    lock_b = registry.acquire(alias)
    assert lock_a is lock_b
    assert len(registry) == 1

    # Re-entering the same path lock on the same thread (vector_write -> _write_shapefile)
    # must not deadlock.
    with lock_a:
        with lock_b.lock:
            pass

    del lock_a, lock_b
    gc.collect()
    assert len(registry) == 0


@requires_geopandas
def test_write_shapefile_closes_fd_when_fdopen_fails_and_releases_lock_on_409(
    tmp_path, monkeypatch
) -> None:
    import os

    import geopandas as gpd

    from geolibre_server.app import vector as vector_module

    if vector_module.fcntl is None:
        pytest.skip("fcntl required")

    # 1) When os.fdopen fails, the raw fd returned by os.open must be closed.
    shp = tmp_path / "single.shp"
    gpd.GeoDataFrame.from_features(_points([(1, "a", 0)])["features"], crs="EPSG:4326").to_file(
        shp, driver="ESRI Shapefile"
    )
    opened_fds: list[int] = []
    closed_fds: list[int] = []
    real_open = os.open
    real_close = os.close
    real_fdopen = os.fdopen

    def _tracking_open(path, flags, mode=0o777, **kwargs):
        fd = real_open(path, flags, mode, **kwargs)
        if str(path).endswith(".lock"):
            opened_fds.append(fd)
        return fd

    def _tracking_close(fd):
        closed_fds.append(fd)
        return real_close(fd)

    def _failing_fdopen(fd, *args, **kwargs):
        if fd in opened_fds:
            raise OSError("simulated fdopen failure")
        return real_fdopen(fd, *args, **kwargs)

    monkeypatch.setattr(vector_module.os, "open", _tracking_open)
    monkeypatch.setattr(vector_module.os, "close", _tracking_close)
    monkeypatch.setattr(vector_module.os, "fdopen", _failing_fdopen)

    count = vector_module._write_shapefile(shp, _points([(1, "b", 0)]))
    assert count == 1
    assert opened_fds and opened_fds[0] in closed_fds

    # 2) When ambiguous case-variant .shp files trigger 409, the flock file must
    #    be unlocked and closed instead of leaking open & locked.
    monkeypatch.undo()
    ambig_dir = tmp_path / "ambig"
    ambig_dir.mkdir()
    shp_lower = ambig_dir / "roads.shp"
    shp_upper = ambig_dir / "Roads.shp"
    gpd.GeoDataFrame.from_features(_points([(1, "a", 0)])["features"], crs="EPSG:4326").to_file(
        shp_lower, driver="ESRI Shapefile"
    )
    shp_upper.write_bytes(shp_lower.read_bytes())
    if shp_lower.samefile(shp_upper):
        pytest.skip("case-sensitive filesystem required")

    opened_lock_files: list = []
    real_fdopen = os.fdopen

    def _capture_fdopen(fd, mode="r", *args, **kwargs):
        handle = real_fdopen(fd, mode, *args, **kwargs)
        if mode == "a+b":
            opened_lock_files.append(handle)
        return handle

    monkeypatch.setattr(vector_module.os, "fdopen", _capture_fdopen)
    with pytest.raises(HTTPException) as exc_info:
        vector_module._write_shapefile(shp_lower, _points([(1, "c", 0)]))
    assert exc_info.value.status_code == 409
    assert opened_lock_files and opened_lock_files[0].closed
