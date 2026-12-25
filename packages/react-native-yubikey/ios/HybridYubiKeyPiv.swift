import CommonCrypto
import CoreNFC
import Foundation
import NitroModules
import Security
import UIKit
import YubiKit

/**
 * YubiKeyPiv over Yubico's YubiKit, NFC transport (`YKFNFCConnection` +
 * `YKFPIVSession`).
 *
 * WHY NFC and not USB-C on iOS: the USB-C smart-card path
 * (`YKFSmartCardConnection`) needs `com.apple.security.smartcard`, a macOS App
 * Sandbox entitlement that iOS App Store validation rejects. NFC ISO7816 is the
 * only App-Store-valid way for a third-party app to reach a YubiKey's PIV
 * applet on iOS, via the `com.apple.developer.nfc.readersession.formats` (TAG)
 * capability + the iso7816 select-identifiers in Info.plist. It requires an
 * NFC-capable key (e.g. YubiKey 5C NFC). Android keeps USB-C CCID.
 *
 * NFC lifecycle: unlike a persistent USB reader, an NFC session is a modal tap
 * — `startNFCConnection()` shows the system scan sheet, the user holds the key
 * to the top of the phone, `didConnectNFC` fires, and the connection stays open
 * (so a whole ceremony — verify PIN then touch-gated signing — runs in ONE tap)
 * until `stopNFCConnection()`. So the JS layer calls start() only when a
 * ceremony begins (never at launch), and stop() when it arms or fails.
 *
 * Every rejection carries a `VAULT_ERR:<code>:<detail>` message (see `mapError`)
 * so the JS vault layer can branch on a stable machine code. Completion handlers
 * are all guarded — a dropped tap or a YubiKit error becomes a rejection.
 */
final class HybridYubiKeyPiv: HybridYubiKeyPivSpec {
  /// (eventType, serial, transport) -> Void. Nitro dispatches the call to JS.
  private var listener: ((String, String, String) -> Void)?
  /// The connection for the key currently on a reader. Set on didConnect*,
  /// cleared on didDisconnect*. Every operation runs against this.
  fileprivate var activeConnection: (any YKFConnectionProtocol)?
  /// YKFManagerDelegate requires an NSObject conformer, which this Nitro
  /// HybridObject is not — so the delegate lives on a separate NSObject that
  /// forwards connect/disconnect back here. Held strong; YubiKitManager keeps
  /// only a weak reference.
  private lazy var connDelegate: ConnectionDelegate = {
    let d = ConnectionDelegate()
    d.owner = self
    return d
  }()
  private static let attestationAuthorities = Result {
    try YubicoPivAttestation.loadBundledAuthorities()
  }

  // MARK: - Capability

  /// NFC ISO7816 needs iOS 13+ and NFC hardware. There is no App-Store-valid
  /// USB-C smart-card path on iOS, so when NFC is unavailable the JS layer
  /// treats the device as reader-less and stays on its software-key path.
  func isSupported() throws -> Bool {
    if #available(iOS 13, *) { return NFCReaderSession.readingAvailable } else { return false }
  }

  // MARK: - Discovery (an NFC tap)

  /// Begin an NFC session — the JS layer calls this only when a ceremony needs a
  /// key, NEVER at launch (it presents the system scan sheet). The session stays
  /// open across the whole ceremony until stopDiscovery().
  ///
  /// Throws (instead of YubiKit's silent YKFAssertReturn no-op) when NFC
  /// reading is unavailable RIGHT NOW: `readingAvailable` goes false not just
  /// on non-NFC hardware but transiently when the system NFC daemon (nfcd) is
  /// wedged — a state only a device restart clears, observed in production
  /// after interrupted scan sessions. Silence here was one of the "modal never
  /// appears and nothing is reported" paths.
  func startDiscovery(message: String) throws {
    if #available(iOS 13.0, *) {
      guard NFCReaderSession.readingAvailable else {
        throw Self.vaultError(
          "driver-unavailable",
          "NFC reading unavailable — NFC may be off, or the NFC service may need a device restart")
      }
    }
    YubiKitManager.shared.delegate = connDelegate
    // The alert text comes from JS, localised per tap (a withdrawal batch, an
    // enrollment step). YubiKit reads this static at session start, so it is
    // fixed for the life of one session; progress between batches is shown by
    // the app once the sheet dismisses. Empty = native default wording.
    YubiKitExternalLocalization.nfcScanAlertMessage =
      message.isEmpty ? "Hold your YubiKey to the top of your phone." : message
    if #available(iOS 13.0, *) {
      YubiKitManager.shared.startNFCConnection()
    }
  }

  /// End the NFC session (dismisses the scan sheet). Called on arm / terminal
  /// error / cancel by the JS ceremony.
  func stopDiscovery() throws {
    if #available(iOS 13.0, *) {
      YubiKitManager.shared.stopNFCConnection()
    }
    YubiKitManager.shared.delegate = nil
    activeConnection = nil
  }

  func setKeyListener(listener: @escaping (String, String, String) -> Void) throws {
    self.listener = listener
  }

  func clearKeyListener() throws {
    self.listener = nil
  }

  fileprivate func emit(_ eventType: String, _ serial: String, _ transport: String) {
    listener?(eventType, serial, transport)
  }

  /// Called by the delegate on a connect: hold the connection and emit.
  fileprivate func handleConnect(_ connection: any YKFConnectionProtocol, _ transport: String) {
    activeConnection = connection
    readSerialAndEmit(connection, transport)
  }

  /// Called by the delegate on a disconnect: drop the connection if it is the
  /// one we hold, and emit a removal so the JS layer relocks.
  fileprivate func handleDisconnect(_ connection: AnyObject, _ transport: String) {
    if (activeConnection as AnyObject?) === connection { activeConnection = nil }
    emit("removed", "", transport)
  }

  /// Called by the delegate when a session dies BEFORE any key connected —
  /// the user cancelled the system NFC sheet (CoreNFC code 200), it timed out
  /// (201), or the session failed outright (202/203). No connection ever
  /// existed, so didDisconnect never fires for these; before this handler the
  /// event was silently dropped and the JS ceremony hung in waiting-for-key
  /// forever (the production hang). The CoreNFC code rides in the eventType
  /// (`failed:<code>`) because the listener signature has no error channel;
  /// the JS driver maps 200 → user-cancelled and everything else → no-key.
  fileprivate func handleConnectFailure(_ error: Error, _ transport: String) {
    emit("failed:\((error as NSError).code)", "", transport)
  }

  /// Opens a throwaway session just to read the serial for a connect event.
  private func readSerialAndEmit(_ connection: any YKFConnectionProtocol, _ transport: String) {
    connection.pivSession { [weak self] session, _ in
      guard let self else { return }
      guard let session else { self.emit("connected", "", transport); return }
      session.getSerialNumber { serial, error in
        let serialStr = error == nil ? String(serial) : ""
        self.emit("connected", serialStr, transport)
      }
    }
  }

  // MARK: - Operations

  func getKeyInfo() throws -> Promise<String> {
    let promise = Promise<String>()
    withSession(promise) { session in
      let version = session.version
      session.getPinAttempts { attempts, _ in
        session.getSerialNumber { serial, error in
          if let error { return promise.reject(withError: Self.mapError(error)) }
          let json = "{\"serial\":\"\(serial)\",\"firmwareVersion\":\"\(version.major).\(version.minor).\(version.micro)\",\"pinRetries\":\(attempts)}"
          promise.resolve(withResult: json)
        }
      }
    }
    return promise
  }

  func verifyPin(expectedSerial: String, pin: String) throws -> Promise<String> {
    try Self.requireExpectedSerial(expectedSerial)
    try Self.requirePivCode(pin, label: "PIN")
    let promise = Promise<String>()
    withSession(promise) { session in
      self.withExpectedSerial(session, expectedSerial, promise) {
        session.verifyPin(pin) { retriesLeft, error in
          // A wrong PIN is a normal, resolvable result for this probe (the spec
          // returns {ok, retriesLeft}); only transport faults reject.
          if error != nil, retriesLeft >= 0 {
            promise.resolve(withResult: "{\"ok\":false,\"retriesLeft\":\(retriesLeft)}")
          } else if let error {
            promise.reject(withError: Self.mapError(error))
          } else {
            promise.resolve(withResult: "{\"ok\":true,\"retriesLeft\":null}")
          }
        }
      }
    }
    return promise
  }

  func changePin(expectedSerial: String, oldPin: String, newPin: String) throws -> Promise<String> {
    try Self.requireExpectedSerial(expectedSerial)
    try Self.requirePivCode(oldPin, label: "PIN")
    try Self.requirePivCode(newPin, label: "PIN")
    let promise = Promise<String>()
    let settled = SettleGuard()
    withSession(promise) { session in
      self.withExpectedSerial(session, expectedSerial, promise) {
        // CHANGE REFERENCE DATA needs only the old PIN. Keeping this independent
        // of management-key authentication is essential after Vault replaces and
        // discards the factory management key.
        Self.verifyPinGated(session, pin: oldPin, settled, promise) {
          session.setPin(newPin, oldPin: oldPin) { error in
            if let error { return settled.reject(promise, Self.mapError(error)) }
            settled.resolve(promise, "{\"ok\":true}")
          }
        }
      }
    }
    return promise
  }

  func changePuk(expectedSerial: String, oldPuk: String, newPuk: String) throws -> Promise<String> {
    try Self.requireExpectedSerial(expectedSerial)
    try Self.requirePivCode(oldPuk, label: "PUK")
    try Self.requirePivCode(newPuk, label: "PUK")
    let promise = Promise<String>()
    withSession(promise) { session in
      self.withExpectedSerial(session, expectedSerial, promise) {
        session.setPuk(newPuk, oldPuk: oldPuk) { error in
          if let error {
            let ns = error as NSError
            if ns.code == 6 || ns.code == 0x6983 {
              return promise.reject(withError: Self.vaultError("puk-locked", "no attempts remaining"))
            }
            if ns.code == 5 || (ns.code >= 0x63C0 && ns.code <= 0x63CF) {
              let retries = ns.code >= 0x63C0 ? ns.code & 0x0f : -1
              let detail = retries >= 0 ? "retries=\(retries)" : "PUK not accepted"
              return promise.reject(withError: Self.vaultError("puk-invalid", detail))
            }
            return promise.reject(withError: Self.mapError(error))
          }
          promise.resolve(withResult: "{\"ok\":true,\"retriesLeft\":null}")
        }
      }
    }
    return promise
  }

  func preflightDedicatedPiv(
    expectedSerial: String,
    allowOccupiedVaultSlot: Bool,
    slot: Variant_NullType_Double?
  ) throws -> Promise<String> {
    try Self.requireExpectedSerial(expectedSerial)
    let promise = Promise<String>()
    let slotNumber = Self.slotNumber(slot)
    let requested: UInt?
    if slotNumber == nil {
      requested = nil
    } else {
      do { requested = try VaultPivSlot.resolve(slotNumber) } catch {
        promise.reject(withError: error)
        return promise
      }
    }
    withSession(promise) { session in
      self.withExpectedSerial(session, expectedSerial, promise) {
        // Verify the immutable factory F9 certificate against the bundled,
        // production-only Yubico trust graph before any global PIV credential
        // mutation. Then authenticate the stored or factory management key.
        // On a card with factory credentials the authentication slots must be empty. Retired slots are reported.
        self.requireFactoryAttestation(session, expectedSerial, promise) { _ in
          // No VERIFY is issued: both reads are metadata queries that spend no
          // PIN retry. Only a factory management key is authenticated (as proof);
          // a custom one is reported, never rejected.
          session.getPinMetadata { pinDefault, _, _, pinError in
            if let pinError { return promise.reject(withError: Self.mapError(pinError)) }
            session.getManagementKeyMetadata { keyMeta, keyError in
              if let keyError { return promise.reject(withError: Self.mapError(keyError)) }
              guard let keyMeta else {
                return promise.reject(withError: Self.vaultError("wrong-key", "management key metadata unavailable"))
              }
              let survey: (String) -> Void = { source in
                let includeAuth = VaultPivSlot.authenticationSlotsMustBeEmpty(
                  pinDefault: pinDefault, managementKeyDefault: keyMeta.isDefault)
                self.surveyUserSlots(
                  session, includeAuth: includeAuth, index: 0, occupiedRetired: [], promise: promise
                ) { occupied in
                  if let requested, occupied.contains(requested), !allowOccupiedVaultSlot {
                    promise.reject(withError: Self.vaultError(
                      "slot-occupied", "PIV slot 0x\(String(requested, radix: 16)) is occupied"))
                    return
                  }
                  let slots = occupied.sorted().map(String.init).joined(separator: ",")
                  promise.resolve(withResult:
                    "{\"ok\":true,\"inspection\":\"attestation\",\"manufacturerAttestation\":\"verified\",\"occupiedRetiredSlots\":[\(slots)],\"managementKey\":\"\(source)\",\"pinDefault\":\(pinDefault)}")
                }
              }
              if keyMeta.isDefault {
                self.authenticateFactoryKey(session, promise) { survey("default") }
              } else {
                survey("custom")
              }
            }
          }
        }
      }
    }
    return promise
  }

  func generateVaultKey(
    expectedSerial: String,
    slot: Variant_NullType_Double?,
    replaceOccupied: Bool,
    pin: Variant_NullType_String?
  ) throws -> Promise<String> {
    try Self.requireExpectedSerial(expectedSerial)
    let pinValue = Self.nullableString(pin)
    if let pinValue { try Self.requirePivCode(pinValue, label: "PIN") }
    let promise = Promise<String>()
    let slotNumber = Self.slotNumber(slot)
    if slotNumber != nil {
      do { _ = try VaultPivSlot.resolve(slotNumber) } catch {
        promise.reject(withError: error)
        return promise
      }
    }
    withSession(promise) { session in
      self.withExpectedSerial(session, expectedSerial, promise) {
        self.authenticateForGeneration(session, pin: pinValue, promise) {
          self.selectGenerationSlot(session, requested: slotNumber, replaceOccupied: replaceOccupied, index: 0, promise: promise) { rawSlot in
            guard let pivSlot = YKFPIVSlot(rawValue: rawSlot) else {
              promise.reject(withError: Self.vaultError("template-invalid", "Vault slot 0x\(String(rawSlot, radix: 16)) is unavailable"))
              return
            }
            // NOT session.generateKey: YubiKit drops the PIN and touch policies on
            // the floor. See generateVaultKeyPair. Policies stay PIN-once / touch-cached.
            self.generateVaultKeyPair(session, slot: rawSlot) { generated in
              guard case .success(let sec1) = generated else {
                if case .failure(let error) = generated { return promise.reject(withError: error) }
                return promise.reject(withError: Self.vaultError("wrong-key", "could not export public key"))
              }
              // ATTEST and the factory F9 read stay on this exact session. The
              // statement must bind the point to the slot that was just written.
              session.attestKey(in: pivSlot) { statement, attestError in
                if let attestError {
                  return promise.reject(withError: Self.vaultError(
                    "attestation-invalid", "generated slot could not be attested: \(attestError.localizedDescription)"))
                }
                guard let statement else {
                  return promise.reject(withError: Self.vaultError(
                    "attestation-invalid", "generated slot returned no attestation"))
                }
                self.requireFactoryAttestation(session, expectedSerial, promise) { f9 in
                  do {
                    let authorities = try Self.attestationAuthorities.get()
                    try YubicoPivAttestation.verifyGeneratedVaultKey(
                      statement,
                      f9: f9,
                      generatedSec1: sec1,
                      expectedSerial: expectedSerial,
                      expectedSlot: rawSlot,
                      authorities: authorities
                    )
                  } catch {
                    let reason = (error as? YubicoPivAttestation.VerificationError)?.errorDescription ?? "\(error)"
                    return promise.reject(withError: Self.vaultError(
                      "attestation-invalid", "generated Vault key failed manufacturer attestation: \(reason)"))
                  }
                  promise.resolve(withResult:
                    "{\"publicKey\":\"\(sec1.hexString)\",\"manufacturerAttestation\":\"verified\",\"slot\":\(rawSlot)}")
                }
              }
            }
          }
        }
      }
    }
    return promise
  }

  func protectManagementKey(expectedSerial: String, pin: String) throws -> Promise<String> {
    try Self.requireExpectedSerial(expectedSerial)
    try Self.requirePivCode(pin, label: "PIN")
    let promise = Promise<String>()
    let settled = SettleGuard()
    withSession(promise) { session in
      self.withExpectedSerial(session, expectedSerial, promise) {
        self.authenticateFactoryKey(session, promise) {
          Self.verifyPinGated(session, pin: pin, settled, promise) {
            let version = session.version
            let fw57 = version.major > 5 || (version.major == 5 && version.minor >= 7)
            let type: YKFPIVManagementKeyType = fw57 ? .aes192() : .tripleDES()
            // Both the pre-5.7 TDES key and the 5.7+ AES-192 key are 24 bytes.
            var replacement = Data(count: 24)
            let status = replacement.withUnsafeMutableBytes { bytes in
              SecRandomCopyBytes(kSecRandomDefault, bytes.count, bytes.baseAddress!)
            }
            guard status == errSecSuccess else {
              replacement.resetBytes(in: 0..<replacement.count)
              return settled.reject(promise, Self.vaultError("driver-unavailable", "native CSPRNG failed"))
            }
            let fail: (Error) -> Void = { error in
              replacement.resetBytes(in: 0..<replacement.count)
              settled.reject(promise, Self.mapError(error))
            }
            // ORDER MATTERS. Protected data first, flag second, SET KEY last: if
            // SET fails the card still has the factory key plus a stale stored key,
            // and generateVaultKey falls back to the factory key.
            var protected = Data([0x88, 0x1A, 0x89, 0x18])
            protected.append(replacement)
            self.putDataObject(Self.pivmanProtectedDataId, protected) { putError in
              protected.resetBytes(in: 0..<protected.count)
              if let putError { return fail(putError) }
              self.getDataObject(Self.pivmanDataId) { result in
                let existing: Data?
                switch result {
                case .failure(let error): return fail(error)
                case .success(let data): existing = data
                }
                let flagged = Self.pivmanDataWithProtectedFlag(existing)
                self.putDataObject(Self.pivmanDataId, flagged) { flagError in
                  if let flagError { return fail(flagError) }
                  session.setManagementKey(replacement, type: type, requiresTouch: false) { error in
                    replacement.resetBytes(in: 0..<replacement.count)
                    if let error { return settled.reject(promise, Self.mapError(error)) }
                    settled.resolve(promise, "{\"ok\":true}")
                  }
                }
              }
            }
          }
        }
      }
    }
    return promise
  }

  /// The five PIV slots YubiKit 4.4 can map to a data-object id, and therefore
  /// the only ones `getCertificateInSlot:` accepts. For ANY other slot it calls
  /// `[NSException raise:@"UnknownObjectId"...]` — a synchronous Objective-C
  /// exception that unwinds straight through this Swift frame and TRAPS the whole
  /// app (Swift cannot catch ObjC exceptions). The vault lives in retired slot
  /// 0x82, which is not in this set.
  private static let certReadableSlots: Set<UInt> = [0x9a, 0x9c, 0x9d, 0x9e, 0xf9]

  func readVaultPublicKey(expectedSerial: String, slot: Variant_NullType_Double?) throws -> Promise<String> {
    try Self.requireExpectedSerial(expectedSerial)
    let promise = Promise<String>()
    let rawSlot: UInt
    do { rawSlot = try VaultPivSlot.resolve(Self.slotNumber(slot)) } catch {
      promise.reject(withError: error)
      return promise
    }
    guard let pivSlot = YKFPIVSlot(rawValue: rawSlot) else {
      promise.reject(withError: Self.vaultError("no-key", "bad slot"))
      return promise
    }
    // Cert-based reads are only possible for the five standard slots (see
    // `certReadableSlots`). For a retired slot like the vault's 0x82,
    // getCertificateInSlot would RAISE and crash the app, so on iOS the
    // retired-slot certificate is unreadable and no public key can be returned.
    //
    // This is NOT the same as "the slot is empty", and callers must not read it
    // that way: `isVaultSlotOccupied` below answers occupancy through
    // `attestKey`, which does work on a retired slot. Enrollment separately
    // sends a random signing probe and only generates after the card returns
    // explicit reference-not-found (0x6a88).
    guard Self.certReadableSlots.contains(rawSlot) else {
      withSession(promise) { session in
        self.withExpectedSerial(session, expectedSerial, promise) {
          promise.resolve(withResult: "{\"publicKey\":null}")
        }
      }
      return promise
    }
    withSession(promise) { session in
      self.withExpectedSerial(session, expectedSerial, promise) {
        // Standard slot: PIV tooling writes an X.509 cert alongside the key, so a
        // present cert means "occupied — don't overwrite". A bare keypair with no
        // cert still reads as empty.
        session.getCertificateIn(pivSlot) { certificate, error in
          guard error == nil, let certificate,
                let pub = SecCertificateCopyKey(certificate),
                let hex = Self.secKeyToSec1Hex(pub) else {
            return promise.resolve(withResult: "{\"publicKey\":null}")
          }
          promise.resolve(withResult: "{\"publicKey\":\"\(hex)\"}")
        }
      }
    }
    return promise
  }

  /// Is Vault slot 0x82 occupied? Answered by attesting the slot, the one
  /// occupancy read YubiKit 4.4 offers for a RETIRED slot — the same call
  /// `inspectEmptyUserSlots` already makes against this exact slot, so it is
  /// known to work here where `getCertificateInSlot:` would trap the app.
  ///
  /// FAILS CLOSED, matching `inspectEmptyUserSlots`: only the card's explicit
  /// REFERENCE DATA NOT FOUND (0x6A88) reports empty. An attestation that
  /// succeeds proves a key; an imported key, a missing or overwritten F9
  /// attestation slot, and transport ambiguity all prove nothing, and the sole
  /// caller is about to erase whatever is in this slot, so each of those
  /// reports occupied.
  func isVaultSlotOccupied(expectedSerial: String, slot: Variant_NullType_Double?) throws -> Promise<String> {
    try Self.requireExpectedSerial(expectedSerial)
    let promise = Promise<String>()
    let rawSlot: UInt
    do { rawSlot = try VaultPivSlot.resolve(Self.slotNumber(slot)) } catch {
      promise.reject(withError: error)
      return promise
    }
    withSession(promise) { session in
      self.withExpectedSerial(session, expectedSerial, promise) {
        self.readSlotOccupancy(session, slot: rawSlot) { occupancy in
          // Fail closed: only an explicit REFERENCE DATA NOT FOUND reports free.
          // The sole caller is about to erase whatever is in this slot.
          promise.resolve(withResult: "{\"occupied\":\(occupancy != .empty)}")
        }
      }
    }
    return promise
  }

  func signEcdsa(
    expectedSerial: String,
    pin: String,
    digest: String,
    slot: Variant_NullType_Double?,
    expectedPublicKey: Variant_NullType_String?
  ) throws -> Promise<String> {
    try Self.requireExpectedSerial(expectedSerial)
    try Self.requirePivCode(pin, label: "PIN")
    let promise = Promise<String>()
    let rawSlot: UInt
    let expectedKey = Self.nullableString(expectedPublicKey)
    do { rawSlot = try VaultPivSlot.resolve(Self.slotNumber(slot)) } catch {
      promise.reject(withError: error)
      return promise
    }
    guard let pivSlot = YKFPIVSlot(rawValue: rawSlot) else {
      promise.reject(withError: Self.vaultError("template-invalid", "Vault slot 0x\(String(rawSlot, radix: 16)) is unavailable"))
      return promise
    }
    // MUST be exactly 32 bytes, checked BEFORE any card command. YKFPIVPadding
    // returns 32 ZERO bytes rather than an error when it does not recognise the
    // algorithm constant, and pads/truncates anything off-length — either way the
    // card would happily sign the wrong message.
    guard let digestData = Data(hexString: digest), digestData.count == 32 else {
      promise.reject(withError: Self.vaultError("template-invalid", "digest must be exactly 32 bytes"))
      return promise
    }

    // Guards YubiKit 4.4.0's double-callback in signWithKeyInSlot: (see SettleGuard).
    let settled = SettleGuard()
    withSession(promise) { session in
      self.withExpectedSerial(session, expectedSerial, promise) {
        // pin-policy ONCE gate: neither YubiKit nor the card verifies for us.
        // A wrong/locked PIN is classified by verifyPinGated (it used to fall
        // through mapError and come out as wrong-key with no retry count).
        Self.verifyPinGated(session, pin: pin, settled, promise) {
          self.requireMatchingPoint(session, slot: pivSlot, rawSlot: rawSlot, expected: expectedKey, promise: promise) {
          // .ecdsaSignatureDigestX962SHA256 is the DIGEST variant — YKFPIVPadding
          // passes it through unhashed (`hash = [data mutableCopy]`). Never use the
          // ...MessageX962... variants: those hash locally with CommonCrypto and
          // would sign the wrong value. Signature is the card's raw DER bytes,
          // returned unmodified (P-256 signatures here are NOT low-S normalised).
          session.signWithKey(
            in: pivSlot,
            type: .ECCP256,
            algorithm: .ecdsaSignatureDigestX962SHA256,
            message: digestData
          ) { signature, error in
            if let error { return settled.reject(promise, Self.mapError(error)) }
            guard let signature, !signature.isEmpty else {
              return settled.reject(promise, Self.vaultError("touch-timeout", "no signature returned"))
            }
            settled.resolve(promise, "{\"signature\":\"\(signature.hexString)\"}")
          }
          }
        }
      }
    }
    return promise
  }

  func resetPivApplication(expectedSerial: String) throws -> Promise<String> {
    try Self.requireExpectedSerial(expectedSerial)
    let promise = Promise<String>()
    let settled = SettleGuard()
    withSession(promise) { session in
      self.withExpectedSerial(session, expectedSerial, promise) {
        // YubiKit's reset blocks the PIN, then the PUK, then sends RESET. It
        // needs no verified PIN and no management-key auth. But blockPuk's
        // changeReference: helper only calls its completion when the card's
        // status word maps to a retry count >= 0 (YKFPIVSession.m:781); any
        // other word drops the completion and this promise would never settle.
        // SettleGuard only prevents a DOUBLE settle, so add a watchdog: the JS
        // side must always get an answer, and the card is already unusable by
        // the time blockPuk runs.
        let watchdog = DispatchWorkItem {
          settled.reject(promise, Self.vaultError("nfc-lost", "PIV reset did not report completion"))
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + 30, execute: watchdog)
        session.reset { error in
          watchdog.cancel()
          if let error { return settled.reject(promise, Self.mapError(error)) }
          settled.resolve(promise, "{\"ok\":true}")
        }
      }
    }
    return promise
  }

  // MARK: - YubiKey OTP (post-quantum Vault)
  //
  // Both OTP slots are programmed as HMAC-SHA1 challenge-response through the
  // OTP applet, reached by raw APDUs after a SELECT of the 7-byte AID
  // A0000005272001 (the one listed in Info.plist). YubiKit's
  // `challengeResponseSession` is NOT used: it SELECTs the 8-byte
  // A000000527200101, which Info.plist does not list, and it sends the
  // challenge unpadded (see `OtpHmacSlotConfig.challengeApdu`).

  func otpSlotState(expectedSerial: String) throws -> Promise<String> {
    try Self.requireExpectedSerial(expectedSerial)
    let promise = Promise<String>()
    withOtp(promise, expectedSerial) { _, status, placeholder, finish in
      // Status: version(3) | programming sequence(1) | touch level(2, LE).
      // The low touch-level byte holds the slot flags. Placeholder firmware
      // reports the fixed state yubikit-android reports for it.
      let flags = placeholder ? OtpSlotRules.placeholderFlags : status[status.startIndex + 4]
      finish(.success(OtpSlotRules.slotStateJson(flags: flags)))
    }
    return promise
  }

  func beginOtpEnrollment() throws -> Promise<String> {
    let promise = Promise<String>()
    // UIApplication is main-thread only.
    DispatchQueue.main.async {
      // No secrets without the hook that wipes them when the app enters the
      // background. In the background already, that notification has fired
      // and would not fire again before the next foreground, so refuse.
      Self.installOtpEnrollmentWipe()
      guard UIApplication.shared.applicationState != .background else {
        OtpEnrollment.shared.end()
        return promise.reject(withError: Self.vaultError("otp-no-enrollment", "application is in the background"))
      }
      do {
        try OtpEnrollment.shared.begin()
      } catch {
        return promise.reject(withError: Self.vaultError("driver-unavailable", "native CSPRNG failed"))
      }
      promise.resolve(withResult: "{\"ok\":true}")
    }
    return promise
  }

  func writeOtpEnrollment(expectedSerial: String) throws -> Promise<String> {
    try Self.requireExpectedSerial(expectedSerial)
    let promise = Promise<String>()
    // Private copies, taken under the enrollment lock: entering the background
    // during the exchange zeroes the live pair, and must not turn this write
    // into one of an all-zero secret. withOtp zeroes the copies when the
    // operation ends, on every path.
    let keys: OtpKeyCopies
    do {
      keys = OtpKeyCopies(try OtpEnrollment.shared.secrets())
    } catch {
      promise.reject(withError: Self.vaultError("otp-no-enrollment", "no OTP enrollment in progress"))
      return promise
    }
    // Slot 1 is written and verified before slot 2 is touched, as on
    // Android, so a slot 1 that does not take the key stops the enrollment
    // with slot 2 unchanged.
    withOtp(promise, expectedSerial, cleanup: keys.zero) { otp, status, placeholder, finish in
      self.writeAndVerifyOtpSlot(otp, slot: 1, key: keys.s1, previousStatus: status, placeholder: placeholder) { written in
        let status1: Data
        switch written {
        case .success(let value): status1 = value
        case .failure(let error): return finish(.failure(error))
        }
        self.writeAndVerifyOtpSlot(otp, slot: 2, key: keys.s2, previousStatus: status1, placeholder: placeholder) { written in
          if case .failure(let error) = written { return finish(.failure(error)) }
          finish(.success("{\"ok\":true}"))
        }
      }
    }
    return promise
  }

  func endOtpEnrollment() throws {
    OtpEnrollment.shared.end()
  }

  func otpChallenge(expectedSerial: String, challenge: String) throws -> Promise<String> {
    try Self.requireExpectedSerial(expectedSerial)
    let promise = Promise<String>()
    // Checked before any NFC exchange.
    guard challenge.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil,
          let challengeBytes = Data(hexString: challenge), challengeBytes.count == 32,
          let apdu1 = Self.otpChallengeApdu(slot: 1, challenge: challengeBytes),
          let apdu2 = Self.otpChallengeApdu(slot: 2, challenge: challengeBytes)
    else {
      promise.reject(withError: Self.vaultError("otp-bad-challenge", "OTP challenge must be 64 lowercase hex characters"))
      return promise
    }
    withOtp(promise, expectedSerial) { otp, _, _, finish in
      otp.executeCommand(apdu1) { r1, error in
        if let error { return finish(.failure(error)) }
        otp.executeCommand(apdu2) { r2, error in
          if let error { return finish(.failure(error)) }
          guard let r1, let r2, r1.count == 20, r2.count == 20 else {
            return finish(.failure(Self.vaultError("wrong-key", "OTP response was not 20 bytes per slot")))
          }
          finish(.success("{\"response\":\"\(r1.hexString)\(r2.hexString)\"}"))
        }
      }
    }
    return promise
  }

  // MARK: - Helpers

  private static func requirePivCode(_ value: String, label: String) throws {
    guard value.range(of: "^[0-9]{6,8}$", options: .regularExpression) != nil else {
      throw vaultError("template-invalid", "PIV \(label) must be 6 to 8 ASCII digits")
    }
  }

  private static func requireExpectedSerial(_ value: String) throws {
    guard value.range(of: "^[A-Za-z0-9._:-]{1,64}$", options: .regularExpression) != nil else {
      throw vaultError("template-invalid", "invalid expected YubiKey serial")
    }
  }

  /// Opens a `YKFPIVSession` on the held connection and hands it to `work`;
  /// rejects with no-key when nothing is on a reader, or maps a session-open
  /// error. `work` owns resolving/rejecting `promise` from there.
  private func withSession(_ promise: Promise<String>, _ work: @escaping (YKFPIVSession) -> Void) {
    guard let connection = activeConnection else {
      promise.reject(withError: Self.vaultError("no-key", "no YubiKey present"))
      return
    }
    connection.pivSession { session, error in
      if let error { return promise.reject(withError: Self.mapError(error)) }
      guard let session else {
        return promise.reject(withError: Self.vaultError("no-key", "could not open PIV session"))
      }
      work(session)
    }
  }

  /// Bind each command to the selected card on the same PIV session that will
  /// execute it. This remains required on iOS because the active connection can
  /// change between separate bridge calls, even though NFC normally presents
  /// only one token at a time.
  private func withExpectedSerial(
    _ session: YKFPIVSession,
    _ expectedSerial: String,
    _ promise: Promise<String>,
    _ next: @escaping () -> Void
  ) {
    session.getSerialNumber { serial, error in
      if let error { return promise.reject(withError: Self.mapError(error)) }
      let actual = String(serial)
      guard actual == expectedSerial else {
        return promise.reject(withError: Self.vaultError(
          "serial-mismatch", "presented key \(actual), expected \(expectedSerial)"))
      }
      next()
    }
  }

  /// PIV object ids used by ykman for PIN-protected management keys.
  private static let pivmanDataId: UInt32 = 0x5FFF00
  private static let pivmanProtectedDataId: UInt32 = 0x5FC109

  private static func defaultKeyType(_ session: YKFPIVSession) -> YKFPIVManagementKeyType {
    let version = session.version
    let fw57 = version.major > 5 || (version.major == 5 && version.minor >= 7)
    // 4.4: these are class factory methods on YKFPIVManagementKeyType, so call
    // them (they are not enum cases).
    return fw57 ? .aes192() : .tripleDES()
  }

  /// Authenticate the firmware-default management key. A refusal is a custom
  /// key this caller cannot administer: `mgmt-key-custom`.
  private func authenticateFactoryKey(
    _ session: YKFPIVSession,
    _ promise: Promise<String>,
    _ next: @escaping () -> Void
  ) {
    session.authenticate(withManagementKey: Self.defaultManagementKey, type: Self.defaultKeyType(session)) { error in
      if error != nil {
        return promise.reject(withError: Self.vaultError("mgmt-key-custom", "default management key rejected"))
      }
      next()
    }
  }

  /// Authenticate for `generateVaultKey`. `pin` nil: the factory key. `pin` set:
  /// VERIFY it, then use the PIN-protected key stored on the card (ykman format),
  /// falling back to the factory key when none is stored or the stored one is
  /// stale (an interrupted `protectManagementKey`).
  private func authenticateForGeneration(
    _ session: YKFPIVSession,
    pin: String?,
    _ promise: Promise<String>,
    _ next: @escaping () -> Void
  ) {
    guard let pin else {
      authenticateFactoryKey(session, promise, next)
      return
    }
    let settled = SettleGuard()
    let unavailable = {
      settled.reject(promise, Self.vaultError(
        "mgmt-key-unavailable", "this YubiKey has no PIN-protected management key"))
    }
    let factory: () -> Void = {
      session.authenticate(withManagementKey: Self.defaultManagementKey, type: Self.defaultKeyType(session)) { error in
        if error != nil { return unavailable() }
        next()
      }
    }
    Self.verifyPinGated(session, pin: pin, settled, promise) {
      self.getDataObject(Self.pivmanDataId) { dataResult in
        guard case .success(let pivmanOpt) = dataResult, let pivman = pivmanOpt,
              let flags = Self.tlvChildren(pivman, outer: 0x80)?.first(where: { $0.tag == 0x81 })?.value.first,
              flags & 0x02 != 0 else {
          if case .failure(let error) = dataResult { return settled.reject(promise, Self.mapError(error)) }
          return factory()
        }
        self.getDataObject(Self.pivmanProtectedDataId) { protectedResult in
          guard case .success(let protectedOpt) = protectedResult, let protectedData = protectedOpt,
                var stored = Self.tlvChildren(protectedData, outer: 0x88)?.first(where: { $0.tag == 0x89 })?.value,
                !stored.isEmpty else {
            if case .failure(let error) = protectedResult { return settled.reject(promise, Self.mapError(error)) }
            return factory()
          }
          session.getManagementKeyMetadata { meta, _ in
            let type = meta?.keyType ?? Self.defaultKeyType(session)
            session.authenticate(withManagementKey: stored, type: type) { error in
              stored.resetBytes(in: 0..<stored.count)
              if error != nil { return factory() }
              next()
            }
          }
        }
      }
    }
  }

  // MARK: - PIV data objects (raw APDUs, ykman pivman format)

  /// Length of a BER-TLV length field at `index`. Returns (value, bytes used).
  private static func berLength(_ bytes: Data, _ index: Int) -> (Int, Int)? {
    guard index < bytes.count else { return nil }
    let first = bytes[bytes.startIndex + index]
    if first < 0x80 { return (Int(first), 1) }
    let count = Int(first & 0x7F)
    guard count > 0, count <= 3, index + 1 + count <= bytes.count else { return nil }
    var value = 0
    for k in 0..<count { value = (value << 8) | Int(bytes[bytes.startIndex + index + 1 + k]) }
    return (value, 1 + count)
  }

  private static func berEncode(_ length: Int) -> Data {
    if length < 0x80 { return Data([UInt8(length)]) }
    if length <= 0xFF { return Data([0x81, UInt8(length)]) }
    return Data([0x82, UInt8(length >> 8), UInt8(length & 0xFF)])
  }

  /// Single-byte-tag TLV list of `bytes`, or nil when malformed.
  private static func parseTlvs(_ bytes: Data) -> [(tag: UInt8, value: Data)]? {
    var out: [(tag: UInt8, value: Data)] = []
    var i = 0
    while i < bytes.count {
      let tag = bytes[bytes.startIndex + i]
      i += 1
      guard let (length, used) = berLength(bytes, i) else { return nil }
      i += used
      guard i + length <= bytes.count else { return nil }
      out.append((tag, bytes.subdata(in: (bytes.startIndex + i)..<(bytes.startIndex + i + length))))
      i += length
    }
    return out
  }

  /// Children of the single top-level TLV `outer`, or nil when absent/malformed.
  private static func tlvChildren(_ bytes: Data, outer: UInt8) -> [(tag: UInt8, value: Data)]? {
    guard let top = parseTlvs(bytes), top.count == 1, top[0].tag == outer else { return nil }
    return parseTlvs(top[0].value)
  }

  private static func tlv(_ tag: UInt8, _ value: Data) -> Data {
    var out = Data([tag])
    out.append(berEncode(value.count))
    out.append(value)
    return out
  }

  /// 0x5FFF00 contents with flag 0x02 ORed into tag 0x81. Tag 0x82 (a
  /// PIN-derived key's salt) is dropped: ykman treats a stored key and a
  /// derived key as exclusive, and Android drops it too. Other tags are kept.
  /// An absent or unparsable object becomes `80 03 81 01 02`.
  private static func pivmanDataWithProtectedFlag(_ existing: Data?) -> Data {
    var children = existing.flatMap { tlvChildren($0, outer: 0x80) } ?? []
    children.removeAll { $0.tag == 0x82 }
    if let idx = children.firstIndex(where: { $0.tag == 0x81 }), !children[idx].value.isEmpty {
      var value = children[idx].value
      value[value.startIndex] |= 0x02
      children[idx] = (0x81, value)
    } else {
      children.removeAll { $0.tag == 0x81 }
      children.insert((0x81, Data([0x02])), at: 0)
    }
    var inner = Data()
    for child in children { inner.append(tlv(child.tag, child.value)) }
    return tlv(0x80, inner)
  }

  private static func isMissingObject(_ error: Error) -> Bool {
    let ns = error as NSError
    return ns.domain == YKFSessionErrorDomain && (ns.code == 0x6A82 || ns.code == 0x6A88)
  }

  /// GET DATA. `.success(nil)` means the object does not exist (SW 6A82).
  private func getDataObject(_ id: UInt32, _ completion: @escaping (Result<Data?, Error>) -> Void) {
    let payload = Data([0x5C, 0x03, UInt8((id >> 16) & 0xFF), UInt8((id >> 8) & 0xFF), UInt8(id & 0xFF)])
    guard let interface = activeConnection?.smartCardInterface,
          let apdu = YKFAPDU(cla: 0x00, ins: 0xCB, p1: 0x3F, p2: 0xFF, data: payload, type: .extended)
    else {
      completion(.failure(Self.vaultError("driver-unavailable", "no smart card interface for PIV data")))
      return
    }
    interface.executeCommand(apdu) { data, error in
      if let error {
        if Self.isMissingObject(error) { return completion(.success(nil)) }
        return completion(.failure(error))
      }
      guard let data, !data.isEmpty else { return completion(.success(nil)) }
      guard data[data.startIndex] == 0x53, let (length, used) = Self.berLength(data, 1),
            1 + used + length <= data.count else {
        return completion(.failure(Self.vaultError("wrong-key", "malformed PIV data object")))
      }
      let start = data.startIndex + 1 + used
      completion(.success(data.subdata(in: start..<(start + length))))
    }
  }

  /// PUT DATA with `contents` wrapped as `5C 03 <id> 53 <len> <contents>`.
  private func putDataObject(_ id: UInt32, _ contents: Data, _ completion: @escaping (Error?) -> Void) {
    var payload = Data([0x5C, 0x03, UInt8((id >> 16) & 0xFF), UInt8((id >> 8) & 0xFF), UInt8(id & 0xFF), 0x53])
    payload.append(Self.berEncode(contents.count))
    payload.append(contents)
    guard let interface = activeConnection?.smartCardInterface,
          let apdu = YKFAPDU(cla: 0x00, ins: 0xDB, p1: 0x3F, p2: 0xFF, data: payload, type: .extended)
    else {
      payload.resetBytes(in: 0..<payload.count)
      completion(Self.vaultError("driver-unavailable", "no smart card interface for PIV data"))
      return
    }
    interface.executeCommand(apdu) { _, error in
      payload.resetBytes(in: 0..<payload.count)
      completion(error)
    }
  }

  /// Walk retired slots, then (`includeAuth`) authentication slots. Retired occupancy is collected.
  /// An occupied authentication slot rejects. Ambiguous reads count as occupied.
  private func surveyUserSlots(
    _ session: YKFPIVSession,
    includeAuth: Bool,
    index: Int,
    occupiedRetired: [UInt],
    promise: Promise<String>,
    _ done: @escaping ([UInt]) -> Void
  ) {
    let retired = Array(UInt(0x82)...UInt(0x95))
    let auth: [UInt] = includeAuth ? [0x9a, 0x9c, 0x9d, 0x9e] : []
    let slots = retired + auth
    guard index < slots.count else {
      done(occupiedRetired)
      return
    }
    let rawSlot = slots[index]
    guard YKFPIVSlot(rawValue: rawSlot) != nil else {
      promise.reject(withError: Self.vaultError("slot-occupied", "could not address PIV slot"))
      return
    }
    readSlotOccupancy(session, slot: rawSlot) { occupancy in
      let retiredSlot = VaultPivSlot.isRetired(rawSlot)
      if occupancy != .empty {
        if !retiredSlot {
          promise.reject(withError: Self.vaultError(
            "slot-occupied", "PIV slot 0x\(String(rawSlot, radix: 16)) is occupied"))
          return
        }
        self.surveyUserSlots(
          session, includeAuth: includeAuth, index: index + 1, occupiedRetired: occupiedRetired + [rawSlot],
          promise: promise, done)
        return
      }
      self.surveyUserSlots(
        session, includeAuth: includeAuth, index: index + 1, occupiedRetired: occupiedRetired, promise: promise, done)
    }
  }

  /// Nil request scans 0x82...0x95 for the first provably empty slot.
  /// An explicit slot is overwritten only when `replaceOccupied` is set.
  /// Nil + replace keeps historical slot 0x82.
  private func selectGenerationSlot(
    _ session: YKFPIVSession,
    requested: Double?,
    replaceOccupied: Bool,
    index: Int,
    promise: Promise<String>,
    _ done: @escaping (UInt) -> Void
  ) {
    if requested != nil || replaceOccupied {
      let rawSlot: UInt
      do {
        rawSlot = try requested == nil ? VaultPivSlot.defaultSlot : VaultPivSlot.resolve(requested)
      } catch {
        promise.reject(withError: error)
        return
      }
      readSlotOccupancy(session, slot: rawSlot) { occupancy in
        if occupancy != .empty && !replaceOccupied {
          promise.reject(withError: Self.vaultError(
            "slot-occupied", "PIV slot 0x\(String(rawSlot, radix: 16)) is occupied"))
          return
        }
        done(rawSlot)
      }
      return
    }
    let slots = Array(UInt(0x82)...UInt(0x95))
    guard index < slots.count else {
      promise.reject(withError: Self.vaultError(
        "no-free-vault-slot", "Every retired PIV slot 0x82–0x95 already holds a key"))
      return
    }
    let rawSlot = slots[index]
    readSlotOccupancy(session, slot: rawSlot) { occupancy in
      if occupancy == .empty {
        done(rawSlot)
      } else {
        self.selectGenerationSlot(
          session, requested: nil, replaceOccupied: false, index: index + 1, promise: promise, done)
      }
    }
  }

  /// Same-session check that the slot's attested point is the enrolled key.
  private func requireMatchingPoint(
    _ session: YKFPIVSession,
    slot: YKFPIVSlot,
    rawSlot: UInt,
    expected: String?,
    promise: Promise<String>,
    _ next: @escaping () -> Void
  ) {
    guard let expected, !expected.isEmpty else {
      next()
      return
    }
    session.attestKey(in: slot) { certificate, error in
      if let error {
        let ns = error as NSError
        if ns.code == 0x6A88 {
          promise.reject(withError: Self.vaultError("no-key", "No key in slot 0x\(String(rawSlot, radix: 16))"))
          return
        }
        promise.reject(withError: Self.mapError(error))
        return
      }
      guard let certificate, let key = SecCertificateCopyKey(certificate),
            let point = Self.secKeyToSec1(key), Self.pointsMatch(point, expected) else {
        promise.reject(withError: Self.vaultError(
          "wrong-key", "slot 0x\(String(rawSlot, radix: 16)) public key does not match the enrolled key"))
        return
      }
      next()
    }
  }

  private static func slotNumber(_ slot: Variant_NullType_Double?) -> Double? {
    guard let slot else { return nil }
    if case .second(let value) = slot { return value }
    return nil
  }

  private static func nullableString(_ value: Variant_NullType_String?) -> String? {
    guard let value else { return nil }
    if case .second(let text) = value { return text }
    return nil
  }

  private static func pointsMatch(_ uncompressed: Data, _ expectedHex: String) -> Bool {
    let expected = expectedHex.lowercased().replacingOccurrences(of: "0x", with: "")
    let raw = uncompressed.hexString.lowercased()
    if expected == raw { return true }
    guard uncompressed.count == 65, uncompressed.first == 0x04 else { return false }
    let y = uncompressed.last ?? 0
    let prefix: UInt8 = (y & 1) == 1 ? 0x03 : 0x02
    var compressed = Data([prefix])
    compressed.append(uncompressed.subdata(in: 1..<33))
    return expected == compressed.hexString.lowercased()
  }

  /// GENERATE ASYMMETRIC KEYPAIR with the PIN and touch policies actually applied.
  ///
  /// YubiKit 4.4's `generateKeyInSlot:type:pinPolicy:touchPolicy:` validates both
  /// policies and then never encodes them: it builds the 0xAC container with the
  /// algorithm TLV alone (YKFPIVSession.m:263-267, while `putKeyInSlot` at
  /// :388-391 does send tags 0xAA/0xAB). The card therefore applies its own
  /// defaults for a retired slot — PIN-once and touch-NEVER.
  ///
  /// Measured on a YubiKey 5C NFC, firmware 5.8.0: a key generated through
  /// YubiKit attests 1.3.6.1.4.1.41482.3.8 = `02 01`, while the SAME card
  /// generated with `ykman --pin-policy once --touch-policy cached` attests
  /// `02 03`. A vault key that signs without a touch is precisely what this app
  /// must never create, and `verifyGeneratedVaultKey` correctly refused every
  /// key YubiKit produced — so the APDU is built here instead.
  private func generateVaultKeyPair(
    _ session: YKFPIVSession,
    slot rawSlot: UInt,
    _ completion: @escaping (Result<Data, Error>) -> Void
  ) {
    // 0xAC { 0x80 alg, 0xAA pinPolicy, 0xAB touchPolicy } — each value one byte.
    let body = Data([
      0x80, 0x01, UInt8(YKFPIVKeyType.ECCP256.rawValue),
      0xAA, 0x01, UInt8(YKFPIVPinPolicy.once.rawValue),
      0xAB, 0x01, UInt8(YKFPIVTouchPolicy.cached.rawValue)
    ])
    var payload = Data([0xAC, UInt8(body.count)])
    payload.append(body)
    guard let interface = activeConnection?.smartCardInterface,
          let apdu = YKFAPDU(cla: 0x00, ins: 0x47, p1: 0x00, p2: UInt8(rawSlot), data: payload, type: .extended)
    else {
      completion(.failure(Self.vaultError("driver-unavailable", "no smart card interface for key generation")))
      return
    }
    // Generation is slow on-card; YubiKit uses 120s for the same command.
    interface.executeCommand(apdu, timeout: 120.0) { data, error in
      if let error { return completion(.failure(Self.mapError(error))) }
      guard let data, let point = Self.eccPointFromGenerateResponse(data) else {
        return completion(.failure(Self.vaultError("wrong-key", "key generation returned no usable public point")))
      }
      completion(.success(point))
    }
  }

  /// Pull the uncompressed EC point (TLV 0x86) out of a GENERATE response,
  /// which wraps it in 0x7F49. Walked rather than scanned: 0x86 can occur
  /// inside the key bytes themselves.
  private static func eccPointFromGenerateResponse(_ data: Data) -> Data? {
    func readLength(_ bytes: Data, _ i: inout Int) -> Int? {
      guard i < bytes.count else { return nil }
      let first = bytes[bytes.startIndex + i]
      i += 1
      if first < 0x80 { return Int(first) }
      let count = Int(first & 0x7F)
      guard count > 0, count <= 4, i + count <= bytes.count else { return nil }
      var value = 0
      for _ in 0..<count {
        value = (value << 8) | Int(bytes[bytes.startIndex + i])
        i += 1
      }
      return value
    }
    var i = 0
    // Outer 0x7F49 carries a two-byte tag.
    guard data.count > 2, data[data.startIndex] == 0x7F, data[data.startIndex + 1] == 0x49 else { return nil }
    i = 2
    guard let outerLength = readLength(data, &i), i + outerLength <= data.count else { return nil }
    let inner = data.subdata(in: (data.startIndex + i)..<(data.startIndex + i + outerLength))
    var j = 0
    while j < inner.count {
      let tag = inner[inner.startIndex + j]
      j += 1
      guard let length = readLength(inner, &j), j + length <= inner.count else { return nil }
      if tag == 0x86 {
        let value = inner.subdata(in: (inner.startIndex + j)..<(inner.startIndex + j + length))
        return value.count == 65 && value.first == 0x04 ? value : nil
      }
      j += length
    }
    return nil
  }

  /// Three-state answer to "does this PIV slot hold a key", asked of the card
  /// with GET METADATA (INS 0xF7) instead of inferred from another command's
  /// status word.
  ///
  /// Measured on a YubiKey 5C NFC, firmware 5.8.0: ATTEST answers an EMPTY
  /// retired slot with 0x6A80, while GET METADATA answers 0x6A88. The old rule
  /// — "only 0x6A88 from ATTEST proves empty" — therefore read every empty slot
  /// on 5.7.4+ firmware as occupied, and no modern YubiKey could enrol.
  ///
  /// FAILS CLOSED. Only the card's explicit REFERENCE DATA NOT FOUND reports
  /// empty, and only when it arrived as a YubiKit session error: YKFSessionError
  /// passes the raw 16-bit status word through as its `code`, but a CoreNFC or
  /// Foundation error could carry 27272 by coincidence, and reading that as
  /// "empty" is the one direction that fails OPEN. Every other outcome —
  /// another status word, a transport fault, a firmware without GET METADATA —
  /// reports `.indeterminate`, which both callers treat as occupied.
  private func readSlotOccupancy(
    _ session: YKFPIVSession,
    slot rawSlot: UInt,
    _ completion: @escaping (SlotOccupancy) -> Void
  ) {
    // GET METADATA is firmware 5.3+. Below it the card answers INS-not-supported
    // and every remaining way to ask is an inference, so refuse to guess.
    guard session.features.metadata.isSupported(bySession: session) else {
      completion(.indeterminate)
      return
    }
    guard let interface = activeConnection?.smartCardInterface,
          let apdu = YKFAPDU(cla: 0x00, ins: 0xF7, p1: 0x00, p2: UInt8(rawSlot), data: Data(), type: .short)
    else {
      completion(.indeterminate)
      return
    }
    interface.executeCommand(apdu) { data, error in
      if let error {
        let ns = error as NSError
        completion(ns.domain == YKFSessionErrorDomain && ns.code == 0x6A88 ? .empty : .indeterminate)
        return
      }
      // A metadata body means the slot has a key. An empty body proves nothing.
      completion((data?.isEmpty ?? true) ? .indeterminate : .occupied)
    }
  }

  private func requireFactoryAttestation(
    _ session: YKFPIVSession,
    _ expectedSerial: String,
    _ promise: Promise<String>,
    _ next: @escaping (SecCertificate) -> Void
  ) {
    guard let slot = YKFPIVSlot(rawValue: 0xf9) else {
      promise.reject(withError: Self.vaultError("attestation-invalid", "factory attestation slot unavailable"))
      return
    }
    session.getCertificateIn(slot) { certificate, error in
      guard error == nil, let certificate else {
        promise.reject(withError: Self.vaultError("attestation-invalid", "factory attestation certificate is missing"))
        return
      }
      do {
        let authorities = try Self.attestationAuthorities.get()
        try YubicoPivAttestation.verifyFactoryCertificate(
          certificate,
          expectedSerial: expectedSerial,
          authorities: authorities
        )
      } catch {
        // Carry WHICH check failed. verifyFactoryCertificate has four distinct
        // rejection reasons (unknown critical extension, serial mismatch,
        // validity window, unknown issuer) and collapsing them into one string
        // cost a full device-debugging session: the real answer was "no device
        // serial on F9", invisible behind this catch.
        let reason = (error as? YubicoPivAttestation.VerificationError)?.errorDescription ?? "\(error)"
        promise.reject(withError: Self.vaultError(
          "attestation-invalid", "factory attestation certificate is not trusted: \(reason)"))
        return
      }
      next(certificate)
    }
  }

  /// The PIN gate shared by signing operations: verify `pin` on `session`, rejecting a failure through
  /// `settled`, and run `next` only on success.
  ///
  /// The retry count MUST be read from the completion's first argument, not
  /// inferred from the error. YubiKit does not surface the card's 0x63Cx
  /// status word here — it swallows it and hands back its own NSError
  /// (YKFPIVErrorDomain, InvalidPin = 5 / PinLocked = 6), which `mapError`'s
  /// status-word cases cannot recognise and would fold into `wrong-key`,
  /// losing the count. What the block DOES carry (YKFPIVSession.m:594-619,
  /// and the header's "retries left or -1 if an error occured") is:
  ///   > 0  wrong PIN, that many attempts remain
  ///   == 0 PIN blocked
  ///   == -1 neither — a transport/APDU fault, which mapError does classify.
  /// The detail strings are byte-identical to the Android side's
  /// (`pin-invalid:retries=N` / `pin-locked:no attempts remaining`) so
  /// vaultErrorFromNative's /retries=(\d+)/ populates VaultError.retriesLeft
  /// identically on both platforms.
  private static func verifyPinGated(
    _ session: YKFPIVSession,
    pin: String,
    _ settled: SettleGuard,
    _ promise: Promise<String>,
    _ next: @escaping () -> Void
  ) {
    session.verifyPin(pin) { retries, error in
      if let error {
        if retries > 0 {
          return settled.reject(promise, vaultError("pin-invalid", "retries=\(retries)"))
        }
        if retries == 0 {
          return settled.reject(promise, vaultError("pin-locked", "no attempts remaining"))
        }
        return settled.reject(promise, mapError(error))
      }
      next()
    }
  }

  private static func vaultError(_ code: String, _ detail: String) -> NSError {
    NSError(domain: "YubiKeyPiv", code: 1,
            userInfo: [NSLocalizedDescriptionKey: "VAULT_ERR:\(code):\(detail)"])
  }

  /// Best-effort translation of a YubiKit error to a VAULT_ERR code.
  ///
  /// NOTE: YubiKit surfaces smart-card faults as NSErrors whose `code` is often
  /// the raw APDU status word; the exact domains/codes are version-sensitive
  /// and should be re-checked on-device. Anything unrecognised falls through to
  /// wrong-key so a failure is never silently swallowed.
  private static func mapError(_ error: Error) -> NSError {
    let ns = error as NSError
    // Already one of ours (e.g. nested through withSession) — pass through.
    if ns.domain == "YubiKeyPiv" { return ns }
    switch ns.code {
    case 0x6983: return vaultError("pin-locked", "authentication method blocked")
    case 0x63C0...0x63CF: // 0x63Cx = PIN verify failed, x = retries left
      return vaultError("pin-invalid", "retries=\(ns.code & 0x0F)")
    // Only REFERENCE DATA NOT FOUND proves an empty slot. INCORRECT DATA
    // (0x6a80) can also mean an occupied slot with an algorithm mismatch.
    case 0x6A88: return vaultError("no-key", "reference data not found")
    case 0x6A80: return vaultError("wrong-key", "incorrect data or parameters")
    case 0x6982, 0x6985: return vaultError("touch-timeout", "conditions of use not satisfied")
    default:
      let desc = ns.localizedDescription.lowercased()
      if desc.contains("touch") || desc.contains("timeout") {
        return vaultError("touch-timeout", ns.localizedDescription)
      }
      if desc.contains("no connection") || desc.contains("disconnect") || desc.contains("removed") {
        return vaultError("key-removed-mid-op", ns.localizedDescription)
      }
      return vaultError("wrong-key", ns.localizedDescription)
    }
  }

  /// EC public `SecKey` -> SEC1 uncompressed hex (0x04 || X || Y). Security's
  /// external representation for an EC public key IS ANSI X9.63 uncompressed,
  /// so this is a straight export + hex encode.
  private static func secKeyToSec1(_ key: SecKey) -> Data? {
    var error: Unmanaged<CFError>?
    guard let data = SecKeyCopyExternalRepresentation(key, &error) as Data?,
          data.count == 65, data.first == 0x04 else { return nil }
    return data
  }

  private static func secKeyToSec1Hex(_ key: SecKey) -> String? {
    secKeyToSec1(key)?.hexString
  }

  /// What the card said about a slot. `.indeterminate` is never "probably
  /// empty": every caller treats it as occupied.
  private enum SlotOccupancy { case occupied, empty, indeterminate }

  // MARK: - OTP helpers

  /// The OTP counterpart of `withSession` + `withExpectedSerial`, on ONE
  /// connection captured here: read the serial through PIV exactly as the PIV
  /// methods do, check it, and only then SELECT the OTP applet and hand its
  /// interface, its 6-byte status and the placeholder-firmware decision to
  /// `work`.
  ///
  /// `placeholder` is decided from the firmware version the PIV applet
  /// reports (`session.version`), never from the OTP status, which on that
  /// firmware is itself the placeholder; and for NFC only, as yubikit-android
  /// decides it. On that firmware the OTP status is not to be read.
  ///
  /// Every path settles a private inner promise, and settling it runs
  /// `cleanup` once before `promise` settles. That covers the synchronous
  /// no-key path, every YubiKit error, and a YubiKit completion that never
  /// fires (Nitro rejects a Promise released while pending). OTP errors go
  /// through `mapOtpError`, never the PIV `mapError`; the serial read in
  /// `withExpectedSerial` keeps the PIV mapping, as the PIV methods have it.
  private func withOtp(
    _ promise: Promise<String>,
    _ expectedSerial: String,
    cleanup: @escaping () -> Void = {},
    _ work: @escaping (
      _ otp: YKFSmartCardInterface,
      _ status: Data,
      _ placeholder: Bool,
      _ finish: @escaping (Result<String, Error>) -> Void
    ) -> Void
  ) {
    let inner = Promise<String>()
    inner
      .then { value in
        cleanup()
        promise.resolve(withResult: value)
      }
      .catch { error in
        cleanup()
        // Everything this file rejects `inner` with is already a VAULT_ERR.
        // Anything else is Nitro rejecting `inner` because it was released
        // while pending: YubiKit dropped a completion, most likely because the
        // key left the field mid-exchange.
        let ns = error as NSError
        promise.reject(withError: ns.domain == "YubiKeyPiv"
          ? ns : Self.vaultError("key-removed-mid-op", "the OTP exchange ended without an answer"))
      }
    let settled = SettleGuard()
    let finish: (Result<String, Error>) -> Void = { result in
      switch result {
      case .success(let value): settled.resolve(inner, value)
      case .failure(let error): settled.reject(inner, Self.mapOtpError(error))
      }
    }
    guard let connection = activeConnection else {
      return finish(.failure(Self.vaultError("no-key", "no YubiKey present")))
    }
    connection.pivSession { session, error in
      if let error { return finish(.failure(error)) }
      guard let session else {
        return finish(.failure(Self.vaultError("no-key", "could not open PIV session")))
      }
      let version = session.version
      let placeholder = OtpSlotRules.isPlaceholderFirmware(
        major: Int(version.major), minor: Int(version.minor), micro: Int(version.micro),
        nfc: connection is YKFNFCConnection)
      // Rejects `inner` itself on a mismatch; `work` then never runs.
      self.withExpectedSerial(session, expectedSerial, inner) {
        guard let otp = connection.smartCardInterface else {
          return finish(.failure(Self.vaultError("no-key", "no smart card interface for the OTP applet")))
        }
        // executeCommand, not selectApplication: selectApplication folds every
        // unexpected status word into YubiKit error 7 (see mapOtpError).
        otp.executeCommand(YKFSelectApplicationAPDU(data: Self.otpAid)) { status, error in
          if let error { return finish(.failure(error)) }
          guard let status, status.count >= 6 else {
            return finish(.failure(Self.vaultError("wrong-key", "OTP applet returned no status")))
          }
          work(otp, status, placeholder, finish)
        }
      }
    }
  }

  /// Writes the HMAC-SHA1 configuration for `slot`, then checks with a fresh
  /// challenge that the slot holds the new key, before the caller touches the
  /// next slot. The error code follows `OtpSlotRules.writeOutcomeCode`, the
  /// same rule Android applies: a refusing status word is otp-slot-protected;
  /// a write the card answered without error but the slot did not take is
  /// otp-slot-protected when the slot was configured before, else
  /// otp-verify-failed. Succeeds with the status the write returned.
  ///
  /// On firmware with a real status (not `placeholder`) the programming
  /// sequence shows at once whether the write took; it decides only how
  /// early the slot is found not to hold the key, never the code.
  private func writeAndVerifyOtpSlot(
    _ otp: YKFSmartCardInterface,
    slot: Int,
    key: Data,
    previousStatus: Data,
    placeholder: Bool,
    _ completion: @escaping (Result<Data, Error>) -> Void
  ) {
    // Read before the write, as Android reads `configurationState` before
    // `putConfiguration`. Placeholder firmware reports both slots configured.
    let flags = placeholder ? OtpSlotRules.placeholderFlags : previousStatus[previousStatus.startIndex + 4]
    let configuredBefore = OtpSlotRules.isConfigured(flags: flags, slot: slot)
    func notTaken(_ detail: String) -> Error {
      let code = OtpSlotRules.writeOutcomeCode(
        configuredBefore: configuredBefore, refusedWithStatus: false, holdsNewKey: false) ?? "otp-verify-failed"
      return Self.vaultError(code, "OTP slot \(slot) does not hold the new key: \(detail)")
    }
    guard var config = try? OtpHmacSlotConfig.apdu(slot: slot, key: key) else {
      return completion(.failure(Self.vaultError("template-invalid", "could not build the OTP slot \(slot) configuration")))
    }
    // The configuration holds the key. YubiKit gets it as an NSData over our
    // own buffer and copies it into its APDU; our buffer is zeroed as soon as
    // the APDU exists. YubiKit's copy is out of reach (as yubikit's is on Android).
    let apdu: YKFAPDU? = config.data.withUnsafeMutableBytes { raw in
      defer { _ = raw.initializeMemory(as: UInt8.self, repeating: 0) }
      let borrowed = NSData(bytesNoCopy: raw.baseAddress!, length: raw.count, freeWhenDone: false)
      return YKFAPDU(cla: 0x00, ins: 0x01, p1: config.p1, p2: 0x00, data: borrowed as Data, type: .short)
    }
    guard let apdu else {
      return completion(.failure(Self.vaultError("template-invalid", "could not build the OTP slot \(slot) APDU")))
    }
    otp.executeCommand(apdu) { response, error in
      if let error {
        if let sw = Self.statusWord(error), OtpSlotRules.protectedStatusWords.contains(sw) {
          let code = OtpSlotRules.writeOutcomeCode(
            configuredBefore: configuredBefore, refusedWithStatus: true, holdsNewKey: false) ?? "otp-slot-protected"
          return completion(.failure(Self.vaultError(
            code, "OTP slot \(slot) refused the write: apdu 0x\(String(sw, radix: 16))")))
        }
        return completion(.failure(error))
      }
      let status = response ?? Data()
      // Placeholder firmware's write status is the placeholder too, and is
      // not read (yubikit-android does not parse it either).
      if !placeholder {
        guard status.count >= 6 else {
          return completion(.failure(Self.vaultError("otp-verify-failed", "OTP slot \(slot) write returned no status")))
        }
        let before = previousStatus[previousStatus.startIndex + 3]
        let after = status[status.startIndex + 3]
        guard after == before &+ 1 else {
          return completion(.failure(notTaken("programming sequence \(before) to \(after)")))
        }
      }
      self.verifyOtpSlot(otp, slot: slot, key: key) { verified in
        switch verified {
        case .holdsKey: completion(.success(status))
        case .notHeld(let detail): completion(.failure(notTaken(detail)))
        case .failed(let error): completion(.failure(error))
        }
      }
    }
  }

  private enum OtpVerifyResult {
    case holdsKey
    /// A different HMAC, a wrong-length answer or a card status word.
    case notHeld(String)
    /// The exchange itself failed (connection lost, CSPRNG): not about the slot.
    case failed(Error)
  }

  /// Sends a fresh random 32-byte challenge to `slot` and compares the answer
  /// with HMAC-SHA1 of `key` in constant time.
  private func verifyOtpSlot(
    _ otp: YKFSmartCardInterface,
    slot: Int,
    key: Data,
    _ completion: @escaping (OtpVerifyResult) -> Void
  ) {
    var challenge = Data(count: 32)
    let status = challenge.withUnsafeMutableBytes { bytes in
      SecRandomCopyBytes(kSecRandomDefault, bytes.count, bytes.baseAddress!)
    }
    guard status == errSecSuccess else {
      return completion(.failed(Self.vaultError("driver-unavailable", "native CSPRNG failed")))
    }
    guard let apdu = Self.otpChallengeApdu(slot: slot, challenge: challenge) else {
      return completion(.failed(Self.vaultError("otp-verify-failed", "could not build the OTP slot \(slot) challenge")))
    }
    var expected = Self.hmacSha1(key: key, message: challenge)
    otp.executeCommand(apdu) { response, error in
      var actual = response ?? Data()
      defer {
        Self.zero(&expected)
        Self.zero(&actual)
      }
      if let error {
        if let sw = Self.statusWord(error) {
          return completion(.notHeld("challenge drew apdu 0x\(String(sw, radix: 16))"))
        }
        return completion(.failed(error))
      }
      guard Self.constantTimeEqual(expected, actual) else {
        return completion(.notHeld(actual.count == 20 ? "a different HMAC" : "a \(actual.count)-byte answer"))
      }
      completion(.holdsKey)
    }
  }

  /// INS 0x01 to the OTP applet. P1 and the 64-byte padded data come from
  /// `OtpHmacSlotConfig.challengeApdu`, pinned against yubikit-android's padding.
  private static func otpChallengeApdu(slot: Int, challenge: Data) -> YKFAPDU? {
    guard let built = try? OtpHmacSlotConfig.challengeApdu(slot: slot, challenge: challenge) else { return nil }
    return YKFAPDU(cla: 0x00, ins: 0x01, p1: built.p1, p2: 0x00, data: built.data, type: .short)
  }

  private static func hmacSha1(key: Data, message: Data) -> Data {
    var out = Data(count: Int(CC_SHA1_DIGEST_LENGTH))
    out.withUnsafeMutableBytes { o in
      key.withUnsafeBytes { k in
        message.withUnsafeBytes { m in
          CCHmac(CCHmacAlgorithm(kCCHmacAlgSHA1), k.baseAddress, k.count, m.baseAddress, m.count, o.baseAddress)
        }
      }
    }
    return out
  }

  private static func constantTimeEqual(_ a: Data, _ b: Data) -> Bool {
    guard a.count == b.count, !a.isEmpty else { return false }
    var diff: UInt8 = 0
    for (x, y) in zip(a, b) { diff |= x ^ y }
    return diff == 0
  }

  fileprivate static func zero(_ data: inout Data) {
    data.withUnsafeMutableBytes { raw in
      _ = raw.initializeMemory(as: UInt8.self, repeating: 0)
    }
  }

  /// The raw card status word of a YubiKit smart-card error, if it is one.
  private static func statusWord(_ error: Error) -> Int? {
    let ns = error as NSError
    guard ns.domain == YKFSessionErrorDomain, ns.code >= 0x6000, ns.code <= 0xFFFF else { return nil }
    return ns.code
  }

  /// OTP errors to VAULT_ERR codes. Kept apart from `mapError`, whose PIV rules
  /// read 0x6982/0x6985 as a missed touch: OTP slots here never need a touch.
  /// Unknown status words keep their hex in the detail.
  private static func mapOtpError(_ error: Error) -> NSError {
    let ns = error as NSError
    if ns.domain == "YubiKeyPiv" { return ns }
    if let sw = statusWord(error) {
      return vaultError("wrong-key", "OTP apdu 0x\(String(sw, radix: 16))")
    }
    if ns.domain == YKFSessionErrorDomain {
      switch ns.code {
      case 6:  // YKFSessionErrorConnectionLost
        return vaultError("key-removed-mid-op", ns.localizedDescription)
      case 7:
        // YubiKit 4.4.1 gives NoConnection AND UnexpectedStatusCode the value
        // 7, and both the description "Connection is not found.". The OTP
        // SELECT goes through executeCommand so its status word arrives as
        // itself; a 7 left over (the PIV SELECT in pivSession) is ambiguous,
        // so it is not reported as a removal.
        return vaultError("wrong-key", "YubiKit error 7: no connection, or an unexpected status on SELECT")
      default:
        break
      }
    }
    let desc = ns.localizedDescription.lowercased()
    if desc.contains("disconnect") || desc.contains("removed") || desc.contains("connection lost") {
      return vaultError("key-removed-mid-op", ns.localizedDescription)
    }
    return vaultError("wrong-key", ns.localizedDescription)
  }

  private static var otpEnrollmentWipe: NSObjectProtocol?

  /// Zero the OTP enrollment when the app enters the background. Not on
  /// willResignActive: the CoreNFC scan sheet makes the app resign active, and
  /// must not end an enrollment before its write. Main thread only; installed
  /// once per process, before the first secrets exist.
  private static func installOtpEnrollmentWipe() {
    dispatchPrecondition(condition: .onQueue(.main))
    if otpEnrollmentWipe != nil { return }
    otpEnrollmentWipe = NotificationCenter.default.addObserver(
      forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: nil
    ) { _ in
      OtpEnrollment.shared.end()
    }
  }

  private static let otpAid = Data([0xA0, 0x00, 0x00, 0x05, 0x27, 0x20, 0x01])

  /// Firmware-default PIV management key (0x0102…08 ×3, 24 bytes).
  private static let defaultManagementKey = Data([
    0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
    0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08,
    0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08
  ])
}

// MARK: - OTP secret copies

/// One write's private copies of S1 and S2, held by reference so every
/// closure of the exchange reads the same buffers and `zero()` clears them in
/// place.
private final class OtpKeyCopies {
  private(set) var s1: Data
  private(set) var s2: Data

  init(_ pair: (Data, Data)) {
    s1 = pair.0
    s2 = pair.1
  }

  func zero() {
    HybridYubiKeyPiv.zero(&s1)
    HybridYubiKeyPiv.zero(&s2)
  }
}

// MARK: - Settle guard

/// Defense in depth against any native callback firing twice. YubiKit 4.4.1
/// fixes the known signWithKeyInSlot double-completion defect, but a duplicate
/// completion must never settle a Nitro Promise twice.
private final class SettleGuard {
  private var settled = false
  private let lock = NSLock()

  private func claim() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    if settled { return false }
    settled = true
    return true
  }

  func resolve(_ promise: Promise<String>, _ value: String) {
    if claim() { promise.resolve(withResult: value) }
  }

  func reject(_ promise: Promise<String>, _ error: Error) {
    if claim() { promise.reject(withError: error) }
  }
}

// MARK: - Discovery delegate

/// YKFManagerDelegate is declared `<NSObject>`, so its conformer must be an
/// NSObject — which the Nitro HybridObject is not. This lightweight NSObject
/// holds a weak back-reference and forwards every connect/disconnect to the
/// owner. The SmartCard callbacks carry no availability annotation in YubiKit
/// 4.4's protocol, so none is needed here (startSmartCardConnection, which is
/// iOS 16+, is already guarded at the call site).
private final class ConnectionDelegate: NSObject, YKFManagerDelegate {
  weak var owner: HybridYubiKeyPiv?

  func didConnectNFC(_ connection: YKFNFCConnection) {
    owner?.handleConnect(connection, "nfc")
  }
  func didDisconnectNFC(_ connection: YKFNFCConnection, error: Error?) {
    owner?.handleDisconnect(connection, "nfc")
  }
  func didConnectAccessory(_ connection: YKFAccessoryConnection) {
    owner?.handleConnect(connection, "usb")
  }
  func didDisconnectAccessory(_ connection: YKFAccessoryConnection, error: Error?) {
    owner?.handleDisconnect(connection, "usb")
  }
  func didConnectSmartCard(_ connection: YKFSmartCardConnection) {
    owner?.handleConnect(connection, "usb")
  }
  func didDisconnectSmartCard(_ connection: YKFSmartCardConnection, error: Error?) {
    owner?.handleDisconnect(connection, "usb")
  }
  // Optional in YKFManagerDelegate — but load-bearing: without these, a
  // cancelled or timed-out scan sheet is silently swallowed (YubiKitManager
  // guards the forward with respondsToSelector) and the ceremony hangs.
  func didFailConnectingNFC(_ error: Error) {
    owner?.handleConnectFailure(error, "nfc")
  }
  func didFailConnectingSmartCard(_ error: Error) {
    owner?.handleConnectFailure(error, "usb")
  }
}

// MARK: - hex

private extension Data {
  var hexString: String { map { String(format: "%02x", $0) }.joined() }

  init?(hexString: String) {
    var hex = hexString
    if hex.hasPrefix("0x") || hex.hasPrefix("0X") { hex = String(hex.dropFirst(2)) }
    guard hex.count % 2 == 0 else { return nil }
    var out = Data(capacity: hex.count / 2)
    var idx = hex.startIndex
    while idx < hex.endIndex {
      let next = hex.index(idx, offsetBy: 2)
      guard let byte = UInt8(hex[idx..<next], radix: 16) else { return nil }
      out.append(byte)
      idx = next
    }
    self = out
  }
}
