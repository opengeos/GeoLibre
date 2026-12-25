/**
 * Global shell dialogs, recovery prompts, plugin trust gates, and story-map
 * overlays extracted from `DesktopShell.tsx`.
 */

import type { MapEngine } from "@geolibre/map";
import { Suspense, type RefObject } from "react";
import type { useCommentTool } from "../../comments/useCommentTool";
import type { GpsTrackRecoveryController } from "../../../hooks/useGpsTrackRecovery";
import type { useProjectHistory } from "../../../hooks/useProjectHistory";
import type { useProjectPluginTrust } from "../../../hooks/usePlugins";
import type { usePluginDeepLink } from "../../../hooks/desktop-shell/usePluginDeepLink";
import { AddCommentDialog } from "../../comments/AddCommentDialog";
import { CrsTransformWarningDialog } from "../../crs/CrsTransformWarningDialog";
import { CreationTemplateDialog } from "../CreationTemplateDialog";
import { CredentialStorageWarning } from "../CredentialStorageWarning";
import { DesktopShellProcessingDialogs } from "../DesktopShellProcessingDialogs";
import { FileDropOverlay } from "../FileDropOverlay";
import { FileNamePromptDialog } from "../FileNamePromptDialog";
import { GpsTrackRecoveryDialog } from "../GpsTrackRecoveryDialog";
import { MountWhenOpened } from "../MountWhenOpened";
import { DiagnosticsDialog, LazyDialogMount, ProjectHistoryDialog } from "../toolbar/LazyDialogs";
import { ProjectPluginTrustDialog } from "../ProjectPluginTrustDialog";
import { ProjectRecoveryDialog } from "../ProjectRecoveryDialog";
import { RegistryPluginTrustDialog } from "../RegistryPluginTrustDialog";
import { StoryMapPanel, StoryMapPresenter } from "../toolbar/LazyDialogs";

export interface DesktopShellDialogsProps {
  mapControllerRef: RefObject<MapEngine | null>;
  mapReadyGeneration: number;
  diagnosticsOpen: boolean;
  setDiagnosticsOpen: (open: boolean) => void;
  projectHistory: ReturnType<typeof useProjectHistory>;
  projectHistoryOpen: boolean;
  setProjectHistoryOpen: (open: boolean) => void;
  gpsTrackRecovery: GpsTrackRecoveryController;
  projectPluginTrust: ReturnType<typeof useProjectPluginTrust>;
  registryPluginLink: ReturnType<typeof usePluginDeepLink>;
  isDraggingFiles: boolean;
  commentTool: ReturnType<typeof useCommentTool>;
  collaborationSessionName?: string | null;
}

export function DesktopShellDialogs({
  mapControllerRef,
  mapReadyGeneration,
  diagnosticsOpen,
  setDiagnosticsOpen,
  projectHistory,
  projectHistoryOpen,
  setProjectHistoryOpen,
  gpsTrackRecovery,
  projectPluginTrust,
  registryPluginLink,
  isDraggingFiles,
  commentTool,
  collaborationSessionName,
}: DesktopShellDialogsProps) {
  return (
    <>
      <LazyDialogMount open={diagnosticsOpen}>
        <DiagnosticsDialog open={diagnosticsOpen} onOpenChange={setDiagnosticsOpen} />
      </LazyDialogMount>
      <LazyDialogMount open={projectHistoryOpen}>
        <ProjectHistoryDialog
          open={projectHistoryOpen}
          onOpenChange={(open) => {
            setProjectHistoryOpen(open);
            if (!open) projectHistory.clearRestoreError();
          }}
          autosavePaused={projectHistory.autosavePaused}
          snapshots={projectHistory.snapshots}
          restoreError={projectHistory.restoreError}
          onRestore={projectHistory.restore}
          onRestoreLayer={projectHistory.restoreLayer}
          getCurrentProjectContent={projectHistory.currentProjectContent}
        />
      </LazyDialogMount>
      <ProjectRecoveryDialog
        recovery={projectHistory.recovery}
        restoreError={projectHistory.restoreError}
        onRestore={projectHistory.restoreRecovery}
        onDiscard={() => {
          projectHistory.clearRestoreError();
          projectHistory.discardRecovery();
        }}
        onDismiss={() => {
          projectHistory.clearRestoreError();
          projectHistory.dismissRecovery();
        }}
      />
      <GpsTrackRecoveryDialog
        checkpoint={gpsTrackRecovery.checkpoint}
        notice={gpsTrackRecovery.notice}
        exporting={gpsTrackRecovery.exporting}
        exported={gpsTrackRecovery.exported}
        onResume={gpsTrackRecovery.handleResume}
        onSaveAsLayer={gpsTrackRecovery.handleSaveAsLayer}
        onExport={(format) => void gpsTrackRecovery.handleExport(format)}
        onDiscard={gpsTrackRecovery.handleDiscard}
        onDismiss={gpsTrackRecovery.handleDismiss}
      />
      {/* Mounted in the always-rendered shell (not the toolbar) so the bookmark
          export name prompt works even when the toolbar is hidden (`?maponly`). */}
      <FileNamePromptDialog />
      <CrsTransformWarningDialog />
      <CreationTemplateDialog />
      {/* Trust prompt for plugin URLs carried by an opened project (#1062);
          inert unless the project references an untrusted plugin URL. */}
      <ProjectPluginTrustDialog trust={projectPluginTrust} />
      {/* Trust prompt for a `?plugin=<registry id>` link to a plugin that is
          not installed yet; inert otherwise. */}
      <RegistryPluginTrustDialog link={registryPluginLink} />
      <DesktopShellProcessingDialogs mapControllerRef={mapControllerRef} />
      <MountWhenOpened isOpen={(ui) => ui.storymapPanelOpen}>
        <Suspense fallback={null}>
          <StoryMapPanel mapControllerRef={mapControllerRef} />
        </Suspense>
      </MountWhenOpened>
      <MountWhenOpened isOpen={(ui) => ui.storymapPresenting}>
        <Suspense fallback={null}>
          <StoryMapPresenter
            mapControllerRef={mapControllerRef}
            mapReadyGeneration={mapReadyGeneration}
          />
        </Suspense>
      </MountWhenOpened>
      {isDraggingFiles ? <FileDropOverlay /> : null}
      <CredentialStorageWarning />
      {commentTool.pendingComment && (
        <AddCommentDialog
          pendingComment={commentTool.pendingComment}
          onSubmit={commentTool.submitComment}
          onCancel={commentTool.cancelPendingComment}
          sessionName={collaborationSessionName}
        />
      )}
    </>
  );
}
