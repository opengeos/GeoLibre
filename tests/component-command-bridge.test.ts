import { act } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { renderHook, waitFor } from "@testing-library/react";
import { useAppStore } from "@geolibre/core";

const { useCommandBridge } = await import("../apps/geolibre-desktop/src/hooks/useCommandBridge");

interface Posted {
  type: string;
  requestId?: string;
  ok?: boolean;
  value?: unknown;
  error?: string;
}

describe("command bridge", () => {
  const originalParent = Object.getOwnPropertyDescriptor(window, "parent");
  const originalUrl = window.location.href;
  let posted: Posted[] = [];
  const host = { postMessage: (message: Posted) => void posted.push(message) };

  beforeEach(() => {
    posted = [];
    useAppStore.getState().newProject();
    window.history.replaceState(null, "", "?embed=1");
    Object.defineProperty(window, "parent", { configurable: true, value: host });
  });

  afterEach(() => {
    if (originalParent) Object.defineProperty(window, "parent", originalParent);
    window.history.replaceState(null, "", originalUrl);
  });

  const command = (requestId: string, method: string) =>
    act(() => {
      // jsdom only accepts a real window as an event source.
      const event = new MessageEvent("message", {
        data: { type: "geolibre:command", requestId, method },
      });
      Object.defineProperty(event, "source", { value: host });
      window.dispatchEvent(event);
    });
  const results = () => posted.filter(({ type }) => type === "geolibre:result");

  it("answers commands sent before the command handlers have loaded", async () => {
    const { unmount } = renderHook(() => useCommandBridge({ current: null }, 0));
    // Nothing is awaited here, so the handlers cannot be there yet.
    command("1", "getIdentify");
    command("2", "noSuchCommand");
    command("3", "constructor");
    assert.deepEqual(results(), []);

    await waitFor(() => assert.equal(results().length, 3), { timeout: 20_000 });
    unmount();
    const byId = results().toSorted((a, b) => a.requestId!.localeCompare(b.requestId!));
    assert.deepEqual(byId, [
      { type: "geolibre:result", requestId: "1", ok: true, value: null },
      {
        type: "geolibre:result",
        requestId: "2",
        ok: false,
        error: 'Unknown command "noSuchCommand"',
      },
      {
        type: "geolibre:result",
        requestId: "3",
        ok: false,
        error: 'Unknown command "constructor"',
      },
    ]);
  });

  it("runs a waiting command on the engine that replaced the one it was sent to", async () => {
    const engine = (name: string) =>
      ({
        readView: () => ({ center: name }),
        onMapClick: () => () => {},
        onCameraIdle: () => () => {},
      }) as never;
    const ref = { current: engine("old") };
    const { rerender, unmount } = renderHook(
      ({ generation }) => useCommandBridge(ref, generation),
      { initialProps: { generation: 0 } },
    );
    command("1", "getCenter");
    ref.current = engine("new");
    rerender({ generation: 1 });
    await waitFor(() => assert.equal(results().length, 1), { timeout: 20_000 });
    assert.deepEqual(results()[0], {
      type: "geolibre:result",
      requestId: "1",
      ok: true,
      value: "new",
    });

    command("2", "getCenter");
    unmount();
    await waitFor(() => assert.equal(results().length, 2));
    assert.equal(results()[1].ok, false);
  });
});
