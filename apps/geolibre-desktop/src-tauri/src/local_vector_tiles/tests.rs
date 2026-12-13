use super::gpkg::*;
use super::mvt::*;
#[cfg(not(feature = "native-duckdb"))]
use super::protocol::read_tile_pbf_for_path;
use super::uri::*;
use super::wkb::*;
use super::*;
use rusqlite::{params, Connection};
use std::f64::consts::PI;
use std::path::Path;
use std::sync::Arc;

fn wkb_point_le(x: f64, y: f64) -> Vec<u8> {
    let mut buf = Vec::with_capacity(21);
    buf.push(1); // little-endian
    buf.extend_from_slice(&1u32.to_le_bytes()); // Point
    buf.extend_from_slice(&x.to_le_bytes());
    buf.extend_from_slice(&y.to_le_bytes());
    buf
}

fn wkb_polygon_le(rings: &[Vec<(f64, f64)>]) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.push(1);
    buf.extend_from_slice(&3u32.to_le_bytes()); // Polygon
    buf.extend_from_slice(&(rings.len() as u32).to_le_bytes());
    for ring in rings {
        buf.extend_from_slice(&(ring.len() as u32).to_le_bytes());
        for &(x, y) in ring {
            buf.extend_from_slice(&x.to_le_bytes());
            buf.extend_from_slice(&y.to_le_bytes());
        }
    }
    buf
}

fn wrap_gpkg_wkb(wkb: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(8 + wkb.len());
    out.extend_from_slice(b"GP");
    out.push(0); // version
    out.push(1); // little-endian, no envelope
    out.extend_from_slice(&4326i32.to_le_bytes());
    out.extend_from_slice(wkb);
    out
}

#[test]
fn parses_tile_and_metadata_uris() {
    let tile = parse_local_vector_uri(
        "local-vector://localhost/tile/4/3/5.pbf?path=%2Fdata%2Fbuildings.parquet&layer=main",
    )
    .expect("tile URI should parse");
    assert_eq!(
        tile,
        LocalVectorRoute::Tile {
            path: "/data/buildings.parquet".to_string(),
            layer: Some("main".to_string()),
            override_crs: None,
            z: 4,
            x: 3,
            y: 5,
        }
    );

    let meta = parse_local_vector_uri(
        "http://local-vector.localhost/metadata?path=C%3A%5Cdata%5Croads.gpkg&crs=EPSG%3A3857",
    )
    .expect("metadata URI should parse");
    assert_eq!(
        meta,
        LocalVectorRoute::Metadata {
            path: "C:\\data\\roads.gpkg".to_string(),
            layer: None,
            override_crs: Some("EPSG:3857".to_string()),
        }
    );

    assert!(
        parse_local_vector_uri("local-vector://localhost/tile/2/4/0.pbf?path=/a.gpkg").is_err()
    );
    assert!(parse_local_vector_uri("local-vector://localhost/unknown?path=/a.gpkg").is_err());
}

#[test]
fn decodes_gpkg_wkb_and_encodes_mvt_v2_tile() {
    let gpkg_pt = wrap_gpkg_wkb(&wkb_point_le(-122.4, 37.8));
    assert_eq!(
        decode_wkb_geometry(&gpkg_pt).unwrap(),
        Some(DecodedGeometry::Point(-122.4, 37.8))
    );

    let poly_wkb = wkb_polygon_le(&[vec![
        (-122.5, 37.7),
        (-122.3, 37.7),
        (-122.3, 37.9),
        (-122.5, 37.9),
        (-122.5, 37.7),
    ]]);

    let features = vec![
        NativeTileFeature {
            id: Some(1),
            wkb: gpkg_pt,
            properties: vec![
                (
                    "name".to_string(),
                    NativeTileValue::String("SF".to_string()),
                ),
                ("pop".to_string(), NativeTileValue::Int(800_000)),
                ("active".to_string(), NativeTileValue::Bool(true)),
            ],
        },
        NativeTileFeature {
            id: Some(2),
            wkb: poly_wkb,
            properties: vec![("area".to_string(), NativeTileValue::Double(121.4))],
        },
    ];

    let pbf = encode_mvt_v2_tile("cities", 0, 0, 0, MVT_EXTENT, &features)
        .expect("MVT encoding should succeed")
        .expect("tile should be non-empty");
    // Verify MVT Tile field 3 (wire type 2 => 0x1a) and layer name bytes are present.
    assert_eq!(pbf[0], 0x1a);
    assert!(pbf.windows(6).any(|w| w == b"cities"));
    assert!(pbf.windows(2).any(|w| w == b"SF"));
}

#[test]
fn reads_sqlite_geopackage_with_rtree_spatial_index_and_streams_mvt() {
    let tmp = std::env::temp_dir().join(format!(
        "geolibre-local-vector-test-{}.gpkg",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&tmp);
    {
        let conn = Connection::open(&tmp).expect("create gpkg");
        conn.execute_batch(
            "CREATE TABLE gpkg_contents (
                table_name TEXT NOT NULL PRIMARY KEY,
                data_type TEXT NOT NULL,
                min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE,
                srs_id INTEGER
             );
             CREATE TABLE gpkg_geometry_columns (
                table_name TEXT NOT NULL,
                column_name TEXT NOT NULL,
                geometry_type_name TEXT NOT NULL,
                srs_id INTEGER NOT NULL
             );
             CREATE TABLE airports (
                fid INTEGER PRIMARY KEY,
                geom BLOB,
                code TEXT,
                elev_ft INTEGER
             );
             CREATE TABLE rtree_airports_geom (
                id INTEGER PRIMARY KEY,
                minx REAL, maxx REAL, miny REAL, maxy REAL
             );
             INSERT INTO gpkg_contents VALUES ('airports', 'features', -122.4, 33.9, -73.8, 40.7, 4326);
             INSERT INTO gpkg_geometry_columns VALUES ('airports', 'geom', 'POINT', 4326);",
        )
        .expect("init gpkg schema");

        let sfo = wrap_gpkg_wkb(&wkb_point_le(-122.375, 37.619));
        let jfk = wrap_gpkg_wkb(&wkb_point_le(-73.779, 40.641));
        conn.execute(
            "INSERT INTO airports (fid, geom, code, elev_ft) VALUES (1, ?1, 'SFO', 13), (2, ?2, 'JFK', 13)",
            params![sfo, jfk],
        )
        .expect("insert airports");
        conn.execute(
            "INSERT INTO rtree_airports_geom (id, minx, maxx, miny, maxy) VALUES \
             (1, -122.375, -122.375, 37.619, 37.619), \
             (2, -73.779, -73.779, 40.641, 40.641)",
            [],
        )
        .expect("insert rtree");
    }

    let meta = read_gpkg_metadata(&tmp, None, None).expect("metadata read");
    assert_eq!(meta.layer_name, "airports");
    assert_eq!(meta.feature_count, 2);
    assert_eq!(meta.geometry_type.as_deref(), Some("POINT"));
    assert_eq!(meta.fields, vec!["fid", "code", "elev_ft"]);

    // Reject unsupported CRS override consistently on metadata and tile paths.
    assert!(read_gpkg_metadata(&tmp, None, Some("EPSG:3857")).is_err());

    // Query a z=4 tile over California (x=2, y=6): should match ONLY SFO via R-tree!
    let ca_bbox = tile_bounds_wgs84(4, 2, 6, 64.0 / 4096.0);
    let (layer_name, feats) =
        query_gpkg_tile_features(&tmp, None, None, ca_bbox, Some((4, 2, 6)), 1000)
            .expect("tile query");
    assert_eq!(layer_name, "airports");
    assert_eq!(feats.len(), 1);
    assert_eq!(feats[0].id, Some(1));
    assert!(feats[0]
        .properties
        .iter()
        .any(|(k, v)| k == "code" && v == &NativeTileValue::String("SFO".to_string())));

    let direct_pbf = encode_mvt_v2_tile(&layer_name, 4, 2, 6, MVT_EXTENT, &feats)
        .expect("direct sqlite pbf render")
        .expect("non-empty CA tile");
    assert!(direct_pbf.windows(3).any(|w| w == b"SFO"));
    assert!(!direct_pbf.windows(3).any(|w| w == b"JFK"));

    #[cfg(not(feature = "native-duckdb"))]
    {
        let pbf = read_tile_pbf_for_path(&tmp, None, None, 4, 2, 6)
            .expect("pbf render")
            .expect("non-empty CA tile");
        assert!(pbf.windows(3).any(|w| w == b"SFO"));
        assert!(!pbf.windows(3).any(|w| w == b"JFK"));
    }

    let _ = std::fs::remove_file(&tmp);
}

#[test]
fn filters_unindexed_geopackage_beyond_feature_cap_and_rejects_projected_srid() {
    let tmp = std::env::temp_dir().join(format!(
        "geolibre-local-vector-unindexed-{}.gpkg",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&tmp);
    {
        let conn = Connection::open(&tmp).expect("create gpkg");
        conn.execute_batch(
            "CREATE TABLE gpkg_contents (
                table_name TEXT NOT NULL PRIMARY KEY,
                data_type TEXT NOT NULL,
                min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE,
                srs_id INTEGER
             );
             CREATE TABLE gpkg_geometry_columns (
                table_name TEXT NOT NULL,
                column_name TEXT NOT NULL,
                geometry_type_name TEXT NOT NULL,
                srs_id INTEGER NOT NULL
             );
             CREATE TABLE sites (
                fid INTEGER PRIMARY KEY,
                rowid INTEGER,
                geom BLOB,
                label TEXT
             );
             CREATE TABLE projected_sites (
                fid INTEGER PRIMARY KEY,
                geom BLOB
             );
             INSERT INTO gpkg_contents VALUES ('sites', 'features', -123.0, 35.0, -70.0, 42.0, 4326);
             INSERT INTO gpkg_geometry_columns VALUES ('sites', 'geom', 'POINT', 4326);
             INSERT INTO gpkg_contents VALUES ('projected_sites', 'features', 0, 0, 1000, 1000, 3857);
             INSERT INTO gpkg_geometry_columns VALUES ('projected_sites', 'geom', 'POINT', 3857);",
        )
        .expect("init schema");

        // Insert 5 East Coast points first, then 1 California point at fid=6.
        for fid in 1..=5 {
            let ny = wrap_gpkg_wkb(&wkb_point_le(-73.9, 40.7));
            conn.execute(
                "INSERT INTO sites (fid, rowid, geom, label) VALUES (?1, 999, ?2, 'NYC')",
                params![fid, ny],
            )
            .expect("insert NYC");
        }
        let sfo = wrap_gpkg_wkb(&wkb_point_le(-122.375, 37.619));
        conn.execute(
            "INSERT INTO sites (fid, rowid, geom, label) VALUES (6, 888, ?1, 'SFO')",
            params![sfo],
        )
        .expect("insert SFO");
    }

    // Projected SRID 3857 must be rejected consistently at metadata time.
    assert!(read_gpkg_metadata(&tmp, Some("projected_sites"), None).is_err());

    // Even with max_features = 2 (< 5), scanning unindexed rows must find fid=6 in California.
    let ca_bbox = tile_bounds_wgs84(4, 2, 6, 64.0 / 4096.0);
    let (_, feats) =
        query_gpkg_tile_features(&tmp, Some("sites"), None, ca_bbox, Some((4, 2, 6)), 2)
            .expect("unindexed");
    assert_eq!(feats.len(), 1);
    assert_eq!(feats[0].id, Some(6));
    assert!(feats[0]
        .properties
        .iter()
        .any(|(k, v)| k == "label" && v == &NativeTileValue::String("SFO".to_string())));

    let _ = std::fs::remove_file(&tmp);
}

#[test]
fn clips_lines_and_polygons_handles_geometry_collection_and_skips_malformed_wkb() {
    // Long line at z=16 crossing tile (32768, 32768) from (0, 0) to (1, 0):
    // clipped vertices must stay strictly within [-MVT_BUFFER, MVT_EXTENT + MVT_BUFFER].
    let p0 = project_to_tile(0.0, 0.0, 16, 32768, 32768, MVT_EXTENT);
    let p1 = project_to_tile(1.0, 0.0, 16, 32768, 32768, MVT_EXTENT);
    assert!(p1.0 > MVT_EXTENT * 10);
    let clipped_lines = clip_polyline_to_rect(&[p0, p1], -MVT_BUFFER, MVT_EXTENT + MVT_BUFFER);
    assert_eq!(clipped_lines.len(), 1);
    for &(cx, cy) in &clipped_lines[0] {
        assert!((-MVT_BUFFER..=MVT_EXTENT + MVT_BUFFER).contains(&cx));
        assert!((-MVT_BUFFER..=MVT_EXTENT + MVT_BUFFER).contains(&cy));
    }

    // Huge polygon extending well outside tile bounds clips cleanly into the buffered tile.
    let huge_ring = vec![
        (-100_000, -100_000),
        (100_000, -100_000),
        (100_000, 100_000),
        (-100_000, 100_000),
    ];
    let clipped_ring = clip_ring_to_rect(&huge_ring, -MVT_BUFFER, MVT_EXTENT + MVT_BUFFER);
    assert!(clipped_ring.len() >= 4);
    for &(cx, cy) in &clipped_ring {
        assert!((-MVT_BUFFER..=MVT_EXTENT + MVT_BUFFER).contains(&cx));
        assert!((-MVT_BUFFER..=MVT_EXTENT + MVT_BUFFER).contains(&cy));
    }

    // Degenerate exterior ring must NOT emit its interior hole.
    let bad_poly = vec![vec![
        vec![(10, 10), (10, 10), (10, 10)], // zero-area exterior
        vec![(100, 100), (200, 100), (200, 200), (100, 200)], // valid hole
    ]];
    assert!(encode_polygon_commands(&bad_poly).is_empty());

    // GeometryCollection containing a point + a malformed feature in the same tile:
    // malformed feature is skipped without failing the tile, and GeometryCollection member encodes.
    let mut gc_wkb = Vec::new();
    gc_wkb.push(1);
    gc_wkb.extend_from_slice(&7u32.to_le_bytes()); // GeometryCollection
    gc_wkb.extend_from_slice(&1u32.to_le_bytes());
    gc_wkb.extend_from_slice(&wkb_point_le(0.0, 0.0));

    let feats = vec![
        NativeTileFeature {
            id: Some(1),
            wkb: vec![0xFF, 0x00, 0x01], // malformed WKB
            properties: vec![(
                "tag".to_string(),
                NativeTileValue::String("bad".to_string()),
            )],
        },
        NativeTileFeature {
            id: Some(2),
            wkb: gc_wkb,
            properties: vec![(
                "tag".to_string(),
                NativeTileValue::String("okgc".to_string()),
            )],
        },
    ];
    let pbf = encode_mvt_v2_tile("mixed", 0, 0, 0, MVT_EXTENT, &feats)
        .expect("malformed feature must not fail tile")
        .expect("GeometryCollection member must be encoded");
    assert!(pbf.windows(4).any(|w| w == b"okgc"));
    assert!(!pbf.windows(3).any(|w| w == b"bad"));
}

#[test]
fn pooled_gpkg_caches_metadata_evicts_lru_invalidates_on_file_change_and_matches_single_pass_mvt() {
    let p1 = std::env::temp_dir().join(format!(
        "geolibre-local-vector-pool-1-{}.gpkg",
        std::process::id()
    ));
    let p2 = std::env::temp_dir().join(format!(
        "geolibre-local-vector-pool-2-{}.gpkg",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&p1);
    let _ = std::fs::remove_file(&p2);

    let create_gpkg = |path: &Path, label: &str, count: usize| {
        let conn = Connection::open(path).expect("create gpkg");
        conn.execute_batch(
            "CREATE TABLE gpkg_contents (
                table_name TEXT NOT NULL PRIMARY KEY,
                data_type TEXT NOT NULL,
                min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE,
                srs_id INTEGER
             );
             CREATE TABLE gpkg_geometry_columns (
                table_name TEXT NOT NULL,
                column_name TEXT NOT NULL,
                geometry_type_name TEXT NOT NULL,
                srs_id INTEGER NOT NULL
             );
             CREATE TABLE parcels (
                fid INTEGER PRIMARY KEY,
                geom BLOB,
                kind TEXT,
                area DOUBLE
             );
             CREATE TABLE rtree_parcels_geom (
                id INTEGER PRIMARY KEY,
                minx REAL, maxx REAL, miny REAL, maxy REAL
             );
             INSERT INTO gpkg_contents VALUES ('parcels', 'features', -122.5, 37.5, -122.0, 38.0, 4326);
             INSERT INTO gpkg_geometry_columns VALUES ('parcels', 'geom', 'POLYGON', 4326);",
        )
        .expect("init schema");
        for i in 1..=count {
            let lon = -122.45 + (i as f64) * 0.001;
            let lat = 37.65 + ((i % 20) as f64) * 0.001;
            let poly = wrap_gpkg_wkb(&wkb_polygon_le(&[vec![
                (lon, lat),
                (lon + 0.0008, lat),
                (lon + 0.0008, lat + 0.0008),
                (lon, lat + 0.0008),
                (lon, lat),
            ]]));
            conn.execute(
                "INSERT INTO parcels (fid, geom, kind, area) VALUES (?1, ?2, ?3, ?4)",
                params![i as i64, poly, label, (i as f64) * 1.5],
            )
            .expect("insert parcel");
            conn.execute(
                "INSERT INTO rtree_parcels_geom (id, minx, maxx, miny, maxy) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![i as i64, lon, lon + 0.0008, lat, lat + 0.0008],
            )
            .expect("insert rtree");
        }
    };

    create_gpkg(&p1, "alpha", 12);
    create_gpkg(&p2, "beta", 5);

    let pool = GpkgConnectionPool::with_capacity(1);
    let meta1 = pool.read_metadata(&p1, None, None).expect("meta1");
    assert_eq!(meta1.feature_count, 12);
    assert_eq!(pool.len(), 1);

    // Single-pass MVT output must match two-step query + encode byte-for-byte.
    let bbox = tile_bounds_wgs84(10, 163, 396, MVT_BUFFER as f64 / MVT_EXTENT as f64);
    let single_pass = pool
        .render_tile_pbf(&p1, None, None, bbox, (10, 163, 396), 1000)
        .expect("single-pass render")
        .expect("non-empty single-pass tile");
    let (layer_name, feats) = pool
        .query_tile_features(&p1, None, None, bbox, Some((10, 163, 396)), 1000)
        .expect("query features");
    let two_pass = encode_mvt_v2_tile(&layer_name, 10, 163, 396, MVT_EXTENT, &feats)
        .expect("two-pass encode")
        .expect("non-empty two-pass tile");
    assert_eq!(
        single_pass, two_pass,
        "single-pass MVT encoder must match two-pass output byte-for-byte"
    );
    assert!(single_pass.windows(5).any(|w| w == b"alpha"));

    // Modifying p1 on disk changes FileIdentity and invalidates cached connection + metadata.
    {
        let conn = Connection::open(&p1).expect("reopen p1 for write");
        let poly = wrap_gpkg_wkb(&wkb_polygon_le(&[vec![
            (-122.4, 37.7),
            (-122.39, 37.7),
            (-122.39, 37.71),
            (-122.4, 37.71),
            (-122.4, 37.7),
        ]]));
        conn.execute(
            "INSERT INTO parcels (fid, geom, kind, area) VALUES (99, ?1, 'updated', 99.0)",
            params![poly],
        )
        .expect("insert updated parcel");
        conn.execute(
            "INSERT INTO rtree_parcels_geom (id, minx, maxx, miny, maxy) VALUES (99, -122.4, -122.39, 37.7, 37.71)",
            [],
        )
        .expect("insert updated rtree");
    }
    let meta1_after = pool
        .read_metadata(&p1, None, None)
        .expect("meta1 after edit");
    assert_eq!(meta1_after.feature_count, 13);
    let tile_after = pool
        .render_tile_pbf(&p1, None, None, bbox, (10, 163, 396), 1000)
        .expect("render after edit")
        .expect("non-empty tile after edit");
    assert!(tile_after.windows(7).any(|w| w == b"updated"));

    // Capacity 1 evicts p1 when p2 is opened.
    let meta2 = pool.read_metadata(&p2, None, None).expect("meta2");
    assert_eq!(meta2.feature_count, 5);
    assert_eq!(pool.len(), 1);

    // Concurrent tile renders on the same GeoPackage execute in parallel
    // via per-file connection checkout and return identical MVT bytes.
    let shared_pool = Arc::new(GpkgConnectionPool::with_capacity(4));
    let expected_tile = shared_pool
        .render_tile_pbf(&p1, None, None, bbox, (10, 163, 396), 1000)
        .expect("seed render")
        .expect("non-empty tile");
    let handles: Vec<_> = (0..4)
        .map(|_| {
            let pool = Arc::clone(&shared_pool);
            let path = p1.clone();
            let expected = expected_tile.clone();
            std::thread::spawn(move || {
                for _ in 0..8 {
                    let rendered = pool
                        .render_tile_pbf(&path, None, None, bbox, (10, 163, 396), 1000)
                        .expect("concurrent render")
                        .expect("non-empty tile");
                    assert_eq!(rendered, expected);
                }
            })
        })
        .collect();
    for handle in handles {
        handle
            .join()
            .expect("concurrent gpkg render thread panicked");
    }

    let _ = std::fs::remove_file(&p1);
    let _ = std::fs::remove_file(&p2);
}

#[test]
#[ignore = "micro-benchmark: run with `cargo test --release --lib bench_pooled_single_pass_gpkg_vs_unpooled_two_pass -- --ignored --nocapture`"]
fn bench_pooled_single_pass_gpkg_vs_unpooled_two_pass() {
    use std::time::Instant;

    let path = std::env::temp_dir().join(format!(
        "geolibre-local-vector-bench-{}.gpkg",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&path);
    {
        let conn = Connection::open(&path).expect("create bench gpkg");
        conn.execute_batch(
            "CREATE TABLE gpkg_contents (
                table_name TEXT NOT NULL PRIMARY KEY,
                data_type TEXT NOT NULL,
                min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE,
                srs_id INTEGER
             );
             CREATE TABLE gpkg_geometry_columns (
                table_name TEXT NOT NULL,
                column_name TEXT NOT NULL,
                geometry_type_name TEXT NOT NULL,
                srs_id INTEGER NOT NULL
             );
             CREATE TABLE buildings (
                fid INTEGER PRIMARY KEY,
                geom BLOB,
                landuse TEXT,
                height DOUBLE,
                levels INTEGER
             );
             CREATE TABLE rtree_buildings_geom (
                id INTEGER PRIMARY KEY,
                minx REAL, maxx REAL, miny REAL, maxy REAL
             );
             INSERT INTO gpkg_contents VALUES ('buildings', 'features', -122.5, 37.6, -122.3, 37.8, 4326);
             INSERT INTO gpkg_geometry_columns VALUES ('buildings', 'geom', 'POLYGON', 4326);",
        )
        .expect("init bench schema");

        let landuses = ["residential", "commercial", "industrial", "park", "mixed"];
        let tx = conn.unchecked_transaction().expect("begin tx");
        {
            let mut ins_b = tx
                .prepare(
                    "INSERT INTO buildings (fid, geom, landuse, height, levels) VALUES (?1, ?2, ?3, ?4, ?5)",
                )
                .unwrap();
            let mut ins_r = tx
                .prepare(
                    "INSERT INTO rtree_buildings_geom (id, minx, maxx, miny, maxy) VALUES (?1, ?2, ?3, ?4, ?5)",
                )
                .unwrap();
            for i in 0..2000usize {
                let gx = (i % 50) as f64;
                let gy = (i / 50) as f64;
                let lon = -122.48 + gx * 0.003;
                let lat = 37.65 + gy * 0.003;
                let r = 0.0012;
                // 12-vertex outer ring + 5-vertex hole to exercise real polygon clipping.
                let outer: Vec<(f64, f64)> = (0..12)
                    .map(|k| {
                        let angle = (k as f64) * (2.0 * PI / 12.0);
                        (lon + r * angle.cos(), lat + r * angle.sin())
                    })
                    .chain(std::iter::once((lon + r, lat)))
                    .collect();
                let hole = vec![
                    (lon - r * 0.3, lat - r * 0.3),
                    (lon - r * 0.3, lat + r * 0.3),
                    (lon + r * 0.3, lat + r * 0.3),
                    (lon + r * 0.3, lat - r * 0.3),
                    (lon - r * 0.3, lat - r * 0.3),
                ];
                let wkb = wrap_gpkg_wkb(&wkb_polygon_le(&[outer, hole]));
                let fid = (i + 1) as i64;
                ins_b
                    .execute(params![
                        fid,
                        wkb,
                        landuses[i % landuses.len()],
                        10.0 + (i % 30) as f64,
                        (1 + i % 10) as i64
                    ])
                    .unwrap();
                ins_r
                    .execute(params![fid, lon - r, lon + r, lat - r, lat + r])
                    .unwrap();
            }
        }
        tx.commit().expect("commit bench gpkg");
    }

    let tiles = [
        (12u32, 654u32, 1584u32),
        (12, 655, 1584),
        (12, 654, 1585),
        (12, 655, 1585),
        (13, 1309, 3169),
        (13, 1310, 3169),
        (13, 1309, 3170),
        (13, 1310, 3170),
    ];
    let rounds = 8usize;

    // Direct merge-base baseline (no pool or reaper thread): open SQLite,
    // discover layer/schema/R-tree, prepare SQL, filter renderable features
    // (pass 1), then encode MVT (pass 2) on every tile.
    let render_unpooled_two_pass = |p: &Path, z: u32, x: u32, y: u32| -> Option<Vec<u8>> {
        let bbox = tile_bounds_wgs84(z, x, y, MVT_BUFFER as f64 / MVT_EXTENT as f64);
        let conn = open_gpkg_readonly(p).unwrap();
        let info = resolve_gpkg_layer(&conn, None).unwrap();
        validate_gpkg_sqlite_crs(&info.table_name, info.srs_id, None).unwrap();
        let (prop_cols, pk_col) =
            list_gpkg_schema(&conn, &info.table_name, &info.geom_column).unwrap();
        let rtree = gpkg_rtree_table(&conn, &info.table_name, &info.geom_column);
        let sql = build_gpkg_tile_sql(&info, &prop_cols, pk_col.as_deref(), rtree.as_deref());
        let mut stmt = conn.prepare(&sql).unwrap();
        let mut rows = stmt
            .query(params![bbox[0], bbox[2], bbox[1], bbox[3]])
            .unwrap();
        let mut feats = Vec::new();
        while let Some(row) = rows.next().unwrap() {
            let rowid: i64 = row.get(0).unwrap_or(0);
            let wkb: Vec<u8> = match row.get(1) {
                Ok(bytes) => bytes,
                Err(_) => continue,
            };
            let Ok(Some(decoded)) = decode_wkb_geometry(&wkb) else {
                continue;
            };
            if !decoded_geometry_is_renderable(decoded, z, x, y, MVT_EXTENT) {
                continue;
            }
            let properties = extract_gpkg_row_properties(row, &prop_cols);
            feats.push(NativeTileFeature {
                id: u64::try_from(rowid).ok(),
                wkb,
                properties,
            });
        }
        encode_mvt_v2_tile(&info.table_name, z, x, y, MVT_EXTENT, &feats).unwrap()
    };

    let unpooled_start = Instant::now();
    let mut baseline_outputs = Vec::with_capacity(tiles.len());
    for round in 0..rounds {
        for &(z, x, y) in &tiles {
            let pbf = render_unpooled_two_pass(&path, z, x, y);
            if round == 0 {
                baseline_outputs.push(pbf);
            }
        }
    }
    let baseline_elapsed = unpooled_start.elapsed();

    // Optimized: pooled connection + cached layer metadata + prepared statement + single-pass MVT.
    let pool = GpkgConnectionPool::with_capacity(4);
    let opt_start = Instant::now();
    for round in 0..rounds {
        for (idx, &(z, x, y)) in tiles.iter().enumerate() {
            let bbox = tile_bounds_wgs84(z, x, y, MVT_BUFFER as f64 / MVT_EXTENT as f64);
            let pbf = pool
                .render_tile_pbf(&path, None, None, bbox, (z, x, y), 50_000)
                .unwrap();
            if round == 0 {
                assert_eq!(pbf, baseline_outputs[idx]);
            }
        }
    }
    let opt_elapsed = opt_start.elapsed();

    let total_tiles = (tiles.len() * rounds) as f64;
    let baseline_ms = baseline_elapsed.as_secs_f64() * 1000.0;
    let opt_ms = opt_elapsed.as_secs_f64() * 1000.0;
    eprintln!(
        "GPKG MVT bench (1T, {} tiles, 2000 polygons w/ holes): before={:.2}ms ({:.3}ms/tile), after={:.2}ms ({:.3}ms/tile), speedup={:.2}x",
        tiles.len() * rounds,
        baseline_ms,
        baseline_ms / total_tiles,
        opt_ms,
        opt_ms / total_tiles,
        baseline_ms / opt_ms.max(0.001)
    );

    // Multi-threaded comparison (4 threads): unpooled two-pass vs pooled parallel checkout.
    let mt_rounds = 4usize;
    let mt_base_start = Instant::now();
    let base_handles: Vec<_> = (0..4usize)
        .map(|_| {
            let p = path.clone();
            std::thread::spawn(move || {
                for _ in 0..mt_rounds {
                    for &(z, x, y) in &tiles {
                        let _ = render_unpooled_two_pass(&p, z, x, y);
                    }
                }
            })
        })
        .collect();
    for h in base_handles {
        h.join().unwrap();
    }
    let mt_base_ms = mt_base_start.elapsed().as_secs_f64() * 1000.0;

    let shared_pool = Arc::new(GpkgConnectionPool::with_capacity(4));
    let mt_opt_start = Instant::now();
    let opt_handles: Vec<_> = (0..4usize)
        .map(|_| {
            let p = path.clone();
            let pool = Arc::clone(&shared_pool);
            std::thread::spawn(move || {
                for _ in 0..mt_rounds {
                    for &(z, x, y) in &tiles {
                        let bbox =
                            tile_bounds_wgs84(z, x, y, MVT_BUFFER as f64 / MVT_EXTENT as f64);
                        let _ = pool
                            .render_tile_pbf(&p, None, None, bbox, (z, x, y), 50_000)
                            .unwrap();
                    }
                }
            })
        })
        .collect();
    for h in opt_handles {
        h.join().unwrap();
    }
    let mt_opt_ms = mt_opt_start.elapsed().as_secs_f64() * 1000.0;
    let mt_total = (4 * mt_rounds * tiles.len()) as f64;
    eprintln!(
        "GPKG MVT bench (4T parallel, {} tiles): before={:.2}ms ({:.3}ms/tile), after={:.2}ms ({:.3}ms/tile), speedup={:.2}x",
        4 * mt_rounds * tiles.len(),
        mt_base_ms,
        mt_base_ms / mt_total,
        mt_opt_ms,
        mt_opt_ms / mt_total,
        mt_base_ms / mt_opt_ms.max(0.001)
    );
    let _ = std::fs::remove_file(&path);
}
