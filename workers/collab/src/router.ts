import { extractBearerToken, isAllowedOrigin, isIdentityConfigured } from "@geolibre/collab-core";
import { sessionCreationRateStatus, type RateLimitLike } from "./session-rate-limit";

// Unambiguous base32 alphabet (no 0/1/O/I) for human-shareable session codes.
const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_LENGTH = 8;
const SESSION_ID_RE = /^[2-9A-HJ-NP-Z]{8}$/;

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400",
};

export interface SessionStubLike {
  fetch(input: Request | string, init?: { method?: string; body?: string }): Promise<Response>;
}

export interface RouterEnv {
  getSessionStub(sessionId: string): SessionStubLike;
  rateLimiter?: RateLimitLike;
  allowedOrigins?: string;
  identitySecret?: string;
}

function randomCode(): string {
  const bytes = new Uint8Array(CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let code = "";
  for (const byte of bytes) {
    code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  }
  return code;
}

function randomToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function json(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders, ...CORS_HEADERS },
  });
}

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value);
  return new Response(res.body, { status: res.status, headers });
}

/**
 * Pure request router for the Cloudflare collab worker, decoupled from
 * `cloudflare:workers` so route forwarding (query params, Authorization header,
 * CORS headers) can be tested directly in Node.
 */
export async function routeCollabRequest(request: Request, env: RouterEnv): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  // Create a session.
  if (url.pathname === "/sessions" && request.method === "POST") {
    const origin = request.headers.get("Origin") ?? request.headers.get("Referer");
    if (!isAllowedOrigin(origin, env.allowedOrigins)) {
      return json({ error: "Origin not allowed to create sessions." }, 403);
    }

    const clientKey = request.headers.get("CF-Connecting-IP") ?? origin ?? "anonymous";
    const rateStatus = await sessionCreationRateStatus(env.rateLimiter, clientKey);
    if (rateStatus !== null) {
      return json(
        {
          error:
            rateStatus === 429
              ? "Too many session creation requests. Please try again later."
              : "Session creation is temporarily unavailable. Please try again later.",
        },
        rateStatus,
      );
    }

    const MAX_CREATE_SESSION_BODY_BYTES = 16 * 1024;
    const contentLength = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_CREATE_SESSION_BODY_BYTES) {
      return json({ error: "Request body is too large." }, 413);
    }
    let rawBody = "";
    if (request.body) {
      const reader = request.body.getReader();
      const decoder = new TextDecoder();
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_CREATE_SESSION_BODY_BYTES) {
            await reader.cancel().catch(() => {});
            return json({ error: "Request body is too large." }, 413);
          }
          rawBody += decoder.decode(value, { stream: true });
        }
        rawBody += decoder.decode();
      } catch {
        rawBody = "";
      }
    }
    let parsedBody: unknown = {};
    if (rawBody.trim()) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = {};
      }
    }
    const body = (
      parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody) ? parsedBody : {}
    ) as {
      mode?: string;
      requireIdentity?: boolean;
    };
    const mode = body.mode === "view-only" ? "view-only" : "co-edit";
    const requireIdentity = body.requireIdentity === true;
    if (requireIdentity && !isIdentityConfigured(env.identitySecret)) {
      return json({ error: "This relay has no sign-in provider configured." }, 400);
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      const sessionId = randomCode();
      const hostToken = randomToken();
      const stub = env.getSessionStub(sessionId);
      const initRes = await stub.fetch("https://collab/init", {
        method: "POST",
        body: JSON.stringify({ sessionId, mode, hostToken, requireIdentity }),
      });
      const initBody = (await initRes.json().catch(() => ({}))) as {
        alreadyInitialized?: boolean;
      };
      if (!initBody.alreadyInitialized) {
        return json({ sessionId, hostToken, mode, requireIdentity });
      }
    }
    return json({ error: "Could not allocate a session code. Please try again." }, 503);
  }

  // Join a session over WebSocket: /sessions/:id/ws
  const wsMatch = url.pathname.match(/^\/sessions\/([^/]+)\/ws$/);
  if (wsMatch && request.method === "GET") {
    const sessionId = wsMatch[1];
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected websocket", { status: 426 });
    }
    if (!SESSION_ID_RE.test(sessionId)) {
      return new Response("Unknown session", { status: 404 });
    }
    const stub = env.getSessionStub(sessionId);
    return stub.fetch(new Request("https://collab/ws", request));
  }

  // Host-only session log: GET downloads it, DELETE clears it.
  const logMatch = url.pathname.match(/^\/sessions\/([^/]+)\/log$/);
  if (logMatch && (request.method === "GET" || request.method === "DELETE")) {
    const sessionId = logMatch[1];
    if (
      !extractBearerToken(request.headers.get("Authorization")) ||
      !SESSION_ID_RE.test(sessionId)
    ) {
      return json({ error: "Forbidden" }, 403);
    }
    const stub = env.getSessionStub(sessionId);
    const res = await stub.fetch(new Request("https://collab/log", request));
    return withCors(res);
  }

  // Host-only compact snapshot: GET returns JSON or binary Yjs state.
  const snapshotMatch = url.pathname.match(/^\/sessions\/([^/]+)\/snapshot$/);
  if (snapshotMatch && request.method === "GET") {
    const sessionId = snapshotMatch[1];
    if (!extractBearerToken(request.headers.get("Authorization"))) {
      return json({ error: "Unauthorized" }, 401, { "WWW-Authenticate": "Bearer" });
    }
    if (!SESSION_ID_RE.test(sessionId)) {
      return json({ error: "Forbidden" }, 403);
    }
    const stub = env.getSessionStub(sessionId);
    const internalUrl = new URL("https://collab/snapshot");
    internalUrl.search = url.search;
    internalUrl.searchParams.set("_sessionId", sessionId);
    const res = await stub.fetch(new Request(internalUrl.toString(), request));
    return withCors(res);
  }

  // Host-only session telemetry: GET returns peer, doc, and checkpoint stats.
  const statsMatch = url.pathname.match(/^\/sessions\/([^/]+)\/stats$/);
  if (statsMatch && request.method === "GET") {
    const sessionId = statsMatch[1];
    if (!extractBearerToken(request.headers.get("Authorization"))) {
      return json({ error: "Unauthorized" }, 401, { "WWW-Authenticate": "Bearer" });
    }
    if (!SESSION_ID_RE.test(sessionId)) {
      return json({ error: "Forbidden" }, 403);
    }
    const stub = env.getSessionStub(sessionId);
    const internalUrl = new URL("https://collab/stats");
    internalUrl.searchParams.set("_sessionId", sessionId);
    const res = await stub.fetch(new Request(internalUrl.toString(), request));
    return withCors(res);
  }

  if (url.pathname === "/" || url.pathname === "/health") {
    return json({
      ok: true,
      service: "geolibre-collab",
      identitySupported: isIdentityConfigured(env.identitySecret),
    });
  }

  return json({ error: "Not found" }, 404);
}
