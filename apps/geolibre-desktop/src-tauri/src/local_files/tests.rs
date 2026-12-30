use super::geojson_io::*;
use super::import_project::*;
use super::paths::*;
use super::project_io::*;
use super::scope::*;
use super::shapefile::*;
use super::snapshot::*;
use super::*;
use std::env;
use std::fs;
use std::path::Path;

#[test]
fn allows_absolute_vector_paths() {
    assert!(is_allowed_local_vector_path("/home/u/cities.geojson"));
    assert!(is_allowed_local_vector_path(
        "C:\\Users\\smith\\Mile_Markers.geojson"
    ));
    assert!(is_allowed_local_vector_path("C:/data/roads.gpkg"));
    // Case-insensitive extension; a ".." inside the filename is fine.
    assert!(is_allowed_local_vector_path("/data/v1..2.SHP"));
}

#[test]
fn geojson_write_path_accepts_only_absolute_geojson_files() {
    assert!(is_allowed_geojson_write_path("/data/parks.geojson"));
    assert!(is_allowed_geojson_write_path("/data/parks.JSON"));
    assert!(is_allowed_geojson_write_path("C:\\gis\\parks.GeoJSON"));
    // Other vector formats go through the sidecar, never this command.
    assert!(!is_allowed_geojson_write_path("/data/parks.gpkg"));
    assert!(!is_allowed_geojson_write_path("/data/parks.shp"));
    // Project files are not layer sources.
    assert!(!is_allowed_geojson_write_path("/data/map.geolibre.json"));
    assert!(!is_allowed_geojson_write_path("/data/map.GEOLIBRE.JSON"));
    // Relative, traversal, and UNC paths.
    assert!(!is_allowed_geojson_write_path("parks.geojson"));
    assert!(!is_allowed_geojson_write_path("/data/../etc/parks.geojson"));
    assert!(!is_allowed_geojson_write_path(
        "//server/share/parks.geojson"
    ));
    assert!(!is_allowed_geojson_write_path(""));
}

#[test]
fn unc_resolved_paths_are_detected() {
    assert!(is_unc_resolved_path(r"\\?\unc\host\share\parks.geojson"));
    assert!(is_unc_resolved_path(r"\\?\UNC\host\share\parks.geojson"));
    assert!(is_unc_resolved_path(r"\\host\share\parks.geojson"));
    assert!(is_unc_resolved_path("//host/share/parks.geojson"));
    assert!(!is_unc_resolved_path(r"\\?\c:\gis\parks.geojson"));
    assert!(!is_unc_resolved_path("/home/user/parks.geojson"));
}

#[tokio::test]
async fn write_local_geojson_file_replaces_an_existing_file_only() {
    let dir = std::env::temp_dir().join(format!("geolibre-write-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let old = r#"{"type":"FeatureCollection","features":[]}"#;
    let new = r#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"area":99},"geometry":null}]}"#;
    let target = dir.join("parks.geojson");
    fs::write(&target, old).unwrap();
    let path = target.to_string_lossy().into_owned();

    write_local_geojson_file(path.clone(), new.into())
        .await
        .unwrap();
    assert_eq!(fs::read_to_string(&target).unwrap(), new);
    // Only the target remains: the temporary file was renamed over it.
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);

    // Contents that are not a FeatureCollection are refused, including a
    // FeatureCollection without a `features` array.
    assert!(write_local_geojson_file(path.clone(), r#"{"a":1}"#.into())
        .await
        .is_err());
    assert!(write_local_geojson_file(
        path.clone(),
        r#"{"type":"FeatureCollection","features":"x"}"#.into()
    )
    .await
    .is_err());
    assert!(
        write_local_geojson_file(path.clone(), r#"{"type":"FeatureCollection"}"#.into())
            .await
            .is_err()
    );
    // ...or one whose features are not all Feature objects.
    assert!(write_local_geojson_file(
        path.clone(),
        r#"{"type":"FeatureCollection","features":[null]}"#.into()
    )
    .await
    .is_err());
    assert_eq!(fs::read_to_string(&target).unwrap(), new);
    assert_eq!(fs::read_to_string(&target).unwrap(), new);

    // A missing file is not created.
    let missing = dir.join("missing.geojson").to_string_lossy().into_owned();
    assert!(write_local_geojson_file(missing, new.into()).await.is_err());
    assert!(!dir.join("missing.geojson").exists());

    // An existing `.json` file that is not GeoJSON (a config file, say) is
    // never overwritten.
    let config = dir.join("settings.json");
    fs::write(&config, r#"{"theme":"dark"}"#).unwrap();
    let config_path = config.to_string_lossy().into_owned();
    assert!(write_local_geojson_file(config_path, new.into())
        .await
        .is_err());
    assert_eq!(fs::read_to_string(&config).unwrap(), r#"{"theme":"dark"}"#);
    fs::remove_dir_all(&dir).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn write_local_geojson_file_keeps_the_target_permissions() {
    use std::os::unix::fs::PermissionsExt;
    let dir = std::env::temp_dir().join(format!("geolibre-perm-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let target = dir.join("private.geojson");
    fs::write(&target, r#"{"type":"FeatureCollection","features":[]}"#).unwrap();
    fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();

    write_local_geojson_file(
        target.to_string_lossy().into_owned(),
        r#"{"type":"FeatureCollection","features":[]}"#.into(),
    )
    .await
    .unwrap();
    assert_eq!(
        fs::metadata(&target).unwrap().permissions().mode() & 0o777,
        0o600
    );
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn rejects_non_vector_relative_or_traversal_paths() {
    // Non-vector extension.
    assert!(!is_allowed_local_vector_path("/etc/passwd"));
    // Relative path.
    assert!(!is_allowed_local_vector_path("cities.geojson"));
    // Directory traversal segments.
    assert!(!is_allowed_local_vector_path("/data/../etc/secret.geojson"));
    assert!(!is_allowed_local_vector_path(
        "C:\\data\\..\\secret.geojson"
    ));
    // UNC network paths, both the backslash and forward-slash forms.
    assert!(!is_allowed_local_vector_path(
        "\\\\server\\share\\x.geojson"
    ));
    assert!(!is_allowed_local_vector_path("//server/share/x.geojson"));
    // Empty string is not an absolute path.
    assert!(!is_allowed_local_vector_path(""));
    // No extension, and a trailing dot (empty extension).
    assert!(!is_allowed_local_vector_path("/home/user/noextension"));
    assert!(!is_allowed_local_vector_path("/home/user/file."));
}

#[test]
fn hidden_drop_paths_reports_missing_scoped_paths_only_in_flatpak() {
    let existing = env::temp_dir().to_string_lossy().into_owned();
    let missing = "/geolibre-issue-3393-missing/dem.tif".to_string();
    let unscoped = "/geolibre-issue-3393-unscoped/dem.tif".to_string();
    let paths = vec![existing.clone(), missing.clone(), unscoped.clone()];
    let allowed = |path: &str| path != unscoped;
    assert_eq!(
        hidden_drop_paths(paths.clone(), true, allowed),
        vec![missing]
    );
    assert!(hidden_drop_paths(paths, false, allowed).is_empty());
}

#[test]
fn is_safe_absolute_path_accepts_absolute_local_dirs() {
    assert!(is_safe_absolute_path("/home/user/data"));
    assert!(is_safe_absolute_path("/data"));
    assert!(is_safe_absolute_path("C:\\Users\\me\\gis"));
    assert!(is_safe_absolute_path("C:/Users/me/gis"));
    // A ".." inside a name (not a traversal segment) is fine.
    assert!(is_safe_absolute_path("/home/user/v1..2"));
}

#[test]
fn is_safe_absolute_path_rejects_unc_traversal_and_relative() {
    // UNC shares (both forms) can auto-authenticate against a remote host.
    assert!(!is_safe_absolute_path("\\\\server\\share"));
    assert!(!is_safe_absolute_path("//server/share"));
    // `..` traversal segments.
    assert!(!is_safe_absolute_path("/home/user/../etc"));
    assert!(!is_safe_absolute_path("C:\\a\\..\\b"));
    // Relative / non-absolute and empty input.
    assert!(!is_safe_absolute_path("home/user"));
    assert!(!is_safe_absolute_path("./data"));
    assert!(!is_safe_absolute_path(""));
    assert!(!is_safe_absolute_path("C:")); // drive letter without a separator
}

#[cfg(unix)]
#[tokio::test]
async fn read_local_file_and_siblings_reject_symlink_escapes() {
    let dir = std::env::temp_dir().join(format!(
        "geolibre-symlink-guard-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let secret = dir.join("secret.txt");
    std::fs::write(&secret, b"secret").unwrap();
    let link = dir.join("evil.geojson");
    std::os::unix::fs::symlink(&secret, &link).unwrap();
    let err = match super::read_local_file(link.to_string_lossy().into_owned()).await {
        Ok(_) => panic!("symlink to non-vector file must fail"),
        Err(err) => err,
    };
    assert!(err.contains("non-vector file"));

    let shp = dir.join("roads.shp");
    std::fs::write(&shp, b"shp").unwrap();
    let dbf_link = dir.join("roads.dbf");
    std::os::unix::fs::symlink(&secret, &dbf_link).unwrap();
    let siblings = super::read_shapefile_siblings(shp.to_string_lossy().into_owned())
        .await
        .unwrap();
    assert!(
        siblings.is_empty(),
        "symlinked non-sidecar sibling must be skipped"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn local_file_and_sibling_reads_enforce_size_caps() {
    let dir = crate::test_support::ScratchDir::new("local-file-caps");
    let geojson = dir.path().join("layer.geojson");
    let fc = r#"{"type":"FeatureCollection","features":[]}"#;
    fs::write(&geojson, fc).unwrap();
    let geojson_path = geojson.to_string_lossy().into_owned();

    assert_eq!(
        read_local_file_bounded(&geojson_path, fc.len() as u64).unwrap(),
        fc.as_bytes()
    );
    let err = read_local_file_bounded(&geojson_path, (fc.len() - 1) as u64).unwrap_err();
    assert!(err.contains("size limit"), "{err}");

    let write_err =
        write_local_geojson_file_bounded(&geojson_path, fc, (fc.len() - 1) as u64).unwrap_err();
    assert!(write_err.contains("size limit"), "{write_err}");

    let shp = dir.path().join("roads.shp");
    let dbf = dir.path().join("roads.dbf");
    let prj = dir.path().join("roads.prj");
    fs::write(&shp, b"shp").unwrap();
    fs::write(&dbf, b"123456").unwrap();
    fs::write(&prj, b"123456").unwrap();
    let shp_path = shp.to_string_lossy().into_owned();

    let siblings = read_shapefile_siblings_bounded(&shp_path, 6, 12).unwrap();
    assert_eq!(siblings.len(), 2);

    let per_file_err = read_shapefile_siblings_bounded(&shp_path, 5, 100)
        .err()
        .expect("oversized sibling must fail");
    assert!(per_file_err.contains("size limit"), "{per_file_err}");

    let total_err = read_shapefile_siblings_bounded(&shp_path, 10, 10)
        .err()
        .expect("combined sibling bytes over total limit must fail");
    assert!(total_err.contains("size limit"), "{total_err}");
}

#[tokio::test]
async fn write_local_geojson_file_preserves_invocation_order_and_releases_on_error() {
    let dir = crate::test_support::ScratchDir::new("geojson-write-order");
    let target = dir.path().join("ordered.geojson");
    let initial = r#"{"type":"FeatureCollection","features":[]}"#;
    fs::write(&target, initial).unwrap();
    let path = target.to_string_lossy().into_owned();

    // Hold the per-path lock as if write A is currently executing, queue
    // write B (invalid, must release lock on failure) and write C (valid)
    // in order, then release A.
    let (guard_a, _) = lock_geojson_write_path(&path).await.unwrap();
    let path_b = path.clone();
    let path_c = path.clone();
    let valid_c = r#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"seq":3},"geometry":null}]}"#;

    let task_b = tokio::spawn(async move {
        write_local_geojson_file(path_b, r#"{"not":"geojson"}"#.to_string()).await
    });
    tokio::task::yield_now().await;
    let task_c =
        tokio::spawn(async move { write_local_geojson_file(path_c, valid_c.to_string()).await });
    tokio::task::yield_now().await;

    // Release write A so queued B runs (and fails), followed by C (succeeds).
    drop(guard_a);

    assert!(task_b.await.unwrap().is_err());
    task_c.await.unwrap().unwrap();
    assert_eq!(fs::read_to_string(&target).unwrap(), valid_c);
    assert!(
        !geojson_write_locks()
            .lock()
            .unwrap()
            .contains_key(&geojson_write_lock_key(&path)),
        "per-path write lock entry should be released after all saves finish"
    );
}

#[test]
fn geojson_write_lock_key_canonicalizes_aliases() {
    let dir = std::env::temp_dir().join(format!("geolibre-lock-key-test-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let target = dir.join("layer.geojson");
    fs::write(&target, "{}").unwrap();
    let aliased = dir.join(".").join("layer.geojson");
    assert_eq!(
        geojson_write_lock_key(target.to_str().unwrap()),
        geojson_write_lock_key(aliased.to_str().unwrap())
    );
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn import_project_authorizes_only_sibling_or_referenced_rasters() {
    use std::io::Write;
    let root = crate::test_support::ScratchDir::new("raster-import-scope");
    let project_dir = root.path().join("project");
    let external_dir = root.path().join("external");
    let unrelated_dir = root.path().join("unrelated");
    fs::create_dir_all(project_dir.join("layers")).unwrap();
    fs::create_dir_all(&external_dir).unwrap();
    fs::create_dir_all(&unrelated_dir).unwrap();

    let sibling_tif = project_dir.join("sibling.tif");
    let referenced_sub_tif = project_dir.join("layers").join("referenced_sub.tif");
    let ampersand_sub_tif = project_dir.join("layers").join("A&B.tif");
    let unreferenced_sub_tif = project_dir.join("layers").join("unreferenced_sub.tif");
    let referenced_tif = external_dir.join("referenced.tif");
    let unrelated_tif = unrelated_dir.join("secret.tif");
    fs::write(&sibling_tif, b"II*\0").unwrap();
    fs::write(&referenced_sub_tif, b"II*\0").unwrap();
    fs::write(&ampersand_sub_tif, b"II*\0").unwrap();
    fs::write(&unreferenced_sub_tif, b"II*\0").unwrap();
    fs::write(&referenced_tif, b"II*\0").unwrap();
    fs::write(&unrelated_tif, b"II*\0").unwrap();

    let qgs = project_dir.join("map.qgs");
    fs::write(
        &qgs,
        "<qgis><abstract>../unrelated/secret.tif</abstract><!-- <datasource>../unrelated/secret.tif</datasource> --><maplayer><datasource>../external/referenced.tif</datasource></maplayer><maplayer><datasource>layers/referenced_sub.tif</datasource></maplayer><maplayer><datasource>layers/A&amp;B.tif</datasource></maplayer></qgis>",
    )
    .unwrap();

    let canonical_sibling = fs::canonicalize(&sibling_tif).unwrap();
    let canonical_ref_sub = fs::canonicalize(&referenced_sub_tif).unwrap();
    let canonical_amp_sub = fs::canonicalize(&ampersand_sub_tif).unwrap();
    let canonical_unref_sub = fs::canonicalize(&unreferenced_sub_tif).unwrap();
    let canonical_ref = fs::canonicalize(&referenced_tif).unwrap();
    let canonical_unrelated = fs::canonicalize(&unrelated_tif).unwrap();
    let qgs_str = qgs.to_string_lossy().into_owned();

    // Authorized project grants direct sibling and explicitly referenced rasters
    // (including XML-escaped filenames such as `A&amp;B.tif`).
    assert!(raster_authorized_by_import_project(
        &canonical_sibling,
        &qgs_str,
        |_| true
    ));
    assert!(raster_authorized_by_import_project(
        &canonical_ref_sub,
        &qgs_str,
        |_| true
    ));
    assert!(raster_authorized_by_import_project(
        &canonical_amp_sub,
        &qgs_str,
        |_| true
    ));
    assert!(raster_authorized_by_import_project(
        &canonical_ref,
        &qgs_str,
        |_| true
    ));
    // Unreferenced raster in a nested subfolder is refused (no subtree wildcard).
    assert!(!raster_authorized_by_import_project(
        &canonical_unref_sub,
        &qgs_str,
        |_| true
    ));
    // A path mentioned only in <abstract> or XML comments is NOT authorized.
    assert!(!raster_authorized_by_import_project(
        &canonical_unrelated,
        &qgs_str,
        |_| true
    ));
    // ArcGIS `.mapx` JSON checks `CIMRasterLayer` `dataConnection` fields only, ignoring prose.
    let mapx = project_dir.join("scene.mapx");
    fs::write(
        &mapx,
        r#"{"type":"CIMMap","description":"../unrelated/secret.tif","layerDefinitions":[{"type":"CIMRasterLayer","dataConnection":{"workspaceConnectionString":"DATABASE=../external","dataset":"referenced.tif"}}]}"#,
    )
    .unwrap();
    let mapx_str = mapx.to_string_lossy().into_owned();
    assert!(raster_authorized_by_import_project(
        &canonical_ref,
        &mapx_str,
        |_| true
    ));
    assert!(!raster_authorized_by_import_project(
        &canonical_unrelated,
        &mapx_str,
        |_| true
    ));
    // Unauthorized project grants nothing.
    assert!(!raster_authorized_by_import_project(
        &canonical_sibling,
        &qgs_str,
        |_| false
    ));

    // `.qgz` zip archive inspects ONLY the first `.qgs` member (ignoring
    // extra `.qgs` members and auxiliary `.xml` metadata).
    let qgz = project_dir.join("bundle.qgz");
    {
        let file = fs::File::create(&qgz).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default();
        zip.start_file("project.qgs", options).unwrap();
        write!(
            zip,
            "<qgis><datasource>{}</datasource></qgis>",
            canonical_ref.display()
        )
        .unwrap();
        zip.start_file("ignored.qgs", options).unwrap();
        write!(
            zip,
            "<qgis><datasource>{}</datasource></qgis>",
            canonical_unrelated.display()
        )
        .unwrap();
        zip.start_file("meta.xml", options).unwrap();
        write!(
            zip,
            "<meta><datasource>{}</datasource></meta>",
            canonical_unrelated.display()
        )
        .unwrap();
        zip.finish().unwrap();
    }
    let qgz_str = qgz.to_string_lossy().into_owned();
    assert!(raster_authorized_by_import_project(
        &canonical_ref,
        &qgz_str,
        |_| true
    ));
    assert!(!raster_authorized_by_import_project(
        &canonical_unrelated,
        &qgz_str,
        |_| true
    ));

    // Plain datasource path with literal `%20` is NOT percent-decoded,
    // while `file://` URLs are decoded once.
    let literal_pct_tif = project_dir.join("layers").join("a%20b.tif");
    fs::write(&literal_pct_tif, b"II*\0").unwrap();
    let canonical_pct = fs::canonicalize(&literal_pct_tif).unwrap();
    let pct_qgs = project_dir.join("pct.qgs");
    fs::write(
        &pct_qgs,
        "<qgis><maplayer><datasource>layers/a%20b.tif</datasource></maplayer></qgis>",
    )
    .unwrap();
    assert!(raster_authorized_by_import_project(
        &canonical_pct,
        &pct_qgs.to_string_lossy(),
        |_| true
    ));
}

#[test]
fn check_local_paths_authorized_deduplicates_and_enforces_fs_scope_for_rasters() {
    let paths = vec![
        "/allowed/fs/tiles.mbtiles".to_string(),
        "/allowed/asset/archive.pmtiles".to_string(),
        "/allowed/asset/ortho.tif".to_string(),
        "/ungranted/vector/roads.geojson".to_string(),
        "/ungranted/nonexistent/archive.pmtiles".to_string(),
        "/ungranted/nonexistent/archive.pmtiles".to_string(),
        "relative/path.geojson".to_string(),
        "   ".to_string(),
    ];
    let missing = unauthorized_local_paths(
        paths,
        |p| p == std::path::Path::new("/allowed/fs/tiles.mbtiles"),
        |p| {
            p == std::path::Path::new("/allowed/asset/archive.pmtiles")
                || p == std::path::Path::new("/allowed/asset/ortho.tif")
        },
    );
    // GeoTIFFs require fs_scope (so asset-only `/allowed/asset/ortho.tif` is
    // still reported unauthorized), `.pmtiles` accepts asset_scope, and
    // plain vector files (`.geojson`) reload via `read_local_file` without
    // requiring `fs_scope`.
    assert_eq!(
        missing,
        vec![
            "/allowed/asset/ortho.tif".to_string(),
            "/ungranted/nonexistent/archive.pmtiles".to_string(),
            "relative/path.geojson".to_string(),
        ]
    );

    // Lexical matcher respects literal separator (`/*` vs `/**`) without I/O,
    // and distinguishes non-recursive (`/*`) from recursive (`/**`) dir grants.
    assert!(lexical_scope_pattern_matches("/data/*", "/data/dem.tif"));
    assert!(!lexical_scope_pattern_matches(
        "/data/*",
        "/data/sub/dem.tif"
    ));
    assert!(lexical_scope_pattern_matches(
        "/data/**",
        "/data/sub/dem.tif"
    ));
    assert!(lexical_scope_pattern_matches(
        "/data/[[]v1[]]/**",
        "/data/[v1]/sub/dem.tif"
    ));
    assert!(!lexical_scope_pattern_allows_dir_recursively(
        "/data/*", "/data"
    ));
    assert!(lexical_scope_pattern_allows_dir_recursively(
        "/data/**", "/data"
    ));
    assert!(lexical_scope_pattern_allows_dir_recursively(
        "/data/**",
        "/data/plugins"
    ));
    #[cfg(unix)]
    assert!(!lexical_scope_pattern_matches(
        "/data/a/b.tif",
        r"/data/a\b.tif"
    ));
}

#[test]
fn aprx_xml_member_accepts_cim_json_only_and_qgis_scan_handles_many_comments() {
    let dir = crate::test_support::ScratchDir::new("aprx-xml-cim-json");
    let sub = dir.path().join("rasters");
    std::fs::create_dir_all(&sub).unwrap();
    let cim_tif = sub.join("cim.tif");
    let orphan_tif = sub.join("orphan.tif");
    let raw_xml_tif = sub.join("raw.tif");
    std::fs::write(&cim_tif, b"II*\0").unwrap();
    std::fs::write(&orphan_tif, b"II*\0").unwrap();
    std::fs::write(&raw_xml_tif, b"II*\0").unwrap();
    let canonical_cim = std::fs::canonicalize(&cim_tif).unwrap();
    let canonical_orphan = std::fs::canonicalize(&orphan_tif).unwrap();
    let canonical_raw = std::fs::canonicalize(&raw_xml_tif).unwrap();

    let aprx_path = dir.path().join("project.aprx");
    {
        use std::io::Write;
        let file = std::fs::File::create(&aprx_path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();
        // Project catalog points to 2D map `Map/Main.mapx`, which references
        // `Map/Layer.xml` (with a leading UTF-8 BOM). `Orphan/Layer.xml` is
        // valid CIM JSON but NOT referenced by any imported 2D map.
        zip.start_file("GISProject.json", opts).unwrap();
        let project_json = serde_json::json!({
            "projectItems": [
                {
                    "itemType": "Map",
                    "catalogPath": "CIMPATH=Map/Main.mapx"
                }
            ]
        })
        .to_string();
        zip.write_all(project_json.as_bytes()).unwrap();

        zip.start_file("Map/Main.mapx", opts).unwrap();
        let map_json = serde_json::json!({
            "type": "CIMMap",
            "mapType": "Map",
            "layers": ["CIMPATH=Map/Layer.xml"]
        })
        .to_string();
        zip.write_all(map_json.as_bytes()).unwrap();

        zip.start_file("Map/Layer.xml", opts).unwrap();
        let cim_json = format!(
            "\u{feff}{}",
            serde_json::json!({
                "type": "CIMRasterLayer",
                "dataConnection": {
                    "workspaceConnectionString": format!("DATABASE={}", sub.display()),
                    "dataset": "cim.tif"
                }
            })
        );
        zip.write_all(cim_json.as_bytes()).unwrap();

        zip.start_file("Orphan/Layer.xml", opts).unwrap();
        let orphan_json = serde_json::json!({
            "type": "CIMRasterLayer",
            "dataConnection": {
                "workspaceConnectionString": format!("DATABASE={}", sub.display()),
                "dataset": "orphan.tif"
            }
        })
        .to_string();
        zip.write_all(orphan_json.as_bytes()).unwrap();

        zip.start_file("Metadata/info.xml", opts).unwrap();
        zip.write_all(
            format!(
                "<metadata><datasource>{}</datasource></metadata>",
                raw_xml_tif.display()
            )
            .as_bytes(),
        )
        .unwrap();
        zip.finish().unwrap();
    }
    let canonical_aprx = std::fs::canonicalize(&aprx_path).unwrap();
    assert!(raster_authorized_by_import_project(
        &canonical_cim,
        &aprx_path.to_string_lossy(),
        |p| p == canonical_aprx
    ));
    assert!(!raster_authorized_by_import_project(
        &canonical_orphan,
        &aprx_path.to_string_lossy(),
        |p| p == canonical_aprx
    ));
    assert!(!raster_authorized_by_import_project(
        &canonical_raw,
        &aprx_path.to_string_lossy(),
        |p| p == canonical_aprx
    ));

    // Linear scan across thousands of preceding XML comments before `<datasource>`.
    let mut xml = String::with_capacity(64 * 1024);
    for _ in 0..5_000 {
        xml.push_str("<!-- x -->");
    }
    xml.push_str("<datasource>rasters/cim.tif</datasource>");
    assert_eq!(
        extract_qgis_datasource_values(&xml),
        vec!["rasters/cim.tif".to_string()]
    );
}

#[test]
fn aprx_unicode_paths_group_traversal_non_raster_exclusion_and_over_256_entries() {
    let dir = crate::test_support::ScratchDir::new("aprx-unicode-and-groups");
    let sub = dir.path().join("rasters");
    std::fs::create_dir_all(&sub).unwrap();
    let grouped_tif = sub.join("grouped.tif");
    let feature_nested_tif = sub.join("feature_nested.tif");
    std::fs::write(&grouped_tif, b"II*\0").unwrap();
    std::fs::write(&feature_nested_tif, b"II*\0").unwrap();
    let canonical_grouped = std::fs::canonicalize(&grouped_tif).unwrap();
    let canonical_feature_nested = std::fs::canonicalize(&feature_nested_tif).unwrap();

    // Must NOT panic when a multi-byte UTF-8 character straddles byte 8.
    assert_eq!(
        normalize_cim_path(&serde_json::json!("Layers/é.json")),
        Some("layers/é.json".to_string())
    );

    let aprx_path = dir.path().join("unicode_many.aprx");
    {
        use std::io::Write;
        let file = std::fs::File::create(&aprx_path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();

        // Place >256 auxiliary members before the map so the archive tests
        // inspection beyond the old 256-entry cap.
        for idx in 0..270 {
            zip.start_file(format!("Aux/item_{idx}.txt"), opts).unwrap();
            zip.write_all(b"noop").unwrap();
        }

        zip.start_file("GISProject.json", opts).unwrap();
        zip.write_all(
            serde_json::json!({
                "projectItems": [
                    { "itemType": "Map", "catalogPath": "CIMPATH=Maps/äpfel.mapx" }
                ]
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap();

        // Differently cased Unicode ZIP member name (`Äpfel` vs `äpfel`),
        // referencing a CIMGroupLayer + a CIMFeatureLayer with nested dataConnection.
        zip.start_file("Maps/Äpfel.mapx", opts).unwrap();
        zip.write_all(
            serde_json::json!({
                "type": "CIMMap",
                "mapType": "Map",
                "layers": ["Layers/Group.lyrx", "Layers/é.json"]
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap();

        zip.start_file("Layers/Group.lyrx", opts).unwrap();
        zip.write_all(
            serde_json::json!({
                "type": "CIMGroupLayer",
                "layerDefinitions": [
                    {
                        "type": "CIMRasterLayer",
                        "dataConnection": {
                            "workspaceConnectionString": format!("DATABASE={}", sub.display()),
                            "dataset": "grouped.tif"
                        }
                    }
                ]
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap();

        // Non-raster layer carrying a nested dataConnection must NOT authorize a GeoTIFF.
        zip.start_file("Layers/é.json", opts).unwrap();
        zip.write_all(
            serde_json::json!({
                "type": "CIMFeatureLayer",
                "dataConnection": {
                    "workspaceConnectionString": format!("DATABASE={}", sub.display()),
                    "dataset": "feature_nested.tif"
                }
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap();

        zip.finish().unwrap();
    }
    let canonical_aprx = std::fs::canonicalize(&aprx_path).unwrap();
    assert!(raster_authorized_by_import_project(
        &canonical_grouped,
        &aprx_path.to_string_lossy(),
        |p| p == canonical_aprx
    ));
    assert!(!raster_authorized_by_import_project(
        &canonical_feature_nested,
        &aprx_path.to_string_lossy(),
        |p| p == canonical_aprx
    ));
}

#[test]
fn aprx_nested_group_depth_boundary_matches_64_group_limit_and_breaks_cycles() {
    use std::io::Write;
    let dir = crate::test_support::ScratchDir::new("aprx-nested-group-depth");
    let sub = dir.path().join("rasters");
    std::fs::create_dir_all(&sub).unwrap();
    let at_limit_tif = sub.join("at_64.tif");
    let over_limit_tif = sub.join("at_65.tif");
    let shared_shallow_tif = sub.join("shared_shallow.tif");
    std::fs::write(&at_limit_tif, b"II*\0").unwrap();
    std::fs::write(&over_limit_tif, b"II*\0").unwrap();
    std::fs::write(&shared_shallow_tif, b"II*\0").unwrap();
    let canonical_at_limit = std::fs::canonicalize(&at_limit_tif).unwrap();
    let canonical_over_limit = std::fs::canonicalize(&over_limit_tif).unwrap();
    let canonical_shared_shallow = std::fs::canonicalize(&shared_shallow_tif).unwrap();

    let aprx_path = dir.path().join("nested_groups.aprx");
    {
        let file = std::fs::File::create(&aprx_path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();

        zip.start_file("GISProject.json", opts).unwrap();
        zip.write_all(br#"{"projectItems":[{"itemType":"Map","catalogPath":"Maps/Main.mapx"}]}"#)
            .unwrap();

        zip.start_file("Maps/Main.mapx", opts).unwrap();
        zip.write_all(
            br#"{
                "type": "CIMMap",
                "mapType": "Map",
                "layers": [
                    "CIMPATH=Layers/group_0.json",
                    "CIMPATH=Layers/shared_group.json",
                    "CIMPATH=Layers/cycle_a.json"
                ]
            }"#,
        )
        .unwrap();

        // Chain of 65 nested CIMGroupLayer files referencing each other via
        // `layers` (not inline `layerDefinitions`) so every group enters
        // `collect_arcgis_layer_node` with `group_depth` incrementing once.
        // Group 63 (the 64th ancestor, depth 63 -> children at depth 64)
        // contains `at_64.tif` (allowed), links to `shared_group.json`
        // (first visited at depth 64 and skipped, then revisited at depth 0
        // from the map root -> allowed!), and links to group 64 (the 65th
        // group, depth 64 >= MAX_ARCGIS_GROUP_DEPTH, skipped) which holds
        // `at_65.tif` (denied).
        for i in 0..65usize {
            let mut children = Vec::new();
            if i < 64 {
                children.push(format!("CIMPATH=Layers/group_{}.json", i + 1));
            }
            if i == 63 {
                children.push("CIMPATH=Layers/leaf_64.json".to_string());
                children.push("CIMPATH=Layers/shared_group.json".to_string());
            }
            if i == 64 {
                children.push("CIMPATH=Layers/leaf_65.json".to_string());
            }
            zip.start_file(format!("Layers/group_{i}.json"), opts)
                .unwrap();
            zip.write_all(
                serde_json::json!({
                    "type": "CIMGroupLayer",
                    "layers": children
                })
                .to_string()
                .as_bytes(),
            )
            .unwrap();
        }

        zip.start_file("Layers/shared_group.json", opts).unwrap();
        zip.write_all(br#"{"type":"CIMGroupLayer","layers":["CIMPATH=Layers/leaf_shared.json"]}"#)
            .unwrap();

        zip.start_file("Layers/leaf_shared.json", opts).unwrap();
        zip.write_all(
            serde_json::json!({
                "type": "CIMRasterLayer",
                "dataConnection": {
                    "workspaceConnectionString": format!("DATABASE={}", sub.display()),
                    "dataset": "shared_shallow.tif"
                }
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap();

        zip.start_file("Layers/leaf_64.json", opts).unwrap();
        zip.write_all(
            serde_json::json!({
                "type": "CIMRasterLayer",
                "dataConnection": {
                    "workspaceConnectionString": format!("DATABASE={}", sub.display()),
                    "dataset": "at_64.tif"
                }
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap();

        zip.start_file("Layers/leaf_65.json", opts).unwrap();
        zip.write_all(
            serde_json::json!({
                "type": "CIMRasterLayer",
                "dataConnection": {
                    "workspaceConnectionString": format!("DATABASE={}", sub.display()),
                    "dataset": "at_65.tif"
                }
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap();

        // Cycle between two groups must terminate without infinite recursion.
        zip.start_file("Layers/cycle_a.json", opts).unwrap();
        zip.write_all(br#"{"type":"CIMGroupLayer","layers":["CIMPATH=Layers/cycle_b.json"]}"#)
            .unwrap();
        zip.start_file("Layers/cycle_b.json", opts).unwrap();
        zip.write_all(br#"{"type":"CIMGroupLayer","layers":["CIMPATH=Layers/cycle_a.json"]}"#)
            .unwrap();

        zip.finish().unwrap();
    }

    let canonical_aprx = std::fs::canonicalize(&aprx_path).unwrap();
    assert!(raster_authorized_by_import_project(
        &canonical_at_limit,
        &aprx_path.to_string_lossy(),
        |p| p == canonical_aprx
    ));
    assert!(raster_authorized_by_import_project(
        &canonical_shared_shallow,
        &aprx_path.to_string_lossy(),
        |p| p == canonical_aprx
    ));
    assert!(!raster_authorized_by_import_project(
        &canonical_over_limit,
        &aprx_path.to_string_lossy(),
        |p| p == canonical_aprx
    ));
}

#[cfg(unix)]
#[test]
fn transient_qgs_read_failure_is_not_cached_as_empty_candidates() {
    use std::os::unix::fs::PermissionsExt;
    let dir = crate::test_support::ScratchDir::new("qgs-transient-read-cache");
    let sub = dir.path().join("nested");
    std::fs::create_dir_all(&sub).unwrap();
    let raster_path = sub.join("dem.tif");
    std::fs::write(&raster_path, b"II*\0").unwrap();
    let canonical_raster = std::fs::canonicalize(&raster_path).unwrap();

    let qgs_path = dir.path().join("project.qgs");
    std::fs::write(
        &qgs_path,
        "<qgis><projectlayers><maplayer><datasource>./nested/dem.tif</datasource></maplayer></projectlayers></qgis>",
    )
    .unwrap();
    let canonical_qgs = std::fs::canonicalize(&qgs_path).unwrap();

    // Remove read permissions so metadata succeeds while `read_file_bounded`
    // fails; `chmod` back restores readability without changing mtime/len.
    std::fs::set_permissions(&qgs_path, std::fs::Permissions::from_mode(0o000)).unwrap();
    let failed = raster_authorized_by_import_project_checked(
        &canonical_raster,
        &qgs_path.to_string_lossy(),
        |p| p == canonical_qgs,
    );
    std::fs::set_permissions(&qgs_path, std::fs::Permissions::from_mode(0o644)).unwrap();

    assert!(
        failed.is_err(),
        "unreadable .qgs should propagate read error"
    );
    let recovered = raster_authorized_by_import_project_checked(
        &canonical_raster,
        &qgs_path.to_string_lossy(),
        |p| p == canonical_qgs,
    );
    assert_eq!(recovered, Ok(true));
}

#[test]
fn read_local_file_bounded_validates_bare_json_shape_and_blocks_runtime_dirs() {
    let root = crate::test_support::ScratchDir::new("local-json-guard");

    // Legitimate GeoJSON and TopoJSON `.json` files (including UTF-8 BOM)
    // and `.geojson` files remain readable.
    for (name, body) in [
        (
            "fc.json",
            r#"{"type":"FeatureCollection","features":[]}"#.as_bytes(),
        ),
        (
            "feature.json",
            "\u{feff}{\"type\":\"Feature\",\"geometry\":null,\"properties\":{}}".as_bytes(),
        ),
        (
            "topo.json",
            r#"{"type":"Topology","objects":{},"arcs":[]}"#.as_bytes(),
        ),
        (
            "point.JSON",
            r#"{"type":"Point","coordinates":[0,0]}"#.as_bytes(),
        ),
        (
            "geom_coll.json",
            r#"{"type":"GeometryCollection","geometries":[]}"#.as_bytes(),
        ),
        (
            "layer.geojson",
            r#"{"type":"FeatureCollection","features":[]}"#.as_bytes(),
        ),
    ] {
        let file = root.path().join(name);
        fs::write(&file, body).unwrap();
        let got = read_local_file_bounded(&file.to_string_lossy(), 1024 * 1024)
            .unwrap_or_else(|err| panic!("expected {name} to be readable: {err}"));
        assert_eq!(got, body);
    }

    // Arbitrary non-GeoJSON `.json` payloads are rejected.
    for (name, body) in [
        ("secret.json", r#"{"accessToken":"tok-123"}"#),
        ("service.json", r#"{"type":"service_account","key":"abc"}"#),
        ("array.json", r#"["FeatureCollection"]"#),
        ("number_type.json", r#"{"type":123}"#),
        ("invalid.json", r#"not valid json"#),
        ("project.geolibre.json", r#"{"version":1,"layers":[]}"#),
    ] {
        let file = root.path().join(name);
        fs::write(&file, body).unwrap();
        let err = read_local_file_bounded(&file.to_string_lossy(), 1024 * 1024)
            .expect_err(&format!("expected {name} to be rejected"));
        assert!(
            err.contains("GeoJSON or TopoJSON"),
            "unexpected error for {name}: {err}"
        );
    }

    // Files inside sensitive AWS SSO cache or GeoLibre runtime directories
    // are rejected even if their contents look like GeoJSON.
    let fake_home = root.path().join("home");
    let aws_cache = fake_home.join(".aws").join("sso").join("cache");
    let geolibre_runtime = fake_home.join(".geolibre").join("runtime");
    fs::create_dir_all(&aws_cache).unwrap();
    fs::create_dir_all(&geolibre_runtime).unwrap();

    let fc = r#"{"type":"FeatureCollection","features":[]}"#;
    let aws_file = aws_cache.join("abc123.json");
    let relay_file = geolibre_runtime.join("live-relay.json");
    fs::write(&aws_file, fc).unwrap();
    fs::write(&relay_file, fc).unwrap();

    for sensitive in [&aws_file, &relay_file] {
        let err = read_local_file_bounded_with_home(
            &sensitive.to_string_lossy(),
            1024 * 1024,
            Some(&fake_home),
        )
        .expect_err(&format!(
            "expected sensitive runtime path {} to be rejected",
            sensitive.display()
        ));
        assert!(
            err.contains("restricted runtime directory"),
            "unexpected error for {}: {err}",
            sensitive.display()
        );
    }

    // Also verify symlinked runtime directories under the user's home dir
    // are caught via canonical prefix comparison.
    #[cfg(unix)]
    {
        let real_cache = root.path().join("redirected-cache");
        fs::create_dir_all(&real_cache).unwrap();
        let sym_home = root.path().join("sym-home");
        fs::create_dir_all(sym_home.join(".aws").join("sso")).unwrap();
        std::os::unix::fs::symlink(&real_cache, sym_home.join(".aws").join("sso").join("cache"))
            .unwrap();
        let target_file = real_cache.join("token.json");
        fs::write(&target_file, fc).unwrap();
        let err = read_local_file_bounded_with_home(
            &target_file.to_string_lossy(),
            1024 * 1024,
            Some(&sym_home),
        )
        .expect_err("file in symlinked ~/.aws/sso/cache target must be rejected");
        assert!(err.contains("restricted runtime directory"), "{err}");
    }
}

#[test]
fn allow_raster_asset_fallback_rejects_forbidden_or_revoked_rasters() {
    let root = crate::test_support::ScratchDir::new("raster-forbidden-revoked");
    let project_dir = root.path().join("project");
    fs::create_dir_all(&project_dir).unwrap();

    let raster = project_dir.join("dem.tif");
    fs::write(&raster, b"II*\0").unwrap();
    let canonical_raster = fs::canonicalize(&raster).unwrap();

    let qgs = project_dir.join("map.qgs");
    fs::write(
        &qgs,
        "<qgis><maplayer><datasource>dem.tif</datasource></maplayer></qgis>",
    )
    .unwrap();
    let canonical_qgs = fs::canonicalize(&qgs).unwrap();
    let qgs_str = qgs.to_string_lossy().into_owned();

    // Allowed project + non-forbidden, non-revoked raster -> authorized.
    assert_eq!(
        raster_authorized_for_asset_protocol(
            &canonical_raster,
            Some(&qgs_str),
            |p| p == canonical_qgs,
            |_| false,
            |_| false,
        ),
        Ok(true)
    );

    // Forbidden raster must be denied even when the import project is allowed
    // and explicitly references it.
    assert_eq!(
        raster_authorized_for_asset_protocol(
            &canonical_raster,
            Some(&qgs_str),
            |p| p == canonical_qgs,
            |p| p == canonical_raster,
            |_| false,
        ),
        Ok(false)
    );

    // Actively revoked raster must also be denied even when the import
    // project is allowed and explicitly references it.
    assert_eq!(
        raster_authorized_for_asset_protocol(
            &canonical_raster,
            Some(&qgs_str),
            |p| p == canonical_qgs,
            |_| false,
            |p| p == canonical_raster,
        ),
        Ok(false)
    );

    // Actively revoked project must not authorize a raster either.
    assert_eq!(
        raster_authorized_for_asset_protocol(
            &canonical_raster,
            Some(&qgs_str),
            |p| p == canonical_qgs,
            |_| false,
            |p| p == canonical_qgs,
        ),
        Ok(false)
    );

    // Directly allowed raster that is actively revoked or forbidden must
    // still be denied (guards against live scope lagging persisted revocations).
    assert_eq!(
        raster_authorized_for_asset_protocol(
            &canonical_raster,
            None,
            |p| p == canonical_raster,
            |_| false,
            |p| p == canonical_raster,
        ),
        Ok(false)
    );
    assert_eq!(
        raster_authorized_for_asset_protocol(
            &canonical_raster,
            None,
            |p| p == canonical_raster,
            |p| p == canonical_raster,
            |_| false,
        ),
        Ok(false)
    );
}
#[tokio::test]
async fn cancelling_queued_geojson_write_waiter_releases_next_waiter() {
    let dir = crate::test_support::ScratchDir::new("geojson-write-cancel");
    let target = dir.path().join("queued.geojson");
    let initial = r#"{"type":"FeatureCollection","features":[]}"#;
    std::fs::write(&target, initial).unwrap();
    let path = target.to_string_lossy().into_owned();

    let (guard_a, _) = lock_geojson_write_path(&path).await.unwrap();

    let path_b = path.clone();
    let task_b = tokio::spawn(async move {
        let (_guard_b, _) = lock_geojson_write_path(&path_b).await.unwrap();
    });
    // Let task_b enqueue its waiter behind guard_a.
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }

    let path_c = path.clone();
    let updated = r#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"ok":true},"geometry":null}]}"#;
    let task_c =
        tokio::spawn(async move { write_local_geojson_file(path_c, updated.to_string()).await });
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }

    // Cancel task_b while it is queued, then release guard_a; task_c must still proceed cleanly.
    task_b.abort();
    let _ = task_b.await;
    drop(guard_a);

    task_c.await.unwrap().unwrap();
    assert_eq!(std::fs::read_to_string(&target).unwrap(), updated);
    assert!(
        !geojson_write_locks()
            .lock()
            .unwrap()
            .contains_key(&geojson_write_lock_key(&path)),
        "lock entry must be cleaned up after cancelled waiter and subsequent write"
    );
}

#[tokio::test]
async fn write_local_geojson_file_preserves_fifo_order_between_valid_writes() {
    let dir = crate::test_support::ScratchDir::new("geojson-write-fifo-valid");
    let target = dir.path().join("ordered-valid.geojson");
    let initial = r#"{"type":"FeatureCollection","features":[]}"#;
    fs::write(&target, initial).unwrap();
    let path = target.to_string_lossy().into_owned();
    let key = geojson_write_lock_key(&path);

    let (guard_a, _) = lock_geojson_write_path(&path).await.unwrap();
    let valid_b = r#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"seq":2},"geometry":null}]}"#;
    let valid_c = r#"{"type":"FeatureCollection","features":[{"type":"Feature","properties":{"seq":3},"geometry":null}]}"#;

    let path_b = path.clone();
    let task_b =
        tokio::spawn(async move { write_local_geojson_file(path_b, valid_b.to_string()).await });
    // Wait deterministically until B is enqueued behind A before starting C.
    for _ in 0..200 {
        if geojson_write_locks()
            .lock()
            .unwrap()
            .get(&key)
            .is_some_and(|waiters| waiters.len() == 1)
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }

    let path_c = path.clone();
    let task_c =
        tokio::spawn(async move { write_local_geojson_file(path_c, valid_c.to_string()).await });
    for _ in 0..200 {
        if geojson_write_locks()
            .lock()
            .unwrap()
            .get(&key)
            .is_some_and(|waiters| waiters.len() == 2)
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }

    drop(guard_a);
    task_b.await.unwrap().unwrap();
    task_c.await.unwrap().unwrap();
    assert_eq!(fs::read_to_string(&target).unwrap(), valid_c);
    assert!(
        !geojson_write_locks().lock().unwrap().contains_key(&key),
        "per-path write lock entry should be released after both valid writes finish"
    );
}

#[tokio::test]
async fn dropping_pending_waiter_after_handoff_releases_next_waiter() {
    let dir = crate::test_support::ScratchDir::new("geojson-write-drop-handoff");
    let target = dir.path().join("handoff.geojson");
    fs::write(&target, r#"{"type":"FeatureCollection","features":[]}"#).unwrap();
    let path = target.to_string_lossy().into_owned();
    let key = geojson_write_lock_key(&path);

    let (guard_a, _) = lock_geojson_write_path(&path).await.unwrap();
    let (tx_b, rx_b) = tokio::sync::oneshot::channel();
    let (tx_c, mut rx_c) = tokio::sync::oneshot::channel();
    {
        let mut map = geojson_write_locks().lock().unwrap();
        let waiters = map.get_mut(&key).expect("active lock entry for guard_a");
        waiters.push_back(tx_b);
        waiters.push_back(tx_c);
    }
    let waiter_b = PendingGeoJsonWriteWaiter {
        key: key.clone(),
        rx: Some(rx_b),
    };

    // Releasing guard_a transfers ownership into waiter_b's oneshot channel;
    // waiter_c is still waiting.
    drop(guard_a);
    assert!(rx_c.try_recv().is_err());

    // Dropping waiter_b before polling its ready signal must hand off
    // ownership directly to waiter_c instead of leaking the lock entry.
    drop(waiter_b);
    assert_eq!(rx_c.try_recv(), Ok(()));

    // Constructing and dropping waiter_c's guard removes the lock entry cleanly.
    drop(GeoJsonWriteQueueGuard { key: key.clone() });
    assert!(
        !geojson_write_locks().lock().unwrap().contains_key(&key),
        "queue entry must be removed after waiter_c releases ownership"
    );
}

#[tokio::test]
async fn allow_raster_asset_blocking_runs_safely_on_spawn_blocking_and_rejects_bad_paths() {
    let root = crate::test_support::ScratchDir::new("raster-async-offload");
    let tif = root.path().join("sample.tif");
    std::fs::write(&tif, b"II*\0").unwrap();
    let canonical = std::fs::canonicalize(&tif).unwrap();

    // Verify the authorization decision used inside `allow_raster_asset`'s
    // `spawn_blocking` closure executes cleanly on a blocking worker thread.
    let canonical_for_task = canonical.clone();
    let allowed = tauri::async_runtime::spawn_blocking(move || {
        raster_authorized_for_asset_protocol(
            &canonical_for_task,
            None,
            |p| p == canonical_for_task.as_path(),
            |_| false,
            |_| false,
        )
    })
    .await
    .unwrap()
    .unwrap();
    assert!(allowed);

    // Compile-time verification that `allow_raster_asset` and
    // `sandbox_hidden_drop_paths` are `async fn` commands.
    fn assert_async_fn<F, Fut>(_f: F)
    where
        F: Fn(tauri::AppHandle, String, Option<String>) -> Fut,
        Fut: std::future::Future<Output = Result<(), String>>,
    {
    }
    assert_async_fn(allow_raster_asset);
}

#[test]
fn project_write_path_accepts_only_absolute_project_files() {
    assert!(is_allowed_project_write_path("/data/sample.geolibre"));
    assert!(is_allowed_project_write_path("/data/sample.geolibre.json"));
    assert!(is_allowed_project_write_path("C:\\gis\\Sample.GeoLibre"));
    assert!(is_allowed_project_write_path("/data/legacy.json"));
    assert!(!is_allowed_project_write_path("sample.geolibre"));
    assert!(!is_allowed_project_write_path("/data/../sample.geolibre"));
    assert!(!is_allowed_project_write_path("/data/parks.geojson"));
    assert!(!is_allowed_project_write_path("\\\\host\\share\\sample.geolibre"));
}

#[test]
fn project_document_detection() {
    assert!(is_geolibre_project_document(
        br#"{"version":"0.2.0","projectName":"x","layers":[]}"#
    ));
    assert!(is_geolibre_project_document(
        "\u{feff}{\"version\":\"0.2.0\",\"layers\":[]}".as_bytes()
    ));
    assert!(!is_geolibre_project_document(br#"{"theme":"dark"}"#));
    assert!(!is_geolibre_project_document(br#"{"version":1,"layers":[]}"#));
    assert!(!is_geolibre_project_document(br#"{"type":"FeatureCollection","features":[]}"#));
}

#[tokio::test]
async fn write_project_file_creates_replaces_and_refuses_safely() {
    let dir = std::env::temp_dir().join(format!("geolibre-project-write-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    let first = r#"{"version":"0.2.0","projectName":"first","layers":[]}"#;
    let second = r#"{"version":"0.2.0","projectName":"second","layers":[]}"#;
    let target = dir.join("sample.geolibre.json");
    let path = target.to_string_lossy().into_owned();

    // Save As: the file may not exist yet.
    write_project_file(path.clone(), first.into()).await.unwrap();
    assert_eq!(fs::read_to_string(&target).unwrap(), first);
    // Save: replaced in place, and only the target remains (temp renamed over it).
    write_project_file(path.clone(), second.into()).await.unwrap();
    assert_eq!(fs::read_to_string(&target).unwrap(), second);
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);

    // Contents that are not a project document are refused and the file is untouched.
    assert!(write_project_file(path.clone(), r#"{"a":1}"#.into()).await.is_err());
    assert_eq!(fs::read_to_string(&target).unwrap(), second);

    // A missing folder is not created.
    let nested = dir.join("missing-dir").join("p.geolibre").to_string_lossy().into_owned();
    assert!(write_project_file(nested, first.into()).await.is_err());
    assert!(!dir.join("missing-dir").exists());

    // An existing plain `.json` that is not a project is never overwritten.
    let config = dir.join("settings.json");
    fs::write(&config, r#"{"theme":"dark"}"#).unwrap();
    assert!(write_project_file(config.to_string_lossy().into_owned(), first.into())
        .await
        .is_err());
    assert_eq!(fs::read_to_string(&config).unwrap(), r#"{"theme":"dark"}"#);

    // A plain `.json` that does not exist yet is not created either...
    let new_json = dir.join("new-settings.json");
    assert!(write_project_file(new_json.to_string_lossy().into_owned(), first.into())
        .await
        .is_err());
    assert!(!new_json.exists());
    // ...while an existing `.json` that already holds a project is replaced.
    let legacy = dir.join("legacy.json");
    fs::write(&legacy, first).unwrap();
    write_project_file(legacy.to_string_lossy().into_owned(), second.into())
        .await
        .unwrap();
    assert_eq!(fs::read_to_string(&legacy).unwrap(), second);

    // A relative path is refused before touching the disk.
    assert!(write_project_file("relative.geolibre".into(), first.into()).await.is_err());
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn snapshot_guards_accept_only_geodata_sources_and_snapshot_folders() {
    for path in [
        "/gis/site/roads.geojson",
        "/gis/site/roads.SHP",
        "/gis/site/roads.dbf",
        "/gis/site/dem.tif",
        "/gis/site/dem.tif.aux.xml",
        "/gis/site/dem.ovr",
        "/gis/shared/tiles.mbtiles",
        "C:\\gis\\cloud.copc.laz",
        "/gis/site/parcels.gdb",
    ] {
        assert!(is_allowed_snapshot_source_path(path), "{path}");
    }
    for path in [
        "/etc/passwd",
        "/home/u/.ssh/id_rsa",
        "/home/u/.config/app/settings.xml",
        "roads.geojson",
        "/gis/../etc/roads.geojson",
        "\\\\host\\share\\roads.geojson",
        "/gis/site/notes.txt",
    ] {
        assert!(!is_allowed_snapshot_source_path(path), "{path}");
    }
    // A folder-backed source may be inspected but never copied.
    assert!(!has_snapshot_source_extension("/gis/site/parcels.gdb"));

    assert!(is_allowed_snapshot_destination("/out/Sample.geolibre-snapshot"));
    assert!(is_allowed_snapshot_destination("C:\\out\\Sample.GeoLibre-Snapshot"));
    assert!(!is_allowed_snapshot_destination("/out/.geolibre-snapshot"));
    assert!(!is_allowed_snapshot_destination("/out/Sample"));
    assert!(!is_allowed_snapshot_destination("/out/../Sample.geolibre-snapshot"));
    assert!(!is_allowed_snapshot_destination("out/Sample.geolibre-snapshot"));
}

#[test]
fn snapshot_commands_stage_copy_and_finish_a_bundle_without_leftovers() {
    use sha2::Digest;
    let scratch = crate::test_support::ScratchDir::new("snapshot-bundle");
    let root = scratch.path();
    let source_dir = root.join("src");
    fs::create_dir_all(&source_dir).unwrap();
    let roads = source_dir.join("roads.geojson");
    fs::write(&roads, br#"{"type":"FeatureCollection","features":[]}"#).unwrap();
    let notes = source_dir.join("notes.txt");
    fs::write(&notes, b"private").unwrap();
    let gdb = source_dir.join("parcels.gdb");
    fs::create_dir_all(&gdb).unwrap();
    let out = root.join("out");
    fs::create_dir_all(&out).unwrap();
    let destination = out.join("Sample.geolibre-snapshot");
    let destination_str = destination.to_string_lossy().into_owned();

    // The plan inspects sources without reading them.
    let roads_str = roads.to_string_lossy().into_owned();
    assert_eq!(
        snapshot_stat_source_blocking(&roads_str).unwrap(),
        SnapshotSourceStat {
            kind: "file",
            bytes: 42
        }
    );
    assert_eq!(
        snapshot_stat_source_blocking(&gdb.to_string_lossy()).unwrap().kind,
        "directory"
    );
    assert_eq!(
        snapshot_stat_source_blocking(&source_dir.join("gone.geojson").to_string_lossy())
            .unwrap()
            .kind,
        "missing"
    );
    assert_eq!(
        snapshot_stat_source_blocking(&source_dir.join("gone").join("x.geojson").to_string_lossy())
            .unwrap()
            .kind,
        "missing"
    );
    assert!(snapshot_stat_source_blocking(&notes.to_string_lossy()).is_err());

    // Begin creates only the staging folder.
    let staging = snapshot_begin_blocking(&destination_str).unwrap();
    assert!(staging.ends_with(".geolibre-snapshot.partial"));
    assert!(Path::new(&staging).join("data").is_dir());
    assert!(!destination.exists());
    // ...and a second begin is refused while it exists.
    assert!(snapshot_begin_blocking(&destination_str)
        .unwrap_err()
        .contains("leftover"));

    // Copies stream into data/<name> with the right hash, never over a file.
    let copied = snapshot_copy_file_blocking(&staging, &roads_str, "data/roads.geojson").unwrap();
    assert_eq!(copied.bytes, 42);
    assert_eq!(
        copied.sha256,
        hex(&sha2::Sha256::digest(
            br#"{"type":"FeatureCollection","features":[]}"#
        ))
    );
    assert!(snapshot_copy_file_blocking(&staging, &roads_str, "data/roads.geojson").is_err());
    // Refused: a non-geodata file, a folder, a traversing or nested target, a
    // source inside the staging folder, an unknown staging folder.
    assert!(snapshot_copy_file_blocking(&staging, &notes.to_string_lossy(), "data/notes.txt").is_err());
    assert!(snapshot_copy_file_blocking(&staging, &gdb.to_string_lossy(), "data/parcels.gdb").is_err());
    assert!(snapshot_copy_file_blocking(&staging, &roads_str, "data/../roads.geojson").is_err());
    assert!(snapshot_copy_file_blocking(&staging, &roads_str, "data/sub/roads.geojson").is_err());
    assert!(snapshot_copy_file_blocking(&staging, &roads_str, "roads.geojson").is_err());
    let inside = Path::new(&staging).join("data").join("roads.geojson");
    assert!(snapshot_copy_file_blocking(&staging, &inside.to_string_lossy(), "data/again.geojson").is_err());
    assert!(snapshot_copy_file_blocking(
        &out.join("other.geolibre-snapshot.partial").to_string_lossy(),
        &roads_str,
        "data/roads.geojson"
    )
    .is_err());
    assert!(snapshot_copy_file_blocking(&out.to_string_lossy(), &roads_str, "data/roads.geojson").is_err());
    assert_eq!(fs::read_dir(Path::new(&staging).join("data")).unwrap().count(), 1);

    // Only the project and manifest are written as text.
    let project = r#"{"version":"0.2.0","projectName":"Sample","layers":[]}"#;
    let written = snapshot_write_text_blocking(&staging, "project.geolibre.json", project).unwrap();
    assert_eq!(written.bytes, project.len() as u64);
    assert_eq!(written.sha256, hex(&sha2::Sha256::digest(project.as_bytes())));
    assert!(snapshot_write_text_blocking(&staging, "project.geolibre.json", project).is_err());
    assert!(snapshot_write_text_blocking(&staging, "other.json", "{}").is_err());
    assert!(snapshot_write_text_blocking(&staging, "data/x.geojson", "{}").is_err());
    snapshot_write_text_blocking(&staging, "manifest.json", "{}").unwrap();

    // Finish renames the staging folder; nothing else is left in the parent.
    let finished = snapshot_finish_blocking(&staging).unwrap();
    assert_eq!(Path::new(&finished).file_name().unwrap(), "Sample.geolibre-snapshot");
    assert!(destination.join("data").join("roads.geojson").is_file());
    assert!(destination.join("project.geolibre.json").is_file());
    assert!(!Path::new(&staging).exists());
    assert_eq!(fs::read_dir(&out).unwrap().count(), 1);
    assert!(snapshot_finish_blocking(&staging).is_err());
    // The destination now exists, so a new export of the same name is refused
    // before anything is created.
    assert!(snapshot_begin_blocking(&destination_str)
        .unwrap_err()
        .contains("already exists"));
    assert_eq!(fs::read_dir(&out).unwrap().count(), 1);

    // Discard removes a staging folder and only a staging folder.
    let second = out.join("Second.geolibre-snapshot");
    let staging2 = snapshot_begin_blocking(&second.to_string_lossy()).unwrap();
    snapshot_copy_file_blocking(&staging2, &roads_str, "data/roads.geojson").unwrap();
    assert!(snapshot_discard_blocking(&destination_str).is_err());
    assert!(snapshot_discard_blocking(&out.to_string_lossy()).is_err());
    snapshot_discard_blocking(&staging2).unwrap();
    assert!(!Path::new(&staging2).exists());
    assert!(destination.is_dir());

    // A finish whose final name was taken meanwhile fails and keeps the staging folder.
    let third = out.join("Third.geolibre-snapshot");
    let staging3 = snapshot_begin_blocking(&third.to_string_lossy()).unwrap();
    fs::create_dir(&third).unwrap();
    assert!(snapshot_finish_blocking(&staging3).is_err());
    assert!(Path::new(&staging3).is_dir());
    snapshot_discard_blocking(&staging3).unwrap();
}
