/**
 * Refusals of a vault-to-vault payment that are about the request or the
 * message, not about the vault. Vault refusals stay VaultError.
 */
export type VaultPayErrorCode =
  /** Not a vault payment message, a changed one, or one this version cannot read. */
  | 'message-invalid'
  | 'signature-invalid'
  | 'expired'
  | 'wrong-network'
  /** The request comes from this same wallet. */
  | 'own-request'
  /** This wallet already signed a payment for this request. */
  | 'already-paid'
  /** Too many unpaid requests in a row; a deposit or a payment clears them. */
  | 'too-many-requests'
  /** A delivered transaction pays no open request of this wallet. */
  | 'no-matching-request'
  /** A delivered transaction does not carry the exact outputs of the request. */
  | 'payment-mismatch'
  /** A second transaction for a post-quantum request: its key may sign once only. */
  | 'request-paid'
  /** A restored post-quantum vault with no output of its own yet: see noteRestored. */
  | 'restored-vault'
  /** Not a standard (P2PKH) address. */
  | 'address-invalid'
  | 'address-network'
  /** A payment to an address failed after its signature: the network may have it. */
  | 'maybe-sent'

export class VaultPayError extends Error {
  constructor(
    readonly code: VaultPayErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'VaultPayError'
  }
}
