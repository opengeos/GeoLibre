"""Raster processing worker for 'clip-mask'."""


def main() -> None:
    import json
    import re
    import sys

    import rasterio
    from rasterio.crs import CRS
    from rasterio.mask import mask as rio_mask
    from rasterio.warp import transform_geom

    from geolibre_server.workers.color_table import read_color_table, write_color_table
    from geolibre_server.workers.empty_cells import keep_alpha_band

    params = json.loads(sys.argv[1])
    input_path = params["input_path"]
    output_path = params["output_path"]
    mask_path = params["mask_path"]
    crop = bool(params.get("crop", True))
    all_touched = bool(params.get("all_touched", False))

    with open(mask_path) as f:
        gj = json.load(f)
    gtype = gj.get("type")
    if gtype == "FeatureCollection":
        shapes = [feat["geometry"] for feat in gj.get("features", []) if feat.get("geometry")]
    elif gtype == "Feature":
        shapes = [gj["geometry"]] if gj.get("geometry") else []
    else:
        shapes = [gj]
    if not shapes:
        raise SystemExit("Mask layer has no geometries")

    # Resolve the mask CRS: an explicit GeoJSON ``crs`` member if present, else the
    # GeoJSON default of WGS84 (EPSG:4326).
    mask_crs = CRS.from_epsg(4326)
    crs_member = gj.get("crs")
    if isinstance(crs_member, dict):
        name = str((crs_member.get("properties") or {}).get("name") or "").strip()
        if name:
            # Prefer a full parse (handles OGC URNs, ``EPSG:NNNN``, WKT, PROJ strings)
            # so an arbitrary string ending in digits is not misread as EPSG:<n>.
            try:
                mask_crs = CRS.from_user_input(name)
            except Exception:
                legacy = re.fullmatch(
                    r"(?:urn:(?:x-)?ogc:def:crs:)?epsg:(?:[^:]*:)?(\d+)",
                    name,
                    re.IGNORECASE,
                )
                if legacy:
                    try:
                        mask_crs = CRS.from_epsg(int(legacy.group(1)))
                    except Exception as exc:
                        print(
                            f"Warning: could not parse mask CRS '{name}' "
                            f"({exc}); assuming WGS84 (EPSG:4326)",
                            file=sys.stderr,
                        )
                else:
                    # Consistent with the zones/interpolate sections: warn on a non-empty
                    # name we could not interpret, stay silent for an absent/blank field.
                    print(
                        f"Warning: could not parse mask CRS '{name}'; assuming WGS84 (EPSG:4326)",
                        file=sys.stderr,
                    )

    with rasterio.open(input_path) as src:
        if src.crs is None:
            # Without a raster CRS the mask coordinates cannot be aligned; passing
            # them through would crop in raw raster units. Fail with a clear error.
            raise SystemExit(
                "Input raster has no CRS; clip-by-mask requires a georeferenced raster."
            )
        # rio_mask needs shapes in the raster's CRS; reproject the geometries when
        # the mask CRS differs so a WGS84 mask over a projected raster still works.
        if mask_crs != src.crs:
            shapes = [transform_geom(mask_crs, src.crs, geom) for geom in shapes]
        import numpy as np

        out_masked, out_transform = rio_mask(
            src, shapes, crop=crop, all_touched=all_touched, filled=False
        )
        fill_val = src.nodata if src.nodata is not None else 0
        out_image = np.ma.filled(out_masked, fill_val)
        profile = src.profile.copy()
        # GDAL reads YCbCr (most JPEG rasters) and CMYK as RGB, so the output is neither.
        profile.pop("photometric", None)
        profile.update(
            height=out_image.shape[1],
            width=out_image.shape[2],
            transform=out_transform,
            compress="deflate",
        )
        with rasterio.open(output_path, "w", **profile) as dst:
            write_color_table(dst, read_color_table(src))
            keep_alpha_band(src, dst)
            dst.write(out_image)
            if src.nodata is None:
                valid_mask = (~np.any(np.ma.getmaskarray(out_masked), axis=0)).astype("uint8") * 255
                dst.write_mask(valid_mask)
    print(f"Clipped by {len(shapes)} mask geometry(ies) -> {output_path}")
    print("__GEOLIBRE_CONVERSION_RESULT__" + json.dumps({"output_path": output_path}))


if __name__ == "__main__":
    main()
