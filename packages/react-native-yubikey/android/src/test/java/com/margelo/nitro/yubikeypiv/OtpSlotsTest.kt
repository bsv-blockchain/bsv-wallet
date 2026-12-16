package com.margelo.nitro.yubikeypiv

import com.yubico.yubikit.core.Transport
import com.yubico.yubikit.core.application.BadResponseException
import com.yubico.yubikit.core.otp.CommandRejectedException
import com.yubico.yubikit.core.smartcard.ApduException
import com.yubico.yubikit.core.smartcard.SmartCardConnection
import com.yubico.yubikit.yubiotp.Slot
import com.yubico.yubikit.yubiotp.YubiOtpSession
import java.io.File
import java.io.IOException
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The OTP slot rules against a simulated YubiKey that speaks the OTP applet
 * over CCID, driven through yubikit's own YubiOtpSession. The rule table is
 * tests/vectors/otp-slot-rules.json, which the iOS smoke test also reads.
 */
class OtpSlotsTest {
  private val rules = JSONObject(File("../tests/vectors/otp-slot-rules.json").readText())

  private enum class Refusal { NONE, STATUS_6985, SILENT }

  /**
   * One YubiKey. A slot write that is not refused stores the key, sets the
   * slot's configured flag and moves the programming sequence on, as a real
   * key does. SILENT answers 9000 and changes nothing, as an access-code
   * protected slot can over CCID. A challenge to an empty slot draws an empty
   * answer.
   */
  private class FakeKey(
    private val transport: Transport = Transport.USB,
    private val version: ByteArray = byteArrayOf(5, 4, 3),
    configured: Set<Int> = emptySet(),
    private val refusal: Map<Int, Refusal> = emptyMap(),
    private val ioOnChallenge: Boolean = false,
    /** Slots whose challenge draws this status word instead of an HMAC. */
    private val challengeStatus: Map<Int, Int> = emptyMap(),
  ) : SmartCardConnection {
    val keys = arrayOfNulls<ByteArray>(3)
    val writes = mutableListOf<Int>()
    private var sequence = 1
    private var flags = 0

    init {
      for (slot in configured) {
        keys[slot] = ByteArray(20) { 0x55 }
        flags = flags or slot
      }
    }

    private fun status() = version + byteArrayOf(sequence.toByte(), flags.toByte(), 0)

    override fun sendAndReceive(apdu: ByteArray): ByteArray {
      val ok = byteArrayOf(0x90.toByte(), 0x00)
      val lc = if (apdu.size > 4) apdu[4].toInt() and 0xff else 0
      val data = apdu.copyOfRange(5, 5 + lc)
      return when (apdu[1].toInt() and 0xff) {
        0xa4 -> when {
          data.contentEquals(MANAGEMENT_AID) ->
            "Firmware version ${version.joinToString(".") { it.toString() }}".toByteArray() + ok
          else -> status() + ok
        }
        0x01 -> when (val p1 = apdu[2].toInt() and 0xff) {
          0x01, 0x03 -> {
            val slot = if (p1 == 0x01) 1 else 2
            writes.add(slot)
            when (refusal[slot] ?: Refusal.NONE) {
              Refusal.STATUS_6985 -> byteArrayOf(0x69, 0x85.toByte())
              Refusal.SILENT -> status() + ok
              Refusal.NONE -> {
                // Frame: uid(16..20) holds key bytes 16-19, key(22..38) bytes 0-15.
                keys[slot] = data.copyOfRange(22, 38) + data.copyOfRange(16, 20)
                flags = flags or slot
                sequence++
                status() + ok
              }
            }
          }
          0x30, 0x38 -> {
            if (ioOnChallenge) throw IOException("tag lost")
            challengeStatus[if (p1 == 0x30) 1 else 2]?.let { return byteArrayOf((it shr 8).toByte(), it.toByte()) }
            val key = keys[if (p1 == 0x30) 1 else 2] ?: return ok
            OtpSlots.hmacSha1(key, data.copyOfRange(0, 32)) + ok
          }
          else -> byteArrayOf(0x6d, 0x00)
        }
        else -> byteArrayOf(0x6d, 0x00)
      }
    }

    override fun getTransport() = transport
    override fun isExtendedLengthApduSupported() = false
    override fun getAtr() = ByteArray(0)
    override fun close() {}
  }

  private fun newKeys() = listOf(
    Slot.ONE to ByteArray(20) { (it + 1).toByte() },
    Slot.TWO to ByteArray(20) { (it + 101).toByte() },
  )

  private fun code(t: Throwable) = (t as VaultException).code

  @Test
  fun `write outcome rule matches the shared table`() {
    val rows = rules.getJSONArray("writeOutcome")
    for (i in 0 until rows.length()) {
      val c = rows.getJSONObject(i)
      val got = OtpSlots.writeOutcomeCode(
        c.getBoolean("configuredBefore"), c.getBoolean("refusedWithStatus"), c.getBoolean("holdsNewKey")
      ) ?: "ok"
      assertEquals(c.getString("name"), c.getString("code"), got)
    }
  }

  /** Each table row as a slot 1 situation on a key: the code, and slot 2 untouched on failure. */
  @Test
  fun `write and verify gives the table's code and stops before slot 2`() {
    val rows = rules.getJSONArray("writeOutcome")
    for (i in 0 until rows.length()) {
      val c = rows.getJSONObject(i)
      val name = c.getString("name")
      val refusal = when {
        c.getBoolean("refusedWithStatus") -> Refusal.STATUS_6985
        !c.getBoolean("holdsNewKey") -> Refusal.SILENT
        else -> Refusal.NONE
      }
      val key = FakeKey(
        configured = if (c.getBoolean("configuredBefore")) setOf(1) else emptySet(),
        refusal = mapOf(1 to refusal),
      )
      val keys = newKeys()
      val failure = runCatching { OtpSlots.writeAndVerify(YubiOtpSession(key), keys) }.exceptionOrNull()
      if (c.getString("code") == "ok") {
        assertNull(name, failure)
        assertEquals(name, listOf(1, 2), key.writes)
        assertArrayEquals(name, keys[0].second, key.keys[1])
        assertArrayEquals(name, keys[1].second, key.keys[2])
      } else {
        assertEquals(name, c.getString("code"), code(failure!!))
        assertEquals("$name: slot 2 written", listOf(1), key.writes)
        assertNull("$name: slot 2 changed", key.keys[2])
      }
    }
  }

  @Test
  fun `a slot 2 that does not take the key is reported after slot 1 is written`() {
    val key = FakeKey(configured = setOf(2), refusal = mapOf(2 to Refusal.SILENT))
    val failure = assertThrows(VaultException::class.java) {
      OtpSlots.writeAndVerify(YubiOtpSession(key), newKeys())
    }
    assertEquals("otp-slot-protected", failure.code)
    assertTrue(failure.detail, failure.detail.startsWith("OTP slot 2 "))
    assertEquals(listOf(1, 2), key.writes)
  }

  /**
   * A configured slot that is not HMAC challenge-response (e.g. Yubico OTP)
   * and silently keeps its configuration: its challenge draws a status word.
   * iOS sees the unchanged sequence; both report otp-slot-protected.
   */
  @Test
  fun `a configured slot answering the challenge with a status word is otp-slot-protected`() {
    val key = FakeKey(configured = setOf(1), refusal = mapOf(1 to Refusal.SILENT), challengeStatus = mapOf(1 to 0x6a80))
    val failure = assertThrows(VaultException::class.java) {
      OtpSlots.writeAndVerify(YubiOtpSession(key), newKeys())
    }
    assertEquals("otp-slot-protected", failure.code)
    assertTrue(failure.detail, failure.detail.endsWith("challenge drew apdu 0x6a80"))
    assertEquals(listOf(1), key.writes)
    assertNull(key.keys[2])
  }

  @Test
  fun `a lost connection during verify is not a slot verdict`() {
    val key = FakeKey(ioOnChallenge = true)
    assertThrows(IOException::class.java) { OtpSlots.writeAndVerify(YubiOtpSession(key), newKeys()) }
    assertEquals(listOf(1), key.writes)
  }

  /**
   * yubikit's placeholder state over NFC, decided from the MANAGEMENT version,
   * agrees with the table iOS checks `isPlaceholderFirmware` against: both
   * slots configured, no touch, whatever the OTP status says.
   */
  @Test
  fun `placeholder firmware matches the shared table`() {
    val rows = rules.getJSONArray("placeholder")
    for (i in 0 until rows.length()) {
      val c = rows.getJSONObject(i)
      val version = c.getString("version").split(".").map { it.toInt().toByte() }.toByteArray()
      val transport = if (c.getBoolean("nfc")) Transport.NFC else Transport.USB
      val state = YubiOtpSession(FakeKey(transport = transport, version = version)).configurationState
      val placeholder = c.getBoolean("placeholder")
      val label = "${c.getString("version")} ${transport}"
      assertEquals(label, placeholder, state.isConfigured(Slot.ONE))
      assertEquals(label, placeholder, state.isConfigured(Slot.TWO))
      assertEquals(label, false, state.isTouchTriggered(Slot.ONE))
      assertEquals(label, false, state.isTouchTriggered(Slot.TWO))
    }
  }

  @Test
  fun `on placeholder firmware a dropped write is otp-slot-protected, as on iOS`() {
    val key = FakeKey(transport = Transport.NFC, version = byteArrayOf(5, 2, 4), refusal = mapOf(1 to Refusal.SILENT))
    val failure = assertThrows(VaultException::class.java) {
      OtpSlots.writeAndVerify(YubiOtpSession(key), newKeys())
    }
    assertEquals("otp-slot-protected", failure.code)
    assertEquals(listOf(1), key.writes)
  }

  /**
   * The table over USB HID. HID has no status words: a write the key does not
   * take leaves the programming sequence unchanged and yubikit throws
   * CommandRejectedException, which is the table's not-refused, not-held row,
   * as iOS reads an unchanged sequence.
   */
  @Test
  fun `over HID write and verify gives the table's code and stops before slot 2`() {
    val rows = rules.getJSONArray("writeOutcome")
    var checked = 0
    for (i in 0 until rows.length()) {
      val c = rows.getJSONObject(i)
      if (c.getBoolean("refusedWithStatus")) continue // no status words over HID
      val name = c.getString("name")
      val key = FakeHidKey(
        configured = if (c.getBoolean("configuredBefore")) setOf(1) else emptySet(),
        refuseWrite = if (c.getBoolean("holdsNewKey")) emptySet() else setOf(1),
      )
      val keys = newKeys()
      val failure = runCatching { OtpSlots.writeAndVerify(YubiOtpSession(key), keys) }.exceptionOrNull()
      if (c.getString("code") == "ok") {
        assertNull(name, failure)
        assertEquals(name, listOf(1, 2), key.writes)
        assertArrayEquals(name, keys[0].second, key.keys[1])
        assertArrayEquals(name, keys[1].second, key.keys[2])
      } else {
        assertEquals(name, c.getString("code"), code(failure!!))
        assertEquals(name, "OTP slot 1 does not hold the new key: write rejected", (failure as VaultException).detail)
        assertEquals("$name: slot 2 written", listOf(1), key.writes)
        assertNull("$name: slot 2 changed", key.keys[2])
      }
      checked++
    }
    assertEquals(4, checked)
  }

  @Test
  fun `mapOtpError mirrors the iOS mapping`() {
    fun msg(t: Throwable) = OtpSlots.mapOtpError(t).message
    // Not touch-timeout: OTP slots here never need a touch.
    assertEquals("VAULT_ERR:wrong-key:OTP apdu 0x6985", msg(ApduException(ByteArray(0), 0x6985.toShort())))
    assertEquals("VAULT_ERR:wrong-key:OTP apdu 0x6982", msg(ApduException(ByteArray(0), 0x6982.toShort())))
    assertEquals("VAULT_ERR:key-removed-mid-op:tag lost", msg(IOException("tag lost")))
    // USB HID: the key did not answer; wrong-key, as 0x6985 is over CCID.
    assertEquals("VAULT_ERR:wrong-key:OTP command rejected", msg(CommandRejectedException("No data")))
    assertEquals("VAULT_ERR:wrong-key:Unexpected response length", msg(BadResponseException("Unexpected response length")))
    assertEquals("VAULT_ERR:serial-mismatch:presented key 1, expected 2", msg(VaultException("serial-mismatch", "presented key 1, expected 2")))
    val ours = Error("VAULT_ERR:otp-verify-failed:x")
    assertSame(ours, OtpSlots.mapOtpError(ours))
  }

  private companion object {
    val MANAGEMENT_AID = byteArrayOf(0xa0.toByte(), 0x00, 0x00, 0x05, 0x27, 0x47, 0x11, 0x17)
  }
}
