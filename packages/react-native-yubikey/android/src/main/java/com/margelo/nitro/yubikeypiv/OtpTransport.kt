package com.margelo.nitro.yubikeypiv

import com.yubico.yubikit.core.Transport
import com.yubico.yubikit.core.YubiKeyConnection
import com.yubico.yubikit.core.YubiKeyDevice
import com.yubico.yubikit.core.application.ApplicationNotAvailableException
import com.yubico.yubikit.core.otp.OtpConnection
import com.yubico.yubikit.core.smartcard.SmartCardConnection
import com.yubico.yubikit.management.ManagementSession
import com.yubico.yubikit.piv.PivSession
import com.yubico.yubikit.yubiotp.YubiOtpSession
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean

/**
 * How one OTP operation reaches the key. No Android imports, so the JVM unit
 * tests drive it with a simulated `YubiKeyDevice`.
 *
 * Over USB a YubiKey refuses HMAC challenge-response through CCID (SW 0x6985,
 * seen on firmware 5.8.0) and answers it on its OTP HID interface, which is
 * what Yubico's own tools use over USB. So a USB key that offers
 * `OtpConnection` is reached over HID. NFC has only CCID (SmartCardConnection),
 * and so does a USB key whose OTP HID interface is turned off.
 */
internal object OtpTransport {
  /** The connection an OTP operation opens on `device`, or null if it offers none. */
  fun connectionFor(device: YubiKeyDevice): Class<out YubiKeyConnection>? = when {
    device.transport == Transport.USB && device.supportsConnection(OtpConnection::class.java) ->
      OtpConnection::class.java
    device.supportsConnection(SmartCardConnection::class.java) -> SmartCardConnection::class.java
    else -> null
  }

  /**
   * Open the connection `connectionFor` names, check the key's serial against
   * `expectedSerial` on that connection, then run `block` on a YubiOtpSession
   * over the same connection. No OTP command reaches the key before the
   * serial matches. Neither session is closed: closing one closes the
   * connection, which yubikit owns (it keeps the USB OTP connection open).
   *
   * `done` is called exactly once: with the block's result, or with the
   * VAULT_ERR error and whether the connection was lost (an IOException).
   * That holds even if `requestConnection` throws instead of calling back.
   *
   * Errors map as on iOS: over CCID the serial read is a PIV read and keeps
   * `pivErrors` (the PIV `mapError`, iOS `withExpectedSerial`); everything
   * else, and the whole HID path (no PIV there), goes through
   * `OtpSlots.mapOtpError`. A serial mismatch is serial-mismatch either way.
   */
  fun run(
    device: YubiKeyDevice,
    expectedSerial: String,
    pivErrors: (Throwable) -> Throwable,
    block: (YubiOtpSession) -> String,
    done: (json: String?, error: Throwable?, connectionLost: Boolean) -> Unit,
  ) {
    val type = connectionFor(device)
    if (type == null) {
      done(null, Error("VAULT_ERR:wrong-key:this YubiKey offers no OTP connection over ${device.transport}"), false)
      return
    }
    // Whichever of the callback and a synchronous throw comes first owns
    // `done`; the other does nothing. A late throw must not run the caller's
    // cleanup (zeroing the keys) under a write that is running.
    val claimed = AtomicBoolean(false)
    try {
      device.requestConnection(type) { result ->
        if (!claimed.compareAndSet(false, true)) return@requestConnection
        var mapper: (Throwable) -> Throwable = OtpSlots::mapOtpError
        val json = try {
          val session = when (val connection = result.value) { // throws IOException if the connect failed
            is OtpConnection -> hidSession(connection, expectedSerial)
            is SmartCardConnection -> {
              val piv = PivSession(connection)
              mapper = pivErrors
              requireSerial(piv.serialNumber, expectedSerial)
              mapper = OtpSlots::mapOtpError
              YubiOtpSession(connection)
            }
            else -> throw IllegalStateException("unexpected connection ${connection.javaClass.simpleName}")
          }
          block(session)
        } catch (t: Throwable) {
          done(null, mapper(t), t is IOException)
          return@requestConnection
        }
        done(json, null, false)
      }
    } catch (t: Throwable) {
      // e.g. RejectedExecutionException: the callback never runs.
      if (claimed.compareAndSet(false, true)) done(null, OtpSlots.mapOtpError(t), false)
    }
  }

  /**
   * The serial over HID comes from the management application's device info,
   * which every YubiKey from firmware 4.1 reports. Only when management is
   * unavailable (no management application before firmware 3, no device info
   * before 4.1) does it come from the OTP application's serial command, which
   * answers only if a slot has the serial-API-visible flag; if it does not,
   * the operation fails before any slot command. A key that reports no serial
   * is a mismatch.
   */
  private fun hidSession(connection: OtpConnection, expectedSerial: String): YubiOtpSession {
    val serial = try {
      ManagementSession(connection).deviceInfo.serialNumber
    } catch (_: ApplicationNotAvailableException) {
      return otpSerialSession(connection, expectedSerial)
    } catch (_: UnsupportedOperationException) {
      return otpSerialSession(connection, expectedSerial)
    }
    requireSerial(serial, expectedSerial)
    return YubiOtpSession(connection)
  }

  private fun otpSerialSession(connection: OtpConnection, expectedSerial: String): YubiOtpSession {
    val otp = YubiOtpSession(connection)
    requireSerial(otp.serialNumber, expectedSerial)
    return otp
  }

  private fun requireSerial(actual: Int?, expectedSerial: String) {
    if (actual?.toString() != expectedSerial) {
      throw VaultException("serial-mismatch", "presented key $actual, expected $expectedSerial")
    }
  }
}
