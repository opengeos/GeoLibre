"""Raster processing worker for 'resample'."""


def main() -> None:
    import json
    import math
    import sys

    import rasterio
    from rasterio.transform import from_origin
    from rasterio.warp import Resampling

    from geolibre_server.workers.color_table import (
        read_color_table,
        warn_about_mixed_classes,
        write_color_table,
    )
    from geolibre_server.workers.empty_cells import write_warped

    params = json.loads(sys.argv[1])
    input_path = params["input_path"]
    output_path = params["output_path"]
    resolution = float(params.get("resolution", 0) or 0)
    if not math.isfinite(resolution) or resolution <= 0:
        raise SystemExit("Target pixel size (resolution) must be > 0")
    resampling_name = str(params.get("resampling", "bilinear"))
    if not hasattr(Resampling, resampling_name):
        raise SystemExit(f"Unsupported resampling method: {resampling_name}")
    method = getattr(Resampling, resampling_name)

    max_pixels = 250_000_000
    with rasterio.open(input_path) as src:
        # Sorted, because bounds.top is the edge where the rows start, and that is
        # the southern one in a south-up raster.
        left, right = sorted((src.bounds.left, src.bounds.right))
        bottom, top = sorted((src.bounds.bottom, src.bounds.top))
        width = max(1, int(math.ceil((right - left) / resolution - 1e-9)))
        height = max(1, int(math.ceil((top - bottom) / resolution - 1e-9)))
        if width * height > max_pixels:
            raise SystemExit(
                f"Target resolution {resolution} produces {width}x{height} pixels "
                f"(limit {max_pixels}); increase the resolution."
            )
        transform = from_origin(left, top, resolution, resolution)
        profile = src.profile.copy()
        # GDAL reads YCbCr (most JPEG rasters) and CMYK as RGB, so the output is neither.
        profile.pop("photometric", None)
        profile.update(transform=transform, width=width, height=height, compress="deflate")
        table = read_color_table(src)
        warn_about_mixed_classes(table, resampling_name)
        with rasterio.open(output_path, "w", **profile) as dst:
            write_color_table(dst, table)
            write_warped(src, dst, method)
    print(f"Resampled to {resolution} units/pixel ({width}x{height}) -> {output_path}")
    print("__GEOLIBRE_CONVERSION_RESULT__" + json.dumps({"output_path": output_path}))


if __name__ == "__main__":
    main()
