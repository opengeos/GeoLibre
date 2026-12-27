"""Shared helpers for rasters whose values have a color each, such as land cover."""

from __future__ import annotations

from typing import Any

# The resampling methods that give a cell the value of one of the source cells.
_KEEPS_CLASSES = {"nearest", "mode", "min", "max", "med", "q1", "q3"}


def read_color_table(src: Any) -> dict[int, tuple[int, int, int, int]] | None:
    """Return the color table of a raster.

    Args:
        src: The open rasterio dataset.

    Returns:
        The red, green, blue and alpha of each value of the first band, or None when the
        raster has no color table.
    """
    from rasterio.enums import ColorInterp

    if src.colorinterp[0] != ColorInterp.palette:
        return None
    try:
        return src.colormap(1)
    except ValueError:  # The band is marked as a palette, but the file has no colors.
        return None


def write_color_table(dst: Any, table: dict[int, tuple[int, int, int, int]] | None) -> None:
    """Give a new raster the color table of its source.

    A GeoTIFF can only have one for 8-bit or 16-bit unsigned values. For other data types
    this prints a warning.

    Args:
        dst: The rasterio dataset, open for writing.
        table: What ``read_color_table`` returned for the source.
    """
    if table is None:
        return
    if dst.driver == "GTiff" and dst.dtypes[0] not in ("uint8", "uint16"):
        print(f"Warning: a GeoTIFF of type {dst.dtypes[0]} cannot have a color table.")
        return
    dst.write_colormap(1, table)


def warn_about_mixed_classes(table: dict | None, resampling: str) -> None:
    """Print a warning when a method averages values that can be classes.

    Args:
        table: What ``read_color_table`` returned for the source.
        resampling: The name of the resampling method.
    """
    if table is not None and resampling not in _KEEPS_CLASSES:
        print(
            f"Warning: the raster has a color table. If its values are classes, "
            f"'{resampling}' mixes them into others; use 'nearest' or 'mode' then."
        )
