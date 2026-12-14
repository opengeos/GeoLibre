# F-Droid packaging (`org.geolibre.app`)

This directory holds the reference metadata recipe and submission guide for
publishing the GeoLibre Android app to [F-Droid](https://f-droid.org/) (via
[`fdroid/fdroiddata`](https://gitlab.com/fdroid/fdroiddata)). GeoLibre's
self-hosted F-Droid repository is built separately, from `packaging/fdroid-repo/`.

## What is already prepared in this repository

1. **No proprietary Android dependencies.** The vendored
   `tauri-plugin-geolocation` (`apps/geolibre-desktop/src-tauri/vendor/tauri-plugin-geolocation`)
   uses Android's standard AOSP `LocationManager` / `LocationManagerCompat` APIs
   instead of `com.google.android.gms:play-services-location`. GPS, GNSS
   satellite counts, and Field Collection work on de-Googled Android devices
   (GrapheneOS, LineageOS without microG, CalyxOS) as well as standard devices.
2. **No Google Play `DependencyInfoBlock`.** `scripts/pin-android-sdk.mjs` adds
   `dependenciesInfo { includeInApk = false; includeInBundle = false }` to the
   generated `app/build.gradle.kts`, preventing AGP from embedding the encrypted
   `0x504b4453` Play signing block.
3. **CI FOSS verification.** `.github/workflows/android.yml` runs
   `scripts/verify-android-apk-foss.mjs` on every built release APK to assert
   that no `DependencyInfoBlock` and no `com.google.android.gms`,
   `com.google.firebase`, or `com.google.android.play.core` DEX classes are
   present, and executes the geolocation plugin's Kotlin unit tests.
4. **Fastlane metadata.** Store listing text, icon, and per-release changelogs
   live in `fastlane/metadata/android/en-US/`, which F-Droid ingests directly
   from the tagged Git commit.
5. **Reference build recipe.** [`org.geolibre.app.yml`](org.geolibre.app.yml)
   follows the `fdroiddata` schema, removes and rebuilds the committed
   `laz_encoder_bg.wasm` from its Rust source under `crate/`, and builds the
   unsigned release APK from source.

## Files

- [`org.geolibre.app.yml`](org.geolibre.app.yml): reference `fdroiddata`
  metadata file (`metadata/org.geolibre.app.yml` in `fdroid/fdroiddata`).
- [`fastlane/metadata/android/en-US/`](../../fastlane/metadata/android/en-US/):
  F-Droid app title, descriptions, 512x512 icon, and release changelogs
  (`changelogs/<versionCode>.txt`). Add phone or tablet screenshots under
  `images/phoneScreenshots/` and `images/sevenInchScreenshots/` (PNG/JPEG,
  named `1.png`, `2.png`, etc.) when updating store artwork.

## Status (as of December 2026)

The first `fdroiddata` submission,
[!60930](https://gitlab.com/fdroid/fdroiddata/-/merge_requests/60930), was
marked as a draft. F-Droid builds everything from source, and the app has three kinds of
prebuilt code that need work first:

- **WebAssembly bundled into the APK** from npm packages: Cesium (Draco and
  Basis transcoders), DuckDB-WASM, sql.js, pdf.js (OpenJPEG, JBIG2, QCMS),
  laz-perf, LERC, onnxruntime-web, whitebox-wasm, cog-tiler-wasm and
  geolibre-wasm, among others. Each has to be built from source or dropped from
  the Android build.
- **Code downloaded at runtime** from jsDelivr: PGlite and its PostGIS
  extension are not bundled at all, and onnxruntime-web loads its WebAssembly
  from the CDN even though a copy is bundled. F-Droid reviews runtime code
  downloads separately from the build.
- **Prebuilt native build tools** (rolldown, the Tauri CLI, Tailwind oxide,
  lightningcss). The [F-Droid Inclusion
  Policy](https://f-droid.org/docs/Inclusion_Policy/) allows some prebuilt
  FLOSS build tools under conditions, so these need a review rather than being
  certain blockers.

The recipe in `org.geolibre.app.yml` runs `npm ci` in `build`, after the source
scanner, so the scanner never sees any of this. Meanwhile GeoLibre publishes its
own F-Droid repository at <https://geolibre.app/fdroid/repo>, serving the signed
GitHub Release APKs (see the "Self-hosted F-Droid repository" section of
`docs/android.md`). IzzyOnDroid is not an option: the AI section of its [App
Inclusion Policy](https://izzyondroid.org/docs/general/AppInclusionPolicy/#ai-policy)
(read December 2026) rejects apps whose code is largely written with generative
AI tools, and apps that integrate LLM services.

## Submitting to F-Droid (one-time maintainer setup)

F-Droid builds apps from tagged source commits on its own build servers and
signs them with F-Droid's release key. Wait until a release tag containing the
GMS-free geolocation plugin and `dependenciesInfo` changes has been published
(any tag after `v3.12.0`).

1. **Test the recipe locally with `fdroidserver`** (recommended before opening
   a Merge Request):

   ```bash
   # Inside a checkout of https://gitlab.com/fdroid/fdroiddata
   cp /path/to/GeoLibre/packaging/fdroid/org.geolibre.app.yml metadata/org.geolibre.app.yml
   # Update versionName, versionCode, and commit to the target release tag
   fdroid readmeta
   fdroid lint org.geolibre.app
   fdroid build --verbose --test --stop org.geolibre.app
   ```

   If F-Droid's buildserver strips the generated Gradle wrapper JAR during
   `scanner`, adjust the recipe to invoke the buildserver's system `gradle` (or
   document the exact Gradle version pinned by Tauri's generated
   `gradle-wrapper.properties`).

2. **Open a Merge Request on `fdroid/fdroiddata`:**
   - Fork <https://gitlab.com/fdroid/fdroiddata>.
   - Add `metadata/org.geolibre.app.yml` updated to the released tag.
   - Open a Merge Request following F-Droid's RFP / inclusion checklist.
   - Note for reviewers on **AntiFeatures**: GeoLibre runs offline with local
     geospatial files and open basemaps, and does not embed trackers or
     proprietary SDKs. Optional user-initiated features (third-party basemap
     tiles, geocoders, AI providers, Earth Engine) connect to external services;
     reviewers may decide whether `NonFreeNet` applies.

3. **IzzyOnDroid is not an option.** It indexes signed GitHub Release APKs
   directly, but its inclusion policy rejects apps largely written with
   generative AI tools and apps that integrate LLM services. GeoLibre's own
   repository (see Status above) covers F-Droid client users instead.

4. **Signing strategy: F-Droid's own key (decided).** F-Droid builds and signs
   GeoLibre with its own key; the recipe has no `Binaries:` field. It was
   chosen because reproducible builds of the Tauri (Rust + Gradle) and Vite
   toolchain have not been verified yet. The options that were weighed:
   - **F-Droid signing key (chosen):** simpler initial setup, but F-Droid
     installs are not upgrade-compatible with GitHub Release APKs. Adding
     `Binaries:` later will **not** give existing F-Droid installations seamless
     in-place upgrades to the GitHub Release key; users would have to uninstall
     and reinstall unless a separate signing-key migration is configured.
   - **Reproducible builds (`Binaries:` from the first release):** F-Droid
     verifies its source build against the signed GitHub Release APK and ships
     the maintainer-signed binary, allowing seamless upgrades between GitHub
     Releases and F-Droid from day one.

   In either mode, Google Play builds are re-signed by Play App Signing and
   remain on a separate signature.

## Maintenance notes per release

- **Version code formula:** Tauri's default Android version code is
  `major * 1_000_000 + minor * 1_000 + patch` of the version in
  `apps/geolibre-desktop/src-tauri/tauri.conf.json` (for example, `3.12.0`
  becomes `3012000`). The same value is committed as `bundle.android.versionCode`
  in `tauri.android.conf.json`, because Tauri computes it only at build time
  and F-Droid's update bot reads it from the tagged source instead. Bump both
  together; `tests/android-fdroid-scripts.test.ts` fails if they disagree.
- **Automatic updates:** once the app is in `fdroiddata`, the recipe's
  `AutoUpdateMode: Version` with `UpdateCheckMode: Tags` and `UpdateCheckData`
  lets F-Droid's `checkupdates` bot add a build for each new `vX.Y.Z` tag on
  its own, copying the previous `Builds` entry. A release that changes the
  toolchain pins, the `prebuild`/`build` steps, `rm` or `ndk` still needs a
  merge request on `fdroiddata`. F-Droid's build and publication cycle usually
  takes a few days after the tag.
- **Changelogs:** Add `fastlane/metadata/android/en-US/changelogs/<versionCode>.txt`
  (plain text, 500 characters or fewer) for each release so F-Droid clients
  display "What's new". The file must be in the tagged commit, since
  F-Droid builds each tag on its own. `CurrentVersion` and
  `CurrentVersionCode` in `org.geolibre.app.yml` name the last confirmed
  release and are bumped only after the new tag is out.
- **SDK and NDK versions:** Keep the `ndk:` version and `pin-android-sdk.mjs`
  API level in `org.geolibre.app.yml` aligned with `.github/workflows/android.yml`.
- **Multi-ABI builds:** The reference recipe builds `aarch64` (`arm64-v8a`),
  which covers nearly all modern Android phones while keeping APK size around
  40 MB. To ship `armeabi-v7a` or `x86_64` alongside `arm64-v8a` in F-Droid,
  either build a universal APK (`npx tauri android build --apk`) or add per-ABI
  `Builds:` blocks with distinct `versionCode` offsets.
