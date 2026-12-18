export interface ThirdPartyNotice {
  id: "gdal3" | "epsg" | "esri";
  name: string;
  licenseKey:
    | "about.thirdPartyGdalLicense"
    | "about.thirdPartyEpsgLicense"
    | "about.thirdPartyEsriLicense";
  sourceUrl: string;
  noticeKey:
    | "about.thirdPartyGdalNotice"
    | "about.thirdPartyEpsgNotice"
    | "about.thirdPartyEsriNotice";
}

/** Notices for third-party software and data redistributed with GeoLibre. */
export const THIRD_PARTY_NOTICES: readonly ThirdPartyNotice[] = [
  {
    id: "gdal3",
    name: "gdal3.js",
    licenseKey: "about.thirdPartyGdalLicense",
    sourceUrl: "https://github.com/bugra9/gdal3.js",
    noticeKey: "about.thirdPartyGdalNotice",
  },
  {
    id: "epsg",
    name: "EPSG Geodetic Parameter Dataset",
    licenseKey: "about.thirdPartyEpsgLicense",
    sourceUrl: "https://epsg.org",
    noticeKey: "about.thirdPartyEpsgNotice",
  },
  {
    id: "esri",
    name: "Esri projection-engine-db-doc",
    licenseKey: "about.thirdPartyEsriLicense",
    sourceUrl: "https://github.com/Esri/projection-engine-db-doc",
    noticeKey: "about.thirdPartyEsriNotice",
  },
] as const;
