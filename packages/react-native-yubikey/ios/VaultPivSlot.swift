import Foundation

/**
 * Retired PIV slots a Vault key may occupy: 0x82 through 0x95.
 *
 * A nil slot means 0x82 for reads and signatures. Key generation treats nil as
 * "first empty retired slot". Values outside the range, including 0x9A, 0x9C,
 * 0x9D, 0x9E, 0x9B, 0xF9, 0x80 and 0x81, are rejected with `slot-invalid`.
 */
enum VaultPivSlot {
  static let defaultSlot: UInt = 0x82
  static let minimum: UInt = 0x82
  static let maximum: UInt = 0x95

  static func isRetired(_ slot: UInt) -> Bool {
    slot >= minimum && slot <= maximum
  }

  /// Whether the authentication slots (0x9A, 0x9C, 0x9D, 0x9E) must be empty.
  /// First-time setup changes the PIN, PUK and management key, which would lock
  /// the owner of a key there out of it. A card in use (its own PIN and its own
  /// management key) keeps all three, so its keys there may stay.
  static func authenticationSlotsMustBeEmpty(pinDefault: Bool, managementKeyDefault: Bool) -> Bool {
    pinDefault || managementKeyDefault
  }

  /// The bridge sends 0 for "no slot given": Swift 6.4 misreads an optional number that C++ passes to it, and
  /// every argument after it (generateVaultKey and signEcdsa crashed). So no optional number crosses the bridge.
  static func fromBridge(_ slot: Double) -> Double? {
    slot == 0 ? nil : slot
  }

  /// Nil → 0x82. Non-integers and out-of-range values throw `VAULT_ERR:slot-invalid`.
  static func resolve(_ slot: Double?) throws -> UInt {
    guard let slot else { return defaultSlot }
    guard slot.isFinite, slot >= 0, slot <= Double(UInt32.max), slot == slot.rounded(.towardZero),
          slot == Double(UInt(slot)) else {
      throw error("slot-invalid", "PIV slot must be an integer retired slot from 0x82 through 0x95")
    }
    return try requireRetired(UInt(slot))
  }

  static func requireRetired(_ slot: UInt) throws -> UInt {
    guard isRetired(slot) else {
      throw error("slot-invalid", "PIV slot 0x\(String(slot, radix: 16)) is not a retired slot (0x82–0x95)")
    }
    return slot
  }

  /// Explicit request wins. Nil + replace keeps historical slot 0x82.
  /// Nil otherwise is the first integer in 0x82...0x95 absent from `occupied`.
  static func choose(requested: Double?, occupied: Set<UInt>, replaceOccupied: Bool) throws -> UInt {
    if requested == nil {
      if replaceOccupied { return defaultSlot }
      return try firstEmpty(occupied)
    }
    let slot = try resolve(requested)
    if occupied.contains(slot) && !replaceOccupied {
      throw error("slot-occupied", "PIV slot 0x\(String(slot, radix: 16)) is occupied")
    }
    return slot
  }

  static func firstEmpty(_ occupied: Set<UInt>) throws -> UInt {
    var slot = minimum
    while slot <= maximum {
      if !occupied.contains(slot) { return slot }
      slot += 1
    }
    throw error("no-free-vault-slot", "Every retired PIV slot 0x82–0x95 already holds a key")
  }

  /// Yubico slot-attestation subject CN. 0x82 → `YubiKey PIV Attestation 82`.
  static func subjectCN(_ slot: UInt) throws -> String {
    let retired = try requireRetired(slot)
    return "YubiKey PIV Attestation \(String(retired, radix: 16))"
  }

  private static func error(_ code: String, _ detail: String) -> NSError {
    NSError(
      domain: "YubiKeyPiv",
      code: 1,
      userInfo: [NSLocalizedDescriptionKey: "VAULT_ERR:\(code):\(detail)"]
    )
  }
}
