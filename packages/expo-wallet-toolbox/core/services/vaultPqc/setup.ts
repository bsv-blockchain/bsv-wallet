/**
 * Post-quantum Vault setup session. Native generates one OTP secret pair for
 * the session; each key gets it in its own tap, and every key must then give
 * the same check value. The tap that completes the set also answers the
 * first 20 salt challenges, which become the pool. Only public data is
 * stored, and only once every key is written: a cancel or failure before
 * that leaves the store untouched (keys written so far keep the new slot
 * contents; they lock nothing).
 */
import { Utils } from '@bsv/sdk'
import { getVaultOtpDriver, type OtpSlotState } from '../vault/driver'
import { getVaultChainLookup } from '../vault/markerLookup'
import { VaultError } from '../vault/types'
import { checkChallenge, deriveSalt, deriveVaultId, wotsKeysFromM, type PqcWallet } from './derive'
import { computeVaultPqcMetaTag, type VaultPqcHmacWallet } from './metaAuthority'
import { findHighestGeneration, vaultPqcGenerationFunds, type VaultPqcScanRetry } from './recovery'
import { vaultPqcSerialRegistry } from './serialRegistry'
import { vaultPqcStore, type VaultPqcKeyRecord, type VaultPqcMeta, type VaultPqcPoolEntry } from './store'
import { withPqcTap } from './tap'
import { WotsPlusRfc8391 } from './template'
import { requirePqcReleased, requirePqcReleasedForActiveScope } from './transferHelpers'

export const VAULT_PQC_MIN_KEYS = 2
export const VAULT_PQC_MAX_KEYS = 5
export const VAULT_PQC_POOL_SIZE = 20

const SERIAL = /^[A-Za-z0-9._:-]{1,64}$/
const MAX_NICKNAME = 64

export interface VaultPqcSetupKey {
  serial: string
  nickname: string
  /** The owner agreed to replace a configured OTP slot 2 on this key. */
  overwriteSlot2: boolean
}

/**
 * Setup progress. `tap` comes before each tap: hold any key from `pending`.
 * `tap-failed` comes after a tap that failed in a way a new tap can fix
 * (key lifted, wrong key, write not verified): return `true` to tap again,
 * anything else ends setup with that error. Cancels and refusals never ask.
 */
export type VaultPqcSetupEvent =
  | { type: 'tap'; written: number; total: number; pending: string[]; attempt: number }
  | { type: 'tap-failed'; error: VaultError; written: number; total: number; pending: string[]; attempt: number }
  | { type: 'key-written'; serial: string; written: number; total: number }
  | { type: 'saving' }

export type VaultPqcSetupProgress = (event: VaultPqcSetupEvent) => unknown

export interface VaultPqcSetupOptions {
  /**
   * The owner accepts that outputs of the wallet's latest Post-quantum Vault
   * generation on chain can never be spent again. Only exactly `true` counts.
   * Without it, setup refuses (`pqc-funds-at-risk`) when that generation shows
   * an unspent output or an index the lookup could not settle: writing a new
   * OTP secret to its keys destroys the only way to spend it.
   */
  acknowledgeFundsLoss?: boolean
  /**
   * Look on chain for an earlier Post-quantum Vault of this wallet before the
   * first tap. `false` means that the owner chose to go on without the look,
   * also when a key's slot 2 is to be replaced. When it is not given, setup
   * looks only for such a key: an empty slot 2 holds no Post-quantum secret, so
   * nothing can be lost. The look sees the vaults of this wallet only, so for a
   * replaced slot the host's own warning must name other wallets and phones.
   */
  checkChain?: boolean
  /** Lookup retries of the funds check, as for scanVaultPqc. */
  scanRetry?: VaultPqcScanRetry
}

/** Tap failures a new tap can fix. */
const RETRYABLE = new Set<string>([
  'no-key',
  'nfc-lost',
  'key-removed-mid-op',
  'wrong-key',
  'serial-mismatch',
  'otp-verify-failed',
  'key-already-enrolled'
])

/** One tap of any key: its serial, its OTP slot state and whether it is in the
 * Post-quantum key registry. Writes nothing. */
export async function previewVaultPqcKey(): Promise<{ serial: string; slots: OtpSlotState; registered: boolean }> {
  requirePqcReleasedForActiveScope('Reading a Post-quantum Vault key')
  const { serial, slots } = await withPqcTap(
    'Hold your key to read it',
    [],
    null,
    '',
    async tap => ({ serial: tap.serial, slots: await tap.slotState() }),
    { anyKey: true }
  )
  return { serial, slots, registered: await vaultPqcSerialRegistry.has(serial) }
}

function validateKeys(keys: readonly VaultPqcSetupKey[]): void {
  if (!Array.isArray(keys) || keys.length < VAULT_PQC_MIN_KEYS || keys.length > VAULT_PQC_MAX_KEYS) {
    throw new VaultError(
      'template-invalid',
      `A Post-quantum Vault needs ${VAULT_PQC_MIN_KEYS} to ${VAULT_PQC_MAX_KEYS} keys`
    )
  }
  for (const k of keys) {
    if (typeof k.serial !== 'string' || !SERIAL.test(k.serial)) {
      throw new VaultError('template-invalid', 'Invalid YubiKey serial')
    }
    if (typeof k.nickname !== 'string' || k.nickname.length > MAX_NICKNAME) {
      throw new VaultError('template-invalid', 'Key nickname is too long')
    }
  }
  if (new Set(keys.map(k => k.serial)).size !== keys.length) {
    throw new VaultError('template-invalid', 'Each key can be added only once')
  }
}

/**
 * Create the wallet's Post-quantum Vault with 2 to 5 keys. Refuses before any
 * tap when a Post-quantum Vault exists (`pqc-exists`), a serial is in the
 * registry (`key-already-enrolled`), or, when it looks on chain (see
 * VaultPqcSetupOptions.checkChain), the chain shows an earlier
 * Post-quantum Vault of this wallet that may still hold funds
 * (`pqc-funds-at-risk`, see VaultPqcSetupOptions.acknowledgeFundsLoss): the
 * app should offer recovery (scanVaultPqc, verifyRecoveredVaultPqc) instead.
 * In a key's first tap, a configured slot 2 without `overwriteSlot2` is
 * refused (`slot-occupied`) before that key is written.
 */
export async function setupVaultPqc(
  w: PqcWallet & VaultPqcHmacWallet,
  admin: string,
  keys: VaultPqcSetupKey[],
  onProgress?: VaultPqcSetupProgress,
  opts?: VaultPqcSetupOptions
): Promise<VaultPqcMeta> {
  validateKeys(keys)
  const token = vaultPqcStore.captureScopeToken()
  requirePqcReleased(token, 'Post-quantum Vault setup')
  const scope = vaultPqcStore.getScope()
  if (!scope) throw new VaultError('pqc-not-enrolled', 'Wallet post-quantum vault scope is not configured')
  if ((await vaultPqcStore.getMeta(token)) !== null) {
    throw new VaultError('pqc-exists', 'This wallet already has a Post-quantum Vault')
  }
  for (const k of keys) {
    if (await vaultPqcSerialRegistry.has(k.serial)) {
      throw new VaultError('key-already-enrolled', k.serial, undefined, { serial: k.serial })
    }
  }
  const driver = getVaultOtpDriver()
  if (!driver) throw new VaultError('unsupported-platform', 'This device cannot write a key one-time password')

  const lookup = getVaultChainLookup(token.chain)
  // Every Post-quantum key has a configured slot 2, and the first tap of a key
  // refuses one without `overwriteSlot2` before any write. So without that flag
  // no earlier secret can be erased. With it, the owner agreed to the loss, and
  // an explicit `checkChain: false` is respected. The first deposit still checks
  // (vaultPqcGenerationToMoveTo), which moves the Vault if generation 1 is taken.
  const lookFirst = opts?.checkChain ?? keys.some(k => k.overwriteSlot2)
  const previous = lookFirst ? await findHighestGeneration(w, admin, lookup, token.chain) : 0
  vaultPqcStore.assertScope(token)
  // A phone restored from the recovery phrase has no meta, so nothing above
  // stops a setup over a funded Vault, and `overwriteSlot2` waives the slot
  // check. The chain is the only witness: no tap is needed to see that the
  // latest generation still holds outputs locked to this wallet's keys.
  if (previous > 0 && opts?.acknowledgeFundsLoss !== true) {
    const funds = await vaultPqcGenerationFunds(w, admin, lookup, token.chain, previous, token, opts?.scanRetry)
    vaultPqcStore.assertScope(token)
    if (funds.outputs > 0 || funds.unclear > 0) {
      throw new VaultError(
        'pqc-funds-at-risk',
        'An earlier Post-quantum Vault of this wallet may still hold funds; recover it instead of setting up a new one',
        undefined,
        { generation: previous, ...funds }
      )
    }
  }
  const generation = previous + 1
  const vaultId = await deriveVaultId(w, admin, generation)
  const checkC = checkChallenge(vaultId)
  const salts: string[] = []
  for (let i = 0; i < VAULT_PQC_POOL_SIZE; i++) salts.push(Utils.toHex(await deriveSalt(w, admin, vaultId, i)))

  const serials = keys.map(k => k.serial)
  const total = keys.length
  const written: VaultPqcKeyRecord[] = []
  /** Keys this session has tried to write: their slot 2 may hold our own write. */
  const attempted = new Set<string>()
  let check: string | null = null
  let poolResponses: string[] = []
  /** Errors that end setup even though their code is otherwise retryable. */
  const fatal = new WeakSet<object>()

  vaultPqcStore.assertScope(token)
  try {
    await driver.beginOtpEnrollment()
    let attempt = 1
    while (written.length < total) {
      const pending = serials.filter(s => !written.some(r => r.serial === s))
      await onProgress?.({ type: 'tap', written: written.length, total, pending, attempt })
      const completesSet = written.length === total - 1
      try {
        const result = await withPqcTap('Hold your key to add it', serials, null, vaultId, async tap => {
          const k = keys.find(x => x.serial === tap.serial)!
          if (written.some(r => r.serial === k.serial)) {
            throw new VaultError('key-already-enrolled', k.serial, undefined, { serial: k.serial })
          }
          if (!attempted.has(k.serial) && !k.overwriteSlot2) {
            const slots = await tap.slotState()
            if (slots.slot2.configured) {
              const err = new VaultError('slot-occupied', 'OTP slot 2 of this key is in use', undefined, {
                serial: k.serial
              })
              fatal.add(err)
              throw err
            }
          }
          attempted.add(k.serial)
          await tap.writeEnrollment()
          const keyCheck = await tap.challenge(checkC)
          if (check !== null && keyCheck !== check) {
            const err = new VaultError(
              'otp-verify-failed',
              'This key did not take the same secret as the others',
              undefined,
              {
                serial: k.serial
              }
            )
            fatal.add(err)
            throw err
          }
          const responses: string[] = []
          if (completesSet) for (const salt of salts) responses.push(await tap.challenge(salt))
          return { serial: k.serial, nickname: k.nickname, keyCheck, responses }
        })
        vaultPqcStore.assertScope(token)
        check = result.keyCheck
        written.push({ serial: result.serial, nickname: result.nickname, enrolledAt: Date.now() })
        if (completesSet) poolResponses = result.responses
        attempt = 1
        await onProgress?.({ type: 'key-written', serial: result.serial, written: written.length, total })
      } catch (err) {
        if (!(err instanceof VaultError) || fatal.has(err) || !RETRYABLE.has(err.code)) throw err
        const pendingNow = serials.filter(s => !written.some(r => r.serial === s))
        const again = await onProgress?.({
          type: 'tap-failed',
          error: err,
          written: written.length,
          total,
          pending: pendingNow,
          attempt
        })
        if (again !== true) throw err
        attempt++
      }
    }
  } finally {
    // Best effort: a failure to zero the native secret pair must not replace
    // the error that ended setup, nor fail a setup whose keys are all written.
    try {
      driver.endOtpEnrollment()
    } catch (err) {
      console.warn('[vault-pqc] endOtpEnrollment failed:', (err as Error)?.message)
    }
  }

  await onProgress?.({ type: 'saving' })
  const pool: VaultPqcPoolEntry[] = poolResponses.map((m, index) => ({
    index,
    wotsPublicKeyHash: Utils.toHex(WotsPlusRfc8391.wotsPublicKeyHash(wotsKeysFromM(m).publicKey))
  }))
  poolResponses = []
  const meta: VaultPqcMeta = {
    v: 1,
    vaultId,
    generation,
    createdAt: Date.now(),
    // In the caller's order, whatever order the keys were tapped in.
    keys: serials.map(s => written.find(r => r.serial === s)!),
    check: check!,
    nextIndex: VAULT_PQC_POOL_SIZE,
    pool
  }
  // Create-only: a Vault stored meanwhile (a recovery or another setup) is
  // never overwritten. createMeta asserts the scope and records the serials
  // once the meta is stored.
  await vaultPqcStore.createMeta(token, meta, next => computeVaultPqcMetaTag(w, admin, next, scope))
  return meta
}
