/**
 * Post-quantum Vault derivation: vault id, salts, check challenge, WOTS+ keys,
 * ECDSA keys and locking scripts. Everything is rebuilt from the wallet root
 * and the one-time-password value m_i; nothing secret is stored.
 */
import { Hash, LockingScript, Utils } from '@bsv/sdk'
import type { WalletInterface } from '@bsv/sdk'
import { WotsPlusRfc8391, wotsPlusKeygen } from './template'

export type PqcWallet = Pick<WalletInterface, 'createHmac' | 'getPublicKey' | 'createSignature'>

export const VAULT_PQC_ID_PROTOCOL = [2, 'vault pqc id'] as const
export const VAULT_PQC_SALT_PROTOCOL = [2, 'vault pqc salt'] as const
export const VAULT_PQC_KEY_PROTOCOL = [2, 'vault pqc'] as const
export const VAULT_PQC_MARKER_PROTOCOL = [2, 'vault pqc marker'] as const

const utf8 = (s: string): number[] => Utils.toArray(s, 'utf8') as number[]
const hexBytes = (h: string): number[] => Utils.toArray(h, 'hex') as number[]

/** vaultId = hex(HMAC(['vault pqc id'], keyID String(g), self, utf8('vault pqc id'))). */
export async function deriveVaultId(w: PqcWallet, admin: string, g: number): Promise<string> {
  const { hmac } = await w.createHmac(
    {
      protocolID: [...VAULT_PQC_ID_PROTOCOL],
      keyID: String(g),
      counterparty: 'self',
      data: utf8('vault pqc id')
    },
    admin
  )
  return Utils.toHex(hmac)
}

/** salt_i = HMAC(['vault pqc salt'], keyID String(i), self, vaultId bytes) (32 bytes). */
export async function deriveSalt(w: PqcWallet, admin: string, vaultId: string, i: number): Promise<number[]> {
  const { hmac } = await w.createHmac(
    {
      protocolID: [...VAULT_PQC_SALT_PROTOCOL],
      keyID: String(i),
      counterparty: 'self',
      data: hexBytes(vaultId)
    },
    admin
  )
  return hmac
}

/** C = SHA-256(utf8('bsv vault pqc check') || vaultId bytes), as 64 hex. The tap
 * sends C to the OTP slot and compares the answer with the stored check value. */
export function checkChallenge(vaultId: string): string {
  return Utils.toHex(Hash.sha256([...utf8('bsv vault pqc check'), ...hexBytes(vaultId)]))
}

/**
 * The one-time WOTS+ key (RFC 8391 WOTSP-SHA2_256) from the 40-byte OTP
 * response m_i (hex). skSeed = SHA-256("bsv vault pqc wots seed" || m),
 * pubSeed = SHA-256("bsv vault pqc wots pub seed" || m), at the default
 * address (layer 0, tree 0, index 0: SPEC section 4.2 for a key outside an
 * XMSS tree). `seed` is secret: callers zero it after use.
 */
export function wotsKeysFromM(mHex: string): {
  seed: number[]
  pubSeed: number[]
  otsAddress: number[]
  publicKey: number[]
} {
  const m = hexBytes(mHex)
  const seed = Hash.sha256([...utf8('bsv vault pqc wots seed'), ...m])
  const pubSeed = Hash.sha256([...utf8('bsv vault pqc wots pub seed'), ...m])
  const key = wotsPlusKeygen(seed, pubSeed)
  // keygen copies the seeds; keep its copies and zero the inputs so only the
  // returned arrays hold the secret.
  seed.fill(0)
  return { seed: key.skSeed, pubSeed: key.pubSeed, otsAddress: key.otsAddress, publicKey: key.publicKey }
}

/** ECDSA key id: "<g>-<i>" so two generations never share a key for one index. */
export function ecdsaKeyId(g: number, i: number): string {
  return `${g}-${i}`
}

/** Marker key id: "<chain>:<g>-<i>" so networks stay apart. */
export function markerKeyId(chain: string, g: number, i: number): string {
  return `${chain}:${g}-${i}`
}

export async function deriveEcdsaPublicKey(w: PqcWallet, admin: string, g: number, i: number): Promise<string> {
  const { publicKey } = await w.getPublicKey(
    { protocolID: [...VAULT_PQC_KEY_PROTOCOL], keyID: ecdsaKeyId(g, i), counterparty: 'self' },
    admin
  )
  return publicKey
}

/** lock_i = WotsPlusRfc8391.lock(HASH160(ecdsaPk), SHA-256(wotsPk)). */
export function buildVaultPqcLock(ecdsaPublicKeyHex: string, wotsPublicKey: number[]): LockingScript {
  const lock = new WotsPlusRfc8391().lock(
    Hash.hash160(hexBytes(ecdsaPublicKeyHex)),
    WotsPlusRfc8391.wotsPublicKeyHash(wotsPublicKey)
  )
  // Re-wrap with this package's @bsv/sdk: the template links its own SDK copy, whose class is not type-compatible.
  return LockingScript.fromBinary(lock.toBinary())
}
