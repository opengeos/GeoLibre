import type { App } from "@modelcontextprotocol/ext-apps";
import type { AddProtocolAction, RequestTransformFunction } from "maplibre-gl";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { z } from "zod";
import { createElement, Map as MapIcon } from "lucide";
import { onPreviewLocaleChange, previewI18n } from "./preview-i18n";

const t = previewI18n.getFixedT(null, "translation", "mcpPreview.networkConsent");

const PREFIX = "geolibre-preview://";
const MAX_BYTES = 4 * 1024 * 1024;
const grantSchema = z.object({
  grant: z.string().min(1),
  expiresIn: z.number().positive().max(300),
});
const resourceSchema = z.object({
  data: z.string().max(4 * Math.ceil(MAX_BYTES / 3)),
  mimeType: z.string().min(1),
  cacheControl: z.string().optional(),
  expires: z.string().optional(),
  rangeStart: z.number().int().nonnegative().optional(),
  totalSize: z.number().int().nonnegative().optional(),
});

/** Bytes one {@link NetworkConsent.fetchRange} call returns. */
export interface PreviewRange {
  data: ArrayBuffer;
  /** The resource's full size, when the server reported it. */
  totalSize?: number;
  cacheControl?: string;
  expires?: string;
}

export type PreviewToolTransport = App["callServerTool"];

export interface NetworkConsent {
  transformRequest: RequestTransformFunction;
  load: AddProtocolAction;
  /**
   * Read `length` bytes at `offset` through the same consent and grant path as
   * {@link load}. A read larger than the server's 4 MiB response cap is split
   * into several requests. Used for PMTiles archives and Cloud Optimized
   * GeoTIFFs, which are read by HTTP range rather than whole.
   */
  fetchRange(
    url: string,
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<PreviewRange>;
  /**
   * Fetch and parse a bounded JSON resource (up to 4 MiB) through the same
   * consent, origin-grant, and Python server fetch path as {@link load}.
   * Used for remote GeoJSON layers and public ArcGIS REST queries/metadata.
   */
  fetchJson(url: string, signal?: AbortSignal): Promise<unknown>;
  /** Origins currently declined by the user in this preview session. */
  getBlockedOrigins(): string[];
  /**
   * Open the consent dialog to let the user review and optionally allow
   * previously blocked origins in this session. Returns true if blocked
   * origins were allowed.
   */
  reviewBlockedOrigins(): Promise<boolean>;
  dispose(): Promise<void>;
}

/** The largest single range the Python server returns (its response cap). */
export const MAX_RANGE_BYTES = MAX_BYTES;

export async function closeMapPreview(
  previewId: string,
  callServerTool: PreviewToolTransport,
): Promise<void> {
  try {
    await callServerTool(
      { name: "close_map_preview", arguments: { preview_id: previewId } },
      { timeout: 2000 },
    );
  } catch {
    // Revocation is best-effort when the host disconnects; server expiry remains mandatory.
  }
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      signal.removeEventListener("abort", abort);
      reject(signal.reason ?? new DOMException("Request cancelled", "AbortError"));
    };
    signal.addEventListener("abort", abort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

function safeReason(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/https?:\/\/[^\s"'<>]+/gi, (value) => {
      try {
        return new URL(value).origin;
      } catch {
        return "[remote URL]";
      }
    })
    .replace(/([?&](?:[^=\s&]+)=)[^\s&]+/g, "$1[redacted]")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .slice(0, 400);
}

function toolPayload(result: CallToolResult): unknown {
  if (!result || typeof result !== "object")
    throw new Error(
      "The host returned an invalid server-tool response. Reopen the preview or update the GeoLibre MCP server.",
    );
  if (result.isError) {
    throw new Error(
      result.content?.find((item) => item.type === "text")?.text ||
        "The GeoLibre Python server rejected the request.",
    );
  }
  // Do not treat cached text content as resource bytes or a grant.
  if (!result.structuredContent)
    throw new Error(
      "The host returned no structured server-tool data. Reopen the preview or update the GeoLibre MCP server.",
    );
  return result.structuredContent;
}

function decodeResource(encoded: string): ArrayBuffer {
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new Error(
      "The server returned invalid base64 resource data. Reopen the preview or update the GeoLibre MCP server.",
    );
  }
  const binary = atob(encoded);
  if (binary.length > MAX_BYTES)
    throw new Error("The server resource exceeds the preview's 4 MiB limit.");
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

export function createNetworkConsent(
  panel: HTMLElement,
  previewId: string,
  callServerTool: PreviewToolTransport,
  onUnsupported: (message: string) => void,
  initialOrigins: readonly string[],
  onStateChange?: () => void,
): NetworkConsent {
  if (!previewId)
    throw new Error(
      "The server returned no preview session. Reopen the preview or update the GeoLibre MCP server.",
    );
  const decisions = new Map<string, boolean>();
  const origins = new Set(initialOrigins);
  const pending = new Map<
    string,
    {
      promise: Promise<boolean>;
      resolve: (allowed: boolean) => void;
      waiters: number;
    }
  >();
  const grants = new Map<string, { token: string; expiresAt: number }>();
  const acquiring = new Map<
    string,
    {
      promise: Promise<string>;
      controller: AbortController;
      waiters: number;
    }
  >();
  const lifecycle = new AbortController();
  let disposal: Promise<void> | undefined;
  let previousFocus: HTMLElement | null = null;
  let reviewing: { promise: Promise<boolean>; resolve: (allowed: boolean) => void } | null = null;

  function getBlockedOrigins(): string[] {
    const blocked: string[] = [];
    for (const origin of origins) {
      if (decisions.get(origin) === false) blocked.push(origin);
    }
    return blocked;
  }

  function decideAll(allowed: boolean): void {
    if (lifecycle.signal.aborted) return;
    if (reviewing && pending.size === 0) {
      const activeReview = reviewing;
      reviewing = null;
      if (allowed) {
        // Flip only blocked origins currently displayed in this session.
        for (const origin of origins) {
          if (decisions.get(origin) === false) decisions.set(origin, true);
        }
      }
      showPrompt();
      onStateChange?.();
      activeReview.resolve(allowed);
      return;
    }
    // Consent covers the displayed project origins, even if their requests have
    // not started yet. Never approve an origin discovered after this decision.
    for (const origin of origins) {
      if (!decisions.has(origin)) decisions.set(origin, allowed);
    }
    for (const [origin, entry] of pending) entry.resolve(decisions.get(origin) === true);
    pending.clear();
    // If a blocked-origins review was interrupted by a new pending origin,
    // cancel the stale review cleanly without silently unblocking earlier blocks.
    let interruptedReview: { resolve: (allowed: boolean) => void } | null = null;
    if (reviewing) {
      interruptedReview = reviewing;
      reviewing = null;
    }
    showPrompt();
    onStateChange?.();
    interruptedReview?.resolve(false);
  }

  function showPrompt(): void {
    const isReviewMode = reviewing !== null && pending.size === 0;
    const shouldShow = pending.size > 0 || isReviewMode;
    const wasOpen = !panel.hidden && panel.childElementCount > 0;
    const focusedAction = (document.activeElement as HTMLElement | null)?.dataset.consentAction;
    if (!wasOpen && shouldShow) {
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    panel.replaceChildren();
    panel.hidden = !shouldShow;
    if (panel.hidden) {
      if (wasOpen) previousFocus?.focus();
      return;
    }
    const card = document.createElement("div");
    card.className = "consent-card";
    const header = document.createElement("div");
    header.className = "consent-header";
    const mark = document.createElement("span");
    mark.className = "consent-mark";
    mark.setAttribute("aria-hidden", "true");
    mark.append(createElement(MapIcon, { width: 24, height: 24 }));
    const heading = document.createElement("div");
    const label = document.createElement("p");
    label.className = "consent-eyebrow";
    label.textContent = t("previewLabel");
    const title = document.createElement("h2");
    title.id = "consent-title";
    title.textContent = t(isReviewMode ? "reviewTitle" : "title");
    heading.append(label, title);
    header.append(mark, heading);
    const description = document.createElement("p");
    description.id = "consent-description";
    description.className = "consent-description";
    description.textContent = t(isReviewMode ? "reviewDescription" : "description");
    const visibleOrigins = isReviewMode ? getBlockedOrigins() : [...origins];
    const count = document.createElement("p");
    count.className = "consent-count";
    count.textContent = t("servers", { count: visibleOrigins.length });
    const list = document.createElement("ul");
    list.className = "consent-origins";
    for (const origin of visibleOrigins) {
      const item = document.createElement("li");
      const address = document.createElement("code");
      address.dir = "ltr";
      address.textContent = origin;
      item.append(address);
      const decision = decisions.get(origin);
      if (decision !== undefined) {
        const badge = document.createElement("span");
        badge.className = "consent-decision";
        badge.textContent = t(decision ? "allowed" : "blocked");
        item.append(badge);
      }
      list.append(item);
    }
    const privacy = document.createElement("p");
    privacy.id = "consent-privacy";
    privacy.className = "consent-privacy";
    privacy.textContent = t("privacy");
    const scope = document.createElement("p");
    scope.id = "consent-scope";
    scope.className = "consent-scope";
    scope.textContent = t("scope");
    const actions = document.createElement("div");
    actions.className = "consent-actions";
    const block = document.createElement("button");
    block.type = "button";
    block.dataset.consentAction = "block";
    block.textContent = t(isReviewMode ? "keepBlocked" : "blockAll");
    block.addEventListener("click", () => decideAll(false));
    const allow = document.createElement("button");
    allow.type = "button";
    allow.dataset.consentAction = "allow";
    allow.className = "consent-allow";
    allow.textContent = t(isReviewMode ? "allowBlocked" : "allowAll");
    allow.addEventListener("click", () => decideAll(true));
    actions.append(block, allow);
    card.append(header, description, count, list, privacy, scope, actions);
    panel.append(card);
    (focusedAction === "allow" ? allow : block).focus();
  }

  const unsubscribeLocale = onPreviewLocaleChange(() => {
    if (!panel.hidden) showPrompt();
  });

  function reviewBlockedOrigins(): Promise<boolean> {
    if (lifecycle.signal.aborted || pending.size > 0 || getBlockedOrigins().length === 0) {
      return Promise.resolve(false);
    }
    if (reviewing) return reviewing.promise;
    let resolve!: (allowed: boolean) => void;
    const promise = new Promise<boolean>((done) => {
      resolve = done;
    });
    reviewing = { promise, resolve };
    showPrompt();
    return promise;
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (panel.hidden) return;
    if (event.key === "Escape") {
      event.preventDefault();
      decideAll(false);
    } else if (event.key === "Tab") {
      const buttons = panel.querySelectorAll<HTMLButtonElement>("button");
      const first = buttons[0];
      const last = buttons[buttons.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    }
  }
  panel.addEventListener("keydown", onKeyDown);

  async function approve(origin: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    let allowed = decisions.get(origin);
    if (allowed === undefined) {
      let entry = pending.get(origin);
      if (!entry) {
        let resolve!: (allowed: boolean) => void;
        const promise = new Promise<boolean>((done) => {
          resolve = done;
        });
        entry = { promise, resolve, waiters: 0 };
        pending.set(origin, entry);
        const isNewOrigin = !origins.has(origin);
        origins.add(origin);
        if (pending.size === 1 || isNewOrigin) showPrompt();
      }
      const current = entry;
      current.waiters++;
      try {
        allowed = await abortable(current.promise, signal);
      } finally {
        current.waiters--;
        if (current.waiters === 0 && pending.get(origin) === current) {
          pending.delete(origin);
          current.resolve(false);
          showPrompt();
        }
      }
    }
    signal.throwIfAborted();
    if (!allowed)
      throw new Error(
        `Fetching from ${origin} was declined. Review blocked connections or reopen the preview to change this choice.`,
      );
  }

  async function getGrant(origin: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const cached = grants.get(origin);
    if (cached && cached.expiresAt - Date.now() > 5000) return cached.token;
    grants.delete(origin);
    let entry = acquiring.get(origin);
    if (!entry) {
      const controller = new AbortController();
      const startedAt = Date.now();
      const current = { controller, waiters: 0, promise: undefined! as Promise<string> };
      acquiring.set(origin, current);
      current.promise = (async () => {
        try {
          const result = await callServerTool(
            {
              name: "approve_map_origin",
              arguments: { preview_id: previewId, origin },
            },
            { signal: controller.signal },
          );
          controller.signal.throwIfAborted();
          lifecycle.signal.throwIfAborted();
          const parsed = grantSchema.safeParse(toolPayload(result));
          if (!parsed.success)
            throw new Error(
              "The server returned an invalid origin grant. Reopen the preview or update the GeoLibre MCP server.",
            );
          const expiresAt = startedAt + parsed.data.expiresIn * 1000;
          if (expiresAt <= Date.now())
            throw new Error(
              "The server returned an expired origin grant. Retry the resource or reopen the preview.",
            );
          grants.set(origin, { token: parsed.data.grant, expiresAt });
          return parsed.data.grant;
        } finally {
          if (acquiring.get(origin) === current) acquiring.delete(origin);
        }
      })();
      entry = current;
    }
    const current = entry;
    current.waiters++;
    try {
      return await abortable(current.promise, signal);
    } finally {
      current.waiters--;
      if (current.waiters === 0 && acquiring.get(origin) === current) {
        acquiring.delete(origin);
        current.controller.abort();
      }
    }
  }

  function parseUrl(value: string): URL {
    if (/[\u0000-\u001f\u007f]/.test(value))
      throw new Error("The preview cannot fetch a URL containing control characters.");
    let url: URL;
    try {
      url = new URL(value, window.location.href);
    } catch {
      throw new Error("The preview resource URL is invalid.");
    }
    if (url.username || url.password)
      throw new Error(
        `The preview cannot fetch credential-bearing URLs from ${url.origin}. Use a public URL without a username or password.`,
      );
    return url;
  }

  const transformRequest: RequestTransformFunction = (value) => {
    const url = parseUrl(value);
    if (url.protocol === "http:" || url.protocol === "https:") return { url: PREFIX + url.href };
    if (url.protocol === "data:" || url.protocol === "blob:") return { url: value };
    throw new Error(`This preview cannot fetch ${url.protocol} resources.`);
  };

  /** One consented `fetch_map_resource` call, optionally for a byte range. */
  async function fetchResource(
    url: URL,
    signal: AbortSignal,
    range?: { offset: number; length: number },
  ): Promise<{ bytes: ArrayBuffer; resource: z.infer<typeof resourceSchema> }> {
    await approve(url.origin, signal);
    const grant = await getGrant(url.origin, signal);
    signal.throwIfAborted();
    const result = await abortable(
      callServerTool(
        {
          name: "fetch_map_resource",
          arguments: { preview_id: previewId, grant, url: url.href, ...range },
        },
        { signal },
      ),
      signal,
    );
    signal.throwIfAborted();
    const parsed = resourceSchema.safeParse(toolPayload(result));
    if (!parsed.success)
      throw new Error(
        "The server returned invalid resource data. Reopen the preview or update the GeoLibre MCP server.",
      );
    if (range && parsed.data.rangeStart !== range.offset) throw new Error(t("unexpectedByteRange"));
    return { bytes: decodeResource(parsed.data.data), resource: parsed.data };
  }

  function remoteUrl(value: string): URL {
    const url = parseUrl(value);
    if (url.protocol !== "http:" && url.protocol !== "https:")
      throw new Error(`This preview cannot fetch ${url.protocol} resources.`);
    return url;
  }

  const fetchRange: NetworkConsent["fetchRange"] = async (value, offset, length, outer) => {
    const signal = outer ? AbortSignal.any([outer, lifecycle.signal]) : lifecycle.signal;
    signal.throwIfAborted();
    const url = remoteUrl(value);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1)
      throw new Error(t("invalidByteRange"));
    try {
      const chunks: Uint8Array[] = [];
      let received = 0;
      let totalSize: number | undefined;
      let headers: { cacheControl?: string; expires?: string } = {};
      while (received < length) {
        const want = Math.min(MAX_RANGE_BYTES, length - received);
        const { bytes, resource } = await fetchResource(url, signal, {
          offset: offset + received,
          length: want,
        });
        totalSize = resource.totalSize ?? totalSize;
        headers = {
          cacheControl: resource.cacheControl,
          expires: resource.expires,
        };
        if (bytes.byteLength > want) throw new Error(t("excessRangeBytes"));
        chunks.push(new Uint8Array(bytes));
        received += bytes.byteLength;
        // A server may return a partial chunk before EOF. Keep filling the
        // requested range until it reports EOF or the known resource ends.
        if (bytes.byteLength === 0 || (totalSize !== undefined && offset + received >= totalSize))
          break;
      }
      const data = new Uint8Array(received);
      let position = 0;
      for (const chunk of chunks) {
        data.set(chunk, position);
        position += chunk.byteLength;
      }
      return { data: data.buffer, totalSize, ...headers };
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`Could not fetch from ${url.origin}: ${safeReason(error)}`);
    }
  };

  const fetchJson: NetworkConsent["fetchJson"] = async (value, outer) => {
    const signal = outer ? AbortSignal.any([outer, lifecycle.signal]) : lifecycle.signal;
    signal.throwIfAborted();
    const url = remoteUrl(value);
    try {
      const { bytes } = await fetchResource(url, signal);
      signal.throwIfAborted();
      try {
        return JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        throw new Error("The server resource is not valid JSON. Check the public resource URL.");
      }
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`Could not fetch from ${url.origin}: ${safeReason(error)}`);
    }
  };

  const load: AddProtocolAction = async (request, controller) => {
    const signal = AbortSignal.any([controller.signal, lifecycle.signal]);
    signal.throwIfAborted();
    if (!request.url.startsWith(PREFIX))
      throw new Error("The preview resource protocol is invalid.");
    const url = remoteUrl(request.url.slice(PREFIX.length));
    if ((request.method && request.method !== "GET") || request.body != null)
      throw new Error(`The preview supports only public GET resources from ${url.origin}.`);
    try {
      const { bytes, resource } = await fetchResource(url, signal);
      let data = request.type === "string" ? new TextDecoder().decode(bytes) : bytes;
      if (request.type === "json") {
        try {
          data = JSON.parse(new TextDecoder().decode(bytes));
        } catch {
          throw new Error("The server resource is not valid JSON. Check the public resource URL.");
        }
      }
      // MapLibre video sources assign <source src> directly and bypass request
      // transforms. Remove them before a fetched style can instantiate media.
      if (
        request.type === "json" &&
        data &&
        typeof data === "object" &&
        "sources" in data &&
        "layers" in data &&
        Array.isArray(data.layers)
      ) {
        const sources = data.sources;
        if (sources && typeof sources === "object" && !Array.isArray(sources)) {
          const omitted = new Set<string>();
          for (const [id, source] of Object.entries(sources)) {
            if (
              source &&
              typeof source === "object" &&
              "type" in source &&
              source.type === "video"
            ) {
              omitted.add(id);
              delete (sources as Record<string, unknown>)[id];
              onUnsupported(
                `Basemap video source “${id}” is not shown because video loading bypasses preview network consent.`,
              );
            }
          }
          if (omitted.size)
            data.layers = data.layers.filter(
              (layer: { source?: string }) => !layer.source || !omitted.has(layer.source),
            );
        }
      }
      return {
        data,
        cacheControl: resource.cacheControl,
        expires: resource.expires,
      };
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`Could not fetch from ${url.origin}: ${safeReason(error)}`);
    }
  };

  return {
    transformRequest,
    load,
    fetchRange,
    fetchJson,
    getBlockedOrigins,
    reviewBlockedOrigins,
    dispose(): Promise<void> {
      if (disposal) return disposal;
      lifecycle.abort(new DOMException("Preview closed", "AbortError"));
      unsubscribeLocale();
      if (reviewing) {
        const activeReview = reviewing;
        reviewing = null;
        activeReview.resolve(false);
      }
      for (const entry of pending.values()) entry.resolve(false);
      pending.clear();
      decisions.clear();
      grants.clear();
      for (const entry of acquiring.values()) entry.controller.abort();
      acquiring.clear();
      panel.removeEventListener("keydown", onKeyDown);
      panel.replaceChildren();
      panel.hidden = true;
      disposal = closeMapPreview(previewId, callServerTool);
      return disposal;
    },
  };
}
