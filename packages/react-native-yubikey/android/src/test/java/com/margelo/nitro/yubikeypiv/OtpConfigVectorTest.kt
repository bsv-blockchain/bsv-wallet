package com.margelo.nitro.yubikeypiv

import com.yubico.yubikit.core.Transport
import com.yubico.yubikit.core.smartcard.SmartCardConnection
import com.yubico.yubikit.yubiotp.HmacSha1SlotConfiguration
import com.yubico.yubikit.yubiotp.Slot
import com.yubico.yubikit.yubiotp.YubiOtpSession
import java.io.File
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class OtpConfigVectorTest {
  private fun hex(s: String) = ByteArray(s.length / 2) { s.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
  private fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }

  private fun vectors(): List<JSONObject> {
    val cases = JSONArray(File("../tests/vectors/otp-hmac-config.json").readText())
    return (0 until cases.length()).map { cases.getJSONObject(it) }
  }

  @Test
  fun otpHmacConfigMatchesVectors() {
    val failures = StringBuilder()
    for (c in vectors().filter { it.has("key") }) {
      val frame = HmacSha1SlotConfiguration(hex(c.getString("key"))).lt64(true).getConfig(null)
      assertEquals(52, frame.size)
      if (hex(frame) != c.optString("config")) {
        failures.append("${c.getString("name")}: ${hex(frame)}\n")
      }
    }
    assertEquals("", failures.toString())
  }

  /**
   * A USB smart-card connection that answers the OTP SELECT with a firmware
   * 5.4.3 status and records P1 and data of each challenge-response APDU.
   */
  private class RecordingConnection : SmartCardConnection {
    val challenges = mutableListOf<Pair<Int, ByteArray>>()

    override fun sendAndReceive(apdu: ByteArray): ByteArray {
      val ok = byteArrayOf(0x90.toByte(), 0x00)
      return when (apdu[1].toInt() and 0xff) {
        0xa4 -> byteArrayOf(5, 4, 3, 1, 0x03, 0x00) + ok // SELECT: version, seq, touch level
        0x01 -> {
          val lc = apdu[4].toInt() and 0xff
          challenges.add((apdu[2].toInt() and 0xff) to apdu.copyOfRange(5, 5 + lc))
          ByteArray(20) + ok
        }
        else -> byteArrayOf(0x6d, 0x00)
      }
    }

    override fun getTransport() = Transport.USB
    override fun isExtendedLengthApduSupported() = false
    override fun getAtr() = ByteArray(0)
    override fun close() {}
  }

  /** yubikit's own `calculateHmacSha1` padding, read off the APDUs it sends. */
  @Test
  fun otpChallengePaddingMatchesVectors() {
    val failures = StringBuilder()
    for (c in vectors().filter { it.has("challenge") }) {
      val connection = RecordingConnection()
      val session = YubiOtpSession(connection)
      val challenge = hex(c.getString("challenge"))
      session.calculateHmacSha1(Slot.ONE, challenge, null)
      session.calculateHmacSha1(Slot.TWO, challenge, null)
      assertEquals(listOf(0x30, 0x38), connection.challenges.map { it.first })
      for ((_, data) in connection.challenges) {
        if (hex(data) != c.getString("padded")) {
          failures.append("${c.getString("name")}: ${hex(data)}\n")
        }
      }
    }
    assertEquals("", failures.toString())
  }
}
