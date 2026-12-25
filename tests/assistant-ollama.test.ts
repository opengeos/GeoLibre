import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  discoverOllamaModels,
  estimateOllamaPromptTokens,
  fetchOllamaRunningContextLength,
  isOllamaNetworkFailure,
  normalizeOllamaRootUrl,
  recommendedOllamaContextLength,
  sameOllamaModelId,
  withOllamaOriginHint,
} from "../apps/geolibre-desktop/src/lib/assistant/ollama";

describe("Ollama network errors", () => {
  it("recognizes a browser fetch failure wrapped by the OpenAI client", () => {
    const fetchError = new TypeError("Failed to fetch");
    const sdkError = new Error("Connection error", { cause: fetchError });

    assert.equal(isOllamaNetworkFailure(sdkError), true);
    assert.equal(isOllamaNetworkFailure(new Error("Ollama returned HTTP 500")), false);
  });

  it("shows the exact origin to add to OLLAMA_ORIGINS", () => {
    assert.equal(
      withOllamaOriginHint("Could not reach Ollama.", "http://192.168.1.98:4000"),
      "Could not reach Ollama. (OLLAMA_ORIGINS=http://192.168.1.98:4000)",
    );
  });
});

describe("discoverOllamaModels", () => {
  it("normalizes hosts and parses unique model names", async () => {
    const originalFetch = globalThis.fetch;
    const requested: string[] = [];
    globalThis.fetch = async (input) => {
      requested.push(String(input));
      return Response.json({
        models: [
          { name: "qwen3:8b" },
          { model: "smollm2:135m" },
          { name: "qwen3:8b" },
          { name: 42 },
        ],
      });
    };

    try {
      assert.deepEqual(await discoverOllamaModels("localhost:11434/v1/"), [
        "qwen3:8b",
        "smollm2:135m",
      ]);
      assert.deepEqual(await discoverOllamaModels("http://localhost:11434"), [
        "qwen3:8b",
        "smollm2:135m",
      ]);
      assert.deepEqual(requested, [
        "http://localhost:11434/api/tags",
        "http://localhost:11434/api/tags",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("falls back to model when name is blank and tolerates malformed entries", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      Response.json({
        models: [
          { name: "   ", model: "llama3:8b" },
          { name: "   ", model: "   " },
          { name: "   " },
          null,
          "not-an-object",
        ],
      });

    try {
      assert.deepEqual(await discoverOllamaModels("localhost:11434"), ["llama3:8b"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("treats a null payload as an empty model list", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => Response.json(null);

    try {
      assert.deepEqual(await discoverOllamaModels("localhost:11434"), []);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("aborts the request when the caller's signal aborts", async () => {
    const originalFetch = globalThis.fetch;
    const controller = new AbortController();
    globalThis.fetch = async (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("Aborted", "AbortError")),
        );
      });

    try {
      const pending = discoverOllamaModels("localhost:11434", controller.signal);
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("normalizeOllamaRootUrl and sameOllamaModelId", () => {
  it("normalizes bare hosts, /v1 suffixes, and blank inputs", () => {
    assert.equal(normalizeOllamaRootUrl(""), "http://localhost:11434");
    assert.equal(normalizeOllamaRootUrl("localhost:11434/v1/"), "http://localhost:11434");
    assert.equal(normalizeOllamaRootUrl("https://ollama.example/v1"), "https://ollama.example");
  });

  it("matches Ollama model ids with implicit :latest tags", () => {
    assert.equal(sameOllamaModelId("gemma4", "gemma4:latest"), true);
    assert.equal(sameOllamaModelId("qwen2.5:7b-instruct", "qwen2.5:7b-instruct"), true);
    assert.equal(sameOllamaModelId("qwen2.5:7b-instruct", "qwen2.5:14b-instruct"), false);
    assert.equal(
      sameOllamaModelId("registry.local:5000/team/model", "registry.local:5000/team/model:latest"),
      true,
    );
    assert.equal(sameOllamaModelId("", "gemma4"), false);
  });
});

describe("fetchOllamaRunningContextLength", () => {
  it("reads context_length for the matching loaded model from /api/ps", async () => {
    const originalFetch = globalThis.fetch;
    const requested: string[] = [];
    globalThis.fetch = async (input) => {
      requested.push(String(input));
      return Response.json({
        models: [
          { name: "other:latest", context_length: 8192 },
          { name: "gemma4:latest", model: "gemma4:latest", context_length: 4096 },
        ],
      });
    };

    try {
      assert.equal(
        await fetchOllamaRunningContextLength("http://localhost:11434/v1", "gemma4"),
        4096,
      );
      assert.deepEqual(requested, ["http://localhost:11434/api/ps"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("matches by the model field when name is omitted and ignores invalid entries", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      Response.json({
        models: [
          null,
          { model: "qwen2.5:7b-instruct", context_length: 16384.9 },
          { name: "broken", context_length: -1 },
        ],
      });

    try {
      assert.equal(
        await fetchOllamaRunningContextLength("localhost:11434", "qwen2.5:7b-instruct"),
        16384,
      );
      assert.equal(await fetchOllamaRunningContextLength("localhost:11434", "broken"), null);
      assert.equal(await fetchOllamaRunningContextLength("localhost:11434", "unloaded"), null);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("returns null quietly on HTTP errors, network errors, null payloads, or abort", async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => new Response(null, { status: 404 });
      assert.equal(await fetchOllamaRunningContextLength("localhost:11434", "gemma4"), null);

      globalThis.fetch = async () => Response.json(null);
      assert.equal(await fetchOllamaRunningContextLength("localhost:11434", "gemma4"), null);

      globalThis.fetch = async () => {
        throw new TypeError("Failed to fetch");
      };
      assert.equal(await fetchOllamaRunningContextLength("localhost:11434", "gemma4"), null);

      const aborted = new AbortController();
      aborted.abort();
      let fetched = false;
      globalThis.fetch = async () => {
        fetched = true;
        return Response.json({ models: [{ name: "gemma4:latest", context_length: 4096 }] });
      };
      assert.equal(
        await fetchOllamaRunningContextLength("localhost:11434", "gemma4", aborted.signal),
        null,
      );
      assert.equal(fetched, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("aborts promptly on caller cancellation even without AbortSignal.any", async () => {
    const originalFetch = globalThis.fetch;
    const controller = new AbortController();
    let observedSignal: AbortSignal | undefined;
    globalThis.fetch = async (_input, init) => {
      observedSignal = init?.signal ?? undefined;
      return await new Promise<Response>((_resolve, reject) => {
        observedSignal?.addEventListener("abort", () => reject(observedSignal?.reason), {
          once: true,
        });
      });
    };

    try {
      const pending = fetchOllamaRunningContextLength(
        "localhost:11434",
        "gemma4",
        controller.signal,
      );
      controller.abort(new DOMException("Stopped", "AbortError"));
      assert.equal(await pending, null);
      assert.equal(observedSignal?.aborted, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("estimateOllamaPromptTokens and recommendedOllamaContextLength", () => {
  it("estimates tokens across system prompt, tool schemas, history, and next message", () => {
    const base = estimateOllamaPromptTokens({
      systemPrompt: "a".repeat(400),
      toolSpecs: [],
      messages: [],
      nextUserMessage: "b".repeat(200),
    });
    assert.equal(base, 150);

    const withToolsAndHistory = estimateOllamaPromptTokens({
      systemPrompt: "a".repeat(400),
      toolSpecs: [
        {
          name: "run_sql",
          description: "Run a read-only spatial SQL query",
          inputSchema: { type: "object", properties: { sql: { type: "string" } } },
        },
      ],
      messages: [
        { role: "user", content: [{ type: "textBlock", text: "c".repeat(400) }] },
        {
          role: "assistant",
          content: [{ type: "toolUseBlock", name: "run_sql", input: { sql: "SELECT 1" } }],
        },
        {
          role: "user",
          content: [
            {
              type: "toolResultBlock",
              content: [{ text: "d".repeat(200) }, { json: { rows: [1, 2, 3] } }],
            },
          ],
        },
      ],
      nextUserMessage: "b".repeat(200),
    });
    assert.ok(withToolsAndHistory > base + 150);
  });

  it("weights CJK, kana, and Hangul characters near one token each", () => {
    const cjkPrompt = "地图图层缓冲分析".repeat(100); // 800 Han characters
    const kanaAndHangul = "レイヤー地図".repeat(20) + "지도레이어".repeat(20); // 120 + 100 = 220 chars
    const estimated = estimateOllamaPromptTokens({
      systemPrompt: "",
      toolSpecs: [],
      messages: [{ role: "user", content: [{ type: "textBlock", text: kanaAndHangul }] }],
      nextUserMessage: cjkPrompt,
    });
    assert.equal(estimated, 1020);
  });

  it("recommends power-of-two OLLAMA_CONTEXT_LENGTH values of at least 16384", () => {
    assert.equal(recommendedOllamaContextLength(4000), 16384);
    assert.equal(recommendedOllamaContextLength(9453), 16384);
    assert.equal(recommendedOllamaContextLength(14000), 32768);
    assert.equal(recommendedOllamaContextLength(28000), 65536);
  });
});
