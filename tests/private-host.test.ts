import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isPrivateHostname } from "../packages/core/src/private-host";

function assertAll(hosts: readonly string[], expected: boolean): void {
  for (const host of hosts) assert.equal(isPrivateHostname(host), expected, host);
}

describe("isPrivateHostname", () => {
  it("recognizes loopback, private ranges, and reserved suffixes", () => {
    assertAll(
      [
        "localhost",
        "app.localhost",
        "127.0.0.1",
        "10.1.2.3",
        "172.16.0.9",
        "172.31.255.1",
        "192.168.1.10",
        "169.254.10.1",
        // RFC 6598 carrier-grade NAT.
        "100.64.0.1",
        "100.127.255.254",
        "::1",
        "fd00::1",
        "fe80::1",
        // The whole fe80::/10 link-local block, through febf.
        "fe90::1",
        "febf::1",
        "::",
        // IPv4-mapped IPv6, dotted and as `URL` normalizes it.
        "::ffff:127.0.0.1",
        "::ffff:7f00:1",
        "[::ffff:c0a8:101]",
        "gis-server",
        "tiles.local",
        "maps.internal",
      ],
      true,
    );
  });

  it("leaves public hosts alone, including ones that merely look private", () => {
    assertAll(
      [
        "tiles.openfreemap.org",
        "172.32.0.1",
        "172.15.0.1",
        "11.0.0.1",
        "192.169.1.1",
        // Just outside 100.64.0.0/10 on either side.
        "100.63.255.255",
        "100.128.0.1",
        // A registered domain may start with the IPv6 unique-local prefix.
        "fd-services.com",
        "fe80.example.com",
        // Global unicast IPv6, with and without brackets, and both ends of 2000::/3.
        "2606:4700:4700::1111",
        "[2001:4860:4860::8888]",
        "2000::1",
        "3fff:ffff::1",
        // A trailing dot, and an IDN name.
        "tiles.openfreemap.org.",
        "bücher.de",
      ],
      false,
    );
  });

  it("reads a trailing dot as the same host", () => {
    assertAll(
      [
        "localhost.",
        "app.localhost.",
        "nas.local.",
        "maps.internal.",
        "127.0.0.1.",
        "gis-server.",
        "localhost..",
      ],
      true,
    );
  });

  it("recognizes every local name suffix, in any case", () => {
    assertAll(
      [
        "LOCALHOST",
        "localhost.localdomain",
        "printer.home.arpa",
        "wiki.corp.intranet",
        "nas.lan",
        "router.home",
        "build.corp",
        "db.private",
      ],
      true,
    );
  });

  it("reads IPv4 the way URL does", () => {
    // 127.0.0.1 as an integer, in hex, in octal and shortened, then 0.0.0.0/8.
    assertAll(
      ["2130706433", "0x7f000001", "0177.0.0.1", "127.1", "0x7f.1", "0.0.0.0", "0.1.2.3"],
      true,
    );
    // 8.8.8.8 as an integer.
    assertAll(["134744072"], false);
  });

  it("matches the IPv4 ranges against the leading labels of a name", () => {
    // A name that spells out a private address, and one that only starts like
    // one, as the plugin sandbox has always matched them.
    assertAll(
      ["127.0.0.1.nip.io", "192.168.1.10.sslip.io", "10.example.com", "0.example.com"],
      true,
    );
    assertAll(["8.8.8.8.nip.io", "1.example.com", "11.example.com", "192.169.example.com"], false);
  });

  it("treats IPv6 outside global unicast as private", () => {
    assertAll(
      [
        // Every IPv4-mapped address, whatever it embeds, as the plugin sandbox
        // and the assistant have always treated it.
        "::ffff:8.8.8.8",
        "::ffff:808:808",
        "0:0:0:0:0:ffff:7f00:1",
        // Loopback and unspecified, written out.
        "0:0:0:0:0:0:0:1",
        "0000::",
        // NAT64, both prefixes.
        "64:ff9b::7f00:1",
        "64:ff9b:1::1",
        // Old site-local, multicast, and the reserved blocks either side of 2000::/3.
        "fec0::1",
        "ff02::1",
        "1fff:ffff::1",
        "4000::1",
      ],
      true,
    );
  });

  it("judges a 6to4 address by the IPv4 address it carries", () => {
    // 127.0.0.1, 10.0.0.1, 192.168.1.1 and 0.0.0.0.
    assertAll(["2002:7f00:1::", "[2002:a00:1::1]", "2002:c0a8:101::1", "2002::1"], true);
    // 8.8.8.8.
    assertAll(["2002:808:808::1"], false);
  });

  it("ignores a port, as URL.host gives one", () => {
    assertAll(["localhost:8080", "127.0.0.1:80", "[::1]:8080", "nas.local.:443"], true);
    assertAll(["example.com:443", "[2606:4700:4700::1111]:443"], false);
  });

  it("fails closed on anything that isn't a hostname", () => {
    assertAll(
      [
        "",
        "   ",
        ".",
        "evil.example/x",
        "user@evil.example",
        "evil.example?x",
        "evil.example#x",
        "evil example",
        "[::1",
        "256.1.1.1",
      ],
      true,
    );
  });
});
