"""Raster processing worker for 'hillshade'."""


def main() -> None:
    import json
    import math
    import sys

    import numpy as np
    import rasterio

    params = json.loads(sys.argv[1])
    input_path = params["input_path"]
    output_path = params["output_path"]
    azimuth = float(params.get("azimuth", 315))
    altitude = float(params.get("altitude", 45))
    # Default to 1 only when absent/None; an explicit 0 is honored (flat result).
    _z = params.get("z_factor", 1)
    z_factor = float(1 if _z is None else _z)

    with rasterio.open(input_path) as src:
        elev = src.read(1, masked=True).astype("float64")
        xres, yres = src.res
        if src.crs is not None and src.crs.is_geographic:
            mid_lat = (src.bounds.bottom + src.bounds.top) / 2.0
            lon_scale = max(math.cos(math.radians(mid_lat)), 1e-4)
            xres = xres * 111320.0 * lon_scale
            yres = yres * 111320.0
        profile = src.profile.copy()

    input_invalid = np.ma.getmaskarray(elev) | ~np.isfinite(np.ma.filled(elev, np.nan))
    elev = np.ma.filled(elev, np.nan) * z_factor
    dy, dx = np.gradient(elev, yres, xres)
    slope = np.pi / 2.0 - np.arctan(np.sqrt(dx * dx + dy * dy))
    # `az` is the math-convention angle (counter-clockwise from east), so the
    # aspect must use the same convention, as the browser engine's hillshade does.
    # The compass form atan2(-dx, dy) mirrors the light about the NE-SW axis.
    aspect = np.arctan2(dy, -dx)
    az = np.radians(360.0 - azimuth + 90.0)
    alt = np.radians(altitude)
    shaded = np.sin(alt) * np.sin(slope) + np.cos(alt) * np.cos(slope) * np.cos(az - aspect)
    # Match the GDAL/QGIS convention: clip back-facing (negative) illumination to
    # black and scale [0, 1] -> [0, 255], rather than a symmetric [-1, 1] remap.
    invalid = input_invalid | np.isnan(shaded)
    shaded = np.clip(shaded * 255.0, 0, 255)
    shaded = np.where(invalid, 0, shaded).astype("uint8")

    # Use an explicit validity mask rather than nodata=0 so valid shadow pixels
    # with illumination 0 remain valid data.
    profile.update(dtype="uint8", count=1, nodata=None, compress="deflate")
    with rasterio.open(output_path, "w", **profile) as dst:
        dst.write(shaded, 1)
        dst.write_mask(np.where(invalid, 0, 255).astype("uint8"))
    print(f"Wrote hillshade to {output_path}")
    print("__GEOLIBRE_CONVERSION_RESULT__" + json.dumps({"output_path": output_path}))


if __name__ == "__main__":
    main()
