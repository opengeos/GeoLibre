// Pure-Kotlin Bluetooth Low Energy GNSS helpers (GeoLibre#3827): service
// matching, MTU payload chunking, and a serialized GATT write queue. Kept free
// of Android imports so JVM unit tests run alongside NtripClientTest.kt.

package org.geolibre.gnssbluetooth

import java.util.UUID

/** One known BLE serial-bridge profile used by GNSS receivers. */
data class BleNmeaProfile(
  val label: String,
  val serviceUuid: UUID,
  val notifyUuid: UUID,
  val writeUuid: UUID,
  /** Optional flow-control Credits characteristic (used by u-blox SPS). */
  val creditsUuid: UUID? = null,
)

/** Result of matching discovered GATT services against [BLE_NMEA_PROFILES]. */
data class BleServiceMatch(
  val profile: BleNmeaProfile,
  val hasWriteCharacteristic: Boolean,
)

/** Standard Client Characteristic Configuration Descriptor UUID for notifications. */
val CCCD_UUID: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

/** BLE 4.0 default ATT MTU before negotiation. */
const val DEFAULT_BLE_MTU = 23

/** Maximum ATT MTU requested on connect for high-rate NMEA and RTCM frames. */
const val REQUESTED_BLE_MTU = 517

/** ATT write/notification header overhead subtracted from MTU to get payload size. */
const val ATT_HEADER_BYTES = 3

/** Bluetooth Core Spec maximum ATT attribute value length (512 bytes). */
const val MAX_BLE_ATTRIBUTE_BYTES = 512

/** Initial RX credit grant and refill cadence for credit-controlled u-blox SPS. */
const val UBLOX_SPS_INITIAL_CREDITS: Byte = 16
const val UBLOX_SPS_CREDIT_REFILL = 8

/**
 * BLE services known to carry an NMEA stream, tried in priority order. Matches
 * `BLE_NMEA_SERVICES` in `apps/geolibre-desktop/src/lib/nmea-source.ts`.
 */
val BLE_NMEA_PROFILES: List<BleNmeaProfile> = listOf(
  BleNmeaProfile(
    label = "Nordic UART",
    serviceUuid = UUID.fromString("6e400001-b5a3-f393-e0a9-e50e24dcca9e"),
    notifyUuid = UUID.fromString("6e400003-b5a3-f393-e0a9-e50e24dcca9e"),
    writeUuid = UUID.fromString("6e400002-b5a3-f393-e0a9-e50e24dcca9e"),
  ),
  BleNmeaProfile(
    label = "u-blox SPS",
    serviceUuid = UUID.fromString("2456e1b9-26e2-8f83-e744-f34f01e9d701"),
    notifyUuid = UUID.fromString("2456e1b9-26e2-8f83-e744-f34f01e9d703"),
    writeUuid = UUID.fromString("2456e1b9-26e2-8f83-e744-f34f01e9d703"),
    creditsUuid = UUID.fromString("2456e1b9-26e2-8f83-e744-f34f01e9d704"),
  ),
  BleNmeaProfile(
    label = "HM-10 serial",
    serviceUuid = UUID.fromString("0000ffe0-0000-1000-8000-00805f9b34fb"),
    notifyUuid = UUID.fromString("0000ffe1-0000-1000-8000-00805f9b34fb"),
    writeUuid = UUID.fromString("0000ffe1-0000-1000-8000-00805f9b34fb"),
  ),
)

/**
 * Pick the first known NMEA profile whose service and notify characteristic are
 * present in [services] (mapping service UUID -> set of characteristic UUIDs).
 */
fun matchBleService(services: Map<UUID, Set<UUID>>): BleServiceMatch? {
  for (profile in BLE_NMEA_PROFILES) {
    val chars = services[profile.serviceUuid] ?: continue
    if (profile.notifyUuid in chars) {
      return BleServiceMatch(
        profile = profile,
        hasWriteCharacteristic = profile.writeUuid in chars,
      )
    }
  }
  return null
}

/**
 * Split [bytes][0..count) into ATT-sized slices of at most `min(mtu - 3, 512)`
 * bytes (respecting the Bluetooth ATT 512-byte maximum attribute length).
 * Falls back to the default 20-byte BLE payload if [mtu] is invalid.
 */
fun chunkForMtu(bytes: ByteArray, count: Int, mtu: Int): List<ByteArray> {
  val safeCount = count.coerceIn(0, bytes.size)
  if (safeCount == 0) return emptyList()
  val effectiveMtu = if (mtu > ATT_HEADER_BYTES) mtu else DEFAULT_BLE_MTU
  val chunkSize = minOf(effectiveMtu - ATT_HEADER_BYTES, MAX_BLE_ATTRIBUTE_BYTES).coerceAtLeast(1)
  val chunks = ArrayList<ByteArray>((safeCount + chunkSize - 1) / chunkSize)
  var offset = 0
  while (offset < safeCount) {
    val end = minOf(offset + chunkSize, safeCount)
    chunks.add(bytes.copyOfRange(offset, end))
    offset = end
  }
  return chunks
}

/**
 * Tracks RX packets received on a credit-controlled u-blox SPS FIFO stream and
 * signals when to grant another batch of credits so the peripheral never stalls.
 */
class SpsCreditTracker(private val refillThreshold: Int = UBLOX_SPS_CREDIT_REFILL) {
  private var received = 0

  @Synchronized
  fun onPacketReceived(): Int {
    received += 1
    if (received >= refillThreshold) {
      val grant = received
      received = 0
      return grant
    }
    return 0
  }
}

/** Kind of serialized GATT write tracked by [BleWriteQueue]. */
enum class BleWriteKind {
  DATA,
  SPS_CREDITS,
}

private data class QueuedDataChunk(
  val sessionToken: Long,
  val payload: ByteArray,
)

private data class PendingDispatch(
  val kind: BleWriteKind,
  val sessionToken: Long,
  val payload: ByteArray,
)

/**
 * Serialized GATT write scheduler for both NTRIP correction slices ([BleWriteKind.DATA])
 * and u-blox SPS RX credit refills ([BleWriteKind.SPS_CREDITS]).
 *
 * Android's `BluetoothGatt.writeCharacteristic()` allows only one write in flight
 * at a time across the whole GATT connection, so credit refills and correction
 * slices share one slot:
 * - Credit refills take priority and can run even while FIFO writes wait for
 *   peer TX credits.
 * - Correction writes carry a [sessionToken] so replacing an NTRIP session
 *   discards stale pending chunks and prevents an in-flight failure from being
 *   attributed to the new session.
 * - Exceeding [maxPendingChunks] is treated as a stream discontinuity (clears
 *   queued slices and notifies [onWriteError]) rather than dropping the middle
 *   of an RTCM frame.
 * - When [useSpsTxCredits] is true, each FIFO correction slice consumes one
 *   peer TX credit granted via [onPeerCreditsGranted].
 */
class BleWriteQueue(
  private val maxPendingChunks: Int = 256,
  private val useSpsTxCredits: Boolean = false,
  initialPeerTxCredits: Int = 0,
  private val onWriteError: ((sessionToken: Long, reason: String) -> Unit)? = null,
  private val onCreditError: ((reason: String) -> Unit)? = null,
  private val performWrite: (BleWriteKind, ByteArray) -> Boolean,
) {
  private val lock = Any()
  private val pendingData = ArrayDeque<QueuedDataChunk>()
  private var pendingCreditGrants = 0
  private var peerTxCredits = initialPeerTxCredits.coerceAtLeast(0)
  private var activeSessionToken = 0L
  private var inFlight: PendingDispatch? = null
  private var closed = false

  /** Discard pending data chunks from any previous correction session and switch to [sessionToken]. */
  fun resetCorrectionSession(sessionToken: Long) {
    synchronized(lock) {
      activeSessionToken = sessionToken
      pendingData.clear()
    }
  }

  /** Queue an SPS RX credit refill, prioritized ahead of FIFO correction writes. */
  fun scheduleCreditGrant(amount: Int) {
    if (amount <= 0) return
    val next: PendingDispatch? = synchronized(lock) {
      if (closed) return
      pendingCreditGrants += amount
      takeNextLocked()
    }
    if (next != null) dispatch(next)
  }

  /** Record TX credits granted by the SPS peripheral and resume queued FIFO writes if possible. */
  fun onPeerCreditsGranted(delta: Int) {
    if (delta <= 0) return
    val next: PendingDispatch? = synchronized(lock) {
      if (closed) return
      peerTxCredits += delta
      takeNextLocked()
    }
    if (next != null) dispatch(next)
  }

  fun enqueue(chunks: List<ByteArray>, sessionToken: Long = activeSessionToken) {
    val nonEmpty = chunks.filter { it.isNotEmpty() }
    if (nonEmpty.isEmpty()) return
    var overflowed = false
    val next: PendingDispatch? = synchronized(lock) {
      if (closed || sessionToken != activeSessionToken) return
      if (pendingData.size + nonEmpty.size > maxPendingChunks) {
        pendingData.clear()
        overflowed = true
        null
      } else {
        for (chunk in nonEmpty) {
          pendingData.addLast(QueuedDataChunk(sessionToken, chunk))
        }
        takeNextLocked()
      }
    }
    if (overflowed) {
      onWriteError?.invoke(sessionToken, "Bluetooth LE write buffer overflow; restarting corrections.")
      return
    }
    if (next != null) dispatch(next)
  }

  /**
   * Called from `BluetoothGattCallback.onCharacteristicWrite`. Pass `success = false`
   * when Android reports a non-`GATT_SUCCESS` status so queued continuation slices
   * are aborted rather than streaming a truncated RTCM frame.
   */
  fun onWriteComplete(
    kind: BleWriteKind = BleWriteKind.DATA,
    success: Boolean = true,
    errorReason: String = "Bluetooth LE write failed.",
  ) {
    var dataError: Pair<Long, String>? = null
    var creditError: String? = null
    val next: PendingDispatch? = synchronized(lock) {
      val completed = inFlight
      if (completed == null || completed.kind != kind) {
        return
      }
      inFlight = null
      if (!success) {
        if (kind == BleWriteKind.SPS_CREDITS) {
          pendingCreditGrants = 0
          if (!closed) creditError = errorReason
          return@synchronized null
        }
        if (completed.sessionToken == activeSessionToken) {
          pendingData.clear()
          if (!closed) dataError = completed.sessionToken to errorReason
        }
      }
      takeNextLocked()
    }
    if (creditError != null) {
      onCreditError?.invoke(creditError!!)
      return
    }
    if (dataError != null) {
      onWriteError?.invoke(dataError!!.first, dataError!!.second)
    }
    if (next != null) dispatch(next)
  }

  fun close() {
    synchronized(lock) {
      closed = true
      inFlight = null
      pendingData.clear()
      pendingCreditGrants = 0
    }
  }

  private fun takeNextLocked(): PendingDispatch? {
    if (closed || inFlight != null) return null
    if (pendingCreditGrants > 0) {
      val grant = minOf(pendingCreditGrants, 127)
      pendingCreditGrants -= grant
      return PendingDispatch(BleWriteKind.SPS_CREDITS, 0L, byteArrayOf(grant.toByte())).also {
        inFlight = it
      }
    }
    if (pendingData.isEmpty()) return null
    if (useSpsTxCredits && peerTxCredits <= 0) return null
    val item = pendingData.removeFirst()
    if (useSpsTxCredits) peerTxCredits -= 1
    return PendingDispatch(BleWriteKind.DATA, item.sessionToken, item.payload).also {
      inFlight = it
    }
  }

  private fun dispatch(initial: PendingDispatch) {
    var current: PendingDispatch? = initial
    while (current != null) {
      var threw = false
      val accepted = try {
        performWrite(current.kind, current.payload)
      } catch (_: Exception) {
        threw = true
        false
      }
      if (accepted) return

      var dataError: Pair<Long, String>? = null
      var creditError: String? = null
      val failed = current
      current = synchronized(lock) {
        inFlight = null
        if (failed.kind == BleWriteKind.SPS_CREDITS) {
          pendingCreditGrants = 0
          if (!closed) creditError = "Failed to write u-blox SPS credits."
          return@synchronized null
        }
        // Only restore the reserved TX credit when Android definitely declined to
        // initiate the write (returned false); if performWrite threw, submission is unknown.
        if (useSpsTxCredits && !threw) {
          peerTxCredits += 1
        }
        if (failed.sessionToken == activeSessionToken) {
          pendingData.clear()
          if (!closed) {
            dataError = failed.sessionToken to "Bluetooth LE correction write was rejected."
          }
        }
        takeNextLocked()
      }
      if (creditError != null) {
        onCreditError?.invoke(creditError!!)
        return
      }
      if (dataError != null) {
        onWriteError?.invoke(dataError!!.first, dataError!!.second)
      }
    }
  }
}
