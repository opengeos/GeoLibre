//! Linux fontconfig cache isolation and desktop `.woff`/`.woff2` / missing-family
//! guards for WebKitGTK (GeoLibre#3911).
//!
//! WebKitGTK 2.52+ enumerates installed fonts via Skia's
//! `SkFontMgr_fontconfig::GetFamilyNames()`, which exits its `FC_FAMILY` loop
//! only on `FcResultNoId` and continues on `FcResultNoMatch`. Two common Linux
//! states trigger an infinite 100% CPU spin (or crash) in `WebKitWebProcess`
//! before the first frame paints, leaving a blank white window:
//!
//! 1. `~/.cache/fontconfig` containing `.cache-12` files or backward-compat
//!    symlinks (`*.cache-9 -> *.cache-12`) written by newer bundled fontconfig
//!    runtimes (Chrome/Brave/Chromium 154+, Electron) on distros shipping older
//!    system fontconfig (such as Ubuntu 24.04 / Zorin OS 18.2 with 2.15).
//! 2. Desktop-installed `.woff`/`.woff2` files (such as `fonts-opendyslexic`
//!    under `/usr/share/fonts/woff`) or malformed font files whose fontconfig
//!    pattern lacks `FC_FAMILY`.

#[cfg(target_os = "linux")]
use sha2::{Digest, Sha256};
#[cfg(target_os = "linux")]
use std::collections::{HashMap, HashSet};
#[cfg(target_os = "linux")]
use std::ffi::OsStr;
#[cfg(target_os = "linux")]
use std::fs;
#[cfg(target_os = "linux")]
use std::io::ErrorKind;
#[cfg(target_os = "linux")]
use std::path::{Path, PathBuf};
#[cfg(target_os = "linux")]
use std::sync::OnceLock;

#[cfg(target_os = "linux")]
extern "C" {
    fn dlopen(filename: *const std::ffi::c_char, flags: std::ffi::c_int) -> *mut std::ffi::c_void;
    fn dlsym(
        handle: *mut std::ffi::c_void,
        symbol: *const std::ffi::c_char,
    ) -> *mut std::ffi::c_void;
    fn dlclose(handle: *mut std::ffi::c_void) -> std::ffi::c_int;
}

/// Path to the GeoLibre-managed `FONTCONFIG_FILE` set by
/// `configure_linux_fontconfig`, if active. Child process helpers check this
/// so spawned Python/sidecar processes do not write into GeoLibre's private
/// WebKitGTK fontconfig cache while an explicit user `FONTCONFIG_FILE` is
/// still forwarded.
#[cfg(target_os = "linux")]
static MANAGED_FONTCONFIG_FILE: OnceLock<PathBuf> = OnceLock::new();

#[cfg(all(target_os = "linux", not(feature = "mas")))]
pub(crate) fn managed_fontconfig_file() -> Option<&'static Path> {
    MANAGED_FONTCONFIG_FILE.get().map(PathBuf::as_path)
}

/// Query the runtime `libfontconfig.so.1` version (`MAJOR * 10000 + MINOR * 100
/// + REVISION`, for example `21500` for 2.15.0) via `dlopen`/`dlsym`.
///
/// Using `dlopen("libfontconfig.so.1")` avoids requiring the unversioned
/// `libfontconfig.so` `-dev` symlink at link time, and `FcGetVersion` is a pure
/// constant query that does not initialize fontconfig or read any config/cache
/// files.
#[cfg(target_os = "linux")]
fn fontconfig_version() -> Option<i32> {
    const RTLD_LAZY: std::ffi::c_int = 1;
    const RTLD_LOCAL: std::ffi::c_int = 0;

    unsafe {
        let handle = dlopen(c"libfontconfig.so.1".as_ptr(), RTLD_LAZY | RTLD_LOCAL);
        if handle.is_null() {
            return None;
        }
        let sym = dlsym(handle, c"FcGetVersion".as_ptr());
        let version = if sym.is_null() {
            None
        } else {
            let func: extern "C" fn() -> std::ffi::c_int = std::mem::transmute(sym);
            Some(func())
        };
        dlclose(handle);
        version
    }
}

/// Resolve GeoLibre's isolated fontconfig root directory following the XDG
/// Base Directory specification (`$XDG_CACHE_HOME/geolibre/fontconfig` when
/// `XDG_CACHE_HOME` is an absolute path, else `$HOME/.cache/geolibre/fontconfig`).
#[cfg(target_os = "linux")]
fn linux_fontconfig_root(xdg_cache_home: Option<&OsStr>, home: Option<&OsStr>) -> Option<PathBuf> {
    if let Some(xdg) = xdg_cache_home {
        let path = Path::new(xdg);
        if path.is_absolute() {
            return Some(path.join("geolibre").join("fontconfig"));
        }
    }
    let home = home.filter(|value| !value.is_empty())?;
    Some(
        PathBuf::from(home)
            .join(".cache")
            .join("geolibre")
            .join("fontconfig"),
    )
}

/// Resolve the user's XDG config directory (`$XDG_CONFIG_HOME` when absolute,
/// else `$HOME/.config`), matching fontconfig's `prefix="xdg"` resolution for
/// `<include>` elements.
#[cfg(target_os = "linux")]
fn linux_xdg_config_home(xdg_config_home: Option<&OsStr>, home: Option<&OsStr>) -> Option<PathBuf> {
    if let Some(xdg) = xdg_config_home {
        let path = Path::new(xdg);
        if path.is_absolute() {
            return Some(path.to_path_buf());
        }
    }
    let home = home.filter(|value| !value.is_empty())?;
    Some(PathBuf::from(home).join(".config"))
}

/// Build the ordered fontconfig search directory list from `FONTCONFIG_PATH`
/// (colon-separated on Unix) followed by the default `/etc/fonts`. Relative
/// entries are resolved against `cwd` so emitted `<include>` paths are always
/// absolute and fontconfig does not re-apply the relative prefix.
#[cfg(target_os = "linux")]
fn fontconfig_search_dirs(fontconfig_path: Option<&OsStr>, cwd: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(raw_path) = fontconfig_path {
        for raw_dir in std::env::split_paths(raw_path) {
            if raw_dir.as_os_str().is_empty() {
                continue;
            }
            let dir = if raw_dir.is_relative() {
                match cwd {
                    Some(base) => base.join(&raw_dir),
                    None => raw_dir,
                }
            } else {
                raw_dir
            };
            if !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
    }
    let default_dir = PathBuf::from("/etc/fonts");
    if !dirs.contains(&default_dir) {
        dirs.push(default_dir);
    }
    dirs
}

/// Locate the system `fonts.conf` by searching `search_dirs` in order and
/// returning `(resolved_parent_dir, xml)` for the first readable `fonts.conf`.
/// Resolving symlinks on the matched `fonts.conf` matches fontconfig's
/// `fcxml.c` behavior for `prefix="relative"` paths.
#[cfg(target_os = "linux")]
fn resolve_system_fonts_conf(search_dirs: &[PathBuf]) -> Option<(PathBuf, String)> {
    for dir in search_dirs {
        let candidate = dir.join("fonts.conf");
        if let Ok(xml) = fs::read_to_string(&candidate) {
            let resolved = fs::canonicalize(&candidate).unwrap_or(candidate);
            let parent = resolved
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| dir.clone());
            return Some((parent, xml));
        }
    }
    None
}

/// Extract the numeric version suffix from a fontconfig cache filename such as
/// `32038581997cda07b3f6c9cfae0b7656-le64.cache-12` -> `Some(12)`.
#[cfg(target_os = "linux")]
fn parse_cache_version_suffix(name: &str) -> Option<u32> {
    let (_, suffix) = name.rsplit_once(".cache-")?;
    if suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    suffix.parse().ok()
}

/// Highest fontconfig binary cache format version the linked `libfontconfig`
/// writes itself. Fontconfig < 2.17 uses format 9 and never creates cache
/// symlinks; 2.17 uses formats <= 11; 2.18+ uses format 12 and legitimately
/// creates backward-compatibility symlinks (`cache-9`..`cache-11` -> `cache-12`).
///
/// Poison-filename detection therefore targets older system `libfontconfig`
/// (< 2.18), where `.cache-12` files or cross-version symlinks are always
/// foreign. On 2.18+, upgrades to future versions are still reset via the
/// `fc-version` stamp in `sanitize_private_fontconfig_cache`.
#[cfg(target_os = "linux")]
fn max_expected_cache_version(fc_version: i32) -> Option<u32> {
    if fc_version < 21700 {
        Some(9)
    } else if fc_version < 21800 {
        Some(11)
    } else {
        None
    }
}

/// Check whether GeoLibre's private fontconfig cache directory contains files
/// or cross-version symlinks from a newer bundled fontconfig (for example if a
/// Chromium-based browser launched from the app inherited `FONTCONFIG_FILE` and
/// wrote `.cache-12` files or `.cache-9 -> .cache-12` symlinks).
#[cfg(target_os = "linux")]
fn private_cache_is_poisoned(cache_dir: &Path, fc_version: i32) -> bool {
    let Some(max_ver) = max_expected_cache_version(fc_version) else {
        return false;
    };
    let Ok(entries) = fs::read_dir(cache_dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        let Some(ver) = parse_cache_version_suffix(name) else {
            continue;
        };
        if ver > max_ver {
            return true;
        }
        let path = entry.path();
        if fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_symlink()) {
            if fc_version < 21700 {
                return true;
            }
            if let Ok(target) = fs::read_link(&path) {
                let target_is_newer = target
                    .file_name()
                    .and_then(OsStr::to_str)
                    .and_then(parse_cache_version_suffix)
                    .is_some_and(|target_ver| target_ver > max_ver);
                if target_is_newer {
                    return true;
                }
            }
        }
    }
    false
}

#[cfg(target_os = "linux")]
fn xml_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Basic XML entity unescaping for filesystem paths extracted from `<include>`
/// elements.
#[cfg(target_os = "linux")]
fn xml_unescape_basic(value: &str) -> String {
    value
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

/// Locate the closing `>` of an XML opening tag starting at `start` (which must
/// point at `<`), respecting quoted attribute values.
#[cfg(target_os = "linux")]
fn find_xml_tag_end(xml: &str, start: usize) -> Option<usize> {
    let bytes = xml.as_bytes();
    let mut quote: Option<u8> = None;
    let mut i = start + 1;
    while i < bytes.len() {
        let b = bytes[i];
        match quote {
            Some(q) if b == q => quote = None,
            Some(_) => {}
            None if b == b'"' || b == b'\'' => quote = Some(b),
            None if b == b'>' => return Some(i),
            None => {}
        }
        i += 1;
    }
    None
}

/// Find the closing tag `</{tag_name}>` starting from `from`, allowing optional
/// ASCII whitespace before `>`. Returns `(start_of_close_tag, end_after_gt)`.
#[cfg(target_os = "linux")]
fn find_xml_close_tag(xml: &str, from: usize, tag_name: &str) -> Option<(usize, usize)> {
    let mut pos = from;
    while let Some(rel) = xml[pos..].find("</") {
        let tag_start = pos + rel;
        let name_start = tag_start + 2;
        if xml[name_start..].starts_with(tag_name) {
            let after_name = name_start + tag_name.len();
            let rest = &xml[after_name..];
            let ws_len = rest.len()
                - rest
                    .trim_start_matches(|c: char| c.is_ascii_whitespace())
                    .len();
            let gt_pos = after_name + ws_len;
            if xml.as_bytes().get(gt_pos) == Some(&b'>') {
                return Some((tag_start, gt_pos + 1));
            }
        }
        pos = name_start;
    }
    None
}

/// Check if `xml[pos..]` starts with an opening tag `<{tag_name}` terminated by
/// ASCII whitespace, `>`, or `/`.
#[cfg(target_os = "linux")]
fn starts_with_xml_open_tag(xml: &str, pos: usize, tag_name: &str) -> bool {
    let Some(rest) = xml[pos..].strip_prefix('<') else {
        return false;
    };
    let Some(after) = rest.strip_prefix(tag_name) else {
        return false;
    };
    matches!(
        after.as_bytes().first(),
        Some(b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n')
    )
}

/// Check if `xml[pos..]` starts with a closing tag `</{tag_name}>` (with
/// optional ASCII whitespace before `>`), returning the index after `>`.
#[cfg(target_os = "linux")]
fn match_xml_close_tag_at(xml: &str, pos: usize, tag_name: &str) -> Option<usize> {
    let rest = xml[pos..].strip_prefix("</")?.strip_prefix(tag_name)?;
    let trimmed = rest.trim_start_matches(|c: char| c.is_ascii_whitespace());
    if trimmed.starts_with('>') {
        let consumed = 2 + tag_name.len() + (rest.len() - trimmed.len()) + 1;
        Some(pos + consumed)
    } else {
        None
    }
}

/// Parse an XML attribute list (`attrs`, everything between tag name and `>` or
/// `/>`) to find the value of `target_name`.
#[cfg(target_os = "linux")]
fn xml_attr_value<'a>(attrs: &'a str, target_name: &str) -> Option<&'a str> {
    let bytes = attrs.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let name_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
        {
            i += 1;
        }
        let name = &attrs[name_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            if i == name_start {
                i += attrs[i..].chars().next().map_or(1, char::len_utf8);
            }
            continue;
        }
        i += 1; // '='
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || (bytes[i] != b'"' && bytes[i] != b'\'') {
            continue;
        }
        let quote = bytes[i];
        i += 1;
        let val_start = i;
        while i < bytes.len() && bytes[i] != quote {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let value = &attrs[val_start..i];
        i += 1;
        if name == target_name {
            return Some(value);
        }
    }
    None
}

/// Return `attrs` with the named attribute removed (preserving any other
/// attributes and surrounding spacing).
#[cfg(target_os = "linux")]
fn strip_xml_attr(attrs: &str, target_name: &str) -> String {
    let bytes = attrs.as_bytes();
    let mut out = String::with_capacity(attrs.len());
    let mut i = 0;
    while i < bytes.len() {
        let ws_start = i;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let name_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
        {
            i += 1;
        }
        let name = &attrs[name_start..i];
        let mut j = i;
        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
            j += 1;
        }
        if j < bytes.len() && bytes[j] == b'=' {
            j += 1;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && (bytes[j] == b'"' || bytes[j] == b'\'') {
                let quote = bytes[j];
                j += 1;
                while j < bytes.len() && bytes[j] != quote {
                    j += 1;
                }
                if j < bytes.len() {
                    j += 1;
                    if name == target_name {
                        i = j;
                        continue;
                    }
                    out.push_str(&attrs[ws_start..j]);
                    i = j;
                    continue;
                }
            }
        }
        if i == ws_start {
            let ch = attrs[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        } else {
            out.push_str(&attrs[ws_start..i]);
        }
    }
    out
}

/// Anchor a relative XML path body to `base_dir`, escaping `base_dir` while
/// keeping any XML entities already present in `body` intact.
#[cfg(target_os = "linux")]
fn anchor_relative_xml_path(base_dir: &str, body: &str) -> String {
    let trimmed = body.trim();
    let relative = trimmed.strip_prefix("./").unwrap_or(trimmed);
    let mut anchored = xml_escape(base_dir);
    if !anchored.ends_with('/') {
        anchored.push('/');
    }
    anchored.push_str(relative);
    anchored
}

/// Resolve a prefix-less (or `prefix="default"`) relative `<include>` path
/// using fontconfig's ordered `FONTCONFIG_PATH` search list, falling back to
/// `base_dir` if no candidate exists yet on disk.
#[cfg(target_os = "linux")]
fn resolve_search_path_dir<'a>(
    relative: &str,
    base_dir: &'a Path,
    search_dirs: &'a [PathBuf],
) -> &'a Path {
    let unescaped = xml_unescape_basic(relative);
    for dir in search_dirs {
        if dir.join(&unescaped).exists() {
            return dir.as_path();
        }
    }
    base_dir
}

/// Resolve an `<include>` target path on disk so we can inspect whether the
/// included file or directory declares any shared `<cachedir>` / `<cache>`
/// elements. Prefix-less / `prefix="default"` relative paths follow fontconfig's
/// `FONTCONFIG_PATH` search list; `prefix="relative"` resolves against the
/// including file's directory (`base_dir`).
#[cfg(target_os = "linux")]
fn resolve_include_target_path(
    prefix: Option<&str>,
    raw_body: &str,
    base_dir: &Path,
    search_dirs: &[PathBuf],
    xdg_config_home: Option<&Path>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    let unescaped = xml_unescape_basic(raw_body.trim());
    if unescaped.is_empty() {
        return None;
    }
    match prefix {
        Some("xdg") => Some(xdg_config_home?.join(&unescaped)),
        Some("relative") => {
            if unescaped.starts_with('/') {
                Some(PathBuf::from(unescaped))
            } else {
                Some(base_dir.join(unescaped))
            }
        }
        None | Some("default") => {
            if unescaped == "~" {
                Some(home?.to_path_buf())
            } else if let Some(rest) = unescaped.strip_prefix("~/") {
                Some(home?.join(rest))
            } else if unescaped.starts_with('/') {
                Some(PathBuf::from(unescaped))
            } else {
                let matched_dir = resolve_search_path_dir(raw_body.trim(), base_dir, search_dirs);
                Some(matched_dir.join(unescaped))
            }
        }
        _ => None,
    }
}

#[cfg(target_os = "linux")]
const MAX_INCLUDE_DEPTH: usize = 8;

#[cfg(target_os = "linux")]
#[derive(Clone, Debug)]
enum IncludeOutcome {
    Clean,
    SanitizedFile(PathBuf),
    ExpandedDir(Vec<PathBuf>),
}

#[cfg(target_os = "linux")]
struct IncludeSanitizeCtx {
    includes_dir: PathBuf,
    search_dirs: Vec<PathBuf>,
    xdg_config_home: Option<PathBuf>,
    home: Option<PathBuf>,
    visited: HashSet<PathBuf>,
    outcomes: HashMap<PathBuf, IncludeOutcome>,
    written_mirrors: HashSet<PathBuf>,
    depth: usize,
}

#[cfg(target_os = "linux")]
impl IncludeSanitizeCtx {
    fn new(
        includes_dir: PathBuf,
        search_dirs: Vec<PathBuf>,
        xdg_config_home: Option<PathBuf>,
        home: Option<PathBuf>,
    ) -> Self {
        Self {
            includes_dir,
            search_dirs,
            xdg_config_home,
            home,
            visited: HashSet::new(),
            outcomes: HashMap::new(),
            written_mirrors: HashSet::new(),
            depth: 0,
        }
    }

    fn mirror_path_for(&self, source: &Path) -> PathBuf {
        let mut hasher = Sha256::new();
        hasher.update(source.as_os_str().as_encoded_bytes());
        let digest = hasher.finalize();
        let mut hex = String::with_capacity(16);
        for byte in &digest[..8] {
            use std::fmt::Write;
            let _ = write!(&mut hex, "{byte:02x}");
        }
        let stem = source
            .file_name()
            .and_then(OsStr::to_str)
            .unwrap_or("include.conf")
            .replace('/', "_");
        self.includes_dir.join(format!("{hex}-{stem}"))
    }

    fn sanitize_target(&mut self, target: &Path) -> Result<IncludeOutcome, String> {
        let key = fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
        if let Some(cached) = self.outcomes.get(&key) {
            return Ok(cached.clone());
        }
        if !self.visited.insert(key.clone()) {
            // Cyclic include: already being sanitized in an ancestor frame.
            return Ok(IncludeOutcome::Clean);
        }
        if self.depth >= MAX_INCLUDE_DEPTH {
            self.visited.remove(&key);
            return Err(format!(
                "fontconfig include depth exceeded {MAX_INCLUDE_DEPTH} at {}",
                target.display()
            ));
        }
        self.depth += 1;
        let result = self.sanitize_target_inner(target);
        self.depth -= 1;
        self.visited.remove(&key);
        if let Ok(ref outcome) = result {
            self.outcomes.insert(key, outcome.clone());
        }
        result
    }

    fn sanitize_target_inner(&mut self, target: &Path) -> Result<IncludeOutcome, String> {
        let meta = match fs::metadata(target) {
            Ok(meta) => meta,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(IncludeOutcome::Clean),
            Err(err) => {
                return Err(format!(
                    "failed to inspect included fontconfig path {}: {err}",
                    target.display()
                ));
            }
        };
        if meta.is_dir() {
            let entries = fs::read_dir(target).map_err(|err| {
                format!(
                    "failed to read included fontconfig directory {}: {err}",
                    target.display()
                )
            })?;
            // Fontconfig's FcConfigParseAndLoadDir loads directory entries
            // whose filename starts with an ASCII digit and ends with `.conf`
            // in sorted order.
            let mut conf_files: Vec<(String, PathBuf)> = Vec::new();
            for entry in entries.flatten() {
                let name = match entry.file_name().into_string() {
                    Ok(name) => name,
                    Err(_) => {
                        return Err(format!(
                            "non-UTF-8 entry in included fontconfig directory {}",
                            target.display()
                        ));
                    }
                };
                if name.as_bytes().first().is_some_and(u8::is_ascii_digit)
                    && name.ends_with(".conf")
                {
                    conf_files.push((name, entry.path()));
                }
            }
            conf_files.sort_by(|a, b| a.0.cmp(&b.0));

            let mut any_dirty = false;
            let mut resolved_paths = Vec::with_capacity(conf_files.len());
            for (_, path) in conf_files {
                match self.sanitize_target(&path)? {
                    IncludeOutcome::Clean => resolved_paths.push(path),
                    IncludeOutcome::SanitizedFile(mirror) => {
                        any_dirty = true;
                        resolved_paths.push(mirror);
                    }
                    IncludeOutcome::ExpandedDir(expanded) => {
                        any_dirty = true;
                        resolved_paths.extend(expanded);
                    }
                }
            }
            if any_dirty {
                Ok(IncludeOutcome::ExpandedDir(resolved_paths))
            } else {
                Ok(IncludeOutcome::Clean)
            }
        } else if meta.is_file() {
            let bytes = fs::read(target).map_err(|err| {
                format!(
                    "failed to read included fontconfig file {}: {err}",
                    target.display()
                )
            })?;
            // Fast path on raw bytes: skip UTF-8 decoding and XML scanning when
            // the file cannot declare a cache location or include another file
            // (this also lets clean legacy non-UTF-8 conf.d files pass through).
            let has_relevant_tag = bytes.windows(b"<cachedir".len()).any(|w| w == b"<cachedir")
                || bytes.windows(b"<cache".len()).any(|w| w == b"<cache")
                || bytes.windows(b"<include".len()).any(|w| w == b"<include");
            if !has_relevant_tag {
                return Ok(IncludeOutcome::Clean);
            }
            let xml = String::from_utf8(bytes).map_err(|err| {
                format!(
                    "included fontconfig file {} with cache/include directives is not UTF-8: {err}",
                    target.display()
                )
            })?;
            // Resolve symlinks on the source file before taking its parent,
            // matching fontconfig's `fcxml.c` behavior for `prefix="relative"`.
            let resolved_target = fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
            let parent = resolved_target
                .parent()
                .unwrap_or_else(|| Path::new("/etc/fonts"));
            let search_dirs = self.search_dirs.clone();
            let rewritten = rewrite_fontconfig_xml(&xml, parent, &search_dirs, Some(self))?;
            if !rewritten.stripped_cache && !rewritten.sanitized_include {
                return Ok(IncludeOutcome::Clean);
            }
            fs::create_dir_all(&self.includes_dir).map_err(|err| {
                format!("failed to create {}: {err}", self.includes_dir.display())
            })?;
            let mirror = self.mirror_path_for(target);
            write_if_changed_atomic(&mirror, &rewritten.xml).map_err(|err| {
                format!(
                    "failed to write sanitized include mirror {}: {err}",
                    mirror.display()
                )
            })?;
            self.written_mirrors.insert(mirror.clone());
            Ok(IncludeOutcome::SanitizedFile(mirror))
        } else {
            Ok(IncludeOutcome::Clean)
        }
    }

    fn cleanup_stale_mirrors(&self) {
        let Ok(entries) = fs::read_dir(&self.includes_dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !self.written_mirrors.contains(&path) {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

#[cfg(target_os = "linux")]
struct RewrittenFontconfig {
    xml: String,
    last_close_pos: Option<usize>,
    stripped_cache: bool,
    sanitized_include: bool,
}

#[cfg(target_os = "linux")]
fn rewrite_fontconfig_xml(
    system_xml: &str,
    base_dir: &Path,
    search_dirs: &[PathBuf],
    mut include_ctx: Option<&mut IncludeSanitizeCtx>,
) -> Result<RewrittenFontconfig, String> {
    let base_dir_str = base_dir
        .to_str()
        .ok_or_else(|| "fontconfig base directory path is not valid UTF-8".to_string())?;
    // Strip an optional UTF-8 BOM so scanning always starts on clean XML text.
    let system_xml = system_xml.strip_prefix('\u{FEFF}').unwrap_or(system_xml);

    let mut out = String::with_capacity(system_xml.len() + 512);
    let mut pos = 0;
    let mut last_close_pos: Option<usize> = None;
    let mut stripped_cache = false;
    let mut sanitized_include = false;

    while pos < system_xml.len() {
        if system_xml[pos..].starts_with("<!--") {
            let end = system_xml[pos + 4..]
                .find("-->")
                .map(|rel| pos + 4 + rel + 3)
                .unwrap_or(system_xml.len());
            out.push_str(&system_xml[pos..end]);
            pos = end;
            continue;
        }
        if system_xml[pos..].starts_with("<![CDATA[") {
            let end = system_xml[pos + 9..]
                .find("]]>")
                .map(|rel| pos + 9 + rel + 3)
                .unwrap_or(system_xml.len());
            out.push_str(&system_xml[pos..end]);
            pos = end;
            continue;
        }
        if let Some(end) = match_xml_close_tag_at(system_xml, pos, "fontconfig") {
            last_close_pos = Some(out.len());
            out.push_str(&system_xml[pos..end]);
            pos = end;
            continue;
        }
        if starts_with_xml_open_tag(system_xml, pos, "cachedir")
            || starts_with_xml_open_tag(system_xml, pos, "cache")
        {
            let tag_name = if starts_with_xml_open_tag(system_xml, pos, "cachedir") {
                "cachedir"
            } else {
                "cache"
            };
            let Some(gt) = find_xml_tag_end(system_xml, pos) else {
                out.push_str(&system_xml[pos..]);
                break;
            };
            let self_closing = system_xml[pos + 1..gt].trim_end().ends_with('/');
            if self_closing {
                stripped_cache = true;
                pos = gt + 1;
                continue;
            }
            if let Some((_, close_end)) = find_xml_close_tag(system_xml, gt + 1, tag_name) {
                stripped_cache = true;
                pos = close_end;
                continue;
            }
        }
        if starts_with_xml_open_tag(system_xml, pos, "include")
            || starts_with_xml_open_tag(system_xml, pos, "dir")
        {
            let tag_name = if starts_with_xml_open_tag(system_xml, pos, "include") {
                "include"
            } else {
                "dir"
            };
            if let Some(gt) = find_xml_tag_end(system_xml, pos) {
                let raw_attrs = &system_xml[pos + 1 + tag_name.len()..gt];
                let self_closing = raw_attrs.trim_end().ends_with('/');
                if !self_closing {
                    if let Some((close_start, close_end)) =
                        find_xml_close_tag(system_xml, gt + 1, tag_name)
                    {
                        let body = &system_xml[gt + 1..close_start];
                        let trimmed = body.trim();
                        let prefix = xml_attr_value(raw_attrs, "prefix");

                        // If this `<include>` targets a file or directory that
                        // declares `<cachedir>` / `<cache>`, point it at a
                        // cache-stripped mirror so included configs cannot
                        // restore shared cache paths.
                        if tag_name == "include" {
                            if let Some(ctx) = include_ctx.as_deref_mut() {
                                if let Some(target_path) = resolve_include_target_path(
                                    prefix,
                                    body,
                                    base_dir,
                                    search_dirs,
                                    ctx.xdg_config_home.as_deref(),
                                    ctx.home.as_deref(),
                                ) {
                                    match ctx.sanitize_target(&target_path)? {
                                        IncludeOutcome::Clean => {}
                                        IncludeOutcome::SanitizedFile(mirror) => {
                                            let mirror_str = mirror.to_str().ok_or_else(|| {
                                                format!(
                                                    "sanitized mirror path is not valid UTF-8: {}",
                                                    mirror.display()
                                                )
                                            })?;
                                            let cleaned_attrs = strip_xml_attr(raw_attrs, "prefix");
                                            out.push_str("<include");
                                            out.push_str(&cleaned_attrs);
                                            out.push('>');
                                            out.push_str(&xml_escape(mirror_str));
                                            out.push_str("</include>");
                                            sanitized_include = true;
                                            pos = close_end;
                                            continue;
                                        }
                                        IncludeOutcome::ExpandedDir(paths) => {
                                            let cleaned_attrs = strip_xml_attr(raw_attrs, "prefix");
                                            for (idx, item) in paths.iter().enumerate() {
                                                let item_str = item.to_str().ok_or_else(|| {
                                                    format!(
                                                        "expanded include path is not valid UTF-8: {}",
                                                        item.display()
                                                    )
                                                })?;
                                                if idx > 0 {
                                                    out.push('\n');
                                                }
                                                out.push_str("<include");
                                                out.push_str(&cleaned_attrs);
                                                out.push('>');
                                                out.push_str(&xml_escape(item_str));
                                                out.push_str("</include>");
                                            }
                                            sanitized_include = true;
                                            pos = close_end;
                                            continue;
                                        }
                                    }
                                }
                            }
                        }

                        let should_anchor = if tag_name == "include" {
                            matches!(prefix, None | Some("default") | Some("relative"))
                        } else {
                            prefix == Some("relative")
                        };
                        if should_anchor
                            && !trimmed.is_empty()
                            && !trimmed.starts_with('/')
                            && !trimmed.starts_with('~')
                        {
                            let anchor_dir_str = if tag_name == "include"
                                && matches!(prefix, None | Some("default"))
                            {
                                let matched =
                                    resolve_search_path_dir(trimmed, base_dir, search_dirs);
                                matched.to_str().ok_or_else(|| {
                                    format!(
                                        "fontconfig search directory is not valid UTF-8: {}",
                                        matched.display()
                                    )
                                })?
                            } else {
                                base_dir_str
                            };
                            let cleaned_attrs = if prefix == Some("relative") {
                                strip_xml_attr(raw_attrs, "prefix")
                            } else {
                                raw_attrs.to_string()
                            };
                            let anchored = anchor_relative_xml_path(anchor_dir_str, body);
                            out.push('<');
                            out.push_str(tag_name);
                            out.push_str(&cleaned_attrs);
                            out.push('>');
                            out.push_str(&anchored);
                            out.push_str("</");
                            out.push_str(tag_name);
                            out.push('>');
                            pos = close_end;
                            continue;
                        }
                        out.push_str(&system_xml[pos..close_end]);
                        pos = close_end;
                        continue;
                    }
                }
            }
        }

        // Advance past the current character (respecting UTF-8 boundaries) to
        // the next `<` or end of input verbatim.
        let step = system_xml[pos..].chars().next().map_or(1, char::len_utf8);
        let next = system_xml[pos + step..]
            .find('<')
            .map(|rel| pos + step + rel)
            .unwrap_or(system_xml.len());
        out.push_str(&system_xml[pos..next]);
        pos = next;
    }

    Ok(RewrittenFontconfig {
        xml: out,
        last_close_pos,
        stripped_cache,
        sanitized_include,
    })
}

/// Transform a system `fonts.conf` into an isolated GeoLibre fontconfig file:
///
/// 1. Removes `<cachedir>` and legacy `<cache>` elements (including inside
///    referenced `<include>` files/directories when `include_ctx` is provided)
///    so WebKitGTK never reads a poisoned or cross-version user cache in
///    `~/.cache/fontconfig`.
/// 2. Anchors relative `<include>` paths via `search_dirs` (or `base_dir` for
///    `prefix="relative"` and `<dir prefix="relative">`) so distro rules,
///    aliases, hinting, and `~/.config/fontconfig` continue to load unchanged.
/// 3. Injects `<selectfont><rejectfont>` rules for desktop-installed `.woff`
///    and `.woff2` files (such as `fonts-opendyslexic` in `/usr/share/fonts/woff`),
///    plus a `<match target="scan">` fallback assigning a family name to any
///    scanned font pattern that lacks `FC_FAMILY` so Skia's
///    `SkFontMgr_fontconfig::GetFamilyNames()` never spins forever on
///    `FcResultNoMatch`.
/// 4. Points fontconfig at GeoLibre's private `cache_dir`.
#[cfg(target_os = "linux")]
fn build_isolated_fontconfig_with_includes(
    system_xml: &str,
    base_dir: &Path,
    search_dirs: &[PathBuf],
    cache_dir: &Path,
    include_ctx: Option<&mut IncludeSanitizeCtx>,
) -> Result<String, String> {
    let cache_dir_str = cache_dir
        .to_str()
        .ok_or_else(|| "private fontconfig cache path is not valid UTF-8".to_string())?;
    let mut rewritten = rewrite_fontconfig_xml(system_xml, base_dir, search_dirs, include_ctx)?;
    let insert_at = rewritten
        .last_close_pos
        .ok_or_else(|| "system fonts.conf is missing a closing </fontconfig> tag".to_string())?;
    let injection = format!(
        "\n  <!-- GeoLibre isolated fontconfig workaround (issue #3911) -->\n\
         \x20 <selectfont>\n\
         \x20   <rejectfont>\n\
         \x20     <glob>*.woff</glob>\n\
         \x20     <glob>*.woff2</glob>\n\
         \x20     <glob>*.WOFF</glob>\n\
         \x20     <glob>*.WOFF2</glob>\n\
         \x20   </rejectfont>\n\
         \x20 </selectfont>\n\
         \x20 <match target=\"scan\">\n\
         \x20   <test name=\"family\" qual=\"all\" compare=\"eq\">\n\
         \x20     <string></string>\n\
         \x20   </test>\n\
         \x20   <edit name=\"family\" mode=\"assign\">\n\
         \x20     <string>Unknown</string>\n\
         \x20   </edit>\n\
         \x20 </match>\n\
         \x20 <cachedir>{}</cachedir>\n",
        xml_escape(cache_dir_str)
    );
    rewritten.xml.insert_str(insert_at, &injection);
    Ok(rewritten.xml)
}

#[cfg(all(test, target_os = "linux", not(feature = "mas")))]
fn build_isolated_fontconfig(
    system_xml: &str,
    base_dir: &Path,
    cache_dir: &Path,
) -> Option<String> {
    let search_dirs = vec![base_dir.to_path_buf()];
    build_isolated_fontconfig_with_includes(system_xml, base_dir, &search_dirs, cache_dir, None)
        .ok()
}

#[cfg(target_os = "linux")]
fn write_if_changed_atomic(path: &Path, content: &str) -> std::io::Result<()> {
    if fs::read_to_string(path).ok().as_deref() == Some(content) {
        return Ok(());
    }
    let tmp_name = format!(
        "{}.tmp.{}",
        path.file_name().and_then(OsStr::to_str).unwrap_or("tmp"),
        std::process::id()
    );
    let tmp_path = path.with_file_name(tmp_name);
    if let Err(err) = fs::write(&tmp_path, content) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

/// Ensure GeoLibre's private fontconfig cache directory exists and clear it if
/// the system `libfontconfig` version changed or foreign cache files/symlinks
/// landed in it. Propagates deletion failures so the version stamp is never
/// advanced over a stale cache that could not be reset.
#[cfg(target_os = "linux")]
fn sanitize_private_fontconfig_cache(
    root: &Path,
    cache_dir: &Path,
    fc_version: Option<i32>,
) -> std::io::Result<()> {
    if let Some(version) = fc_version {
        let stamp_path = root.join("fc-version");
        let expected_stamp = format!("{version}\n");
        let version_changed = fs::read_to_string(&stamp_path)
            .ok()
            .is_some_and(|existing| existing != expected_stamp);

        if cache_dir.exists() && (version_changed || private_cache_is_poisoned(cache_dir, version))
        {
            fs::remove_dir_all(cache_dir)?;
        }
        fs::create_dir_all(cache_dir)?;
        write_if_changed_atomic(&stamp_path, &expected_stamp)?;
    } else {
        fs::create_dir_all(cache_dir)?;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn prepare_isolated_fontconfig(
    existing_fontconfig_file: Option<&OsStr>,
    fontconfig_path: Option<&OsStr>,
    cwd: Option<&Path>,
    xdg_cache_home: Option<&OsStr>,
    xdg_config_home: Option<&OsStr>,
    home: Option<&OsStr>,
    fc_version: Option<i32>,
) -> Result<Option<PathBuf>, String> {
    if existing_fontconfig_file.is_some_and(|value| !value.is_empty()) {
        return Ok(None);
    }
    let search_dirs = fontconfig_search_dirs(fontconfig_path, cwd);
    let Some((base_dir, system_xml)) = resolve_system_fonts_conf(&search_dirs) else {
        return Err("could not read a system fonts.conf from FONTCONFIG_PATH or /etc/fonts".into());
    };
    let Some(root) = linux_fontconfig_root(xdg_cache_home, home) else {
        return Err("neither XDG_CACHE_HOME nor HOME is set".into());
    };
    let cache_dir = root.join("cache");
    let conf_path = root.join("fonts.conf");
    fs::create_dir_all(&root)
        .map_err(|err| format!("failed to create {}: {err}", root.display()))?;
    sanitize_private_fontconfig_cache(&root, &cache_dir, fc_version)
        .map_err(|err| format!("failed to prepare {}: {err}", cache_dir.display()))?;

    let mut include_ctx = IncludeSanitizeCtx::new(
        root.join("includes"),
        search_dirs.clone(),
        linux_xdg_config_home(xdg_config_home, home),
        home.filter(|v| !v.is_empty()).map(PathBuf::from),
    );
    let xml = build_isolated_fontconfig_with_includes(
        &system_xml,
        &base_dir,
        &search_dirs,
        &cache_dir,
        Some(&mut include_ctx),
    )?;
    include_ctx.cleanup_stale_mirrors();
    write_if_changed_atomic(&conf_path, &xml)
        .map_err(|err| format!("failed to write {}: {err}", conf_path.display()))?;
    Ok(Some(conf_path))
}

#[cfg(target_os = "linux")]
pub(crate) fn configure_linux_fontconfig() {
    let existing = std::env::var_os("FONTCONFIG_FILE");
    let fontconfig_path = std::env::var_os("FONTCONFIG_PATH");
    let cwd = std::env::current_dir().ok();
    let xdg_cache = std::env::var_os("XDG_CACHE_HOME");
    let xdg_config = std::env::var_os("XDG_CONFIG_HOME");
    let home = std::env::var_os("HOME");
    match prepare_isolated_fontconfig(
        existing.as_deref(),
        fontconfig_path.as_deref(),
        cwd.as_deref(),
        xdg_cache.as_deref(),
        xdg_config.as_deref(),
        home.as_deref(),
        fontconfig_version(),
    ) {
        Ok(Some(conf_path)) => {
            let _ = MANAGED_FONTCONFIG_FILE.set(conf_path.clone());
            std::env::set_var("FONTCONFIG_FILE", &conf_path);
        }
        Ok(None) => {}
        Err(reason) => {
            eprintln!(
                "GeoLibre: could not isolate Linux fontconfig ({reason}); using the system \
                 fontconfig."
            );
        }
    }
}

#[cfg(all(test, target_os = "linux", not(feature = "mas")))]
mod tests {
    use super::{
        build_isolated_fontconfig, fontconfig_version, linux_fontconfig_root,
        parse_cache_version_suffix, prepare_isolated_fontconfig, private_cache_is_poisoned,
        sanitize_private_fontconfig_cache, write_if_changed_atomic, xml_escape, MAX_INCLUDE_DEPTH,
    };
    use crate::test_support::ScratchDir;
    use std::ffi::OsStr;
    use std::path::{Path, PathBuf};

    // Regression for issue #3911: resolve GeoLibre's isolated fontconfig root
    // per the XDG Base Directory specification (absolute XDG_CACHE_HOME wins;
    // relative XDG_CACHE_HOME falls back to $HOME/.cache).
    #[test]
    fn resolves_fontconfig_root_from_xdg_or_home() {
        assert_eq!(
            linux_fontconfig_root(
                Some(OsStr::new("/var/tmp/cache")),
                Some(OsStr::new("/home/u"))
            ),
            Some(PathBuf::from("/var/tmp/cache/geolibre/fontconfig"))
        );
        assert_eq!(
            linux_fontconfig_root(
                Some(OsStr::new("relative/cache")),
                Some(OsStr::new("/home/u"))
            ),
            Some(PathBuf::from("/home/u/.cache/geolibre/fontconfig"))
        );
        assert_eq!(
            linux_fontconfig_root(None, Some(OsStr::new("/home/u"))),
            Some(PathBuf::from("/home/u/.cache/geolibre/fontconfig"))
        );
        assert_eq!(linux_fontconfig_root(None, None), None);
        assert_eq!(linux_fontconfig_root(None, Some(OsStr::new(""))), None);
    }

    // Regression for issue #3911: building an isolated fonts.conf strips every
    // shared <cachedir> and legacy <cache>, anchors relative <include> and
    // relative <dir> paths to the system config dir, preserves comments and
    // non-relative paths, rejects desktop .woff/.woff2 files, heals missing
    // FC_FAMILY patterns, and points at GeoLibre's private cache dir.
    #[test]
    fn builds_isolated_fontconfig_stripping_cachedirs_and_anchoring_includes() {
        let system_xml = r#"<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <!-- <cachedir>/kept/in/comment</cachedir> </fontconfig> -->
  <dir>/usr/share/fonts</dir>
  <dir prefix="xdg">fonts</dir>
  <dir prefix="relative">./extra-fonts</dir>
  <dir>~/.fonts</dir>
  <include ignore_missing="yes">conf.d</include>
  <include prefix="relative" ignore_missing="yes">local.conf</include>
  <include prefix="xdg" ignore_missing="yes">fontconfig/fonts.conf</include>
  <include ignore_missing="yes">~/.fonts.conf</include>
  <include ignore_missing="yes">/etc/other.conf</include>
  <cachedir>/var/cache/fontconfig</cachedir>
  <cachedir prefix="xdg">fontconfig</cachedir>
  <cachedir>~/.fontconfig</cachedir>
  <cache>~/.fonts.cache-1</cache>
</fontconfig>
"#;
        let isolated = build_isolated_fontconfig(
            system_xml,
            Path::new("/etc/fonts"),
            Path::new("/home/u & co/.cache/geolibre/fontconfig/cache"),
        )
        .expect("should transform valid fonts.conf");

        // Comments remain intact.
        assert!(isolated.contains("<!-- <cachedir>/kept/in/comment</cachedir> </fontconfig> -->"));
        // Active shared cachedirs and legacy cache elements are stripped.
        assert!(!isolated.contains("<cachedir>/var/cache/fontconfig</cachedir>"));
        assert!(!isolated.contains("<cachedir prefix=\"xdg\">fontconfig</cachedir>"));
        assert!(!isolated.contains("<cachedir>~/.fontconfig</cachedir>"));
        assert!(!isolated.contains("<cache>~/.fonts.cache-1</cache>"));
        // Relative includes and relative dirs are anchored to /etc/fonts.
        assert!(isolated.contains("<include ignore_missing=\"yes\">/etc/fonts/conf.d</include>"));
        assert!(
            isolated.contains("<include ignore_missing=\"yes\">/etc/fonts/local.conf</include>")
        );
        assert!(isolated.contains("<dir>/etc/fonts/extra-fonts</dir>"));
        // Non-relative includes and dirs remain untouched.
        assert!(isolated.contains("<dir>/usr/share/fonts</dir>"));
        assert!(isolated.contains("<dir prefix=\"xdg\">fonts</dir>"));
        assert!(isolated.contains("<dir>~/.fonts</dir>"));
        assert!(isolated.contains(
            "<include prefix=\"xdg\" ignore_missing=\"yes\">fontconfig/fonts.conf</include>"
        ));
        assert!(isolated.contains("<include ignore_missing=\"yes\">~/.fonts.conf</include>"));
        assert!(isolated.contains("<include ignore_missing=\"yes\">/etc/other.conf</include>"));
        // Guards and escaped private cachedir are injected before </fontconfig>.
        assert!(isolated.contains("<glob>*.woff</glob>"));
        assert!(isolated.contains("<glob>*.woff2</glob>"));
        assert!(isolated.contains("<test name=\"family\" qual=\"all\" compare=\"eq\">"));
        assert!(isolated
            .contains("<cachedir>/home/u &amp; co/.cache/geolibre/fontconfig/cache</cachedir>"));
        let cachedir_pos = isolated.rfind("<cachedir>").unwrap();
        let close_pos = isolated.rfind("</fontconfig>").unwrap();
        assert!(cachedir_pos < close_pos);
    }

    #[test]
    fn rejects_system_fontconfig_without_closing_root_tag() {
        assert_eq!(
            build_isolated_fontconfig(
                "<!-- </fontconfig> --><fontconfig><dir>/usr/share/fonts</dir>",
                Path::new("/etc/fonts"),
                Path::new("/tmp/cache"),
            ),
            None
        );
    }

    #[test]
    fn parses_fontconfig_cache_version_suffixes() {
        assert_eq!(
            parse_cache_version_suffix("32038581997cda07b3f6c9cfae0b7656-le64.cache-9"),
            Some(9)
        );
        assert_eq!(
            parse_cache_version_suffix("32038581997cda07b3f6c9cfae0b7656-le64.cache-12"),
            Some(12)
        );
        assert_eq!(parse_cache_version_suffix("CACHEDIR.TAG"), None);
        assert_eq!(parse_cache_version_suffix("foo.cache-"), None);
        assert_eq!(parse_cache_version_suffix("foo.cache-12.tmp"), None);
    }

    // Regression for issue #3911: fontconfig 2.15 (Ubuntu 24.04 / Zorin OS 18.2)
    // writes only .cache-9 and never creates symlinks, whereas fontconfig 2.18+
    // legitimately writes .cache-12 with .cache-9..11 compatibility symlinks.
    #[test]
    fn detects_poisoned_private_cache_by_fontconfig_version() {
        // Clean cache-9 under fontconfig 2.15.0.
        let clean = ScratchDir::new("fc-clean-9");
        std::fs::write(clean.path().join("abc-le64.cache-9"), b"ok").unwrap();
        assert!(!private_cache_is_poisoned(clean.path(), 21500));

        // Foreign cache-12 file under fontconfig 2.15.0.
        let v12 = ScratchDir::new("fc-v12-on-215");
        std::fs::write(v12.path().join("abc-le64.cache-12"), b"v12").unwrap();
        assert!(private_cache_is_poisoned(v12.path(), 21500));
        assert!(private_cache_is_poisoned(v12.path(), 21700));
        assert!(!private_cache_is_poisoned(v12.path(), 21804));

        // Cross-version symlink cache-9 -> cache-12 (Chromium bug 565132857).
        let symlinked = ScratchDir::new("fc-symlink-9-to-12");
        std::fs::write(symlinked.path().join("abc-le64.cache-12"), b"v12").unwrap();
        std::os::unix::fs::symlink(
            "abc-le64.cache-12",
            symlinked.path().join("abc-le64.cache-9"),
        )
        .unwrap();
        assert!(private_cache_is_poisoned(symlinked.path(), 21500));
        assert!(private_cache_is_poisoned(symlinked.path(), 21700));
        assert!(!private_cache_is_poisoned(symlinked.path(), 21804));

        // Any cache symlink under fontconfig 2.15 (even pointing to .cache-9).
        let any_link = ScratchDir::new("fc-symlink-215");
        std::os::unix::fs::symlink("other.cache-9", any_link.path().join("abc-le64.cache-9"))
            .unwrap();
        assert!(private_cache_is_poisoned(any_link.path(), 21500));
    }

    #[test]
    fn sanitizes_private_cache_on_poison_or_version_change() {
        let root = ScratchDir::new("fc-sanitize");
        let cache = root.path().join("cache");
        std::fs::create_dir_all(&cache).unwrap();

        // Poisoned cache under fontconfig 2.15.0 gets cleared.
        std::fs::write(cache.join("abc-le64.cache-12"), b"v12").unwrap();
        std::os::unix::fs::symlink("abc-le64.cache-12", cache.join("abc-le64.cache-9")).unwrap();
        sanitize_private_fontconfig_cache(root.path(), &cache, Some(21500)).unwrap();
        assert!(cache.exists());
        assert_eq!(std::fs::read_dir(&cache).unwrap().count(), 0);
        assert_eq!(
            std::fs::read_to_string(root.path().join("fc-version")).unwrap(),
            "21500\n"
        );

        // A valid cache-9 file survives a subsequent startup with the same version.
        std::fs::write(cache.join("abc-le64.cache-9"), b"v9").unwrap();
        sanitize_private_fontconfig_cache(root.path(), &cache, Some(21500)).unwrap();
        assert!(cache.join("abc-le64.cache-9").exists());

        // Upgrading system libfontconfig clears stale entries from the prior version.
        sanitize_private_fontconfig_cache(root.path(), &cache, Some(21804)).unwrap();
        assert_eq!(std::fs::read_dir(&cache).unwrap().count(), 0);
        assert_eq!(
            std::fs::read_to_string(root.path().join("fc-version")).unwrap(),
            "21804\n"
        );
    }

    #[test]
    fn write_if_changed_atomic_updates_cleanly_without_leftover_temps() {
        let dir = ScratchDir::new("fc-atomic-write");
        let path = dir.path().join("fonts.conf");
        write_if_changed_atomic(&path, "<fontconfig/>").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "<fontconfig/>");

        write_if_changed_atomic(&path, "<fontconfig/>").unwrap();
        write_if_changed_atomic(
            &path,
            "<fontconfig><dir>/usr/share/fonts</dir></fontconfig>",
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "<fontconfig><dir>/usr/share/fonts</dir></fontconfig>"
        );
        let entries: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .collect();
        assert_eq!(entries.len(), 1);
    }

    #[test]
    fn reports_linked_fontconfig_version() {
        assert!(fontconfig_version().is_some_and(|version| version >= 20000));
    }

    #[test]
    fn transforms_real_system_fonts_conf() {
        let system_xml = std::fs::read_to_string("/etc/fonts/fonts.conf")
            .expect("/etc/fonts/fonts.conf must exist on Linux test runners");
        let isolated = build_isolated_fontconfig(
            &system_xml,
            Path::new("/etc/fonts"),
            Path::new("/tmp/geolibre-test-fc-cache"),
        )
        .expect("real /etc/fonts/fonts.conf should transform cleanly");
        assert!(!isolated.contains("<cachedir>/var/cache/fontconfig</cachedir>"));
        assert!(!isolated.contains("<cachedir prefix=\"xdg\">fontconfig</cachedir>"));
        assert!(isolated.contains("<cachedir>/tmp/geolibre-test-fc-cache</cachedir>"));
    }

    #[test]
    fn handles_utf8_bom_multibyte_attributes_and_malformed_xml_without_panicking() {
        // UTF-8 BOM at offset 0 plus multi-byte UTF-8 in attributes, comments, and text.
        let bom_xml = "\u{FEFF}<?xml version=\"1.0\"?>\n\
            <fontconfig>\n\
              <!-- 日本語コメント -->\n\
              <dir data-label=\"日本語 · café\">/usr/share/fonts</dir>\n\
              <include data-note=\"über\" ignore_missing=\"yes\">conf.d</include>\n\
              <cachedir>~/.cache/fontconfig</cachedir>\n\
            </fontconfig>\n";
        let isolated =
            build_isolated_fontconfig(bom_xml, Path::new("/etc/fonts"), Path::new("/tmp/cache"))
                .expect("BOM-prefixed XML with multi-byte UTF-8 should transform cleanly");
        assert!(!isolated.starts_with('\u{FEFF}'));
        assert!(isolated.contains("data-label=\"日本語 · café\""));
        assert!(isolated.contains(
            "<include data-note=\"über\" ignore_missing=\"yes\">/etc/fonts/conf.d</include>"
        ));
        assert!(!isolated.contains("~/.cache/fontconfig"));

        // Malformed / truncated inputs must never panic and return None when </fontconfig> is absent.
        for malformed in [
            "",
            "\u{FEFF}",
            "<",
            "<!-- unclosed comment with 日本語",
            "<![CDATA[ unclosed cdata 日本語",
            "<fontconfig><cachedir attr=\"unterminated",
            "<fontconfig><include prefix=\"relative\">conf.d",
            "<fontconfig><dir prefix=\"relative\" data=\"é\" />",
            "<fontconfig>日本語 without closing tag",
        ] {
            assert_eq!(
                build_isolated_fontconfig(malformed, Path::new("/etc/fonts"), Path::new("/tmp/c")),
                None,
                "malformed input should return None: {malformed:?}"
            );
        }
    }

    #[test]
    fn prepare_isolated_fontconfig_respects_explicit_override_and_provisions_when_unset() {
        let dir = ScratchDir::new("fc-prepare-e2e");
        let etc_fonts = dir.path().join("etc-fonts");
        let xdg_cache = dir.path().join("xdg-cache");
        std::fs::create_dir_all(etc_fonts.join("conf.d")).unwrap();
        std::fs::write(
            etc_fonts.join("fonts.conf"),
            "<?xml version=\"1.0\"?>\n<fontconfig>\n  <dir>/usr/share/fonts</dir>\n  <include ignore_missing=\"yes\">conf.d</include>\n  <cachedir prefix=\"xdg\">fontconfig</cachedir>\n</fontconfig>\n",
        )
        .unwrap();

        // An explicit FONTCONFIG_FILE always wins and creates nothing.
        assert_eq!(
            prepare_isolated_fontconfig(
                Some(OsStr::new("/etc/fonts/fonts.conf")),
                Some(etc_fonts.as_os_str()),
                None,
                Some(xdg_cache.as_os_str()),
                None,
                None,
                Some(21500),
            ),
            Ok(None)
        );
        assert!(!xdg_cache.exists());

        // When unset (or empty), GeoLibre provisions its isolated config and private cache.
        let conf_path = prepare_isolated_fontconfig(
            Some(OsStr::new("")),
            Some(etc_fonts.as_os_str()),
            None,
            Some(xdg_cache.as_os_str()),
            None,
            None,
            Some(21500),
        )
        .expect("should succeed")
        .expect("should provision isolated fonts.conf");
        assert_eq!(conf_path, xdg_cache.join("geolibre/fontconfig/fonts.conf"));
        assert!(xdg_cache.join("geolibre/fontconfig/cache").is_dir());
        let written = std::fs::read_to_string(&conf_path).unwrap();
        assert!(!written.contains("<cachedir prefix=\"xdg\">fontconfig</cachedir>"));
        assert!(written.contains(&format!(
            "<include ignore_missing=\"yes\">{}/conf.d</include>",
            etc_fonts.display()
        )));
        assert!(written.contains(&format!(
            "<cachedir>{}/geolibre/fontconfig/cache</cachedir>",
            xdg_cache.display()
        )));
    }

    #[test]
    fn resolves_colon_separated_fontconfig_path_and_sanitizes_included_cachedirs() {
        let dir = ScratchDir::new("fc-path-and-includes");
        let site_dir = dir.path().join("first-site-dir");
        let etc_fonts = dir.path().join("second-etc-fonts");
        let conf_d = etc_fonts.join("conf.d");
        let xdg_cache = dir.path().join("xdg-cache");
        let xdg_config = dir.path().join("xdg-config");
        let user_fc_dir = xdg_config.join("fontconfig");
        std::fs::create_dir_all(&site_dir).unwrap();
        std::fs::create_dir_all(&conf_d).unwrap();
        std::fs::create_dir_all(&user_fc_dir).unwrap();

        // Site directory has no fonts.conf, but provides a prefix-less `local.conf`
        // that fontconfig resolves ahead of `/etc/fonts/local.conf`.
        std::fs::write(
            site_dir.join("local.conf"),
            "<?xml version=\"1.0\"?>\n<fontconfig><dir>/opt/site-fonts</dir></fontconfig>\n",
        )
        .unwrap();
        std::fs::write(
            etc_fonts.join("fonts.conf"),
            "<?xml version=\"1.0\"?>\n<fontconfig>\n  <dir>/usr/share/fonts</dir>\n  <include ignore_missing=\"yes\">local.conf</include>\n  <include ignore_missing=\"yes\">conf.d</include>\n  <cachedir>/var/cache/fontconfig</cachedir>\n</fontconfig>\n",
        )
        .unwrap();
        std::fs::write(
            conf_d.join("10-clean.conf"),
            "<?xml version=\"1.0\"?>\n<fontconfig><alias><family>sans</family></alias></fontconfig>\n",
        )
        .unwrap();
        std::fs::write(
            conf_d.join("50-user.conf"),
            "<?xml version=\"1.0\"?>\n<fontconfig><include ignore_missing=\"yes\" prefix=\"xdg\">fontconfig/fonts.conf</include></fontconfig>\n",
        )
        .unwrap();
        std::fs::write(
            user_fc_dir.join("fonts.conf"),
            "<?xml version=\"1.0\"?>\n<fontconfig>\n  <dir>/opt/my-custom-fonts</dir>\n  <cachedir>~/.cache/fontconfig</cachedir>\n</fontconfig>\n",
        )
        .unwrap();

        // Colon-separated FONTCONFIG_PATH: first entry has site local.conf, second has fonts.conf.
        let search_path = std::env::join_paths([&site_dir, &etc_fonts]).unwrap();
        let conf_path = prepare_isolated_fontconfig(
            None,
            Some(search_path.as_os_str()),
            None,
            Some(xdg_cache.as_os_str()),
            Some(xdg_config.as_os_str()),
            None,
            Some(21500),
        )
        .expect("should succeed")
        .expect("should provision isolated fonts.conf");

        let root_xml = std::fs::read_to_string(&conf_path).unwrap();
        // Prefix-less `local.conf` resolves via the search path to `site_dir/local.conf`.
        assert!(root_xml.contains(&format!(
            "<include ignore_missing=\"yes\">{}</include>",
            site_dir.join("local.conf").display()
        )));
        // Clean 10-clean.conf is referenced directly; dirty 50-user.conf is mirrored.
        assert!(root_xml.contains(&format!(
            "<include ignore_missing=\"yes\">{}</include>",
            conf_d.join("10-clean.conf").display()
        )));
        assert!(!root_xml.contains(&format!("{}", conf_d.join("50-user.conf").display())));

        // Every generated mirror under includes/ must strip the shared cachedir
        // while keeping the user's custom <dir>.
        let includes_dir = xdg_cache.join("geolibre/fontconfig/includes");
        let mirrors: Vec<String> = std::fs::read_dir(&includes_dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| std::fs::read_to_string(entry.path()).unwrap())
            .collect();
        assert_eq!(mirrors.len(), 2);
        assert!(mirrors
            .iter()
            .all(|xml| !xml.contains("~/.cache/fontconfig")));
        assert!(mirrors
            .iter()
            .any(|xml| xml.contains("<dir>/opt/my-custom-fonts</dir>")));
    }

    #[test]
    fn fails_closed_when_include_depth_limit_is_exceeded() {
        let dir = ScratchDir::new("fc-depth-limit");
        let etc_fonts = dir.path().join("etc-fonts");
        let xdg_cache = dir.path().join("xdg-cache");
        std::fs::create_dir_all(etc_fonts.join("conf.d")).unwrap();

        // Build an include chain deeper than MAX_INCLUDE_DEPTH.
        let total = MAX_INCLUDE_DEPTH + 2;
        for i in 0..total {
            let name = if i == 0 {
                "fonts.conf".to_string()
            } else {
                format!("chain-{i}.conf")
            };
            let body = if i + 1 < total {
                format!(
                    "<?xml version=\"1.0\"?>\n<fontconfig><include>chain-{}.conf</include></fontconfig>\n",
                    i + 1
                )
            } else {
                "<?xml version=\"1.0\"?>\n<fontconfig><cachedir>~/.cache/fontconfig</cachedir></fontconfig>\n".to_string()
            };
            std::fs::write(etc_fonts.join(name), body).unwrap();
        }

        let err = prepare_isolated_fontconfig(
            None,
            Some(etc_fonts.as_os_str()),
            None,
            Some(xdg_cache.as_os_str()),
            None,
            None,
            Some(21500),
        )
        .expect_err("deep include chain should fail closed rather than treat leaf as clean");
        assert!(err.contains("include depth exceeded"), "{err}");
    }

    #[test]
    fn resolves_relative_fontconfig_path_symlink_parents_and_clean_latin1_conf() {
        let dir = ScratchDir::new("fc-rel-symlink-latin1");
        let fc_rel = dir.path().join("fc");
        let conf_d = fc_rel.join("conf.d");
        let bundle_dir = dir.path().join("fontbundle");
        let xdg_cache = dir.path().join("xdg-cache");
        let xdg_config = dir.path().join("xdg-config");
        let user_fc_dir = xdg_config.join("fontconfig");
        std::fs::create_dir_all(&conf_d).unwrap();
        std::fs::create_dir_all(&bundle_dir).unwrap();
        std::fs::create_dir_all(&user_fc_dir).unwrap();

        // Root config lives under relative search dir `fc` resolved against `dir.path()`.
        std::fs::write(
            fc_rel.join("fonts.conf"),
            "<?xml version=\"1.0\"?>\n<fontconfig>\n  <include ignore_missing=\"yes\">conf.d</include>\n  <cachedir>/var/cache/fontconfig</cachedir>\n</fontconfig>\n",
        )
        .unwrap();
        // Clean legacy ISO-8859-1 conf.d file (contains 0xe9 = 'é', no cache/include tags).
        std::fs::write(
            conf_d.join("10-latin1.conf"),
            b"<?xml version=\"1.0\" encoding=\"ISO-8859-1\"?>\n<!-- caf\xe9 -->\n<fontconfig/>\n",
        )
        .unwrap();
        std::fs::write(
            conf_d.join("50-user.conf"),
            "<?xml version=\"1.0\"?>\n<fontconfig><include ignore_missing=\"yes\" prefix=\"xdg\">fontconfig/fonts.conf</include></fontconfig>\n",
        )
        .unwrap();
        // Real bundle file has both a <cachedir> and a file-relative <dir prefix="relative">.
        std::fs::write(
            bundle_dir.join("fonts.conf"),
            "<?xml version=\"1.0\"?>\n<fontconfig>\n  <dir prefix=\"relative\">fonts</dir>\n  <cachedir>~/.cache/fontconfig</cachedir>\n</fontconfig>\n",
        )
        .unwrap();
        std::os::unix::fs::symlink(
            bundle_dir.join("fonts.conf"),
            user_fc_dir.join("fonts.conf"),
        )
        .unwrap();

        let conf_path = prepare_isolated_fontconfig(
            None,
            Some(OsStr::new("fc")),
            Some(dir.path()),
            Some(xdg_cache.as_os_str()),
            Some(xdg_config.as_os_str()),
            None,
            Some(21500),
        )
        .expect("should succeed")
        .expect("should provision isolated fonts.conf");

        let root_xml = std::fs::read_to_string(&conf_path).unwrap();
        // Clean Latin-1 file is referenced via absolute path (never relative `fc/...`).
        assert!(root_xml.contains(&format!(
            "<include ignore_missing=\"yes\">{}</include>",
            conf_d.join("10-latin1.conf").display()
        )));
        assert!(!root_xml.contains(">fc/"));

        // Mirrored symlinked bundle config anchors `<dir prefix="relative">fonts</dir>`
        // to the symlink target's parent (`bundle_dir/fonts`), not `user_fc_dir/fonts`.
        let canonical_bundle = std::fs::canonicalize(&bundle_dir).unwrap();
        let includes_dir = xdg_cache.join("geolibre/fontconfig/includes");
        let mirrors: Vec<String> = std::fs::read_dir(&includes_dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| std::fs::read_to_string(entry.path()).unwrap())
            .collect();
        assert!(mirrors
            .iter()
            .any(|xml| xml.contains(&format!("<dir>{}/fonts</dir>", canonical_bundle.display()))));
        assert!(mirrors
            .iter()
            .all(|xml| !xml.contains("~/.cache/fontconfig")));
    }

    // Live regression test for issue #3911: verifies against the real `fc-list`
    // binary that our generated fonts.conf excludes desktop `.woff`/`.woff2`
    // files AND that the `<test name="family" qual="all" compare="eq"><string></string></test>`
    // rule actually fires on a family-less scanned font pattern while leaving
    // normal fonts untouched.
    #[test]
    fn live_fc_list_verifies_woff_rejection_and_missing_family_fallback() {
        let list_out = std::process::Command::new("fc-list")
            .args([":", "file"])
            .output()
            .expect("fc-list must be available on Linux test runners");
        assert!(
            list_out.status.success(),
            "fc-list failed: {}",
            String::from_utf8_lossy(&list_out.stderr)
        );
        let stdout = String::from_utf8_lossy(&list_out.stdout);
        let sample_ttf = stdout
            .lines()
            .filter_map(|line| line.split(':').next())
            .map(str::trim)
            .find(|path| path.ends_with(".ttf") && Path::new(path).is_file())
            .expect("expected at least one installed .ttf font from fc-list");

        let dir = ScratchDir::new("fc-live-verify");
        let fonts_dir = dir.path().join("fonts");
        let cache_dir = dir.path().join("cache");
        std::fs::create_dir_all(&fonts_dir).unwrap();
        std::fs::create_dir_all(&cache_dir).unwrap();
        std::fs::copy(sample_ttf, fonts_dir.join("normal.ttf")).unwrap();
        std::fs::copy(sample_ttf, fonts_dir.join("no_family.ttf")).unwrap();
        std::fs::copy(sample_ttf, fonts_dir.join("ignored.woff")).unwrap();
        std::fs::copy(sample_ttf, fonts_dir.join("ignored.woff2")).unwrap();

        let escaped_fonts_dir = xml_escape(fonts_dir.to_str().unwrap());
        let base_xml = format!(
            "<?xml version=\"1.0\"?>\n\
             <!DOCTYPE fontconfig SYSTEM \"urn:fontconfig:fonts.dtd\">\n\
             <fontconfig>\n\
               <dir>{escaped_fonts_dir}</dir>\n\
               <match target=\"scan\">\n\
                 <test name=\"file\" compare=\"contains\"><string>no_family.ttf</string></test>\n\
                 <edit name=\"family\" mode=\"delete_all\"/>\n\
               </match>\n\
             </fontconfig>\n"
        );
        let isolated = build_isolated_fontconfig(&base_xml, dir.path(), &cache_dir)
            .expect("should build isolated config");
        let conf_path = dir.path().join("fonts.conf");
        std::fs::write(&conf_path, isolated).unwrap();

        let out = std::process::Command::new("fc-list")
            .args([":", "file", "family"])
            .env("FONTCONFIG_FILE", &conf_path)
            .output()
            .expect("run fc-list with isolated FONTCONFIG_FILE");
        assert!(out.status.success());
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(
            !text.contains("ignored.woff"),
            "desktop .woff/.woff2 should be rejected: {text}"
        );
        assert!(
            text.contains("no_family.ttf: Unknown"),
            "family-less font should receive Unknown fallback: {text}"
        );
        assert!(
            text.contains("normal.ttf:") && !text.contains("normal.ttf: Unknown"),
            "normal font should preserve its original family: {text}"
        );
    }
}
