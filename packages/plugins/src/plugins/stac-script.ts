/**
 * Writing a STAC search as a standalone script: the search the panel describes, as a program that
 * makes the same request without GeoLibre. Kept apart from the panel so it can be tested.
 *
 * The script holds the body the panel posts (`stacSearchRequest`), so it asks for what the panel
 * asked for. It holds no login: a catalog address that carries a password or a token is refused
 * rather than written into a file that gets shared.
 */
import { LocalizedError } from "../localized-error";
import { stacSearchRequest, type StacConnection, type StacSearchOptions } from "./stac-api";
import { hasCredential, isCredentialName } from "./vpc-file";

/** The kinds of script that can be written. */
export const STAC_SCRIPT_KINDS = ["python", "notebook", "r", "rust", "bash"] as const;

export type StacScriptKind = (typeof STAC_SCRIPT_KINDS)[number];

/** A script ready to be saved. */
export interface StacScript {
  kind: StacScriptKind;
  /** The file's text. */
  text: string;
  /** A name for the file, with its extension. */
  fileName: string;
  /** The extension, without the dot. */
  extension: string;
  mimeType: string;
}

/** The largest script written; a larger search area is refused rather than saved. */
const MAX_SCRIPT_BYTES = 4 * 1024 * 1024;

/**
 * Characters that make text read differently from what it does: the bidirectional controls. A
 * script that shows one thing and runs another is refused, as it would be a trap for whoever
 * opens the file.
 */
const DIRECTION_CONTROL = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

/** The members of a search that `pystac-client`'s `search` takes, by the name it gives them. */
const PYSTAC_ARGUMENTS: Readonly<Record<string, string>> = {
  limit: "limit",
  collections: "collections",
  bbox: "bbox",
  intersects: "intersects",
  datetime: "datetime",
  ids: "ids",
  query: "query",
  fields: "fields",
  sortby: "sortby",
  filter: "filter",
  "filter-lang": "filter_lang",
  filter_lang: "filter_lang",
};

/**
 * Whether a value is a kind of script that can be written.
 *
 * @param value - Any text, such as a menu's value.
 * @returns True for `python`, `notebook` and `bash`.
 */
export function isStacScriptKind(value: string): value is StacScriptKind {
  return (STAC_SCRIPT_KINDS as readonly string[]).includes(value);
}

/** Whether the catalog is Microsoft's Planetary Computer, whose assets need signing to be read. */
function isPlanetaryComputer(...addresses: string[]): boolean {
  return addresses.some((address) => {
    try {
      return /(^|\.)planetarycomputer\.microsoft\.com$/i.test(new URL(address).hostname);
    } catch {
      return false;
    }
  });
}

/** A Python literal for a JSON value. Strings keep JSON's escapes, which Python reads the same. */
function pythonLiteral(value: unknown, depth = 0): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return JSON.stringify(value);
  const pad = "    ".repeat(depth + 1);
  const close = "    ".repeat(depth);
  if (Array.isArray(value)) {
    const parts = value.map((entry) => pythonLiteral(entry, depth + 1));
    const flat = value.every((entry) => entry === null || typeof entry !== "object");
    if (flat) return `[${parts.join(", ")}]`;
    return `[\n${parts.map((part) => `${pad}${part},`).join("\n")}\n${close}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (!entries.length) return "{}";
  const lines = entries.map(
    ([key, entry]) => `${pad}${JSON.stringify(key)}: ${pythonLiteral(entry, depth + 1)},`,
  );
  return `{\n${lines.join("\n")}\n${close}}`;
}

/** A word for the shell to read as one argument, as written, with nothing in it expanded. */
function shellWord(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** The lines of the Python that makes the search, from the imports to the loop over the items. */
function pythonLines(url: string, body: Record<string, unknown>, signed: boolean): string[] {
  const arguments_: string[] = [];
  const written = new Map<string, string>();
  for (const [key, value] of Object.entries(body)) {
    // Own keys only: "constructor" or "__proto__" typed as a parameter must be refused too.
    const name = Object.prototype.hasOwnProperty.call(PYSTAC_ARGUMENTS, key)
      ? PYSTAC_ARGUMENTS[key]
      : undefined;
    if (!name) {
      throw new LocalizedError(
        "stacScript.errors.unsupportedField",
        'The search has "{{field}}", which the Python script cannot carry. Remove it from the additional parameters, or write a bash script instead.',
        { field: key },
      );
    }
    // `filter-lang` and `filter_lang` are one argument: say it once, or refuse two answers.
    const literal = pythonLiteral(value, 1);
    const before = written.get(name);
    if (before !== undefined) {
      if (before === literal) continue;
      throw new LocalizedError(
        "stacScript.errors.conflict",
        'The search gives "{{field}}" two different values, which the Python script cannot carry. Keep one in the additional parameters.',
        { field: key },
      );
    }
    written.set(name, literal);
    arguments_.push(`    ${name}=${literal},`);
  }
  // `max_items` is what GeoLibre shows first: its page. Without it the client walks every match.
  const limit = typeof body.limit === "number" ? body.limit : 20;
  return [
    "from pystac_client import Client",
    ...(signed ? ["import planetary_computer"] : []),
    "",
    `CATALOG_URL = ${JSON.stringify(url)}`,
    "",
    `client = Client.open(CATALOG_URL${signed ? ", modifier=planetary_computer.sign_inplace" : ""})`,
    "search = client.search(",
    `    max_items=${limit},  # the first page, as in GeoLibre; remove to fetch every match`,
    ...arguments_,
    ")",
    "items = list(search.items())",
    'print(f"{len(items)} items")',
    "for item in items:",
    "    print(item.id, item.datetime)",
  ];
}

/** The `pip` line for the Python scripts. */
function installLine(signed: boolean): string {
  return `pip install pystac-client${signed ? " planetary-computer" : ""}`;
}

/** A notebook (nbformat 4.5): the install, the search, and a note on where it came from. */
function notebook(url: string, body: Record<string, unknown>, signed: boolean): string {
  const source = (lines: string[]) =>
    lines.map((line, index) => (index < lines.length - 1 ? `${line}\n` : line));
  const cells = [
    {
      id: "geolibre-stac-intro",
      cell_type: "markdown",
      metadata: {},
      source: source([
        "# STAC search",
        "",
        "Exported from GeoLibre: the search its STAC panel described.",
      ]),
    },
    {
      id: "geolibre-stac-install",
      cell_type: "code",
      metadata: {},
      execution_count: null,
      outputs: [],
      source: [`%${installLine(signed).replace("pip install", "pip install -q")}`],
    },
    {
      id: "geolibre-stac-search",
      cell_type: "code",
      metadata: {},
      execution_count: null,
      outputs: [],
      source: source(pythonLines(url, body, signed)),
    },
  ];
  return `${JSON.stringify(
    {
      cells,
      metadata: {
        kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
        language_info: { name: "python" },
      },
      nbformat: 4,
      nbformat_minor: 5,
    },
    null,
    1,
  )}\n`;
}

/**
 * Text as a raw string, in which nothing is an escape: `r"(...)"` in R and `r#"..."#` in Rust.
 * The string ends at the first closing delimiter, so the one written is the shortest that the text
 * does not itself contain: that keeps the text whole, whatever is in it.
 *
 * @param text - The text to hold.
 * @param language - `r` for R (dashes inside the quotes and brackets), `rust` for Rust (hashes).
 * @returns The string, as written in a source file.
 */
function rawString(text: string, language: "r" | "rust"): string {
  for (let n = language === "r" ? 0 : 1; ; n += 1) {
    const mark = (language === "r" ? "-" : "#").repeat(n);
    const [open, close] =
      language === "r" ? [`r"${mark}(`, `)${mark}"`] : [`r${mark}"`, `"${mark}`];
    if (!text.includes(close)) return `${open}${text}${close}`;
    // Rust allows at most 255 hashes; past that the text is written with escapes.
    if (language === "rust" && n >= 255) return rustLiteral(text);
  }
}

/** Text as an ordinary Rust string literal, with the escapes Rust reads. */
function rustLiteral(text: string): string {
  const escaped = [...text].map((char) => {
    if (char === "\\") return "\\\\";
    if (char === '"') return '\\"';
    if (char === "\n") return "\\n";
    if (char === "\r") return "\\r";
    if (char === "\t") return "\\t";
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f ? `\\u{${code.toString(16)}}` : char;
  });
  return `"${escaped.join("")}"`;
}

/** An R script that posts the body to the search endpoint with httr2. */
function rScript(searchUrl: string, body: Record<string, unknown>): string {
  return [
    "# STAC search exported from GeoLibre: the request its STAC panel sends to the catalog.",
    '# Install the client first:  install.packages("httr2")   (needs R 4.1, for the pipe and raw strings)',
    "library(httr2)",
    "",
    `search_url <- ${rawString(searchUrl, "r")}`,
    "",
    `body <- ${rawString(JSON.stringify(body, null, 2), "r")}`,
    "",
    "response <- request(search_url) |>",
    '  req_headers("Accept" = "application/geo+json, application/json") |>',
    '  req_body_raw(body, type = "application/json") |>',
    "  req_perform()",
    "result <- resp_body_json(response)",
    'cat(length(result$features), "items\\n")',
    'for (item in result$features) cat(item$id, item$properties$datetime, "\\n")',
    "",
  ].join("\n");
}

/** A Rust program that posts the body to the search endpoint with ureq. */
function rustScript(searchUrl: string, body: Record<string, unknown>): string {
  return [
    "// STAC search exported from GeoLibre: the request its STAC panel sends to the catalog.",
    '// Cargo.toml:  [dependencies]  ureq = "3"',
    "fn main() -> Result<(), Box<dyn std::error::Error>> {",
    `    let search_url = ${rawString(searchUrl, "rust")};`,
    `    let body = ${rawString(JSON.stringify(body, null, 2), "rust")};`,
    "    let mut response = ureq::post(search_url)",
    '        .header("Content-Type", "application/json")',
    '        .header("Accept", "application/geo+json, application/json")',
    "        .send(body)?;",
    '    println!("{}", response.body_mut().read_to_string()?);',
    "    Ok(())",
    "}",
    "",
  ].join("\n");
}

/** A shell script that posts the body to the search endpoint with curl. */
function bash(searchUrl: string, body: Record<string, unknown>): string {
  const json = JSON.stringify(body, null, 2);
  // The body is read by `<<'DELIMITER'`, which ends at a line holding only the delimiter; one that
  // no line of the body equals keeps the body whole, whatever is in it.
  const lines = new Set(json.split("\n"));
  let delimiter = "GEOLIBRE_STAC_BODY";
  for (let n = 2; lines.has(delimiter); n += 1) delimiter = `GEOLIBRE_STAC_BODY_${n}`;
  return [
    "#!/usr/bin/env bash",
    "# STAC search exported from GeoLibre: the request its STAC panel sends to the catalog.",
    "# `--globoff` keeps [ ] and { } in an address from being read as a range or a list.",
    "set -euo pipefail",
    "",
    "curl --globoff --silent --show-error --fail \\",
    `  -X POST ${shellWord(searchUrl)} \\`,
    "  -H 'Content-Type: application/json' \\",
    "  -H 'Accept: application/geo+json, application/json' \\",
    `  --data-binary @- <<'${delimiter}'`,
    json,
    delimiter,
    "",
  ].join("\n");
}

/**
 * Write the search the panel describes as a script.
 *
 * @param connection - The catalog being searched; it must be a STAC API with a search endpoint.
 * @param options - The search the panel's controls describe.
 * @param kind - The kind of script to write.
 * @param known - What the search that ran showed: `request`, the body the server answered when it
 *   is not the first form (by default the first form the options describe), and `viaGet`, true
 *   when only a GET request was answered, which a script does not repeat.
 * @returns The script and a name for its file.
 * @throws A {@link LocalizedError} when the search cannot be written as a script: a static
 *   catalog (it has no search), an address that carries a login, text that reads differently from
 *   what it does, a field the script kind cannot carry, or a script too large.
 */
export function buildStacScript(
  connection: Pick<StacConnection, "url" | "isApi" | "searchUrl">,
  options: StacSearchOptions,
  kind: StacScriptKind,
  known: { request?: Record<string, unknown>; viaGet?: boolean } = {},
): StacScript {
  const { searchUrl } = connection;
  if (!connection.isApi || !searchUrl) {
    throw new LocalizedError(
      "stacScript.errors.noSearch",
      "This catalog has no search to ask, so its search cannot be written as a script.",
    );
  }
  if (hasCredential(connection.url) || hasCredential(searchUrl)) {
    throw new LocalizedError(
      "stacScript.errors.credential",
      "The catalog address carries a password, token or key. A script would share it, so none is written.",
    );
  }
  if (known.viaGet) {
    throw new LocalizedError(
      "stacScript.errors.getOnly",
      "This catalog answered the search only as a GET request, which a script does not repeat yet.",
    );
  }
  const body = known.request ?? stacSearchRequest(options);
  const secret = Object.keys(body).find(isCredentialName);
  if (secret !== undefined) {
    throw new LocalizedError(
      "stacScript.errors.credentialField",
      'The search has "{{field}}", which looks like a password, token or key. A script would share it, so none is written.',
      { field: secret },
    );
  }
  const signed = isPlanetaryComputer(connection.url, searchUrl);
  let text: string;
  let fileName: string;
  let extension: string;
  let mimeType: string;
  if (kind === "python") {
    text = [
      "# STAC search exported from GeoLibre.",
      `# Install the client first:  ${installLine(signed)}`,
      ...pythonLines(connection.url, body, signed),
      "",
    ].join("\n");
    [fileName, extension, mimeType] = ["stac-search.py", "py", "text/x-python"];
  } else if (kind === "notebook") {
    text = notebook(connection.url, body, signed);
    [fileName, extension, mimeType] = ["stac-search.ipynb", "ipynb", "application/x-ipynb+json"];
  } else if (kind === "r") {
    text = rScript(searchUrl, body);
    [fileName, extension, mimeType] = ["stac-search.R", "R", "text/plain"];
  } else if (kind === "rust") {
    text = rustScript(searchUrl, body);
    [fileName, extension, mimeType] = ["stac-search.rs", "rs", "text/x-rust"];
  } else {
    text = bash(searchUrl, body);
    [fileName, extension, mimeType] = ["stac-search.sh", "sh", "text/x-shellscript"];
  }
  if (DIRECTION_CONTROL.test(text)) {
    throw new LocalizedError(
      "stacScript.errors.directionControl",
      "The search holds a text-direction control character, which would make the script read differently from what it does.",
    );
  }
  if (new TextEncoder().encode(text).length > MAX_SCRIPT_BYTES) {
    throw new LocalizedError(
      "stacScript.errors.tooLarge",
      "The search is too large to write as a script. Use a smaller search area.",
    );
  }
  return { kind, text, fileName, extension, mimeType };
}
