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
import { resolveVaultSlot } from './pivSlot'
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
  /** Report whether the card still has the factory PIN and management key,
   * and report retired-slot occupancy. Issues no VERIFY, so it spends no PIN
   * retry. A factory management key is also authenticated as proof.
   * Authentication slots 0x9A/0x9C/0x9D/0x9E must be empty on a card with the
   * factory PIN or management key; a card in use may hold keys there. Retired
   * slots may be occupied. `slot` null/omitted means no explicit slot; an explicit
   * occupied slot is rejected unless `allowOccupiedVaultSlot`. Native also
   * verifies the factory F9 certificate. Never mutates. */
  preflightDedicatedPiv(
    expectedSerial: string,
    allowOccupiedVaultSlot?: boolean,
    slot?: number | null
  ): Promise<{
    ok: true
    inspection: 'metadata' | 'attestation'
    manufacturerAttestation: 'verified'
    /** Retired slots that already hold a key. Absent on an older native build. */
    occupiedRetiredSlots?: number[]
    /** `default`: the card still accepts the factory management key. `custom`:
     * it does not; a later enrollment reads the key from the card behind the PIN. */
    managementKey: 'default' | 'custom'
    /** True when the card still has the factory PIN. */
    pinDefault: boolean
  }>
  /** Generate a fresh P-256 key, touch policy CACHED and PIN policy ONCE.
   * Omitted `slot` selects the first empty retired slot (0x82 on a fresh card).
   * `replaceOccupied` overwrites only that slot. Native returns only after a
   * same-session attestation binds the point to the chosen slot.
   * `pin` omitted/null authenticates the factory management key. `pin` set
   * verifies it and authenticates with the management key stored on the card
   * behind that PIN (`mgmt-key-unavailable` when the card has none). */
  generateVaultKey(
    expectedSerial: string,
    slot?: number | null,
    replaceOccupied?: boolean,
    pin?: string | null
  ): Promise<{
    publicKey: string
    manufacturerAttestation: 'verified'
    slot: number
  }>
  /**
   * First-time setup only. Replace the factory management key with native
   * CSPRNG material, stored on the card behind `pin` (ykman's PIN-protected
   * format) BEFORE the key is changed. Any phone that knows the PIN can then
   * add a key to another retired slot. The key never reaches JS.
   */
  protectManagementKey(expectedSerial: string, pin: string): Promise<{ ok: true }>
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
  readVaultPublicKey(expectedSerial: string, slot?: number | null): Promise<{ publicKey: string } | null>
  /** Whether the selected retired slot holds a key. Omitted `slot` is 0x82.
   * Answered by the card on both platforms (iOS attests the slot, Android
   * reads its metadata).
   *
   * FAILS CLOSED: only the card's explicit reference-not-found reports false.
   * An imported key, a missing attestation slot or any other status reports
   * true, because none of them prove the slot empty. */
  isVaultSlotOccupied(expectedSerial: string, slot?: number | null): Promise<{ occupied: boolean }>
  /** Sign a pre-computed 32-byte digest (64 hex chars) with the slot's P-256
   * key. Omitted `slot` is 0x82. When `expectedPublicKey` is set, the card's
   * point in that slot must match before a signature is produced. Returns a
   * DER signature as hex. TOUCH-gated, PIN-gated. */
  signEcdsa(
    expectedSerial: string,
    pin: string,
    digest: string,
    slot?: number | null,
    expectedPublicKey?: string | null
  ): Promise<{ signature: string }>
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
  preflightDedicatedPiv(expectedSerial: string, allowOccupiedVaultSlot: boolean, slot: number): Promise<string>
  generateVaultKey(expectedSerial: string, slot: number, replaceOccupied: boolean, pin: string | null): Promise<string>
  protectManagementKey(expectedSerial: string, pin: string): Promise<string>
  resetPivApplication(expectedSerial: string): Promise<string>
  readVaultPublicKey(expectedSerial: string, slot: number): Promise<string>
  isVaultSlotOccupied(expectedSerial: string, slot: number): Promise<string>
  signEcdsa(
    expectedSerial: string,
    pin: string,
    digest: string,
    slot: number,
    expectedPublicKey: string | null
  ): Promise<string>
  otpSlotState?(expectedSerial: string): Promise<string>
  beginOtpEnrollment?(): Promise<string>
  writeOtpEnrollment?(expectedSerial: string): Promise<string>
  endOtpEnrollment?(): void
  otpChallenge?(expectedSerial: string, challenge: string): Promise<string>
}

/** The native module takes 0 for "no slot given": an optional number breaks the iOS bridge. A caller's own 0 is refused. */
const nativeSlot = (slot?: number | null) => (slot == null ? 0 : resolveVaultSlot(slot))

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
    preflightDedicatedPiv: async (serial, allowOccupiedVaultSlot = false, slot) => {
      const r = await parse<Awaited<ReturnType<VaultDriver['preflightDedicatedPiv']>>>(
        native.preflightDedicatedPiv(serial, allowOccupiedVaultSlot, nativeSlot(slot))
      )
      // Fail closed on an older native build: without both answers the
      // service cannot tell a new card from one in use without a PIN VERIFY.
      if ((r.managementKey !== 'default' && r.managementKey !== 'custom') || typeof r.pinDefault !== 'boolean') {
        throw new VaultError('driver-unavailable', 'Native YubiKey module is out of date; rebuild the app')
      }
      return r
    },
    // 'cached' (spec D6): the card signs every vault input on-chain, up to
    // VAULT_INPUTS_PER_TAP digests per tap, so one touch must cover a batch —
    // the card keeps a touch valid for 15 s. 'always' would need a touch per
    // input. 'once' lets the PIN verified at session start cover the batch.
    // Null slot asks native to pick the first empty retired slot.
    generateVaultKey: async (serial, slot, replaceOccupied = false, pin = null) => {
      const generated = await parse<{
        publicKey: string
        manufacturerAttestation: 'verified'
        slot?: number
      }>(native.generateVaultKey(serial, nativeSlot(slot), replaceOccupied, pin ?? null))
      const chosen = typeof generated.slot === 'number' ? generated.slot : resolveVaultSlot(slot)
      return { ...generated, slot: chosen }
    },
    protectManagementKey: (serial, pin) => parse(native.protectManagementKey(serial, pin)),
    resetPivApplication: serial => parse(native.resetPivApplication(serial)),
    readVaultPublicKey: async (serial, slot) => {
      const r = await parse<{ publicKey: string | null }>(native.readVaultPublicKey(serial, nativeSlot(slot)))
      return r.publicKey ? { publicKey: r.publicKey } : null
    },
    // No `?? true` fallback: a native module too old to implement this would
    // report every slot empty, which is the answer that authorizes an erase.
    isVaultSlotOccupied: (serial, slot) =>
      parse<{ occupied: boolean }>(native.isVaultSlotOccupied(serial, nativeSlot(slot))),
    signEcdsa: async (serial, pin, digest, slot, expectedPublicKey) => {
      // Both native modules read an empty string as "no check". Only null or
      // undefined may skip the point check; '' is a caller bug.
      if (expectedPublicKey === '') throw new VaultError('template-invalid', 'Empty expected public key')
      return parse(native.signEcdsa(serial, pin, digest, nativeSlot(slot), expectedPublicKey ?? null))
    },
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
