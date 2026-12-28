/**
 * V addresses: BRC-267 (R1 Comb, type 0x01) and BRC-269 (WOTS+ RFC 8391,
 * type 0x02). Base58check with a two-byte version prefix chosen so that every
 * address starts with "V".
 */
import { LockingScript, Utils } from '@bsv/sdk'
import { buildLock, R1C_MAX_KEYS } from '../vault/r1comb'
import { WotsPlusRfc8391 } from '../vaultPqc/template'
import { VaultPayError } from './errors'

const R1C_TYPE = 0x01
const PQC_TYPE = 0x02
/** BRC-267 section 5, by key count. */
const R1C_PREFIXES: Record<number, string> = { 1: '02ba', 2: '2c4e', 3: '0c6c', 4: '037c', 5: '0100' }
const PQC_PREFIX = '0c07'

export type VaultAddress =
  | { type: 'r1c'; salt: string; commitments: string[] }
  | { type: 'pqc'; ecdsaHash: string; wotsHash: string }

const invalid = (why: string): VaultPayError => new VaultPayError('message-invalid', `V address: ${why}`)
const isHex = (value: string, bytes: number): boolean => new RegExp(`^[0-9a-f]{${bytes * 2}}$`).test(value)

/** Version prefix, type byte and body: the address without its checksum. */
export function vaultAddressBytes(a: VaultAddress): number[] {
  if (a.type === 'pqc') {
    if (!isHex(a.ecdsaHash, 20) || !isHex(a.wotsHash, 32)) throw invalid('malformed key hashes')
    return Utils.toArray(`${PQC_PREFIX}02${a.ecdsaHash}${a.wotsHash}`, 'hex') as number[]
  }
  const n = a.commitments.length
  if (n < 1 || n > R1C_MAX_KEYS) throw invalid(`${n} keys`)
  if (!isHex(a.salt, 32) || a.commitments.some(c => !isHex(c, 20))) throw invalid('malformed salt or commitment')
  if (new Set(a.commitments).size !== n) throw invalid('duplicate commitment')
  return Utils.toArray(`${R1C_PREFIXES[n]}010${n}${a.salt}${a.commitments.join('')}`, 'hex') as number[]
}

/** Strict: the prefix, the type, the key count and the length must agree. */
export function vaultAddressFromBytes(bytes: number[]): VaultAddress {
  const hex = Utils.toHex(bytes)
  const type = bytes[2]
  let address: VaultAddress
  if (type === PQC_TYPE && bytes.length === 55) {
    address = { type: 'pqc', ecdsaHash: hex.slice(6, 46), wotsHash: hex.slice(46) }
  } else if (type === R1C_TYPE && bytes.length >= 56 && bytes.length === 36 + 20 * bytes[3]) {
    const commitments: string[] = []
    for (let i = 0; i < bytes[3]; i++) commitments.push(hex.slice(72 + 40 * i, 112 + 40 * i))
    address = { type: 'r1c', salt: hex.slice(8, 72), commitments }
  } else {
    throw invalid('unknown type or length')
  }
  if (Utils.toHex(vaultAddressBytes(address)) !== hex) throw invalid('the prefix does not match the contents')
  return address
}

export function encodeVaultAddress(a: VaultAddress): string {
  const bytes = vaultAddressBytes(a)
  return Utils.toBase58Check(bytes.slice(2), bytes.slice(0, 2))
}

export function decodeVaultAddress(text: string): VaultAddress {
  let prefix: number[]
  let data: number[]
  try {
    const decoded = Utils.fromBase58Check(text, undefined, 2)
    prefix = Array.from(decoded.prefix as number[])
    data = Array.from(decoded.data as number[])
  } catch {
    throw invalid('bad checksum or alphabet')
  }
  return vaultAddressFromBytes([...prefix, ...data])
}

/** The exact locking script an address pays. */
export function vaultAddressLock(a: VaultAddress): LockingScript {
  if (a.type === 'r1c') return buildLock({ commitments: a.commitments, saltHex64: a.salt })
  const lock = new WotsPlusRfc8391().lock(
    Utils.toArray(a.ecdsaHash, 'hex') as number[],
    Utils.toArray(a.wotsHash, 'hex') as number[]
  )
  // Re-wrap with this package's @bsv/sdk: the template links its own SDK copy.
  return LockingScript.fromBinary(lock.toBinary())
}
