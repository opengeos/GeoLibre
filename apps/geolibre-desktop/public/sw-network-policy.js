/* Network policy (strict offline and institutional modes): service-worker
 * half of the policy. Imported by the workbox-generated sw.js before its own handlers, so a
 * blocked request is answered here (503) and never reaches a runtime cache or
 * the network. Covers what the page's fetch wrapper cannot: <img>, CSS, fonts,
 * workers and anything a third-party script loads by element.
 *
 * The page posts { type: "geolibre:network-policy", mode, allowedOrigins } on
 * every change and on controllerchange; the last value is kept in the Cache API
 * so a worker restarted while idle enforces the same mode before the page can
 * re-send it.
 */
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

const MODES = ["strict-offline", "institutional"];
const LOCAL_NAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".home.arpa",
  ".internal",
  ".intranet",
  ".private",
  ".corp",
  ".home",
  ".lan",
  ".localdomain",
];

function isPrivateIpv4(first, second) {
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 100 && second >= 64 && second <= 127)
  );
}

/* Same answer as isPrivateHostname in @geolibre/core (a worker cannot import
 * it): loopback, private, link-local, CGNAT and 0/8 IPv4 by leading labels,
 * every IPv6 address outside 2000::/3 (6to4 judged by its embedded IPv4),
 * the local name suffixes and single-label names. Unreadable hosts count as
 * private so the check fails closed. */
function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host === "") return true;
  if (host.includes(":")) {
    const head = host.split("::")[0];
    const groups = head === "" ? [] : head.split(":").map((g) => Number.parseInt(g, 16));
    const first = groups[0] || 0;
    const second = groups[1] || 0;
    if (first === 0x2002) return isPrivateIpv4(second >> 8, second & 0xff);
    return (first & 0xe000) !== 0x2000;
  }
  if (host === "localhost" || LOCAL_NAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return true;
  }
  const leading = /^(\d+)\.(?:(\d+)\.)?/.exec(host);
  if (leading && isPrivateIpv4(Number(leading[1]), Number(leading[2]))) return true;
  return !host.includes(".");
}

function isAllowed(url, current) {
  if (!current || !MODES.includes(current.mode)) return true;
  if (url.origin === self.location.origin) return true;
  if (url.protocol !== "http:" && url.protocol !== "https:") return true;
  if (isLoopback(url.hostname)) return true;
  if ((current.allowedOrigins || []).includes(url.origin)) return true;
  if (current.mode === "strict-offline") return false;
  return !isPrivateHost(url.hostname);
}

function blockedResponse(current) {
  const institutional = current && current.mode === "institutional";
  return new Response(
    institutional ? "Blocked by institutional network policy" : "Blocked by strict offline mode",
    {
      status: 503,
      statusText: institutional ? "Institutional network policy" : "Strict offline mode",
      headers: {
        "content-type": "text/plain",
        "x-geolibre-network-policy": institutional ? "institutional" : "strict-offline",
      },
    },
  );
}

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || data.type !== MESSAGE_TYPE) return;
  const mode = MODES.includes(data.mode) ? data.mode : "online";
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
    if (!isAllowed(url, policy)) event.respondWith(blockedResponse(policy));
    return;
  }
  // First events after a restart: decide once the stored policy is read.
  if (url.origin === self.location.origin) return;
  event.respondWith(
    policyReady.then((current) =>
      isAllowed(url, current) ? fetch(event.request) : blockedResponse(current),
    ),
  );
});
