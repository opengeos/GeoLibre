import { expect, test } from "./test";
import { waitForMap } from "./helpers";

// The tool catalog that a `?tool=` id is checked against is not in the first view.
test("?tool= opens Processing on that tool with its parameters", async ({ page }) => {
  await waitForMap(page, "/?tool=slope&z_factor=2.5");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "Slope", exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(dialog.getByLabel(/^Z Factor/)).toHaveValue("2.5");
});
