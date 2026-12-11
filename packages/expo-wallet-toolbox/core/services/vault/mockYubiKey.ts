/**
 * Software YubiKey for development and tests.
 *
 * Implements VaultDriver against in-memory P-256 keypairs — ONE RECORD PER
 * SERIAL, so a test (or the DEV present-key selector) can stand in for a
 * multi-key vault by switching serials with insertKey(). Emulates the
 * behaviours the real ceremony must survive: PIN retries and lockout per key,
 * touch timeouts, key removal mid-operation, and DER signatures exactly like
 * both real platforms (not low-S normalised).
 *
 * DEV/test only. Never bundled into a path a production user reaches.
 */
import { p256 } from '@noble/curves/nist.js'
import { Utils, Hash } from '@bsv/sdk'
import { VaultDriver, VaultOtpDriver, OtpSlotState, KeyEvent } from './driver'
import { VaultError } from './types'

type TouchBehavior = 'instant' | 'timeout'

const DEFAULT_PIN = '123456'
const DEFAULT_PUK = '12345678'
const VAULT_SLOT = 0x82
const PIV_CODE = /^[0-9]{6,8}$/

function requirePivCode(value: string, label: 'PIN' | 'PUK'): void {
  if (!PIV_CODE.test(value)) throw new VaultError('template-invalid', `PIV ${label} must be 6 to 8 ASCII digits`)
}

interface MockKeyRecord {
  priv: Uint8Array | null
  pub: string | null
  pin: string
  pinRetries: number
  pinVerified: boolean
  puk: string
  pukRetries: number
  managementProtected: boolean
  /** Explicit DEV/test simulation of the native manufacturer chain gate. */
  manufacturerAttested: boolean
  otherPivSlotOccupied: boolean
}

const freshRecord = (): MockKeyRecord => ({
  priv: null,
  pub: null,
  pin: DEFAULT_PIN,
  pinRetries: 3,
  pinVerified: false,
  puk: DEFAULT_PUK,
  pukRetries: 3,
  managementProtected: false,
  manufacturerAttested: true,
  otherPivSlotOccupied: false
})

export class MockYubiKey implements VaultDriver, VaultOtpDriver {
  private listeners = new Set<(e: KeyEvent) => void>()
  private present = false
  private serial = 'MOCK-1'
  private keys = new Map<string, MockKeyRecord>()
  private touch: TouchBehavior = 'instant'
  private lastStartMessage: string | undefined
  /** OTP slot secrets per serial. Kept apart from MockKeyRecord because a PIV
   * reset does not touch the OTP application. */
  private otpSecrets = new Map<string, { s1: number[]; s2: number[] }>()
  private otpPending: { s1: number[]; s2: number[] } | null = null
  private otpProtected = new Set<1 | 2>()

  /** The current serial's record, created on first use. */
  private record(): MockKeyRecord {
    let r = this.keys.get(this.serial)
    if (!r) {
      r = freshRecord()
      this.keys.set(this.serial, r)
    }
    return r
  }

  // ---- test controls ---------------------------------------------------
  /** Present the key with this serial (creating its record on first use). A
   * swap ends the previous session, so PIN verification resets; the record's
   * own PIN and lockout state persist like a real card's would. */
  insertKey(serial = 'MOCK-1'): void {
    if (this.present) this.record().pinVerified = false
    this.serial = serial
    this.present = true
    this.record().pinVerified = false
    this.emit({ type: 'attached', serial, transport: 'mock' })
  }

  removeKey(): void {
    if (!this.present) return
    const serial = this.serial
    this.present = false
    this.record().pinVerified = false
    this.emit({ type: 'detached', serial, transport: 'mock' })
  }

  setTouchBehavior(b: TouchBehavior): void {
    this.touch = b
  }

  /** Set the CURRENT serial's PIN. */
  setPin(pin: string): void {
    this.record().pin = pin
  }

  /** Simulate the NFC session dying before any key connected — the system
   * scan sheet being cancelled (user-cancelled) or timing out / failing to
   * present (no-key). Mirrors the real adapter's `failed:<code>` events from
   * the native didFailConnectingNFC handler. */
  failSession(code: 'user-cancelled' | 'no-key'): void {
    this.emit({ type: 'session-failed', code, transport: 'mock' })
  }

  /** Simulate a slot that already holds a key on the current serial (e.g. an
   * age-plugin-yubikey identity in retired slot 82). generateVaultKey replaces
   * it — spec D6 never adopts an existing key. */
  occupySlot(): void {
    const r = this.record()
    r.priv = p256.utils.randomSecretKey()
    r.pub = Utils.toHex(Array.from(p256.getPublicKey(r.priv, false)))
  }

  /** Simulate an unrelated certificate/key in any other user PIV slot. */
  occupyOtherPivSlot(): void {
    this.record().otherPivSlotOccupied = true
  }

  /** DEV/test only: simulate a missing, overwritten, or unknown factory F9
   * certificate. Production never gets this software driver. */
  setManufacturerAttested(attested: boolean): void {
    this.record().manufacturerAttested = attested
  }

  /** Make an OTP slot refuse to be overwritten (access code protected). */
  setOtpSlotProtected(slot: 1 | 2): void {
    this.otpProtected.add(slot)
  }

  /** Give a serial known OTP secrets (20 bytes each, hex), as a key that was
   * enrolled earlier. Needs no key present. */
  presetOtpSlots(serial: string, s1Hex: string, s2Hex: string): void {
    const s1 = Utils.toArray(s1Hex, 'hex')
    const s2 = Utils.toArray(s2Hex, 'hex')
    if (s1.length !== 20 || s2.length !== 20) throw new Error('OTP secrets must be 20 bytes')
    this.otpSecrets.set(serial, { s1, s2 })
  }

  /** The last NFC alert text passed to start(), for tests. */
  get startMessage(): string | undefined {
    return this.lastStartMessage
  }

  // ---- VaultDriver -----------------------------------------------------
  isSupported(): boolean {
    return true
  }

  /** The mock behaves like a persistent reader (insert/remove under test). */
  sessionBased = false

  start(message?: string): void {
    this.lastStartMessage = message
    // Session-based flows (NFC) call start() to open a scan session and wait
    // for the tap to connect. Simulate that: if a key is "held", emit attached
    // now. Persistent flows never rely on this (they see the key via getKeyInfo).
    if (this.sessionBased && this.present) {
      this.emit({ type: 'attached', serial: this.serial, transport: 'mock' })
    }
  }

  stop(): void {
    // Matches the real adapter's contract (driver.ts adaptNative.stop): do NOT
    // clear listeners. App subscribers (WalletContext, and the ceremony's own
    // mid-flight NFC retry/batch loop) stay subscribed across a session-based
    // transport's stop/start cycles.
  }

  onKeyEvent(cb: (e: KeyEvent) => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  async getKeyInfo(): Promise<{ serial: string; firmwareVersion: string; pinRetries: number }> {
    this.requirePresent()
    return { serial: this.serial, firmwareVersion: '5.7.1', pinRetries: this.record().pinRetries }
  }

  async verifyPin(expectedSerial: string, pin: string): Promise<{ ok: boolean; retriesLeft: number }> {
    requirePivCode(pin, 'PIN')
    this.requireExpectedSerial(expectedSerial)
    const r = this.record()
    if (r.pinRetries <= 0) throw new VaultError('pin-locked', 'PIN is blocked')
    if (pin === r.pin) {
      r.pinRetries = 3
      r.pinVerified = true
      return { ok: true, retriesLeft: 3 }
    }
    r.pinRetries -= 1
    r.pinVerified = false
    return { ok: false, retriesLeft: r.pinRetries }
  }

  async changePin(
    expectedSerial: string,
    oldPin: string,
    newPin: string
  ): Promise<{ ok: boolean; retriesLeft: number }> {
    requirePivCode(oldPin, 'PIN')
    requirePivCode(newPin, 'PIN')
    this.requireExpectedSerial(expectedSerial)
    const r = this.record()
    if (r.pinRetries <= 0) throw new VaultError('pin-locked', 'PIN is blocked')
    if (oldPin !== r.pin) {
      r.pinRetries -= 1
      throw new VaultError('pin-invalid', 'Wrong PIN', r.pinRetries)
    }
    r.pin = newPin
    r.pinRetries = 3
    return { ok: true, retriesLeft: 3 }
  }

  async changePuk(
    expectedSerial: string,
    oldPuk: string,
    newPuk: string
  ): Promise<{ ok: boolean; retriesLeft: number }> {
    requirePivCode(oldPuk, 'PUK')
    requirePivCode(newPuk, 'PUK')
    this.requireExpectedSerial(expectedSerial)
    const r = this.record()
    if (r.pukRetries <= 0) throw new VaultError('puk-locked', 'PUK is blocked')
    if (oldPuk !== r.puk) {
      r.pukRetries -= 1
      throw new VaultError('puk-invalid', 'Wrong PUK', r.pukRetries)
    }
    r.puk = newPuk
    r.pukRetries = 3
    return { ok: true, retriesLeft: 3 }
  }

  async preflightDedicatedPiv(
    expectedSerial: string,
    allowOccupiedVaultSlot = false
  ): Promise<{
    ok: true
    inspection: 'metadata'
    manufacturerAttestation: 'verified'
  }> {
    this.requireExpectedSerial(expectedSerial)
    const r = this.record()
    if (!r.manufacturerAttested) {
      throw new VaultError('attestation-invalid', 'Factory manufacturer attestation is not trusted')
    }
    if (r.managementProtected) throw new VaultError('mgmt-key-custom', 'Default management key rejected')
    if ((!allowOccupiedVaultSlot && r.priv) || r.otherPivSlotOccupied) {
      throw new VaultError('slot-occupied', 'The PIV application already contains a user key')
    }
    return { ok: true, inspection: 'metadata', manufacturerAttestation: 'verified' }
  }

  async generateVaultKey(expectedSerial: string): Promise<{
    publicKey: string
    manufacturerAttestation: 'verified'
  }> {
    this.requireExpectedSerial(expectedSerial)
    const r = this.record()
    if (r.managementProtected) throw new VaultError('mgmt-key-custom', 'Management key is protected')
    if (!r.manufacturerAttested) {
      throw new VaultError('attestation-invalid', 'Generated key manufacturer attestation failed')
    }
    r.priv = p256.utils.randomSecretKey()
    r.pub = Utils.toHex(Array.from(p256.getPublicKey(r.priv, false)))
    return { publicKey: r.pub, manufacturerAttestation: 'verified' }
  }

  async protectManagementKey(expectedSerial: string): Promise<{ ok: true }> {
    this.requireExpectedSerial(expectedSerial)
    const r = this.record()
    if (r.managementProtected) throw new VaultError('mgmt-key-custom', 'Management key is already protected')
    r.managementProtected = true
    return { ok: true }
  }

  async resetPivApplication(expectedSerial: string): Promise<{ ok: true }> {
    this.requireExpectedSerial(expectedSerial)
    // The real card blocks the PIN and PUK before RESET, so nothing here is
    // conditional on knowing either code — that is the whole point of reset.
    // A PIV application reset wipes every slot's keys/certs (0x82 included)
    // and restores the default PIN, PUK, management key and retry counters —
    // but it never touches slot F9's factory manufacturer attestation, which
    // is provisioned at manufacture time and lives outside the resettable PIV
    // application state on the real card. A counterfeit or tampered key's bad
    // attestation must survive a reset unchanged: reset cannot repair it, and
    // must not be modelled as laundering it back to trusted.
    const { manufacturerAttested } = this.record()
    this.keys.set(expectedSerial, { ...freshRecord(), manufacturerAttested })
    return { ok: true }
  }

  /** DEV/test control: drive a card away from factory state, the way a
   * YubiKey that has been used for something else arrives. */
  personalise(pin: string, puk: string): void {
    requirePivCode(pin, 'PIN')
    requirePivCode(puk, 'PUK')
    const r = this.record()
    r.pin = pin
    r.puk = puk
    r.managementProtected = true
  }

  /** DEV/test control: is this card in just-installed state? */
  isFactory(serial = this.serial): boolean {
    const r = this.keys.get(serial)
    if (!r) return false
    return (
      r.pin === DEFAULT_PIN &&
      r.puk === DEFAULT_PUK &&
      r.pinRetries === 3 &&
      r.pukRetries === 3 &&
      !r.managementProtected &&
      r.priv === null
    )
  }

  async readVaultPublicKey(expectedSerial: string): Promise<{ publicKey: string } | null> {
    this.requireExpectedSerial(expectedSerial)
    const r = this.record()
    return r.pub ? { publicKey: r.pub } : null
  }

  /** The card's own occupancy answer for slot 0x82.
   *
   * Separate from `readVaultPublicKey` because the real drivers answer it by a
   * different route — iOS attests the slot, since it cannot read a retired
   * slot's certificate and would report every 0x82 as keyless otherwise. The
   * software card has no such asymmetry, so here the two agree; the split
   * exists so a caller that needs occupancy is asking the question both
   * platforms can actually answer. */
  async isVaultSlotOccupied(expectedSerial: string): Promise<{ occupied: boolean }> {
    this.requireExpectedSerial(expectedSerial)
    return { occupied: this.record().pub !== null }
  }

  /** Software stand-in for the card's GENERAL AUTHENTICATE.
   *
   * Emits DER, exactly like both real platforms, so a DER-parsing bug cannot
   * hide behind the mock. Enforces the same 32-byte digest rule the native
   * modules do — on iOS an unrecognised algorithm constant silently signs 32
   * ZERO bytes, and on Android an over-long payload is silently truncated.
   *
   * `lowS: false` is passed explicitly: real YubiKey PIV hardware does not
   * normalise — roughly half of real signatures are high-S — and the R1C
   * script accepts both (spec §2.5). A mock that only emitted low-S could not
   * catch downstream code that mishandles a non-canonical signature.
   */
  async signEcdsa(expectedSerial: string, pin: string, digest: string): Promise<{ signature: string }> {
    this.requireExpectedSerial(expectedSerial)
    const r = this.record()
    if (!r.pinVerified) {
      if (!pin) throw new VaultError('pin-required', 'PIN required before signing')
      requirePivCode(pin, 'PIN')
      const res = await this.verifyPin(expectedSerial, pin)
      if (!res.ok) {
        if (res.retriesLeft <= 0) throw new VaultError('pin-locked', 'PIN is blocked', 0)
        throw new VaultError('pin-invalid', 'Wrong PIN', res.retriesLeft)
      }
    }
    if (!r.priv) throw new VaultError('no-key', 'No key in slot')

    const bytes = Utils.toArray(digest, 'hex')
    if (bytes.length !== 32) {
      throw new VaultError('template-invalid', `Digest must be 32 bytes, got ${bytes.length}`)
    }
    if (this.touch === 'timeout') throw new VaultError('touch-timeout', 'Touch not detected')

    const raw = p256.sign(Uint8Array.from(bytes), r.priv, { prehash: false, lowS: false })
    const der = p256.Signature.fromBytes(raw).toBytes('der')
    return { signature: Utils.toHex(Array.from(der)) }
  }

  // ---- VaultOtpDriver --------------------------------------------------
  async otpSlotState(expectedSerial: string): Promise<OtpSlotState> {
    this.requireExpectedSerial(expectedSerial)
    const configured = this.otpSecrets.has(this.serial)
    return { slot1: { configured, touch: false }, slot2: { configured, touch: false } }
  }

  async beginOtpEnrollment(): Promise<void> {
    this.otpPending = { s1: this.randomBytes(20), s2: this.randomBytes(20) }
  }

  async writeOtpEnrollment(expectedSerial: string): Promise<void> {
    this.requireExpectedSerial(expectedSerial)
    if (!this.otpPending) throw new VaultError('otp-no-enrollment', 'No OTP enrollment has begun')
    if (this.otpProtected.size > 0) throw new VaultError('otp-slot-protected', 'An OTP slot is protected')
    this.otpSecrets.set(this.serial, { s1: [...this.otpPending.s1], s2: [...this.otpPending.s2] })
  }

  endOtpEnrollment(): void {
    this.otpPending = null
  }

  async otpChallenge(expectedSerial: string, challengeHex: string): Promise<string> {
    this.requireExpectedSerial(expectedSerial)
    if (!/^[0-9a-f]{64}$/.test(challengeHex)) {
      throw new VaultError('otp-bad-challenge', 'Challenge must be 32 bytes of lowercase hex')
    }
    const secrets = this.otpSecrets.get(this.serial)
    if (!secrets) throw new VaultError('wrong-key', 'OTP slots are not configured')
    const msg = Utils.toArray(challengeHex, 'hex')
    return (
      Utils.toHex(new Hash.SHA1HMAC(secrets.s1).update(msg).digest()) +
      Utils.toHex(new Hash.SHA1HMAC(secrets.s2).update(msg).digest())
    )
  }

  // ---- internals -------------------------------------------------------
  private randomBytes(n: number): number[] {
    return Array.from(p256.utils.randomSecretKey().slice(0, n))
  }

  private requirePresent(): void {
    if (!this.present) throw new VaultError('no-key', 'No YubiKey present')
  }

  private requireExpectedSerial(expectedSerial: string): void {
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(expectedSerial)) {
      throw new VaultError('template-invalid', 'Invalid expected YubiKey serial')
    }
    this.requirePresent()
    if (this.serial !== expectedSerial) {
      throw new VaultError('serial-mismatch', `Presented key ${this.serial}, expected ${expectedSerial}`, undefined, {
        tapped: this.serial,
        chosen: expectedSerial
      })
    }
  }

  private emit(e: KeyEvent): void {
    this.listeners.forEach(cb => cb(e))
  }
}
