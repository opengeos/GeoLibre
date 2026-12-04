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
    assertEquals(514, large[0].size)
    assertEquals(6, large[1].size)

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
  fun writeQueueAdvancesPastRejectedWriteAndDropsOldestOnOverflow() {
    val sent = mutableListOf<Int>()
    var failFirst = true
    val queue = BleWriteQueue(maxPendingChunks = 2) { chunk ->
      val v = chunk[0].toInt()
      sent.add(v)
      if (failFirst) {
        failFirst = false
        false
      } else {
        true
      }
    }
    // Chunk 1 fails synchronously, so chunk 2 is dispatched immediately.
    queue.enqueue(listOf(byteArrayOf(1), byteArrayOf(2)))
    assertEquals(listOf(1, 2), sent)

    // While chunk 2 is in flight, enqueue 3 chunks with cap 2 -> 3 is evicted, keeping 4 and 5.
    queue.enqueue(listOf(byteArrayOf(3), byteArrayOf(4), byteArrayOf(5)))
    queue.onWriteComplete()
    queue.onWriteComplete()
    assertEquals(listOf(1, 2, 4, 5), sent)

    queue.close()
    queue.enqueue(listOf(byteArrayOf(6)))
    assertEquals(listOf(1, 2, 4, 5), sent)
  }
}
