package com.margelo.nitro.yubikeypiv

import com.yubico.yubikit.core.application.CommandException
import com.yubico.yubikit.core.otp.CommandRejectedException
import com.yubico.yubikit.core.smartcard.ApduException
import com.yubico.yubikit.yubiotp.HmacSha1SlotConfiguration
import com.yubico.yubikit.yubiotp.Slot
import com.yubico.yubikit.yubiotp.YubiOtpSession
import java.io.IOException
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/** Small carrier so a code path can name its own VAULT_ERR code + detail. */
internal class VaultException(val code: String, val detail: String) : Exception("$code:$detail")

/**
 * The OTP slot rules and error mapping, the same as iOS (`OtpSlotRules` in
 * OtpHmacSlotConfig.swift, `writeAndVerifyOtpSlot` and `mapOtpError` in
 * HybridYubiKeyPiv.swift): the same situation gives the same code and leaves
 * the same state on the key on both platforms. tests/vectors/otp-slot-rules.json
 * pins the write rule for both. No Android imports, so the JVM unit tests run it.
 */
internal object OtpSlots {
  /** Status words a write to an access-code-protected slot can draw. */
  val protectedStatusWords = setOf(0x6982, 0x6985, 0x6986)

  /**
   * The result of writing one slot, then verifying it with a fresh challenge,
   * before the next slot is touched. Null means the slot holds the new key.
   *
   * A write the card answered without error can still be dropped: yubikit
   * 3.1.0's smart-card `writeToSlot` does not compare the programming
   * sequence, and firmware 5.0.0 to 5.2.4 over NFC reports none. Over USB HID
   * yubikit does compare it, and a write whose sequence did not move on
   * throws CommandRejectedException: the same case as iOS's unchanged
   * sequence, so not refusedWithStatus (HID has no status words). A slot that
   * was configured before and does not hold the new key after an accepted
   * write was not written: otp-slot-protected. An empty slot cannot carry an
   * access code, so there it is otp-verify-failed.
   */
  fun writeOutcomeCode(configuredBefore: Boolean, refusedWithStatus: Boolean, holdsNewKey: Boolean): String? = when {
    refusedWithStatus -> "otp-slot-protected"
    holdsNewKey -> null
    configuredBefore -> "otp-slot-protected"
    else -> "otp-verify-failed"
  }

  /**
   * OTP errors to VAULT_ERR codes, as iOS `mapOtpError`. Kept apart from the
   * PIV `mapError`, whose rules read 0x6982/0x6985 as a missed touch: OTP
   * slots here never need a touch. Unknown status words keep their hex.
   * Over USB HID there are no status words: a command the key does not
   * answer throws CommandRejectedException, which is wrong-key, as a refused
   * APDU is over CCID.
   */
  fun mapOtpError(t: Throwable): Throwable = when {
    t is VaultException -> Error("VAULT_ERR:${t.code}:${t.detail}")
    t is Error && t.message?.startsWith("VAULT_ERR:") == true -> t
    t is ApduException -> Error("VAULT_ERR:wrong-key:OTP apdu 0x${Integer.toHexString(t.sw.toInt() and 0xffff)}")
    t is CommandRejectedException -> Error("VAULT_ERR:wrong-key:OTP command rejected")
    t is IOException -> Error("VAULT_ERR:key-removed-mid-op:${t.message}")
    else -> Error("VAULT_ERR:wrong-key:${t.message}")
  }

  /**
   * For each slot in order: write the HMAC-SHA1 configuration, then check with
   * a fresh challenge that the slot holds the new key. Slot 1 is written and
   * verified before slot 2 is touched, so a slot 1 that does not take the key
   * stops the enrollment with slot 2 unchanged. Throws a VaultException coded
   * by `writeOutcomeCode`; an IOException (connection lost) passes through.
   */
  fun writeAndVerify(otp: YubiOtpSession, keys: List<Pair<Slot, ByteArray>>, random: SecureRandom = SecureRandom()) {
    for ((slot, key) in keys) {
      // Read before the write: writeToSlot replaces configurationState.
      // Placeholder firmware reports both slots configured (yubikit's dummy
      // state), as iOS does.
      val configuredBefore = otp.configurationState.isConfigured(slot)
      try {
        // The write APDU carries the key. yubikit logs APDUs through slf4j;
        // there is no slf4j provider in this app, so nothing is logged. No
        // provider may be added without silencing com.yubico.yubikit
        // connection logging.
        otp.putConfiguration(slot, HmacSha1SlotConfiguration(key).lt64(true), null, null)
      } catch (e: ApduException) {
        // CCID (NFC, or USB without the OTP HID interface).
        val sw = e.sw.toInt() and 0xffff
        if (sw !in protectedStatusWords) throw e
        throw VaultException(
          writeOutcomeCode(configuredBefore, refusedWithStatus = true, holdsNewKey = false)!!,
          "OTP slot ${slot.number()} refused the write: apdu 0x${Integer.toHexString(sw)}"
        )
      } catch (_: CommandRejectedException) {
        // USB HID: the programming sequence did not move on, so the slot did
        // not take the write. iOS reads the unchanged sequence the same way.
        throw VaultException(
          writeOutcomeCode(configuredBefore, refusedWithStatus = false, holdsNewKey = false)!!,
          "OTP slot ${slot.number()} does not hold the new key: write rejected"
        )
      } catch (_: IndexOutOfBoundsException) {
        // yubikit parses the status the write returned; a short one fails here.
        throw VaultException("otp-verify-failed", "OTP slot ${slot.number()} write returned no status")
      }
      val notHeld = verify(otp, slot, key, random) ?: continue
      throw VaultException(
        writeOutcomeCode(configuredBefore, refusedWithStatus = false, holdsNewKey = false)!!,
        "OTP slot ${slot.number()} does not hold the new key: $notHeld"
      )
    }
  }

  /**
   * Null when `slot` answers a fresh random 32-byte challenge with HMAC-SHA1
   * of `key`, else why not: a different HMAC, a card status word, a
   * wrong-length answer or, over USB HID, no answer (CommandRejectedException;
   * every CommandException). An IOException passes through.
   */
  private fun verify(otp: YubiOtpSession, slot: Slot, key: ByteArray, random: SecureRandom): String? {
    val challenge = ByteArray(32).also(random::nextBytes)
    val expected = hmacSha1(key, challenge)
    var actual = ByteArray(0)
    try {
      actual = otp.calculateHmacSha1(slot, challenge, null)
      return if (MessageDigest.isEqual(expected, actual)) null else "a different HMAC"
    } catch (e: ApduException) {
      return "challenge drew apdu 0x${Integer.toHexString(e.sw.toInt() and 0xffff)}"
    } catch (e: CommandException) {
      return "challenge failed: ${e.message}"
    } finally {
      expected.fill(0)
      actual.fill(0)
    }
  }

  fun hmacSha1(key: ByteArray, message: ByteArray): ByteArray {
    // SecretKeySpec and Mac keep their own copies of the key; the JCA gives no
    // way to zero them. They are left to the garbage collector.
    val mac = Mac.getInstance("HmacSHA1")
    mac.init(SecretKeySpec(key, "HmacSHA1"))
    return mac.doFinal(message)
  }

  fun Slot.number(): Int = if (this == Slot.ONE) 1 else 2
}
