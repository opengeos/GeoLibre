import type { ThirdPartyNotice } from "./third-party-notices";

type NoticeId = ThirdPartyNotice["id"];

interface RawTextModule {
  default: string;
}

interface PackageManifestModule {
  version: string;
}

export interface ThirdPartyTextSources {
  gdalLicense: string;
  gdalVersion: string;
  terrioNotice: string;
  terrioThirdPartyLicense: string;
  terrioVersion: string;
}

export type ThirdPartyTextImporter = () => Promise<ThirdPartyTextSources>;

export interface ThirdPartyTextDocument {
  title: string;
  text: string;
}

export type ThirdPartyLicenseTexts = Record<NoticeId, readonly ThirdPartyTextDocument[]>;

export type ThirdPartyLicenseTextLoadResult =
  | { status: "loaded"; texts: ThirdPartyLicenseTexts }
  | { status: "failed" };

async function importThirdPartyTextSources(): Promise<ThirdPartyTextSources> {
  const [gdalLicense, terrioNotice, terrioThirdPartyLicense, gdalManifest, terrioManifest] =
    await Promise.all([
      import("gdal3.js/LICENSE?raw") as Promise<RawTextModule>,
      import("terrio-crs/NOTICE?raw") as Promise<RawTextModule>,
      import("terrio-crs/LICENSE-THIRD-PARTY.md?raw") as Promise<RawTextModule>,
      import("gdal3.js/package.json") as Promise<PackageManifestModule>,
      import("terrio-crs/package.json") as Promise<PackageManifestModule>,
    ]);

  return {
    gdalLicense: gdalLicense.default,
    gdalVersion: gdalManifest.version,
    terrioNotice: terrioNotice.default,
    terrioThirdPartyLicense: terrioThirdPartyLicense.default,
    terrioVersion: terrioManifest.version,
  };
}

function gdalNotice(version: string): string {
  return [
    `GeoLibre's Georeferencer export uses gdal3.js ${version}, unmodified.`,
    "gdal3.js is licensed under the GNU Lesser General Public License, version 2.1 or later; see LICENSE in this directory.",
    `Source code: https://github.com/bugra9/gdal3.js/tree/v${version}`,
    "",
  ].join("\n");
}

function crsRegistryNotice(version: string): string {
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

/** Load the complete redistributed notices and license texts in a lazy chunk. */
export async function loadThirdPartyLicenseTexts(
  importer: ThirdPartyTextImporter = importThirdPartyTextSources,
): Promise<ThirdPartyLicenseTextLoadResult> {
  try {
    const sources = await importer();
    const registryNotice = crsRegistryNotice(sources.terrioVersion);
    const terrioNotice = {
      title: "licenses/crs-registry/terrio-crs-NOTICE",
      text: sources.terrioNotice,
    };

    return {
      status: "loaded",
      texts: {
        gdal3: [
          {
            title: "licenses/gdal3.js/NOTICE.txt",
            text: gdalNotice(sources.gdalVersion),
          },
          { title: "licenses/gdal3.js/LICENSE", text: sources.gdalLicense },
        ],
        epsg: [
          { title: "licenses/crs-registry/NOTICE.txt", text: registryNotice },
          terrioNotice,
        ],
        esri: [
          { title: "licenses/crs-registry/NOTICE.txt", text: registryNotice },
          terrioNotice,
          {
            title: "licenses/crs-registry/terrio-crs-LICENSE-THIRD-PARTY.md",
            text: sources.terrioThirdPartyLicense,
          },
        ],
      },
    };
  } catch {
    return { status: "failed" };
  }
}
