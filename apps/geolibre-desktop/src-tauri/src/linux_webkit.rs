//! Linux WebKitGTK environment workarounds applied before the webview starts:
//! the DMABUF renderer choice, the no-AVX WebAssembly OSR crash, fontconfig
//! cache isolation, and portal file dialogs.

#[cfg(target_os = "linux")]
use sha2::{Digest, Sha256};
#[cfg(target_os = "linux")]
use std::collections::{HashMap, HashSet};
#[cfg(target_os = "linux")]
use std::ffi::OsStr;
#[cfg(target_os = "linux")]
use std::fs;
#[cfg(target_os = "linux")]
use std::path::{Path, PathBuf};
#[cfg(target_os = "linux")]
use std::sync::OnceLock;

#[cfg(target_os = "linux")]
fn nvidia_is_primary_gpu(drm_root: &Path) -> bool {
    let Ok(entries) = fs::read_dir(drm_root) else {
        return false;
    };
    entries.filter_map(Result::ok).any(|entry| {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with("card") || name.contains('-') {
            return false;
        }
        let device = entry.path().join("device");
        fs::read_to_string(device.join("vendor"))
            .is_ok_and(|vendor| vendor.trim().eq_ignore_ascii_case("0x10de"))
            && fs::read_to_string(device.join("boot_vga"))
                .is_ok_and(|boot_vga| boot_vga.trim() == "1")
            && fs::read_link(device.join("driver")).is_ok_and(|driver| {
                driver
                    .file_name()
                    .is_some_and(|name| name.eq_ignore_ascii_case("nvidia"))
            })
    })
}

#[cfg(target_os = "linux")]
fn linux_uses_nvidia_renderer(
    drm_root: &Path,
    prime_offload: Option<&std::ffi::OsStr>,
    glx_vendor: Option<&std::ffi::OsStr>,
) -> bool {
    prime_offload.is_some_and(|value| value != "0")
        || glx_vendor.is_some_and(|value| value.eq_ignore_ascii_case("nvidia"))
        || nvidia_is_primary_gpu(drm_root)
}

#[cfg(target_os = "linux")]
#[derive(Debug, PartialEq, Eq)]
enum LinuxDmabufWorkaround {
    Disable,
    ForceShm,
}

#[cfg(target_os = "linux")]
fn linux_dmabuf_workaround(
    webkit_version: (u32, u32),
    uses_nvidia: bool,
) -> Option<LinuxDmabufWorkaround> {
    if webkit_version < (2, 48) || (uses_nvidia && webkit_version < (2, 52)) {
        Some(LinuxDmabufWorkaround::Disable)
    } else if uses_nvidia {
        Some(LinuxDmabufWorkaround::ForceShm)
    } else {
        None
    }
}

/// JavaScriptCore options that keep WebKitGTK's WebAssembly tier-up off its
/// OSR-entry path (see `configure_linux_webkit`). Both are needed: the first
/// covers OSR entry out of the WebAssembly interpreter, the second the loop
/// tier-up checks the baseline (BBQ) JIT emits. Leaving either on still
/// reaches the trampoline.
#[cfg(target_os = "linux")]
const WASM_OSR_ENTRY_JSC_OPTIONS: [&str; 2] = ["JSC_useWasmOSR", "JSC_useBBQTierUpChecks"];

/// Whether this CPU implements AVX. The trampoline behind GeoLibre#2087 is
/// x86-only, so every other architecture answers yes and skips the workaround.
#[cfg(all(target_os = "linux", any(target_arch = "x86", target_arch = "x86_64")))]
fn cpu_supports_avx() -> bool {
    std::arch::is_x86_feature_detected!("avx")
}

#[cfg(all(
    target_os = "linux",
    not(any(target_arch = "x86", target_arch = "x86_64"))
))]
fn cpu_supports_avx() -> bool {
    true
}

/// Whether an explicit value for one of `WASM_OSR_ENTRY_JSC_OPTIONS` leaves it
/// off. JavaScriptCore reads `false`, `no` (either in any case) and `0` as off
/// and `true`, `yes` and `1` as on, and keeps the option's default, which for
/// both of these is on, for anything it cannot parse. Answer the way it does
/// rather than treating "set" as "off".
#[cfg(target_os = "linux")]
fn jsc_option_is_off(value: &std::ffi::OsStr) -> bool {
    value.to_str().is_some_and(|value| {
        value.eq_ignore_ascii_case("false") || value.eq_ignore_ascii_case("no") || value == "0"
    })
}

/// Whether `WASM_OSR_ENTRY_JSC_OPTIONS` has to be pinned off, given whether the
/// CPU supports AVX and whether either option is explicitly *on*. The two are
/// one decision, not two: leaving half the pair applied costs WebAssembly
/// performance without keeping the renderer alive. So an option somebody has
/// already turned off is fine to build on (the other half still gets applied),
/// while an option somebody has turned on is the escape hatch and takes the
/// whole workaround out of GeoLibre's hands, as does pinning `JSC_useBBQJIT`
/// instead.
#[cfg(target_os = "linux")]
fn linux_needs_wasm_osr_workaround(cpu_supports_avx: bool, opted_out: bool) -> bool {
    !cpu_supports_avx && !opted_out
}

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
/// so spawned tools do not needlessly inherit GeoLibre's WebKitGTK fontconfig
/// override while an explicit user `FONTCONFIG_FILE` is still forwarded.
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
            out.push(attrs[i..].chars().next().unwrap());
            i += attrs[i..].chars().next().unwrap().len_utf8();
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

/// Resolve an `<include>` target path on disk so we can inspect whether the
/// included file or directory declares any shared `<cachedir>` / `<cache>`
/// elements.
#[cfg(target_os = "linux")]
fn resolve_include_target_path(
    prefix: Option<&str>,
    raw_body: &str,
    base_dir: &Path,
    xdg_config_home: Option<&Path>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    let unescaped = xml_unescape_basic(raw_body.trim());
    if unescaped.is_empty() {
        return None;
    }
    match prefix {
        Some("xdg") => Some(xdg_config_home?.join(&unescaped)),
        None | Some("default") | Some("relative") => {
            if unescaped == "~" {
                Some(home?.to_path_buf())
            } else if let Some(rest) = unescaped.strip_prefix("~/") {
                Some(home?.join(rest))
            } else if unescaped.starts_with('/') {
                Some(PathBuf::from(unescaped))
            } else {
                Some(base_dir.join(unescaped))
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
    xdg_config_home: Option<PathBuf>,
    home: Option<PathBuf>,
    visited: HashSet<PathBuf>,
    outcomes: HashMap<PathBuf, IncludeOutcome>,
    written_mirrors: HashSet<PathBuf>,
    depth: usize,
}

#[cfg(target_os = "linux")]
impl IncludeSanitizeCtx {
    fn new(includes_dir: PathBuf, xdg_config_home: Option<PathBuf>, home: Option<PathBuf>) -> Self {
        Self {
            includes_dir,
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

    fn sanitize_target(&mut self, target: &Path) -> IncludeOutcome {
        if self.depth >= MAX_INCLUDE_DEPTH {
            return IncludeOutcome::Clean;
        }
        let key = fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf());
        if let Some(cached) = self.outcomes.get(&key) {
            return cached.clone();
        }
        if !self.visited.insert(key.clone()) {
            return IncludeOutcome::Clean;
        }
        self.depth += 1;
        let outcome = self.sanitize_target_inner(target);
        self.depth -= 1;
        self.visited.remove(&key);
        self.outcomes.insert(key, outcome.clone());
        outcome
    }

    fn sanitize_target_inner(&mut self, target: &Path) -> IncludeOutcome {
        let Ok(meta) = fs::metadata(target) else {
            return IncludeOutcome::Clean;
        };
        if meta.is_dir() {
            let Ok(entries) = fs::read_dir(target) else {
                return IncludeOutcome::Clean;
            };
            // Fontconfig's FcConfigParseAndLoadDir loads directory entries
            // whose filename starts with an ASCII digit and ends with `.conf`
            // in sorted order.
            let mut conf_files: Vec<(String, PathBuf)> = entries
                .flatten()
                .filter_map(|entry| {
                    let name = entry.file_name().into_string().ok()?;
                    if name.as_bytes().first().is_some_and(u8::is_ascii_digit)
                        && name.ends_with(".conf")
                    {
                        Some((name, entry.path()))
                    } else {
                        None
                    }
                })
                .collect();
            conf_files.sort_by(|a, b| a.0.cmp(&b.0));

            let mut any_dirty = false;
            let mut resolved_paths = Vec::with_capacity(conf_files.len());
            for (_, path) in conf_files {
                match self.sanitize_target(&path) {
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
                IncludeOutcome::ExpandedDir(resolved_paths)
            } else {
                IncludeOutcome::Clean
            }
        } else if meta.is_file() {
            let Ok(xml) = fs::read_to_string(target) else {
                return IncludeOutcome::Clean;
            };
            // Fast path: skip full XML scanning when the file cannot declare a
            // cache location or include another file.
            if !xml.contains("<cachedir") && !xml.contains("<cache") && !xml.contains("<include") {
                return IncludeOutcome::Clean;
            }
            let parent = target.parent().unwrap_or_else(|| Path::new("/etc/fonts"));
            let Some(rewritten) = rewrite_fontconfig_xml(&xml, parent, Some(self)) else {
                return IncludeOutcome::Clean;
            };
            if !rewritten.stripped_cache && !rewritten.sanitized_include {
                return IncludeOutcome::Clean;
            }
            if fs::create_dir_all(&self.includes_dir).is_err() {
                return IncludeOutcome::Clean;
            }
            let mirror = self.mirror_path_for(target);
            if write_if_changed_atomic(&mirror, &rewritten.xml).is_err() {
                return IncludeOutcome::Clean;
            }
            self.written_mirrors.insert(mirror.clone());
            IncludeOutcome::SanitizedFile(mirror)
        } else {
            IncludeOutcome::Clean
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
    mut include_ctx: Option<&mut IncludeSanitizeCtx>,
) -> Option<RewrittenFontconfig> {
    let base_dir_str = base_dir.to_str()?;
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
                                    ctx.xdg_config_home.as_deref(),
                                    ctx.home.as_deref(),
                                ) {
                                    match ctx.sanitize_target(&target_path) {
                                        IncludeOutcome::Clean => {}
                                        IncludeOutcome::SanitizedFile(mirror) => {
                                            if let Some(mirror_str) = mirror.to_str() {
                                                let cleaned_attrs =
                                                    strip_xml_attr(raw_attrs, "prefix");
                                                out.push_str("<include");
                                                out.push_str(&cleaned_attrs);
                                                out.push('>');
                                                out.push_str(&xml_escape(mirror_str));
                                                out.push_str("</include>");
                                                sanitized_include = true;
                                                pos = close_end;
                                                continue;
                                            }
                                        }
                                        IncludeOutcome::ExpandedDir(paths) => {
                                            let cleaned_attrs = strip_xml_attr(raw_attrs, "prefix");
                                            for (idx, item) in paths.iter().enumerate() {
                                                let Some(item_str) = item.to_str() else {
                                                    continue;
                                                };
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
                            let cleaned_attrs = if prefix == Some("relative") {
                                strip_xml_attr(raw_attrs, "prefix")
                            } else {
                                raw_attrs.to_string()
                            };
                            let anchored = anchor_relative_xml_path(base_dir_str, body);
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

    Some(RewrittenFontconfig {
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
///    `~/.cache/fontconfig` (for example `.cache-9 -> .cache-12` symlinks
///    written by Chromium 154+ on distros with older system fontconfig).
/// 2. Anchors relative `<include>` (and `<dir prefix="relative">`) paths to
///    `base_dir` (normally `/etc/fonts`) so distro rules, aliases, hinting,
///    and `~/.config/fontconfig` continue to load unchanged.
/// 3. Injects `<selectfont><rejectfont>` rules for desktop-installed `.woff`
///    and `.woff2` files (such as `fonts-opendyslexic` in `/usr/share/fonts/woff`),
///    plus a `<match target="scan">` fallback assigning a family name to any
///    scanned font pattern that lacks `FC_FAMILY` so Skia's
///    `SkFontMgr_fontconfig::GetFamilyNames()` never spins forever on
///    `FcResultNoMatch`.
/// 4. Points fontconfig at GeoLibre's private `cache_dir`.
///
/// Returns `None` if `system_xml` has no closing `</fontconfig>` tag or if
/// either path is not valid UTF-8.
#[cfg(target_os = "linux")]
fn build_isolated_fontconfig_with_includes(
    system_xml: &str,
    base_dir: &Path,
    cache_dir: &Path,
    include_ctx: Option<&mut IncludeSanitizeCtx>,
) -> Option<String> {
    let cache_dir_str = cache_dir.to_str()?;
    let mut rewritten = rewrite_fontconfig_xml(system_xml, base_dir, include_ctx)?;
    let insert_at = rewritten.last_close_pos?;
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
    Some(rewritten.xml)
}

#[cfg(all(test, target_os = "linux", not(feature = "mas")))]
fn build_isolated_fontconfig(
    system_xml: &str,
    base_dir: &Path,
    cache_dir: &Path,
) -> Option<String> {
    build_isolated_fontconfig_with_includes(system_xml, base_dir, cache_dir, None)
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
/// landed in it.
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
            let _ = fs::remove_dir_all(cache_dir);
        }
        fs::create_dir_all(cache_dir)?;
        let _ = write_if_changed_atomic(&stamp_path, &expected_stamp);
    } else {
        fs::create_dir_all(cache_dir)?;
    }
    Ok(())
}

/// Locate the system `fonts.conf` by searching `FONTCONFIG_PATH` as a
/// colon-separated directory list followed by the fontconfig default
/// (`/etc/fonts`), returning the first directory with a readable `fonts.conf`.
#[cfg(target_os = "linux")]
fn resolve_system_fonts_conf(fontconfig_path: Option<&OsStr>) -> Option<(PathBuf, String)> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(raw_path) = fontconfig_path {
        for dir in std::env::split_paths(raw_path) {
            if !dir.as_os_str().is_empty() && !candidates.contains(&dir) {
                candidates.push(dir);
            }
        }
    }
    let default_dir = PathBuf::from("/etc/fonts");
    if !candidates.contains(&default_dir) {
        candidates.push(default_dir);
    }
    for dir in candidates {
        if let Ok(xml) = fs::read_to_string(dir.join("fonts.conf")) {
            return Some((dir, xml));
        }
    }
    None
}

/// Isolate WebKitGTK from poisoned user fontconfig caches and family-less WOFF
/// fonts (GeoLibre#3911).
///
/// WebKitGTK 2.52+ enumerates installed fonts via Skia's
/// `SkFontMgr_fontconfig::GetFamilyNames()`, which breaks its `FC_FAMILY` loop
/// only on `FcResultNoId` and continues on `FcResultNoMatch`. Two common Linux
/// states trigger an infinite 100% CPU loop (or crash) in `WebKitWebProcess`
/// before the first frame paints, leaving a blank white window:
///
/// 1. `~/.cache/fontconfig` containing `.cache-12` files or backward-compat
///    symlinks (`*.cache-9 -> *.cache-12`) written by newer bundled fontconfig
///    runtimes (Chrome/Brave/Chromium 154+, Electron) on distros shipping older
///    system fontconfig (such as Ubuntu 24.04 / Zorin OS 18.2 with 2.15).
/// 2. Desktop-installed `.woff`/`.woff2` files (such as `fonts-opendyslexic`
///    under `/usr/share/fonts/woff`) or malformed font files whose fontconfig
///    pattern lacks `FC_FAMILY`.
///
/// Unless the user or distributor already set `FONTCONFIG_FILE`, clone the
/// system `fonts.conf` into GeoLibre's own cache directory with a private
/// `<cachedir>`, `.woff`/`.woff2` rejection, and a scan-time fallback family
/// for any remaining family-less font.
#[cfg(target_os = "linux")]
fn prepare_isolated_fontconfig(
    existing_fontconfig_file: Option<&OsStr>,
    fontconfig_path: Option<&OsStr>,
    xdg_cache_home: Option<&OsStr>,
    xdg_config_home: Option<&OsStr>,
    home: Option<&OsStr>,
    fc_version: Option<i32>,
) -> Result<Option<PathBuf>, String> {
    if existing_fontconfig_file.is_some_and(|value| !value.is_empty()) {
        return Ok(None);
    }
    let Some((base_dir, system_xml)) = resolve_system_fonts_conf(fontconfig_path) else {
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
        linux_xdg_config_home(xdg_config_home, home),
        home.filter(|v| !v.is_empty()).map(PathBuf::from),
    );
    let Some(xml) = build_isolated_fontconfig_with_includes(
        &system_xml,
        &base_dir,
        &cache_dir,
        Some(&mut include_ctx),
    ) else {
        return Err(format!(
            "system {} could not be transformed (missing </fontconfig> or non-UTF-8 path)",
            base_dir.join("fonts.conf").display()
        ));
    };
    include_ctx.cleanup_stale_mirrors();
    write_if_changed_atomic(&conf_path, &xml)
        .map_err(|err| format!("failed to write {}: {err}", conf_path.display()))?;
    Ok(Some(conf_path))
}

#[cfg(target_os = "linux")]
fn configure_linux_fontconfig() {
    let existing = std::env::var_os("FONTCONFIG_FILE");
    let fontconfig_path = std::env::var_os("FONTCONFIG_PATH");
    let xdg_cache = std::env::var_os("XDG_CACHE_HOME");
    let xdg_config = std::env::var_os("XDG_CONFIG_HOME");
    let home = std::env::var_os("HOME");
    match prepare_isolated_fontconfig(
        existing.as_deref(),
        fontconfig_path.as_deref(),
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

#[cfg(target_os = "linux")]
pub(crate) fn configure_linux_webkit() {
    configure_linux_fontconfig();
    // WebKitGTK's DMABUF renderer could fail to allocate GBM buffers on older
    // graphics stacks, leaving the Tauri window blank, so it used to be
    // disabled here unconditionally. Disabling it also forces a slow readback
    // compositing path that visibly drops MapLibre pan/zoom FPS, and the
    // allocation bugs are fixed on most current graphics stacks. Nvidia's GBM
    // allocation still fails on current drivers, but WebKitGTK 2.52 added a
    // modern shared-memory fallback that avoids both the blank window and the
    // slow legacy renderer selected by WEBKIT_DISABLE_DMABUF_RENDERER. Keep the
    // legacy escape hatch for older WebKitGTK. An explicit user/distributor
    // value always wins.
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        let webkit_version = unsafe {
            (
                webkit2gtk_sys::webkit_get_major_version(),
                webkit2gtk_sys::webkit_get_minor_version(),
            )
        };
        let prime_offload = std::env::var_os("__NV_PRIME_RENDER_OFFLOAD");
        let glx_vendor = std::env::var_os("__GLX_VENDOR_LIBRARY_NAME");
        let uses_nvidia = webkit_version >= (2, 48)
            && linux_uses_nvidia_renderer(
                Path::new("/sys/class/drm"),
                prime_offload.as_deref(),
                glx_vendor.as_deref(),
            );
        match linux_dmabuf_workaround(webkit_version, uses_nvidia) {
            Some(LinuxDmabufWorkaround::Disable) => {
                std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
            }
            Some(LinuxDmabufWorkaround::ForceShm) => {
                if std::env::var_os("WEBKIT_DMABUF_RENDERER_FORCE_SHM").is_none() {
                    std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "0");
                    std::env::set_var("WEBKIT_DMABUF_RENDERER_FORCE_SHM", "1");
                }
            }
            None => {}
        }
    }
    // WebAssembly tier-up kills the renderer on x86-64 CPUs without AVX
    // (GeoLibre#2087). When a loop inside a WebAssembly function gets hot,
    // JavaScriptCore performs OSR entry into a JIT tier, and that path runs
    // `ctiMasmProbeTrampoline`, which spills xmm0-xmm15 with VEX-encoded
    // `vmovaps` and no runtime AVX check. On a CPU without AVX the first of
    // those instructions raises SIGILL, the WebKitWebProcess dies, and the
    // window stays blank forever with nothing shown to the user. It is an
    // upstream WebKit bug that no GeoLibre code can avoid emitting, and it is
    // reached in normal use because the app runs WebAssembly (DuckDB-WASM,
    // Whitebox) in a worker. All we can do is keep JavaScriptCore off the OSR
    // entry path. WebAssembly still gets baseline-compiled when a function is
    // called repeatedly, so the cost is bounded (a few times slower on repeated
    // calls; a single long-running call with a hot loop stays interpreted)
    // instead of the app being unusable. Verified against WebKitGTK 2.52.6 by
    // breakpointing the trampoline in the web process: with both options off it
    // is never entered, with either one on it still is.
    let cpu_supports_avx = cpu_supports_avx();
    let kept_on = WASM_OSR_ENTRY_JSC_OPTIONS
        .into_iter()
        .find(|option| std::env::var_os(option).is_some_and(|value| !jsc_option_is_off(&value)));
    if linux_needs_wasm_osr_workaround(cpu_supports_avx, kept_on.is_some()) {
        for option in WASM_OSR_ENTRY_JSC_OPTIONS {
            if std::env::var_os(option).is_none() {
                std::env::set_var(option, "false");
            }
        }
        eprintln!(
            "GeoLibre: this CPU has no AVX, so WebAssembly tier-up would crash the WebKit \
             renderer (see GeoLibre issue 2087). {} are off to keep the app running; \
             WebAssembly-heavy work will be slower.",
            WASM_OSR_ENTRY_JSC_OPTIONS.join(" and ")
        );
    } else if !cpu_supports_avx {
        if let Some(option) = kept_on {
            eprintln!(
                "GeoLibre: this CPU has no AVX, but {option} is set to keep WebAssembly tier-up \
                 on, so the workaround for GeoLibre issue 2087 was left alone. The renderer can \
                 still die with SIGILL unless {} are both off.",
                WASM_OSR_ENTRY_JSC_OPTIONS.join(" and ")
            );
        }
    }

    // Prefer portal-backed native dialogs on Linux. This avoids GTK/GIO file
    // metadata warnings that can appear around file and folder pickers.
    if std::env::var_os("GTK_USE_PORTAL").is_none() {
        std::env::set_var("GTK_USE_PORTAL", "1");
    }
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn configure_linux_webkit() {}

#[cfg(all(test, target_os = "linux", not(feature = "mas")))]
mod tests {
    use super::{
        build_isolated_fontconfig, cpu_supports_avx, fontconfig_version, jsc_option_is_off,
        linux_dmabuf_workaround, linux_fontconfig_root, linux_needs_wasm_osr_workaround,
        linux_uses_nvidia_renderer, nvidia_is_primary_gpu, parse_cache_version_suffix,
        prepare_isolated_fontconfig, private_cache_is_poisoned, sanitize_private_fontconfig_cache,
        write_if_changed_atomic, LinuxDmabufWorkaround, WASM_OSR_ENTRY_JSC_OPTIONS,
    };
    use crate::test_support::ScratchDir;
    use std::ffi::OsStr;
    use std::path::{Path, PathBuf};

    #[cfg(all(target_os = "linux", not(feature = "mas")))]
    #[test]
    fn detects_primary_nvidia_gpu() {
        let root = ScratchDir::new("nvidia-primary");
        let device = root.path().join("card0/device");
        std::fs::create_dir_all(&device).unwrap();
        std::fs::write(device.join("vendor"), "0x10de\n").unwrap();
        std::fs::write(device.join("boot_vga"), "1\n").unwrap();
        std::os::unix::fs::symlink("/sys/bus/pci/drivers/nvidia", device.join("driver")).unwrap();

        assert!(nvidia_is_primary_gpu(root.path()));
    }

    #[cfg(all(target_os = "linux", not(feature = "mas")))]
    #[test]
    fn ignores_secondary_nvidia_gpu() {
        let root = ScratchDir::new("nvidia-secondary");
        let device = root.path().join("card1/device");
        std::fs::create_dir_all(&device).unwrap();
        std::fs::write(device.join("vendor"), "0x10de\n").unwrap();
        std::fs::write(device.join("boot_vga"), "0\n").unwrap();
        std::os::unix::fs::symlink("/sys/bus/pci/drivers/nvidia", device.join("driver")).unwrap();

        assert!(!nvidia_is_primary_gpu(root.path()));
    }

    #[cfg(all(target_os = "linux", not(feature = "mas")))]
    #[test]
    fn ignores_primary_nvidia_gpu_using_nouveau() {
        let root = ScratchDir::new("nouveau-primary");
        let device = root.path().join("card0/device");
        std::fs::create_dir_all(&device).unwrap();
        std::fs::write(device.join("vendor"), "0x10de\n").unwrap();
        std::fs::write(device.join("boot_vga"), "1\n").unwrap();
        std::os::unix::fs::symlink("/sys/bus/pci/drivers/nouveau", device.join("driver")).unwrap();

        assert!(!nvidia_is_primary_gpu(root.path()));
    }

    #[cfg(all(target_os = "linux", not(feature = "mas")))]
    #[test]
    fn detects_explicit_nvidia_renderer_environment() {
        let root = ScratchDir::new("nvidia-renderer-env");

        assert!(linux_uses_nvidia_renderer(
            root.path(),
            Some(OsStr::new("1")),
            None,
        ));
        assert!(linux_uses_nvidia_renderer(
            root.path(),
            None,
            Some(OsStr::new("NVIDIA")),
        ));
        assert!(!linux_uses_nvidia_renderer(
            root.path(),
            Some(OsStr::new("0")),
            Some(OsStr::new("mesa")),
        ));
    }

    #[cfg(all(target_os = "linux", not(feature = "mas")))]
    #[test]
    fn selects_modern_shm_fallback_for_current_nvidia_webkitgtk() {
        assert_eq!(
            linux_dmabuf_workaround((2, 47), false),
            Some(LinuxDmabufWorkaround::Disable)
        );
        assert_eq!(
            linux_dmabuf_workaround((2, 51), true),
            Some(LinuxDmabufWorkaround::Disable)
        );
        assert_eq!(
            linux_dmabuf_workaround((2, 52), true),
            Some(LinuxDmabufWorkaround::ForceShm)
        );
        assert_eq!(linux_dmabuf_workaround((2, 52), false), None);
    }

    // Regression for issue #2087: on an x86-64 CPU without AVX, WebKitGTK's
    // WebAssembly OSR entry runs an unconditionally AVX trampoline and takes
    // the renderer down with SIGILL, so both options have to be pinned off.
    #[cfg(all(target_os = "linux", not(feature = "mas")))]
    #[test]
    fn disables_wasm_osr_entry_only_without_avx() {
        assert!(linux_needs_wasm_osr_workaround(false, false));
        assert!(!linux_needs_wasm_osr_workaround(true, false));
    }

    // Turning either option back on is the escape hatch, and it takes the whole
    // pair out of GeoLibre's hands: half the workaround costs WebAssembly
    // performance without saving the renderer.
    #[cfg(all(target_os = "linux", not(feature = "mas")))]
    #[test]
    fn keeps_an_explicit_wasm_osr_setting() {
        assert!(!linux_needs_wasm_osr_workaround(false, true));
        assert!(!linux_needs_wasm_osr_workaround(true, true));
    }

    // An option someone already turned off is not an opt-out, so the other half
    // of the pair still gets applied. Which values count as off is
    // JavaScriptCore's rule, verified against WebKitGTK 2.52.6: `false` and
    // `no` in any case, and `0`, disable an option; `true`, `yes` and `1` turn
    // it on; and a value it cannot parse leaves the default, which for both of
    // these options is on.
    #[cfg(all(target_os = "linux", not(feature = "mas")))]
    #[test]
    fn reads_wasm_osr_values_the_way_javascriptcore_does() {
        for off in ["false", "FALSE", "False", "no", "NO", "No", "0"] {
            assert!(jsc_option_is_off(OsStr::new(off)), "{off}");
        }
        for on in ["true", "TRUE", "1", "yes", "YES", "garbage", ""] {
            assert!(!jsc_option_is_off(OsStr::new(on)), "{on}");
        }
    }

    // Both options are needed: with either one left on, the web process still
    // enters the trampoline (measured on WebKitGTK 2.52.6). They are read by
    // JavaScriptCore straight out of the environment, so the names carry the
    // `JSC_` prefix.
    #[cfg(all(target_os = "linux", not(feature = "mas")))]
    #[test]
    fn pins_both_javascriptcore_wasm_osr_options() {
        assert_eq!(
            WASM_OSR_ENTRY_JSC_OPTIONS,
            ["JSC_useWasmOSR", "JSC_useBBQTierUpChecks"]
        );
    }

    // Every architecture other than x86 skips the workaround, and the x86
    // answer has to come from the running CPU rather than from build flags.
    #[cfg(all(target_os = "linux", not(feature = "mas")))]
    #[test]
    fn reports_avx_support_for_this_cpu() {
        let supported = cpu_supports_avx();
        if !cfg!(any(target_arch = "x86", target_arch = "x86_64")) {
            assert!(supported);
            return;
        }
        // Cross-check against the kernel where it reports the flags. A
        // hypervisor can mask them, and a restricted /proc need not carry a
        // `flags` line at all, so a missing line means "nothing to compare",
        // not a failure.
        let cpuinfo = std::fs::read_to_string("/proc/cpuinfo").unwrap_or_default();
        let mut flag_lines = cpuinfo.lines().filter(|line| line.starts_with("flags"));
        if let Some(flags) = flag_lines.next() {
            assert_eq!(
                supported,
                flags.split_whitespace().any(|flag| flag == "avx")
            );
        }
    }

    // Regression for issue #3911: resolve GeoLibre's isolated fontconfig root
    // per the XDG Base Directory specification (absolute XDG_CACHE_HOME wins;
    // relative XDG_CACHE_HOME falls back to $HOME/.cache).
    #[cfg(all(target_os = "linux", not(feature = "mas")))]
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
    #[cfg(all(target_os = "linux", not(feature = "mas")))]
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

    #[cfg(all(target_os = "linux", not(feature = "mas")))]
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

    #[cfg(all(target_os = "linux", not(feature = "mas")))]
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
    #[cfg(all(target_os = "linux", not(feature = "mas")))]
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

    #[cfg(all(target_os = "linux", not(feature = "mas")))]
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

    #[cfg(all(target_os = "linux", not(feature = "mas")))]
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

    #[cfg(all(target_os = "linux", not(feature = "mas")))]
    #[test]
    fn reports_linked_fontconfig_version() {
        assert!(fontconfig_version().is_some_and(|version| version >= 20000));
    }

    #[cfg(all(target_os = "linux", not(feature = "mas")))]
    #[test]
    fn transforms_real_system_fonts_conf_when_present() {
        let Ok(system_xml) = std::fs::read_to_string("/etc/fonts/fonts.conf") else {
            return;
        };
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

    #[cfg(all(target_os = "linux", not(feature = "mas")))]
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

    #[cfg(all(target_os = "linux", not(feature = "mas")))]
    #[test]
    fn prepare_isolated_fontconfig_respects_explicit_override_and_provisions_when_unset() {
        let dir = ScratchDir::new("fc-prepare-e2e");
        let etc_fonts = dir.path().join("etc-fonts");
        let xdg_cache = dir.path().join("xdg-cache");
        std::fs::create_dir_all(&etc_fonts).unwrap();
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

    #[cfg(all(target_os = "linux", not(feature = "mas")))]
    #[test]
    fn resolves_colon_separated_fontconfig_path_and_sanitizes_included_cachedirs() {
        let dir = ScratchDir::new("fc-path-and-includes");
        let missing_dir = dir.path().join("first-without-fonts-conf");
        let etc_fonts = dir.path().join("second-etc-fonts");
        let conf_d = etc_fonts.join("conf.d");
        let xdg_cache = dir.path().join("xdg-cache");
        let xdg_config = dir.path().join("xdg-config");
        let user_fc_dir = xdg_config.join("fontconfig");
        std::fs::create_dir_all(&missing_dir).unwrap();
        std::fs::create_dir_all(&conf_d).unwrap();
        std::fs::create_dir_all(&user_fc_dir).unwrap();

        std::fs::write(
            etc_fonts.join("fonts.conf"),
            "<?xml version=\"1.0\"?>\n<fontconfig>\n  <dir>/usr/share/fonts</dir>\n  <include ignore_missing=\"yes\">conf.d</include>\n  <cachedir>/var/cache/fontconfig</cachedir>\n</fontconfig>\n",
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

        // Colon-separated FONTCONFIG_PATH: first entry has no fonts.conf, second entry does.
        let search_path = std::env::join_paths([&missing_dir, &etc_fonts]).unwrap();
        let conf_path = prepare_isolated_fontconfig(
            None,
            Some(search_path.as_os_str()),
            Some(xdg_cache.as_os_str()),
            Some(xdg_config.as_os_str()),
            None,
            Some(21500),
        )
        .expect("should succeed")
        .expect("should provision isolated fonts.conf");

        let root_xml = std::fs::read_to_string(&conf_path).unwrap();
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

    // Live regression test for issue #3911: verifies against the real `fc-list`
    // binary that our generated fonts.conf excludes desktop `.woff`/`.woff2`
    // files AND that the `<test name="family" qual="all" compare="eq"><string></string></test>`
    // rule actually fires on a family-less scanned font pattern while leaving
    // normal fonts untouched.
    #[cfg(all(target_os = "linux", not(feature = "mas")))]
    #[test]
    fn live_fc_list_verifies_woff_rejection_and_missing_family_fallback() {
        let Ok(list_out) = std::process::Command::new("fc-list")
            .args([":", "file"])
            .output()
        else {
            return;
        };
        if !list_out.status.success() {
            return;
        }
        let stdout = String::from_utf8_lossy(&list_out.stdout);
        let Some(sample_ttf) = stdout
            .lines()
            .filter_map(|line| line.split(':').next())
            .map(str::trim)
            .find(|path| path.ends_with(".ttf") && Path::new(path).is_file())
        else {
            return;
        };

        let dir = ScratchDir::new("fc-live-verify");
        let fonts_dir = dir.path().join("fonts");
        let cache_dir = dir.path().join("cache");
        std::fs::create_dir_all(&fonts_dir).unwrap();
        std::fs::create_dir_all(&cache_dir).unwrap();
        std::fs::copy(sample_ttf, fonts_dir.join("normal.ttf")).unwrap();
        std::fs::copy(sample_ttf, fonts_dir.join("no_family.ttf")).unwrap();
        std::fs::copy(sample_ttf, fonts_dir.join("ignored.woff")).unwrap();
        std::fs::copy(sample_ttf, fonts_dir.join("ignored.woff2")).unwrap();

        let base_xml = format!(
            "<?xml version=\"1.0\"?>\n\
             <!DOCTYPE fontconfig SYSTEM \"urn:fontconfig:fonts.dtd\">\n\
             <fontconfig>\n\
               <dir>{}</dir>\n\
               <match target=\"scan\">\n\
                 <test name=\"file\" compare=\"contains\"><string>no_family.ttf</string></test>\n\
                 <edit name=\"family\" mode=\"delete_all\"/>\n\
               </match>\n\
             </fontconfig>\n",
            fonts_dir.display()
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
