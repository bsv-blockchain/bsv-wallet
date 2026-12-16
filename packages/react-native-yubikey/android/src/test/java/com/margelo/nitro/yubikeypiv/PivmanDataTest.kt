package com.margelo.nitro.yubikeypiv

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PivmanDataTest {
  private fun hex(s: String): ByteArray =
    s.replace(" ", "").chunked(2).map { it.toInt(16).toByte() }.toByteArray()

  private val key24 = ByteArray(24) { (it + 1).toByte() }

  @Test
  fun `protected data encodes as 88 containing 89 key`() {
    val enc = PivmanData.encodeProtectedData(key24)
    assertArrayEquals(hex("881A 8918") + key24, enc)
    assertArrayEquals(key24, PivmanData.extractStoredKey(enc))
  }

  @Test
  fun `stored key round trips for 32 byte AES keys`() {
    val k = ByteArray(32) { 0x5a }
    val enc = PivmanData.encodeProtectedData(k)
    assertEquals(0x88.toByte(), enc[0])
    assertArrayEquals(k, PivmanData.extractStoredKey(enc))
  }

  @Test
  fun `extract rejects missing malformed and empty data`() {
    assertNull(PivmanData.extractStoredKey(null))
    assertNull(PivmanData.extractStoredKey(ByteArray(0)))
    assertNull(PivmanData.extractStoredKey(hex("8800")))
    assertNull(PivmanData.extractStoredKey(hex("8802 8900")))
    assertNull(PivmanData.extractStoredKey(hex("8805 8903 0102")))
    assertNull(PivmanData.extractStoredKey(hex("8903 0102 03")))
    assertNull(PivmanData.extractStoredKey(hex("8A03 8901 01")))
  }

  @Test
  fun `flag detection follows the 0x02 bit of tag 81`() {
    assertTrue(PivmanData.isManagementKeyProtected(hex("8003 8101 02")))
    assertTrue(PivmanData.isManagementKeyProtected(hex("8003 8101 03")))
    assertFalse(PivmanData.isManagementKeyProtected(hex("8003 8101 01")))
    assertFalse(PivmanData.isManagementKeyProtected(hex("8003 8101 00")))
    assertFalse(PivmanData.isManagementKeyProtected(hex("8000")))
    assertFalse(PivmanData.isManagementKeyProtected(hex("8003 8201 02")))
    assertFalse(PivmanData.isManagementKeyProtected(null))
    assertFalse(PivmanData.isManagementKeyProtected(hex("0102")))
  }

  @Test
  fun `no existing object becomes 80 03 81 01 02`() {
    assertArrayEquals(hex("8003 8101 02"), PivmanData.withManagementKeyProtected(null))
    assertArrayEquals(hex("8003 8101 02"), PivmanData.withManagementKeyProtected(ByteArray(0)))
  }

  @Test
  fun `unparsable or foreign existing object is replaced`() {
    assertArrayEquals(hex("8003 8101 02"), PivmanData.withManagementKeyProtected(hex("8005 0102")))
    assertArrayEquals(hex("8003 8101 02"), PivmanData.withManagementKeyProtected(hex("FFFF")))
    assertArrayEquals(hex("8003 8101 02"), PivmanData.withManagementKeyProtected(hex("8800")))
  }

  @Test
  fun `existing flags are OR-ed and other tags kept`() {
    // flags=01 (PUK blocked) plus an unknown tag 0x84.
    val existing = hex("8008 8101 01 8403 AABBCC")
    val updated = PivmanData.withManagementKeyProtected(existing)
    assertArrayEquals(hex("8008 8101 03 8403 AABBCC"), updated)
    assertTrue(PivmanData.isManagementKeyProtected(updated))
  }

  @Test
  fun `already protected data is unchanged`() {
    val existing = hex("8003 8101 02")
    assertArrayEquals(existing, PivmanData.withManagementKeyProtected(existing))
  }

  @Test
  fun `missing flags tag is added and a PIN-derived salt is dropped`() {
    val existing = hex("8008 8203 010203 8401 07")
    val updated = PivmanData.withManagementKeyProtected(existing)
    assertArrayEquals(hex("8006 8101 02 8401 07"), updated)
  }

  @Test
  fun `empty 80 object gains the flag`() {
    assertArrayEquals(hex("8003 8101 02"), PivmanData.withManagementKeyProtected(hex("8000")))
  }

  @Test
  fun `long form lengths parse and encode`() {
    val big = ByteArray(200) { 1 }
    val enc = PivmanData.encode(listOf(PivmanData.Tlv(0x84, big)))
    assertArrayEquals(hex("84 81 C8") + big, enc)
    val parsed = PivmanData.parse(enc)!!
    assertEquals(1, parsed.size)
    assertArrayEquals(big, parsed[0].value)
    val updated = PivmanData.withManagementKeyProtected(PivmanData.encode(listOf(PivmanData.Tlv(0x80, enc))))
    assertTrue(PivmanData.isManagementKeyProtected(updated))
  }
}
