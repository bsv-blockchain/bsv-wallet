import Foundation

/// Builds the YubiKey OTP HMAC-SHA1 challenge-response slot configuration
/// APDU payload. The 52-byte frame is pinned byte-for-byte against
/// yubikit-android (tests/vectors/otp-hmac-config.json).
enum OtpHmacSlotConfig {
  enum ConfigError: Error {
    case invalidSlot
    case invalidKeyLength
    case invalidChallengeLength
  }

  // Frame: fixed(16) | uid(6) | key(16) | accCode(6) | fixedSize(1) |
  // extFlags(1) | tktFlags(1) | cfgFlags(1) | rfu(2) | crc(2).
  private static let extFlags: UInt8 = 0x24  // ALLOW_UPDATE | SERIAL_API_VISIBLE
  private static let tktFlags: UInt8 = 0x40  // CHAL_RESP
  private static let cfgFlags: UInt8 = 0x26  // CHAL_HMAC | HMAC_LT64

  /// Returns P1 and the 58-byte APDU data (frame, then a zero access code).
  /// The data holds the key: it is built in one buffer with no other copy of
  /// the key bytes, and the caller zeroes it once the APDU is built.
  static func apdu(slot: Int, key: Data) throws -> (p1: UInt8, data: Data) {
    guard slot == 1 || slot == 2 else { throw ConfigError.invalidSlot }
    guard key.count == 20 else { throw ConfigError.invalidKeyLength }

    var data = Data(count: 58)  // frame(52) + access code(6), all zero
    data.withUnsafeMutableBytes { (out: UnsafeMutableRawBufferPointer) in
      key.withUnsafeBytes { (k: UnsafeRawBufferPointer) in
        // fixed(16) stays zero.
        for i in 0..<4 { out[16 + i] = k[16 + i] }  // uid: key bytes 16-19, then zero padding
        for i in 0..<16 { out[22 + i] = k[i] }  // key: bytes 0-15
        // access code (38..<44) and fixedSize (44) stay zero.
        out[45] = extFlags
        out[46] = tktFlags
        out[47] = cfgFlags
        // rfu (48, 49) stays zero.
        let crc = ~crc16(UnsafeRawBufferPointer(rebasing: out[0..<50]))
        out[50] = UInt8(crc & 0xff)
        out[51] = UInt8(crc >> 8)
      }
    }
    let p1: UInt8 = slot == 1 ? 0x01 : 0x03
    return (p1, data)
  }

  /// Returns P1 (0x30 slot 1, 0x38 slot 2) and the challenge-response APDU
  /// data: the challenge padded to 64 bytes with a byte that differs from its
  /// last byte, as yubikit-android 3.1.0's `calculateHmacSha1` does (pinned by
  /// tests/vectors/otp-hmac-config.json). An HMAC_LT64 slot strips the
  /// trailing run of bytes equal to the last one, so the HMAC covers the
  /// challenge alone. YubiKit iOS's `sendChallenge` does not pad: a challenge
  /// ending in 0x00 would then be hashed shorter than on Android.
  static func challengeApdu(slot: Int, challenge: Data) throws -> (p1: UInt8, data: Data) {
    guard slot == 1 || slot == 2 else { throw ConfigError.invalidSlot }
    guard !challenge.isEmpty, challenge.count < 64 else { throw ConfigError.invalidChallengeLength }
    let pad: UInt8 = challenge.last == 0 ? 0x01 : 0x00
    var data = Data(challenge)
    data.append(contentsOf: [UInt8](repeating: pad, count: 64 - challenge.count))
    return (slot == 1 ? 0x30 : 0x38, data)
  }

  /// ISO 13239 CRC-16 (init 0xFFFF, reflected polynomial 0x8408).
  private static func crc16(_ bytes: UnsafeRawBufferPointer) -> UInt16 {
    var crc: UInt16 = 0xffff
    for byte in bytes {
      crc ^= UInt16(byte)
      for _ in 0..<8 {
        crc = (crc & 1) != 0 ? (crc >> 1) ^ 0x8408 : crc >> 1
      }
    }
    return crc
  }
}

/// The OTP slot rules that iOS and Android must apply the same way. Android
/// has the same rules in OtpSlots.kt; tests/vectors/otp-slot-rules.json pins
/// both. Foundation only, so the swiftc smoke test runs them.
enum OtpSlotRules {
  /// Status words a write to an access-code-protected slot can draw.
  static let protectedStatusWords: Set<Int> = [0x6982, 0x6985, 0x6986]

  /// The slot flags yubikit-android reports for placeholder firmware
  /// (`ConfigurationState(version, 3)`): both slots configured, no touch.
  static let placeholderFlags: UInt8 = 0x03

  /// Firmware 5.0.0 to 5.2.4 over NFC answers the OTP SELECT with a fixed
  /// placeholder status, so its slot flags and programming sequence mean
  /// nothing (yubikit-android's `dummyStatus`, decided from the firmware
  /// version read outside the OTP applet, and for NFC only).
  static func isPlaceholderFirmware(major: Int, minor: Int, micro: Int, nfc: Bool) -> Bool {
    let version = (major, minor, micro)
    return nfc && version >= (5, 0, 0) && version < (5, 2, 5)
  }

  /// Whether `slot` is configured according to the low touch-level byte of
  /// the OTP status.
  static func isConfigured(flags: UInt8, slot: Int) -> Bool {
    flags & (slot == 1 ? 0x01 : 0x02) != 0
  }

  /// The `otpSlotState` JSON for the slot flags.
  static func slotStateJson(flags: UInt8) -> String {
    func slot(_ configured: UInt8, _ touch: UInt8) -> String {
      "{\"configured\":\(flags & configured != 0),\"touch\":\(flags & touch != 0)}"
    }
    return "{\"slot1\":\(slot(0x01, 0x04)),\"slot2\":\(slot(0x02, 0x08))}"
  }

  /// The result of writing one slot, then verifying it with a fresh challenge,
  /// before the next slot is touched. Nil means the slot holds the new key.
  ///
  /// - `refusedWithStatus`: the write drew one of `protectedStatusWords`.
  /// - `holdsNewKey`: the fresh challenge drew the HMAC of the new key. False
  ///   for a different HMAC, a card error or a wrong-length answer, and on
  ///   iOS also when the programming sequence did not move on.
  ///
  /// A write the card answered without error can still be dropped: yubikit
  /// 3.1.0 over CCID does not compare the programming sequence, and firmware
  /// 5.0.0 to 5.2.4 over NFC reports none. A slot that was configured before
  /// and does not hold the new key after an accepted write was not written:
  /// otp-slot-protected. An empty slot cannot carry an access code, so there
  /// it is otp-verify-failed.
  static func writeOutcomeCode(configuredBefore: Bool, refusedWithStatus: Bool, holdsNewKey: Bool) -> String? {
    if refusedWithStatus { return "otp-slot-protected" }
    if holdsNewKey { return nil }
    return configuredBefore ? "otp-slot-protected" : "otp-verify-failed"
  }
}
