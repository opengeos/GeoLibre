"""Shared helpers that keep the cells without data of a raster empty in the output."""

from __future__ import annotations

from typing import Any


def keep_alpha_band(src: Any, dst: Any) -> bool:
    """Mark the alpha band of a new raster, as the profile of the source does not say it.

    GDAL only assumes one for an 8-bit RGBA raster. The other bands get the color of the
    source as well, except that a palette band without a color table becomes a gray one.

    Args:
        src: The open rasterio dataset to read.
        dst: The rasterio dataset, open for writing, with the same bands.

    Returns:
        Whether the source has an alpha band.
    """
    from rasterio.enums import ColorInterp

    has_alpha = ColorInterp.alpha in src.colorinterp
    if has_alpha:
        # A band is only a palette when it has a color table, which GDAL knows.
        dst.colorinterp = [
            known if c == ColorInterp.palette else c
            for c, known in zip(src.colorinterp, dst.colorinterp, strict=True)
        ]
    return has_alpha


def write_warped(src: Any, dst: Any, method: Any) -> None:
    """Resample a raster into the grid of another one, and keep its empty cells empty.

    A cell of the output that has no data is marked in the way of the source: with the
    nodata value, or with 0 in the alpha band. A source with neither gets a mask, as the
    cells outside of it would otherwise be 0 like real ones.

    Args:
        src: The open rasterio dataset to read.
        dst: The rasterio dataset to write, open and with as many bands as the source.
        method: The ``rasterio.enums.Resampling`` method.
    """
    import rasterio
    from rasterio.enums import MaskFlags
    from rasterio.vrt import WarpedVRT
    from rasterio.warp import reproject

    has_alpha = keep_alpha_band(src, dst)
    # A VRT only looks at the alpha band when there is one, but reproject() reads the mask.
    masked_alpha = has_alpha and src.mask_flag_enums[0] == [MaskFlags.per_dataset]
    if src.nodata is not None or masked_alpha:
        for band in src.indexes:
            reproject(
                source=rasterio.band(src, band),
                destination=rasterio.band(dst, band),
                resampling=method,
            )
        return
    # Read block by block, so that a large raster does not have to fit in memory. The
    # default tolerance of 0.125 cells puts the values farther off than reproject() does.
    with WarpedVRT(
        src,
        crs=dst.crs,
        transform=dst.transform,
        width=dst.width,
        height=dst.height,
        resampling=method,
        add_alpha=not has_alpha,
        tolerance=0.05,
    ) as vrt:
        for _, window in dst.block_windows(1):
            data = vrt.read(window=window)
            dst.write(data[: dst.count], window=window)
            if not has_alpha:
                dst.write_mask(data[-1] > 0, window=window)
