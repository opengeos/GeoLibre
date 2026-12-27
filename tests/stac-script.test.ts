import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  searchStacApi,
  stacSearchRequest,
  type StacConnection,
  type StacSearchOptions,
} from "../packages/plugins/src/plugins/stac-api.ts";
import {
  buildStacScript,
  isStacScriptKind,
  STAC_SCRIPT_KINDS,
} from "../packages/plugins/src/plugins/stac-script.ts";

const API = {
  url: "https://earth-search.aws.element84.com/v1",
  isApi: true,
  searchUrl: "https://earth-search.aws.element84.com/v1/search",
};

const SEARCH: StacSearchOptions = {
  collections: ["sentinel-2-l2a"],
  bbox: [-105.3, 39.9, -105.1, 40.1],
  datetime: "2025-07-01T00:00:00Z/2025-07-31T23:59:59.999999Z",
  maxCloudCover: 20,
  sortby: "desc",
  limit: 25,
};

/** The JSON between a bash script's heredoc markers. */
function bashBody(text: string): unknown {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.includes("<<'"));
  const delimiter = /<<'([^']+)'/.exec(lines[start])![1];
  const end = lines.indexOf(delimiter, start + 1);
  return JSON.parse(lines.slice(start + 1, end).join("\n"));
}

describe("stacSearchRequest", () => {
  it("is the body the panel posts to the search endpoint", async () => {
    const posted: unknown[] = [];
    const fetcher = (async (_url: string, init?: RequestInit) => {
      posted.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ type: "FeatureCollection", features: [] }), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    const connection = { ...API, title: "x", collections: [], root: {} } as StacConnection;
    await searchStacApi(connection, SEARCH, fetcher);
    assert.deepEqual(posted[0], stacSearchRequest(SEARCH));
  });

  it("asks for the cloud limit and the sort, and the area the panel chose", () => {
    const body = stacSearchRequest({ ...SEARCH, additional: { bbox: [0, 0, 1, 1], query: {} } });
    assert.deepEqual(body.bbox, SEARCH.bbox);
    assert.equal(body.limit, 25);
    assert.deepEqual(body.sortby, [{ field: "properties.datetime", direction: "desc" }]);
    assert.equal(body["filter-lang"], "cql2-json");
  });
});

describe("buildStacScript", () => {
  it("knows the kinds", () => {
    assert.deepEqual([...STAC_SCRIPT_KINDS], ["python", "notebook", "r", "rust", "bash"]);
    assert.equal(isStacScriptKind("python"), true);
    assert.equal(isStacScriptKind("fortran"), false);
  });

  it("writes Python that opens the catalog and asks for the same search", () => {
    const script = buildStacScript(API, SEARCH, "python");
    assert.equal(script.fileName, "stac-search.py");
    assert.match(script.text, /from pystac_client import Client/);
    assert.match(script.text, /CATALOG_URL = "https:\/\/earth-search\.aws\.element84\.com\/v1"/);
    assert.match(script.text, /max_items=25,/);
    assert.match(script.text, /collections=\["sentinel-2-l2a"\],/);
    assert.match(script.text, /bbox=\[-105\.3, 39\.9, -105\.1, 40\.1\],/);
    assert.match(script.text, /filter_lang="cql2-json",/);
    assert.match(script.text, /"direction": "desc"/);
    assert.doesNotMatch(script.text, /planetary_computer/);
  });

  it("keeps every character of a hostile collection name", () => {
    const names = [
      'a"b',
      "it's",
      "line\nbreak",
      "$(touch x)",
      "back\\slash",
      "caf\u00e9 \u{1f600}",
    ];
    const body = { collections: names, limit: 5 };
    for (const kind of ["python", "notebook"] as const) {
      const { text } = buildStacScript(API, body as StacSearchOptions, kind);
      const source = kind === "notebook" ? JSON.parse(text).cells[2].source.join("") : text;
      const literal = /collections=(\[[^\n]*\]),/.exec(source)![1];
      assert.deepEqual(JSON.parse(literal), names);
    }
    assert.deepEqual(
      (
        bashBody(buildStacScript(API, body as StacSearchOptions, "bash").text) as {
          collections: string[];
        }
      ).collections,
      names,
    );
  });

  it("writes a notebook of three cells, with the install first", () => {
    const { text, fileName } = buildStacScript(API, SEARCH, "notebook");
    const notebook = JSON.parse(text);
    assert.equal(fileName, "stac-search.ipynb");
    assert.equal(notebook.nbformat, 4);
    assert.equal(notebook.nbformat_minor, 5);
    assert.deepEqual(
      notebook.cells.map((cell: { cell_type: string }) => cell.cell_type),
      ["markdown", "code", "code"],
    );
    assert.equal(new Set(notebook.cells.map((cell: { id: string }) => cell.id)).size, 3);
    assert.equal(notebook.cells[1].source[0], "%pip install -q pystac-client");
    assert.match(notebook.cells[2].source.join(""), /client\.search\(/);
  });

  it("writes bash that posts the body as it is", () => {
    const { text, fileName } = buildStacScript(API, SEARCH, "bash");
    assert.equal(fileName, "stac-search.sh");
    assert.match(text, /^#!\/usr\/bin\/env bash/);
    assert.match(text, /curl --globoff /);
    assert.match(text, /-X POST 'https:\/\/earth-search\.aws\.element84\.com\/v1\/search'/);
    assert.deepEqual(bashBody(text), stacSearchRequest(SEARCH));
  });

  it("picks a heredoc delimiter that no line of the body can end", () => {
    const sneaky = { collections: ["x"], additional: { note: "GEOLIBRE_STAC_BODY" } };
    const { text } = buildStacScript(API, sneaky as StacSearchOptions, "bash");
    assert.deepEqual(bashBody(text), stacSearchRequest(sneaky as StacSearchOptions));
    // Lines of the body are indented JSON, so none equals the delimiter; the first is used.
    assert.match(text, /<<'GEOLIBRE_STAC_BODY'/);
  });

  it("writes R and Rust that hold the body as raw strings, whatever is in it", () => {
    // The text of a raw string, read the way the language reads it: it ends at the first closer.
    const rawOf = (text: string, kind: "r" | "rust", which: number): string => {
      const opener = kind === "r" ? /r"(-*)\(/g : /r(#+)"/g;
      const matches = [...text.matchAll(opener)];
      const found = matches[which];
      const mark = found[1];
      const close = kind === "r" ? `)${mark}"` : `"${mark}`;
      const start = found.index + found[0].length;
      return text.slice(start, text.indexOf(close, start));
    };
    const hostile = ['a")b', 'x)-"y', 'p)--"q', 'z"#w', 'k"##v', "plain"];
    const search = { ...SEARCH, collections: hostile };
    for (const kind of ["r", "rust"] as const) {
      const { text } = buildStacScript(API, search, kind);
      assert.deepEqual(JSON.parse(rawOf(text, kind, 1)), stacSearchRequest(search));
      assert.equal(rawOf(text, kind, 0), API.searchUrl);
    }
    const r = buildStacScript(API, SEARCH, "r");
    assert.equal(r.fileName, "stac-search.R");
    assert.match(r.text, /library\(httr2\)/);
    assert.match(r.text, /req_body_raw\(body, type = "application\/json"\)/);
    const rust = buildStacScript(API, SEARCH, "rust");
    assert.equal(rust.fileName, "stac-search.rs");
    assert.match(rust.text, /ureq::post\(search_url\)/);
    assert.match(rust.text, /\.send\(body\)\?;/);
  });

  it("carries a field the Python client cannot in R and Rust too", () => {
    const odd = { ...SEARCH, additional: { cursor: "next:abc" } };
    for (const kind of ["r", "rust"] as const) {
      assert.match(buildStacScript(API, odd, kind).text, /"cursor": "next:abc"/);
    }
  });

  it("quotes a single quote in the address for the shell", () => {
    const text = buildStacScript(
      { ...API, searchUrl: "https://example.org/it's/search" },
      SEARCH,
      "bash",
    ).text;
    assert.match(text, /-X POST 'https:\/\/example\.org\/it'\\''s\/search'/);
  });

  it("signs a Planetary Computer search in Python and the notebook", () => {
    const pc = {
      url: "https://planetarycomputer.microsoft.com/api/stac/v1",
      isApi: true,
      searchUrl: "https://planetarycomputer.microsoft.com/api/stac/v1/search",
    };
    const python = buildStacScript(pc, SEARCH, "python").text;
    assert.match(python, /import planetary_computer/);
    assert.match(python, /modifier=planetary_computer\.sign_inplace/);
    assert.match(python, /pip install pystac-client planetary-computer/);
    const notebook = JSON.parse(buildStacScript(pc, SEARCH, "notebook").text);
    assert.equal(notebook.cells[1].source[0], "%pip install -q pystac-client planetary-computer");
  });

  it("refuses a Python field named like an inherited property", () => {
    for (const name of ["constructor", "toString", "__proto__"]) {
      const additional = JSON.parse(`{"${name}": 1}`) as Record<string, unknown>;
      const odd = { ...SEARCH, additional };
      assert.throws(() => buildStacScript(API, odd, "python"), /cannot carry/, name);
    }
  });

  it("refuses a login typed into the additional parameters", () => {
    const secret = { ...SEARCH, additional: { api_key: "abc" } };
    for (const kind of ["python", "notebook", "r", "rust", "bash"] as const) {
      assert.throws(() => buildStacScript(API, secret, kind), /"api_key".*password, token or key/);
    }
  });

  it("refuses a search only a GET request answered", () => {
    assert.throws(
      () => buildStacScript(API, SEARCH, "bash", { viaGet: true }),
      /only as a GET request/,
    );
  });

  it("writes one Python argument for filter-lang and filter_lang, or refuses two answers", () => {
    const same = { ...SEARCH, additional: { filter_lang: "cql2-json" } };
    const text = buildStacScript(API, same, "python").text;
    assert.equal(text.match(/filter_lang=/g)?.length, 1);
    const apart = { ...SEARCH, additional: { filter_lang: "cql2-text" } };
    assert.throws(() => buildStacScript(API, apart, "python"), /two different values/);
  });

  it("falls back to an escaped Rust string where raw strings run out of hashes", () => {
    const long = { collections: ['"' + "#".repeat(255)], limit: 5 };
    const { text } = buildStacScript(API, long as StacSearchOptions, "rust");
    assert.doesNotMatch(text, /r#{256}"/);
    assert.match(text, /let body = "\{\\n/);
    assert.ok(text.includes('\\"' + "#".repeat(255)), "the quote is escaped");
  });

  it("writes the body the server answered, when it is not the first form", () => {
    const plain = { collections: ["sentinel-2-l2a"], limit: 25 };
    const { text } = buildStacScript(API, SEARCH, "bash", { request: plain });
    assert.deepEqual(bashBody(text), plain);
    assert.match(text, /--data-binary @-/);
    const python = buildStacScript(API, SEARCH, "python", { request: plain }).text;
    assert.doesNotMatch(python, /filter_lang|sortby/);
  });

  it("refuses a Python field the client cannot carry, but not in bash", () => {
    const odd = { ...SEARCH, additional: { cursor: "next:abc" } };
    assert.throws(() => buildStacScript(API, odd, "python"), /"cursor".*cannot carry/);
    assert.throws(() => buildStacScript(API, odd, "notebook"), /"cursor"/);
    assert.deepEqual(
      (bashBody(buildStacScript(API, odd, "bash").text) as { cursor: string }).cursor,
      "next:abc",
    );
  });

  it("refuses a static catalog", () => {
    assert.throws(
      () =>
        buildStacScript(
          { url: "https://example.org/catalog.json", isApi: false },
          SEARCH,
          "python",
        ),
      /no search to ask/,
    );
  });

  it("refuses an address that carries a login", () => {
    for (const searchUrl of [
      "https://user:secret@example.org/search",
      "https://example.org/search?token=abc",
      "https://example.org/search?X-Amz-Signature=abc",
    ]) {
      assert.throws(
        () => buildStacScript({ ...API, searchUrl }, SEARCH, "bash"),
        /password, token or key/,
      );
    }
    assert.throws(
      () =>
        buildStacScript({ ...API, url: "https://example.org/stac?api_key=abc" }, SEARCH, "python"),
      /password, token or key/,
    );
  });

  it("refuses a text-direction control character", () => {
    assert.throws(
      () => buildStacScript(API, { ...SEARCH, collections: ["a\u202Eb"] }, "python"),
      /text-direction/,
    );
    assert.throws(
      () => buildStacScript({ ...API, searchUrl: `${API.searchUrl}?q=\u2066` }, SEARCH, "bash"),
      /text-direction/,
    );
  });

  it("refuses a script past the size limit", () => {
    const ring = Array.from({ length: 200_000 }, (_, i) => [i / 1e5, i / 1e5]);
    const huge = {
      ...SEARCH,
      bbox: undefined,
      intersects: { type: "Polygon", coordinates: [ring] },
    };
    assert.throws(() => buildStacScript(API, huge as StacSearchOptions, "python"), /too large/);
  });
});
