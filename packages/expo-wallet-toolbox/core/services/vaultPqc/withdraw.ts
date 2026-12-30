/**
 * Post-quantum Vault withdrawal, mirroring R1Comb's withdrawFromVault
 * (vault/transfers.ts: selectVaultInputs, createSignableVaultTx,
 * spendVaultOutputs).
 *
 * Order: select and authenticate the inputs (no tap) → build the signable
 * transaction → one tap of any enrolled key, check value first → pass 1, for
 * every input: m_i = challenge(salt_i), recompute lock_i and compare it with
 * the real script (any mismatch refuses before any signature) → pass 2, per
 * input in order: ECDSA signature from the wallet over HASH256(preimage),
 * WOTS+ signature over that ECDSA signature, unlocking script, with the seeds
 * dropped after each input (and all of them in a finally) → pool refill in the same tap when fewer than 5
 * entries remain → strict local Spend of every input → signAction.
 *
 * The value goes to the wallet's default basket only (implicit change). A
 * remainder of at least VAULT_DEPOSIT_MIN re-locks to a pool entry plus a
 * marker, signed into noSend, checked again and released with sendWith.
 *
 * One signature per WOTS+ key: every check that needs no m_i runs before
 * createAction (instructions, generation, the template, the ECDSA half of
 * each lock, one output per index), and a withdrawal refuses while a signed
 * Post-quantum spend is held (only a never-signed one is aborted). There is
 * no R1Comb-style reservation heal (freeReservedInputs): it can abort a
 * `failed` spend whose WOTS+ signatures already went to the broadcaster. A
 * createAction refusal is rethrown unchanged, as R1Comb does when nothing
 * could be freed; the caller resolves held spends with
 * resolveHeldVaultPqcWithdrawal. Nothing is aborted once signAction begins.
 * A failure before signAction aborts the action; signatures made for it never
 * leave the device.
 *
 * Unlike R1Comb's P-256 OP_PUSH_TX script, the wots-plus-rfc8391 lock puts no
 * condition on the preimage, so there is no pushTxDerCheck sequence retry.
 */
import { Beef, Hash, LockingScript, Transaction, TransactionSignature, UnlockingScript, Utils } from '@bsv/sdk'
import {
  VAULT_DEPOSIT_MIN,
  VAULT_HARD_MAX_INPUTS,
  VAULT_MAX_INPUTS,
  type VaultActionRow,
  type VaultDepositResolution,
  type VaultSpendResult,
  type VaultTransferOptions
} from '../vault/transfers'
import { VAULT_PQC_ACTION_LABEL } from '../vault/pqcLabel'
import { verifyVaultInput } from '../vault/r1comb'
import { VaultError } from '../vault/types'
import { noteLanded, vaultPqcMark } from '../vaultPay/issued'
import { planVaultPayment, VAULT_PAYMENT_LABEL, type VaultPaymentOutputs } from '../vaultPay/plan'
import type { VaultScopeToken } from '../vault/vaultStore'
import {
  buildVaultPqcPoolLock,
  requireNoHeldVaultPqcDeposit,
  VAULT_PQC_BASKET,
  vaultPqcMetaTagger,
  type VaultPqcDepositWallet
} from './deposit'
import { isVaultPqcAvailable } from '../../toolboxConfig'
import {
  buildVaultPqcLock,
  checkChallenge,
  deriveEcdsaPublicKey,
  deriveSalt,
  deriveVaultId,
  ecdsaKeyId,
  VAULT_PQC_KEY_PROTOCOL,
  wotsKeysFromM
} from './derive'
import { verifyVaultPqcMetaTag, type VaultPqcHmacWallet } from './metaAuthority'
import { deriveVaultPqcMarkerScript, vaultPqcGenerationToMoveTo } from './recovery'
import { VAULT_PQC_POOL_SIZE } from './setup'
import { vaultPqcStore, type VaultPqcMeta, type VaultPqcPoolEntry } from './store'
import { withPqcTap, type PqcTap } from './tap'
import { VAULT_PQC_LOCK_LEN, VAULT_PQC_UNLOCK_LEN, WotsPlusRfc8391, wotsPlusSign } from './template'
import {
  BROADCAST_ACTION_STATUSES,
  PENDING_ACTION_STATUSES,
  requireOnline,
  requirePrivateBackup,
  requirePqcReleased,
  requirePqcReleasedOrEnrolled,
  requireReleased,
  requireReleasedHeldTransaction,
  requireWithdrawalAmount,
  scanVaultActions,
  sameOutpoint,
  scanVaultOutputPages,
  validateSignableSpendPlan,
  withVaultMutation,
  type CreateActionResult,
  type SignableSpendInput,
  type VaultOutputSpec
} from './transferHelpers'

/** As R1Comb: a remainder re-lock is part of the withdrawal action. */
const WITHDRAW_LABELS = ['vault', 'vault-withdraw', VAULT_PQC_ACTION_LABEL]
const DESCRIPTION = 'Post-quantum Vault withdrawal'

/** Refill the pool at a tap when fewer than this many entries remain. */
const REFILL_BELOW = 5

const CI_KEYS = ['v', 'type', 'generation', 'index', 'createdAt']

/** A listed output this withdrawal will spend, with its real lock. */
interface SelectedPqcOutput extends SignableSpendInput {
  index: number
  /** The wallet's ECDSA key for (generation, index), compressed hex. */
  ecdsaPublicKey: string
}

/** A listed output left out of the transaction, with its real lock. */
interface LeftOutPqcOutput {
  outpoint: string
  index: number
  lockingScriptHex: string
  ecdsaPublicKey: string
}

interface PqcSelection {
  /** Largest first, capped. */
  selected: SelectedPqcOutput[]
  acc: number
  cappedInputs: number
  unreachable: VaultSpendResult['unreachable']
  beef: number[]
  /** Outputs of an index another listed output keeps (left out, untouched). */
  duplicates: LeftOutPqcOutput[]
  /** Outputs whose lock this wallet has already spent from another outpoint:
   * never selected; set aside once a tap proves their lock. */
  spentCopies: LeftOutPqcOutput[]
}

/** A withdrawal's result: R1Comb's, plus the outpoints it set aside. */
export type VaultPqcSpendResult = VaultSpendResult & {
  /** Copies of a spent lock relinquished from 'admin vault pqc'. */
  relinquished: string[]
}

function asHmacWallet(w: VaultPqcDepositWallet): VaultPqcHmacWallet {
  return w as unknown as VaultPqcHmacWallet
}

/** `{ v: 1, type: 'PQC', generation, index, createdAt }` exactly, or null. */
function parseInstructions(raw: string | undefined): { generation: number; index: number } | null {
  if (!raw) return null
  let ci: Record<string, unknown>
  try {
    ci = JSON.parse(raw)
  } catch {
    return null
  }
  if (
    ci === null ||
    typeof ci !== 'object' ||
    Array.isArray(ci) ||
    Object.keys(ci).length !== CI_KEYS.length ||
    !CI_KEYS.every(k => k in ci) ||
    ci.v !== 1 ||
    ci.type !== 'PQC' ||
    !Number.isSafeInteger(ci.generation) ||
    (ci.generation as number) < 1 ||
    !Number.isSafeInteger(ci.index) ||
    (ci.index as number) < 0 ||
    !Number.isSafeInteger(ci.createdAt)
  ) {
    return null
  }
  return { generation: ci.generation as number, index: ci.index as number }
}

/** The stored meta and whether its wallet-root authority tag verifies. As in
 * R1Comb, only a step that writes the store or creates a Vault output needs an
 * authentic meta: a forged one can make a plain withdrawal refuse (its locks
 * would not match), never pay anyone else. */
async function readPqcMeta(
  w: VaultPqcDepositWallet,
  admin: string,
  token: VaultScopeToken
): Promise<{ meta: VaultPqcMeta; authentic: boolean }> {
  const scope = vaultPqcStore.getScope()
  if (!scope) throw new VaultError('pqc-not-enrolled', 'Wallet post-quantum vault scope is not configured')
  const meta = await vaultPqcStore.getMeta(token)
  if (!meta) throw new VaultError('pqc-not-enrolled', 'No post-quantum vault is set up')
  const tag = await vaultPqcStore.getMetaTag(token)
  const authentic = await verifyVaultPqcMetaTag(asHmacWallet(w), admin, meta, scope, tag)
  vaultPqcStore.assertScope(token)
  return { meta, authentic }
}

/**
 * List `admin vault pqc` with the entire source transactions, authenticate
 * every output against its real source (value, template, ECDSA half), and
 * pick this generation's outputs largest first, capped. Outputs of another
 * generation are reported as unreachable. Nothing is reserved or tapped, so
 * every refusal is free. Refuses (template-invalid) an output whose index the
 * meta does not count as used and an ECDSA half that is not the wallet's key
 * for its index. Of several outputs with one index (anyone can pay a copy of a
 * published lock) only the largest goes into this transaction; the others are
 * reported as unreachable and left in the basket untouched (nothing is
 * changed before a tap). An output whose lock the wallet's spend record shows
 * spent from another outpoint (`spentLocks`, from repairHeldPqcSpends) is a
 * copy of a signed one-time key: never selected, and set aside once the tap
 * proves its lock. Identical copies of a lock this withdrawal spends are set
 * aside after its broadcast; a foreign copy after the tap proves it (see
 * FOREIGN in withdrawFromVaultPqc).
 */
async function selectVaultPqcInputs(
  w: VaultPqcDepositWallet,
  admin: string,
  meta: VaultPqcMeta,
  amount: number | 'all',
  token: VaultScopeToken,
  spentLocks: ReadonlyMap<string, ReadonlySet<string>>
): Promise<PqcSelection> {
  const cap = Math.min(VAULT_MAX_INPUTS, VAULT_HARD_MAX_INPUTS)
  const add = (current: number, value: number): number => {
    const next = current + value
    if (!Number.isSafeInteger(next))
      throw new VaultError('no-transaction', 'Vault value exceeds the safe integer range')
    return next
  }
  const unused = new Set(meta.pool.map(p => p.index))
  /** The output kept for each index: the one with the most satoshis. */
  const keptByIndex = new Map<number, LeftOutPqcOutput & { satoshis: number }>()
  const duplicates: LeftOutPqcOutput[] = []
  const spentCopies: LeftOutPqcOutput[] = []
  const candidates: { output: SelectedPqcOutput; sourceBeef: number[] }[] = []
  let listed = 0
  let total = 0
  let mine = 0
  let reachable = 0
  let otherCount = 0
  let otherSatoshis = 0

  await scanVaultOutputPages(
    w,
    admin,
    VAULT_PQC_BASKET,
    'entire transactions',
    async (rows, page) => {
      if (rows.length === 0) return
      if (!page.BEEF?.length) {
        throw new VaultError('no-transaction', 'Vault output listing did not include source transactions')
      }
      let sources: Beef
      try {
        sources = Beef.fromBinary(page.BEEF)
      } catch {
        throw new VaultError('no-transaction', 'Vault output listing returned malformed source transactions')
      }
      for (const row of rows) {
        const ci = parseInstructions(row.customInstructions)
        if (!ci) {
          throw new VaultError('template-invalid', `Post-quantum Vault output ${row.outpoint} has invalid instructions`)
        }
        const [txid, voutText] = row.outpoint.split('.')
        const vout = Number(voutText)
        const sourceTx = sources.findTxid(txid)?.tx
        const source = sourceTx?.outputs[vout]
        if (!sourceTx || !source || sourceTx.id('hex') !== txid) {
          throw new VaultError('no-transaction', `Vault output ${row.outpoint} has no authenticated source`)
        }
        if (!Number.isSafeInteger(row.satoshis) || row.satoshis <= 0 || source.satoshis !== row.satoshis) {
          throw new VaultError('no-transaction', `Vault output ${row.outpoint} disagrees with its source value`)
        }
        const bytes = source.lockingScript.toBinary()
        if (row.lockingScript && row.lockingScript.toLowerCase() !== Utils.toHex(bytes)) {
          throw new VaultError('no-transaction', `Vault output ${row.outpoint} disagrees with its source script`)
        }
        let ecdsaPublicKeyHash: number[]
        try {
          if (bytes.length !== VAULT_PQC_LOCK_LEN) throw new Error('size')
          const view = Uint8Array.from(bytes)
          ecdsaPublicKeyHash = WotsPlusRfc8391.decode({ toUint8Array: () => view } as never).ecdsaPublicKeyHash
        } catch {
          throw new VaultError('template-invalid', `Vault output ${row.outpoint} is not a Post-quantum Vault lock`)
        }
        listed++
        total = add(total, row.satoshis)
        if (ci.generation !== meta.generation) {
          otherCount++
          otherSatoshis = add(otherSatoshis, row.satoshis)
          continue
        }
        // An index the meta still offers (or never handed out) would be locked
        // to again.
        if (ci.index >= meta.nextIndex || unused.has(ci.index)) {
          throw new VaultError(
            'template-invalid',
            `Vault output ${row.outpoint} uses index ${ci.index}, which the Vault record does not count as used; recover the Vault`
          )
        }
        const ecdsaPublicKey = await deriveEcdsaPublicKey(w, admin, meta.generation, ci.index)
        vaultPqcStore.assertScope(token)
        if (
          Utils.toHex(Hash.hash160(Utils.toArray(ecdsaPublicKey, 'hex') as number[])) !==
          Utils.toHex(ecdsaPublicKeyHash)
        ) {
          throw new VaultError('template-invalid', `Vault output ${row.outpoint} is not locked to this wallet's key`)
        }
        const lockingScriptHex = Utils.toHex(bytes)
        const self: LeftOutPqcOutput = { outpoint: row.outpoint, index: ci.index, lockingScriptHex, ecdsaPublicKey }
        // This lock already signed from another outpoint: spending this copy
        // would be a second WOTS+ signature of one one-time key.
        if ([...(spentLocks.get(lockingScriptHex) ?? [])].some(o => o !== row.outpoint)) {
          spentCopies.push(self)
          otherCount++
          otherSatoshis = add(otherSatoshis, row.satoshis)
          continue
        }
        // One output per index: the smaller of two is left out. A kept
        // output that loses its place leaves the selection; the larger one
        // takes it, so the top-N loses nothing.
        const kept = keptByIndex.get(ci.index)
        if (kept) {
          if (row.satoshis <= kept.satoshis) {
            duplicates.push(self)
            otherCount++
            otherSatoshis = add(otherSatoshis, row.satoshis)
            continue
          }
          const at = candidates.findIndex(c => c.output.outpoint === kept.outpoint)
          if (at >= 0) candidates.splice(at, 1)
          duplicates.push(kept)
          mine--
          reachable -= kept.satoshis
          otherCount++
          otherSatoshis = add(otherSatoshis, kept.satoshis)
        }
        keptByIndex.set(ci.index, { ...self, satoshis: row.satoshis })
        mine++
        reachable = add(reachable, row.satoshis)

        // R1Comb's stable largest-first top-N, keeping a source proof only for
        // rows that enter it.
        let position = candidates.findIndex(c => c.output.satoshis < row.satoshis)
        if (position < 0) position = candidates.length
        if (position >= cap && candidates.length >= cap) continue
        let sourceBeef: number[]
        try {
          sourceBeef = sources.toBinaryAtomic(txid)
        } catch {
          throw new VaultError('no-transaction', `Vault output ${row.outpoint} has no complete source proof`)
        }
        candidates.splice(position, 0, {
          output: {
            outpoint: row.outpoint,
            satoshis: row.satoshis,
            lockingScript: LockingScript.fromBinary(bytes),
            index: ci.index,
            ecdsaPublicKey
          },
          sourceBeef
        })
        if (candidates.length > cap) candidates.pop()
      }
    },
    token
  )

  if (listed === 0) throw new VaultError('vault-empty', 'Vault is empty')
  if (mine === 0) {
    throw new VaultError('key-cannot-cover', 'The Post-quantum Vault outputs belong to an earlier Vault', undefined, {
      reachable: 0,
      total
    })
  }
  const merged = new Beef()
  try {
    for (const c of candidates) merged.mergeBeef(c.sourceBeef)
  } catch {
    throw new VaultError('no-transaction', 'Selected Vault inputs have malformed source proofs')
  }
  const selected = candidates.map(c => c.output)
  const acc = selected.reduce((sum, o) => add(sum, o.satoshis), 0)
  if (amount !== 'all') {
    if (amount > total) throw new VaultError('amount-exceeds-balance', 'Withdrawal exceeds vault balance')
    if (amount > reachable) {
      throw new VaultError(
        'key-cannot-cover',
        `This Vault can open ${reachable} of the ${total} satoshis listed`,
        undefined,
        { reachable, total }
      )
    }
    if (amount > acc) {
      throw new VaultError(
        'too-many-inputs',
        `Withdrawing ${amount} satoshis would need more than ${cap} vault inputs; withdraw a smaller amount first`
      )
    }
  }
  return {
    selected,
    acc,
    cappedInputs: mine - selected.length,
    unreachable: { count: otherCount, satoshis: otherSatoshis, keys: [] },
    beef: merged.toBinary(),
    duplicates: duplicates.map(({ outpoint, index, lockingScriptHex, ecdsaPublicKey }) => ({
      outpoint,
      index,
      lockingScriptHex,
      ecdsaPublicKey
    })),
    spentCopies
  }
}

/** True for the hex of a wots-plus-rfc8391 lock (any commitments). */
function isPqcLockHex(scriptHex: string | undefined): boolean {
  if (!scriptHex || scriptHex.length !== VAULT_PQC_LOCK_LEN * 2) return false
  try {
    const view = Uint8Array.from(Utils.toArray(scriptHex, 'hex') as number[])
    return WotsPlusRfc8391.isWotsPlusRfc8391({ toUint8Array: () => view } as never)
  } catch {
    return false
  }
}

/**
 * What a held 'vault-pqc' action is to the withdrawal, mirroring R1Comb's
 * isValidHeldVaultSpend:
 * - `none`: not held (or already handed to the network), or not a spend: no
 *   'vault-withdraw'/'vault-relock' label and no wots-plus-rfc8391 source;
 * - `unsigned`: unsigned, no txid, a reference, and 1 to VAULT_HARD_MAX_INPUTS
 *   inputs that all spend wots-plus-rfc8391 locks. Never signed, so no WOTS+
 *   signature left the device and it may be aborted;
 * - `signed`: the same shape held in `nosend` with a txid. Its WOTS+
 *   signatures may already be out (a failed or interrupted sendWith): it is
 *   never aborted, only re-sent with its own signed bytes;
 * - `unrecognised`: any other held spend. Nothing touches it.
 */
type HeldPqcSpend = 'none' | 'unsigned' | 'signed' | 'unrecognised'

function classifyHeldPqcSpend(action: VaultActionRow): HeldPqcSpend {
  if (!PENDING_ACTION_STATUSES.has(action.status) || BROADCAST_ACTION_STATUSES.has(action.status)) return 'none'
  const labels = new Set(action.labels ?? [])
  const inputs = action.inputs ?? []
  const spendsPqc = inputs.some(i => isPqcLockHex(i.sourceLockingScript))
  if (!labels.has('vault-withdraw') && !labels.has('vault-relock') && !spendsPqc) return 'none'
  if (!action.reference || inputs.length === 0 || inputs.length > VAULT_HARD_MAX_INPUTS) return 'unrecognised'
  for (const input of inputs) {
    if (!input.sourceOutpoint || !/^[0-9a-fA-F]{64}[.:]\d+$/.test(input.sourceOutpoint)) return 'unrecognised'
    if (!isPqcLockHex(input.sourceLockingScript)) return 'unrecognised'
  }
  if (action.status === 'unsigned' && !action.txid) return 'unsigned'
  if (action.status === 'nosend' && action.txid && /^[0-9a-fA-F]{64}$/.test(action.txid)) return 'signed'
  return 'unrecognised'
}

const HELD_SPEND_SCAN = {
  labels: [VAULT_PQC_ACTION_LABEL],
  includeLabels: true,
  includeInputs: true,
  includeInputSourceLockingScripts: true
}

/**
 * Held Post-quantum spends, before the listing: listOutputs shows only
 * spendable rows, so an output a held spend reserves is missing from it.
 * Mirrors R1Comb's inspectHiddenVaultReservations in repair mode: an
 * `unsigned` spend is aborted and its outputs come back (an index it took for
 * a remainder stays used); a `signed` or `unrecognised` one refuses
 * (`action-pending`) until resolveHeldVaultPqcWithdrawal has dealt with it.
 */
async function repairHeldPqcSpends(
  w: VaultPqcDepositWallet,
  admin: string,
  token: VaultScopeToken
): Promise<Map<string, Set<string>>> {
  const abortable: string[] = []
  let held = false
  /** wots-plus-rfc8391 lock hex → outpoints any recorded spend used it from. */
  const spentLocks = new Map<string, Set<string>>()
  await scanVaultActions(
    w,
    admin,
    HELD_SPEND_SCAN,
    action => {
      const kind = classifyHeldPqcSpend(action)
      if (kind === 'unsigned') abortable.push(action.reference!)
      else if (kind !== 'none') held = true
      // The wallet's own record of which locks were spent (signed or maybe
      // signed). A withdrawal whose inputs cannot be read fails closed: an
      // unknown input could be the signed twin of any listed output.
      const labels = new Set(action.labels ?? [])
      const isSpend = labels.has('vault-withdraw') || labels.has('vault-relock')
      for (const input of action.inputs ?? []) {
        const script = input.sourceLockingScript?.toLowerCase()
        if (isPqcLockHex(script) && input.sourceOutpoint) {
          const set = spentLocks.get(script!) ?? new Set<string>()
          set.add(sameOutpoint(input.sourceOutpoint))
          spentLocks.set(script!, set)
        } else if (isSpend && (!script || !input.sourceOutpoint)) {
          throw new VaultError(
            'no-transaction',
            'The wallet cannot show which Post-quantum Vault outputs an earlier withdrawal spent'
          )
        }
      }
    },
    token
  )
  if (held) {
    throw new VaultError(
      'action-pending',
      'A signed Post-quantum Vault withdrawal is held; resolve it before withdrawing again'
    )
  }
  for (const reference of abortable) {
    vaultPqcStore.assertScope(token)
    await w.abortAction({ reference }, admin)
    vaultPqcStore.assertScope(token)
  }
  return spentLocks
}

/** R1Comb's resolution kinds, plus `aborted` for unsigned held withdrawals. */
export type VaultPqcWithdrawalResolution = VaultDepositResolution | { kind: 'aborted'; references: string[] }

/**
 * Resolve held Post-quantum withdrawals ('vault-pqc' spends only), mirroring
 * R1Comb's resolveHeldVaultDeposit for a held spend and the abort rule of its
 * inspectHiddenVaultReservations:
 * - an `unsigned` withdrawal is aborted. A remainder index it took stays used
 *   (a gap recovery tolerates): after a crash nothing here can prove the index
 *   was never locked to;
 * - a `signed` withdrawal is never aborted. Its own signed bytes are released
 *   again with the same sendWith call withdrawFromVaultPqc uses, and the
 *   wallet must confirm exactly that txid;
 * - more than one signed held withdrawal, or any `unrecognised` one, is
 *   reported as failed (`action-pending`) before anything is aborted or sent,
 *   so the resolver never reads nothing-held while the withdrawal refuses.
 * Never throws: a failure is `{ kind: 'failed', error }`.
 */
export async function resolveHeldVaultPqcWithdrawal(
  w: VaultPqcDepositWallet,
  admin: string,
  opts?: { scopeToken?: VaultScopeToken }
): Promise<VaultPqcWithdrawalResolution> {
  let token: VaultScopeToken
  try {
    token = opts?.scopeToken ?? vaultPqcStore.captureScopeToken()
  } catch (error) {
    return { kind: 'failed', error }
  }
  return await withVaultMutation(async () => {
    try {
      vaultPqcStore.assertScope(token)
      await requirePqcReleasedOrEnrolled(token, 'Resolving a Post-quantum Vault withdrawal')
      const unsigned: string[] = []
      const signed: string[] = []
      let unrecognised = 0
      await scanVaultActions(
        w,
        admin,
        HELD_SPEND_SCAN,
        action => {
          const kind = classifyHeldPqcSpend(action)
          if (kind === 'unsigned') unsigned.push(action.reference!)
          else if (kind === 'signed') signed.push(action.txid!.toLowerCase())
          else if (kind === 'unrecognised') unrecognised++
        },
        token
      )
      vaultPqcStore.assertScope(token)
      if (unrecognised > 0) {
        throw new VaultError('action-pending', 'A held Post-quantum Vault withdrawal could not be verified')
      }
      if (signed.length > 1) {
        throw new VaultError(
          'action-pending',
          'Multiple signed Post-quantum Vault withdrawals need manual reconciliation'
        )
      }
      for (const reference of unsigned) {
        vaultPqcStore.assertScope(token)
        await w.abortAction({ reference }, admin)
        vaultPqcStore.assertScope(token)
      }
      if (signed.length === 1) {
        const txid = signed[0]
        vaultPqcStore.assertScope(token)
        const released = await w.createAction(
          { description: `Broadcast ${DESCRIPTION}`, options: { sendWith: [txid] } },
          admin
        )
        vaultPqcStore.assertScope(token)
        requireReleasedHeldTransaction(released, txid, DESCRIPTION)
        const status = released.sendWithResults?.find(r => r.txid?.toLowerCase() === txid)?.status
        return { kind: status === 'unproven' ? 'already-known' : 'broadcast' }
      }
      if (unsigned.length > 0) return { kind: 'aborted', references: unsigned }
      return { kind: 'nothing-held' }
    } catch (error) {
      return { kind: 'failed', error }
    }
  })
}

/** Salts for the indices that bring the pool back to VAULT_PQC_POOL_SIZE,
 * contiguous from nextIndex. Derived before a tap so the tap only answers.
 * Also used by chain recovery (recovery.ts) for the recovered Vault's pool. */
export async function vaultPqcRefillSaltsFor(
  w: VaultPqcDepositWallet,
  admin: string,
  meta: VaultPqcMeta
): Promise<{ index: number; salt: string }[]> {
  const salts: { index: number; salt: string }[] = []
  for (let k = 0; k < VAULT_PQC_POOL_SIZE - meta.pool.length; k++) {
    const index = meta.nextIndex + k
    salts.push({ index, salt: Utils.toHex(await deriveSalt(w, admin, meta.vaultId, index)) })
  }
  return salts
}

/** In a tap: the WOTS+ public-key hash for each salt. Only the hash is kept. */
export async function vaultPqcAnswerRefill(
  tap: PqcTap,
  salts: { index: number; salt: string }[]
): Promise<VaultPqcPoolEntry[]> {
  const entries: VaultPqcPoolEntry[] = []
  for (const { index, salt } of salts) {
    const keys = wotsKeysFromM(await tap.challenge(salt))
    keys.seed.fill(0)
    keys.pubSeed.fill(0)
    entries.push({ index, wotsPublicKeyHash: Utils.toHex(WotsPlusRfc8391.wotsPublicKeyHash(keys.publicKey)) })
  }
  return entries
}

/**
 * Refill the pool to VAULT_PQC_POOL_SIZE with one tap of any enrolled key
 * (check value first). Gated as a Vault output is: release flag, mainnet,
 * and an authenticated meta. A full pool returns 0 without a tap.
 * A Vault that never used an index, in a generation that an earlier Vault of
 * this wallet used, moves to the next free generation at the same one tap:
 * same keys and secrets, new vault id, check value and pool.
 * Returns the number of entries added.
 */
export async function refillVaultPqcPool(
  w: VaultPqcDepositWallet,
  admin: string,
  reason: string,
  opts?: VaultTransferOptions
): Promise<number> {
  const token = vaultPqcStore.captureScopeToken()
  return await withVaultMutation(async () => {
    vaultPqcStore.assertScope(token)
    requireReleased(opts, token, 'Post-quantum Vault pool refill')
    const { meta, authentic } = await readPqcMeta(w, admin, token)
    if (!authentic) {
      throw new VaultError(
        'template-invalid',
        'Post-quantum Vault metadata could not be authenticated; recover the Vault before refilling'
      )
    }
    const generation = await vaultPqcGenerationToMoveTo(w, admin, meta, token)
    if (generation !== null) {
      const vaultId = await deriveVaultId(w, admin, generation)
      const salts = await vaultPqcRefillSaltsFor(w, admin, { ...meta, vaultId, nextIndex: 0, pool: [] })
      vaultPqcStore.assertScope(token)
      const { check, pool } = await withPqcTap(
        reason,
        meta.keys.map(k => k.serial),
        meta.check,
        meta.vaultId,
        async tap => ({
          check: await tap.challenge(checkChallenge(vaultId)),
          pool: await vaultPqcAnswerRefill(tap, salts)
        })
      )
      vaultPqcStore.assertScope(token)
      const next = { ...meta, vaultId, generation, check, nextIndex: pool.length, pool }
      await vaultPqcStore.moveUnusedVault(token, next, meta, vaultPqcMetaTagger(w, admin))
      return pool.length
    }
    if (meta.pool.length >= VAULT_PQC_POOL_SIZE) return 0
    const salts = await vaultPqcRefillSaltsFor(w, admin, meta)
    vaultPqcStore.assertScope(token)
    const entries = await withPqcTap(
      reason,
      meta.keys.map(k => k.serial),
      meta.check,
      meta.vaultId,
      tap => vaultPqcAnswerRefill(tap, salts)
    )
    vaultPqcStore.assertScope(token)
    await vaultPqcStore.addPoolEntries(token, entries, meta, vaultPqcMetaTagger(w, admin))
    return entries.length
  })
}

/** The wots-plus-rfc8391 preimage for one input, checked against this
 * package's own SDK (the template links another @bsv/sdk copy). */
function pqcPreimage(tx: Transaction, inputIndex: number, input: SelectedPqcOutput): number[] {
  const preimage = WotsPlusRfc8391.sighashPreimage(
    tx as never,
    inputIndex,
    input.satoshis,
    input.lockingScript as never
  )
  const txInput = tx.inputs[inputIndex]
  const own = TransactionSignature.format({
    sourceTXID: (txInput.sourceTXID ?? txInput.sourceTransaction!.id('hex')).toLowerCase(),
    sourceOutputIndex: txInput.sourceOutputIndex,
    sourceSatoshis: input.satoshis,
    transactionVersion: tx.version,
    otherInputs: tx.inputs.filter((_, i) => i !== inputIndex),
    outputs: tx.outputs,
    inputIndex,
    subscript: input.lockingScript,
    inputSequence: txInput.sequence ?? 0xffffffff,
    lockTime: tx.lockTime,
    scope: TransactionSignature.SIGHASH_ALL | TransactionSignature.SIGHASH_FORKID
  })
  if (Utils.toHex(Array.from(own)) !== Utils.toHex(Array.from(preimage))) {
    throw new VaultError('template-invalid', 'Post-quantum Vault preimage disagrees with the transaction')
  }
  return Array.from(preimage)
}

/** An 8-byte value, a script length and the script: the vault output and its marker. */
const REMAINDER_BYTES = 8 + 3 + VAULT_PQC_LOCK_LEN + 8 + 1 + 25

/** The fewest inputs that pay `payment`, its fee and, where enough is left,
 * one output back into this vault (R1Comb's selectForPayment). */
function selectForPayment(sel: PqcSelection, payment: VaultPaymentOutputs): { sel: PqcSelection; remainder: number } {
  const plan = planVaultPayment({
    values: sel.selected.map(o => o.satoshis),
    payment,
    unlockLength: VAULT_PQC_UNLOCK_LEN,
    remainderBytes: REMAINDER_BYTES,
    minRemainder: VAULT_DEPOSIT_MIN
  })
  if (!plan) {
    throw new VaultError(
      sel.cappedInputs > 0 ? 'too-many-inputs' : 'amount-exceeds-balance',
      'The vault cannot pay this amount and its fee'
    )
  }
  const selected = sel.selected.slice(0, plan.inputs)
  const all = Beef.fromBinary(sel.beef)
  const beef = new Beef()
  for (const o of selected) beef.mergeBeef(all.toBinaryAtomic(o.outpoint.slice(0, 64)))
  return {
    remainder: plan.remainder,
    sel: {
      ...sel,
      selected,
      acc: selected.reduce((sum, o) => sum + o.satoshis, 0),
      cappedInputs: sel.cappedInputs + sel.selected.length - selected.length,
      beef: beef.toBinary()
    }
  }
}

/**
 * Withdraw from the Post-quantum Vault with one tap of any enrolled key.
 * `amount: 'all'` withdraws everything one transaction can carry; untouched
 * outputs are reported as `cappedInputs`, outputs of an earlier Vault as
 * `unreachable` (without keys: a Post-quantum Vault has one key set).
 */
export async function withdrawFromVaultPqc(
  w: VaultPqcDepositWallet,
  admin: string,
  amount: number | 'all',
  reason: string,
  opts?: VaultTransferOptions
): Promise<VaultPqcSpendResult> {
  const token = vaultPqcStore.captureScopeToken()
  const payment = opts?.payment
  if (payment) amount = payment.total
  const what = payment ? 'Post-quantum Vault payment' : DESCRIPTION
  return await withVaultMutation(async () => {
    vaultPqcStore.assertScope(token)
    // Switched off: only an enrolled Vault's withdraw-all stays open, so a rollback never
    // strands funds. It creates no Vault output and takes no pool entry.
    const pqcAvailable = isVaultPqcAvailable(token.chain, token.profileIndex ?? 0)
    if (pqcAvailable) requirePqcReleased(token, 'Post-quantum Vault withdrawal')
    else {
      await requirePqcReleasedOrEnrolled(token, 'Post-quantum Vault withdrawal')
      if (amount !== 'all') {
        throw new VaultError('not-released', 'Only a full Post-quantum Vault withdrawal is available in this build')
      }
    }
    requireWithdrawalAmount(amount)
    // An offline user is never asked to present a key.
    await requireOnline(opts)
    vaultPqcStore.assertScope(token)
    const { meta, authentic } = await readPqcMeta(w, admin, token)
    const spentLocks = await repairHeldPqcSpends(w, admin, token)
    const listed = await selectVaultPqcInputs(w, admin, meta, amount, token, spentLocks)
    const { sel, remainder } = payment
      ? selectForPayment(listed, payment)
      : { sel: listed, remainder: amount === 'all' ? 0 : listed.acc - amount }
    const tagger = vaultPqcMetaTagger(w, admin)

    /** The stored meta as last authenticated or written here; null when the
     * stored meta did not authenticate (then nothing is written). */
    let current: VaultPqcMeta | null = authentic ? meta : null
    let taken: VaultPqcPoolEntry | undefined
    if (remainder >= VAULT_DEPOSIT_MIN) {
      // Re-locking creates a Vault output: the deposit gates apply.
      requireReleased(opts, token, 'Re-locking a Post-quantum Vault remainder')
      await requirePrivateBackup(opts, 'Re-locking a Post-quantum Vault remainder')
      vaultPqcStore.assertScope(token)
      if (!current) {
        throw new VaultError(
          'template-invalid',
          'Post-quantum Vault metadata could not be authenticated; recover the Vault or withdraw everything'
        )
      }
      await requireNoHeldVaultPqcDeposit(w, admin, token)
      if (current.pool.length === 0) {
        throw new VaultError('pqc-pool-empty', 'The post-quantum vault has no unused indices; withdraw everything')
      }
      const took = await vaultPqcStore.takePoolEntry(token, current, tagger)
      taken = took.entry
      current = took.meta
    }

    /** Copies of a signed lock relinquished from the basket by this run. */
    const relinquished: string[] = []
    const setAside = async (outpoints: string[]): Promise<void> => {
      for (const outpoint of outpoints) {
        try {
          vaultPqcStore.assertScope(token)
          await w.relinquishOutput({ basket: VAULT_PQC_BASKET, output: outpoint }, admin)
          relinquished.push(outpoint)
        } catch (err) {
          console.log('[vault-pqc] spent copy not set aside:', (err as Error)?.message)
        }
      }
    }

    let reference: string | undefined
    let actionCreated = false
    let signAttempted = false
    try {
      const outputs: VaultOutputSpec[] = payment ? [...payment.outputs] : []
      if (taken) {
        const lockingScript = await buildVaultPqcPoolLock(w, admin, meta.generation, taken)
        vaultPqcStore.assertScope(token)
        const markerScript = await deriveVaultPqcMarkerScript(w, admin, token.chain, meta.generation, taken.index)
        vaultPqcStore.assertScope(token)
        outputs.push(
          {
            satoshis: remainder,
            lockingScript: lockingScript.toHex(),
            outputDescription: 'Post-quantum Vault change',
            basket: VAULT_PQC_BASKET,
            customInstructions: JSON.stringify({
              v: 1,
              type: 'PQC',
              generation: meta.generation,
              index: taken.index,
              createdAt: meta.createdAt
            }),
            tags: ['vault']
          },
          { satoshis: 1, lockingScript: markerScript, outputDescription: 'Post-quantum Vault marker' }
        )
      }

      // Salts before the tap, so the tap only answers challenges.
      const salts: string[] = []
      for (const o of sel.selected) salts.push(Utils.toHex(await deriveSalt(w, admin, meta.vaultId, o.index)))
      const copySalts: string[] = []
      for (const o of sel.spentCopies) {
        copySalts.push(Utils.toHex(await deriveSalt(w, admin, meta.vaultId, o.index)))
      }
      const refillSalts =
        pqcAvailable && current && current.pool.length < REFILL_BELOW
          ? await vaultPqcRefillSaltsFor(w, admin, current)
          : []
      vaultPqcStore.assertScope(token)

      // ── build ─────────────────────────────────────────────────────────
      const caArgs = {
        description: what,
        version: 1,
        inputs: sel.selected.map(o => ({
          outpoint: o.outpoint,
          unlockingScriptLength: VAULT_PQC_UNLOCK_LEN,
          inputDescription: what
        })),
        outputs,
        labels: payment ? [...WITHDRAW_LABELS, VAULT_PAYMENT_LABEL, ...(payment.labels ?? [])] : WITHDRAW_LABELS,
        // Required: inputs without unlocking scripts take their sources from it.
        inputBEEF: sel.beef,
        options: { randomizeOutputs: false, acceptDelayedBroadcast: false, trustSelf: 'known' }
      }
      const createOnce = async (): Promise<CreateActionResult> => {
        vaultPqcStore.assertScope(token)
        const result = await w.createAction(caArgs, admin)
        actionCreated = true
        reference = result.signableTransaction?.reference
        vaultPqcStore.assertScope(token)
        return result
      }
      // No reservation heal: a refusal (an input still reserved by a held or
      // failed spend) is rethrown as it is. Held spends are resolved with
      // resolveHeldVaultPqcWithdrawal, never aborted here.
      const created = await createOnce()
      if (!created.signableTransaction) {
        if (created.txid || created.tx) {
          throw new VaultError(
            'no-transaction',
            'createAction returned a signed transaction for vault inputs; refusing'
          )
        }
        throw new VaultError('no-transaction', 'Vault spend produced no transaction')
      }
      const tx = Transaction.fromAtomicBEEF(created.signableTransaction.tx)
      if (tx.version !== 1) {
        throw new VaultError('bad-version', `Signable transaction is version ${tx.version}; expected 1`)
      }
      validateSignableSpendPlan(tx, sel.selected, outputs, VAULT_PQC_UNLOCK_LEN)
      const prepared = sel.selected.map(o => {
        const [txid, voutText] = o.outpoint.split('.')
        const vout = Number(voutText)
        const inputIndex = tx.inputs.findIndex(
          i => (i.sourceTXID ?? i.sourceTransaction?.id('hex'))?.toLowerCase() === txid && i.sourceOutputIndex === vout
        )
        if (inputIndex < 0) {
          throw new VaultError('no-transaction', `Vault input ${o.outpoint} missing from the signable transaction`)
        }
        return { inputIndex, preimage: pqcPreimage(tx, inputIndex, o) }
      })

      // ── the tap ───────────────────────────────────────────────────────
      const { unlocks, refill, provenCopies } = await withPqcTap(
        reason,
        meta.keys.map(k => k.serial),
        meta.check,
        meta.vaultId,
        async tap => {
          // Pass 1: every input's m_i and lock recompute, before any signature.
          // The derived keys stay in memory only until pass 2 has used them.
          const derived: ReturnType<typeof wotsKeysFromM>[] = []
          const unlocks: UnlockingScript[] = []
          const provenCopies: string[] = []
          try {
            const foreign: SelectedPqcOutput[] = []
            for (let k = 0; k < sel.selected.length; k++) {
              const input = sel.selected[k]
              const keys = wotsKeysFromM(await tap.challenge(salts[k]))
              derived.push(keys)
              if (buildVaultPqcLock(input.ecdsaPublicKey, keys.publicKey).toHex() !== input.lockingScript.toHex()) {
                foreign.push(input)
              }
            }
            // Copies of a lock already spent are never inputs; the tap proves
            // their lock so they can be set aside (their key has signed).
            for (let k = 0; k < sel.spentCopies.length; k++) {
              const copy = sel.spentCopies[k]
              const keys = wotsKeysFromM(await tap.challenge(copySalts[k]))
              keys.seed.fill(0)
              keys.pubSeed.fill(0)
              if (buildVaultPqcLock(copy.ecdsaPublicKey, keys.publicKey).toHex() === copy.lockingScriptHex) {
                provenCopies.push(copy.outpoint)
              }
            }
            if (foreign.length > 0) {
              // Nothing signed. The check value matched, so these locks are
              // not this Vault's: the catch below sets them aside.
              throw new VaultError(
                'pqc-foreign-output',
                `Vault output ${foreign[0].outpoint} does not match this Vault's lock for index ${foreign[0].index}`,
                undefined,
                {
                  outpoint: foreign[0].outpoint,
                  index: foreign[0].index,
                  outpoints: foreign.map(f => f.outpoint).join(','),
                  count: foreign.length
                }
              )
            }
            // Pass 2: sign each input, then drop its seeds.
            for (let k = 0; k < sel.selected.length; k++) {
              const input = sel.selected[k]
              const keys = derived[k]
              const { preimage } = prepared[k]
              vaultPqcStore.assertScope(token)
              const { signature: der } = await w.createSignature(
                {
                  hashToDirectlySign: Hash.hash256(preimage),
                  protocolID: [...VAULT_PQC_KEY_PROTOCOL],
                  keyID: ecdsaKeyId(meta.generation, input.index),
                  counterparty: 'self'
                },
                admin
              )
              vaultPqcStore.assertScope(token)
              const ecdsaPublicKey = Utils.toArray(input.ecdsaPublicKey, 'hex') as number[]
              // Throws unless the wallet's signature verifies, so a bad signer
              // result never reaches the WOTS+ key.
              const ecdsaSignature = WotsPlusRfc8391.ecdsaChecksigSignature(der, preimage, ecdsaPublicKey)
              // The WOTS+ key signs SHA-256 of the exact pushed ECDSA signature
              // (DER and the 0x41 sighash byte), as the script checks it.
              let wotsSignature: number[]
              try {
                wotsSignature = wotsPlusSign(WotsPlusRfc8391.wotsMessage(ecdsaSignature), {
                  skSeed: keys.seed,
                  pubSeed: keys.pubSeed,
                  otsAddress: keys.otsAddress
                })
              } finally {
                keys.seed.fill(0)
                keys.pubSeed.fill(0)
              }
              const unlock = WotsPlusRfc8391.unlockingScript({
                ecdsaSignature,
                ecdsaPublicKey,
                wotsSignature,
                wotsPublicKey: keys.publicKey
              })
              // Re-wrap with this package's @bsv/sdk.
              const script = UnlockingScript.fromBinary(unlock.toBinary())
              if (script.toBinary().length > VAULT_PQC_UNLOCK_LEN) {
                throw new VaultError('template-invalid', 'Post-quantum Vault unlock exceeds its declared length')
              }
              unlocks.push(script)
            }
          } finally {
            for (const keys of derived) {
              keys.seed.fill(0)
              keys.pubSeed.fill(0)
            }
            derived.length = 0
          }
          const refill = await vaultPqcAnswerRefill(tap, refillSalts)
          return { unlocks, refill, provenCopies }
        }
      )
      vaultPqcStore.assertScope(token)
      await setAside(provenCopies)

      // The refill is public data from this tap; it stands whatever happens to
      // the spend. A failed write only leaves the pool low until the next tap.
      if (refill.length > 0 && current) {
        try {
          current = await vaultPqcStore.addPoolEntries(token, refill, current, tagger)
        } catch (err) {
          console.log('[vault-pqc] pool refill not stored:', (err as Error)?.message)
        }
      }

      // ── strict local Spend per input ──────────────────────────────────
      sel.selected.forEach((input, k) => {
        verifyVaultInput({
          tx,
          inputIndex: prepared[k].inputIndex,
          sourceSatoshis: input.satoshis,
          lockingScript: input.lockingScript,
          unlockingScript: unlocks[k]
        })
      })

      const spends: Record<number, { unlockingScript: string }> = {}
      prepared.forEach((p, k) => {
        spends[p.inputIndex] = { unlockingScript: unlocks[k].toHex() }
      })

      // PAST THE POINT OF NO ABORT: a throw from here on may follow a
      // broadcast, so neither the inputs nor the remainder's index are freed.
      vaultPqcStore.assertScope(token)
      // A payment's outputs have no basket here, but the recipient depends on
      // their exact bytes: a payment is always inspected before it is sent.
      const createsVaultOutput = Boolean(payment) || outputs.some(o => o.basket === VAULT_PQC_BASKET)
      if (payment) {
        await payment.beforeSign()
        vaultPqcStore.assertScope(token)
      }
      signAttempted = true
      payment?.onSign?.()
      const signed = await w.signAction(
        {
          reference,
          spends,
          options: createsVaultOutput ? { noSend: true } : { acceptDelayedBroadcast: false }
        },
        admin
      )
      vaultPqcStore.assertScope(token)
      let txid = signed.txid ?? (signed.tx ? Transaction.fromAtomicBEEF(signed.tx).id('hex') : undefined)
      if (!txid) throw new VaultError('no-transaction', 'Vault spend produced no transaction')
      txid = txid.toLowerCase()

      if (createsVaultOutput) {
        if (!signed.tx) {
          throw new VaultError('no-transaction', 'Held Vault spend returned no inspectable signed transaction')
        }
        const signedTx = Transaction.fromAtomicBEEF(signed.tx)
        if (signedTx.id('hex') !== txid) {
          throw new VaultError(
            'no-transaction',
            'Held Vault spend transaction ID disagrees with its signed transaction'
          )
        }
        validateSignableSpendPlan(signedTx, sel.selected, outputs, VAULT_PQC_UNLOCK_LEN)
        prepared.forEach((p, k) => {
          if (signedTx.inputs[p.inputIndex]?.unlockingScript?.toHex() !== unlocks[k].toHex()) {
            throw new VaultError('no-transaction', 'Wallet changed a verified Vault unlocking script while signing')
          }
        })
        vaultPqcStore.assertScope(token)
        const released = await w.createAction(
          { description: `Broadcast ${DESCRIPTION}`, options: { sendWith: [txid] } },
          admin
        )
        vaultPqcStore.assertScope(token)
        requireReleasedHeldTransaction(released, txid, DESCRIPTION)
      }
      // Broadcast accepted: the indices just spent have signed. Their
      // identical copies (left out above, same lock as an input pass 1
      // proved) can never be spent again. A failure here is caught on the
      // next withdrawal by the wallet's spend record (spentCopies).
      if (taken) await noteLanded(token.storageKey, vaultPqcMark(meta), taken.index)
      const spentLockHex = new Set(sel.selected.map(o => o.lockingScript.toHex()))
      await setAside(sel.duplicates.filter(d => spentLockHex.has(d.lockingScriptHex)).map(d => d.outpoint))
      return {
        txid,
        cappedInputs: sel.cappedInputs,
        unreachable: sel.unreachable,
        relinquished,
        ...(payment ? { tx: signed.tx } : {})
      }
    } catch (e) {
      if (!signAttempted) {
        // Nothing reached signAction: release the reservation. The remainder's
        // index goes back only when no action can survive that locks to it.
        let freed = !actionCreated
        if (actionCreated && reference) {
          freed = await w.abortAction({ reference }, admin).then(
            () => true,
            () => false
          )
        }
        if (freed && taken && current) {
          await vaultPqcStore.returnPoolEntry(token, taken, current, tagger).catch(err => {
            console.log('[vault-pqc] pool index not returned:', (err as Error)?.message)
          })
        }
        // FOREIGN: the tap matched the check value and rebuilt a different lock
        // for these outputs, so no key of this Vault opens them. With an
        // authenticated meta they leave the basket, so the next withdrawal
        // does not select them again. With an unauthenticated meta the
        // rebuilt locks prove nothing (its vaultId could be forged): nothing
        // is relinquished. Only once this run's own action is gone, which held
        // them.
        if (
          e instanceof VaultError &&
          e.code === 'pqc-foreign-output' &&
          authentic &&
          freed &&
          typeof e.details?.outpoints === 'string'
        ) {
          const relinquished: string[] = []
          for (const outpoint of e.details.outpoints.split(',')) {
            try {
              vaultPqcStore.assertScope(token)
              await w.relinquishOutput({ basket: VAULT_PQC_BASKET, output: outpoint }, admin)
              relinquished.push(outpoint)
            } catch (err) {
              console.log('[vault-pqc] foreign output not set aside:', (err as Error)?.message)
            }
          }
          e.details.relinquished = relinquished.join(',')
        }
      }
      throw e
    }
  })
}
