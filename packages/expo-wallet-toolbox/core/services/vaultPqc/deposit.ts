/**
 * Post-quantum Vault deposit: an internal move from the default basket into
 * `admin vault pqc`, mirroring R1Comb's depositToVault (vault/transfers.ts).
 *
 * The deposit takes the lowest unused pool index i and locks the funds to
 * lock_i = WotsPlusRfc8391.lock(HASH160(ecdsaPk_i), wotsPublicKeyHash_i),
 * where ecdsaPk_i comes from the wallet and the WOTS+ public-key hash (SHA-256
 * of the 104-byte RFC 8391 WOTS+ public key) from the
 * authenticated pool entry. No key tap is needed. A 1-sat P2PKH marker for
 * (chain, generation, index) follows the vault output so recovery can find it.
 *
 * Pool index rule: the index is taken before createAction. A failure before
 * the broadcast attempt puts it back (and aborts the held action); after the
 * broadcast attempt it stays used, because the transaction may be on chain.
 *
 * Every Post-quantum action carries the 'vault-pqc' label. R1Comb's action
 * scans skip such actions, and a held Post-quantum deposit is resolved here
 * only (resolveHeldVaultPqcDeposit).
 */
import { Hash, LockingScript, Transaction, Utils } from '@bsv/sdk'
import {
  VAULT_DEPOSIT_MIN,
  VAULT_HARD_MAX_INPUTS,
  type VaultActionRow,
  type VaultDepositResolution,
  type VaultTransferOptions,
  type VaultWallet
} from '../vault/transfers'
import { VAULT_PQC_ACTION_LABEL } from '../vault/pqcLabel'
import { noteLanded, vaultPqcMark } from '../vaultPay/issued'
import { VaultError } from '../vault/types'
import type { VaultScopeToken } from '../vault/vaultStore'
import { deriveEcdsaPublicKey, type PqcWallet } from './derive'
import { computeVaultPqcMetaTag, verifyVaultPqcMetaTag, type VaultPqcHmacWallet } from './metaAuthority'
import { deriveVaultPqcMarkerScript, vaultPqcGenerationToMoveTo } from './recovery'
import { vaultPqcStore, type VaultPqcMeta, type VaultPqcPoolEntry } from './store'
import { VAULT_PQC_LOCK_LEN, WotsPlusRfc8391 } from './template'
import {
  BROADCAST_ACTION_STATUSES,
  PENDING_ACTION_STATUSES,
  isStandardP2PKH,
  requireOnline,
  requirePrivateBackup,
  requirePqcReleasedOrEnrolled,
  requireReleased,
  requireReleasedHeldTransaction,
  scanVaultActions,
  validateDepositPlan,
  withVaultMutation,
  type VaultOutputSpec
} from './transferHelpers'

/** Admin-reserved basket of Post-quantum Vault outputs. */
export const VAULT_PQC_BASKET = 'admin vault pqc'

const DEPOSIT_LABELS = ['vault', 'vault-deposit', VAULT_PQC_ACTION_LABEL]

export type VaultPqcDepositWallet = VaultWallet & PqcWallet

/** R1Comb's resolution kinds, plus `aborted` for unsigned held deposits that
 * were aborted. `indices` are the pool indices of those the resolver could
 * verify; they stay used. */
export type VaultPqcDepositResolution = VaultDepositResolution | { kind: 'aborted'; indices: number[] }

/** VaultWallet types createHmac/verifyHmac with a required originator; every
 * call here supplies it. */
function asHmacWallet(w: VaultPqcDepositWallet): VaultPqcHmacWallet {
  return w as unknown as VaultPqcHmacWallet
}

/** The store tagger: the wallet-root authority tag of the meta about to be written. */
export const vaultPqcMetaTagger = (w: VaultPqcDepositWallet, admin: string) => {
  const scope = vaultPqcStore.getScope()
  if (!scope) throw new VaultError('pqc-not-enrolled', 'Wallet post-quantum vault scope is not configured')
  return (next: VaultPqcMeta) => computeVaultPqcMetaTag(asHmacWallet(w), admin, next, scope)
}

/** The stored meta, refused unless its wallet-root authority tag verifies. */
async function requireAuthenticatedPqcMeta(
  w: VaultPqcDepositWallet,
  admin: string,
  token: VaultScopeToken
): Promise<VaultPqcMeta> {
  vaultPqcStore.assertScope(token)
  const scope = vaultPqcStore.getScope()
  if (!scope) throw new VaultError('pqc-not-enrolled', 'Wallet post-quantum vault scope is not configured')
  const meta = await vaultPqcStore.getMeta(token)
  if (!meta) throw new VaultError('pqc-not-enrolled', 'No post-quantum vault is set up')
  const tag = await vaultPqcStore.getMetaTag(token)
  if (!(await verifyVaultPqcMetaTag(asHmacWallet(w), admin, meta, scope, tag))) {
    throw new VaultError(
      'template-invalid',
      'Post-quantum Vault metadata could not be authenticated; recover the Vault before depositing'
    )
  }
  vaultPqcStore.assertScope(token)
  return meta
}

/** lock_i from the wallet's ECDSA key for (g, i) and a WOTS+ public-key hash. */
export async function buildVaultPqcPoolLock(
  w: VaultPqcDepositWallet,
  admin: string,
  generation: number,
  entry: VaultPqcPoolEntry
): Promise<LockingScript> {
  const ecdsaPk = await deriveEcdsaPublicKey(w, admin, generation, entry.index)
  const lock = new WotsPlusRfc8391().lock(
    Hash.hash160(Utils.toArray(ecdsaPk, 'hex') as number[]),
    Utils.toArray(entry.wotsPublicKeyHash, 'hex') as number[]
  )
  // Re-wrap with this package's @bsv/sdk: the template links its own SDK copy.
  const script = LockingScript.fromBinary(lock.toBinary())
  if (script.toBinary().length !== VAULT_PQC_LOCK_LEN) {
    throw new VaultError('template-invalid', 'Post-quantum Vault lock has an unexpected size')
  }
  return script
}

function isPqcDepositAction(action: VaultActionRow): boolean {
  const labels = new Set(action.labels ?? [])
  return (
    labels.has(VAULT_PQC_ACTION_LABEL) &&
    labels.has('vault-deposit') &&
    !labels.has('vault-withdraw') &&
    !labels.has('vault-relock')
  )
}

/** Pending and not yet handed to the network: a reservation that blocks. */
const isHeld = (action: VaultActionRow): boolean =>
  PENDING_ACTION_STATUSES.has(action.status) && !BROADCAST_ACTION_STATUSES.has(action.status)

const CI_KEYS = ['v', 'type', 'generation', 'index', 'createdAt']

/**
 * The pool entry a held Post-quantum deposit action used, or null when the
 * action does not have the exact shape depositToVaultPqc builds: ordinary
 * P2PKH funding, output 0 in `admin vault pqc` with this Vault's instructions
 * and a lock whose ECDSA half is the wallet's key for (g, i), output 1 the
 * marker for (chain, g, i), and at most one P2PKH change output after them.
 * The WOTS+ hash is read from the action's own lock only to rebuild and
 * compare it; it is never put back into the pool. Fails closed when the index
 * is still in the pool: a held deposit's index must have left it.
 */
async function heldPqcDepositEntry(
  w: VaultPqcDepositWallet,
  admin: string,
  action: VaultActionRow,
  meta: VaultPqcMeta,
  chain: VaultScopeToken['chain']
): Promise<VaultPqcPoolEntry | null> {
  if (!isPqcDepositAction(action) || !action.reference) return null
  if (action.status === 'unsigned') {
    if (action.txid) return null
  } else if (action.status === 'nosend') {
    if (!action.txid || !/^[0-9a-fA-F]{64}$/.test(action.txid)) return null
  } else {
    return null
  }
  const inputs = action.inputs ?? []
  if (inputs.length === 0 || inputs.length > VAULT_HARD_MAX_INPUTS) return null
  for (const input of inputs) {
    if (!input.sourceOutpoint || !/^[0-9a-fA-F]{64}[.:]\d+$/.test(input.sourceOutpoint)) return null
    if (!input.sourceLockingScript) return null
    try {
      if (!isStandardP2PKH(LockingScript.fromHex(input.sourceLockingScript))) return null
    } catch {
      return null
    }
  }

  const outputs = action.outputs ?? []
  if (outputs.length < 2 || outputs.length > 3) return null
  if (new Set(outputs.map(o => o.outputIndex)).size !== outputs.length) return null
  const at = (i: number) => outputs.find(o => o.outputIndex === i)
  const vault = at(0)
  const marker = at(1)
  if (!vault || !marker) return null
  if (vault.basket !== VAULT_PQC_BASKET || !vault.lockingScript || !vault.customInstructions) return null
  if (!Number.isSafeInteger(vault.satoshis) || vault.satoshis < VAULT_DEPOSIT_MIN) return null
  let ci: Record<string, unknown>
  try {
    ci = JSON.parse(vault.customInstructions)
  } catch {
    return null
  }
  if (
    ci === null ||
    typeof ci !== 'object' ||
    Object.keys(ci).length !== CI_KEYS.length ||
    !CI_KEYS.every(k => k in ci) ||
    ci.v !== 1 ||
    ci.type !== 'PQC' ||
    ci.generation !== meta.generation ||
    ci.createdAt !== meta.createdAt ||
    !Number.isSafeInteger(ci.index) ||
    (ci.index as number) < 0 ||
    (ci.index as number) >= meta.nextIndex
  ) {
    return null
  }
  const index = ci.index as number
  if (meta.pool.some(p => p.index === index)) return null
  let entry: VaultPqcPoolEntry
  try {
    const bytes = Uint8Array.from(Utils.toArray(vault.lockingScript, 'hex') as number[])
    const decoded = WotsPlusRfc8391.decode({ toUint8Array: () => bytes } as never)
    entry = { index, wotsPublicKeyHash: Utils.toHex(Array.from(decoded.wotsPublicKeyHash)) }
    const rebuilt = await buildVaultPqcPoolLock(w, admin, meta.generation, entry)
    if (rebuilt.toHex() !== vault.lockingScript.toLowerCase()) return null
    if (marker.basket || marker.satoshis !== 1 || !marker.lockingScript) return null
    const expectedMarker = await deriveVaultPqcMarkerScript(w, admin, chain, meta.generation, index)
    if (marker.lockingScript.toLowerCase() !== expectedMarker) return null
  } catch {
    return null
  }
  if (outputs.length === 3) {
    const change = at(2)
    if (!change || !change.lockingScript || !Number.isSafeInteger(change.satoshis) || change.satoshis <= 0) {
      return null
    }
    try {
      if (!isStandardP2PKH(LockingScript.fromHex(change.lockingScript))) return null
    } catch {
      return null
    }
  }
  return entry
}

/** Refuse while any Post-quantum deposit is held (not yet broadcast). */
export async function requireNoHeldVaultPqcDeposit(w: VaultPqcDepositWallet, admin: string, token: VaultScopeToken) {
  let held = false
  await scanVaultActions(
    w,
    admin,
    { labels: [VAULT_PQC_ACTION_LABEL], includeLabels: true },
    action => {
      if (isPqcDepositAction(action) && isHeld(action)) held = true
    },
    token
  )
  if (held) {
    throw new VaultError('action-pending', 'A Post-quantum Vault deposit is held; resolve it before depositing again')
  }
}

/** Every gate of a new output, before a pool entry is taken. */
async function requirePqcDepositReady(
  w: VaultPqcDepositWallet,
  admin: string,
  satoshis: number,
  token: VaultScopeToken,
  what: string,
  opts?: VaultTransferOptions
): Promise<VaultPqcMeta> {
  vaultPqcStore.assertScope(token)
  requireReleased(opts, token, what)
  if (!Number.isSafeInteger(satoshis) || satoshis < VAULT_DEPOSIT_MIN) {
    throw new VaultError('below-dust', `Vault deposits must be at least ${VAULT_DEPOSIT_MIN} satoshis`)
  }
  await requireOnline(opts)
  vaultPqcStore.assertScope(token)
  await requirePrivateBackup(opts, what)
  vaultPqcStore.assertScope(token)
  const meta = await requireAuthenticatedPqcMeta(w, admin, token)
  await requireNoHeldVaultPqcDeposit(w, admin, token)
  if (meta.pool.length === 0) {
    throw new VaultError('pqc-pool-empty', 'The post-quantum vault has no unused indices')
  }
  // First deposit only. A taken generation has no index this Vault may use:
  // the refill tap moves the Vault to a free one (refillVaultPqcPool).
  if ((await vaultPqcGenerationToMoveTo(w, admin, meta, token)) !== null) {
    throw new VaultError('pqc-pool-empty', 'An earlier Vault used this generation; refill to move to a free one')
  }
  return meta
}

/** The vault output for a pool entry and its marker, in the order recovery needs. */
async function pqcOutputPair(
  w: VaultPqcDepositWallet,
  admin: string,
  token: VaultScopeToken,
  meta: VaultPqcMeta,
  entry: VaultPqcPoolEntry,
  satoshis: number,
  outputDescription: string
): Promise<[vault: VaultOutputSpec, marker: VaultOutputSpec]> {
  const lockingScript = await buildVaultPqcPoolLock(w, admin, meta.generation, entry)
  vaultPqcStore.assertScope(token)
  const markerScript = await deriveVaultPqcMarkerScript(w, admin, token.chain, meta.generation, entry.index)
  vaultPqcStore.assertScope(token)
  return [
    {
      satoshis,
      lockingScript: lockingScript.toHex(),
      outputDescription,
      basket: VAULT_PQC_BASKET,
      customInstructions: JSON.stringify({
        v: 1,
        type: 'PQC',
        generation: meta.generation,
        index: entry.index,
        createdAt: meta.createdAt
      }),
      tags: ['vault']
    },
    { satoshis: 1, lockingScript: markerScript, outputDescription: 'Post-quantum Vault marker' }
  ]
}

/**
 * The outputs of a payment request (vaultPay/receive.ts): a deposit that
 * another wallet makes. No tap is needed. The pool entry is gone before
 * `record` runs and never goes back: a sender may hold the request forever,
 * and the entry's WOTS+ key may sign once only.
 */
export async function createVaultPqcRequestOutputs(
  w: VaultPqcDepositWallet,
  admin: string,
  satoshis: number,
  hooks: {
    beforeOutput: (nextIndex: number, token: VaultScopeToken) => Promise<void>
    record: (
      made: { outputs: VaultOutputSpec[]; index: number; address: { ecdsaHash: string; wotsHash: string } },
      token: VaultScopeToken
    ) => Promise<void>
  },
  opts?: VaultTransferOptions
): Promise<void> {
  const token = vaultPqcStore.captureScopeToken()
  await withVaultMutation(async () => {
    const meta = await requirePqcDepositReady(w, admin, satoshis, token, 'Post-quantum Vault payment request', opts)
    await hooks.beforeOutput(Math.min(...meta.pool.map(p => p.index)), token)
    const { entry } = await vaultPqcStore.takePoolEntry(token, meta, vaultPqcMetaTagger(w, admin))
    const outputs = await pqcOutputPair(w, admin, token, meta, entry, satoshis, 'Post-quantum Vault payment request')
    const bytes = Uint8Array.from(Utils.toArray(outputs[0].lockingScript, 'hex') as number[])
    const { ecdsaPublicKeyHash } = WotsPlusRfc8391.decode({ toUint8Array: () => bytes } as never)
    const address = { ecdsaHash: Utils.toHex(Array.from(ecdsaPublicKeyHash)), wotsHash: entry.wotsPublicKeyHash }
    await hooks.record({ outputs, index: entry.index, address }, token)
  })
}

/** True when `lockingScript` is locked to this wallet's ECDSA key for the
 * index in `customInstructions`. The WOTS+ half is proven by the next tap. */
export async function isOwnVaultPqcOutput(
  w: VaultPqcDepositWallet,
  admin: string,
  customInstructions: string,
  lockingScript: LockingScript
): Promise<boolean> {
  try {
    const ci = JSON.parse(customInstructions) as { generation: number; index: number }
    const bytes = Uint8Array.from(lockingScript.toBinary())
    const { wotsPublicKeyHash } = WotsPlusRfc8391.decode({ toUint8Array: () => bytes } as never)
    const entry = { index: ci.index, wotsPublicKeyHash: Utils.toHex(Array.from(wotsPublicKeyHash)) }
    return (await buildVaultPqcPoolLock(w, admin, ci.generation, entry)).toHex() === lockingScript.toHex()
  } catch {
    return false
  }
}

/**
 * Move `satoshis` from the default basket into the Post-quantum Vault. Every
 * refusal (release, mainnet, minimum, online, private backup,
 * meta authority, held deposit, empty pool, a generation that an earlier Vault
 * used) comes before createAction.
 */
export async function depositToVaultPqc(
  w: VaultPqcDepositWallet,
  admin: string,
  satoshis: number,
  opts?: VaultTransferOptions
): Promise<{ txid: string; index: number }> {
  const token = vaultPqcStore.captureScopeToken()
  return await withVaultMutation(async () => {
    const meta = await requirePqcDepositReady(w, admin, satoshis, token, 'Post-quantum Vault deposit', opts)
    const tagger = vaultPqcMetaTagger(w, admin)

    // The store refuses unless the stored meta still equals the one just authenticated.
    const { entry, meta: afterTake } = await vaultPqcStore.takePoolEntry(token, meta, tagger)

    let reference: string | undefined
    let actionCreated = false
    let broadcastAttempted = false
    try {
      const output = await pqcOutputPair(w, admin, token, meta, entry, satoshis, 'Post-quantum Vault deposit')

      // Build and sign into `noSend` first, so the transaction can be checked
      // before it can leave the device.
      const created = await w.createAction(
        {
          description: 'Post-quantum Vault deposit',
          version: 1,
          outputs: [...output],
          labels: DEPOSIT_LABELS,
          options: { randomizeOutputs: false, noSend: true, signAndProcess: false }
        },
        admin
      )
      actionCreated = true
      vaultPqcStore.assertScope(token)

      let signedBytes: number[] | undefined
      let reportedTxid = created.txid
      if (created.signableTransaction) {
        reference = created.signableTransaction.reference
        const unsigned = Transaction.fromAtomicBEEF(created.signableTransaction.tx)
        validateDepositPlan(unsigned, output)
        vaultPqcStore.assertScope(token)
        const signed = await w.signAction({ reference, spends: {}, options: { noSend: true } }, admin)
        vaultPqcStore.assertScope(token)
        signedBytes = signed.tx
        reportedTxid = signed.txid ?? reportedTxid
      } else {
        signedBytes = created.tx
      }
      if (!signedBytes) throw new VaultError('no-transaction', 'Vault deposit produced no inspectable transaction')

      const signedTx = Transaction.fromAtomicBEEF(signedBytes)
      validateDepositPlan(signedTx, output)
      const heldTxid = signedTx.id('hex')
      if (reportedTxid && reportedTxid.toLowerCase() !== heldTxid) {
        throw new VaultError('no-transaction', 'Vault deposit transaction ID disagrees with its signed transaction')
      }
      // PAST THE POINT OF NO ABORT: once sendWith begins, the outcome can be
      // ambiguous, so neither the inputs nor the pool index may be freed.
      vaultPqcStore.assertScope(token)
      broadcastAttempted = true
      const released = await w.createAction(
        { description: 'Broadcast Post-quantum Vault deposit', options: { sendWith: [heldTxid] } },
        admin
      )
      vaultPqcStore.assertScope(token)
      requireReleasedHeldTransaction(released, heldTxid, 'Post-quantum Vault deposit')
      await noteLanded(token.storageKey, vaultPqcMark(meta), entry.index)
      return { txid: heldTxid, index: entry.index }
    } catch (e) {
      if (!broadcastAttempted) {
        // The index goes back only when no action can survive that locks to
        // lock_i: createAction never returned, or the abort succeeded. A held
        // action left behind (abort failed, or no reference to abort) keeps the
        // index used, so lock_i's one-time WOTS+ key is never locked to twice.
        let freed = !actionCreated
        if (actionCreated && reference) {
          freed = await w.abortAction({ reference }, admin).then(
            () => true,
            () => false
          )
        }
        if (freed) {
          await vaultPqcStore.returnPoolEntry(token, entry, afterTake, tagger).catch(err => {
            // The index is only skipped; recovery's gap covers it.
            console.log('[vault-pqc] pool index not returned:', (err as Error)?.message)
          })
        }
      }
      throw e
    }
  })
}

/**
 * Resolve held Post-quantum deposits ('vault-pqc' actions only), mirroring
 * R1Comb's resolveHeldVaultDeposit and the abort rule of its
 * reconcileHeldVaultDeposits:
 * - An unsigned deposit (no txid) was never signed, so it cannot have reached
 *   the network: it is aborted. Its pool index stays used (a gap recovery
 *   tolerates): the WOTS+ hash could only be read back from the wallet's
 *   action record, which cannot be checked without a tap, and a wrong hash
 *   would make a later deposit to that index unspendable. (A deposit that
 *   fails in-process before its broadcast attempt does return its index: that
 *   entry comes from the authenticated snapshot.)
 * - A signed `nosend` deposit may already have been broadcast (a crash during
 *   sendWith): it is never aborted. Its exact signed bytes are released again
 *   with the same sendWith call, and its index stays used.
 * - More than one signed held deposit is ambiguous and is reported as failed.
 * - A signed held deposit this cannot verify (or any, when the stored meta is
 *   missing, corrupt or unauthenticated) is reported as failed
 *   (`action-pending`), before anything is aborted or sent, so it never reads
 *   as nothing-held while depositToVaultPqc still refuses because of it.
 * - A never-signed deposit is aborted even when this cannot verify it and
 *   whatever state the meta is in: without a signature it cannot have reached
 *   the network, the abort only frees its funding inputs, and nothing is
 *   written to the pool (`indices` lists only the indices it could verify).
 *   Otherwise such an action would block deposits, and forgetVaultPqcSetup,
 *   with no way to clear it.
 * - With nothing to do, a meta that cannot be authenticated is reported as
 *   failed with its own error.
 * Never throws: a failure is `{ kind: 'failed', error }`.
 */
export async function resolveHeldVaultPqcDeposit(
  w: VaultPqcDepositWallet,
  admin: string,
  scopeToken?: VaultScopeToken
): Promise<VaultPqcDepositResolution> {
  let token: VaultScopeToken
  try {
    token = scopeToken ?? vaultPqcStore.captureScopeToken()
  } catch (error) {
    return { kind: 'failed', error }
  }
  return await withVaultMutation(async () => {
    try {
      await requirePqcReleasedOrEnrolled(token, 'Resolving a Post-quantum Vault deposit')
      let meta: VaultPqcMeta | null = null
      let metaError: unknown
      try {
        meta = await requireAuthenticatedPqcMeta(w, admin, token)
      } catch (error) {
        if (error instanceof VaultError && error.code === 'scope-changed') throw error
        metaError = error
      }
      vaultPqcStore.assertScope(token)
      const unsigned: { reference: string; index?: number }[] = []
      const signed: { txid: string }[] = []
      let unrecognised = 0
      await scanVaultActions(
        w,
        admin,
        {
          labels: [VAULT_PQC_ACTION_LABEL],
          includeLabels: true,
          includeInputs: true,
          includeInputSourceLockingScripts: true,
          includeOutputs: true,
          includeOutputLockingScripts: true
        },
        async action => {
          if (!isPqcDepositAction(action) || !isHeld(action)) return
          const entry = meta ? await heldPqcDepositEntry(w, admin, action, meta, token.chain) : null
          // Never signed (no txid): safe to abort, verified or not.
          if (action.status === 'unsigned' && !action.txid && action.reference) {
            unsigned.push({ reference: action.reference, index: entry?.index })
          } else if (entry) signed.push({ txid: action.txid! })
          else unrecognised++
        },
        token
      )
      vaultPqcStore.assertScope(token)
      // The deposit gate blocks on every held Post-quantum deposit; one this
      // cannot verify is reported, never passed over as nothing-held.
      if (unrecognised > 0) {
        throw new VaultError('action-pending', 'A held Post-quantum Vault deposit could not be verified')
      }
      if (signed.length > 1) {
        throw new VaultError('action-pending', 'Multiple signed Post-quantum Vault deposits need manual reconciliation')
      }

      const aborted: number[] = []
      for (const { reference, index } of unsigned) {
        vaultPqcStore.assertScope(token)
        await w.abortAction({ reference }, admin)
        vaultPqcStore.assertScope(token)
        if (index !== undefined) aborted.push(index)
      }

      if (signed.length === 1) {
        const { txid } = signed[0]
        vaultPqcStore.assertScope(token)
        const released = await w.createAction(
          { description: 'Broadcast Post-quantum Vault deposit', options: { sendWith: [txid] } },
          admin
        )
        vaultPqcStore.assertScope(token)
        requireReleasedHeldTransaction(released, txid, 'Post-quantum Vault deposit')
        const status = released.sendWithResults?.find(r => r.txid?.toLowerCase() === txid.toLowerCase())?.status
        return { kind: status === 'unproven' ? 'already-known' : 'broadcast' }
      }
      if (unsigned.length > 0) return { kind: 'aborted', indices: aborted }
      if (!meta) throw metaError
      return { kind: 'nothing-held' }
    } catch (error) {
      return { kind: 'failed', error }
    }
  })
}
