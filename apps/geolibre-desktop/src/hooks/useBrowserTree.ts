import {
  layerLibraryEntryNeedsLocalFile,
  useAppStore,
  type LayerLibraryEntry,
} from "@geolibre/core";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  listAllServices,
  readUserServices,
  SERVICE_LIBRARY_CHANGED_EVENT,
  type ServiceLibraryEntry,
} from "../components/layout/add-data/service-library";
import {
  POSTGRES_CONNECTIONS_CHANGED_EVENT,
  readSavedPostgresConnections,
  savedPostgresConnectionLabel,
} from "../lib/saved-postgres-connections";
import {
  MSSQL_CONNECTIONS_CHANGED_EVENT,
  mssqlConnectionLabel,
  readSavedMssqlConnections,
} from "../lib/saved-mssql-connections";
import {
  folderLabel,
  PINNED_FOLDERS_CHANGED_EVENT,
  readPinnedFolders,
} from "../lib/browser-folders";
import { FAVORITES_CHANGED_EVENT, readBrowserFavorites } from "../lib/browser-favorites";
import { IS_MAS_BUILD } from "../lib/build-flags";
import { isDesktopRuntime } from "../lib/is-mobile";
import { buildBrowserTree, type BrowserNode } from "../lib/browser-tree";

export interface BrowserTreeState {
  /** The section/category/leaf tree for the panel to render. */
  tree: BrowserNode[];
  /** Looks a saved-service entry up by id, for the applier. */
  serviceById: (id: string) => ServiceLibraryEntry | undefined;
  /** Ids of currently-favorited nodes, for the star fill state. */
  favoriteIds: Set<string>;
  /** Looks a saved Layer Library entry up by id, for the re-add path. */
  libraryLayerById: (id: string) => LayerLibraryEntry | undefined;
}

/**
 * Assembles the Browser panel's tree from live inputs: the saved-service
 * library (built-in presets, deployment services, and the user's localStorage
 * entries), the store's recent-projects list, and the store's Layer Library (My Data).
 *
 * The saved-service library is not a reactive store, so it is re-read whenever
 * {@link SERVICE_LIBRARY_CHANGED_EVENT} fires: a service saved from the Add
 * Data dialog appears in the (still-mounted) panel straight away.
 *
 * @returns The tree plus by-id lookups (saved service, saved layer) for the
 *   one-click add paths.
 */
export function useBrowserTree(): BrowserTreeState {
  const { t } = useTranslation();
  const recentProjects = useAppStore((s) => s.recentProjects);
  // The Layer Library IS a reactive store slice (unlike the localStorage-backed
  // services/folders/favorites below), so My Data refreshes the moment a layer
  // is saved, renamed, or deleted.
  const layerLibrary = useAppStore((s) => s.layerLibrary);
  const deploymentLayerLibrary = useAppStore((s) => s.deploymentLayerLibrary);
  const deploymentLayerLibraryStatus = useAppStore((s) => s.deploymentLayerLibraryStatus);
  const servicesLabel = t("browser.services");
  const recentLabel = t("browser.recent");
  const databasesLabel = t("browser.databases");
  const postgresqlLabel = t("browser.postgresql");
  const filesLabel = t("browser.files");
  const favoritesLabel = t("browser.favorites");
  const myDataLabel = t("browser.myData");
  const sharedLayersLabel = t("browser.sharedLayers");
  const loadingSharedLayersLabel = t("browser.loadingSharedLayers");
  const sharedLayersLoadFailedLabel = t("browser.sharedLayersLoadFailed");
  const sqlServerLabel = t("browser.sqlServer");

  // Saved connections are not a reactive store (localStorage on the web, an
  // in-memory cache over the OS credential store on desktop), so re-read them
  // when one is added/removed — otherwise a connection saved from the Add Data
  // dialog wouldn't appear until the (still-mounted) panel is reopened. The
  // pinned folders are the same story (see the Files section below).
  const [connectionsRevision, setConnectionsRevision] = useState(0);
  const [mssqlRevision, setMssqlRevision] = useState(0);
  const [foldersRevision, setFoldersRevision] = useState(0);
  const [favoritesRevision, setFavoritesRevision] = useState(0);
  const [servicesRevision, setServicesRevision] = useState(0);
  useEffect(() => {
    const bumpConnections = () => setConnectionsRevision((n) => n + 1);
    const bumpFolders = () => setFoldersRevision((n) => n + 1);
    const bumpFavorites = () => setFavoritesRevision((n) => n + 1);
    const bumpMssql = () => setMssqlRevision((n) => n + 1);
    const bumpServices = () => setServicesRevision((n) => n + 1);
    window.addEventListener(POSTGRES_CONNECTIONS_CHANGED_EVENT, bumpConnections);
    window.addEventListener(PINNED_FOLDERS_CHANGED_EVENT, bumpFolders);
    window.addEventListener(FAVORITES_CHANGED_EVENT, bumpFavorites);
    window.addEventListener(MSSQL_CONNECTIONS_CHANGED_EVENT, bumpMssql);
    window.addEventListener(SERVICE_LIBRARY_CHANGED_EVENT, bumpServices);
    return () => {
      window.removeEventListener(POSTGRES_CONNECTIONS_CHANGED_EVENT, bumpConnections);
      window.removeEventListener(PINNED_FOLDERS_CHANGED_EVENT, bumpFolders);
      window.removeEventListener(FAVORITES_CHANGED_EVENT, bumpFavorites);
      window.removeEventListener(MSSQL_CONNECTIONS_CHANGED_EVENT, bumpMssql);
      window.removeEventListener(SERVICE_LIBRARY_CHANGED_EVENT, bumpServices);
    };
  }, []);

  return useMemo(() => {
    const services = listAllServices(readUserServices());
    const byId = new Map(services.map((entry) => [entry.id, entry]));
    // Keep both engine groups visible on supported builds, including when a
    // saved list is empty so each group retains its own "New connection" (＋).
    // The Mac App Store build cannot run the local processing sidecar, so it
    // passes undefined for both inputs and omits the whole Databases section.
    const databaseConnections = IS_MAS_BUILD
      ? undefined
      : readSavedPostgresConnections().map((connectionString) => ({
          connectionString,
          label: savedPostgresConnectionLabel(connectionString),
        }));
    const mssqlConnections = IS_MAS_BUILD
      ? undefined
      : readSavedMssqlConnections().map((profile) => ({
          id: profile.id,
          label: mssqlConnectionLabel(profile, t),
        }));
    // The Files section is desktop-only: directory reading uses the fs plugin's
    // readDir, which only works within the scope the OS folder dialog grants, so
    // the section lists the user's pinned folders (localStorage, MRU-first) that
    // were added via the picker. iOS and Android have no folder picker, so the
    // section (and its Add folder action) is hidden there.
    const files = isDesktopRuntime()
      ? {
          folders: readPinnedFolders().map((path) => ({
            path,
            label: folderLabel(path),
          })),
        }
      : undefined;
    const favorites = readBrowserFavorites();
    // A deleted built-in keeps its saved favorite (restoring the preset brings
    // the shortcut back) but is not shown while the preset is hidden.
    const visibleFavorites = favorites.filter(
      (fav) => !(fav.kind === "service" && fav.builtin && !byId.has(fav.serviceId ?? "")),
    );
    const layerLibraryById = new Map<string, LayerLibraryEntry>();
    for (const entry of layerLibrary) layerLibraryById.set(entry.id, entry);
    // Deployment entries use the `deployment:` prefix and take precedence if an
    // imported user entry somehow reused a matching id.
    for (const entry of deploymentLayerLibrary) layerLibraryById.set(entry.id, entry);
    const entryDescription = (entry: LayerLibraryEntry): string | undefined => {
      const title = entry.descriptiveMetadata?.title?.trim();
      if (title && title !== entry.name) return title;
      const abstract = entry.descriptiveMetadata?.abstract?.trim();
      return abstract || undefined;
    };
    return {
      tree: buildBrowserTree({
        services,
        recentProjects,
        databaseConnections,
        mssqlConnections,
        files,
        favorites: visibleFavorites,
        deploymentLibraryLayers: deploymentLayerLibrary.map((entry) => ({
          id: entry.id,
          name: entry.name,
          description: entryDescription(entry),
          needsLocalFile: layerLibraryEntryNeedsLocalFile(entry),
        })),
        deploymentLibraryStatus: deploymentLayerLibraryStatus,
        libraryLayers: layerLibrary.map((entry) => ({
          id: entry.id,
          name: entry.name,
          description: entryDescription(entry),
          needsLocalFile: layerLibraryEntryNeedsLocalFile(entry),
        })),
        sectionLabels: {
          services: servicesLabel,
          postgresql: postgresqlLabel,
          recent: recentLabel,
          databases: databasesLabel,
          sqlServer: sqlServerLabel,
          files: filesLabel,
          favorites: favoritesLabel,
          myData: myDataLabel,
          sharedLayers: sharedLayersLabel,
          loadingSharedLayers: loadingSharedLayersLabel,
          sharedLayersLoadFailed: sharedLayersLoadFailedLabel,
        },
      }),
      serviceById: (id: string) => byId.get(id),
      favoriteIds: new Set(favorites.map((fav) => fav.id)),
      libraryLayerById: (id: string) => layerLibraryById.get(id),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- revision counters invalidate this memo when localStorage-backed browser registries change
  }, [
    recentProjects,
    layerLibrary,
    deploymentLayerLibrary,
    deploymentLayerLibraryStatus,
    servicesLabel,
    recentLabel,
    databasesLabel,
    postgresqlLabel,
    filesLabel,
    favoritesLabel,
    myDataLabel,
    sharedLayersLabel,
    loadingSharedLayersLabel,
    sharedLayersLoadFailedLabel,
    sqlServerLabel,
    connectionsRevision,
    mssqlRevision,
    foldersRevision,
    favoritesRevision,
    servicesRevision,
    t,
  ]);
}
