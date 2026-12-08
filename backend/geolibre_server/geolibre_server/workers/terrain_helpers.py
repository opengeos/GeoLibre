"""Shared helpers imported by terrain raster worker modules."""

from __future__ import annotations

import math
from typing import Any

# Metres per degree of latitude on WGS84. Mirrors METERS_PER_DEGREE_LAT and
# gradientResolutions() in packages/processing/src/raster-client.ts.
METERS_PER_DEGREE_LAT = 111320.0


def terrain_cell_size_m(src: Any) -> tuple[float, float]:
    """Return ``(xres, yres)`` in horizontal units suitable for terrain gradients.

    For geographic CRSs, converts angular pixel spacing (degrees, grads,
    radians, etc. via ``CRS.units_factor``) to metres using the gdaldem
    latitude convention and a ``cos(mid_lat)`` correction on the east-west
    spacing. Non-geographic or CRS-less rasters return ``src.res`` unchanged.
    """
    xres, yres = src.res
    crs = src.crs
    if crs is None or not crs.is_geographic:
        return float(xres), float(yres)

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
