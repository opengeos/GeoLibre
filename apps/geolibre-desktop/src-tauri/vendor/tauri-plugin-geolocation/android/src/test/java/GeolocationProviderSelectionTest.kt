// SPDX-License-Identifier: MIT

package app.tauri.geolocation

import androidx.core.location.LocationRequestCompat
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class GeolocationProviderSelectionTest {
    @Test
    fun prefersAospFusedProviderOnAndroid12PlusWhenNetworkIsEnabled() {
        val providers = listOf("fused", "gps", "network", "passive")
        assertEquals(
            "fused",
            LocationProviderPolicy.selectProvider(providers, enableHighAccuracy = true, sdkInt = 31),
        )
        assertEquals(
            "fused",
            LocationProviderPolicy.selectProvider(providers, enableHighAccuracy = false, sdkInt = 36),
        )
    }

    @Test
    fun selectsGpsDirectlyWithoutNetworkProviderOnAndroid12PlusForBothAccuracies() {
        // Android 12 AOSP FusedLocationProvider disables GPS at QUALITY_LOW_POWER,
        // and Android downgrades coarse-only clients to QUALITY_LOW_POWER even
        // when enableHighAccuracy is true. Preferring GPS directly when network
        // is disabled guarantees fixes on both Android 12 and coarse-only clients.
        val providers = listOf("fused", "gps", "passive")
        assertEquals(
            "gps",
            LocationProviderPolicy.selectProvider(providers, enableHighAccuracy = false, sdkInt = 31),
        )
        assertEquals(
            "gps",
            LocationProviderPolicy.selectProvider(providers, enableHighAccuracy = false, sdkInt = 35),
        )
        assertEquals(
            "gps",
            LocationProviderPolicy.selectProvider(providers, enableHighAccuracy = true, sdkInt = 31),
        )
        assertEquals(
            "gps",
            LocationProviderPolicy.selectProvider(providers, enableHighAccuracy = true, sdkInt = 35),
        )
    }

    @Test
    fun fallsBackToFusedOnAndroid12PlusWhenOnlyFusedAndPassiveAreEnabled() {
        val providers = listOf("fused", "passive")
        assertEquals(
            "fused",
            LocationProviderPolicy.selectProvider(providers, enableHighAccuracy = false, sdkInt = 31),
        )
        assertEquals(
            "fused",
            LocationProviderPolicy.selectProvider(providers, enableHighAccuracy = true, sdkInt = 31),
        )
    }

    @Test
    fun ignoresFusedProviderBeforeAndroid12() {
        val providers = listOf("fused", "gps", "network", "passive")
        assertEquals(
            "gps",
            LocationProviderPolicy.selectProvider(providers, enableHighAccuracy = true, sdkInt = 30),
        )
        assertEquals(
            "network",
            LocationProviderPolicy.selectProvider(providers, enableHighAccuracy = false, sdkInt = 30),
        )
    }

    @Test
    fun worksOnDeGoogledDevicesWithOnlyGpsEnabled() {
        val providers = listOf("gps")
        assertEquals(
            "gps",
            LocationProviderPolicy.selectProvider(providers, enableHighAccuracy = true, sdkInt = 35),
        )
        assertEquals(
            "gps",
            LocationProviderPolicy.selectProvider(providers, enableHighAccuracy = false, sdkInt = 35),
        )
    }

    @Test
    fun fallsBackToNetworkOrPassiveWhenGpsUnavailable() {
        assertEquals(
            "network",
            LocationProviderPolicy.selectProvider(listOf("network", "passive"), enableHighAccuracy = true, sdkInt = 35),
        )
        assertEquals(
            "passive",
            LocationProviderPolicy.selectProvider(listOf("passive"), enableHighAccuracy = true, sdkInt = 35),
        )
    }

    @Test
    fun returnsNullWhenNoProvidersEnabled() {
        assertNull(
            LocationProviderPolicy.selectProvider(emptyList(), enableHighAccuracy = true, sdkInt = 36),
        )
        assertNull(
            LocationProviderPolicy.selectProvider(emptyList(), enableHighAccuracy = false, sdkInt = 29),
        )
    }

    @Test
    fun mapsQualityAndSanitizesInterval() {
        assertEquals(
            LocationRequestCompat.QUALITY_HIGH_ACCURACY,
            LocationProviderPolicy.qualityFor(enableHighAccuracy = true, networkEnabled = false),
        )
        assertEquals(
            LocationRequestCompat.QUALITY_BALANCED_POWER_ACCURACY,
            LocationProviderPolicy.qualityFor(enableHighAccuracy = false, networkEnabled = true),
        )
        assertEquals(
            LocationRequestCompat.QUALITY_LOW_POWER,
            LocationProviderPolicy.qualityFor(enableHighAccuracy = false, networkEnabled = false),
        )
        assertEquals(0L, LocationProviderPolicy.sanitizeIntervalMillis(-500L))
        assertEquals(1000L, LocationProviderPolicy.sanitizeIntervalMillis(1000L))
    }
}
