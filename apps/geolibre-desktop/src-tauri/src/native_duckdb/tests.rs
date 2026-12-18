use super::connection::*;
use super::crs::*;
use super::export::*;
use super::json::*;
use super::schema::*;
use super::*;
use duckdb::{types::TimeUnit, Connection};
use serde_json::json;
use std::time::{SystemTime, UNIX_EPOCH};

fn temp_geoparquet_path() -> (TempDirGuard, String) {
    let dir = create_private_export_dir().expect("create isolated fixture dir");
    let path = dir.join("fixture.geoparquet").to_string_lossy().to_string();
    (TempDirGuard(dir), path)
}

fn create_real_geoparquet(path: &str) {
    let conn = Connection::open_in_memory().expect("open DuckDB");
    install_spatial_extension_for_tests(&conn).expect("load spatial");
    conn.execute_batch(&format!(
        "
        CREATE TABLE places AS
        SELECT 1 AS id, 'San Francisco' AS name, ST_Point(-122.4194, 37.7749) AS geometry
        UNION ALL
        SELECT 2 AS id, 'New York' AS name, ST_Point(-73.9857, 40.7484) AS geometry;
        COPY places TO {} (FORMAT PARQUET);
        ",
        quote_sql_string(path)
    ))
    .expect("write GeoParquet fixture");
}

fn create_base64_wkb_parquet(path: &str) {
    let conn = Connection::open_in_memory().expect("open DuckDB");
    conn.execute_batch(&format!(
        "
        CREATE TABLE places AS
        SELECT
          1 AS id,
          'Luxembourg' AS name,
          'AQMAAAABAAAABQAAAFCW6nIMPRdA3PVYDQjGSECxTV13Nj0XQHRYwfoLxkhA4MiF5+M8F0BWd0PCEcZIQPjdWB27PBdAIePTAA7GSEBQlupyDD0XQNz1WA0IxkhA' AS geometry;
        COPY places TO {} (FORMAT PARQUET);
        ",
        quote_sql_string(path)
    ))
    .expect("write base64 WKB Parquet fixture");
}

fn create_plain_string_geometry_parquet(path: &str) {
    let conn = Connection::open_in_memory().expect("open DuckDB");
    conn.execute_batch(&format!(
        "
        CREATE TABLE places AS
        SELECT 1 AS id, 'not WKB' AS geometry;
        COPY places TO {} (FORMAT PARQUET);
        ",
        quote_sql_string(path)
    ))
    .expect("write plain string geometry fixture");
}

fn create_ranked_base64_wkb_candidates_parquet(path: &str) {
    let conn = Connection::open_in_memory().expect("open DuckDB");
    conn.execute_batch(&format!(
        "
        CREATE TABLE places AS
        SELECT
          1 AS id,
          'not WKB' AS geometry,
          'AQMAAAABAAAABQAAAFCW6nIMPRdA3PVYDQjGSECxTV13Nj0XQHRYwfoLxkhA4MiF5+M8F0BWd0PCEcZIQPjdWB27PBdAIePTAA7GSEBQlupyDD0XQNz1WA0IxkhA' AS wkb;
        COPY places TO {} (FORMAT PARQUET);
        ",
        quote_sql_string(path)
    ))
    .expect("write ranked base64 WKB candidate fixture");
}

/// A table with no geometry column at all: a lon/lat pair of doubles, the
/// shape a CSV export or a sensor dump arrives in.
fn create_lon_lat_columns_parquet(path: &str) {
    let conn = Connection::open_in_memory().expect("open DuckDB");
    conn.execute_batch(&format!(
        "
        COPY (
          SELECT (-71.2 + 0.4 * (i % 20) / 20.0)::DOUBLE AS lon,
                 (42.2 + 0.3 * (i % 17) / 17.0)::DOUBLE AS lat,
                 i AS id,
                 'station_' || i AS name
          FROM range(200) t(i)
        ) TO {} (FORMAT PARQUET);
        ",
        quote_sql_string(path)
    ))
    .expect("write lon/lat columns fixture");
}

/// A local site grid in no known CRS: metres from an arbitrary origin, with
/// the `geo` block saying `"crs": null`. Per the spec that means the CRS is
/// undefined, NOT the OGC:CRS84 default. Written as a WKB blob so DuckDB
/// emits no `geo` key of its own and `KV_METADATA` is the only one.
fn create_null_crs_parquet(path: &str) {
    let conn = Connection::open_in_memory().expect("open DuckDB");
    install_spatial_extension_for_tests(&conn).expect("load spatial");
    let geo = r#"{"version":"1.1.0","primary_column":"geometry","columns":{
        "geometry":{"encoding":"WKB","geometry_types":["Point"],"crs":null,
        "bbox":[0.0,0.0,2400.0,500.0]}}}"#;
    conn.execute_batch(&format!(
        "
        COPY (
          SELECT ST_AsWKB(ST_Point(100.0 * (i % 25), 100.0 * (i // 25))) AS geometry,
                 i AS id
          FROM range(150) t(i)
        ) TO {} (FORMAT PARQUET, KV_METADATA {{geo: {}}});
        ",
        quote_sql_string(path),
        quote_sql_string(geo)
    ))
    .expect("write null CRS fixture");
}

/// Two geometry columns, both declared in the `geo` block, with the
/// conventional name `geometry` written first and `primary_column` naming
/// the other one. Only the document says which column holds the geometry.
fn create_declared_primary_column_parquet(path: &str) {
    let conn = Connection::open_in_memory().expect("open DuckDB");
    install_spatial_extension_for_tests(&conn).expect("load spatial");
    let geo = r#"{"version":"1.1.0","primary_column":"geom_a","columns":{
        "geometry":{"encoding":"WKB","geometry_types":["Point"]},
        "geom_a":{"encoding":"WKB","geometry_types":["Point"]}}}"#;
    conn.execute_batch(&format!(
        "
        COPY (
          SELECT ST_AsWKB(ST_Point(1.0, 2.0)) AS geometry,
                 ST_AsWKB(ST_Point(3.0, 4.0)) AS geom_a,
                 1 AS id
        ) TO {} (FORMAT PARQUET, KV_METADATA {{geo: {}}});
        ",
        quote_sql_string(path),
        quote_sql_string(geo)
    ))
    .expect("write declared primary column fixture");
}

/// A Parquet 2.0 file with NO `geo` block at all, whose CRS lives only on
/// the geometry column's GEOMETRY logical type — and is projected, so the
/// coordinates are metres that must be reprojected to be drawable.
fn create_native_projected_parquet(path: &str) {
    let conn = Connection::open_in_memory().expect("open DuckDB");
    install_spatial_extension_for_tests(&conn).expect("load spatial");
    conn.execute_batch(&format!(
        "
        COPY (
          SELECT ST_Point(220000, 890000)::GEOMETRY('EPSG:26986') AS geometry, 1 AS id
        ) TO {} (FORMAT PARQUET, GEOPARQUET_VERSION 'NONE');
        ",
        quote_sql_string(path)
    ))
    .expect("write native logical-type CRS fixture");
}

fn install_spatial_extension_for_tests(conn: &Connection) -> Result<(), String> {
    conn.execute_batch("INSTALL spatial; LOAD spatial;")
        .map_err(|error| format!("Could not install/load DuckDB spatial extension: {error}"))
}

#[test]
fn native_loader_reads_real_geoparquet_as_geojson() {
    let (_guard, path) = temp_geoparquet_path();
    create_real_geoparquet(&path);

    let options = native_options(path.clone(), None, None).expect("native options");
    let feature_count =
        count_native_vector_file_features_blocking(options.clone()).expect("count features");
    assert_eq!(feature_count, 2);

    let collection = load_native_vector_file_blocking(options).expect("load vector file");
    assert_eq!(collection["type"], "FeatureCollection");
    let features = collection["features"].as_array().expect("features array");
    assert_eq!(features.len(), 2);
    assert_eq!(features[0]["properties"]["id"], 1);
    assert_eq!(features[0]["properties"]["name"], "San Francisco");
    assert_eq!(features[0]["geometry"]["type"], "Point");
    assert_eq!(features[0]["geometry"]["coordinates"][0], -122.4194);
    assert_eq!(features[0]["geometry"]["coordinates"][1], 37.7749);
}

#[test]
fn native_loader_reads_base64_wkb_geometry_column() {
    let (_guard, path) = temp_geoparquet_path();
    create_base64_wkb_parquet(&path);

    let options = native_options(path.clone(), None, None).expect("native options");
    let collection = load_native_vector_file_blocking(options).expect("load vector file");
    let features = collection["features"].as_array().expect("features array");
    assert_eq!(features.len(), 1);
    assert_eq!(features[0]["properties"]["id"], 1);
    assert_eq!(features[0]["properties"]["name"], "Luxembourg");
    assert_eq!(features[0]["geometry"]["type"], "Polygon");
    assert_eq!(
        features[0]["geometry"]["coordinates"][0][0][0],
        5.809617801254333
    );
    assert_eq!(
        features[0]["geometry"]["coordinates"][0][0][1],
        49.54712073177117
    );
}

#[test]
fn native_loader_rejects_plain_string_geometry_column() {
    let (_guard, path) = temp_geoparquet_path();
    create_plain_string_geometry_parquet(&path);

    let options = native_options(path.clone(), None, None).expect("native options");
    let error = load_native_vector_file_blocking(options).expect_err("reject plain string");
    assert!(error.contains("DuckDB did not find a geometry column"));
}

#[test]
fn native_loader_tries_ranked_base64_wkb_candidates() {
    let (_guard, path) = temp_geoparquet_path();
    create_ranked_base64_wkb_candidates_parquet(&path);

    let options = native_options(path.clone(), None, None).expect("native options");
    let collection = load_native_vector_file_blocking(options).expect("load vector file");
    let features = collection["features"].as_array().expect("features array");
    assert_eq!(features.len(), 1);
    assert_eq!(features[0]["properties"]["id"], 1);
    assert_eq!(features[0]["properties"]["geometry"], "not WKB");
    assert_eq!(features[0]["geometry"]["type"], "Polygon");
    assert_eq!(
        features[0]["geometry"]["coordinates"][0][0][0],
        5.809617801254333
    );
}

#[test]
fn native_options_rejects_duckdb_glob_paths() {
    let error = native_options("/tmp/*.parquet".to_string(), None, None)
        .expect_err("glob path should be rejected");
    assert!(error.contains("glob paths are not allowed"));

    let bracket_pattern = format!(
        "{}/geolibre-native-duckdb-[{}].parquet",
        std::env::temp_dir().display(),
        std::process::id()
    );
    let error =
        native_options(bracket_pattern, None, None).expect_err("bracket glob should be rejected");
    assert!(error.contains("glob paths are not allowed"));
}

#[test]
fn native_options_allows_literal_brackets_in_existing_non_parquet_paths() {
    let path = format!(
        "{}/geolibre-native-duckdb-[literal]-{}.geojson",
        std::env::temp_dir().display(),
        std::process::id()
    );
    std::fs::write(&path, []).expect("create literal bracket file");
    let expected = crate::local_files::canonical_local_path_string(
        &std::fs::canonicalize(&path).expect("canonicalize literal bracket file"),
    )
    .expect("utf-8 canonical path");
    let options = native_options(path.clone(), None, None).expect("native options");
    assert_eq!(options.path, expected);
    let _ = std::fs::remove_file(path);
}

#[test]
fn load_native_vector_file_rejects_existing_bracket_parquet_paths() {
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system time")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "geolibre-native-bracket-{suffix}-{}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    let sibling = dir.join("batch1.parquet");
    let literal = dir.join("batch[12].parquet");
    create_declared_primary_column_parquet(&sibling.to_string_lossy());
    create_declared_primary_column_parquet(&literal.to_string_lossy());

    let direct_err = tauri::async_runtime::block_on(load_native_vector_file(
        literal.to_string_lossy().into_owned(),
        None,
        None,
        None,
        None,
    ))
    .expect_err("bracket parquet path must be rejected before read_parquet");
    assert!(direct_err.contains("glob paths are not allowed"));

    #[cfg(unix)]
    {
        let link = dir.join("alias.parquet");
        std::os::unix::fs::symlink(&literal, &link).expect("create bracket symlink");
        let link_err = tauri::async_runtime::block_on(load_native_vector_file(
            link.to_string_lossy().into_owned(),
            None,
            None,
            None,
            None,
        ))
        .expect_err("symlink to bracket parquet path must be rejected");
        assert!(link_err.contains("glob paths are not allowed"));

        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;
        let non_utf8 = dir.join(OsString::from_vec(b"roads-\xff.parquet".to_vec()));
        std::fs::write(&non_utf8, []).expect("write non-utf8 parquet");
        let non_utf8_link = dir.join("non-utf8-alias.parquet");
        std::os::unix::fs::symlink(&non_utf8, &non_utf8_link).expect("create non-utf8 symlink");
        let utf8_err = native_options(non_utf8_link.to_string_lossy().into_owned(), None, None)
            .expect_err("symlink to non-utf8 canonical path must be rejected");
        assert!(utf8_err.contains("not valid UTF-8"));

        // On Unix, a literal backslash in a filename must not be rewritten to `/`.
        let backslash_file = dir.join(r"a\b.parquet");
        let slash_dir = dir.join("a");
        std::fs::create_dir_all(&slash_dir).expect("create slash subdir");
        let slash_file = slash_dir.join("b.parquet");
        create_declared_primary_column_parquet(&backslash_file.to_string_lossy());
        create_lon_lat_columns_parquet(&slash_file.to_string_lossy());
        let backslash_link = dir.join("backslash-alias.parquet");
        std::os::unix::fs::symlink(&backslash_file, &backslash_link)
            .expect("create backslash symlink");
        let collection = tauri::async_runtime::block_on(load_native_vector_file(
            backslash_link.to_string_lossy().into_owned(),
            None,
            None,
            None,
            None,
        ))
        .expect("load literal backslash file on unix");
        let features = collection["features"].as_array().expect("features array");
        assert_eq!(features.len(), 1);
        assert_eq!(features[0]["geometry"]["coordinates"][0], 3.0);
        assert_eq!(features[0]["geometry"]["coordinates"][1], 4.0);
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn native_options_rejects_gdal_vsi_paths_and_non_vector_symlinks() {
    let err = native_options(
        "/vsicurl/http://169.254.169.254/latest/meta-data/x.geojson".to_string(),
        None,
        None,
    )
    .expect_err("vsicurl path must be rejected");
    assert!(err.contains("virtual filesystem paths are not allowed"));

    #[cfg(unix)]
    {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "geolibre-native-symlink-{suffix}-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let secret = dir.join("secret.txt");
        std::fs::write(&secret, b"top-secret").expect("write secret");
        let link = dir.join("alias.geojson");
        std::os::unix::fs::symlink(&secret, &link).expect("create symlink");
        let err = native_options(link.to_string_lossy().into_owned(), None, None)
            .expect_err("symlink to non-vector file must be rejected");
        assert!(err.contains("resolves to a non-vector file"));

        let wildcard_target = dir.join("batch*.parquet");
        std::fs::write(&wildcard_target, []).expect("write wildcard file");
        let wildcard_link = dir.join("alias.parquet");
        std::os::unix::fs::symlink(&wildcard_target, &wildcard_link)
            .expect("create wildcard symlink");
        let err = native_options(wildcard_link.to_string_lossy().into_owned(), None, None)
            .expect_err("symlink to wildcard target must be rejected");
        assert!(err.contains("glob paths are not allowed"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[test]
fn read_prj_sidecar_crs_returns_trimmed_wkt() {
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system time before Unix epoch")
        .as_nanos();
    let base = std::env::temp_dir().join(format!(
        "geolibre-native-prj-{suffix}-{}",
        std::process::id()
    ));
    let shp_path = base.with_extension("shp");
    let prj_path = base.with_extension("prj");
    std::fs::write(
        &prj_path,
        "  PROJCS[\"British_National_Grid\",GEOGCS[\"GCS_OSGB_1936\"]]\n",
    )
    .expect("write prj sidecar");

    let crs = read_prj_sidecar_crs(&shp_path.to_string_lossy())
        .expect("valid prj sidecar does not error")
        .expect("prj sidecar resolves a CRS");
    assert_eq!(
        crs,
        "PROJCS[\"British_National_Grid\",GEOGCS[\"GCS_OSGB_1936\"]]"
    );

    let _ = std::fs::remove_file(&prj_path);
}

#[test]
fn read_prj_sidecar_crs_is_none_when_absent_or_empty() {
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system time before Unix epoch")
        .as_nanos();
    let base = std::env::temp_dir().join(format!(
        "geolibre-native-prj-missing-{suffix}-{}",
        std::process::id()
    ));
    let shp_path = base.with_extension("shp");

    assert_eq!(
        read_prj_sidecar_crs(&shp_path.to_string_lossy()).expect("missing prj is Ok(None)"),
        None
    );

    let prj_path = base.with_extension("prj");
    std::fs::write(&prj_path, "   \n").expect("write empty prj sidecar");
    assert_eq!(
        read_prj_sidecar_crs(&shp_path.to_string_lossy()).expect("empty prj is Ok(None)"),
        None
    );
    let _ = std::fs::remove_file(&prj_path);
}

#[test]
fn read_prj_sidecar_crs_matches_mixed_case_extension() {
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system time before Unix epoch")
        .as_nanos();
    // A unique per-test subdirectory so the directory scan only sees this
    // file set, independent of other tests sharing the temp dir.
    let dir = std::env::temp_dir().join(format!(
        "geolibre-native-prj-case-{suffix}-{}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).expect("create test dir");
    // A mixed-case sidecar extension AND basename (`hotspots.shp` vs
    // `Hotspots.PRJ`) that neither the `prj` nor `PRJ` fast path matches.
    let shp_path = dir.join("hotspots.shp");
    let prj_path = dir.join("Hotspots.PRJ");
    std::fs::write(&prj_path, "PROJCS[\"OSGB\"]\n").expect("write prj sidecar");

    let crs = read_prj_sidecar_crs(&shp_path.to_string_lossy())
        .expect("valid mixed-case prj sidecar does not error")
        .expect("mixed-case prj sidecar resolves a CRS");
    assert_eq!(crs, "PROJCS[\"OSGB\"]");

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn wkb_detection_uses_preferred_column_name() {
    let detected = detect_geometry_column_from_schema(
        &[
            DescribedColumn {
                name: "wkb".to_string(),
                column_type: "BLOB".to_string(),
            },
            DescribedColumn {
                name: "geometry".to_string(),
                column_type: "BLOB".to_string(),
            },
        ],
        None,
        false,
    )
    .expect("detect WKB geometry");
    assert_eq!(detected.column, "geometry");
    assert!(detected.is_wkb);
    assert!(!detected.is_base64_wkb);
    assert!(!detected.requires_base64_wkb_validation);
}

#[test]
fn wkb_detection_marks_base64_string_geometry_candidates() {
    let detected = detect_geometry_column_from_schema(
        &[
            DescribedColumn {
                name: "id".to_string(),
                column_type: "BIGINT".to_string(),
            },
            DescribedColumn {
                name: "geometry".to_string(),
                column_type: "VARCHAR".to_string(),
            },
        ],
        None,
        false,
    )
    .expect("detect base64 WKB geometry");
    assert_eq!(detected.column, "geometry");
    assert!(detected.is_wkb);
    assert!(detected.is_base64_wkb);
    assert!(detected.requires_base64_wkb_validation);
    assert_eq!(detected.base64_wkb_candidates, vec!["geometry".to_string()]);
}

#[test]
fn integer_json_uses_javascript_safe_range() {
    assert_eq!(
        json_number_or_string_i128(9_007_199_254_740_991),
        json!(9_007_199_254_740_991_i64)
    );
    assert_eq!(
        json_number_or_string_i128(9_007_199_254_740_992),
        json!("9007199254740992")
    );
    assert_eq!(
        json_number_or_string_u128(9_007_199_254_740_992),
        json!("9007199254740992")
    );
}

#[test]
fn out_of_range_time_falls_back_to_raw_microseconds() {
    let micros = (u32::MAX as i64 + 1) * 1_000_000;
    assert_eq!(
        format_time(TimeUnit::Microsecond, micros),
        format!("{micros}us")
    );
}

/// The reprojection source a `geo` document reduces to for one column.
fn geo_source_crs(metadata_json: &str, geometry_column: &str) -> Option<String> {
    let metadata = parse_geoparquet_metadata(metadata_json)?;
    let crs = geoparquet_column(&metadata, geometry_column)
        .map(|column| &column.crs)
        .unwrap_or(&GeoParquetCrs::Default);
    transform_crs(crs)
}

#[test]
fn geoparquet_crs_reads_primary_column_authority_code() {
    let metadata = r#"{
        "version": "1.1.0",
        "primary_column": "geom",
        "columns": {
            "geom": {
                "encoding": "WKB",
                "crs": {
                    "type": "ProjectedCRS",
                    "id": { "authority": "EPSG", "code": 3857 }
                }
            }
        }
    }"#;
    assert_eq!(
        geo_source_crs(metadata, "geom"),
        Some("EPSG:3857".to_string())
    );
}

#[test]
fn geoparquet_crs_resolves_the_column_being_read() {
    // A file may carry several geometry columns in different CRSs, and the
    // loader reads whichever one it detected. Resolving `primary_column`'s
    // CRS instead would land the layer somewhere else entirely.
    let metadata = r#"{
        "primary_column": "geom_4326",
        "columns": {
            "geom_2100": { "crs": { "id": { "authority": "EPSG", "code": 2100 } } },
            "geom_4326": { "crs": { "id": { "authority": "EPSG", "code": 4326 } } }
        }
    }"#;
    assert_eq!(
        geo_source_crs(metadata, "geom_2100"),
        Some("EPSG:2100".to_string())
    );
    assert_eq!(geo_source_crs(metadata, "geom_4326"), None);
    // A column the document does not describe falls back to the primary one.
    assert_eq!(geo_source_crs(metadata, "wkb_blob"), None);
}

#[test]
fn geoparquet_crs_distinguishes_an_absent_crs_from_an_explicit_null() {
    // Absent means the spec default, OGC:CRS84; explicit null means the CRS
    // is undefined. Neither may be reprojected.
    let absent = r#"{"primary_column":"geometry","columns":{"geometry":{"encoding":"WKB"}}}"#;
    let null = r#"{"primary_column":"geometry","columns":{"geometry":{"crs":null}}}"#;
    assert_eq!(geo_source_crs(absent, "geometry"), None);
    assert_eq!(geo_source_crs(null, "geometry"), None);
    // The OGC identifiers resolve to the EPSG spellings PROJ prefers.
    let ogc = r#"{"columns":{"geometry":{"crs":{"id":{"authority":"OGC","code":"CRS83"}}}}}"#;
    assert_eq!(
        geoparquet_column(&parse_geoparquet_metadata(ogc).expect("parsed"), "geometry")
            .map(|column| column.crs.clone()),
        Some(GeoParquetCrs::Authority {
            authority: "EPSG".to_string(),
            code: "4269".to_string(),
            epsg: Some(4269),
        })
    );
    // Id-less PROJJSON is handed to PROJ as the document itself.
    let custom = r#"{"columns":{"geometry":{"crs":{"type":"ProjectedCRS","name":"Site"}}}}"#;
    assert_eq!(
        geo_source_crs(custom, "geometry"),
        Some(r#"{"name":"Site","type":"ProjectedCRS"}"#.to_string())
    );
}

#[test]
fn logical_type_crs_reads_the_spellings_in_circulation() {
    let crs_of = |logical_type: &str| {
        parse_native_geometry_logical_type(logical_type)
            .map(|crs| transform_crs(&parse_logical_type_crs(crs.as_deref())))
    };
    // A non-geospatial logical type is not a geometry column at all.
    assert_eq!(crs_of("StringType()"), None);
    // Recognised, with nothing to transform from.
    assert_eq!(crs_of("GeometryType(crs=<null>)"), Some(None));
    assert_eq!(crs_of("GeometryType(crs=OGC:CRS84)"), Some(None));
    assert_eq!(crs_of("GeometryType(crs=srid:0)"), Some(None));
    // An unrecognised string is not guessed at.
    assert_eq!(crs_of("GeometryType(crs=my-site-grid)"), Some(None));
    // A GEOGRAPHY type's CRS stops at the next argument, and a JSON-quoted
    // string is unwrapped before the same rules apply.
    assert_eq!(
        crs_of(r#"GeographyType(crs="EPSG:2154", algorithm=SPHERICAL)"#),
        Some(Some("EPSG:2154".to_string()))
    );
    assert_eq!(
        crs_of("GeometryType(crs=EPSG:2154)"),
        Some(Some("EPSG:2154".to_string()))
    );
    // PROJJSON, commas and all, is read whole and reduced to its id.
    assert_eq!(
        crs_of(
            r#"GeometryType(crs={"type":"ProjectedCRS","name":"x","id":{"authority":"EPSG","code":26986}})"#
        ),
        Some(Some("EPSG:26986".to_string()))
    );
}

#[test]
fn primary_column_beats_a_conventional_column_name() {
    let columns = [
        DescribedColumn {
            name: "geometry".to_string(),
            column_type: "BLOB".to_string(),
        },
        DescribedColumn {
            name: "geom_a".to_string(),
            column_type: "BLOB".to_string(),
        },
    ];
    let detected = detect_geometry_column_from_schema(&columns, Some("geom_a"), false)
        .expect("detect declared column");
    assert_eq!(detected.column, "geom_a");
    assert!(detected.is_wkb);
    // A document naming a column the file does not have, or one no geometry
    // reader accepts, must not fail the load.
    assert_eq!(
        detect_geometry_column_from_schema(&columns, Some("missing"), false)
            .expect("fall through")
            .column,
        "geometry"
    );
}

#[test]
fn coordinate_columns_are_the_last_resort_and_only_without_geometry() {
    let lon_lat = [
        DescribedColumn {
            name: "lon".to_string(),
            column_type: "DOUBLE".to_string(),
        },
        DescribedColumn {
            name: "lat".to_string(),
            column_type: "DOUBLE".to_string(),
        },
    ];
    // Off unless the caller opts in.
    assert!(detect_geometry_column_from_schema(&lon_lat, None, false).is_err());
    let detected =
        detect_geometry_column_from_schema(&lon_lat, None, true).expect("synthesize points");
    assert_eq!(detected.column, SYNTHESIZED_GEOMETRY_COLUMN);
    assert_eq!(
        detected.coordinate_columns,
        Some(CoordinateColumns {
            x: "lon".to_string(),
            y: "lat".to_string()
        })
    );
    assert_eq!(
        geometry_expr(&detected),
        "ST_Point(\"lon\", \"lat\")".to_string()
    );

    // A WKB blob under a name this module does not know is still geometry,
    // so an `x`/`y` pair beside it must not be promoted into points.
    let with_binary = [
        DescribedColumn {
            name: "shape_bytes".to_string(),
            column_type: "BLOB".to_string(),
        },
        DescribedColumn {
            name: "x".to_string(),
            column_type: "DOUBLE".to_string(),
        },
        DescribedColumn {
            name: "y".to_string(),
            column_type: "DOUBLE".to_string(),
        },
    ];
    assert!(detect_geometry_column_from_schema(&with_binary, None, true).is_err());
}

#[test]
fn native_loader_prefers_the_declared_primary_column() {
    let (_guard, path) = temp_geoparquet_path();
    create_declared_primary_column_parquet(&path);

    let options = native_options(path.clone(), None, None).expect("native options");
    let collection = load_native_vector_file_blocking(options).expect("load vector file");
    let features = collection["features"].as_array().expect("features array");
    assert_eq!(features.len(), 1);
    // Not the `geometry` column, which comes first and bears the
    // conventional name: the `geo` block names `geom_a` as primary.
    assert_eq!(features[0]["geometry"]["coordinates"][0], 3.0);
    assert_eq!(features[0]["geometry"]["coordinates"][1], 4.0);
}

#[test]
fn native_loader_reprojects_a_logical_type_crs_without_a_geo_block() {
    let (_guard, path) = temp_geoparquet_path();
    create_native_projected_parquet(&path);

    let options = native_options(path.clone(), None, None).expect("native options");
    let collection = load_native_vector_file_blocking(options).expect("load vector file");
    let features = collection["features"].as_array().expect("features array");
    let coordinates = &features[0]["geometry"]["coordinates"];
    let (lon, lat) = (
        coordinates[0].as_f64().expect("longitude"),
        coordinates[1].as_f64().expect("latitude"),
    );
    // Without reading the logical type's CRS these would still be the raw
    // metres (220000, 890000) and the layer would draw nowhere.
    assert!(
        (lon + 71.2576).abs() < 1e-3 && (lat - 42.2602).abs() < 1e-3,
        "reprojected to {lon}, {lat}"
    );
}

#[test]
fn native_loader_synthesizes_points_from_lon_lat_columns() {
    let (_guard, path) = temp_geoparquet_path();
    create_lon_lat_columns_parquet(&path);

    let options = native_options(path.clone(), None, None).expect("native options");
    let collection = load_native_vector_file_blocking(options).expect("load vector file");
    let features = collection["features"].as_array().expect("features array");
    assert_eq!(features.len(), 200);
    assert_eq!(features[0]["geometry"]["type"], "Point");
    assert_eq!(features[0]["geometry"]["coordinates"][0], -71.2);
    assert_eq!(features[0]["geometry"]["coordinates"][1], 42.2);
    // The coordinate columns stay readable as properties: no real column is
    // consumed by the synthesized geometry.
    assert_eq!(features[0]["properties"]["lon"], -71.2);
    assert_eq!(features[0]["properties"]["name"], "station_0");
}

#[test]
fn native_loader_skips_reprojection_for_an_explicit_null_crs() {
    let (_guard, path) = temp_geoparquet_path();
    create_null_crs_parquet(&path);

    let options = native_options(path.clone(), None, None).expect("native options");
    let collection = load_native_vector_file_blocking(options).expect("load vector file");
    let features = collection["features"].as_array().expect("features array");
    assert_eq!(features.len(), 150);
    // A local site grid in no known CRS: drawn as it stands, never
    // reprojected as if the CRS84 default applied.
    assert_eq!(features[0]["geometry"]["coordinates"][0], 0.0);
    assert_eq!(features[0]["geometry"]["coordinates"][1], 0.0);
    assert_eq!(features[1]["geometry"]["coordinates"][0], 100.0);
}

#[test]
fn source_crs_meta_sql_targets_named_layer_without_falling_back_to_first() {
    let named = source_crs_meta_sql("'/tmp/multi.gpkg'", Some("parcels"));
    assert!(named.contains("UNNEST(layers) AS l"));
    assert!(named.contains("WHERE l.name = 'parcels'"));
    assert!(!named.contains("layers[1]"));

    let default_layer = source_crs_meta_sql("'/tmp/multi.gpkg'", None);
    assert!(default_layer.contains("layers[1].geometry_fields[1].crs.auth_name"));

    // Exercise the exact UNNEST subquery pattern directly in DuckDB.
    let conn = Connection::open_in_memory().expect("open duckdb");
    conn.execute_batch(
        "CREATE TABLE fake_meta AS SELECT [\
            {'name': 'roads', 'geometry_fields': [{'crs': {'auth_name': 'EPSG', 'auth_code': '4326'}}]}, \
            {'name': 'parcels', 'geometry_fields': [{'crs': {'auth_name': 'EPSG', 'auth_code': '32618'}}]}, \
            {'name': 'local', 'geometry_fields': [{'crs': {'auth_name': NULL, 'auth_code': NULL}}]}\
        ] AS layers;",
    )
    .expect("seed fake_meta");
    let query_layer = |layer: Option<&str>| -> Option<String> {
        let sql = source_crs_meta_sql("'/tmp/multi.gpkg'", layer)
            .replace("ST_Read_Meta('/tmp/multi.gpkg')", "fake_meta");
        conn.query_row(&sql, [], |row| {
            Ok((
                row.get::<_, Option<String>>(0)?,
                row.get::<_, Option<String>>(1)?,
            ))
        })
        .ok()
        .and_then(|(a, c)| parse_auth_crs(a, c))
    };
    assert_eq!(query_layer(Some("parcels")).as_deref(), Some("EPSG:32618"));
    assert_eq!(query_layer(Some("local")), None);
    assert_eq!(query_layer(None).as_deref(), Some("EPSG:4326"));
}

#[test]
fn validate_bbox_and_bbox_filter_sql_guard_bounds() {
    assert_eq!(
        validate_bbox(Some([-10.0, 20.0, 30.0, 40.0])).unwrap(),
        Some([-10.0, 20.0, 30.0, 40.0])
    );
    assert!(validate_bbox(Some([10.0, 0.0, 5.0, 1.0])).is_err());
    assert!(validate_bbox(Some([0.0, f64::NAN, 1.0, 1.0])).is_err());
    assert!(validate_bbox(Some([0.0, 0.0, f64::INFINITY, 1.0])).is_err());
    assert_eq!(validate_bbox(None).unwrap(), None);

    let sql = bbox_filter_sql("geom", [-122.5, 37.5, -122.0, 38.0]);
    assert!(sql.contains("ST_Intersects(geom, ST_MakeEnvelope(-122.5, 37.5, -122.0, 38.0))"));
    assert_eq!(
        NativeBinaryFormat::parse(Some("flatgeobuf")).unwrap(),
        NativeBinaryFormat::FlatGeobuf
    );
    assert_eq!(
        NativeBinaryFormat::parse(Some("geojson")).unwrap(),
        NativeBinaryFormat::GeoJson
    );
    assert!(NativeBinaryFormat::parse(Some("xml")).is_err());

    let private_dir = create_private_export_dir().expect("create private export dir");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&private_dir)
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o700);
    }
    let _ = std::fs::remove_dir_all(&private_dir);
}

#[test]
fn flatgeobuf_binary_export_preserves_null_geometries() {
    if std::env::var_os("GEOLIBRE_SKIP_DUCKDB_SPATIAL_TESTS").is_some() {
        return;
    }
    let conn = open_native_duckdb()
        .expect("open native DuckDB with spatial extension (set GEOLIBRE_SKIP_DUCKDB_SPATIAL_TESTS=1 to opt out)");
    let export_dir = create_private_export_dir().unwrap();
    let _guard = TempDirGuard(export_dir.clone());
    let src_path = export_dir.join("null_geom.geojson");
    std::fs::write(
        &src_path,
        r#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"name":"with-geom"},"geometry":{"type":"Point","coordinates":[-122.4,37.7]}},{"type":"Feature","properties":{"name":"null-geom"},"geometry":null}]}"#,
    )
    .unwrap();
    drop(conn);

    let options = NativeVectorOptions {
        path: src_path.to_string_lossy().into_owned(),
        extension: "geojson".to_string(),
        layer: None,
        override_source_crs: None,
        expected_source_crs: None,
        bbox: None,
    };
    let bytes = load_native_vector_file_binary_blocking(options, NativeBinaryFormat::FlatGeobuf)
        .expect("FlatGeobuf export should succeed with NULL geometry when SPATIAL_INDEX=NO");
    assert!(
        bytes.starts_with(b"fgb"),
        "exported payload must be FlatGeobuf"
    );
}

#[test]
fn flatgeobuf_binary_export_handles_empty_bbox_result() {
    if std::env::var_os("GEOLIBRE_SKIP_DUCKDB_SPATIAL_TESTS").is_some() {
        return;
    }
    let conn = open_native_duckdb()
        .expect("open native DuckDB with spatial extension (set GEOLIBRE_SKIP_DUCKDB_SPATIAL_TESTS=1 to opt out)");
    let export_dir = create_private_export_dir().unwrap();
    let _guard = TempDirGuard(export_dir.clone());
    let src_path = export_dir.join("single_point.geojson");
    std::fs::write(
        &src_path,
        r#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"name":"sf"},"geometry":{"type":"Point","coordinates":[-122.4,37.7]}}]}"#,
    )
    .unwrap();
    drop(conn);

    // Bbox disjoint from the single feature produces zero rows.
    let options = NativeVectorOptions {
        path: src_path.to_string_lossy().into_owned(),
        extension: "geojson".to_string(),
        layer: None,
        override_source_crs: None,
        expected_source_crs: None,
        bbox: Some([10.0, 10.0, 20.0, 20.0]),
    };
    let bytes = load_native_vector_file_binary_blocking(options, NativeBinaryFormat::FlatGeobuf)
        .expect("FlatGeobuf export should succeed cleanly when bbox matches zero features");
    assert!(
        bytes.starts_with(b"fgb"),
        "empty bbox export must return a valid FlatGeobuf document"
    );
    let roundtrip_path = export_dir.join("empty_roundtrip.fgb");
    std::fs::write(&roundtrip_path, &bytes).unwrap();
    let decoded = load_native_vector_file_blocking(NativeVectorOptions {
        path: roundtrip_path.to_string_lossy().into_owned(),
        extension: "fgb".to_string(),
        layer: None,
        override_source_crs: None,
        expected_source_crs: None,
        bbox: None,
    })
    .expect("exported empty FlatGeobuf must decode cleanly");
    assert_eq!(
        decoded["features"].as_array().map(|f| f.len()),
        Some(0),
        "empty bbox FlatGeobuf must contain zero features"
    );
}

#[test]
fn export_geometry_alias_avoids_colliding_with_property_columns() {
    assert_eq!(
        export_geometry_alias(&["id".to_string(), "name".to_string()]),
        "geom"
    );
    assert_eq!(
        export_geometry_alias(&["id".to_string(), "GEOM".to_string()]),
        "__geolibre_export_geom"
    );
    assert_eq!(
        export_geometry_alias(&["geom".to_string(), "__geolibre_export_geom".to_string(),]),
        "__geolibre_export_geom_2"
    );
}

#[test]
fn resolves_bounded_duckdb_threads_and_memory_limit() {
    assert_eq!(resolve_duckdb_threads(None, 16), 4);
    assert_eq!(resolve_duckdb_threads(None, 2), 2);
    assert_eq!(resolve_duckdb_threads(None, 0), 1);
    assert_eq!(resolve_duckdb_threads(Some("8"), 16), 8);
    assert_eq!(resolve_duckdb_threads(Some("512"), 16), 64);
    assert_eq!(resolve_duckdb_threads(Some("0"), 16), 4);
    assert_eq!(resolve_duckdb_threads(Some("bogus"), 2), 2);

    assert_eq!(
        resolve_duckdb_memory_limit(None),
        DEFAULT_DUCKDB_MEMORY_LIMIT
    );
    assert_eq!(resolve_duckdb_memory_limit(Some("512MB")), "512MB");
    assert_eq!(resolve_duckdb_memory_limit(Some(" 2.5 GiB ")), "2.5 GiB");
    assert_eq!(
        resolve_duckdb_memory_limit(Some("0GB")),
        DEFAULT_DUCKDB_MEMORY_LIMIT
    );
    assert_eq!(
        resolve_duckdb_memory_limit(Some("1GB; DROP TABLE x")),
        DEFAULT_DUCKDB_MEMORY_LIMIT
    );
    assert_eq!(
        resolve_duckdb_memory_limit(Some("unlimited")),
        DEFAULT_DUCKDB_MEMORY_LIMIT
    );
}

#[test]
fn shared_duckdb_clones_inherit_bounds_and_isolate_temp_tables() {
    let root = open_configured_duckdb_instance(2, "256MB", false)
        .expect("open configured DuckDB instance");
    let clone_a = root.try_clone().expect("clone_a");
    let clone_b = root.try_clone().expect("clone_b");

    let threads_a: i64 = clone_a
        .query_row("SELECT current_setting('threads')::BIGINT", [], |row| {
            row.get(0)
        })
        .expect("read threads setting");
    let threads_b: i64 = clone_b
        .query_row("SELECT current_setting('threads')::BIGINT", [], |row| {
            row.get(0)
        })
        .expect("read threads setting");
    assert_eq!(threads_a, 2);
    assert_eq!(threads_b, 2);

    let mem_limit: String = clone_a
        .query_row(
            "SELECT current_setting('memory_limit')::VARCHAR",
            [],
            |row| row.get(0),
        )
        .expect("read memory_limit setting");
    assert!(
        mem_limit.contains("244") || mem_limit.contains("256"),
        "unexpected configured memory_limit: {mem_limit}"
    );

    // Shared DatabaseInstance: a table in main created on clone_a is visible on clone_b.
    clone_a
        .execute_batch(
            "CREATE TABLE shared_probe (v INTEGER); INSERT INTO shared_probe VALUES (42);",
        )
        .expect("create shared table");
    let shared_val: i64 = clone_b
        .query_row("SELECT v FROM shared_probe", [], |row| row.get(0))
        .expect("read shared table from clone_b");
    assert_eq!(shared_val, 42);

    // Per-connection isolation: a TEMP table on clone_a is invisible on clone_b.
    clone_a
        .execute_batch(
            "CREATE TEMP TABLE temp_probe (v INTEGER); INSERT INTO temp_probe VALUES (7);",
        )
        .expect("create temp table on clone_a");
    assert!(
        clone_b
            .query_row("SELECT v FROM temp_probe", [], |row| row.get::<_, i64>(0))
            .is_err(),
        "temp table must remain isolated to clone_a"
    );
}

#[test]
fn shared_native_duckdb_clones_run_spatial_queries_concurrently() {
    if std::env::var_os("GEOLIBRE_SKIP_DUCKDB_SPATIAL_TESTS").is_some() {
        return;
    }
    let handles: Vec<_> = (0..4)
        .map(|idx| {
            std::thread::spawn(move || {
                let conn = open_native_duckdb().expect("clone shared native DuckDB");
                let geojson: String = conn
                    .query_row(
                        &format!("SELECT ST_AsGeoJSON(ST_Point({idx}.0, 10.0))"),
                        [],
                        |row| row.get(0),
                    )
                    .expect("execute spatial query on cloned connection");
                assert!(geojson.contains("Point"));
            })
        })
        .collect();
    for handle in handles {
        handle.join().expect("worker thread panicked");
    }
}

#[cfg(unix)]
#[test]
fn read_prj_sidecar_crs_rejects_escaping_symlink() {
    let root =
        std::env::temp_dir().join(format!("geolibre-prj-symlink-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(&root).unwrap();
    let outside = root.join("outside.prj");
    std::fs::write(&outside, "GEOGCS[\"WGS 84\"]").unwrap();
    let shp_dir = root.join("dataset");
    std::fs::create_dir(&shp_dir).unwrap();
    let shp_file = shp_dir.join("roads.shp");
    std::fs::write(&shp_file, b"").unwrap();
    std::os::unix::fs::symlink(&outside, shp_dir.join("roads.prj")).unwrap();

    let result_outside = read_prj_sidecar_crs(shp_file.to_str().unwrap());

    // Also verify an in-directory symlink to a non-.prj file is rejected.
    let secret_txt = shp_dir.join("secret.txt");
    std::fs::write(&secret_txt, "SECRET_TOKEN_DATA").unwrap();
    let shp_file2 = shp_dir.join("rivers.shp");
    std::fs::write(&shp_file2, b"").unwrap();
    std::os::unix::fs::symlink(&secret_txt, shp_dir.join("rivers.prj")).unwrap();
    let result_wrong_ext = read_prj_sidecar_crs(shp_file2.to_str().unwrap());

    let _ = std::fs::remove_dir_all(&root);
    let outside_err = result_outside.expect_err("escaping .prj symlink must return Err");
    assert!(outside_err.contains("outside the shapefile directory"));
    let wrong_ext_err = result_wrong_ext.expect_err("non-.prj symlink target must return Err");
    assert!(wrong_ext_err.contains("non-.prj target"));
}

#[test]
fn exported_flatgeobuf_read_enforces_byte_limit() {
    let dir = create_private_export_dir().unwrap();
    let _guard = TempDirGuard(dir.clone());
    let file = dir.join("export.fgb");
    std::fs::write(&file, b"fgb1234567890").unwrap();

    assert_eq!(
        read_exported_flatgeobuf_bounded(&file, 13, true, "exported FlatGeobuf").unwrap(),
        b"fgb1234567890"
    );
    let err = read_exported_flatgeobuf_bounded(&file, 8, true, "exported FlatGeobuf")
        .expect_err("oversized FlatGeobuf export must be rejected");
    assert!(err.contains("size limit"), "{err}");

    let missing = dir.join("missing.fgb");
    assert!(
        read_exported_flatgeobuf_bounded(&missing, 8, true, "exported FlatGeobuf")
            .unwrap()
            .is_empty()
    );
    assert!(
        read_exported_flatgeobuf_bounded(&missing, 8, false, "exported empty FlatGeobuf").is_err()
    );
}

#[test]
fn native_vector_json_load_enforces_accumulated_byte_limit() {
    if std::env::var_os("GEOLIBRE_SKIP_DUCKDB_SPATIAL_TESTS").is_some() {
        return;
    }
    let dir = create_private_export_dir().unwrap();
    let _guard = TempDirGuard(dir.clone());
    let src_path = dir.join("points.geojson");
    std::fs::write(
        &src_path,
        r#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"note":"abcdefghijklmnopqrstuvwxyz0123456789"},"geometry":{"type":"Point","coordinates":[-122.4,37.7]}},{"type":"Feature","properties":{"note":"abcdefghijklmnopqrstuvwxyz0123456789"},"geometry":{"type":"Point","coordinates":[-122.5,37.8]}}]}"#,
    )
    .unwrap();

    let options = NativeVectorOptions {
        path: src_path.to_string_lossy().into_owned(),
        extension: "geojson".to_string(),
        layer: None,
        override_source_crs: None,
        expected_source_crs: None,
        bbox: None,
    };
    assert!(load_native_vector_file_blocking_bounded(options.clone(), 4096).is_ok());
    let err = load_native_vector_file_blocking_bounded(options, 32)
        .expect_err("oversized accumulated GeoJSON features must be rejected");
    assert!(err.contains("size limit"), "{err}");
}

#[test]
fn duckdb_tile_query_sql_omits_order_by_and_pushes_down_geoparquet_covering() {
    use super::tiles::{build_duckdb_tile_query_sql, CachedTileQuery, GeoParquetCoveringPaths};

    let prepared = CachedTileQuery {
        sql: "SELECT * FROM read_parquet('/data/buildings.parquet')".to_string(),
        geometry_wgs84_sql: "\"geometry\"".to_string(),
        property_columns: vec!["id".to_string(), "height".to_string()],
        resolved_layer_name: "buildings".to_string(),
        parquet_covering: Some(GeoParquetCoveringPaths {
            xmin: vec!["bbox".to_string(), "xmin".to_string()],
            ymin: vec!["bbox".to_string(), "ymin".to_string()],
            xmax: vec!["bbox".to_string(), "xmax".to_string()],
            ymax: vec!["bbox".to_string(), "ymax".to_string()],
        }),
        source_is_wgs84: true,
    };

    let sql = build_duckdb_tile_query_sql(&prepared, [-122.5, 37.6, -122.3, 37.8], 50_000);
    assert!(
        !sql.to_ascii_uppercase().contains("ORDER BY"),
        "DuckDB tile SQL must not sort all matching rows before LIMIT: {sql}"
    );
    assert!(sql.contains("ST_Intersects("), "{sql}");
    assert!(sql.contains("LIMIT 50000"), "{sql}");
    assert!(sql.contains("\"bbox\".\"xmax\" >= -122.5"), "{sql}");
    assert!(sql.contains("ST_AsWKB("), "{sql}");
}

#[test]
fn duckdb_interrupt_handle_cancels_inflight_query_when_generation_advances() {
    use super::tiles::is_duckdb_interrupted_error;
    use crate::local_vector_tiles::TileCancelContext;
    use std::sync::Arc;

    // Ordinary errors whose message contains "interrupt" (e.g. a filename)
    // must NOT be classified as a DuckDB query interruption.
    assert!(!is_duckdb_interrupted_error(&duckdb::Error::InvalidPath(
        std::path::PathBuf::from("/tmp/interrupt_test.parquet")
    )));

    let registry = Arc::new(crate::local_vector_tiles::VectorTileCancelRegistry::new());
    let conn = open_configured_duckdb_instance(1, "128MB", false)
        .expect("open in-memory duckdb for interrupt test");
    let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<()>(1);
    let (done_tx, done_rx) = std::sync::mpsc::sync_channel::<(Result<i64, duckdb::Error>, bool)>(1);

    let reg_worker = Arc::clone(&registry);
    let worker = std::thread::spawn(move || {
        let ctx = TileCancelContext {
            registry: &reg_worker,
            generation: 0,
        };
        let interrupt_handle = conn.interrupt_handle();
        let guard = ctx
            .register_interrupt_with_state(move |finished| {
                interrupt_handle.interrupt();
                let finished_bg = Arc::clone(finished);
                let handle_bg = Arc::clone(&interrupt_handle);
                let _ = std::thread::spawn(move || {
                    for _ in 0..20 {
                        std::thread::sleep(std::time::Duration::from_millis(15));
                        let done = finished_bg
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        if *done {
                            break;
                        }
                        handle_bg.interrupt();
                    }
                });
            })
            .expect("register duckdb interrupt");
        // Filter a large cross-product so DuckDB cannot constant-fold count(*)
        // and must scan rows until interrupted by `advance_generation`.
        let mut stmt = conn
            .prepare(
                "SELECT count(*) FROM range(10000000) a, range(1000) b WHERE (a.range + b.range) % 7 = 0",
            )
            .expect("prepare long-running DuckDB query");
        let _ = ready_tx.send(());
        let res = stmt.query_row([], |row| row.get::<_, i64>(0));
        let cancelled = guard.is_cancelled();
        drop(stmt);
        drop(guard);
        let _ = done_tx.send((res, cancelled));
    });

    // Wait with a bounded timeout so a worker panic during setup surfaces cleanly.
    ready_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("worker failed before entering DuckDB query");
    let new_gen = registry.advance_generation(None);
    assert_eq!(new_gen, 1);

    let (res, cancelled) = done_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("DuckDB query never observed generation interrupt");
    worker.join().expect("duckdb interrupt worker panicked");
    assert!(cancelled, "cancel guard must observe generation advance");
    let err = res.expect_err("long-running DuckDB query must be interrupted");
    assert!(
        is_duckdb_interrupted_error(&err),
        "expected DuckDB interrupt error, got: {err}"
    );
}

#[test]
fn flatgeobuf_private_temp_export_streams_over_local_media_range_registry() {
    if std::env::var_os("GEOLIBRE_SKIP_DUCKDB_SPATIAL_TESTS").is_some() {
        return;
    }
    let src_dir = create_private_export_dir().unwrap();
    let _src_guard = TempDirGuard(src_dir.clone());
    let src_path = src_dir.join("stream_points.geojson");
    std::fs::write(
        &src_path,
        r#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"name":"sf"},"geometry":{"type":"Point","coordinates":[-122.4,37.7]}},{"type":"Feature","properties":{"name":"nyc"},"geometry":{"type":"Point","coordinates":[-73.9,40.7]}}]}"#,
    )
    .unwrap();

    let options = NativeVectorOptions {
        path: src_path.to_string_lossy().into_owned(),
        extension: "geojson".to_string(),
        layer: None,
        override_source_crs: None,
        expected_source_crs: None,
        bbox: None,
    };
    let exported = export_native_flatgeobuf_to_private_temp_file(options)
        .expect("export FlatGeobuf to private temp file");
    let exported_dir = exported.temp_dir.clone();
    assert!(exported_dir.exists());

    let registry = crate::local_media_protocol::TempExportRegistry::default();
    let reg = registry
        .register_temp_export(
            exported.temp_dir,
            &exported.file_path,
            "application/flatgeobuf",
            true,
        )
        .expect("register temp FlatGeobuf export");
    assert!(reg.byte_length > 8);

    // First Range read verifies FlatGeobuf magic header bytes (`fgb`).
    let (head_chunk, content_type) = registry
        .read_range(&reg.token, Some("bytes=0-3"))
        .expect("read FGB header range");
    assert_eq!(content_type, "application/flatgeobuf");
    assert_eq!(head_chunk.status, tauri::http::StatusCode::PARTIAL_CONTENT);
    assert!(head_chunk.bytes.starts_with(b"fgb"));

    // Release cleans up token and backing private temp directory immediately.
    assert!(registry.release(&reg.token));
    assert!(!exported_dir.exists());
}
