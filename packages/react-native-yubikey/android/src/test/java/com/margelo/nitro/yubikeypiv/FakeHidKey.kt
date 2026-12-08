package com.margelo.nitro.yubikeypiv

import com.yubico.yubikit.core.otp.ChecksumUtils
import com.yubico.yubikit.core.otp.OtpConnection

/**
 * A YubiKey's OTP HID interface (8-byte feature reports), as yubikit's
 * OtpProtocol drives it over USB. A command the key does not answer, or a
 * slot write it does not take, leaves the programming sequence where it was;
 * yubikit reads that as CommandRejectedException, as with a real key.
 *
 * Answers: slot writes (0x01, 0x03), HMAC challenges (0x30, 0x38), the
 * management device info (0x13, a serial only) and the OTP serial (0x10).
 */
internal class FakeHidKey(
  private val version: ByteArray = byteArrayOf(5, 8, 0),
  val serial: Int = 12345678,
  configured: Set<Int> = emptySet(),
  /** Slots whose write the key drops (access code, or a slot it will not change). */
  private val refuseWrite: Set<Int> = emptySet(),
) : OtpConnection {
  val keys = arrayOfNulls<ByteArray>(3)
  /** The command byte of every frame the key received, in order. */
  val commands = mutableListOf<Int>()
  val writes = mutableListOf<Int>()
  private var sequence = 1
  private var flags = 0
  private val frame = ByteArray(70)
  private var pending: ByteArray? = null
  private var chunk = 0

  init {
    for (slot in configured) {
      keys[slot] = ByteArray(20) { 0x55 }
      flags = flags or slot
    }
  }

  override fun receive(report: ByteArray) {
    report.fill(0)
    val response = pending
    if (response != null) {
      if (chunk < response.size / 7) {
        response.copyInto(report, 0, chunk * 7, chunk * 7 + 7)
        report[7] = (0x40 or chunk).toByte()
        chunk++
      } else {
        report[7] = 0x40 // sequence back at 0: transmission complete
      }
      return
    }
    version.copyInto(report, 1)
    report[4] = sequence.toByte()
    report[5] = flags.toByte()
  }

  override fun send(report: ByteArray) {
    val status = report[7].toInt() and 0xff
    if (status == 0x8f) { // reset after a response
      pending = null
      chunk = 0
      return
    }
    val seq = status and 0x1f
    if (seq == 0) frame.fill(0)
    report.copyInto(frame, seq * 7, 0, 7)
    if (seq == 9) handle(frame[64].toInt() and 0xff, frame.copyOfRange(0, 64))
  }

  private fun handle(command: Int, payload: ByteArray) {
    commands.add(command)
    when (command) {
      0x01, 0x03 -> {
        val slot = if (command == 0x01) 1 else 2
        writes.add(slot)
        if (slot in refuseWrite) return
        // Frame: uid(16..20) holds key bytes 16-19, key(22..38) bytes 0-15.
        keys[slot] = payload.copyOfRange(22, 38) + payload.copyOfRange(16, 20)
        flags = flags or slot
        sequence++
      }
      0x30, 0x38 -> {
        val key = keys[if (command == 0x30) 1 else 2] ?: return
        respond(OtpSlots.hmacSha1(key, payload.copyOfRange(0, 32)))
      }
      0x13 -> respond(byteArrayOf(6, 0x02, 4) + serialBytes())
      0x10 -> respond(serialBytes())
    }
  }

  private fun serialBytes() = byteArrayOf((serial shr 24).toByte(), (serial shr 16).toByte(), (serial shr 8).toByte(), serial.toByte())

  /** The answer, its CRC (complemented, little-endian) and padding to whole reports. */
  private fun respond(data: ByteArray) {
    val crc = ChecksumUtils.calculateCrc(data, data.size).toInt().inv() and 0xffff
    val framed = data + byteArrayOf(crc.toByte(), (crc shr 8).toByte())
    pending = framed.copyOf((framed.size + 6) / 7 * 7)
    chunk = 0
  }

  override fun close() {}
}
