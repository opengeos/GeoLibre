//! Bounded local vector file reads, GeoJSON/TopoJSON envelope validation,
//! atomic GeoJSON write-back, and the FIFO per-path async write queue.

use super::paths::{
    current_user_home_dir, has_allowed_local_vector_extension, is_allowed_local_vector_path,
    is_in_sensitive_runtime_dir, is_safe_absolute_path, is_unc_resolved_path,
};
use crate::fs_util;
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex as StdMutex, OnceLock};
use std::time::Duration;

/// Maximum time a GeoJSON save waits on `fs::canonicalize` while holding the
/// FIFO resolution gate, so a stalled/disconnected mount cannot block saves to
/// unrelated local files indefinitely.
const GEOJSON_PATH_RESOLVE_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) struct GeoOrTopoJsonEnvelope {
    kind: String,
}

impl<'de> serde::Deserialize<'de> for GeoOrTopoJsonEnvelope {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct MapVisitor;

        impl<'de> serde::de::Visitor<'de> for MapVisitor {
            type Value = GeoOrTopoJsonEnvelope;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a GeoJSON or TopoJSON object")
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                let mut kind: Option<String> = None;
                while let Some(key) = map.next_key::<String>()? {
                    if key == "type" {
                        if kind.is_some() {
                            return Err(serde::de::Error::duplicate_field("type"));
                        }
                        kind = Some(map.next_value()?);
                    } else {
                        let _ = map.next_value::<serde::de::IgnoredAny>()?;
                    }
                }
                let kind = kind.ok_or_else(|| serde::de::Error::missing_field("type"))?;
                Ok(GeoOrTopoJsonEnvelope { kind })
            }
        }

        deserializer.deserialize_map(MapVisitor)
    }
}

/// Whether `bytes` parse as a JSON object whose top-level `"type"` is a valid
/// GeoJSON or TopoJSON object type (a leading UTF-8 BOM is allowed).
pub(super) fn is_geojson_or_topojson(bytes: &[u8]) -> bool {
    let bytes = bytes
        .strip_prefix(b"\xEF\xBB\xBF".as_slice())
        .unwrap_or(bytes);
    serde_json::from_slice::<GeoOrTopoJsonEnvelope>(bytes)
        .ok()
        .is_some_and(|envelope| {
            matches!(
                envelope.kind.as_str(),
                "FeatureCollection"
                    | "Feature"
                    | "Topology"
                    | "Point"
                    | "MultiPoint"
                    | "LineString"
                    | "MultiLineString"
                    | "Polygon"
                    | "MultiPolygon"
                    | "GeometryCollection"
            )
        })
}

/// Read a local file's raw bytes so a project's file-referenced vector layers
/// can be re-read when the project is reopened.
///
/// On reopen, a layer saved as a file reference carries only its absolute
/// `sourcePath` (stored in the `.geolibre.json`); that path was never picked or
/// dropped this session, so it sits outside the `fs` plugin's runtime scope and
/// the JS `readFile`/`readTextFile` reject it. This reads the file directly,
/// mirroring `read_project_file` (which bypasses the same scope to read the
/// project file itself). The path is validated here by
/// `is_allowed_local_vector_path` (absolute, no `..` traversal, known vector
/// extension) and canonicalized so symlinks cannot redirect the read to
/// arbitrary files or network shares. Bytes are returned as a raw IPC response
/// (an `ArrayBuffer` on the JS side) so a large GeoJSON does not pay the cost
/// of a JSON number array.
pub(super) fn read_local_file_bounded(path: &str, max_bytes: u64) -> Result<Vec<u8>, String> {
    let home_dir = current_user_home_dir();
    read_local_file_bounded_with_home(path, max_bytes, home_dir.as_deref())
}

pub(super) fn read_local_file_bounded_with_home(
    path: &str,
    max_bytes: u64,
    home_dir: Option<&Path>,
) -> Result<Vec<u8>, String> {
    if !is_allowed_local_vector_path(path) {
        return Err(format!(
            "Refusing to read \"{path}\": not an absolute local vector file path"
        ));
    }
    let canonical =
        fs::canonicalize(path).map_err(|error| format!("Could not read local file: {error}"))?;
    let resolved = canonical.to_string_lossy();
    if is_unc_resolved_path(&resolved) {
        return Err(format!(
            "Refusing to read \"{path}\": resolves to a network path"
        ));
    }
    if !has_allowed_local_vector_extension(&resolved) {
        return Err(format!(
            "Refusing to read \"{path}\": resolves to a non-vector file"
        ));
    }
    if !canonical.is_file() {
        return Err(format!("Refusing to read \"{path}\": not a file"));
    }
    let is_bare_json = resolved.to_ascii_lowercase().ends_with(".json");
    if is_bare_json && is_in_sensitive_runtime_dir(&canonical, home_dir) {
        return Err(format!(
            "Refusing to read \"{path}\": path is inside a restricted runtime directory"
        ));
    }
    let bytes = fs_util::read_file_bounded(&canonical, max_bytes)
        .map_err(|error| format!("Could not read local file: {error}"))?;
    if is_bare_json && !is_geojson_or_topojson(&bytes) {
        return Err(format!(
            "Refusing to read \"{path}\": .json file is not valid GeoJSON or TopoJSON"
        ));
    }
    Ok(bytes)
}

/// Whether `path` names a GeoJSON file the attribute write-back may overwrite:
/// an absolute local path (see `is_safe_absolute_path`) ending in `.geojson` or
/// `.json`, excluding `.geolibre.json` project files.
pub(super) fn is_allowed_geojson_write_path(path: &str) -> bool {
    if !is_safe_absolute_path(path) {
        return false;
    }
    let lower = path.to_ascii_lowercase();
    (lower.ends_with(".geojson") || lower.ends_with(".json")) && !lower.ends_with(".geolibre.json")
}

/// Validates any JSON value (numeric range, UTF-8 escapes, recursion depth)
/// without allocating a DOM tree. Unlike `serde::de::IgnoredAny`, this calls
/// `deserialize_any` so out-of-range numbers such as `1e400` are still rejected,
/// matching `serde_json::Value`.
struct ValidatingDiscard;

impl<'de> serde::Deserialize<'de> for ValidatingDiscard {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;

        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = ValidatingDiscard;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("any valid JSON value")
            }

            fn visit_bool<E>(self, _value: bool) -> Result<Self::Value, E> {
                Ok(ValidatingDiscard)
            }

            fn visit_i64<E>(self, _value: i64) -> Result<Self::Value, E> {
                Ok(ValidatingDiscard)
            }

            fn visit_u64<E>(self, _value: u64) -> Result<Self::Value, E> {
                Ok(ValidatingDiscard)
            }

            fn visit_f64<E>(self, _value: f64) -> Result<Self::Value, E> {
                Ok(ValidatingDiscard)
            }

            fn visit_str<E>(self, _value: &str) -> Result<Self::Value, E> {
                Ok(ValidatingDiscard)
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(ValidatingDiscard)
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<Self::Value, A::Error> {
                while seq.next_element::<ValidatingDiscard>()?.is_some() {}
                Ok(ValidatingDiscard)
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                while map
                    .next_entry::<ValidatingDiscard, ValidatingDiscard>()?
                    .is_some()
                {}
                Ok(ValidatingDiscard)
            }
        }

        deserializer.deserialize_any(Visitor)
    }
}

/// Deserializes any valid JSON value and returns whether it is a string equal
/// to `self.0`, preserving `serde_json::Value`'s validation and last-wins
/// duplicate-key semantics without allocating.
struct IsExactStr<'a>(&'a str);

impl<'de> serde::de::DeserializeSeed<'de> for IsExactStr<'_> {
    type Value = bool;

    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<bool, D::Error> {
        struct Visitor<'a>(&'a str);

        impl<'de> serde::de::Visitor<'de> for Visitor<'_> {
            type Value = bool;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("any valid JSON value")
            }

            fn visit_bool<E>(self, _value: bool) -> Result<bool, E> {
                Ok(false)
            }

            fn visit_i64<E>(self, _value: i64) -> Result<bool, E> {
                Ok(false)
            }

            fn visit_u64<E>(self, _value: u64) -> Result<bool, E> {
                Ok(false)
            }

            fn visit_f64<E>(self, _value: f64) -> Result<bool, E> {
                Ok(false)
            }

            fn visit_str<E>(self, value: &str) -> Result<bool, E> {
                Ok(value == self.0)
            }

            fn visit_unit<E>(self) -> Result<bool, E> {
                Ok(false)
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<bool, A::Error> {
                while seq.next_element::<ValidatingDiscard>()?.is_some() {}
                Ok(false)
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<bool, A::Error> {
                while map
                    .next_entry::<ValidatingDiscard, ValidatingDiscard>()?
                    .is_some()
                {}
                Ok(false)
            }
        }

        deserializer.deserialize_any(Visitor(self.0))
    }
}

enum FeatureField {
    Type,
    Ignore,
}

impl<'de> serde::Deserialize<'de> for FeatureField {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;

        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = FeatureField;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a Feature object key")
            }

            fn visit_str<E: serde::de::Error>(self, value: &str) -> Result<Self::Value, E> {
                Ok(if value == "type" {
                    FeatureField::Type
                } else {
                    FeatureField::Ignore
                })
            }
        }

        deserializer.deserialize_identifier(Visitor)
    }
}

/// Validates any JSON element inside `"features"` and reports whether it is an
/// object whose final `"type"` key is the string `"Feature"`.
struct MaybeFeature(bool);

impl<'de> serde::Deserialize<'de> for MaybeFeature {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;

        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = MaybeFeature;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("any valid JSON value")
            }

            fn visit_bool<E>(self, _value: bool) -> Result<Self::Value, E> {
                Ok(MaybeFeature(false))
            }

            fn visit_i64<E>(self, _value: i64) -> Result<Self::Value, E> {
                Ok(MaybeFeature(false))
            }

            fn visit_u64<E>(self, _value: u64) -> Result<Self::Value, E> {
                Ok(MaybeFeature(false))
            }

            fn visit_f64<E>(self, _value: f64) -> Result<Self::Value, E> {
                Ok(MaybeFeature(false))
            }

            fn visit_str<E>(self, _value: &str) -> Result<Self::Value, E> {
                Ok(MaybeFeature(false))
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(MaybeFeature(false))
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<Self::Value, A::Error> {
                while seq.next_element::<ValidatingDiscard>()?.is_some() {}
                Ok(MaybeFeature(false))
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                let mut is_feature = false;
                while let Some(key) = map.next_key::<FeatureField>()? {
                    match key {
                        FeatureField::Type => {
                            is_feature = map.next_value_seed(IsExactStr("Feature"))?;
                        }
                        FeatureField::Ignore => {
                            let _ = map.next_value::<ValidatingDiscard>()?;
                        }
                    }
                }
                Ok(MaybeFeature(is_feature))
            }
        }

        deserializer.deserialize_any(Visitor)
    }
}

/// Validates any JSON value assigned to `"features"` and reports whether it is
/// an array whose elements are all `Feature` objects.
struct MaybeFeaturesArray(bool);

impl<'de> serde::Deserialize<'de> for MaybeFeaturesArray {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;

        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = MaybeFeaturesArray;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("any valid JSON value")
            }

            fn visit_bool<E>(self, _value: bool) -> Result<Self::Value, E> {
                Ok(MaybeFeaturesArray(false))
            }

            fn visit_i64<E>(self, _value: i64) -> Result<Self::Value, E> {
                Ok(MaybeFeaturesArray(false))
            }

            fn visit_u64<E>(self, _value: u64) -> Result<Self::Value, E> {
                Ok(MaybeFeaturesArray(false))
            }

            fn visit_f64<E>(self, _value: f64) -> Result<Self::Value, E> {
                Ok(MaybeFeaturesArray(false))
            }

            fn visit_str<E>(self, _value: &str) -> Result<Self::Value, E> {
                Ok(MaybeFeaturesArray(false))
            }

            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(MaybeFeaturesArray(false))
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<Self::Value, A::Error> {
                let mut all_features = true;
                while let Some(MaybeFeature(valid)) = seq.next_element::<MaybeFeature>()? {
                    all_features &= valid;
                }
                Ok(MaybeFeaturesArray(all_features))
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                while map
                    .next_entry::<ValidatingDiscard, ValidatingDiscard>()?
                    .is_some()
                {}
                Ok(MaybeFeaturesArray(false))
            }
        }

        deserializer.deserialize_any(Visitor)
    }
}

enum FeatureCollectionField {
    Type,
    Features,
    Ignore,
}

impl<'de> serde::Deserialize<'de> for FeatureCollectionField {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;

        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = FeatureCollectionField;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a FeatureCollection object key")
            }

            fn visit_str<E: serde::de::Error>(self, value: &str) -> Result<Self::Value, E> {
                Ok(match value {
                    "type" => FeatureCollectionField::Type,
                    "features" => FeatureCollectionField::Features,
                    _ => FeatureCollectionField::Ignore,
                })
            }
        }

        deserializer.deserialize_identifier(Visitor)
    }
}

struct GeoJsonFeatureCollectionCheck;

impl<'de> serde::Deserialize<'de> for GeoJsonFeatureCollectionCheck {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct MapVisitor;

        impl<'de> serde::de::Visitor<'de> for MapVisitor {
            type Value = GeoJsonFeatureCollectionCheck;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a GeoJSON FeatureCollection object")
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                let mut is_feature_collection = false;
                let mut has_valid_features = false;
                while let Some(key) = map.next_key::<FeatureCollectionField>()? {
                    match key {
                        FeatureCollectionField::Type => {
                            is_feature_collection =
                                map.next_value_seed(IsExactStr("FeatureCollection"))?;
                        }
                        FeatureCollectionField::Features => {
                            let MaybeFeaturesArray(valid) =
                                map.next_value::<MaybeFeaturesArray>()?;
                            has_valid_features = valid;
                        }
                        FeatureCollectionField::Ignore => {
                            let _ = map.next_value::<ValidatingDiscard>()?;
                        }
                    }
                }
                if !is_feature_collection {
                    return Err(serde::de::Error::custom(
                        "expected GeoJSON type \"FeatureCollection\"",
                    ));
                }
                if !has_valid_features {
                    return Err(serde::de::Error::custom(
                        "expected GeoJSON features array of Feature objects",
                    ));
                }
                Ok(GeoJsonFeatureCollectionCheck)
            }
        }

        deserializer.deserialize_map(MapVisitor)
    }
}

/// Whether `bytes` parse as a JSON object whose `type` is `FeatureCollection`
/// and whose `features` is an array of `Feature` objects (a leading UTF-8
/// byte-order mark is allowed).
pub(super) fn is_geojson_feature_collection(bytes: &[u8]) -> bool {
    let bytes = bytes
        .strip_prefix(b"\xEF\xBB\xBF".as_slice())
        .unwrap_or(bytes);
    serde_json::from_slice::<GeoJsonFeatureCollectionCheck>(bytes).is_ok()
}

/// Overwrite an existing local GeoJSON file with edited contents, for Layer
/// actions > Save edits to source file (GeoLibre#2439).
///
/// A GeoJSON rewrite needs no GeoPandas, so it no longer goes through the
/// optional Python sidecar, which is not running unless something started it:
/// the save used to fail with a connection error and leave the file unchanged.
/// Like `read_local_file`, this bypasses the `fs` plugin's runtime scope, which
/// does not cover a path dropped onto the map or restored with a project. The
/// guard is narrower than a read's: the file must already exist (write-back
/// replaces a layer's own source, never creates a file), and the canonical
/// path is re-checked so a symlink cannot redirect the write. Because `.json` is
/// a common GeoJSON extension but also a common config format, both the file
/// being replaced and the new contents must be GeoJSON FeatureCollections, so
/// the command cannot clobber arbitrary JSON. The contents go to a temporary
/// file beside the target, which takes the target's permissions and is renamed
/// over it, so a failed write never leaves the source half-written.
#[cfg(test)]
pub(super) fn write_local_geojson_file_bounded(
    path: &str,
    contents: &str,
    max_bytes: u64,
) -> Result<(), String> {
    write_local_geojson_file_bounded_resolved(path, None, contents, max_bytes)
}

pub(super) fn write_local_geojson_file_bounded_resolved(
    path: &str,
    pre_resolved: Option<&Path>,
    contents: &str,
    max_bytes: u64,
) -> Result<(), String> {
    if !is_allowed_geojson_write_path(path) {
        return Err(format!(
            "Refusing to write \"{path}\": not an absolute local GeoJSON file path"
        ));
    }
    if contents.len() as u64 > max_bytes {
        return Err(format!(
            "Refusing to write \"{path}\": edited GeoJSON exceeds the {max_bytes}-byte size limit"
        ));
    }
    let canonical = match pre_resolved {
        Some(resolved) => resolved.to_path_buf(),
        None => fs::canonicalize(path)
            .map_err(|error| format!("Could not save to source file: {error}"))?,
    };
    // The full `is_safe_absolute_path` guard can't be re-run on the resolved
    // path, because `canonicalize` yields a `\\?\C:\…` verbatim path on
    // Windows that it would reject. Re-check the parts a symlink or junction
    // could change: the extension, and that it stays off network shares.
    let resolved = canonical.to_string_lossy().to_ascii_lowercase();
    if is_unc_resolved_path(&resolved) {
        return Err(format!(
            "Refusing to write \"{path}\": resolves to a network path"
        ));
    }
    if !((resolved.ends_with(".geojson") || resolved.ends_with(".json"))
        && !resolved.ends_with(".geolibre.json"))
    {
        return Err(format!(
            "Refusing to write \"{path}\": resolves to a non-GeoJSON file"
        ));
    }
    if !canonical.is_file() {
        return Err(format!("Refusing to write \"{path}\": not a file"));
    }
    if !is_geojson_feature_collection(contents.as_bytes()) {
        return Err(
            "Refusing to write: the edited layer is not a GeoJSON FeatureCollection".into(),
        );
    }
    let existing = fs_util::read_file_bounded(&canonical, max_bytes)
        .map_err(|error| format!("Could not save to source file: {error}"))?;
    if !is_geojson_feature_collection(&existing) {
        return Err(format!(
            "Refusing to write \"{path}\": the file is not a GeoJSON FeatureCollection"
        ));
    }
    let permissions = fs::metadata(&canonical)
        .map_err(|error| format!("Could not save to source file: {error}"))?
        .permissions();
    fs_util::write_file_atomic(
        &canonical,
        contents.as_bytes(),
        fs_util::AtomicWriteOptions {
            create_parents: false,
            owner_only_unix: true,
            sync: true,
            preserve_permissions: Some(permissions),
        },
    )
    .map_err(|error| format!("Could not save to source file: {error}"))?;
    Ok(())
}

pub(super) struct GeoJsonWriteQueueGuard {
    pub(super) key: String,
}

pub(super) fn release_geojson_write_key_locked(
    map: &mut HashMap<String, VecDeque<tokio::sync::oneshot::Sender<()>>>,
    key: &str,
) {
    if let Some(waiters) = map.get_mut(key) {
        while let Some(next) = waiters.pop_front() {
            if next.send(()).is_ok() {
                return;
            }
        }
        map.remove(key);
    }
}

impl Drop for GeoJsonWriteQueueGuard {
    fn drop(&mut self) {
        let mut map = geojson_write_locks()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        release_geojson_write_key_locked(&mut map, &self.key);
    }
}

/// Ensures that if a queued waiter is cancelled after receiving ownership from
/// the previous holder (before constructing [`GeoJsonWriteQueueGuard`]), it
/// immediately hands ownership off to the next waiter instead of leaking the
/// lock entry.
pub(super) struct PendingGeoJsonWriteWaiter {
    pub(super) key: String,
    pub(super) rx: Option<tokio::sync::oneshot::Receiver<()>>,
}

impl Drop for PendingGeoJsonWriteWaiter {
    fn drop(&mut self) {
        if let Some(mut rx) = self.rx.take() {
            let mut map = geojson_write_locks()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            rx.close();
            if rx.try_recv().is_ok() {
                release_geojson_write_key_locked(&mut map, &self.key);
            }
        }
    }
}

pub(super) fn geojson_write_resolve_gate() -> &'static tokio::sync::Mutex<()> {
    static GATE: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    GATE.get_or_init(|| tokio::sync::Mutex::new(()))
}

pub(super) fn geojson_write_locks(
) -> &'static StdMutex<HashMap<String, VecDeque<tokio::sync::oneshot::Sender<()>>>> {
    static LOCKS: OnceLock<StdMutex<HashMap<String, VecDeque<tokio::sync::oneshot::Sender<()>>>>> =
        OnceLock::new();
    LOCKS.get_or_init(|| StdMutex::new(HashMap::new()))
}

pub(super) fn resolve_geojson_write_target(path: &str) -> (String, Option<PathBuf>) {
    // Only invoke fs::canonicalize on safe local absolute paths so a direct UNC
    // input path does not trigger SMB network I/O before
    // write_local_geojson_file_bounded_resolved rejects it.
    let safe_local = is_safe_absolute_path(path) && !is_unc_resolved_path(path);
    let pre_resolved = if safe_local {
        fs::canonicalize(path).ok()
    } else {
        None
    };
    let resolved = pre_resolved
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned())
        .or_else(|| {
            if safe_local {
                let p = Path::new(path);
                let parent = p.parent().and_then(|dir| fs::canonicalize(dir).ok())?;
                let name = p.file_name()?;
                Some(parent.join(name).to_string_lossy().into_owned())
            } else {
                None
            }
        })
        .unwrap_or_else(|| path.to_string());
    let normalized = resolved.replace('\\', "/");
    #[cfg(windows)]
    let key = normalized.to_ascii_lowercase();
    #[cfg(not(windows))]
    let key = normalized;
    (key, pre_resolved)
}

#[cfg(test)]
pub(super) fn geojson_write_lock_key(path: &str) -> String {
    resolve_geojson_write_target(path).0
}

/// Acquire a per-path FIFO lock in invocation order before dispatching the
/// blocking GeoJSON write, so an earlier save can never overwrite a later save.
/// Path canonicalization runs inside `spawn_blocking` under a bounded-timeout
/// FIFO gate so Tokio async workers never perform blocking filesystem I/O and
/// a stalled mount cannot block saves to unrelated files indefinitely.
pub(super) async fn lock_geojson_write_path(
    path: &str,
) -> Result<(GeoJsonWriteQueueGuard, Option<PathBuf>), String> {
    let owned_path = path.to_string();
    let (key, pre_resolved, pending_rx) = {
        let _resolve_order = geojson_write_resolve_gate().lock().await;
        let (key, pre_resolved) = tokio::time::timeout(
            GEOJSON_PATH_RESOLVE_TIMEOUT,
            tauri::async_runtime::spawn_blocking(move || resolve_geojson_write_target(&owned_path)),
        )
        .await
        .map_err(|_| format!("Timed out resolving local GeoJSON path \"{path}\" before saving."))?
        .map_err(|error| format!("Could not resolve local GeoJSON path \"{path}\": {error}"))?;
        let pending_rx = {
            let mut map = geojson_write_locks()
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(waiters) = map.get_mut(&key) {
                let (tx, rx) = tokio::sync::oneshot::channel();
                waiters.push_back(tx);
                Some(rx)
            } else {
                map.insert(key.clone(), VecDeque::new());
                None
            }
        };
        (key, pre_resolved, pending_rx)
    };
    if let Some(rx) = pending_rx {
        let mut waiter = PendingGeoJsonWriteWaiter {
            key: key.clone(),
            rx: Some(rx),
        };
        if let Some(rx) = waiter.rx.as_mut() {
            let _ = rx.await;
        }
        // Ownership has been transferred to us; disarm the pending-waiter guard
        // before handing off to `GeoJsonWriteQueueGuard`.
        waiter.rx = None;
    }
    Ok((GeoJsonWriteQueueGuard { key }, pre_resolved))
}

#[cfg(test)]
mod tests {
    use super::is_geojson_feature_collection;

    #[test]
    fn accepts_valid_feature_collections() {
        assert!(is_geojson_feature_collection(
            br#"{"type":"FeatureCollection","features":[]}"#
        ));
        assert!(is_geojson_feature_collection(
            br#"{"features":[{"geometry":{"type":"Point","coordinates":[1,2]},"properties":{"nested":{"a":[1,2,3]}},"type":"Feature"}],"name":"reordered","bbox":[0,0,1,1],"type":"FeatureCollection"}"#
        ));
        // Leading UTF-8 BOM is allowed.
        assert!(is_geojson_feature_collection(
            "\u{feff}{\"type\":\"FeatureCollection\",\"features\":[{\"type\":\"Feature\",\"geometry\":null,\"properties\":{}}]}".as_bytes()
        ));
        // JSON-escaped keys and values still decode cleanly.
        assert!(is_geojson_feature_collection(
            br#"{"\u0074ype":"\u0046eatureCollection","features":[{"type":"\u0046eature","geometry":null,"properties":{}}]}"#
        ));
        // Duplicate keys preserve serde_json::Value last-wins semantics.
        assert!(is_geojson_feature_collection(
            br#"{"type":"Other","type":"FeatureCollection","features":[]}"#
        ));
        assert!(is_geojson_feature_collection(
            br#"{"type":"FeatureCollection","features":[null],"features":[]}"#
        ));
        assert!(is_geojson_feature_collection(
            br#"{"type":"FeatureCollection","features":[{"type":"Point","type":"Feature"}]}"#
        ));
    }

    #[test]
    fn rejects_invalid_or_non_feature_collection_payloads() {
        for payload in [
            br#"{"type":"Feature","geometry":null,"properties":{}}"#.as_slice(),
            br#"{"type":"Point","coordinates":[0,0]}"#.as_slice(),
            br#"{"type":"Topology","objects":{},"arcs":[]}"#.as_slice(),
            br#"{"type":"FeatureCollection"}"#.as_slice(),
            br#"{"features":[]}"#.as_slice(),
            br#"{"type":"FeatureCollection","features":null}"#.as_slice(),
            br#"{"type":"FeatureCollection","features":{}}"#.as_slice(),
            br#"{"type":"FeatureCollection","features":"x"}"#.as_slice(),
            br#"{"type":"FeatureCollection","features":[null]}"#.as_slice(),
            br#"{"type":"FeatureCollection","features":[{}]}"#.as_slice(),
            br#"{"type":"FeatureCollection","features":[{"type":"Point"}]}"#.as_slice(),
            br#"{"type":"FeatureCollection","features":[{"type":123}]}"#.as_slice(),
            br#"{"type":"FeatureCollection","features":[{"type":"Feature"},{"type":"Other"}]}"#
                .as_slice(),
            // Duplicate keys where the final value is invalid must be rejected.
            br#"{"type":"FeatureCollection","features":[],"type":"Other"}"#.as_slice(),
            br#"{"type":"FeatureCollection","features":[],"features":[null]}"#.as_slice(),
            br#"{"type":"FeatureCollection","features":[{"type":"Feature","type":"Point"}]}"#
                .as_slice(),
            // Out-of-range numbers inside skipped properties/metadata must still be rejected,
            // matching serde_json::Value so saving cannot turn them into null.
            br#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"x":1e400},"geometry":null}]}"#
                .as_slice(),
            br#"{"type":"FeatureCollection","extra":1e400,"features":[]}"#.as_slice(),
            br#"{"type":1e400,"type":"FeatureCollection","features":[]}"#.as_slice(),
            br#"[]"#.as_slice(),
            br#"null"#.as_slice(),
            br#"not json"#.as_slice(),
            br#"{"type":"FeatureCollection","features":[]} trailing"#.as_slice(),
        ] {
            assert!(
                !is_geojson_feature_collection(payload),
                "expected rejection for: {}",
                String::from_utf8_lossy(payload)
            );
        }
    }
}
