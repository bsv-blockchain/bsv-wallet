/**
 * Forget the local Post-quantum Vault setup: the way out of a stored record
 * that fails authentication, is corrupt, or is out of step with the basket
 * (verifyRecoveredVaultPqc and setupVaultPqc both refuse while a record is
 * stored), and the last step of "empty it and set up a new one".
 *
 * It removes the scope's meta and tag and takes the serials that record lists
 * out of the Post-quantum key registry. It does not touch the chain, the
 * `admin vault pqc` basket, any wallet action, or any R1Comb store. The funds
 * stay where they are: verifyRecoveredVaultPqc rebuilds the record from chain
 * with one tap, and the outputs already in the basket are kept as they are.
 *
 * It refuses (`action-pending`) while a Post-quantum action is pending:
 * - held (`unsigned`, `nosend`, `nonfinal`, `unprocessed`), whatever its kind.
 *   A held deposit or withdrawal is tied to the record that made it: a
 *   rebuilt record has another `createdAt`, and may offer the held index
 *   again, so its resolver could no longer recognise it. Resolve it first
 *   (resolveHeldVaultPqcDeposit, resolveHeldVaultPqcWithdrawal);
 * - a deposit or withdrawal in flight (`sending`, `unproven`). The chain scan
 *   that rebuilds the record may not show its marker or its spend yet, and an
 *   index it used could be offered again. It clears when the transaction
 *   confirms or fails. An output the recovery scan internalized is not a
 *   transfer of this wallet and does not block while it waits for its proof.
 */
import { VAULT_PQC_ACTION_LABEL } from '../vault/pqcLabel'
import type { VaultWallet } from '../vault/transfers'
import { VaultError } from '../vault/types'
import type { VaultScopeToken } from '../vault/vaultStore'
import { vaultPqcSerialRegistry } from './serialRegistry'
import { vaultPqcStore } from './store'
import {
  BROADCAST_ACTION_STATUSES,
  PENDING_ACTION_STATUSES,
  requirePqcReleasedOrEnrolled,
  scanVaultActions,
  withVaultMutation
} from './transferHelpers'

const TRANSFER_LABELS = ['vault-deposit', 'vault-withdraw', 'vault-relock']

/** Post-quantum actions that block a forget: `held` are not yet handed to the
 * network, `inFlight` are deposits and withdrawals the network has not settled. */
async function pendingVaultPqcActions(
  w: VaultWallet,
  admin: string,
  token: VaultScopeToken
): Promise<{ held: number; inFlight: number }> {
  let held = 0
  let inFlight = 0
  await scanVaultActions(
    w,
    admin,
    { labels: [VAULT_PQC_ACTION_LABEL], includeLabels: true },
    action => {
      if (!PENDING_ACTION_STATUSES.has(action.status)) return
      if (!BROADCAST_ACTION_STATUSES.has(action.status)) held++
      else if ((action.labels ?? []).some(label => TRANSFER_LABELS.includes(label))) inFlight++
    },
    token
  )
  return { held, inFlight }
}

/**
 * Forget the wallet's Post-quantum Vault record on this device. Allowed while
 * the Post-quantum switch is off when a record is stored (as the resolvers
 * are); with nothing stored it changes nothing (`forgotten: false`).
 * Refuses with `action-pending` (details `{ held, inFlight }`) while a
 * Post-quantum action is pending, and with `no-transaction` when the wallet
 * cannot list its actions. Returns the serials taken out of the registry.
 */
export async function forgetVaultPqcSetup(
  w: VaultWallet,
  admin: string
): Promise<{ forgotten: boolean; serials: string[] }> {
  const token = vaultPqcStore.captureScopeToken()
  return await withVaultMutation(async () => {
    vaultPqcStore.assertScope(token)
    await requirePqcReleasedOrEnrolled(token, 'Forgetting a Post-quantum Vault')
    const record = await vaultPqcStore.peekRecord(token)
    if (!record.stored) return { forgotten: false, serials: [] }

    const pending = await pendingVaultPqcActions(w, admin, token)
    vaultPqcStore.assertScope(token)
    if (pending.held > 0 || pending.inFlight > 0) {
      throw new VaultError(
        'action-pending',
        pending.held > 0
          ? 'A Post-quantum Vault transaction is held; resolve it before forgetting the Vault'
          : 'A Post-quantum Vault transaction is not confirmed yet; wait for it before forgetting the Vault',
        undefined,
        pending
      )
    }

    // Registry first, record last: if a serial cannot be taken out, the record
    // is still stored and forget can run again. The other order would leave
    // `key-already-enrolled` with nothing left to forget.
    for (const serial of record.serials) {
      await vaultPqcSerialRegistry.forget(serial)
      if (await vaultPqcSerialRegistry.has(serial)) {
        throw new Error('Could not update the Post-quantum key registry; try again')
      }
    }
    vaultPqcStore.assertScope(token)
    await vaultPqcStore.clear(token)
    return { forgotten: true, serials: record.serials }
  })
}
