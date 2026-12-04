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
     * On Android 12+ (API 31+), the platform exposes AOSP's `"fused"` provider.
     * For high-accuracy requests it runs under QUALITY_HIGH_ACCURACY and uses
     * GNSS directly. For balanced/low-power requests without a network provider
     * (for example de-Googled Android 12 devices with `["fused", "gps", "passive"]`),
     * Android 12 AOSP fused disables GPS at QUALITY_LOW_POWER, so select `"gps"`
     * directly instead of `"fused"` when `"network"` is unavailable.
     */
    fun selectProvider(
        enabledProviders: Collection<String>,
        enableHighAccuracy: Boolean,
        sdkInt: Int,
    ): String? {
        val networkEnabled = PROVIDER_NETWORK in enabledProviders
        val candidates = if (enableHighAccuracy) {
            buildList {
                if (sdkInt >= ANDROID_S_API_LEVEL) add(PROVIDER_FUSED)
                add(PROVIDER_GPS)
                add(PROVIDER_NETWORK)
                add(PROVIDER_PASSIVE)
            }
        } else {
            buildList {
                if (sdkInt >= ANDROID_S_API_LEVEL && networkEnabled) add(PROVIDER_FUSED)
                add(PROVIDER_NETWORK)
                add(PROVIDER_GPS)
                if (sdkInt >= ANDROID_S_API_LEVEL && !networkEnabled) add(PROVIDER_FUSED)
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
