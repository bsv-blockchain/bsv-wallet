package com.margelo.nitro.yubikeypiv

import java.security.SecureRandom

/**
 * The two HMAC-SHA1 secrets of one post-quantum Vault OTP enrollment.
 *
 * `begin()` makes S1 (slot 1) and S2 (slot 2), 20 bytes each, from the
 * platform CSPRNG. They stay in native memory only: they never cross the JS
 * bridge and are never logged. `end()` fills both arrays with zeros and forgets
 * them; HybridYubiKeyPiv calls it from `endOtpEnrollment` and when the app
 * leaves the foreground.
 *
 * `secrets()` returns the live arrays, so `end()` also zeroes what a caller
 * holds. A caller that works with them across a hardware exchange must copy
 * them under this object's lock and zero its copies when done.
 *
 * No Android imports, so the JVM unit test can run it.
 */
internal object OtpEnrollment {
  private const val SECRET_SIZE = 20

  class NoEnrollmentException : Exception("otp-no-enrollment:no OTP enrollment in progress") {
    val code = "otp-no-enrollment"
  }

  private val random = SecureRandom()
  private var pair: Pair<ByteArray, ByteArray>? = null

  @Synchronized
  fun begin() {
    end()
    val s1 = ByteArray(SECRET_SIZE)
    val s2 = ByteArray(SECRET_SIZE)
    // An all-zero or repeated secret is astronomically unlikely, but the
    // write must never program one: draw again rather than trust it.
    do {
      random.nextBytes(s1)
      random.nextBytes(s2)
    } while (s1.all { it == 0.toByte() } || s2.all { it == 0.toByte() } || s1.contentEquals(s2))
    pair = Pair(s1, s2)
  }

  @Synchronized
  fun secrets(): Pair<ByteArray, ByteArray> = pair ?: throw NoEnrollmentException()

  @Synchronized
  fun end() {
    pair?.let { (s1, s2) ->
      s1.fill(0)
      s2.fill(0)
    }
    pair = null
  }
}
