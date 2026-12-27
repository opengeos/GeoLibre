"""Shared helpers imported by terrain raster worker modules."""

from __future__ import annotations

import math
from typing import Any

# Metres per degree of latitude on WGS84. Mirrors METERS_PER_DEGREE_LAT and
# gradientResolutions() in packages/processing/src/raster-client.ts.
METERS_PER_DEGREE_LAT = 111320.0

# Radius of the sphere that Web Mercator (EPSG:3857) projects onto, in metres.
WEB_MERCATOR_RADIUS = 6378137.0


def terrain_cell_size_m(src: Any) -> tuple[float, float]:
    """Return ``(xres, yres)`` in horizontal units suitable for terrain gradients.

    For geographic CRSs, converts angular pixel spacing (degrees, grads,
    radians, etc. via ``CRS.units_factor``) to metres using the gdaldem
    latitude convention and a ``cos(mid_lat)`` correction on the east-west
    spacing. Web Mercator spacing is ``1 / cos(lat)`` times as long as on the
    ground, so it is scaled back at the middle latitude. Other projected and
    CRS-less rasters return ``src.res`` unchanged.
    """
    xres, yres = src.res
    crs = src.crs
    if crs is None:
        return float(xres), float(yres)
    if not crs.is_geographic:
        if crs.to_epsg() != 3857:
            return float(xres), float(yres)
        # cos(lat) is 1 / cosh(y / R) here.
        mid_y = (src.bounds.bottom + src.bounds.top) / 2.0
        ground_scale = 1.0 / math.cosh(mid_y / WEB_MERCATOR_RADIUS)
        return float(xres) * ground_scale, float(yres) * ground_scale

    unit_name, rad_per_unit = crs.units_factor
    if rad_per_unit is None or not math.isfinite(rad_per_unit) or rad_per_unit <= 0:
        raise ValueError(
            f"Unsupported geographic angular unit ({unit_name!r}, factor={rad_per_unit!r})."
        )
    rad = float(rad_per_unit)
    deg_per_unit = math.degrees(rad)
    mid_lat_rad = ((src.bounds.bottom + src.bounds.top) / 2.0) * rad
    lon_scale = max(math.cos(mid_lat_rad), 1e-4)
    scale_y = deg_per_unit * METERS_PER_DEGREE_LAT
    return float(xres) * scale_y * lon_scale, float(yres) * scale_y
