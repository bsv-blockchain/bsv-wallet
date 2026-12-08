/**
 * Transfer helpers for the Post-quantum Vault.
 *
 * COPIED from core/services/vault/transfers.ts (R1Comb), where they are not
 * exported: withVaultMutation, requireOnline, requireReleased,
 * defaultPrivateBackupEnabled, requirePrivateBackup,
 * requireReleasedHeldTransaction, validateDepositPlan, isStandardP2PKH,
 * scanVaultActions, PENDING_ACTION_STATUSES, BROADCAST_ACTION_STATUSES and the
 * VaultOutputSpec / CreateActionResult shapes. Behaviour is unchanged, with
 * these differences:
 * - validateDepositPlan pins any number of leading outputs (the Post-quantum
 *   deposit pins two: vault and marker; R1Comb pins three).
 * - withVaultMutation has its own queue, so Post-quantum operations are
 *   serialised with each other but not with R1Comb operations (they use a
 *   different basket and different metadata).
 * - scanVaultActions asserts the Post-quantum store scope, lists the
 *   'vault-pqc' label by default, and has no failed-actions pass.
 * Keep the copies in step with transfers.ts when its originals change.
 */
import { LockingScript, Transaction } from '@bsv/sdk'
import { isBackupPushEnabled } from '../../backup/preference'
import { getBackupUrl, isVaultAvailable, isVaultEnabled } from '../../toolboxConfig'
import {
  VAULT_HARD_MAX_INPUTS,
  type VaultActionRow,
  type VaultTransferOptions,
  type VaultWallet
} from '../vault/transfers'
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
    const page = await w.listActions({ labels: ['vault-pqc'], limit: pageSize, offset, ...details }, adminOriginator)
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
