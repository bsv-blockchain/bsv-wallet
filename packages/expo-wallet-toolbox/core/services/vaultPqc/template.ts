/**
 * Adapter over the @bsv/templates WotsPlusRfc8391 template: the canonical
 * `wots-plus-rfc8391` script template of bsv-blockchain/script-templates
 * (hybrid ECDSA + RFC 8391 WOTSP-SHA2_256). Keeps the Post-quantum Vault's
 * imports of the template in one place.
 */
import { WotsPlusRfc8391 } from '@bsv/templates/WotsPlusRfc8391.ts'

export { WotsPlusRfc8391, wotsPlusKeygen, wotsPlusSign, wotsPlusVerify } from '@bsv/templates/WotsPlusRfc8391.ts'

/** Byte length of a wots-plus-rfc8391 locking script (SPEC section 2.2): 39,619. */
export const VAULT_PQC_LOCK_LEN: number = WotsPlusRfc8391.lockingScriptByteLength

/** Declared unlockingScriptLength of a wots-plus-rfc8391 input: the SPEC
 * maximum (section 5), 2,361 bytes. */
export const VAULT_PQC_UNLOCK_LEN: number = WotsPlusRfc8391.maxUnlockingScriptLength
