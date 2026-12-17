"""Tests for the color-ramp / classification helpers behind add_choropleth."""

from __future__ import annotations

from decimal import Decimal
from fractions import Fraction

import pytest

from geolibre.color_ramp import (
    equal_interval_breaks,
    get_color_ramp,
    graduated_stops,
    interpolate_hex,
    interpolate_ramp_colors,
    quantile_breaks,
)


def test_get_color_ramp_falls_back_to_default():
    assert get_color_ramp("viridis")[0] == "#440154"
    # Unknown name falls back to the default (first) ramp, matching the TS helper.
    assert get_color_ramp("does-not-exist") == get_color_ramp("viridis")


def test_interpolate_hex_endpoints_and_midpoint():
    assert interpolate_hex("#000000", "#ffffff", 0) == "#000000"
    assert interpolate_hex("#000000", "#ffffff", 1) == "#ffffff"
    assert interpolate_hex("#000000", "#ffffff", 0.5) == "#808080"


@pytest.mark.parametrize(
    ("end", "expected"),
    [("#010101", "#010101"), ("#030303", "#020202"), ("#050505", "#030303")],
)
def test_interpolate_hex_rounds_exact_halves_like_math_round(end, expected):
    assert interpolate_hex("#000000", end, 0.5) == expected


def test_interpolate_hex_does_not_round_a_float_just_below_half_up():
    assert interpolate_hex("#000000", "#010101", 0.49999999999999994) == "#000000"


@pytest.mark.parametrize(
    "ratio",
    [
        None,
        True,
        "0.5",
        [],
        {},
        0.5j,
        float("nan"),
        float("inf"),
        float("-inf"),
        -0.1,
        1.1,
        10**1000,
    ],
)
def test_interpolate_hex_rejects_invalid_ratio(ratio):
    with pytest.raises(ValueError, match="ratio must be a finite number between 0 and 1"):
        interpolate_hex("#000000", "#ffffff", ratio)


def test_interpolate_hex_accepts_decimal_ratios():
    assert interpolate_hex("#000000", "#ffffff", Decimal("0.5")) == "#808080"
    assert interpolate_hex("#000000", "#010101", Decimal("0.5")) == "#010101"
    # Node reads this literal as the double 0.5, so the TS result is #010101.
    assert interpolate_hex("#000000", "#010101", Decimal("0.49999999999999999")) == "#010101"
    assert interpolate_hex("#000000", "#ffffff", Decimal("1")) == "#ffffff"


def test_interpolate_hex_accepts_fraction_ratios():
    assert interpolate_hex("#000000", "#ffffff", Fraction(1, 2)) == "#808080"
    with pytest.raises(ValueError, match="ratio must be a finite number between 0 and 1"):
        interpolate_hex("#000000", "#ffffff", Fraction(3, 2))


@pytest.mark.parametrize(
    "ratio",
    [Decimal("NaN"), Decimal("Infinity"), Decimal("-0.1"), Decimal("1.5")],
)
def test_interpolate_hex_rejects_invalid_decimal_ratio(ratio):
    with pytest.raises(ValueError) as error:
        interpolate_hex("#000000", "#ffffff", ratio)
    assert str(error.value) == f"ratio must be a finite number between 0 and 1, got {ratio!r}"


def test_interpolate_hex_accepts_numpy_real_scalars_and_rejects_invalid_ones():
    np = pytest.importorskip("numpy")

    assert interpolate_hex("#000000", "#ffffff", np.float32(0.5)) == "#808080"
    # float(np.float32(0.002)) is 0.0020000000949949026; Node computes
    # Math.round(250 * 0.0020000000949949026) as 1, while float32 math gives 0.5 -> 0.
    assert interpolate_hex("#000000", "#fa0000", np.float32(0.002)) == "#010000"
    assert interpolate_hex("#000000", "#010101", np.float64(0.5)) == "#010101"
    assert interpolate_hex("#000000", "#ffffff", np.float64(1.0)) == "#ffffff"
    assert interpolate_hex("#000000", "#ffffff", np.int64(0)) == "#000000"

    for ratio in (np.bool_(True), np.float64("nan")):
        with pytest.raises(ValueError, match="ratio must be a finite number between 0 and 1"):
            interpolate_hex("#000000", "#ffffff", ratio)


def test_interpolate_ramp_colors_count_and_ends():
    colors = interpolate_ramp_colors("viridis", 5)
    assert len(colors) == 5
    assert colors[0] == "#440154"
    assert colors[-1] == "#fde725"
    assert interpolate_ramp_colors("viridis", 1) == ["#fde725"]


@pytest.mark.parametrize("count", [0, -1, 0.5])
def test_interpolate_ramp_colors_returns_empty_below_one(count):
    assert interpolate_ramp_colors("viridis", count) == []


@pytest.mark.parametrize(
    ("name", "count", "expected"),
    [
        ("plasma", 3, ["#0d0887", "#c54879", "#f0f921"]),
        (
            "viridis",
            7,
            ["#440154", "#3b3571", "#31688e", "#339084", "#35b779", "#99cf4f", "#fde725"],
        ),
        (
            "gray",
            7,
            ["#000000", "#2b2b2b", "#555555", "#808080", "#aaaaaa", "#d5d5d5", "#ffffff"],
        ),
        ("terrain", 3, ["#333399", "#b1dc5a", "#ffffff"]),
    ],
)
def test_interpolate_ramp_colors_matches_node_typescript_results(name, count, expected):
    assert interpolate_ramp_colors(name, count) == expected


def test_equal_interval_breaks():
    assert equal_interval_breaks(0, 10, 5) == [0, 2.5, 5, 7.5, 10]


def test_quantile_breaks_endpoints():
    breaks = quantile_breaks([0, 1, 2, 3, 100], 5)
    assert breaks[0] == 0
    assert breaks[-1] == 100


def test_quantile_breaks_empty():
    assert quantile_breaks([], 5) == []


def test_graduated_stops_equal_interval():
    stops = graduated_stops(list(range(11)), class_count=5, classification_scheme="equal-interval")
    # Class lower bounds: the top class [8, 10] is open-ended above.
    assert [stop["value"] for stop in stops] == [0.0, 2.0, 4.0, 6.0, 8.0]
    assert stops[0]["color"] == "#440154"
    assert stops[-1]["color"] == "#fde725"


def test_graduated_stops_ignores_non_numeric():
    stops = graduated_stops(["1", "2", "bad", None, "4"], class_count=3)
    assert [stop["value"] for stop in stops] == [1.0, 2.0, 3.0]


def test_graduated_stops_constant_column_single_stop():
    stops = graduated_stops([5, 5, 5], class_count=4)
    assert stops == [{"value": 5.0, "color": "#fde725"}]


def test_graduated_stops_empty_uses_index_values():
    stops = graduated_stops([], class_count=3)
    assert [stop["value"] for stop in stops] == [0, 1, 2]


def test_graduated_stops_class_count_clamped():
    # class_count below 2 is clamped up to 2.
    stops = graduated_stops([0, 1, 2, 3], class_count=1)
    assert len(stops) == 2


def test_graduated_stops_class_count_capped_at_12():
    # Mirrors clampClassCount in StylePanel.tsx (max 12).
    stops = graduated_stops(list(range(100)), class_count=1000)
    assert len(stops) == 12


def test_get_color_ramp_returns_copy():
    ramp = get_color_ramp("viridis")
    ramp.append("#000000")
    # Mutating the returned list must not corrupt the shared definition.
    assert "#000000" not in get_color_ramp("viridis")


def test_graduated_stops_rejects_unknown_scheme():
    with pytest.raises(ValueError, match="classification_scheme"):
        graduated_stops([1, 2, 3], classification_scheme="natural-breaks")


def _class_sizes(values, stops):
    """Count features per class the way the app's MapLibre ``step`` renders them."""
    bounds = [stop["value"] for stop in stops]
    sizes = [0] * len(bounds)
    for value in values:
        index = max(i for i, bound in enumerate(bounds) if value >= bound)
        sizes[index] += 1
    return sizes


@pytest.mark.parametrize("scheme", ["equal-interval", "quantile"])
def test_graduated_stops_are_class_lower_bounds(scheme):
    # The app renders graduated stops as a `step` expression (class i covers
    # [stops[i], stops[i + 1]), the last class is open above), so the stops
    # must be lower bounds like createGraduatedClassBreaks returns, not ramp
    # edges ending at the maximum (which leaves the top class one feature).
    values = list(range(1, 101))
    stops = graduated_stops(values, class_count=5, classification_scheme=scheme)
    assert [stop["value"] for stop in stops] == [1, 20.8, 40.6, 60.4, 80.2]
    assert _class_sizes(values, stops) == [20, 20, 20, 20, 20]


def test_graduated_stops_collapse_duplicate_quantile_breaks():
    # A skewed sample pushes several quantiles onto the same value; MapLibre
    # rejects a `step` whose inputs are not strictly ascending, so duplicates
    # collapse and the ramp is re-sampled to the surviving breaks.
    stops = graduated_stops(
        [0, 0, 0, 0, 0, 0, 0, 1, 2, 3], class_count=4, classification_scheme="quantile"
    )
    assert stops == [{"value": 0, "color": "#440154"}, {"value": 0.75, "color": "#fde725"}]
