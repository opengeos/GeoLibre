import { expect, test } from "./test";
import { waitForMap } from "./helpers";

test("Tianditu forward place search and reverse geocoding work end to end", async ({ page }) => {
  const forwardUrls: URL[] = [];
  const reverseUrls: URL[] = [];

  await page.route(
    (url) => url.hostname === "api.tianditu.gov.cn" && url.pathname === "/geocoder",
    (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get("type") === "geocode") {
        reverseUrls.push(url);
        return route.fulfill({
          headers: { "access-control-allow-origin": "*" },
          json: {
            status: "0",
            msg: "ok",
            result: {
              formatted_address: "北京市东城区天安门广场",
              location: { lon: 116.39127, lat: 39.90621 },
              addressComponent: {
                nation: "中国",
                province: "北京市",
                city: "北京市",
                county: "东城区",
              },
            },
          },
        });
      }
      forwardUrls.push(url);
      return route.fulfill({
        headers: { "access-control-allow-origin": "*" },
        json: {
          status: "0",
          msg: "ok",
          location: {
            lon: "116.39127",
            lat: "39.90621",
            level: "地名地址",
            score: 100,
            keyWord: "北京市东城区天安门",
          },
        },
      });
    },
  );

  await waitForMap(page);
  const launcher = page.getByTestId("empty-canvas-launcher");
  if (await launcher.isVisible()) {
    await launcher.getByRole("button", { name: "Close", exact: true }).click();
    await expect(launcher).toBeHidden();
  }

  // Select Tianditu in Settings → Geocoding and store an API key.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("menuitem", { name: "Map preferences", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("button", { name: "Geocoding", exact: true }).click();
  await dialog.getByRole("combobox", { name: "Provider", exact: true }).selectOption("tianditu");
  await dialog.locator("#geocoding-key").fill("e2e-tianditu-key");
  await dialog.getByRole("button", { name: "Save settings", exact: true }).click();
  await expect(dialog).toBeHidden();

  // Forward search through the Layers panel Place Search combobox.
  const search = page.getByRole("combobox", { name: "Search places", exact: true });
  await search.fill("天安门");
  await expect.poll(() => forwardUrls.length).toBeGreaterThan(0);
  const forwardReq = forwardUrls.at(-1)!;
  expect(JSON.parse(forwardReq.searchParams.get("ds") ?? "{}")).toEqual({ keyWord: "天安门" });
  expect(forwardReq.searchParams.get("tk")).toBe("e2e-tianditu-key");

  const option = page.getByRole("option", { name: /北京市东城区天安门/ });
  await expect(option).toBeVisible();
  await option.click();

  // Reverse geocode through the Controls menu and map canvas click.
  await page.getByRole("button", { name: "Controls", exact: true }).click();
  await page.getByRole("menuitem", { name: "Reverse geocode", exact: true }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();

  const canvas = page.locator(".maplibregl-canvas");
  const size = await canvas.evaluate((element) => ({
    width: element.clientWidth,
    height: element.clientHeight,
  }));
  // Click away from the center pin placed by the forward search above.
  await canvas.click({ position: { x: size.width * 0.72, y: size.height * 0.35 } });

  await expect.poll(() => reverseUrls.length).toBe(1);
  const reverseReq = reverseUrls[0]!;
  expect(reverseReq.searchParams.get("type")).toBe("geocode");
  expect(reverseReq.searchParams.get("tk")).toBe("e2e-tianditu-key");
  const postStr = JSON.parse(reverseReq.searchParams.get("postStr") ?? "{}") as {
    lon?: number;
    lat?: number;
    ver?: number;
  };
  expect(postStr.ver).toBe(1);
  expect(typeof postStr.lon).toBe("number");
  expect(typeof postStr.lat).toBe("number");

  await expect(
    page.locator(".geolibre-reverse-geocode-popup .maplibregl-popup-content"),
  ).toContainText("北京市东城区天安门广场");
});
