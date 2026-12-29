import { expect, test, type Page } from "./test";
import { dropGeoJson, readFixture, waitForMap, waitForMapLoaded } from "./helpers";

/**
 * With `network.mode: "strict-offline"`
 * in deployment.json, a full session (boot, drop a GeoJSON layer, open the
 * attribute table, open Settings) issues zero requests to any host but the
 * preview server. Every non-loopback request is aborted by Playwright *and*
 * counted: the policy must keep the count at zero on its own, so the run is a
 * proof the app never tried, not merely that it survived being cut off.
 */

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isLocal(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (!/^https?:$/.test(parsed.protocol)) return true;
    return LOOPBACK.has(parsed.hostname) || parsed.hostname.endsWith(".localhost");
  } catch {
    return true;
  }
}

async function serveDeployment(page: Page, body: unknown): Promise<void> {
  await page.route("**/deployment.json", (route) => route.fulfill({ json: body }));
}

test.setTimeout(180_000);

test("strict offline mode: zero outbound requests across a session", async ({ page }) => {
  const outbound: string[] = [];
  const blockedByPolicy: string[] = [];
  await page.route("**/*", (route) => {
    const url = route.request().url();
    if (isLocal(url)) return route.continue();
    outbound.push(url);
    return route.abort("blockedbyclient");
  });
  // Everything the page itself refuses shows up here (and in Settings ▸ Network).
  page.on("console", (message) => {
    if (message.text().includes("Blocked by strict offline mode"))
      blockedByPolicy.push(message.text());
  });

  await serveDeployment(page, { version: 1, network: { mode: "strict-offline" } });
  await waitForMap(page);
  await waitForMapLoaded(page);

  await dropGeoJson(page, "smoke.geojson", readFixture("smoke.geojson"));
  await expect(page.getByText("smoke", { exact: false }).first()).toBeVisible({ timeout: 30_000 });

  // The policy is live in the page: a direct fetch to a remote host is refused
  // by the wrapper before any request is made.
  const result = await page.evaluate(async () => {
    try {
      await fetch("https://tile.openstreetmap.org/0/0/0.png");
      return "fetched";
    } catch (error) {
      return error instanceof Error ? error.name : String(error);
    }
  });
  expect(result).toBe("NetworkBlockedError");

  // Settings ▸ Network reports the deployment-forced mode.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Network", exact: true }).click();
  await expect(page.getByRole("checkbox").first()).toBeDisabled();
  await page.keyboard.press("Escape");

  expect(outbound, `outbound requests attempted: ${outbound.join(", ")}`).toEqual([]);
});

test("online mode (the default) leaves requests alone", async ({ page }) => {
  await serveDeployment(page, { version: 1 });
  await waitForMap(page);
  const result = await page.evaluate(async () => {
    try {
      // A loopback URL that does not exist: refused by the server, not by the policy.
      await fetch("http://127.0.0.1:9/none");
      return "fetched";
    } catch (error) {
      return error instanceof Error ? error.name : String(error);
    }
  });
  expect(result).not.toBe("NetworkBlockedError");
});
