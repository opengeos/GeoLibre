from pathlib import Path

import pytest

from geolibre_server.app.whitebox import (
    WhiteboxRunRequest,
    _is_batch_directory_input,
    _prepare_arguments,
)


def test_prepare_arguments_materializes_multiple_embedded_layers(tmp_path: Path) -> None:
    """Verify embedded multi-vector inputs become a comma-delimited path list."""
    feature_collection = {"type": "FeatureCollection", "features": []}
    request = WhiteboxRunRequest(
        tool_id="merge_vectors",
        tool={"params": [{"name": "inputs", "kind": "vector_in"}]},
        layer_inputs={
            "inputs": [
                {"name": "a", "kind": "vector_in", "geojson": feature_collection},
                {"name": "b", "kind": "vector_in", "geojson": feature_collection},
            ]
        },
    )

    temp_paths: list[Path] = []
    args, _ = _prepare_arguments(request, temp_paths)

    paths = args["inputs"].split(",")
    assert len(paths) == 2
    assert all(Path(path).exists() for path in paths)
    assert len(temp_paths) == 2


_BATCH_DESCRIPTION = (
    "Input LiDAR path or typed LiDAR object. If omitted, runs "
    "in batch mode over LiDAR files in current directory."
)


def _lidar_input_param(name: str, description: str = _BATCH_DESCRIPTION) -> dict:
    """Return minimal LiDAR input parameter metadata.

    Args:
        name: Parameter name.
        description: Catalog description controlling batch detection.

    Returns:
        Normalized Whitebox parameter metadata for a LiDAR input.
    """
    return {
        "data_kind": "lidar",
        "description": description,
        "io_role": "input",
        "kind": "lidar_in",
        "name": name,
        "required": False,
    }


def _classify_lidar_tool() -> dict:
    """Return minimal Classify LiDAR metadata for argument tests.

    Returns:
        Tool metadata with one batch-capable LiDAR input and one LiDAR output.
    """
    return {
        "id": "classify_lidar",
        "params": [
            _lidar_input_param("input"),
            {
                "data_kind": "lidar",
                "description": "Optional output LiDAR path.",
                "io_role": "output",
                "kind": "lidar_out",
                "name": "output",
                "required": False,
            },
        ],
    }


def test_prepare_arguments_uses_lidar_directory_as_batch_workdir(
    tmp_path: Path,
) -> None:
    """Verify directory LiDAR inputs trigger Whitebox batch mode.

    Args:
        tmp_path: Pytest temporary directory fixture.
    """
    request = WhiteboxRunRequest(
        tool_id="classify_lidar",
        parameters={"input": str(tmp_path), "output": ""},
        tool=_classify_lidar_tool(),
    )

    args, working_directory = _prepare_arguments(request, [])

    # The empty output value coerces away and batch mode suppresses the
    # default output path, so args carries no "output" key either.
    assert args == {}
    assert working_directory == str(tmp_path.resolve())


def test_prepare_arguments_keeps_lidar_file_input(tmp_path: Path) -> None:
    """Verify file LiDAR inputs keep the normal JSON input argument.

    Args:
        tmp_path: Pytest temporary directory fixture.
    """
    lidar_path = tmp_path / "sample.las"
    lidar_path.touch()
    request = WhiteboxRunRequest(
        tool_id="classify_lidar",
        parameters={"input": str(lidar_path), "output": ""},
        tool=_classify_lidar_tool(),
    )

    args, working_directory = _prepare_arguments(request, [])

    assert args["input"] == str(lidar_path)
    assert args["output"].endswith(".laz")
    assert working_directory is None


def test_prepare_arguments_keeps_missing_path_as_input(tmp_path: Path) -> None:
    """Verify nonexistent paths fall through to normal argument handling.

    Args:
        tmp_path: Pytest temporary directory fixture.
    """
    missing = tmp_path / "missing.las"
    request = WhiteboxRunRequest(
        tool_id="classify_lidar",
        parameters={"input": str(missing), "output": ""},
        tool=_classify_lidar_tool(),
    )

    args, working_directory = _prepare_arguments(request, [])

    assert args["input"] == str(missing)
    assert working_directory is None


def test_prepare_arguments_rejects_relative_batch_directory() -> None:
    """Verify relative directory values do not trigger batch mode."""
    request = WhiteboxRunRequest(
        tool_id="classify_lidar",
        parameters={"input": ".", "output": ""},
        tool=_classify_lidar_tool(),
    )

    args, working_directory = _prepare_arguments(request, [])

    assert args["input"] == "."
    assert working_directory is None


def test_prepare_arguments_rejects_conflicting_batch_directories(
    tmp_path: Path,
) -> None:
    """Verify two different batch directories raise a ValueError.

    Args:
        tmp_path: Pytest temporary directory fixture.
    """
    first = tmp_path / "first"
    second = tmp_path / "second"
    first.mkdir()
    second.mkdir()
    tool = {
        "id": "classify_lidar",
        "params": [_lidar_input_param("input"), _lidar_input_param("polygons")],
    }
    request = WhiteboxRunRequest(
        tool_id="classify_lidar",
        parameters={"input": str(first), "polygons": str(second)},
        tool=tool,
    )

    with pytest.raises(ValueError, match="batch input directory"):
        _prepare_arguments(request, [])


def test_prepare_arguments_accepts_equivalent_batch_directories(
    tmp_path: Path,
) -> None:
    """Verify lexical variants of the same directory do not conflict.

    Args:
        tmp_path: Pytest temporary directory fixture.
    """
    sub = tmp_path / "sub"
    sub.mkdir()
    tool = {
        "id": "classify_lidar",
        "params": [_lidar_input_param("input"), _lidar_input_param("polygons")],
    }
    request = WhiteboxRunRequest(
        tool_id="classify_lidar",
        parameters={
            "input": str(tmp_path),
            "polygons": str(sub / ".."),
        },
        tool=tool,
    )

    args, working_directory = _prepare_arguments(request, [])

    assert args == {}
    assert working_directory == str(tmp_path.resolve())


def test_prepare_arguments_without_tool_metadata(tmp_path: Path) -> None:
    """Verify missing tool metadata never triggers batch mode.

    Args:
        tmp_path: Pytest temporary directory fixture.
    """
    request = WhiteboxRunRequest(
        tool_id="classify_lidar",
        parameters={"input": str(tmp_path)},
        tool=None,
    )

    args, working_directory = _prepare_arguments(request, [])

    assert args["input"] == str(tmp_path)
    assert working_directory is None


def test_is_batch_directory_input_requires_batch_wording() -> None:
    """Verify non-batch descriptions never enable batch mode."""
    assert _is_batch_directory_input(_lidar_input_param("input"))
    assert not _is_batch_directory_input(
        _lidar_input_param("input", description="Input LiDAR file.")
    )
    # Output parameters never enable batch mode even with batch wording.
    output_param = _lidar_input_param("output")
    output_param["kind"] = "lidar_out"
    assert not _is_batch_directory_input(output_param)


def test_prepare_arguments_reprojects_wgs84_layer_input_to_projected_raster_crs(
    tmp_path: Path,
) -> None:
    """Verify WGS84 GeoJSON layer inputs align to a projected raster's CRS (#4235)."""
    rasterio = pytest.importorskip("rasterio")
    pytest.importorskip("pyproj")
    import json

    import numpy as np
    from rasterio.transform import from_origin

    dem_path = tmp_path / "dem_utm17n.tif"
    with rasterio.open(
        dem_path,
        "w",
        driver="GTiff",
        height=10,
        width=10,
        count=1,
        dtype="float32",
        crs="EPSG:32617",
        transform=from_origin(435500.0, 4591900.0, 30.0, 30.0),
    ) as dst:
        dst.write(np.full((1, 10, 10), 220.0, dtype="float32"))

    stations_wgs84 = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "geometry": {
                    "type": "Point",
                    "coordinates": [-81.76437563413643, 41.47121527736557, 5.0],
                },
                "properties": {"id": 1},
            }
        ],
    }
    request = WhiteboxRunRequest(
        tool_id="viewshed",
        parameters={"input": str(dem_path)},
        tool={
            "id": "viewshed",
            "params": [
                {"name": "input", "kind": "raster_in"},
                {"name": "stations", "kind": "vector_in"},
                {"name": "output", "kind": "raster_out"},
            ],
        },
        layer_inputs={
            "stations": {"name": "points.geojson", "kind": "vector_in", "geojson": stations_wgs84}
        },
    )

    temp_paths: list[Path] = []
    args, _ = _prepare_arguments(request, temp_paths)

    staged = json.loads(Path(args["stations"]).read_text(encoding="utf-8"))
    assert staged["crs"]["properties"]["name"] == "EPSG:32617"
    coords = staged["features"][0]["geometry"]["coordinates"]
    assert abs(coords[0] - 436174.6) < 2.0
    assert abs(coords[1] - 4591350.5) < 2.0
    assert coords[2] == 5.0


def test_prepare_arguments_reprojects_without_rasterio_installed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify GeoTIFF GeoKey parsing + pyproj align WGS84 inputs when rasterio is absent."""
    rasterio = pytest.importorskip("rasterio")
    pytest.importorskip("pyproj")
    import json
    import sys

    import numpy as np
    from rasterio.transform import from_origin

    dem_path = tmp_path / "dem_utm17n_norasterio.tif"
    with rasterio.open(
        dem_path,
        "w",
        driver="GTiff",
        height=10,
        width=10,
        count=1,
        dtype="float32",
        crs="EPSG:32617",
        transform=from_origin(435500.0, 4591900.0, 30.0, 30.0),
    ) as dst:
        dst.write(np.full((1, 10, 10), 220.0, dtype="float32"))

    # Simulate the standard desktop sidecar (pyproj installed, rasterio absent).
    monkeypatch.setitem(sys.modules, "rasterio", None)
    stations_wgs84 = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "geometry": {
                    "type": "Point",
                    "bbox": [-81.8, 41.4, -81.7, 41.5],
                    "coordinates": [-81.76437563413643, 41.47121527736557],
                },
                "properties": {"id": 1},
            }
        ],
    }
    request = WhiteboxRunRequest(
        tool_id="viewshed",
        parameters={"input": str(dem_path)},
        tool={
            "id": "viewshed",
            "params": [
                {"name": "input", "kind": "raster_in"},
                {"name": "stations", "kind": "vector_in"},
                {"name": "output", "kind": "raster_out"},
            ],
        },
        layer_inputs={
            "stations": {"name": "points.geojson", "kind": "vector_in", "geojson": stations_wgs84}
        },
    )

    temp_paths: list[Path] = []
    args, _ = _prepare_arguments(request, temp_paths)

    staged = json.loads(Path(args["stations"]).read_text(encoding="utf-8"))
    assert staged["crs"]["properties"]["name"] == "EPSG:32617"
    assert "bbox" not in staged["features"][0]["geometry"]
    coords = staged["features"][0]["geometry"]["coordinates"]
    assert abs(coords[0] - 436174.6) < 2.0
    assert abs(coords[1] - 4591350.5) < 2.0


def test_prepare_arguments_resolves_relative_raster_against_pinned_workdir(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify relative raster_in paths resolve against the sandbox-pinned cwd, not process cwd."""
    rasterio = pytest.importorskip("rasterio")
    pytest.importorskip("pyproj")
    import json

    import numpy as np
    from rasterio.transform import from_origin

    root = tmp_path / "data"
    session = root / "session"
    session.mkdir(parents=True)

    # Put a WGS84 raster in root/dem.tif and a UTM raster in session/dem.tif.
    with rasterio.open(
        root / "dem.tif",
        "w",
        driver="GTiff",
        height=4,
        width=4,
        count=1,
        dtype="float32",
        crs="EPSG:4326",
        transform=from_origin(-82.0, 42.0, 0.1, 0.1),
    ) as dst:
        dst.write(np.full((1, 4, 4), 200.0, dtype="float32"))
    with rasterio.open(
        session / "dem.tif",
        "w",
        driver="GTiff",
        height=4,
        width=4,
        count=1,
        dtype="float32",
        crs="EPSG:32617",
        transform=from_origin(435500.0, 4591900.0, 30.0, 30.0),
    ) as dst:
        dst.write(np.full((1, 4, 4), 200.0, dtype="float32"))

    from geolibre_server.app import fs_sandbox

    monkeypatch.setattr(fs_sandbox, "ALLOWED_ROOTS", [str(root.resolve())])
    monkeypatch.chdir(session)

    stations_wgs84 = {
        "type": "FeatureCollection",
        "features": [
            {
                "type": "Feature",
                "geometry": {
                    "type": "Point",
                    "coordinates": [-81.76437563413643, 41.47121527736557],
                },
                "properties": {},
            }
        ],
    }
    request = WhiteboxRunRequest(
        tool_id="viewshed",
        parameters={"input": "dem.tif"},
        tool={
            "id": "viewshed",
            "params": [
                {"name": "input", "kind": "raster_in"},
                {"name": "stations", "kind": "vector_in"},
                {"name": "output", "kind": "raster_out"},
            ],
        },
        layer_inputs={
            "stations": {"name": "points.geojson", "kind": "vector_in", "geojson": stations_wgs84}
        },
    )

    temp_paths: list[Path] = []
    args, working_directory = _prepare_arguments(request, temp_paths)

    assert working_directory == str(root.resolve())
    staged = json.loads(Path(args["stations"]).read_text(encoding="utf-8"))
    # Must match root/dem.tif (WGS84), NOT session/dem.tif (UTM).
    assert "crs" not in staged
    coords = staged["features"][0]["geometry"]["coordinates"]
    assert abs(coords[0] - (-81.76437563413643)) < 1e-6
    assert abs(coords[1] - 41.47121527736557) < 1e-6


def test_restore_vector_outputs_to_wgs84_for_non_epsg_raster_crs(tmp_path: Path) -> None:
    """Verify non-EPSG projected GeoJSON vector outputs are restored to WGS84."""
    pyproj = pytest.importorskip("pyproj")
    import json

    from geolibre_server.app.whitebox import _restore_vector_outputs_to_wgs84

    # Custom Albers projection centered near the point with zero false origin
    # so projected coordinates lie within +/-180 and +/-90 metres of (0, 0).
    custom_crs = pyproj.CRS.from_proj4(
        "+proj=aea +lat_1=38 +lat_2=44 +lat_0=41.471215 +lon_0=-81.764376 "
        "+x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs"
    )
    assert custom_crs.to_epsg(min_confidence=100) is None
    fwd = pyproj.Transformer.from_crs(pyproj.CRS.from_epsg(4326), custom_crs, always_xy=True)
    px, py = fwd.transform(-81.76437563413643, 41.47121527736557)
    assert abs(px) < 180 and abs(py) < 90

    out_path = tmp_path / "extracted.geojson"
    out_path.write_text(
        json.dumps(
            {
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "geometry": {
                            "type": "Point",
                            "bbox": [px, py, px, py],
                            "coordinates": [px, py],
                        },
                        "properties": {"VALUE1": 225.0},
                    }
                ],
            }
        ),
        encoding="utf-8",
    )

    tool = {"params": [{"name": "output", "kind": "vector_out"}]}
    _restore_vector_outputs_to_wgs84(
        {"output": str(out_path)},
        tool,
        custom_crs,
        allowed_output_paths=[out_path],
    )

    restored = json.loads(out_path.read_text(encoding="utf-8"))
    assert "crs" not in restored
    geom = restored["features"][0]["geometry"]
    assert "bbox" not in geom
    assert abs(geom["coordinates"][0] - (-81.76437563413643)) < 1e-5
    assert abs(geom["coordinates"][1] - 41.47121527736557) < 1e-5


def test_restore_vector_outputs_to_wgs84_for_epsg_raster_and_null_crs_properties(
    tmp_path: Path,
) -> None:
    """Verify EPSG projected outputs restore to WGS84 and null crs.properties does not crash."""
    pyproj = pytest.importorskip("pyproj")
    import json

    from geolibre_server.app.whitebox import (
        _align_geojson_to_raster_crs,
        _restore_vector_outputs_to_wgs84,
    )

    utm17 = pyproj.CRS.from_epsg(32617)
    fwd = pyproj.Transformer.from_crs(pyproj.CRS.from_epsg(4326), utm17, always_xy=True)
    px, py = fwd.transform(-81.76437563413643, 41.47121527736557)

    # Projected EPSG output tagged with crs is restored to WGS84.
    tagged_out = tmp_path / "tagged.geojson"
    tagged_out.write_text(
        json.dumps(
            {
                "type": "FeatureCollection",
                "crs": {"type": "name", "properties": {"name": "EPSG:32617"}},
                "features": [
                    {
                        "type": "Feature",
                        "geometry": {"type": "Point", "coordinates": [px, py]},
                        "properties": {"VALUE1": 225.0},
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    tool = {"params": [{"name": "output", "kind": "vector_out"}]}
    _restore_vector_outputs_to_wgs84(
        {"output": str(tagged_out)}, tool, utm17, allowed_output_paths=[tagged_out]
    )
    restored = json.loads(tagged_out.read_text(encoding="utf-8"))
    assert "crs" not in restored
    coords = restored["features"][0]["geometry"]["coordinates"]
    assert abs(coords[0] - (-81.76437563413643)) < 1e-5
    assert abs(coords[1] - 41.47121527736557) < 1e-5

    # Already-WGS84 output (no crs member) is left untouched without double-reprojection.
    wgs_out = tmp_path / "already_wgs84.geojson"
    wgs_out.write_text(
        json.dumps(
            {
                "type": "FeatureCollection",
                "features": [
                    {
                        "type": "Feature",
                        "geometry": {
                            "type": "Point",
                            "coordinates": [-81.76437563413643, 41.47121527736557],
                        },
                        "properties": {},
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    _restore_vector_outputs_to_wgs84(
        {"output": str(wgs_out)}, tool, utm17, allowed_output_paths=[wgs_out]
    )
    unchanged = json.loads(wgs_out.read_text(encoding="utf-8"))
    u_coords = unchanged["features"][0]["geometry"]["coordinates"]
    assert abs(u_coords[0] - (-81.76437563413643)) < 1e-6
    assert abs(u_coords[1] - 41.47121527736557) < 1e-6

    # A crs member with `"properties": null` degrades cleanly instead of raising AttributeError.
    rasterio = pytest.importorskip("rasterio")
    import numpy as np
    from rasterio.transform import from_origin

    dem_path = tmp_path / "dem_null_crs_props.tif"
    with rasterio.open(
        dem_path,
        "w",
        driver="GTiff",
        height=4,
        width=4,
        count=1,
        dtype="float32",
        crs="EPSG:32617",
        transform=from_origin(435500.0, 4591900.0, 30.0, 30.0),
    ) as dst:
        dst.write(np.full((1, 4, 4), 200.0, dtype="float32"))

    malformed = {
        "type": "FeatureCollection",
        "crs": {"type": "name", "properties": None},
        "features": [],
    }
    assert _align_geojson_to_raster_crs(malformed, str(dem_path)) == malformed
