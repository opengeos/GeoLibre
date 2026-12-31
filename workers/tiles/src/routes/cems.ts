import { CEMS_ARCHIVE, CEMS_DASHBOARD, fetchAllowlistedUpstream } from "../allowlisted-fetch";
import { coalesceStreamedResponse } from "./coalesce";
import { CORS_HEADERS, isAllowedProxyOrigin } from "./shared";

// Keep the public metadata API narrow. The plugin downloads product files directly.
function cemsUpstream({ pathname, searchParams }: URL): string | null {
  const keys = [...searchParams.keys()];
  if (pathname === "/cems/catalog" || pathname === "/cems/archive-catalog") {
    if (
      keys.some((key) => key !== "limit" && key !== "offset") ||
      new Set(keys).size !== keys.length
    )
      return null;
    const limit = searchParams.get("limit") ?? "100";
    const offset = searchParams.get("offset") ?? "0";
    if (!/^(?:[1-9]\d?|100)$/.test(limit) || !/^(?:0|[1-9]\d{0,5})$/.test(offset)) return null;
    const base =
      pathname === "/cems/catalog"
        ? `${CEMS_DASHBOARD}/public-activations-info/`
        : `${CEMS_ARCHIVE}/api/activations/`;
    return `${base}?limit=${limit}${offset === "0" ? "" : `&offset=${offset}`}`;
  }
  const code = searchParams.get("code")?.toUpperCase();
  if (keys.length !== 1 || !code || !/^EMSR\d{1,8}$/.test(code)) return null;
  switch (pathname) {
    case "/cems/activation":
      return `${CEMS_DASHBOARD}/public-activations/?code=${code}`;
    case "/cems/archive-activation":
      return `${CEMS_ARCHIVE}/api/activations/${code}/`;
    case "/cems/archive-page":
      return `${CEMS_ARCHIVE}/${code}/`;
    default:
      return null;
  }
}

export async function handleCems(request: Request, url: URL): Promise<Response> {
  const error = (status: number) =>
    new Response(null, {
      status,
      headers: { ...CORS_HEADERS, "cache-control": "no-store" },
    });
  if (!isAllowedProxyOrigin(request.headers.get("origin"))) return error(403);
  const upstream = cemsUpstream(url);
  if (!upstream) return error(400);
  // The viewer parses the archive's public download links with DOMParser.
  // Never serve upstream HTML as an executable document on the relay origin.
  const page = url.pathname === "/cems/archive-page";
  return coalesceStreamedResponse(
    `cems:${upstream}`,
    async (signal) => {
      try {
        const response = await fetchAllowlistedUpstream(upstream, {
          signal,
          redirect: "error",
          headers: { accept: page ? "text/html" : "application/json" },
          cf: { cacheEverything: true, cacheTtlByStatus: { "200": 60, "300-599": -1 } },
        });
        const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
        if (response.status !== 200 || type !== (page ? "text/html" : "application/json")) {
          await response.body?.cancel().catch(() => {});
          return error(response.status >= 400 ? response.status : 502);
        }
        return new Response(response.body, {
          headers: {
            ...CORS_HEADERS,
            "content-type": page ? "text/plain; charset=utf-8" : "application/json",
            "x-content-type-options": "nosniff",
            "cache-control": "public, max-age=60",
          },
        });
      } catch {
        return error(502);
      }
    },
    { onStreamError: () => error(502) },
  );
}
