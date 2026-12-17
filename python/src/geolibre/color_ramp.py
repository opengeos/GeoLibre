"""Color-ramp and classification helpers for data-driven vector symbology.

Mirrors ``packages/core/src/color-ramp.ts`` and the graduated/categorized
stop-building in ``StylePanel.tsx`` so a choropleth built from Python produces
the same ``vectorStyleStops`` the app would compute from the UI. The ramp names
match ``VECTOR_COLOR_RAMPS`` exactly, so a ramp chosen here renders identically.
"""

from __future__ import annotations

import decimal
import math
import numbers
from typing import Any

# Mirror of VECTOR_COLOR_RAMPS in packages/core/src/color-ramp.ts. Keep the
# anchor colors byte-identical so Python-built stops match the UI's.
VECTOR_COLOR_RAMPS: dict[str, list[str]] = {
    "viridis": ["#440154", "#31688e", "#35b779", "#fde725"],
    "plasma": ["#0d0887", "#9c179e", "#ed7953", "#f0f921"],
    "inferno": ["#000004", "#781c6d", "#ed6925", "#fcffa4"],
    "magma": ["#000004", "#721f81", "#f1605d", "#fcfdbf"],
    "cividis": ["#00204d", "#575d6d", "#a59c74", "#ffea46"],
    "turbo": ["#30123b", "#4777ef", "#1ccfd0", "#b9e642", "#fb8022", "#7a0403"],
    "spectral": ["#9e0142", "#f46d43", "#ffffbf", "#66c2a5", "#5e4fa2"],
    "blues": ["#eff6ff", "#93c5fd", "#2563eb", "#1e3a8a"],
    "greens": ["#f0fdf4", "#86efac", "#16a34a", "#14532d"],
    "oranges": ["#fff7ed", "#fdba74", "#f97316", "#7c2d12"],
    "reds": ["#fff5f0", "#fcae91", "#fb6a4a", "#cb181d", "#67000d"],
    "purples": ["#fcfbfd", "#bcbddc", "#807dba", "#54278f", "#3f007d"],
    "terrain": ["#333399", "#21bcb3", "#79d05a", "#e8e85a", "#a87b54", "#ffffff"],
    "rdylgn": ["#a50026", "#f46d43", "#ffffbf", "#66bd63", "#006837"],
    "rdylbu": ["#a50026", "#f46d43", "#ffffbf", "#74add1", "#313695"],
    "rdbu": ["#b2182b", "#ef8a62", "#f7f7f7", "#67a9cf", "#2166ac"],
    "coolwarm": ["#3b4cc0", "#7b9ff9", "#dddcdc", "#f49a7b", "#b40426"],
    "jet": ["#000080", "#0000ff", "#00ffff", "#ffff00", "#ff0000", "#800000"],
    "greys": ["#ffffff", "#bdbdbd", "#636363", "#000000"],
    "gray": ["#000000", "#ffffff"],
}

# The first ramp is the default fallback, matching getVectorColorRamp.
_DEFAULT_RAMP = "viridis"

# Classification schemes supported for graduated (numeric) symbology, matching
# the StylePanel options that createGraduatedStops branches on.
_GRADUATED_SCHEMES = frozenset({"equal-interval", "quantile"})


def get_color_ramp(name: str) -> list[str]:
    """Return a ramp's anchor colors, falling back to the default ramp.

    Args:
        name: A ramp name (e.g. ``"viridis"``).

    Returns:
        A fresh list of the ramp's anchor hex colors, or the default ramp's when
        ``name`` is unknown. A copy is returned so callers cannot mutate the
        shared :data:`VECTOR_COLOR_RAMPS` entries.
    """
    return list(VECTOR_COLOR_RAMPS.get(name, VECTOR_COLOR_RAMPS[_DEFAULT_RAMP]))


def _parse_hex(value: str) -> tuple[int, int, int]:
    """Parse a ``#rrggbb`` color into ``(r, g, b)`` channels."""
    numeric = int(value.lstrip("#"), 16)
    return (numeric >> 16) & 255, (numeric >> 8) & 255, numeric & 255


def _to_hex(r: int, g: int, b: int) -> str:
    """Format ``(r, g, b)`` channels as ``#rrggbb``."""
    return "#" + "".join(f"{channel:02x}" for channel in (r, g, b))


def _js_round(value: float) -> int:
    """Round like JavaScript ``Math.round`` for finite channel values."""
    lower = math.floor(value)
    return int(lower + 1 if value - lower >= 0.5 else lower)


def interpolate_hex(start: str, end: str, ratio: float) -> str:
    """Linearly interpolate between two ``#rrggbb`` colors.

    Args:
        start: Start hex color.
        end: End hex color.
        ratio: Blend factor in ``[0, 1]``.

    Returns:
        The interpolated ``#rrggbb`` color.

    Raises:
        ValueError: If ``ratio`` is not a finite number in ``[0, 1]``.
    """
    if isinstance(ratio, bool) or not isinstance(ratio, (numbers.Real, decimal.Decimal)):
        raise ValueError(f"ratio must be a finite number between 0 and 1, got {ratio!r}")
    if isinstance(ratio, decimal.Decimal):
        invalid_ratio = not ratio.is_finite() or ratio < 0 or ratio > 1
    else:
        # Range-check before math.isfinite: it converts to float and raises
        # OverflowError for huge ints such as 10**1000.
        invalid_ratio = ratio < 0 or ratio > 1 or not math.isfinite(ratio)
    if invalid_ratio:
        raise ValueError(f"ratio must be a finite number between 0 and 1, got {ratio!r}")
    # TS computes in float64; keeping np.float32/Decimal/Fraction arithmetic can
    # land on the other side of .5.
    ratio = float(ratio)
    sr, sg, sb = _parse_hex(start)
    er, eg, eb = _parse_hex(end)
    return _to_hex(
        _js_round(sr + (er - sr) * ratio),
        _js_round(sg + (eg - sg) * ratio),
        _js_round(sb + (eb - sb) * ratio),
    )


def interpolate_ramp_colors(name: str, count: int) -> list[str]:
    """Sample a ramp into ``count`` evenly spaced colors (mirror of TS helper).

    Args:
        name: The ramp name.
        count: Number of colors to produce.

    Returns:
        ``count`` hex colors (empty when ``count < 1`` and a single end color
        when ``count == 1``).
    """
    colors = get_color_ramp(name)
    if count < 1:
        return []
    if count == 1:
        return [colors[-1]]
    result = []
    for index in range(count):
        scaled = (index / (count - 1)) * (len(colors) - 1)
        lower = math.floor(scaled)
        upper = min(len(colors) - 1, math.ceil(scaled))
        result.append(interpolate_hex(colors[lower], colors[upper], scaled - lower))
    return result


def equal_interval_breaks(minimum: float, maximum: float, count: int) -> list[float]:
    """Build ``count`` evenly spaced breaks across ``[minimum, maximum]``."""
    return [
        minimum + (maximum - minimum) * (0 if count == 1 else index / (count - 1))
        for index in range(count)
    ]


def quantile_breaks(values: list[float], count: int) -> list[float]:
    """Build ``count`` quantile breaks from a numeric sample (mirror of TS helper)."""
    if count <= 0:
        return []
    sorted_values = sorted(values)
    if not sorted_values:
        return []
    breaks = []
    for index in range(count):
        position = 0 if count == 1 else (index / (count - 1)) * (len(sorted_values) - 1)
        lower = math.floor(position)
        upper = min(len(sorted_values) - 1, math.ceil(position))
        ratio = position - lower
        breaks.append(sorted_values[lower] + (sorted_values[upper] - sorted_values[lower]) * ratio)
    return breaks


def _quantile_at_position(sorted_values: list[float], position: float) -> float:
    """Linearly interpolated order statistic at a fractional index (mirror of TS)."""
    lower = math.floor(position)
    upper = min(len(sorted_values) - 1, math.ceil(position))
    ratio = position - lower
    return sorted_values[lower] + (sorted_values[upper] - sorted_values[lower]) * ratio


def _to_precision(value: float, digits: int) -> float:
    """Round to ``digits`` significant digits like JS ``Number(x.toPrecision(digits))``.

    ``toPrecision`` rounds the exact binary value half away from zero, which
    ``ROUND_HALF_UP`` on a :class:`~decimal.Decimal` reproduces (Python's own
    ``format`` rounds half to even).
    """
    context = decimal.Context(prec=digits, rounding=decimal.ROUND_HALF_UP)
    return float(context.create_decimal(value))


def _round_class_breaks(breaks: list[float], values: list[float]) -> list[float]:
    """Round interior class breaks to a precision that suits the data's range.

    Mirror of ``roundClassBreaks`` in ``packages/core/src/color-ramp.ts``: the
    first break (the sample minimum) stays exact, and a break keeps its raw
    value when rounding would move it more than 0.05% of the range or reach a
    neighbouring break, so rounding never drops a class.
    """
    minimum, maximum = min(values), max(values)
    value_range = maximum - minimum
    if not (value_range > 0) or not math.isfinite(value_range):
        return breaks
    decimals = max(0, 3 - math.floor(math.log10(value_range)))
    tolerance = value_range * 5e-4
    previous = -math.inf
    result = []
    for index, value in enumerate(breaks):
        if not math.isfinite(value):
            result.append(value)
            continue
        rounded_value = value
        if index > 0 and value != 0:
            digits = math.floor(math.log10(abs(value))) + 1 + decimals
            rounded = _to_precision(value, min(15, max(4, digits)))
            following = breaks[index + 1] if index + 1 < len(breaks) else None
            if (
                abs(rounded - value) <= tolerance
                and rounded > previous
                and not (
                    following is not None and math.isfinite(following) and rounded >= following
                )
            ):
                rounded_value = rounded
        previous = rounded_value
        result.append(rounded_value)
    return result


def graduated_class_breaks(values: list[float], count: int, scheme: str) -> list[float]:
    """Build the class *lower bounds* for a graduated vector renderer.

    Mirror of ``createGraduatedClassBreaks`` in ``packages/core/src/color-ramp.ts``
    for the equal-interval and quantile schemes. The app renders graduated stops
    as a MapLibre ``step`` expression, so with N stops class ``i`` covers
    ``[stops[i], stops[i + 1])`` and the last class is open-ended above: ``count``
    classes yield ``count`` breaks starting at the sample minimum, not ramp edges
    ending at the maximum (which would leave the top class holding only the
    largest feature). Duplicate breaks are collapsed so the result is strictly
    ascending, which ``step`` requires; it may hold fewer than ``count`` breaks.

    Args:
        values: Finite numeric values of the classified property.
        count: Number of classes requested.
        scheme: ``"equal-interval"`` or ``"quantile"``.

    Returns:
        Up to ``count`` strictly ascending class lower bounds.
    """
    if count <= 0 or not values:
        return []
    if scheme == "quantile":
        sorted_values = sorted(values)
        raw = [
            _quantile_at_position(sorted_values, (index / count) * (len(sorted_values) - 1))
            for index in range(count)
        ]
    else:
        # Equal interval needs only the extrema, so skip the O(n log n) sort.
        minimum, maximum = min(values), max(values)
        raw = [minimum + ((maximum - minimum) * index) / count for index in range(count)]
    breaks: list[float] = []
    for value in _round_class_breaks(raw, values):
        if not math.isfinite(value) or (breaks and value <= breaks[-1]):
            continue
        breaks.append(value)
    return breaks


def graduated_stops(
    values: list[Any],
    *,
    class_count: int = 5,
    color_ramp: str = "viridis",
    classification_scheme: str = "equal-interval",
) -> list[dict[str, Any]]:
    """Build graduated ``vectorStyleStops`` from numeric values.

    Mirrors ``createGraduatedStops`` in ``StylePanel.tsx``: non-numeric values
    are dropped, breaks come from the chosen scheme, and colors are sampled from
    the ramp. The result is a list of ``{"value", "color"}`` stop dicts the app
    renders as a ``step`` expression, so each value is a class *lower bound*
    (see :func:`graduated_class_breaks`); a skewed sample can yield fewer stops
    than ``class_count``.

    Args:
        values: The column's raw values (non-numeric entries are ignored).
        class_count: Number of classes (clamped to at least 2).
        color_ramp: A ramp name from :data:`VECTOR_COLOR_RAMPS`.
        classification_scheme: ``"equal-interval"`` or ``"quantile"``.

    Returns:
        A list of ``{"value": float, "color": str}`` stops.

    Raises:
        ValueError: If ``classification_scheme`` is not supported.
    """
    if classification_scheme not in _GRADUATED_SCHEMES:
        raise ValueError(
            "classification_scheme must be one of "
            f"{sorted(_GRADUATED_SCHEMES)}, got {classification_scheme!r}"
        )
    # Mirror clampClassCount in StylePanel.tsx: graduated needs >= 2 classes and
    # caps at 12, so a huge class_count can't bloat the project with stops.
    count = min(12, max(2, int(class_count)))
    numeric: list[float] = []
    for value in values:
        if isinstance(value, bool):
            continue
        try:
            number = float(value)
        except (TypeError, ValueError, OverflowError):
            continue
        # Match Number.isFinite: drop NaN/inf the way the TS filter does.
        if math.isfinite(number):
            numeric.append(number)
    colors = interpolate_ramp_colors(color_ramp, count)
    if not numeric:
        return [{"value": index, "color": color} for index, color in enumerate(colors)]

    minimum, maximum = min(numeric), max(numeric)
    if minimum == maximum:
        return [{"value": minimum, "color": colors[-1]}]

    # The breaks are class lower bounds, so `count` classes give `count` stops
    # and the top class is open-ended above (see graduated_class_breaks).
    # Duplicate breaks collapse on a skewed sample; re-sample the ramp so the
    # colors line up with the surviving breaks, as createGraduatedStops does.
    breaks = graduated_class_breaks(numeric, count, classification_scheme)
    stop_colors = (
        colors if len(breaks) == count else interpolate_ramp_colors(color_ramp, len(breaks))
    )
    return [{"value": value, "color": stop_colors[index]} for index, value in enumerate(breaks)]
