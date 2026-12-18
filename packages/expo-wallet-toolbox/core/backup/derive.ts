/**
 * Backup identity derivation.
 *
 * The derived key here signs every auth proof, so the server only ever sees a pseudonym
 * rather than the wallet's real identity key. It does NOT encrypt: the log's encryption
 * key comes from a separate hardened branch of the seed (encryptionKey.ts), so an attacker
 * who recovers the primary key from its public identity key reaches this pseudonym, but
 * not the backup contents.
 *
 * The chain is part of the derivation (via the keyID), so each network gets an unrelated
 * pseudonym: a testnet wallet cannot list or download mainnet backups, and vice versa.
 */
import { CompletedProtoWallet, KeyDeriver, PrivateKey } from '@bsv/sdk'
import { BACKUP_PROTOCOL, backupKeyId, type BackupChain } from './constants'

/**
 * Derive the backup auth wallet from the wallet's primary key (m/0'/n') and the network.
 *
 * Used only to sign the per-request auth proofs (BackupClient). A dedicated wallet rather
 * than the app's main one keeps those proofs clear of WalletPermissionsManager, so they can
 * never raise a protocol-permission prompt or a spending-authorisation gate.
 */
export function deriveBackupWallet(primaryKey: number[], chain: BackupChain): CompletedProtoWallet {
  return new CompletedProtoWallet(deriveBackupKey(primaryKey, chain))
}

/** The private key behind the backup identity for one network. */
export function deriveBackupKey(primaryKey: number[], chain: BackupChain): PrivateKey {
  const deriver = new KeyDeriver(new PrivateKey(primaryKey))
  return deriver.derivePrivateKey(BACKUP_PROTOCOL, backupKeyId(chain), 'self')
}

/**
 * The server-visible account address: a compressed public key in DER hex.
 *
 * This is never the wallet's identity key, and the server has no other way to address an
 * account — there is no identity field anywhere in the API. One seed yields a DIFFERENT
 * pseudonym per network, so mainnet and testnet logs live in separate server accounts.
 */
export function backupPseudonym(primaryKey: number[], chain: BackupChain): string {
  return deriveBackupKey(primaryKey, chain).toPublicKey().toString()
}
