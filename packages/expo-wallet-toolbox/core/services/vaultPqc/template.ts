/**
 * Adapter over the @bsv/templates PostQuantumWallet template (hybrid ECDSA + WOTS+).
 * Keeps the Post-quantum Vault's imports of the template in one place.
 */
export {
  PostQuantumWallet,
  wotsPlusPublicKey,
  wotsPlusSign,
  wotsPlusVerify
} from '@bsv/templates/PostQuantumWallet.ts'

/** Byte length of a PostQuantumWallet locking script (20-byte hashes). */
export const VAULT_PQC_LOCK_LEN = 19636

/** Declared unlockingScriptLength of a PostQuantumWallet input. */
export const VAULT_PQC_UNLOCK_LEN = 2320
