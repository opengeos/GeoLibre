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
     * On Android 12+ (API 31+), prefer AOSP's `"fused"` provider only when the
     * `"network"` provider is also enabled. When `"network"` is unavailable or
     * disabled (for example on de-Googled devices with `["fused", "gps", "passive"]`),
     * select `"gps"` directly for both high-accuracy and low-accuracy requests:
     * Android 12 AOSP fused disables GPS at `QUALITY_LOW_POWER`, and Android
     * downgrades coarse-only clients to `QUALITY_LOW_POWER` even when
     * `enableHighAccuracy` is true.
     */
    fun selectProvider(
        enabledProviders: Collection<String>,
        enableHighAccuracy: Boolean,
        sdkInt: Int,
    ): String? {
        val networkEnabled = PROVIDER_NETWORK in enabledProviders
        val candidates = if (sdkInt >= ANDROID_S_API_LEVEL && networkEnabled) {
            listOf(PROVIDER_FUSED, PROVIDER_GPS, PROVIDER_NETWORK, PROVIDER_PASSIVE)
        } else if (enableHighAccuracy) {
            buildList {
                add(PROVIDER_GPS)
                if (sdkInt >= ANDROID_S_API_LEVEL) add(PROVIDER_FUSED)
                add(PROVIDER_NETWORK)
                add(PROVIDER_PASSIVE)
            }
        } else {
            buildList {
                add(PROVIDER_NETWORK)
                add(PROVIDER_GPS)
                if (sdkInt >= ANDROID_S_API_LEVEL) add(PROVIDER_FUSED)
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
