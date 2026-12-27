"""Raster processing worker for 'mosaic'."""


def _north_up(src, stack):
    """Return ``src``, or a copy of it whose rows run south and cols run east.

    ``merge`` only works with that layout. The cells are copied in reverse order rather
    than read through a ``WarpedVRT``, which rounds 64-bit integers to doubles and
    ignores their nodata value.

    Args:
        src: The open rasterio dataset.
        stack: The ``contextlib.ExitStack`` that closes and deletes the copy.

    Returns:
        ``src`` itself, or a temporary dataset with the same bands and mask.
    """
    import tempfile
    from pathlib import Path

    import rasterio
    from rasterio.enums import MaskFlags
    from rasterio.transform import from_origin

    a, b, _, d, e, _ = src.transform[:6]
    if b != 0 or d != 0 or (a > 0 and e < 0):
        return src
    left, top = min(src.bounds.left, src.bounds.right), max(src.bounds.bottom, src.bounds.top)
    rows = slice(None, None, -1 if e > 0 else 1)
    cols = slice(None, None, -1 if a < 0 else 1)
    # On disk, since merge needs the memory for its output.
    path = Path(stack.enter_context(tempfile.TemporaryDirectory())) / "north_up.tif"
    with rasterio.open(
        path,
        "w",
        driver="GTiff",
        width=src.width,
        height=src.height,
        count=src.count,
        dtype=src.dtypes[0],
        crs=src.crs,
        transform=from_origin(left, top, *src.res),
        nodata=src.nodata,
        BIGTIFF="IF_SAFER",
    ) as copy:
        copy.colorinterp = src.colorinterp
        for band in src.indexes:
            copy.write(src.read(band)[rows, cols], band)
        # A mask can come with a nodata value, and then rasterio reads the mask.
        flags = src.mask_flag_enums[0]
        if MaskFlags.per_dataset in flags and MaskFlags.alpha not in flags:
            copy.write_mask(src.dataset_mask()[rows, cols])
    return stack.enter_context(rasterio.open(path))


def main() -> None:
    import contextlib
    import json
    import sys

    import rasterio
    from rasterio.merge import merge

    params = json.loads(sys.argv[1])
    input_path = params["input_path"]
    output_path = params["output_path"]
    method = str(params.get("method", "first")).lower()
    allowed = {"first", "last", "min", "max"}
    if method not in allowed:
        raise SystemExit(f"Unsupported merge method: {method} (use {sorted(allowed)})")

    paths = [input_path]
    for key in ("raster_2", "raster_3", "raster_4", "raster_5"):
        extra = str(params.get(key, "") or "").strip()
        if extra:
            paths.append(extra)
    if len(paths) < 2:
        raise SystemExit("Mosaic needs at least two rasters")

    # Open inside the try so a failure on a later path still closes the handles
    # opened before it (a list comprehension would raise before ``finally`` is set).
    sources = []
    copies = contextlib.ExitStack()
    try:
        for p in paths:
            sources.append(rasterio.open(p))
        base_crs = sources[0].crs
        if base_crs is None:
            raise SystemExit("First raster has no CRS; mosaic requires georeferenced inputs.")
        base_nodata = sources[0].nodata
        base_count = sources[0].count
        for s in sources[1:]:
            if s.crs != base_crs:
                raise SystemExit("All rasters must share the same CRS; reproject them first.")
            if s.count != base_count:
                # merge would otherwise raise an opaque ValueError mid-run; give a
                # clear message (e.g. a 3-band RGB tile mixed with a 1-band DEM).
                raise SystemExit(
                    f"All rasters must have the same band count; one has {s.count} "
                    f"but the first has {base_count}."
                )
            if s.nodata != base_nodata:
                # merge masks each input by its own nodata, but the output header
                # carries only the first source's value; warn so a mixed-nodata
                # mosaic isn't silently mislabeled.
                print(
                    f"Warning: inputs have different nodata values "
                    f"({base_nodata} vs {s.nodata}); output nodata will be {base_nodata}."
                )
        import math

        grids = [_north_up(s, copies) for s in sources]
        xres, yres = sources[0].res
        min_x = min(g.bounds.left for g in grids)
        min_y = min(g.bounds.bottom for g in grids)
        max_x = max(g.bounds.right for g in grids)
        max_y = max(g.bounds.top for g in grids)
        # Align outer edges outward to whole pixels so the union footprint is
        # never truncated when total span is not an exact multiple of pixel size.
        cols = max(1, int(math.ceil((max_x - min_x) / xres - 1e-9)))
        rows = max(1, int(math.ceil((max_y - min_y) / yres - 1e-9)))
        aligned_bounds = (min_x, max_y - rows * yres, min_x + cols * xres, max_y)
        mosaic, out_transform = merge(
            grids,
            bounds=aligned_bounds,
            res=(xres, yres),
            method=method,
        )
        profile = sources[0].profile.copy()
    finally:
        copies.close()
        for s in sources:
            s.close()

    profile.update(
        height=mosaic.shape[1],
        width=mosaic.shape[2],
        transform=out_transform,
        compress="deflate",
    )
    with rasterio.open(output_path, "w", **profile) as dst:
        dst.write(mosaic)
    print(f"Merged {len(paths)} rasters (method={method}) -> {output_path}")
    print("__GEOLIBRE_CONVERSION_RESULT__" + json.dumps({"output_path": output_path}))


if __name__ == "__main__":
    main()
