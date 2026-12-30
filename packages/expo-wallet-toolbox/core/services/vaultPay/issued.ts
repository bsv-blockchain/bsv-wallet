/**
 * The payment requests of this wallet, and the requests it paid. Kept on the
 * phone in the device store, one document for each vault.
 *
 * A request is stored before it is signed. Its key index is used from that
 * moment: `floor` never goes down, and no other output takes the index. No
 * secret is stored; a changed record is found when a payment arrives, because
 * the wallet rebuilds its lock.
 */
import { Hash, Utils } from '@bsv/sdk'
import type { KVStorage } from '../../localpay/pending'
import type { VaultPqcMeta } from '../vaultPqc/store'
import { VaultPayError } from './errors'

export interface IssuedVaultRequest {
  kind: 'r1c' | 'pqc'
  /** Key index: the salt index (r1c) or the pool index (pqc). */
  index: number
  /** Which post-quantum vault made it (vaultPqcMark): a wallet can forget a vault
   * and set up another one that counts from index 0 again. */
  vault?: string
  nonce: string
  satoshis: number
  /** Unix seconds. */
  expiry: number
  /** Milliseconds. */
  createdAt: number
  /** The signed text's terms (vaultRequestPayload). */
  payload: string
  /** The record for the vault basket. */
  customInstructions: string
  /** The marker script, hex: how the chain shows that the request was paid. */
  marker: string
  /** The request to show (vaultPayText); absent until it is signed. */
  text?: string
  /** `arrived`: a transaction that pays it is known, but not in the vault yet. */
  state: 'open' | 'arrived' | 'received'
  txid?: string
  /** More transactions that paid this request into an ECDSA vault. */
  more?: string[]
  /** The same, but the wallet could not take them yet: the chain watch retries. */
  pending?: string[]
  /** The person took it off the list. A payer may still hold it, so its index
   * stays used and a payment for it is still taken. */
  cancelled?: true
}

interface IssuedDocument {
  v: 1
  floor: number
  requests: IssuedVaultRequest[]
  /** The last restore of a post-quantum vault on this phone: see noteRestored. */
  restored?: { vault: string; from: number }
  /** See noteLanded. */
  landed?: { vault: string; index: number }
}

/** Most unpaid requests in a row: well below the recovery gaps (20 and 40). */
export const VAULT_REQUEST_LIMIT: Record<IssuedVaultRequest['kind'], number> = { r1c: 10, pqc: 15 }

export interface PaidVaultRequest {
  nonce: string
  /** Unix seconds. */
  expiry: number
  satoshis: number
  recipient: string
  /** Milliseconds. */
  at: number
  /** Absent when the app stopped between the signature and the broadcast. */
  txid?: string
  /** The compact transaction as text, to hand over again. */
  text?: string
}

interface PaidDocument {
  v: 1
  paid: PaidVaultRequest[]
}

/** Loaded on first use: the vault modules import this file, and hosts and tests
 * without AsyncStorage must still be able to load them. */
let injected: KVStorage | undefined
export function setVaultPayStorage(storage: KVStorage | undefined): void {
  injected = storage
}
function kv(): KVStorage {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return injected ?? (require('../../directpay/deviceStore') as { deviceKVStorage: KVStorage }).deviceKVStorage
}

/** Paid requests kept with their transaction text; older ones keep the nonce. */
const KEEP_TEXTS = 20

const issuedKey = (storageKey: string): string => `vault_requests_v1.${storageKey}`
const paidKey = (chain: string, identityKey: string): string => `vault_paid_v1.${chain}.${identityKey}`

let tail: Promise<unknown> = Promise.resolve()
function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const run = tail.then(work, work)
  tail = run.catch(() => undefined)
  return run
}

async function read<T extends { v: 1 }>(key: string, empty: T): Promise<T> {
  const raw = await kv().getKeyValue(key)
  if (!raw) return empty
  const parsed = JSON.parse(raw) as T
  // Never read as empty: an empty document would hand a used index out again.
  if (parsed?.v !== 1) throw new VaultPayError('message-invalid', 'The stored payment requests are unreadable')
  return parsed
}

const readIssued = (storageKey: string): Promise<IssuedDocument> =>
  read<IssuedDocument>(issuedKey(storageKey), { v: 1, floor: 0, requests: [] })

/** The highest salt index an ECDSA request took; 0 with none. */
export async function issuedSaltFloor(storageKey: string): Promise<number> {
  return (await readIssued(storageKey)).floor
}

/** The highest index a post-quantum request of `generation` took on this phone;
 * -1 with none. Someone may still pay it, so no other output may take it. */
export async function issuedPqcFloor(storageKey: string, generation: number): Promise<number> {
  return (await readIssued(storageKey)).requests
    .filter(
      r => r.kind === 'pqc' && (JSON.parse(r.customInstructions) as { generation: number }).generation === generation
    )
    .reduce((max, r) => Math.max(max, r.index), -1)
}

/** Names one post-quantum vault: its generation and its OTP secret (through the
 * check value). A recovery with the same secret gives the same mark. */
export const vaultPqcMark = (meta: Pick<VaultPqcMeta, 'generation' | 'check'>): string =>
  Utils.toHex(Hash.sha256(Utils.toArray(`vault request ${meta.generation} ${meta.check}`, 'utf8') as number[]))

/**
 * A restore cannot see the unpaid requests of another phone: they are not on
 * the chain. It skips the indexes that they can have (VAULT_REQUEST_LIMIT) and
 * starts at `from`. A request made there would not be on the chain either, so
 * the next restore would start at `from` again. Until an output of this vault
 * is at `from`, it makes no request.
 */
export async function noteRestored(storageKey: string, vault: string, from: number): Promise<void> {
  await enqueue(async () => {
    const doc = await readIssued(storageKey)
    await kv().setKeyValue(issuedKey(storageKey), JSON.stringify({ ...doc, restored: { vault, from } }))
  })
}

/** Notes the highest index with an output that this phone sent. The basket
 * forgets an output when it is spent. Never throws: the money is sent. */
export async function noteLanded(storageKey: string, vault: string, index: number): Promise<void> {
  await enqueue(async () => {
    const doc = await readIssued(storageKey)
    if (doc.landed?.vault === vault && doc.landed.index >= index) return
    await kv().setKeyValue(issuedKey(storageKey), JSON.stringify({ ...doc, landed: { vault, index } }))
  }).catch(e => {
    console.log('[vault-pay] index of the output not noted:', (e as Error)?.message)
  })
}

/**
 * How far a post-quantum vault is ahead of its last output. `inBasket` is the
 * highest index of its outputs in the wallet, -1 with none. An index that was
 * taken and has no output (a deposit that failed) is no output.
 *
 * `restored`: no output since the restore, see noteRestored. `unpaid`: the
 * indexes from the first unpaid request above the last output up to
 * `nextIndex`; a restore skips only VAULT_REQUEST_LIMIT of them.
 */
export async function pqcRequestSpan(
  storageKey: string,
  vault: string,
  nextIndex: number,
  inBasket: number
): Promise<{ restored: boolean; unpaid: number }> {
  const { requests, restored, landed } = await readIssued(storageKey)
  const mine = requests.filter(r => r.kind === 'pqc' && r.vault === vault)
  const last = Math.max(
    inBasket,
    landed?.vault === vault ? landed.index : -1,
    ...mine.filter(r => r.state === 'received').map(r => r.index)
  )
  const open = mine.filter(r => r.state !== 'received' && r.index > last).map(r => r.index)
  return {
    restored: restored?.vault === vault && last < restored.from,
    unpaid: open.length === 0 ? 0 : nextIndex - Math.min(...open)
  }
}

export async function listIssued(storageKey: string): Promise<IssuedVaultRequest[]> {
  return (await readIssued(storageKey)).requests
}

/** Unpaid requests of an ECDSA vault on the indexes directly below `nextIndex`. A recovery scan
 * stops after a run of unused indexes, so this run has to stay short. One whose
 * payment is not in the vault yet counts: that payment may never confirm. */
export async function unpaidRunBelow(storageKey: string, nextIndex: number): Promise<number> {
  const unpaid = new Set(
    (await listIssued(storageKey)).filter(r => r.kind === 'r1c' && r.state !== 'received').map(r => r.index)
  )
  let run = 0
  while (unpaid.has(nextIndex - 1 - run)) run++
  return run
}

export async function addIssued(storageKey: string, request: IssuedVaultRequest): Promise<void> {
  await enqueue(async () => {
    const doc = await readIssued(storageKey)
    if (doc.requests.some(r => r.index === request.index && r.kind === request.kind && r.vault === request.vault)) {
      throw new VaultPayError('message-invalid', `Vault key index ${request.index} is already in a request`)
    }
    if (request.kind === 'r1c') doc.floor = Math.max(doc.floor, request.index)
    doc.requests.push(request)
    await kv().setKeyValue(issuedKey(storageKey), JSON.stringify(doc))
  })
}

export async function updateIssued(
  storageKey: string,
  nonce: string,
  change: Partial<Pick<IssuedVaultRequest, 'text' | 'state' | 'txid' | 'more' | 'pending'>>
): Promise<void> {
  await enqueue(async () => {
    const doc = await readIssued(storageKey)
    doc.requests = doc.requests.map(r => (r.nonce === nonce ? { ...r, ...change } : r))
    await kv().setKeyValue(issuedKey(storageKey), JSON.stringify(doc))
  })
}

/** Takes an open request off the list. False when a payment came first. */
export async function markCancelled(storageKey: string, nonce: string): Promise<boolean> {
  return await enqueue(async () => {
    const doc = await readIssued(storageKey)
    const found = doc.requests.find(r => r.nonce === nonce)
    if (found?.state !== 'open') return false
    doc.requests = doc.requests.map(r => (r === found ? { ...r, cancelled: true as const } : r))
    await kv().setKeyValue(issuedKey(storageKey), JSON.stringify(doc))
    return true
  })
}

/** Notes that a transaction which pays the request is known. A request that is
 * paid already keeps its state: a slow lookup may end after a hand-over. Gives
 * the record as it was. */
export async function noteArrived(
  storageKey: string,
  nonce: string,
  txid: string
): Promise<IssuedVaultRequest | undefined> {
  return await enqueue(async () => {
    const doc = await readIssued(storageKey)
    const before = doc.requests.find(r => r.nonce === nonce)
    if (before && before.state !== 'received') {
      doc.requests = doc.requests.map(r => (r === before ? { ...r, state: 'arrived' as const, txid } : r))
      await kv().setKeyValue(issuedKey(storageKey), JSON.stringify(doc))
    }
    return before
  })
}

export async function listPaid(chain: string, identityKey: string): Promise<PaidVaultRequest[]> {
  return (await read<PaidDocument>(paidKey(chain, identityKey), { v: 1, paid: [] })).paid
}

/** Stores a payment before its signature. Refuses a nonce that is there already. */
export async function addPaid(chain: string, identityKey: string, paid: PaidVaultRequest): Promise<void> {
  await enqueue(async () => {
    const list = await listPaid(chain, identityKey)
    if (list.some(p => p.nonce === paid.nonce)) {
      throw new VaultPayError('already-paid', 'This wallet already paid this request')
    }
    await writePaid(chain, identityKey, [...list, paid])
  })
}

export async function updatePaid(
  chain: string,
  identityKey: string,
  nonce: string,
  change: Pick<PaidVaultRequest, 'txid' | 'text'>
): Promise<void> {
  await enqueue(async () => {
    const list = await listPaid(chain, identityKey)
    await writePaid(
      chain,
      identityKey,
      list.map(p => (p.nonce === nonce ? { ...p, ...change } : p))
    )
  })
}

async function writePaid(chain: string, identityKey: string, paid: PaidVaultRequest[]): Promise<void> {
  const keepFrom = paid.length - KEEP_TEXTS
  const trimmed = paid.map((p, i) => (i >= keepFrom ? p : { ...p, text: undefined }))
  await kv().setKeyValue(paidKey(chain, identityKey), JSON.stringify({ v: 1, paid: trimmed }))
}

/** A payment from the vault to an address. */
export interface PaidVaultAddress {
  address: string
  satoshis: number
  /** Milliseconds: also names the payment. */
  at: number
  /** Absent when the payment stopped after its signature. */
  txid?: string
}

const KEEP_ADDRESSES = 50
const paidAddressKey = (chain: string, identityKey: string): string => `vault_paid_address_v1.${chain}.${identityKey}`

const readPaidAddresses = (key: string) =>
  read<{ v: 1; paid: PaidVaultAddress[] }>(key, { v: 1, paid: [] }).then(doc => doc.paid)

export const listPaidAddresses = (chain: string, identityKey: string): Promise<PaidVaultAddress[]> =>
  readPaidAddresses(paidAddressKey(chain, identityKey))

/** Stores a payment before its signature. */
export async function addPaidAddress(chain: string, identityKey: string, paid: PaidVaultAddress): Promise<void> {
  const key = paidAddressKey(chain, identityKey)
  await enqueue(async () => {
    const next = [...(await readPaidAddresses(key)), paid].slice(-KEEP_ADDRESSES)
    await kv().setKeyValue(key, JSON.stringify({ v: 1, paid: next }))
  })
}

export async function updatePaidAddress(chain: string, identityKey: string, at: number, txid: string): Promise<void> {
  const key = paidAddressKey(chain, identityKey)
  await enqueue(async () => {
    const next = (await readPaidAddresses(key)).map(p => (p.at === at ? { ...p, txid } : p))
    await kv().setKeyValue(key, JSON.stringify({ v: 1, paid: next }))
  })
}

/** For a payment that was stored and then not signed. */
export async function removePaidAddress(chain: string, identityKey: string, at: number): Promise<void> {
  const key = paidAddressKey(chain, identityKey)
  await enqueue(async () => {
    const next = (await readPaidAddresses(key)).filter(p => p.at !== at)
    await kv().setKeyValue(key, JSON.stringify({ v: 1, paid: next }))
  })
}
