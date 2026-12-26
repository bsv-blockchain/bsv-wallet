package com.margelo.nitro.yubikeypiv

/**
 * Retired PIV slots a Vault key may occupy: 0x82 through 0x95.
 *
 * A null slot means 0x82 for reads and signatures. Key generation treats null
 * as "first empty retired slot" (see [choose]). Values outside the range,
 * including 0x9A, 0x9C, 0x9D, 0x9E, 0x9B, 0xF9, 0x80 and 0x81, are rejected.
 */
internal object VaultPivSlot {
  const val DEFAULT = 0x82
  const val MIN = 0x82
  const val MAX = 0x95

  class Invalid(val code: String, message: String) : IllegalArgumentException(message)

  fun isRetired(slot: Int): Boolean = slot in MIN..MAX

  /**
   * Whether the authentication slots (0x9A, 0x9C, 0x9D, 0x9E) must be empty.
   * First-time setup changes the PIN, PUK and management key, which would lock
   * the owner of a key there out of it. A card in use (its own PIN and its own
   * management key) keeps all three, so its keys there may stay.
   */
  fun authenticationSlotsMustBeEmpty(pinDefault: Boolean, managementKeyDefault: Boolean): Boolean =
    pinDefault || managementKeyDefault

  /** The bridge sends 0 for "no slot given": an optional number breaks the iOS bridge (see VaultPivSlot.swift). */
  fun fromBridge(slot: Double): Double? = if (slot == 0.0) null else slot

  /** Null → [DEFAULT]. Non-integers and out-of-range values throw [Invalid] `slot-invalid`. */
  fun resolve(slot: Double?): Int {
    if (slot == null) return DEFAULT
    if (!slot.isFinite() || slot < Int.MIN_VALUE.toDouble() || slot > Int.MAX_VALUE.toDouble() || slot % 1.0 != 0.0) {
      throw Invalid("slot-invalid", "PIV slot must be an integer retired slot from 0x82 through 0x95")
    }
    return requireRetired(slot.toInt())
  }

  fun requireRetired(slot: Int): Int {
    if (!isRetired(slot)) {
      throw Invalid(
        "slot-invalid",
        "PIV slot 0x${Integer.toHexString(slot)} is not a retired slot (0x82–0x95)"
      )
    }
    return slot
  }

  /**
   * Explicit [requested] wins. When it is null, [replaceOccupied] keeps the
   * historical target 0x82 (the caller is replacing that slot). Otherwise the
   * first empty retired slot is chosen, or `no-free-vault-slot` when none remain.
   * An explicit occupied slot without [replaceOccupied] is `slot-occupied`.
   */
  fun choose(requested: Double?, occupied: Set<Int>, replaceOccupied: Boolean): Int {
    if (requested == null) {
      if (replaceOccupied) return DEFAULT
      return firstEmpty(occupied)
    }
    val slot = resolve(requested)
    if (slot in occupied && !replaceOccupied) {
      throw Invalid("slot-occupied", "PIV slot 0x${Integer.toHexString(slot)} is occupied")
    }
    return slot
  }

  fun firstEmpty(occupied: Set<Int>): Int {
    for (slot in MIN..MAX) {
      if (slot !in occupied) return slot
    }
    throw Invalid("no-free-vault-slot", "Every retired PIV slot 0x82–0x95 already holds a key")
  }

  /** Yubico slot-attestation subject CN. 0x82 → `YubiKey PIV Attestation 82`. */
  fun subjectCn(slot: Int): String {
    requireRetired(slot)
    return "YubiKey PIV Attestation ${Integer.toHexString(slot)}"
  }
}
