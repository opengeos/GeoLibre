import { expect, test, type Page } from "./test";
import { dropGeoJson, layerRow, waitForMap, waitForMapLoaded } from "./helpers";

/**
 * Files of more than 50,000 features draw through deck.gl, which projects them
 * itself. The map's globe button used to leave deck.gl in the projection the
 * map had just left, so the layer was drawn away from its place on the map.
 */

type LngLat = [lng: number, lat: number];

/** In this view the globe and the flat map put the places 15 to 61 pixels apart. */
const VIEW = { center: [0, 0] as LngLat, zoom: 2 };
const PLACES = [-50, -40, -30, 30, 40, 50].map((lng): LngLat => [lng, 0]);

/** A point at each place, and the rest of a large file packed together out of view. */
function largeFile(): string {
  const rest = Array.from(
    { length: 50_001 - PLACES.length },
    (_, index): LngLat => [170 + (index % 250) * 0.002, Math.floor(index / 250) * 0.002 - 60],
  );
  return JSON.stringify({
    type: "FeatureCollection",
    features: [...PLACES, ...rest].map((coordinates, id) => ({
      type: "Feature",
      // A number field, so that points draw as circles rather than as a heatmap.
      properties: { id, value: id % 1000 },
      geometry: { type: "Point", coordinates },
    })),
  });
}

/** How many places have a point on them. The points are dark and the empty map is light. */
async function pointsInPlace(page: Page): Promise<number> {
  const picture = await page.locator(".maplibregl-canvas").first().screenshot();
  return page.evaluate(
    async ({ image, places }) => {
      const response = await fetch(`data:image/png;base64,${image}`);
      const bitmap = await createImageBitmap(await response.blob());
      const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d")!;
      context.drawImage(bitmap, 0, 0);
      return places.filter((place) => {
        const { x, y } = window.__geolibreTestMap!.project(place);
        const [red, green, blue] = context.getImageData(x, y, 1, 1).data;
        return red + green + blue < 400;
      }).length;
    },
    { image: picture.toString("base64"), places: PLACES },
  );
}

test("a file of over 50,000 points follows the map off the globe and back", async ({ page }) => {
  test.setTimeout(240_000);
  // Jumps to the new layer. In software, a frame of the flight there can take seconds.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await waitForMap(page);
  await waitForMapLoaded(page);
  await page.getByRole("button", { name: "Hide background", exact: true }).click();
  await dropGeoJson(page, "points", largeFile());
  await expect(layerRow(page, "points")).toBeVisible({ timeout: 60_000 });
  await page.evaluate((view) => window.__geolibreTestMap!.jumpTo(view), VIEW);
  await expect.poll(() => pointsInPlace(page), { timeout: 60_000 }).toBe(PLACES.length);

  // Nothing else is touched between the clicks: deck.gl also looks up the map's
  // projection whenever the style changes, which would hide the fault.
  for (const name of ["Disable globe", "Enable globe"]) {
    await page.getByRole("button", { name, exact: true }).click();
    await expect
      .poll(() => pointsInPlace(page), { message: `after "${name}"`, timeout: 30_000 })
      .toBe(PLACES.length);
  }
});
