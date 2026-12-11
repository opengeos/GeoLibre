import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildNewWindowUrl,
  formatWorkspaceWindowTitle,
  isNewWindowQuery,
  NEW_WINDOW_QUERY_PARAM,
  NEW_WINDOW_QUERY_VALUE,
} from "../apps/geolibre-desktop/src/lib/project-window";
import {
  initialNativeProjectPath,
  isBlankNewWindowLaunch,
  resetNativeProjectOpenStateForTests,
} from "../apps/geolibre-desktop/src/lib/native-project-open";

describe("multiple open projects helpers (#3983)", () => {
  it("recognizes windowMode=new query strings", () => {
    assert.equal(isNewWindowQuery(`?${NEW_WINDOW_QUERY_PARAM}=${NEW_WINDOW_QUERY_VALUE}`), true);
    assert.equal(isNewWindowQuery("?locale=de&windowMode=new"), true);
    assert.equal(isNewWindowQuery("?windowMode=file"), false);
    assert.equal(isNewWindowQuery(""), false);
  });

  it("builds clean blank and project-targeted new window URLs", () => {
    const blank = buildNewWindowUrl(
      "https://geolibre.app/?project_url=https://example.com/a.geolibre&add=wms&serviceUrl=https://example.org/wms&tool=viewshed&locale=fr&lat=47&lon=8#section",
    );
    const blankUrl = new URL(blank);
    assert.equal(blankUrl.searchParams.get("windowMode"), "new");
    assert.equal(blankUrl.searchParams.get("project_url"), null);
    assert.equal(blankUrl.searchParams.get("add"), null);
    assert.equal(blankUrl.searchParams.get("serviceUrl"), null);
    assert.equal(blankUrl.searchParams.get("tool"), null);
    assert.equal(blankUrl.searchParams.get("lat"), null);
    assert.equal(blankUrl.searchParams.get("locale"), "fr");
    assert.equal(blankUrl.hash, "");

    const bare = buildNewWindowUrl("https://geolibre.app/?https://example.com/a.geolibre");
    assert.equal(new URL(bare).search, "?windowMode=new");

    const bareWithQuery = buildNewWindowUrl(
      "https://geolibre.app/?https://example.com/a.geolibre?token=x&locale=de",
    );
    const bareWithQueryUrl = new URL(bareWithQuery);
    assert.equal(bareWithQueryUrl.searchParams.get("windowMode"), "new");
    assert.equal(bareWithQueryUrl.searchParams.get("locale"), "de");
    assert.equal(bareWithQuery.includes("example.com"), false);

    const encodedBare = buildNewWindowUrl(
      "https://geolibre.app/?https%3A%2F%2Fexample.com%2Fa.geolibre&locale=fr",
    );
    const encodedBareUrl = new URL(encodedBare);
    assert.equal(encodedBareUrl.searchParams.get("windowMode"), "new");
    assert.equal(encodedBareUrl.searchParams.get("locale"), "fr");
    assert.equal(encodedBare.includes("example.com"), false);

    const targeted = buildNewWindowUrl(
      "https://geolibre.app/?windowMode=new&data=https://example.com/layer.geojson",
      "https://example.com/b.geolibre",
    );
    const targetedUrl = new URL(targeted);
    assert.equal(targetedUrl.searchParams.get("url"), "https://example.com/b.geolibre");
    assert.equal(targetedUrl.searchParams.get("windowMode"), null);
    assert.equal(targetedUrl.searchParams.get("data"), null);
  });

  it("formats workspace window titles with dirty markers", () => {
    assert.equal(
      formatWorkspaceWindowTitle("Zurich Analysis", false, "GeoLibre Desktop"),
      "Zurich Analysis - GeoLibre Desktop",
    );
    assert.equal(
      formatWorkspaceWindowTitle("Zurich Analysis", true, "GeoLibre Desktop"),
      "Zurich Analysis * - GeoLibre Desktop",
    );
    assert.equal(formatWorkspaceWindowTitle("  ", false, "GeoLibre"), "GeoLibre");
    assert.equal(
      formatWorkspaceWindowTitle("Untitled Project", false, "Acme Maps", {
        omitDefaultUntitled: true,
      }),
      "Acme Maps",
    );
    assert.equal(
      formatWorkspaceWindowTitle("Untitled Project", true, "Acme Maps", {
        omitDefaultUntitled: true,
      }),
      "Untitled Project * - Acme Maps",
    );
    assert.equal(
      formatWorkspaceWindowTitle("Untitled Project", false, "GeoLibre Desktop"),
      "Untitled Project - GeoLibre Desktop",
    );
  });

  it("tracks blank new-window and targeted-file native launch states", () => {
    resetNativeProjectOpenStateForTests({ blankNewWindow: true, isPrimary: false });
    assert.equal(isBlankNewWindowLaunch(), true);
    assert.equal(initialNativeProjectPath(), null);

    resetNativeProjectOpenStateForTests({
      startupPath: "/tmp/second.geolibre",
      blankNewWindow: false,
      isPrimary: false,
    });
    assert.equal(isBlankNewWindowLaunch(), false);
    assert.equal(initialNativeProjectPath(), "/tmp/second.geolibre");

    resetNativeProjectOpenStateForTests();
    assert.equal(isBlankNewWindowLaunch(), false);
    assert.equal(initialNativeProjectPath(), null);
  });
});
