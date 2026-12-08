/**
 * Post-quantum Vault deposit: an internal move from the default basket into
 * `admin vault pqc`, mirroring R1Comb's depositToVault (vault/transfers.ts).
 *
 * The deposit takes the lowest unused pool index i and locks the funds to
 * lock_i = PostQuantumWallet.lock(hash160(ecdsaPk_i), wotsPublicKeyHash_i),
 * where ecdsaPk_i comes from the wallet and the WOTS+ public-key hash from the
 * authenticated pool entry. No key tap is needed. A 1-sat P2PKH marker for
 * (chain, generation, index) follows the vault output so recovery can find it.
 *
 * Pool index rule: the index is taken before createAction. A failure before
 * the broadcast attempt puts it back (and aborts the held action); after the
 * broadcast attempt it stays used, because the transaction may be on chain.
 */
import { Hash, LockingScript, Transaction, Utils } from '@bsv/sdk'
import { VAULT_DEPOSIT_MIN, type VaultTransferOptions, type VaultWallet } from '../vault/transfers'
import { VaultError } from '../vault/types'
import { deriveEcdsaPublicKey, type PqcWallet } from './derive'
import { computeVaultPqcMetaTag, verifyVaultPqcMetaTag, type HmacCapableWallet } from './metaAuthority'
import { deriveVaultPqcMarkerScript } from './recovery'
import { vaultPqcStore, type VaultPqcMeta, type VaultPqcPoolEntry } from './store'
import { PostQuantumWallet, VAULT_PQC_LOCK_LEN } from './template'
import {
  requireOnline,
  requirePrivateBackup,
  requireReleased,
  requireReleasedHeldTransaction,
  validateDepositPlan,
  withVaultMutation,
  type VaultOutputSpec
} from './transferHelpers'

/** Admin-reserved basket of Post-quantum Vault outputs. */
export const VAULT_PQC_BASKET = 'admin vault pqc'

export type VaultPqcDepositWallet = VaultWallet & PqcWallet

/** VaultWallet types createHmac/verifyHmac with a required originator; every
 * call here supplies it. */
function asHmacWallet(w: VaultPqcDepositWallet): HmacCapableWallet {
  return w as unknown as HmacCapableWallet
}

/** The stored meta, refused unless its wallet-root authority tag verifies. */
async function requireAuthenticatedPqcMeta(
  w: VaultPqcDepositWallet,
  admin: string,
  token: ReturnType<typeof vaultPqcStore.captureScopeToken>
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

/** lock_i from the wallet's ECDSA key for (g, i) and the pool's WOTS+ hash. */
async function buildPoolLock(
  w: VaultPqcDepositWallet,
  admin: string,
  generation: number,
  entry: VaultPqcPoolEntry
): Promise<LockingScript> {
  const ecdsaPk = await deriveEcdsaPublicKey(w, admin, generation, entry.index)
  const lock = new PostQuantumWallet().lock(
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

/**
 * Move `satoshis` from the default basket into the Post-quantum Vault. Every
 * refusal (release, mainnet, profile 0, minimum, online, private backup,
 * meta authority, empty pool) comes before createAction.
 */
export async function depositToVaultPqc(
  w: VaultPqcDepositWallet,
  admin: string,
  satoshis: number,
  opts?: VaultTransferOptions
): Promise<{ txid: string; index: number }> {
  const token = vaultPqcStore.captureScopeToken()
  return await withVaultMutation(async () => {
    vaultPqcStore.assertScope(token)
    requireReleased(opts, token, 'Post-quantum Vault deposit')
    if (!Number.isSafeInteger(satoshis) || satoshis < VAULT_DEPOSIT_MIN) {
      throw new VaultError('below-dust', `Vault deposits must be at least ${VAULT_DEPOSIT_MIN} satoshis`)
    }
    await requireOnline(opts)
    vaultPqcStore.assertScope(token)
    await requirePrivateBackup(opts, 'Post-quantum Vault deposit')
    vaultPqcStore.assertScope(token)
    const meta = await requireAuthenticatedPqcMeta(w, admin, token)
    const expectedEntry = [...meta.pool].sort((a, b) => a.index - b.index)[0]
    if (!expectedEntry) throw new VaultError('pqc-pool-empty', 'The post-quantum vault has no unused indices')
    const scope = vaultPqcStore.getScope()!
    const tagger = (next: VaultPqcMeta) => computeVaultPqcMetaTag(asHmacWallet(w), admin, next, scope)

    const entry = await vaultPqcStore.takePoolEntry(token, tagger)
    // takePoolEntry re-reads storage: the entry must be the one just authenticated.
    if (entry.index !== expectedEntry.index || entry.wotsPublicKeyHash !== expectedEntry.wotsPublicKeyHash) {
      throw new VaultError('template-invalid', 'Post-quantum Vault metadata changed during the deposit')
    }

    let reference: string | undefined
    let broadcastAttempted = false
    try {
      const lockingScript = await buildPoolLock(w, admin, meta.generation, entry)
      vaultPqcStore.assertScope(token)
      const markerScript = await deriveVaultPqcMarkerScript(w, admin, token.chain, meta.generation, entry.index)
      vaultPqcStore.assertScope(token)
      const output: readonly [vault: VaultOutputSpec, marker: VaultOutputSpec] = [
        {
          satoshis,
          lockingScript: lockingScript.toHex(),
          outputDescription: 'Post-quantum Vault deposit',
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

      // Build and sign into `noSend` first, so the transaction can be checked
      // before it can leave the device.
      const created = await w.createAction(
        {
          description: 'Post-quantum Vault deposit',
          version: 1,
          outputs: [...output],
          labels: ['vault', 'vault-deposit'],
          options: { randomizeOutputs: false, noSend: true, signAndProcess: false }
        },
        admin
      )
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
      return { txid: heldTxid, index: entry.index }
    } catch (e) {
      if (!broadcastAttempted) {
        if (reference) await w.abortAction({ reference }, admin).catch(() => {})
        await vaultPqcStore.returnPoolEntry(token, entry, tagger).catch(err => {
          // The index is only skipped; recovery's gap covers it.
          console.log('[vault-pqc] pool index not returned:', (err as Error)?.message)
        })
      }
      throw e
    }
  })
}
