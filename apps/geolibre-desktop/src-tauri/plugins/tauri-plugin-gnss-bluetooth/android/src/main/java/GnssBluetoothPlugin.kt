// Native Bluetooth GNSS receiver transport for the GeoLibre Android app
// (GeoLibre#3397, #3400, #3827). The Android WebView has neither Web Serial nor
// Web Bluetooth, so this plugin opens either a classic Serial Port Profile
// (RFCOMM) socket to a paired receiver or a Bluetooth Low Energy (GATT)
// notification stream to a scanned/paired BLE receiver, streaming its bytes to
// the webview where src/lib/nmea-source.ts parses them like any other NMEA
// transport. NTRIP corrections (#3400) write back over the same SPP socket or
// BLE RX characteristic.

package org.geolibre.gnssbluetooth

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.BluetoothSocket
import android.bluetooth.BluetoothStatusCodes
import android.bluetooth.le.BluetoothLeScanner
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.Context
import android.os.Build
import android.os.ParcelUuid
import androidx.appcompat.app.AppCompatActivity
import app.tauri.Logger
import app.tauri.PermissionState
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.IOException
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/** The well-known Serial Port Profile service UUID every SPP GNSS receiver exposes. */
private val SPP_UUID: UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB")

private const val ALIAS_BLUETOOTH = "bluetooth"
private const val ALIAS_BLUETOOTH_SCAN = "bluetoothScan"
private const val ALIAS_LOCATION = "location"

/**
 * Bound on one SPP socket connect attempt. BluetoothSocket.connect() has no
 * timeout of its own, so an out-of-range receiver would otherwise hold each of
 * the three fallback attempts for the OS's own (much longer) timeout.
 */
private const val CONNECT_TIMEOUT_MS = 10_000L

/** Bound on the full BLE GATT connect -> MTU -> discover -> CCCD handshake. */
private const val BLE_CONNECT_TIMEOUT_MS = 15_000L

/** Default and bounds for one BLE receiver scan window. */
private const val DEFAULT_BLE_SCAN_MS = 5_000L
private const val MIN_BLE_SCAN_MS = 1_000L
private const val MAX_BLE_SCAN_MS = 15_000L

/** Bytes per socket read; NMEA at 10 Hz is well under this per read. */
private const val READ_BUFFER_BYTES = 4096

@InvokeArg
class ScanLeArgs {
  var durationMs: Long = DEFAULT_BLE_SCAN_MS
}

@InvokeArg
class ConnectArgs {
  lateinit var address: String
  lateinit var channel: Channel
  /** `"spp"` (classic RFCOMM, default) or `"ble"` (GATT notifications). */
  var transport: String = "spp"
}

@InvokeArg
class DisconnectArgs {
  var id: Int = 0
}

@InvokeArg
class StartCorrectionsArgs {
  var id: Int = 0
  lateinit var host: String
  var port: Int = 2101
  var mountpoint: String = ""
  var username: String = ""
  var password: String = ""
  var tls: Boolean = false
  var ggaIntervalSec: Int = 10
}

/** Underlying Bluetooth link owned by a [Connection] (classic SPP or BLE GATT). */
private interface ReceiverTransport {
  val canWrite: Boolean
  fun resetCorrectionSession(sessionToken: Long) {}
  fun write(bytes: ByteArray, count: Int, sessionToken: Long)
  fun close()
}

private class SppTransport(val socket: BluetoothSocket) : ReceiverTransport {
  override val canWrite: Boolean = true

  override fun write(bytes: ByteArray, count: Int, sessionToken: Long) {
    val out = socket.outputStream
    synchronized(this) {
      out.write(bytes, 0, count)
      out.flush()
    }
  }

  override fun close() {
    try {
      socket.close()
    } catch (_: IOException) {
      // Already closed by the remote end; nothing left to release.
    }
  }
}

private fun isWritableCharacteristic(characteristic: BluetoothGattCharacteristic?): Boolean {
  if (characteristic == null) return false
  val writableFlags =
    BluetoothGattCharacteristic.PROPERTY_WRITE or
      BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE
  return (characteristic.properties and writableFlags) != 0
}

@SuppressLint("MissingPermission") // Checked before creating the transport.
private class BleTransport(
  private val gatt: BluetoothGatt,
  private val writeChar: BluetoothGattCharacteristic?,
  private val creditsChar: BluetoothGattCharacteristic?,
  private val mtu: AtomicInteger,
  initialPeerTxCredits: Int,
  private val onWriteFailure: (sessionToken: Long, reason: String) -> Unit,
  private val onCreditFailure: (reason: String) -> Unit,
) : ReceiverTransport {
  private val spsCredits = if (creditsChar != null) SpsCreditTracker() else null
  private val writeQueue = BleWriteQueue(
    useSpsTxCredits = creditsChar != null,
    initialPeerTxCredits = initialPeerTxCredits,
    onWriteError = onWriteFailure,
    onCreditError = onCreditFailure,
  ) { kind, payload ->
    val characteristic = when (kind) {
      BleWriteKind.SPS_CREDITS -> creditsChar
      BleWriteKind.DATA -> writeChar
    } ?: return@BleWriteQueue false
    writeCharacteristicBytes(gatt, characteristic, payload)
  }

  override val canWrite: Boolean
    get() = isWritableCharacteristic(writeChar)

  override fun resetCorrectionSession(sessionToken: Long) {
    writeQueue.resetCorrectionSession(sessionToken)
  }

  override fun write(bytes: ByteArray, count: Int, sessionToken: Long) {
    if (!canWrite) throw IOException("This BLE receiver has no writable characteristic.")
    val chunks = chunkForMtu(bytes, count, mtu.get())
    writeQueue.enqueue(chunks, sessionToken)
  }

  fun onWriteComplete(kind: BleWriteKind, status: Int) {
    if (status == BluetoothGatt.GATT_SUCCESS) {
      writeQueue.onWriteComplete(kind, success = true)
    } else {
      val reason = if (kind == BleWriteKind.SPS_CREDITS) {
        "u-blox SPS credit write failed (status $status)."
      } else {
        "Bluetooth LE correction write failed (status $status)."
      }
      writeQueue.onWriteComplete(kind, success = false, errorReason = reason)
    }
  }

  /** Replenish u-blox SPS RX credits through the serialized GATT write scheduler. */
  fun onNotificationReceived() {
    val grant = spsCredits?.onPacketReceived() ?: 0
    if (grant > 0) writeQueue.scheduleCreditGrant(grant)
  }

  /** Record peer TX credits granted on the SPS Credits characteristic. */
  fun onPeerCreditsGranted(delta: Int) {
    writeQueue.onPeerCreditsGranted(delta)
  }

  override fun close() {
    writeQueue.close()
    try {
      gatt.disconnect()
    } catch (_: Exception) {
    }
    try {
      gatt.close()
    } catch (_: Exception) {
    }
  }
}

@SuppressLint("MissingPermission")
private fun writeCharacteristicBytes(
  gatt: BluetoothGatt,
  characteristic: BluetoothGattCharacteristic,
  payload: ByteArray,
): Boolean {
  val writeType =
    if ((characteristic.properties and BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0) {
      BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE
    } else {
      BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
    }
  return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
    gatt.writeCharacteristic(characteristic, payload, writeType) == BluetoothStatusCodes.SUCCESS
  } else {
    @Suppress("DEPRECATION")
    run {
      characteristic.writeType = writeType
      characteristic.value = payload
      gatt.writeCharacteristic(characteristic)
    }
  }
}

/** One open receiver: its transport and the channel streaming to the webview. */
private class Connection(val transport: ReceiverTransport, val channel: Channel) {
  @Volatile var closed = false
  /** The receiver's latest fixed GGA, which an NTRIP caster may ask for. */
  val gga = GgaTracker()
  /** The NTRIP session feeding this receiver corrections, if one is running. */
  @Volatile var ntrip: NtripClient? = null
  @Volatile var activeCorrectionToken: Long = 0L
  private val correctionSeq = AtomicLong(0L)

  fun nextCorrectionToken(): Long = correctionSeq.incrementAndGet()

  /** Write correction bytes to the receiver for [sessionToken]. */
  fun write(bytes: ByteArray, count: Int, sessionToken: Long) {
    transport.write(bytes, count, sessionToken)
  }

  /** Serializes starting, stopping and closing, apart from the write lock. */
  private val lifecycle = Any()

  /**
   * Replace the running session with [client] and start it, unless the
   * receiver has closed meanwhile; false then, and the client never runs.
   */
  fun startCorrections(client: NtripClient, sessionToken: Long): Boolean {
    synchronized(lifecycle) {
      if (closed) return false
      ntrip?.stop()
      activeCorrectionToken = sessionToken
      transport.resetCorrectionSession(sessionToken)
      ntrip = client
      client.start()
      return true
    }
  }

  fun failCorrectionSession(sessionToken: Long, reason: String) {
    val target = synchronized(lifecycle) {
      if (closed || activeCorrectionToken != sessionToken) null else ntrip
    }
    target?.failSink(reason)
  }

  fun stopCorrections() {
    synchronized(lifecycle) {
      ntrip?.stop()
      ntrip = null
      activeCorrectionToken = 0L
      transport.resetCorrectionSession(0L)
    }
  }

  fun close() {
    synchronized(lifecycle) {
      closed = true
      ntrip?.stop()
      ntrip = null
    }
    transport.close()
  }
}

private data class ScannedLeEntry(
  val address: String,
  val name: String,
  val rssi: Int,
)

@TauriPlugin(
  permissions = [
    // Only a runtime permission on Android 12+. On older releases the manifest's
    // install-time BLUETOOTH permission covers sockets and this alias is skipped
    // (see needsConnectPermission), because asking for a permission the OS does
    // not know reports it as denied.
    Permission(strings = [Manifest.permission.BLUETOOTH_CONNECT], alias = ALIAS_BLUETOOTH),
    // Android 12+ BLE scanning needs both BLUETOOTH_SCAN (with neverForLocation)
    // and BLUETOOTH_CONNECT (to read device names and open GATT connections).
    Permission(
      strings = [Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT],
      alias = ALIAS_BLUETOOTH_SCAN,
    ),
    // Android 11 and older require ACCESS_FINE_LOCATION to receive BLE scan results.
    Permission(strings = [Manifest.permission.ACCESS_FINE_LOCATION], alias = ALIAS_LOCATION),
  ],
)
class GnssBluetoothPlugin(private val activity: Activity) : Plugin(activity) {
  private val connections = ConcurrentHashMap<Int, Connection>()
  private val nextId = AtomicInteger(1)
  /** Schedules SPP/BLE connect timeouts and BLE scan window completion. */
  private val scheduler = Executors.newSingleThreadScheduledExecutor()
  /** One connect at a time: each holds a socket or GATT handshake for seconds. */
  private val connecting = AtomicBoolean(false)
  /** One BLE scan at a time. */
  private val scanning = AtomicBoolean(false)
  /** Sockets mid-connect, which onDestroy must close as well as open ones. */
  private val pendingSockets = ConcurrentHashMap.newKeySet<BluetoothSocket>()
  /** GATT handles mid-connect, which onDestroy must close as well as open ones. */
  private val pendingGatts = ConcurrentHashMap.newKeySet<BluetoothGatt>()
  /** BLE receivers discovered by [scanLeDevices], keyed by uppercase MAC address. */
  private val discoveredLeDevices = ConcurrentHashMap<String, BluetoothDevice>()
  @Volatile private var activeScanStop: (() -> Unit)? = null
  @Volatile private var destroyed = false

  private fun adapter(): BluetoothAdapter? {
    val manager = activity.getSystemService(Context.BLUETOOTH_SERVICE) as BluetoothManager?
    return manager?.adapter
  }

  private fun needsConnectPermission(): Boolean =
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
      getPermissionState(ALIAS_BLUETOOTH) != PermissionState.GRANTED

  private fun scanPermissionAlias(): String =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) ALIAS_BLUETOOTH_SCAN else ALIAS_LOCATION

  private fun needsScanPermission(): Boolean =
    getPermissionState(scanPermissionAlias()) != PermissionState.GRANTED

  /**
   * Run [action] once Bluetooth is usable: the permission is granted (asking
   * for it if needed) and the adapter exists and is switched on. Rejects with a
   * code the frontend maps to a localized message otherwise.
   */
  private fun withBluetooth(invoke: Invoke, callbackName: String, action: (BluetoothAdapter) -> Unit) {
    if (needsConnectPermission()) {
      requestPermissionForAlias(ALIAS_BLUETOOTH, invoke, callbackName)
      return
    }
    requireEnabledAdapter(invoke, action)
  }

  private fun withBleScan(invoke: Invoke, callbackName: String, action: (BluetoothAdapter) -> Unit) {
    if (needsScanPermission()) {
      requestPermissionForAlias(scanPermissionAlias(), invoke, callbackName)
      return
    }
    requireEnabledAdapter(invoke, action)
  }

  private fun requireEnabledAdapter(invoke: Invoke, action: (BluetoothAdapter) -> Unit) {
    val adapter = adapter()
    if (adapter == null) {
      invoke.reject("This device has no Bluetooth adapter.", "UNAVAILABLE")
      return
    }
    if (!adapter.isEnabled) {
      invoke.reject("Bluetooth is turned off.", "DISABLED")
      return
    }
    action(adapter)
  }

  private fun permissionGranted(invoke: Invoke, alias: String = ALIAS_BLUETOOTH): Boolean {
    if (getPermissionState(alias) == PermissionState.GRANTED) return true
    invoke.reject("Bluetooth permission was denied.", "PERMISSION_DENIED")
    return false
  }

  /** Paired devices, so the user can pick their receiver from a list. */
  @Command
  fun listDevices(invoke: Invoke) {
    withBluetooth(invoke, "listDevicesPermissionCallback") { adapter -> resolveDevices(invoke, adapter) }
  }

  @PermissionCallback
  private fun listDevicesPermissionCallback(invoke: Invoke) {
    if (permissionGranted(invoke, ALIAS_BLUETOOTH)) listDevices(invoke)
  }

  @SuppressLint("MissingPermission") // Checked by withBluetooth.
  private fun resolveDevices(invoke: Invoke, adapter: BluetoothAdapter) {
    val devices = JSArray()
    for (device in adapter.bondedDevices.orEmpty()) {
      val entry = JSObject()
      entry.put("address", device.address)
      entry.put("name", device.name ?: device.address)
      entry.put(
        "type",
        when (device.type) {
          BluetoothDevice.DEVICE_TYPE_CLASSIC -> "classic"
          BluetoothDevice.DEVICE_TYPE_LE -> "le"
          BluetoothDevice.DEVICE_TYPE_DUAL -> "dual"
          else -> "unknown"
        },
      )
      devices.put(entry)
    }
    val result = JSObject()
    result.put("devices", devices)
    invoke.resolve(result)
  }

  /**
   * Run a short BLE scan filtered on [BLE_NMEA_PROFILES] service UUIDs and
   * resolve with discovered receivers (address, name, RSSI).
   */
  @Command
  fun scanLeDevices(invoke: Invoke) {
    withBleScan(invoke, "scanLeDevicesPermissionCallback") { adapter ->
      val scanner = adapter.bluetoothLeScanner
      if (scanner == null) {
        invoke.reject("Bluetooth Low Energy scanning is not available on this device.", "UNAVAILABLE")
        return@withBleScan
      }
      // Parse arguments before claiming the scanning flag so malformed inputs
      // cannot leave BLE scans permanently wedged with BUSY.
      val args = invoke.parseArgs(ScanLeArgs::class.java)
      val durationMs = args.durationMs.coerceIn(MIN_BLE_SCAN_MS, MAX_BLE_SCAN_MS)
      if (!scanning.compareAndSet(false, true)) {
        invoke.reject("A Bluetooth LE scan is already running.", "BUSY")
        return@withBleScan
      }
      startLeScan(invoke, scanner, durationMs)
    }
  }

  @PermissionCallback
  private fun scanLeDevicesPermissionCallback(invoke: Invoke) {
    if (permissionGranted(invoke, scanPermissionAlias())) scanLeDevices(invoke)
  }

  @SuppressLint("MissingPermission") // Checked by withBleScan.
  private fun startLeScan(invoke: Invoke, scanner: BluetoothLeScanner, durationMs: Long) {
    val found = ConcurrentHashMap<String, ScannedLeEntry>()
    val settled = AtomicBoolean(false)
    val timeoutRef = AtomicReference<ScheduledFuture<*>?>(null)

    lateinit var callback: ScanCallback

    fun stopAndFinish(error: Pair<String, String>? = null) {
      if (!settled.compareAndSet(false, true)) return
      timeoutRef.getAndSet(null)?.cancel(false)
      activeScanStop = null
      try {
        scanner.stopScan(callback)
      } catch (_: Exception) {
      } finally {
        scanning.set(false)
      }
      if (error != null) {
        invoke.reject(error.first, error.second)
        return
      }
      val sorted = found.values.sortedWith(
        compareByDescending<ScannedLeEntry> { it.rssi }.thenBy { it.name.lowercase(Locale.ROOT) },
      )
      val devices = JSArray()
      for (entry in sorted) {
        val obj = JSObject()
        obj.put("address", entry.address)
        obj.put("name", entry.name)
        obj.put("rssi", entry.rssi)
        devices.put(obj)
      }
      val result = JSObject()
      result.put("devices", devices)
      invoke.resolve(result)
    }

    callback = object : ScanCallback() {
      override fun onScanResult(callbackType: Int, result: ScanResult) {
        recordScanResult(result, found)
      }

      override fun onBatchScanResults(results: MutableList<ScanResult>) {
        for (result in results) recordScanResult(result, found)
      }

      override fun onScanFailed(errorCode: Int) {
        Logger.warn("GnssBluetooth", "BLE scan failed with errorCode=$errorCode")
        stopAndFinish("Bluetooth LE scan failed (code $errorCode)." to "FAILED")
      }
    }

    val filters = BLE_NMEA_PROFILES.map { profile ->
      ScanFilter.Builder().setServiceUuid(ParcelUuid(profile.serviceUuid)).build()
    }
    val settings = ScanSettings.Builder()
      .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
      .build()

    activeScanStop = { stopAndFinish("The app is closing." to "FAILED") }
    try {
      if (destroyed) {
        stopAndFinish("The app is closing." to "FAILED")
        return
      }
      scanner.startScan(filters, settings, callback)
      // onDestroy may have settled this scan while startScan was in flight;
      // stopAndFinish would return at its settled guard, so stop directly.
      if (settled.get()) {
        try {
          scanner.stopScan(callback)
        } catch (_: Exception) {
        }
        return
      }
      timeoutRef.set(
        scheduler.schedule({ stopAndFinish() }, durationMs, TimeUnit.MILLISECONDS),
      )
    } catch (e: Exception) {
      try {
        scanner.stopScan(callback)
      } catch (_: Exception) {
      }
      stopAndFinish((e.message ?: "Could not start Bluetooth LE scan.") to "FAILED")
    }
  }

  @SuppressLint("MissingPermission")
  private fun recordScanResult(result: ScanResult, found: ConcurrentHashMap<String, ScannedLeEntry>) {
    val device = result.device ?: return
    val address = device.address ?: return
    val key = address.uppercase(Locale.ROOT)
    discoveredLeDevices[key] = device
    val advertisedName = result.scanRecord?.deviceName?.takeIf { it.isNotBlank() }
    val deviceName = device.name?.takeIf { it.isNotBlank() }
    val resolvedName = deviceName ?: advertisedName ?: address
    found.compute(key) { _, existing ->
      val bestName =
        if (resolvedName != address) resolvedName else existing?.name ?: address
      ScannedLeEntry(address = address, name = bestName, rssi = result.rssi)
    }
  }

  /**
   * Open either an SPP socket (classic Bluetooth) or a BLE GATT connection to a
   * receiver and stream its bytes to the channel.
   */
  @Command
  fun connect(invoke: Invoke) {
    withBluetooth(invoke, "connectPermissionCallback") { adapter ->
      val args = invoke.parseArgs(ConnectArgs::class.java)
      val transport = args.transport.lowercase(Locale.ROOT)
      if (transport != "spp" && transport != "ble") {
        invoke.reject("Unsupported Bluetooth transport: ${args.transport}", "FAILED")
        return@withBluetooth
      }
      if (!connecting.compareAndSet(false, true)) {
        invoke.reject("Another receiver is already connecting.", "BUSY")
        return@withBluetooth
      }
      if (transport == "ble") {
        openBleConnection(invoke, adapter, args)
      } else {
        Thread({ openSppAndPump(invoke, adapter, args) }, "gnss-bluetooth-connect").start()
      }
    }
  }

  @PermissionCallback
  private fun connectPermissionCallback(invoke: Invoke) {
    if (permissionGranted(invoke, ALIAS_BLUETOOTH)) connect(invoke)
  }

  @SuppressLint("MissingPermission") // Checked by withBluetooth.
  private fun openSppAndPump(invoke: Invoke, adapter: BluetoothAdapter, args: ConnectArgs) {
    val connection: Connection
    val id: Int
    val socket: BluetoothSocket
    try {
      // Only devices the user paired in Android settings: the command is
      // reachable from any webview code, and an arbitrary address would let it
      // probe nearby devices or raise a pairing prompt the user never asked for.
      val device = adapter.bondedDevices.orEmpty().firstOrNull {
        it.address.equals(args.address, ignoreCase = true)
      }
      if (device == null) {
        invoke.reject("${args.address} is not paired. Pair it in Android's Bluetooth settings first.", "NOT_PAIRED")
        return
      }
      val opened = openSocket(device)
      if (opened == null) {
        invoke.reject(
          "Could not connect to ${device.name ?: args.address}. Make sure the receiver is on, in range, and not connected to another app.",
          "CONNECT_FAILED",
        )
        return
      }
      socket = opened
      if (destroyed) {
        try {
          socket.close()
        } catch (_: IOException) {
        }
        invoke.reject("The app is closing.", "FAILED")
        return
      }
      id = nextId.getAndIncrement()
      connection = Connection(SppTransport(socket), args.channel)
      connections[id] = connection
      // onDestroy may have run between the check above and the put, in which
      // case its sweep missed this connection; close it here instead.
      if (destroyed) {
        connections.remove(id)
        connection.close()
        invoke.reject("The app is closing.", "FAILED")
        return
      }
      val result = JSObject()
      result.put("id", id)
      result.put("name", device.name ?: args.address)
      result.put("writable", true)
      invoke.resolve(result)
    } finally {
      connecting.set(false)
    }
    pumpSpp(id, socket, connection)
  }

  @SuppressLint("MissingPermission") // Checked by withBluetooth.
  private fun openBleConnection(invoke: Invoke, adapter: BluetoothAdapter, args: ConnectArgs) {
    val key = args.address.uppercase(Locale.ROOT)
    // Only connect to a receiver returned by our filtered NMEA BLE scan or
    // already paired in Android's Bluetooth settings.
    val device = discoveredLeDevices[key]
      ?: adapter.bondedDevices.orEmpty().firstOrNull { it.address.equals(args.address, ignoreCase = true) }
    if (device == null) {
      connecting.set(false)
      invoke.reject(
        "${args.address} was not found. Scan for BLE receivers first or pair it in Android's Bluetooth settings.",
        "NOT_FOUND",
      )
      return
    }
    if (destroyed) {
      connecting.set(false)
      invoke.reject("The app is closing.", "FAILED")
      return
    }

    val settled = AtomicBoolean(false)
    val mtu = AtomicInteger(DEFAULT_BLE_MTU)
    val gattRef = AtomicReference<BluetoothGatt?>(null)
    val timeoutRef = AtomicReference<ScheduledFuture<*>?>(null)
    val connectionIdRef = AtomicReference<Int?>(null)
    val connectionRef = AtomicReference<Connection?>(null)
    val bleTransportRef = AtomicReference<BleTransport?>(null)
    val matchedProfileRef = AtomicReference<BleServiceMatch?>(null)
    val notifyCharRef = AtomicReference<BluetoothGattCharacteristic?>(null)
    val writeCharRef = AtomicReference<BluetoothGattCharacteristic?>(null)
    val creditsCharRef = AtomicReference<BluetoothGattCharacteristic?>(null)
    val initialPeerTxCredits = AtomicInteger(0)
    val spsInitialWriteDone = AtomicBoolean(false)
    val spsPeerCreditsReceived = AtomicBoolean(false)

    fun closeActiveConnectionWithError(errorMessage: String?) {
      val id = connectionIdRef.get()
      val connection = connectionRef.get()
      if (id != null && connection != null) {
        connections.remove(id)
        val wasClosedByUser = connection.closed
        connection.close()
        if (!wasClosedByUser) {
          val event = JSObject()
          event.put("event", "closed")
          if (errorMessage != null) event.put("error", errorMessage)
          connection.channel.send(event)
        }
      }
    }

    fun releasePendingGatt() {
      val g = gattRef.get() ?: return
      pendingGatts.remove(g)
    }

    fun failConnect(message: String, code: String) {
      if (!settled.compareAndSet(false, true)) return
      timeoutRef.getAndSet(null)?.cancel(false)
      val g = gattRef.get()
      releasePendingGatt()
      try {
        g?.disconnect()
      } catch (_: Exception) {
      }
      try {
        g?.close()
      } catch (_: Exception) {
      }
      connecting.set(false)
      invoke.reject(message, code)
    }

    fun completeConnect(gatt: BluetoothGatt, match: BleServiceMatch) {
      if (!settled.compareAndSet(false, true)) return
      timeoutRef.getAndSet(null)?.cancel(false)
      releasePendingGatt()
      if (destroyed) {
        try {
          gatt.disconnect()
          gatt.close()
        } catch (_: Exception) {
        }
        connecting.set(false)
        invoke.reject("The app is closing.", "FAILED")
        return
      }
      val transport = BleTransport(
        gatt = gatt,
        writeChar = writeCharRef.get(),
        creditsChar = creditsCharRef.get(),
        mtu = mtu,
        initialPeerTxCredits = initialPeerTxCredits.get(),
        onWriteFailure = { sessionToken, reason ->
          connectionRef.get()?.failCorrectionSession(sessionToken, reason)
        },
        onCreditFailure = { reason -> closeActiveConnectionWithError(reason) },
      )
      val connection = Connection(transport, args.channel)
      val id = nextId.getAndIncrement()
      bleTransportRef.set(transport)
      connectionIdRef.set(id)
      connectionRef.set(connection)
      connections[id] = connection
      if (destroyed) {
        connections.remove(id)
        connection.close()
        connecting.set(false)
        invoke.reject("The app is closing.", "FAILED")
        return
      }
      connecting.set(false)
      val deviceName = device.name?.takeIf { it.isNotBlank() } ?: args.address
      val result = JSObject()
      result.put("id", id)
      result.put("name", "$deviceName (${match.profile.label})")
      result.put("serviceLabel", match.profile.label)
      result.put("writable", transport.canWrite)
      invoke.resolve(result)
    }

    fun maybeCompleteSpsConnect(gatt: BluetoothGatt) {
      if (spsInitialWriteDone.get() && spsPeerCreditsReceived.get()) {
        val match = matchedProfileRef.get()
        if (match != null) completeConnect(gatt, match)
      }
    }

    fun deliverNotification(value: ByteArray) {
      if (value.isEmpty()) return
      val connection = connectionRef.get() ?: return
      if (connection.closed) return
      bleTransportRef.get()?.onNotificationReceived()
      connection.gga.feed(value, value.size)
      val event = JSObject()
      event.put("event", "data")
      event.put("data", String(value, Charsets.ISO_8859_1))
      connection.channel.send(event)
    }

    fun enableCharacteristicNotifications(
      gatt: BluetoothGatt,
      characteristic: BluetoothGattCharacteristic,
      label: String,
    ): Boolean {
      if (!gatt.setCharacteristicNotification(characteristic, true)) {
        failConnect("Could not enable $label on ${device.name ?: args.address}.", "CONNECT_FAILED")
        return false
      }
      val cccd = characteristic.getDescriptor(CCCD_UUID)
      if (cccd == null) {
        failConnect(
          "Receiver characteristic for $label has no notification descriptor (CCCD).",
          "UNSUPPORTED_DEVICE",
        )
        return false
      }
      val descriptorValue =
        if ((characteristic.properties and BluetoothGattCharacteristic.PROPERTY_NOTIFY) != 0) {
          BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
        } else {
          BluetoothGattDescriptor.ENABLE_INDICATION_VALUE
        }
      val started = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        gatt.writeDescriptor(cccd, descriptorValue) == BluetoothStatusCodes.SUCCESS
      } else {
        @Suppress("DEPRECATION")
        run {
          cccd.value = descriptorValue
          gatt.writeDescriptor(cccd)
        }
      }
      if (!started) {
        failConnect("Could not subscribe to $label on ${device.name ?: args.address}.", "CONNECT_FAILED")
        return false
      }
      return true
    }

    val callback = object : BluetoothGattCallback() {
      override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
        if (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
          if (destroyed) {
            failConnect("The app is closing.", "FAILED")
            return
          }
          // Request max ATT MTU so high-rate NMEA and RTCM frames need fewer packets.
          if (!gatt.requestMtu(REQUESTED_BLE_MTU)) {
            if (!gatt.discoverServices()) {
              failConnect("Could not discover GATT services on ${device.name ?: args.address}.", "CONNECT_FAILED")
            }
          }
          return
        }
        if (!settled.get()) {
          failConnect(
            "Could not connect to ${device.name ?: args.address}. Make sure the receiver is on, in range, and not connected to another app.",
            "CONNECT_FAILED",
          )
          return
        }
        closeActiveConnectionWithError(
          if (status != BluetoothGatt.GATT_SUCCESS) "Bluetooth LE link closed (status $status)." else null,
        )
      }

      override fun onMtuChanged(gatt: BluetoothGatt, negotiatedMtu: Int, status: Int) {
        if (status == BluetoothGatt.GATT_SUCCESS && negotiatedMtu >= DEFAULT_BLE_MTU) {
          mtu.set(negotiatedMtu)
        }
        if (!settled.get() && !gatt.discoverServices()) {
          failConnect("Could not discover GATT services on ${device.name ?: args.address}.", "CONNECT_FAILED")
        }
      }

      override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
        if (settled.get()) return
        if (status != BluetoothGatt.GATT_SUCCESS) {
          failConnect("GATT service discovery failed (status $status).", "CONNECT_FAILED")
          return
        }
        val serviceMap = gatt.services.orEmpty().associate { service ->
          service.uuid to service.characteristics.orEmpty().map { it.uuid }.toSet()
        }
        val match = matchBleService(serviceMap)
        if (match == null) {
          failConnect(
            "No known NMEA service on ${device.name ?: args.address}.",
            "UNSUPPORTED_DEVICE",
          )
          return
        }
        val service = gatt.getService(match.profile.serviceUuid)
        val notifyChar = service?.getCharacteristic(match.profile.notifyUuid)
        if (notifyChar == null) {
          failConnect("No NMEA notify characteristic on ${device.name ?: args.address}.", "UNSUPPORTED_DEVICE")
          return
        }
        matchedProfileRef.set(match)
        notifyCharRef.set(notifyChar)
        val candidateWrite = service.getCharacteristic(match.profile.writeUuid)
        writeCharRef.set(if (isWritableCharacteristic(candidateWrite)) candidateWrite else null)
        val creditsChar = match.profile.creditsUuid?.let { service.getCharacteristic(it) }
        creditsCharRef.set(creditsChar)

        if (creditsChar != null) {
          // Per u-blox SPS Figure 5, subscribe to Credits CCCD before FIFO CCCD
          // so unbonded receivers enter credit-controlled flow-control mode.
          enableCharacteristicNotifications(gatt, creditsChar, "u-blox SPS credits")
        } else {
          enableCharacteristicNotifications(gatt, notifyChar, "NMEA notifications")
        }
      }

      override fun onDescriptorWrite(gatt: BluetoothGatt, descriptor: BluetoothGattDescriptor, status: Int) {
        if (settled.get()) return
        if (descriptor.uuid != CCCD_UUID) return
        if (status != BluetoothGatt.GATT_SUCCESS) {
          failConnect("Could not subscribe to NMEA notifications (status $status).", "CONNECT_FAILED")
          return
        }
        val match = matchedProfileRef.get() ?: return
        val creditsChar = creditsCharRef.get()
        val notifyChar = notifyCharRef.get() ?: return
        if (creditsChar != null && descriptor.characteristic?.uuid == creditsChar.uuid) {
          // Step 2 of u-blox SPS handshake: subscribe to FIFO CCCD after Credits CCCD.
          enableCharacteristicNotifications(gatt, notifyChar, "NMEA notifications")
          return
        }
        if (creditsChar != null && descriptor.characteristic?.uuid == notifyChar.uuid) {
          // Step 3 of u-blox SPS handshake: send initial RX credits, then wait
          // for the peripheral's Credits notification confirming peer acceptance.
          if (!writeCharacteristicBytes(gatt, creditsChar, byteArrayOf(UBLOX_SPS_INITIAL_CREDITS))) {
            failConnect("Could not grant initial u-blox SPS credits.", "CONNECT_FAILED")
          }
          return
        }
        completeConnect(gatt, match)
      }

      fun handleCreditsNotification(gatt: BluetoothGatt, value: ByteArray) {
        if (value.isEmpty()) return
        val creditByte = value[0]
        if (!settled.get()) {
          if (creditByte < 0) {
            // u-blox SPS uses 0xFF (-1) to reject or close the session.
            failConnect("The u-blox SPS receiver rejected the connection.", "CONNECT_FAILED")
            return
          }
          if (creditByte > 0) {
            initialPeerTxCredits.addAndGet(creditByte.toInt())
            spsPeerCreditsReceived.set(true)
            maybeCompleteSpsConnect(gatt)
          }
          return
        }
        if (creditByte < 0) {
          closeActiveConnectionWithError("The u-blox SPS receiver closed the session.")
        } else if (creditByte > 0) {
          bleTransportRef.get()?.onPeerCreditsGranted(creditByte.toInt())
        }
      }

      // API 33+ callback; do NOT call super, which would also fire the deprecated 2-arg overload.
      override fun onCharacteristicChanged(
        gatt: BluetoothGatt,
        characteristic: BluetoothGattCharacteristic,
        value: ByteArray,
      ) {
        if (characteristic.uuid == creditsCharRef.get()?.uuid) {
          handleCreditsNotification(gatt, value)
        } else if (characteristic.uuid == notifyCharRef.get()?.uuid) {
          deliverNotification(value)
        }
      }

      @Suppress("DEPRECATION")
      @Deprecated("Deprecated in Java")
      override fun onCharacteristicChanged(
        gatt: BluetoothGatt,
        characteristic: BluetoothGattCharacteristic,
      ) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) return
        val value = characteristic.value ?: return
        if (characteristic.uuid == creditsCharRef.get()?.uuid) {
          handleCreditsNotification(gatt, value)
        } else if (characteristic.uuid == notifyCharRef.get()?.uuid) {
          deliverNotification(value)
        }
      }

      override fun onCharacteristicWrite(
        gatt: BluetoothGatt,
        characteristic: BluetoothGattCharacteristic,
        status: Int,
      ) {
        if (characteristic.uuid == creditsCharRef.get()?.uuid) {
          if (!spsInitialWriteDone.get()) {
            if (status != BluetoothGatt.GATT_SUCCESS) {
              failConnect("Could not grant initial u-blox SPS credits (status $status).", "CONNECT_FAILED")
              return
            }
            spsInitialWriteDone.set(true)
            maybeCompleteSpsConnect(gatt)
            return
          }
          bleTransportRef.get()?.onWriteComplete(BleWriteKind.SPS_CREDITS, status)
          return
        }
        if (characteristic.uuid == writeCharRef.get()?.uuid) {
          bleTransportRef.get()?.onWriteComplete(BleWriteKind.DATA, status)
        }
      }
    }

    try {
      val gatt = device.connectGatt(activity, false, callback, BluetoothDevice.TRANSPORT_LE)
      if (gatt == null) {
        failConnect("Could not start Bluetooth LE connection.", "CONNECT_FAILED")
        return
      }
      gattRef.set(gatt)
      pendingGatts.add(gatt)
      timeoutRef.set(
        scheduler.schedule(
          {
            failConnect(
              "Timed out connecting to ${device.name ?: args.address}.",
              "CONNECT_FAILED",
            )
          },
          BLE_CONNECT_TIMEOUT_MS,
          TimeUnit.MILLISECONDS,
        ),
      )
    } catch (e: Exception) {
      failConnect(e.message ?: "Could not start Bluetooth LE connection.", "CONNECT_FAILED")
    }
  }

  /**
   * Try the standard secure SPP socket, then an insecure one, then the raw
   * channel-1 RFCOMM socket. Many GNSS receivers answer only one of these
   * (some cheap modules publish no SDP record at all, which only the last
   * reaches), so stopping at the first failure would strand them.
   */
  @SuppressLint("MissingPermission")
  private fun openSocket(device: BluetoothDevice): BluetoothSocket? {
    val attempts: List<() -> BluetoothSocket> = listOf(
      { device.createRfcommSocketToServiceRecord(SPP_UUID) },
      { device.createInsecureRfcommSocketToServiceRecord(SPP_UUID) },
      {
        device.javaClass
          .getMethod("createRfcommSocket", Int::class.javaPrimitiveType)
          .invoke(device, 1) as BluetoothSocket
      },
    )
    for (attempt in attempts) {
      var socket: BluetoothSocket? = null
      try {
        if (destroyed) return null
        val candidate = attempt()
        socket = candidate
        pendingSockets.add(candidate)
        val timeout = scheduler.schedule(
          {
            try {
              candidate.close()
            } catch (_: IOException) {
            }
          },
          CONNECT_TIMEOUT_MS,
          TimeUnit.MILLISECONDS,
        )
        try {
          candidate.connect()
        } finally {
          pendingSockets.remove(candidate)
        }
        // cancel() is false when the watchdog already ran: it closed this
        // socket just as connect() returned, so the attempt did not succeed.
        if (!timeout.cancel(false)) throw IOException("Connect timed out after $CONNECT_TIMEOUT_MS ms.")
        return candidate
      } catch (e: Exception) {
        // Warn, not debug: the channel-1 fallback goes through a hidden API by
        // reflection, and if a future Android blocks it this is the only trace.
        Logger.warn("GnssBluetooth", "SPP connect attempt failed: ${e.javaClass.simpleName}: ${e.message}")
        try {
          socket?.close()
        } catch (_: IOException) {
        }
      }
    }
    return null
  }

  /** Read until the SPP socket closes, forwarding each chunk as a `data` event. */
  private fun pumpSpp(id: Int, socket: BluetoothSocket, connection: Connection) {
    val buffer = ByteArray(READ_BUFFER_BYTES)
    var failure: String? = null
    try {
      val input = socket.inputStream
      while (!connection.closed) {
        val n = input.read(buffer)
        if (n < 0) break
        if (n == 0) continue
        connection.gga.feed(buffer, n)
        val event = JSObject()
        event.put("event", "data")
        // ISO-8859-1 maps every byte to one char, so a binary RTCM/UBX frame
        // mixed into the stream cannot throw or merge with the NMEA around
        // it; the NMEA checksum rejects whatever is not a valid sentence.
        event.put("data", String(buffer, 0, n, Charsets.ISO_8859_1))
        connection.channel.send(event)
      }
    } catch (e: Exception) {
      // Not just IOException: anything escaping this background thread would
      // crash the app, and one failed socket should only end its own session.
      failure = e.message
    } finally {
      connections.remove(id)
      val wasClosedByUser = connection.closed
      connection.close()
      if (!wasClosedByUser) {
        val event = JSObject()
        event.put("event", "closed")
        if (failure != null) event.put("error", failure)
        connection.channel.send(event)
      }
    }
  }

  /**
   * Start an NTRIP session that writes RTCM corrections to an open receiver
   * (GeoLibre#3400). Works over both classic SPP and BLE RX characteristics.
   * Status goes to the receiver's own channel as `ntrip` events; a running
   * session for the same receiver is replaced.
   */
  @Command
  fun startCorrections(invoke: Invoke) {
    val args = invoke.parseArgs(StartCorrectionsArgs::class.java)
    val connection = connections[args.id]
    if (connection == null) {
      invoke.reject("The receiver is not connected.", "NOT_CONNECTED")
      return
    }
    if (!connection.transport.canWrite) {
      invoke.reject("This receiver does not expose a writable characteristic for corrections.", "UNSUPPORTED_DEVICE")
      return
    }
    val host = args.host.trim()
    if (host.isEmpty() || args.port !in 1..65535) {
      invoke.reject("Enter a caster host and a port between 1 and 65535.", "FAILED")
      return
    }
    // Both go into the request line and Host header verbatim, so whitespace
    // or a CR/LF would break the request or inject headers.
    val mountpoint = args.mountpoint.trim().trimStart('/')
    if (host.any { it.isWhitespace() || it.isISOControl() } ||
      mountpoint.any { it.isWhitespace() || it.isISOControl() }
    ) {
      invoke.reject("The caster host and mountpoint cannot contain spaces or control characters.", "FAILED")
      return
    }
    val config = NtripConfig(
      host = host,
      port = args.port,
      mountpoint = mountpoint,
      username = args.username,
      password = args.password,
      tls = args.tls,
      ggaIntervalSec = args.ggaIntervalSec,
    )
    val sessionToken = connection.nextCorrectionToken()
    lateinit var client: NtripClient
    client = NtripClient(
      config,
      sink = { bytes, count -> connection.write(bytes, count, sessionToken) },
      gga = connection.gga,
      onStatus = { status ->
        // A replaced or stopped session must not report over its successor;
        // the webview already knows about a stop it asked for.
        if (connection.ntrip === client) {
          val event = JSObject()
          event.put("event", "ntrip")
          event.put("state", status.state)
          event.put("bytes", status.bytes)
          if (status.message != null) event.put("message", status.message)
          if (status.code != null) event.put("code", status.code)
          connection.channel.send(event)
        }
      },
    )
    if (!connection.startCorrections(client, sessionToken)) {
      invoke.reject("The receiver is not connected.", "NOT_CONNECTED")
      return
    }
    invoke.resolve()
  }

  @Command
  fun stopCorrections(invoke: Invoke) {
    val args = invoke.parseArgs(DisconnectArgs::class.java)
    connections[args.id]?.stopCorrections()
    invoke.resolve()
  }

  @Command
  fun disconnect(invoke: Invoke) {
    val args = invoke.parseArgs(DisconnectArgs::class.java)
    connections.remove(args.id)?.close()
    invoke.resolve()
  }

  @SuppressLint("MissingPermission")
  override fun onDestroy(activity: AppCompatActivity) {
    super.onDestroy(activity)
    destroyed = true
    activeScanStop?.invoke()
    activeScanStop = null
    // shutdownNow drops queued watchdog tasks, so close in-flight sockets and
    // GATT handles here; their connect() then throws and publishes nothing.
    for (socket in pendingSockets) {
      try {
        socket.close()
      } catch (_: IOException) {
      }
    }
    pendingSockets.clear()
    for (gatt in pendingGatts) {
      try {
        gatt.disconnect()
        gatt.close()
      } catch (_: Exception) {
      }
    }
    pendingGatts.clear()
    scheduler.shutdownNow()
    for (connection in connections.values) connection.close()
    connections.clear()
  }
}
