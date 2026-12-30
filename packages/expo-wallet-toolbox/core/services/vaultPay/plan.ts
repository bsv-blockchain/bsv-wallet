/**
 * What both vault kinds need to know about a payment to another vault: its
 * outputs, and how many inputs and which remainder pay for it. No import from
 * the vault modules, which import this file.
 */

/** Label of an action that pays another vault. It also has `vault-withdraw`. */
export const VAULT_PAYMENT_LABEL = 'vault-payment'
/** Label of an action that pays an address from the vault. It has the two others too. */
export const VAULT_ADDRESS_LABEL = 'vault-to-address'
/** Label of an action that a payment from another vault created here. */
export const VAULT_RECEIVED_LABEL = 'vault-received'

/** Derivation prefix of a vault payment on a carrier that wants one: base64 of
 * `vault-payment`. No key is derived from it. */
export const VAULT_DIRECT_PREFIX = 'dmF1bHQtcGF5bWVudA=='

export interface VaultPaymentOutputs {
  outputs: { satoshis: number; lockingScript: string; outputDescription: string }[]
  /** The sum of `outputs`. */
  total: number
  /** More labels for the action. */
  labels?: string[]
  /** Runs right before the wallet signs. It stores that this request is paid;
   * if it throws, nothing is signed. */
  beforeSign: () => Promise<void>
  /** Runs directly before the signature. A failure with no such call signed nothing. */
  onSign?: () => void
}

/** The wallet's 100 sat/kB, rounded up per kB, plus 10 %: estimateRelockFee's rule. */
const feeFor = (bytes: number): number => Math.ceil(bytes / 1000) * 110
/** Up to eight P2PKH change outputs. */
const CHANGE_BYTES = 8 * 34

const paymentBytes = (outputs: { lockingScript: string }[]): number =>
  outputs.reduce((sum, o) => sum + 8 + 5 + o.lockingScript.length / 2, 0)

export interface VaultPaymentPlan {
  inputs: number
  fee: number
  /** Back into the vault of the sender; 0 when what is left becomes change. */
  remainder: number
}

/**
 * `values` are the vault outputs, largest first. Takes the fewest that leave a
 * remainder the vault can lock again. With no such count, it takes the fewest
 * that pay at all, and what is left becomes everyday change. Null when the
 * outputs cannot pay.
 */
export function planVaultPayment(a: {
  values: readonly number[]
  payment: Pick<VaultPaymentOutputs, 'outputs' | 'total'>
  unlockLength: number
  remainderBytes: number
  minRemainder: number
}): VaultPaymentPlan | null {
  const fixed = 12 + paymentBytes(a.payment.outputs) + CHANGE_BYTES
  let acc = 0
  let withoutRemainder: VaultPaymentPlan | null = null
  for (let n = 1; n <= a.values.length; n++) {
    acc += a.values[n - 1]
    const bytes = fixed + n * (44 + a.unlockLength)
    const fee = feeFor(bytes + a.remainderBytes)
    const remainder = acc - a.payment.total - fee
    if (remainder >= a.minRemainder) return { inputs: n, fee, remainder }
    const feeOnly = feeFor(bytes)
    if (!withoutRemainder && acc - a.payment.total >= feeOnly)
      withoutRemainder = { inputs: n, fee: feeOnly, remainder: 0 }
  }
  return withoutRemainder
}
