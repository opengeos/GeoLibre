import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyProjectToStore,
  basemapLabelNameKeys,
  createEmptyProject,
  localizeBasemapTextField,
  normalizeBasemapLabelLanguage,
  parseProject,
  projectFromStore,
  resolveBasemapLabelLanguage,
  serializeProject,
} from "../packages/core/src/index";

describe("basemap label language setting", () => {
  it("normalizes stored values, defaulting to the interface language", () => {
    assert.equal(normalizeBasemapLabelLanguage(undefined), "auto");
    assert.equal(normalizeBasemapLabelLanguage("style"), "style");
    assert.equal(normalizeBasemapLabelLanguage(" it "), "it");
    assert.equal(normalizeBasemapLabelLanguage("zh-TW"), "zh-TW");
    assert.equal(normalizeBasemapLabelLanguage("not a language"), "auto");
    assert.equal(normalizeBasemapLabelLanguage(42), "auto");
  });

  it("resolves auto to the interface language and style to no change", () => {
    assert.equal(resolveBasemapLabelLanguage("auto", "it"), "it");
    assert.equal(resolveBasemapLabelLanguage("auto", undefined), null);
    assert.equal(resolveBasemapLabelLanguage("style", "it"), null);
    assert.equal(resolveBasemapLabelLanguage("de", "it"), "de");
  });

  it("lists the name keys of a language, most specific first", () => {
    assert.deepEqual(basemapLabelNameKeys("it"), ["name:it", "name_it"]);
    assert.deepEqual(basemapLabelNameKeys("pt-BR"), ["name:pt-BR", "name:pt", "name_pt"]);
    assert.deepEqual(basemapLabelNameKeys("zh"), ["name:zh-Hans", "name:zh", "name_zh"]);
    assert.deepEqual(basemapLabelNameKeys("zh-TW"), ["name:zh-Hant", "name:zh", "name_zh"]);
  });
});

describe("localizeBasemapTextField", () => {
  const translated = ["to-string", ["coalesce", ["get", "name:it"], ["get", "name_it"]]];
  const hasTranslation = ["any", ["has", "name:it"], ["has", "name_it"]];

  it("rewrites a name expression, keeping it as the fallback", () => {
    const original = ["coalesce", ["get", "name_en"], ["get", "name"]];
    assert.deepEqual(localizeBasemapTextField(original, "it"), [
      "case",
      hasTranslation,
      translated,
      original,
    ]);
  });

  it("turns a legacy token string into an expression for the fallback", () => {
    assert.deepEqual(localizeBasemapTextField("{name:latin}\n{name:nonlatin}", "it"), [
      "case",
      hasTranslation,
      translated,
      [
        "concat",
        ["to-string", ["get", "name:latin"]],
        "\n",
        ["to-string", ["get", "name:nonlatin"]],
      ],
    ]);
  });

  it("keeps formatted labels as the fallback", () => {
    const original = [
      "format",
      ["get", "name:latin"],
      {},
      "\n",
      {},
      ["get", "name:nonlatin"],
      { "font-scale": 0.8 },
    ];
    const localized = localizeBasemapTextField(original, "it");
    assert.deepEqual(localized?.[3], original);
  });

  it("leaves labels that do not read a name alone", () => {
    assert.equal(localizeBasemapTextField("{ref}", "it"), undefined);
    assert.equal(localizeBasemapTextField(["get", "housenumber"], "it"), undefined);
    assert.equal(localizeBasemapTextField(undefined, "it"), undefined);
  });
});

describe("basemap label language in the project", () => {
  it("omits the default from saved projects and round-trips a choice", () => {
    const base = createEmptyProject("Labels");
    assert.equal("basemapLabelLanguage" in parseProject(serializeProject(base)), false);
    const italian = parseProject(serializeProject({ ...base, basemapLabelLanguage: "it" }));
    assert.equal(italian.basemapLabelLanguage, "it");
    assert.equal(applyProjectToStore(italian).basemapLabelLanguage, "it");
    assert.equal(applyProjectToStore(base).basemapLabelLanguage, "auto");
  });

  it("writes only a non-default store value back to the project", () => {
    const state = {
      ...applyProjectToStore(createEmptyProject("Labels")),
      selectedLayerId: null,
    };
    assert.equal(projectFromStore(state).basemapLabelLanguage, undefined);
    assert.equal(
      projectFromStore({ ...state, basemapLabelLanguage: "style" }).basemapLabelLanguage,
      "style",
    );
  });
});
