# GeoLibre vendor patch

This directory is based on `tauri-plugin-geolocation` 2.3.2 from crates.io.
GeoLibre vendors it for two Android reasons: upstream does not expose the
number of GNSS satellites used in a location fix, and upstream links
`com.google.android.gms:play-services-location`, which fails on de-Googled
Android devices and blocks F-Droid inclusion.

The GeoLibre-specific changes cover:

- `android/build.gradle.kts`: remove the proprietary
  `com.google.android.gms:play-services-location` dependency so the Android
  build relies solely on AOSP and AndroidX APIs.
- `android/src/main/java/LocationProviderPolicy.kt` and
  `android/src/test/java/GeolocationProviderSelectionTest.kt`: select enabled
  platform location providers (`fused` on Android 12+ when `network` is also
  enabled, falling back directly to `gps` when `network` is unavailable so
  Android 12 AOSP and coarse-only clients never hit the `fused` GNSS gate at
  `QUALITY_LOW_POWER`, then `network` and `passive`) and request quality
  without Google Play Services.
- `android/src/main/java/Geolocation.kt`: replace `FusedLocationProviderClient`
  and `GoogleApiAvailability` with `LocationManager` / `LocationManagerCompat`
  and `LocationRequestCompat`; keep continuous watch cleanup separate from
  one-shot cancellation (`cancelPendingOneShots()` settles cancelled callers);
  observe `GnssStatusCompat`, timestamp the observation so stale metadata is
  not paired with a fused fix, and notify one-shot callers when a satellite
  count becomes available.
- `android/src/main/java/GeolocationPlugin.kt`: include `satellites` in native
  coordinates, briefly race GNSS metadata against a timeout, unregister
  one-shot GNSS monitoring after completion when no continuous watch is active,
  settle pending one-shots in `onPause()`, and suppress speed at or below
  Android's reported speed uncertainty while omitting unavailable speed/bearing
  values instead of serializing Android's zero-value placeholders.
- `src/models.rs`: preserve the optional value through Rust deserialization.

When upgrading, compare the new upstream release against this directory,
reapply and test the files above, update the version noted here, and rebuild an
Android APK. Because Cargo sees a path dependency, Dependabot will not propose
upstream version updates automatically.
