import { useEffect } from "react";

/**
 * Start the offline edit outbox's background sync (#3530) for the life of the
 * app, independent of whether the status bar indicator is visible.
 */
export function useEditOutboxRunner(): void {
  useEffect(() => {
    let stop: (() => void) | null = null;
    let cancelled = false;
    // Load independently so a failed backend chunk does not stop the outbox
    // runner itself from starting (#3530, #4110).
    void import("../lib/edit-sync/register-backends")
      .then((backends) => {
        if (!cancelled) backends.ensureEditSyncBackends();
      })
      .catch((error) => {
        console.warn("[GeoLibre] could not load the edit sync backends", error);
      });
    void import("../lib/edit-sync/edit-outbox-runner")
      .then((runner) => {
        if (!cancelled) stop = runner.startEditOutboxRunner();
      })
      .catch((error) => {
        console.warn("[GeoLibre] could not start the edit outbox runner", error);
      });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, []);
}
