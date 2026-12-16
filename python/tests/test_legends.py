"""Tests for built-in legend presets."""

from __future__ import annotations

from geolibre.legends import get_builtin_legend


def test_get_builtin_legend_returns_fresh_preset():
    preset = get_builtin_legend("nlcd")
    original_first_item = preset["items"][0]

    preset["title"] = "Changed"
    preset["items"][0] = ("Changed", "#000000")

    fresh = get_builtin_legend("nlcd")
    assert fresh["title"] == "NLCD Land Cover"
    assert fresh["items"][0] == original_first_item
