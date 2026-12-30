import { expect, test, type Page } from "./test";
import { waitForMap } from "./helpers";

// The registry half of the `?plugin=` deep link: an unknown name prompts to
// install from plugins.geolibre.app. Split from plugin-deep-link.spec.ts so the
// docs check there stays in the per-commit `core` suite while these slower
// install flows run nightly.

const REGISTRY_PLUGIN_ID = "e2e-registry-plugin";
const OTHER_PLUGIN_ID = "e2e-other-plugin";
const REGISTRY_ORIGIN = "https://plugins.geolibre.app";

/**
 * Serves a two-plugin registry, the manifests, and the entry modules in place of
 * plugins.geolibre.app. Activating a plugin sets a data attribute on `<body>`,
 * and so does the first one's own link parameter, `e2eQuery`.
 */
async function mockRegistryPlugin(page: Page): Promise<void> {
  const cors = { "access-control-allow-origin": "*" };
  await page.route(`${REGISTRY_ORIGIN}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/plugin-registry.json") {
      return route.fulfill({
        headers: cors,
        json: {
          plugins: [
            {
              id: REGISTRY_PLUGIN_ID,
              name: "E2E Registry Plugin",
              version: "1.0.0",
              author: "E2E Author",
              description: "A plugin served by the registry mock.",
              manifestUrl: `${REGISTRY_ORIGIN}/plugins/${REGISTRY_PLUGIN_ID}/plugin.json`,
            },
            {
              id: OTHER_PLUGIN_ID,
              name: "E2E Other Plugin",
              version: "1.0.0",
              manifestUrl: `${REGISTRY_ORIGIN}/plugins/${OTHER_PLUGIN_ID}/plugin.json`,
            },
          ],
        },
      });
    }
    if (path === `/plugins/${OTHER_PLUGIN_ID}/plugin.json`) {
      return route.fulfill({
        headers: cors,
        json: {
          id: OTHER_PLUGIN_ID,
          name: "E2E Other Plugin",
          version: "1.0.0",
          entry: "plugin.js",
        },
      });
    }
    if (path === `/plugins/${OTHER_PLUGIN_ID}/plugin.js`) {
      return route.fulfill({
        headers: cors,
        contentType: "text/javascript",
        body: `export default {
          id: ${JSON.stringify(OTHER_PLUGIN_ID)},
          name: "E2E Other Plugin",
          version: "1.0.0",
          activate() { document.body.dataset.e2eOtherPlugin = "active"; },
          deactivate() { delete document.body.dataset.e2eOtherPlugin; },
        };`,
      });
    }
    if (path.endsWith("/plugin.json")) {
      return route.fulfill({
        headers: cors,
        json: {
          id: REGISTRY_PLUGIN_ID,
          name: "E2E Registry Plugin",
          version: "1.0.0",
          entry: "plugin.js",
        },
      });
    }
    if (path.endsWith("/plugin.js")) {
      return route.fulfill({
        headers: cors,
        contentType: "text/javascript",
        body: `export default {
          id: ${JSON.stringify(REGISTRY_PLUGIN_ID)},
          name: "E2E Registry Plugin",
          version: "1.0.0",
          activate(app) {
            document.body.dataset.e2eRegistryPlugin = "active";
            // As a plugin that keeps its state in the address does.
            app.setUrlParameters(new URLSearchParams("e2eQuery=default"));
          },
          deactivate() { delete document.body.dataset.e2eRegistryPlugin; },
          urlParameterNames: ["e2eQuery"],
          handleUrlParameters(_app, params) {
            document.body.dataset.e2eQuery = params.get("e2eQuery");
          },
        };`,
      });
    }
    return route.fulfill({ status: 404, headers: cors });
  });
}

test("?plugin= asks before installing a registry plugin, then activates it", async ({ page }) => {
  await mockRegistryPlugin(page);
  await waitForMap(page, `/?plugin=${REGISTRY_PLUGIN_ID}`);
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("E2E Registry Plugin")).toBeVisible({ timeout: 60_000 });
  await expect(dialog.getByText("by E2E Author")).toBeVisible();
  // Nothing runs until the user decides.
  await expect(page.locator("body[data-e2e-registry-plugin]")).toHaveCount(0);

  await dialog.getByRole("button", { name: "Trust and load" }).click();
  await expect(page.locator("body[data-e2e-registry-plugin='active']")).toHaveCount(1, {
    timeout: 30_000,
  });
});

test("?plugin= installs nothing when the registry prompt is dismissed", async ({ page }) => {
  await mockRegistryPlugin(page);
  await waitForMap(page, `/?plugin=${REGISTRY_PLUGIN_ID}`);
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("E2E Registry Plugin")).toBeVisible({ timeout: 60_000 });
  await dialog.getByRole("button", { name: "Don't load" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator("body[data-e2e-registry-plugin]")).toHaveCount(0);
});

const REGISTRY_MANIFEST_URL = `${REGISTRY_ORIGIN}/plugins/${REGISTRY_PLUGIN_ID}/plugin.json`;

test("?plugin= activates an installed registry plugin in layout=viewer", async ({ page }) => {
  await mockRegistryPlugin(page);
  // An installed plugin is just a recorded manifest URL, as Manage Plugins leaves it.
  await page.addInitScript((url) => {
    localStorage.setItem(
      "geolibre.desktopSettings",
      JSON.stringify({ uiProfile: { onboarded: true }, pluginManifestUrls: [url] }),
    );
  }, REGISTRY_MANIFEST_URL);

  await waitForMap(page, `/?plugin=${REGISTRY_PLUGIN_ID}&layout=viewer`);
  await expect(page.locator("body[data-e2e-registry-plugin='active']")).toHaveCount(1, {
    timeout: 60_000,
  });
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("?plugin= neither prompts nor installs a registry plugin in layout=viewer", async ({
  page,
}) => {
  await mockRegistryPlugin(page);
  const warning = page.waitForEvent("console", {
    predicate: (message) => message.text().includes("layout=viewer never installs plugins"),
    timeout: 60_000,
  });

  await waitForMap(page, `/?plugin=${REGISTRY_PLUGIN_ID}&layout=viewer`);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator("body[data-e2e-registry-plugin]")).toHaveCount(0);
  await warning;
});

/**
 * Records the plugin as installed, with a pin for other contents than the ones
 * now served (1.0.0), so the app holds it back.
 */
async function installWithPin(
  page: Page,
  pinnedVersion: string,
  url = REGISTRY_MANIFEST_URL,
): Promise<void> {
  await page.addInitScript(
    ({ url, version }) => {
      localStorage.setItem(
        "geolibre.desktopSettings",
        JSON.stringify({ uiProfile: { onboarded: true }, pluginManifestUrls: [url] }),
      );
      // Only once: a reload must find the pin the app left.
      if (localStorage.getItem("geolibre.pluginBundlePins")) return;
      localStorage.setItem(
        "geolibre.pluginBundlePins",
        JSON.stringify({ [url]: { hash: "0".repeat(64), version } }),
      );
    },
    { url, version: pinnedVersion },
  );
}

test("?plugin= offers the update of a held-back plugin, then activates it", async ({ page }) => {
  await mockRegistryPlugin(page);
  await installWithPin(page, "0.9.0");
  await waitForMap(page, `/?plugin=${REGISTRY_PLUGIN_ID}&e2eQuery=rivers`);
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("v0.9.0 → v1.0.0")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator("body[data-e2e-registry-plugin]")).toHaveCount(0);

  await dialog.getByRole("button", { name: "Update and load" }).click();
  await expect(page.locator("body[data-e2e-registry-plugin='active']")).toHaveCount(1, {
    timeout: 30_000,
  });

  // The updated plugin also gets the link's own parameters, as an installed one does.
  await expect(page.locator("body[data-e2e-query='rivers']")).toHaveCount(1);

  // The update is pinned: the same link now opens the plugin without asking.
  await waitForMap(page, `/?plugin=${REGISTRY_PLUGIN_ID}`);
  await expect(page.locator("body[data-e2e-registry-plugin='active']")).toHaveCount(1, {
    timeout: 60_000,
  });
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("?plugin= asks once for a plugin to update and one to install", async ({ page }) => {
  await mockRegistryPlugin(page);
  await installWithPin(page, "0.9.0");
  await waitForMap(page, `/?plugin=${REGISTRY_PLUGIN_ID},${OTHER_PLUGIN_ID}`);
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Install and update these plugins?")).toBeVisible({
    timeout: 60_000,
  });
  await dialog.getByRole("button", { name: "Trust and load" }).click();
  await expect(page.locator("body[data-e2e-registry-plugin='active']")).toHaveCount(1, {
    timeout: 30_000,
  });
  await expect(page.locator("body[data-e2e-other-plugin='active']")).toHaveCount(1, {
    timeout: 30_000,
  });
});

test("?plugin= offers the update of a plugin installed under another spelling of its URL", async ({
  page,
}) => {
  await mockRegistryPlugin(page);
  await installWithPin(page, "0.9.0", REGISTRY_MANIFEST_URL.replace("plugins.", "PLUGINS."));
  await waitForMap(page, `/?plugin=${REGISTRY_PLUGIN_ID}`);
  await page.getByRole("button", { name: "Update and load" }).click({ timeout: 60_000 });
  await expect(page.locator("body[data-e2e-registry-plugin='active']")).toHaveCount(1, {
    timeout: 30_000,
  });
});

test("?plugin= keeps a held-back plugin off when the update is dismissed", async ({ page }) => {
  await mockRegistryPlugin(page);
  await installWithPin(page, "0.9.0");
  await waitForMap(page, `/?plugin=${REGISTRY_PLUGIN_ID}`);
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Update this plugin?")).toBeVisible({ timeout: 60_000 });
  await dialog.getByRole("button", { name: "Don't load" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator("body[data-e2e-registry-plugin]")).toHaveCount(0);

  // Still held back, so the next visit asks again.
  await waitForMap(page, `/?plugin=${REGISTRY_PLUGIN_ID}`);
  await expect(dialog.getByText("Update this plugin?")).toBeVisible({ timeout: 60_000 });
});

for (const { name, pinnedVersion, query, message } of [
  {
    name: "contents that changed under the same version",
    pinnedVersion: "1.0.0",
    query: "",
    message: "from the ?plugin= link did not activate",
  },
  {
    name: "an update in layout=viewer",
    pinnedVersion: "0.9.0",
    query: "&layout=viewer",
    message: "layout=viewer never accepts updates",
  },
]) {
  test(`?plugin= does not offer ${name}`, async ({ page }) => {
    await mockRegistryPlugin(page);
    await installWithPin(page, pinnedVersion);
    const warning = page.waitForEvent("console", {
      predicate: (entry) => entry.text().includes(message),
      timeout: 60_000,
    });
    await waitForMap(page, `/?plugin=${REGISTRY_PLUGIN_ID}${query}`);
    await warning;
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator("body[data-e2e-registry-plugin]")).toHaveCount(0);
  });
}
