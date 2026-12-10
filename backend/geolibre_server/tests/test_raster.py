import json
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi import HTTPException

from geolibre_server.app.conversion import _RESULT_MARKER
from geolibre_server.app.raster import (
    _RASTER_TOOL_SCRIPTS,
    RasterToolRequest,
    raster_run,
)

EXPECTED_TOOL_IDS = {
    "hillshade",
    "slope",
    "aspect",
    "reproject",
    "resample",
    "clip-extent",
    "clip-mask",
    "polygonize",
    "contour",
    "interpolate",
    "zonal",
    "raster-calc",
    "spectral-index",
    "reclassify",
    "mosaic",
    "focal",
}

try:
    import numpy  # noqa: F401
    import rasterio  # noqa: F401

    HAS_RASTERIO = True
except ImportError:  # pragma: no cover - depends on the optional extra
    HAS_RASTERIO = False

try:
    import contourpy  # noqa: F401

    HAS_CONTOURPY = True
except ImportError:  # pragma: no cover - depends on the optional extra
    HAS_CONTOURPY = False

requires_rasterio = pytest.mark.skipif(
    not HAS_RASTERIO, reason="rasterio optional extra not installed"
)
requires_contourpy = pytest.mark.skipif(
    not (HAS_RASTERIO and HAS_CONTOURPY),
    reason="contourpy optional extra not installed",
)


def test_dispatch_covers_all_tools() -> None:
    """Every advertised raster tool id must have an embedded script."""
    assert set(_RASTER_TOOL_SCRIPTS) == EXPECTED_TOOL_IDS


def test_embedded_scripts_compile() -> None:
    """Each inline raster script must be valid Python with a result marker."""
    for tool_id, script in _RASTER_TOOL_SCRIPTS.items():
        compile(script, f"<{tool_id}>", "exec")
        assert _RESULT_MARKER in script
        assert "{marker}" not in script


def test_raster_run_rejects_unknown_tool(tmp_path: Path) -> None:
    """An unknown tool id is rejected before any work starts."""
    request = RasterToolRequest(
        tool_id="does-not-exist",
        input_path=str(tmp_path / "in.tif"),
        output_path=str(tmp_path / "out.tif"),
    )
    with pytest.raises(HTTPException) as excinfo:
        raster_run(request)
    assert excinfo.value.status_code == 400


def test_raster_run_rejects_missing_input(tmp_path: Path) -> None:
    """A valid tool with a missing input file is rejected with a 400."""
    request = RasterToolRequest(
        tool_id="hillshade",
        input_path=str(tmp_path / "missing.tif"),
        output_path=str(tmp_path / "out.tif"),
    )
    with pytest.raises(HTTPException) as excinfo:
        raster_run(request)
    assert excinfo.value.status_code == 400


def _run_script(script: str, params: dict) -> str:
    """Execute an embedded tool script with the current interpreter.

    The production path runs scripts in the managed conversion runtime; here we
    drive them directly with ``sys.executable`` (where the optional raster
    extras are installed) so the script logic can be tested without bootstrapping
    a uv venv.
    """
    completed = subprocess.run(
        [sys.executable, "-c", script, json.dumps(params)],
        check=False,
        capture_output=True,
        text=True,
    )
    assert completed.returncode == 0, completed.stdout + completed.stderr
    assert _RESULT_MARKER in completed.stdout
    return completed.stdout


def _write_dem(path: Path) -> Path:
    """Write a small float DEM with a smooth ramp and a projected CRS."""
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin

    rows, cols = 16, 16
    yy, xx = np.mgrid[0:rows, 0:cols]
    elevation = (xx + yy).astype("float32")
    transform = from_origin(500000, 4100000, 30, 30)
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        height=rows,
        width=cols,
        count=1,
        dtype="float32",
        crs="EPSG:32633",
        transform=transform,
    ) as dst:
        dst.write(elevation, 1)
    return path


def _write_classes(path: Path) -> Path:
    """Write a small integer raster with two contiguous classes."""
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin

    rows, cols = 16, 16
    data = np.zeros((rows, cols), dtype="int32")
    data[:, cols // 2 :] = 1
    transform = from_origin(500000, 4100000, 30, 30)
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        height=rows,
        width=cols,
        count=1,
        dtype="int32",
        crs="EPSG:32633",
        transform=transform,
        nodata=255,
    ) as dst:
        dst.write(data, 1)
    return path


@requires_rasterio
def test_hillshade_writes_single_band_raster(tmp_path: Path) -> None:
    import rasterio

    src = _write_dem(tmp_path / "dem.tif")
    out = tmp_path / "hillshade.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["hillshade"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "azimuth": 315,
            "altitude": 45,
            "z_factor": 1,
        },
    )
    assert out.is_file()
    with rasterio.open(out) as ds:
        assert ds.count == 1
        assert ds.dtypes[0] == "uint8"


@requires_rasterio
@pytest.mark.parametrize("downslope", ["N", "NE", "E", "SE", "S", "SW", "W", "NW"])
def test_hillshade_lights_the_slope_facing_the_sun(tmp_path: Path, downslope: str) -> None:
    """A plane is shaded by the angle between its normal and the sun.

    Under the default NW sun (azimuth 315, altitude 45) a 45-degree plane
    facing NW points straight at the sun and must render 255, the SE-facing
    one 0, and the rest follow Lambert's cosine law. Aspect and azimuth must
    share one angle convention, or the light is mirrored about the NE-SW axis.
    """
    import math

    import numpy as np
    import rasterio
    from rasterio.transform import from_origin

    compass = {"N": 0, "NE": 45, "E": 90, "SE": 135, "S": 180, "SW": 225, "W": 270, "NW": 315}
    bearing = math.radians(compass[downslope])
    # Elevation falls by 1 m per metre (a 45-degree slope) towards `downslope`.
    dz_de, dz_dn = -math.sin(bearing), -math.cos(bearing)
    rows = cols = 5
    row, col = np.mgrid[0:rows, 0:cols].astype("float64")
    # Row index grows southwards, so northing is -row on 1 m cells.
    elevation = 100.0 + dz_de * col + dz_dn * -row
    src = tmp_path / "plane.tif"
    with rasterio.open(
        src,
        "w",
        driver="GTiff",
        height=rows,
        width=cols,
        count=1,
        dtype="float64",
        crs="EPSG:32633",
        transform=from_origin(500000, 4100000, 1, 1),
    ) as dst:
        dst.write(elevation, 1)
    out = tmp_path / "hillshade.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["hillshade"],
        {"input_path": str(src), "output_path": str(out), "azimuth": 315, "altitude": 45},
    )
    with rasterio.open(out) as ds:
        shaded = ds.read(1)

    azimuth, altitude = math.radians(315), math.radians(45)
    normal = np.array([-dz_de, -dz_dn, 1.0]) / math.sqrt(dz_de**2 + dz_dn**2 + 1.0)
    sun = np.array(
        [
            math.sin(azimuth) * math.cos(altitude),
            math.cos(azimuth) * math.cos(altitude),
            math.sin(altitude),
        ]
    )
    expected = float(np.clip(255.0 * normal @ sun, 0, 255))
    assert abs(int(shaded[2, 2]) - expected) <= 1, (downslope, int(shaded[2, 2]), expected)
    if downslope == "NW":
        assert shaded[2, 2] >= 254
    if downslope == "SE":
        assert shaded[2, 2] == 0


@requires_rasterio
def test_slope_writes_raster(tmp_path: Path) -> None:
    import rasterio

    src = _write_dem(tmp_path / "dem.tif")
    out = tmp_path / "slope.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["slope"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "units": "degrees",
            "z_factor": 1,
        },
    )
    with rasterio.open(out) as ds:
        assert ds.count == 1


@requires_rasterio
def test_polygonize_writes_geojson(tmp_path: Path) -> None:
    src = _write_classes(tmp_path / "classes.tif")
    out = tmp_path / "polygons.geojson"
    _run_script(
        _RASTER_TOOL_SCRIPTS["polygonize"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "band": 1,
            "connectivity": 4,
            "field": "value",
        },
    )
    fc = json.loads(out.read_text())
    assert fc["type"] == "FeatureCollection"
    assert len(fc["features"]) >= 1


@requires_rasterio
def test_polygonize_orders_containers_before_islands(tmp_path: Path) -> None:
    """A polygon is written before the islands in its holes (issue #3335).

    GDAL finishes (and emits) the enclosing region last; drawn last, its hole
    edges cover one-pixel islands, so the output must be largest first.
    """
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin

    # The expected order (2, 3, 1, 1) follows neither ascending nor descending
    # class value. The class-2 frame is one pixel wide, so its net area (44)
    # is below the block's (98): only the exterior-ring area ranks it first.
    arr = np.full((12, 12), 2, dtype="uint8")
    arr[1:11, 1:11] = 3  # a block of class 3 ...
    arr[4, 4] = 1  # ... holding one-pixel islands of class 1
    arr[7, 6] = 1
    src = tmp_path / "islands.tif"
    with rasterio.open(
        src,
        "w",
        driver="GTiff",
        height=12,
        width=12,
        count=1,
        dtype="uint8",
        crs="EPSG:32617",
        transform=from_origin(500000, 4000000, 10, 10),
    ) as dst:
        dst.write(arr, 1)
    out = tmp_path / "islands.geojson"
    _run_script(
        _RASTER_TOOL_SCRIPTS["polygonize"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "band": 1,
            "connectivity": 4,
            "field": "value",
        },
    )
    values = [f["properties"]["value"] for f in json.loads(out.read_text())["features"]]
    # Outer class-2 frame, then the class-3 block, then both islands.
    assert values == [2, 3, 1, 1]


def _write_points(path: Path) -> Path:
    """Write a GeoJSON point layer sampling a planar trend z = x + 2y."""
    import numpy as np

    rng = np.random.default_rng(0)
    features = []
    for _ in range(40):
        x = float(rng.uniform(0, 10))
        y = float(rng.uniform(0, 10))
        features.append(
            {
                "type": "Feature",
                "properties": {"z": x + 2 * y},
                "geometry": {"type": "Point", "coordinates": [x, y]},
            }
        )
    fc = {"type": "FeatureCollection", "features": features}
    path.write_text(json.dumps(fc))
    return path


@requires_rasterio
def test_interpolate_idw_writes_raster(tmp_path: Path) -> None:
    import rasterio

    src = _write_points(tmp_path / "points.geojson")
    out = tmp_path / "idw.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["interpolate"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "field": "z",
            "method": "idw",
            "resolution": 0.5,
            "power": 2,
        },
    )
    with rasterio.open(out) as ds:
        assert ds.count == 1
        assert ds.dtypes[0] == "float32"
        assert ds.crs == rasterio.crs.CRS.from_epsg(4326)
        data = ds.read(1, masked=True)
        # The surface must stay within the sampled value range [0, 30].
        assert float(data.min()) >= 0.0
        assert float(data.max()) <= 30.0


@requires_rasterio
def test_interpolate_kriging_recovers_trend(tmp_path: Path) -> None:
    import rasterio

    src = _write_points(tmp_path / "points.geojson")
    out = tmp_path / "kriging.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["interpolate"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "field": "z",
            "method": "kriging",
            "resolution": 0.5,
            "variogram_model": "spherical",
        },
    )
    with rasterio.open(out) as ds:
        assert ds.count == 1
        data = ds.read(1).astype("float64")
        # The centre of the grid should approximate z = x + 2y ~= 5 + 10 = 15.
        centre = data[data.shape[0] // 2, data.shape[1] // 2]
        assert abs(centre - 15.0) < 5.0


@requires_rasterio
def test_interpolate_kriging_linear_variogram_picks_smallest_tied_range(
    tmp_path: Path,
) -> None:
    """Once every bin sits below the range, a linear model's SSE is flat in the
    range, so the fit must keep the smallest such range deterministically
    (the browser engine reproduces this choice) instead of whichever
    floating-point noise favours."""
    import re

    import numpy as np

    # These two empirical bins fit a line through zero exactly. Their
    # centre ratio is 23/13, so solve 2*q**2 / (1 + (q-1)**2) = 23/13.
    q = (-46 + np.sqrt(2668)) / 6
    src = tmp_path / "points.geojson"
    src.write_text(
        json.dumps(
            {
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "properties": {"z": value},
                        "geometry": {"type": "Point", "coordinates": [x, 0]},
                    }
                    for x, value in enumerate([0.0, 1.0, q])
                ],
            }
        )
    )
    out = tmp_path / "kriging-linear.tif"
    stdout = _run_script(
        _RASTER_TOOL_SCRIPTS["interpolate"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "field": "z",
            "method": "kriging",
            "resolution": 0.5,
            "variogram_model": "linear",
        },
    )
    match = re.search(r"Variogram \(linear\): range=([0-9.eE+-]+)", stdout)
    assert match, stdout
    picked = float(match.group(1))
    # The sweep's ranges and the bin centres, as the worker computes them.
    fc = json.loads(src.read_text())
    pts = np.array([f["geometry"]["coordinates"] for f in fc["features"]], dtype="float64")
    diff = pts[:, None, :] - pts[None, :, :]
    dist = np.sqrt((diff * diff).sum(axis=2))
    hmax = float(dist[np.triu_indices(len(pts), k=1)].max())
    edges = np.linspace(0.0, hmax, 13)
    top_centre = float(0.5 * (edges[-2] + edges[-1]))
    first_flat = next(r for r in np.linspace(hmax * 0.1, hmax * 1.5, 25) if r >= top_centre)
    assert picked == float(f"{first_flat:.4g}") == 1.95


@requires_rasterio
@pytest.mark.parametrize("method", ["idw", "kriging"])
def test_interpolate_zero_span_uses_one_column(tmp_path: Path, method: str) -> None:
    """Keep a zero-span axis at one pixel despite projected-coordinate rounding.

    Args:
        tmp_path: Isolated input and output directory.
        method: Interpolation method under test.
    """
    import rasterio

    src = tmp_path / "points.geojson"
    src.write_text(
        json.dumps(
            {
                "type": "FeatureCollection",
                "crs": {"type": "name", "properties": {"name": "EPSG:32617"}},
                "features": [
                    {
                        "type": "Feature",
                        "properties": {"z": 7},
                        "geometry": {"type": "Point", "coordinates": [500000, 4100000 + y]},
                    }
                    for y in range(3)
                ],
            }
        )
    )
    out = tmp_path / "one-column.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["interpolate"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "field": "z",
            "method": method,
            "resolution": 0.2,
            "variogram_model": "linear",
        },
    )
    with rasterio.open(out) as image:
        assert image.shape == (10, 1)
        assert abs(float(image.read(1).mean()) - 7) < 1e-5


@requires_rasterio
def test_parity_fixture_preserves_valid_values_near_nodata(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Use raster masks to retain valid stored values near a finite sentinel.

    Args:
        tmp_path: Isolated fixture raster directory.
        monkeypatch: Simulate the optional projection dependency being absent.
    """
    import runpy

    import numpy as np
    import rasterio
    from rasterio.transform import from_origin

    src = tmp_path / "near-nodata.tif"
    values = np.array([[-9999.05, -9999]], dtype="float32")
    with rasterio.open(
        src,
        "w",
        driver="GTiff",
        width=2,
        height=1,
        count=1,
        dtype="float32",
        nodata=-9999,
        crs="EPSG:4326",
        transform=from_origin(0, 1, 1, 1),
    ) as image:
        image.write(values, 1)
    generator = Path(__file__).resolve().parents[3] / "scripts/gen-raster-parity-fixtures.py"
    monkeypatch.setitem(sys.modules, "pyproj", None)
    record = runpy.run_path(str(generator))["read_output"](src)
    assert record["bands"] == [[float(values[0, 0]), None]]


@requires_rasterio
def test_interpolate_skips_non_numeric_values(tmp_path: Path) -> None:
    """Features whose field value is non-numeric are skipped; if too few remain
    the run fails with the minimum-count error rather than crashing."""
    src = tmp_path / "points.geojson"
    src.write_text(
        json.dumps(
            {
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "properties": {"z": "n/a"},
                        "geometry": {"type": "Point", "coordinates": [float(i), 0]},
                    }
                    for i in range(4)
                ],
            }
        )
    )
    out = tmp_path / "out.tif"
    completed = subprocess.run(
        [
            sys.executable,
            "-c",
            _RASTER_TOOL_SCRIPTS["interpolate"],
            json.dumps(
                {
                    "input_path": str(src),
                    "output_path": str(out),
                    "field": "z",
                    "method": "idw",
                    "resolution": 1.0,
                }
            ),
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert completed.returncode != 0
    assert "at least 3 point" in (completed.stdout + completed.stderr)
    assert not out.exists()


@requires_rasterio
def test_interpolate_honors_geojson_crs(tmp_path: Path) -> None:
    """An explicit GeoJSON CRS member is parsed onto the output raster.

    Guards the doubly-escaped ``r"(\\\\d+)$"`` regex in the embedded script,
    which resolves to ``r"(\\d+)$"`` in the emitted script text.
    """
    import rasterio

    src = tmp_path / "points.geojson"
    src.write_text(
        json.dumps(
            {
                "type": "FeatureCollection",
                "crs": {
                    "type": "name",
                    "properties": {"name": "urn:ogc:def:crs:EPSG::32611"},
                },
                "features": [
                    {
                        "type": "Feature",
                        "properties": {"z": float(i)},
                        "geometry": {
                            "type": "Point",
                            "coordinates": [500000 + 1000 * i, 4000000 + 1000 * i],
                        },
                    }
                    for i in range(6)
                ],
            }
        )
    )
    out = tmp_path / "out.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["interpolate"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "field": "z",
            "method": "idw",
            "resolution": 1000,
        },
    )
    with rasterio.open(out) as ds:
        assert ds.crs == rasterio.crs.CRS.from_epsg(32611)


@requires_rasterio
def test_interpolate_rejects_zero_power(tmp_path: Path) -> None:
    """An explicit ``power=0`` errors instead of being coerced to the default."""
    src = _write_points(tmp_path / "points.geojson")
    out = tmp_path / "out.tif"
    completed = subprocess.run(
        [
            sys.executable,
            "-c",
            _RASTER_TOOL_SCRIPTS["interpolate"],
            json.dumps(
                {
                    "input_path": str(src),
                    "output_path": str(out),
                    "field": "z",
                    "method": "idw",
                    "resolution": 0.5,
                    "power": 0,
                }
            ),
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert completed.returncode != 0
    assert "power must be > 0" in (completed.stdout + completed.stderr)
    assert not out.exists()


@requires_contourpy
def test_contour_writes_geojson(tmp_path: Path) -> None:
    src = _write_dem(tmp_path / "dem.tif")
    out = tmp_path / "contours.geojson"
    _run_script(
        _RASTER_TOOL_SCRIPTS["contour"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "band": 1,
            "interval": 5,
            "base": 0,
            "attribute": "elev",
        },
    )
    fc = json.loads(out.read_text())
    assert fc["type"] == "FeatureCollection"
    assert len(fc["features"]) >= 1
    assert all(f["geometry"]["type"] == "LineString" for f in fc["features"])


def _square(minx: float, miny: float, maxx: float, maxy: float) -> dict:
    """Build a GeoJSON polygon ring for the given bounding box."""
    return {
        "type": "Polygon",
        "coordinates": [
            [
                [minx, miny],
                [maxx, miny],
                [maxx, maxy],
                [minx, maxy],
                [minx, miny],
            ]
        ],
    }


@requires_rasterio
def test_zonal_statistics_summarizes_each_zone(tmp_path: Path) -> None:
    """Zonal stats over the two-class raster: one zone all 0s, one all 1s."""
    src = _write_classes(tmp_path / "classes.tif")
    # Two zones in the raster's CRS (EPSG:32633): the left half (value 0) and
    # the right half (value 1). The raster spans 480 m at 30 m / 16 px from the
    # 500000 / 4100000 top-left origin.
    zones = tmp_path / "zones.geojson"
    zones.write_text(
        json.dumps(
            {
                "type": "FeatureCollection",
                "crs": {
                    "type": "name",
                    "properties": {"name": "urn:ogc:def:crs:EPSG::32633"},
                },
                "features": [
                    {
                        "type": "Feature",
                        "properties": {"name": "left"},
                        "geometry": _square(500010, 4099610, 500230, 4099990),
                    },
                    {
                        "type": "Feature",
                        "properties": {"name": "right"},
                        "geometry": _square(500250, 4099610, 500470, 4099990),
                    },
                ],
            }
        )
    )
    out = tmp_path / "zonal.geojson"
    _run_script(
        _RASTER_TOOL_SCRIPTS["zonal"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "zones_path": str(zones),
            "band": 1,
        },
    )
    fc = json.loads(out.read_text())
    by_name = {f["properties"]["name"]: f["properties"] for f in fc["features"]}
    assert by_name["left"]["count"] > 0
    assert by_name["left"]["mean"] == 0.0
    assert by_name["right"]["mean"] == 1.0
    assert by_name["right"]["max"] == 1.0


@requires_rasterio
def test_zonal_statistics_reprojects_wgs84_zones(tmp_path: Path) -> None:
    """A WGS84 zone layer (no crs member) over a projected raster is reprojected.

    Exercises the ``zone_crs != src.crs`` -> ``transform_geom`` branch, the most
    common real-world case, which same-CRS fixtures never hit.
    """
    # Use rasterio's own warp.transform (no extra pyproj dependency) to convert
    # the left/right halves from the raster CRS to WGS84, so the zone file carries
    # lon/lat coordinates with no explicit crs member.
    from rasterio.warp import transform as warp_transform

    src = _write_classes(tmp_path / "classes.tif")  # EPSG:32633

    def wgs_square(minx, miny, maxx, maxy):
        xs = [minx, maxx, maxx, minx, minx]
        ys = [miny, miny, maxy, maxy, miny]
        lons, lats = warp_transform("EPSG:32633", "EPSG:4326", xs, ys)
        return {
            "type": "Polygon",
            "coordinates": [[[lon, lat] for lon, lat in zip(lons, lats)]],
        }

    zones = tmp_path / "zones_wgs84.geojson"
    zones.write_text(
        json.dumps(
            {
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "properties": {"name": "left"},
                        "geometry": wgs_square(500010, 4099610, 500230, 4099990),
                    },
                    {
                        "type": "Feature",
                        "properties": {"name": "right"},
                        "geometry": wgs_square(500250, 4099610, 500470, 4099990),
                    },
                ],
            }
        )
    )
    out = tmp_path / "zonal.geojson"
    _run_script(
        _RASTER_TOOL_SCRIPTS["zonal"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "zones_path": str(zones),
            "band": 1,
        },
    )
    by_name = {
        f["properties"]["name"]: f["properties"] for f in json.loads(out.read_text())["features"]
    }
    assert by_name["left"]["count"] > 0
    assert by_name["left"]["mean"] == 0.0
    assert by_name["right"]["mean"] == 1.0


@requires_rasterio
def test_raster_calculator_rejects_crs_mismatch(tmp_path: Path) -> None:
    """B with A's dimensions but a different CRS is rejected, not silently mixed."""
    import rasterio
    from rasterio.transform import from_origin

    a = _write_dem(tmp_path / "a.tif")  # EPSG:32633
    with rasterio.open(a) as ds:
        arr = ds.read(1)
    b = tmp_path / "b.tif"
    with rasterio.open(
        b,
        "w",
        driver="GTiff",
        height=arr.shape[0],
        width=arr.shape[1],
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(0, 10, 0.1, 0.1),
    ) as dst:
        dst.write(arr, 1)
    out = tmp_path / "calc.tif"
    completed = subprocess.run(
        [
            sys.executable,
            "-c",
            _RASTER_TOOL_SCRIPTS["raster-calc"],
            json.dumps(
                {
                    "input_path": str(a),
                    "output_path": str(out),
                    "expression": "A + B",
                    "b_path": str(b),
                }
            ),
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert completed.returncode != 0
    assert "does not match raster A" in (completed.stdout + completed.stderr)
    assert not out.exists()


@requires_rasterio
def test_raster_calculator_blocks_numpy_io(tmp_path: Path) -> None:
    """The bare ``np`` module is not exposed, so np.* I/O cannot be reached."""
    src = _write_dem(tmp_path / "dem.tif")
    out = tmp_path / "calc.tif"
    completed = subprocess.run(
        [
            sys.executable,
            "-c",
            _RASTER_TOOL_SCRIPTS["raster-calc"],
            json.dumps(
                {
                    "input_path": str(src),
                    "output_path": str(out),
                    "expression": "np.where(A > 0, 1, 0)",
                }
            ),
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert completed.returncode != 0
    combined = completed.stdout + completed.stderr
    # ``np.where`` parses as an Attribute-backed Call, and ast.walk reaches the
    # Call before the Attribute, so the Name-only call allowlist is what rejects
    # it. Assert the exact message: a looser match would still pass if the check
    # moved to an unrelated node type.
    assert "Call to 'Attribute' is not allowed in band math" in combined
    assert not out.exists()


@requires_rasterio
def test_raster_calculator_reports_missing_referenced_raster(tmp_path: Path) -> None:
    """Referencing B without supplying a B path gives a clear message, not NameError."""
    src = _write_dem(tmp_path / "dem.tif")
    out = tmp_path / "calc.tif"
    completed = subprocess.run(
        [
            sys.executable,
            "-c",
            _RASTER_TOOL_SCRIPTS["raster-calc"],
            json.dumps(
                {
                    "input_path": str(src),
                    "output_path": str(out),
                    "expression": "A + B",
                }
            ),
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert completed.returncode != 0
    assert "no Raster B path was provided" in (completed.stdout + completed.stderr)
    assert not out.exists()


@requires_rasterio
def test_raster_calculator_allows_funcs_named_like_bands(tmp_path: Path) -> None:
    """A function whose name contains 'b' (abs) must not trip the missing-B guard."""
    import rasterio

    src = _write_dem(tmp_path / "dem.tif")
    out = tmp_path / "calc.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["raster-calc"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "expression": "abs(A - 10)",
        },
    )
    with rasterio.open(out) as ds:
        assert ds.count == 1


@requires_rasterio
def test_raster_calculator_evaluates_expression(tmp_path: Path) -> None:
    import rasterio

    src = _write_dem(tmp_path / "dem.tif")  # band 1 = x + y
    out = tmp_path / "calc.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["raster-calc"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "expression": "A * 2 + 1",
        },
    )
    with rasterio.open(src) as ds:
        a = ds.read(1).astype("float64")
    with rasterio.open(out) as ds:
        assert ds.count == 1
        assert ds.dtypes[0] == "float32"
        result = ds.read(1).astype("float64")
    assert result == pytest.approx(a * 2 + 1, rel=1e-5)


# NDVI as the Spectral Index tool compiles it for Sentinel-2 DN at processing
# baseline 04.00 (scale 0.0001, offset -0.1): red is A3, NIR is A4.
S2_NDVI_04_00 = (
    "((0.0001 * A4 - 0.1) - (0.0001 * A3 - 0.1)) / ((0.0001 * A4 - 0.1) + (0.0001 * A3 - 0.1))"
)


def _write_s2_dn_stack(path: Path, nodata: float | None = None) -> Path:
    """Write Sentinel-2 DN (blue, green, red, NIR), without a NoData value unless given.

    Pixel 0 is 0 in red and NIR, the two bands NDVI reads: the fill. Its blue
    and green are not 0, which must not matter. Pixel 1 is the worked example
    (red 0.05, NIR 0.40). Pixels 2 and 3 hold a real 0 in red and in NIR only.
    """
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin

    bands = np.array(
        [
            [[700, 1300, 1300, 1300]],
            [[700, 1600, 1600, 1600]],
            [[0, 1500, 0, 1500]],
            [[0, 5000, 5000, 0]],
        ],
        dtype="uint16",
    )
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        height=1,
        width=4,
        count=4,
        dtype="uint16",
        crs="EPSG:32633",
        transform=from_origin(500000, 4100000, 10, 10),
        nodata=nodata,
    ) as dst:
        dst.write(bands)
    return path


@requires_rasterio
def test_spectral_index_masks_zero_fill_with_a_conversion(tmp_path: Path) -> None:
    """With an offset the fill would convert to 0 / -0.2, a valid NDVI of 0."""
    import rasterio

    src = _write_s2_dn_stack(tmp_path / "s2.tif")
    out = tmp_path / "ndvi.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["spectral-index"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "expression": S2_NDVI_04_00,
            "mask_zero_fill": True,
        },
    )
    with rasterio.open(out) as ds:
        assert ds.nodata == -9999
        ndvi = ds.read(1).astype("float64")
    assert ndvi[0, 0] == -9999
    # A real 0 in only some bands still computes: it is a reflectance of -0.1.
    assert ndvi[0, 1:] == pytest.approx(
        [(0.4 - 0.05) / (0.4 + 0.05), (0.4 + 0.1) / (0.4 - 0.1), (-0.1 - 0.05) / (-0.1 + 0.05)],
        rel=1e-5,
    )


@requires_rasterio
def test_raster_calculator_computes_zero_without_the_zero_fill_mask(tmp_path: Path) -> None:
    """Band math keeps computing with 0 unless the request asks for the mask."""
    import rasterio

    src = _write_s2_dn_stack(tmp_path / "s2.tif")
    unmasked = tmp_path / "unmasked.tif"
    masked = tmp_path / "masked.tif"
    for path, extra in ((unmasked, {}), (masked, {"mask_zero_fill": True})):
        _run_script(
            _RASTER_TOOL_SCRIPTS["raster-calc"],
            {
                "input_path": str(src),
                "output_path": str(path),
                "expression": S2_NDVI_04_00,
                **extra,
            },
        )
    with rasterio.open(unmasked) as ds:
        plain = ds.read(1)
    with rasterio.open(masked) as ds:
        with_mask = ds.read(1)
    assert plain[0, 0] == 0
    # Only the fill pixel differs, to the bit.
    assert plain[0, 1:].tobytes() == with_mask[0, 1:].tobytes()

    # An expression that reads no band has no fill to find.
    constant = tmp_path / "constant.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["raster-calc"],
        {
            "input_path": str(src),
            "output_path": str(constant),
            "expression": "2 ** -1",
            "mask_zero_fill": True,
        },
    )
    with rasterio.open(constant) as ds:
        assert ds.read(1).tolist() == [[0.5, 0.5, 0.5, 0.5]]


@requires_rasterio
def test_zero_fill_mask_leaves_a_declared_nodata_alone(tmp_path: Path) -> None:
    """A raster that declares NoData marks its fill with it, so there a 0 is data."""
    import rasterio

    src = _write_s2_dn_stack(tmp_path / "s2.tif", nodata=65535)
    out = tmp_path / "ndvi.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["spectral-index"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "expression": S2_NDVI_04_00,
            "mask_zero_fill": True,
        },
    )
    with rasterio.open(out) as ds:
        ndvi = ds.read(1).astype("float64")
    # 0 in red and NIR is a reflectance of -0.1 in both: an NDVI of 0.
    assert ndvi[0, 0] == 0


@requires_rasterio
def test_zero_fill_mask_is_found_before_the_expression_runs(tmp_path: Path) -> None:
    """``exp(A3, out=A3)`` writes into the red band, but the fill stays NoData."""
    import rasterio

    src = _write_s2_dn_stack(tmp_path / "s2.tif")
    out = tmp_path / "calc.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["raster-calc"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "expression": "exp(A3, out=A3) + A4",
            "mask_zero_fill": True,
        },
    )
    with rasterio.open(out) as ds:
        assert ds.read(1)[0, 0] == -9999


@requires_rasterio
def test_raster_calculator_rejects_bad_expression(tmp_path: Path) -> None:
    src = _write_dem(tmp_path / "dem.tif")
    out = tmp_path / "calc.tif"
    completed = subprocess.run(
        [
            sys.executable,
            "-c",
            _RASTER_TOOL_SCRIPTS["raster-calc"],
            json.dumps(
                {
                    "input_path": str(src),
                    "output_path": str(out),
                    "expression": "A +",
                }
            ),
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert completed.returncode != 0
    assert "Failed to evaluate expression" in (completed.stdout + completed.stderr)
    assert not out.exists()


@requires_rasterio
def test_raster_calculator_rejects_dunder_expression(tmp_path: Path) -> None:
    """A dunder-bearing expression is rejected before evaluation (sandbox guard)."""
    src = _write_dem(tmp_path / "dem.tif")
    out = tmp_path / "calc.tif"
    completed = subprocess.run(
        [
            sys.executable,
            "-c",
            _RASTER_TOOL_SCRIPTS["raster-calc"],
            json.dumps(
                {
                    "input_path": str(src),
                    "output_path": str(out),
                    "expression": "A.__class__",
                }
            ),
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert completed.returncode != 0
    assert "__" in (completed.stdout + completed.stderr)
    assert not out.exists()


@requires_rasterio
def test_reclassify_remaps_ranges(tmp_path: Path) -> None:
    import numpy as np
    import rasterio

    src = _write_dem(tmp_path / "dem.tif")  # values 0..30
    out = tmp_path / "reclass.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["reclassify"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "band": 1,
            "table": "0:15:10, 15:max:20",
            "unmatched": "nodata",
        },
    )
    with rasterio.open(out) as ds:
        data = ds.read(1, masked=True)
    uniq = set(np.unique(data.compressed()).tolist())
    assert uniq == {10.0, 20.0}


@requires_rasterio
def test_mosaic_merges_two_rasters(tmp_path: Path) -> None:
    import rasterio

    a = _write_dem(tmp_path / "a.tif")
    # A second tile shifted east by its full width so the mosaic is wider.
    from rasterio.transform import from_origin

    b = tmp_path / "b.tif"
    with rasterio.open(a) as ds:
        arr = ds.read(1)
        width = ds.width
    transform = from_origin(500000 + width * 30, 4100000, 30, 30)
    with rasterio.open(
        b,
        "w",
        driver="GTiff",
        height=arr.shape[0],
        width=arr.shape[1],
        count=1,
        dtype="float32",
        crs="EPSG:32633",
        transform=transform,
    ) as dst:
        dst.write(arr, 1)
    out = tmp_path / "mosaic.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["mosaic"],
        {
            "input_path": str(a),
            "output_path": str(out),
            "raster_2": str(b),
            "method": "first",
        },
    )
    with rasterio.open(a) as ds:
        single_width = ds.width
    with rasterio.open(out) as ds:
        assert ds.width >= single_width * 2 - 1


@requires_rasterio
def test_mosaic_rejects_mismatched_crs(tmp_path: Path) -> None:
    import rasterio
    from rasterio.transform import from_origin

    a = _write_dem(tmp_path / "a.tif")
    b = tmp_path / "b.tif"
    with rasterio.open(a) as ds:
        arr = ds.read(1)
    with rasterio.open(
        b,
        "w",
        driver="GTiff",
        height=arr.shape[0],
        width=arr.shape[1],
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(0, 10, 0.1, 0.1),
    ) as dst:
        dst.write(arr, 1)
    out = tmp_path / "mosaic.tif"
    completed = subprocess.run(
        [
            sys.executable,
            "-c",
            _RASTER_TOOL_SCRIPTS["mosaic"],
            json.dumps(
                {
                    "input_path": str(a),
                    "output_path": str(out),
                    "raster_2": str(b),
                }
            ),
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert completed.returncode != 0
    assert "same CRS" in (completed.stdout + completed.stderr)


@requires_rasterio
def test_mosaic_rejects_mismatched_band_count(tmp_path: Path) -> None:
    """A 1-band raster mixed with a 3-band raster fails with a clear message."""
    import rasterio
    from rasterio.transform import from_origin

    a = _write_dem(tmp_path / "a.tif")  # 1 band, EPSG:32633
    with rasterio.open(a) as ds:
        arr = ds.read(1)
        transform = ds.transform
    b = tmp_path / "b.tif"
    with rasterio.open(
        b,
        "w",
        driver="GTiff",
        height=arr.shape[0],
        width=arr.shape[1],
        count=3,
        dtype="float32",
        crs="EPSG:32633",
        transform=from_origin(transform.c, transform.f, 30, 30),
    ) as dst:
        for band in range(1, 4):
            dst.write(arr, band)
    out = tmp_path / "mosaic.tif"
    completed = subprocess.run(
        [
            sys.executable,
            "-c",
            _RASTER_TOOL_SCRIPTS["mosaic"],
            json.dumps({"input_path": str(a), "output_path": str(out), "raster_2": str(b)}),
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert completed.returncode != 0
    assert "same band count" in (completed.stdout + completed.stderr)


@requires_rasterio
def test_focal_mean_preserves_shape(tmp_path: Path) -> None:
    import numpy as np
    import rasterio

    src = _write_dem(tmp_path / "dem.tif")
    out = tmp_path / "focal.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["focal"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "band": 1,
            "statistic": "mean",
            "size": 3,
        },
    )
    with rasterio.open(src) as ds:
        in_shape = (ds.height, ds.width)
        original = ds.read(1).astype("float64")
    with rasterio.open(out) as ds:
        assert (ds.height, ds.width) == in_shape
        smoothed = ds.read(1).astype("float64")
    # A smoothing mean over a planar ramp leaves interior values ~unchanged but
    # never exceeds the input's global range.
    assert smoothed.min() >= original.min() - 1e-3
    assert smoothed.max() <= original.max() + 1e-3
    assert np.isfinite(smoothed).all()


@requires_rasterio
def test_focal_rejects_even_window(tmp_path: Path) -> None:
    src = _write_dem(tmp_path / "dem.tif")
    out = tmp_path / "focal.tif"
    completed = subprocess.run(
        [
            sys.executable,
            "-c",
            _RASTER_TOOL_SCRIPTS["focal"],
            json.dumps(
                {
                    "input_path": str(src),
                    "output_path": str(out),
                    "statistic": "mean",
                    "size": 4,
                }
            ),
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert completed.returncode != 0
    assert "odd integer" in (completed.stdout + completed.stderr)
    assert not out.exists()


@requires_rasterio
def test_focal_median_matches_numpy(tmp_path: Path) -> None:
    """The median (stack) path agrees with a direct NumPy windowed median."""
    import numpy as np
    import rasterio

    src = _write_dem(tmp_path / "dem.tif")  # 16x16 ramp z = x + y
    out = tmp_path / "focal.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["focal"],
        {
            "input_path": str(src),
            "output_path": str(out),
            "statistic": "median",
            "size": 3,
        },
    )
    with rasterio.open(src) as ds:
        data = ds.read(1).astype("float64")
    with rasterio.open(out) as ds:
        got = ds.read(1).astype("float64")
    # Reference 3x3 median over an interior cell (no edge truncation there).
    i = j = 8
    expected = float(np.median(data[i - 1 : i + 2, j - 1 : j + 2]))
    assert got[i, j] == pytest.approx(expected, rel=1e-5)


@requires_rasterio
def test_focal_std_zero_on_flat_input(tmp_path: Path) -> None:
    """The streaming std accumulator is ~0 where every neighbour is equal."""
    import numpy as np
    import rasterio
    from rasterio.transform import from_origin

    flat = tmp_path / "flat.tif"
    with rasterio.open(
        flat,
        "w",
        driver="GTiff",
        height=12,
        width=12,
        count=1,
        dtype="float32",
        crs="EPSG:32633",
        transform=from_origin(500000, 4100000, 30, 30),
    ) as dst:
        dst.write(np.full((12, 12), 7.0, dtype="float32"), 1)
    out = tmp_path / "focal.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["focal"],
        {
            "input_path": str(flat),
            "output_path": str(out),
            "statistic": "std",
            "size": 3,
        },
    )
    with rasterio.open(out) as ds:
        got = ds.read(1)
    assert np.allclose(got, 0.0, atol=1e-4)


@requires_rasterio
def test_raster_calculator_blocks_ndarray_tofile(tmp_path: Path) -> None:
    """Ndarray file I/O via attribute access must not bypass the path allowlist."""
    src = _write_dem(tmp_path / "dem.tif")
    out = tmp_path / "calc.tif"
    evil = tmp_path / "evil.bin"
    completed = subprocess.run(
        [
            sys.executable,
            "-c",
            _RASTER_TOOL_SCRIPTS["raster-calc"],
            json.dumps(
                {
                    "input_path": str(src),
                    "output_path": str(out),
                    "expression": f"(A.tofile({str(evil)!r}), A)[1]",
                }
            ),
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert completed.returncode != 0
    combined = completed.stdout + completed.stderr
    # The tuple-subscript wrapper is rejected first, so name the node the check
    # actually reports rather than matching any "may not use" message.
    assert "Expression may not use Subscript" in combined
    assert not evil.exists()
    assert not out.exists()

    # Without the wrapper the call itself is what must be refused, otherwise the
    # assertion above would still hold if attribute access stopped being blocked.
    completed = subprocess.run(
        [
            sys.executable,
            "-c",
            _RASTER_TOOL_SCRIPTS["raster-calc"],
            json.dumps(
                {
                    "input_path": str(src),
                    "output_path": str(out),
                    "expression": f"A.tofile({str(evil)!r})",
                }
            ),
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert completed.returncode != 0
    assert "Call to 'Attribute' is not allowed in band math" in (
        completed.stdout + completed.stderr
    )
    assert not evil.exists()
    assert not out.exists()


@requires_rasterio
def test_raster_calculator_rejects_unbounded_allocations(tmp_path: Path) -> None:
    """List/bytes/tuple multiplication must not allocate before the shape check."""
    src = _write_dem(tmp_path / "dem.tif")
    out = tmp_path / "calc.tif"
    for expression in (
        "[0] * 10**9",
        'b"x" * 10**9',
        "(0,) * 10**9",
    ):
        completed = subprocess.run(
            [
                sys.executable,
                "-c",
                _RASTER_TOOL_SCRIPTS["raster-calc"],
                json.dumps(
                    {
                        "input_path": str(src),
                        "output_path": str(out),
                        "expression": expression,
                    }
                ),
            ],
            check=False,
            capture_output=True,
            text=True,
        )
        assert completed.returncode != 0, expression
        combined = completed.stdout + completed.stderr
        assert "may not use" in combined or "numeric constants" in combined, expression
        assert not out.exists()


@requires_rasterio
def test_raster_calculator_rejects_runaway_exponents(tmp_path: Path) -> None:
    """Chained or oversized ``**`` must be refused before eval computes a bignum."""
    src = _write_dem(tmp_path / "dem.tif")
    out = tmp_path / "calc.tif"
    for expression in (
        "A + 9**9**6",
        "A + 9**999999",
        "A + 9 ** (500 * 500)",
    ):
        completed = subprocess.run(
            [
                sys.executable,
                "-c",
                _RASTER_TOOL_SCRIPTS["raster-calc"],
                json.dumps(
                    {
                        "input_path": str(src),
                        "output_path": str(out),
                        "expression": expression,
                    }
                ),
            ],
            check=False,
            capture_output=True,
            text=True,
            timeout=60,
        )
        assert completed.returncode != 0, expression
        combined = completed.stdout + completed.stderr
        assert "Exponent" in combined, expression
        assert not out.exists()


@requires_rasterio
def test_raster_calculator_allows_ordinary_exponents(tmp_path: Path) -> None:
    """The ``**`` cap must not disturb the small powers band math actually uses."""
    import numpy as np
    import rasterio

    src = _write_dem(tmp_path / "dem.tif")  # band 1 = x + y
    out = tmp_path / "calc.tif"
    _run_script(
        _RASTER_TOOL_SCRIPTS["raster-calc"],
        {
            "input_path": str(src),
            "output_path": str(out),
            # A negative literal exponent must survive the unary-sign strip.
            "expression": "(A ** 2) ** 0.5 * 2 ** -2",
        },
    )
    with rasterio.open(src) as ds:
        a = ds.read(1).astype("float64")
    with rasterio.open(out) as ds:
        result = ds.read(1).astype("float64")
    assert np.allclose(result, (a**2) ** 0.5 * 0.25, atol=1e-4)


@requires_rasterio
def test_raster_calculator_preserves_round_decimals_and_caps_huge_ints(tmp_path: Path) -> None:
    """``round(A, 2)`` keeps integer ``decimals`` while oversized integer literals fail cleanly."""
    import numpy as np
    import rasterio

    src = _write_dem(tmp_path / "dem.tif")
    with rasterio.open(src) as ds:
        a = ds.read(1).astype("float64")

    for expression in ("round(A / 3, 2)", "round(A / 3, decimals=2)", "round(A, -1)"):
        out = tmp_path / f"round_{abs(hash(expression))}.tif"
        _run_script(
            _RASTER_TOOL_SCRIPTS["raster-calc"],
            {"input_path": str(src), "output_path": str(out), "expression": expression},
        )
        with rasterio.open(out) as ds:
            result = ds.read(1).astype("float64")
        expected = np.round(a, -1) if "-1" in expression else np.round(a / 3.0, 2)
        assert np.allclose(result, expected, atol=1e-4), expression

    out_huge = tmp_path / "huge.tif"
    completed = subprocess.run(
        [
            sys.executable,
            "-c",
            _RASTER_TOOL_SCRIPTS["raster-calc"],
            json.dumps(
                {
                    "input_path": str(src),
                    "output_path": str(out_huge),
                    "expression": f"{'9' * 400} + A",
                }
            ),
        ],
        check=False,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert completed.returncode != 0
    assert "Numeric literal is too large" in (completed.stdout + completed.stderr)
    assert not out_huge.exists()
