"""Safe GeoJSON ``crs`` member parsing shared across raster tool workers."""

from __future__ import annotations

import re
import sys
from typing import Any

# Allowlist of inline CRS notations safe to pass to rasterio's CRS.from_user_input
# without letting GDAL's OSRSetFromUserInput fetch http(s) URLs, /vsi* paths, or
# arbitrary local files.
_AUTHORITY_CODE_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_.-]{0,31}:[A-Za-z0-9_.-]{1,64}$")
_OGC_URN_RE = re.compile(r"^urn:(?:x-)?ogc:def:crs:[A-Za-z0-9_.:-]{1,128}$", re.IGNORECASE)
_WKT_HEAD_RE = re.compile(
    r"^(?:PROJCS|GEOGCS|GEOCCS|LOCAL_CS|VERT_CS|COMPD_CS|FITTED_CS|"
    r"PROJCRS|GEOGCRS|GEODCRS|VERTCRS|COMPOUNDCRS|ENGCRS|BOUNDCRS|"
    r"DERIVEDPROJCRS|GEODETICCRS|GEOGRAPHICCRS|PROJECTEDCRS|"
    r"VERTICALCRS|ENGINEERINGCRS|PARAMETRICCRS|TIMECRS)\s*\["
)
_LEGACY_EPSG_RE = re.compile(
    r"^(?:"
    r"(?:(?:urn:(?:x-)?ogc:def:crs:)?epsg:(?:[A-Za-z0-9_.-]*:)?|epsg[\s_]+)(\d+)"
    r"|https?://www\.opengis\.net/def/crs/epsg/[\d.]+/(\d+)"
    r"|https?://www\.opengis\.net/gml/srs/epsg\.xml#(\d+)"
    r"|https?://(?:www\.)?spatialreference\.org/ref/epsg/(\d+)/?"
    r")$",
    re.IGNORECASE,
)
_UNSAFE_PROJ_REF_RE = re.compile(
    r"(?:://|/vsi|\+(?:nadgrids|geoidgrids|grids|init)\s*=)", re.IGNORECASE
)


def is_safe_crs_name(name: str) -> bool:
    """Return True when *name* is an inline CRS notation safe for ``CRS.from_user_input``."""
    if not name or "\x00" in name:
        return False
    if _AUTHORITY_CODE_RE.fullmatch(name):
        return True
    if _OGC_URN_RE.fullmatch(name):
        return True
    if _WKT_HEAD_RE.match(name) and name.endswith("]") and not _UNSAFE_PROJ_REF_RE.search(name):
        return True
    if name.startswith("+proj=") and not _UNSAFE_PROJ_REF_RE.search(name):
        return True
    return False


def parse_geojson_crs(
    gj: dict[str, Any],
    *,
    label: str = "CRS",
    epsg_warning_style: str = "parse",
):
    """Resolve a GeoJSON ``crs`` member safely, falling back to WGS84 (EPSG:4326).

    Args:
        gj: Decoded GeoJSON object.
        label: Human-readable label for warnings (e.g. ``"CRS"``, ``"mask CRS"``,
            ``"zones CRS"``).
        epsg_warning_style: ``"use"`` formats failed legacy EPSG codes as
            ``could not use EPSG:<code> (...)``; ``"parse"`` formats them as
            ``could not parse <label> '<name>' (...)``.
    """
    from rasterio.crs import CRS

    default_crs = CRS.from_epsg(4326)
    crs_member = gj.get("crs")
    if not isinstance(crs_member, dict):
        return default_crs
    props = crs_member.get("properties")
    name = str((props if isinstance(props, dict) else {}).get("name") or "").strip()
    if not name:
        return default_crs
    if is_safe_crs_name(name):
        try:
            return CRS.from_user_input(name)
        except Exception:
            pass
    legacy = _LEGACY_EPSG_RE.fullmatch(name)
    if legacy:
        raw_code = next(group for group in legacy.groups() if group is not None)
        try:
            return CRS.from_epsg(int(raw_code))
        except Exception as exc:
            if epsg_warning_style == "use":
                print(
                    f"Warning: could not use EPSG:{raw_code} ({exc}); assuming WGS84 (EPSG:4326)",
                    file=sys.stderr,
                )
            else:
                print(
                    f"Warning: could not parse {label} '{name}' ({exc}); "
                    "assuming WGS84 (EPSG:4326)",
                    file=sys.stderr,
                )
            return default_crs
    print(
        f"Warning: could not parse {label} '{name}'; assuming WGS84 (EPSG:4326)",
        file=sys.stderr,
    )
    return default_crs
