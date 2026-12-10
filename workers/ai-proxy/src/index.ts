import { parallelSearch } from "./parallel-search";

// How long to wait for the provider's response headers. Generous enough for a
// slow non-streaming generation, and below the 600s nginx read timeout that a
// self-hosted deployment puts in front of this worker.
const UPSTREAM_HEADER_TIMEOUT_MS = 300_000;
// Bounds the wait for Tavily's response *headers*, exactly as
// UPSTREAM_HEADER_TIMEOUT_MS does for chat: the timer is cleared once fetch()
// resolves, and the (small, single-chunk) JSON body then streams through
// unbounded, with nginx's proxy_read_timeout as the outer bound on the
// Docker-fronted path. Twice the 30s it started at, because every request is
// `search_depth: "advanced"` with `include_answer`, which adds extra ranking
// plus an answer-synthesis step on Tavily's side; 30s was tight enough to turn
// a merely slow news query during a live disaster event into a 504.
const SEARCH_HEADER_TIMEOUT_MS = 60_000;
// Declared here rather than in wrangler.jsonc: all four are optional and
// deployment-specific. wrangler.jsonc's `secrets` block only supports
// `required`, so listing either search secret there would warn on every
// deployment that legitimately configures only the other route -- or neither,
// which leaves chat working and both search routes answering 503.
declare global {
  interface Env {
    /** Base URL of an Anthropic-messages-compatible endpoint, e.g. a cli-proxy-api. */
    SEARCH_MESSAGES_URL?: string;
    SEARCH_MESSAGES_API_KEY?: string;
    /** Defaults to gpt-5.6-luna. */
    SEARCH_MESSAGES_MODEL?: string;
    /** Enables the `/tavily` route. */
    TAVILY_API_KEY?: string;
    /** TypeSafe credential; enables the `/systemone` fast-path route. */
    JEV_API_KEY?: string;
    /** Overrides the pinned System One model. Defaults to `jev-latest`. */
    JEV_MODEL?: string;
  }
}

const TAVILY_ENDPOINT = "https://api.tavily.com/search";

const TYPESAFE_SYSTEM_ONE_ENDPOINT = "https://api.typesafe.ai/v1/systemone";

/** Pinned System One model for the `/systemone` route. */
const DEFAULT_SYSTEM_ONE_MODEL = "jev-latest";

/**
 * Upper bound on questions in one `/systemone` request.
 *
 * The assistant's routing asks six; the ceiling leaves room for that to grow
 * while keeping the route from being used for bulk classification work.
 */
const MAX_SYSTEM_ONE_QUESTIONS = 32;

/**
 * Bound on the whole System One exchange.
 *
 * The client gives up well before this (it is racing the chat round trip it
 * replaces), so this exists to free the Worker rather than to be waited on.
 */
const SYSTEM_ONE_TIMEOUT_MS = 10_000;

// Search + synthesis on one round trip, and this bound covers the whole body
// rather than just the response headers, so it sits well above Tavily's.
const MESSAGES_SEARCH_TIMEOUT_MS = 90_000;

function jsonError(message: string, status: number, headers?: HeadersInit): Response {
  return Response.json({ error: { message, type: "geolibre_proxy_error" } }, { status, headers });
}

function combineAbortSignals(
  requestSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
): AbortSignal {
  if (!requestSignal) return timeoutSignal;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([requestSignal, timeoutSignal]);
  }
  const combined = new AbortController();
  const forward = (source: AbortSignal) => {
    if (!combined.signal.aborted) combined.abort(source.reason);
  };
  if (requestSignal.aborted) {
    forward(requestSignal);
  } else if (timeoutSignal.aborted) {
    forward(timeoutSignal);
  } else {
    requestSignal.addEventListener("abort", () => forward(requestSignal), { once: true });
    timeoutSignal.addEventListener("abort", () => forward(timeoutSignal), { once: true });
  }
  return combined.signal;
}

function parseList(value: string | undefined): Set<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  );
}

function positiveInteger(value: string, fallback: number): number {
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function corsHeaders(origin: string): Headers {
  return new Headers({
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST,OPTIONS",
    "Access-Control-Allow-Headers": "Authorization,Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  });
}

function allowedOrigin(request: Request, env: Env): string | null {
  const origin = request.headers.get("Origin");
  if (!origin || !parseList(env.ALLOWED_ORIGINS).has(origin)) return null;
  return origin;
}

function responseHeaders(origin: string | null): Headers {
  return origin ? corsHeaders(origin) : new Headers();
}

function hasJsonContentType(request: Request): boolean {
  const raw = request.headers.get("Content-Type");
  if (!raw) return false;
  return raw.split(";", 1)[0].trim().toLowerCase() === "application/json";
}

async function hasValidInstanceToken(request: Request, env: Env): Promise<boolean> {
  const supplied = request.headers.get("X-GeoLibre-Instance-Token") ?? "";
  const expected = env.GEOLIBRE_AI_PROXY_TOKEN ?? "";
  if (!supplied || !expected) return false;

  // Digest first: timingSafeEqual throws on a length mismatch, so comparing the
  // raw bytes would have to bail out early and leak the secret's length.
  const encoder = new TextEncoder();
  const [suppliedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(supplied)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(suppliedHash, expectedHash);
}

async function readBoundedJson(
  request: Request | Response,
  maximumBytes: number,
): Promise<Record<string, unknown>> {
  const declaredLength = Number.parseInt(request.headers.get("Content-Length") ?? "", 10);
  if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
    throw new RangeError("Request body is too large");
  }
  if (!request.body) throw new SyntaxError("Request body is required");

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maximumBytes) {
      await reader.cancel("Request body is too large");
      throw new RangeError("Request body is too large");
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SyntaxError("Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function clampOutputTokens(body: Record<string, unknown>, limit: number): void {
  let capped = false;
  for (const field of ["max_tokens", "max_completion_tokens"] as const) {
    if (!(field in body)) continue;
    // Anything that is not a usable positive number -- null, a numeric string,
    // NaN -- would otherwise reach upstream uncapped, so pin it to the limit.
    const requested = body[field];
    const usable = typeof requested === "number" && Number.isFinite(requested) && requested >= 1;
    body[field] = usable ? Math.min(Math.floor(requested as number), limit) : limit;
    capped = true;
  }
  if (!capped) body.max_completion_tokens = limit;
}

export function buildTavilySearchRequest(
  body: Record<string, unknown>,
  query: string,
  now = new Date(),
): Record<string, unknown> {
  const requestedMaxResults =
    typeof body.max_results === "number" && Number.isFinite(body.max_results)
      ? Math.floor(body.max_results)
      : 6;
  const maxResults = Math.min(Math.max(requestedMaxResults, 1), 20);
  const topic = body.topic === "news" ? "news" : "general";
  const request: Record<string, unknown> = {
    query,
    max_results: maxResults,
    topic,
    search_depth: "advanced",
    include_answer: true,
  };
  if (topic === "news" && typeof body.days === "number" && Number.isFinite(body.days)) {
    const days = Math.min(Math.max(Math.floor(body.days), 1), 3650);
    const startDate = new Date(now);
    startDate.setUTCDate(startDate.getUTCDate() - days);
    request.start_date = startDate.toISOString().slice(0, 10);
  }
  return request;
}

const MESSAGES_SEARCH_MODEL_DEFAULT = "gpt-5.6-luna";

// The client contract is Tavily's: {results:[{title,url,content,published_date}],
// answer}. Anthropic's server-side search returns citable titles and URLs but the
// page text arrives as opaque encrypted_content, so the model has to write the
// per-source snippets that ground the impact figures. Asking for the whole
// envelope as JSON keeps that mapping in one place instead of splitting it
// between a synthesis prompt and a post-hoc merge.
/** The client's requested result count, clamped to the documented range. */
export function searchResultLimit(body: Record<string, unknown>): number {
  const requested =
    typeof body.max_results === "number" && Number.isFinite(body.max_results)
      ? Math.floor(body.max_results)
      : 6;
  return Math.min(Math.max(requested, 1), 20);
}

export function buildMessagesSearchRequest(
  body: Record<string, unknown>,
  query: string,
  model = MESSAGES_SEARCH_MODEL_DEFAULT,
): Record<string, unknown> {
  const maxResults = searchResultLimit(body);
  const topic = body.topic === "news" ? "news" : "general";
  const days =
    topic === "news" && typeof body.days === "number" && Number.isFinite(body.days)
      ? Math.min(Math.max(Math.floor(body.days), 1), 3650)
      : undefined;

  const recency =
    days === undefined
      ? topic === "news"
        ? " Prefer recent journalistic coverage."
        : " Retrospective sources are fine; prefer authoritative ones."
      : ` Only use sources published within the last ${days} days.`;

  return {
    model,
    max_tokens: 4096,
    tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 4 }],
    system:
      "You are a search backend. Use the web_search tool, then reply with ONE JSON " +
      "object and nothing else -- no prose, no code fence. Schema: " +
      '{"answer": string, "results": [{"title": string, "url": string, ' +
      '"content": string, "published_date": string}]}. "content" must be a short ' +
      "extract from that specific source supporting the answer, quoting any " +
      'figures it states. "url" must be a URL the search returned; never invent ' +
      'one. Omit "published_date" when the source does not state one. Return at ' +
      `most ${maxResults} results.`,
    messages: [{ role: "user", content: `${query}${recency}` }],
  };
}

interface MessagesSearchPayload {
  results: { title: string; url: string; content: string; published_date?: string }[];
  answer?: string;
  /**
   * Whether the citations could be checked against the search's own hits. False
   * means the URLs are the model's unverified word — logged, not sent, since the
   * client's contract is Tavily's.
   */
  grounded: boolean;
}

function extractJsonObject(text: string): unknown {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?/i, "")
    .replace(/```$/, "");
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start === -1 || end <= start) return undefined;
  try {
    return JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

/**
 * Map an Anthropic messages response onto the Tavily-shaped envelope. Falls back
 * to the raw search hits when the model does not return usable JSON, so a
 * malformed reply still yields citable URLs rather than an error.
 */
export function parseMessagesSearchResponse(data: unknown, limit = 20): MessagesSearchPayload {
  const content = Array.isArray((data as { content?: unknown })?.content)
    ? ((data as { content: unknown[] }).content as Record<string, unknown>[])
    : [];

  const searched = new Map<string, { title: string; published_date?: string }>();
  const textParts: string[] = [];
  let rawSearchHits = 0;
  for (const block of content) {
    if (block?.type === "web_search_tool_result" && Array.isArray(block.content)) {
      for (const hit of block.content as Record<string, unknown>[]) {
        const url = typeof hit?.url === "string" ? hit.url.trim() : "";
        if (!url) continue;
        rawSearchHits += 1;
        if (!/^https?:\/\//i.test(url)) continue;
        // page_age is absent for many pages and arrives as the string "None".
        const age =
          typeof hit.page_age === "string" && hit.page_age !== "None" ? hit.page_age : undefined;
        searched.set(url, {
          title: typeof hit.title === "string" ? hit.title : "",
          published_date: age,
        });
      }
    } else if (block?.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    }
  }

  const parsed = extractJsonObject(textParts.join(""));
  const claimed = Array.isArray((parsed as { results?: unknown })?.results)
    ? ((parsed as { results: unknown[] }).results as Record<string, unknown>[])
    : [];

  // Whether the backend told us what the search actually found. A gateway that
  // fronts a non-Anthropic model returns web_search_tool_result blocks with an
  // empty content array -- the search ran, the citations just never reach us.
  // Checking claimed URLs against that empty set would drop every result and
  // leave the client an answer with no sources at all, so grounding is enforced
  // whenever the search tool returned any raw result entries (even if every
  // returned URL was subsequently discarded for using an unsafe scheme, in
  // which case claimed citations are dropped rather than treated as ungrounded).
  // The residual trust boundary is real and worth naming: against a backend
  // that *always* strips the hits, no URL is ever verified and an invented one
  // would reach the client looking citable. That case is indistinguishable from
  // a genuinely empty search, so the flag rides along on the payload and the
  // route logs it -- an operator pointing SEARCH_MESSAGES_URL at such a backend
  // can see it in the logs rather than infer it.
  const grounded = rawSearchHits > 0;

  const results = claimed
    .map((entry) => {
      const url = typeof entry?.url === "string" ? entry.url.trim() : "";
      if (!/^https?:\/\//i.test(url)) return undefined;
      // Only URLs the search actually returned may be cited: the model writes
      // the snippets, so without this an invented link reaches the client
      // looking exactly as citable as a real one.
      const hit = searched.get(url);
      if (grounded && !hit) return undefined;
      // A citation with no extract does not meet the schema the prompt asks for
      // and grounds nothing, so drop it rather than let it stand in for a real
      // result and suppress the raw-hit fallback below.
      const content = typeof entry.content === "string" ? entry.content : "";
      if (!content.trim()) return undefined;
      const published =
        typeof entry.published_date === "string" && entry.published_date.trim()
          ? entry.published_date.trim()
          : hit?.published_date;
      return {
        title: typeof entry.title === "string" && entry.title ? entry.title : (hit?.title ?? ""),
        url,
        content,
        ...(published ? { published_date: published } : {}),
      };
    })
    .filter((entry): entry is MessagesSearchPayload["results"][number] => entry !== undefined)
    .slice(0, limit);

  const answer =
    typeof (parsed as { answer?: unknown })?.answer === "string"
      ? ((parsed as { answer: string }).answer as string)
      : undefined;

  if (results.length > 0) return { results, answer, grounded };

  // No usable JSON: hand back what the search itself found so the caller still
  // has sources to cite, with the model's prose as the answer.
  return {
    results: [...searched.entries()]
      .map(([url, hit]) => ({
        title: hit.title,
        url,
        content: "",
        ...(hit.published_date ? { published_date: hit.published_date } : {}),
      }))
      .slice(0, limit),
    answer: answer ?? (textParts.join("").trim() || undefined),
    grounded,
  };
}

// Chat and search deliberately draw down one budget per client: both spend the
// same operator's account, so the limit an operator configures is the total an
// individual user may cost them, not a per-route allowance that a client can
// double by alternating routes.
async function rateLimit(request: Request, env: Env): Promise<Response | null> {
  const instanceClient = request.headers.get("X-GeoLibre-Client-IP")?.trim();
  const actor = instanceClient || request.headers.get("CF-Connecting-IP") || "unidentified";
  const { success } = await env.AI_RATE_LIMITER.limit({ key: actor });
  return success
    ? null
    : jsonError("Rate limit exceeded", 429, {
        "Retry-After": "60",
      });
}

function withOrigin(response: Response | null, origin: string | null): Response | null {
  if (!response) return null;
  const headers = new Headers(response.headers);
  for (const [name, value] of responseHeaders(origin)) headers.set(name, value);
  return new Response(response.body, { status: response.status, headers });
}

async function proxyChat(request: Request, env: Env, origin: string | null): Promise<Response> {
  // Check the limit before buffering: otherwise a throttled client can still
  // make the worker hold MAX_BODY_BYTES in memory on every rejected request.
  const limited = withOrigin(await rateLimit(request, env), origin);
  if (limited) return limited;

  const maximumBytes = positiveInteger(env.MAX_BODY_BYTES, 1_048_576);
  let body: Record<string, unknown>;
  try {
    body = await readBoundedJson(request, maximumBytes);
  } catch (error) {
    const status = error instanceof RangeError ? 413 : 400;
    return jsonError(
      error instanceof Error ? error.message : "Invalid request body",
      status,
      responseHeaders(origin),
    );
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return jsonError("messages must be a non-empty array", 400, responseHeaders(origin));
  }

  const allowedModels = parseList(env.ALLOWED_MODELS);
  const requestedModel = typeof body.model === "string" ? body.model.trim() : "";
  const model = requestedModel || env.DEFAULT_MODEL;
  if (!allowedModels.has(model)) {
    return jsonError("The requested model is not allowed", 400, responseHeaders(origin));
  }
  body.model = model;
  clampOutputTokens(body, positiveInteger(env.MAX_OUTPUT_TOKENS, 16_384));
  // Clamp multi-choice generation count to 1 so callers cannot multiply output
  // token usage beyond MAX_OUTPUT_TOKENS.
  if (body.n !== undefined) {
    body.n = 1;
  }

  const endpoint =
    `https://api.cloudflare.com/client/v4/accounts/` +
    `${encodeURIComponent(env.CLOUDFLARE_ACCOUNT_ID)}/ai/v1/chat/completions`;
  // Bound the wait for response headers so a stalled provider fails as a
  // deterministic 504 instead of hanging until the platform kills the request.
  // The timer is cleared once headers arrive, leaving streamed bodies to run to
  // completion however long the generation takes.
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), UPSTREAM_HEADER_TIMEOUT_MS);
  const signal = combineAbortSignals(request.signal, controller.signal);
  let upstream: Response;
  try {
    upstream = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.CF_AI_GATEWAY_TOKEN}`,
        "cf-aig-gateway-id": env.AI_GATEWAY_ID,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      redirect: "manual",
      signal,
    });
  } catch (error) {
    if (request.signal.aborted) {
      return jsonError("Client closed request", 499, responseHeaders(origin));
    }
    if (controller.signal.aborted) {
      return jsonError("Upstream request timed out", 504, responseHeaders(origin));
    }
    throw error;
  } finally {
    clearTimeout(deadline);
  }

  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel().catch(() => undefined);
    return jsonError("Upstream returned an unexpected redirect", 502, responseHeaders(origin));
  }

  const headers = responseHeaders(origin);
  const contentType = upstream.headers.get("content-type");
  if (contentType) headers.set("Content-Type", contentType);
  headers.set("Cache-Control", "no-store");

  console.log(
    JSON.stringify({
      message: "AI proxy request",
      status: upstream.status,
      model,
      gateway: env.AI_GATEWAY_ID,
      colo: request.cf?.colo,
    }),
  );
  return new Response(upstream.body, { status: upstream.status, headers });
}

async function proxyTavily(request: Request, env: Env, origin: string | null): Promise<Response> {
  // Limit first, as proxyChat does, so an unconfigured Worker cannot be probed
  // without bound: the 503 below is cheap, but "cheap" is not "free".
  const limited = withOrigin(await rateLimit(request, env), origin);
  if (limited) return limited;

  const apiKey = env.TAVILY_API_KEY?.trim();
  if (!apiKey) {
    return jsonError("Search is not configured", 503, responseHeaders(origin));
  }

  const maximumBytes = Math.min(positiveInteger(env.MAX_BODY_BYTES, 1_048_576), 65_536);
  let body: Record<string, unknown>;
  try {
    body = await readBoundedJson(request, maximumBytes);
  } catch (error) {
    const status = error instanceof RangeError ? 413 : 400;
    return jsonError(
      error instanceof Error ? error.message : "Invalid request body",
      status,
      responseHeaders(origin),
    );
  }

  const query = typeof body.query === "string" ? body.query.trim() : "";
  if (!query || query.length > 1_000) {
    return jsonError(
      "query must be a non-empty string of at most 1,000 characters",
      400,
      responseHeaders(origin),
    );
  }
  const tavilyBody = buildTavilySearchRequest(body, query);

  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), SEARCH_HEADER_TIMEOUT_MS);
  const signal = combineAbortSignals(request.signal, controller.signal);
  let upstream: Response;
  try {
    upstream = await fetch(TAVILY_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(tavilyBody),
      redirect: "manual",
      signal,
    });
  } catch (error) {
    if (request.signal.aborted) {
      return jsonError("Client closed request", 499, responseHeaders(origin));
    }
    if (controller.signal.aborted) {
      return jsonError("Search request timed out", 504, responseHeaders(origin));
    }
    throw error;
  } finally {
    clearTimeout(deadline);
  }

  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel().catch(() => undefined);
    return jsonError(
      "Search upstream returned an unexpected redirect",
      502,
      responseHeaders(origin),
    );
  }

  const headers = responseHeaders(origin);
  headers.set(
    "Content-Type",
    upstream.headers.get("Content-Type") ?? "application/json; charset=utf-8",
  );
  headers.set("Cache-Control", "no-store");
  console.log(
    JSON.stringify({
      message: "Tavily proxy request",
      status: upstream.status,
      topic: tavilyBody.topic,
      resultLimit: tavilyBody.max_results,
      colo: request.cf?.colo,
    }),
  );
  return new Response(upstream.body, { status: upstream.status, headers });
}

/**
 * Proxy the assistant's TypeSafe fast path (`/systemone`).
 *
 * TypeSafe answers a browser preflight with "Disallowed CORS origin" and sends
 * no `Access-Control-Allow-Origin`, so the web build cannot call it directly at
 * all. Routing it through here gives the browser an origin it is allowed to
 * talk to and keeps the credential server-side, exactly as `/tavily` does —
 * the route is a no-op 503 on deployments that do not configure `JEV_API_KEY`.
 *
 * The fast path exists to beat the chat round trip, so this is deliberately
 * tighter than `/v1/chat/completions`: a small body, a pinned model, a bounded
 * question count, and a short timeout. A request that cannot be answered
 * quickly is worth less to the caller than a refusal it can fall through on.
 */
async function proxySystemOne(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  // Configuration is checked before the limiter here, unlike `/tavily`, and the
  // difference is the call pattern. Search runs when the model decides to use
  // it; routing runs on *every* prompt a managed deployment sends. Drawing a
  // token to answer "not configured" would halve every existing deployment's
  // chat budget for a feature its operator never enabled. The route is already
  // behind the instance-token check in `fetch`, so this is not an open probe,
  // and the client stops asking once it sees this 503.
  const apiKey = env.JEV_API_KEY?.trim();
  if (!apiKey) {
    return jsonError("The fast path is not configured", 503, responseHeaders(origin));
  }

  const limited = withOrigin(await rateLimit(request, env), origin);
  if (limited) return limited;

  // Routing questions are small by construction; anything larger is not a fast
  // path and is refused rather than forwarded.
  const maximumBytes = Math.min(positiveInteger(env.MAX_BODY_BYTES, 1_048_576), 131_072);
  let body: Record<string, unknown>;
  try {
    body = await readBoundedJson(request, maximumBytes);
  } catch (error) {
    const status = error instanceof RangeError ? 413 : 400;
    return jsonError(
      error instanceof Error ? error.message : "Invalid request body",
      status,
      responseHeaders(origin),
    );
  }

  const questions = body.questions;
  if (!questions || typeof questions !== "object" || Array.isArray(questions)) {
    return jsonError("questions must be an object", 400, responseHeaders(origin));
  }
  const questionCount = Object.keys(questions).length;
  if (questionCount === 0 || questionCount > MAX_SYSTEM_ONE_QUESTIONS) {
    return jsonError(
      `questions must hold between 1 and ${MAX_SYSTEM_ONE_QUESTIONS} entries`,
      400,
      responseHeaders(origin),
    );
  }
  if (body.state === undefined || body.state === null) {
    return jsonError("state is required", 400, responseHeaders(origin));
  }

  // Pinned rather than passed through: this proxy exists for GeoLibre's own
  // routing questions, not as an open relay for arbitrary TypeSafe usage.
  const model = env.JEV_MODEL?.trim() || DEFAULT_SYSTEM_ONE_MODEL;

  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), SYSTEM_ONE_TIMEOUT_MS);
  const signal = combineAbortSignals(request.signal, controller.signal);
  let upstream: Response;
  try {
    upstream = await fetch(TYPESAFE_SYSTEM_ONE_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model, state: body.state, questions }),
      redirect: "manual",
      signal,
    });
  } catch (error) {
    if (request.signal.aborted) {
      return jsonError("Client closed request", 499, responseHeaders(origin));
    }
    if (controller.signal.aborted) {
      return jsonError("Fast path timed out", 504, responseHeaders(origin));
    }
    throw error;
  } finally {
    clearTimeout(deadline);
  }

  if (upstream.status >= 300 && upstream.status < 400) {
    await upstream.body?.cancel().catch(() => undefined);
    return jsonError("Fast path returned an unexpected redirect", 502, responseHeaders(origin));
  }

  const headers = responseHeaders(origin);
  headers.set(
    "Content-Type",
    upstream.headers.get("Content-Type") ?? "application/json; charset=utf-8",
  );
  headers.set("Cache-Control", "no-store");
  console.log(
    JSON.stringify({
      message: "System One proxy request",
      status: upstream.status,
      questionCount,
      colo: request.cf?.colo,
    }),
  );
  return new Response(upstream.body, { status: upstream.status, headers });
}

async function proxyMessagesSearch(
  request: Request,
  env: Env,
  origin: string | null,
): Promise<Response> {
  const limited = withOrigin(await rateLimit(request, env), origin);
  if (limited) return limited;

  const endpoint = env.SEARCH_MESSAGES_URL?.trim().replace(/\/+$/, "");
  const apiKey = env.SEARCH_MESSAGES_API_KEY?.trim();
  if (!endpoint || !apiKey) {
    return jsonError("Search is not configured", 503, responseHeaders(origin));
  }

  const maximumBytes = Math.min(positiveInteger(env.MAX_BODY_BYTES, 1_048_576), 65_536);
  let body: Record<string, unknown>;
  try {
    body = await readBoundedJson(request, maximumBytes);
  } catch (error) {
    const status = error instanceof RangeError ? 413 : 400;
    return jsonError(
      error instanceof Error ? error.message : "Invalid request body",
      status,
      responseHeaders(origin),
    );
  }

  const query = typeof body.query === "string" ? body.query.trim() : "";
  if (!query || query.length > 1_000) {
    return jsonError(
      "query must be a non-empty string of at most 1,000 characters",
      400,
      responseHeaders(origin),
    );
  }

  const payload = buildMessagesSearchRequest(
    body,
    query,
    env.SEARCH_MESSAGES_MODEL?.trim() || undefined,
  );

  const controller = new AbortController();
  // A search plus a synthesis pass runs longer than Tavily's own bound. The
  // timer is cleared only in the outer finally, after the body has been read:
  // clearing it when fetch resolves would disarm the abort while the body (where
  // the whole answer actually arrives) was still streaming.
  const deadline = setTimeout(() => controller.abort(), MESSAGES_SEARCH_TIMEOUT_MS);
  const signal = combineAbortSignals(request.signal, controller.signal);
  try {
    let upstream: Response;
    try {
      upstream = await fetch(`${endpoint}/v1/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(payload),
        redirect: "manual",
        signal,
      });
    } catch (error) {
      if (request.signal.aborted) {
        return jsonError("Client closed request", 499, responseHeaders(origin));
      }
      if (controller.signal.aborted) {
        return jsonError("Search request timed out", 504, responseHeaders(origin));
      }
      throw error;
    }

    const headers = responseHeaders(origin);
    headers.set("Content-Type", "application/json; charset=utf-8");
    headers.set("Cache-Control", "no-store");

    if (upstream.status >= 300 && upstream.status < 400) {
      await upstream.body?.cancel().catch(() => undefined);
      return jsonError("Search upstream returned an unexpected redirect", 502, headers);
    }

    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => undefined);
      // Do not forward the upstream body: it can carry provider detail the client
      // has no use for, and its shape is not the client's error contract.
      console.log(
        JSON.stringify({ message: "Messages search upstream error", status: upstream.status }),
      );
      return jsonError("Search upstream error", 502, headers);
    }

    const MAX_MESSAGES_SEARCH_RESPONSE_BYTES = 2 * 1024 * 1024;
    let parsed: ReturnType<typeof parseMessagesSearchResponse>;
    try {
      const upstreamBody = await readBoundedJson(upstream, MAX_MESSAGES_SEARCH_RESPONSE_BYTES);
      parsed = parseMessagesSearchResponse(upstreamBody, searchResultLimit(body));
    } catch {
      // A stalled or cancelled body aborts rather than parses, so separate those
      // cases from a malformed-response error.
      if (request.signal.aborted) {
        return jsonError("Client closed request", 499, headers);
      }
      if (controller.signal.aborted) {
        return jsonError("Search request timed out", 504, headers);
      }
      return jsonError("Search upstream returned an unreadable response", 502, headers);
    }

    console.log(
      JSON.stringify({
        message: "Messages search request",
        status: upstream.status,
        resultCount: parsed.results.length,
        grounded: parsed.grounded,
        colo: request.cf?.colo,
      }),
    );
    // `grounded` is diagnostic, not part of the Tavily-shaped contract.
    const { grounded: _grounded, ...responseBody } = parsed;
    return new Response(JSON.stringify(responseBody), { status: 200, headers });
  } finally {
    clearTimeout(deadline);
  }
}

/** Anonymous search, behind the same instance authentication and client budget as chat. */
async function proxyParallel(request: Request, env: Env, origin: string | null): Promise<Response> {
  const limited = withOrigin(await rateLimit(request, env), origin);
  if (limited) return limited;
  let body: Record<string, unknown>;
  try {
    body = await readBoundedJson(
      request,
      Math.min(positiveInteger(env.MAX_BODY_BYTES, 1_048_576), 65_536),
    );
  } catch (error) {
    return jsonError(
      error instanceof Error ? error.message : "Invalid request body",
      error instanceof RangeError ? 413 : 400,
      responseHeaders(origin),
    );
  }
  const query = typeof body.query === "string" ? body.query.trim() : "";
  if (!query || query.length > 1_000) {
    return jsonError(
      "query must be a non-empty string of at most 1,000 characters",
      400,
      responseHeaders(origin),
    );
  }
  const signal = combineAbortSignals(request.signal, AbortSignal.timeout(20_000));
  try {
    const results = await parallelSearch(query, signal);
    signal.throwIfAborted();
    const headers = responseHeaders(origin);
    headers.set("Cache-Control", "no-store");
    return Response.json({ results }, { headers });
  } catch (error) {
    if (signal.aborted) {
      return jsonError("Search request timed out or cancelled", 504, responseHeaders(origin));
    }
    // MCP errors may include the upstream response body, including the search query.
    const code =
      error instanceof Error && "code" in error && typeof error.code === "number"
        ? error.code
        : undefined;
    console.error(JSON.stringify({ message: "Parallel search upstream error", code }));
    return jsonError("Upstream request failed", 502, responseHeaders(origin));
  }
}

export const handler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ ok: true });
    }

    const origin = allowedOrigin(request, env);
    if (!(await hasValidInstanceToken(request, env))) {
      return jsonError("Unauthorized", 401, responseHeaders(origin));
    }
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: responseHeaders(origin),
      });
    }
    if (
      url.pathname !== "/v1/chat/completions" &&
      url.pathname !== "/search" &&
      url.pathname !== "/tavily" &&
      url.pathname !== "/parallel" &&
      url.pathname !== "/systemone"
    ) {
      return jsonError("Not found", 404, responseHeaders(origin));
    }
    if (request.method !== "POST") {
      return jsonError("Method not allowed", 405, responseHeaders(origin));
    }
    if (!hasJsonContentType(request)) {
      return jsonError("Content-Type must be application/json", 415, responseHeaders(origin));
    }

    try {
      if (url.pathname === "/search") {
        return await proxyMessagesSearch(request, env, origin);
      }
      if (url.pathname === "/parallel") {
        return await proxyParallel(request, env, origin);
      }
      if (url.pathname === "/tavily") {
        return await proxyTavily(request, env, origin);
      }
      if (url.pathname === "/systemone") {
        return await proxySystemOne(request, env, origin);
      }
      return await proxyChat(request, env, origin);
    } catch (error) {
      console.error(
        JSON.stringify({
          message: "AI proxy failure",
          error: error instanceof Error ? error.message : String(error),
          path: url.pathname,
        }),
      );
      return jsonError("Upstream request failed", 502, responseHeaders(origin));
    }
  },
} satisfies ExportedHandler<Env>;

export default handler;
