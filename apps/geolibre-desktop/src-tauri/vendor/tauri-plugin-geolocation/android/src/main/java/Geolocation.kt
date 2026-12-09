// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

package app.tauri.geolocation

import android.annotation.SuppressLint
import android.content.Context
import android.location.Location
import android.location.LocationManager
import android.location.LocationRequest
import android.os.Build
import android.os.CancellationSignal as PlatformCancellationSignal
import android.os.SystemClock
import androidx.core.content.ContextCompat
import androidx.core.location.GnssStatusCompat
import androidx.core.location.LocationListenerCompat
import androidx.core.location.LocationManagerCompat
import androidx.core.location.LocationRequestCompat
import androidx.core.os.CancellationSignal as CompatCancellationSignal
import app.tauri.Logger
import java.util.concurrent.atomic.AtomicBoolean


public class Geolocation(private val context: Context) {
    private companion object {
        const val SATELLITE_STALENESS_NANOS = 3_000_000_000L
    }

    private val locationManager =
        context.getSystemService(Context.LOCATION_SERVICE) as LocationManager
    private var locationListener: LocationListenerCompat? = null
    private val pendingOneShotLock = Any()
    private val pendingOneShotCancellations = mutableSetOf<() -> Unit>()
    private var gnssStatusCallback: GnssStatusCompat.Callback? = null
    private val satelliteListeners = mutableSetOf<(Int) -> Unit>()
    @Volatile var satellitesUsed: Int? = null
        private set
    @Volatile private var satellitesUpdatedAtNanos: Long? = null

    @SuppressLint("MissingPermission")
    fun startGnssStatusUpdates() {
        if (gnssStatusCallback != null) return
        val callback =
            object : GnssStatusCompat.Callback() {
                override fun onSatelliteStatusChanged(status: GnssStatusCompat) {
                    var used = 0
                    for (index in 0 until status.satelliteCount) {
                        if (status.usedInFix(index)) used += 1
                    }
                    satellitesUsed = used
                    satellitesUpdatedAtNanos = SystemClock.elapsedRealtimeNanos()
                    val listeners = satelliteListeners.toList()
                    satelliteListeners.clear()
                    listeners.forEach { it(used) }
                }

                override fun onStopped() {
                    satellitesUsed = null
                    satellitesUpdatedAtNanos = null
                }
            }
        try {
            if (
                LocationManagerCompat.registerGnssStatusCallback(
                    locationManager,
                    ContextCompat.getMainExecutor(context),
                    callback,
                )
            ) {
                gnssStatusCallback = callback
            }
        } catch (_: SecurityException) {
            satellitesUsed = null
            satellitesUpdatedAtNanos = null
        }
    }

    /**
     * Return GNSS metadata only when it was observed close to this location.
     * Fused fixes may come from Wi-Fi/cell positioning, while the GNSS status
     * callback is global and otherwise leaves a stale count attached indoors.
     */
    fun satellitesUsedFor(location: Location): Int? {
        val updatedAt = satellitesUpdatedAtNanos ?: return null
        val ageNanos = kotlin.math.abs(location.elapsedRealtimeNanos - updatedAt)
        return satellitesUsed?.takeIf { ageNanos <= SATELLITE_STALENESS_NANOS }
    }

    /** True when a future GNSS callback could still match this location fix. */
    fun canWaitForSatellites(location: Location): Boolean {
        val locationAgeNanos = SystemClock.elapsedRealtimeNanos() - location.elapsedRealtimeNanos
        return locationAgeNanos in 0..SATELLITE_STALENESS_NANOS
    }

    /**
     * Run once when a GNSS status update supplies a satellite count. The
     * returned callback unregisters the listener when a caller times out.
     */
    fun onSatellitesUsedAvailable(callback: (Int) -> Unit): () -> Unit {
        val updatedAt = satellitesUpdatedAtNanos
        if (
            updatedAt != null &&
            SystemClock.elapsedRealtimeNanos() - updatedAt <= SATELLITE_STALENESS_NANOS
        ) {
            satellitesUsed?.let {
                callback(it)
                return {}
            }
        }
        satelliteListeners.add(callback)
        return { satelliteListeners.remove(callback) }
    }


    fun isLocationServicesEnabled(): Boolean {
        return LocationManagerCompat.isLocationEnabled(locationManager)
    }

    private fun isProviderEnabledSafe(provider: String): Boolean {
        return try {
            locationManager.isProviderEnabled(provider)
        } catch (_: Exception) {
            Logger.error("isProviderEnabled failed for $provider")
            false
        }
    }

    private fun getEnabledProviders(): List<String> {
        return try {
            locationManager.getProviders(true)
        } catch (_: Exception) {
            buildList {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && isProviderEnabledSafe(LocationManager.FUSED_PROVIDER)) {
                    add(LocationManager.FUSED_PROVIDER)
                }
                if (isProviderEnabledSafe(LocationManager.GPS_PROVIDER)) {
                    add(LocationManager.GPS_PROVIDER)
                }
                if (isProviderEnabledSafe(LocationManager.NETWORK_PROVIDER)) {
                    add(LocationManager.NETWORK_PROVIDER)
                }
                if (isProviderEnabledSafe(LocationManager.PASSIVE_PROVIDER)) {
                    add(LocationManager.PASSIVE_PROVIDER)
                }
            }
        }
    }

    @SuppressLint("MissingPermission")
    fun sendLocation(enableHighAccuracy: Boolean, successCallback: (location: Location) -> Unit, errorCallback: (error: String) -> Unit) {
        if (!isLocationServicesEnabled()) {
            errorCallback("Location disabled.")
            return
        }

        startGnssStatusUpdates()
        val enabledProviders = getEnabledProviders()
        val provider = LocationProviderPolicy.selectProvider(
            enabledProviders = enabledProviders,
            enableHighAccuracy = enableHighAccuracy,
            sdkInt = Build.VERSION.SDK_INT,
        )
        if (provider == null) {
            errorCallback("Location unavailable.")
            return
        }

        val executor = ContextCompat.getMainExecutor(context)
        val settled = AtomicBoolean(false)
        var cancel: (() -> Unit)? = null

        val deliverResult: (Location?) -> Unit = { location ->
            cancel?.let { handle ->
                synchronized(pendingOneShotLock) {
                    pendingOneShotCancellations.remove(handle)
                }
            }
            if (settled.compareAndSet(false, true)) {
                if (location == null) {
                    errorCallback("Location unavailable.")
                } else {
                    successCallback(location)
                }
            }
        }

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val networkEnabled = LocationManager.NETWORK_PROVIDER in enabledProviders
                val quality = LocationProviderPolicy.qualityFor(enableHighAccuracy, networkEnabled)
                val signal = PlatformCancellationSignal()
                val handle: () -> Unit = {
                    signal.cancel()
                    if (settled.compareAndSet(false, true)) {
                        errorCallback("Location request cancelled.")
                    }
                }
                cancel = handle
                synchronized(pendingOneShotLock) {
                    pendingOneShotCancellations.add(handle)
                }
                val request = LocationRequest.Builder(0L)
                    .setQuality(quality)
                    .build()
                locationManager.getCurrentLocation(provider, request, signal, executor, deliverResult)
            } else {
                val signal = CompatCancellationSignal()
                val handle: () -> Unit = {
                    signal.cancel()
                    if (settled.compareAndSet(false, true)) {
                        errorCallback("Location request cancelled.")
                    }
                }
                cancel = handle
                synchronized(pendingOneShotLock) {
                    pendingOneShotCancellations.add(handle)
                }
                LocationManagerCompat.getCurrentLocation(
                    locationManager,
                    provider,
                    signal,
                    executor,
                    deliverResult,
                )
            }
        } catch (e: SecurityException) {
            cancel?.let { handle ->
                synchronized(pendingOneShotLock) {
                    pendingOneShotCancellations.remove(handle)
                }
            }
            if (settled.compareAndSet(false, true)) {
                errorCallback(e.message ?: "Location permission denied.")
            }
        } catch (e: IllegalArgumentException) {
            cancel?.let { handle ->
                synchronized(pendingOneShotLock) {
                    pendingOneShotCancellations.remove(handle)
                }
            }
            if (settled.compareAndSet(false, true)) {
                errorCallback(e.message ?: "Location unavailable.")
            }
        }
    }

    @SuppressLint("MissingPermission")
    fun requestLocationUpdates(enableHighAccuracy: Boolean, timeout: Long, successCallback: (location: Location) -> Unit, errorCallback: (error: String) -> Unit) {
        clearLocationUpdates()
        if (!isLocationServicesEnabled()) {
            errorCallback("Location disabled.")
            return
        }

        startGnssStatusUpdates()

        val enabledProviders = getEnabledProviders()
        val provider = LocationProviderPolicy.selectProvider(
            enabledProviders = enabledProviders,
            enableHighAccuracy = enableHighAccuracy,
            sdkInt = Build.VERSION.SDK_INT,
        )
        if (provider == null) {
            errorCallback("Location unavailable.")
            return
        }

        val networkEnabled = LocationManager.NETWORK_PROVIDER in enabledProviders
        val quality = LocationProviderPolicy.qualityFor(enableHighAccuracy, networkEnabled)
        val interval = LocationProviderPolicy.sanitizeIntervalMillis(timeout)

        val listener = object : LocationListenerCompat {
            override fun onLocationChanged(location: Location) {
                successCallback(location)
            }
        }

        try {
            val locationRequest = LocationRequestCompat.Builder(interval)
                .setMinUpdateIntervalMillis(interval)
                .setMaxUpdateDelayMillis(interval)
                .setQuality(quality)
                .build()

            LocationManagerCompat.requestLocationUpdates(
                locationManager,
                provider,
                locationRequest,
                ContextCompat.getMainExecutor(context),
                listener,
            )
            locationListener = listener
        } catch (e: SecurityException) {
            errorCallback(e.message ?: "Location permission denied.")
        } catch (e: IllegalArgumentException) {
            errorCallback(e.message ?: "Location unavailable.")
        }
    }

    /**
     * Stop continuous watch updates without disturbing in-flight one-shot
     * `getCurrentPosition` calls.
     */
    fun clearLocationUpdates() {
        locationListener?.let {
            LocationManagerCompat.removeUpdates(locationManager, it)
            locationListener = null
        }
        val noPendingOneShots = synchronized(pendingOneShotLock) {
            pendingOneShotCancellations.isEmpty()
        }
        if (noPendingOneShots) {
            stopGnssStatusUpdates()
        }
    }

    /**
     * Cancel any in-flight one-shot location requests (used during activity
     * pause). Each cancellation settles its error callback so callers never
     * hang with an unresolved promise.
     */
    fun cancelPendingOneShots() {
        val pending = synchronized(pendingOneShotLock) {
            val copy = pendingOneShotCancellations.toList()
            pendingOneShotCancellations.clear()
            copy
        }
        pending.forEach { it() }
        if (locationListener == null) {
            stopGnssStatusUpdates()
        }
    }

    fun stopGnssStatusUpdates() {
        gnssStatusCallback?.let {
            LocationManagerCompat.unregisterGnssStatusCallback(locationManager, it)
        }
        gnssStatusCallback = null
        satellitesUsed = null
        satellitesUpdatedAtNanos = null
    }

    @SuppressLint("MissingPermission")
    fun getLastLocation(maximumAge: Long): Location? {
        var lastLoc: Location? = null

        for (provider in locationManager.allProviders) {
            val tmpLoc = locationManager.getLastKnownLocation(provider)
            if (tmpLoc != null) {
                val locationAge = SystemClock.elapsedRealtimeNanos() - tmpLoc.elapsedRealtimeNanos
                val maxAgeNano = maximumAge * 1000000L
                if (locationAge <= maxAgeNano && (lastLoc == null || lastLoc.elapsedRealtimeNanos > tmpLoc.elapsedRealtimeNanos)) {
                    lastLoc = tmpLoc
                }
            }
        }

        return lastLoc
    }
}
