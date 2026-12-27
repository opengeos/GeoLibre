import { readFile } from "node:fs/promises";
import { DESKTOP_SETTINGS_STORAGE_KEY } from "../apps/geolibre-desktop/src/lib/storage-keys";
import { layerRow, waitForMap } from "./helpers";
import { expect, test } from "./test";

const ENDPOINT = "https://s3.example.test";
const PUBLIC_BASE = "https://public.example.test/data";
const KEY = "My places.geojson";
const EARLIER_KEY = "earlier.geojson";
const PUBLIC_URL = `${PUBLIC_BASE}/My%20places.geojson`;
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };

const LISTING = `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>
<Contents><Key>${EARLIER_KEY}</Key><Size>200</Size></Contents>
<Contents><Key>${KEY}</Key><Size>200</Size></Contents></ListBucketResult>`;

const PLACES = JSON.stringify({
  type: "FeatureCollection",
  features: [
    { type: "Feature", properties: { id: 1 }, geometry: { type: "Point", coordinates: [10, 20] } },
  ],
});

// #4353: a layer added from a bucket with a public URL base must read, and
// keep, the public URL, so a shared project needs no S3 connection.
test("S3 Browser adds and copies the public URL of a connection's object", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const privateReads: string[] = [];
  const publicReads: string[] = [];
  await page.route(`${ENDPOINT}/**`, (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("list-type")) {
      return route.fulfill({ contentType: "application/xml", headers: CORS, body: LISTING });
    }
    privateReads.push(url.href);
    return route.fulfill({ contentType: "application/geo+json", headers: CORS, body: PLACES });
  });
  await page.route("https://public.example.test/**", (route) => {
    publicReads.push(route.request().url());
    return route.fulfill({ contentType: "application/geo+json", headers: CORS, body: PLACES });
  });

  // Save by download rather than through the native file picker.
  await page.addInitScript(() => {
    delete (window as { showSaveFilePicker?: unknown }).showSaveFilePicker;
  });
  await waitForMap(page);
  await page.evaluate(
    ({ key, endpoint }) => {
      const settings = JSON.parse(localStorage.getItem(key) || "{}");
      settings.s3Connections = [
        {
          id: "r2",
          name: "R2",
          source: "anonymous",
          buckets: ["maps"],
          region: "auto",
          endpoint,
          pathStyle: true,
        },
      ];
      settings.s3DefaultLocation = "s3://maps/";
      localStorage.setItem(key, JSON.stringify(settings));
    },
    { key: DESKTOP_SETTINGS_STORAGE_KEY, endpoint: ENDPOINT },
  );
  await waitForMap(page, "/?plugin=s3-browser");

  // Without a base there is nothing public to copy, and Add reads the bucket.
  const panel = page.getByTestId("s3-browser");
  const card = (key: string) => panel.locator(`[data-key="${key}"]`);
  const button = (key: string, name: string) =>
    card(key).getByRole("button", { name, exact: true });
  await expect(button(KEY, "Copy URI")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Copy public URL" })).toHaveCount(0);
  await button(EARLIER_KEY, "Add").click();
  await expect(layerRow(page, EARLIER_KEY)).toBeVisible({ timeout: 45_000 });
  await expect(button(EARLIER_KEY, "Added")).toBeDisabled();
  expect(privateReads.length).toBeGreaterThan(0);
  expect(publicReads).toEqual([]);

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("menuitem", { name: /cloud storage/i }).click();
  await page.getByLabel("Public URL base (optional)").fill(PUBLIC_BASE);
  await page.getByRole("button", { name: "Save settings" }).click();

  // The listed files pick up the new base without reopening the folder.
  await button(KEY, "Copy public URL").click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(PUBLIC_URL);
  // The layer added before the base was set still counts as on the map.
  await expect(button(EARLIER_KEY, "Added")).toBeDisabled();

  privateReads.length = 0;
  await button(KEY, "Add").click();
  await expect(layerRow(page, KEY)).toBeVisible({ timeout: 45_000 });
  await expect(button(KEY, "Added")).toBeDisabled();
  expect(publicReads).toContain(PUBLIC_URL);
  expect(privateReads).toEqual([]);

  // What a shared project carries: the public URL, and no s3:// URI for it.
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Project", exact: true }).click();
  await page.getByRole("menuitem", { name: "Save", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
  const saved = JSON.parse(await readFile(await (await downloadPromise).path(), "utf8")) as {
    layers: { name: string; sourcePath?: string; source: { url?: string } }[];
  };
  const layer = saved.layers.find((item) => item.name === KEY);
  expect(layer?.sourcePath ?? layer?.source.url).toBe(PUBLIC_URL);
  expect(JSON.stringify(layer)).not.toContain("s3://");
});
