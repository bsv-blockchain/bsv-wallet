/**
 * Retired PIV slots a Vault key may occupy.
 *
 * YubiKey PIV retired slots are 0x82 through 0x95 (Retired 1–20). Slot 0x82
 * remains the default so a caller that omits `slot`, and a key record written
 * before slots were selectable, keep today's behavior. Authentication slots
 * (0x9A, 0x9C, 0x9D, 0x9E), the card-management slot 0x9B, the attestation
 * slot 0xF9, and the retired-adjacent bytes 0x80 and 0x81 are rejected.
 *
 * A vault member is the pair (YubiKey serial, slot). Members of one vault may
 * use different slots. One serial still maps to one slot inside a single vault.
 * The on-chain salt HMAC stays serial-only (`vaultSaltHmacData`) so existing
 * locks keep verifying; the slot travels in the key record and is what signing
 * uses.
 */
import { VaultError } from './types'

/** Retired 1. Default when a caller omits the slot, and when a stored record has none. */
export const VAULT_SLOT = 0x82
export const VAULT_SLOT_MIN = 0x82
export const VAULT_SLOT_MAX = 0x95

/** How many retired slots one YubiKey can hold a Vault key in. */
export const VAULT_RETIRED_SLOT_COUNT = VAULT_SLOT_MAX - VAULT_SLOT_MIN + 1

export function isRetiredVaultSlot(slot: unknown): slot is number {
  return typeof slot === 'number' && Number.isInteger(slot) && slot >= VAULT_SLOT_MIN && slot <= VAULT_SLOT_MAX
}

/** Throws `slot-invalid` unless `slot` is an integer from 0x82 through 0x95. */
export function assertRetiredVaultSlot(slot: number): number {
  if (!Number.isInteger(slot) || slot < VAULT_SLOT_MIN || slot > VAULT_SLOT_MAX) {
    const shown = Number.isInteger(slot) ? `0x${slot.toString(16)}` : String(slot)
    throw new VaultError('slot-invalid', `PIV slot ${shown} is not a retired slot (0x82–0x95)`)
  }
  return slot
}

/** Missing means 0x82. Anything outside 0x82–0x95, including non-integers, is `slot-invalid`. */
export function resolveVaultSlot(slot: number | null | undefined): number {
  if (slot === undefined || slot === null) return VAULT_SLOT
  return assertRetiredVaultSlot(slot)
}

/**
 * First empty retired slot, scanning 0x82, 0x83, … 0x95.
 * `no-free-vault-slot` when all twenty hold a key.
 */
export function selectEmptyRetiredSlot(occupied: ReadonlySet<number>): number {
  for (let slot = VAULT_SLOT_MIN; slot <= VAULT_SLOT_MAX; slot++) {
    if (!occupied.has(slot)) return slot
  }
  throw new VaultError('no-free-vault-slot', 'Every retired PIV slot 0x82–0x95 already holds a key')
}

/** Subject CN Yubico puts on a slot attestation certificate, e.g. slot 0x82 → `… 82`. */
export function vaultAttestationSubjectCn(slot: number): string {
  const retired = resolveVaultSlot(slot)
  return `YubiKey PIV Attestation ${retired.toString(16)}`
}
