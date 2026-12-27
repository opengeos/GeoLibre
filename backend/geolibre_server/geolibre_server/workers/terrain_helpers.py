"""Shared helpers imported by terrain raster worker modules."""

from __future__ import annotations

import math
from typing import Any

import numpy as np

# Metres per degree of latitude on WGS84. Mirrors METERS_PER_DEGREE_LAT and
# gradientResolutions() in packages/processing/src/raster-client.ts.
METERS_PER_DEGREE_LAT = 111320.0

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


def terrain_cell_size_m(src: Any) -> tuple[np.ndarray, np.ndarray]:
    """Return ``(xres, yres)`` in horizontal units suitable for terrain gradients.

    For geographic CRSs, converts angular pixel spacing (degrees, grads,
    radians, etc. via ``CRS.units_factor``) to metres using the gdaldem
    latitude convention and a ``cos(lat)`` correction on the east-west
    spacing. Web Mercator spacing is ``1 / cos(lat)`` times as long as on the
    ground, so it is scaled back. Other projected and CRS-less rasters return
    ``src.res`` unchanged.

    Args:
        src: The open rasterio dataset.

    Returns:
        Two arrays of shape ``(height, 1)``: every row has its own latitude, and
        the arrays broadcast over the columns.

    Raises:
        ValueError: If the angular unit of a geographic CRS is not usable.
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

    xres, yres = (np.full((src.height, 1), float(res)) for res in src.res)
    if crs is None or (deg_per_unit is None and not is_web_mercator(crs)):
        return xres, yres

    # The middle of each row, which also holds for south-up and rotated rasters.
    rows = np.arange(src.height)[:, None] + 0.5
    y = src.transform.f + src.transform.d * src.width / 2.0 + src.transform.e * rows
    if deg_per_unit is None:
        # cos(lat) is 1 / cosh(y / R) here.
        ground_scale = 1.0 / np.cosh(y / WEB_MERCATOR_RADIUS)
        return xres * ground_scale, yres * ground_scale
    lon_scale = np.maximum(np.cos(np.radians(y * deg_per_unit)), 1e-4)
    scale_y = deg_per_unit * METERS_PER_DEGREE_LAT
    return xres * scale_y * lon_scale, yres * scale_y


def terrain_gradients(
    elev: np.ndarray, xres: np.ndarray, yres: np.ndarray
) -> tuple[np.ndarray, np.ndarray]:
    """Return ``(dy, dx)``, the rise per metre along the rows and the columns.

    Args:
        elev: The elevations.
        xres: The cell widths from :func:`terrain_cell_size_m`.
        yres: The cell heights from :func:`terrain_cell_size_m`.
    """
    dy, dx = np.gradient(elev)
    return dy / yres, dx / xres
