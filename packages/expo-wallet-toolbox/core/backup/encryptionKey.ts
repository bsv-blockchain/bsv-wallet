/**
 * Backup encryption key.
 *
 * The backup log holds the only copy of what the seed cannot rebuild: change-output
 * suffixes, BRC-29 derivation data, the metadata that says which keys hold the funds. So
 * its key must not fall to an attacker who can only see public keys.
 *
 * The key therefore never touches the primary key (m/0'/n'), whose public half is the
 * wallet's identity key and is published widely. It comes from its own hardened BIP32
 * branch, m/1651209584'/n' (see profilePaths), then through HKDF-SHA256 to a 256-bit AES
 * key. A hardened child is HMAC-SHA512 of its parent's PRIVATE key, so no public key
 * anywhere, nor the private key behind one, leads to it: only the seed does. No public key
 * of this branch is ever used, stored, published or sent. (The SDK's HD object computes
 * one in memory during derivation; nothing reads it.)
 *
 * The cipher is AES-256-GCM through the SDK's SymmetricKey, the same envelope
 * wallet.encrypt produced before, so the codec's byte format is unchanged. What changed is
 * only where the key comes from.
 *
 * The server account (the pseudonym that signs each request) still derives from the
 * primary key with BRC-42; see derive.ts. That key authenticates, it never encrypts.
 *
 * FROZEN once any backup exists: the path, the salt and the info string. A change
 * orphans every blob already written, with no error shown to anyone.
 */
import { Hash, SymmetricKey, Utils } from '@bsv/sdk'
import type { BackupChain } from './constants'

/** HKDF salt. Fixed, public, and only a domain label: the seed supplies the entropy. */
export const BACKUP_ENCRYPTION_HKDF_SALT = 'bsv wallet backup log'

/** HKDF info. The chain is folded in, so each network gets an unrelated key. */
export function backupEncryptionInfo(chain: BackupChain): string {
  return `aes-256-gcm key v1 ${chain}`
}

const SHA256_BYTES = 32

/**
 * HKDF-SHA256 (RFC 5869): extract with `salt`, expand with `info` to `length` bytes.
 * An empty salt means a string of zeros, as the RFC specifies.
 */
export function hkdfSha256(ikm: number[], salt: number[], info: number[], length: number): number[] {
  if (!Number.isInteger(length) || length < 1 || length > 255 * SHA256_BYTES) {
    throw new Error(`hkdfSha256: output length ${length} is outside 1..${255 * SHA256_BYTES}`)
  }
  const prk = Hash.sha256hmac(salt.length > 0 ? salt : new Array(SHA256_BYTES).fill(0), ikm)
  const okm: number[] = []
  let block: number[] = []
  for (let i = 1; okm.length < length; i++) {
    block = Hash.sha256hmac(prk, [...block, ...info, i])
    okm.push(...block)
  }
  return okm.slice(0, length)
}

/**
 * The AES-256-GCM key for one profile's backup log on one network.
 *
 * @param backupKey the 32-byte BIP32 private key at m/1651209584'/n' (ProfileKeys.backupKey).
 *   Exactly 32 bytes: PrivateKey.toArray() drops leading zeros, and a short input would
 *   derive a different key with no error.
 */
export function deriveBackupEncryptionKey(backupKey: number[], chain: BackupChain): SymmetricKey {
  if (backupKey.length !== 32) {
    throw new Error(`deriveBackupEncryptionKey: expected 32 bytes of key material, got ${backupKey.length}`)
  }
  const okm = hkdfSha256(
    backupKey,
    Utils.toArray(BACKUP_ENCRYPTION_HKDF_SALT, 'utf8'),
    Utils.toArray(backupEncryptionInfo(chain), 'utf8'),
    32
  )
  return new SymmetricKey(okm)
}
