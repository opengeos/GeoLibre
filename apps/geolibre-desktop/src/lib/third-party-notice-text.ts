// Generated NOTICE texts for redistributed third-party components. The build's
// `thirdPartyLicensePlugin` (vite.config.ts) writes them under `licenses/`, and the
// About dialog shows the same text, so both import it from here.

/**
 * Build the gdal3.js NOTICE shipped at `licenses/gdal3.js/NOTICE.txt`.
 *
 * @param version The bundled gdal3.js version.
 * @returns The notice text.
 */
export function gdal3NoticeText(version: string): string {
  return [
    `GeoLibre's Georeferencer export uses gdal3.js ${version}, unmodified.`,
    "gdal3.js is licensed under the GNU Lesser General Public License, version 2.1 or later; see LICENSE in this directory.",
    `Source code: https://github.com/bugra9/gdal3.js/tree/v${version}`,
    "",
  ].join("\n");
}

/**
 * Build the coordinate system registry NOTICE shipped at
 * `licenses/crs-registry/NOTICE.txt`.
 *
 * @param version The terrio-crs version the registry is generated from.
 * @returns The notice text.
 */
export function crsRegistryNoticeText(version: string): string {
  return [
    `The coordinate system explorer's registry is generated from terrio-crs ${version}.`,
    "It holds a subset of the EPSG Geodetic Parameter Dataset (https://epsg.org), owned by the",
    "International Association of Oil and Gas Producers (IOGP), redistributed under the EPSG Dataset",
    "Terms of Use (https://epsg.org/terms-of-use.html). It is not the EPSG Dataset itself and is not",
    "endorsed by IOGP.",
    "It also holds a subset of Esri's projection engine documentation",
    "(https://github.com/Esri/projection-engine-db-doc), Copyright (c) Esri, under the Apache License 2.0,",
    "modified. The Apache License 2.0 text is in terrio-crs-LICENSE-THIRD-PARTY.md in this directory.",
    "terrio-crs-NOTICE is terrio-crs's own notice for both datasets.",
    "",
  ].join("\n");
}
