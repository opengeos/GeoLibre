import { act, fireEvent, mockFetch, render, screen, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";

// Loaded after the harness so its CSS imports and Vite globals are handled.
const { AssistantPanel } =
  await import("../apps/geolibre-desktop/src/components/panels/AssistantPanel");

type RuntimeEnvWindow = { __GEOLIBRE_RUNTIME_ENV__?: Record<string, string> };

/**
 * A local Ollama model whose streamed reply the test writes one chunk at a
 * time, in the OpenAI Chat Completions format the panel reads.
 */
function streamedModel() {
  const encoder = new TextEncoder();
  let reply: ReadableStreamDefaultController<Uint8Array> | null = null;
  let onReady: (() => void) | null = null;
  const waitForStream = () =>
    reply
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          onReady = resolve;
        });
  const send = (delta: object, finishReason: string | null = null) =>
    reply?.enqueue(
      encoder.encode(
        `data: ${JSON.stringify({
          id: "reply",
          object: "chat.completion.chunk",
          created: 0,
          model: "mock",
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`,
      ),
    );
  const handler: typeof fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/api/tags")) return Response.json({ models: [{ name: "mock" }] });
    if (!url.endsWith("/chat/completions")) return new Response(null, { status: 404 });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        reply = controller;
        onReady?.();
        onReady = null;
      },
    });
    queueMicrotask(() => send({ role: "assistant", content: "" }));
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };
  return {
    handler,
    waitForStream,
    write: (text: string) => send({ content: text }),
    end: () => {
      send({}, "stop");
      reply?.enqueue(encoder.encode("data: [DONE]\n\n"));
      reply?.close();
      reply = null;
    },
  };
}

/**
 * happy-dom does no layout, so give the transcript a scroll box the test
 * drives: `content` is the height of what it holds, `height` its visible
 * height, and setting `scrollTop` clamps like a browser.
 */
function scrollBox(el: HTMLElement) {
  const box = { top: 0, content: 0, height: 200 };
  Object.defineProperties(el, {
    clientHeight: { configurable: true, get: () => box.height },
    scrollHeight: { configurable: true, get: () => Math.max(box.content, box.height) },
    scrollTop: {
      configurable: true,
      get: () => box.top,
      set: (value: number) => {
        box.top = Math.min(Math.max(0, value), Math.max(0, box.content - box.height));
      },
    },
  });
  return box;
}

const text = () => document.body.textContent ?? "";
// Compare plain values: a failed assertion on a node walks the whole DOM.
const streaming = () => screen.queryByRole("button", { name: "Stop" }) !== null;
const composer = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const send = (prompt: string) => {
  fireEvent.change(composer(), { target: { value: prompt } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
};

const globals = globalThis as unknown as { ResizeObserver?: typeof ResizeObserver };
const nativeResizeObserver = globals.ResizeObserver;

afterEach(() => {
  delete (window as unknown as RuntimeEnvWindow).__GEOLIBRE_RUNTIME_ENV__;
  globals.ResizeObserver = nativeResizeObserver;
});

describe("AssistantPanel transcript follow", () => {
  it("keeps a reader's place on a scroll up, and follows again at the bottom or on a new prompt", async () => {
    (window as unknown as RuntimeEnvWindow).__GEOLIBRE_RUNTIME_ENV__ = {
      OLLAMA_HOST: "127.0.0.1:11434",
      OLLAMA_MODEL: "mock",
    };
    const resized: Array<() => void> = [];
    globals.ResizeObserver = class {
      constructor(callback: ResizeObserverCallback) {
        resized.push(() => callback([], this as unknown as ResizeObserver));
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    const model = streamedModel();
    mockFetch(model.handler);

    render(createElement(AssistantPanel, { mapControllerRef: { current: null } }));
    const transcript = screen.getByText(/Chat with your data/).closest(".overflow-auto");
    assert.ok(transcript instanceof HTMLElement, "transcript container");
    const box = scrollBox(transcript);

    send("Tell me about Lisbon.");
    await waitFor(() => assert.equal(streaming(), true));
    await model.waitForStream();

    // A streaming reply that outgrows the transcript is followed to its end.
    // The panel scrolls in an effect that can run after the chunk is on
    // screen, so wait for both.
    box.content = 1000;
    model.write("First line. ");
    await waitFor(() => {
      assert.match(text(), /First line\./);
      assert.equal(box.top, 800);
    });

    // A scroll up of a few pixels, inside the at-bottom threshold, keeps the
    // reader's place as the next chunk arrives. React runs a render's effects
    // before it starts the next render, so once a later chunk is on screen,
    // the effect for this one has run.
    box.top = 790;
    fireEvent.scroll(transcript);
    box.content = 1300;
    model.write("Second line. ");
    await waitFor(() => assert.match(text(), /Second line\./));
    model.write("Still the second line. ");
    await waitFor(() => assert.match(text(), /Still the second line\./));
    assert.equal(box.top, 790);

    // Making the panel taller brings the bottom into view without a scroll
    // event, and the reply is followed again.
    box.height = 500;
    act(() => resized.forEach((notify) => notify()));
    box.content = 1600;
    model.write("Third line. ");
    await waitFor(() => {
      assert.match(text(), /Third line\./);
      assert.equal(box.top, 1100);
    });

    // A scroll-up whose scroll event hasn't fired before the next chunk still
    // keeps the reader's place instead of being snapped back to the bottom,
    // and the delayed scroll event arriving while still within 32 px of the
    // bottom does not undo that decision.
    box.top = 1090;
    box.content = 1610;
    model.write("Undispatched scroll-up line. ");
    await waitFor(() => assert.match(text(), /Undispatched scroll-up line\./));
    assert.equal(box.top, 1090);
    fireEvent.scroll(transcript);
    box.content = 1650;
    model.write("After delayed scroll event. ");
    await waitFor(() => assert.match(text(), /After delayed scroll event\./));
    assert.equal(box.top, 1090);

    // A new prompt follows its reply even if the reader had scrolled away.
    box.top = 400;
    fireEvent.scroll(transcript);
    model.end();
    await waitFor(() => assert.equal(streaming(), false));
    box.content = 1700;
    send("And Porto?");
    await waitFor(() => assert.equal(box.top, 1200));
    await model.waitForStream();
    box.content = 2000;
    model.write("Porto reply. ");
    await waitFor(() => {
      assert.match(text(), /Porto reply\./);
      assert.equal(box.top, 1500);
    });
    model.end();
    await waitFor(() => assert.equal(streaming(), false));
  });
});
