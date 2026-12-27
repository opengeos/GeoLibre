"""Shared helpers imported by terrain raster worker modules."""

from __future__ import annotations

import math
from collections.abc import Mapping
from typing import Any

import numpy as np

# Metres per degree of latitude on WGS84. Mirrors METERS_PER_DEGREE_LAT and
# gradientResolutions() in packages/processing/src/raster-client.ts.
METERS_PER_DEGREE_LAT = 111320.0

# Mean radius of the Earth in metres, (2a + b) / 3 on WGS84. Mirrors
# EARTH_MEAN_RADIUS_METERS in packages/core/src/ellipsoids.ts.
EARTH_MEAN_RADIUS = 6378137.0 * (1 - 1 / 298.257223563 / 3)

# Radius of the sphere that Web Mercator projects onto, in metres, and the codes
# it has had. Both mirror packages/processing/src/raster-geo.ts.
WEB_MERCATOR_RADIUS = 6378137.0
WEB_MERCATOR_CODES = frozenset({"3857", "3785", "900913", "102100", "102113"})


def is_web_mercator(crs: Any) -> bool:
    """Return whether a projected CRS is Web Mercator.

    Args:
        crs: The ``rasterio.crs.CRS`` to check.

    Returns:
        True for the known codes, and for a CRS without a code of its own whose
        horizontal part is Web Mercator, such as EPSG:3857 with a vertical datum.
    """
    # Not to_epsg(), which is None for the ESRI codes.
    authority = crs.to_authority()
    if authority is not None:
        return authority[1] in WEB_MERCATOR_CODES
    proj = crs.to_dict()
    radii = (proj.get("a", proj.get("R")), proj.get("b", proj.get("R")))
    return (
        proj.get("proj") == "merc"
        and radii == (WEB_MERCATOR_RADIUS, WEB_MERCATOR_RADIUS)
        and proj.get("units") == "m"
        and proj.get("k", 1) == 1
        and not proj.get("lat_ts")
        and not proj.get("y_0")
    )


def _body_radius(params: Mapping[str, Any], name: str, earth: float) -> float:
    """Return a radius of the project's body from the tool parameters.

    Args:
        params: The parameters of the tool.
        name: The parameter that holds the radius, in metres.
        earth: The radius of the Earth, which applies without the parameter.

    Returns:
        The radius in metres.

    Raises:
        ValueError: If the parameter is not a positive number.
    """
    radius = params.get(name, earth)
    is_number = isinstance(radius, (int, float)) and not isinstance(radius, bool)
    if not is_number or not math.isfinite(radius) or radius <= 0:
        raise ValueError(f"{name} must be a positive number of metres.")
    return float(radius)


def terrain_metres_per_unit(src: Any, params: Mapping[str, Any]) -> tuple[np.ndarray, np.ndarray]:
    """Return the ground length of one CRS unit eastwards and northwards.

    For geographic CRSs, converts angular units (degrees, grads, radians, etc.
    via ``CRS.units_factor``) to metres using the gdaldem latitude convention
    and a ``cos(lat)`` correction on the east-west axis. A Web Mercator metre is
    ``1 / cos(lat)`` times as long as on the ground, so it is scaled back. Other
    projected and CRS-less rasters return 1. Both conversions are for the body of
    the project, whose radii are in ``params`` when it is not the Earth.

    Args:
        src: The open rasterio dataset.
        params: The parameters of the tool.

    Returns:
        Two arrays that broadcast over the raster: one value for each row, which
        has its own latitude, or for each cell where a rotated raster needs it.

    Raises:
        ValueError: If the angular unit of a geographic CRS or a radius of the
            body is not usable.
    """
    crs = src.crs
    deg_per_unit = None
    if crs is not None and crs.is_geographic:
        unit_name, rad_per_unit = crs.units_factor
        if rad_per_unit is None or not math.isfinite(rad_per_unit) or rad_per_unit <= 0:
            raise ValueError(
                f"Unsupported geographic angular unit ({unit_name!r}, factor={rad_per_unit!r})."
            )
        deg_per_unit = math.degrees(float(rad_per_unit))

    if crs is None or (deg_per_unit is None and not is_web_mercator(crs)):
        ones = np.ones((src.height, 1))
        return ones, ones

    rows = np.arange(src.height)[:, None] + 0.5
    y = src.transform.f + src.transform.e * rows
    if src.transform.d:
        y = y + src.transform.d * (np.arange(src.width) + 0.5)
    if deg_per_unit is None:
        # The map's metres are the Earth's, whatever body the raster shows.
        radius = _body_radius(params, "body_semi_major_axis_m", WEB_MERCATOR_RADIUS)
        # cos(lat) is 1 / cosh(y / R) here.
        ground_scale = radius / WEB_MERCATOR_RADIUS / np.cosh(y / WEB_MERCATOR_RADIUS)
        return ground_scale, ground_scale
    lon_scale = np.maximum(np.cos(np.radians(y * deg_per_unit)), 1e-4)
    radius = _body_radius(params, "body_mean_radius_m", EARTH_MEAN_RADIUS)
    # The ratio is exactly 1 on Earth, so results there do not change.
    scale_y = deg_per_unit * METERS_PER_DEGREE_LAT * (radius / EARTH_MEAN_RADIUS)
    return scale_y * lon_scale, np.full((src.height, 1), scale_y)


def terrain_gradients(
    elev: np.ndarray, transform: Any, metres_per_unit: tuple[np.ndarray, np.ndarray]
) -> tuple[np.ndarray, np.ndarray]:
    """Return ``(dy, dx)``, the rise per metre southwards and eastwards.

    The rows of a raster do not always run south and its columns east: it can be
    south-up, mirrored or rotated.

    Args:
        elev: The elevations.
        transform: The affine transform of the raster.
        metres_per_unit: The result of :func:`terrain_metres_per_unit`.

    Returns:
        The two gradients, each with one value for each cell of ``elev``.

    Raises:
        ValueError: If the cells of the raster have no size.
    """
    if transform.is_degenerate:
        raise ValueError("The cells of the raster have no size, so it has no gradients.")
    if transform.is_identity:
        # No georeferencing. An image starts at its top.
        transform = transform.scale(1.0, -1.0)
    per_row, per_col = np.gradient(elev)
    # How far the row and the column move for one CRS unit east and north.
    pixels = ~transform
    x_scale, y_scale = metres_per_unit
    east = (per_col * pixels.a + per_row * pixels.d) / x_scale
    north = (per_col * pixels.b + per_row * pixels.e) / y_scale
    return -north, east
