/**
 * Vault domain types — shared by the store, the ceremony controller, the
 * transfers and the UI. No React, no I/O.
 *
 * There is no sealed private YubiKey material or seed-derived spending
 * authority: the enrolled YubiKeys are the spending keys. The wallet root
 * derives deterministic HMAC salts from the ordered serial list.
 * The locking script commits only to HASH160(salt||table) — a set of 20-byte
 * commitments, one per enrolled key. The salt itself never appears in the
 * lock; it is supplied only in the spending witness (buildUnlock, r1comb.ts)
 * and is mirrored into customInstructions purely so the wallet can index and
 * re-derive it locally. customInstructions are accepted only after they are
 * shown to rebuild the exact baked commitment set
 * (verifyInstructionsAgainstLock, transfers.ts).
 */

export type VaultErrorCode =
  | 'unsupported-platform'
  | 'no-key'
  | 'wrong-key'
  | 'pin-required'
  | 'pin-invalid'
  | 'pin-locked'
  | 'puk-invalid'
  | 'puk-locked'
  | 'touch-timeout'
  | 'key-removed-mid-op'
  /** Another transfer still owns the single process-wide hardware signer. */
  | 'ceremony-active'
  /** Wallet or chain changed while a scoped vault operation was in flight. */
  | 'scope-changed'
  | 'mgmt-key-custom'
  /** A YubiKey already in use has no management key stored on the card behind
   * its PIN. An earlier app version set it up and discarded that key, so the
   * card can never get another Vault key without a PIV reset. */
  | 'mgmt-key-unavailable'
  /** The user called the YubiKey new (factory PIN), but the card already has
   * its own PIN, a changed management key, or keys in retired slots. Refused
   * before any PIN VERIFY. */
  | 'card-in-use'
  /** The user called the YubiKey in use, but the card still has the factory
   * PIN. Refused before any PIN VERIFY. */
  | 'card-is-new'
  /** The card has its own PIN but still the factory management key: it was
   * never fully set up for Vault, and its PUK may still be the factory one.
   * Refused before any PIN VERIFY. A PIV reset makes it a new YubiKey. */
  | 'card-setup-incomplete'
  /** Factory F9 or generated-slot manufacturer attestation was missing,
   * malformed, mismatched, or outside the pinned Yubico production chains. */
  | 'attestation-invalid'
  | 'slot-occupied'
  /** Slot was not a retired PIV slot 0x82–0x95. */
  | 'slot-invalid'
  /** Every retired slot 0x82–0x95 already holds a key. */
  | 'no-free-vault-slot'
  /** A slot key exists, but management-key rotation did not confirm. The
   * attached VaultEnrollmentPartialError record can be challenged/recovered;
   * it must never be silently persisted as enrolled. */
  | 'enrollment-partial'
  /** A vault key digest, DER signature, pubkey or script failed a structural
   * check (r1comb.ts throws it for malformed SEC1 points, DER, or a lock that
   * is not an R1C lock). Distinct from 'wrong-key', which vaultErrorFromNative
   * may reclassify to 'nfc-lost'. */
  | 'template-invalid'
  | 'serial-mismatch'
  | 'user-cancelled'
  | 'not-enrolled'
  | 'driver-unavailable'
  | 'vault-empty'
  | 'amount-exceeds-balance'
  | 'below-dust'
  | 'no-transaction'
  | 'nfc-lost'
  /** More vault inputs would be needed than one transaction may safely carry.
   *  See VAULT_MAX_INPUTS — the remedy is a smaller withdrawal, which also
   *  consolidates the vault. */
  | 'too-many-inputs'
  /** The device is offline. Vault transfers never enter the offline queue — see
   *  VaultTransferOptions.isOnline. */
  | 'requires-online'
  // ── R1C (1-of-N comb vault) ──────────────────────────────────────────────
  /** `vaultEnabled` is off in this build (spec §0 / D15): no enrollment,
   *  deposit, re-vault or re-lock may create a vault output. */
  | 'not-released'
  /** The wallet is on `test` or `teratest` and the vault is mainnet-only
   *  (task 11). Deliberately distinct from 'not-released': the copy that code
   *  maps to tells the user the BUILD is off, which is false here and would
   *  hide the one thing they can act on — switching network. */
  | 'not-on-mainnet'
  /** No private backup service is configured, or encrypted backup push is
   * opted out. New Vault outputs retain recovery metadata in that backup. */
  | 'backup-off'
  /** Fewer than VAULT_MIN_KEYS keys — defensive; the wizard cannot persist it. */
  | 'not-enough-keys'
  /** The tapped serial is already in meta.keys or in the wizard's pending list.
   *  The message carries the serial. */
  | 'key-already-enrolled'
  /** Restored metadata exists, but this serial has not yet passed the fresh
   * possession challenge on this device. */
  | 'key-not-adopted'
  /** Restore-with-a-YubiKey: the tapped card holds no key that any vault
   * deposit found on the blockchain is locked to. */
  | 'key-opens-nothing'
  /** VAULT_MAX_ACTIVE_KEYS keys already enrolled (one more than a lock holds). */
  | 'too-many-keys'
  /** The key list holds more keys than a lock can commit (VAULT_MAX_KEYS): a
   * replacement was added and the key it replaces is not removed yet. Nothing
   * that creates a Vault output (deposit, re-lock, partial-withdrawal
   * remainder) runs until a removal brings the list back to VAULT_MAX_KEYS. */
  | 'too-many-active-keys'
  /** Removing this key would leave fewer than VAULT_MIN_KEYS. */
  | 'last-keys'
  /** Removing this key would orphan an output only it can open — re-lock first.
   *  Strictly that meaning: a re-lock is the remedy the copy names, so a
   *  refusal that a re-lock cannot clear belongs on 'action-pending'. */
  | 'relock-required'
  /** An unfinished vault transaction is in the way — a signed but unbroadcast
   *  deposit still reserving its inputs, a pending or failed action holding a
   *  vault output, or a deposit whose state cannot be classified. Unlike
   *  'relock-required' a re-lock is NOT the remedy (and is itself refused):
   *  the transaction has to settle, or be reconciled, first. */
  | 'action-pending'
  /** The chosen key is not among the commitments baked into an output's real
   *  lock (or no reachable output exists). The message names the outpoint. */
  | 'key-not-committed'
  /** The chosen key can open less than the requested amount while other keys
   *  could open more. */
  | 'key-cannot-cover'
  /** acc − feeEstimate < VAULT_DEPOSIT_MIN: nothing worth re-locking. */
  | 'too-small-to-relock'
  /** The signable transaction is not consensus-bound version 1 — refused
   *  before any signature. */
  | 'bad-version'
  /** recoverVaultFromChain's bounded scan hit
   *  VAULT_RECOVERY_MAX_CONSECUTIVE_PROBLEMS consecutive marker-derivation
   *  or chain-lookup failures (a persistent outage, or a bug) and aborted
   *  rather than looping forever. Distinct from 'no-transaction': nothing
   *  about a specific transfer failed, the scan itself could not complete. */
  | 'chain-scan-failed'
  /** A chain lookup could not give a clear answer (failed, rate limited,
   *  window full, or probe limit reached). Nothing was changed; retry later.
   *  details: `{ reason: string, index?: number }`. */
  | 'lookup-unknown'
  /** A new lock would include a key that has not been checked by a tap on
   *  this phone. details: `{ serials: string }` (comma-joined). */
  | 'keys-unproven'
  /** Fewer than two checked keys are available for a new lock.
   *  details: `{ proven: number }`. */
  | 'not-enough-proven-keys'
  /** A destructive card reset was asked without a chain check or an explicit
   *  loss acknowledgement. No details. */
  | 'chain-check-required'
  /** The wallet was restored from older key slices and has no recovery
   *  phrase, so it cannot make a vault. No details. */
  | 'no-mnemonic'
  /** OTP write without a begun enrollment. No details. */
  | 'otp-no-enrollment'
  /** An OTP slot is access-code protected and will not be overwritten. */
  | 'otp-slot-protected'
  /** The card's OTP slot did not answer the verification challenge as expected. */
  | 'otp-verify-failed'
  /** The OTP challenge is not 32 bytes of lowercase hex. */
  | 'otp-bad-challenge'
  /** Post-quantum Vault: the card's check value differs from the stored one. */
  | 'pqc-check-mismatch'
  /** Post-quantum Vault: no unused pool index is left. */
  | 'pqc-pool-empty'
  /** Post-quantum Vault: this wallet has no Post-quantum Vault. */
  | 'pqc-not-enrolled'
  /** Post-quantum Vault: this wallet already has one; setup is refused. */
  | 'pqc-exists'
  /** Post-quantum Vault: a basket output's lock is not this Vault's (a copy
   *  anyone can pay to a published marker). Nothing was signed; retry. */
  | 'pqc-foreign-output'
  /** Post-quantum Vault setup: the chain shows the wallet's latest
   *  Post-quantum Vault generation with an output that is unspent or could
   *  not be read. A new setup overwrites the keys' OTP secret, which is the
   *  only way to spend it. Details: `{ generation, outputs, satoshis,
   *  unclear }`. Recover instead, or pass `acknowledgeFundsLoss: true`. */
  | 'pqc-funds-at-risk'

export class VaultError extends Error {
  code: VaultErrorCode
  /** PIN attempts remaining, present on pin-invalid. */
  retriesLeft?: number
  /** Structured context for the specific failure — e.g. serial-mismatch's
   *  { tapped, chosen } or key-cannot-cover's { reachable, total } (see the
   *  Interfaces note above for the full convention). Additive: most codes
   *  leave it undefined, and no existing call site needs to change. */
  details?: Record<string, string | number>

  constructor(code: VaultErrorCode, message?: string, retriesLeft?: number, details?: Record<string, string | number>) {
    super(message ?? code)
    this.name = 'VaultError'
    this.code = code
    this.retriesLeft = retriesLeft
    this.details = details
  }
}

/** Native YubiKit description substrings for a dropped NFC field mid-command
 * (the phone moved a hair off the key, or the key was lifted). This is
 * transient and retryable — never a wrong key, but older/currently-installed
 * builds' Swift `mapError` falls through to its `wrong-key` default for any
 * description it doesn't specifically recognize, which includes this one. */
const NFC_LOST_PATTERN = /tag response error|no response|tag connection lost|session invalidated/i

/**
 * Parse a native-module rejection (`VAULT_ERR:<code>:<detail>`) into a
 * VaultError; anything unrecognized becomes a generic driver failure.
 *
 * The payload is SEARCHED for, not anchored to the start of the message. iOS
 * rejects with an NSError, and what reaches JS is that error's `description`,
 * not its `localizedDescription` — so the real payload arrives wrapped:
 *
 *   Error Domain=YubiKeyPiv Code=1 "VAULT_ERR:attestation-invalid:…" UserInfo={…}
 *
 * An anchored `^VAULT_ERR:` never matched that, so EVERY iOS native vault error
 * — wrong PIN, blocked PIN, occupied slot, failed attestation — collapsed into
 * `driver-unavailable`, whose copy reads "YubiKey support is unavailable on
 * this device." That told the user their phone lacked NFC when the real answer
 * was on the card. Android is unaffected: it rejects with a bare string, which
 * this still matches.
 *
 * The detail stops at a double quote so the NSError's trailing ` UserInfo={…}`
 * does not get absorbed into it; an unwrapped Android message has no quote and
 * runs to the end as before.
 */
export function vaultErrorFromNative(e: unknown): VaultError {
  const msg = e instanceof Error ? e.message : String(e)
  const m = /VAULT_ERR:([a-z-]+):?([^"]*)/.exec(msg)
  if (m) {
    let code = m[1] as VaultErrorCode
    const detailMatch = /retries=(\d+)/.exec(m[2])
    // Reclassify a native `wrong-key` whose detail is really an NFC dropout —
    // see NFC_LOST_PATTERN. Safe to keep even after the native side is fixed
    // to classify this correctly at the source: this simply never matches then.
    if (code === 'wrong-key' && NFC_LOST_PATTERN.test(m[2])) {
      code = 'nfc-lost'
    }
    return new VaultError(code, m[2] || undefined, detailMatch ? Number(detailMatch[1]) : undefined)
  }
  return new VaultError('driver-unavailable', msg)
}
