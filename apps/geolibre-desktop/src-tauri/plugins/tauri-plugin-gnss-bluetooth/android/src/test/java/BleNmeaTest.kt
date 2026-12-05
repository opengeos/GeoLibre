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
    val queue = BleWriteQueue { _, chunk ->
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
  fun writeQueueAbortsContinuationOnWriteFailureAndOverflowAndIsolatesReplacedSessions() {
    val sent = mutableListOf<Int>()
    val errors = mutableListOf<Long>()
    val queue = BleWriteQueue(
      maxPendingChunks = 2,
      onWriteError = { token, _ -> errors.add(token) },
    ) { _, chunk ->
      val v = chunk[0].toInt()
      sent.add(v)
      v != 99
    }
    queue.resetCorrectionSession(1L)
    // Synchronous write failure clears remaining continuation slices and signals error.
    queue.enqueue(listOf(byteArrayOf(99), byteArrayOf(2)), sessionToken = 1L)
    assertEquals(listOf(99), sent)
    assertEquals(listOf(1L), errors)

    // Asynchronous GATT failure also stops sending queued continuation slices.
    queue.enqueue(listOf(byteArrayOf(1), byteArrayOf(2)), sessionToken = 1L)
    assertEquals(listOf(99, 1), sent)
    queue.onWriteComplete(BleWriteKind.DATA, success = false)
    assertEquals(listOf(99, 1), sent)
    assertEquals(listOf(1L, 1L), errors)

    // Replacing session A with session B while A is in flight discards A's pending work
    // and suppresses A's late failure callback without failing B.
    queue.enqueue(listOf(byteArrayOf(10), byteArrayOf(11)), sessionToken = 1L)
    queue.resetCorrectionSession(2L)
    queue.enqueue(listOf(byteArrayOf(20)), sessionToken = 2L)
    queue.onWriteComplete(BleWriteKind.DATA, success = false)
    assertEquals(listOf(1L, 1L), errors)
    assertEquals(listOf(99, 1, 10, 20), sent)

    // Queue overflow signals stream discontinuity instead of forwarding a truncated tail.
    queue.enqueue(listOf(byteArrayOf(21), byteArrayOf(22), byteArrayOf(23)), sessionToken = 2L)
    assertEquals(listOf(1L, 1L, 2L), errors)
    queue.onWriteComplete(BleWriteKind.DATA, success = true)
    assertEquals(listOf(99, 1, 10, 20), sent)

    queue.close()
    queue.enqueue(listOf(byteArrayOf(24)), sessionToken = 2L)
    assertEquals(listOf(99, 1, 10, 20), sent)
  }

  @Test
  fun writeQueuePrioritizesSpsCreditsAndGatesFifoOnPeerTxCredits() {
    val events = mutableListOf<Pair<BleWriteKind, Int>>()
    val creditErrors = mutableListOf<String>()
    val queue = BleWriteQueue(
      useSpsTxCredits = true,
      initialPeerTxCredits = 1,
      onCreditError = { creditErrors.add(it) },
    ) { kind, payload ->
      events.add(kind to (payload[0].toInt() and 0xff))
      true
    }
    queue.resetCorrectionSession(1L)
    // Two FIFO packets queued with only 1 peer TX credit: first sends immediately, second waits.
    queue.enqueue(listOf(byteArrayOf(10), byteArrayOf(20)), sessionToken = 1L)
    assertEquals(listOf(BleWriteKind.DATA to 10), events)

    // Schedule an SPS RX credit refill while FIFO packet 10 is in flight; refill runs next
    // even though peer TX credits are now 0.
    queue.scheduleCreditGrant(8)
    queue.onWriteComplete(BleWriteKind.DATA, success = true)
    assertEquals(listOf(BleWriteKind.DATA to 10, BleWriteKind.SPS_CREDITS to 8), events)

    // Complete the credit refill; FIFO packet 20 stays queued until the peer grants a TX credit.
    queue.onWriteComplete(BleWriteKind.SPS_CREDITS, success = true)
    assertEquals(2, events.size)

    queue.onPeerCreditsGranted(1)
    assertEquals(
      listOf(BleWriteKind.DATA to 10, BleWriteKind.SPS_CREDITS to 8, BleWriteKind.DATA to 20),
      events,
    )
    queue.onWriteComplete(BleWriteKind.DATA, success = true)
    assertTrue(creditErrors.isEmpty())

    // Credit refill completion failure invokes onCreditError.
    queue.scheduleCreditGrant(8)
    queue.onWriteComplete(BleWriteKind.SPS_CREDITS, success = false, errorReason = "gatt err")
    assertEquals(listOf("gatt err"), creditErrors)
  }

  @Test
  fun writeQueueRestoresPeerTxCreditWhenFifoWriteIsRejectedBeforeSubmission() {
    val sent = mutableListOf<Int>()
    var rejectNext = true
    val queue = BleWriteQueue(
      useSpsTxCredits = true,
      initialPeerTxCredits = 1,
    ) { _, payload ->
      val v = payload[0].toInt() and 0xff
      if (rejectNext) {
        rejectNext = false
        false
      } else {
        sent.add(v)
        true
      }
    }
    queue.resetCorrectionSession(1L)
    // First attempt is rejected before submission; the 1 peer credit must be restored.
    queue.enqueue(listOf(byteArrayOf(10)), sessionToken = 1L)
    assertTrue(sent.isEmpty())

    // Next session can still use that restored credit without waiting for a new grant.
    queue.resetCorrectionSession(2L)
    queue.enqueue(listOf(byteArrayOf(20)), sessionToken = 2L)
    assertEquals(listOf(20), sent)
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
