/**
 * Vault-to-vault payments between two wallets on one chain, for the four
 * combinations of an ECDSA and a post-quantum vault. The keys, the locks, the
 * signatures and the script interpreter are real; the YubiKeys, the wallet
 * storage and the chain are in memory.
 */
jest.mock('@react-native-async-storage/async-storage', () => {
  const store: Record<string, string> = {}
  return {
    __esModule: true,
    default: {
      getItem: async (k: string) => store[k] ?? null,
      setItem: async (k: string, v: string) => {
        store[k] = v
      },
      removeItem: async (k: string) => {
        delete store[k]
      },
      getAllKeys: async () => Object.keys(store),
      multiRemove: async (keys: string[]) => {
        for (const k of keys) delete store[k]
      },
      clear: async () => {
        for (const k of Object.keys(store)) delete store[k]
      }
    }
  }
})
jest.mock('expo-secure-store', () => ({
  ...(() => {
    const store: Record<string, string> = {}
    return {
      WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'wutdo',
      getItemAsync: jest.fn(async (k: string) => store[k] ?? null),
      setItemAsync: jest.fn(async (k: string, v: string) => {
        store[k] = v
      }),
      deleteItemAsync: jest.fn(async (k: string) => {
        delete store[k]
      }),
      __clear: () => {
        for (const k of Object.keys(store)) delete store[k]
      }
    }
  })()
}))
jest.mock('../../core/services/vault/ceremonyHost', () => {
  const requestVaultSigner = jest.fn()
  // The real one-tap session over the mocked ceremony: the signer stays armed
  // for the whole spend, as when no timeout or detach ends it.
  const { openVaultSignerSession } = jest.requireActual('../../core/services/vault/ceremonyHost')
  return {
    requestVaultSigner,
    noteVaultProgress: jest.fn(),
    openVaultSignerSession: () =>
      openVaultSignerSession({
        request: (reason: string, serial: string) => requestVaultSigner(reason, serial),
        holds: () => true,
        cancelled: () => false
      })
  }
})
jest.mock('../../core/toolboxConfig', () => ({
  getBackupUrl: jest.fn(() => 'https://backup.example'),
  isVaultEnabled: jest.fn(() => true),
  isVaultAvailable: jest.fn(() => true),
  isVaultPqcAvailable: jest.fn(() => true)
}))
jest.mock('../../core/backup/preference', () => ({
  isBackupPushEnabled: jest.fn(async () => true)
}))

import AsyncStorage from '@react-native-async-storage/async-storage'
import { P2PKH, PrivateKey, Transaction, Utils } from '@bsv/sdk'
import { requestVaultSigner } from '../../core/services/vault/ceremonyHost'
import { setMockDriver } from '../../core/services/vault/driver'
import { MockYubiKey } from '../../core/services/vault/mockYubiKey'
import { resetSaltFloors, setVaultChainLookup } from '../../core/services/vault/markerLookup'
import { verifyVaultInput } from '../../core/services/vault/r1comb'
import { depositToVault, withdrawFromVault } from '../../core/services/vault/transfers'
import { vaultStore, type VaultKeyRecord } from '../../core/services/vault/vaultStore'
import { depositToVaultPqc, vaultPqcMetaTagger } from '../../core/services/vaultPqc/deposit'
import { checkChallenge, deriveSalt, deriveVaultId, wotsKeysFromM } from '../../core/services/vaultPqc/derive'
import { computeVaultPqcMetaTag } from '../../core/services/vaultPqc/metaAuthority'
import { verifyRecoveredVaultPqc } from '../../core/services/vaultPqc/recovery'
import { vaultPqcStore, type VaultPqcMeta } from '../../core/services/vaultPqc/store'
import { WotsPlusRfc8391 } from '../../core/services/vaultPqc/template'
import * as withdraw from '../../core/services/vaultPqc/withdraw'
import {
  issuedPqcFloor,
  listIssued,
  noteLanded,
  noteRestored,
  updateIssued,
  vaultPqcMark
} from '../../core/services/vaultPay/issued'
import {
  decodeVaultPayMessage,
  VAULT_TRANSACTION_MAX_BYTES,
  vaultPayBytesFromText
} from '../../core/services/vaultPay/message'
import {
  acceptVaultPayment,
  cancelVaultRequest,
  createVaultRequest,
  listVaultRequests,
  watchVaultRequests,
  type VaultPayKind
} from '../../core/services/vaultPay/receive'
import {
  checkVaultPayAddress,
  estimateVaultAddressFee,
  listVaultAddressPayments,
  payAddressFromVault
} from '../../core/services/vaultPay/payAddress'
import { listVaultPayments, payVaultRequest, readVaultRequest } from '../../core/services/vaultPay/send'
import { FakeChain, fakeChainLookup, FakeVaultWallet } from '../vault/testSupport/fakeVaultChain'
import { tapRestore } from '../vault/testSupport/tapRestore'
import { ADMIN, armSigner, buildKeyring, seedOwnMeta } from '../vault/testSupport/vaultHarness'

jest.setTimeout(300_000)

let chain: FakeChain

/** One person: a wallet, its vault of one kind and its YubiKeys. `use` makes
 * it the active wallet of the process, as a profile switch does. */
class Person {
  readonly wallet: FakeVaultWallet
  keys: VaultKeyRecord[] = []
  mock!: MockYubiKey
  identityKey = ''

  constructor(
    readonly kind: VaultPayKind,
    readonly seed: number
  ) {
    this.wallet = new FakeVaultWallet(
      Array.from({ length: 32 }, (_, i) => (i * 7 + seed) & 0xff),
      chain
    )
  }

  use(): void {
    const scope = { identityKey: this.identityKey, chain: 'test' as const }
    vaultStore.configureScope(scope)
    vaultPqcStore.configureScope(scope)
    if (this.kind === 'r1c') armSigner(this.mock, this.keys[0].serial)
    else setMockDriver(this.mock)
  }

  async setUp(): Promise<this> {
    this.identityKey = (await this.wallet.getPublicKey({ identityKey: true })).publicKey
    if (this.kind === 'r1c') {
      Object.assign(this, await buildKeyring(2))
      this.use()
      await seedOwnMeta(this.wallet, {
        v: 6,
        vaultId: this.seed.toString(16).padStart(2, '0').repeat(32),
        revision: 1,
        createdAt: 1_700_000_000_000,
        keys: this.keys
      })
      return this
    }
    const byte = this.seed.toString(16).padStart(2, '0')
    this.mock = new MockYubiKey()
    this.mock.presetOtpSlots('K1', byte.repeat(20), 'cc'.repeat(20))
    this.mock.insertKey('K1')
    this.use()
    const w = this.wallet as any
    const vaultId = await deriveVaultId(w, ADMIN, 1)
    const pool = []
    for (let index = 0; index < 20; index++) {
      const m = await this.mock.otpChallenge('K1', Utils.toHex(await deriveSalt(w, ADMIN, vaultId, index)))
      pool.push({
        index,
        wotsPublicKeyHash: Utils.toHex(WotsPlusRfc8391.wotsPublicKeyHash(wotsKeysFromM(m).publicKey))
      })
    }
    const meta: VaultPqcMeta = {
      v: 1,
      vaultId,
      generation: 1,
      createdAt: 1_700_000_000_000,
      keys: [
        { serial: 'K1', nickname: 'one', enrolledAt: 1 },
        { serial: 'K2', nickname: 'two', enrolledAt: 2 }
      ],
      check: await this.mock.otpChallenge('K1', checkChallenge(vaultId)),
      nextIndex: 20,
      pool
    }
    await vaultPqcStore.createMeta(vaultPqcStore.captureScopeToken(), meta, m =>
      computeVaultPqcMetaTag(w, ADMIN, m, vaultPqcStore.getScope()!)
    )
    return this
  }

  deposit(satoshis: number) {
    return this.kind === 'r1c'
      ? depositToVault(this.wallet, ADMIN, satoshis)
      : depositToVaultPqc(this.wallet, ADMIN, satoshis)
  }
  withdrawAll() {
    return this.kind === 'r1c'
      ? withdrawFromVault(this.wallet, ADMIN, 'all', 'Withdraw', this.keys[0].serial)
      : withdraw.withdrawFromVaultPqc(this.wallet, ADMIN, 'all', 'Withdraw')
  }
  request(satoshis: number, ttlSeconds?: number) {
    return createVaultRequest(this.wallet, ADMIN, this.kind, satoshis, { ttlSeconds })
  }
  pay(text: string) {
    const from =
      this.kind === 'r1c' ? ({ kind: 'r1c', chosenSerial: this.keys[0].serial } as const) : ({ kind: 'pqc' } as const)
    return payVaultRequest(this.wallet, ADMIN, readVaultRequest(text), from, 'Pay')
  }
  accept(beef: number[]) {
    return acceptVaultPayment(this.wallet, ADMIN, beef)
  }
  watch() {
    return watchVaultRequests(this.wallet, ADMIN)
  }
  outpoints(): string[] {
    return this.kind === 'r1c' ? this.wallet.localVaultOutpoints() : this.wallet.localVaultPqcOutpoints()
  }
}

const person = (kind: VaultPayKind, seed: number) => new Person(kind, seed).setUp()

function expectEveryInputSpends(txid: string): void {
  const tx = chain.tx(txid)!
  tx.inputs.forEach((input, inputIndex) => {
    const source = input.sourceTransaction!.outputs[input.sourceOutputIndex]
    expect(
      verifyVaultInput({
        tx,
        inputIndex,
        sourceSatoshis: source.satoshis!,
        lockingScript: source.lockingScript as any,
        unlockingScript: input.unlockingScript!
      })
    ).not.toBe(false)
  })
}

beforeEach(async () => {
  await AsyncStorage.clear()
  ;(jest.requireMock('expo-secure-store') as { __clear: () => void }).__clear()
  resetSaltFloors()
  ;(requestVaultSigner as jest.Mock).mockReset()
  chain = new FakeChain()
  setVaultChainLookup(fakeChainLookup(chain))
})
afterEach(() => {
  setMockDriver(null)
  setVaultChainLookup(null)
  vaultStore.clearScope()
  vaultPqcStore.clearScope()
})

const COMBINATIONS: [VaultPayKind, VaultPayKind][] = [
  ['r1c', 'r1c'],
  ['r1c', 'pqc'],
  ['pqc', 'r1c'],
  ['pqc', 'pqc']
]

describe.each(COMBINATIONS)('from an %s vault to an %s vault', (from, to) => {
  it('pays, arrives, can be spent, and is found again by a new phone', async () => {
    const payer = await person(from, 11)
    await payer.deposit(900_000)
    const payee = await person(to, 77)

    const request = await payee.request(250_000)
    const requestBytes = vaultPayBytesFromText(request.text!)
    expect(requestBytes.length).toBeLessThan(1_400)

    payer.use()
    const sent = await payer.pay(request.text!)
    expectEveryInputSpends(sent.txid)
    expect(sent.satoshis).toBe(250_000)
    // The locks are not in the message: what is left fits every radio.
    expect(sent.beef.length).toBeGreaterThan(110_000)
    expect(sent.message!.length).toBeLessThan(12_000)
    const tx = chain.tx(sent.txid)!
    expect(tx.outputs[0].satoshis).toBe(250_000)
    // The remainder went back into the vault of the payer.
    expect(payer.outpoints()).toHaveLength(1)
    expect((await listVaultPayments(payer.wallet, ADMIN, from))[0]).toMatchObject({ txid: sent.txid, text: sent.text })

    payee.use()
    const message = decodeVaultPayMessage(vaultPayBytesFromText(sent.text!))
    if (message.kind !== 'transaction') throw new Error('not a transaction')
    expect(message.nonce).toBe(request.nonce)
    expect(await payee.accept(message.beef)).toMatchObject({ state: 'received', txid: sent.txid, repeat: false })
    expect(await payee.accept(message.beef)).toMatchObject({ state: 'received', repeat: true }) // the same message again
    expect(payee.outpoints()).toEqual([`${sent.txid}.0`])
    expect((await listVaultRequests())[0].state).toBe('received')

    // A new phone with the phrase and one key finds the payment.
    const secure = jest.requireMock('expo-secure-store') as { __clear: () => void }
    await AsyncStorage.clear()
    secure.__clear()
    resetSaltFloors()
    const phone = new Person(to, 77)
    Object.assign(phone, { keys: payee.keys, mock: payee.mock, identityKey: payee.identityKey })
    phone.use()
    if (to === 'r1c') {
      expect((await tapRestore(phone.wallet, fakeChainLookup(chain), 'test', payee.keys[0])).found).toBe(1)
    } else {
      expect((await verifyRecoveredVaultPqc(phone.wallet, ADMIN, 'Check')).outputs).toHaveLength(1)
    }
    expect(phone.outpoints()).toEqual([`${sent.txid}.0`])
  })

  it('arrives without any message from the payer, and the recipient spends it', async () => {
    const payer = await person(from, 12)
    await payer.deposit(900_000)
    const payee = await person(to, 78)
    const request = await payee.request(300_000)
    expect(await payee.watch()).toEqual([])

    payer.use()
    const sent = await payer.pay(request.text!)
    chain.setConfirmed(sent.txid, false)

    payee.use()
    expect(await payee.watch()).toMatchObject([{ state: 'waiting', txid: sent.txid }])
    expect(payee.outpoints()).toEqual([])
    chain.setConfirmed(sent.txid, true)
    expect(await payee.watch()).toMatchObject([{ state: 'received', txid: sent.txid, satoshis: 300_000 }])
    expect(await payee.watch()).toEqual([])
    const spent = await payee.withdrawAll()
    expectEveryInputSpends(spent.txid)
    expect(chain.isSpent(sent.txid, 0)).toBe('spent')
  })
})

describe('the rules of a payment', () => {
  it('pays one request once, and refuses an expired, a changed and an own request', async () => {
    const payer = await person('pqc', 13)
    await payer.deposit(900_000)
    const payee = await person('pqc', 79)
    const request = await payee.request(200_000)
    const old = await payee.request(200_000, -5)
    await expect(payee.pay(request.text!)).rejects.toMatchObject({ code: 'own-request' })

    payer.use()
    await expect(payer.pay(old.text!)).rejects.toMatchObject({ code: 'expired' })
    const changed = readVaultRequest(request.text!)
    changed.outputs[0].satoshis += 1
    await expect(payVaultRequest(payer.wallet, ADMIN, changed, { kind: 'pqc' }, 'Pay')).rejects.toMatchObject({
      code: 'signature-invalid'
    })
    await payer.pay(request.text!)
    await expect(payer.pay(request.text!)).rejects.toMatchObject({ code: 'already-paid' })
  })

  it('a refused payment leaves the request payable', async () => {
    const payer = await person('r1c', 14)
    await payer.deposit(250_000)
    const payee = await person('r1c', 80)
    const big = await payee.request(400_000)
    const small = await payee.request(150_000)
    payer.use()
    await expect(payer.pay(big.text!)).rejects.toMatchObject({ code: 'amount-exceeds-balance' })
    ;(requestVaultSigner as jest.Mock).mockRejectedValueOnce(new Error('cancelled'))
    await expect(payer.pay(small.text!)).rejects.toThrow('cancelled')
    const sent = await payer.pay(small.text!)
    // 100,000 less the fee is below the smallest vault output: it is change.
    expect(payer.outpoints()).toEqual([])
    expect(chain.tx(sent.txid)!.outputs[0].satoshis).toBe(150_000)
  })

  it.each([
    ['too large to hand over', () => new Array<number>(VAULT_TRANSACTION_MAX_BYTES + 1).fill(0)],
    ['not given back', () => undefined]
  ])('a payment is a success when its transaction is %s: the recipient finds it on chain', async (_, tx) => {
    const payer = await person('pqc', 16)
    await payer.deposit(900_000)
    const payee = await person('pqc', 82)
    const request = await payee.request(200_000)
    payer.use()
    const real = withdraw.withdrawFromVaultPqc
    const spy = jest
      .spyOn(withdraw, 'withdrawFromVaultPqc')
      .mockImplementationOnce(async (...args) => ({ ...(await real(...args)), tx: tx() }))
    const sent = await payer.pay(request.text!)
    spy.mockRestore()
    expect(sent).toMatchObject({ satoshis: 200_000, message: undefined, text: undefined })
    expect(await listVaultPayments(payer.wallet, ADMIN, 'pqc')).toMatchObject([{ txid: sent.txid }])
    payee.use()
    expect(await payee.watch()).toMatchObject([{ state: 'received', txid: sent.txid }])
  })

  it('pays with the fewest inputs', async () => {
    const payer = await person('pqc', 15)
    for (const amount of [150_000, 700_000, 200_000]) await payer.deposit(amount)
    const payee = await person('pqc', 81)
    const request = await payee.request(200_000)
    payer.use()
    const sent = await payer.pay(request.text!)
    expect(chain.tx(sent.txid)!.inputs).toHaveLength(1)
    expect(payer.outpoints()).toHaveLength(3)
  })

  it('refuses a transaction that does not carry the exact outputs', async () => {
    const payer = await person('pqc', 16)
    await payer.deposit(900_000)
    const payee = await person('pqc', 82)
    const request = await payee.request(200_000)
    payer.use()
    const sent = await payer.pay(request.text!)
    payee.use()
    const tx = Transaction.fromAtomicBEEF(sent.beef)
    tx.outputs[0].satoshis = 199_999
    await expect(payee.accept(tx.toAtomicBEEF())).rejects.toMatchObject({ code: 'no-matching-request' })
    expect(payee.outpoints()).toEqual([])
  })
})

describe('a request belongs to one vault', () => {
  /** Two people hold the same request, and both pay it. */
  const paidTwice = async (kind: VaultPayKind, seed: number, take = true) => {
    const first = await person('pqc', seed)
    await first.deposit(900_000)
    const second = await person('pqc', seed + 1)
    await second.deposit(900_000)
    const payee = await person(kind, seed + 2)
    const request = await payee.request(200_000)
    first.use()
    const a = await first.pay(request.text!)
    second.use()
    const b = await second.pay(request.text!)
    payee.use()
    if (take) expect(await payee.accept(a.beef)).toMatchObject({ state: 'received', txid: a.txid, repeat: false })
    return { payee, a, b, request }
  }

  it('a post-quantum vault refuses a second transaction for one request: its key may sign once', async () => {
    const { payee, a, b } = await paidTwice('pqc', 21)
    await expect(payee.accept(b.beef)).rejects.toMatchObject({ code: 'request-paid' })
    expect(payee.outpoints()).toEqual([`${a.txid}.0`])
    expect(await payee.accept(a.beef)).toMatchObject({ txid: a.txid, repeat: true })
    expectEveryInputSpends((await payee.withdrawAll()).txid)
  })

  it('a slow chain look does not undo a payment that was handed over in the meantime', async () => {
    const { payee, a, b } = await paidTwice('pqc', 32, false)
    chain.setConfirmed(b.txid, false)
    const real = fakeChainLookup(chain)
    let handedOver = false
    const slow = {
      ...real,
      transactionForTxid: async (txid: string) => {
        const found = await real.transactionForTxid(txid)
        if (!handedOver) {
          handedOver = true
          expect(await payee.accept(a.beef)).toMatchObject({ state: 'received' })
        }
        return txid === a.txid ? null : found // the service does not show it yet
      }
    }
    expect(await watchVaultRequests(payee.wallet, ADMIN, slow)).toEqual([])
    expect(handedOver).toBe(true)
    expect((await listVaultRequests())[0]).toMatchObject({ state: 'received', txid: a.txid })
    chain.setConfirmed(b.txid, true)
    expect(await payee.watch()).toEqual([])
    await expect(payee.accept(b.beef)).rejects.toMatchObject({ code: 'request-paid' })
    expect(payee.outpoints()).toEqual([`${a.txid}.0`])
  })

  it('a post-quantum vault also refuses it when only the basket knows the first one', async () => {
    const { payee, a, b, request } = await paidTwice('pqc', 35)
    const { storageKey } = vaultPqcStore.captureScopeToken()
    await updateIssued(storageKey, request.nonce, { state: 'arrived' }) // the app stopped before the last write
    await expect(payee.accept(b.beef)).rejects.toMatchObject({ code: 'request-paid' })
    expect(await payee.accept(a.beef)).toMatchObject({ state: 'received' })
    expect(payee.outpoints()).toEqual([`${a.txid}.0`])
  })

  it.each(['r1c', 'pqc'] as const)('an unconfirmed copy does not hide a confirmed payment (%s)', async kind => {
    for (const [seed, stuck] of [
      [38, 'a'],
      [42, 'b']
    ] as const) {
      const paid = await paidTwice(kind, seed + (kind === 'pqc' ? 10 : 0), false)
      const confirmed = stuck === 'a' ? paid.b : paid.a
      chain.setConfirmed(paid[stuck].txid, false)
      expect(await paid.payee.watch()).toMatchObject([{ state: 'received', txid: confirmed.txid, repeat: false }])
      expect(paid.payee.outpoints()).toEqual([`${confirmed.txid}.0`])
    }
  })

  it('an ECDSA vault retries a second transaction that it could not take', async () => {
    const { payee, b } = await paidTwice('r1c', 60)
    jest.spyOn(payee.wallet, 'internalizeAction').mockRejectedValueOnce(new Error('no proof'))
    expect(await payee.accept(b.beef)).toMatchObject({ state: 'waiting', txid: b.txid, repeat: false })
    expect(payee.outpoints()).toHaveLength(1)
    expect(await payee.watch()).toEqual(
      expect.arrayContaining([expect.objectContaining({ state: 'received', txid: b.txid, repeat: false })])
    )
    expect(payee.outpoints()).toHaveLength(2)
    expect(await payee.watch()).toEqual([])
  })

  it('an unreadable vault record of one kind does not stop the other kind', async () => {
    const payee = await person('pqc', 63)
    await payee.request(150_000)
    const ecdsa = await person('r1c', 63)
    expect(ecdsa.identityKey).toBe(payee.identityKey)
    await ecdsa.request(150_000)
    expect(await listVaultRequests()).toHaveLength(2)
    jest.spyOn(vaultPqcStore, 'getMeta').mockRejectedValueOnce(new Error('corrupt'))
    expect((await listVaultRequests()).map(r => r.kind)).toEqual(['r1c'])
  })

  it('an ECDSA vault takes a second transaction, says so once, and spends both', async () => {
    const { payee, a, b } = await paidTwice('r1c', 24)
    expect(await payee.accept(b.beef)).toMatchObject({ state: 'received', txid: b.txid, repeat: false })
    for (const x of [a, b]) expect(await payee.accept(x.beef)).toMatchObject({ txid: x.txid, repeat: true })
    expect(payee.outpoints().sort()).toEqual([`${a.txid}.0`, `${b.txid}.0`].sort())
    const spent = await payee.withdrawAll()
    expect(chain.tx(spent.txid)!.inputs).toHaveLength(2)
    expectEveryInputSpends(spent.txid)
    // spent, and handed over again: it does not come back
    expect(await payee.accept(b.beef)).toMatchObject({ repeat: true })
    expect(payee.outpoints()).toEqual([])
  })

  it('an ECDSA payment for a forgotten vault does not enter the next one', async () => {
    const payer = await person('pqc', 27)
    await payer.deposit(900_000)
    const payee = await person('r1c', 28)
    const request = await payee.request(200_000)
    payer.use()
    const sent = await payer.pay(request.text!)
    payee.use()
    await vaultStore.clear(vaultStore.captureScopeToken())
    await seedOwnMeta(payee.wallet, {
      v: 6,
      vaultId: 'ab'.repeat(32),
      revision: 1,
      createdAt: 1_700_000_000_001,
      keys: payee.keys
    })
    expect(await listVaultRequests()).toEqual([])
    expect(await payee.watch()).toEqual([])
    await expect(payee.accept(sent.beef)).rejects.toMatchObject({ code: 'no-matching-request' })
    expect(payee.outpoints()).toEqual([])
    await payee.deposit(150_000)
    await payee.withdrawAll()
  })

  it('a post-quantum payment enters only a vault with the same secret', async () => {
    const payer = await person('pqc', 29)
    await payer.deposit(900_000)
    const payee = await person('pqc', 30)
    const request = await payee.request(200_000)
    payer.use()
    const sent = await payer.pay(request.text!)
    payee.use()
    const token = vaultPqcStore.captureScopeToken()
    const meta = (await vaultPqcStore.getMeta(token))!
    const store = (m: VaultPqcMeta) =>
      vaultPqcStore.createMeta(token, m, x =>
        computeVaultPqcMetaTag(payee.wallet as any, ADMIN, x, vaultPqcStore.getScope()!)
      )

    // another secret in the same generation, from index 0 again
    await vaultPqcStore.clear(token)
    await store({ ...meta, check: 'ab'.repeat(40) })
    await expect(payee.accept(sent.beef)).rejects.toMatchObject({ code: 'no-matching-request' })
    expect(await payee.watch()).toEqual([])
    expect(await listVaultRequests()).toEqual([])

    // the first vault again, as a recovery writes it
    await vaultPqcStore.clear(token)
    await store({ ...meta, createdAt: meta.createdAt + 5 })
    expect(await listVaultRequests()).toHaveLength(1)
    expect(await payee.accept(sent.beef)).toMatchObject({ state: 'received', repeat: false })
  })

  it('a new vault that counts from index 0 again can make requests', async () => {
    const payee = await person('pqc', 31)
    await payee.request(150_000)
    const token = vaultPqcStore.captureScopeToken()
    const meta = (await vaultPqcStore.getMeta(token))!
    await vaultPqcStore.clear(token)
    const pool = [{ index: 0, wotsPublicKeyHash: 'cd'.repeat(32) }, ...meta.pool]
    await vaultPqcStore.createMeta(token, { ...meta, check: 'ab'.repeat(40), pool }, x =>
      computeVaultPqcMetaTag(payee.wallet as any, ADMIN, x, vaultPqcStore.getScope()!)
    )
    expect((await payee.request(150_000)).index).toBe(0)
    expect(await issuedPqcFloor(token.storageKey, 1)).toBe(0)
    expect(await issuedPqcFloor(token.storageKey, 2)).toBe(-1)
  })
})

describe('key indexes in requests', () => {
  it('an ECDSA index in an unpaid request is never used again, also after a restart', async () => {
    const payee = await person('r1c', 83)
    await payee.request(150_000)
    await payee.request(150_000)
    resetSaltFloors() // a restart forgets the memory of the process
    const { txid } = await payee.deposit(200_000)
    const token = vaultStore.captureScopeToken()
    expect((await listIssued(token.storageKey)).map(r => r.index)).toEqual([1, 2])
    const ci = (await payee.wallet.listOutputs({ basket: 'admin vault', includeCustomInstructions: true })).outputs
    expect(ci.map(o => [o.outpoint, JSON.parse(o.customInstructions!).saltKeyId])).toEqual([[`${txid}.0`, '3']])
  })

  it('stops before the run of unpaid requests can hide a later output from recovery', async () => {
    const payee = await person('pqc', 84)
    for (let i = 0; i < 15; i++) await payee.request(150_000)
    await expect(payee.request(150_000)).rejects.toMatchObject({ code: 'too-many-requests' })
    await payee.deposit(200_000) // a used index ends the run
    await payee.request(150_000)
  })

  it('stores the request before the signature', async () => {
    const payee = await person('pqc', 85)
    jest.spyOn(payee.wallet, 'createSignature').mockRejectedValueOnce(new Error('no signature'))
    await expect(payee.request(150_000)).rejects.toThrow('no signature')
    const [stored] = await listVaultRequests()
    expect(stored).toMatchObject({ index: 0, state: 'open' })
    expect(stored.text).toBeUndefined()
    expect((await vaultPqcStore.getMeta())!.pool.some(p => p.index === 0)).toBe(false)
  })

  it('a payment that never confirms does not end the run of unpaid requests', async () => {
    const payer = await person('pqc', 86)
    await payer.deposit(900_000)
    const payee = await person('pqc', 87)
    for (let i = 0; i < 14; i++) await payee.request(150_000)
    const last = await payee.request(150_000)
    payer.use()
    const sent = await payer.pay(last.text!)
    chain.setConfirmed(sent.txid, false)
    payee.use()
    expect(await payee.watch()).toMatchObject([{ state: 'waiting' }])
    await expect(payee.request(150_000)).rejects.toMatchObject({ code: 'too-many-requests' })
  })
})

describe('a restore and the requests of a lost phone', () => {
  /** The same wallet and YubiKey on a phone with nothing stored. */
  const onNewPhone = async (old: Person): Promise<Person> => {
    await AsyncStorage.clear()
    ;(jest.requireMock('expo-secure-store') as { __clear: () => void }).__clear()
    resetSaltFloors()
    const phone = new Person('pqc', old.seed)
    Object.assign(phone, { mock: old.mock, identityKey: old.identityKey })
    phone.use()
    await verifyRecoveredVaultPqc(phone.wallet, ADMIN, 'Check')
    return phone
  }

  it('no index of an unpaid request is used again, also after two lost phones', async () => {
    const first = await person('pqc', 90)
    await first.deposit(200_000) // index 0
    const used = new Set([0])
    for (let i = 0; i < 15; i++) used.add((await first.request(150_000)).index)
    expect(Math.max(...used)).toBe(15)

    let phone = first
    for (let lost = 0; lost < 2; lost++) {
      phone = await onNewPhone(phone)
      // Nothing of this phone is on the chain: a request would be invisible to the next restore.
      await expect(phone.request(150_000)).rejects.toMatchObject({ code: 'restored-vault' })
      const { index } = await depositToVaultPqc(phone.wallet, ADMIN, 200_000)
      expect(used).not.toContain(index)
      used.add(index)
      for (let i = 0; i < 15; i++) {
        const request = await phone.request(150_000)
        expect(used).not.toContain(request.index)
        used.add(request.index)
      }
    }
    // Every output is still inside the gap of a recovery.
    phone = await onNewPhone(phone)
    expect(phone.outpoints()).toHaveLength(3)
  })

  it('a second restore with no output in between gives out nothing', async () => {
    const first = await person('pqc', 91)
    await first.deposit(200_000)
    const second = await onNewPhone(first)
    await expect(second.request(150_000)).rejects.toMatchObject({ code: 'restored-vault' })
    expect(await listVaultRequests()).toEqual([])
    const third = await onNewPhone(second)
    await expect(third.request(150_000)).rejects.toMatchObject({ code: 'restored-vault' })
    // What a withdrawal puts back is an output too.
    third.use()
    await withdraw.withdrawFromVaultPqc(third.wallet, ADMIN, 50_000, 'Withdraw')
    expect((await third.request(150_000)).index).toBe(17)
  })
})

describe('an index that was taken and has no output', () => {
  /** A deposit whose transaction is made and then neither sent nor freed. */
  const burn = async (p: Person): Promise<void> => {
    const { entry } = await vaultPqcStore.takePoolEntry(
      vaultPqcStore.captureScopeToken(),
      (await vaultPqcStore.getMeta())!,
      vaultPqcMetaTagger(p.wallet, ADMIN)
    )
    expect(entry.index).toBeGreaterThanOrEqual(0)
  }

  // A restore starts 16 above the last output (index 0): no request may reach that.
  it.each([
    ['before the requests', 1, 14],
    ['in the middle', 0, 10],
    ['only, with no request', 15, 0]
  ])('counts as unpaid: %s', async (_name, burned, first) => {
    const payee = await person('pqc', 95)
    await depositToVaultPqc(payee.wallet, ADMIN, 200_000)
    for (let i = 0; i < burned; i++) await burn(payee)
    let last = 0
    for (let i = 0; i < first; i++) last = (await payee.request(150_000)).index
    if (!burned) {
      await burn(payee)
      for (let i = 0; i < 4; i++) last = (await payee.request(150_000)).index
    }
    if (first) expect(last).toBe(15)
    await expect(payee.request(150_000)).rejects.toMatchObject({ code: 'too-many-requests' })
    await depositToVaultPqc(payee.wallet, ADMIN, 200_000)
    await payee.request(150_000)
  })

  it('does not count as the first output after a restore', async () => {
    const payee = await person('pqc', 96)
    const token = vaultPqcStore.captureScopeToken()
    const meta = (await vaultPqcStore.getMeta())!
    await noteRestored(token.storageKey, vaultPqcMark(meta), Math.min(...meta.pool.map(p => p.index)))
    await burn(payee)
    await expect(payee.request(150_000)).rejects.toMatchObject({ code: 'restored-vault' })
    await depositToVaultPqc(payee.wallet, ADMIN, 200_000)
    // Also when that output is spent again.
    await payee.withdrawAll()
    await payee.request(150_000)
  })
})

describe('a vault from before 2.4.0 that is empty now', () => {
  /** 16 deposits, all of them spent, and no note of the last output. */
  const emptied = async (seed: number) => {
    const p = await person('pqc', seed)
    const outputs: {
      satoshis: number
      spendable: boolean
      customInstructions: string
      outputIndex: number
      basket: string
    }[] = []
    for (let i = 0; i < 16; i++) {
      await p.deposit(200_000)
      const customInstructions = JSON.stringify({ v: 1, type: 'PQC', generation: 1, index: i, createdAt: 1 })
      outputs.push({
        satoshis: 200_000,
        spendable: false,
        customInstructions,
        outputIndex: 0,
        basket: 'admin vault pqc'
      })
    }
    while (p.outpoints().length > 0) await p.withdrawAll()
    const token = vaultPqcStore.captureScopeToken()
    await noteLanded(token.storageKey, 'none', 0) // takes the place of the note
    const history = (status: string, upTo = 16) =>
      jest.spyOn(p.wallet, 'listActions').mockImplementation(async () => ({
        actions: outputs.slice(0, upTo).map((o, i) => ({ txid: `${i}`.padStart(64, '0'), status, outputs: [o] })),
        totalActions: upTo
      }))
    return { p, history }
  }

  it('makes a request: the wallet history shows the spent outputs, and one look is enough', async () => {
    const { p, history } = await emptied(97)
    const spy = history('completed')
    expect((await p.request(150_000)).index).toBe(16)
    const looks = spy.mock.calls.length
    for (let i = 0; i < 14; i++) await p.request(150_000)
    expect(
      spy.mock.calls.filter(c => (c as unknown[])[0] && JSON.stringify(c).includes('includeOutputs'))
    ).toHaveLength(1)
    expect(looks).toBeGreaterThan(0)
    // The limit still holds.
    await expect(p.request(150_000)).rejects.toMatchObject({ code: 'too-many-requests' })
  })

  it('still refuses when the history shows no output that was sent, or cannot be read', async () => {
    const { p, history } = await emptied(98)
    history('completed', 0)
    await expect(p.request(150_000)).rejects.toMatchObject({ code: 'too-many-requests' })
    const spy = history('completed')
    const list = spy.getMockImplementation()!
    spy.mockImplementation(async (...a: unknown[]) => {
      if (JSON.stringify(a).includes('includeOutputs')) throw new Error('storage')
      return await (list as (...x: unknown[]) => ReturnType<typeof list>)(...a)
    })
    await expect(p.request(150_000)).rejects.toMatchObject({ code: 'too-many-requests' })
  })
})

describe('a cancelled request', () => {
  it.each(['r1c', 'pqc'] as const)('keeps its index, and still takes a payment (%s)', async kind => {
    const payer = await person('pqc', 92)
    await payer.deposit(900_000)
    const payee = await person(kind, 93)
    const request = await payee.request(200_000)
    expect(await cancelVaultRequest(request.nonce)).toBe(true)
    expect(await listVaultRequests()).toMatchObject([{ nonce: request.nonce, cancelled: true, state: 'open' }])
    expect((await payee.request(200_000)).index).toBe(request.index + 1)

    payer.use()
    const sent = await payer.pay(request.text!)
    payee.use()
    expect(await payee.watch()).toMatchObject([{ state: 'received', txid: sent.txid }])
    expect(payee.outpoints()).toEqual([`${sent.txid}.0`])
    expect(await cancelVaultRequest(request.nonce)).toBe(false) // paid
    expect(await cancelVaultRequest('unknown')).toBe(false)
  })

  it('still counts as unpaid', async () => {
    const payee = await person('pqc', 94)
    for (let i = 0; i < 15; i++) await cancelVaultRequest((await payee.request(150_000)).nonce)
    await expect(payee.request(150_000)).rejects.toMatchObject({ code: 'too-many-requests' })
  })
})

describe.each(['r1c', 'pqc'] as const)('from an %s vault to a standard address', kind => {
  const address = new PrivateKey(7).toAddress('testnet')
  const payTo = (payer: Person, satoshis: number, to = address) =>
    payAddressFromVault(
      payer.wallet,
      ADMIN,
      { address: to, satoshis },
      kind === 'r1c' ? { kind, chosenSerial: payer.keys[0].serial } : { kind },
      'Pay'
    )
  const list = (payer: Person) => listVaultAddressPayments(payer.wallet, ADMIN, kind)

  it('pays the exact amount, and the rest goes back into the vault', async () => {
    const payer = await person(kind, 101)
    await payer.deposit(900_000)
    const create = jest.spyOn(payer.wallet, 'createAction')
    const { txid } = await payTo(payer, 250_000)
    expectEveryInputSpends(txid)
    const tx = chain.tx(txid)!
    expect(tx.outputs[0].satoshis).toBe(250_000)
    expect(tx.outputs[0].lockingScript.toHex()).toBe(new P2PKH().lock(address).toHex())
    expect(payer.outpoints()).toEqual([`${txid}.1`])
    const back = tx.outputs[1].satoshis!
    expect(back).toBe(900_000 - 250_000 - estimateVaultAddressFee(kind, address, 250_000))
    expect((create.mock.calls[0][0] as { labels: string[] }).labels).toEqual(
      expect.arrayContaining(['vault-withdraw', 'vault-payment', 'vault-to-address', expect.stringMatching(/^to:6f/)])
    )
    expect(await list(payer)).toMatchObject([{ address, satoshis: 250_000, txid }])
    expectEveryInputSpends((await payer.withdrawAll()).txid)
  })

  it('refuses an address that it cannot pay, before any key', async () => {
    const payer = await person(kind, 102)
    await payer.deposit(900_000)
    const good = new PrivateKey(7).toAddress()
    const script = Utils.toBase58Check(new Array(20).fill(1), [5])
    const short = Utils.toBase58Check(new Array(19).fill(1), [0x6f])
    for (const bad of [script, short, 'hello', '', address.slice(0, -1)]) {
      await expect(payTo(payer, 1_000, bad)).rejects.toMatchObject({ code: 'address-invalid' })
    }
    await expect(payTo(payer, 1_000, good)).rejects.toMatchObject({ code: 'address-network' })
    expect(() => checkVaultPayAddress(kind, good)).toThrow()
    for (const n of [0, -1, 1.5, NaN, 999]) await expect(payTo(payer, n)).rejects.toMatchObject({ code: 'below-dust' })
    await expect(payTo(payer, 899_999)).rejects.toMatchObject({ code: 'amount-exceeds-balance' })
    expect(await list(payer)).toEqual([])
    expect(payer.outpoints()).toHaveLength(1)
  })

  it('says that it may be sent when the send fails after the signature', async () => {
    const payer = await person(kind, 103)
    await payer.deposit(900_000)
    const real = payer.wallet.createAction.bind(payer.wallet)
    // The network takes it, and the answer gets lost.
    jest.spyOn(payer.wallet, 'createAction').mockImplementation(async (args: any, ...rest: any[]) => {
      const result = await (real as any)(args, ...rest)
      if (args?.options?.sendWith) throw new Error('timeout')
      return result
    })
    await expect(payTo(payer, 250_000)).rejects.toMatchObject({ code: 'maybe-sent' })
    expect(await list(payer)).toMatchObject([{ address, satoshis: 250_000 }])
    expect((await list(payer))[0].txid).toBeUndefined()

    // Later the wallet shows its own action: held is not sent, and sent has a txid.
    const action = { txid: 'ab'.repeat(32), status: 'nosend', outputs: [{ satoshis: 250_000 }] }
    const listActions = jest.fn(async () => ({ actions: [action] }))
    Object.assign(payer.wallet, { listActions })
    expect((await list(payer))[0].txid).toBeUndefined()
    action.status = 'unproven'
    expect((await list(payer))[0].txid).toBe(action.txid)
    await list(payer)
    expect(listActions).toHaveBeenCalledTimes(2) // a known payment needs no look
  })

  it('is no payment when the wallet changes after it is stored and before the signature', async () => {
    const payer = await person(kind, 105)
    await payer.deposit(900_000)
    const signAction = jest.spyOn(payer.wallet, 'signAction')
    const issued = jest.requireActual('../../core/services/vaultPay/issued')
    const real = issued.addPaidAddress
    const spy = jest.spyOn(issued, 'addPaidAddress').mockImplementation(async (...a: any[]) => {
      await real(...a)
      throw new Error('wallet changed')
    })
    await expect(payTo(payer, 250_000)).rejects.toThrow('wallet changed')
    spy.mockRestore()
    expect(signAction).not.toHaveBeenCalled()
    expect(await list(payer)).toEqual([])
    await payTo(payer, 250_000)
  })

  it('a failure before the signature is no payment', async () => {
    const payer = await person(kind, 104)
    await payer.deposit(900_000)
    const spy = jest.spyOn(payer.wallet, 'createAction').mockRejectedValueOnce(new Error('no action'))
    await expect(payTo(payer, 250_000)).rejects.toThrow('no action')
    spy.mockRestore()
    expect(await list(payer)).toEqual([])
    await payTo(payer, 250_000)
  })
})
