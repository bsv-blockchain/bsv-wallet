/**
 * The sender of a vault-to-vault payment: checks the signed request and pays it
 * from this wallet's vault, of either kind. The wallet broadcasts the
 * transaction itself; the message for the recipient only makes it faster.
 */
import { withdrawFromVault, type VaultTransferOptions } from '../vault/transfers'
import { R1C_LOCK_LEN, R1C_UNLOCK_LEN } from '../vault/r1comb'
import { VAULT_PQC_LOCK_LEN, VAULT_PQC_UNLOCK_LEN } from '../vaultPqc/template'
import type { VaultPqcDepositWallet } from '../vaultPqc/deposit'
import { withdrawFromVaultPqc } from '../vaultPqc/withdraw'
import { vaultStore } from '../vault/vaultStore'
import { vaultPqcStore } from '../vaultPqc/store'
import { VaultPayError } from './errors'
import { addPaid, listPaid, updatePaid, type PaidVaultRequest } from './issued'
import {
  decodeVaultPayMessage,
  encodeVaultTransaction,
  vaultPayBytesFromText,
  vaultPayText,
  vaultRequestAmount,
  vaultRequestOutputs,
  verifyVaultRequestSignature,
  type VaultRequest
} from './message'
import { planVaultPayment } from './plan'
import type { VaultPayKind } from './receive'

/** floor(2,647 × 100 / 1,000), rounded up in favour of the recipient. */
export const MIN_ADDRESS_SATS = 1_000

export const activeChain = (kind: VaultPayKind): string =>
  (kind === 'r1c' ? vaultStore.captureScopeToken() : vaultPqcStore.captureScopeToken()).chain

/** Reads a request from its text (`bsvvault:`) or its bytes. No check of the signature. */
export function readVaultRequest(input: string | ArrayLike<number>): VaultRequest {
  const message = decodeVaultPayMessage(typeof input === 'string' ? vaultPayBytesFromText(input) : input)
  if (message.kind !== 'request') throw new VaultPayError('message-invalid', 'Not a payment request')
  return message.request
}

/**
 * Every check of BRC-268, BRC-270 and BRC-282 before a payment. Throws
 * VaultPayError. `kind` is the vault that would pay; the recipient's address
 * can be of either kind.
 */
export async function checkVaultRequest(
  w: VaultPqcDepositWallet,
  admin: string,
  kind: VaultPayKind,
  request: VaultRequest
): Promise<void> {
  if (!(await verifyVaultRequestSignature(request))) {
    throw new VaultPayError('signature-invalid', 'The request is not signed by its recipient')
  }
  if (request.expiry <= Math.floor(Date.now() / 1000)) {
    throw new VaultPayError('expired', 'The request is expired')
  }
  const chain = activeChain(kind)
  if (request.network !== chain) {
    throw new VaultPayError('wrong-network', `The request is for the ${request.network} network`)
  }
  if (request.outputs.some(o => 'address' in o && o.satoshis < MIN_ADDRESS_SATS)) {
    throw new VaultPayError('message-invalid', 'The amount is too small to spend later')
  }
  const { publicKey } = await w.getPublicKey({ identityKey: true }, admin)
  if (publicKey === request.identityKey) {
    throw new VaultPayError('own-request', 'This request is from this same wallet')
  }
  if ((await listPaid(chain, publicKey)).some(p => p.nonce === request.nonce)) {
    throw new VaultPayError('already-paid', 'This wallet already paid this request')
  }
}

/** The fee for one vault input and a remainder back into the vault: what a
 * confirmation shows before the wallet selects the real inputs. */
export const estimateVaultPaymentFee = (kind: VaultPayKind, request: VaultRequest): number =>
  estimateFee(kind, vaultRequestOutputs(request))

export function estimateFee(kind: VaultPayKind, to: { satoshis: number; lockingScript: string }[]): number {
  const outputs = to.map(o => ({ ...o, outputDescription: '' }))
  const total = outputs.reduce((sum, o) => sum + o.satoshis, 0)
  return planVaultPayment({
    values: [Number.MAX_SAFE_INTEGER],
    payment: { outputs, total },
    unlockLength: kind === 'r1c' ? R1C_UNLOCK_LEN : VAULT_PQC_UNLOCK_LEN,
    remainderBytes: (kind === 'r1c' ? R1C_LOCK_LEN(2) + 2_300 : VAULT_PQC_LOCK_LEN) + 60,
    minRemainder: 0
  })!.fee
}

export interface VaultPaymentSent {
  txid: string
  satoshis: number
  /** The compact message for the recipient, as bytes and as text. Absent when the
   * transaction is too large to hand over: the recipient finds it on the chain. */
  message?: number[]
  text?: string
  /** The full Atomic BEEF, for a carrier that takes only that. */
  beef: number[]
  /** Satoshis of output 0. */
  firstOutput: number
}

/**
 * Pays a request from this wallet's vault with one YubiKey. `chosenSerial` is
 * the key of an ECDSA vault; a post-quantum vault takes any of its keys.
 * The request counts as paid from right before the signature. When this throws
 * after that point, the payment may be on its way: the Vault page resolves a
 * held transfer, and the request is never signed twice.
 */
export async function payVaultRequest(
  w: VaultPqcDepositWallet,
  admin: string,
  request: VaultRequest,
  from: { kind: 'r1c'; chosenSerial: string } | { kind: 'pqc' },
  reason: string,
  opts?: VaultTransferOptions
): Promise<VaultPaymentSent> {
  await checkVaultRequest(w, admin, from.kind, request)
  const chain = activeChain(from.kind)
  const { publicKey: payer } = await w.getPublicKey({ identityKey: true }, admin)
  const satoshis = vaultRequestAmount(request)
  const outputs = vaultRequestOutputs(request).map(o => ({ ...o, outputDescription: 'Vault payment' }))
  const total = outputs.reduce((sum, o) => sum + o.satoshis, 0)
  const payment = {
    outputs,
    total,
    beforeSign: () =>
      addPaid(chain, payer, {
        nonce: request.nonce,
        expiry: request.expiry,
        satoshis,
        recipient: request.identityKey,
        at: Date.now()
      })
  }
  const spent =
    from.kind === 'r1c'
      ? await withdrawFromVault(w, admin, total, reason, from.chosenSerial, { ...opts, payment })
      : await withdrawFromVaultPqc(w, admin, total, reason, { ...opts, payment })
  const beef = spent.tx ?? []
  // The money is sent: nothing from here on may throw. Without a message the
  // recipient's own look at the chain finds the payment.
  let message: number[] | undefined
  try {
    message = encodeVaultTransaction(request.nonce, beef)
  } catch (e) {
    console.log('[vault-pay] no message for the recipient:', (e as Error)?.message)
  }
  const text = message && vaultPayText(message)
  await updatePaid(chain, payer, request.nonce, { txid: spent.txid, text }).catch(e => {
    console.log('[vault-pay] payment record not updated:', (e as Error)?.message)
  })
  return { txid: spent.txid, satoshis, message, text, beef, firstOutput: outputs[0].satoshis }
}

/** What this wallet paid from its vault, newest first. */
export async function listVaultPayments(
  w: VaultPqcDepositWallet,
  admin: string,
  kind: VaultPayKind
): Promise<PaidVaultRequest[]> {
  const { publicKey } = await w.getPublicKey({ identityKey: true }, admin)
  return (await listPaid(activeChain(kind), publicKey)).sort((a, b) => b.at - a.at)
}
