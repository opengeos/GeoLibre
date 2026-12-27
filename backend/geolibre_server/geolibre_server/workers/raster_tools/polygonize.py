"""Raster processing worker for 'polygonize'."""


def main() -> None:
    import json
    import math
    import sys

    import numpy as np
    import rasterio
    from rasterio.features import shapes as rio_shapes

    params = json.loads(sys.argv[1])
    input_path = params["input_path"]
    output_path = params["output_path"]
    band = int(params.get("band", 1))
    connectivity = int(params.get("connectivity", 4))
    field = str(params.get("field", "value"))

    with rasterio.open(input_path) as src:
        arr = src.read(band)
        # A raster can hold NaN or infinity without declaring it as nodata. JSON has
        # neither, so such a polygon would make the whole file unreadable.
        valid = (src.read_masks(band) > 0) & np.isfinite(arr)
        transform = src.transform
        crs = src.crs

    if np.issubdtype(arr.dtype, np.floating):
        print(
            "Warning: only neighboring cells with the same value (within float "
            "rounding) are merged, so a float band can give one polygon per cell. "
            "Polygonize is best suited to categorical rasters; reclassify a continuous "
            "one first."
        )

    def _outer_ring_area(geom):
        # Shoelace area of the exterior ring, holes ignored: a polygon's exterior
        # encloses every island sitting in its holes, so it is always larger.
        # Coordinates are taken relative to the first vertex: raw projected values
        # (UTM northings near 4e6) would cancel most digits in the cross-products.
        ring = geom["coordinates"][0]
        x_origin, y_origin = ring[0]
        total = 0.0
        for (x0, y0), (x1, y1) in zip(ring, ring[1:]):
            total += (x0 - x_origin) * (y1 - y_origin) - (x1 - x_origin) * (y0 - y_origin)
        return abs(total) / 2.0

    features = []
    overflowed = 0
    for geom, value in rio_shapes(arr, mask=valid, connectivity=connectivity, transform=transform):
        # GDAL before 3.12.1 polygonizes float64 in a float32 buffer, where a very large
        # value (an undeclared -1.7e308 nodata, say) turns into infinity.
        if not math.isfinite(value):
            overflowed += 1
            continue
        features.append({"type": "Feature", "properties": {field: value}, "geometry": geom})
    # GDAL emits a region once the scan finishes it, so a large polygon lands after
    # the small islands in its holes. Map renderers (MapLibre included) draw an
    # antialiased edge along every ring, holes too, so a container drawn last
    # paints its hole edges over one-pixel islands and they vanish when zoomed out
    # (issue #3335). Largest first keeps every enclosed region drawn on top.
    features.sort(key=lambda feature: _outer_ring_area(feature["geometry"]), reverse=True)
    fc = {"type": "FeatureCollection", "features": features}
    if crs is not None:
        epsg = crs.to_epsg()
        if epsg and epsg != 4326:
            fc["crs"] = {
                "type": "name",
                "properties": {"name": f"urn:ogc:def:crs:EPSG::{epsg}"},
            }
        elif epsg is None:
            fc["crs"] = {"type": "name", "properties": {"name": crs.to_wkt()}}
    with open(output_path, "w") as f:
        json.dump(fc, f)
    if overflowed:
        print(
            f"Warning: left out {overflowed} polygon(s) whose value is too large for the "
            "32-bit floats of the installed GDAL."
        )
    print(f"Polygonized into {len(features)} feature(s) -> {output_path}")
    print("__GEOLIBRE_CONVERSION_RESULT__" + json.dumps({"output_path": output_path}))


if __name__ == "__main__":
    main()
