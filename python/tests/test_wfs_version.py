"""WFS version inference for Python project and MCP authoring."""

from __future__ import annotations

from urllib.parse import parse_qsl, urlsplit

import pytest

from geolibre import project as _project


def _query(url: str) -> list[tuple[str, str]]:
    return parse_qsl(urlsplit(url).query, keep_blank_values=True)


def _query_values(url: str, key: str) -> list[str]:
    return [value for name, value in _query(url) if name.lower() == key.lower()]


def test_wfs_layer_infers_endpoint_version_1_1():
    layer = _project.wfs_layer(
        "States",
        "https://example.com/wfs?VERSION=1.1.0",
        "topp:states",
        max_features=25,
    )

    url = layer["sourcePath"]
    assert _query_values(url, "version") == ["1.1.0"]
    assert _query_values(url, "typeName") == ["topp:states"]
    assert _query_values(url, "typeNames") == []
    assert _query_values(url, "maxFeatures") == ["25"]
    assert _query_values(url, "count") == []
    assert layer["source"]["version"] == "1.1.0"


def test_wfs_getfeature_infers_lowercase_version_1_0():
    url = _project.wfs_getfeature_url(
        "https://example.com/wfs?version=1.0.0", "topp:states", max_features=10
    )

    assert _query_values(url, "version") == ["1.0.0"]
    assert _query_values(url, "typeName") == ["topp:states"]
    assert _query_values(url, "maxFeatures") == ["10"]


def test_explicit_wfs_version_overrides_endpoint():
    layer = _project.wfs_layer(
        "States",
        "https://example.com/wfs?VERSION=1.1.0",
        "topp:states",
        version=" 2.0.0 ",
        max_features=25,
    )

    url = layer["sourcePath"]
    assert _query_values(url, "version") == ["2.0.0"]
    assert _query_values(url, "typeNames") == ["topp:states"]
    assert _query_values(url, "count") == ["25"]
    assert layer["source"]["version"] == "2.0.0"


@pytest.mark.parametrize(
    "endpoint",
    [
        "https://example.com/wfs",
        "https://example.com/wfs?VERSION=",
        "https://example.com/wfs?VERSION=%20%20",
    ],
)
def test_wfs_version_defaults_to_2_when_endpoint_has_no_nonempty_value(endpoint):
    url = _project.wfs_getfeature_url(endpoint, "topp:states", max_features=5)

    assert _query_values(url, "version") == ["2.0.0"]
    assert _query_values(url, "typeNames") == ["topp:states"]
    assert _query_values(url, "count") == ["5"]


def test_wfs_version_uses_first_nonempty_value_and_emits_it_once():
    url = _project.wfs_getfeature_url(
        "https://example.com/wfs?VERSION=&version=%201.1.0%20&VERSION=2.0.0&vendor=kept",
        "topp:states",
    )

    assert _query_values(url, "version") == ["1.1.0"]
    assert _query_values(url, "vendor") == ["kept"]


@pytest.mark.parametrize(
    ("endpoint_version", "expected"),
    [
        ("2.0", "2.0.0"),
        ("2.0.2", "2.0.0"),
        ("1.1", "1.1.0"),
        ("1.1.1", "1.1.0"),
        ("1.0", "1.0.0"),
        ("1.0.7", "1.0.0"),
        ("1.1.\u0661", "2.0.0"),
        ("1.3.0", "2.0.0"),
        ("latest", "2.0.0"),
    ],
)
def test_inferred_wfs_version_maps_to_desktop_supported_value(endpoint_version, expected):
    url = _project.wfs_getfeature_url(
        f"https://example.com/wfs?VERSION={endpoint_version}", "topp:states"
    )

    assert _query_values(url, "version") == [expected]


@pytest.mark.parametrize(
    "endpoint",
    [
        "https://example.com/ows?service=WMS&version=1.3.0&request=GetCapabilities",
        "https://example.com/ows?%53ERVICE=wMs&%56ERSION=1.1.0",
        "https://example.com/ows?SERVICE=&SERVICE=WMS&VERSION=1.1.0",
    ],
)
def test_wfs_version_is_not_inferred_from_an_explicitly_non_wfs_endpoint(endpoint):
    url = _project.wfs_getfeature_url(endpoint, "topp:states")

    assert _query_values(url, "version") == ["2.0.0"]
    assert _query_values(url, "typeNames") == ["topp:states"]


def test_wfs_version_is_inferred_when_decoded_service_is_wfs():
    url = _project.wfs_getfeature_url(
        "https://example.com/ows?%53ERVICE=wFs&%56ERSION=1.1", "topp:states"
    )

    assert _query_values(url, "version") == ["1.1.0"]
    assert _query_values(url, "typeName") == ["topp:states"]


def test_wfs_version_is_inferred_when_service_is_blank():
    url = _project.wfs_getfeature_url(
        "https://example.com/wfs?SERVICE=&VERSION=1.1.0", "topp:states"
    )

    assert _query_values(url, "version") == ["1.1.0"]
    assert _query_values(url, "typeName") == ["topp:states"]


def test_wfs_version_decodes_endpoint_key_like_operation_key_removal():
    url = _project.wfs_getfeature_url(
        "https://example.com/wfs?%56ERSION=1.1.0&vendor=kept", "topp:states"
    )

    assert _query_values(url, "version") == ["1.1.0"]
    assert "%56ERSION" not in url
    assert _query_values(url, "vendor") == ["kept"]


def test_wfs_version_rejects_an_explicit_non_string():
    with pytest.raises(TypeError, match="version must be a string or None"):
        _project.wfs_getfeature_url("https://example.com/wfs", "topp:states", version=2)  # type: ignore[arg-type]


@pytest.mark.parametrize("explicit", [" 2.0.0", "2.0.0 ", " 2.0.0 "])
def test_explicit_wfs_version_is_stripped(explicit):
    url = _project.wfs_getfeature_url(
        "https://example.com/wfs?VERSION=1.1.0", "topp:states", version=explicit
    )

    assert _query_values(url, "version") == ["2.0.0"]
    assert _query_values(url, "typeNames") == ["topp:states"]


def test_blank_explicit_wfs_version_infers_from_endpoint():
    layer = _project.wfs_layer(
        "States",
        "https://example.com/wfs?VERSION=1.1.0",
        "topp:states",
        version="  ",
    )

    assert layer["source"]["version"] == "1.1.0"
    assert _query_values(layer["sourcePath"], "version") == ["1.1.0"]


def test_explicit_unknown_wfs_version_is_stripped_but_not_remapped():
    url = _project.wfs_getfeature_url(
        "https://example.com/wfs?VERSION=1.1.0", "topp:states", version=" 1.3.0 "
    )

    assert _query_values(url, "version") == ["1.3.0"]
    assert _query_values(url, "typeName") == ["topp:states"]


@pytest.mark.parametrize("version", [None, "2.0.0"])
def test_malformed_ipv6_authority_does_not_break_query_parsing(version):
    url = _project.wfs_getfeature_url(
        "https://[invalid/wfs?SERVICE=WFS&VERSION=1.1.0", "topp:states", version=version
    )

    expected = "1.1.0" if version is None else "2.0.0"
    assert f"version={expected}" in url
    assert url.lower().count("version=") == 1
