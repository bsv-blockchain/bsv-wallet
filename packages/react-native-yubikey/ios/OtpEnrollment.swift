import Foundation
import Security

/// The two HMAC-SHA1 secrets of one post-quantum Vault OTP enrollment.
///
/// `begin()` makes S1 (slot 1) and S2 (slot 2), 20 bytes each, from the
/// platform CSPRNG. They stay in native memory only: they never cross the JS
/// bridge and are never logged. `end()` zeroes them in place and forgets them;
/// HybridYubiKeyPiv calls it from `endOtpEnrollment` and when the app enters
/// the background.
///
/// Unlike the Android object, `secrets()` returns COPIES taken under the lock,
/// not the live storage: Swift `Data` is copy-on-write, so zeroing a shared
/// buffer would only zero a fresh copy. The pair lives in one buffer this
/// object alone owns, so `end()` really zeroes it; every caller must zero the
/// copies it gets back.
///
/// Foundation and Security only, so the swiftc smoke test can compile it.
final class OtpEnrollment {
  static let shared = OtpEnrollment()

  struct NoEnrollment: Error {
    let code = "otp-no-enrollment"
  }

  struct RandomFailure: Error {
    let status: OSStatus
  }

  private static let secretSize = 20

  private let lock = NSLock()
  /// S1 then S2, 40 bytes. Nil when no enrollment is in progress.
  private var pair: UnsafeMutableBufferPointer<UInt8>?

  private init() {}

  /// Starts a new enrollment. Zeroes any previous pair first. Throws when the
  /// CSPRNG fails; there is then no pair.
  func begin() throws {
    lock.lock()
    defer { lock.unlock() }
    wipe()
    let buffer = UnsafeMutableBufferPointer<UInt8>.allocate(capacity: 2 * Self.secretSize)
    buffer.initialize(repeating: 0)
    let s1 = UnsafeMutableBufferPointer(rebasing: buffer[0..<Self.secretSize])
    let s2 = UnsafeMutableBufferPointer(rebasing: buffer[Self.secretSize..<(2 * Self.secretSize)])
    // An all-zero or repeated secret is astronomically unlikely, but the
    // write must never program one: draw again rather than trust it.
    repeat {
      let status = SecRandomCopyBytes(kSecRandomDefault, buffer.count, buffer.baseAddress!)
      guard status == errSecSuccess else {
        Self.zero(buffer)
        buffer.deallocate()
        throw RandomFailure(status: status)
      }
    } while s1.allSatisfy({ $0 == 0 }) || s2.allSatisfy({ $0 == 0 }) || s1.elementsEqual(s2)
    pair = buffer
  }

  /// Fresh copies of (S1, S2). The caller must zero them when done.
  func secrets() throws -> (Data, Data) {
    lock.lock()
    defer { lock.unlock() }
    guard let pair else { throw NoEnrollment() }
    let base = pair.baseAddress!
    return (
      Data(bytes: base, count: Self.secretSize),
      Data(bytes: base + Self.secretSize, count: Self.secretSize)
    )
  }

  /// Zeroes and forgets the pair. Safe to call at any time.
  func end() {
    lock.lock()
    defer { lock.unlock() }
    wipe()
  }

  private func wipe() {
    guard let buffer = pair else { return }
    Self.zero(buffer)
    buffer.deallocate()
    pair = nil
  }

  private static func zero(_ buffer: UnsafeMutableBufferPointer<UInt8>) {
    // memset_s is not visible to Swift on iOS, so these are plain stores.
    // Swift does not drop them today, but nothing guarantees it.
    buffer.update(repeating: 0)
  }
}
