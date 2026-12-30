/**
 * A payment from this wallet's vault, of either kind, to a standard address
 * (P2PKH), for example the deposit address of an exchange. One YubiKey, and no
 * stop in everyday spending. What is left goes back into the vault.
 *
 * An address carries no nonce, so nothing refuses a second payment, as a vault
 * request does. The payment is stored right before the signature, and a
 * failure after that point is `maybe-sent`: it may be on its way.
 */
import { P2PKH, Utils } from '@bsv/sdk'
import { addressLabel, TO_ADDRESS_LABEL_PREFIX } from '../../pay/counterparty'
import { addressNetwork } from '../../pay/rails'
import { withdrawFromVault, type VaultTransferOptions } from '../vault/transfers'
import { VaultError } from '../vault/types'
import type { VaultPqcDepositWallet } from '../vaultPqc/deposit'
import { withdrawFromVaultPqc } from '../vaultPqc/withdraw'
import { VaultPayError } from './errors'
import {
  addPaidAddress,
  listPaidAddresses,
  removePaidAddress,
  updatePaidAddress,
  type PaidVaultAddress
} from './issued'
import { VAULT_ADDRESS_LABEL } from './plan'
import type { VaultPayKind } from './receive'
import { activeChain, estimateFee, MIN_ADDRESS_SATS } from './send'

/** The output that pays `address`. Throws VaultPayError for an address that
 * this wallet's network cannot pay: such money is lost. */
function addressScript(kind: VaultPayKind, address: string): string {
  const network = addressNetwork(address)
  if (!network || (Utils.fromBase58Check(address).data as number[]).length !== 20) {
    throw new VaultPayError('address-invalid', 'Not a standard address')
  }
  if (network !== (activeChain(kind) === 'main' ? 'main' : 'test')) {
    throw new VaultPayError('address-network', `The address is for the ${network} network`)
  }
  return new P2PKH().lock(address).toHex()
}

/** Throws VaultPayError when this wallet's vault cannot pay `address`. */
export function checkVaultPayAddress(kind: VaultPayKind, address: string): void {
  addressScript(kind, address)
}

/** The fee for one vault input and a remainder back into the vault, as
 * estimateVaultPaymentFee. */
export function estimateVaultAddressFee(kind: VaultPayKind, address: string, satoshis: number): number {
  return estimateFee(kind, [{ satoshis, lockingScript: addressScript(kind, address) }])
}

/** What this wallet paid from its vault to addresses, newest first. One with
 * no `txid` stopped after the signature: it may be sent. */
export async function listVaultAddressPayments(
  w: VaultPqcDepositWallet,
  admin: string,
  kind: VaultPayKind
): Promise<PaidVaultAddress[]> {
  const chain = activeChain(kind)
  const { publicKey } = await w.getPublicKey({ identityKey: true }, admin)
  let paid = await listPaidAddresses(chain, publicKey)
  if (paid.some(p => !p.txid)) {
    try {
      await findSent(w as ActionReader, admin, chain, publicKey, paid)
      paid = await listPaidAddresses(chain, publicKey)
    } catch (e) {
      console.log('[vault-pay] sent payments not looked up:', (e as Error)?.message)
    }
  }
  return paid.sort((a, b) => b.at - a.at)
}

interface ActionReader {
  listActions?(
    args: object,
    originator: string
  ): Promise<{
    actions: { txid: string; status: string; labels?: string[]; outputs?: { satoshis: number }[] }[]
  }>
}

const SENT = ['completed', 'unproven', 'sending']

/** Gives a payment that stopped after its signature its txid, once the wallet's own action shows that it was sent. */
async function findSent(
  w: ActionReader,
  admin: string,
  chain: string,
  identityKey: string,
  paid: PaidVaultAddress[]
): Promise<void> {
  if (!w.listActions) return
  const known = new Set(paid.map(p => p.txid))
  for (const p of paid.filter(x => !x.txid)) {
    const { actions } = await w.listActions(
      {
        labels: [VAULT_ADDRESS_LABEL, addressLabel(TO_ADDRESS_LABEL_PREFIX, p.address)],
        labelQueryMode: 'all',
        includeOutputs: true,
        limit: 100
      },
      admin
    )
    const sent = actions.filter(
      a => SENT.includes(a.status) && !known.has(a.txid) && a.outputs?.some(o => o.satoshis === p.satoshis)
    )
    // Two candidates: which one it is stays open.
    if (sent.length !== 1) continue
    known.add(sent[0].txid)
    await updatePaidAddress(chain, identityKey, p.at, sent[0].txid)
  }
}

/**
 * Pays `satoshis` to `address`. `chosenSerial` is the key of an ECDSA vault; a
 * post-quantum vault takes any of its keys. The address gets the exact amount,
 * and the fee comes out of the vault.
 */
export async function payAddressFromVault(
  w: VaultPqcDepositWallet,
  admin: string,
  to: { address: string; satoshis: number },
  from: { kind: 'r1c'; chosenSerial: string } | { kind: 'pqc' },
  reason: string,
  opts?: VaultTransferOptions
): Promise<{ txid: string; satoshis: number }> {
  const { address, satoshis } = to
  if (!Number.isSafeInteger(satoshis) || satoshis < MIN_ADDRESS_SATS) {
    throw new VaultError('below-dust', `The amount must be a whole number of at least ${MIN_ADDRESS_SATS} satoshis`)
  }
  const lockingScript = addressScript(from.kind, address)
  const chain = activeChain(from.kind)
  const { publicKey: payer } = await w.getPublicKey({ identityKey: true }, admin)
  const at = Date.now()
  let stored = false
  let signing = false
  const payment = {
    outputs: [{ satoshis, lockingScript, outputDescription: 'Vault payment to an address' }],
    total: satoshis,
    labels: [VAULT_ADDRESS_LABEL, addressLabel(TO_ADDRESS_LABEL_PREFIX, address)],
    beforeSign: async () => {
      stored = true
      await addPaidAddress(chain, payer, { address, satoshis, at })
    },
    onSign: () => {
      signing = true
    }
  }
  let txid: string
  try {
    const spent =
      from.kind === 'r1c'
        ? await withdrawFromVault(w, admin, satoshis, reason, from.chosenSerial, { ...opts, payment })
        : await withdrawFromVaultPqc(w, admin, satoshis, reason, { ...opts, payment })
    txid = spent.txid
  } catch (e) {
    if (!signing) {
      // Nothing was signed, so nothing can be on its way.
      if (stored) await removePaidAddress(chain, payer, at).catch(() => {})
      throw e
    }
    console.log('[vault-pay] address payment not confirmed as sent:', (e as Error)?.message)
    throw new VaultPayError('maybe-sent', 'The payment was signed, and it may be on its way')
  }
  // The money is sent: nothing from here on may throw.
  await updatePaidAddress(chain, payer, at, txid).catch(e => {
    console.log('[vault-pay] payment record not updated:', (e as Error)?.message)
  })
  return { txid, satoshis }
}
