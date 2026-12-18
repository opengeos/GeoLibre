# Third-party licenses

GeoLibre is MIT licensed. The following notices and license texts cover software
and data redistributed with the app, plus the terms for services it loads at run
time.

## gdal3.js

The Georeferencer's GeoTIFF/COG export uses an unmodified copy of
[gdal3.js](https://github.com/bugra9/gdal3.js), licensed under the
[GNU LGPL, version 2.1 or later](https://github.com/bugra9/gdal3.js/blob/master/LICENSE).
Its JavaScript loader is included in GeoLibre builds; its WebAssembly and data
files are fetched from jsDelivr when you export. Every build carries the license
and a link to the exact source version at `licenses/gdal3.js/`.

## Coordinate system registry

The coordinate system explorer's registry is generated from
[terrio-crs](https://www.npmjs.com/package/terrio-crs). It includes a subset of
the [EPSG Geodetic Parameter Dataset](https://epsg.org), owned by the
International Association of Oil and Gas Producers (IOGP) and redistributed
under the [EPSG Dataset Terms of Use](https://epsg.org/terms-of-use.html). The
registry is not the EPSG Dataset itself and is not endorsed by IOGP.

The registry also includes a modified subset of
[Esri projection-engine-db-doc](https://github.com/Esri/projection-engine-db-doc),
Copyright (c) Esri, under the Apache License 2.0. Every build carries the
registry notice, the terrio-crs notice, and the third-party license text at
`licenses/crs-registry/`.

## Mapbox GL JS

Mapbox GL JS is not included in GeoLibre. When you choose a Mapbox map, your
browser loads it directly from Mapbox's CDN, and its use is subject to the
[Mapbox Terms of Service](https://www.mapbox.com/legal/tos/).
