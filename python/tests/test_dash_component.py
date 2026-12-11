"""Tests for the optional Dash component integration."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

import geolibre
import geolibre.dash_component as dmod


def test_dash_bundle_is_packaged():
    bundle = Path(dmod.__file__).parent / "static" / "dash" / "geolibre.js"
    assert bundle.is_file()
    source = bundle.read_text(encoding="utf-8")
    assert "clickData" in source
    assert "selectionData" in source
    assert "viewData" in source
    assert "view-change" in source
    assert "layerPanel" in source
    assert "stylePanel" in source
    assert "statusBar" in source


def test_dashmap_requires_dash_or_has_component():
    if dmod.Component is None:
        with pytest.raises(ImportError, match=r"geolibre\[dash\]"):
            dmod.DashMap()
    else:
        assert dmod.DashMap._namespace == "geolibre"
        assert dmod.DashMap._type == "DashMap"
        for prop in (
            "clickData",
            "selectionData",
            "viewData",
            "toolbar",
            "layer_panel",
            "style_panel",
            "status_bar",
        ):
            assert prop in dmod.DashMap._prop_names


def test_dashmap_chrome_props_and_serialization(monkeypatch):
    if dmod.Component is None:
        pytest.skip("Dash is not installed")
    monkeypatch.setattr(dmod, "serve_app", lambda *_a, **_k: "http://127.0.0.1:4321/")
    monkeypatch.setattr(dmod, "app_port", lambda: 4321)
    monkeypatch.setenv("GEOLIBRE_STATUS_BAR", "false")

    comp = dmod.DashMap(
        center=(-83.92, 35.96),
        zoom=11,
        layout="embed",
        theme="dark",
        toolbar=False,
        layer_panel=True,
        style_panel=False,
        id="dash-map-test",
    )
    serialized = comp.to_plotly_json()
    props = serialized["props"]
    assert props["id"] == "dash-map-test"
    assert props["layout"] == "embed"
    assert props["theme"] == "dark"
    assert props["toolbar"] is False
    assert props["layer_panel"] is True
    assert props["style_panel"] is False
    assert props["status_bar"] is False
    assert props["appUrl"] == "http://127.0.0.1:4321/"
    assert props["appPort"] == 4321

    # Invalid chrome type raises TypeError
    with pytest.raises(TypeError, match="toolbar must be True, False, or None"):
        dmod.DashMap(toolbar="yes")  # type: ignore[arg-type]

    # Event properties remain read-only
    for event_prop in ("clickData", "selectionData", "viewData"):
        with pytest.raises(TypeError, match="read-only"):
            dmod.DashMap(**{event_prop: {}})


def test_importing_geolibre_does_not_import_dash():
    # Dash opens a comm at import, which Jupyter frontends log as an error.
    code = (
        "import sys, geolibre\n"
        "assert 'dash' not in sys.modules\n"
        "assert 'geolibre.dash_component' not in sys.modules\n"
        "assert geolibre.DashMap is not None\n"
        "assert 'geolibre.dash_component' in sys.modules\n"
    )
    subprocess.run([sys.executable, "-c", code], check=True)


def test_unknown_package_attribute_raises_attribute_error():
    with pytest.raises(AttributeError, match="no_such_name"):
        geolibre.no_such_name
