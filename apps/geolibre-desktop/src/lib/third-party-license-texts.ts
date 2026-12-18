import { crsRegistryNoticeText, gdal3NoticeText } from "./third-party-notice-text";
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

/** Load the complete redistributed notices and license texts in a lazy chunk. */
export async function loadThirdPartyLicenseTexts(
  importer: ThirdPartyTextImporter = importThirdPartyTextSources,
): Promise<ThirdPartyLicenseTextLoadResult> {
  try {
    const sources = await importer();
    return {
      status: "loaded",
      texts: {
        gdal3: [
          {
            title: "licenses/gdal3.js/NOTICE.txt",
            text: gdal3NoticeText(sources.gdalVersion),
          },
          { title: "licenses/gdal3.js/LICENSE", text: sources.gdalLicense },
        ],
        // The registry NOTICE and terrio-crs NOTICE cover both the EPSG and Esri
        // subsets; show them once, under EPSG, and the Apache text under Esri.
        epsg: [
          {
            title: "licenses/crs-registry/NOTICE.txt",
            text: crsRegistryNoticeText(sources.terrioVersion),
          },
          { title: "licenses/crs-registry/terrio-crs-NOTICE", text: sources.terrioNotice },
        ],
        esri: [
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
