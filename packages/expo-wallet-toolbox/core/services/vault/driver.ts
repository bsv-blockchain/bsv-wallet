/**
 * The single hardware surface the rest of the vault talks to.
 *
 * `VaultDriver` is deliberately declared here structurally (not imported from
 * the native package) so the entire TS layer — ceremony, service, tests —
 * compiles and runs without the `react-native-yubikey` native module resolving.
 * The real driver is a thin adapter over that module's JSON-string API; the
 * mock is a software implementation with test controls.
 *
 * Selection order: real native module > injected mock (DEV) > null. Null means
 * "no YubiKey capability on this device", and every caller treats it as such —
 * the vault UI hides, exactly like localpay's getLocalPayTransport() null path.
 */
import { VaultError, vaultErrorFromNative } from './types'

export interface KeyEvent {
  type: 'attached' | 'detached' | 'session-failed'
  serial?: string
  transport: 'usb' | 'nfc' | 'mock'
  /** session-failed only: why the session ended before any key connected.
   * 'user-cancelled' = the user dismissed the system NFC sheet; 'no-key' =
   * the session timed out or died without a key ever being presented. */
  code?: 'user-cancelled' | 'no-key'
}

export interface VaultDriver {
  isSupported(): boolean
  /** True when discovery and the selected device are owned by one ceremony.
   * Real native drivers are always session-based: iOS presents its NFC sheet;
   * Android discovers either USB or NFC for the ceremony and tears both down
   * before releasing the process-wide hardware lease. Test mocks may model a
   * persistent reader. */
  sessionBased: boolean
  /** Open discovery. `message` is the localised NFC alert text shown on the
   * iOS scan sheet for this session (spec §4.2 step 6); Android and persistent
   * test readers ignore it. */
  start(message?: string): void
  stop(): void
  onKeyEvent(cb: (e: KeyEvent) => void): () => void
  getKeyInfo(): Promise<{ serial: string; firmwareVersion: string; pinRetries: number }>
  verifyPin(expectedSerial: string, pin: string): Promise<{ ok: boolean; retriesLeft: number }>
  changePin(expectedSerial: string, oldPin: string, newPin: string): Promise<{ ok: boolean; retriesLeft: number }>
  /** Rotate the PIV unblock code. Neither value may be logged or persisted. */
  changePuk(expectedSerial: string, oldPuk: string, newPuk: string): Promise<{ ok: boolean; retriesLeft: number }>
  /** Authenticate the default management key and reject occupied user slots
   * before global PIV credentials are changed. Explicit replacement may exempt
   * only Vault slot 0x82; every other user slot remains protected. Native also verifies
   * the factory F9 certificate through the pinned production Yubico chain,
   * offline. Never mutates. */
  preflightDedicatedPiv(
    expectedSerial: string,
    allowOccupiedVaultSlot?: boolean
  ): Promise<{
    ok: true
    inspection: 'metadata' | 'attestation'
    manufacturerAttestation: 'verified'
  }>
  /** Generate a fresh P-256 key in the fixed Vault slot 0x82, with touch
   * policy CACHED and PIN policy ONCE (spec D6). Native returns only after a
   * same-session manufacturer attestation binds the exact key and policies. */
  generateVaultKey(expectedSerial: string): Promise<{
    publicKey: string
    manufacturerAttestation: 'verified'
  }>
  /**
   * Replace the factory management key with native CSPRNG material and discard
   * it. Called immediately after vault-key generation, in the same session.
   */
  protectManagementKey(expectedSerial: string): Promise<{ ok: true }>
  /** Reset the entire PIV application to factory state, destroying every key
   * and certificate in it — Vault slot 0x82 included. Both native SDKs block
   * the PIN and PUK before the RESET APDU, so the retry counters are spent
   * whatever the outcome. Never call this for a serial that is already an
   * enrolled vault key; see pivReset.ts. */
  resetPivApplication(expectedSerial: string): Promise<{ ok: true }>
  /** The Vault slot's public key, or null when none can be READ.
   *
   * Null is not proof of an empty slot. iOS cannot read a retired slot's
   * certificate at all and returns null for every 0x82, occupied or not — so
   * "is the slot empty?" must go to `isVaultSlotOccupied`, and callers here
   * only ever use a non-null result to compare against a key they already
   * hold. */
  readVaultPublicKey(expectedSerial: string): Promise<{ publicKey: string } | null>
  /** Whether the Vault slot holds a key, answered by the card on both
   * platforms (iOS attests the slot, Android reads its metadata).
   *
   * FAILS CLOSED: only the card's explicit reference-not-found reports false.
   * An imported key, a missing attestation slot or any other status reports
   * true, because none of them prove the slot empty. */
  isVaultSlotOccupied(expectedSerial: string): Promise<{ occupied: boolean }>
  /** Sign a pre-computed 32-byte digest (64 hex chars) with the slot's P-256
   * key. Returns a DER signature as hex. TOUCH-gated, PIN-gated. */
  signEcdsa(expectedSerial: string, pin: string, digest: string): Promise<{ signature: string }>
}

export interface OtpSlotState {
  slot1: { configured: boolean; touch: boolean }
  slot2: { configured: boolean; touch: boolean }
}

/** YubiKey OTP challenge-response surface for the Post-quantum Vault. The
 * secrets never cross this interface: native generates and holds them. */
export interface VaultOtpDriver {
  /** Which OTP slots hold a configuration. Serial-checked. */
  otpSlotState(expectedSerial: string): Promise<OtpSlotState>
  /** Generate a fresh secret pair in native memory. Callers MUST await this
   * before any write or end: it is asynchronous and a write racing it fails
   * with `otp-no-enrollment`. */
  beginOtpEnrollment(): Promise<void>
  /** Write the pending pair to the tapped key's two slots, then verify. Fails
   * with `otp-no-enrollment`, `otp-slot-protected` or `otp-verify-failed`. */
  writeOtpEnrollment(expectedSerial: string): Promise<void>
  /** Zero the pending pair. */
  endOtpEnrollment(): void
  /** HMAC-SHA1 on both slots over a 32-byte challenge (64 lowercase hex).
   * Returns 80 hex: HMAC1 then HMAC2. Never surfaces `touch-timeout`: it is
   * reported as `wrong-key`. */
  otpChallenge(expectedSerial: string, challengeHex: string): Promise<string>
}

/** Shape of the native Nitro module (JSON-string API). Kept local so a missing
 * package never breaks the type-check. */
interface NativeYubiKeyPiv {
  isSupported(): boolean
  startDiscovery(message: string): void
  stopDiscovery(): void
  setKeyListener(listener: (eventType: string, serial: string, transport: string) => void): void
  clearKeyListener(): void
  getKeyInfo(): Promise<string>
  verifyPin(expectedSerial: string, pin: string): Promise<string>
  changePin(expectedSerial: string, oldPin: string, newPin: string): Promise<string>
  changePuk(expectedSerial: string, oldPuk: string, newPuk: string): Promise<string>
  preflightDedicatedPiv(expectedSerial: string, allowOccupiedVaultSlot: boolean): Promise<string>
  generateVaultKey(expectedSerial: string): Promise<string>
  protectManagementKey(expectedSerial: string): Promise<string>
  resetPivApplication(expectedSerial: string): Promise<string>
  readVaultPublicKey(expectedSerial: string): Promise<string>
  isVaultSlotOccupied(expectedSerial: string): Promise<string>
  signEcdsa(expectedSerial: string, pin: string, digest: string): Promise<string>
  otpSlotState?(expectedSerial: string): Promise<string>
  beginOtpEnrollment?(): Promise<string>
  writeOtpEnrollment?(expectedSerial: string): Promise<string>
  endOtpEnrollment?(): void
  otpChallenge?(expectedSerial: string, challenge: string): Promise<string>
}

let injectedMock: VaultDriver | null = null
let nativeCache: (VaultDriver & Partial<VaultOtpDriver>) | null | undefined

/** DEV/test seam: force the mock (or clear it).
 *
 * Gated on __DEV__ here, not just in devMock.ts's wrapper, so anything with
 * JS execution in a nominally-production bundle (a modified/unofficial
 * build, or a compromised dependency) cannot call this directly to make
 * getVaultDriver() prefer a software mock over real hardware and skip native
 * attestation (reviews/vault.md F-09).
 */
export function setMockDriver(driver: VaultDriver | null): void {
  if (!__DEV__) return
  injectedMock = driver
}

/** Normalize a native key event into the driver's vocabulary.
 *
 * The native modules emit `connected` / `removed` (iOS YubiKit + Android
 * yubikit-android naming); the driver — and the mock, ceremony, and tests —
 * speak `attached` / `detached`. Only an explicit connect is an attach; an
 * explicit disconnect is a detach; anything unrecognized is treated as a
 * detach (fail-safe: a stray event relocks rather than silently keeping the
 * PKM armed). Getting this wrong makes insert read as detach and aborts the
 * in-flight ceremony as `key-removed-mid-op`.
 *
 * `failed:<code>` is the native didFailConnectingNFC path — the session died
 * BEFORE any key connected, so neither attach nor detach fits (a detach would
 * misreport it as key-removed-mid-op). `<code>` is the CoreNFC invalidation
 * code: 200 = the user pressed cancel on the system sheet, anything else
 * (201 timeout, 202/203 system faults) = no key ever presented. */
export function mapNativeKeyEvent(eventType: string, serial: string, transport: string): KeyEvent {
  const t = (transport as KeyEvent['transport']) || 'usb'
  if (eventType === 'failed' || eventType.startsWith('failed:')) {
    return {
      type: 'session-failed',
      code: eventType === 'failed:200' ? 'user-cancelled' : 'no-key',
      serial: undefined,
      transport: t
    }
  }
  const attached = eventType === 'attached' || eventType === 'connected'
  return {
    type: attached ? 'attached' : 'detached',
    serial: serial || undefined,
    transport: t
  }
}

/** Wrap the native module's JSON-string surface as a VaultDriver. */
function adaptNative(native: NativeYubiKeyPiv): VaultDriver & Partial<VaultOtpDriver> {
  const parse = async <T>(p: Promise<string>): Promise<T> => {
    try {
      return JSON.parse(await p) as T
    } catch (e) {
      throw vaultErrorFromNative(e)
    }
  }
  const listeners = new Set<(e: KeyEvent) => void>()
  return {
    isSupported: () => native.isSupported(),
    // Both native implementations scope discovery to one hardware ceremony.
    // Android listens for USB and NFC together, then synchronously tears both
    // down on stop so an NFC device object can never survive into a later run.
    sessionBased: true,
    start: (message?: string) => {
      // (Re)install the native listener each start; it forwards into the
      // persistent JS `listeners` set so app subscribers survive stop/start
      // cycles (a session-based transport starts and stops per ceremony).
      native.setKeyListener((eventType, serial, transport) => {
        const e = mapNativeKeyEvent(eventType, serial, transport)
        listeners.forEach(cb => cb(e))
      })
      try {
        native.startDiscovery(message ?? '')
      } catch (e) {
        // iOS throws VAULT_ERR:driver-unavailable when NFC reading is
        // unavailable (NFC off, or a wedged nfcd needing a device restart)
        // rather than silently not presenting the scan sheet.
        throw vaultErrorFromNative(e)
      }
    },
    stop: () => {
      native.stopDiscovery()
      native.clearKeyListener()
      // NOTE: do NOT clear `listeners` — app subscribers (WalletContext) stay
      // subscribed across ceremony sessions.
    },
    onKeyEvent: cb => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    getKeyInfo: () => parse(native.getKeyInfo()),
    verifyPin: (serial, pin) => parse(native.verifyPin(serial, pin)),
    changePin: (serial, o, n) => parse(native.changePin(serial, o, n)),
    changePuk: (serial, o, n) => parse(native.changePuk(serial, o, n)),
    preflightDedicatedPiv: (serial, allowOccupiedVaultSlot = false) =>
      parse(native.preflightDedicatedPiv(serial, allowOccupiedVaultSlot)),
    // 'cached' (spec D6): the card signs every vault input on-chain, up to
    // VAULT_INPUTS_PER_TAP digests per tap, so one touch must cover a batch —
    // the card keeps a touch valid for 15 s. 'always' would need a touch per
    // input. 'once' lets the PIN verified at session start cover the batch.
    generateVaultKey: serial => parse(native.generateVaultKey(serial)),
    protectManagementKey: serial => parse(native.protectManagementKey(serial)),
    resetPivApplication: serial => parse(native.resetPivApplication(serial)),
    readVaultPublicKey: async serial => {
      const r = await parse<{ publicKey: string | null }>(native.readVaultPublicKey(serial))
      return r.publicKey ? { publicKey: r.publicKey } : null
    },
    // No `?? true` fallback: a native module too old to implement this would
    // report every slot empty, which is the answer that authorizes an erase.
    isVaultSlotOccupied: serial => parse<{ occupied: boolean }>(native.isVaultSlotOccupied(serial)),
    signEcdsa: (serial, pin, digest) => parse(native.signEcdsa(serial, pin, digest)),
    ...adaptOtp(native)
  }
}

/** The OTP methods, present only when the native module implements all five.
 * `touch-timeout` is mapped to `wrong-key` for these calls only: OTP needs no
 * touch, so a timeout can only mean the tapped key is not the expected one. */
function adaptOtp(native: NativeYubiKeyPiv): Partial<VaultOtpDriver> {
  const { otpSlotState, beginOtpEnrollment, writeOtpEnrollment, endOtpEnrollment, otpChallenge } = native
  if (!otpSlotState || !beginOtpEnrollment || !writeOtpEnrollment || !endOtpEnrollment || !otpChallenge) return {}
  const call = async <T>(p: () => Promise<string>, pick: (o: any) => T): Promise<T> => {
    let raw: string
    try {
      raw = await p()
    } catch (e) {
      const err = vaultErrorFromNative(e)
      if (err.code === 'touch-timeout') throw new VaultError('wrong-key', err.message)
      throw err
    }
    try {
      return pick(JSON.parse(raw))
    } catch (e) {
      throw e instanceof VaultError
        ? e
        : new VaultError('driver-unavailable', 'Malformed OTP response from the YubiKey module')
    }
  }
  const flag = (o: any, name: string): { configured: boolean; touch: boolean } => {
    const s = o?.[name]
    if (!s || typeof s.configured !== 'boolean' || typeof s.touch !== 'boolean') {
      throw new VaultError('driver-unavailable', `Malformed OTP slot state: ${name}`)
    }
    return { configured: s.configured, touch: s.touch }
  }
  return {
    otpSlotState: serial =>
      call(
        () => otpSlotState.call(native, serial),
        o => ({ slot1: flag(o, 'slot1'), slot2: flag(o, 'slot2') })
      ),
    beginOtpEnrollment: () =>
      call(
        () => beginOtpEnrollment.call(native),
        () => undefined
      ),
    writeOtpEnrollment: serial =>
      call(
        () => writeOtpEnrollment.call(native, serial),
        () => undefined
      ),
    endOtpEnrollment: () => endOtpEnrollment.call(native),
    otpChallenge: (serial, challenge) =>
      call(
        () => otpChallenge.call(native, serial, challenge),
        o => {
          const r = o?.response
          if (typeof r !== 'string' || !/^[0-9a-f]{80}$/.test(r)) {
            throw new VaultError('driver-unavailable', 'OTP response is not 80 lowercase hex characters')
          }
          return r
        }
      )
  }
}

function loadNative(): (VaultDriver & Partial<VaultOtpDriver>) | null {
  if (nativeCache !== undefined) return nativeCache
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('react-native-yubikey') as { getYubiKeyPiv?: () => NativeYubiKeyPiv | null }
    const native = mod.getYubiKeyPiv?.() ?? null
    nativeCache = native ? adaptNative(native) : null
  } catch {
    nativeCache = null
  }
  return nativeCache
}

/**
 * The active driver: an injected mock if one is installed, else native, else
 * null.
 *
 * The mock wins deliberately. It is only ever installed by the DEV-gated
 * "Use mock YubiKey" toggle, and on a simulator the native module DOES
 * resolve — it simply reports isSupported() === false. Native-first therefore
 * made that toggle a no-op on exactly the device it exists for: the vault
 * screen kept saying "needs a YubiKey" with the mock switched on.
 */
export function getVaultDriver(): VaultDriver | null {
  if (injectedMock) return injectedMock
  return loadNative()
}

/** The active driver when it also offers OTP challenge-response, else null.
 * Same selection as getVaultDriver(). */
export function getVaultOtpDriver(): (VaultDriver & VaultOtpDriver) | null {
  const d = getVaultDriver() as (VaultDriver & Partial<VaultOtpDriver>) | null
  if (
    !d ||
    !d.otpSlotState ||
    !d.beginOtpEnrollment ||
    !d.writeOtpEnrollment ||
    !d.endOtpEnrollment ||
    !d.otpChallenge
  ) {
    return null
  }
  return d as VaultDriver & VaultOtpDriver
}
