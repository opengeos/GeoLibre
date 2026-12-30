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


def _opaque(dtype):
    """Return the alpha of an opaque cell in a band of this type, as GDAL has it.

    These are the values that its warper writes with ``add_alpha``.
    """
    return {"uint16": 65535, "int16": 32767}.get(str(dtype), 255)


def _copy_into(method, filled, alphas, nodata):
    """Return a ``merge`` method that records which cells it has written.

    Without a nodata value, ``merge`` itself takes every 0 in its output for a cell that
    no raster has written yet. With one, it takes the values close to it for empty cells
    in a float type. NaN counts as no data here.

    Args:
        method: "first", "last", "min" or "max".
        filled: A boolean array in the shape of the output, set to True for each cell
            that gets a value.
        alphas: The index of the alpha band of each input, or None.
        nodata: The nodata value of the output. Without one, the transparent cells of an
            alpha band are empty.

    Returns:
        A callable for the ``method`` argument of ``rasterio.merge.merge``.
    """
    import numpy as np

    def copy(merged, new, _merged_mask, new_mask, index, roff, coff, **_):
        rows, cols = merged.shape[-2:]
        seen = filled[:, roff : roff + rows, coff : coff + cols]
        values = np.ma.getdata(new)
        take = ~(new_mask | np.isnan(values))
        band = alphas[index]
        if band is not None and nodata is None:
            # GDAL only derives a mask from an unsigned 8-bit or 16-bit alpha band, and
            # not for the alpha band itself.
            take &= (values[band] != 0) & ~np.isnan(values[band])
        # An opaque cell has the alpha 255 in an 8-bit raster, but 65535 in a 16-bit one.
        # Where the output has no alpha there, the band is data like the others.
        if band is not None and band == alphas[0] and _opaque(merged.dtype) != _opaque(new.dtype):
            factor = _opaque(merged.dtype) / _opaque(new.dtype)
            values = values.astype(merged.dtype)
            values[band] = np.rint(values[band] * factor)
        if method == "first":
            take &= ~seen
        elif method == "min":
            take &= ~seen | (values < merged)
        elif method == "max":
            take &= ~seen | (values > merged)
        np.copyto(merged, values, where=take, casting="unsafe")
        seen |= take

    return copy


def _same_nodata(a, b):
    """Return whether two nodata values, either of which can be None, are the same."""
    return a == b or (a is not None and b is not None and a != a and b != b)


def _format_nodata(value):
    """Return a nodata value as text, without the ``.0`` that rasterio adds."""
    is_whole = isinstance(value, float) and value.is_integer() and abs(value) < 1e16
    return str(int(value) if is_whole else value)


def _free_nodata(mosaic, filled, nodata, candidates):
    """Return a nodata value that no cell with data holds.

    Args:
        mosaic: The merged bands.
        filled: A boolean array of the same shape, True for each cell with data.
        nodata: The preferred nodata value.
        candidates: Other nodata values to try first, such as those of the inputs.

    Returns:
        ``nodata`` if it is free, else another value of the type of ``mosaic``, or None
        if there is none.
    """
    import numpy as np

    dtype = mosaic.dtype

    def is_free(value):
        # In the type of the raster: -3.4028234663852886e38 is not a float32.
        cell = np.array(value).astype(dtype)
        return not any(((b == cell) & f).any() for b, f in zip(mosaic, filled, strict=True))

    if nodata != nodata or is_free(nodata):
        return nodata
    if dtype.kind == "f":
        # NaN counts as no data in the inputs, so no cell with data holds it.
        return float("nan")
    if dtype.kind == "c":
        # A complex_int16 raster is also read as this, and it has no NaN.
        return None
    limits = np.iinfo(dtype)
    for value in (*candidates, limits.max, limits.min, 2**53):
        if value is None or value != value or value != int(value):
            continue
        # It is written by way of a double, which is only exact up to 2**53.
        value = int(value)
        if limits.min <= value <= limits.max and abs(value) <= 2**53 and is_free(value):
            return value
    if dtype.itemsize > 2:
        return None
    used = np.zeros(limits.max - limits.min + 1, dtype=bool)
    for band, has_data in zip(mosaic, filled, strict=True):
        used[np.unique(band[has_data]).astype("int64") - limits.min] = True
    free = np.flatnonzero(~used)
    return int(free[-1]) + limits.min if free.size else None


def main() -> None:
    import contextlib
    import json
    import math
    import sys

    import numpy as np
    import rasterio
    from rasterio.enums import ColorInterp
    from rasterio.merge import merge

    from geolibre_server.workers.color_table import read_color_table, write_color_table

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
        # The type of the first raster cannot hold all values of the others: 300 from a
        # 16-bit raster would become 44 in an 8-bit mosaic.
        dtypes = list(dict.fromkeys(d for s in sources for d in s.dtypes))
        # NumPy has no complex type of 16-bit whole numbers; rasterio reads complex64 then.
        dtype = np.result_type(*("complex64" if d == "complex_int16" else d for d in dtypes))
        if len(dtypes) > 1:
            print(f"The rasters have different data types ({', '.join(dtypes)}); using {dtype}.")
            if dtype.kind in "fc" and {"int64", "uint64"} & set(dtypes):
                print(f"Warning: {dtype} rounds whole numbers above 2**53.")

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
        filled = None
        alphas = [
            g.colorinterp.index(ColorInterp.alpha) if ColorInterp.alpha in g.colorinterp else None
            for g in grids
        ]
        # For a float type, merge treats values close to the nodata value (np.isclose) as
        # empty, so it would drop such cells of an input.
        # Where the nodata values differ, a cell with data can hold that of the output.
        other_nodata = [s.nodata for s in sources if not _same_nodata(s.nodata, base_nodata)]
        if base_nodata is None or other_nodata or len(dtypes) > 1 or dtype.kind in "fc":
            filled = np.zeros((base_count, rows, cols), dtype=bool)
        mosaic, out_transform = merge(
            grids,
            bounds=aligned_bounds,
            res=(xres, yres),
            dtype=dtype,
            method=method if filled is None else _copy_into(method, filled, alphas, base_nodata),
        )
        if base_nodata is None and np.issubdtype(mosaic.dtype, np.floating):
            mosaic[~filled] = np.nan
            if alphas[0] is not None:
                # NaN is not a transparency; 0 is.
                mosaic[alphas[0]][~filled[alphas[0]]] = 0
        nodata = base_nodata
        if other_nodata:
            if base_nodata is not None:
                nodata = _free_nodata(mosaic, filled, base_nodata, other_nodata)
                if nodata is not None and not _same_nodata(nodata, base_nodata):
                    mosaic[~filled] = nodata
            if nodata is None:
                result = "the output has none and masks its empty cells"
                if base_nodata is not None and (filled != filled[0]).any():
                    # A GeoTIFF has one mask for all bands.
                    result += ", but not those with data in another band"
            else:
                result = f"output nodata will be {_format_nodata(nodata)}"
                if not _same_nodata(nodata, base_nodata):
                    result += (
                        f", since there are cells with the value {_format_nodata(base_nodata)}"
                    )
            values = " vs ".join(dict.fromkeys(map(_format_nodata, [base_nodata, *other_nodata])))
            print(f"Warning: inputs have different nodata values ({values}); {result}.")
        profile = sources[0].profile.copy()
        profile["nodata"] = nodata
        # GDAL reads YCbCr (most JPEG rasters) and CMYK as RGB, so the output is neither.
        profile.pop("photometric", None)
        colorinterp = sources[0].colorinterp
        tables = [read_color_table(s) for s in sources]
        table = tables[0]
        # Compare the colors without their alpha. A GeoTIFF does not store it: GDAL reads 0
        # for the nodata value and 255 for the others, so rasters with the same table can
        # differ in it. Skip black, which GDAL adds for the unused values: a table has 256
        # colors in an 8-bit GeoTIFF and 65536 in a 16-bit one.
        colors = [{v: c[:3] for v, c in (t or {}).items() if any(c[:3])} for t in tables]
        if any(c != colors[0] for c in colors):
            print("Warning: the rasters do not all have the same color table; the output has none.")
            table = None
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
    # Rasters of one type keep it, also complex_int16, which rasterio reads as complex64.
    if len(dtypes) > 1:
        profile["dtype"] = dtype
    with rasterio.open(output_path, "w", **profile) as dst:
        write_color_table(dst, table)
        if base_nodata is None and alphas[0] is not None:
            # The profile does not say which band is alpha, and GDAL only assumes one
            # for an 8-bit RGBA raster. A band without a color table is not a palette.
            dst.colorinterp = [
                ColorInterp.gray if table is None and c == ColorInterp.palette else c
                for c in colorinterp
            ]
        dst.write(mosaic)
        # Without a nodata value, only a mask can mark the empty cells. GDAL derives one
        # from an 8-bit or 16-bit unsigned alpha band. The mask is shared by all bands, so
        # a cell with data in any band stays valid.
        has_alpha_mask = (
            base_nodata is None and alphas[0] is not None and dtype in ("uint8", "uint16")
        )
        if nodata is None and not has_alpha_mask and not filled.all():
            dst.write_mask(filled.any(axis=0).astype("uint8") * np.uint8(255))
    print(f"Merged {len(paths)} rasters (method={method}) -> {output_path}")
    print("__GEOLIBRE_CONVERSION_RESULT__" + json.dumps({"output_path": output_path}))


if __name__ == "__main__":
    main()
