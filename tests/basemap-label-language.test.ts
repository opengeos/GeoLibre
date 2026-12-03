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
    assert.equal(normalizeBasemapLabelLanguage("de-DE-u-co-phonebk"), "de-DE-u-co-phonebk");
    assert.equal(normalizeBasemapLabelLanguage("pt-br"), "pt-BR");
    assert.equal(normalizeBasemapLabelLanguage("SR-latn"), "sr-Latn");
    assert.equal(normalizeBasemapLabelLanguage("es-419"), "es-419");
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
    assert.deepEqual(basemapLabelNameKeys("sr-Latn-RS"), [
      "name:sr-Latn-RS",
      "name:sr-Latn",
      "name:sr",
      "name_sr",
    ]);
    assert.deepEqual(basemapLabelNameKeys("de-DE-u-co-phonebk"), [
      "name:de-DE",
      "name:de",
      "name_de",
    ]);
  });
});

describe("localizeBasemapTextField", () => {
  const translated = ["to-string", ["coalesce", ["get", "name:it"], ["get", "name_it"]]];
  const hasTranslation = ["!=", translated, ""];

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

  it("keeps the other fields of a compound label in the translated branch", () => {
    const translation = ["to-string", ["coalesce", ["get", "name:it"], ["get", "name_it"]]];
    assert.deepEqual(localizeBasemapTextField("{name}\n{ele}", "it"), [
      "case",
      ["!=", translation, ""],
      ["concat", ["to-string", translation], "\n", ["to-string", ["get", "ele"]]],
      ["concat", ["to-string", ["get", "name"]], "\n", ["to-string", ["get", "ele"]]],
    ]);
    const withRef = ["concat", ["get", "name"], " (", ["get", "ref"], ")"];
    assert.deepEqual(localizeBasemapTextField(withRef, "it")?.[2], [
      "concat",
      translation,
      " (",
      ["get", "ref"],
      ")",
    ]);
  });

  it("keeps literal text and translates only the first name of a compound label", () => {
    const translation = ["to-string", ["coalesce", ["get", "name:it"], ["get", "name_it"]]];
    assert.deepEqual(localizeBasemapTextField(["concat", ["get", "name"], " station"], "it")?.[2], [
      "concat",
      translation,
      " station",
    ]);
    const twoNames = ["concat", ["get", "name"], " (", ["get", "name_en"], ") ", ["get", "ele"]];
    assert.deepEqual(localizeBasemapTextField(twoNames, "it")?.[2], [
      "concat",
      translation,
      " (",
      ["get", "name_en"],
      ") ",
      ["get", "ele"],
    ]);
  });

  it("does not count branch-selecting name reads as shown names", () => {
    const translation = ["to-string", ["coalesce", ["get", "name:it"], ["get", "name_it"]]];
    const label = ["case", ["==", ["get", "name"], "Padua"], "Padova (città)", ["get", "name"]];
    assert.deepEqual(localizeBasemapTextField(label, "it")?.[2], [
      "case",
      ["==", ["get", "name"], "Padua"],
      "Padova (città)",
      translation,
    ]);
  });

  it("keeps a name read that is the input of a non-zoom step", () => {
    const translation = ["to-string", ["coalesce", ["get", "name:it"], ["get", "name_it"]]];
    const label = [
      "concat",
      ["step", ["to-number", ["get", "name"]], ["get", "name"], 20, ["get", "ref"]],
      " ",
      ["get", "ref"],
    ];
    assert.deepEqual(localizeBasemapTextField(label, "it")?.[2], [
      "concat",
      ["step", ["to-number", ["get", "name"]], translation, 20, ["get", "ref"]],
      " ",
      ["get", "ref"],
    ]);
  });

  it("counts explicit-object reads as other fields", () => {
    const label = ["concat", ["get", "name"], " (", ["get", "ref", ["properties"]], ")"];
    const translation = ["to-string", ["coalesce", ["get", "name:it"], ["get", "name_it"]]];
    assert.deepEqual(localizeBasemapTextField(label, "it")?.[2], [
      "concat",
      translation,
      " (",
      ["get", "ref", ["properties"]],
      ")",
    ]);
  });

  it("keeps name reads that select a branch", () => {
    const translation = ["to-string", ["coalesce", ["get", "name:it"], ["get", "name_it"]]];
    const label = [
      "case",
      ["==", ["get", "name"], "Padua"],
      ["concat", ["get", "name"], " ", ["get", "ref"]],
      ["get", "name"],
    ];
    assert.deepEqual(localizeBasemapTextField(label, "it")?.[2], [
      "case",
      ["==", ["get", "name"], "Padua"],
      ["concat", translation, " ", ["get", "ref"]],
      translation,
    ]);
    const matched = ["match", ["get", "name"], "Padua", ["get", "ref"], ["get", "name"]];
    assert.deepEqual(localizeBasemapTextField(matched, "it")?.[2], [
      "match",
      ["get", "name"],
      "Padua",
      ["get", "ref"],
      translation,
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

  it("keeps a top-level zoom step on top and rewrites each output", () => {
    const original = [
      "step",
      ["zoom"],
      ["get", "name"],
      10,
      ["get", "name_en"],
      14,
      ["get", "ref"],
    ];
    assert.deepEqual(localizeBasemapTextField(original, "it"), [
      "step",
      ["zoom"],
      ["case", hasTranslation, translated, ["get", "name"]],
      10,
      ["case", hasTranslation, translated, ["get", "name_en"]],
      14,
      ["get", "ref"],
    ]);
  });

  it("leaves a label that uses zoom anywhere else alone", () => {
    const nested = ["case", [">", ["zoom"], 10], ["get", "name"], ["get", "name_en"]];
    assert.equal(localizeBasemapTextField(nested, "it"), undefined);
  });

  it("reads braces as tokens only in a whole legacy string", () => {
    assert.equal(localizeBasemapTextField(["concat", "{name}", " station"], "it"), undefined);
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
