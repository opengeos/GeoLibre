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

  it("writes Python that posts the same search with the standard library", () => {
    const script = buildStacScript(API, SEARCH, "python");
    assert.equal(script.fileName, "stac-search.py");
    assert.doesNotMatch(script.text, /pystac|pip install|import requests/);
    assert.match(script.text, /import urllib\.request/);
    assert.match(
      script.text,
      /SEARCH_URL = "https:\/\/earth-search\.aws\.element84\.com\/v1\/search"/,
    );
    assert.match(script.text, /"collections": \["sentinel-2-l2a"\],/);
    assert.match(script.text, /"bbox": \[-105\.3, 39\.9, -105\.1, 40\.1\],/);
    assert.match(script.text, /"filter-lang": "cql2-json",/);
    assert.match(script.text, /"direction": "desc"/);
    assert.doesNotMatch(script.text, /sign\(/);
  });

  it("downloads assets on a pool of threads, sized as asked and kept in range", () => {
    const text = buildStacScript(API, SEARCH, "python").text;
    assert.match(text, /^ASSETS = \[\]$/m);
    assert.match(text, /ThreadPoolExecutor\(max_workers=WORKERS\)/);
    assert.match(text, /^WORKERS = 4 /m);
    const workers = (n: number) =>
      /^WORKERS = (\d+)/m.exec(buildStacScript(API, SEARCH, "python", { workers: n }).text)![1];
    assert.equal(workers(6), "6");
    assert.equal(workers(99), "16");
    assert.equal(workers(0), "1");
    assert.equal(workers(Number.NaN), "1");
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
      const source = kind === "notebook" ? JSON.parse(text).cells[1].source.join("") : text;
      const literal = /"collections": (\[[^\n]*\]),/.exec(source)![1];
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

  it("writes a notebook of two cells: a note, then the search", () => {
    const { text, fileName } = buildStacScript(API, SEARCH, "notebook");
    const notebook = JSON.parse(text);
    assert.equal(fileName, "stac-search.ipynb");
    assert.equal(notebook.nbformat, 4);
    assert.equal(notebook.nbformat_minor, 5);
    assert.deepEqual(
      notebook.cells.map((cell: { cell_type: string }) => cell.cell_type),
      ["markdown", "code"],
    );
    assert.equal(new Set(notebook.cells.map((cell: { id: string }) => cell.id)).size, 2);
    assert.doesNotMatch(notebook.cells[1].source.join(""), /pip install/);
    assert.match(notebook.cells[1].source.join(""), /opener\.open\(request/);
  });

  it("writes bash that posts the body as it is", () => {
    const { text, fileName } = buildStacScript(API, SEARCH, "bash");
    assert.equal(fileName, "stac-search.sh");
    assert.match(text, /^#!\/usr\/bin\/env bash/);
    assert.match(text, /curl --globoff /);
    assert.match(text, /--location --proto-redir =http,https/);
    assert.match(text, /  'https:\/\/earth-search\.aws\.element84\.com\/v1\/search'/);
    assert.deepEqual(bashBody(text), stacSearchRequest(SEARCH));
  });

  it("keeps a body whole in the bash heredoc, whatever a value says", () => {
    const sneaky = { collections: ["x"], additional: { note: "GEOLIBRE_STAC_BODY" } };
    const { text } = buildStacScript(API, sneaky as StacSearchOptions, "bash");
    assert.deepEqual(bashBody(text), stacSearchRequest(sneaky as StacSearchOptions));
    // Lines of the body are indented JSON, so none equals the delimiter, which is fixed.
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

  it("quotes a single quote in the address for the shell", () => {
    const text = buildStacScript(
      { ...API, searchUrl: "https://example.org/it's/search" },
      SEARCH,
      "bash",
    ).text;
    assert.match(text, /  'https:\/\/example\.org\/it'\\''s\/search'/);
  });

  it("signs Planetary Computer assets before downloading them", () => {
    const pc = {
      url: "https://planetarycomputer.microsoft.com/api/stac/v1",
      isApi: true,
      searchUrl: "https://planetarycomputer.microsoft.com/api/stac/v1/search",
    };
    const python = buildStacScript(pc, SEARCH, "python").text;
    assert.match(python, /def sign\(href\):/);
    assert.match(python, /api\/sas\/v1\/sign\?href=/);
    assert.match(python, /        href = sign\(href\)/);
    assert.match(python, /the signing service returned a non-http address/);
    // Only Azure blob addresses go to the signing service, as in the panel.
    assert.match(python, /endswith\("\.blob\.core\.windows\.net"\)/);
    const notebook = JSON.parse(buildStacScript(pc, SEARCH, "notebook").text);
    assert.match(notebook.cells[1].source.join(""), /def sign\(href\):/);
  });

  it("carries a field named like an inherited property", () => {
    const additional = JSON.parse('{"constructor": 1, "toString": 2}') as Record<string, unknown>;
    const { text } = buildStacScript(API, { ...SEARCH, additional }, "python");
    assert.match(text, /"constructor": 1,/);
    assert.match(text, /"toString": 2,/);
  });

  it("refuses a login typed into the additional parameters", () => {
    const secret = { ...SEARCH, additional: { api_key: "abc" } };
    for (const kind of ["python", "notebook", "r", "rust", "bash"] as const) {
      assert.throws(() => buildStacScript(API, secret, kind), /"api_key".*password, token or key/);
    }
  });

  it("refuses a login nested in a parameter, but not the names a filter uses", () => {
    const nested = { ...SEARCH, additional: { query: { token: { eq: "x" } } } };
    assert.throws(() => buildStacScript(API, nested, "bash"), /"token"/);
    const listed = { ...SEARCH, additional: { filter: { args: [{ apikey: 1 }] } } };
    assert.throws(() => buildStacScript(API, listed, "python"), /"apikey"/);
    // The cloud filter the panel adds has "op", "args" and "property" and is written.
    assert.match(buildStacScript(API, SEARCH, "bash").text, /eo:cloud_cover/);
  });

  it("keeps downloaded names inside the output folder", () => {
    const text = buildStacScript(API, SEARCH, "python").text;
    assert.match(text, /def safe\(text\):/);
    assert.match(text, /safe\(item\.get\("id"\)\)/);
    assert.match(text, /name = safe\(/);
    // One folder per collection, item and asset, and a link out of the folder is refused.
    assert.match(text, /safe\(item\.get\("collection"\)\), safe\(item\.get\("id"\)\), safe\(key\)/);
    assert.match(text, /commonpath\(\[ROOT, os\.path\.realpath\(target\)\]\)/);
    // A short transfer is not kept.
    assert.match(text, /Content-Length/);
    // A failed file is isolated: the folder is made inside the try, and no half file is left.
    assert.match(
      text,
      /try:\n        folder = os\.path\.dirname\(path\)\n        # Never write through/,
    );
    assert.ok(
      text.indexOf("commonpath") < text.indexOf("os.makedirs"),
      "checked before any folder",
    );
    assert.match(
      text,
      /except Exception as error:  # an item that is not shaped as expected is skipped\n            print\(f"skipped/,
    );
    assert.match(text, /os\.replace\(part, path\)/);
    // The temporary file is a new one of the job's own, and only that one is removed.
    assert.match(text, /tempfile\.mkstemp\(dir=folder, suffix="\.part"\)/);
    assert.match(text, /if part:/);
    assert.match(text, /os\.remove\(part\)/);
  });

  it("refuses the names a request body uses for a login", () => {
    for (const name of [
      "password",
      "client_secret",
      "Authorization",
      "access_key",
      "refresh_token",
      "api-key",
      "x-api-key",
      "Ocp-Apim-Subscription-Key",
      "auth_token",
      "authToken",
      "private_token",
      "sessiontoken",
      "apitoken",
      "clientkey",
      "sastoken",
      "passphrase",
      "refreshtoken",
      "idtoken",
      "accesskey",
      "privatekey",
      "accesstoken",
    ]) {
      const body = { ...SEARCH, additional: { nested: { [name]: "x" } } };
      for (const kind of ["python", "notebook", "r", "rust", "bash"] as const) {
        assert.throws(() => buildStacScript(API, body, kind), /password, token or key/, name);
      }
    }
  });

  it("keeps a 308 redirect a POST on Python 3.9 and 3.10, and reads Azure accounts from the item", () => {
    const text = buildStacScript(API, SEARCH, "python").text;
    assert.match(text, /http_error_308 = urllib\.request\.HTTPRedirectHandler\.http_error_302/);
    assert.match(text, /account_of\(asset\) or account_of\(item\.get\("properties"\)\)/);
    assert.match(text, /xarray:open_kwargs/);
    // An asset with no address is skipped, not resolved to the item's own address.
    assert.match(text, /if not asset or not asset\.get\("href"\):/);
  });

  it("writes a number JSON cannot hold as the null the panel posts", () => {
    const huge = { ...SEARCH, additional: { extra: Number.POSITIVE_INFINITY } };
    const text = buildStacScript(API, huge, "python").text;
    assert.match(text, /"extra": None,/);
    assert.doesNotMatch(text, /Infinity|NaN/);
  });

  it("refuses a login in the address fragment, and keeps downloads to http redirects", () => {
    const withFragment = { ...API, searchUrl: "https://api.stac.test/search#access_token=abc" };
    assert.throws(() => buildStacScript(withFragment, SEARCH, "python"), /password, token or key/);
    const python = buildStacScript(API, SEARCH, "python").text;
    assert.match(python, /class WebRedirects\(urllib\.request\.HTTPRedirectHandler\)/);
    assert.match(python, /with fetcher\.open\(href, timeout=60\)/);
    // The search POST's own redirects are held to http(s) as well, and 308 works on Python 3.9.
    assert.match(
      python,
      /class WebRedirects[\s\S]*?non-http address[\s\S]*?class KeepPost\(WebRedirects\)/,
    );
    assert.match(python, /307 if code == 308 else code/);
    // A redirect to another host must not carry the first host's Host header: copy the request's
    // own headers, not its unredirected ones.
    assert.match(python, /headers=dict\(req\.headers\)/);
    // A download is readable by others, as mkstemp's owner-only mode would otherwise stay.
    assert.match(python, /os\.chmod\(part, 0o644\)/);
    assert.doesNotMatch(python, /header_items\(\)/);
    // Relative links are read against the address that answered, after any redirect.
    assert.match(python, /reply, ANSWERED_AT = post\(SEARCH_URL, BODY\)/);
    assert.match(python, /urljoin\(ANSWERED_AT, own\[0\]\)/);
    assert.match(python, /\.get\("features"\) or \[\]/);
  });

  it("refuses a login-like name in the address, as in the body", () => {
    for (const name of ["password", "client_secret", "api_key"]) {
      const url = `https://example.org/stac?${name}=x`;
      assert.throws(
        () => buildStacScript({ url, isApi: true, searchUrl: `${url}/search` }, SEARCH, "bash"),
        /password, token or key/,
        name,
      );
    }
  });

  it("follows a redirect in bash and Python, keeping the POST", () => {
    const bash = buildStacScript(API, SEARCH, "bash").text;
    assert.match(bash, /--location/);
    assert.doesNotMatch(bash, /-X POST/);
    assert.match(bash, /--data-binary @"\$body_file"/);
    const python = buildStacScript(API, SEARCH, "python").text;
    assert.match(python, /class KeepPost\(WebRedirects\)/);
    assert.match(python, /opener\.open\(request/);
  });

  it("downloads from the addresses the panel would, and avoids Windows device names", () => {
    const text = buildStacScript(API, SEARCH, "python").text;
    assert.match(text, /def reachable\(item, asset\):/);
    assert.match(text, /urljoin\(ANSWERED_AT, own\[0\]\)/);
    assert.match(text, /table:storage_options/);
    assert.match(text, /blob\.core\.windows\.net/);
    assert.match(text, /s3\.amazonaws\.com/);
    assert.match(text, /not an http address/);
    assert.match(text, /\(con\|prn\|aux\|nul\|com\[1-9\]\|lpt\[1-9\]\)/);
    assert.match(text, /path\.casefold\(\) in taken/);
  });

  it("does not mistake an ordinary name for a login", () => {
    const ordinary = {
      ...SEARCH,
      additional: { keywords: ["a"], monkey: 1, turkey: 2, hockey: 3, author: "x" },
    };
    assert.match(buildStacScript(API, ordinary, "bash").text, /"keywords"/);
  });

  it("skips any item shaped unexpectedly instead of stopping", () => {
    const text = buildStacScript(API, SEARCH, "python").text;
    assert.match(text, /if isinstance\(item, dict\)/);
    assert.match(text, /except Exception as error:  # an item that is not shaped as expected/);
  });

  it("refuses a search address that is not http or https", () => {
    for (const searchUrl of ["file:///etc/passwd", "ftp://example.org/search"]) {
      assert.throws(
        () =>
          buildStacScript(
            { url: "https://example.org/stac", isApi: true, searchUrl },
            SEARCH,
            "bash",
          ),
        /not an http or https address/,
        searchUrl,
      );
    }
  });

  it("refuses a search only a GET request answered", () => {
    assert.throws(
      () => buildStacScript(API, SEARCH, "bash", { viaGet: true }),
      /only as a GET request/,
    );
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
    assert.match(text, /--data-binary @"\$body_file"/);
    const python = buildStacScript(API, SEARCH, "python", { request: plain }).text;
    assert.doesNotMatch(python, /filter-lang|sortby/);
  });

  it("carries any field in every kind", () => {
    const odd = { ...SEARCH, additional: { cursor: "next:abc" } };
    assert.match(buildStacScript(API, odd, "python").text, /"cursor": "next:abc",/);
    const notebook = JSON.parse(buildStacScript(API, odd, "notebook").text);
    assert.match(notebook.cells[1].source.join(""), /"cursor": "next:abc",/);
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
