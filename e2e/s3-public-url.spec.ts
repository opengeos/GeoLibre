import { DESKTOP_SETTINGS_STORAGE_KEY } from "../apps/geolibre-desktop/src/lib/storage-keys";
import { layerRow, waitForMap } from "./helpers";
import { expect, test } from "./test";

const ENDPOINT = "https://s3.example.test";
const PUBLIC_BASE = "https://public.example.test/data";
const KEY = "My places.geojson";
const PUBLIC_URL = `${PUBLIC_BASE}/My%20places.geojson`;
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };

const LISTING = `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>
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
    return route.fulfill({ status: 403, headers: CORS, body: "" });
  });
  await page.route("https://public.example.test/**", (route) => {
    publicReads.push(route.request().url());
    return route.fulfill({ contentType: "application/geo+json", headers: CORS, body: PLACES });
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

  // Without a base there is nothing public to copy.
  const panel = page.getByTestId("s3-browser");
  await expect(panel.getByRole("button", { name: "Copy URI" })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Copy public URL" })).toHaveCount(0);

  await page.evaluate(
    ({ key, base }) => {
      const settings = JSON.parse(localStorage.getItem(key) || "{}");
      settings.s3Connections[0].publicUrlBase = base;
      localStorage.setItem(key, JSON.stringify(settings));
    },
    { key: DESKTOP_SETTINGS_STORAGE_KEY, base: PUBLIC_BASE },
  );
  await waitForMap(page, "/?plugin=s3-browser");

  await panel.getByRole("button", { name: "Copy public URL" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(PUBLIC_URL);

  await panel.getByRole("button", { name: "Add", exact: true }).click();
  await expect(layerRow(page, KEY)).toBeVisible({ timeout: 45_000 });
  await expect(panel.getByRole("button", { name: "Added", exact: true })).toBeDisabled();
  expect(publicReads).toContain(PUBLIC_URL);
  expect(privateReads).toEqual([]);
});
