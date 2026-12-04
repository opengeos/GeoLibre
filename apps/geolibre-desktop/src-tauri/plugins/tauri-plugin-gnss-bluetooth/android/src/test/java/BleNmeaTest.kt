package org.geolibre.gnssbluetooth

import java.util.UUID
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BleNmeaTest {
  @Test
  fun matchBleServicePicksNordicUartOverLowerPriorityProfiles() {
    val nus = BLE_NMEA_PROFILES[0]
    val hm10 = BLE_NMEA_PROFILES[2]
    val services = mapOf(
      hm10.serviceUuid to setOf(hm10.notifyUuid),
      nus.serviceUuid to setOf(nus.notifyUuid, nus.writeUuid),
    )
    val match = matchBleService(services)
    assertNotNull(match)
    assertEquals("Nordic UART", match!!.profile.label)
    assertTrue(match.hasWriteCharacteristic)
  }

  @Test
  fun matchBleServiceDetectsMissingWriteCharacteristic() {
    val nus = BLE_NMEA_PROFILES[0]
    val match = matchBleService(mapOf(nus.serviceUuid to setOf(nus.notifyUuid)))
    assertNotNull(match)
    assertFalse(match!!.hasWriteCharacteristic)
  }

  @Test
  fun matchBleServiceMatchesUbloxSpsAndHm10() {
    val ublox = BLE_NMEA_PROFILES[1]
    val ubloxMatch = matchBleService(mapOf(ublox.serviceUuid to setOf(ublox.notifyUuid)))
    assertNotNull(ubloxMatch)
    assertEquals("u-blox SPS", ubloxMatch!!.profile.label)
    assertTrue(ubloxMatch.hasWriteCharacteristic)

    val hm10 = BLE_NMEA_PROFILES[2]
    val hm10Match = matchBleService(mapOf(hm10.serviceUuid to setOf(hm10.notifyUuid)))
    assertNotNull(hm10Match)
    assertEquals("HM-10 serial", hm10Match!!.profile.label)
    assertTrue(hm10Match.hasWriteCharacteristic)
  }

  @Test
  fun matchBleServiceReturnsNullWhenNoKnownNotifyCharacteristicPresent() {
    val nus = BLE_NMEA_PROFILES[0]
    assertNull(matchBleService(mapOf(nus.serviceUuid to setOf(nus.writeUuid))))
    assertNull(matchBleService(mapOf(UUID.randomUUID() to setOf(UUID.randomUUID()))))
  }

  @Test
  fun chunkForMtuSplitsIntoMtuMinusThreeSlices() {
    val data = ByteArray(45) { it.toByte() }
    val chunks = chunkForMtu(data, data.size, DEFAULT_BLE_MTU)
    assertEquals(3, chunks.size)
    assertEquals(20, chunks[0].size)
    assertEquals(20, chunks[1].size)
    assertEquals(5, chunks[2].size)
    assertArrayEquals(data, chunks[0] + chunks[1] + chunks[2])
  }

  @Test
  fun chunkForMtuRespectsCountAndLargeMtuAndInvalidMtuFallback() {
    val data = ByteArray(600) { (it % 251).toByte() }
    val large = chunkForMtu(data, 520, REQUESTED_BLE_MTU)
    assertEquals(2, large.size)
    // Capped at the Bluetooth ATT 512-byte maximum attribute value length.
    assertEquals(512, large[0].size)
    assertEquals(8, large[1].size)
    assertArrayEquals(data.copyOfRange(0, 520), large[0] + large[1])

    val fallback = chunkForMtu(data, 25, 2)
    assertEquals(2, fallback.size)
    assertEquals(20, fallback[0].size)
    assertEquals(5, fallback[1].size)

    assertTrue(chunkForMtu(data, 0, DEFAULT_BLE_MTU).isEmpty())
  }

  @Test
  fun writeQueueSerializesWritesUntilCompletionCallback() {
    val sent = mutableListOf<ByteArray>()
    val queue = BleWriteQueue { chunk ->
      sent.add(chunk)
      true
    }
    queue.enqueue(listOf(byteArrayOf(1), byteArrayOf(2), byteArrayOf(3)))
    assertEquals(1, sent.size)
    assertArrayEquals(byteArrayOf(1), sent[0])

    queue.onWriteComplete()
    assertEquals(2, sent.size)
    assertArrayEquals(byteArrayOf(2), sent[1])

    queue.onWriteComplete()
    assertEquals(3, sent.size)
    assertArrayEquals(byteArrayOf(3), sent[2])

    queue.onWriteComplete()
    assertEquals(3, sent.size)
  }

  @Test
  fun writeQueueAbortsContinuationOnWriteFailureAndDropsOldestOnOverflow() {
    val sent = mutableListOf<Int>()
    var errors = 0
    val queue = BleWriteQueue(maxPendingChunks = 2, onWriteError = { errors += 1 }) { chunk ->
      val v = chunk[0].toInt()
      sent.add(v)
      v != 99
    }
    // Synchronous write failure clears remaining continuation slices and signals error.
    queue.enqueue(listOf(byteArrayOf(99), byteArrayOf(2)))
    assertEquals(listOf(99), sent)
    assertEquals(1, errors)

    // Asynchronous GATT failure also stops sending queued continuation slices.
    queue.enqueue(listOf(byteArrayOf(1), byteArrayOf(2)))
    assertEquals(listOf(99, 1), sent)
    queue.onWriteComplete(success = false)
    assertEquals(listOf(99, 1), sent)
    assertEquals(2, errors)

    // While chunk 10 is in flight, enqueue 3 chunks with cap 2 -> 11 is evicted, keeping 12 and 13.
    queue.enqueue(listOf(byteArrayOf(10)))
    queue.enqueue(listOf(byteArrayOf(11), byteArrayOf(12), byteArrayOf(13)))
    queue.onWriteComplete(success = true)
    queue.onWriteComplete(success = true)
    queue.onWriteComplete(success = true)
    assertEquals(listOf(99, 1, 10, 12, 13), sent)

    queue.close()
    queue.enqueue(listOf(byteArrayOf(14)))
    assertEquals(listOf(99, 1, 10, 12, 13), sent)
  }

  @Test
  fun spsCreditTrackerRefillsAtThreshold() {
    val tracker = SpsCreditTracker(refillThreshold = 3)
    assertEquals(0, tracker.onPacketReceived())
    assertEquals(0, tracker.onPacketReceived())
    assertEquals(3, tracker.onPacketReceived())
    assertEquals(0, tracker.onPacketReceived())
  }
}
