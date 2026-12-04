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
 * Split [bytes][0..count) into ATT-sized slices of at most `mtu - 3` bytes.
 * Falls back to the default 20-byte BLE payload if [mtu] is invalid.
 */
fun chunkForMtu(bytes: ByteArray, count: Int, mtu: Int): List<ByteArray> {
  val safeCount = count.coerceIn(0, bytes.size)
  if (safeCount == 0) return emptyList()
  val effectiveMtu = if (mtu > ATT_HEADER_BYTES) mtu else DEFAULT_BLE_MTU
  val chunkSize = (effectiveMtu - ATT_HEADER_BYTES).coerceAtLeast(1)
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
 * Serialized GATT write queue. Android's `BluetoothGatt.writeCharacteristic()`
 * allows only one write in flight at a time and drops concurrent calls, so
 * NTRIP RTCM frames are chunked and fed through this queue one callback at a
 * time. Bounded to [maxPendingChunks] so a slow link drops stale oldest chunks
 * instead of accumulating unbounded memory.
 */
class BleWriteQueue(
  private val maxPendingChunks: Int = 256,
  private val performWrite: (ByteArray) -> Boolean,
) {
  private val lock = Any()
  private val pending = ArrayDeque<ByteArray>()
  private var inFlight = false
  private var closed = false

  fun enqueue(chunks: List<ByteArray>) {
    if (chunks.isEmpty()) return
    val first: ByteArray? = synchronized(lock) {
      if (closed) return
      for (chunk in chunks) {
        if (chunk.isEmpty()) continue
        while (pending.size >= maxPendingChunks) {
          pending.removeFirst()
        }
        pending.addLast(chunk)
      }
      if (!inFlight && pending.isNotEmpty()) {
        inFlight = true
        pending.removeFirst()
      } else {
        null
      }
    }
    if (first != null) dispatch(first)
  }

  /** Called from `BluetoothGattCallback.onCharacteristicWrite`. */
  fun onWriteComplete() {
    val next: ByteArray? = synchronized(lock) {
      if (closed || pending.isEmpty()) {
        inFlight = false
        null
      } else {
        pending.removeFirst()
      }
    }
    if (next != null) dispatch(next)
  }

  fun close() {
    synchronized(lock) {
      closed = true
      inFlight = false
      pending.clear()
    }
  }

  private fun dispatch(initial: ByteArray) {
    var current: ByteArray? = initial
    while (current != null) {
      val accepted = try {
        performWrite(current)
      } catch (_: Exception) {
        false
      }
      if (accepted) return
      current = synchronized(lock) {
        if (closed || pending.isEmpty()) {
          inFlight = false
          null
        } else {
          pending.removeFirst()
        }
      }
    }
  }
}
