import { projectPathLabel, useAppCapability, useAppStore } from "@geolibre/core";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@geolibre/ui";
import {
  AppWindow,
  Archive,
  Bookmark,
  BookOpen,
  Copy,
  ExternalLink,
  FileCode2,
  FileInput,
  FileOutput,
  FilePen,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  HardDriveDownload,
  History,
  Images,
  Import,
  Layers,
  LayoutGrid,
  Link2,
  Package,
  PackageOpen,
  Palette,
  Printer,
  Save,
  SaveAll,
  Share2,
  Users,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { useDesktopSettingsStore } from "../../../hooks/useDesktopSettings";
import { projectMenuItemCapability } from "../../../lib/deployment-gates";
import { isMenuItemVisible } from "../../../lib/ui-profile";
import type { ShareHostStatus } from "../../../lib/share-geolibre";
import { CapabilityNotice, capabilityNoticeId, useCapabilityReason } from "./CapabilityNotice";
import { formatRecentProjectTime, type ToolbarChrome } from "./constants";
import { useMapCapabilities } from "../../../hooks/useMapCapabilities";

// aria-describedby targets for the "sharing server unavailable" explanation.
const SHARE_UNAVAILABLE_ID = "project-menu-share-unavailable";
const GALLERY_UNAVAILABLE_ID = "project-menu-gallery-unavailable";
// …and for the "your role does not allow this" explanations. One per privilege,
// not per item: the four save entries share a reason, and aria-describedby may
// name an id the element does not own.
const SAVE_DENIED_ID = "project-menu-save-denied";
const SHARE_DENIED_ID = "project-menu-share-denied";
const EXPORT_DATA_DENIED_ID = "project-menu-export-data-denied";
const EXPORT_IMAGE_DENIED_ID = "project-menu-export-image-denied";

interface ProjectMenuProps {
  chrome: ToolbarChrome;
  collaborationEnabled: boolean;
  /**
   * Availability of the configured share host. `disabled` hides Share and the
   * Project Gallery (the deployment turned sharing off); `invalid` leaves them
   * visible but disabled with a reason, so a broken configuration is discoverable
   * rather than silently missing.
   */
  shareHostStatus: ShareHostStatus;
  onNewProject: () => void;
  onNewWindow?: () => void;
  onOpenFromFile: () => void;
  onOpenFromFileInNewWindow?: () => void;
  onOpenFromUrl: () => void;
  onOpenGallery: () => void;
  onImportQgisProject: () => void;
  onImportArcgisProject: () => void;
  onImportLayerStyles: () => void;
  onOpenRecent: (path: string) => void;
  onOpenRecentInNewWindow?: (path: string) => void;
  onOpenHistory: () => void;
  onSave: () => void;
  onSaveAs: () => void;
  onSaveLayerEdits?: () => void;
  onDuplicate?: () => void;
  onSaveAsTemplate?: () => void;
  onShare: () => void;
  onExportHtml: () => void;
  /** Export as lightweight HTML (#3813); omitted where the page cannot load its CDN scripts. */
  onExportLightweightHtml?: () => void;
  /** Portable snapshot folder; desktop only. */
  onExportPortableSnapshot?: () => void;
  onExportLayerStyles: () => void;
  onExportLayers: () => void;
  onExportGeojsonZip?: () => void;
  onExportFeatureImages?: () => void;
  onCollaborate: () => void;
  onPrintLayout: () => void;
  onOpenOfflineBasemap: () => void;
  onOpenOfflineDataPackage?: () => void;
}

/** The Project menu: new/open/save/share, recent projects, print, and storymap. */
export function ProjectMenu({
  chrome,
  collaborationEnabled,
  shareHostStatus,
  onNewProject,
  onNewWindow,
  onOpenFromFile,
  onOpenFromFileInNewWindow,
  onOpenFromUrl,
  onOpenGallery,
  onImportQgisProject,
  onImportArcgisProject,
  onImportLayerStyles,
  onOpenRecent,
  onOpenRecentInNewWindow,
  onOpenHistory,
  onSave,
  onSaveAs,
  onSaveLayerEdits,
  onDuplicate,
  onSaveAsTemplate,
  onShare,
  onExportHtml,
  onExportLightweightHtml,
  onExportPortableSnapshot,
  onExportLayerStyles,
  onExportLayers,
  onExportGeojsonZip,
  onExportFeatureImages,
  onCollaborate,
  onPrintLayout,
  onOpenOfflineBasemap,
  onOpenOfflineDataPackage,
}: ProjectMenuProps) {
  const { t } = useTranslation();
  const projectPath = useAppStore((s) => s.projectPath);
  // The offline-region export walks the basemap's style document to collect the
  // tiles it needs, so it depends on the Style Spec rather than on the renderer.
  const capabilities = useMapCapabilities();
  const recentProjects = useAppStore((s) => s.recentProjects);
  const forgetRecentProject = useAppStore((s) => s.forgetRecentProject);
  const clearRecentProjects = useAppStore((s) => s.clearRecentProjects);
  const setStorymapPanelOpen = useAppStore((s) => s.setStorymapPanelOpen);
  const deploymentCapabilities = useAppStore((s) => s.deploymentCapabilities);
  const uiProfile = useDesktopSettingsStore((s) => s.desktopSettings.uiProfile);
  const saveCapability = useAppCapability("project:save");
  const shareCapability = useAppCapability("project:share");
  // Collaboration puts the project on a server outside this machine, the same
  // thing Share does, so it takes `project:share` too — and
  // `deployment-gates.ts` classifies `project.collaborate` that way for the
  // command palette, which has to agree with this.
  // Everything that gets something back out of the app, split the way the
  // privilege vocabulary splits it: Export HTML writes the project and its data
  // into a standalone file and the offline basemap downloads tiles, so both are
  // `export:data`; the print layout designer exists to produce a rendering, so
  // it is `export:image`. Share has its own `project:share` above.
  const exportDataCapability = useAppCapability("export:data");
  const exportImageCapability = useAppCapability("export:image");
  // A disabled DropdownMenuItem is `pointer-events-none`, so the reason has to
  // be a rendered line the item points at, exactly like shareBrokenNote below.
  const saveDeniedBy = capabilityNoticeId(SAVE_DENIED_ID, saveCapability);
  const shareDeniedBy = capabilityNoticeId(SHARE_DENIED_ID, shareCapability);
  const exportDataDeniedBy = capabilityNoticeId(EXPORT_DATA_DENIED_ID, exportDataCapability);
  const exportImageDeniedBy = capabilityNoticeId(EXPORT_IMAGE_DENIED_ID, exportImageCapability);
  // Everything in the Export submenu takes `export:data`, so a denial disables
  // the trigger itself and explains it with a tooltip, as ProcessingMenu does:
  // the foot-of-menu note is out of sight from inside the submenu.
  const exportDataDeniedTitle = useCapabilityReason(exportDataCapability);
  // Two independent gates, and the deployment's comes first: the interface
  // profile is a decluttering preference the user can undo, while a capability
  // the deployment withheld is not on offer at all (issue #1673).
  const show = (id: string) => {
    const required = projectMenuItemCapability(id);
    if (required && !deploymentCapabilities.has(required)) return false;
    return isMenuItemVisible(uiProfile, id);
  };
  // A deployment that turned sharing off should not advertise it; one that named
  // a host we rejected should say so rather than leave the user wondering.
  const shareHidden = shareHostStatus === "disabled";
  const shareBroken = shareHostStatus === "invalid";
  // A disabled DropdownMenuItem gets `pointer-events-none`, so a native `title`
  // tooltip can never be hovered. Render the reason as its own line instead, and
  // point the item at it with aria-describedby so it is announced too. The id is
  // per-item: the Gallery entry (in the Open From submenu) and the Share entry can
  // both be mounted at once, and a duplicate id would break the association.
  const shareBrokenNote = (id: string) =>
    shareBroken ? (
      <DropdownMenuLabel id={id} className="pt-0 text-xs font-normal text-muted-foreground">
        {t("toolbar.item.shareHostUnavailable")}
      </DropdownMenuLabel>
    ) : null;
  // The Export submenu's entries, all gated on `export:data`. Each `name` is
  // both the `project.<name>` menu id and the `toolbar.item.<name>Ellipsis` label.
  const exportItems = [
    { name: "exportHtml", onSelect: onExportHtml, Icon: FileCode2 },
    ...(onExportLightweightHtml
      ? [
          {
            name: "exportLightweightHtml",
            onSelect: onExportLightweightHtml,
            Icon: FileCode2,
          } as const,
        ]
      : []),
    ...(onExportPortableSnapshot
      ? [
          {
            name: "exportPortableSnapshot",
            onSelect: onExportPortableSnapshot,
            Icon: PackageOpen,
          } as const,
        ]
      : []),
    { name: "exportLayerStyles", onSelect: onExportLayerStyles, Icon: Palette },
    { name: "exportLayers", onSelect: onExportLayers, Icon: Layers },
    ...(onExportGeojsonZip
      ? [{ name: "exportGeojsonZip", onSelect: onExportGeojsonZip, Icon: Archive } as const]
      : []),
    ...(onExportFeatureImages
      ? [{ name: "exportFeatureImages", onSelect: onExportFeatureImages, Icon: Images } as const]
      : []),
  ] as const;
  // The save-group items that also need an optional callback to render.
  const showSaveLayerEdits = show("project.saveLayerEdits") && Boolean(onSaveLayerEdits);
  const showDuplicate = show("project.duplicate") && Boolean(onDuplicate);
  const showSaveAsTemplate = show("project.saveAsTemplate") && Boolean(onSaveAsTemplate);
  // Group-visibility flags so the separators between groups aren't left orphaned
  // when a whole group is hidden by the active profile.
  const showSaveGroup =
    show("project.save") ||
    show("project.saveAs") ||
    showSaveLayerEdits ||
    showDuplicate ||
    showSaveAsTemplate ||
    (!shareHidden && show("project.share")) ||
    exportItems.some((item) => show(`project.${item.name}`)) ||
    (collaborationEnabled && show("project.collaborate"));
  // Narrower than showSaveGroup, which also covers share/export/collaborate: the
  // `project:save` note must not render when only those siblings are on screen.
  const showSaveActions =
    show("project.save") ||
    show("project.saveAs") ||
    showSaveLayerEdits ||
    showDuplicate ||
    showSaveAsTemplate;
  // The two `export:data` entries sit in different groups, so their shared note
  // renders at the menu's foot and needs to know whether either is on screen.
  const showOfflineDataPackage =
    show("project.offlineDataPackage") && Boolean(onOpenOfflineDataPackage);
  const showExportMenu = exportItems.some((item) => show(`project.${item.name}`));
  const showExportDataActions =
    showExportMenu || show("project.offlineRegion") || showOfflineDataPackage;
  // Same for the two `project:share` entries, which straddle Export HTML.
  const showShareActions =
    (!shareHidden && show("project.share")) ||
    (collaborationEnabled && show("project.collaborate"));
  const showPrintGroup =
    show("project.printLayout") || show("project.offlineRegion") || showOfflineDataPackage;
  // A deployment that withholds both `project:edit` and `export:data` (e.g.
  // `capabilities: []`) leaves nothing to list, and a button that opens an
  // empty menu reads as broken, so drop the button (issue #3474).
  // Keep the ids below in step with the top-level `show(...)` gates in the JSX
  // that are not already covered by the group flags.
  const showNewWindow = show("project.newWindow") && Boolean(onNewWindow);
  const hasVisibleItem =
    showSaveGroup ||
    showPrintGroup ||
    showNewWindow ||
    [
      "project.new",
      "project.openFrom",
      "project.openRecent",
      "project.history",
      "project.import",
      "project.storymap",
    ].some(show);
  if (!hasVisibleItem) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          className={chrome.buttonClass}
          variant="ghost"
          size={chrome.buttonSize}
          aria-label={t("toolbar.menu.project")}
        >
          <Folder className={chrome.iconClassName} />
          {chrome.renderLabel(t("toolbar.menu.project"))}
        </Button>
      </DropdownMenuTrigger>
      {/* No width class — see AddDataMenu: shrink-to-fit over a fixed w-64. */}
      <DropdownMenuContent align="start">
        <DropdownMenuLabel>{t("toolbar.menu.project")}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {show("project.new") && (
          <DropdownMenuItem onSelect={onNewProject}>
            <FilePlus2 className="me-2 h-3.5 w-3.5" />
            {t("toolbar.item.newEllipsis")}
          </DropdownMenuItem>
        )}
        {show("project.newWindow") && onNewWindow && (
          <DropdownMenuItem onSelect={onNewWindow}>
            <AppWindow className="me-2 h-3.5 w-3.5" />
            {t("toolbar.item.newWindow")}
          </DropdownMenuItem>
        )}
        {show("project.openFrom") && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <FolderOpen className="h-3.5 w-3.5" />
              {t("toolbar.item.openFrom")}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem onSelect={onOpenFromFile}>
                <FileText className="me-2 h-3.5 w-3.5" />
                {t("toolbar.item.fileEllipsis")}
              </DropdownMenuItem>
              {onOpenFromFileInNewWindow && (
                <DropdownMenuItem onSelect={onOpenFromFileInNewWindow}>
                  <ExternalLink className="me-2 h-3.5 w-3.5" />
                  {t("toolbar.item.openFileInNewWindowEllipsis")}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={onOpenFromUrl}>
                <Link2 className="me-2 h-3.5 w-3.5" />
                {t("toolbar.item.urlEllipsis")}
              </DropdownMenuItem>
              {!shareHidden && (
                <>
                  <DropdownMenuItem
                    onSelect={onOpenGallery}
                    disabled={shareBroken}
                    aria-describedby={shareBroken ? GALLERY_UNAVAILABLE_ID : undefined}
                  >
                    <LayoutGrid className="me-2 h-3.5 w-3.5" />
                    {t("toolbar.item.galleryEllipsis")}
                  </DropdownMenuItem>
                  {shareBrokenNote(GALLERY_UNAVAILABLE_ID)}
                </>
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {show("project.openRecent") && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger disabled={recentProjects.length === 0}>
              <History className="h-3.5 w-3.5" />
              {t("toolbar.item.openRecent")}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="w-80">
              {recentProjects.length === 0 ? (
                <DropdownMenuItem disabled>{t("toolbar.item.noRecentProjects")}</DropdownMenuItem>
              ) : (
                recentProjects.map((project) => {
                  const openedAt = formatRecentProjectTime(project.openedAt);
                  const label = project.name || projectPathLabel(project.path);
                  return (
                    <DropdownMenuItem
                      key={project.path}
                      className="flex items-start justify-between gap-2"
                      onSelect={() => onOpenRecent(project.path)}
                      title={project.path}
                    >
                      <span className="flex min-w-0 flex-col items-start gap-0.5">
                        <span className="max-w-full truncate font-medium" title={label}>
                          {label}
                        </span>
                        <span className="flex max-w-full items-start gap-1 text-xs text-muted-foreground">
                          <History className="h-3 w-3 shrink-0" />
                          <span className="break-all text-start leading-snug" title={project.path}>
                            {openedAt ? `${openedAt} - ${project.path}` : project.path}
                          </span>
                        </span>
                      </span>
                      <span className="mt-0.5 flex shrink-0 items-center gap-0.5">
                        {onOpenRecentInNewWindow && (
                          <button
                            type="button"
                            aria-label={t("toolbar.item.openInNewWindow", {
                              name: label,
                            })}
                            title={t("toolbar.item.openInNewWindow", {
                              name: label,
                            })}
                            className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                            onClick={(event) => {
                              event.stopPropagation();
                              event.preventDefault();
                              onOpenRecentInNewWindow(project.path);
                            }}
                          >
                            <ExternalLink className="h-3.5 w-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          aria-label={t("toolbar.item.removeFromRecent", {
                            name: label,
                          })}
                          className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                          onClick={(event) => {
                            // Keep the menu open and prevent the row's onSelect
                            // (which would reopen the project) from firing.
                            event.stopPropagation();
                            event.preventDefault();
                            forgetRecentProject(project.path);
                          }}
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </span>
                    </DropdownMenuItem>
                  );
                })
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={recentProjects.length === 0}
                onSelect={clearRecentProjects}
              >
                {t("toolbar.item.clearRecentProjects")}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {show("project.history") && (
          <DropdownMenuItem onSelect={onOpenHistory}>
            <History className="me-2 h-3.5 w-3.5" />
            {t("toolbar.item.projectHistoryEllipsis")}
          </DropdownMenuItem>
        )}
        {show("project.import") && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Import className="h-3.5 w-3.5" />
              {t("toolbar.menu.import")}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem onSelect={onImportQgisProject}>
                <FileInput className="me-2 h-3.5 w-3.5" />
                {t("toolbar.item.importQgisProjectEllipsis")}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={onImportArcgisProject}>
                <FileInput className="me-2 h-3.5 w-3.5" />
                {t("toolbar.item.importArcgisProjectEllipsis")}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={onImportLayerStyles}>
                <Palette className="me-2 h-3.5 w-3.5" />
                {t("toolbar.item.importLayerStylesEllipsis")}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {showSaveGroup && <DropdownMenuSeparator />}
        {show("project.save") && (
          <DropdownMenuItem
            onSelect={onSave}
            disabled={!saveCapability.granted}
            aria-describedby={saveDeniedBy}
          >
            <Save className="me-2 h-3.5 w-3.5" />
            {t("common.save")}
          </DropdownMenuItem>
        )}
        {show("project.saveAs") && (
          <DropdownMenuItem
            onSelect={onSaveAs}
            disabled={!saveCapability.granted}
            aria-describedby={saveDeniedBy}
          >
            <FilePen className="me-2 h-3.5 w-3.5" />
            {t("toolbar.item.saveAsEllipsis")}
          </DropdownMenuItem>
        )}
        {showSaveLayerEdits && onSaveLayerEdits && (
          <DropdownMenuItem
            onSelect={onSaveLayerEdits}
            disabled={!saveCapability.granted}
            aria-describedby={saveDeniedBy}
          >
            <SaveAll className="me-2 h-3.5 w-3.5" />
            {t("toolbar.item.saveLayerEditsEllipsis")}
          </DropdownMenuItem>
        )}
        {showDuplicate && onDuplicate && (
          <DropdownMenuItem
            onSelect={onDuplicate}
            disabled={!saveCapability.granted}
            aria-describedby={saveDeniedBy}
          >
            <Copy className="me-2 h-3.5 w-3.5" />
            {t("toolbar.item.duplicate")}
          </DropdownMenuItem>
        )}
        {showSaveAsTemplate && onSaveAsTemplate && (
          <DropdownMenuItem
            onSelect={onSaveAsTemplate}
            disabled={!saveCapability.granted}
            aria-describedby={saveDeniedBy}
          >
            <Bookmark className="me-2 h-3.5 w-3.5" />
            {t("toolbar.item.saveAsTemplateEllipsis")}
          </DropdownMenuItem>
        )}
        {/* One line for the whole save group, after its last entry: all four
            items are denied together and each points here. */}
        {showSaveActions && <CapabilityNotice id={SAVE_DENIED_ID} capability={saveCapability} />}
        {show("project.share") && !shareHidden && (
          <>
            <DropdownMenuItem
              onSelect={onShare}
              disabled={shareBroken || !shareCapability.granted}
              aria-describedby={
                [shareBroken ? SHARE_UNAVAILABLE_ID : undefined, shareDeniedBy]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
            >
              <Share2 className="me-2 h-3.5 w-3.5" />
              {t("toolbar.item.shareEllipsis")}
            </DropdownMenuItem>
            {shareBrokenNote(SHARE_UNAVAILABLE_ID)}
          </>
        )}
        {showExportMenu && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger
              disabled={!exportDataCapability.granted}
              title={exportDataDeniedTitle}
            >
              <FileOutput className="h-3.5 w-3.5" />
              {t("toolbar.menu.export")}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {exportItems.map(({ name, onSelect, Icon }) =>
                show(`project.${name}`) ? (
                  <DropdownMenuItem
                    key={name}
                    onSelect={onSelect}
                    disabled={!exportDataCapability.granted}
                    aria-describedby={exportDataDeniedBy}
                  >
                    <Icon className="me-2 h-3.5 w-3.5" />
                    {t(`toolbar.item.${name}Ellipsis`)}
                  </DropdownMenuItem>
                ) : null,
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {collaborationEnabled && show("project.collaborate") && (
          <DropdownMenuItem
            onSelect={onCollaborate}
            disabled={!shareCapability.granted}
            aria-describedby={shareDeniedBy}
          >
            <Users className="me-2 h-3.5 w-3.5" />
            {t("toolbar.item.collaborateEllipsis")}
          </DropdownMenuItem>
        )}
        {/* After Collaborate rather than inside Share's fragment: both point at
            this note, and Collaborate can be on screen with Share hidden. */}
        {showShareActions && <CapabilityNotice id={SHARE_DENIED_ID} capability={shareCapability} />}
        {showPrintGroup && <DropdownMenuSeparator />}
        {show("project.printLayout") && (
          <DropdownMenuItem
            onSelect={onPrintLayout}
            disabled={!exportImageCapability.granted}
            aria-describedby={exportImageDeniedBy}
          >
            <Printer className="me-2 h-3.5 w-3.5" />
            {t("toolbar.item.printLayoutEllipsis")}
          </DropdownMenuItem>
        )}
        {show("project.offlineRegion") && (
          <DropdownMenuItem
            onSelect={onOpenOfflineBasemap}
            disabled={!capabilities.styleSpec || !exportDataCapability.granted}
            aria-describedby={exportDataDeniedBy}
          >
            <HardDriveDownload className="me-2 h-3.5 w-3.5" />
            {t("toolbar.item.offlineBasemapEllipsis")}
          </DropdownMenuItem>
        )}
        {showOfflineDataPackage && onOpenOfflineDataPackage && (
          <DropdownMenuItem
            onSelect={onOpenOfflineDataPackage}
            disabled={!exportDataCapability.granted}
            aria-describedby={exportDataDeniedBy}
          >
            <Package className="me-2 h-3.5 w-3.5" />
            {t("toolbar.item.offlineDataPackageEllipsis")}
          </DropdownMenuItem>
        )}
        {show("project.storymap") && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setStorymapPanelOpen(true)}>
              <BookOpen className="me-2 h-3.5 w-3.5" />
              {t("toolbar.item.storymapEllipsis")}
            </DropdownMenuItem>
          </>
        )}
        {/* One line per export privilege, at the menu's foot: Export HTML and the
            offline basemap sit either side of a separator, so a note next to one
            of them would be orphaned when only the other is on screen. */}
        {showExportDataActions && (
          <CapabilityNotice id={EXPORT_DATA_DENIED_ID} capability={exportDataCapability} />
        )}
        {show("project.printLayout") && (
          <CapabilityNotice id={EXPORT_IMAGE_DENIED_ID} capability={exportImageCapability} />
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
