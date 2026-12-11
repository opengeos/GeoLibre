import { act, fireEvent, render, screen, useAppStore, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { createElement, useEffect } from "react";
import { createEmptyProject, serializeProject } from "@geolibre/core";
import {
  confirmUnsavedProjectBeforeOpen,
  registerUnsavedProjectConfirmHandler,
  resolveUnsavedProjectChoice,
} from "../apps/geolibre-desktop/src/lib/unsaved-project-prompt";

const { useProjectFileActions } =
  await import("../apps/geolibre-desktop/src/hooks/useProjectFileActions");
const { ProjectFileDialogs } =
  await import("../apps/geolibre-desktop/src/components/layout/toolbar/ProjectFileDialogs");

type ProjectFileActionsApi = ReturnType<typeof useProjectFileActions>;

function ProjectFileHarness({ onReady }: { onReady: (api: ProjectFileActionsApi) => void }) {
  const projectFiles = useProjectFileActions({ current: null });
  useEffect(() => {
    onReady(projectFiles);
  }, [onReady, projectFiles]);
  return createElement(ProjectFileDialogs, { projectFiles });
}

function makeProjectJson(name: string): string {
  return serializeProject(createEmptyProject(name));
}

describe("resolveUnsavedProjectChoice", () => {
  it("cancels without saving", async () => {
    let savedCalls = 0;
    const proceed = await resolveUnsavedProjectChoice({
      choice: "cancel",
      promptGeneration: 1,
      getGeneration: () => 1,
      isDirty: () => true,
      saveProject: async () => {
        savedCalls += 1;
        return true;
      },
    });
    assert.equal(proceed, false);
    assert.equal(savedCalls, 0);
  });

  it("proceeds on discard only if the project generation did not change", async () => {
    assert.equal(
      await resolveUnsavedProjectChoice({
        choice: "discard",
        promptGeneration: 2,
        getGeneration: () => 2,
        isDirty: () => true,
        saveProject: async () => false,
      }),
      true,
    );
    assert.equal(
      await resolveUnsavedProjectChoice({
        choice: "discard",
        promptGeneration: 2,
        getGeneration: () => 3,
        isDirty: () => true,
        saveProject: async () => false,
      }),
      false,
    );
  });

  it("saves and proceeds only when save succeeds and leaves the project clean", async () => {
    let dirty = true;
    const proceed = await resolveUnsavedProjectChoice({
      choice: "save",
      promptGeneration: 4,
      getGeneration: () => 4,
      isDirty: () => dirty,
      saveProject: async () => {
        dirty = false;
        return true;
      },
    });
    assert.equal(proceed, true);
  });

  it("keeps the current project open when save fails, throws, or leaves edits dirty", async () => {
    // Save returns false (failed or cancelled).
    assert.equal(
      await resolveUnsavedProjectChoice({
        choice: "save",
        promptGeneration: 1,
        getGeneration: () => 1,
        isDirty: () => true,
        saveProject: async () => false,
      }),
      false,
    );

    // Save throws unexpectedly.
    let reportedError: unknown = null;
    assert.equal(
      await resolveUnsavedProjectChoice({
        choice: "save",
        promptGeneration: 1,
        getGeneration: () => 1,
        isDirty: () => true,
        saveProject: async () => {
          throw new Error("disk full");
        },
        onSaveError: (err) => {
          reportedError = err;
        },
      }),
      false,
    );
    assert.ok(reportedError instanceof Error && reportedError.message === "disk full");

    // Save succeeds, but an edit landed mid-save leaving isDirty true.
    assert.equal(
      await resolveUnsavedProjectChoice({
        choice: "save",
        promptGeneration: 1,
        getGeneration: () => 1,
        isDirty: () => true,
        saveProject: async () => true,
      }),
      false,
    );
  });
});

describe("registerUnsavedProjectConfirmHandler", () => {
  it("delegates to the registered handler and restores default behavior on cleanup", async () => {
    assert.equal(await confirmUnsavedProjectBeforeOpen(), true);
    let calls = 0;
    const unregister = registerUnsavedProjectConfirmHandler(async () => {
      calls += 1;
      return false;
    });
    assert.equal(await confirmUnsavedProjectBeforeOpen(), false);
    assert.equal(calls, 1);
    unregister();
    assert.equal(await confirmUnsavedProjectBeforeOpen(), true);
  });
});

describe("ProjectFileDialogs unsaved-changes confirmation on open (#3986)", () => {
  it("prompts with Cancel, Do not save, and Save when opening another project over unsaved changes", async (t: TestContext) => {
    const replacementJson = makeProjectJson("Target Project");
    t.mock.method(globalThis, "fetch", async () => {
      return new Response(replacementJson, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    useAppStore.getState().newProject({ name: "Current Work" });
    useAppStore.getState().addGeoJsonLayer("Unsaved Layer", {
      type: "FeatureCollection",
      features: [],
    });
    assert.equal(useAppStore.getState().isDirty, true);

    let api!: ProjectFileActionsApi;
    const rendered = render(
      createElement(ProjectFileHarness, {
        onReady: (next) => {
          api = next;
        },
      }),
    );

    // 1. Cancel keeps the current project open.
    const cancelOpen = api.openProjectFromShareUrl("https://example.com/target.geolibre.json");
    await waitFor(() => {
      assert.ok(screen.getByRole("dialog", { name: "Save current project?" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    assert.equal(await cancelOpen, false);
    assert.equal(useAppStore.getState().projectName, "Current Work");
    assert.equal(useAppStore.getState().layers.length, 1);

    // 2. Save cancelled at the Save Name prompt keeps the current project open.
    const saveCancelOpen = api.openProjectFromShareUrl("https://example.com/target.geolibre.json");
    await waitFor(() => {
      assert.ok(screen.getByRole("dialog", { name: "Save current project?" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      assert.ok(screen.getByRole("dialog", { name: "Save project as" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    assert.equal(await saveCancelOpen, false);
    assert.equal(useAppStore.getState().projectName, "Current Work");
    assert.equal(useAppStore.getState().isDirty, true);

    // 3. Save succeeds -> marks clean and opens the replacement project.
    const saveProceedOpen = api.openProjectFromShareUrl("https://example.com/target.geolibre.json");
    await waitFor(() => {
      assert.ok(screen.getByRole("dialog", { name: "Save current project?" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      assert.ok(screen.getByRole("dialog", { name: "Save project as" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    assert.equal(await saveProceedOpen, true);
    assert.equal(useAppStore.getState().projectName, "Target Project");
    assert.equal(useAppStore.getState().isDirty, false);

    // 4. Do not save discards unsaved changes and opens the replacement project.
    act(() => {
      useAppStore.getState().addGeoJsonLayer("Temp Layer", {
        type: "FeatureCollection",
        features: [],
      });
    });
    assert.equal(useAppStore.getState().isDirty, true);
    const discardOpen = api.openProjectFromShareUrl("https://example.com/target.geolibre.json");
    await waitFor(() => {
      assert.ok(screen.getByRole("dialog", { name: "Save current project?" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Do not save" }));
    assert.equal(await discardOpen, true);
    assert.equal(useAppStore.getState().projectName, "Target Project");
    assert.equal(useAppStore.getState().isDirty, false);

    // 5. Clean project opens another project directly without prompting.
    const cleanOpen = api.handleOpenRecent("https://example.com/other.geolibre.json");
    assert.equal(await cleanOpen, null);
    assert.equal(screen.queryByRole("dialog", { name: "Save current project?" }), null);

    // 6. Dirty project + Open Recent prompts and respects Cancel.
    act(() => {
      useAppStore.getState().addGeoJsonLayer("More Work", {
        type: "FeatureCollection",
        features: [],
      });
    });
    const recentOpen = api.handleOpenRecent("https://example.com/other.geolibre.json");
    await waitFor(() => {
      assert.ok(screen.getByRole("dialog", { name: "Save current project?" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    assert.equal(await recentOpen, null);
    assert.equal(useAppStore.getState().layers.length, 1);

    // 7. skipUnsavedPrompt bypasses the prompt (for NewProjectDialog starter examples).
    const skipOpen = api.openProjectFromShareUrl("https://example.com/target.geolibre.json", {
      asCopy: true,
      skipUnsavedPrompt: true,
    });
    assert.equal(await skipOpen, true);
    assert.equal(screen.queryByRole("dialog", { name: "Save current project?" }), null);

    rendered.unmount();
  });
});
