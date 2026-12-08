import Foundation

@main
struct IOSOtpConfigSmoke {
  static func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
  }

  static func hex(_ s: String) -> Data {
    var out = Data()
    var i = s.startIndex
    while i < s.endIndex {
      let j = s.index(i, offsetBy: 2)
      out.append(UInt8(s[i..<j], radix: 16)!)
      i = j
    }
    return out
  }

  static func expectNoEnrollment(_ label: String) {
    do {
      _ = try OtpEnrollment.shared.secrets()
      fail("\(label): secrets() did not throw")
    } catch let error as OtpEnrollment.NoEnrollment {
      if error.code != "otp-no-enrollment" { fail("\(label): code \(error.code)") }
    } catch {
      fail("\(label): unexpected error \(error)")
    }
  }

  static func checkEnrollment() throws {
    let enrollment = OtpEnrollment.shared
    enrollment.end()
    expectNoEnrollment("before begin")

    try enrollment.begin()
    var (s1, s2) = try enrollment.secrets()
    if s1.count != 20 || s2.count != 20 { fail("secret sizes \(s1.count), \(s2.count)") }
    if s1 == s2 { fail("S1 equals S2") }
    if s1 == Data(count: 20) || s2 == Data(count: 20) { fail("all-zero secret") }
    let (again1, again2) = try enrollment.secrets()
    if again1 != s1 || again2 != s2 { fail("secrets() changed without begin()") }

    try enrollment.begin()
    let (next1, next2) = try enrollment.secrets()
    if next1 == s1 || next2 == s2 { fail("second begin() kept a secret") }

    enrollment.end()
    expectNoEnrollment("after end")
    // The copies secrets() returned are the caller's: end() does not reach them.
    s1.resetBytes(in: 0..<s1.count)
    s2.resetBytes(in: 0..<s2.count)
  }

  /// tests/vectors/otp-slot-rules.json, beside the config vectors. The
  /// Android unit test OtpSlotsTest reads the same file.
  static func checkSlotRules(_ path: URL) throws {
    let raw = try Data(contentsOf: path)
    guard let rules = try JSONSerialization.jsonObject(with: raw) as? [String: Any],
          let placeholder = rules["placeholder"] as? [[String: Any]], !placeholder.isEmpty,
          let outcomes = rules["writeOutcome"] as? [[String: Any]], !outcomes.isEmpty
    else { fail("bad slot rules file") }
    for c in placeholder {
      let version = (c["version"] as! String).split(separator: ".").map { Int($0)! }
      let nfc = c["nfc"] as! Bool
      let got = OtpSlotRules.isPlaceholderFirmware(major: version[0], minor: version[1], micro: version[2], nfc: nfc)
      if got != (c["placeholder"] as! Bool) { fail("placeholder \(c["version"]!) nfc \(nfc): \(got)") }
    }
    for c in outcomes {
      let code = OtpSlotRules.writeOutcomeCode(
        configuredBefore: c["configuredBefore"] as! Bool,
        refusedWithStatus: c["refusedWithStatus"] as! Bool,
        holdsNewKey: c["holdsNewKey"] as! Bool) ?? "ok"
      if code != (c["code"] as! String) { fail("write outcome \(c["name"]!): \(code)") }
    }
    let placeholderState = OtpSlotRules.slotStateJson(flags: OtpSlotRules.placeholderFlags)
    let expected = "{\"slot1\":{\"configured\":true,\"touch\":false},\"slot2\":{\"configured\":true,\"touch\":false}}"
    if placeholderState != expected { fail("placeholder slot state \(placeholderState)") }
    let touchState = OtpSlotRules.slotStateJson(flags: 0x0e)
    if touchState != "{\"slot1\":{\"configured\":false,\"touch\":true},\"slot2\":{\"configured\":true,\"touch\":true}}" {
      fail("slot state for flags 0x0e: \(touchState)")
    }
    if !OtpSlotRules.isConfigured(flags: 0x01, slot: 1) || OtpSlotRules.isConfigured(flags: 0x01, slot: 2)
      || !OtpSlotRules.isConfigured(flags: 0x02, slot: 2) || OtpSlotRules.isConfigured(flags: 0x02, slot: 1) {
      fail("isConfigured")
    }
  }

  static func main() throws {
    guard CommandLine.arguments.count == 2 else { fail("usage: otp-smoke <vectors.json>") }
    let raw = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
    guard let cases = try JSONSerialization.jsonObject(with: raw) as? [[String: String]], !cases.isEmpty else {
      fail("bad vector file")
    }
    for c in cases where c["challenge"] != nil {
      let name = c["name"] ?? "?"
      let challenge = hex(c["challenge"]!)
      let padded = hex(c["padded"]!)
      for (slot, expectedP1) in [(1, UInt8(0x30)), (2, UInt8(0x38))] {
        let apdu = try OtpHmacSlotConfig.challengeApdu(slot: slot, challenge: challenge)
        if apdu.p1 != expectedP1 { fail("\(name) slot \(slot): p1 \(apdu.p1)") }
        if apdu.data != padded { fail("\(name) slot \(slot): padded \(apdu.data as NSData)") }
      }
    }
    for bad in [Data(), Data(count: 64)] {
      do {
        _ = try OtpHmacSlotConfig.challengeApdu(slot: 1, challenge: bad)
        fail("\(bad.count)-byte challenge did not throw")
      } catch is OtpHmacSlotConfig.ConfigError {
        // Expected.
      }
    }
    do {
      _ = try OtpHmacSlotConfig.challengeApdu(slot: 3, challenge: Data(count: 32))
      fail("challenge slot 3 did not throw")
    } catch is OtpHmacSlotConfig.ConfigError {
      // Expected.
    }
    for c in cases where c["key"] != nil {
      let name = c["name"] ?? "?"
      let key = hex(c["key"]!)
      let config = hex(c["config"]!)
      for (slot, expectedP1) in [(1, UInt8(0x01)), (2, UInt8(0x03))] {
        let apdu = try OtpHmacSlotConfig.apdu(slot: slot, key: key)
        if apdu.p1 != expectedP1 { fail("\(name) slot \(slot): p1 \(apdu.p1)") }
        if apdu.data.count != 58 { fail("\(name) slot \(slot): length \(apdu.data.count)") }
        if Data(apdu.data.prefix(52)) != config { fail("\(name) slot \(slot): config mismatch") }
        if Data(apdu.data.suffix(6)) != Data(count: 6) { fail("\(name) slot \(slot): access code not zero") }
      }
    }
    do {
      _ = try OtpHmacSlotConfig.apdu(slot: 1, key: Data(count: 19))
      fail("19-byte key did not throw")
    } catch is OtpHmacSlotConfig.ConfigError {
      // Expected.
    }
    do {
      _ = try OtpHmacSlotConfig.apdu(slot: 3, key: Data(count: 20))
      fail("slot 3 did not throw")
    } catch is OtpHmacSlotConfig.ConfigError {
      // Expected.
    }
    try checkEnrollment()
    let vectors = URL(fileURLWithPath: CommandLine.arguments[1])
    try checkSlotRules(vectors.deletingLastPathComponent().appendingPathComponent("otp-slot-rules.json"))
    print("otp config vectors ok")
  }
}
