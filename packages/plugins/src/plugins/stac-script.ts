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
import { clampParallelDownloads } from "./stac-downloads";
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

/** Words that, in a member name, mark a login. */
const LOGIN_WORDS = new Set([
  "key",
  "token",
  "pwd",
  "auth",
  "authorization",
  "sig",
  "signature",
  "apikey",
  "sas",
]);

/**
 * Whether a member name looks like a login. The names a signed address carries (`isCredentialName`)
 * and the ones a request body is likely to: a password, a secret, an authorization.
 */
function looksLikeLogin(name: string): boolean {
  if (isCredentialName(name)) return true;
  if (/password|passwd|passphrase|passcode|secret|credential|bearer/i.test(name)) return true;
  // Compounds written as one lower-case word, which the word split below cannot see.
  if (/(access|private|api)[_-]?key|(id|refresh|access|auth)[_-]?token/i.test(name)) return true;
  // A name that simply ends in key or token (sessiontoken, clientkey), except words such as monkey.
  if (/(?:key|token)$/i.test(name) && !/(?:mon|don|tur|hoc|joc|whis)key$/i.test(name)) return true;
  // By whole words, so "api-key", "x-api-key" and "authToken" are caught and "keywords" is not.
  const words = name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z]+/);
  return words.some((word) => LOGIN_WORDS.has(word));
}

/** Whether an address has a query or fragment parameter whose name looks like a login. */
function addressHasLoginName(href: string): boolean {
  try {
    const url = new URL(href);
    // A fragment is written into the script as well, and can carry parameters the same way.
    const fragment = new URLSearchParams(url.hash.slice(1));
    return [...url.searchParams.keys(), ...fragment.keys()].some(looksLikeLogin);
  } catch {
    return true;
  }
}

/** The first member name, at any depth, that looks like a password, token or key. */
function credentialKey(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = credentialKey(entry);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if (looksLikeLogin(key)) return key;
      const found = credentialKey(entry);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * The Python that makes the search with the standard library alone: it posts the body, lists the
 * items, and, for the asset keys named in `ASSETS`, downloads them on a pool of threads.
 */
function pythonLines(
  searchUrl: string,
  body: Record<string, unknown>,
  signed: boolean,
  workers: number,
): string[] {
  const count = clampParallelDownloads(workers);
  return [
    "import json",
    "import os",
    "import re",
    "import shutil",
    "import tempfile",
    "import urllib.error",
    "import urllib.request",
    "from concurrent.futures import ThreadPoolExecutor",
    signed
      ? "from urllib.parse import quote, urljoin, urlparse"
      : "from urllib.parse import urljoin, urlparse",
    "",
    `SEARCH_URL = ${JSON.stringify(searchUrl)}`,
    // Through JSON, as the panel posts it: a number JSON cannot hold (Infinity) is null there.
    `BODY = ${pythonLiteral(JSON.parse(JSON.stringify(body)))}`,
    "",
    '# Asset keys to download, such as ["visual", "B04"]. Left empty, the items are only listed.',
    "ASSETS = []",
    `WORKERS = ${count}  # downloads at once; each one waits on the network, so threads are enough`,
    'OUTPUT_DIR = "stac-downloads"',
    "",
    "",
    "class WebRedirects(urllib.request.HTTPRedirectHandler):",
    "    # Follow a redirect only to an http or https address.",
    "    keep_method = False",
    "",
    "    def redirect_request(self, req, fp, code, msg, headers, newurl):",
    '        if not newurl.lower().startswith(("http://", "https://")):',
    '            raise urllib.error.HTTPError(newurl, code, "redirect to a non-http address", headers, fp)',
    "        if self.keep_method and code in (307, 308):",
    "            return urllib.request.Request(",
    "                newurl, data=req.data, headers=dict(req.headers), method=req.get_method()",
    "            )",
    "        # Python 3.9 and 3.10 refuse a 308 here; it is a 307 for a GET.",
    "        return super().redirect_request(req, fp, 307 if code == 308 else code, msg, headers, newurl)",
    "",
    "    # Python 3.9 and 3.10 hand only 301, 302, 303 and 307 to a redirect handler; 308 needs this.",
    "    http_error_308 = urllib.request.HTTPRedirectHandler.http_error_302",
    "",
    "",
    "class KeepPost(WebRedirects):",
    "    # Follow a 307 or 308 redirect as a POST, as a browser's fetch does; urllib refuses to.",
    "    keep_method = True",
    "",
    "",
    "opener = urllib.request.build_opener(KeepPost)",
    "fetcher = urllib.request.build_opener(WebRedirects)",
    "",
    "",
    "def post(url, body):",
    "    request = urllib.request.Request(",
    "        url,",
    '        data=json.dumps(body).encode("utf-8"),',
    "        headers={",
    '            "Content-Type": "application/json",',
    '            "Accept": "application/geo+json, application/json",',
    "        },",
    '        method="POST",',
    "    )",
    "    with opener.open(request, timeout=60) as response:",
    "        # The address that answered, after any redirect: relative links are read against it.",
    "        return json.load(response), response.geturl()",
    "",
    ...(signed
      ? [
          "",
          "def sign(href):",
          "    # Planetary Computer assets need a short-lived token to be read.",
          '    url = "https://planetarycomputer.microsoft.com/api/sas/v1/sign?href=" + quote(href, safe="")',
          "    with fetcher.open(url, timeout=60) as response:",
          '        return json.load(response)["href"]',
          "",
        ]
      : []),
    "",
    "def safe(text):",
    "    # Names come from the catalog: keep them to one plain path part inside OUTPUT_DIR.",
    '    name = re.sub(r"[^A-Za-z0-9._-]", "_", str(text or "")).strip(".") or "_"',
    "    # Windows reserves device names, with or without an extension.",
    '    if re.match(r"(?i)(con|prn|aux|nul|com[1-9]|lpt[1-9])(\\..*)?$", name):',
    '        name = "_" + name',
    "    return name",
    "",
    "",
    "ROOT = os.path.realpath(OUTPUT_DIR)",
    "taken = set()",
    "",
    "",
    "def account_of(source):",
    "    # The storage account a catalog names, in the table or the xarray form.",
    "    source = source or {}",
    '    opened = source.get("xarray:open_kwargs") or {}',
    '    named = (source.get("table:storage_options") or {}).get("account_name")',
    '    return named or (opened.get("storage_options") or {}).get("account_name")',
    "",
    "",
    "def reachable(item, asset):",
    "    # The address GeoLibre would use: relative to the item, and s3:// and Azure as https.",
    '    own = [link.get("href") for link in item.get("links") or [] if link.get("rel") == "self"]',
    "    base = urljoin(ANSWERED_AT, own[0]) if own and own[0] else ANSWERED_AT",
    '    href = urljoin(base, str(asset.get("href", "")))',
    "    parts = urlparse(href)",
    '    tail = parts.path + (f"?{parts.query}" if parts.query else "")',
    '    if parts.scheme == "s3" and parts.netloc:',
    '        return f"https://{parts.netloc}.s3.amazonaws.com{tail}"',
    '    if parts.scheme in ("abfs", "abfss", "az"):',
    '        suffix = ".dfs.core.windows.net"',
    '        if "@" in parts.netloc:',
    '            container, _, host = parts.netloc.partition("@")',
    "            account = host[: -len(suffix)] if host.endswith(suffix) else None",
    "        else:",
    "            container = parts.netloc",
    '            account = account_of(asset) or account_of(item.get("properties"))',
    "        if container and account:",
    '            return f"https://{account}.blob.core.windows.net/{container}{tail}"',
    "    return href",
    "",
    "",
    "def plan(item, key, href):",
    "    # One folder per collection, item and asset key; a name that repeats gets a number.",
    "    # urlparse raises ValueError for an address it cannot read; the caller skips that asset.",
    "    name = safe(os.path.basename(urlparse(href).path) or key)",
    '    folder = os.path.join(OUTPUT_DIR, safe(item.get("collection")), safe(item.get("id")), safe(key))',
    "    path = os.path.join(folder, name)",
    "    number = 1",
    "    # Compared without case, as a case-insensitive disk would.",
    "    while path.casefold() in taken:",
    "        number += 1",
    '        path = os.path.join(folder, f"{number}-{name}")',
    "    taken.add(path.casefold())",
    "    return path",
    "",
    "",
    "def inside(target):",
    "    return os.path.commonpath([ROOT, os.path.realpath(target)]) == ROOT",
    "",
    "",
    "def download(job):",
    "    item_id, key, href, path = job",
    "    part = None  # the temporary file this job made, if it has",
    "    try:",
    "        folder = os.path.dirname(path)",
    "        # Never write through a link that leads out of the output folder: check before",
    "        # making any folder, and again once it is there.",
    "        if not inside(path):",
    '            raise ValueError("outside the output folder")',
    "        os.makedirs(folder, exist_ok=True)",
    "        if not inside(folder):",
    '            raise ValueError("outside the output folder")',
    ...(signed
      ? [
          "        # Only Azure blob addresses are signed, as the panel does; any other host is left alone.",
          '        host = urlparse(href).hostname or ""',
          '        if href.startswith("https://") and host.endswith(".blob.core.windows.net"):',
          "            href = sign(href)",
          '            if not href.startswith(("http://", "https://")):',
          '                raise ValueError("the signing service returned a non-http address")',
        ]
      : []),
    "        with fetcher.open(href, timeout=60) as response:",
    '            expected = response.headers.get("Content-Length")',
    "            # A new temporary file of its own, written whole, then renamed over the",
    "            # destination (a re-run replaces its own earlier download).",
    '            handle, part = tempfile.mkstemp(dir=folder, suffix=".part")',
    "            os.chmod(part, 0o644)  # mkstemp makes it owner-only",
    '            with os.fdopen(handle, "wb") as out:',
    "                shutil.copyfileobj(response, out)",
    "        size = os.path.getsize(part)",
    "        if expected is not None and size != int(expected):",
    '            raise IOError(f"got {size} of {expected} bytes")',
    "        os.replace(part, path)",
    "        part = None",
    '        return f"saved {path}"',
    "    except Exception as error:  # one failed file should not stop the others",
    "        if part:  # only the temporary file this job made",
    "            try:",
    "                os.remove(part)",
    "            except OSError:",
    "                pass",
    '        return f"failed {item_id} {key}: {error}"',
    "",
    "",
    '# The first page of results, as GeoLibre shows it. For more, follow the response\'s "next" link.',
    "reply, ANSWERED_AT = post(SEARCH_URL, BODY)",
    'items = [item for item in reply.get("features") or [] if isinstance(item, dict)]',
    'print(f"{len(items)} items")',
    "for item in items:",
    '    properties = item.get("properties")',
    '    print(item.get("id"), properties.get("datetime") if isinstance(properties, dict) else None)',
    "",
    "jobs = []",
    "for item in items:",
    "    for key in ASSETS:",
    "        try:",
    '            asset = (item.get("assets") or {}).get(key)',
    '            if not asset or not asset.get("href"):',
    "                continue",
    "            href = reachable(item, asset)",
    '            if not href.startswith("http"):',
    "                print(f\"skipped {item.get('id')} {key}: not an http address\")",
    "                continue",
    '            jobs.append((item.get("id"), key, href, plan(item, key, href)))',
    "        except Exception as error:  # an item that is not shaped as expected is skipped",
    "            print(f\"skipped {item.get('id')} {key}: {error}\")",
    "if jobs:",
    "    with ThreadPoolExecutor(max_workers=WORKERS) as pool:",
    "        for message in pool.map(download, jobs):",
    "            print(message)",
  ];
}

/** A notebook (nbformat 4.5): a note on where it came from, and the search in one cell. */
function notebook(
  searchUrl: string,
  body: Record<string, unknown>,
  signed: boolean,
  workers: number,
): string {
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
        "Exported from GeoLibre: the search its STAC panel described. It uses the Python standard library only.",
        "It reads the first page of results; set `ASSETS` in the next cell to download assets in parallel.",
      ]),
    },
    {
      id: "geolibre-stac-search",
      cell_type: "code",
      metadata: {},
      execution_count: null,
      outputs: [],
      source: source(pythonLines(searchUrl, body, signed, workers)),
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
    '# Install the client first:  install.packages("httr2")   (needs R 4.1 for the native pipe; raw strings need 4.0)',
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
  // The body is read by `<<'DELIMITER'`, which ends at a line holding only the delimiter. A fixed
  // one is safe: the body is an object printed with two-space indents and JSON escapes every
  // newline inside a string, so no line of it can be the delimiter, whatever is in it.
  const delimiter = "GEOLIBRE_STAC_BODY";
  return [
    "#!/usr/bin/env bash",
    "# STAC search exported from GeoLibre: the request its STAC panel sends to the catalog.",
    "# `--globoff` keeps [ ] and { } in an address from being read as a range or a list.",
    "# `--location` follows a redirect, as the panel does; the body is kept in a file so a redirect",
    "# can send it again.",
    "set -euo pipefail",
    "",
    'body_file="$(mktemp)"',
    `trap 'rm -f "$body_file"' EXIT`,
    `cat > "$body_file" <<'${delimiter}'`,
    json,
    delimiter,
    "",
    "curl --globoff --silent --show-error --fail --location --proto-redir =http,https \\",
    `  ${shellWord(searchUrl)} \\`,
    "  -H 'Content-Type: application/json' \\",
    "  -H 'Accept: application/geo+json, application/json' \\",
    '  --data-binary @"$body_file"',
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
 *   what it does, or a script too large.
 */
export function buildStacScript(
  connection: Pick<StacConnection, "url" | "isApi" | "searchUrl">,
  options: StacSearchOptions,
  kind: StacScriptKind,
  known: { request?: Record<string, unknown>; viaGet?: boolean; workers?: number } = {},
): StacScript {
  const { searchUrl } = connection;
  if (!connection.isApi || !searchUrl) {
    throw new LocalizedError(
      "stacScript.errors.noSearch",
      "This catalog has no search to ask, so its search cannot be written as a script.",
    );
  }
  // A script reads whatever address it is given: file: or ftp: are not a search to repeat.
  if (!/^https?:\/\//i.test(searchUrl)) {
    throw new LocalizedError(
      "stacScript.errors.notHttp",
      "The catalog's search address is not an http or https address, so it is not written as a script.",
    );
  }
  if (
    hasCredential(connection.url) ||
    hasCredential(searchUrl) ||
    addressHasLoginName(connection.url) ||
    addressHasLoginName(searchUrl)
  ) {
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
  const secret = credentialKey(body);
  if (secret !== undefined) {
    throw new LocalizedError(
      "stacScript.errors.credentialField",
      'The search has "{{field}}", which looks like a password, token or key. A script would share it, so none is written.',
      { field: secret },
    );
  }
  const signed = isPlanetaryComputer(connection.url, searchUrl);
  const workers = known.workers ?? 4;
  let text: string;
  let fileName: string;
  let extension: string;
  let mimeType: string;
  if (kind === "python") {
    text = [
      "# STAC search exported from GeoLibre.",
      "# Standard library only: nothing to install.",
      ...pythonLines(searchUrl, body, signed, workers),
      "",
    ].join("\n");
    [fileName, extension, mimeType] = ["stac-search.py", "py", "text/x-python"];
  } else if (kind === "notebook") {
    text = notebook(searchUrl, body, signed, workers);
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
