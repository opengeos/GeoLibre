/* Strict offline mode: service-worker half of the network
 * policy. Imported by the workbox-generated sw.js before its own handlers, so a
 * blocked request is answered here (503) and never reaches a runtime cache or
 * the network. Covers what the page's fetch wrapper cannot: <img>, CSS, fonts,
 * workers and anything a third-party script loads by element.
 *
 * The page posts { type: "geolibre:network-policy", mode, allowedOrigins } on
 * every change and on controllerchange; the last value is kept in the Cache API
 * so a worker restarted while idle enforces the same mode before the page can
 * re-send it.
 */
/* eslint-disable no-restricted-globals */
const POLICY_CACHE = "geolibre-network-policy";
const POLICY_KEY = "/__geolibre_network_policy__";
const MESSAGE_TYPE = "geolibre:network-policy";

let policy = null;
const policyReady = loadPolicy();

async function loadPolicy() {
  try {
    const cache = await caches.open(POLICY_CACHE);
    const stored = await cache.match(POLICY_KEY);
    policy = stored ? await stored.json() : { mode: "online", allowedOrigins: [] };
  } catch {
    policy = { mode: "online", allowedOrigins: [] };
  }
  return policy;
}

async function savePolicy(next) {
  policy = next;
  try {
    const cache = await caches.open(POLICY_CACHE);
    await cache.put(POLICY_KEY, new Response(JSON.stringify(next), {
      headers: { "content-type": "application/json" },
    }));
  } catch {
    // Memory copy still applies for this worker's lifetime.
  }
}

function isLoopback(hostname) {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    host.endsWith(".localhost")
  );
}

function isAllowed(url, current) {
  if (!current || current.mode !== "strict-offline") return true;
  if (url.origin === self.location.origin) return true;
  if (url.protocol !== "http:" && url.protocol !== "https:") return true;
  if (isLoopback(url.hostname)) return true;
  return (current.allowedOrigins || []).includes(url.origin);
}

function blockedResponse() {
  return new Response("Blocked by strict offline mode", {
    status: 503,
    statusText: "Strict offline mode",
    headers: { "content-type": "text/plain", "x-geolibre-network-policy": "strict-offline" },
  });
}

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || data.type !== MESSAGE_TYPE) return;
  const mode = data.mode === "strict-offline" ? "strict-offline" : "online";
  const allowedOrigins = Array.isArray(data.allowedOrigins)
    ? data.allowedOrigins.filter((origin) => typeof origin === "string")
    : [];
  event.waitUntil(savePolicy({ mode, allowedOrigins }));
});

self.addEventListener("fetch", (event) => {
  let url;
  try {
    url = new URL(event.request.url);
  } catch {
    return;
  }
  if (policy) {
    if (!isAllowed(url, policy)) event.respondWith(blockedResponse());
    return;
  }
  // First events after a restart: decide once the stored policy is read.
  if (url.origin === self.location.origin) return;
  event.respondWith(
    policyReady.then((current) => (isAllowed(url, current) ? fetch(event.request) : blockedResponse())),
  );
});
