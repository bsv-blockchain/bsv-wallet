/**
 * The recipient of a vault-to-vault payment: makes the signed request, and
 * takes the payment into the vault.
 *
 * A payment arrives in two ways, and both end in `take`: the sender hands the
 * transaction over, or this wallet finds the marker of an open request on the
 * chain. The second way needs nothing from the sender.
 */
import { LockingScript, Random, Transaction, Utils } from '@bsv/sdk'
import { getVaultChainLookup, lookupMarker, type VaultChainLookup } from '../vault/markerLookup'
import { VAULT_PQC_ACTION_LABEL } from '../vault/pqcLabel'
import {
  createVaultRequestOutputs,
  isOwnVaultOutput,
  listVaultBasketOutpoints,
  VAULT_BASKET,
  vaultTakesInstructions,
  type VaultOutputSpec,
  type VaultTransferOptions
} from '../vault/transfers'
import { VaultError } from '../vault/types'
import { vaultStore, type VaultScopeToken } from '../vault/vaultStore'
import {
  createVaultPqcRequestOutputs,
  isOwnVaultPqcOutput,
  VAULT_PQC_BASKET,
  type VaultPqcDepositWallet
} from '../vaultPqc/deposit'
import { vaultPqcStore } from '../vaultPqc/store'
import { BROADCAST_ACTION_STATUSES, scanVaultActions, scanVaultOutputPages } from '../vaultPqc/transferHelpers'
import type { VaultAddress } from './address'
import { VaultPayError } from './errors'
import {
  addIssued,
  issuedSaltFloor,
  listIssued,
  markCancelled,
  noteArrived,
  noteLanded,
  pqcRequestSpan,
  unpaidRunBelow,
  updateIssued,
  VAULT_REQUEST_LIMIT,
  vaultPqcMark,
  type IssuedVaultRequest
} from './issued'
import {
  encodeVaultRequest,
  parseVaultRequestPayload,
  VAULT_PAYMENT_SIGNATURE,
  vaultPayText,
  vaultRequestOutputs,
  vaultRequestPayload,
  type VaultRequestNetwork,
  type VaultRequestTerms
} from './message'
import { VAULT_RECEIVED_LABEL } from './plan'

export type VaultPayKind = 'r1c' | 'pqc'

export const VAULT_REQUEST_TTL_SECONDS = 24 * 60 * 60
/** How long after its expiry the chain is still watched for a payment. */
export const VAULT_REQUEST_WATCH_SECONDS = 7 * 24 * 60 * 60

const nowSeconds = (): number => Math.floor(Date.now() / 1000)

const captureToken = (kind: VaultPayKind): VaultScopeToken =>
  kind === 'r1c' ? vaultStore.captureScopeToken() : vaultPqcStore.captureScopeToken()
const assertToken = (kind: VaultPayKind, token: VaultScopeToken): void =>
  kind === 'r1c' ? vaultStore.assertScopeToken(token) : vaultPqcStore.assertScope(token)

export const vaultRequestIsExpired = (r: Pick<IssuedVaultRequest, 'expiry'>): boolean => r.expiry <= nowSeconds()

/** Which stored requests the vault that is set up now can take. A payment for a
 * vault that was forgotten must not enter another one: an ECDSA vault refuses
 * to work with it, and a post-quantum vault cannot open it. */
async function currentVaultTakes(
  kind: VaultPayKind,
  token: VaultScopeToken
): Promise<(request: IssuedVaultRequest) => boolean> {
  if (kind === 'r1c') {
    const meta = await vaultStore.getMeta(token)
    return r => !!meta && vaultTakesInstructions(meta, r.customInstructions)
  }
  const meta = await vaultPqcStore.getMeta(token)
  const mark = meta && vaultPqcMark(meta)
  return r => !!mark && r.vault === mark
}

/** The requests of the active wallet's vault, each with the scope it belongs to. */
async function requestsInScope(): Promise<{ token: VaultScopeToken; request: IssuedVaultRequest }[]> {
  const tokens = (['r1c', 'pqc'] as const).map(kind => ({ kind, token: captureToken(kind) }))
  const lists = await Promise.all(
    tokens.map(async ({ kind, token }) => {
      const own = (await listIssued(token.storageKey)).filter(r => r.kind === kind)
      if (own.length === 0) return []
      try {
        const takes = await currentVaultTakes(kind, token)
        return own.filter(takes).map(request => ({ token, request }))
      } catch (e) {
        // An unreadable vault record must not stop the vault of the other kind.
        assertToken(kind, token)
        console.log('[vault-pay] vault record not read:', (e as Error)?.message)
        return []
      }
    })
  )
  return lists.flat()
}

/** The requests of the active wallet's vault, newest first, also the cancelled ones. */
export async function listVaultRequests(): Promise<IssuedVaultRequest[]> {
  return (await requestsInScope()).map(r => r.request).sort((a, b) => b.createdAt - a.createdAt)
}

/**
 * Marks an open request as `cancelled`, for a list to leave out. It cannot
 * stop a payer who holds the request: a payment for it still goes into the
 * vault, its key index stays used, and it counts as unpaid
 * (`too-many-requests`). False when a payment is known already.
 */
export async function cancelVaultRequest(nonce: string): Promise<boolean> {
  const found = (await requestsInScope()).find(({ request }) => request.nonce === nonce)
  return !!found && (await markCancelled(found.token.storageKey, nonce))
}

/**
 * A signed request for one payment of `satoshis` into this wallet's vault.
 * Every gate of a deposit applies. An ECDSA vault needs one YubiKey tap, as a
 * deposit does; a post-quantum vault needs none.
 */
export async function createVaultRequest(
  w: VaultPqcDepositWallet,
  admin: string,
  kind: VaultPayKind,
  satoshis: number,
  opts?: VaultTransferOptions & { ttlSeconds?: number }
): Promise<IssuedVaultRequest> {
  const { publicKey: identityKey } = await w.getPublicKey({ identityKey: true }, admin)
  let made: { record: IssuedVaultRequest; terms: VaultRequestTerms; token: VaultScopeToken } | undefined

  let mark: string | undefined

  const beforeOutput = async (nextIndex: number, token: VaultScopeToken): Promise<void> => {
    if (token.chain !== 'main' && token.chain !== 'test') {
      throw new VaultError('not-on-mainnet', 'Vault payments are only available on mainnet')
    }
    let unpaid: number
    if (kind === 'pqc') {
      const meta = await vaultPqcStore.getMeta(token)
      if (!meta) throw new VaultError('pqc-not-enrolled', 'No post-quantum vault is set up')
      mark = vaultPqcMark(meta)
      const inBasket = await highestPqcIndex(w, admin, token, meta.generation)
      let span = await pqcRequestSpan(token.storageKey, mark, nextIndex, inBasket)
      if (span.restored || span.ahead >= VAULT_REQUEST_LIMIT.pqc) {
        // The basket forgets a spent output, and a vault from before 2.4.0 has no note of it.
        const sent = await highestPqcIndexSent(w, admin, token, meta.generation)
        if (sent > inBasket) {
          await noteLanded(token.storageKey, mark, sent)
          span = await pqcRequestSpan(token.storageKey, mark, nextIndex, sent)
        }
      }
      if (span.restored) {
        throw new VaultPayError('restored-vault', 'A restored vault needs a deposit before its first request')
      }
      unpaid = span.ahead
    } else unpaid = await unpaidRunBelow(token.storageKey, nextIndex)
    if (unpaid >= VAULT_REQUEST_LIMIT[kind]) {
      throw new VaultPayError('too-many-requests', `${VAULT_REQUEST_LIMIT[kind]} payment requests in a row are unpaid`)
    }
  }
  const record = async (
    o: { outputs: VaultOutputSpec[]; index: number },
    address: VaultAddress,
    token: VaultScopeToken
  ): Promise<void> => {
    const [vault, ...companions] = o.outputs
    const terms: VaultRequestTerms = {
      network: token.chain as VaultRequestNetwork,
      identityKey,
      expiry: nowSeconds() + (opts?.ttlSeconds ?? VAULT_REQUEST_TTL_SECONDS),
      nonce: Utils.toHex(Random(16)),
      outputs: [
        { satoshis: vault.satoshis, address },
        ...companions.map(c => ({ satoshis: c.satoshis, script: c.lockingScript }))
      ]
    }
    // What the sender will rebuild is the lock the possession tap approved.
    if (vaultRequestOutputs(terms).some((x, i) => x.lockingScript !== o.outputs[i].lockingScript)) {
      throw new VaultError('template-invalid', 'The request does not rebuild the vault output')
    }
    const issued: IssuedVaultRequest = {
      kind,
      index: o.index,
      vault: mark,
      nonce: terms.nonce,
      satoshis,
      expiry: terms.expiry,
      createdAt: Date.now(),
      payload: vaultRequestPayload(terms),
      customInstructions: vault.customInstructions!,
      marker: companions[0].lockingScript,
      state: 'open'
    }
    await addIssued(token.storageKey, issued)
    made = { record: issued, terms, token }
  }

  if (kind === 'r1c') {
    await createVaultRequestOutputs(
      w,
      admin,
      satoshis,
      {
        beforeOutput: async (max, token) => {
          const last = Math.max(max, await issuedSaltFloor(token.storageKey))
          await beforeOutput(last + 1, token)
        },
        record: (o, token) => record(o, { type: 'r1c', ...o.address }, token)
      },
      opts
    )
  } else {
    await createVaultPqcRequestOutputs(
      w,
      admin,
      satoshis,
      { beforeOutput, record: (o, token) => record(o, { type: 'pqc', ...o.address }, token) },
      opts
    )
  }
  if (!made) throw new VaultError('no-transaction', 'The vault gave no request')
  const { record: issued, terms, token } = made
  assertToken(kind, token)
  const { signature } = await w.createSignature(
    { data: Utils.toArray(issued.payload, 'utf8') as number[], ...VAULT_PAYMENT_SIGNATURE },
    admin
  )
  const text = vaultPayText(encodeVaultRequest({ ...terms, signature }))
  await updateIssued(token.storageKey, issued.nonce, { text })
  return { ...issued, text }
}

/** The highest key index of the outputs that the wallet holds in this vault; -1 with none. */
async function highestPqcIndex(
  w: VaultPqcDepositWallet,
  admin: string,
  token: VaultScopeToken,
  generation: number
): Promise<number> {
  let highest = -1
  await scanVaultOutputPages(
    w,
    admin,
    VAULT_PQC_BASKET,
    'locking scripts',
    rows => {
      for (const r of rows) highest = Math.max(highest, pqcIndexOf(r.customInstructions, generation))
    },
    token
  )
  return highest
}

/** As highestPqcIndex, with the outputs that are spent: from the wallet's own
 * transactions that reached the network. -1 when they cannot be read, which
 * keeps the refusal. */
async function highestPqcIndexSent(
  w: VaultPqcDepositWallet,
  admin: string,
  token: VaultScopeToken,
  generation: number
): Promise<number> {
  let highest = -1
  try {
    await scanVaultActions(
      w,
      admin,
      { includeOutputs: true },
      action => {
        if (action.status !== 'completed' && !BROADCAST_ACTION_STATUSES.has(action.status)) return
        for (const o of action.outputs ?? []) highest = Math.max(highest, pqcIndexOf(o.customInstructions, generation))
      },
      token
    )
  } catch (e) {
    vaultPqcStore.assertScope(token)
    console.log('[vault-pay] past vault outputs not read:', (e as Error)?.message)
    return -1
  }
  return highest
}

/** The key index that an output of `generation` names; -1 for any other output. */
function pqcIndexOf(customInstructions: string | undefined, generation: number): number {
  try {
    const ci = JSON.parse(customInstructions ?? '') as { type: string; generation: number; index: number }
    return ci.type === 'PQC' && ci.generation === generation && Number.isSafeInteger(ci.index) ? ci.index : -1
  } catch {
    return -1
  }
}

export interface VaultPaymentReceipt {
  /** `waiting`: the wallet cannot take it yet; the chain watch takes it later. */
  state: 'received' | 'waiting'
  txid: string
  satoshis: number
  nonce: string
  /** This wallet already knew this: announce a receipt only when false. */
  repeat: boolean
}

const alreadyPaidPqc = (): VaultPayError =>
  new VaultPayError('request-paid', 'Another transaction already paid this request')

/** True when the vault basket has `outpoint`. For a post-quantum vault it throws
 * when another output has the same lock: that key may sign once only. */
async function basketHolds(
  w: VaultPqcDepositWallet,
  admin: string,
  kind: VaultPayKind,
  token: VaultScopeToken,
  outpoint: string,
  lock: string
): Promise<boolean> {
  if (kind === 'r1c') return (await listVaultBasketOutpoints(w, admin, token)).has(outpoint)
  let found = false
  let other = false
  await scanVaultOutputPages(
    w,
    admin,
    VAULT_PQC_BASKET,
    'locking scripts',
    rows => {
      for (const r of rows) {
        if (r.outpoint.toLowerCase() === outpoint) found = true
        else if (r.lockingScript === lock) other = true
      }
    },
    token
  )
  if (other && !found) throw alreadyPaidPqc()
  return found
}

/** True when `tx` starts with exactly the outputs of the request. */
function pays(tx: Transaction, request: IssuedVaultRequest): boolean {
  const expected = vaultRequestOutputs(parseVaultRequestPayload(request.payload))
  return expected.every(
    (o, i) => tx.outputs[i]?.satoshis === o.satoshis && tx.outputs[i].lockingScript.toHex() === o.lockingScript
  )
}

let takeTail: Promise<unknown> = Promise.resolve()

/** Checks one transaction against one request and puts it in the vault basket.
 * One at a time, so two carriers cannot insert the same payment twice. */
function take(
  w: VaultPqcDepositWallet,
  admin: string,
  token: VaultScopeToken,
  request: IssuedVaultRequest,
  beef: number[]
): Promise<VaultPaymentReceipt> {
  const run = async (): Promise<VaultPaymentReceipt> => {
    const { kind, nonce, satoshis } = request
    const before = (await listIssued(token.storageKey)).find(r => r.nonce === nonce)
    const tx = readTransaction(beef)
    const txid = tx.id('hex')
    if (!pays(tx, request)) {
      throw new VaultPayError('payment-mismatch', 'The transaction does not carry the outputs of the request')
    }
    const lock = tx.outputs[0].lockingScript as LockingScript
    const own = kind === 'r1c' ? isOwnVaultOutput : isOwnVaultPqcOutput
    if (!(await own(w, admin, request.customInstructions, lock))) {
      throw new VaultPayError('payment-mismatch', 'The stored request does not rebuild the vault output')
    }
    const received = before?.state === 'received'
    // On record already: the vault may have spent it since, so the basket is not asked.
    if (received && (before.txid === txid || before.more?.includes(txid))) {
      return { state: 'received', txid, satoshis, nonce, repeat: true }
    }
    if (!(await currentVaultTakes(kind, token))(request)) {
      throw new VaultPayError('no-matching-request', 'The request is from a vault that this wallet forgot')
    }
    // A second transaction for one request: from a second payer, or a copy. Both
    // lock to one script. An ECDSA vault can spend both. A post-quantum key may
    // sign once only, so its vault keeps the first.
    if (kind === 'pqc' && received) throw alreadyPaidPqc()
    assertToken(kind, token)
    if (!(await basketHolds(w, admin, kind, token, `${txid}.0`, lock.toHex()))) {
      assertToken(kind, token)
      try {
        await w.internalizeAction(
          {
            tx: tx.toAtomicBEEF(),
            outputs: [
              {
                outputIndex: 0,
                protocol: 'basket insertion',
                insertionRemittance: {
                  basket: kind === 'r1c' ? VAULT_BASKET : VAULT_PQC_BASKET,
                  customInstructions: request.customInstructions,
                  tags: ['vault']
                }
              }
            ],
            labels: ['vault', VAULT_RECEIVED_LABEL, ...(kind === 'pqc' ? [VAULT_PQC_ACTION_LABEL] : [])],
            description: 'Vault payment received',
            seekPermission: false
          },
          admin
        )
      } catch (e) {
        // For example no proof yet. The transaction is known; the watch retries.
        console.log('[vault-pay] payment not taken yet:', (e as Error)?.message)
        const pending = before?.pending ?? []
        if (!received) await noteArrived(token.storageKey, nonce, txid)
        else if (!pending.includes(txid)) {
          await updateIssued(token.storageKey, nonce, { pending: [...pending, txid] })
        }
        const repeat = received ? pending.includes(txid) : before?.state === 'arrived'
        return { state: 'waiting', txid, satoshis, nonce, repeat }
      }
    }
    await updateIssued(
      token.storageKey,
      nonce,
      received
        ? { more: [...(before.more ?? []), txid], pending: before.pending?.filter(id => id !== txid) }
        : { state: 'received', txid }
    )
    return { state: 'received', txid, satoshis, nonce, repeat: false }
  }
  const next = takeTail.then(run, run)
  takeTail = next.catch(() => undefined)
  return next
}

function readTransaction(beef: number[]): Transaction {
  try {
    return Transaction.fromAtomicBEEF(beef)
  } catch {
    try {
      return Transaction.fromBEEF(beef)
    } catch {
      throw new VaultPayError('message-invalid', 'The transaction is unreadable')
    }
  }
}

/**
 * Takes a transaction that a sender handed over, by any carrier. `beef` is
 * Atomic BEEF. The request says which vault kind takes it. The same transaction
 * again gives the same receipt, with `repeat`.
 */
export async function acceptVaultPayment(
  w: VaultPqcDepositWallet,
  admin: string,
  beef: number[]
): Promise<VaultPaymentReceipt> {
  const tx = readTransaction(beef)
  const match = (await requestsInScope()).find(({ request }) => request.text && pays(tx, request))
  if (!match) throw new VaultPayError('no-matching-request', 'This payment is for no request of this vault')
  return await take(w, admin, match.token, match.request, beef)
}

/**
 * Looks on chain for a payment of each open request. Works without any
 * message from the sender. A lookup that fails is tried again at the next call.
 */
export async function watchVaultRequests(
  w: VaultPqcDepositWallet,
  admin: string,
  chainLookup?: VaultChainLookup
): Promise<VaultPaymentReceipt[]> {
  const open = (await requestsInScope()).filter(
    ({ request: r }) =>
      (r.state !== 'received' || !!r.pending?.length) && r.text && r.expiry + VAULT_REQUEST_WATCH_SECONDS > nowSeconds()
  )
  const receipts: VaultPaymentReceipt[] = []
  for (const { token, request } of open) {
    const lookup = chainLookup ?? getVaultChainLookup(token.chain)
    try {
      const history = await lookupMarker(lookup, request.marker)
      let unconfirmed: string | undefined
      let taken = false
      for (const txid of history.status === 'none' ? [] : history.txids) {
        const found = await lookup.transactionForTxid(txid)
        if (!found) continue
        const tx = readTransaction(found.beef)
        // Anyone can pay a marker address; only the exact outputs count.
        if (tx.id('hex') !== txid.toLowerCase() || !pays(tx, request)) continue
        // Not the end of the search: an unconfirmed copy must not hide a confirmed payment.
        if (!found.confirmed) {
          unconfirmed ??= txid
          continue
        }
        receipts.push(await take(w, admin, token, request, found.beef))
        taken = true
        if (request.kind === 'pqc') break // its key may sign once: one transaction only
      }
      if (unconfirmed && !taken) {
        const before = await noteArrived(token.storageKey, request.nonce, unconfirmed)
        if (before?.state === 'received') continue
        receipts.push({
          state: 'waiting',
          txid: unconfirmed,
          satoshis: request.satoshis,
          nonce: request.nonce,
          repeat: before?.state === 'arrived'
        })
      }
    } catch (e) {
      assertToken(request.kind, token)
      console.log('[vault-pay] request not checked:', (e as Error)?.message)
    }
  }
  return receipts
}
