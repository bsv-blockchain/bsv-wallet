/**
 * Transfer helpers for the Post-quantum Vault.
 *
 * COPIED from core/services/vault/transfers.ts (R1Comb), where they are not
 * exported: withVaultMutation, requireOnline, requireReleased,
 * defaultPrivateBackupEnabled, requirePrivateBackup,
 * requireReleasedHeldTransaction, validateDepositPlan, isStandardP2PKH,
 * scanVaultActions, PENDING_ACTION_STATUSES, BROADCAST_ACTION_STATUSES and the
 * VaultOutputSpec / CreateActionResult shapes; for the withdrawal also
 * canonicalVaultOutpoint, sameOutpoint, scanVaultOutputPages,
 * requireWithdrawalAmount, VAULT_MAX_IMPLICIT_CHANGE and
 * validateSignableVaultPlan (as validateSignableSpendPlan) with the
 * ListOutputsResult shape. Behaviour is unchanged, with these differences:
 * - validateDepositPlan pins any number of leading outputs (the Post-quantum
 *   deposit pins two: vault and marker; R1Comb pins three).
 * - withVaultMutation has its own queue, so Post-quantum operations are
 *   serialised with each other but not with R1Comb operations (they use a
 *   different basket and different metadata).
 * - scanVaultActions asserts the Post-quantum store scope, lists the
 *   'vault-pqc' label by default, and has no failed-actions pass.
 * - scanVaultOutputPages lists the basket it is given (the Post-quantum
 *   basket) and asserts the Post-quantum store scope.
 * - validateSignableSpendPlan takes the selected inputs, the explicit outputs
 *   and the unlock length (VAULT_PQC_UNLOCK_LEN) instead of an R1Comb
 *   selection, plan and R1C_UNLOCK_LEN, and also requires lockTime 0 and
 *   final input sequences (no pushTxDerCheck sequence bumps here).
 * Keep the copies in step with transfers.ts when its originals change.
 */
import { LockingScript, Transaction } from '@bsv/sdk'
import { isBackupPushEnabled } from '../../backup/preference'
import { getBackupUrl, isVaultAvailable, isVaultEnabled, isVaultPqcAvailable } from '../../toolboxConfig'
import {
  VAULT_HARD_MAX_INPUTS,
  type VaultActionRow,
  type VaultTransferOptions,
  type VaultWallet
} from '../vault/transfers'
import { VAULT_PQC_ACTION_LABEL } from '../vault/pqcLabel'
import { VaultError } from '../vault/types'
import type { VaultScopeToken } from '../vault/vaultStore'
import { vaultPqcStore } from './store'

export interface VaultOutputSpec {
  satoshis: number
  lockingScript: string
  outputDescription: string
  basket?: string
  customInstructions?: string
  tags?: string[]
}

export interface ListOutputsResult {
  outputs: {
    outpoint: string
    satoshis: number
    customInstructions?: string
    lockingScript?: string
  }[]
  totalOutputs?: number
  BEEF?: number[]
}

export interface CreateActionResult {
  txid?: string
  tx?: number[]
  signableTransaction?: { tx: number[]; reference: string }
  sendWithResults?: { txid?: string; status?: string }[]
}

let vaultMutationTail: Promise<void> = Promise.resolve()

/** Process-wide serialisation for every Post-quantum Vault operation that can
 * change its basket or metadata. */
export async function withVaultMutation<T>(work: () => Promise<T>): Promise<T> {
  let release!: () => void
  const predecessor = vaultMutationTail
  vaultMutationTail = new Promise<void>(resolve => {
    release = resolve
  })
  await predecessor
  try {
    return await work()
  } finally {
    release()
  }
}

/** Refuse a vault transfer while offline (see VaultTransferOptions.isOnline). */
export async function requireOnline(opts?: VaultTransferOptions): Promise<void> {
  if (!opts?.isOnline) return
  if (!(await opts.isOnline())) {
    throw new VaultError('requires-online', 'Vault transfers need a connection')
  }
}

/**
 * The availability gate for every path that creates a vault output: the build
 * flag (injectable), mainnet (from the operation's own scope token, not
 * injectable) and profile 0.
 */
export function requireReleased(
  opts: VaultTransferOptions | undefined,
  scopeToken: VaultScopeToken,
  what: string
): void {
  const enabled = opts?.vaultEnabled ?? isVaultEnabled
  if (!enabled()) throw new VaultError('not-released', `${what} is switched off in this build`)
  if (!isVaultAvailable(scopeToken.chain, 0)) {
    throw new VaultError('not-on-mainnet', `${what} is only available on mainnet`)
  }
  if ((scopeToken.profileIndex ?? 0) !== 0) {
    throw new VaultError('not-released', `${what} is only available on the default profile`)
  }
  requirePqcReleased(scopeToken, what)
}

/**
 * The Post-quantum switch: `vaultPqcEnabled` as well as the R1Comb gates
 * (`isVaultPqcAvailable`). Not injectable, like the mainnet check.
 */
export function requirePqcReleased(scopeToken: Pick<VaultScopeToken, 'chain' | 'profileIndex'>, what: string): void {
  if (!isVaultPqcAvailable(scopeToken.chain, scopeToken.profileIndex ?? 0)) {
    throw new VaultError('not-released', `${what} is switched off in this build`)
  }
}

/**
 * Gate for a path that has no scope token yet (a tap that writes nothing):
 * reads the active Post-quantum scope.
 */
export function requirePqcReleasedForActiveScope(what: string): void {
  const scope = vaultPqcStore.getScope()
  if (!scope) throw new VaultError('not-released', `${what} is switched off in this build`)
  requirePqcReleased(scope, what)
}

/**
 * Gate for paths that only recover or unstick an existing Vault (the
 * resolvers, the recovery scan and forgetVaultPqcSetup): allowed while the
 * switch is off when a Post-quantum record is already stored, so a build that
 * is rolled back cannot strand a held transaction or hide outputs. With no
 * record they refuse. The record is not validated here: a corrupt or
 * unauthenticated one is exactly what these paths must still reach. This is a
 * release gate, not an authority check; each path authenticates what it uses.
 */
export async function requirePqcReleasedOrEnrolled(scopeToken: VaultScopeToken, what: string): Promise<void> {
  if (isVaultPqcAvailable(scopeToken.chain, scopeToken.profileIndex ?? 0)) return
  if (!(await vaultPqcStore.peekRecord(scopeToken)).stored) {
    throw new VaultError('not-released', `${what} is switched off in this build`)
  }
}

/** A real private-backup configuration needs both a host endpoint and the
 * user's permission to push. */
async function defaultPrivateBackupEnabled(): Promise<boolean> {
  try {
    return getBackupUrl() !== '' && (await isBackupPushEnabled())
  } catch {
    return false
  }
}

/** Gate creation of a vault output on a configured, enabled private backup. */
export async function requirePrivateBackup(opts: VaultTransferOptions | undefined, what: string): Promise<void> {
  const enabled = opts?.backupEnabled ?? defaultPrivateBackupEnabled
  if (!(await enabled())) {
    throw new VaultError('backup-off', `${what} requires encrypted private backup`)
  }
}

/** A `sendWith` release succeeds only when the wallet reports exactly the held
 * transaction in an accepted or queued state. Anything else stays held. */
export function requireReleasedHeldTransaction(released: CreateActionResult, txid: string, description: string): void {
  const results = released.sendWithResults
  if (
    !Array.isArray(results) ||
    results.length !== 1 ||
    typeof results[0]?.txid !== 'string' ||
    results[0].txid.toLowerCase() !== txid.toLowerCase() ||
    (results[0].status !== 'sending' && results[0].status !== 'unproven')
  ) {
    throw new VaultError('no-transaction', `Wallet did not confirm release of the held ${description}`)
  }
}

export const isStandardP2PKH = (lockingScript: LockingScript): boolean => {
  const b = lockingScript.toBinary()
  return b.length === 25 && b[0] === 0x76 && b[1] === 0xa9 && b[2] === 0x14 && b[23] === 0x88 && b[24] === 0xac
}

/**
 * Check the wallet-funded deposit transaction before it is released from
 * `noSend`: version 1, valid distinct funding inputs with known values, the
 * `expected` outputs byte-exact at the leading indices, at most one standard
 * P2PKH change output after them, and a fee under the safety ceiling.
 */
export function validateDepositPlan(tx: Transaction, expected: readonly VaultOutputSpec[]): void {
  if (tx.version !== 1) {
    throw new VaultError('bad-version', `Vault deposit is version ${tx.version}; expected 1`)
  }
  if (tx.inputs.length === 0 || tx.inputs.length > VAULT_HARD_MAX_INPUTS) {
    throw new VaultError('no-transaction', 'Vault deposit has an invalid wallet funding input count')
  }

  let inputValue = 0
  const seenInputs = new Set<string>()
  for (const input of tx.inputs) {
    const txid = (input.sourceTXID ?? input.sourceTransaction?.id('hex'))?.toLowerCase()
    const vout = input.sourceOutputIndex
    if (!txid || !/^[0-9a-f]{64}$/.test(txid) || !Number.isSafeInteger(vout) || vout < 0) {
      throw new VaultError('no-transaction', 'Vault deposit has an invalid wallet funding outpoint')
    }
    const outpoint = `${txid}.${vout}`
    if (seenInputs.has(outpoint))
      throw new VaultError('no-transaction', `Vault deposit repeats funding input ${outpoint}`)
    seenInputs.add(outpoint)
    const source = input.sourceTransaction?.outputs[vout]
    const sourceSatoshis = source?.satoshis
    if (typeof sourceSatoshis !== 'number' || !Number.isSafeInteger(sourceSatoshis) || sourceSatoshis < 0) {
      throw new VaultError('no-transaction', `Vault deposit has no authenticated value for funding input ${outpoint}`)
    }
    inputValue += sourceSatoshis
    if (!Number.isSafeInteger(inputValue)) throw new VaultError('no-transaction', 'Vault deposit input value overflow')
  }

  let explicitValue = 0
  for (let i = 0; i < expected.length; i++) {
    const actual = tx.outputs[i]
    const expectedOutput = expected[i]
    if (
      !actual ||
      !Number.isSafeInteger(actual.satoshis) ||
      actual.satoshis !== expectedOutput.satoshis ||
      actual.lockingScript.toHex() !== expectedOutput.lockingScript
    ) {
      throw new VaultError('no-transaction', `Wallet changed the approved Vault deposit output ${i}`)
    }
    explicitValue += expectedOutput.satoshis
  }
  const implicit = tx.outputs.slice(expected.length)
  if (implicit.length > 1) throw new VaultError('no-transaction', 'Wallet injected an unexpected Vault deposit output')
  let outputValue = explicitValue
  if (implicit.length === 1) {
    const change = implicit[0]
    const changeSatoshis = change.satoshis
    if (
      typeof changeSatoshis !== 'number' ||
      !Number.isSafeInteger(changeSatoshis) ||
      changeSatoshis <= 0 ||
      !isStandardP2PKH(change.lockingScript)
    ) {
      throw new VaultError('no-transaction', 'Vault deposit has invalid implicit wallet change')
    }
    outputValue += changeSatoshis
    if (!Number.isSafeInteger(outputValue))
      throw new VaultError('no-transaction', 'Vault deposit output value overflow')
  }
  const fee = inputValue - outputValue
  // Conservative P2PKH witness allowance for the unsigned proposal.
  const signedSizeCeiling = tx.toBinary().length + tx.inputs.length * 110
  const maxFee = Math.max(200, Math.ceil(signedSizeCeiling / 1000) * 200)
  if (!Number.isSafeInteger(fee) || fee < 0 || fee > maxFee) {
    throw new VaultError('no-transaction', `Vault deposit fee ${fee} exceeds the safety ceiling ${maxFee}`)
  }
  if (implicit.length === 0 && inputValue - explicitValue > maxFee) {
    throw new VaultError('no-transaction', 'Vault deposit omitted expected wallet change')
  }
}

/** Statuses in which an action holds a reservation or is in flight. */
export const PENDING_ACTION_STATUSES = new Set(['unsigned', 'nosend', 'nonfinal', 'unprocessed', 'sending', 'unproven'])

/** Statuses in which the transaction has already been handed to the network. */
export const BROADCAST_ACTION_STATUSES = new Set(['sending', 'unproven'])

const VAULT_ACTION_PAGE = 200
const VAULT_SCRIPT_ACTION_PAGE = 8

/** Page through the wallet's actions with authenticated pagination (stable
 * total, no repeated or unidentified rows), one action at a time. */
export async function scanVaultActions(
  w: VaultWallet,
  adminOriginator: string,
  details: Record<string, unknown>,
  onAction: (action: VaultActionRow) => void | Promise<void>,
  scopeToken: VaultScopeToken
): Promise<void> {
  if (!w.listActions) throw new VaultError('no-transaction', 'Wallet cannot inspect pending vault actions')
  const seen = new Set<string>()
  const pageSize =
    details.includeInputSourceLockingScripts || details.includeOutputLockingScripts
      ? VAULT_SCRIPT_ACTION_PAGE
      : VAULT_ACTION_PAGE
  let expectedTotal: number | undefined
  let offset = 0
  for (;;) {
    vaultPqcStore.assertScope(scopeToken)
    const page = await w.listActions(
      { labels: [VAULT_PQC_ACTION_LABEL], limit: pageSize, offset, ...details },
      adminOriginator
    )
    vaultPqcStore.assertScope(scopeToken)
    const actions = page?.actions
    if (!Array.isArray(actions)) throw new VaultError('no-transaction', 'Vault action listing returned an invalid page')
    if (actions.length > pageSize) {
      throw new VaultError('no-transaction', 'Vault action listing exceeded its requested page size')
    }
    if (page.totalActions !== undefined) {
      if (!Number.isSafeInteger(page.totalActions) || page.totalActions < 0) {
        throw new VaultError('no-transaction', 'Vault action listing returned an invalid total')
      }
      if (expectedTotal !== undefined && expectedTotal !== page.totalActions) {
        throw new VaultError('no-transaction', 'Vault action listing changed while it was being read')
      }
      expectedTotal = page.totalActions
    } else if (expectedTotal !== undefined) {
      throw new VaultError('no-transaction', 'Vault action listing dropped its total while it was being read')
    }
    for (const action of actions) {
      const identity = action.reference ?? action.txid
      if (!identity) throw new VaultError('no-transaction', 'Vault action listing returned an unidentified row')
      if (seen.has(identity)) throw new VaultError('no-transaction', `Vault action listing repeated ${identity}`)
      seen.add(identity)
      await onAction(action)
    }
    if (actions.length === 0) {
      if (expectedTotal !== undefined && offset < expectedTotal) {
        throw new VaultError('no-transaction', 'Vault action listing made no progress before its reported total')
      }
      break
    }
    offset += actions.length
    if (expectedTotal !== undefined) {
      if (offset > expectedTotal)
        throw new VaultError('no-transaction', 'Vault action listing exceeded its reported total')
      if (offset === expectedTotal) break
      continue
    }
    if (actions.length < pageSize) break
  }
}

// ── withdrawal ──────────────────────────────────────────────────────────

const VAULT_LIST_PAGE = 64

/** Accept the two outpoint separators used by wallet surfaces and keep one
 * canonical spelling (lowercase txid, decimal vout, '.'). */
export function canonicalVaultOutpoint(outpoint: string): string {
  const match = /^([0-9a-fA-F]{64})[.:](0|[1-9][0-9]*)$/.exec(outpoint)
  if (!match) throw new VaultError('no-transaction', `Vault output has invalid outpoint ${outpoint}`)
  const vout = Number(match[2])
  if (!Number.isSafeInteger(vout)) {
    throw new VaultError('no-transaction', `Vault output has invalid outpoint ${outpoint}`)
  }
  return `${match[1].toLowerCase()}.${vout}`
}

/** One outpoint spelling. The toolbox writes `txid:vout` into error text and
 * `txid.vout` into outpoint fields; both mean the same coin. */
export const sameOutpoint = (outpoint: string): string => outpoint.trim().toLowerCase().replace(':', '.')

/** Page the entire basket with authenticated pagination (stable total, no
 * repeated rows), handing each page to `onPage`. */
export async function scanVaultOutputPages(
  w: VaultWallet,
  adminOriginator: string,
  basket: string,
  include: 'locking scripts' | 'entire transactions',
  onPage: (outputs: ListOutputsResult['outputs'], page: ListOutputsResult) => void | Promise<void>,
  scopeToken: VaultScopeToken
): Promise<number> {
  const seen = new Set<string>()
  let offset = 0
  let expectedTotal: number | undefined
  for (;;) {
    vaultPqcStore.assertScope(scopeToken)
    const page = (await w.listOutputs(
      { basket, include, includeCustomInstructions: true, limit: VAULT_LIST_PAGE, offset },
      adminOriginator
    )) as ListOutputsResult
    vaultPqcStore.assertScope(scopeToken)
    if (!page || !Array.isArray(page.outputs)) {
      throw new VaultError('no-transaction', 'Vault output listing returned an invalid page')
    }
    if (page.outputs.length > VAULT_LIST_PAGE) {
      throw new VaultError('no-transaction', 'Vault output listing exceeded its requested page size')
    }
    if (page.totalOutputs !== undefined) {
      if (!Number.isSafeInteger(page.totalOutputs) || page.totalOutputs < 0) {
        throw new VaultError('no-transaction', 'Vault output listing returned an invalid total')
      }
      if (expectedTotal !== undefined && expectedTotal !== page.totalOutputs) {
        throw new VaultError('no-transaction', 'Vault output listing changed while it was being read')
      }
      expectedTotal = page.totalOutputs
    } else if (expectedTotal !== undefined) {
      throw new VaultError('no-transaction', 'Vault output listing dropped its total while it was being read')
    }
    const outputs: ListOutputsResult['outputs'] = []
    for (const rawOutput of page.outputs) {
      const canonicalOutpoint = canonicalVaultOutpoint(rawOutput.outpoint)
      if (seen.has(canonicalOutpoint)) {
        throw new VaultError('no-transaction', `Vault output listing repeated ${rawOutput.outpoint}`)
      }
      seen.add(canonicalOutpoint)
      outputs.push({ ...rawOutput, outpoint: canonicalOutpoint })
    }
    await onPage(outputs, page)
    if (page.outputs.length === 0) {
      if (expectedTotal !== undefined && offset < expectedTotal) {
        throw new VaultError('no-transaction', 'Vault output listing made no progress before its reported total')
      }
      break
    }
    offset += page.outputs.length
    if (expectedTotal !== undefined) {
      if (offset > expectedTotal)
        throw new VaultError('no-transaction', 'Vault output listing exceeded its reported total')
      if (offset === expectedTotal) break
      continue
    }
    if (page.outputs.length < VAULT_LIST_PAGE) break
  }
  return offset
}

/** Cheapest refusal first: NaN, 0, negatives and fractions are refused. */
export function requireWithdrawalAmount(amount: number | 'all'): void {
  if (amount !== 'all' && (!Number.isSafeInteger(amount) || amount <= 0)) {
    throw new VaultError('below-dust', 'Withdrawal amount must be a positive integer number of satoshis')
  }
}

/** How many implicit default-basket change outputs a vault spend may carry
 * (the toolbox's maxChangeOutputsPerTransaction). */
export const VAULT_MAX_IMPLICIT_CHANGE = 8

/** A selected vault input with its authenticated source. */
export interface SignableSpendInput {
  outpoint: string
  satoshis: number
  lockingScript: LockingScript
}

/**
 * Validate the wallet's proposed spend before any signature: lockTime 0 and
 * every input sequence 0xffffffff (final, no relative or absolute lock),
 * exactly the selected inputs with their authenticated sources, the explicit outputs
 * byte-exact at the leading indices, at most VAULT_MAX_IMPLICIT_CHANGE
 * standard P2PKH change outputs after them, and a fee under the safety
 * ceiling (unsigned size plus `unlockLen` per input).
 */
export function validateSignableSpendPlan(
  tx: Transaction,
  selected: readonly SignableSpendInput[],
  outputs: readonly VaultOutputSpec[],
  unlockLen: number
): void {
  const selectedByOutpoint = new Map<string, SignableSpendInput>()
  for (const input of selected) {
    const canonical = sameOutpoint(input.outpoint)
    if (selectedByOutpoint.has(canonical)) {
      throw new VaultError('no-transaction', `Duplicate selected vault input ${input.outpoint}`)
    }
    selectedByOutpoint.set(canonical, input)
  }
  if (tx.inputs.length !== selectedByOutpoint.size) {
    throw new VaultError('no-transaction', 'Signable transaction changed the approved vault input set')
  }
  if (tx.lockTime !== 0) {
    throw new VaultError('no-transaction', `Signable transaction has lockTime ${tx.lockTime}; expected 0`)
  }
  if (tx.inputs.some(input => (input.sequence ?? 0xffffffff) !== 0xffffffff)) {
    throw new VaultError('no-transaction', 'Signable transaction has a non-final input sequence')
  }

  const seen = new Set<string>()
  let inputValue = 0
  for (const input of tx.inputs) {
    const txid = (input.sourceTXID ?? input.sourceTransaction?.id('hex'))?.toLowerCase()
    const vout = input.sourceOutputIndex
    if (!txid || !Number.isSafeInteger(vout) || vout < 0) {
      throw new VaultError('no-transaction', 'Signable transaction contains an invalid input outpoint')
    }
    const outpoint = `${txid}.${vout}`
    const approved = selectedByOutpoint.get(outpoint)
    if (!approved || seen.has(outpoint)) {
      throw new VaultError(
        'no-transaction',
        `Signable transaction contains an unapproved or duplicate input ${outpoint}`
      )
    }
    const source = input.sourceTransaction?.outputs[vout]
    if (
      !source ||
      source.satoshis !== approved.satoshis ||
      source.lockingScript.toHex() !== approved.lockingScript.toHex()
    ) {
      throw new VaultError('no-transaction', `Signable input ${outpoint} changed its authenticated source`)
    }
    seen.add(outpoint)
    inputValue += approved.satoshis
    if (!Number.isSafeInteger(inputValue)) throw new VaultError('no-transaction', 'Vault input value overflow')
  }
  if (seen.size !== selectedByOutpoint.size) {
    throw new VaultError('no-transaction', 'Signable transaction omitted an approved vault input')
  }

  let explicitValue = 0
  for (let i = 0; i < outputs.length; i++) {
    const expected = outputs[i]
    const actual = tx.outputs[i]
    const actualSatoshis = actual?.satoshis
    if (
      !actual ||
      typeof actualSatoshis !== 'number' ||
      !Number.isSafeInteger(actualSatoshis) ||
      actualSatoshis < 0 ||
      actualSatoshis !== expected.satoshis ||
      actual.lockingScript.toHex() !== expected.lockingScript
    ) {
      throw new VaultError('no-transaction', `Signable transaction changed approved output ${i}`)
    }
    explicitValue += expected.satoshis
    if (!Number.isSafeInteger(explicitValue)) throw new VaultError('no-transaction', 'Approved output value overflow')
  }

  const implicit = tx.outputs.slice(outputs.length)
  if (implicit.length > VAULT_MAX_IMPLICIT_CHANGE) {
    throw new VaultError('no-transaction', 'Signable transaction injected an unexpected output')
  }
  let implicitValue = 0
  for (const change of implicit) {
    const changeSatoshis = change.satoshis
    if (
      typeof changeSatoshis !== 'number' ||
      !Number.isSafeInteger(changeSatoshis) ||
      changeSatoshis <= 0 ||
      !isStandardP2PKH(change.lockingScript)
    ) {
      throw new VaultError('no-transaction', 'Signable transaction has invalid implicit wallet change')
    }
    implicitValue += changeSatoshis
    if (!Number.isSafeInteger(implicitValue)) {
      throw new VaultError('no-transaction', 'Implicit change value overflow')
    }
  }

  if (explicitValue > inputValue || implicitValue > inputValue - explicitValue) {
    throw new VaultError('no-transaction', 'Signable transaction outputs exceed approved vault inputs')
  }
  const fee = inputValue - explicitValue - implicitValue
  // Empty unlock placeholders understate final size. Add the maximum unlocks,
  // then allow twice the wallet's normal 100 sat/kB policy rate.
  const signedSizeCeiling = tx.toBinary().length + selected.length * unlockLen
  const maxFee = Math.max(200, Math.ceil(signedSizeCeiling / 1000) * 200)
  if (!Number.isSafeInteger(fee) || fee < 0 || fee > maxFee) {
    throw new VaultError('no-transaction', `Signable transaction fee ${fee} exceeds the Vault safety ceiling ${maxFee}`)
  }
  if (implicit.length === 0 && inputValue - explicitValue > maxFee) {
    throw new VaultError('no-transaction', 'Signable transaction omitted expected wallet change')
  }
}
