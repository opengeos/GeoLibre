// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

package app.tauri.geolocation

import androidx.core.location.LocationRequestCompat

/**
 * Pure AOSP location provider selection and request-parameter helpers.
 *
 * Kept free of Android framework calls so the policy can be unit-tested on the
 * host JVM without Robolectric.
 */
internal object LocationProviderPolicy {
    const val PROVIDER_FUSED = "fused"
    const val PROVIDER_GPS = "gps"
    const val PROVIDER_NETWORK = "network"
    const val PROVIDER_PASSIVE = "passive"

    private const val ANDROID_S_API_LEVEL = 31

    /**
     * Choose the best enabled platform location provider without Google Play Services.
     *
     * On Android 12+ (API 31+), the platform exposes AOSP's `"fused"` provider,
     * which combines GNSS and network fixes (and delegates to GPS on de-Googled
     * devices with no network location provider). On older releases, select GPS
     * or network directly based on [enableHighAccuracy].
     */
    fun selectProvider(
        enabledProviders: Collection<String>,
        enableHighAccuracy: Boolean,
        sdkInt: Int,
    ): String? {
        val candidates = if (enableHighAccuracy) {
            buildList {
                if (sdkInt >= ANDROID_S_API_LEVEL) add(PROVIDER_FUSED)
                add(PROVIDER_GPS)
                add(PROVIDER_NETWORK)
                add(PROVIDER_PASSIVE)
            }
        } else {
            buildList {
                if (sdkInt >= ANDROID_S_API_LEVEL) add(PROVIDER_FUSED)
                add(PROVIDER_NETWORK)
                add(PROVIDER_GPS)
                add(PROVIDER_PASSIVE)
            }
        }
        return candidates.firstOrNull { it in enabledProviders }
    }

    /**
     * Map the JS `enableHighAccuracy` flag and network-provider state to an
     * AndroidX [LocationRequestCompat] quality constant (whose integer values
     * match `android.location.LocationRequest.QUALITY_*`).
     */
    fun qualityFor(enableHighAccuracy: Boolean, networkEnabled: Boolean): Int {
        return when {
            enableHighAccuracy -> LocationRequestCompat.QUALITY_HIGH_ACCURACY
            networkEnabled -> LocationRequestCompat.QUALITY_BALANCED_POWER_ACCURACY
            else -> LocationRequestCompat.QUALITY_LOW_POWER
        }
    }

    /** Clamp negative intervals so `LocationRequestCompat.Builder` never throws. */
    fun sanitizeIntervalMillis(timeoutMillis: Long): Long = timeoutMillis.coerceAtLeast(0L)
}
