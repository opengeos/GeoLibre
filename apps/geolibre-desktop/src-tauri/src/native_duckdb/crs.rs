//! Source CRS detection across OGR metadata, shapefile `.prj` sidecars,
//! GeoParquet `geo` metadata, and DuckDB native `GEOMETRY(...)` logical types.

use super::connection::sql_source_path;
use super::schema::{is_parquet_extension, quote_sql_string};
use super::{NativeVectorOptions, OGC_CRS_EPSG_CODES};
use duckdb::Connection;
use std::path::Path;

pub(super) fn source_crs_meta_sql(source_path_literal: &str, layer_name: Option<&str>) -> String {
    match layer_name.filter(|name| !name.trim().is_empty()) {
        Some(name) => format!(
            "SELECT l.geometry_fields[1].crs.auth_name AS auth_name, \
             l.geometry_fields[1].crs.auth_code AS auth_code \
             FROM (SELECT UNNEST(layers) AS l FROM ST_Read_Meta({source_path_literal})) \
             WHERE l.name = {} \
             LIMIT 1",
            quote_sql_string(name)
        ),
        None => format!(
            "SELECT layers[1].geometry_fields[1].crs.auth_name AS auth_name, \
             layers[1].geometry_fields[1].crs.auth_code AS auth_code \
             FROM ST_Read_Meta({source_path_literal})"
        ),
    }
}

pub(super) fn parse_auth_crs(
    auth_name: Option<String>,
    auth_code: Option<String>,
) -> Option<String> {
    let auth_name = auth_name?.trim().to_ascii_uppercase();
    let auth_code = auth_code?.trim().to_string();
    if auth_name.is_empty() || auth_code.is_empty() {
        None
    } else {
        Some(format!("{auth_name}:{auth_code}"))
    }
}

pub(super) fn read_source_crs(
    conn: &Connection,
    options: &NativeVectorOptions,
    geo_metadata: Option<&GeoParquetMetadata>,
    geometry_column: &str,
) -> Result<Option<String>, String> {
    if is_parquet_extension(&options.extension) {
        return Ok(read_parquet_source_crs(
            conn,
            options,
            geo_metadata,
            geometry_column,
        ));
    }
    let source_path = quote_sql_string(&sql_source_path(&options.path));
    let query_raw = |sql: &str| {
        conn.query_row(sql, [], |row| {
            let auth_name: Option<String> = row.get(0)?;
            let auth_code: Option<String> = row.get(1)?;
            Ok((auth_name, auth_code))
        })
    };
    let explicit_layer = options
        .layer
        .as_deref()
        .filter(|name| !name.trim().is_empty());
    let auth_crs = if let Some(layer_name) = explicit_layer {
        let named_sql = source_crs_meta_sql(&source_path, Some(layer_name));
        match query_raw(&named_sql) {
            // Layer matched in ST_Read_Meta: honor its CRS even when NULL
            // rather than borrowing another layer's CRS.
            Ok((auth_name, auth_code)) => parse_auth_crs(auth_name, auth_code),
            // Named layer not found in ST_Read_Meta: fall back to the first
            // layer's CRS for backwards compatibility; real query errors return None.
            Err(duckdb::Error::QueryReturnedNoRows) => {
                query_raw(&source_crs_meta_sql(&source_path, None))
                    .ok()
                    .and_then(|(a, c)| parse_auth_crs(a, c))
            }
            Err(_) => None,
        }
    } else {
        query_raw(&source_crs_meta_sql(&source_path, None))
            .ok()
            .and_then(|(a, c)| parse_auth_crs(a, c))
    };
    if auth_crs.is_some() {
        return Ok(auth_crs);
    }
    // ST_Read_Meta resolved no EPSG authority code (e.g. a custom ESRI `.prj`
    // without an AUTHORITY tag). Fall back to the shapefile's `.prj` sidecar
    // WKT, which ST_Transform accepts, mirroring the DuckDB-WASM loader so a
    // projected shapefile still reprojects instead of loading in source
    // coordinates (issue #1148).
    if options.extension == "shp" {
        return read_prj_sidecar_crs(&options.path);
    }
    Ok(None)
}

/// The WKT text of a shapefile's `.prj` sidecar, `Ok(None)` when absent or
/// empty, or `Err(...)` when a present `.prj` sidecar violates directory,
/// extension, or size containment so projected coordinates are never silently
/// loaded as WGS84.
pub(super) fn read_prj_sidecar_crs(shp_path: &str) -> Result<Option<String>, String> {
    let path = Path::new(shp_path);
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let Ok(canonical_dir) = std::fs::canonicalize(dir) else {
        return Ok(None);
    };
    // Fast path: the sidecar usually shares the `.shp`'s exact base name with a
    // `.prj` or `.PRJ` extension.
    for extension in ["prj", "PRJ"] {
        if let Some(crs) = read_nonempty_trimmed(&path.with_extension(extension), &canonical_dir)? {
            return Ok(Some(crs));
        }
    }
    // Fallback for mixed-case naming (e.g. `Foo.Prj`, or a `Foo.shp` whose
    // sidecar is `foo.PRJ`) on a case-sensitive filesystem: scan the directory
    // for a file whose stem and `prj` extension both match case-insensitively.
    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
        return Ok(None);
    };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Ok(None);
    };
    for entry in entries.flatten() {
        let entry_path = entry.path();
        let stem_matches = entry_path
            .file_stem()
            .and_then(|entry_stem| entry_stem.to_str())
            .is_some_and(|entry_stem| entry_stem.eq_ignore_ascii_case(stem));
        let is_prj = entry_path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("prj"));
        if stem_matches && is_prj {
            if let Some(crs) = read_nonempty_trimmed(&entry_path, &canonical_dir)? {
                return Ok(Some(crs));
            }
        }
    }
    Ok(None)
}

/// Maximum size of a shapefile `.prj` WKT sidecar read into memory (64 KiB).
pub(super) const MAX_PRJ_SIDECAR_BYTES: u64 = 64 * 1024;

/// The trimmed contents of a bounded regular `.prj` sidecar confined to
/// `canonical_dir`. Returns `Ok(None)` when absent or empty, or `Err(...)`
/// when an existing sidecar escapes `canonical_dir`, points to a non-`.prj` or
/// UNC path, is not a regular file, or exceeds `MAX_PRJ_SIDECAR_BYTES`.
pub(super) fn read_nonempty_trimmed(
    path: &Path,
    canonical_dir: &Path,
) -> Result<Option<String>, String> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(format!(
                "Could not inspect shapefile .prj sidecar \"{}\": {err}",
                path.display()
            ));
        }
    }
    let canonical = std::fs::canonicalize(path).map_err(|err| {
        format!(
            "Refusing to read shapefile .prj sidecar \"{}\" (specify override_source_crs to bypass): {err}",
            path.display()
        )
    })?;
    let resolved = canonical.to_string_lossy();
    if crate::local_files::is_unc_resolved_path(&resolved) {
        return Err(format!(
            "Refusing to read shapefile .prj sidecar \"{}\" resolving to a network share (specify override_source_crs to bypass)",
            path.display()
        ));
    }
    if !canonical.starts_with(canonical_dir) {
        return Err(format!(
            "Refusing to read shapefile .prj sidecar \"{}\" resolving outside the shapefile directory (specify override_source_crs to bypass)",
            path.display()
        ));
    }
    let has_prj_ext = canonical
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("prj"));
    if !has_prj_ext {
        return Err(format!(
            "Refusing to read shapefile .prj sidecar \"{}\" resolving to a non-.prj target (specify override_source_crs to bypass)",
            path.display()
        ));
    }
    let meta = std::fs::metadata(&canonical).map_err(|err| {
        format!(
            "Could not stat shapefile .prj sidecar \"{}\": {err}",
            path.display()
        )
    })?;
    if !meta.is_file() || meta.len() > MAX_PRJ_SIDECAR_BYTES {
        return Err(format!(
            "Refusing to read shapefile .prj sidecar \"{}\": not a bounded regular file (specify override_source_crs to bypass)",
            path.display()
        ));
    }
    // Decode lossily rather than with `read_to_string` so a `.prj` carrying a
    // stray non-UTF-8 byte still yields its WKT instead of silently reverting to
    // the pre-fix "no reprojection" behavior.
    let bytes = std::fs::read(&canonical).map_err(|err| {
        format!(
            "Could not read shapefile .prj sidecar \"{}\": {err}",
            path.display()
        )
    })?;
    let trimmed = String::from_utf8_lossy(&bytes).trim().to_string();
    if trimmed.is_empty() {
        Ok(None)
    } else {
        Ok(Some(trimmed))
    }
}

/// A geometry column's declared CRS, in the states the GeoParquet specification
/// distinguishes. Mirrors `GeoParquetCrs` in `geoparquet-metadata.ts`.
///
/// The distinction that matters is between an **absent** `crs` member and an
/// explicit `"crs": null`. The first is the specification default, OGC:CRS84.
/// The second declares that the coordinates are in no known CRS at all: the data
/// is still drawn as it stands, but nothing may claim an EPSG code for it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum GeoParquetCrs {
    /// No `crs` member at all: the specification default, OGC:CRS84.
    Default,
    /// An explicit `"crs": null`, or a logical-type `srid:0`: no known CRS.
    Undefined,
    /// An authority-identified CRS from the PROJJSON `id` member.
    Authority {
        authority: String,
        code: String,
        /// The equivalent EPSG code, when there is one.
        epsg: Option<u64>,
    },
    /// Id-less PROJJSON: the document itself is the CRS's identity.
    Projjson(String),
    /// A pre-1.0 draft's raw CRS string (WKT2, or an `AUTHORITY:CODE` spelling).
    Raw(String),
    /// A logical-type CRS string in no recognised form.
    Unknown,
}

/// One entry of the `geo` document's `columns` map, reduced to what the loader
/// reads from it.
#[derive(Debug)]
pub(super) struct GeoParquetColumnMetadata {
    pub(super) name: String,
    pub(super) crs: GeoParquetCrs,
}

/// A parsed `geo` file-metadata document.
#[derive(Debug)]
pub(super) struct GeoParquetMetadata {
    pub(super) primary_column: Option<String>,
    pub(super) columns: Vec<GeoParquetColumnMetadata>,
}

/// The `geo` file-metadata document of a Parquet file as text, or `None` when it
/// carries none or the read fails.
///
/// The key is matched as a BLOB via `encode` rather than by decoding every key,
/// so a file carrying a non-UTF-8 metadata key cannot fail the whole read.
pub(super) fn read_geoparquet_metadata_json(conn: &Connection, path: &str) -> Option<String> {
    let metadata_sql = format!(
        "SELECT decode(value) FROM parquet_kv_metadata({}) WHERE key = encode('geo') LIMIT 1",
        quote_sql_string(&sql_source_path(path))
    );
    conn.query_row(&metadata_sql, [], |row| row.get(0)).ok()
}

/// The CRS a Parquet file declares, or `None` when it declares none, declares
/// WGS84, or the metadata cannot be read.
///
/// The `geo` block is authoritative when there is one. A Parquet 2.0 file may
/// carry no `geo` block at all and record its CRS only on the geometry column's
/// GEOMETRY/GEOGRAPHY logical type, so that is read as a fallback — without it
/// such a file in a projected CRS loads in raw metres and draws nothing, the
/// same failure issue #2086 reported for 1.0 files.
///
/// `geometry_column` is the column the loader detected, so a file carrying
/// several geometry columns in different CRSs resolves the one actually being
/// read rather than whichever the document calls primary.
pub(super) fn read_parquet_source_crs(
    conn: &Connection,
    options: &NativeVectorOptions,
    geo_metadata: Option<&GeoParquetMetadata>,
    geometry_column: &str,
) -> Option<String> {
    if let Some(metadata) = geo_metadata {
        let crs = geoparquet_column(metadata, geometry_column)
            .map(|column| &column.crs)
            .unwrap_or(&GeoParquetCrs::Default);
        return transform_crs(crs);
    }
    let native = read_native_geometry_logical_type(conn, &options.path, geometry_column)?;
    transform_crs(&parse_logical_type_crs(native.as_deref()))
}

/// Parse the `geo` file-metadata document. Returns `None` when the text is not
/// JSON or describes no geometry column, both of which mean "not a GeoParquet",
/// not "a broken one" — the file must still load.
pub(super) fn parse_geoparquet_metadata(metadata_json: &str) -> Option<GeoParquetMetadata> {
    let document: serde_json::Value = serde_json::from_str(metadata_json).ok()?;
    let columns: Vec<GeoParquetColumnMetadata> = document
        .get("columns")?
        .as_object()?
        .iter()
        .filter(|(_, column)| column.is_object())
        .map(|(name, column)| GeoParquetColumnMetadata {
            name: name.clone(),
            crs: parse_column_crs(column),
        })
        .collect();
    if columns.is_empty() {
        return None;
    }
    Some(GeoParquetMetadata {
        primary_column: document
            .get("primary_column")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        columns,
    })
}

/// The metadata entry for the geometry column being read: the named column when
/// the document describes it, else the one `primary_column` names, else the
/// first column listed.
///
/// The named column comes first because a GeoParquet may hold several geometry
/// columns in different CRSs; transforming the column the loader read with the
/// primary column's CRS would place the layer somewhere else entirely. (The
/// last-resort fallback follows `serde_json`'s own map order, which is
/// alphabetical rather than the document's; it only applies to a document whose
/// `primary_column` names no described column.)
pub(super) fn geoparquet_column<'a>(
    metadata: &'a GeoParquetMetadata,
    geometry_column: &str,
) -> Option<&'a GeoParquetColumnMetadata> {
    for wanted in [Some(geometry_column), metadata.primary_column.as_deref()]
        .into_iter()
        .flatten()
    {
        if let Some(found) = metadata.columns.iter().find(|column| column.name == wanted) {
            return Some(found);
        }
    }
    metadata.columns.first()
}

/// The `crs` member of one column entry, in its three specified states.
pub(super) fn parse_column_crs(column: &serde_json::Value) -> GeoParquetCrs {
    match column.get("crs") {
        None => GeoParquetCrs::Default,
        Some(serde_json::Value::Null) => GeoParquetCrs::Undefined,
        Some(crs) => parse_crs_value(crs),
    }
}

/// A non-null `crs` value: PROJJSON, or a pre-1.0 draft's raw string.
pub(super) fn parse_crs_value(crs: &serde_json::Value) -> GeoParquetCrs {
    match crs {
        serde_json::Value::String(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                GeoParquetCrs::Undefined
            } else {
                GeoParquetCrs::Raw(trimmed.to_string())
            }
        }
        serde_json::Value::Object(_) => match projjson_id(crs) {
            Some((authority, code)) => {
                if authority == "OGC" {
                    let upper_code = code.to_ascii_uppercase();
                    if let Some((_, mapped)) = OGC_CRS_EPSG_CODES
                        .iter()
                        .find(|(name, _)| *name == upper_code)
                    {
                        return GeoParquetCrs::Authority {
                            authority: "EPSG".to_string(),
                            code: mapped.to_string(),
                            epsg: Some(*mapped),
                        };
                    }
                }
                let epsg = if authority == "EPSG" {
                    code.parse::<u64>().ok()
                } else {
                    None
                };
                GeoParquetCrs::Authority {
                    authority,
                    code,
                    epsg,
                }
            }
            // Id-less PROJJSON (a custom projection, or a geographic CRS on a
            // datum with no authority code) is identified by the document
            // itself: PROJ parses PROJJSON wherever it parses WKT.
            None => GeoParquetCrs::Projjson(crs.to_string()),
        },
        _ => GeoParquetCrs::Undefined,
    }
}

/// The PROJJSON `id` member as an upper-cased authority and a textual code.
pub(super) fn projjson_id(document: &serde_json::Value) -> Option<(String, String)> {
    let id = document.get("id")?;
    let authority = id.get("authority")?.as_str()?.trim().to_ascii_uppercase();
    // PROJJSON allows the code as a number or a string; both spellings are seen
    // in the wild for the same CRS.
    let code = match id.get("code")? {
        serde_json::Value::String(value) => value.trim().to_string(),
        serde_json::Value::Number(value) => value.to_string(),
        _ => return None,
    };
    if authority.is_empty() || code.is_empty() {
        None
    } else {
        Some((authority, code))
    }
}

/// The free-form CRS string of the geometry column's Parquet 2.0
/// GEOMETRY/GEOGRAPHY logical type, or `None` when the file has no such column.
///
/// `parquet_schema` reports each schema element's own name rather than its
/// dotted path, so this resolves top-level geometry columns — the only place the
/// Parquet geospatial logical types are used in practice.
pub(super) fn read_native_geometry_logical_type(
    conn: &Connection,
    path: &str,
    geometry_column: &str,
) -> Option<Option<String>> {
    let schema_sql = format!(
        "SELECT name, logical_type FROM parquet_schema({}) WHERE logical_type IS NOT NULL",
        quote_sql_string(&sql_source_path(path))
    );
    // `parquet_schema` is available in every DuckDB build the app ships, but a
    // file it cannot parse must still load through the CRS84 assumption.
    let mut stmt = conn.prepare(&schema_sql).ok()?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .ok()?;
    let mut first: Option<Option<String>> = None;
    for row in rows.flatten() {
        let (name, logical_type) = row;
        let Some(crs) = parse_native_geometry_logical_type(&logical_type) else {
            continue;
        };
        if name == geometry_column {
            return Some(crs);
        }
        if first.is_none() {
            first = Some(crs);
        }
    }
    first
}

/// Parse the Parquet logical type DuckDB's `parquet_schema()` prints for a
/// geospatial column into its CRS string, or `None` for any other logical type.
///
/// DuckDB 1.5.4 renders these as `GeometryType(crs=<null>)` and
/// `GeographyType(crs=..., algorithm=...)`, with `<null>` standing for an absent
/// CRS. The rendering is not part of any specification, so the match is kept
/// deliberately loose: the type name decides, and a CRS that cannot be read
/// still leaves a usable "this column is native geospatial" answer (an outer
/// `Some` holding an inner `None`). Mirrors `parseNativeGeometryLogicalType`.
pub(super) fn parse_native_geometry_logical_type(logical_type: &str) -> Option<Option<String>> {
    let trimmed = logical_type.trim();
    if !trimmed.ends_with(')') {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let open = ["geometrytype(", "geographytype("]
        .iter()
        .find(|prefix| lower.starts_with(**prefix))
        .map(|prefix| prefix.len())?;
    Some(logical_type_crs_argument(&trimmed[open..trimmed.len() - 1]))
}

/// The `crs=` argument of a rendered logical type, or `None` when it is absent
/// or printed as `<null>`. The value runs to the next `name=` argument, so a
/// PROJJSON document (full of commas) is read whole.
pub(super) fn logical_type_crs_argument(arguments: &str) -> Option<String> {
    // `to_ascii_lowercase` is byte-preserving, so indices into it are valid
    // indices into `arguments`.
    let lower = arguments.to_ascii_lowercase();
    let mut search = 0;
    let start = loop {
        let found = search + lower[search..].find("crs=")?;
        let preceding = arguments[..found].chars().next_back();
        if preceding.is_none_or(|character| {
            character == '(' || character == ',' || character.is_whitespace()
        }) {
            break found + "crs=".len();
        }
        search = found + "crs=".len();
    };
    let value = &arguments[start..];
    let end = next_argument_index(value).unwrap_or(value.len());
    let raw = value[..end].trim();
    if raw.is_empty() || raw == "<null>" {
        None
    } else {
        Some(raw.to_string())
    }
}

/// The index of the comma that starts the next `name=` argument, or `None` when
/// the rest of the string is all one value.
pub(super) fn next_argument_index(value: &str) -> Option<usize> {
    let bytes = value.as_bytes();
    for (index, byte) in bytes.iter().enumerate() {
        if *byte != b',' {
            continue;
        }
        let mut cursor = index + 1;
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        let name_start = cursor;
        while cursor < bytes.len() && (bytes[cursor].is_ascii_alphabetic() || bytes[cursor] == b'_')
        {
            cursor += 1;
        }
        if cursor > name_start && bytes.get(cursor) == Some(&b'=') {
            return Some(index);
        }
    }
    None
}

/// Parse the free-form CRS string a Parquet 2.0 GEOMETRY/GEOGRAPHY logical type
/// carries. The Parquet specification leaves it deliberately open, so writers
/// disagree: PROJJSON, a JSON-quoted string, `EPSG:nnnn`, the CRS84 spellings
/// and `srid:0` are all in circulation. Mirrors `parseLogicalTypeCrs`.
pub(super) fn parse_logical_type_crs(crs: Option<&str>) -> GeoParquetCrs {
    // Absent means the Parquet default, which is OGC:CRS84 as in GeoParquet.
    let Some(crs) = crs else {
        return GeoParquetCrs::Default;
    };
    let trimmed = crs.trim();
    if trimmed.is_empty() {
        return GeoParquetCrs::Default;
    }
    let upper = trimmed.to_ascii_uppercase();
    if upper == "OGC:CRS84" || upper == "CRS84" || upper == "EPSG:4326" {
        return GeoParquetCrs::Default;
    }
    // `srid:0` is the "no SRID set" marker some writers emit, i.e. no known CRS.
    if upper == "SRID:0" {
        return GeoParquetCrs::Undefined;
    }
    if trimmed.starts_with('{') {
        if let Ok(document) = serde_json::from_str::<serde_json::Value>(trimmed) {
            if document.is_object() {
                return parse_crs_value(&document);
            }
        }
    }
    if trimmed.starts_with('"') {
        // A JSON-quoted plain string: unwrap it and apply the same rules.
        if let Ok(inner) = serde_json::from_str::<String>(trimmed) {
            return parse_logical_type_crs(Some(&inner));
        }
    }
    if let Some(code) = upper.strip_prefix("EPSG:") {
        if !code.is_empty() && code.bytes().all(|byte| byte.is_ascii_digit()) {
            return GeoParquetCrs::Authority {
                authority: "EPSG".to_string(),
                code: code.to_string(),
                epsg: code.parse().ok(),
            };
        }
    }
    GeoParquetCrs::Unknown
}

/// The CRS to reproject from, or `None` when the data is already in GeoJSON's
/// coordinate convention — which covers the `Default` and `Undefined` states, an
/// identifier that is itself lon/lat, and an unparseable logical-type string.
/// Mirrors `geoParquetTransformCrs` over `geoParquetCrsIdentifier`.
pub(super) fn transform_crs(crs: &GeoParquetCrs) -> Option<String> {
    let identifier = match crs {
        // The EPSG spelling when there is one: PROJ resolves it far more
        // reliably than OGC's or ESRI's own identifiers.
        GeoParquetCrs::Authority {
            authority,
            code,
            epsg,
        } => match epsg {
            Some(epsg) => format!("EPSG:{epsg}"),
            None => format!("{authority}:{code}"),
        },
        GeoParquetCrs::Projjson(document) => document.clone(),
        GeoParquetCrs::Raw(value) => value.clone(),
        GeoParquetCrs::Default | GeoParquetCrs::Undefined | GeoParquetCrs::Unknown => {
            return None;
        }
    };
    if is_geographic_crs(&identifier) {
        None
    } else {
        Some(identifier)
    }
}

/// True when `crs` denotes WGS84 longitude/latitude (or is blank), so the
/// coordinates need no reprojection. Mirrors `isGeographicCrs` in
/// `crs-utils.ts`, whitespace stripping included.
pub(super) fn is_geographic_crs(crs: &str) -> bool {
    let value: String = crs
        .chars()
        .filter(|character| !character.is_whitespace())
        .collect::<String>()
        .to_ascii_uppercase();
    if value.is_empty() {
        return true;
    }
    value.contains("CRS84") || contains_epsg_4326(&value)
}

/// True when an upper-cased, whitespace-stripped CRS names EPSG:4326, in either
/// the short (`EPSG:4326`) or URN (`EPSG::4326`) spelling, and not as the prefix
/// of a longer code.
pub(super) fn contains_epsg_4326(value: &str) -> bool {
    let mut rest = value;
    while let Some(index) = rest.find("EPSG:") {
        let after = rest[index + "EPSG:".len()..].trim_start_matches(':');
        if let Some(tail) = after.strip_prefix("4326") {
            if !tail
                .chars()
                .next()
                .is_some_and(|character| character.is_alphanumeric() || character == '_')
            {
                return true;
            }
        }
        rest = &rest[index + "EPSG:".len()..];
    }
    false
}
