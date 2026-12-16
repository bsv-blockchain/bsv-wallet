package com.margelo.nitro.yubikeypiv

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class OtpEnrollmentTest {
  @After
  fun tearDown() {
    OtpEnrollment.end()
  }

  @Test
  fun `begin gives two different non-zero 20-byte secrets`() {
    OtpEnrollment.begin()
    val (s1, s2) = OtpEnrollment.secrets()
    assertEquals(20, s1.size)
    assertEquals(20, s2.size)
    assertTrue(s1.any { it != 0.toByte() })
    assertTrue(s2.any { it != 0.toByte() })
    assertFalse(s1.contentEquals(s2))
  }

  @Test
  fun `a second begin gives a new pair`() {
    OtpEnrollment.begin()
    val (a1, a2) = OtpEnrollment.secrets()
    val firstS1 = a1.copyOf()
    val firstS2 = a2.copyOf()
    OtpEnrollment.begin()
    val (b1, b2) = OtpEnrollment.secrets()
    assertNotSame(a1, b1)
    assertNotSame(a2, b2)
    assertFalse(firstS1.contentEquals(b1))
    assertFalse(firstS2.contentEquals(b2))
  }

  @Test
  fun `end zeroes the pair and secrets then throws otp-no-enrollment`() {
    OtpEnrollment.begin()
    val (s1, s2) = OtpEnrollment.secrets()
    OtpEnrollment.end()
    assertTrue(s1.all { it == 0.toByte() })
    assertTrue(s2.all { it == 0.toByte() })
    val e = assertThrows(OtpEnrollment.NoEnrollmentException::class.java) { OtpEnrollment.secrets() }
    assertEquals("otp-no-enrollment", e.code)
  }

  @Test
  fun `secrets before any begin throws otp-no-enrollment`() {
    OtpEnrollment.end()
    val e = assertThrows(OtpEnrollment.NoEnrollmentException::class.java) { OtpEnrollment.secrets() }
    assertEquals("otp-no-enrollment", e.code)
  }
}
