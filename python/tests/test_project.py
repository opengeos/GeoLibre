"""Unit tests for the project/layer builders.

These exercise the pure-Python layer construction without needing a browser or
the bundled web app, so they run in plain CI.
"""

from __future__ import annotations

import json
import sys
import types
from decimal import Decimal
from fractions import Fraction

import pytest

import geolibre
from geolibre import project

POINT_FC = {
    "type": "FeatureCollection",
    "features": [
        {
            "type": "Feature",
            "properties": {"name": "A"},
            "geometry": {"type": "Point", "coordinates": [0, 0]},
        }
    ],
}


def test_build_empty_project_defaults():
    proj = project.build_empty_project()
    assert proj["version"] == project.PROJECT_VERSION
    assert proj["mapView"]["center"] == [-100, 40]
    assert proj["layers"] == []
    # Preferences must be a fresh copy, not the shared default.
    assert proj["preferences"] is not project.DEFAULT_PROJECT_PREFERENCES


def test_top_level_package_exports_headless_authoring_api(tmp_path):
    proj = project.build_empty_project()
    assert geolibre.basemap_catalog()
    assert geolibre.builtin_legend_names()
    assert geolibre.color_ramp_names()

    path = tmp_path / "map.geolibre.json"
    geolibre.save_project(path, proj)
    loaded = geolibre.load_project(path)
    assert geolibre.describe_project(loaded)["layerCount"] == 0


def test_build_empty_project_overrides():
    proj = project.build_empty_project(center=(10, 20), zoom=7, basemap_url="x")
    assert proj["mapView"]["center"] == [10.0, 20.0]
    assert proj["mapView"]["zoom"] == 7.0
    assert proj["basemapStyleUrl"] == "x"


def test_geojson_layer_inlines_data():
    layer = project.geojson_layer("Pts", POINT_FC, fillColor="#ff0000")
    assert layer["type"] == "geojson"
    assert layer["source"] == {"type": "geojson"}
    assert layer["geojson"] == POINT_FC
    assert layer["style"]["fillColor"] == "#ff0000"
    # Unspecified style fields fall back to the defaults.
    assert layer["style"]["strokeWidth"] == project.DEFAULT_LAYER_STYLE["strokeWidth"]


def test_geojson_layer_with_source_url():
    layer = project.geojson_layer("R", POINT_FC, source_url="https://e/x.geojson")
    assert layer["source"]["url"] == "https://e/x.geojson"
    assert layer["sourcePath"] == "https://e/x.geojson"


def test_planetary_computer_item_layer_shape():
    layer = project.planetary_computer_layer(
        "sentinel-2-l2a",
        "S2A_MSIL2A_20240906T190921_R056_T10TET_20240907T023150",
        preset="ndvi",
        rescale=(0, 0.8),
    )
    assert layer["type"] == "raster"
    assert layer["name"] == "S2A_MSIL2A_20240906T190921_R056_T10TET_20240907T023150"
    source_id = f"{layer['id']}-source"
    assert layer["source"] == {
        "collectionId": "sentinel-2-l2a",
        "sourceId": source_id,
        "type": "raster",
    }
    metadata = layer["metadata"]
    # The exact keys the app's Planetary Computer panel restores a layer from
    # (packages/plugins/src/plugins/maplibre-planetary-computer.ts).
    assert metadata["sourceKind"] == "planetary-computer-raster"
    assert metadata["externalNativeLayer"] is True
    assert metadata["planetaryComputerLayerType"] == "item"
    assert metadata["stacCollectionId"] == "sentinel-2-l2a"
    assert metadata["stacItemId"] == layer["name"]
    assert metadata["nativeLayerIds"] == [layer["id"]]
    assert metadata["sourceIds"] == [source_id]
    assert metadata["presetName"] == "ndvi"
    # Only the override is written; the app merges it over the preset.
    assert metadata["renderParams"] == {"rescale": "0,0.8"}
    assert "stacSearchParams" not in metadata


def test_planetary_computer_mosaic_layer_shape():
    layer = project.planetary_computer_layer(
        "sentinel-2-l2a",
        datetime="2024-06-01/2024-08-31",
        max_cloud_cover=10,
        bbox=[-123.5, 46.8, -121.0, 48.5],
    )
    metadata = layer["metadata"]
    assert layer["name"] == "sentinel-2-l2a (2024-06-01 to 2024-08-31)"
    assert metadata["planetaryComputerLayerType"] == "mosaic"
    assert "stacItemId" not in metadata
    assert metadata["bounds"] == [-123.5, 46.8, -121.0, 48.5]
    assert metadata["stacSearchParams"] == {
        "collections": ["sentinel-2-l2a"],
        "datetime": "2024-06-01T00:00:00Z/2024-08-31T23:59:59Z",
        "query": {"eo:cloud_cover": {"lte": 10.0}},
        "sortby": [{"field": "properties.eo:cloud_cover", "direction": "asc"}],
    }
    # No render option: the app applies the collection's default preset.
    assert metadata["renderParams"] == {}
    assert "presetName" not in metadata


def test_planetary_computer_stretch_without_bands_is_a_partial_override():
    # No assets, expression, or preset: the app draws the collection's default
    # preset and applies these over it, so no band selection is written here.
    layer = project.planetary_computer_layer("cop-dem-glo-30", rescale=(0, 3000))
    assert layer["metadata"]["renderParams"] == {"rescale": "0,3000"}
    assert layer["metadata"]["assets"] == []
    assert "presetName" not in layer["metadata"]
    colored = project.planetary_computer_layer("cop-dem-glo-30", colormap="viridis")
    assert colored["metadata"]["renderParams"] == {"colormap_name": "viridis"}


def test_planetary_computer_render_options():
    layer = project.planetary_computer_layer(
        "sentinel-2-l2a",
        "item-1",
        expression="(B08-B04)/(B08+B04)",
        rescale=[-1, 1],
        colormap="rdylgn",
    )
    assert layer["metadata"]["renderParams"] == {
        "expression": "(B08-B04)/(B08+B04)",
        # Asset-level band math needs this flag, or the Data API answers 500.
        "asset_as_band": True,
        "rescale": "-1,1",
        "colormap_name": "rdylgn",
    }
    naip = project.planetary_computer_layer(
        "naip", "item-2", expression="(image_b4-image_b1)/(image_b4+image_b1)"
    )
    # Bands of one asset are addressed directly, without the flag.
    assert "asset_as_band" not in naip["metadata"]["renderParams"]
    bands = project.planetary_computer_layer(
        "sentinel-2-l2a", "item-3", assets=["B08", "B04", "B03"]
    )
    assert bands["metadata"]["assets"] == ["B08", "B04", "B03"]
    assert bands["metadata"]["renderParams"] == {"assets": ["B08", "B04", "B03"]}


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("2024-06-01/2024-08-31", "2024-06-01T00:00:00Z/2024-08-31T23:59:59Z"),
        (("2024-06-01", "2024-08-31"), "2024-06-01T00:00:00Z/2024-08-31T23:59:59Z"),
        ("2024-06-01", "2024-06-01T00:00:00Z/2024-06-01T23:59:59Z"),
        ("2024-02-29", "2024-02-29T00:00:00Z/2024-02-29T23:59:59Z"),
        ("2024-06-01T10:00:00Z", "2024-06-01T10:00:00Z"),
        ("2024-06-01T10:00:00.5+02:00", "2024-06-01T10:00:00.5+02:00"),
        ("2024-01-01/..", "2024-01-01T00:00:00Z/.."),
        ("../2020-12-31", "../2020-12-31T23:59:59Z"),
        ("2024-06-01t10:00:00z", "2024-06-01t10:00:00z"),
        ("2024-06-01T10:00:00Z/2024-06-02T10:00:00Z", "2024-06-01T10:00:00Z/2024-06-02T10:00:00Z"),
    ],
)
def test_planetary_computer_datetime_is_normalized(value, expected):
    layer = project.planetary_computer_layer("naip", datetime=value)
    assert layer["metadata"]["stacSearchParams"]["datetime"] == expected


@pytest.mark.parametrize(
    "value",
    [
        "2024-05-01/2024-01-01",
        "2024-01-01T10:00:00Z/2024-01-01T09:00:00Z",
        "2024-01-01T06:00:00Z/2024-01-01T10:00:00+05:00",
        "2024-01-02t00:00:00z/2024-01-01T00:00:00Z",
        "2024-01-01T00:00:00.0000009Z/2024-01-01T00:00:00.0000001Z",
        "2024-01-01T23:59:59.5Z/2024-01-01",
        "2024-01-01T23:59:59.9999999Z/2024-01-01",
        "2024-01-02T00:00:00Z/2024-01-01",
        "2024-01-02T00:00:00.0000001Z/2024-01-01",
        "9999-12-31T23:59:59.5Z/9999-12-31",
        ("2024-05-01", "2024-01-01"),
    ],
)
def test_planetary_computer_rejects_reversed_datetime_ranges(value):
    with pytest.raises(ValueError, match=r"datetime range start .+ is after its end .+"):
        project.planetary_computer_layer("naip", datetime=value)


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (
            "2024-01-01T10:00:00+05:00/2024-01-01T06:00:00Z",
            "2024-01-01T10:00:00+05:00/2024-01-01T06:00:00Z",
        ),
        ("2024-01-01/2024-01-01", "2024-01-01T00:00:00Z/2024-01-01T23:59:59Z"),
        ("9999-12-31/9999-12-31", "9999-12-31T00:00:00Z/9999-12-31T23:59:59Z"),
        (
            "2024-01-01T23:59:59Z/2024-01-01",
            "2024-01-01T23:59:59Z/2024-01-01T23:59:59Z",
        ),
        (
            "2024-01-02T01:00:00+02:00/2024-01-01",
            "2024-01-02T01:00:00+02:00/2024-01-01T23:59:59Z",
        ),
        (
            "2024-01-01T06:00:00Z/2024-01-01T07:00:00+01:00",
            "2024-01-01T06:00:00Z/2024-01-01T07:00:00+01:00",
        ),
        (
            "2024-01-01T00:00:00.0000001Z/2024-01-01T00:00:00.00000010Z",
            "2024-01-01T00:00:00.0000001Z/2024-01-01T00:00:00.00000010Z",
        ),
        (
            "2024-01-01T00:00:00.0000001Z/2024-01-01T00:00:00.0000009Z",
            "2024-01-01T00:00:00.0000001Z/2024-01-01T00:00:00.0000009Z",
        ),
        ("../2024-01-01", "../2024-01-01T23:59:59Z"),
        ("2024-01-01/..", "2024-01-01T00:00:00Z/.."),
        (("2024-01-01", "2024-01-02"), "2024-01-01T00:00:00Z/2024-01-02T23:59:59Z"),
    ],
)
def test_planetary_computer_accepts_ordered_datetime_ranges(value, expected):
    layer = project.planetary_computer_layer("naip", datetime=value)
    assert layer["metadata"]["stacSearchParams"]["datetime"] == expected


@pytest.mark.parametrize(
    "value",
    [
        "2024-02-31",
        "2023-02-29",
        "2024-13-01",
        "not-a-dateTwhatever",
        "2024-06-01T10:00",
        "2024-06-01T10:00:00",
        "2024-06-01T25:00:00Z",
        "2024-06-01T10:00:00+05:99",
        "2024-06-01T10:00:00+24:00",
        "2024-01-01/2024-02-30",
        ("2024-01-01", "2024-02-30"),
    ],
)
def test_planetary_computer_rejects_invalid_datetime_bounds(value):
    with pytest.raises(ValueError, match="datetime bound"):
        project.planetary_computer_layer("naip", datetime=value)


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"collection": " "}, "collection is required"),
        ({"collection": "naip", "item": "x", "datetime": "2024-01-01/2024-02-01"}, "mosaic"),
        ({"collection": "naip", "item": "x", "max_cloud_cover": 10}, "mosaic"),
        ({"collection": "naip", "assets": ["image"], "expression": "image_b1"}, "not both"),
        ({"collection": "naip", "rescale": [1]}, "rescale"),
        ({"collection": "naip", "bbox": [0, 0, 1]}, "bbox"),
        ({"collection": "naip", "bbox": [5, 0, 1, 1]}, "bbox"),
        ({"collection": "naip", "max_cloud_cover": 120}, "between 0 and 100"),
        ({"collection": "naip", "datetime": "a/b/c"}, "datetime"),
        ({"collection": "naip", "datetime": "2024-06/2024-08"}, "YYYY-MM-DD"),
        ({"collection": "naip", "datetime": "2024"}, "YYYY-MM-DD"),
    ],
)
def test_planetary_computer_rejects_inconsistent_options(kwargs, message):
    collection = kwargs.pop("collection")
    item = kwargs.pop("item", None)
    with pytest.raises(ValueError, match=message):
        project.planetary_computer_layer(collection, item, **kwargs)


def test_tile_layer_shape():
    layer = project.tile_layer("OSM", "https://t/{z}/{x}/{y}.png")
    assert layer["type"] == "xyz"
    assert layer["source"]["type"] == "raster"
    assert layer["source"]["tiles"] == ["https://t/{z}/{x}/{y}.png"]
    assert layer["source"]["tileSize"] == 256
    assert layer["metadata"]["sourceKind"] == "xyz-url"


def test_cog_layer_restore_shape():
    layer = project.cog_layer("DEM", "https://e/dem.tif", bands=[1, 2, 3], colormap="terrain")
    assert layer["type"] == "cog"
    assert layer["source"] == {"type": "raster", "url": "https://e/dem.tif"}
    md = layer["metadata"]
    assert md["sourceKind"] == "maplibre-gl-raster"
    assert md["rasterSource"] == "url"
    assert md["externalNativeLayer"] is True
    assert md["nativeLayerIds"] == [layer["id"]]
    assert md["rasterState"]["bands"] == [1, 2, 3]
    assert md["rasterState"]["mode"] == "rgb"
    assert md["rasterState"]["colormap"] == "terrain"


def test_wms_layer_shape_and_url():
    layer = project.wms_layer(
        "NAIP",
        "https://example.com/wms",
        "layer:a,layer:b",
        styles="",
        image_format="image/png",
    )
    assert layer["type"] == "wms"
    src = layer["source"]
    assert src["type"] == "raster"
    assert src["tileSize"] == 256
    assert src["url"] == "https://example.com/wms"
    assert src["layers"] == "layer:a,layer:b"
    assert layer["metadata"]["service"] == "wms"
    tile = src["tiles"][0]
    # The bbox placeholder is preserved verbatim; other values are encoded.
    assert "BBOX={bbox-epsg-3857}" in tile
    assert "SERVICE=WMS" in tile
    assert "REQUEST=GetMap" in tile
    assert "LAYERS=layer%3Aa%2Clayer%3Ab" in tile
    assert "SRS=EPSG%3A3857" in tile
    assert "WIDTH=256" in tile


def test_wms_layer_bounds_are_optional():
    # A service layer carries no geometry, so without bounds the app has
    # nothing to zoom to; omitting them must leave the source as it was.
    layer = project.wms_layer("x", "https://e/wms", "a", bounds=[8.14, 38.85, 9.83, 41.31])
    assert layer["source"]["bounds"] == [8.14, 38.85, 9.83, 41.31]
    assert "bounds" not in project.wms_layer("x", "https://e/wms", "a")["source"]


def test_wmts_layer_bounds_are_optional():
    layer = project.wmts_layer("x", "https://e/{z}/{y}/{x}.png", bounds=[-10, 35, 5, 45])
    assert layer["source"]["bounds"] == [-10, 35, 5, 45]
    assert "bounds" not in project.wmts_layer("x", "https://e/{z}/{y}/{x}.png")["source"]


@pytest.mark.parametrize("bad", [[], [1, 2], [1, 2, 3, 4, 5]])
def test_ogc_layer_bounds_must_have_four_values(bad):
    # A short list would reach the app as an extent it cannot use, and an empty
    # one would be dropped without a word, so both are refused here.
    with pytest.raises(ValueError, match="exactly 4 elements"):
        project.wms_layer("x", "https://e/wms", "a", bounds=bad)
    with pytest.raises(ValueError, match="exactly 4 elements"):
        project.wmts_layer("x", "https://e/{z}/{y}/{x}.png", bounds=bad)


@pytest.mark.parametrize(
    ("builder", "args"),
    [
        (project.wms_layer, ("x", "https://e/wms", "a")),
        (project.wmts_layer, ("x", "https://e/{z}/{y}/{x}.png")),
    ],
)
def test_ogc_layer_bounds_reject_non_numbers(builder, args):
    # Four values of the wrong kind must fail like the wrong count does, not
    # with a bare "could not convert string to float" from the comprehension.
    with pytest.raises(ValueError, match="four numbers"):
        builder(*args, bounds=[8, 38, 9, "x"])
    # float() takes "nan" and "inf" without a word, and either would reach the
    # app as an extent it cannot fit to. Map.fit_bounds refuses them too.
    for bad in ([float("nan"), 38, 9, 41], [8, 38, float("inf"), 41]):
        with pytest.raises(ValueError, match="finite numbers"):
            builder(*args, bounds=bad)
    # An int too large for a float raises OverflowError, not ValueError.
    with pytest.raises(ValueError, match="four numbers"):
        builder(*args, bounds=[8, 38, 9, 10**1000])
    # An iterable without len() must not escape as a bare TypeError: the MCP
    # tool wrapper only restates ValueError, so anything else reaches the agent
    # stripped of its message.
    assert builder(*args, bounds=iter([8, 38, 9, 41]))["source"]["bounds"] == [8.0, 38.0, 9.0, 41.0]
    with pytest.raises(ValueError, match="exactly 4 elements"):
        builder(*args, bounds=iter([8, 38, 9]))


@pytest.mark.parametrize(
    ("builder", "args"),
    [
        (project.wms_layer, ("x", "https://e/wms", "a")),
        (project.wmts_layer, ("x", "https://e/{z}/{y}/{x}.png")),
    ],
)
def test_ogc_layer_bounds_check_latitudes_but_not_longitudes(builder, args):
    # A south > north box is the axis-order mixup the docstrings warn about,
    # and latitudes have no wraparound to excuse it.
    with pytest.raises(ValueError, match="latitudes inverted"):
        builder(*args, bounds=[8, 41, 9, 38])
    with pytest.raises(ValueError, match=r"within \+/-90"):
        builder(*args, bounds=[8, -95, 9, 41])
    # Longitudes are another matter: RFC 7946 section 5.2 writes a box crossing
    # the antimeridian as west > east, and authoring.fit_bounds frames one.
    fiji = builder(*args, bounds=[170, -20, -170, -10])
    assert fiji["source"]["bounds"] == [170.0, -20.0, -170.0, -10.0]


@pytest.mark.parametrize(
    ("builder", "args"),
    [
        (project.wms_layer, ("x", "https://e/wms", "a")),
        (project.wmts_layer, ("x", "https://e/{z}/{y}/{x}.png")),
    ],
)
def test_ogc_layer_bounds_are_coerced_to_floats(builder, args):
    # Ints compare equal to floats, so assert the stored types: what reaches
    # the project file has to be JSON numbers the app reads as coordinates.
    stored = builder(*args, bounds=[8, 38, 9, 41])["source"]["bounds"]
    assert stored == [8.0, 38.0, 9.0, 41.0]
    assert all(isinstance(v, float) for v in stored)


def test_wms_layer_version_1_3_0_uses_crs():
    # A 1.3.0-only server (e.g. the IGN Géoplateforme raster endpoint) rejects
    # a 1.1.1 GetMap, so the version must be honored and SRS renamed to CRS.
    layer = project.wms_layer("x", "https://e/wms", "a", version="1.3.0")
    tile = layer["source"]["tiles"][0]
    assert "VERSION=1.3.0" in tile
    assert "CRS=EPSG%3A3857" in tile
    assert "SRS=" not in tile
    assert "BBOX={bbox-epsg-3857}" in tile
    assert layer["source"]["version"] == "1.3.0"


def test_wms_layer_version_defaults_to_1_1_1():
    layer = project.wms_layer("x", "https://e/wms", "a")
    tile = layer["source"]["tiles"][0]
    assert "VERSION=1.1.1" in tile
    assert "SRS=EPSG%3A3857" in tile
    assert "CRS=" not in tile
    assert layer["source"]["version"] == "1.1.1"
    # An unrecognized version falls back rather than emitting a bad request.
    assert (
        project.wms_layer("x", "https://e/wms", "a", version="2.0")["source"]["version"] == "1.1.1"
    )
    # A None from an untyped caller must not raise.
    assert (
        project.wms_layer("x", "https://e/wms", "a", version=None)["source"]["version"] == "1.1.1"
    )


def test_wms_layer_crs_for_a_server_without_web_mercator():
    # The Agenzia delle Entrate cadastral WMS lists only EPSG:6706, EPSG:4258
    # and UTM zones. The template names the geographic CRS and keeps the Web
    # Mercator placeholder, which the desktop tile protocol converts per tile.
    layer = project.wms_layer("x", "https://e/wms", "a", crs="epsg:6706")
    tile = layer["source"]["tiles"][0]
    assert "SRS=EPSG%3A6706" in tile
    assert "EPSG%3A3857" not in tile
    assert "BBOX={bbox-epsg-3857}" in tile
    tile = project.wms_layer("x", "https://e/wms", "a", version="1.3.0", crs="CRS:84")["source"][
        "tiles"
    ][0]
    assert "CRS=CRS%3A84" in tile
    # None keeps Web Mercator.
    assert (
        "SRS=EPSG%3A3857"
        in project.wms_layer("x", "https://e/wms", "a", crs=None)["source"]["tiles"][0]
    )


def test_wms_layer_replaces_getmap_keys_already_in_the_endpoint():
    # A capabilities OnlineResource often carries the whole GetMap query.
    tile = project.wms_layer(
        "x",
        "https://e/wms?map=/srv/a.map&service=WMS&version=1.1.1&request=GetMap&bbox=1,2,3,4",
        "a",
        version="1.3.0",
        crs="EPSG:4326",
    )["source"]["tiles"][0]
    lowered = tile.lower()
    for key in ("service=", "request=", "version=", "bbox="):
        assert lowered.count(key) == 1, key
    assert "VERSION=1.3.0" in tile and "CRS=EPSG%3A4326" in tile
    assert tile.startswith("https://e/wms?map=/srv/a.map&SERVICE=WMS")


def test_wms_layer_replaces_a_percent_encoded_getmap_key():
    tile = project.wms_layer("x", "https://e/wms?%73RS=EPSG:3857&map=a", "a", crs="EPSG:6706")[
        "source"
    ]["tiles"][0]
    assert "%73RS" not in tile and tile.count("SRS=") == 1


def test_wms_layer_replaces_a_crs_already_in_the_endpoint():
    for key in ("SRS", "crs"):
        tile = project.wms_layer(
            "x", f"https://e/wms?map=/srv/a.map&{key}=EPSG:3857", "a", crs="EPSG:6706"
        )["source"]["tiles"][0]
        assert tile.startswith("https://e/wms?map=/srv/a.map&SERVICE=WMS")
        assert tile.count("SRS=") == 1 and "SRS=EPSG%3A6706" in tile
        assert "EPSG:3857" not in tile and "crs=" not in tile


def test_wms_layer_rejects_crs84_outside_wms_1_3_0():
    with pytest.raises(ValueError, match="needs version='1.3.0'"):
        project.wms_layer("x", "https://e/wms", "a", crs="CRS:84")
    assert project.wms_layer("x", "https://e/wms", "a", version="1.3.0", crs="crs:84")


def test_wms_layer_accepts_a_projected_epsg_crs():
    # The desktop app warps a projected CRS (UTM, a national grid) into Web
    # Mercator, so any EPSG code is written into the template as given.
    for crs, version, key in (("epsg:25833", "1.1.1", "SRS"), ("EPSG:6707", "1.3.0", "CRS")):
        tile = project.wms_layer("x", "https://e/wms", "a", version=version, crs=crs)["source"][
            "tiles"
        ][0]
        assert f"{key}={crs.upper().replace(':', '%3A')}" in tile
        assert "BBOX={bbox-epsg-3857}" in tile


def test_wms_layer_rejects_a_crs_that_is_not_an_epsg_code():
    for crs in ("UTM32", "EPSG:abc", "EPSG:12", "ESRI:102091"):
        with pytest.raises(ValueError, match="crs must be one of"):
            project.wms_layer("x", "https://e/wms", "a", crs=crs)


def test_wms_layer_transparent_false():
    layer = project.wms_layer("x", "https://e/wms", "a", transparent=False, tile_size=512)
    tile = layer["source"]["tiles"][0]
    assert "TRANSPARENT=FALSE" in tile
    assert "WIDTH=512" in tile
    assert layer["source"]["tileSize"] == 512


def test_append_query_keeps_fragment_after_query():
    # A "#fragment" must stay at the end so the query is not pushed past it.
    layer = project.wms_layer("x", "https://e/ows#v2", "a")
    tile = layer["source"]["tiles"][0]
    assert tile.startswith("https://e/ows?SERVICE=WMS")
    assert tile.endswith("#v2")
    assert tile.index("SERVICE=WMS") < tile.index("#v2")


def test_vector_tiles_layer_warns_on_both_source_layer_args():
    with pytest.warns(UserWarning, match="source_layer is ignored"):
        project.vector_tiles_layer("VT", "https://e/t.json", source_layers=["a"], source_layer="b")


def test_wmts_layer_shape():
    layer = project.wmts_layer("W", "https://t/{z}/{y}/{x}.png")
    assert layer["type"] == "wmts"
    assert layer["source"]["tiles"] == ["https://t/{z}/{y}/{x}.png"]
    assert layer["source"]["type"] == "raster"
    assert layer["metadata"]["service"] == "wmts"


def test_wfs_getfeature_url_v2():
    url = project.wfs_getfeature_url(
        "https://e/wfs", "topp:states", version="2.0.0", max_features=10
    )
    assert "typeNames=topp%3Astates" in url
    assert "count=10" in url
    assert "service=WFS" in url
    assert "outputFormat=application%2Fjson" in url


def test_wfs_getfeature_url_v1_uses_legacy_params():
    url = project.wfs_getfeature_url(
        "https://e/wfs?token=1", "ns:type", version="1.1.0", max_features=5
    )
    assert "typeName=ns%3Atype" in url
    assert "maxFeatures=5" in url
    # An existing query string is respected with an "&" separator.
    assert "wfs?token=1&" in url


def test_vector_layer_geojson_mode():
    layer = project.vector_layer("V", "https://e/data.parquet", data_format="parquet")
    assert layer["type"] == "geojson"
    assert layer["source"] == {"type": "geojson", "url": "https://e/data.parquet"}
    md = layer["metadata"]
    assert md["sourceKind"] == "maplibre-gl-vector"
    assert md["externalNativeLayer"] is True
    assert md["controlOwnsPaint"] is True
    assert md["vectorSource"] == "url"
    assert md["vectorState"] == {"renderMode": "geojson", "format": "parquet"}
    assert layer["sourcePath"] == "https://e/data.parquet"


def test_vector_layer_tiles_mode():
    layer = project.vector_layer("V", "https://e/data.fgb", render_mode="tiles")
    assert layer["type"] == "vector-tiles"
    assert layer["source"]["type"] == "vector"
    assert layer["metadata"]["vectorState"]["renderMode"] == "tiles"


def test_vector_layer_invalid_render_mode():
    with pytest.raises(ValueError, match="render_mode must be"):
        project.vector_layer("V", "https://e/x", render_mode="bogus")


def test_vector_tiles_layer_shape():
    layer = project.vector_tiles_layer("VT", "https://e/tiles.json", source_layers=["a", "b"])
    assert layer["type"] == "vector-tiles"
    assert layer["source"] == {
        "type": "vector",
        "url": "https://e/tiles.json",
        "sourceLayers": ["a", "b"],
    }


def test_pmtiles_layer_vector_shape():
    layer = project.pmtiles_layer("P", "https://e/tiles.pmtiles", source_layers=["roads"])
    assert layer["type"] == "pmtiles"
    assert layer["source"]["type"] == "vector"
    assert layer["source"]["tileType"] == "vector"
    assert layer["source"]["sourceId"] == layer["id"]
    md = layer["metadata"]
    assert md["sourceKind"] == "pmtiles-url"
    assert md["externalNativeLayer"] is True
    assert md["sourceLayers"] == ["roads"]
    # nativeLayerIds must be non-empty or isExternalNativeLayer() skips render.
    assert md["nativeLayerIds"] == [layer["id"]]


def test_pmtiles_layer_raster_shape():
    layer = project.pmtiles_layer("P", "https://e/r.pmtiles", tile_type="raster")
    assert layer["source"]["type"] == "raster"
    assert layer["metadata"]["tileType"] == "raster"
    # Raster placeholder matches ensurePMTilesExternalLayer's computed fallback.
    assert layer["metadata"]["nativeLayerIds"] == [f"{layer['id']}-raster"]


def test_pmtiles_layer_invalid_tile_type():
    with pytest.raises(ValueError, match="tile_type must be"):
        project.pmtiles_layer("P", "https://e/x.pmtiles", tile_type="bogus")


def test_three_d_tiles_layer_shape():
    layer = project.three_d_tiles_layer(
        "T", "https://e/tileset.json", altitude_offset=12, request_headers={"k": "v"}
    )
    assert layer["type"] == "3d-tiles"
    assert layer["source"]["url"] == "https://e/tileset.json"
    assert layer["source"]["altitudeOffset"] == 12
    assert layer["source"]["requestHeaders"] == {"k": "v"}
    md = layer["metadata"]
    assert md["sourceKind"] == "3d-tiles-url"
    assert md["externalNativeLayer"] is True
    assert md["customLayerType"] == "3d-tiles"
    assert md["nativeLayerIds"] == [layer["id"]]


def test_three_d_tiles_layer_omits_empty_headers():
    layer = project.three_d_tiles_layer("T", "https://e/tileset.json")
    assert "requestHeaders" not in layer["source"]


def test_video_layer_shape():
    corners = [[-122, 38], [-121, 38], [-121, 37], [-122, 37]]
    layer = project.video_layer("Vid", ["https://e/a.mp4", "https://e/a.webm"], corners)
    assert layer["type"] == "video"
    assert layer["source"]["type"] == "video"
    assert layer["source"]["urls"] == ["https://e/a.mp4", "https://e/a.webm"]
    assert layer["source"]["coordinates"] == corners
    assert layer["sourcePath"] == "https://e/a.mp4"
    assert layer["metadata"]["sourceKind"] == "video-url"
    # bounds is [west, south, east, north] of the four corners.
    assert layer["metadata"]["bounds"] == [-122, 37, -121, 38]


def test_video_layer_requires_url():
    with pytest.raises(ValueError, match="non-empty URL"):
        project.video_layer("Vid", [], [[0, 0], [1, 0], [1, 1], [0, 1]])


def test_video_layer_requires_four_corners():
    with pytest.raises(ValueError, match=r"four \[lng, lat\] corners"):
        project.video_layer("Vid", ["https://e/a.mp4"], [[0, 0], [1, 1]])


def test_video_layer_rejects_mapping_corners():
    with pytest.raises(ValueError, match=r"four \[lng, lat\] corners"):
        project.video_layer("Vid", ["https://e/a.mp4"], [{"lng": 0, "lat": 0}] * 4)


def test_video_layer_rejects_non_https():
    with pytest.raises(ValueError, match="https://"):
        project.video_layer("Vid", ["http://e/a.mp4"], [[0, 0], [1, 0], [1, 1], [0, 1]])


def test_video_layer_rejects_non_string_url():
    with pytest.raises(ValueError, match="non-empty string"):
        project.video_layer("Vid", ["https://e/a.mp4", None], [[0, 0], [1, 0], [1, 1], [0, 1]])


@pytest.mark.parametrize(
    "coordinates",
    [
        [[-10, float("nan")], [10, 10], [10, 0], [-10, 0]],
        [[-10, 91], [10, 91], [10, 80], [-10, 80]],
        [[-400, 10], [-300, 10], [-300, 0], [-400, 0]],
        [[137.5, 10], [262.5, 10], [262.5, 0], [137.5, 0]],
    ],
)
def test_video_layer_rejects_corners_the_renderer_cannot_draw(coordinates):
    with pytest.raises(ValueError, match="coordinates"):
        project.video_layer("Vid", ["https://e/a.mp4"], coordinates)


def test_video_layer_accepts_renderer_valid_antimeridian_corners():
    corners = [[160, 10], [200, 10], [200, 0], [160, 0]]
    layer = project.video_layer("Vid", ["https://e/a.mp4"], corners)
    assert layer["source"]["coordinates"] == corners


def test_video_layer_accepts_numpy_corners():
    np = pytest.importorskip("numpy")
    corners = np.array([[-10, 10], [10, 10], [10, 0], [-10, 0]], dtype=float)
    layer = project.video_layer("Vid", ["https://e/a.mp4"], corners)
    assert layer["metadata"]["bounds"] == [-10, 0, 10, 10]


def test_video_layer_rejects_non_sequence_corners():
    with pytest.raises(ValueError, match="coordinates"):
        project.video_layer("Vid", ["https://e/a.mp4"], [1, 2, 3, 4])


def test_load_featurecollection_passthrough():
    assert project.load_featurecollection(POINT_FC) is POINT_FC


def test_load_featurecollection_wraps_feature():
    feature = POINT_FC["features"][0]
    fc = project.load_featurecollection(feature)
    assert fc["type"] == "FeatureCollection"
    assert fc["features"] == [feature]


def test_load_featurecollection_wraps_geometry():
    fc = project.load_featurecollection({"type": "Point", "coordinates": [1, 2]})
    assert fc["features"][0]["geometry"]["coordinates"] == [1, 2]


def test_load_featurecollection_from_json_string():
    fc = project.load_featurecollection(json.dumps(POINT_FC))
    assert fc["features"][0]["properties"]["name"] == "A"


def test_load_featurecollection_from_file(tmp_path):
    path = tmp_path / "pts.geojson"
    path.write_text(json.dumps(POINT_FC), encoding="utf-8")
    fc = project.load_featurecollection(str(path))
    assert fc == POINT_FC


def test_load_featurecollection_geo_interface():
    class Fake:
        __geo_interface__ = POINT_FC

    assert project.load_featurecollection(Fake()) == POINT_FC


def test_load_featurecollection_invalid():
    with pytest.raises(ValueError):
        project.load_featurecollection(42)


# -- popups, tooltips, and marker symbology ------------------------------------


def test_popup_field_builds_format_block():
    config = project.popup_field(
        "pop", label="Population", kind="number", decimals=1, thousands=True, suffix=" people"
    )
    assert config == {
        "field": "pop",
        "label": "Population",
        "kind": "number",
        "format": {"decimals": 1, "thousands": True, "suffix": " people"},
    }


def test_popup_field_omits_the_default_kind_and_empty_format():
    assert project.popup_field("name") == {"field": "name"}


def _popup_boolean_option(option, value):
    if option == "field_hover":
        return project.popup_field("name", hover=value), "hover"
    if option == "thousands":
        config = project.popup_field("population", thousands=value)
        return config.get("format", {}), "thousands"
    if option == "click":
        return project.popup_config(click=value), "click"
    if option == "config_hover":
        return project.popup_config(hover=value), "hover"
    return project.popup_config(show_feature_id=value), "showFeatureId"


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (False, False),
        (True, True),
        (0, False),
        (1, True),
        (2, True),
        (0.0, False),
        (Decimal("0"), False),
        (Decimal("1.5"), True),
        (Fraction(0), False),
        (Fraction(1, 2), True),
        pytest.param(10**400, True, id="large-int"),
        pytest.param(Fraction(10**400), True, id="large-fraction"),
        ("true", True),
        ("1", True),
        ("yes", True),
        ("on", True),
        ("false", False),
        ("0", False),
        ("no", False),
        ("off", False),
        (" TrUe ", True),
        (" FaLsE ", False),
        (None, None),
    ],
)
@pytest.mark.parametrize(
    "option", ["field_hover", "thousands", "click", "config_hover", "show_feature_id"]
)
def test_popup_boolean_options_parse_supported_values(option, value, expected):
    config, key = _popup_boolean_option(option, value)
    if expected is None:
        assert key not in config
    else:
        assert config[key] is expected


def test_popup_boolean_options_parse_numpy_scalars():
    np = pytest.importorskip("numpy")

    assert project.popup_config(click=np.True_, hover=np.False_) == {
        "click": True,
        "hover": False,
    }
    assert project.popup_config(click=np.int32(0), hover=np.int32(1)) == {
        "click": False,
        "hover": True,
    }
    config = project.popup_config(hover=np.longdouble(1.5))
    assert config == {"hover": True}
    assert config["hover"] is True
    assert project.popup_config(
        click=np.longdouble(0),
        hover=np.finfo(np.longdouble).max,
        show_feature_id=np.str_("false"),
    ) == {"click": False, "hover": True, "showFeatureId": False}
    assert project.popup_config(click=np.str_("yes")) == {"click": True}


def test_popup_boolean_handles_partially_initialized_numpy_module(monkeypatch):
    monkeypatch.setitem(sys.modules, "numpy", types.SimpleNamespace())

    assert project.popup_config(click=False, hover=1, show_feature_id="yes") == {
        "click": False,
        "hover": True,
        "showFeatureId": True,
    }
    with pytest.raises(ValueError, match="click must be true or false"):
        project.popup_config(click="maybe")


def test_popup_boolean_options_reject_numpy_arrays():
    np = pytest.importorskip("numpy")

    for value in (np.array(1), np.array([1]), np.array([0, 1])):
        with pytest.raises(ValueError) as exc_info:
            project.popup_config(click=value)
        assert str(exc_info.value) == f"click must be true or false, got {value!r}"


@pytest.mark.parametrize(
    "value",
    [pytest.param("datetime", id="datetime64"), pytest.param("timedelta", id="timedelta64")],
)
def test_popup_boolean_options_reject_numpy_temporal_scalars(value):
    np = pytest.importorskip("numpy")
    scalar = np.datetime64("2024-01-01", "ns") if value == "datetime" else np.timedelta64(1, "ns")

    with pytest.raises(ValueError) as exc_info:
        project.popup_config(click=scalar)
    assert str(exc_info.value) == f"click must be true or false, got {scalar!r}"


@pytest.mark.parametrize("error_type", [TypeError, ValueError])
def test_popup_boolean_rejects_numpy_scalar_when_item_fails(error_type):
    np = pytest.importorskip("numpy")

    class BrokenNumpyScalar(np.float64):
        def item(self):
            raise error_type

    value = BrokenNumpyScalar()
    with pytest.raises(ValueError) as exc_info:
        project._popup_boolean("click", value)
    assert str(exc_info.value) == f"click must be true or false, got {value!r}"


def test_popup_boolean_options_reject_numpy_nan():
    np = pytest.importorskip("numpy")

    for value in (np.float64("nan"), np.longdouble("nan"), np.longdouble("inf")):
        with pytest.raises(ValueError, match="click must be true or false"):
            project.popup_config(click=value)


def test_popup_boolean_options_reject_empty_string_instead_of_matching_cli():
    with pytest.raises(ValueError) as exc_info:
        project.popup_config(click="")
    assert str(exc_info.value) == "click must be true or false, got ''"


@pytest.mark.parametrize(
    "value",
    [
        float("nan"),
        float("inf"),
        Decimal("NaN"),
        Decimal("Infinity"),
        b"true",
        "maybe",
        [],
        {},
    ],
)
@pytest.mark.parametrize(
    ("option", "name"),
    [
        ("field_hover", "hover"),
        ("thousands", "thousands"),
        ("click", "click"),
        ("config_hover", "hover"),
        ("show_feature_id", "show_feature_id"),
    ],
)
def test_popup_boolean_options_reject_unsupported_values(option, name, value):
    with pytest.raises(ValueError) as exc_info:
        _popup_boolean_option(option, value)
    assert str(exc_info.value) == f"{name} must be true or false, got {value!r}"


def test_normalize_popup_parses_boolean_values_in_mappings():
    config = project.normalize_popup(
        {
            "click": " yes ",
            "hover": 2,
            "showFeatureId": " OfF ",
            "fields": [
                {
                    "field": "population",
                    "hover": " 1 ",
                    "format": {"thousands": 0.0},
                }
            ],
        }
    )
    assert config == {
        "click": True,
        "hover": True,
        "showFeatureId": False,
        "fields": [{"field": "population", "hover": True, "format": {"thousands": False}}],
    }


def test_popup_field_rejects_an_unknown_kind():
    with pytest.raises(ValueError, match="kind must be one of"):
        project.popup_field("name", kind="markdown")


def test_popup_field_rejects_an_unknown_date_format():
    with pytest.raises(ValueError, match="date_format must be one of"):
        project.popup_field("when", kind="date", date_format="rfc2822")


def test_popup_field_ranks_a_number_field():
    config = project.popup_field("pop", kind="number", thousands=True, rank="highest")
    assert config == {
        "field": "pop",
        "kind": "number",
        "rank": "highest",
        "format": {"thousands": True},
    }
    assert project.popup_field("pop", kind="number", rank="lowest")["rank"] == "lowest"


def test_popup_rank_orders_match_the_app():
    # Mirrors `PopupRankOrder` in packages/core/src/types/layer.ts.
    assert project.POPUP_RANK_ORDERS == {"highest", "lowest"}


def test_popup_field_rejects_an_unknown_rank_order():
    with pytest.raises(ValueError, match="rank must be one of"):
        project.popup_field("pop", kind="number", rank="top")


@pytest.mark.parametrize("rank", [{}, [], 1])
def test_popup_rank_that_is_not_text_raises_value_error(rank):
    # An unhashable or non-text order from JSON must surface as the documented
    # ValueError, which the MCP adapter reports, not as a TypeError.
    with pytest.raises(ValueError, match="rank must be one of"):
        project.normalize_popup([{"field": "pop", "kind": "number", "rank": rank}])


@pytest.mark.parametrize("kind", ["auto", "text", "date", "link", "image"])
def test_popup_field_rejects_a_rank_on_a_field_that_is_not_a_number(kind):
    # The app ranks number fields only, so the setting would be saved and then
    # show nothing.
    with pytest.raises(ValueError, match='rank needs kind="number"'):
        project.popup_field("pop", kind=kind, rank="highest")


def test_normalize_popup_accepts_a_rank_in_a_field_mapping():
    config = project.normalize_popup(["name", {"field": "pop", "kind": "number", "rank": "lowest"}])
    assert config["fields"] == [
        {"field": "name"},
        {"field": "pop", "kind": "number", "rank": "lowest"},
    ]


def test_normalize_popup_rejects_a_rank_on_a_field_with_no_kind():
    with pytest.raises(ValueError, match='rank needs kind="number"'):
        project.normalize_popup([{"field": "pop", "rank": "highest"}])


def test_popup_field_format_block_rejects_a_rank():
    # Like `hover`, the rank is a setting of the field, not of its format.
    with pytest.raises(ValueError, match="unknown popup field format key 'rank'"):
        project.normalize_popup([{"field": "pop", "kind": "number", "format": {"rank": "highest"}}])


def test_popup_field_rejects_decimals_out_of_intl_range():
    # Intl.NumberFormat throws past 20, taking the whole popup render with it.
    with pytest.raises(ValueError, match="decimals must be between 0 and 20"):
        project.popup_field("pop", kind="number", decimals=25)


def test_popup_field_rejects_a_blank_name():
    with pytest.raises(ValueError, match="non-empty string"):
        project.popup_field("   ")


def test_normalize_popup_returns_none_when_nothing_is_configured():
    assert project.normalize_popup() is None


def test_normalize_popup_accepts_a_single_field_name():
    assert project.normalize_popup("name") == {"fields": [{"field": "name"}]}


def test_normalize_popup_false_suppresses_the_click_popup():
    assert project.normalize_popup(False) == {"click": False}


def test_normalize_popup_accepts_names_and_mappings_together():
    config = project.normalize_popup(["name", {"field": "photo", "kind": "image"}])
    assert config["fields"] == [{"field": "name"}, {"field": "photo", "kind": "image"}]


def test_normalize_popup_accepts_camel_and_snake_config_keys():
    snake = project.normalize_popup({"title_field": "name", "show_feature_id": False})
    camel = project.normalize_popup({"titleField": "name", "showFeatureId": False})
    assert snake == camel == {"titleField": "name", "showFeatureId": False}


def test_popup_config_records_the_size_settings():
    config = project.popup_config("name", max_width=480, image_height=320)
    assert config["maxWidth"] == 480
    assert config["imageHeight"] == 320


def test_normalize_popup_accepts_the_sizes_inside_a_mapping():
    snake = project.normalize_popup({"max_width": 480, "image_height": 320})
    camel = project.normalize_popup({"maxWidth": 480, "imageHeight": 320})
    assert snake == camel == {"maxWidth": 480, "imageHeight": 320}


def test_normalize_popup_size_shorthands_configure_a_popup_on_their_own():
    # `popup_max_width=480` with no `popup=` still has to widen the default
    # popup -- that is the whole point of the shorthand.
    assert project.normalize_popup(max_width=480) == {"maxWidth": 480}
    assert project.normalize_popup(image_height=320) == {"imageHeight": 320}


def test_normalize_popup_size_shorthand_wins_over_the_mapping_key():
    config = project.normalize_popup({"max_width": 300}, max_width=480)
    assert config["maxWidth"] == 480


def test_normalize_popup_size_shorthand_skips_the_mapping_value_entirely():
    # The mapping value is never validated when the shorthand overrides it, the
    # way an inline `tooltip` key is dropped when `tooltip=` was passed -- an
    # out-of-range value about to be overwritten must not raise.
    config = project.normalize_popup(
        {"max_width": 5000, "image_height": 1}, max_width=480, image_height=320
    )
    assert config == {"maxWidth": 480, "imageHeight": 320}


@pytest.mark.parametrize(
    ("kwargs", "message"),
    [
        ({"max_width": 100}, "max_width must be between 288 and 1200 pixels"),
        ({"max_width": 5000}, "max_width must be between 288 and 1200 pixels"),
        ({"image_height": 10}, "image_height must be between 40 and 1200 pixels"),
        ({"max_width": 480.5}, "max_width must be a whole number of pixels"),
        ({"image_height": "big"}, "image_height must be a whole number of pixels"),
        # int(float("inf")) raises OverflowError, which must still surface as
        # the ValueError this API documents.
        ({"max_width": float("inf")}, "max_width must be a whole number of pixels"),
        ({"image_height": float("-inf")}, "image_height must be a whole number of pixels"),
        ({"image_height": float("nan")}, "image_height must be a whole number of pixels"),
    ],
)
def test_popup_config_rejects_a_size_the_app_would_not_render(kwargs, message):
    # The app clamps instead of failing, so an accepted out-of-range size would
    # read one way in the notebook and draw another on the map.
    with pytest.raises(ValueError, match=message):
        project.popup_config(**kwargs)


def test_popup_field_rejects_an_infinite_decimals():
    with pytest.raises(ValueError, match="decimals must be a whole number"):
        project.popup_field("pop", kind="number", decimals=float("inf"))


def test_normalize_popup_rejects_an_unknown_config_key():
    with pytest.raises(ValueError, match="unknown popup key 'titel'"):
        project.normalize_popup({"titel": "name"})


def test_normalize_popup_rejects_an_unknown_field_key():
    with pytest.raises(ValueError, match="unknown popup field key 'kinde'"):
        project.normalize_popup([{"field": "name", "kinde": "text"}])


def test_normalize_popup_accepts_a_nested_format_block():
    config = project.normalize_popup(
        [{"field": "pop", "kind": "number", "format": {"decimals": 0, "thousands": True}}]
    )
    assert config["fields"][0]["format"] == {"decimals": 0, "thousands": True}


def test_tooltip_flags_the_named_field_and_turns_hover_on():
    config = project.normalize_popup(["name", "pop"], tooltip="name")
    assert config["hover"] is True
    assert config["fields"] == [{"field": "name", "hover": True}, {"field": "pop"}]


def test_tooltip_adds_a_field_the_popup_did_not_list():
    # The hover subset is drawn from `fields`, so a tooltip-only property still
    # has to appear there or the tip would come up empty.
    config = project.normalize_popup(["name"], tooltip=["elev"])
    assert config["fields"][-1] == {"field": "elev", "hover": True}


def test_tooltip_true_flags_every_configured_field():
    config = project.normalize_popup(["name", "pop"], tooltip=True)
    assert [entry["hover"] for entry in config["fields"]] == [True, True]


def test_tooltip_true_without_anything_to_show_is_rejected():
    # createHoverTooltipElement returns null for this, so the tooltip would
    # silently never appear.
    with pytest.raises(ValueError, match="nothing would render in it"):
        project.normalize_popup(tooltip=True)


def test_hover_true_without_anything_to_show_is_rejected_too():
    # The same dead tooltip, reached through the lower-level `hover` argument
    # rather than the tooltip shorthand.
    with pytest.raises(ValueError, match="nothing would render in it"):
        project.normalize_popup({"hover": True})


def test_hover_true_is_fine_once_a_field_carries_it():
    config = project.normalize_popup({"hover": True, "fields": ["name"]}, tooltip="name")
    assert config["hover"] is True


def test_empty_tooltip_sequence_turns_the_tooltip_off():
    # `tooltip=[]` selects no fields, which is what `tooltip=False` means; the
    # MCP tool maps its empty list the same way.
    config = project.normalize_popup(["a"], tooltip=[])
    assert config["hover"] is False
    assert config["fields"] == [{"field": "a"}]


def test_tooltip_true_is_allowed_when_a_title_carries_the_tip():
    config = project.normalize_popup({"title": "name"}, tooltip=True)
    assert config == {"titleField": "name", "hover": True}


def test_tooltip_false_turns_hover_off():
    assert project.normalize_popup("name", tooltip=False)["hover"] is False


def test_popup_can_be_spelled_inside_the_config_mapping():
    assert project.normalize_popup({"fields": ["name"], "tooltip": "name"}) == {
        "fields": [{"field": "name", "hover": True}],
        "hover": True,
    }


def test_layer_builders_put_the_popup_beside_the_style_not_in_it():
    layer = project.geojson_layer("Sites", POINT_FC, popup=["name"], tooltip="name")
    assert layer["popup"] == {"fields": [{"field": "name", "hover": True}], "hover": True}
    assert "popup" not in layer["style"]
    assert "tooltip" not in layer["style"]


def test_layer_builders_omit_the_popup_key_when_none_is_asked_for():
    assert "popup" not in project.geojson_layer("Sites", POINT_FC)


def test_normalize_hex_color_expands_shorthand_and_rejects_names():
    assert project.normalize_hex_color("f00") == "#ff0000"
    assert project.normalize_hex_color("#F00") == "#ff0000"
    assert project.normalize_hex_color("red") is None


def test_marker_style_keeps_circle_rendering_by_default():
    style = project.marker_style(color="#e11d48", radius=8, opacity=0.5)
    assert style["circleRadius"] == 8
    assert "markerEnabled" not in style


def test_marker_style_switches_to_a_sprite_for_a_shape():
    style = project.marker_style(shape="pin", color="#e11d48", size=32)
    assert style["markerEnabled"] is True
    assert style["markerShape"] == "pin"
    assert style["markerColor"] == "#e11d48"
    assert style["markerSize"] == 32


def test_marker_style_size_alone_enables_the_sprite():
    assert project.marker_style(size=24)["markerEnabled"] is True


def test_marker_style_icon_implies_a_custom_shape():
    style = project.marker_style(icon="<svg/>")
    assert style["markerShape"] == "custom"
    assert style["markerSvg"] == "<svg/>"


def test_marker_style_custom_shape_needs_an_icon():
    with pytest.raises(ValueError, match='shape="custom" needs icon='):
        project.marker_style(shape="custom")


def test_marker_style_rejects_an_icon_alongside_another_shape():
    # markerSvg is only read for markerShape "custom", so honoring the icon
    # would quietly throw away the shape the caller asked for.
    with pytest.raises(ValueError, match='icon= implies shape="custom"'):
        project.marker_style(shape="pin", icon="<svg/>")


def test_marker_style_allows_icon_with_an_explicit_custom_shape():
    assert project.marker_style(shape="custom", icon="<svg/>")["markerShape"] == "custom"


def test_marker_style_rejects_a_named_color_for_a_sprite():
    # The sprite baker runs markerColor through normalizeHexColor and falls
    # back to blue, so a CSS name would draw the wrong marker in silence.
    with pytest.raises(ValueError, match="marker sprites need a hex color"):
        project.marker_style(shape="pin", color="red")


def test_marker_style_allows_a_named_color_for_a_circle():
    style = project.marker_style(color="red")
    assert style["fillColor"] == "red"
    assert "markerColor" not in style


def test_marker_style_rejects_an_unknown_shape():
    with pytest.raises(ValueError, match="shape must be one of"):
        project.marker_style(shape="hexagon")


def test_marker_style_rejects_out_of_range_numbers():
    with pytest.raises(ValueError, match="opacity must be between 0 and 1"):
        project.marker_style(opacity=1.5)
    with pytest.raises(ValueError, match="radius must be a finite number"):
        project.marker_style(radius=0)
    with pytest.raises(ValueError, match="size must be a finite number"):
        project.marker_style(size=float("nan"))


def test_marker_style_rejects_circle_only_settings_on_a_sprite():
    # layer-sync removes the circle layer when a sprite is active, and the
    # sprite draws its own white halo, so these would never render.
    with pytest.raises(ValueError, match="only applies to circle markers"):
        project.marker_style(shape="pin", radius=8)
    with pytest.raises(ValueError, match="opacity, stroke_width"):
        project.marker_style(size=20, opacity=0.5, stroke_width=2)


def test_marker_style_still_takes_color_on_a_sprite():
    style = project.marker_style(shape="star", color="#22c55e", size=20)
    assert style["markerColor"] == "#22c55e"


def test_marker_style_is_empty_when_nothing_is_passed():
    assert project.marker_style() == {}


def test_normalize_popup_rejects_a_value_that_is_not_a_field_spec():
    with pytest.raises(ValueError, match="popup fields must be a property name"):
        project.normalize_popup(42)


def test_tooltip_rejects_a_value_that_is_not_a_name_or_sequence():
    with pytest.raises(ValueError, match="tooltip must be True/False"):
        project.normalize_popup(["a"], tooltip=42)


def test_tooltip_only_image_fields_is_rejected():
    # resolvePopupRows drops image rows from the hover subset, so flagging only
    # an image leaves the same empty tip as flagging nothing.
    with pytest.raises(ValueError, match="only image fields are flagged"):
        project.normalize_popup([{"field": "photo", "kind": "image"}], tooltip="photo")


def test_tooltip_accepts_an_image_alongside_a_text_field():
    config = project.normalize_popup(
        [{"field": "photo", "kind": "image"}, "name"], tooltip=["photo", "name"]
    )
    assert config["hover"] is True


def test_a_tooltip_field_also_narrows_the_click_popup():
    # Documented consequence of the app's schema: the tooltip and the click
    # popup share `fields`, and a non-empty list is what the click popup shows.
    assert project.normalize_popup(None, "name")["fields"] == [{"field": "name", "hover": True}]


def test_popup_field_format_block_rejects_a_field_level_flag():
    # `hover` is a field-level flag, not a format concern; accepting it inside
    # `format` would be a hole in the reject-what-you-do-not-recognize rule.
    with pytest.raises(ValueError, match="unknown popup field format key 'hover'"):
        project.normalize_popup([{"field": "x", "format": {"hover": True}}])


def test_popup_field_rejects_a_fractional_decimals():
    # Truncating to 2 would format to a precision nobody asked for.
    with pytest.raises(ValueError, match="decimals must be a whole number"):
        project.popup_field("pop", kind="number", decimals=2.9)


def test_popup_field_accepts_an_integral_float_for_decimals():
    assert project.popup_field("pop", kind="number", decimals=2.0)["format"]["decimals"] == 2


def _encode_node(edits: dict[int, int]) -> str:
    """Encode edits the way the app's label store does (varint + raw DEFLATE)."""
    import base64
    import zlib

    out = bytearray()
    previous = -1
    for index in sorted(edits):
        delta = index - previous - 1
        previous = index
        while delta >= 0x80:
            out.append((delta & 0x7F) | 0x80)
            delta >>= 7
        out.append(delta)
        out.append(edits[index])
    compressor = zlib.compressobj(9, zlib.DEFLATED, -15)
    return base64.b64encode(compressor.compress(bytes(out)) + compressor.flush()).decode()


def test_lidar_layer_matches_the_app_restore_shape():
    from geolibre import project as p

    layer = p.lidar_layer("Autzen", "https://example.com/autzen.copc.laz")
    assert layer["type"] == "lidar"
    assert layer["sourcePath"] == "https://example.com/autzen.copc.laz"
    assert layer["source"] == {
        "type": "lidar",
        "url": "https://example.com/autzen.copc.laz",
        "sourceId": layer["id"],
    }
    assert layer["metadata"]["sourceKind"] == "lidar-url"
    assert layer["metadata"]["externalNativeLayer"] is True
    import pytest

    with pytest.raises(ValueError):
        p.lidar_layer("bad", "/tmp/local.laz")


def test_point_cloud_annotations_decode_labels_and_boxes():
    from geolibre import project as p

    edits = {0: 6, 1: 6, 300: 2, 70000: 5}
    project = {
        "plugins": {
            "settings": {
                "geolibre-point-cloud-annotation": {
                    "version": 1,
                    "sources": [
                        {"url": "https://x/a.laz", "nodes": {"file": _encode_node(edits)}},
                        {"url": "https://x/b.copc.laz", "nodes": {"0-0-0-0": "not base64!"}},
                    ],
                    "cuboids": [
                        {
                            "url": "https://x/a.laz",
                            "boxes": [
                                {
                                    "id": 1,
                                    "classCode": 6,
                                    "center": [-123.07, 44.05, 120.0],
                                    "size": [10, 8, 5],
                                    "yaw": 0.5,
                                }
                            ],
                        }
                    ],
                }
            }
        }
    }
    result = p.point_cloud_annotations(project)
    assert result["labels"]["https://x/a.laz"]["file"] == edits
    # A corrupt node is skipped, not fatal.
    assert result["labels"]["https://x/b.copc.laz"] == {}
    assert result["boxes"][0]["class_code"] == 6
    assert result["boxes"][0]["size"] == [10, 8, 5]
    assert p.point_cloud_annotations({}) == {
        "labels": {},
        "instances": {},
        "boxes": [],
        "vectors": [],
        "classes": [],
    }


def test_apply_point_labels_to_a_whole_file_source():
    import pytest

    from geolibre import project as p

    classification = [1] * 5
    assert p.apply_point_labels(classification, {"file": {1: 6, 4: 2, 2: 1}}) == 2
    assert classification == [1, 6, 1, 1, 2]
    with pytest.raises(ValueError, match="octree node"):
        p.apply_point_labels(classification, {"0-0-0-0": {0: 2}})
    with pytest.raises(ValueError, match="past the"):
        p.apply_point_labels(classification, {"file": {9: 2}})


def test_decode_point_label_node_rejects_a_truncated_record():
    import base64
    import zlib

    import pytest

    from geolibre import project as p

    compressor = zlib.compressobj(9, zlib.DEFLATED, -15)
    truncated = base64.b64encode(compressor.compress(b"\x80") + compressor.flush()).decode()
    with pytest.raises(ValueError, match="truncated"):
        p.decode_point_label_node(truncated)


def test_decode_point_label_node_refuses_a_decompression_bomb():
    import base64
    import zlib

    import pytest

    from geolibre import project as p

    compressor = zlib.compressobj(9, zlib.DEFLATED, -15)
    bomb = base64.b64encode(compressor.compress(bytes(1024 * 1024)) + compressor.flush()).decode()
    assert len(bomb) < 4096
    with pytest.raises(ValueError, match="too large"):
        p.decode_point_label_node(bomb, limit=64 * 1024)
    # Within the limit the same bytes decode (zeros are delta 0, class 0 pairs).
    assert len(p.decode_point_label_node(bomb, limit=2 * 1024 * 1024)) == 512 * 1024


def test_point_cloud_annotations_skip_malformed_entries():
    from geolibre import project as p

    project = {
        "plugins": {
            "settings": {
                "geolibre-point-cloud-annotation": {
                    "sources": ["oops", None, {"url": 3}],
                    "cuboids": [None, {"url": "https://x/a.laz", "boxes": ["oops", None]}],
                }
            }
        }
    }
    assert p.point_cloud_annotations(project) == {
        "labels": {},
        "instances": {},
        "boxes": [],
        "vectors": [],
        "classes": [],
    }
    no_url = {
        "plugins": {
            "settings": {
                "geolibre-point-cloud-annotation": {
                    "cuboids": [{"url": None, "boxes": [{"id": 1}]}],
                }
            }
        }
    }
    assert p.point_cloud_annotations(no_url)["boxes"] == []
    assert p.point_cloud_annotations({"plugins": "bad"}) == {
        "labels": {},
        "instances": {},
        "boxes": [],
        "vectors": [],
        "classes": [],
    }


def test_apply_point_labels_changes_nothing_when_it_rejects():
    import pytest

    from geolibre import project as p

    classification = [1] * 5
    with pytest.raises(ValueError):
        p.apply_point_labels(classification, {"file": {0: 6, 9: 2}})
    assert classification == [1] * 5


def test_decode_point_label_node_rejects_an_overlong_varint():
    import base64
    import zlib

    import pytest

    from geolibre import project as p

    compressor = zlib.compressobj(9, zlib.DEFLATED, -15)
    endless = base64.b64encode(
        compressor.compress(b"\x80" * 64 + b"\x01\x02") + compressor.flush()
    ).decode()
    with pytest.raises(ValueError, match="varint too long"):
        p.decode_point_label_node(endless)


def test_point_cloud_annotations_cap_the_decoded_entry_count(monkeypatch):
    from geolibre import project as p

    monkeypatch.setattr(p.scene, "MAX_POINT_LABEL_EDITS", 3)
    node = _encode_node({0: 6, 1: 6})
    project = {
        "plugins": {
            "settings": {
                "geolibre-point-cloud-annotation": {
                    "sources": [
                        {"url": "https://x/a.laz", "nodes": {"a": node, "b": node}},
                    ]
                }
            }
        }
    }
    labels = p.point_cloud_annotations(project)["labels"]["https://x/a.laz"]
    # The second node would pass the 3-entry cap, so it is left out.
    assert list(labels) == ["a"]


def test_point_cloud_annotations_read_box_status_and_attributes():
    from geolibre import project as p

    box = {"id": 1, "classCode": 6, "center": [0, 0, 1], "size": [1, 1, 1], "yaw": 0}
    project = {
        "plugins": {
            "settings": {
                "geolibre-point-cloud-annotation": {
                    "cuboids": [
                        {
                            "url": "https://x/a.laz",
                            "boxes": [
                                {
                                    **box,
                                    "status": "reviewed",
                                    "attributes": {"make": "Ford", "n": 3},
                                },
                                {**box, "id": 2, "status": "bogus", "attributes": ["x"]},
                                {**box, "id": 3},
                            ],
                        }
                    ]
                }
            }
        }
    }
    boxes = p.point_cloud_annotations(project)["boxes"]
    # Lengths are UTF-16 code units, like the app: 40 emoji are 80 units.
    assert p._box_attributes({"\U0001f600" * 40: "\U0001f600" * 200}) == {
        "\U0001f600" * 32: "\U0001f600" * 128
    }
    # A pair that would be split is dropped whole.
    assert p._clip_utf16("a" + "\U0001f600", 2) == "a"
    # An interior unpaired surrogate is kept, as the app keeps it.
    assert p._clip_utf16("\ud800" + "a" * 64, 64) == "\ud800" + "a" * 63
    assert [(b["status"], b["attributes"]) for b in boxes] == [
        ("reviewed", {"make": "Ford"}),
        ("new", {}),
        ("new", {}),
    ]


def test_point_cloud_annotations_decode_app_instance_ids():
    from geolibre import project as p

    # Encoded by the app's label store (encodeNodeEdits with wide values) for
    # instance ids {0: 1, 5: 300, 70000: 4294967295}.
    project = {
        "plugins": {
            "settings": {
                "geolibre-point-cloud-annotation": {
                    "version": 1,
                    "sources": [{"url": "https://x/a.laz", "nodes": {"file": "Y2ADQiYA"}}],
                    "instances": [
                        {"url": "https://x/a.laz", "nodes": {"file": "Y2BkWcP0ahHLfyDgBwA="}}
                    ],
                }
            }
        }
    }
    result = p.point_cloud_annotations(project)
    assert result["labels"]["https://x/a.laz"]["file"] == {0: 6, 1: 6, 2: 2}
    assert result["instances"]["https://x/a.laz"]["file"] == {0: 1, 5: 300, 70000: 4294967295}


def test_point_cloud_annotations_read_vectors():
    from geolibre import project as p

    project = {
        "plugins": {
            "settings": {
                "geolibre-point-cloud-annotation": {
                    "vectors": [
                        {
                            "url": "https://x/a.laz",
                            "items": [
                                {
                                    "id": 1,
                                    "kind": "polyline",
                                    "classCode": 64,
                                    "points": [[0, 0, 1], [1, 1, 2]],
                                },
                                {
                                    "id": 2,
                                    "kind": "keypoint",
                                    "classCode": 15,
                                    "points": [[0, 0, 30]],
                                },
                                {
                                    "id": 3,
                                    "kind": "polygon",
                                    "classCode": 6,
                                    "points": [[0, 0, 1], [1, 0, 1]],
                                },
                                {"id": 4, "kind": "curve", "points": [[0, 0, 1], [1, 0, 1]]},
                                {"id": 5, "kind": "polyline", "points": [[0, 0], [1, 0, 1]]},
                                {
                                    "id": 6,
                                    "kind": "polyline",
                                    "points": [[0, 0, float("nan")], [1, 0, 1]],
                                },
                            ],
                        },
                        {"url": 3, "items": []},
                    ]
                }
            }
        }
    }
    vectors = p.point_cloud_annotations(project)["vectors"]
    assert [(v["id"], v["kind"], v["class_code"]) for v in vectors] == [
        (1, "polyline", 64),
        (2, "keypoint", 15),
    ]
    assert vectors[1]["points"] == [[0, 0, 30]]


def test_point_cloud_class_schema_validates_and_normalizes():
    import pytest

    from geolibre import project as p

    assert p.point_cloud_class_schema(
        [
            {"code": 70, "name": " Solar panel ", "color": "#E11D48"},
            {"code": 64, "name": "Car", "color": (0, 128, 255)},
            {"code": 64, "name": "Van", "color": "#000000"},
        ]
    ) == [
        {"code": 64, "name": "Van", "color": "#000000"},
        {"code": 70, "name": "Solar panel", "color": "#e11d48"},
    ]
    for bad in (
        {"code": 18, "name": "x", "color": "#000000"},
        {"code": 256, "name": "x", "color": "#000000"},
        {"code": True, "name": "x", "color": "#000000"},
        {"code": 64, "name": " ", "color": "#000000"},
        {"code": 64, "name": "x", "color": "red"},
        {"code": 64, "name": "x", "color": "#-00000"},
        {"code": 64, "name": "x", "color": "#1_2345"},
        {"code": 64, "name": "x", "color": (1, 2, 300)},
    ):
        with pytest.raises(ValueError):
            p.point_cloud_class_schema([bad])
    with pytest.raises(ValueError):
        p.point_cloud_class_schema("oops")
    # Reading a saved project skips bad entries instead of raising.
    assert p.point_cloud_class_schema([{"code": 1}, "x"], strict=False) == []


def test_set_point_cloud_classes_keeps_labels_and_boxes():
    from geolibre import authoring
    from geolibre import project as p

    project = {
        "plugins": {
            "settings": {
                "geolibre-point-cloud-annotation": {
                    "version": 1,
                    "sources": [{"url": "https://x/a.laz", "nodes": {"file": "Y2ADQiYA"}}],
                    "cuboids": [{"url": "https://x/a.laz", "boxes": []}],
                }
            }
        }
    }
    saved = authoring.set_point_cloud_classes(
        project, [{"code": 64, "name": "Car", "color": "#e11d48"}]
    )
    assert saved == [{"code": 64, "name": "Car", "color": "#e11d48"}]
    state = project["plugins"]["settings"]["geolibre-point-cloud-annotation"]
    assert state["sources"][0]["nodes"] == {"file": "Y2ADQiYA"}
    assert state["cuboids"] == [{"url": "https://x/a.laz", "boxes": []}]
    assert p.point_cloud_annotations(project)["classes"] == saved
    # Not activated: the annotator restores its state with its panel closed.
    assert "geolibre-point-cloud-annotation" not in project["plugins"].get("activePluginIds", [])
    fresh: dict = {}
    authoring.set_point_cloud_classes(fresh, [])
    assert fresh["plugins"]["settings"]["geolibre-point-cloud-annotation"] == {
        "version": 1,
        "sources": [],
        "cuboids": [],
        "customClasses": [],
    }


def test_point_cloud_annotations_merge_repeated_source_urls():
    from geolibre import project as p

    project = {
        "plugins": {
            "settings": {
                "geolibre-point-cloud-annotation": {
                    "sources": [
                        {"url": "https://x/a.laz", "nodes": {"a": _encode_node({0: 6})}},
                        {"url": "https://x/a.laz", "nodes": {"b": _encode_node({1: 2})}},
                    ]
                }
            }
        }
    }
    assert p.point_cloud_annotations(project)["labels"] == {
        "https://x/a.laz": {"a": {0: 6}, "b": {1: 2}}
    }


def test_point_cloud_annotations_charge_the_inflated_size(monkeypatch):
    from geolibre import project as p

    # Long varints: these two edits inflate to 11 bytes, not 2 per edit.
    monkeypatch.setattr(p.scene, "MAX_POINT_LABEL_BYTES", 12)
    far = _encode_node({2**28: 6, 2**29: 6})
    near = _encode_node({0: 6})
    project = {
        "plugins": {
            "settings": {
                "geolibre-point-cloud-annotation": {
                    "sources": [{"url": "https://x/a.laz", "nodes": {"a": far, "b": near}}],
                }
            }
        }
    }
    # Charged 11 bytes, the budget cannot fit the second (2-byte) node; a
    # 2-per-edit charge would have left room for it.
    assert list(p.point_cloud_annotations(project)["labels"]["https://x/a.laz"]) == ["a"]


def test_point_cloud_annotations_charge_rejected_nodes_to_the_budget(monkeypatch):
    from geolibre import project as p

    monkeypatch.setattr(p.scene, "MAX_POINT_LABEL_BYTES", 10)
    monkeypatch.setattr(p.scene, "MAX_POINT_LABEL_NODE_BYTES", 6)
    calls = []

    def reject(text, limit, wide=False):
        calls.append(limit)
        raise ValueError("too large")

    monkeypatch.setattr(p.scene, "_decode_point_label_node_sized", reject)
    nodes = {str(i): "x" for i in range(50)}
    project = {
        "plugins": {
            "settings": {
                "geolibre-point-cloud-annotation": {
                    "sources": [{"url": "https://x/a.laz", "nodes": nodes}],
                }
            }
        }
    }
    p.point_cloud_annotations(project)
    # Each rejection costs its cap, so the work stops once the budget is spent.
    assert calls == [6, 4]


def test_apply_point_labels_rejects_a_negative_index():
    import pytest

    from geolibre import project as p

    classification = [1] * 3
    with pytest.raises(ValueError):
        p.apply_point_labels(classification, {"file": {-1: 6}})
    assert classification == [1] * 3


def test_redact_credentials_covers_map_prefs_and_no_export_layers():
    raw = {
        "preferences": {
            "map": {
                "mapboxStyleUrl": "https://api.mapbox.com/styles/v1/x?access_token=pk.secret",
                "terrainSource": "https://user:pass@dem.example.com/dem.tif?api_key=abc",
            }
        },
        "layers": [
            {
                "id": "private-layer",
                "type": "geojson",
                "capabilities": {"export": False},
                "geojson": {"type": "FeatureCollection", "features": []},
                "metadata": {"embeddedGeoJSON": {"type": "FeatureCollection", "features": []}},
                "source": {"type": "geojson", "url": "https://example.com/data.geojson?token=xyz"},
            }
        ],
    }
    redacted = project.redact_credentials(raw)
    assert "pk.secret" not in redacted["preferences"]["map"]["mapboxStyleUrl"]
    assert "pass" not in redacted["preferences"]["map"]["terrainSource"]
    assert "api_key" not in redacted["preferences"]["map"]["terrainSource"]
    layer = redacted["layers"][0]
    assert "geojson" not in layer
    assert "embeddedGeoJSON" not in layer["metadata"]
    assert "token" not in layer["source"]["url"]

    tianditu = project.redact_credentials(
        {
            "basemapStyleUrl": "https://t0.tianditu.gov.cn/DataServer?T=vec_w&tk=tdt-secret",
        }
    )
    assert tianditu["basemapStyleUrl"] == "https://t0.tianditu.gov.cn/DataServer?T=vec_w"


def test_assert_public_url_rejects_bad_schemes_and_special_ips(monkeypatch):
    with pytest.raises(ValueError, match="non-HTTP"):
        project._assert_public_url("ftp://user:secret@example.com/data.geojson")

    for addr in ("64:ff9b::169.254.169.254", "224.0.0.1", "::ffff:169.254.169.254"):
        monkeypatch.setattr(
            project.fetch.socket,
            "getaddrinfo",
            lambda _host, _port, _addr=addr: [(0, 0, 0, "", (_addr, 0))],
        )
        with pytest.raises(ValueError, match="non-public address") as exc:
            project._assert_public_url("https://example.com/a.geojson?token=supersecret")
        assert "supersecret" not in str(exc.value)
