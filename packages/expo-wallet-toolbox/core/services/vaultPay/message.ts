/**
 * The compact messages of a vault-to-vault payment (BRC-282): the signed
 * request and the transaction. Both start with the same four bytes, and the
 * first (0xff) starts no BEEF and no payment frame, so an older parser refuses
 * the message.
 *
 * A vault lock is 39 to 45 KB of template around 52 to 100 bytes of
 * parameters. The transaction message replaces each lock by those parameters.
 * A script is replaced only when the template rebuilds exactly its bytes, and
 * the reader checks the SHA-256 of the rebuilt transaction.
 */
import { Hash, ProtoWallet, Script, Utils } from '@bsv/sdk'
import { bakedCommitments, buildLock, R1C_LOCK_LEN, R1C_MAX_KEYS } from '../vault/r1comb'
import { VAULT_PQC_LOCK_LEN, WotsPlusRfc8391 } from '../vaultPqc/template'
import {
  decodeVaultAddress,
  encodeVaultAddress,
  vaultAddressBytes,
  vaultAddressFromBytes,
  vaultAddressLock,
  type VaultAddress
} from './address'
import { VaultPayError } from './errors'

const MAGIC = [0xff, 0x56, 0x32, 0x56]
const FORMAT_VERSION = 1
const KIND_REQUEST = 1
const KIND_TRANSACTION = 2
/** One-line text form, for carriers of text. */
export const VAULT_PAY_TEXT_PREFIX = 'bsvvault:'

export const VAULT_REQUEST_MAX_OUTPUTS = 16
export const VAULT_REQUEST_MAX_COMPANIONS = 2
export const VAULT_REQUEST_MAX_SCRIPT = 2_500
export const VAULT_REQUEST_MAX_MARKER_SATS = 1_000
/** Limit on the rebuilt transaction, so a small message cannot ask for a huge buffer. */
export const VAULT_TRANSACTION_MAX_BYTES = 4 * 1024 * 1024
const MAX_SATS = 21e14

/** BRC-268's signature arguments, unchanged. */
export const VAULT_PAYMENT_SIGNATURE = {
  protocolID: [2, 'vault payment'] as [2, string],
  keyID: '1',
  counterparty: 'anyone' as const
}

export type VaultRequestNetwork = 'main' | 'test'
const NETWORKS: VaultRequestNetwork[] = ['main', 'test']

export type VaultRequestOutput =
  | { satoshis: number; address: VaultAddress }
  /** A companion of the address before it, as script hex. */
  | { satoshis: number; script: string }

export interface VaultRequestTerms {
  network: VaultRequestNetwork
  identityKey: string
  /** Unix seconds. */
  expiry: number
  /** 32 hex. */
  nonce: string
  outputs: VaultRequestOutput[]
}

export interface VaultRequest extends VaultRequestTerms {
  /** DER bytes. */
  signature: number[]
  /** How to return the transaction by radio (a `bsvpay1:` session). Not signed. */
  session?: string
}

export type VaultPayMessage =
  | { kind: 'request'; request: VaultRequest }
  | { kind: 'transaction'; nonce: string; beef: number[] }

const invalid = (why: string): VaultPayError => new VaultPayError('message-invalid', why)
const hexBytes = (hex: string): number[] => Utils.toArray(hex, 'hex') as number[]
const isSafeNat = (n: number): boolean => Number.isSafeInteger(n) && n >= 0

export function toBase64Url(bytes: number[]): string {
  return Utils.toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function fromBase64Url(text: string): number[] {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw invalid('malformed base64url')
  const bytes = Utils.toArray(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64') as number[]
  if (toBase64Url(bytes) !== text) throw invalid('malformed base64url')
  return bytes
}

const isP2pkhHex = (hex: string): boolean => /^76a914[0-9a-f]{40}88ac$/.test(hex)

/** Every rule on the terms that needs no wallet, key or clock. */
function checkTerms(r: VaultRequestTerms): void {
  if (!NETWORKS.includes(r.network)) throw invalid('unknown network')
  if (!/^0[23][0-9a-f]{64}$/.test(r.identityKey)) throw invalid('malformed identity key')
  if (!isSafeNat(r.expiry) || r.expiry === 0) throw invalid('malformed expiry')
  if (!/^[0-9a-f]{32}$/.test(r.nonce)) throw invalid('malformed nonce')
  if (r.outputs.length < 1 || r.outputs.length > VAULT_REQUEST_MAX_OUTPUTS) throw invalid('wrong number of outputs')
  let companions = VAULT_REQUEST_MAX_COMPANIONS // the first line must be an address
  const seen = new Set<string>()
  for (const output of r.outputs) {
    if (!isSafeNat(output.satoshis) || output.satoshis > MAX_SATS) throw invalid('malformed amount')
    let id: string
    if ('address' in output) {
      companions = 0
      if (output.satoshis === 0) throw invalid('an address with no amount')
      const { address } = output
      // The lock alone decides: two salts over the same commitments are one script.
      id = address.type === 'r1c' ? address.commitments.join() : address.ecdsaHash + address.wotsHash
    } else {
      if (++companions > VAULT_REQUEST_MAX_COMPANIONS) throw invalid('a companion output without its address')
      if (!/^([0-9a-f]{2})+$/.test(output.script) || output.script.length > VAULT_REQUEST_MAX_SCRIPT * 2) {
        throw invalid('malformed companion script')
      }
      const marker =
        isP2pkhHex(output.script) && output.satoshis >= 1 && output.satoshis <= VAULT_REQUEST_MAX_MARKER_SATS
      const record = output.script.startsWith('006a') && output.satoshis === 0
      if (!marker && !record) throw invalid('a companion output that is not a marker or a record')
      id = output.script
    }
    if (seen.has(id)) throw invalid('the same script occurs twice')
    seen.add(id)
  }
}

/** The signed text (BRC-268 payload, version 2). */
export function vaultRequestPayload(r: VaultRequestTerms): string {
  checkTerms(r)
  return [
    'vault-payment',
    'v2',
    r.network,
    r.identityKey,
    String(r.expiry),
    r.nonce,
    String(r.outputs.length),
    ...r.outputs.map(o =>
      'address' in o
        ? `${o.satoshis} ${encodeVaultAddress(o.address)}`
        : `${o.satoshis} r ${toBase64Url(hexBytes(o.script))}`
    )
  ].join('\n')
}

/** Reads the signed text; it must be exactly what vaultRequestPayload writes. */
export function parseVaultRequestPayload(text: string): VaultRequestTerms {
  const lines = text.split('\n')
  if (lines[0] !== 'vault-payment' || lines[1] !== 'v2') throw invalid('not a version 2 vault payment request')
  const terms: VaultRequestTerms = {
    network: lines[2] as VaultRequestNetwork,
    identityKey: lines[3] ?? '',
    expiry: Number(lines[4]),
    nonce: lines[5] ?? '',
    outputs: lines.slice(7).map(line => {
      const parts = line.split(' ')
      const satoshis = Number(parts[0])
      if (parts.length === 3 && parts[1] === 'r') return { satoshis, script: Utils.toHex(fromBase64Url(parts[2])) }
      if (parts.length === 2) return { satoshis, address: decodeVaultAddress(parts[1]) }
      throw invalid('malformed output line')
    })
  }
  if (vaultRequestPayload(terms) !== text) throw invalid('the request is not in its canonical form')
  return terms
}

/** True when the signature is the recipient's (BRC-268: the anyone-child of the identity key). */
export async function verifyVaultRequestSignature(r: VaultRequest): Promise<boolean> {
  try {
    const { valid } = await new ProtoWallet('anyone').verifySignature({
      data: Utils.toArray(vaultRequestPayload(r), 'utf8') as number[],
      signature: r.signature,
      protocolID: VAULT_PAYMENT_SIGNATURE.protocolID,
      keyID: VAULT_PAYMENT_SIGNATURE.keyID,
      counterparty: r.identityKey
    })
    return valid
  } catch {
    return false
  }
}

/** The outputs a payment starts with, in order: script hex and satoshis. */
export function vaultRequestOutputs(r: VaultRequestTerms): { satoshis: number; lockingScript: string }[] {
  checkTerms(r)
  return r.outputs.map(o => ({
    satoshis: o.satoshis,
    lockingScript: 'address' in o ? vaultAddressLock(o.address).toHex() : o.script
  }))
}

/** What the recipient's vaults receive (the companions are not part of it). */
export const vaultRequestAmount = (r: VaultRequestTerms): number =>
  r.outputs.reduce((sum, o) => sum + ('address' in o ? o.satoshis : 0), 0)

// ── the binary forms ─────────────────────────────────────────────────────

function header(kind: number): Utils.Writer {
  return new Utils.Writer().write([...MAGIC, FORMAT_VERSION, kind])
}

const writeSized = (w: Utils.Writer, bytes: number[]): void => {
  w.writeVarIntNum(bytes.length).write(bytes)
}

export function encodeVaultRequest(r: VaultRequest): number[] {
  checkTerms(r)
  if (r.signature.length < 8 || r.signature.length > 72) throw invalid('malformed signature')
  const w = header(KIND_REQUEST)
  w.writeUInt8(NETWORKS.indexOf(r.network))
  w.write(hexBytes(r.identityKey))
  w.writeVarIntNum(r.expiry)
  w.write(hexBytes(r.nonce))
  w.writeVarIntNum(r.outputs.length)
  for (const o of r.outputs) {
    w.writeVarIntNum(o.satoshis)
    w.writeUInt8('address' in o ? 1 : 2)
    writeSized(w, 'address' in o ? vaultAddressBytes(o.address) : hexBytes(o.script))
  }
  writeSized(w, r.signature)
  if (r.session !== undefined) {
    w.writeUInt8(1)
    writeSized(w, Utils.toArray(r.session, 'utf8') as number[])
  }
  return w.toArray()
}

/** Bounds-checked reads: the SDK Reader returns short data at the end. */
class Bytes {
  private at = 0
  constructor(private readonly data: ArrayLike<number>) {}
  get left(): number {
    return this.data.length - this.at
  }
  take(n: number): number[] {
    if (n > this.left) throw invalid('the message ends too early')
    const out = new Array<number>(n)
    for (let i = 0; i < n; i++) out[i] = this.data[this.at + i]
    this.at += n
    return out
  }
  byte(): number {
    return this.take(1)[0]
  }
  varint(): number {
    const first = this.byte()
    if (first < 0xfd) return first
    const size = first === 0xfd ? 2 : first === 0xfe ? 4 : 8
    const value = this.take(size).reduceRight((acc, b) => acc * 256 + b, 0)
    const floor = size === 2 ? 0xfd : size === 4 ? 0x10000 : 0x100000000
    if (!Number.isSafeInteger(value) || value < floor) throw invalid('malformed number')
    return value
  }
  sized(max: number): number[] {
    const n = this.varint()
    if (n > max) throw invalid('a field is too long')
    return this.take(n)
  }
}

function readRequest(b: Bytes): VaultRequest {
  const network = NETWORKS[b.byte()]
  const identityKey = Utils.toHex(b.take(33))
  const expiry = b.varint()
  const nonce = Utils.toHex(b.take(16))
  const count = b.varint()
  if (count > VAULT_REQUEST_MAX_OUTPUTS) throw invalid('wrong number of outputs')
  const outputs: VaultRequestOutput[] = []
  for (let i = 0; i < count; i++) {
    const satoshis = b.varint()
    const type = b.byte()
    const body = b.sized(VAULT_REQUEST_MAX_SCRIPT)
    if (type === 1) outputs.push({ satoshis, address: vaultAddressFromBytes(body) })
    else if (type === 2) outputs.push({ satoshis, script: Utils.toHex(body) })
    else throw invalid('unknown output type')
  }
  const signature = b.sized(72)
  let session: string | undefined
  // Unknown extensions are not under the signature and change nothing: skipped.
  while (b.left > 0) {
    const type = b.byte()
    const value = b.sized(4_096)
    if (type === 1) session = Utils.toUTF8(value)
  }
  const request: VaultRequest = {
    network,
    identityKey,
    expiry,
    nonce,
    outputs,
    signature,
    ...(session === undefined ? {} : { session })
  }
  checkTerms(request)
  return request
}

const SEGMENT_LITERAL = 0
const SEGMENT_R1C = 1
const SEGMENT_PQC = 2

/** The parameters of a vault lock, or null when no template rebuilds these bytes. */
function lockParameters(script: number[]): number[] | null {
  try {
    if (script.length === VAULT_PQC_LOCK_LEN) {
      const view = Uint8Array.from(script)
      const { ecdsaPublicKeyHash, wotsPublicKeyHash } = WotsPlusRfc8391.decode({ toUint8Array: () => view } as never)
      const params = [SEGMENT_PQC, ...Array.from(ecdsaPublicKeyHash), ...Array.from(wotsPublicKeyHash)]
      return sameBytes(expandLock(new Bytes(params)), script) ? params : null
    }
    const commitments = bakedCommitments(Script.fromBinary(script))
    return [SEGMENT_R1C, commitments.length, ...hexBytes(commitments.join(''))]
  } catch {
    return null
  }
}

function expandLock(b: Bytes): number[] {
  const type = b.byte()
  if (type === SEGMENT_PQC) {
    return vaultAddressLock({
      type: 'pqc',
      ecdsaHash: Utils.toHex(b.take(20)),
      wotsHash: Utils.toHex(b.take(32))
    }).toBinary()
  }
  if (type !== SEGMENT_R1C) throw invalid('unknown segment')
  const n = b.byte()
  if (n < 1 || n > R1C_MAX_KEYS) throw invalid('wrong number of keys')
  const commitments: string[] = []
  for (let i = 0; i < n; i++) commitments.push(Utils.toHex(b.take(20)))
  // The lock does not contain the salt, so any salt gives the same script.
  return buildLock({ commitments, saltHex64: '00'.repeat(32) }).toBinary()
}

const sameBytes = (a: ArrayLike<number>, b: ArrayLike<number>): boolean => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

const LOCK_LENGTHS = new Set([
  VAULT_PQC_LOCK_LEN,
  ...Array.from({ length: R1C_MAX_KEYS }, (_, i) => R1C_LOCK_LEN(i + 1))
])

/** `beef` is Atomic BEEF (BRC-95). `nonce` ties it to its request. */
export function encodeVaultTransaction(nonce: string, beef: number[]): number[] {
  if (!/^[0-9a-f]{32}$/.test(nonce)) throw invalid('malformed nonce')
  if (beef.length === 0 || beef.length > VAULT_TRANSACTION_MAX_BYTES) throw invalid('the transaction is too large')
  const w = header(KIND_TRANSACTION)
  w.write(hexBytes(nonce))
  w.writeVarIntNum(beef.length)
  w.write(Hash.sha256(beef) as number[])
  let from = 0
  const literal = (to: number): void => {
    if (to > from) {
      w.writeUInt8(SEGMENT_LITERAL)
      writeSized(w, beef.slice(from, to))
    }
  }
  for (let i = 0; i + 3 <= beef.length; i++) {
    // A script of 253 to 65,535 bytes follows `fd` and its length.
    if (beef[i] !== 0xfd) continue
    const length = beef[i + 1] + beef[i + 2] * 256
    const start = i + 3
    if (!LOCK_LENGTHS.has(length) || start + length > beef.length) continue
    const params = lockParameters(beef.slice(start, start + length))
    if (!params) continue
    literal(start)
    w.write(params)
    from = start + length
    i = from - 1
  }
  literal(beef.length)
  return w.toArray()
}

function readTransaction(b: Bytes): { nonce: string; beef: number[] } {
  const nonce = Utils.toHex(b.take(16))
  const length = b.varint()
  if (length === 0 || length > VAULT_TRANSACTION_MAX_BYTES) throw invalid('the transaction is too large')
  const digest = b.take(32)
  const beef = new Array<number>(length)
  let at = 0
  while (b.left > 0) {
    const type = b.byte()
    let bytes: number[]
    if (type === SEGMENT_LITERAL) bytes = b.sized(length)
    else if (type === SEGMENT_PQC) bytes = expandLock(new Bytes([type, ...b.take(52)]))
    else if (type === SEGMENT_R1C) {
      const n = b.byte()
      if (n > R1C_MAX_KEYS) throw invalid('wrong number of keys')
      bytes = expandLock(new Bytes([type, n, ...b.take(20 * n)]))
    } else throw invalid('unknown segment')
    if (at + bytes.length > length) throw invalid('the transaction is longer than it says')
    for (let i = 0; i < bytes.length; i++) beef[at + i] = bytes[i]
    at += bytes.length
  }
  if (at !== length || !sameBytes(Hash.sha256(beef) as number[], digest)) {
    throw invalid('the transaction does not match its checksum')
  }
  return { nonce, beef }
}

/** True for the first bytes of a vault payment message. */
export const isVaultPayMessage = (bytes: ArrayLike<number>): boolean =>
  bytes.length > MAGIC.length && MAGIC.every((m, i) => bytes[i] === m)

/** Reads either message, or throws VaultPayError 'message-invalid'. */
export function decodeVaultPayMessage(bytes: ArrayLike<number>): VaultPayMessage {
  if (!isVaultPayMessage(bytes)) throw invalid('not a vault payment message')
  const b = new Bytes(bytes)
  b.take(MAGIC.length)
  const version = b.byte()
  if (version !== FORMAT_VERSION) throw invalid(`unsupported message version ${version}`)
  const kind = b.byte()
  try {
    if (kind === KIND_REQUEST) return { kind: 'request', request: readRequest(b) }
    if (kind === KIND_TRANSACTION) return { kind: 'transaction', ...readTransaction(b) }
  } catch (e) {
    if (e instanceof VaultPayError) throw e
    throw invalid(e instanceof Error ? e.message : 'unreadable message')
  }
  throw invalid('unknown message kind')
}

export const vaultPayText = (bytes: number[]): string => VAULT_PAY_TEXT_PREFIX + toBase64Url(bytes)

export const isVaultPayText = (text: string): boolean => text.trim().startsWith(VAULT_PAY_TEXT_PREFIX)

export function vaultPayBytesFromText(text: string): number[] {
  if (!isVaultPayText(text)) throw invalid('not a vault payment code')
  return fromBase64Url(text.trim().slice(VAULT_PAY_TEXT_PREFIX.length))
}
