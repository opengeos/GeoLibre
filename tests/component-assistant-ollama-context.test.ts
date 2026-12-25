import { fireEvent, mockFetch, render, screen, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";

// Loaded after the harness so its CSS imports and Vite globals are handled.
const { AssistantPanel } =
  await import("../apps/geolibre-desktop/src/components/panels/AssistantPanel");
const { AssistantSession } =
  await import("../apps/geolibre-desktop/src/lib/assistant/agent");

type RuntimeEnvWindow = { __GEOLIBRE_RUNTIME_ENV__?: Record<string, string> };

function sseReply(text: string): Response {
  const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) =>
    `data: ${JSON.stringify({
      id: "reply",
      object: "chat.completion.chunk",
      created: 0,
      model: "qwen2.5:7b-instruct",
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`;
  const body = chunk({ role: "assistant", content: text }) + chunk({}, "stop") + "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const composer = () => screen.getByRole("textbox") as HTMLTextAreaElement;
const send = (prompt: string) => {
  fireEvent.change(composer(), { target: { value: prompt } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
};

afterEach(() => {
  delete (window as unknown as RuntimeEnvWindow).__GEOLIBRE_RUNTIME_ENV__;
});

describe("AssistantPanel Ollama context-length warning", () => {
  it("warns immediately when a loaded Ollama model has a context smaller than the prompt", async () => {
    (window as unknown as RuntimeEnvWindow).__GEOLIBRE_RUNTIME_ENV__ = {
      OLLAMA_BASE_URL: "http://127.0.0.1:11434",
      OLLAMA_MODEL: "qwen2.5:7b-instruct",
    };

    let psCalls = 0;
    const replyGate = Promise.withResolvers<void>();
    mockFetch(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/ps")) {
        psCalls += 1;
        return Response.json({
          models: [{ name: "qwen2.5:7b-instruct", context_length: 4096 }],
        });
      }
      if (url.endsWith("/chat/completions")) {
        await replyGate.promise;
        return sseReply("Plain chat reply without tools.");
      }
      return new Response(null, { status: 404 });
    });

    render(createElement(AssistantPanel, { mapControllerRef: { current: null } }));
    send("Buffer the roads by 100 meters.");

    // Warning appears before the slow model finishes replying.
    await waitFor(() => {
      const banner = screen.getByRole("status");
      assert.match(banner.textContent ?? "", /4,096/);
      assert.match(banner.textContent ?? "", /qwen2\.5:7b-instruct/);
      assert.match(banner.textContent ?? "", /OLLAMA_CONTEXT_LENGTH=16384/);
    });

    replyGate.resolve();
    await waitFor(() => assert.ok(screen.getByText(/Plain chat reply without tools\./)));
    // Only one warning banner, and no redundant post-flight /api/ps call.
    assert.equal(screen.getAllByRole("status").length, 1);
    assert.equal(psCalls, 1);
  });

  it("warns after a cold-start turn once Ollama loads the model with a small context", async () => {
    (window as unknown as RuntimeEnvWindow).__GEOLIBRE_RUNTIME_ENV__ = {
      OLLAMA_BASE_URL: "http://127.0.0.1:11434",
      OLLAMA_MODEL: "qwen2.5:7b-instruct",
    };

    let modelLoaded = false;
    let psCalls = 0;
    mockFetch(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/ps")) {
        psCalls += 1;
        return Response.json({
          models: modelLoaded ? [{ name: "qwen2.5:7b-instruct", context_length: 4096 }] : [],
        });
      }
      if (url.endsWith("/chat/completions")) {
        modelLoaded = true;
        return sseReply("I cannot access your map.");
      }
      return new Response(null, { status: 404 });
    });

    render(createElement(AssistantPanel, { mapControllerRef: { current: null } }));
    send("What layers are loaded?");

    await waitFor(() => {
      assert.ok(screen.getByText(/I cannot access your map\./));
      const banner = screen.getByRole("status");
      assert.match(banner.textContent ?? "", /4,096/);
      assert.match(banner.textContent ?? "", /OLLAMA_CONTEXT_LENGTH=16384/);
    });
    assert.equal(psCalls, 2);
  });

  it("does not warn when the running Ollama context fits the prompt", async () => {
    (window as unknown as RuntimeEnvWindow).__GEOLIBRE_RUNTIME_ENV__ = {
      OLLAMA_BASE_URL: "http://127.0.0.1:11434",
      OLLAMA_MODEL: "qwen2.5:7b-instruct",
    };

    let psCalls = 0;
    mockFetch(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/ps")) {
        psCalls += 1;
        return Response.json({
          models: [{ name: "qwen2.5:7b-instruct", context_length: 16384 }],
        });
      }
      if (url.endsWith("/chat/completions")) {
        return sseReply("Everything fits.");
      }
      return new Response(null, { status: 404 });
    });

    render(createElement(AssistantPanel, { mapControllerRef: { current: null } }));
    send("List layers.");

    await waitFor(() => assert.ok(screen.getByText(/Everything fits\./)));
    assert.equal(screen.queryByRole("status"), null);
    assert.equal(psCalls, 1);
  });

  it("does not block chat streaming on a slow /api/ps lookup", async () => {
    (window as unknown as RuntimeEnvWindow).__GEOLIBRE_RUNTIME_ENV__ = {
      OLLAMA_BASE_URL: "http://127.0.0.1:11434",
      OLLAMA_MODEL: "qwen2.5:7b-instruct",
    };

    const psGate = Promise.withResolvers<Response>();
    mockFetch(async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/ps")) {
        return psGate.promise;
      }
      if (url.endsWith("/chat/completions")) {
        return sseReply("Fast streamed reply.");
      }
      return new Response(null, { status: 404 });
    });

    render(createElement(AssistantPanel, { mapControllerRef: { current: null } }));
    send("Quick check.");

    // Reply arrives while /api/ps is still pending.
    await waitFor(() => assert.ok(screen.getByText(/Fast streamed reply\./)));
    psGate.resolve(
      Response.json({ models: [{ name: "qwen2.5:7b-instruct", context_length: 16384 }] }),
    );
    await waitFor(() => assert.equal(screen.queryByRole("status"), null));
  });

  it("skips the post-flight /api/ps lookup when the user stops the turn", async () => {
    (window as unknown as RuntimeEnvWindow).__GEOLIBRE_RUNTIME_ENV__ = {
      OLLAMA_BASE_URL: "http://127.0.0.1:11434",
      OLLAMA_MODEL: "qwen2.5:7b-instruct",
    };

    let psCalls = 0;
    const chatStarted = Promise.withResolvers<void>();
    mockFetch(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/ps")) {
        psCalls += 1;
        return Response.json({ models: [] });
      }
      if (url.endsWith("/chat/completions")) {
        chatStarted.resolve();
        const signal = input instanceof Request ? input.signal : init?.signal;
        return await new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            {
              once: true,
            },
          );
        });
      }
      return new Response(null, { status: 404 });
    });

    const session = new AssistantSession({ getMapController: () => null });
    const events: unknown[] = [];
    const run = (async () => {
      try {
        for await (const event of session.stream("Run a slow query.")) {
          events.push(event);
        }
      } catch {
        // Cancellation may reject the stream depending on where the abort lands.
      }
    })();

    await chatStarted.promise;
    session.cancel();
    await run;

    assert.equal(psCalls, 1);
    assert.equal(events.length, 0);
  });

  it("cleans up SDK state on early consumer break so a follow-up turn succeeds", async () => {
    (window as unknown as RuntimeEnvWindow).__GEOLIBRE_RUNTIME_ENV__ = {
      OLLAMA_BASE_URL: "http://127.0.0.1:11434",
      OLLAMA_MODEL: "qwen2.5:7b-instruct",
    };

    let chatCalls = 0;
    const firstChatStarted = Promise.withResolvers<void>();
    mockFetch(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/ps")) {
        if (chatCalls === 0) await firstChatStarted.promise;
        return Response.json({
          models: [{ name: "qwen2.5:7b-instruct", context_length: 4096 }],
        });
      }
      if (url.endsWith("/chat/completions")) {
        chatCalls += 1;
        if (chatCalls === 1) {
          firstChatStarted.resolve();
          const signal = input instanceof Request ? input.signal : init?.signal;
          if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
          return await new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }
        return sseReply("Second turn works.");
      }
      return new Response(null, { status: 404 });
    });

    const session = new AssistantSession({ getMapController: () => null });
    let sawWarning = false;
    for await (const event of session.stream("First turn.")) {
      if (event.type === "warning") {
        sawWarning = true;
        break;
      }
    }
    assert.equal(sawWarning, true);
    assert.equal(chatCalls, 1);

    let reply = "";
    for await (const event of session.stream("Second turn.")) {
      if (event.type === "text") reply += event.text;
    }
    assert.match(reply, /Second turn works\./);
  });
});
