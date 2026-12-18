import { fireEvent, render, screen, waitFor } from "./helpers/dom";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { createElement } from "react";

const { AboutDialog } = await import("../apps/geolibre-desktop/src/components/layout/AboutDialog");
const { THIRD_PARTY_NOTICES } =
  await import("../apps/geolibre-desktop/src/lib/third-party-notices");
const { loadThirdPartyLicenseTexts } =
  await import("../apps/geolibre-desktop/src/lib/third-party-license-texts");
const { crsRegistryNoticeText, gdal3NoticeText } =
  await import("../apps/geolibre-desktop/src/lib/third-party-notice-text");

const textSources = {
  gdalLicense: "GNU LESSER GENERAL PUBLIC LICENSE test body",
  gdalVersion: "2.8.1",
  terrioNotice: "EPSG Dataset Terms of Use test body",
  terrioThirdPartyLicense: "Apache License Version 2.0 test body",
  terrioVersion: "0.3.3",
};

it("shows redistributed third-party notices in the disclosure", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("Unexpected fetch in the notice disclosure test");
  };

  try {
    render(
      createElement(AboutDialog, {
        open: true,
        renderTrigger: false,
        loadLicenseTexts: () => loadThirdPartyLicenseTexts(async () => textSources),
      }),
    );

    const disclosure = screen.getByText("Third-party licenses").closest("summary");
    assert.ok(disclosure, "the licenses label opens an in-app disclosure");
    fireEvent.click(disclosure);

    assert.equal(disclosure.parentElement?.hasAttribute("open"), true);
    const content = document.body.textContent ?? "";
    assert.ok(content.includes("gdal3.js"));
    assert.ok(content.includes("GNU LGPL, version 2.1 or later"));
    assert.ok(content.includes("EPSG Geodetic Parameter Dataset"));
    assert.ok(content.includes("EPSG Dataset Terms of Use"));
    assert.ok(content.includes("Esri projection-engine-db-doc"));
    assert.ok(content.includes("Apache License 2.0"));
    assert.ok(content.includes("texts shipped under licenses/ in the build"));

    const documentationLink = screen.getByRole("link", {
      name: "Full third-party license documentation",
    });
    assert.equal(
      documentationLink.getAttribute("href"),
      "https://github.com/opengeos/GeoLibre/blob/main/docs/third-party-licenses.md",
    );

    const sourceLinks = screen.getAllByRole("link", { name: "Source" });
    assert.deepEqual(
      sourceLinks.map((link) => link.getAttribute("href")),
      [
        "https://github.com/bugra9/gdal3.js",
        "https://epsg.org",
        "https://github.com/Esri/projection-engine-db-doc",
      ],
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

it("maps the lazy raw files to each notice and reports importer failure", async () => {
  const loaded = await loadThirdPartyLicenseTexts(async () => textSources);
  assert.equal(loaded.status, "loaded");
  if (loaded.status !== "loaded") return;

  assert.deepEqual(
    Object.fromEntries(
      Object.entries(loaded.texts).map(([id, documents]) => [
        id,
        documents.map((document) => document.title),
      ]),
    ),
    {
      gdal3: ["licenses/gdal3.js/NOTICE.txt", "licenses/gdal3.js/LICENSE"],
      epsg: ["licenses/crs-registry/NOTICE.txt", "licenses/crs-registry/terrio-crs-NOTICE"],
      esri: ["licenses/crs-registry/terrio-crs-LICENSE-THIRD-PARTY.md"],
    },
  );
  assert.ok(loaded.texts.gdal3.some((document) => document.text.includes("GNU LESSER")));
  assert.ok(loaded.texts.epsg.some((document) => document.text.includes("EPSG Dataset")));
  assert.ok(loaded.texts.esri.some((document) => document.text.includes("Apache License")));

  const failed = await loadThirdPartyLicenseTexts(async () => {
    throw new Error("raw chunks unavailable");
  });
  assert.deepEqual(failed, { status: "failed" });
});

it("shows the complete offline texts after the licenses section expands", async () => {
  render(
    createElement(AboutDialog, {
      open: true,
      renderTrigger: false,
      loadLicenseTexts: () => loadThirdPartyLicenseTexts(async () => textSources),
    }),
  );

  const disclosure = screen.getByText("Third-party licenses").closest("summary");
  assert.ok(disclosure);
  fireEvent.click(disclosure);

  await waitFor(() => {
    assert.ok((document.body.textContent ?? "").includes("GNU LESSER GENERAL PUBLIC LICENSE"));
    assert.ok((document.body.textContent ?? "").includes("Apache License Version 2.0"));
  });
  assert.equal(screen.getAllByText("licenses/crs-registry/NOTICE.txt").length, 1);
  for (const title of screen.getAllByText(/^licenses\//)) {
    assert.equal(title.getAttribute("dir"), "ltr");
    assert.ok(title.classList.contains("text-start"));
  }
  for (const text of document.querySelectorAll("pre")) {
    assert.equal(text.getAttribute("dir"), "ltr");
    assert.ok(text.classList.contains("text-start"));
  }
});

it("does not reload license texts while loading or after they have loaded", async () => {
  type LicenseTextLoadResult = Awaited<ReturnType<typeof loadThirdPartyLicenseTexts>>;
  let attempts = 0;
  let resolveLoad: ((result: LicenseTextLoadResult) => void) | undefined;
  const pendingLoad = new Promise<LicenseTextLoadResult>((resolve) => {
    resolveLoad = resolve;
  });

  render(
    createElement(AboutDialog, {
      open: true,
      renderTrigger: false,
      loadLicenseTexts: () => {
        attempts += 1;
        return pendingLoad;
      },
    }),
  );

  const disclosure = screen.getByText("Third-party licenses").closest("summary");
  assert.ok(disclosure);
  fireEvent.click(disclosure);

  await waitFor(() => {
    assert.equal(attempts, 1);
  });

  fireEvent.click(disclosure);
  fireEvent.click(disclosure);

  await waitFor(() => {
    assert.equal(disclosure.parentElement?.hasAttribute("open"), true);
  });
  await Promise.resolve();
  assert.equal(attempts, 1);

  const loaded = await loadThirdPartyLicenseTexts(async () => textSources);
  assert.ok(resolveLoad);
  resolveLoad(loaded);

  await waitFor(() => {
    assert.ok((document.body.textContent ?? "").includes("GNU LESSER GENERAL PUBLIC LICENSE"));
  });

  fireEvent.click(disclosure);
  fireEvent.click(disclosure);

  await waitFor(() => {
    assert.equal(disclosure.parentElement?.hasAttribute("open"), true);
  });
  await Promise.resolve();
  assert.equal(attempts, 1);
});

it("catches a rejected lazy import and shows a localized failure state", async () => {
  render(
    createElement(AboutDialog, {
      open: true,
      renderTrigger: false,
      loadLicenseTexts: () => Promise.reject(new Error("lazy chunk unavailable")),
    }),
  );

  const disclosure = screen.getByText("Third-party licenses").closest("summary");
  assert.ok(disclosure);
  fireEvent.click(disclosure);

  await waitFor(() => {
    assert.ok(screen.getByText("The full license text could not be loaded."));
  });
});

it("retries a failed lazy import when the disclosure is expanded again", async () => {
  let attempts = 0;
  render(
    createElement(AboutDialog, {
      open: true,
      renderTrigger: false,
      loadLicenseTexts: () => {
        attempts += 1;
        if (attempts === 1) return Promise.reject(new Error("first lazy chunk request failed"));
        return loadThirdPartyLicenseTexts(async () => textSources);
      },
    }),
  );

  const disclosure = screen.getByText("Third-party licenses").closest("summary");
  assert.ok(disclosure);
  fireEvent.click(disclosure);

  await waitFor(() => {
    assert.ok(screen.getByText("The full license text could not be loaded."));
  });

  fireEvent.click(disclosure);
  fireEvent.click(disclosure);

  await waitFor(() => {
    assert.ok((document.body.textContent ?? "").includes("GNU LESSER GENERAL PUBLIC LICENSE"));
  });
  assert.equal(attempts, 2);
});

it("builds the in-app NOTICE texts with the same helpers as the build plugin", async () => {
  const viteConfig = readFileSync(
    new URL("../apps/geolibre-desktop/vite.config.ts", import.meta.url),
    "utf8",
  );
  assert.match(viteConfig, /source: gdal3NoticeText\(manifest\.version\)/);
  assert.match(viteConfig, /source: crsRegistryNoticeText\(terrio\.manifest\.version\)/);

  const loaded = await loadThirdPartyLicenseTexts(async () => textSources);
  assert.equal(loaded.status, "loaded");
  if (loaded.status !== "loaded") return;
  assert.equal(loaded.texts.gdal3[0].text, gdal3NoticeText(textSources.gdalVersion));
  assert.equal(loaded.texts.epsg[0].text, crsRegistryNoticeText(textSources.terrioVersion));
});

it("keeps the offline notice data represented in the license documentation", () => {
  const documentation = readFileSync(
    new URL("../docs/third-party-licenses.md", import.meta.url),
    "utf8",
  );
  const englishCatalog = JSON.parse(
    readFileSync(
      new URL("../apps/geolibre-desktop/src/i18n/locales/en.json", import.meta.url),
      "utf8",
    ),
  ) as { about: Record<string, string> };

  for (const notice of THIRD_PARTY_NOTICES) {
    assert.ok(documentation.includes(notice.name), `${notice.name} is documented`);
    const license = englishCatalog.about[notice.licenseKey.replace("about.", "")];
    assert.ok(license, `${notice.licenseKey} is translated`);
    assert.ok(documentation.includes(license), `${license} is documented`);
    assert.ok(documentation.includes(notice.sourceUrl), `${notice.sourceUrl} is documented`);
  }
});
