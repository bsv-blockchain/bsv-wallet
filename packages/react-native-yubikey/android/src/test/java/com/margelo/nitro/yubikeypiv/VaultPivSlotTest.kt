package com.margelo.nitro.yubikeypiv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class VaultPivSlotTest {
  @Test
  fun `unset slot defaults to retired 1`() {
    assertEquals(0x82, VaultPivSlot.resolve(null))
    assertEquals(0x82, VaultPivSlot.choose(null, emptySet(), replaceOccupied = false))
  }

  @Test
  fun `the bridge's 0 means no slot given`() {
    assertEquals(null, VaultPivSlot.fromBridge(0.0))
    assertEquals(0x83.toDouble(), VaultPivSlot.fromBridge(0x83.toDouble()))
  }

  @Test
  fun `retired range is accepted`() {
    assertEquals(0x82, VaultPivSlot.resolve(0x82.toDouble()))
    assertEquals(0x83, VaultPivSlot.resolve(0x83.toDouble()))
    assertEquals(0x95, VaultPivSlot.resolve(0x95.toDouble()))
    assertEquals(0x90, VaultPivSlot.choose(0x90.toDouble(), setOf(0x82), replaceOccupied = false))
  }

  @Test
  fun `slots outside the retired range are rejected`() {
    val rejected = intArrayOf(0x9a, 0x9c, 0x9d, 0x9e, 0x9b, 0xf9, 0x80, 0x81, 0x81, 0x96, 0x00)
    for (slot in rejected) {
      val error = assertThrows(VaultPivSlot.Invalid::class.java) {
        VaultPivSlot.resolve(slot.toDouble())
      }
      assertEquals("slot-invalid", error.code)
    }
  }

  @Test
  fun `non integers are rejected`() {
    for (slot in doubleArrayOf(130.5, Double.NaN, Double.POSITIVE_INFINITY, -1.0)) {
      val error = assertThrows(VaultPivSlot.Invalid::class.java) {
        VaultPivSlot.resolve(slot)
      }
      assertEquals("slot-invalid", error.code)
    }
  }

  @Test
  fun `auto select skips occupied retired slots in order`() {
    assertEquals(0x83, VaultPivSlot.firstEmpty(setOf(0x82)))
    assertEquals(0x84, VaultPivSlot.choose(null, setOf(0x82, 0x83), replaceOccupied = false))
    assertEquals(0x82, VaultPivSlot.choose(null, setOf(0x83), replaceOccupied = false))
  }

  @Test
  fun `a full card has no free retired slot`() {
    val full = (0x82..0x95).toSet()
    val error = assertThrows(VaultPivSlot.Invalid::class.java) {
      VaultPivSlot.choose(null, full, replaceOccupied = false)
    }
    assertEquals("no-free-vault-slot", error.code)
  }

  @Test
  fun `explicit occupied slot needs replace consent and replace without a slot targets 0x82`() {
    val occupied = assertThrows(VaultPivSlot.Invalid::class.java) {
      VaultPivSlot.choose(0x82.toDouble(), setOf(0x82), replaceOccupied = false)
    }
    assertEquals("slot-occupied", occupied.code)
    assertEquals(0x82, VaultPivSlot.choose(0x82.toDouble(), setOf(0x82), replaceOccupied = true))
    assertEquals(0x82, VaultPivSlot.choose(null, setOf(0x82, 0x83), replaceOccupied = true))
  }

  @Test
  fun `only a card with factory credentials needs empty authentication slots`() {
    assertEquals(true, VaultPivSlot.authenticationSlotsMustBeEmpty(pinDefault = true, managementKeyDefault = true))
    assertEquals(true, VaultPivSlot.authenticationSlotsMustBeEmpty(pinDefault = true, managementKeyDefault = false))
    assertEquals(true, VaultPivSlot.authenticationSlotsMustBeEmpty(pinDefault = false, managementKeyDefault = true))
    assertEquals(false, VaultPivSlot.authenticationSlotsMustBeEmpty(pinDefault = false, managementKeyDefault = false))
  }

  @Test
  fun `attestation subject names the selected slot`() {
    assertEquals("YubiKey PIV Attestation 82", VaultPivSlot.subjectCn(0x82))
    assertEquals("YubiKey PIV Attestation 95", VaultPivSlot.subjectCn(0x95))
    assertThrows(VaultPivSlot.Invalid::class.java) { VaultPivSlot.subjectCn(0x9a) }
  }
}
