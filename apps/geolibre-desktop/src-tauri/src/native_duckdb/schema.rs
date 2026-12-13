//! DuckDB source SQL generation, schema inspection, geometry/coordinate detection, and SQL quoting.

use super::connection::sql_source_path;
use super::{
    CoordinateColumns, DescribedColumn, DetectedGeometry, NativeVectorOptions,
    LATITUDE_COLUMN_NAMES, LONGITUDE_COLUMN_NAMES, SYNTHESIZED_GEOMETRY_COLUMN, TARGET_CRS,
    WKB_GEOMETRY_COLUMN_NAMES,
};
use duckdb::Connection;

pub(super) fn is_parquet_extension(extension: &str) -> bool {
    extension == "parquet" || extension == "geoparquet"
}

pub(super) fn source_sql(options: &NativeVectorOptions) -> String {
    let quoted_path = quote_sql_string(&sql_source_path(&options.path));
    if is_parquet_extension(&options.extension) {
        return format!("SELECT * FROM read_parquet({quoted_path})");
    }
    let layer_arg = options
        .layer
        .as_ref()
        .map(|layer| format!(", layer={}", quote_sql_string(layer)))
        .unwrap_or_default();
    format!("SELECT * FROM ST_Read({quoted_path}{layer_arg})")
}

pub(super) fn describe_source_columns(
    conn: &Connection,
    sql: &str,
) -> Result<Vec<DescribedColumn>, String> {
    let describe_sql = format!("DESCRIBE {sql}");
    let mut stmt = conn
        .prepare(&describe_sql)
        .map_err(|error| format!("Could not describe vector source with native DuckDB: {error}"))?;
    let mut rows = stmt
        .query([])
        .map_err(|error| format!("Could not inspect vector columns with native DuckDB: {error}"))?;
    let mut columns = Vec::new();
    while let Some(row) = rows
        .next()
        .map_err(|error| format!("Could not read vector column description: {error}"))?
    {
        let column_name: String = row
            .get(0)
            .map_err(|error| format!("Could not read described column name: {error}"))?;
        let column_type: String = row
            .get(1)
            .map_err(|error| format!("Could not read described column type: {error}"))?;
        columns.push(DescribedColumn {
            name: column_name,
            column_type,
        });
    }
    Ok(columns)
}

pub(super) fn detect_geometry_column(
    conn: &Connection,
    source_sql: &str,
    columns: &[DescribedColumn],
    primary_column: Option<&str>,
    allow_coordinate_columns: bool,
) -> Result<DetectedGeometry, String> {
    let detected =
        detect_geometry_column_from_schema(columns, primary_column, allow_coordinate_columns)?;
    if !detected.requires_base64_wkb_validation {
        return Ok(detected);
    }
    for column in &detected.base64_wkb_candidates {
        if has_valid_base64_wkb_values(conn, source_sql, column)? {
            return Ok(DetectedGeometry {
                column: column.clone(),
                is_wkb: detected.is_wkb,
                is_base64_wkb: detected.is_base64_wkb,
                requires_base64_wkb_validation: false,
                base64_wkb_candidates: Vec::new(),
                coordinate_columns: None,
            });
        }
    }
    Err("DuckDB did not find a geometry column in this file.".to_string())
}

/// Find the geometry column in a `DESCRIBE` result, best evidence first:
///
/// 1. the column a GeoParquet `geo` block names as `primary_column`;
/// 2. a native GEOMETRY-typed column;
/// 3. a well-known WKB blob column name, then a base64 WKB string one;
/// 4. with `allow_coordinate_columns`, and only in a file carrying no GEOMETRY
///    and no binary column at all, a longitude/latitude pair of float columns.
///
/// Mirrors `detectGeometryColumn` in `duckdb-geometry.ts`; the two must agree,
/// because the desktop app tries this loader first and falls back to the
/// DuckDB-WASM one only on error.
pub(super) fn detect_geometry_column_from_schema(
    columns: &[DescribedColumn],
    primary_column: Option<&str>,
    allow_coordinate_columns: bool,
) -> Result<DetectedGeometry, String> {
    if let Some(detected) = detect_declared_column(columns, primary_column) {
        return Ok(detected);
    }
    let mut wkb_candidate: Option<(usize, String)> = None;
    let mut base64_wkb_candidates: Vec<(usize, String)> = Vec::new();
    for column in columns {
        if column
            .column_type
            .to_ascii_uppercase()
            .starts_with("GEOMETRY")
        {
            return Ok(DetectedGeometry {
                column: column.name.clone(),
                is_wkb: false,
                is_base64_wkb: false,
                requires_base64_wkb_validation: false,
                base64_wkb_candidates: Vec::new(),
                coordinate_columns: None,
            });
        }
        let lower_name = column.name.to_ascii_lowercase();
        let upper_type = column.column_type.to_ascii_uppercase();
        if !WKB_GEOMETRY_COLUMN_NAMES.contains(&lower_name.as_str()) {
            continue;
        }
        let rank = WKB_GEOMETRY_COLUMN_NAMES
            .iter()
            .position(|candidate| *candidate == lower_name.as_str())
            .unwrap_or(WKB_GEOMETRY_COLUMN_NAMES.len());
        if is_binary_column_type(&upper_type) {
            if wkb_candidate
                .as_ref()
                .map(|(current_rank, _)| rank < *current_rank)
                .unwrap_or(true)
            {
                wkb_candidate = Some((rank, column.name.clone()));
            }
        } else if upper_type.starts_with("VARCHAR")
            || upper_type.starts_with("TEXT")
            || upper_type.starts_with("STRING")
        {
            base64_wkb_candidates.push((rank, column.name.clone()));
        }
    }

    if let Some((_, column)) = wkb_candidate {
        return Ok(DetectedGeometry {
            column,
            is_wkb: true,
            is_base64_wkb: false,
            requires_base64_wkb_validation: false,
            base64_wkb_candidates: Vec::new(),
            coordinate_columns: None,
        });
    }
    base64_wkb_candidates.sort_by_key(|(rank, _)| *rank);
    if let Some((_, column)) = base64_wkb_candidates.first() {
        return Ok(DetectedGeometry {
            column: column.clone(),
            is_wkb: true,
            is_base64_wkb: true,
            requires_base64_wkb_validation: true,
            base64_wkb_candidates: base64_wkb_candidates
                .into_iter()
                .map(|(_, column)| column)
                .collect(),
            coordinate_columns: None,
        });
    }

    // Only a schema holding nothing that could itself be geometry may fall back
    // to a coordinate pair. A WKB blob under a name this module does not know is
    // still geometry, and promoting an unrelated `x`/`y` pair beside it would
    // draw a layer of bogus points instead of reporting the column was not read.
    if allow_coordinate_columns && !has_geometry_candidate_column(columns) {
        if let Some(pair) = detect_coordinate_columns(columns) {
            return Ok(DetectedGeometry {
                column: SYNTHESIZED_GEOMETRY_COLUMN.to_string(),
                is_wkb: false,
                is_base64_wkb: false,
                requires_base64_wkb_validation: false,
                base64_wkb_candidates: Vec::new(),
                coordinate_columns: Some(pair),
            });
        }
    }

    Err("DuckDB did not find a geometry column in this file.".to_string())
}

/// Read the column a GeoParquet `geo` block declares as primary, classified by
/// how DuckDB typed it. A declared column DuckDB typed as something no geometry
/// reader accepts returns `None` so detection falls through to the name-based
/// candidates rather than failing the whole file on a metadata document that
/// disagrees with the schema.
pub(super) fn detect_declared_column(
    columns: &[DescribedColumn],
    primary_column: Option<&str>,
) -> Option<DetectedGeometry> {
    let primary_column = primary_column?;
    let column = columns
        .iter()
        .find(|column| column.name == primary_column)?;
    let upper_type = column.column_type.to_ascii_uppercase();
    if upper_type.starts_with("GEOMETRY") {
        return Some(DetectedGeometry {
            column: primary_column.to_string(),
            is_wkb: false,
            is_base64_wkb: false,
            requires_base64_wkb_validation: false,
            base64_wkb_candidates: Vec::new(),
            coordinate_columns: None,
        });
    }
    if is_binary_column_type(&upper_type) {
        return Some(DetectedGeometry {
            column: primary_column.to_string(),
            is_wkb: true,
            is_base64_wkb: false,
            requires_base64_wkb_validation: false,
            base64_wkb_candidates: Vec::new(),
            coordinate_columns: None,
        });
    }
    if upper_type.starts_with("VARCHAR")
        || upper_type.starts_with("TEXT")
        || upper_type.starts_with("STRING")
    {
        // Still value-probed: a declared column is strong evidence of intent,
        // not proof that its strings decode as base64 WKB.
        return Some(DetectedGeometry {
            column: primary_column.to_string(),
            is_wkb: true,
            is_base64_wkb: true,
            requires_base64_wkb_validation: true,
            base64_wkb_candidates: vec![primary_column.to_string()],
            coordinate_columns: None,
        });
    }
    None
}

/// The DuckDB column types a WKB blob arrives as.
pub(super) fn is_binary_column_type(upper_type: &str) -> bool {
    upper_type.starts_with("BLOB")
        || upper_type.starts_with("BINARY")
        || upper_type.starts_with("VARBINARY")
}

/// True when the schema holds a column that could itself be the geometry: a
/// native GEOMETRY type, or a binary column under *any* name.
pub(super) fn has_geometry_candidate_column(columns: &[DescribedColumn]) -> bool {
    columns.iter().any(|column| {
        let upper_type = column.column_type.to_ascii_uppercase();
        upper_type.starts_with("GEOMETRY") || is_binary_column_type(&upper_type)
    })
}

/// A longitude/latitude pair of float columns, matched case-insensitively. The
/// two must be different columns: a single column cannot be both halves of a
/// point. An integer or string "lat" column is an identifier or a formatted
/// value far more often than it is a coordinate, so only the floating-point
/// types are accepted.
pub(super) fn detect_coordinate_columns(columns: &[DescribedColumn]) -> Option<CoordinateColumns> {
    let find = |names: &[&str]| {
        columns
            .iter()
            .find(|column| {
                names.contains(&column.name.to_ascii_lowercase().as_str())
                    && matches!(
                        column.column_type.to_ascii_uppercase().as_str(),
                        "DOUBLE" | "FLOAT" | "REAL"
                    )
            })
            .map(|column| column.name.clone())
    };
    let x = find(&LONGITUDE_COLUMN_NAMES)?;
    let y = find(&LATITUDE_COLUMN_NAMES)?;
    if x == y {
        return None;
    }
    Some(CoordinateColumns { x, y })
}

pub(super) fn has_valid_base64_wkb_values(
    conn: &Connection,
    source_sql: &str,
    column: &str,
) -> Result<bool, String> {
    let column_sql = quote_identifier(column);
    let sample_column = quote_identifier("__geolibre_base64_wkb_sample");
    let probe_sql = format!(
        "SELECT count(*) AS sample_count, \
         count(TRY(ST_GeomFromWKB(from_base64({sample_column})))) AS valid_count \
         FROM (SELECT {column_sql} AS {sample_column} FROM ({source_sql}) AS data \
         WHERE {column_sql} IS NOT NULL LIMIT 20) AS sample"
    );
    let (sample_count, valid_count): (i64, i64) = conn
        .query_row(&probe_sql, [], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|error| format!("Could not validate base64 WKB geometry values: {error}"))?;
    // Require every sampled non-null value to decode as WKB so a user attribute
    // named "geometry" or "wkb" is not promoted based on a partial match.
    Ok(sample_count > 0 && sample_count == valid_count)
}

pub(super) fn geometry_expr(detected: &DetectedGeometry) -> String {
    assert!(
        !detected.requires_base64_wkb_validation,
        "base64 WKB geometry must be value-validated before SQL generation"
    );
    if let Some(pair) = &detected.coordinate_columns {
        return format!(
            "ST_Point({}, {})",
            quote_identifier(&pair.x),
            quote_identifier(&pair.y)
        );
    }
    let column = quote_identifier(&detected.column);
    if detected.is_wkb {
        let wkb = if detected.is_base64_wkb {
            format!("from_base64({column})")
        } else {
            column
        };
        format!("ST_GeomFromWKB({wkb})")
    } else {
        column
    }
}

pub(super) fn geometry_wgs84_sql(geometry_expression: &str, source_crs: Option<&str>) -> String {
    match source_crs {
        Some(source_crs) => format!(
            "ST_Transform({geometry_expression}, {}, {}, true)",
            quote_sql_string(source_crs),
            quote_sql_string(TARGET_CRS)
        ),
        None => geometry_expression.to_string(),
    }
}

/// Build a WGS84 bounding-box intersection filter over `geometry_wgs84_expression`.
///
/// Assumes `geometry_wgs84_expression` is in WGS84 (via `ST_Transform` when
/// source CRS metadata is known, or native WGS84 coordinates for unlabeled
/// formats such as GeoJSON).
pub(super) fn bbox_filter_sql(geometry_wgs84_expression: &str, bbox: [f64; 4]) -> String {
    let [min_x, min_y, max_x, max_y] = bbox;
    format!(
        "ST_Intersects({geometry_wgs84_expression}, ST_MakeEnvelope({min_x:?}, {min_y:?}, {max_x:?}, {max_y:?}))"
    )
}

pub(super) fn quote_sql_string(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

pub(super) fn quote_identifier(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}
