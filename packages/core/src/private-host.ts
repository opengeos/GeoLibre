/**
 * One answer to "is this host on the user's own machine or network?" for every
 * place GeoLibre decides whether to contact a host or warn about one: the
 * sandboxed plugin network permission, the assistant's URL tools, the share
 * check and remote KML icons.
 *
 * It reads the hostname only. A public name that resolves to a private address
 * gets past it, so it doesn't replace checking where a connection really goes.
 */

/**
 * Name suffixes for the local machine or network: `.localhost` (RFC 6761),
 * `.local` (mDNS, RFC 6762), `.home.arpa` (RFC 8375), `.internal` (reserved by
 * ICANN for private use), the private names RFC 6762 Appendix G lists, and
 * `.localdomain`, which many hosts files map to loopback.
 */
const LOCAL_NAME_SUFFIXES: readonly string[] = [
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

/**
 * Whether `hostname` points at the user's own machine or local network rather
 * than a host on the public internet.
 *
 * Private means:
 * - Loopback, private, link-local and carrier-grade NAT IPv4, and 0.0.0.0/8.
 *   These ranges also match the leading labels of a name, as the plugin sandbox
 *   and the assistant always matched them. So `127.0.0.1.nip.io` counts, and so
 *   does a public name such as `10.example.com`, which the share check and KML
 *   icons therefore treat as local too.
 * - Any IPv6 address outside global unicast (2000::/3), which takes in every
 *   IPv4-mapped address, whatever it embeds, and a 6to4 address that carries a
 *   private IPv4 address.
 * - The local name suffixes, and a single-label name such as `gis-server`,
 *   which only resolves through the local search domain.
 *
 * A trailing dot doesn't change the answer: `localhost.` reaches the same
 * machine as `localhost`. Anything that isn't a valid host counts as private,
 * so callers fail closed.
 *
 * @param hostname - A hostname as `URL` gives it, with or without IPv6
 *   brackets. A port, as in `URL.host`, is ignored.
 * @returns True when the host is private or local, or can't be read.
 */
export function isPrivateHostname(hostname: string): boolean {
  const host = canonicalHostname(hostname);
  if (host === null) return true;
  if (host.includes(":")) return isPrivateIpv6(host);
  if (host === "localhost" || LOCAL_NAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return true;
  }
  // The IPv4 ranges match the leading labels of any name, as the plugin sandbox
  // and the assistant always have. That catches a name that spells an address
  // out, such as 127.0.0.1.nip.io, and also one such as 10.example.com.
  const leading = /^(\d+)\.(?:(\d+)\.)?/.exec(host);
  if (leading && isPrivateIpv4(Number(leading[1]), Number(leading[2]))) return true;
  return !host.includes(".");
}

/**
 * The hostname as `URL` writes it, without brackets, port or trailing dots: in
 * lowercase and Punycode, with IPv4 in dotted decimal (so `2130706433` and
 * `0x7f.1` read as `127.0.0.1`) and IPv6 in its shortest form. Null when it
 * isn't a valid host.
 */
function canonicalHostname(hostname: string): string | null {
  const trimmed = hostname.trim();
  // A host carries no path, query, fragment or credentials.
  if (trimmed === "" || /[\s/?#@\\]/.test(trimmed)) return null;
  // Outside brackets, a second colon means a bare IPv6 address, which `URL`
  // only reads in brackets. A single colon starts a port.
  const bareIpv6 = !trimmed.startsWith("[") && trimmed.indexOf(":") !== trimmed.lastIndexOf(":");
  let host: string;
  try {
    host = new URL(`http://${bareIpv6 ? `[${trimmed}]` : trimmed}/`).hostname;
  } catch {
    return null;
  }
  host = host.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  return host === "" ? null : host;
}

/**
 * Loopback, private, link-local, carrier-grade NAT or 0.0.0.0/8, by the first
 * two octets. `second` is NaN when the name's second label isn't a number.
 */
function isPrivateIpv4(first: number, second: number): boolean {
  return (
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    // RFC 6598 carrier-grade NAT, 100.64.0.0/10.
    (first === 100 && second >= 64 && second <= 127)
  );
}

/**
 * `host` is an IPv6 address as `URL` writes it. Only global unicast, 2000::/3,
 * is on the public internet, and in it a 6to4 address (2002::/16) is judged by
 * the IPv4 address it carries in its second and third groups. The rest is
 * loopback, unspecified, IPv4-mapped, NAT64 (64:ff9b::/96 and 64:ff9b:1::/48),
 * unique-local (fc00::/7), link-local (fe80::/10), the old site-local block
 * (fec0::/10), multicast or reserved.
 */
function isPrivateIpv6(host: string): boolean {
  // The groups before any `::`. The groups it stands for are all zero, so a
  // missing first or second group is zero too.
  const [head = ""] = host.split("::");
  const [first = 0, second = 0] =
    head === "" ? [] : head.split(":").map((group) => Number.parseInt(group, 16));
  if (first === 0x2002) return isPrivateIpv4(second >> 8, second & 0xff);
  return (first & 0xe000) !== 0x2000;
}
