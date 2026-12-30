"""In-process tests for the raster tool workers.

The sidecar runs each worker in a subprocess, which coverage does not see. These
tests call each worker's ``main()`` directly with ``sys.argv`` patched, so both the
happy paths and the validation errors are measured.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path

import pytest
from worker_test_helpers import run_worker as _run_worker
from worker_test_helpers import worker_result as _result

from geolibre_server.workers import RESULT_MARKER
from geolibre_server.workers.color_table import read_color_table, write_color_table

np = pytest.importorskip("numpy")
rasterio = pytest.importorskip("rasterio")

from rasterio.enums import ColorInterp  # noqa: E402
from rasterio.transform import from_origin  # noqa: E402
from rasterio.vrt import WarpedVRT  # noqa: E402
from rasterio.warp import transform as warp_transform  # noqa: E402

from geolibre_server.workers.raster_tools.mosaic import _opaque  # noqa: E402

CUSTOM_TMERC = "+proj=tmerc +lat_0=0 +lon_0=0 +k=1 +x_0=0 +y_0=0 +ellps=GRS80 +units=m +no_defs"


def _write_raster(
    path: Path,
    data,
    crs: str | None = "EPSG:3857",
    nodata: float | None = -9999.0,
    origin: tuple[float, float] = (0.0, 100.0),
    res: float = 10.0,
    dtype: str = "float32",
) -> Path:
    """Write a small GeoTIFF for a worker to read.

    Args:
        path: Destination file path.
        data: A 2D (single band) or 3D (bands, rows, cols) array.
        crs: The raster CRS, or None for an ungeoreferenced raster.
        nodata: The nodata value, or None for none.
        origin: The (x, y) of the top-left corner.
        res: The square pixel size.
        dtype: The output data type.

    Returns:
        The path that was written.
    """
    arr = np.asarray(data)
    if arr.ndim == 2:
        arr = arr[None, :, :]
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        height=arr.shape[1],
        width=arr.shape[2],
        count=arr.shape[0],
        dtype=dtype,
        crs=crs,
        transform=from_origin(origin[0], origin[1], res, res),
        nodata=nodata,
    ) as dst:
        dst.write(arr.astype(dtype))
    return path


def _write_geojson(path: Path, obj: dict) -> Path:
    """Write a GeoJSON object to ``path`` and return the path.

    Args:
        path: Destination file path.
        obj: The GeoJSON object.

    Returns:
        The path that was written.
    """
    path.write_text(json.dumps(obj))
    return path


def _box(x0: float, y0: float, x1: float, y1: float) -> dict:
    """Build a GeoJSON Polygon for an axis-aligned box.

    Args:
        x0: Minimum x.
        y0: Minimum y.
        x1: Maximum x.
        y1: Maximum y.

    Returns:
        The Polygon geometry.
    """
    return {
        "type": "Polygon",
        "coordinates": [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]],
    }


def _crs_member(name: str) -> dict:
    """Build a legacy GeoJSON ``crs`` member naming ``name``."""
    return {"type": "name", "properties": {"name": name}}


def _point(x: float, y: float, **props) -> dict:
    """Build a GeoJSON Point feature with the given properties."""
    return {
        "type": "Feature",
        "properties": props,
        "geometry": {"type": "Point", "coordinates": [x, y]},
    }


@pytest.fixture
def ramp(tmp_path: Path) -> Path:
    """A 6 x 6 EPSG:3857 raster holding 1..36 row by row."""
    return _write_raster(tmp_path / "ramp.tif", np.arange(1, 37, dtype="float32").reshape(6, 6))


# --- interpolate -------------------------------------------------------------


def test_interpolate_idw_honours_samples_and_skips_bad_features(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    points = _write_geojson(
        tmp_path / "pts.geojson",
        {
            "type": "FeatureCollection",
            "crs": _crs_member("urn:ogc:def:crs:EPSG::3857"),
            "features": [
                _point(5, 95, v=7),  # the centre of the top-left output cell
                _point(0, 0, v=0),
                _point(100, 0, v=10),
                _point(100, 100, v="30"),  # numeric strings are accepted
                _point(50, 50, v="abc"),  # not numeric: skipped
                _point(60, 60),  # no value: skipped
                {"type": "Feature", "properties": {"v": 1}, "geometry": _box(0, 0, 1, 1)},
                {
                    "type": "Feature",
                    "properties": {"v": 1},
                    "geometry": {"type": "Point", "coordinates": [1]},
                },
                None,
            ],
        },
    )
    out = tmp_path / "idw.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.interpolate",
        {
            "input_path": str(points),
            "output_path": str(out),
            "field": "v",
            "method": "idw",
            "resolution": 10,
            "power": 2,
        },
    )
    captured = capsys.readouterr().out
    assert "Skipped 5 feature(s)" in captured
    assert json.loads(captured.split(RESULT_MARKER, 1)[1]) == {"output_path": str(out)}
    with rasterio.open(out) as ds:
        assert ds.crs.to_epsg() == 3857
        assert (ds.width, ds.height) == (10, 10)
        arr = ds.read(1)
    assert arr[0, 0] == pytest.approx(7.0)
    assert float(arr.min()) >= 0.0 and float(arr.max()) <= 30.0


@pytest.mark.parametrize("model", ["spherical", "exponential", "gaussian", "linear"])
def test_interpolate_kriging_is_exact_at_samples(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    model: str,
) -> None:
    # Boundary points put the interior samples on output cell centres.
    feats = [_point(x, y, z=x + y) for x in (0, 5, 15, 25, 35, 40) for y in (0, 5, 15, 25, 35, 40)]
    points = _write_geojson(
        tmp_path / "pts.geojson", {"type": "FeatureCollection", "features": feats}
    )
    out = tmp_path / f"krige_{model}.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.interpolate",
        {
            "input_path": str(points),
            "output_path": str(out),
            "field": "z",
            "method": "kriging",
            "resolution": 10,
            "variogram_model": model,
            # power is irrelevant for kriging and must not be validated.
            "power": 0,
        },
    )
    assert f"Variogram ({model})" in capsys.readouterr().out
    with rasterio.open(out) as ds:
        assert ds.crs.to_epsg() == 4326
        arr = ds.read(1)
        transform = ds.transform
    for x, y in ((5, 15), (15, 25), (25, 5), (35, 25)):
        row, col = rasterio.transform.rowcol(transform, x, y)
        assert rasterio.transform.xy(transform, row, col) == (x, y)
        assert arr[row, col] == pytest.approx(x + y, abs=1e-3)
    assert np.isfinite(arr).all()


def test_interpolate_degenerate_extent_and_crs_fallbacks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    # All points share x, so the grid still gets a one-cell-wide span.
    feats = [_point(10, y, v=float(y)) for y in (0, 10, 20)]
    for name, warning in (
        ("not a crs", "could not parse CRS"),
        ("urn:ogc:def:crs:EPSG::999999", "could not use EPSG:999999"),
    ):
        points = _write_geojson(
            tmp_path / "pts.geojson",
            {"type": "FeatureCollection", "crs": _crs_member(name), "features": feats},
        )
        out = tmp_path / "degenerate.tif"
        _run_worker(
            monkeypatch,
            "raster_tools.interpolate",
            {"input_path": str(points), "output_path": str(out), "field": "v", "resolution": 10},
        )
        assert warning in capsys.readouterr().err
        with rasterio.open(out) as ds:
            assert ds.width == 1
            assert ds.height == 2
            assert ds.crs.to_epsg() == 4326


def test_interpolate_accepts_a_single_feature_but_needs_three_points(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    points = _write_geojson(tmp_path / "one.geojson", _point(0, 0, v=1))
    with pytest.raises(SystemExit, match="at least 3 point features"):
        _run_worker(
            monkeypatch,
            "raster_tools.interpolate",
            {
                "input_path": str(points),
                "output_path": str(tmp_path / "o.tif"),
                "field": "v",
                "resolution": 1,
            },
        )


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"field": ""}, "Value field is required"),
        ({"resolution": 0}, "resolution"),
        ({"power": 0}, "IDW power must be > 0"),
        ({"method": "spline"}, "Unknown interpolation method"),
        ({"resolution": 0.001}, "Increase the pixel size"),
        ({"resolution": 0.01, "method": "kriging"}, "above the 1000000 limit for kriging"),
    ],
)
def test_interpolate_rejects_bad_parameters(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, overrides: dict, message: str
) -> None:
    feats = [_point(0, 0, v=1), _point(100, 0, v=2), _point(0, 100, v=3)]
    points = _write_geojson(
        tmp_path / "pts.geojson", {"type": "FeatureCollection", "features": feats}
    )
    params = {
        "input_path": str(points),
        "output_path": str(tmp_path / "o.tif"),
        "field": "v",
        "resolution": 10,
        **overrides,
    }
    with pytest.raises(SystemExit, match=message):
        _run_worker(monkeypatch, "raster_tools.interpolate", params)


def test_interpolate_rejects_bad_inputs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    bare = _write_geojson(tmp_path / "bare.geojson", {"type": "Point", "coordinates": [0, 0]})
    with pytest.raises(SystemExit, match="Feature or FeatureCollection"):
        _run_worker(
            monkeypatch,
            "raster_tools.interpolate",
            {
                "input_path": str(bare),
                "output_path": str(tmp_path / "o.tif"),
                "field": "v",
                "resolution": 1,
            },
        )

    same = _write_geojson(
        tmp_path / "same.geojson",
        {"type": "FeatureCollection", "features": [_point(1, 1, v=i) for i in range(3)]},
    )
    with pytest.raises(SystemExit, match="coincident"):
        _run_worker(
            monkeypatch,
            "raster_tools.interpolate",
            {
                "input_path": str(same),
                "output_path": str(tmp_path / "o.tif"),
                "field": "v",
                "resolution": 1,
                "method": "kriging",
            },
        )


# --- zonal statistics ---------------------------------------------------------


def test_zonal_statistics_reports_stats_and_empty_zones(
    tmp_path: Path, ramp: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    zones = _write_geojson(
        tmp_path / "zones.geojson",
        {
            "type": "FeatureCollection",
            "crs": _crs_member("EPSG:3857"),
            "features": [
                # The top-left 2 x 2 block: 1, 2, 7, 8.
                {"type": "Feature", "properties": {"name": "a"}, "geometry": _box(0, 80, 20, 100)},
                {
                    "type": "Feature",
                    "properties": {"name": "far"},
                    "geometry": _box(1000, 1000, 1100, 1100),
                },
                {"type": "Feature", "properties": {"name": "none"}, "geometry": None},
            ],
        },
    )
    out = tmp_path / "zonal.geojson"
    _run_worker(
        monkeypatch,
        "raster_tools.zonal_stats",
        {
            "input_path": str(ramp),
            "output_path": str(out),
            "zones_path": str(zones),
            "prefix": "z_",
        },
    )
    assert "(1 with data)" in capsys.readouterr().out
    fc = json.loads(out.read_text())
    assert fc["crs"]["properties"]["name"] == "urn:ogc:def:crs:EPSG::3857"
    a, far, none = (f["properties"] for f in fc["features"])
    assert a["name"] == "a"
    assert a["z_count"] == 4
    assert (a["z_min"], a["z_max"], a["z_sum"]) == (1.0, 8.0, 18.0)
    assert a["z_mean"] == pytest.approx(4.5)
    assert a["z_median"] == pytest.approx(4.5)
    assert a["z_std"] == pytest.approx(np.std([1, 2, 7, 8]))
    for empty in (far, none):
        assert empty["z_count"] == 0
        assert empty["z_mean"] is None


def test_zonal_statistics_reprojects_wgs84_geometry(
    tmp_path: Path, ramp: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A bare geometry (no Feature wrapper) in the WGS84 default, covering the
    # whole 60 m x 100 m raster near the origin.
    zones = _write_geojson(tmp_path / "zones.geojson", _box(-0.001, -0.001, 0.001, 0.002))
    out = tmp_path / "zonal.geojson"
    _run_worker(
        monkeypatch,
        "raster_tools.zonal_stats",
        {"input_path": str(ramp), "output_path": str(out), "zones_path": str(zones)},
    )
    fc = json.loads(out.read_text())
    assert "crs" not in fc
    props = fc["features"][0]["properties"]
    assert props["count"] == 36
    assert props["sum"] == pytest.approx(666.0)


@pytest.mark.parametrize(
    ("crs_name", "warning"),
    [
        ("EPSG:999999", "could not parse zones CRS 'EPSG:999999' ("),
        ("Custom zone 3857", "could not parse zones CRS 'Custom zone 3857';"),
        ("garbage name", "could not parse zones CRS 'garbage name'"),
    ],
)
def test_zonal_statistics_warns_on_unparseable_crs(
    tmp_path: Path,
    ramp: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    crs_name: str,
    warning: str,
) -> None:
    zones = _write_geojson(
        tmp_path / "zones.geojson",
        {
            "type": "Feature",
            "crs": _crs_member(crs_name),
            "properties": {},
            "geometry": _box(-0.001, -0.001, 0.001, 0.002),
        },
    )
    out = tmp_path / "zonal.geojson"
    _run_worker(
        monkeypatch,
        "raster_tools.zonal_stats",
        {"input_path": str(ramp), "output_path": str(out), "zones_path": str(zones)},
    )
    assert warning in capsys.readouterr().err
    # The fallback is WGS84, so the zone still lands on the raster.
    assert json.loads(out.read_text())["features"][0]["properties"]["count"] == 36


def test_zonal_statistics_embeds_wkt_for_a_crs_without_epsg(
    tmp_path: Path, ramp: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    zones = _write_geojson(
        tmp_path / "zones.geojson",
        {
            "type": "FeatureCollection",
            "crs": _crs_member(CUSTOM_TMERC),
            "features": [{"type": "Feature", "properties": {}, "geometry": _box(0, 0, 60, 100)}],
        },
    )
    out = tmp_path / "zonal.geojson"
    _run_worker(
        monkeypatch,
        "raster_tools.zonal_stats",
        {"input_path": str(ramp), "output_path": str(out), "zones_path": str(zones)},
    )
    fc = json.loads(out.read_text())
    assert "TRANSVERSE" in fc["crs"]["properties"]["name"].upper()
    assert fc["features"][0]["properties"]["count"] > 0


def test_zonal_statistics_rejects_bad_inputs(
    tmp_path: Path, ramp: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    empty = _write_geojson(
        tmp_path / "empty.geojson", {"type": "FeatureCollection", "features": []}
    )
    zones = _write_geojson(tmp_path / "zones.geojson", _box(0, 0, 1, 1))
    no_crs = _write_raster(tmp_path / "nocrs.tif", np.ones((3, 3)), crs=None)
    cases = [
        ({"input_path": str(ramp), "zones_path": str(empty)}, "no features"),
        ({"input_path": str(ramp), "zones_path": str(zones), "band": 2}, "Band 2 out of range"),
        ({"input_path": str(no_crs), "zones_path": str(zones)}, "has no CRS"),
    ]
    for params, message in cases:
        with pytest.raises(SystemExit, match=message):
            _run_worker(
                monkeypatch,
                "raster_tools.zonal_stats",
                {**params, "output_path": str(tmp_path / "z.geojson")},
            )


# --- clip by mask ---------------------------------------------------------------


def test_clip_mask_crops_to_a_projected_mask(
    tmp_path: Path, ramp: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    mask = _write_geojson(
        tmp_path / "mask.geojson",
        {
            "type": "FeatureCollection",
            "crs": _crs_member("urn:ogc:def:crs:EPSG::3857"),
            "features": [
                {"type": "Feature", "properties": {}, "geometry": _box(0, 70, 30, 100)},
                {"type": "Feature", "properties": {}, "geometry": None},
            ],
        },
    )
    out = tmp_path / "clip.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.clip_mask",
        {"input_path": str(ramp), "output_path": str(out), "mask_path": str(mask)},
    )
    assert _result(capsys) == {"output_path": str(out)}
    with rasterio.open(out) as ds:
        assert (ds.width, ds.height) == (3, 3)
        assert ds.nodata == -9999.0
        np.testing.assert_array_equal(ds.read(1), [[1, 2, 3], [7, 8, 9], [13, 14, 15]])


def test_clip_mask_without_nodata_writes_a_validity_mask(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    src = _write_raster(tmp_path / "src.tif", np.full((6, 6), 5.0), nodata=None)
    # A WGS84 Feature (the GeoJSON default) over the left half of the raster.
    mask = _write_geojson(
        tmp_path / "mask.geojson",
        {"type": "Feature", "properties": {}, "geometry": _box(-0.001, -0.001, 0.00027, 0.002)},
    )
    out = tmp_path / "clip.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.clip_mask",
        {
            "input_path": str(src),
            "output_path": str(out),
            "mask_path": str(mask),
            "crop": False,
            "all_touched": True,
        },
    )
    with rasterio.open(out) as ds:
        assert (ds.width, ds.height) == (6, 6)
        valid = ds.dataset_mask()
    assert valid[0, 0] == 255
    assert valid[0, 5] == 0


@pytest.mark.parametrize(
    ("crs_name", "warning"),
    [
        ("bogus", "could not parse mask CRS 'bogus';"),
        ("EPSG:999999", "could not parse mask CRS 'EPSG:999999' ("),
    ],
)
def test_clip_mask_warns_on_unparseable_crs(
    tmp_path: Path,
    ramp: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    crs_name: str,
    warning: str,
) -> None:
    mask = _write_geojson(
        tmp_path / "mask.geojson",
        {**_box(-0.001, -0.001, 0.001, 0.002), "crs": _crs_member(crs_name)},
    )
    out = tmp_path / "clip.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.clip_mask",
        {"input_path": str(ramp), "output_path": str(out), "mask_path": str(mask)},
    )
    assert warning in capsys.readouterr().err
    assert out.is_file()


def test_clip_mask_rejects_bad_inputs(
    tmp_path: Path, ramp: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    empty = _write_geojson(
        tmp_path / "empty.geojson", {"type": "Feature", "properties": {}, "geometry": None}
    )
    mask = _write_geojson(tmp_path / "mask.geojson", _box(0, 0, 1, 1))
    no_crs = _write_raster(tmp_path / "nocrs.tif", np.ones((3, 3)), crs=None)
    for raster, mask_path, message in (
        (ramp, empty, "no geometries"),
        (no_crs, mask, "has no CRS"),
    ):
        with pytest.raises(SystemExit, match=message):
            _run_worker(
                monkeypatch,
                "raster_tools.clip_mask",
                {
                    "input_path": str(raster),
                    "output_path": str(tmp_path / "c.tif"),
                    "mask_path": str(mask_path),
                },
            )


# --- rasters stored as YCbCr or CMYK ---------------------------------------------


@pytest.mark.parametrize(
    ("bands", "storage"),
    [(3, {"photometric": "ycbcr", "compress": "jpeg"}), (4, {"photometric": "cmyk"})],
    ids=["ycbcr", "cmyk"],
)
@pytest.mark.parametrize(
    ("tool", "params"),
    [
        ("aspect", {}),
        ("clip_extent", {"minx": 50, "miny": 30, "maxx": 200, "maxy": 190}),
        ("clip_mask", {"mask_path": "mask.geojson"}),
        ("focal", {}),
        ("hillshade", {}),
        ("mosaic", {"raster_2": "in.tif"}),
        ("raster_calc", {"expression": "A1 + A2"}),
        ("reclassify", {"table": "0:100:1,100:256:2"}),
        ("reproject", {"dst_crs": "EPSG:4326"}),
        ("resample", {"resolution": 20}),
        ("slope", {}),
    ],
)
def test_the_color_storage_does_not_matter(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    tool: str,
    params: dict,
    bands: int,
    storage: dict,
) -> None:
    def run(name: str, pixels: np.ndarray, options: dict) -> tuple[np.ndarray, tuple]:
        folder = tmp_path / name
        folder.mkdir()
        _write_geojson(
            folder / "mask.geojson", {**_box(50, 30, 200, 190), "crs": _crs_member("EPSG:3857")}
        )
        with rasterio.open(
            folder / "in.tif",
            "w",
            driver="GTiff",
            width=32,
            height=32,
            count=bands,
            dtype="uint8",
            crs="EPSG:3857",
            transform=from_origin(0, 320, 10, 10),
            **options,
        ) as dst:
            dst.write(pixels)
        with rasterio.open(folder / "in.tif") as src:
            decoded = src.read()
        files = {k: str(folder / params[k]) for k in ("mask_path", "raster_2") if k in params}
        _run_worker(
            monkeypatch,
            f"raster_tools.{tool}",
            {
                **params,
                **files,
                "input_path": str(folder / "in.tif"),
                "output_path": str(folder / "out.tif"),
            },
        )
        with rasterio.open(folder / "out.tif") as out:
            return decoded, (out.read(), out.dataset_mask(), out.colorinterp, out.transform)

    rows, cols = np.mgrid[0:32, 0:32]
    pixels = np.stack([rows * 8, cols * 8, 255 - rows * 8, rows + cols]).astype("uint8")[:bands]
    decoded, stored = run("stored", pixels, storage)
    # The same picture in a plain RGB raster: the values that GDAL reads from the first one.
    _, plain = run("plain", decoded, {})
    np.testing.assert_array_equal(stored[0], plain[0])
    np.testing.assert_array_equal(stored[1], plain[1])
    assert stored[2:] == plain[2:]


# --- cells without data -----------------------------------------------------------


@pytest.mark.parametrize("resampling", ["nearest", "bilinear"])
@pytest.mark.parametrize(
    ("bands", "dtype", "marked_by"),
    [
        (1, "uint8", "nothing"),
        (2, "float32", "nothing"),
        (1, "int16", "nodata"),
        (3, "uint8", "mask"),
        (2, "uint8", "alpha"),
        (4, "uint8", "alpha"),
        (4, "uint16", "alpha"),
    ],
)
@pytest.mark.parametrize(
    ("tool", "params"),
    [
        ("reproject", {"dst_crs": "EPSG:3857"}),
        ("resample", {"resolution": 700}),
        ("clip_extent", {"minx": 300000, "miny": 5480000, "maxx": 320000, "maxy": 5500000}),
        ("clip_mask", {}),
    ],
)
def test_cells_without_data_stay_empty(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tool: str,
    params: dict,
    bands: int,
    dtype: str,
    marked_by: str,
    resampling: str,
) -> None:
    """The cells outside of the source, which lies at an angle, and those it has no data for."""
    data = np.full((bands, 20, 20), 100)
    empty = np.zeros((20, 20), dtype=bool)
    if marked_by == "alpha":
        data[-1] = np.iinfo(dtype).max
    if marked_by != "nothing":
        empty[:5, :5] = True
        data[:, empty] = 0
    path = _write_raster(
        tmp_path / "in.tif",
        data,
        crs="EPSG:32633",
        nodata=0 if marked_by == "nodata" else None,
        origin=(300000.0, 5500000.0),
        res=1000,
        dtype=dtype,
    )
    with rasterio.open(path, "r+") as ds:
        if marked_by == "mask":
            ds.write_mask(~empty)
        if marked_by == "alpha":
            colors = {2: ["gray"], 4: ["red", "green", "blue"]}[bands] + ["alpha"]
            ds.colorinterp = [ColorInterp[name] for name in colors]
        colorinterp = ds.colorinterp
    if tool == "clip_mask":
        box = {**_box(300000, 5480000, 320000, 5500000), "crs": _crs_member("EPSG:32633")}
        params = {"mask_path": str(_write_geojson(tmp_path / "mask.geojson", box))}
    out = tmp_path / "out.tif"
    _run_worker(
        monkeypatch,
        f"raster_tools.{tool}",
        {"input_path": str(path), "output_path": str(out), "resampling": resampling, **params},
    )
    _result(capsys)
    with rasterio.open(out) as ds:
        valid = ds.dataset_mask() > 0
        values = ds.read(1)
        assert ds.colorinterp == colorinterp
        centers = np.array([ds.xy(row, col) for row, col in np.ndindex(ds.shape)]).T
        xs, ys = warp_transform(ds.crs, "EPSG:32633", *centers)
    # The values of the empty cells do not mix into the others.
    assert set(values[valid]) == {100}
    cols = np.reshape((np.array(xs) - 300000) / 1000, values.shape)
    rows = np.reshape((5500000 - np.array(ys)) / 1000, values.shape)
    inside = (cols >= 0) & (cols < 20) & (rows >= 0) & (rows < 20)
    if marked_by != "nothing":
        inside &= (cols >= 5) | (rows >= 5)
    # GDAL approximates the positions, so a cell can only differ next to one across the edge.
    around = np.pad(inside, 1, mode="edge")
    neighbors = [around[:-2, 1:-1], around[2:, 1:-1], around[1:-1, :-2], around[1:-1, 2:]]
    at_edge = np.any([n != inside for n in neighbors], axis=0)
    assert not ((valid != inside) & ~at_edge).any()
    # The output has empty cells exactly when the source does or the grid is turned.
    assert (~valid).any() == (tool == "reproject" or marked_by != "nothing")


@pytest.mark.parametrize("dtype", ["uint8", "uint16"])
@pytest.mark.parametrize("resampling", ["nearest", "bilinear"])
@pytest.mark.parametrize(
    ("tool", "params"),
    [("reproject", {"dst_crs": "EPSG:32633"}), ("resample", {"resolution": 1000})],
)
def test_a_mask_next_to_an_alpha_band_keeps_its_cells_empty(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    tool: str,
    params: dict,
    resampling: str,
    dtype: str,
) -> None:
    """The cells hidden by a mask stay empty where the alpha band says they are opaque."""
    data = np.full((4, 20, 20), 100)
    data[-1] = np.iinfo(dtype).max
    empty = np.zeros((20, 20), dtype=bool)
    empty[5:10, 5:10] = True
    data[:3, empty] = 30
    path = _write_raster(
        tmp_path / "in.tif",
        data,
        crs="EPSG:32633",
        nodata=None,
        origin=(300000.0, 5500000.0),
        res=1000,
        dtype=dtype,
    )
    with rasterio.open(path, "r+") as ds:
        ds.colorinterp = [ColorInterp.red, ColorInterp.green, ColorInterp.blue, ColorInterp.alpha]
        ds.write_mask(~empty)
    out = tmp_path / "out.tif"
    _run_worker(
        monkeypatch,
        f"raster_tools.{tool}",
        {"input_path": str(path), "output_path": str(out), "resampling": resampling, **params},
    )
    with rasterio.open(out) as ds:
        assert ds.colorinterp[-1] == ColorInterp.alpha
        np.testing.assert_array_equal(ds.dataset_mask() == 0, empty)
        assert set(ds.read(1)[~empty]) == {100}


# --- color tables ---------------------------------------------------------------


def _write_classes(path: Path, colors: dict, dtype: str = "uint8", bands: int = 1, **kw) -> str:
    """Write a raster of the classes 1 to 4 with a color table, and return its path."""
    classes = np.arange(64).reshape(8, 8) % 4 + 1
    kw.setdefault("nodata", None)
    _write_raster(path, np.stack([classes, np.full((8, 8), 255)][:bands]), dtype=dtype, **kw)
    with rasterio.open(path, "r+") as ds:
        ds.write_colormap(1, colors)
    return str(path)


CLASS_COLORS = {value: (value * 40, 255 - value * 40, value, 255) for value in range(1, 5)}


@pytest.mark.parametrize("nodata", [None, 0.0])
@pytest.mark.parametrize(("dtype", "bands"), [("uint8", 1), ("uint16", 1), ("uint8", 2)])
@pytest.mark.parametrize(
    ("tool", "params"),
    [
        ("clip_extent", {"minx": 5, "miny": 45, "maxx": 55, "maxy": 95}),
        ("clip_mask", {}),
        ("mosaic", {}),
        ("reproject", {"dst_crs": "EPSG:32631"}),
        ("resample", {"resolution": 5, "resampling": "nearest"}),
    ],
)
def test_the_color_table_is_kept(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tool: str,
    params: dict,
    dtype: str,
    bands: int,
    nodata: float | None,
) -> None:
    path = _write_classes(tmp_path / "in.tif", CLASS_COLORS, dtype, bands, nodata=nodata)
    if tool == "mosaic":
        # The alpha of a color depends on the nodata value.
        params = {
            "raster_2": _write_classes(
                tmp_path / "b.tif", CLASS_COLORS, dtype, bands, nodata=None, origin=(80.0, 100.0)
            )
        }
    elif tool == "clip_mask":
        box = {**_box(5, 45, 55, 95), "crs": _crs_member("EPSG:3857")}
        params = {"mask_path": str(_write_geojson(tmp_path / "mask.geojson", box))}
    out = tmp_path / "out.tif"
    _run_worker(
        monkeypatch,
        f"raster_tools.{tool}",
        {"input_path": path, "output_path": str(out), **params},
    )
    assert "color table" not in capsys.readouterr().out
    with rasterio.open(out) as ds:
        table = ds.colormap(1)
        assert {value: table[value] for value in CLASS_COLORS} == CLASS_COLORS
        assert set(np.unique(ds.read(1))) - {0} == set(CLASS_COLORS)


@pytest.mark.parametrize(
    ("resampling", "warns"),
    [
        *((name, False) for name in ("nearest", "mode", "min", "max", "med", "q1", "q3")),
        *((name, True) for name in ("bilinear", "cubic", "average")),
    ],
)
@pytest.mark.parametrize(
    ("tool", "params"), [("reproject", {"dst_crs": "EPSG:32631"}), ("resample", {"resolution": 5})]
)
def test_a_method_that_mixes_classes_gives_a_warning(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tool: str,
    params: dict,
    resampling: str,
    warns: bool,
) -> None:
    classes = _write_classes(tmp_path / "in.tif", CLASS_COLORS)
    plain = str(_write_raster(tmp_path / "plain.tif", np.ones((8, 8))))
    for path, expected in ((classes, warns), (plain, False)):
        _run_worker(
            monkeypatch,
            f"raster_tools.{tool}",
            {
                "input_path": path,
                "output_path": str(tmp_path / "out.tif"),
                "resampling": resampling,
                **params,
            },
        )
        assert ("If its values are classes" in capsys.readouterr().out) == expected


@pytest.mark.parametrize(
    ("resampling", "mixes"),
    [
        *((name, False) for name in ("nearest", "mode", "min", "max", "med", "q1", "q3")),
        *((name, True) for name in ("bilinear", "cubic", "average")),
    ],
)
def test_a_method_without_the_warning_only_gives_values_of_the_raster(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, resampling: str, mixes: bool
) -> None:
    """Each output cell covers four cells, so the median lies between two of them."""
    values = np.tile([[1, 40], [200, 90]], (4, 4))
    path = _write_raster(tmp_path / "in.tif", values, dtype="uint8", nodata=None)
    out = tmp_path / "out.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.resample",
        {
            "input_path": str(path),
            "output_path": str(out),
            "resolution": 20,
            "resampling": resampling,
        },
    )
    with rasterio.open(out) as ds:
        assert ds.shape == (4, 4)
        assert (set(np.unique(ds.read(1))) <= {1, 40, 90, 200}) != mixes


@pytest.mark.parametrize(("driver", "keeps"), [("HFA", True), ("GTiff", False)])
def test_a_geotiff_of_signed_values_cannot_have_a_color_table(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], driver: str, keeps: bool
) -> None:
    path = tmp_path / "out"
    with rasterio.open(
        path,
        "w",
        driver=driver,
        height=8,
        width=8,
        count=1,
        dtype="int16",
        crs="EPSG:3857",
        transform=from_origin(0, 100, 10, 10),
    ) as ds:
        write_color_table(ds, CLASS_COLORS)
        ds.write(np.ones((1, 8, 8), dtype="int16"))
    warned = "a GeoTIFF of type int16 cannot have a color table" in capsys.readouterr().out
    assert warned != keeps
    with rasterio.open(path) as ds:
        table = read_color_table(ds)
    assert (table is not None and table[3] == CLASS_COLORS[3]) == keeps


def test_a_palette_band_without_a_color_table(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """GDAL can mark a band as a palette and store no color table, as here with 3 bands."""
    path = _write_raster(tmp_path / "in.tif", np.ones((3, 8, 8)), dtype="uint8", nodata=None)
    with rasterio.open(path, "r+") as ds:
        ds.write_colormap(1, CLASS_COLORS)
    with rasterio.open(path) as ds:
        if ds.colorinterp[0] != ColorInterp.palette:
            pytest.skip("this GDAL version does not mark the band")
        with pytest.raises(ValueError):
            ds.colormap(1)
        assert read_color_table(ds) is None
    out = tmp_path / "out.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.resample",
        {"input_path": str(path), "output_path": str(out), "resolution": 5},
    )
    with rasterio.open(out) as ds:
        assert (ds.read() == 1).all()


@pytest.mark.parametrize("has_table", [True, False])
@pytest.mark.parametrize(
    ("tool", "params"),
    [
        ("clip_extent", {"minx": 5, "miny": 45, "maxx": 55, "maxy": 95}),
        ("reproject", {"dst_crs": "EPSG:32631", "resampling": "nearest"}),
        ("resample", {"resolution": 5, "resampling": "nearest"}),
    ],
)
def test_a_palette_next_to_an_alpha_band(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, tool: str, params: dict, has_table: bool
) -> None:
    """A band that is marked as a palette but has no color table becomes a gray one."""
    path = tmp_path / "in.tif"
    if has_table:
        _write_classes(path, CLASS_COLORS, bands=2)
    else:
        _write_raster(path, np.full((2, 8, 8), 255), dtype="uint8", nodata=None)
    with rasterio.open(path, "r+") as ds:
        ds.colorinterp = [ColorInterp.palette, ColorInterp.alpha]
    out = tmp_path / "out.tif"
    _run_worker(
        monkeypatch,
        f"raster_tools.{tool}",
        {"input_path": str(path), "output_path": str(out), **params},
    )
    with rasterio.open(out) as ds:
        first = ColorInterp.palette if has_table else ColorInterp.gray
        assert ds.colorinterp == (first, ColorInterp.alpha)
        assert (read_color_table(ds) is not None) == has_table


def test_mosaic_keeps_a_color_table_next_to_an_alpha_band(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    paths = []
    for x in (0.0, 80.0):
        paths.append(_write_classes(tmp_path / f"{x}.tif", CLASS_COLORS, bands=2, origin=(x, 100)))
        with rasterio.open(paths[-1], "r+") as ds:
            ds.colorinterp = [ColorInterp.palette, ColorInterp.alpha]
    out = tmp_path / "out.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": paths[0], "raster_2": paths[1], "output_path": str(out)},
    )
    with rasterio.open(out) as ds:
        assert ds.colorinterp == (ColorInterp.palette, ColorInterp.alpha)
        table = ds.colormap(1)
        assert {value: table[value] for value in CLASS_COLORS} == CLASS_COLORS


@pytest.mark.parametrize("dtypes", [("uint8", "uint16"), ("uint16", "uint8")])
def test_mosaic_keeps_the_same_colors_of_8_bit_and_16_bit_rasters(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, dtypes: tuple[str, str]
) -> None:
    """GDAL fills the color table up to 256 or 65536 colors, depending on the type."""
    a = _write_classes(tmp_path / "a.tif", CLASS_COLORS, dtypes[0])
    b = _write_classes(tmp_path / "b.tif", CLASS_COLORS, dtypes[1], origin=(80.0, 100.0))
    out = tmp_path / "out.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": a, "raster_2": b, "output_path": str(out)},
    )
    with rasterio.open(out) as ds:
        table = ds.colormap(1)
        assert {value: table[value] for value in CLASS_COLORS} == CLASS_COLORS


@pytest.mark.parametrize("bands", [1, 2])
@pytest.mark.parametrize("second", ["other colors", "no colors"])
def test_mosaic_of_rasters_with_different_color_tables_has_none(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    second: str,
    bands: int,
) -> None:
    a = _write_classes(tmp_path / "a.tif", CLASS_COLORS, bands=bands)
    b = tmp_path / "b.tif"
    if second == "no colors":
        _write_raster(b, np.ones((bands, 8, 8)), dtype="uint8", nodata=None)
    else:
        _write_classes(b, {**CLASS_COLORS, 3: (9, 9, 9, 255)}, bands=bands)
    if bands == 2:
        for path in (a, b):
            with rasterio.open(path, "r+") as ds:
                ds.colorinterp = [ds.colorinterp[0], ColorInterp.alpha]
    out = tmp_path / "out.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": a, "raster_2": str(b), "output_path": str(out)},
    )
    assert "do not all have the same color table" in capsys.readouterr().out
    with rasterio.open(out) as ds:
        assert ds.colorinterp == (ColorInterp.gray, ColorInterp.alpha)[:bands]


# --- mosaic ---------------------------------------------------------------------


def test_mosaic_unions_footprints_and_warns_on_mixed_nodata(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    a = _write_raster(tmp_path / "a.tif", np.full((6, 6), 1.0))
    # Shifted 30 m east (3 pixels) with larger values and a different nodata.
    b = _write_raster(tmp_path / "b.tif", np.full((6, 6), 5.0), origin=(30.0, 100.0), nodata=-1.0)
    out = tmp_path / "mosaic.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {
            "input_path": str(a),
            "raster_2": str(b),
            "raster_3": "  ",
            "output_path": str(out),
            "method": "MAX",
        },
    )
    captured = capsys.readouterr().out
    assert "different nodata values" in captured
    assert "Merged 2 rasters (method=max)" in captured
    with rasterio.open(out) as ds:
        assert (ds.width, ds.height) == (9, 6)
        assert ds.nodata == -9999.0
        arr = ds.read(1)
    assert arr[0, 0] == 1.0
    assert arr[0, 4] == 5.0  # the overlap takes the max
    assert arr[0, 8] == 5.0


@pytest.mark.parametrize("nodata", [None, 9.0])
@pytest.mark.parametrize("swap", [False, True])
@pytest.mark.parametrize(
    ("types", "values", "expected"),
    [
        (("uint8", "int16"), ([1, 2], [300, -5]), "int16"),
        (("uint16", "int16"), ([65535, 1], [-5, 7]), "int32"),
        (("int16", "float32"), ([100, 200], [300.75, 40000]), "float32"),
        (("int32", "float32"), ([16777217, 1], [0.5, 2]), "float64"),
        (("float32", "float64"), ([1.5, 2.5], [1.23456789012345, 4]), "float64"),
    ],
)
def test_mosaic_has_a_type_for_the_values_of_all_rasters(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    types: tuple[str, str],
    values: tuple[list, list],
    expected: str,
    swap: bool,
    nodata: float | None,
) -> None:
    paths = [
        str(
            _write_raster(
                tmp_path / f"{i}.tif",
                np.array([cells], dtype=dtype),
                dtype=dtype,
                nodata=nodata,
                origin=(20.0 * i, 100.0),
            )
        )
        for i, (dtype, cells) in enumerate(zip(types, values, strict=True))
    ]
    out = tmp_path / "mosaic.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": paths[swap], "raster_2": paths[not swap], "output_path": str(out)},
    )
    assert f"different data types ({types[swap]}, {types[not swap]}); using {expected}." in (
        capsys.readouterr().out
    )
    with rasterio.open(out) as src:
        assert src.dtypes == (expected,)
        assert src.read(1).tolist() == [values[0] + values[1]]


@pytest.mark.parametrize(
    ("dtype", "value", "nodata", "empty"),
    [
        ("float32", 0.5, None, np.nan),
        ("int16", -7, None, 0),
        ("float32", 0.5, 200, 200),
        ("int16", -7, 200, 200),
    ],
)
def test_mosaic_of_rasters_with_a_gap_and_different_types(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    dtype: str,
    value: float,
    nodata: float | None,
    empty: float,
) -> None:
    a = _write_raster(tmp_path / "a.tif", np.array([[1, 2]]), dtype="uint8", nodata=nodata)
    b = _write_raster(
        tmp_path / "b.tif", np.array([[value]]), dtype=dtype, nodata=nodata, origin=(30.0, 100.0)
    )
    out = tmp_path / "mosaic.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": str(a), "raster_2": str(b), "output_path": str(out)},
    )
    with rasterio.open(out) as src:
        np.testing.assert_array_equal(src.read(1), [[1, 2, empty, value]])
        assert src.dataset_mask().tolist() == [[255, 255, 0, 255]]


@pytest.mark.parametrize("dtype", ["int32", "float32"])
def test_mosaic_keeps_a_value_next_to_nodata_in_a_float_type(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, dtype: str
) -> None:
    """np.isclose, which merge uses for float types, takes 1000001 for 1000000."""
    a = _write_raster(tmp_path / "a.tif", [[1000001, 1000000]], dtype=dtype, nodata=1000000)
    b = _write_raster(tmp_path / "b.tif", [[2, 0.5, 1000000]], nodata=1000000)
    out = tmp_path / "mosaic.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": str(a), "raster_2": str(b), "output_path": str(out)},
    )
    with rasterio.open(out) as src:
        assert src.read(1).tolist() == [[1000001, 0.5, 1000000]]
        assert src.nodata == 1000000
        assert (src.dataset_mask() > 0).tolist() == [[True, True, False]]


def test_mosaic_takes_nan_for_an_empty_cell_next_to_a_nodata_value(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    a = _write_raster(tmp_path / "a.tif", [[1, np.nan, np.nan]])
    b = _write_raster(tmp_path / "b.tif", [[2, 3, -9999.0]])
    out = tmp_path / "mosaic.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": str(a), "raster_2": str(b), "output_path": str(out)},
    )
    with rasterio.open(out) as src:
        assert src.read(1).tolist() == [[1, 3, -9999.0]]


@pytest.mark.parametrize(
    "dtype",
    ["uint8", "uint16", "int16", "uint32", "int32", "uint64", "int64", "float32", "float64"],
)
def test_the_alpha_of_an_opaque_cell_is_that_of_gdal(tmp_path: Path, dtype: str) -> None:
    path = _write_raster(tmp_path / "in.tif", np.ones((2, 2)), dtype=dtype, nodata=None)
    with rasterio.open(path) as src, WarpedVRT(src, add_alpha=True) as vrt:
        assert (vrt.read(2) == _opaque(dtype)).all()


@pytest.mark.parametrize("nodata", [None, 7])
@pytest.mark.parametrize("swap", [False, True])
@pytest.mark.parametrize(
    ("types", "expected"),
    [
        (("uint8", "uint16"), "uint16"),
        (("uint8", "int16"), "int16"),
        (("uint16", "int32"), "int32"),
        (("uint8", "float32"), "float32"),
    ],
)
def test_mosaic_scales_the_alpha_to_its_type(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    types: tuple[str, str],
    expected: str,
    swap: bool,
    nodata: int | None,
) -> None:
    paths, alphas = [], []
    full = _opaque(expected)
    for i, dtype in enumerate(types):
        # Opaque, and just above half of that.
        alpha = _opaque(dtype)
        data = np.array([[[1, 200]], [[alpha, alpha // 2 + 1]]])
        alphas += [full, round((alpha // 2 + 1) * full / alpha)]
        paths.append(
            str(
                _write_raster(
                    tmp_path / f"{i}.tif", data, dtype=dtype, nodata=nodata, origin=(20.0 * i, 100)
                )
            )
        )
        with rasterio.open(paths[-1], "r+") as ds:
            ds.colorinterp = [ColorInterp.gray, ColorInterp.alpha]
    out = tmp_path / "mosaic.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": paths[swap], "raster_2": paths[not swap], "output_path": str(out)},
    )
    with rasterio.open(out) as src:
        assert src.dtypes == (expected, expected)
        # With a nodata value, the mosaic does not mark the band, also for a single type.
        assert (src.colorinterp[1] == ColorInterp.alpha) == (nodata is None)
        assert src.read(1).tolist() == [[1, 200, 1, 200]]
        assert src.read(2).tolist() == [alphas]


def test_mosaic_keeps_an_alpha_band_as_data_where_the_first_raster_has_none(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    paths = []
    for i, (dtype, value) in enumerate([("uint8", 100), ("uint8", 255), ("uint16", 1000)]):
        data = np.array([[[1]], [[value]]])
        paths.append(
            str(
                _write_raster(
                    tmp_path / f"{i}.tif", data, dtype=dtype, nodata=None, origin=(10.0 * i, 100)
                )
            )
        )
    with rasterio.open(paths[1], "r+") as ds:
        ds.colorinterp = [ColorInterp.gray, ColorInterp.alpha]
    out = tmp_path / "mosaic.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {
            "input_path": paths[0],
            "raster_2": paths[1],
            "raster_3": paths[2],
            "output_path": str(out),
        },
    )
    with rasterio.open(out) as src:
        assert ColorInterp.alpha not in src.colorinterp
        assert src.read(2).tolist() == [[100, 255, 1000]]


@pytest.mark.parametrize(
    ("types", "expected"),
    [
        (("complex64", "complex_int16"), "complex64"),
        (("complex_int16", "complex64"), "complex64"),
        (("complex_int16", "complex_int16"), "complex_int16"),
    ],
)
def test_mosaic_of_complex_rasters(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, types: tuple[str, str], expected: str
) -> None:
    paths = []
    for i, dtype in enumerate(types):
        paths.append(str(tmp_path / f"{i}.tif"))
        with rasterio.open(
            paths[-1],
            "w",
            driver="GTiff",
            height=1,
            width=1,
            count=1,
            dtype=dtype,
            crs="EPSG:3857",
            transform=from_origin(10 * i, 100, 10, 10),
        ) as ds:
            ds.write(np.array([[[3 - 4j]]], dtype="complex64"))
    out = tmp_path / "mosaic.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": paths[0], "raster_2": paths[1], "output_path": str(out)},
    )
    with rasterio.open(out) as src:
        assert src.dtypes == (expected,)
        assert src.read(1).tolist() == [[3 - 4j, 3 - 4j]]


@pytest.mark.parametrize(
    ("types", "expected", "warns"),
    [
        (("uint64", "int64"), "float64", True),
        (("int64", "complex64"), "complex128", True),
        (("int32", "float32"), "float64", False),
    ],
)
def test_mosaic_warns_when_the_type_rounds_whole_numbers(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    types: tuple[str, str],
    expected: str,
    warns: bool,
) -> None:
    a, b = (
        str(_write_raster(tmp_path / f"{t}.tif", np.ones((2, 2)), dtype=t, nodata=None))
        for t in types
    )
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": a, "raster_2": b, "output_path": str(tmp_path / "out.tif")},
    )
    printed = capsys.readouterr().out
    assert f"using {expected}." in printed
    assert ("rounds whole numbers" in printed) == warns


@pytest.mark.parametrize(
    ("dtype", "nodata", "cells", "expected", "output_nodata"),
    [
        # The nodata value of the second raster is free.
        ("uint8", (0, 255), ([5, 0], [0, 7, 255]), [5, 255, 0, 7, 255], 255),
        # Neither is, so another one is used.
        ("uint8", (0, 255), ([5, 0, 255], [0, 7, 255]), [5, 254, 255, 0, 7, 254], 254),
        ("int32", (0, 9), ([5, 0, 9], [0, 7]), [5, 2147483647, 9, 0, 7], 2147483647),
        ("float32", (0, -1), ([5, 0], [0, 7, -1]), [5, np.nan, 0, 7, np.nan], np.nan),
        ("float32", (np.nan, -1), ([5, np.nan], [0, 7, -1]), [5, np.nan, 0, 7, np.nan], np.nan),
        # The limits of a 64-bit type are not exact as a double, which writes them.
        ("int64", (0, 9), ([5, 0, 9], [0, 7]), [5, 2**53, 9, 0, 7], 2**53),
        ("uint64", (1, 9), ([0, 1, 9], [1, 7]), [0, 2**53, 9, 1, 7], 2**53),
        # The second raster has no nodata value at all.
        ("uint8", (0, None), ([5, 0], [0, 7]), [5, 255, 0, 7], 255),
        # No cell with data holds the first one, which is kept.
        ("uint8", (0, 255), ([5, 0], [3, 7, 255]), [5, 0, 3, 7, 0], 0),
    ],
)
def test_mosaic_keeps_a_value_that_is_nodata_in_the_first_raster(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    dtype: str,
    nodata: tuple[float, float | None],
    cells: tuple[list, list],
    expected: list,
    output_nodata: float,
) -> None:
    a = _write_raster(tmp_path / "a.tif", [cells[0]], dtype=dtype, nodata=nodata[0])
    b = _write_raster(
        tmp_path / "b.tif",
        [cells[1]],
        dtype=dtype,
        nodata=nodata[1],
        origin=(10.0 * len(cells[0]), 100),
    )
    out = tmp_path / "mosaic.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": str(a), "raster_2": str(b), "output_path": str(out)},
    )
    printed = capsys.readouterr().out
    assert "different nodata values" in printed
    kept = output_nodata == nodata[0] or np.isnan(nodata[0])
    assert ("since there are cells" in printed) == (not kept)
    has_data = [c != n and c == c for part, n in zip(cells, nodata, strict=True) for c in part]
    with rasterio.open(out) as src:
        assert src.dtypes == (dtype,)
        np.testing.assert_equal(src.nodata, output_nodata)
        np.testing.assert_array_equal(src.read(1), [expected])
        assert (src.dataset_mask() > 0).tolist() == [has_data]


@pytest.mark.parametrize(
    ("method", "expected"), [("first", 4), ("last", 0), ("min", 0), ("max", 4)]
)
def test_mosaic_compares_a_value_that_is_nodata_in_the_first_raster(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, method: str, expected: int
) -> None:
    a = _write_raster(tmp_path / "a.tif", [[4, 0, 0]], dtype="uint8", nodata=0)
    b = _write_raster(tmp_path / "b.tif", [[0, 0, 255]], dtype="uint8", nodata=255)
    out = tmp_path / "mosaic.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": str(a), "raster_2": str(b), "output_path": str(out), "method": method},
    )
    with rasterio.open(out) as src:
        assert src.read(1).tolist() == [[expected, 0, 255]]
        assert src.nodata == 255


def test_mosaic_says_that_a_mask_is_shared_by_the_bands(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    data = np.array([[np.arange(256)], [np.ones(256)]])
    a = _write_raster(tmp_path / "a.tif", data, dtype="uint8", nodata=0)
    b = _write_raster(tmp_path / "b.tif", data, dtype="uint8", nodata=255, origin=(2560.0, 100))
    out = tmp_path / "mosaic.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": str(a), "raster_2": str(b), "output_path": str(out)},
    )
    assert "(0 vs 255); the output has none and masks its empty cells, but not those with" in (
        capsys.readouterr().out
    )
    with rasterio.open(out) as src:
        assert src.nodata is None


def test_mosaic_has_a_mask_where_every_value_is_in_use(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    a = _write_raster(tmp_path / "a.tif", [np.arange(256)], dtype="uint8", nodata=0)
    b = _write_raster(
        tmp_path / "b.tif", [np.arange(256)], dtype="uint8", nodata=255, origin=(2560.0, 100)
    )
    out = tmp_path / "mosaic.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": str(a), "raster_2": str(b), "output_path": str(out)},
    )
    assert "the output has none" in capsys.readouterr().out
    with rasterio.open(out) as src:
        assert src.nodata is None
        assert src.read(1)[0, 256:511].tolist() == list(range(255))
        assert np.flatnonzero(src.dataset_mask() == 0).tolist() == [0, 511]


def test_mosaic_rejects_bad_inputs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    a = _write_raster(tmp_path / "a.tif", np.ones((3, 3)))
    wgs = _write_raster(tmp_path / "wgs.tif", np.ones((3, 3)), crs="EPSG:4326")
    two = _write_raster(tmp_path / "two.tif", np.ones((2, 3, 3)))
    no_crs = _write_raster(tmp_path / "nocrs.tif", np.ones((3, 3)), crs=None)
    cases = [
        ({"input_path": str(a), "raster_2": str(a), "method": "mean"}, "Unsupported merge method"),
        ({"input_path": str(a)}, "at least two rasters"),
        ({"input_path": str(a), "raster_2": str(wgs)}, "same CRS"),
        ({"input_path": str(a), "raster_2": str(two)}, "same band count"),
        ({"input_path": str(no_crs), "raster_2": str(a)}, "First raster has no CRS"),
    ]
    for params, message in cases:
        with pytest.raises(SystemExit, match=message):
            _run_worker(
                monkeypatch,
                "raster_tools.mosaic",
                {**params, "output_path": str(tmp_path / "m.tif")},
            )


# --- rasters whose rows start in the south or cols in the east --------------------


def _relay(path: Path, out: Path, south_up: bool, east_to_west: bool) -> Path:
    """Write the raster at ``path`` with its rows or cols in the other order.

    Args:
        path: A north-up raster.
        out: Destination file path.
        south_up: Start the rows in the south.
        east_to_west: Start the cols in the east.

    Returns:
        The path that was written.
    """
    with rasterio.open(path) as src:
        a, _, c, _, e, f = src.transform[:6]
        transform = rasterio.Affine(
            -a if east_to_west else a,
            0,
            c + a * src.width if east_to_west else c,
            0,
            -e if south_up else e,
            f + e * src.height if south_up else f,
        )
        flip = np.s_[:: -1 if south_up else 1, :: -1 if east_to_west else 1]
        with rasterio.open(out, "w", **{**src.profile, "transform": transform}) as dst:
            dst.write(src.read()[(slice(None), *flip)])
            if rasterio.enums.MaskFlags.per_dataset in src.mask_flag_enums[0]:
                dst.write_mask(src.dataset_mask()[flip])
    return out


def _cells(path: Path) -> dict[tuple[float, float], list]:
    """Return the values of the valid cells of a raster by the centre of the cell."""
    with rasterio.open(path) as ds:
        data = ds.read()
        mask = ds.dataset_mask()
        return {
            ds.xy(row, col): data[:, row, col].tolist()
            for row, col in np.ndindex(ds.shape)
            if mask[row, col]
        }


@pytest.mark.parametrize("nodata", [-9999.0, None])
@pytest.mark.parametrize(("south_up", "east_to_west"), [(True, False), (False, True), (True, True)])
@pytest.mark.parametrize(
    ("tool", "params"),
    [
        ("resample", {"resolution": 20, "resampling": "average"}),
        ("resample", {"resolution": 7, "resampling": "bilinear"}),
        ("clip_extent", {"minx": 12, "miny": 28, "maxx": 41, "maxy": 75}),
        ("mosaic", {"method": "first"}),
        ("mosaic", {"method": "max"}),
    ],
)
def test_the_order_of_rows_and_cols_does_not_matter(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tool: str,
    params: dict,
    south_up: bool,
    east_to_west: bool,
    nodata: float | None,
) -> None:
    values = np.arange(2 * 8 * 6, dtype="float32").reshape(2, 8, 6) + 1
    north_up = _write_raster(tmp_path / "a.tif", values, nodata=nodata)
    # Overlaps the first raster by two cols and four rows.
    other = _write_raster(tmp_path / "b.tif", values + 200, origin=(40.0, 60.0), nodata=nodata)
    if nodata is None:
        # One cell of the overlap is only valid in the second raster.
        with rasterio.open(north_up, "r+") as ds:
            ds.write_mask(np.arange(48).reshape(8, 6) != 35)
    relaid = _relay(north_up, tmp_path / "relaid.tif", south_up, east_to_west)
    with rasterio.open(relaid) as ds:
        assert (ds.transform.e > 0, ds.transform.a < 0) == (south_up, east_to_west)
    assert _cells(relaid) == _cells(north_up)
    results = []
    for path in (north_up, relaid):
        out = tmp_path / f"out_{path.name}"
        inputs = {"input_path": str(path), "output_path": str(out)}
        if tool == "mosaic":
            inputs["raster_2"] = str(other)
        _run_worker(monkeypatch, f"raster_tools.{tool}", {**inputs, **params})
        _result(capsys)
        results.append(_cells(out))
    expected, actual = results
    if tool == "mosaic":
        first, second = _cells(north_up), _cells(other)
        # Every value of the second raster is higher.
        merged = second | first if params["method"] == "first" else first | second
        assert {cell: expected[cell] for cell in merged} == merged
    assert len(expected) > 10
    assert actual.keys() == expected.keys()
    for cell, value in expected.items():
        assert actual[cell] == pytest.approx(value)


@pytest.mark.parametrize("masked", [False, True])
def test_mosaic_keeps_64_bit_integers_and_masks_of_a_south_up_raster(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    masked: bool,
) -> None:
    # Doubles cannot tell these values apart, and 0 is nodata.
    values = np.arange(48, dtype="int64").reshape(8, 6) + 2**60
    values[::3] = 0
    a = _write_raster(tmp_path / "a.tif", values, nodata=0, dtype="int64")
    b = _write_raster(
        tmp_path / "b.tif", values + 100, origin=(40.0, 60.0), nodata=0, dtype="int64"
    )
    if masked:
        # The mask hides more cells of the overlap than the nodata value does.
        with rasterio.open(a, "r+") as ds:
            ds.write_mask((values != 0) & (values % 5 != 0))
    relaid = _relay(a, tmp_path / "relaid.tif", south_up=True, east_to_west=False)
    results = []
    for path in (a, relaid):
        out = tmp_path / f"out_{path.name}"
        _run_worker(
            monkeypatch,
            "raster_tools.mosaic",
            {
                "input_path": str(path),
                "raster_2": str(b),
                "output_path": str(out),
                "method": "min",
            },
        )
        _result(capsys)
        results.append(_cells(out))
    first, second = _cells(a), _cells(b)
    expected = first | second
    for cell in first.keys() & second.keys():
        expected[cell] = [min(pair) for pair in zip(first[cell], second[cell], strict=True)]
    assert len(expected) > 10
    assert results == [expected, expected]


@pytest.mark.parametrize("empty", [None, "mask", "nan"])
@pytest.mark.parametrize("method", ["first", "last", "min", "max"])
def test_mosaic_without_nodata_keeps_zeros_and_marks_empty_cells(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    method: str,
    empty: str | None,
) -> None:
    # Values from -2 to 2, so the overlap has zeros next to higher and lower values.
    values = (np.arange(2 * 8 * 6).reshape(2, 8, 6) % 5 - 2).astype("float32")
    a = _write_raster(tmp_path / "a.tif", values, nodata=None)
    # Overlaps the first raster by three cols and four rows, and leaves two corners empty.
    # The bands are in reverse order, so the values differ between the rasters.
    b = _write_raster(tmp_path / "b.tif", values[::-1], origin=(30.0, 60.0), nodata=None)
    hidden = np.arange(48).reshape(8, 6) % 7 == 0
    for path in (a, b):
        with rasterio.open(path, "r+") as ds:
            if empty == "mask":
                ds.write_mask(~hidden)
            elif empty == "nan":
                ds.write(np.where(hidden, np.nan, ds.read()))
    out = tmp_path / "mosaic.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {
            "input_path": str(a),
            "raster_2": str(b),
            "output_path": str(out),
            "method": method,
        },
    )
    _result(capsys)
    first, second = (
        {cell: value for cell, value in _cells(path).items() if not np.isnan(value).any()}
        for path in (a, b)
    )
    expected = second | first if method == "first" else first | second
    overlap = first.keys() & second.keys()
    if method in ("min", "max"):
        pick = {"min": min, "max": max}[method]
        for cell in overlap:
            expected[cell] = [pick(p) for p in zip(first[cell], second[cell], strict=True)]
    assert len(overlap) > 5
    assert _cells(out) == expected
    with rasterio.open(out) as ds:
        # A reader that ignores the mask does not see the empty cells as zeros either.
        assert np.isnan(ds.read()).all(axis=0).sum() == ds.width * ds.height - len(expected)


def test_mosaic_keeps_a_cell_with_data_in_one_band(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    a = _write_raster(tmp_path / "a.tif", np.ones((2, 2, 2)), nodata=None)
    values = np.array([[[3, -1], [-1, 3]], [[4, 4], [-1, -1]]])
    b = _write_raster(tmp_path / "b.tif", values, origin=(20.0, 100.0), nodata=-1)
    out = tmp_path / "mosaic.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": str(a), "raster_2": str(b), "output_path": str(out)},
    )
    _result(capsys)
    with rasterio.open(out) as ds:
        assert ds.dataset_mask()[:, 2:].tolist() == [[255, 255], [0, 255]]
        assert ds.read()[:, 0, 2].tolist() == [3, 4]


@pytest.mark.parametrize(
    ("dtype", "transparent"),
    [("uint8", 0), ("int16", 0), ("float32", 0), ("float32", np.nan)],
)
def test_mosaic_shows_the_next_raster_through_transparent_cells(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    dtype: str,
    transparent: float,
) -> None:
    alpha = np.full((4, 4), 255.0)
    alpha[0] = transparent
    a = _write_raster(
        tmp_path / "a.tif",
        np.stack([np.full((4, 4), 9), np.zeros((4, 4)), np.full((4, 4), 8), alpha]),
        nodata=None,
        dtype=dtype,
    )
    b = _write_raster(
        tmp_path / "b.tif",
        np.stack([np.full((4, 4), value) for value in (5, 6, 7, 255)]),
        origin=(20.0, 100.0),
        nodata=None,
        dtype=dtype,
    )
    for path in (a, b):
        with rasterio.open(path, "r+") as ds:
            ds.colorinterp = [ColorInterp[name] for name in ("red", "green", "blue", "alpha")]
    out = tmp_path / "mosaic.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": str(a), "raster_2": str(b), "output_path": str(out)},
    )
    _result(capsys)
    with rasterio.open(out) as ds:
        # Empty color cells are NaN in a floating-point raster.
        assert ds.read(4)[0, 0] == 0
        assert np.isnan(ds.read([1, 2, 3])[:, 0, 0]).all() == (dtype == "float32")
        merged = np.nan_to_num(ds.read())
    assert merged[:, 0, 0].tolist() == [0, 0, 0, 0]
    assert merged[:, 0, 2].tolist() == [5, 6, 7, 255]
    assert merged[:, 1, 2].tolist() == [9, 0, 8, 255]
    assert merged[:, 1, 5].tolist() == [5, 6, 7, 255]


def test_mosaic_respects_a_mask_next_to_an_alpha_band(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """An opaque cell that the mask of the raster hides stays transparent."""
    data = np.full((4, 2, 2), 255)
    a = _write_raster(tmp_path / "a.tif", data, nodata=None, dtype="uint8")
    b = _write_raster(tmp_path / "b.tif", data, origin=(20.0, 100.0), nodata=None, dtype="uint8")
    with rasterio.open(a, "r+") as ds:
        ds.write_mask(np.array([[False, True], [True, True]]))
    out = tmp_path / "mosaic.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": str(a), "raster_2": str(b), "output_path": str(out)},
    )
    _result(capsys)
    with rasterio.open(out) as ds:
        assert ds.colorinterp[3] == ColorInterp.alpha
        assert ds.read()[:, 0].tolist() == [[0, 255, 255, 255]] * 4


@pytest.mark.parametrize(
    ("dtypes", "expected"),
    [
        (("uint8", "uint8"), "uint8"),
        (("uint16", "uint16"), "uint16"),
        (("float32", "float32"), "float32"),
        (("uint8", "int16"), "int16"),
        (("uint8", "float32"), "float32"),
    ],
)
def test_mosaic_keeps_the_alpha_band_and_makes_gaps_transparent(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    dtypes: tuple[str, str],
    expected: str,
) -> None:
    """A gray and alpha mosaic keeps its alpha band, with 0 where no raster has data."""
    paths = []
    for x, dtype in zip((0.0, 30.0), dtypes, strict=True):
        data = np.stack([np.zeros((2, 2)), np.full((2, 2), _opaque(dtype))])
        paths.append(
            _write_raster(tmp_path / f"{x}.tif", data, origin=(x, 100.0), nodata=None, dtype=dtype)
        )
    for path in paths:
        with rasterio.open(path, "r+") as ds:
            ds.colorinterp = [ColorInterp.gray, ColorInterp.alpha]
    out = tmp_path / "mosaic.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.mosaic",
        {"input_path": str(paths[0]), "raster_2": str(paths[1]), "output_path": str(out)},
    )
    _result(capsys)
    with rasterio.open(out) as ds:
        assert ds.colorinterp == (ColorInterp.gray, ColorInterp.alpha)
        full = _opaque(expected)
        assert ds.read(2).tolist() == [[full, full, 0, full, full]] * 2
        assert ds.read(1)[:, [0, 1, 3, 4]].tolist() == [[0, 0, 0, 0]] * 2
        assert np.isnan(ds.read(1)[:, 2]).all() == (expected == "float32")
        assert ds.dtypes == (expected, expected)
        assert (ds.dataset_mask() > 0).tolist() == [[True, True, False, True, True]] * 2


# --- contour --------------------------------------------------------------------


def test_contour_lines_carry_levels_and_projected_crs(
    tmp_path: Path, ramp: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    pytest.importorskip("contourpy")
    out = tmp_path / "contours.geojson"
    _run_worker(
        monkeypatch,
        "raster_tools.contour",
        {
            "input_path": str(ramp),
            "output_path": str(out),
            "interval": 10,
            "base": 5,
            "attribute": "z",
        },
    )
    assert _result(capsys) == {"output_path": str(out)}
    fc = json.loads(out.read_text())
    assert fc["crs"]["properties"]["name"] == "urn:ogc:def:crs:EPSG::3857"
    levels = sorted({f["properties"]["z"] for f in fc["features"]})
    assert levels == [5.0, 15.0, 25.0, 35.0]
    for feature in fc["features"]:
        assert feature["geometry"]["type"] == "LineString"
        for x, y in feature["geometry"]["coordinates"]:
            # Pixel centres span 5..55 in x and 45..95 in y.
            assert 5 <= x <= 55 and 45 <= y <= 95


@pytest.mark.parametrize(("crs", "expect_member"), [("EPSG:4326", None), (CUSTOM_TMERC, "wkt")])
def test_contour_crs_member_by_raster_crs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, crs: str, expect_member: str | None
) -> None:
    pytest.importorskip("contourpy")
    src = _write_raster(
        tmp_path / "src.tif",
        np.arange(16, dtype="float32").reshape(4, 4),
        crs=crs,
        origin=(0, 1),
        res=0.1,
    )
    out = tmp_path / "contours.geojson"
    _run_worker(
        monkeypatch,
        "raster_tools.contour",
        {"input_path": str(src), "output_path": str(out), "interval": 4},
    )
    fc = json.loads(out.read_text())
    assert fc["features"]
    if expect_member is None:
        assert "crs" not in fc
    else:
        assert "TRANSVERSE" in fc["crs"]["properties"]["name"].upper()


def test_contour_rejects_bad_inputs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    pytest.importorskip("contourpy")
    ramp_path = _write_raster(tmp_path / "r.tif", np.arange(9, dtype="float32").reshape(3, 3))
    empty = _write_raster(tmp_path / "empty.tif", np.full((3, 3), -9999.0))
    flat = _write_raster(tmp_path / "flat.tif", np.full((3, 3), 5.0))
    cases = [
        ({"input_path": str(ramp_path), "interval": 0}, "interval must be > 0"),
        ({"input_path": str(empty), "interval": 1}, "no valid data"),
        ({"input_path": str(flat), "interval": 10}, "No contour levels"),
    ]
    for params, message in cases:
        with pytest.raises(SystemExit, match=message):
            _run_worker(
                monkeypatch,
                "raster_tools.contour",
                {**params, "output_path": str(tmp_path / "c.geojson")},
            )


# --- polygonize -----------------------------------------------------------------


def test_polygonize_integer_classes_largest_first(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    grid = np.ones((4, 6), dtype="int32")
    grid[:, 4:] = 2  # a smaller class on the right
    src = _write_raster(tmp_path / "classes.tif", grid, dtype="int32", nodata=None)
    out = tmp_path / "polys.geojson"
    _run_worker(
        monkeypatch,
        "raster_tools.polygonize",
        {"input_path": str(src), "output_path": str(out), "field": "cls", "connectivity": 8},
    )
    captured = capsys.readouterr().out
    assert "within float rounding" not in captured
    fc = json.loads(out.read_text())
    assert fc["crs"]["properties"]["name"] == "urn:ogc:def:crs:EPSG::3857"
    assert [f["properties"]["cls"] for f in fc["features"]] == [1, 2]


@pytest.mark.parametrize(("crs", "has_wkt"), [("EPSG:4326", False), (CUSTOM_TMERC, True)])
def test_polygonize_float_band_with_nan_nodata(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    crs: str,
    has_wkt: bool,
) -> None:
    grid = np.full((3, 3), 4.0, dtype="float32")
    grid[0, 0] = np.nan
    src = _write_raster(
        tmp_path / "float.tif", grid, crs=crs, nodata=float("nan"), origin=(0, 1), res=0.1
    )
    out = tmp_path / "polys.geojson"
    _run_worker(
        monkeypatch, "raster_tools.polygonize", {"input_path": str(src), "output_path": str(out)}
    )
    assert "within float rounding" in capsys.readouterr().out
    fc = json.loads(out.read_text())
    assert [f["properties"]["value"] for f in fc["features"]] == [4.0]
    assert ("crs" in fc) is has_wkt


@pytest.mark.parametrize(
    ("nodata", "expected"),
    [
        (None, [-9999, 1.25, 1.75]),
        (-9999.0, [1.25, 1.75]),
        (float("nan"), [-9999, 1.25, 1.75]),
    ],
)
def test_polygonize_leaves_out_non_finite_cells(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    nodata: float | None,
    expected: list[float],
) -> None:
    grid = [[1.25, 1.25, np.nan], [1.75, np.inf, np.nan], [1.75, -9999, -np.inf]]
    src = _write_raster(tmp_path / "float.tif", grid, nodata=nodata)
    out = tmp_path / "polys.geojson"
    _run_worker(
        monkeypatch, "raster_tools.polygonize", {"input_path": str(src), "output_path": str(out)}
    )

    def refuse(constant: str) -> None:
        raise AssertionError(f"{constant} is not valid JSON")

    fc = json.loads(out.read_text(), parse_constant=refuse)
    assert sorted(f["properties"]["value"] for f in fc["features"]) == expected


def test_polygonize_leaves_out_values_that_overflow_the_polygonizer(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """A finite cell that rasterio hands back as infinity must not reach the JSON.

    Args:
        tmp_path: Directory for the input raster and the output file.
        monkeypatch: Fixture that replaces the rasterio call.
        capsys: Fixture that captures the worker's log.
    """
    import rasterio.features

    square = {"type": "Polygon", "coordinates": [[[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]]]}

    # What GDAL before 3.12.1 yields for this float64 band. Later versions keep the
    # value, so whether the real call covers this depends on the installed one.
    monkeypatch.setattr(
        rasterio.features, "shapes", lambda *_, **__: [(square, -np.inf), (square, 2.0)]
    )
    src = _write_raster(tmp_path / "double.tif", [[-1.7e308, 2.0]], dtype="float64")
    out = tmp_path / "polys.geojson"
    _run_worker(
        monkeypatch, "raster_tools.polygonize", {"input_path": str(src), "output_path": str(out)}
    )
    fc = json.loads(out.read_text())
    assert [f["properties"]["value"] for f in fc["features"]] == [2.0]
    assert "left out 1 polygon(s)" in capsys.readouterr().out


# --- terrain (geographic CRS) ---------------------------------------------------


def test_slope_geographic_crs_converts_degrees_to_metres(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    # 0.001 deg ~ 111.32 m in latitude; a 111.32 m rise per row is a 45-degree slope.
    rows = np.arange(5, dtype="float32")[:, None] * 111.32
    dem = np.broadcast_to(rows, (5, 5)).copy()
    src = _write_raster(
        tmp_path / "dem_4326.tif", dem, crs="EPSG:4326", origin=(0.0, 0.005), res=0.001
    )
    out = tmp_path / "slope.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.slope",
        {"input_path": str(src), "output_path": str(out), "units": "degrees", "z_factor": 1},
    )
    _result(capsys)
    with rasterio.open(out) as ds:
        center = float(ds.read(1)[2, 2])
    assert center == pytest.approx(45.0, abs=0.5)


def test_hillshade_geographic_crs_matches_projected_dem(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    # Gentle 10 m rise per ~111.32 m pixel (~5.1 deg slope) near the equator.
    rows = np.arange(5, dtype="float32")[:, None] * 10.0
    dem = np.broadcast_to(rows, (5, 5)).copy()
    src_geo = _write_raster(
        tmp_path / "dem_geo.tif", dem, crs="EPSG:4326", origin=(0.0, 0.005), res=0.001
    )
    src_proj = _write_raster(
        tmp_path / "dem_proj.tif", dem, crs="EPSG:3857", origin=(0.0, 556.6), res=111.32
    )
    out_geo = tmp_path / "hs_geo.tif"
    out_proj = tmp_path / "hs_proj.tif"
    for src, out in ((src_geo, out_geo), (src_proj, out_proj)):
        _run_worker(
            monkeypatch,
            "raster_tools.hillshade",
            {"input_path": str(src), "output_path": str(out), "azimuth": 315, "altitude": 45},
        )
        _result(capsys)
    with rasterio.open(out_geo) as ds_geo, rasterio.open(out_proj) as ds_proj:
        assert abs(int(ds_geo.read(1)[2, 2]) - int(ds_proj.read(1)[2, 2])) <= 1


def test_aspect_geographic_crs_applies_latitude_scale(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    # At 60 deg N, cos(60 deg) = 0.5 so 0.001 deg longitude is ~55.66 m while
    # 0.001 deg latitude is ~111.32 m. Equal rise/run in both axes faces NW (315 deg).
    r = np.arange(5, dtype="float32")[:, None] * 111.32
    c = np.arange(5, dtype="float32")[None, :] * 55.66
    dem = r + c
    src = _write_raster(
        tmp_path / "dem_60n.tif", dem, crs="EPSG:4326", origin=(0.0, 60.0025), res=0.001
    )
    out = tmp_path / "aspect.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.aspect",
        {"input_path": str(src), "output_path": str(out)},
    )
    _result(capsys)
    with rasterio.open(out) as ds:
        center = float(ds.read(1)[2, 2])
    assert center == pytest.approx(315.0, abs=0.5)


def test_slope_geographic_crs_east_west_at_60n(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    # At 60 deg N, 0.001 deg longitude is ~55.66 m; a 55.66 m rise per col is a 45 deg slope.
    cols = np.arange(5, dtype="float32")[None, :] * 55.66
    dem = np.broadcast_to(cols, (5, 5)).copy()
    src = _write_raster(
        tmp_path / "dem_ew_60n.tif", dem, crs="EPSG:4326", origin=(0.0, 60.0025), res=0.001
    )
    out = tmp_path / "slope_ew.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.slope",
        {"input_path": str(src), "output_path": str(out), "units": "degrees", "z_factor": 1},
    )
    _result(capsys)
    with rasterio.open(out) as ds:
        center = float(ds.read(1)[2, 2])
    assert center == pytest.approx(45.0, abs=0.5)


def test_hillshade_geographic_crs_east_west_at_60n(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    # At 60 deg N, 0.001 deg longitude is ~55.66 m; compare against a 55.66 m projected DEM
    # lit directly from the west (azimuth 270 deg, altitude 45 deg) so xres scaling dominates.
    cols = np.arange(5, dtype="float32")[None, :] * 20.0
    dem = np.broadcast_to(cols, (5, 5)).copy()
    src_geo = _write_raster(
        tmp_path / "dem_ew_geo.tif", dem, crs="EPSG:4326", origin=(0.0, 60.0025), res=0.001
    )
    src_proj = _write_raster(
        tmp_path / "dem_ew_proj.tif", dem, crs="EPSG:3857", origin=(0.0, 278.3), res=55.66
    )
    out_geo = tmp_path / "hs_ew_geo.tif"
    out_proj = tmp_path / "hs_ew_proj.tif"
    for src, out in ((src_geo, out_geo), (src_proj, out_proj)):
        _run_worker(
            monkeypatch,
            "raster_tools.hillshade",
            {"input_path": str(src), "output_path": str(out), "azimuth": 270, "altitude": 45},
        )
        _result(capsys)
    with rasterio.open(out_geo) as ds_geo, rasterio.open(out_proj) as ds_proj:
        assert abs(int(ds_geo.read(1)[2, 2]) - int(ds_proj.read(1)[2, 2])) <= 1


@pytest.mark.parametrize(
    ("crs", "lat", "expected"),
    [
        ("EPSG:3857", 60, 45.0),
        ("EPSG:3857", -60, 45.0),
        ("ESRI:102113", 60, 45.0),
        # A vertical datum leaves the CRS without a code of its own.
        ("EPSG:3857+5773", 60, 45.0),
        ("EPSG:32633+5773", 60, 26.565),
        ("EPSG:32633", 60, 26.565),
    ],
)
def test_slope_web_mercator_uses_ground_metres(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    crs: str,
    lat: float,
    expected: float,
) -> None:
    # At 60 deg a 20 m Web Mercator cell is 10 m of ground, so a 10 m rise per
    # col is a 45 deg slope. In UTM the same cell is 20 m of ground.
    y = 6378137.0 * float(np.arcsinh(np.tan(np.radians(lat))))
    dem = np.broadcast_to(np.arange(5, dtype="float32")[None, :] * 10.0, (5, 5)).copy()
    src = _write_raster(tmp_path / "dem_60.tif", dem, crs=crs, origin=(0.0, y + 50.0), res=20.0)
    out = tmp_path / "slope_60.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.slope",
        {"input_path": str(src), "output_path": str(out), "units": "degrees", "z_factor": 1},
    )
    _result(capsys)
    with rasterio.open(out) as ds:
        center = float(ds.read(1)[2, 2])
    assert center == pytest.approx(expected, abs=0.01)


@pytest.mark.parametrize("south_up", [False, True])
@pytest.mark.parametrize(
    ("crs", "res", "axis", "ground_size"),
    [
        ("EPSG:4326", 10.0, 1, lambda y: 10 * 111320.0 * np.cos(np.radians(y))),
        ("EPSG:3857", 1e6, 1, lambda y: 1e6 / np.cosh(y / 6378137.0)),
        ("EPSG:3857", 1e6, 0, lambda y: 1e6 / np.cosh(y / 6378137.0)),
    ],
)
def test_slope_uses_the_latitude_of_each_row(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    crs: str,
    res: float,
    axis: int,
    ground_size: Callable[[np.ndarray], np.ndarray],
    south_up: bool,
) -> None:
    # From 7.5 rows north of the equator to 5.5 rows south of it, so rows in the
    # wrong order show. The elevation rises 1000 km per row or col.
    dem = np.indices((13, 4), dtype="float32")[axis] * 1e6
    top, bottom = 7.5 * res, -5.5 * res
    src = _write_raster(tmp_path / "tall.tif", dem, crs=crs, origin=(0.0, top), res=res)
    if south_up:
        with rasterio.open(src, "r+") as ds:
            ds.transform = rasterio.Affine(res, 0.0, 0.0, 0.0, res, bottom)
    out = tmp_path / "slope_tall.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.slope",
        {"input_path": str(src), "output_path": str(out), "units": "percent", "z_factor": 1},
    )
    _result(capsys)
    with rasterio.open(out) as ds:
        actual = ds.read(1)
    y = (np.arange(13) - 5) * res if south_up else (7 - np.arange(13)) * res
    expected = 1e6 / ground_size(y) * 100
    assert actual == pytest.approx(np.repeat(expected[:, None], 4, axis=1), rel=1e-6)


@pytest.mark.parametrize(
    ("crs", "res", "size_on_mars"),
    [
        # Mars is a sphere with its mean radius for degrees, as in the browser.
        ("EPSG:4326", 0.01, 0.01 * 111320.0 * 3389526.0 / 6371008.8),
        # The equatorial radius of Mars over the one of Web Mercator.
        ("EPSG:3857", 1000.0, 1000.0 * 3396190.0 / 6378137.0),
        # A projected metre is a metre on any body.
        ("EPSG:32633", 1000.0, 1000.0),
    ],
)
def test_slope_on_another_body(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    crs: str,
    res: float,
    size_on_mars: float,
) -> None:
    dem = np.repeat(np.arange(5, dtype="float32")[:, None] * 100.0, 5, axis=1)
    src = _write_raster(tmp_path / "dem.tif", dem, crs=crs, origin=(0.0, 2.5 * res), res=res)
    out = tmp_path / "slope.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.slope",
        {
            "input_path": str(src),
            "output_path": str(out),
            "units": "percent",
            "body_semi_major_axis_m": 3396190,
            "body_mean_radius_m": 3389526.0,
        },
    )
    _result(capsys)
    with rasterio.open(out) as ds:
        center = float(ds.read(1)[2, 2])
    assert center == pytest.approx(100.0 / size_on_mars * 100, rel=1e-6)


@pytest.mark.parametrize(
    "radius", [0, -1.0, float("nan"), float("inf"), None, "Mars", "3396190", True]
)
@pytest.mark.parametrize(
    ("crs", "name"),
    [("EPSG:3857", "body_semi_major_axis_m"), ("EPSG:4326", "body_mean_radius_m")],
)
def test_terrain_metres_per_unit_rejects_a_body_without_a_radius(
    tmp_path: Path, crs: str, name: str, radius: object
) -> None:
    from geolibre_server.workers.terrain_helpers import terrain_metres_per_unit

    dem = np.zeros((3, 3), dtype="float32")
    path = _write_raster(tmp_path / "dem.tif", dem, crs=crs)
    with rasterio.open(path) as src, pytest.raises(ValueError, match=f"{name} must be a positive"):
        terrain_metres_per_unit(src, {name: radius})


@pytest.mark.parametrize("tool", ["slope", "aspect", "hillshade"])
def test_terrain_tools_read_the_body(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, tool: str
) -> None:
    # A refused radius shows this for aspect too, whose result has no scale.
    src = _write_raster(tmp_path / "dem.tif", np.zeros((3, 3), dtype="float32"), crs="EPSG:3857")
    params = {
        "input_path": str(src),
        "output_path": str(tmp_path / "out.tif"),
        "body_semi_major_axis_m": 0,
    }
    with pytest.raises(ValueError, match="body_semi_major_axis_m must be a positive"):
        _run_worker(monkeypatch, f"raster_tools.{tool}", params)


def test_earth_mean_radius_is_that_of_the_browser() -> None:
    from geolibre_server.workers.terrain_helpers import EARTH_MEAN_RADIUS

    # EARTH_MEAN_RADIUS_METERS in packages/core/src/ellipsoids.ts.
    assert EARTH_MEAN_RADIUS == pytest.approx(6371008.7714, abs=1e-3)


@pytest.mark.parametrize("tool", ["slope", "aspect", "hillshade"])
@pytest.mark.parametrize(
    ("crs", "transform"),
    [
        # 13 rows and 9 cols, laid out in different ways.
        ("EPSG:32633", rasterio.Affine(10, 0, -45, 0, -10, 65)),
        pytest.param("EPSG:32633", rasterio.Affine(10, 0, -45, 0, 10, -65), id="south-up"),
        pytest.param("EPSG:32633", rasterio.Affine(-10, 0, 45, 0, -10, 65), id="east-to-west"),
        pytest.param(
            "EPSG:32633",
            rasterio.Affine.rotation(30) * rasterio.Affine(10, 0, -45, 0, -10, 65),
            id="rotated",
        ),
        # From 75 N to 55 S, where every row has its own cell width.
        pytest.param("EPSG:4326", rasterio.Affine(10, 0, -45, 0, -10, 75), id="tall"),
        pytest.param("EPSG:4326", rasterio.Affine(10, 0, -45, 0, 10, -55), id="tall-south-up"),
        pytest.param(
            "EPSG:4326",
            rasterio.Affine.rotation(30) * rasterio.Affine(10, 0, -45, 0, -10, 65),
            id="tall-rotated",
        ),
        pytest.param(
            "EPSG:3857", rasterio.Affine(1e6, 0, -45e5, 0, 1e6, -55e5), id="mercator-south-up"
        ),
        pytest.param(
            "EPSG:3857",
            rasterio.Affine.rotation(30) * rasterio.Affine(1e6, 0, -45e5, 0, -1e6, 75e5),
            id="mercator-rotated",
        ),
    ],
)
def test_terrain_tools_follow_the_orientation_of_the_raster(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tool: str,
    crs: str,
    transform: rasterio.Affine,
) -> None:
    # A plane that rises 0.3 per metre eastwards and 0.5 northwards. In degrees
    # and Web Mercator it does so only at the equator, and is steeper elsewhere.
    metres = 111320.0 if crs == "EPSG:4326" else 1.0
    cols, rows = np.meshgrid(np.arange(9) + 0.5, np.arange(13) + 0.5)
    x, y = transform * (cols, rows)
    src = _write_raster(tmp_path / "plane.tif", 0.3 * metres * x + 0.5 * metres * y, crs=crs)
    with rasterio.open(src, "r+") as ds:
        ds.transform = transform
    out = tmp_path / "out.tif"
    _run_worker(
        monkeypatch,
        f"raster_tools.{tool}",
        {"input_path": str(src), "output_path": str(out), "units": "percent"},
    )
    _result(capsys)
    with rasterio.open(out) as ds:
        actual = ds.read(1).astype("float64")
        assert ds.transform == transform

    east, north = np.full_like(y, 0.3), np.full_like(y, 0.5)
    if crs == "EPSG:4326":
        east /= np.cos(np.radians(y))
    elif crs == "EPSG:3857":
        east *= np.cosh(y / 6378137.0)
        north *= np.cosh(y / 6378137.0)
    downslope = np.arctan2(-east, -north)
    if tool == "slope":
        assert actual == pytest.approx(np.hypot(east, north) * 100, rel=1e-4)
    elif tool == "aspect":
        assert actual == pytest.approx(np.degrees(downslope) % 360, abs=0.01)
    else:
        # Light from the north-west, 45 degrees high.
        steepness = np.arctan(np.hypot(east, north))
        light = np.cos(steepness) + np.sin(steepness) * np.cos(np.radians(315) - downslope)
        assert actual == pytest.approx(255 * np.sqrt(0.5) * light, abs=1.01)


def test_terrain_gradients_reject_cells_without_a_size() -> None:
    from geolibre_server.workers.terrain_helpers import terrain_gradients

    ones = np.ones((3, 1))
    with pytest.raises(ValueError, match="have no size"):
        terrain_gradients(np.zeros((3, 3)), rasterio.Affine(10, 0, 0, 0, 0, 0), (ones, ones))


def test_aspect_without_georeferencing_takes_the_first_row_as_the_top(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    # Rising downwards, so the slope faces the top of the image.
    dem = np.repeat(np.arange(5, dtype="float32")[:, None], 5, axis=1)
    src = _write_raster(tmp_path / "image.tif", dem, crs=None)
    with rasterio.open(src, "r+") as ds:
        ds.transform = rasterio.Affine.identity()
    out = tmp_path / "aspect.tif"
    _run_worker(
        monkeypatch, "raster_tools.aspect", {"input_path": str(src), "output_path": str(out)}
    )
    _result(capsys)
    with rasterio.open(out) as ds:
        assert ds.read(1) == pytest.approx(np.zeros((5, 5)))


def test_slope_geographic_crs_non_degree_angular_units_grads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    # EPSG:4807 uses grads (1 grad = 0.9 deg -> 0.001 grad ~ 100.188 m in latitude).
    rows = np.arange(5, dtype="float32")[:, None] * (0.001 * 0.9 * 111320.0)
    dem = np.broadcast_to(rows, (5, 5)).copy()
    src = _write_raster(
        tmp_path / "dem_4807.tif", dem, crs="EPSG:4807", origin=(0.0, 0.005), res=0.001
    )
    out = tmp_path / "slope_grad.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.slope",
        {"input_path": str(src), "output_path": str(out), "units": "degrees", "z_factor": 1},
    )
    _result(capsys)
    with rasterio.open(out) as ds:
        center = float(ds.read(1)[2, 2])
    assert center == pytest.approx(45.0, abs=0.5)


def test_terrain_metres_per_unit_rejects_invalid_angular_unit() -> None:
    from types import SimpleNamespace

    from geolibre_server.workers.terrain_helpers import terrain_metres_per_unit

    fake_src = SimpleNamespace(
        res=(0.001, 0.001),
        bounds=SimpleNamespace(bottom=0.0, top=0.005),
        crs=SimpleNamespace(is_geographic=True, units_factor=("unknown", 0.0)),
    )
    with pytest.raises(ValueError, match="Unsupported geographic angular unit"):
        terrain_metres_per_unit(fake_src, {})


def test_interpolate_skips_malformed_and_non_finite_coordinates(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    points = _write_geojson(
        tmp_path / "bad_coords.geojson",
        {
            "type": "FeatureCollection",
            "features": [
                _point(0, 0, v=1),
                _point(10, 0, v=2),
                _point(0, 10, v=3),
                {
                    "type": "Feature",
                    "properties": {"v": 4},
                    "geometry": {"type": "Point", "coordinates": ["bad", 5]},
                },
                {
                    "type": "Feature",
                    "properties": {"v": 5},
                    "geometry": {"type": "Point", "coordinates": [None, 5]},
                },
                {
                    "type": "Feature",
                    "properties": {"v": 6},
                    "geometry": {"type": "Point", "coordinates": ["nan", 5]},
                },
                {
                    "type": "Feature",
                    "properties": {"v": 7},
                    "geometry": {"type": "Point", "coordinates": [5, "inf"]},
                },
                {
                    "type": "Feature",
                    "properties": {"v": 8},
                    "geometry": {"type": "Point", "coordinates": {"x": 1, "y": 2}},
                },
                {
                    "type": "Feature",
                    "properties": {"v": None},
                    "geometry": {"type": "Point", "coordinates": [10**400, 5]},
                },
            ],
        },
    )
    out = tmp_path / "clean.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.interpolate",
        {
            "input_path": str(points),
            "output_path": str(out),
            "field": "v",
            "method": "idw",
            "resolution": 5,
        },
    )
    captured = capsys.readouterr().out
    assert "Skipped 6 feature(s)" in captured
    with rasterio.open(out) as ds:
        arr = ds.read(1)
    assert np.isfinite(arr).all()


def test_interpolate_and_clip_mask_parse_crs_from_user_input_not_trailing_digits(
    tmp_path: Path,
    ramp: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    # 1. Custom PROJ string is accepted by CRS.from_user_input in both interpolate and clip_mask.
    pts_proj = _write_geojson(
        tmp_path / "pts_tmerc.geojson",
        {
            "type": "FeatureCollection",
            "crs": _crs_member(CUSTOM_TMERC),
            "features": [_point(0, 0, v=1), _point(20, 0, v=2), _point(0, 20, v=3)],
        },
    )
    out_tmerc = tmp_path / "tmerc.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.interpolate",
        {
            "input_path": str(pts_proj),
            "output_path": str(out_tmerc),
            "field": "v",
            "resolution": 10,
        },
    )
    assert capsys.readouterr().err == ""
    with rasterio.open(out_tmerc) as ds:
        assert ds.crs.to_epsg() is None
        assert "tmerc" in ds.crs.to_proj4()

    mask_tmerc = _write_geojson(
        tmp_path / "mask_tmerc.geojson",
        {
            "type": "FeatureCollection",
            "crs": _crs_member(CUSTOM_TMERC),
            "features": [{"type": "Feature", "properties": {}, "geometry": _box(0, 70, 30, 100)}],
        },
    )
    out_clip_tmerc = tmp_path / "clip_tmerc.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.clip_mask",
        {"input_path": str(ramp), "output_path": str(out_clip_tmerc), "mask_path": str(mask_tmerc)},
    )
    assert capsys.readouterr().err == ""
    assert out_clip_tmerc.is_file()

    # 1b. Standard legacy OGC/GML/spatialreference EPSG URIs resolve locally without network calls.
    for uri in (
        "http://www.opengis.net/def/crs/EPSG/0/3857",
        "http://www.opengis.net/gml/srs/epsg.xml#3857",
        "https://spatialreference.org/ref/epsg/3857/",
    ):
        pts_ogc_http = _write_geojson(
            tmp_path / "pts_ogc_http.geojson",
            {
                "type": "FeatureCollection",
                "crs": _crs_member(uri),
                "features": [_point(0, 0, v=1), _point(20, 0, v=2), _point(0, 20, v=3)],
            },
        )
        out_ogc_http = tmp_path / "ogc_http.tif"
        _run_worker(
            monkeypatch,
            "raster_tools.interpolate",
            {
                "input_path": str(pts_ogc_http),
                "output_path": str(out_ogc_http),
                "field": "v",
                "resolution": 10,
            },
        )
        assert capsys.readouterr().err == ""
        with rasterio.open(out_ogc_http) as ds:
            assert ds.crs.to_epsg() == 3857

    # 2. Arbitrary strings ending in digits must NOT be misparsed as EPSG:<n>.
    pts_digits = _write_geojson(
        tmp_path / "pts_digits.geojson",
        {
            "type": "FeatureCollection",
            "crs": _crs_member("Custom Albers zone 3857"),
            "features": [_point(0, 0, v=1), _point(1, 0, v=2), _point(0, 1, v=3)],
        },
    )
    out_digits = tmp_path / "digits.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.interpolate",
        {
            "input_path": str(pts_digits),
            "output_path": str(out_digits),
            "field": "v",
            "resolution": 0.5,
        },
    )
    assert "could not parse CRS 'Custom Albers zone 3857'" in capsys.readouterr().err
    with rasterio.open(out_digits) as ds:
        assert ds.crs.to_epsg() == 4326

    mask_digits = _write_geojson(
        tmp_path / "mask_digits.geojson",
        {
            "type": "Feature",
            "crs": _crs_member("Custom Albers zone 3857"),
            "properties": {},
            "geometry": _box(-0.001, -0.001, 0.001, 0.002),
        },
    )
    out_clip_digits = tmp_path / "clip_digits.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.clip_mask",
        {
            "input_path": str(ramp),
            "output_path": str(out_clip_digits),
            "mask_path": str(mask_digits),
        },
    )
    assert "could not parse mask CRS 'Custom Albers zone 3857';" in capsys.readouterr().err
    assert out_clip_digits.is_file()

    # 3. Very long EPSG digit runs must not crash with int-to-str digit limit ValueError.
    long_epsg = "EPSG:" + ("9" * 5000)
    pts_long = _write_geojson(
        tmp_path / "pts_long_epsg.geojson",
        {
            "type": "FeatureCollection",
            "crs": _crs_member(long_epsg),
            "features": [_point(0, 0, v=1), _point(1, 0, v=2), _point(0, 1, v=3)],
        },
    )
    out_long = tmp_path / "long_epsg.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.interpolate",
        {
            "input_path": str(pts_long),
            "output_path": str(out_long),
            "field": "v",
            "resolution": 0.5,
        },
    )
    assert "could not use EPSG:" in capsys.readouterr().err
    with rasterio.open(out_long) as ds:
        assert ds.crs.to_epsg() == 4326

    # 4. Loopback URLs and /vsicurl/ CRS names must never trigger outbound GDAL requests.
    import socket
    import threading

    connections: list[bytes] = []
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", 0))
    listener.listen(4)
    port = listener.getsockname()[1]
    stop_accept = threading.Event()

    def _accept_loop():
        listener.settimeout(0.1)
        while not stop_accept.is_set():
            try:
                conn, _ = listener.accept()
            except TimeoutError:
                continue
            except OSError:
                break
            with conn:
                connections.append(conn.recv(256))

    server_thread = threading.Thread(target=_accept_loop, daemon=True)
    server_thread.start()
    try:
        for ssrf_crs in (
            f"http://127.0.0.1:{port}/crs",
            f"/vsicurl/http://127.0.0.1:{port}/crs",
            f"epsg://127.0.0.1:{port}",
        ):
            pts_ssrf = _write_geojson(
                tmp_path / "pts_ssrf.geojson",
                {
                    "type": "FeatureCollection",
                    "crs": _crs_member(ssrf_crs),
                    "features": [_point(0, 0, v=1), _point(1, 0, v=2), _point(0, 1, v=3)],
                },
            )
            _run_worker(
                monkeypatch,
                "raster_tools.interpolate",
                {
                    "input_path": str(pts_ssrf),
                    "output_path": str(tmp_path / "ssrf_interp.tif"),
                    "field": "v",
                    "resolution": 0.5,
                },
            )
            assert "could not parse CRS" in capsys.readouterr().err

            mask_ssrf = _write_geojson(
                tmp_path / "mask_ssrf.geojson",
                {
                    "type": "Feature",
                    "crs": _crs_member(ssrf_crs),
                    "properties": {},
                    "geometry": _box(-0.001, -0.001, 0.001, 0.002),
                },
            )
            _run_worker(
                monkeypatch,
                "raster_tools.clip_mask",
                {
                    "input_path": str(ramp),
                    "output_path": str(tmp_path / "ssrf_clip.tif"),
                    "mask_path": str(mask_ssrf),
                },
            )
            assert "could not parse mask CRS" in capsys.readouterr().err

            _run_worker(
                monkeypatch,
                "raster_tools.zonal_stats",
                {
                    "input_path": str(ramp),
                    "output_path": str(tmp_path / "ssrf_zonal.geojson"),
                    "zones_path": str(mask_ssrf),
                },
            )
            assert "could not parse zones CRS" in capsys.readouterr().err
    finally:
        stop_accept.set()
        listener.close()
        server_thread.join(timeout=2.0)
    assert connections == []


# raster_calc lazy band reads


def test_raster_calc_reads_only_referenced_bands(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Only bands referenced in the expression should be read via DatasetReader.read."""
    stack = np.stack([np.full((8, 8), float(i * 10), dtype="float32") for i in range(1, 7)])
    src = _write_raster(tmp_path / "six_band.tif", stack)
    out = tmp_path / "ndvi.tif"

    read_calls: list[int] = []
    orig_read = rasterio.io.DatasetReader.read

    def spy_read(self, indexes=None, *args, **kwargs):
        if Path(self.name) == src:
            read_calls.append(indexes)
        return orig_read(self, indexes, *args, **kwargs)

    monkeypatch.setattr(rasterio.io.DatasetReader, "read", spy_read)

    _run_worker(
        monkeypatch,
        "raster_tools.raster_calc",
        {
            "input_path": str(src),
            "output_path": str(out),
            "expression": "(A5 - A2) / (A5 + A2)",
        },
    )
    _result(capsys)
    assert read_calls == [2, 5]
    with rasterio.open(out) as ds:
        expected = (50.0 - 20.0) / (50.0 + 20.0)
        assert ds.read(1) == pytest.approx(np.full((8, 8), expected, dtype="float32"), rel=1e-5)


def test_raster_calc_deduplicates_band1_alias_and_skips_reads_for_constants(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """`A + A1` reads band 1 once; constant expressions read zero bands."""
    stack = np.stack([np.full((6, 6), float(i), dtype="float32") for i in range(1, 5)])
    src = _write_raster(tmp_path / "four_band.tif", stack)

    read_calls: list[int] = []
    orig_read = rasterio.io.DatasetReader.read

    def spy_read(self, indexes=None, *args, **kwargs):
        if Path(self.name) == src:
            read_calls.append(indexes)
        return orig_read(self, indexes, *args, **kwargs)

    monkeypatch.setattr(rasterio.io.DatasetReader, "read", spy_read)

    out_alias = tmp_path / "alias.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.raster_calc",
        {"input_path": str(src), "output_path": str(out_alias), "expression": "A + A1"},
    )
    _result(capsys)
    assert read_calls == [1]
    with rasterio.open(out_alias) as ds:
        assert ds.read(1) == pytest.approx(np.full((6, 6), 2.0, dtype="float32"))

    read_calls.clear()
    out_const = tmp_path / "const.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.raster_calc",
        {"input_path": str(src), "output_path": str(out_const), "expression": "2 ** -1"},
    )
    _result(capsys)
    assert read_calls == []
    with rasterio.open(out_const) as ds:
        assert ds.read(1) == pytest.approx(np.full((6, 6), 0.5, dtype="float32"))


def test_raster_calc_validates_syntax_bounds_and_alignment_before_reading(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Bad syntax, out-of-range bands, and mismatched B alignment fail without reading bands."""
    stack = np.stack([np.ones((6, 6), dtype="float32") for _ in range(4)])
    a = _write_raster(tmp_path / "a.tif", stack, crs="EPSG:3857")
    b_bad_crs = _write_raster(tmp_path / "b_crs.tif", np.ones((6, 6)), crs="EPSG:4326")
    b_one_band = _write_raster(tmp_path / "b_one.tif", np.ones((6, 6)), crs="EPSG:3857")

    read_calls: list[tuple[str, object]] = []
    orig_read = rasterio.io.DatasetReader.read

    def spy_read(self, indexes=None, *args, **kwargs):
        read_calls.append((self.name, indexes))
        return orig_read(self, indexes, *args, **kwargs)

    monkeypatch.setattr(rasterio.io.DatasetReader, "read", spy_read)

    # Syntax error fails before any band read.
    with pytest.raises(SystemExit, match="Failed to evaluate expression"):
        _run_worker(
            monkeypatch,
            "raster_tools.raster_calc",
            {"input_path": str(a), "output_path": str(tmp_path / "o1.tif"), "expression": "A +"},
        )
    assert read_calls == []

    # Out-of-range band on A (A5 and A0) fails with the exact input-raster message before reading.
    for expr, band_label in (("A1 + A5", "A5"), ("A0 + 1", "A0")):
        with pytest.raises(
            SystemExit, match=f"Expression references band {band_label}, which the input"
        ):
            _run_worker(
                monkeypatch,
                "raster_tools.raster_calc",
                {"input_path": str(a), "output_path": str(tmp_path / "o2.tif"), "expression": expr},
            )
    assert read_calls == []

    # Out-of-range band on B fails without reading B's bands.
    with pytest.raises(SystemExit, match="Expression references band B2, which Raster B"):
        _run_worker(
            monkeypatch,
            "raster_tools.raster_calc",
            {
                "input_path": str(a),
                "b_path": str(b_one_band),
                "output_path": str(tmp_path / "o3.tif"),
                "expression": "A1 + B2",
            },
        )
    assert not any(name == str(b_one_band) for name, _ in read_calls)

    # Mismatched CRS on B is still rejected even if the expression only uses A.
    with pytest.raises(SystemExit, match="does not match raster A"):
        _run_worker(
            monkeypatch,
            "raster_tools.raster_calc",
            {
                "input_path": str(a),
                "b_path": str(b_bad_crs),
                "output_path": str(tmp_path / "o4.tif"),
                "expression": "A1 * 2",
            },
        )


def test_raster_calc_preserves_short_circuit_for_conditional_band_refs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Unavailable bands in untaken IfExp branches do not fail; taken branches do."""
    a = _write_raster(tmp_path / "a1.tif", np.full((4, 4), 7.0, dtype="float32"))
    b = _write_raster(tmp_path / "b1.tif", np.full((4, 4), 3.0, dtype="float32"))

    out_a = tmp_path / "cond_a.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.raster_calc",
        {"input_path": str(a), "output_path": str(out_a), "expression": "A if True else A2"},
    )
    _result(capsys)
    with rasterio.open(out_a) as ds:
        assert ds.read(1) == pytest.approx(np.full((4, 4), 7.0, dtype="float32"))

    with pytest.raises(SystemExit, match="Expression references band A2, which the input"):
        _run_worker(
            monkeypatch,
            "raster_tools.raster_calc",
            {
                "input_path": str(a),
                "output_path": str(tmp_path / "cond_a_fail.tif"),
                "expression": "A if False else A2",
            },
        )

    out_b = tmp_path / "cond_b.tif"
    _run_worker(
        monkeypatch,
        "raster_tools.raster_calc",
        {
            "input_path": str(a),
            "b_path": str(b),
            "output_path": str(out_b),
            "expression": "A if True else B2",
        },
    )
    _result(capsys)
    with rasterio.open(out_b) as ds:
        assert ds.read(1) == pytest.approx(np.full((4, 4), 7.0, dtype="float32"))

    with pytest.raises(SystemExit, match="Expression references band B2, which Raster B"):
        _run_worker(
            monkeypatch,
            "raster_tools.raster_calc",
            {
                "input_path": str(a),
                "b_path": str(b),
                "output_path": str(tmp_path / "cond_b_fail.tif"),
                "expression": "A if False else B2",
            },
        )
