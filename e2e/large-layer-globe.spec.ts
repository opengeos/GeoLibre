import { expect, test, type Page } from "./test";
import { dropGeoJson, layerRow, waitForMap, waitForMapLoaded } from "./helpers";

/**
 * Files of more than 50,000 features draw through deck.gl. On the globe, the
 * default view, their features tied with the globe's surface in the depth
 * buffer, and between zoom 11 and 12 the whole layer could go missing, as it
 * did at `NEAR`. That is the range the software renderer these tests run on can
 * show: on a graphics card, features also went missing at lower zooms.
 */

type Shape = "points" | "polygons";
type LngLat = [lng: number, lat: number];

/** Where features are packed 20 pixels apart at zoom 11.5. */
const NEAR = { center: [97, 33] as LngLat, zoom: 11.5 };
const STEP = 0.005;
/** The other side of the globe from all of the file. */
const FAR = { center: [-83, 0] as LngLat, zoom: 1.5 };

function feature(shape: Shape, id: number, [lng, lat]: LngLat, half: number) {
  return {
    type: "Feature",
    // A number field, so that points draw as circles rather than as a heatmap.
    properties: { id, value: id % 1000 },
    geometry:
      shape === "points"
        ? { type: "Point", coordinates: [lng, lat] }
        : {
            type: "Polygon",
            coordinates: [
              [
                [lng - half, lat - half],
                [lng + half, lat - half],
                [lng, lat + half],
                [lng - half, lat - half],
              ],
            ],
          },
  };
}

/** The packed block around `NEAR`, and features all over that side of the globe. */
function largeFile(shape: Shape): string {
  const features: ReturnType<typeof feature>[] = [];
  const [lng, lat] = NEAR.center;
  for (let x = -125; x < 125; x++) {
    for (let y = -90; y < 90; y++) {
      const at: LngLat = [lng + x * STEP, lat + y * STEP];
      features.push(feature(shape, features.length, at, 0.4 * STEP));
    }
  }
  for (let x = 0; x < 120; x++) {
    for (let y = 0; y < 50; y++) {
      features.push(feature(shape, features.length, [47 + x * 0.8, y * 1.8 - 45], 0.3));
    }
  }
  return JSON.stringify({ type: "FeatureCollection", features });
}

async function lookAt(page: Page, view: typeof NEAR): Promise<void> {
  await page.evaluate((target) => window.__geolibreTestMap!.jumpTo(target), view);
  // False until a frame has been drawn there.
  await page.waitForFunction(() => window.__geolibreTestMap!.loaded());
}

/** A picture of the middle of the map, which at `FAR` is all globe. */
async function capture(page: Page): Promise<string> {
  const box = (await page.locator(".maplibregl-canvas").first().boundingBox())!;
  const clip = {
    x: box.x + box.width / 2 - 120,
    y: box.y + box.height / 2 - 120,
    width: 240,
    height: 240,
  };
  return (await page.screenshot({ clip })).toString("base64");
}

/** How much of the picture has changed since `before`, from 0 to 1. */
async function shareChanged(page: Page, before: string): Promise<number> {
  return page.evaluate(
    async (images) => {
      const [a, b] = await Promise.all(
        images.map(async (image) => {
          const response = await fetch(`data:image/png;base64,${image}`);
          const bitmap = await createImageBitmap(await response.blob());
          const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d")!;
          context.drawImage(bitmap, 0, 0);
          return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
        }),
      );
      let changed = 0;
      for (let i = 0; i < a.length; i += 4) {
        const difference =
          Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
        if (difference > 24) changed++;
      }
      return changed / (a.length / 4);
    },
    [before, await capture(page)],
  );
}

for (const shape of ["points", "polygons"] as const) {
  test(`draws a file of over 50,000 ${shape} on the globe, near side only`, async ({ page }) => {
    test.setTimeout(240_000);
    // Jumps to the new layer. Each frame of a flight there takes seconds to draw.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await waitForMap(page);
    await waitForMapLoaded(page);
    // Without a basemap, only the layer changes the picture.
    await page.getByRole("button", { name: "Hide background", exact: true }).click();
    await dropGeoJson(page, shape, largeFile(shape));
    const row = layerRow(page, shape);
    await row.getByRole("button", { name: "Hide layer", exact: true }).click({ timeout: 60_000 });
    await lookAt(page, FAR);
    const emptyFar = await capture(page);
    await lookAt(page, NEAR);
    const emptyNear = await capture(page);

    await row.getByRole("button", { name: "Show layer", exact: true }).click();
    await expect
      .poll(() => shareChanged(page, emptyNear), { timeout: 60_000 })
      .toBeGreaterThan(shape === "points" ? 0.15 : 0.3);

    await lookAt(page, FAR);
    await expect.poll(() => shareChanged(page, emptyFar), { timeout: 60_000 }).toBe(0);
  });
}
