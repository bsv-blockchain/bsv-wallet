package com.margelo.nitro.yubikeypiv

import com.yubico.yubikit.core.Transport
import com.yubico.yubikit.core.YubiKeyConnection
import com.yubico.yubikit.core.YubiKeyDevice
import com.yubico.yubikit.core.otp.OtpConnection
import com.yubico.yubikit.core.smartcard.SmartCardConnection
import com.yubico.yubikit.core.util.Callback
import com.yubico.yubikit.core.util.Result
import com.yubico.yubikit.yubiotp.Slot
import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Which connection an OTP operation opens, and that the serial is checked on
 * it before any OTP command. A YubiKey over USB refuses HMAC challenge-response
 * through CCID (SW 0x6985, seen on firmware 5.8.0) and answers it on the OTP
 * HID interface; NFC has only CCID.
 */
class OtpTransportTest {
  private val serial = 12345678
  private val challenge = ByteArray(32) { (it * 7).toByte() }

  /**
   * The key's CCID interface: PIV (version and serial) and the OTP applet.
   * Every HMAC challenge draws `hmacStatus` when it is set, else the HMAC of
   * the slot's key.
   */
  private class FakeCcidKey(
    private val serial: Int,
    private val hmacStatus: Int? = null,
    val keys: Array<ByteArray?> = arrayOfNulls(3),
  ) : SmartCardConnection {
    val otpCommands = mutableListOf<Int>()

    override fun sendAndReceive(apdu: ByteArray): ByteArray {
      val ok = byteArrayOf(0x90.toByte(), 0x00)
      val lc = if (apdu.size > 4) apdu[4].toInt() and 0xff else 0
      val data = apdu.copyOfRange(5, 5 + lc)
      return when (apdu[1].toInt() and 0xff) {
        0xa4 -> when {
          data.contentEquals(MANAGEMENT_AID) -> "Firmware version 5.8.0".toByteArray() + ok
          else -> byteArrayOf(5, 8, 0, 1, 0, 0) + ok
        }
        0xfd -> byteArrayOf(5, 2, 4) + ok // PIV version: below 5.3, so no metadata read
        0xf8 -> byteArrayOf((serial shr 24).toByte(), (serial shr 16).toByte(), (serial shr 8).toByte(), serial.toByte()) + ok
        0x01 -> {
          val p1 = apdu[2].toInt() and 0xff
          otpCommands.add(p1)
          when (p1) {
            0x30, 0x38 -> {
              hmacStatus?.let { return byteArrayOf((it shr 8).toByte(), it.toByte()) }
              val key = keys[if (p1 == 0x30) 1 else 2] ?: return ok
              OtpSlots.hmacSha1(key, data.copyOfRange(0, 32)) + ok
            }
            else -> byteArrayOf(0x6d, 0x00)
          }
        }
        else -> byteArrayOf(0x6d, 0x00)
      }
    }

    override fun getTransport() = Transport.USB
    override fun isExtendedLengthApduSupported() = false
    override fun getAtr() = ByteArray(0)
    override fun close() {}
  }

  /** A device that offers the given interfaces and records what is opened. */
  private class FakeDevice(
    private val transport: Transport,
    private val hid: OtpConnection? = null,
    private val ccid: SmartCardConnection? = null,
    private val connectFails: Boolean = false,
  ) : YubiKeyDevice {
    val requested = mutableListOf<Class<*>>()

    override fun getTransport() = transport
    override fun supportsConnection(connectionType: Class<out YubiKeyConnection>) = when (connectionType) {
      OtpConnection::class.java -> hid != null
      SmartCardConnection::class.java -> ccid != null
      else -> false
    }

    @Suppress("UNCHECKED_CAST")
    override fun <T : YubiKeyConnection> requestConnection(connectionType: Class<T>, callback: Callback<Result<T, IOException>>) {
      requested.add(connectionType)
      if (connectFails) return callback.invoke(Result.failure(IOException("device gone")))
      val connection = when (connectionType) {
        OtpConnection::class.java -> hid
        SmartCardConnection::class.java -> ccid
        else -> null
      } ?: throw IllegalStateException("${connectionType.simpleName} not offered")
      callback.invoke(Result.success(connection as T))
    }

    override fun <T : YubiKeyConnection> openConnection(connectionType: Class<T>): T = throw UnsupportedOperationException()
  }

  private class Outcome(val json: String?, val error: Throwable?, val connectionLost: Boolean)

  private fun run(device: YubiKeyDevice, expectedSerial: String = serial.toString(), block: (com.yubico.yubikit.yubiotp.YubiOtpSession) -> String): Outcome {
    var outcome: Outcome? = null
    var calls = 0
    OtpTransport.run(device, expectedSerial, { Error("PIV:${it.message}") }, block) { json, error, lost ->
      calls++
      outcome = Outcome(json, error, lost)
    }
    assertEquals("done called once", 1, calls)
    return outcome!!
  }

  private fun challengeBoth(otp: com.yubico.yubikit.yubiotp.YubiOtpSession): String {
    val r1 = otp.calculateHmacSha1(Slot.ONE, challenge, null)
    val r2 = otp.calculateHmacSha1(Slot.TWO, challenge, null)
    return (r1 + r2).joinToString("") { "%02x".format(it) }
  }

  private fun hidKeyWithSecrets() = FakeHidKey(serial = serial).also {
    it.keys[1] = ByteArray(20) { i -> (i + 1).toByte() }
    it.keys[2] = ByteArray(20) { i -> (i + 101).toByte() }
  }

  private fun expectedResponse(keys: Array<ByteArray?>) =
    (OtpSlots.hmacSha1(keys[1]!!, challenge) + OtpSlots.hmacSha1(keys[2]!!, challenge)).joinToString("") { "%02x".format(it) }

  /** The phone bug: CCID refuses the challenge over USB; the HID interface answers it. */
  @Test
  fun `over USB the challenge runs on the OTP HID connection, after the serial check there`() {
    val hid = hidKeyWithSecrets()
    val ccid = FakeCcidKey(serial, hmacStatus = 0x6985)
    val device = FakeDevice(Transport.USB, hid = hid, ccid = ccid)

    val outcome = run(device, block = ::challengeBoth)

    assertNull(outcome.error?.message, outcome.error)
    assertEquals(expectedResponse(hid.keys), outcome.json)
    assertEquals(listOf<Class<*>>(OtpConnection::class.java), device.requested)
    assertEquals("no OTP command over CCID", emptyList<Int>(), ccid.otpCommands)
    // 0x13: the management device info (the serial), before either challenge.
    assertEquals(listOf(0x13, 0x30, 0x38), hid.commands)
  }

  @Test
  fun `over USB a serial mismatch on the HID connection stops before any OTP command`() {
    val hid = hidKeyWithSecrets()
    val device = FakeDevice(Transport.USB, hid = hid, ccid = FakeCcidKey(serial))
    val outcome = run(device, expectedSerial = "87654321", block = ::challengeBoth)
    assertEquals("VAULT_ERR:serial-mismatch:presented key $serial, expected 87654321", outcome.error?.message)
    assertEquals(listOf(0x13), hid.commands)
  }

  /** Before firmware 4.1 there is no management device info: the OTP serial command stands in. */
  @Test
  fun `over USB without management device info the serial comes from the OTP application`() {
    val hid = FakeHidKey(version = byteArrayOf(4, 0, 0), serial = serial).also {
      it.keys[1] = ByteArray(20) { i -> (i + 1).toByte() }
      it.keys[2] = ByteArray(20) { i -> (i + 101).toByte() }
    }
    val device = FakeDevice(Transport.USB, hid = hid)
    val outcome = run(device, block = ::challengeBoth)
    assertNull(outcome.error?.message, outcome.error)
    assertEquals(expectedResponse(hid.keys), outcome.json)
    assertEquals(listOf(0x10, 0x30, 0x38), hid.commands)
  }

  @Test
  fun `over NFC the operation keeps the CCID connection`() {
    val keys = arrayOfNulls<ByteArray>(3).also {
      it[1] = ByteArray(20) { i -> (i + 1).toByte() }
      it[2] = ByteArray(20) { i -> (i + 101).toByte() }
    }
    val ccid = FakeCcidKey(serial, keys = keys)
    val device = FakeDevice(Transport.NFC, ccid = ccid)
    val outcome = run(device, block = ::challengeBoth)
    assertNull(outcome.error?.message, outcome.error)
    assertEquals(expectedResponse(keys), outcome.json)
    assertEquals(listOf<Class<*>>(SmartCardConnection::class.java), device.requested)
    assertEquals(listOf(0x30, 0x38), ccid.otpCommands)
  }

  @Test
  fun `over NFC the serial is read through PIV with the PIV error mapping`() {
    val device = FakeDevice(Transport.NFC, ccid = FakeCcidKey(serial))
    val outcome = run(device, expectedSerial = "87654321", block = ::challengeBoth)
    assertEquals("PIV:serial-mismatch:presented key $serial, expected 87654321", outcome.error?.message)
  }

  /** A USB key with the OTP HID interface turned off still has CCID. */
  @Test
  fun `over USB without the OTP HID interface the operation uses CCID`() {
    val ccid = FakeCcidKey(serial, hmacStatus = 0x6985)
    val device = FakeDevice(Transport.USB, ccid = ccid)
    val outcome = run(device, block = ::challengeBoth)
    assertEquals(listOf<Class<*>>(SmartCardConnection::class.java), device.requested)
    assertEquals("VAULT_ERR:wrong-key:OTP apdu 0x6985", outcome.error?.message)
  }

  @Test
  fun `a device with neither connection fails with the generic error and opens nothing`() {
    val device = FakeDevice(Transport.USB)
    val outcome = run(device, block = ::challengeBoth)
    assertTrue(outcome.error?.message, outcome.error!!.message!!.startsWith("VAULT_ERR:wrong-key:"))
    assertEquals(emptyList<Class<*>>(), device.requested)
    assertEquals(false, outcome.connectionLost)
  }

  /** A challenge the key does not answer over HID: the same code as a refused one over CCID. */
  @Test
  fun `a challenge the key rejects over HID is wrong-key`() {
    val hid = FakeHidKey(serial = serial) // both slots empty
    val outcome = run(FakeDevice(Transport.USB, hid = hid), block = ::challengeBoth)
    assertEquals("VAULT_ERR:wrong-key:OTP command rejected", outcome.error?.message)
    assertEquals(false, outcome.connectionLost)
  }

  @Test
  fun `a failed USB connection is reported as lost`() {
    val device = FakeDevice(Transport.USB, hid = FakeHidKey(serial = serial), connectFails = true)
    val outcome = run(device, block = ::challengeBoth)
    assertEquals("VAULT_ERR:key-removed-mid-op:device gone", outcome.error?.message)
    assertTrue(outcome.connectionLost)
  }

  private companion object {
    val MANAGEMENT_AID = byteArrayOf(0xa0.toByte(), 0x00, 0x00, 0x05, 0x27, 0x47, 0x11, 0x17)
  }
}
