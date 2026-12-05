// The fixed address: one address per wallet, counterparty 'self', key ID
// base64('legacy') + ' ' + base64('address'). These tests pin the key path,
// prove that internalizeAction's own check accepts what the sweep sends, and
// prove that the watchlist, the sweeper and the vault guard handle it.
import { Beef, KeyDeriver, P2PKH, PrivateKey, ProtoWallet, Transaction, Utils } from '@bsv/sdk'
import {
  ADDRESS_ACTIONS_PAGE,
  ANYONE_SENDER_KEY,
  BRC29_PROTOCOL_ID,
  FIXED_ADDRESS_KEY_ID,
  FIXED_ADDRESS_PREFIX,
  FIXED_ADDRESS_SUFFIX,
  derivationPrefixFor,
  fixedAddressSenderKey,
  getFixedPaymentAddress,
  getInternalizedUtxos,
  getPaymentAddress,
  sweepFixedAddress,
  wocConfigFor
} from '../../core/pay/rails/address'
import { MAX_WATCHED, getWatchlist, pruneWatchlist, watchAddress, watchFixedAddress } from '../../core/pay/watchlist'
import { runSweep } from '../../core/pay/sweeper'
import { isAddressRailKeyID } from '../../core/services/vault/guard'
import { configureWocLimiter, resetWocLimiter } from '../../core/net/wocLimiter'

beforeAll(() => configureWocLimiter({ intervalMs: 0, pauseMs: 0 }))
afterAll(() => resetWocLimiter())

const woc = wocConfigFor('main')!
const ROOT = new PrivateKey(42)

/** A real BRC-100 key wallet over ROOT, plus the sweep's listActions and internalizeAction. */
function realWallet() {
  const proto = new ProtoWallet(ROOT)
  return {
    getPublicKey: (args: any) => proto.getPublicKey(args),
    listActions: jest.fn().mockResolvedValue({ actions: [] }),
    internalizeAction: jest.fn().mockResolvedValue({ accepted: true })
  }
}

function fakeStorage() {
  const map = new Map<string, string>()
  return {
    map,
    getKeyValue: async (k: string) => map.get(k),
    setKeyValue: async (k: string, v: string) => void map.set(k, v)
  }
}

function mockFetch(handler: (url: string) => { json?: unknown; text?: string }) {
  global.fetch = jest.fn(async (url: string) => {
    const r = handler(String(url))
    return { ok: true, json: async () => r.json, text: async () => r.text ?? '' } as unknown as Response
  }) as unknown as typeof fetch
}

function paymentTo(address: string, satoshis: number) {
  const tx = new Transaction()
  tx.addOutput({ lockingScript: new P2PKH().lock(address), satoshis })
  const beef = new Beef()
  beef.mergeRawTx(tx.toBinary())
  return { txid: tx.id('hex') as string, hex: Buffer.from(beef.toBinary()).toString('hex') }
}

describe('fixed address key path', () => {
  it("pins the key ID as base64('legacy') + ' ' + base64('address')", () => {
    expect(FIXED_ADDRESS_PREFIX).toBe(Utils.toBase64(Utils.toArray('legacy', 'utf8')))
    expect(FIXED_ADDRESS_SUFFIX).toBe(Utils.toBase64(Utils.toArray('address', 'utf8')))
    // Regression pin: this string is the private key path of the money on the address.
    expect(FIXED_ADDRESS_KEY_ID).toBe('bGVnYWN5 YWRkcmVzcw==')
  })

  it("asks the wallet for the BRC-29 key with counterparty 'self', forSelf", async () => {
    const publicKey = ROOT.toPublicKey().toString()
    const wallet = { getPublicKey: jest.fn().mockResolvedValue({ publicKey }) }
    await getFixedPaymentAddress(wallet, 'admin.com', 'mainnet')
    expect(wallet.getPublicKey).toHaveBeenCalledWith(
      { protocolID: BRC29_PROTOCOL_ID, keyID: FIXED_ADDRESS_KEY_ID, counterparty: 'self', forSelf: true },
      'admin.com'
    )
  })

  it('is the same address every time, and differs from every dated address', async () => {
    const wallet = realWallet()
    const a = await getFixedPaymentAddress(wallet, 'admin.com', 'mainnet')
    const b = await getFixedPaymentAddress(wallet, 'admin.com', 'mainnet')
    expect(a).toBe(b)
    const dated = await getPaymentAddress(wallet, 'admin.com', derivationPrefixFor('2026-12-04'), 'mainnet')
    expect(a).not.toBe(dated)
  })

  it("cannot be computed from the identity key with counterparty 'anyone'", async () => {
    // What anyone who knows the identity key can compute: the 'anyone' key for the same key ID.
    const outsider = new KeyDeriver(new PrivateKey(1))
    const guess = outsider
      .derivePublicKey(BRC29_PROTOCOL_ID, FIXED_ADDRESS_KEY_ID, ROOT.toPublicKey().toString(), false)
      .toAddress('mainnet')
    expect(await getFixedPaymentAddress(realWallet(), 'admin.com', 'mainnet')).not.toBe(guess)
  })

  it("matches the key internalizeAction derives from the sweep's remittance", async () => {
    // wallet-toolbox's setupWalletPaymentForOutput: keyID = `${prefix} ${suffix}`,
    // derivePrivateKey(brc29, keyID, senderIdentityKey), then P2PKH of that key.
    const wallet = realWallet()
    const sender = await fixedAddressSenderKey(wallet, 'admin.com')
    expect(sender).toBe(ROOT.toPublicKey().toString())
    const internalized = new KeyDeriver(ROOT).derivePrivateKey(
      BRC29_PROTOCOL_ID,
      `${FIXED_ADDRESS_PREFIX} ${FIXED_ADDRESS_SUFFIX}`,
      sender
    )
    expect(internalized.toAddress('mainnet')).toBe(await getFixedPaymentAddress(wallet, 'admin.com', 'mainnet'))
  })
})

describe('sweepFixedAddress', () => {
  it("internalizes with the fixed remittance and the wallet's own identity key", async () => {
    const wallet = realWallet()
    const address = await getFixedPaymentAddress(wallet, 'admin.com', 'mainnet')
    const pay = paymentTo(address, 1500)
    mockFetch(url =>
      url.includes(`/address/${address}/unspent/all`)
        ? { json: { result: [{ tx_hash: pay.txid, tx_pos: 0, value: 1500, isSpentInMempoolTx: false }] } }
        : { text: pay.hex }
    )

    const result = await sweepFixedAddress({ wallet: wallet as never, adminOriginator: 'admin.com', woc })

    expect(result).toMatchObject({ address, importedSatoshis: 1500, failureCount: 0, foundOnChain: true })
    const [args] = wallet.internalizeAction.mock.calls[0]
    expect(args.labels).toContain(address)
    expect(args.outputs[0].paymentRemittance).toEqual({
      senderIdentityKey: ROOT.toPublicKey().toString(),
      derivationPrefix: FIXED_ADDRESS_PREFIX,
      derivationSuffix: FIXED_ADDRESS_SUFFIX
    })
    expect(args.outputs[0].paymentRemittance.senderIdentityKey).not.toBe(ANYONE_SENDER_KEY)
  })
})

describe('reading the history of a reused address', () => {
  it('reads every page, so an import past the first page is not taken for new', async () => {
    const page = (n: number, from: number) =>
      Array.from({ length: n }, (_, i) => ({ txid: `t${from + i}`, outputs: [{ outputIndex: 0 }] }))
    const listActions = jest
      .fn()
      .mockResolvedValueOnce({ actions: page(ADDRESS_ACTIONS_PAGE, 0) })
      .mockResolvedValueOnce({ actions: page(3, ADDRESS_ACTIONS_PAGE) })
    const set = await getInternalizedUtxos({ listActions } as never, 'admin.com', 'addr')
    expect(set.size).toBe(ADDRESS_ACTIONS_PAGE + 3)
    expect(set.has(`t${ADDRESS_ACTIONS_PAGE + 2}.0`)).toBe(true)
    expect(listActions).toHaveBeenCalledTimes(2)
    expect(listActions.mock.calls[1][0]).toMatchObject({ limit: ADDRESS_ACTIONS_PAGE, offset: ADDRESS_ACTIONS_PAGE })
  })
})

describe('watchlist with the fixed address', () => {
  const NOW = Date.parse('2026-12-04T12:00:00.000Z')
  const fixed = {
    address: 'FIXED',
    date: '2025-01-01',
    derivationPrefix: FIXED_ADDRESS_PREFIX,
    derivationSuffix: FIXED_ADDRESS_SUFFIX,
    senderIdentityKey: 'KEY',
    fixed: true as const,
    lastActivityAt: '2025-01-01T00:00:00.000Z'
  }

  it('never drops the fixed address for age or inactivity', () => {
    expect(pruneWatchlist([fixed], NOW)).toEqual([fixed])
  })

  it('does not count the fixed address against MAX_WATCHED', () => {
    const dated = Array.from({ length: MAX_WATCHED + 2 }, (_, i) => ({
      address: `D${i}`,
      date: '2026-12-04',
      derivationPrefix: 'p',
      lastActivityAt: new Date(NOW - i * 1000).toISOString()
    }))
    const kept = pruneWatchlist([...dated, fixed], NOW)
    expect(kept).toHaveLength(MAX_WATCHED + 1)
    expect(kept[0]).toBe(fixed)
  })

  it('keeps one fixed entry and its first issue date, beside the dated entries', async () => {
    const storage = fakeStorage()
    const today = new Date().toISOString().slice(0, 10)
    await watchAddress(storage, { address: 'DATED', date: today, derivationPrefix: derivationPrefixFor(today) })
    const entry = {
      address: 'FIXED',
      derivationPrefix: FIXED_ADDRESS_PREFIX,
      derivationSuffix: FIXED_ADDRESS_SUFFIX,
      senderIdentityKey: 'KEY'
    }
    await watchFixedAddress(storage, { ...entry, date: '2026-01-01' })
    await watchFixedAddress(storage, { ...entry, date: today })
    const list = await getWatchlist(storage)
    expect(list.map(e => e.address).sort()).toEqual(['DATED', 'FIXED'])
    expect(list.find(e => e.fixed)?.date).toBe('2026-01-01')
  })
})

describe('runSweep with the fixed address', () => {
  it("passes the fixed entry's suffix and sender key to the sweep", async () => {
    const wallet = realWallet()
    const address = await getFixedPaymentAddress(wallet, 'admin.com', 'mainnet')
    const storage = fakeStorage()
    await watchFixedAddress(storage, {
      address,
      date: new Date().toISOString().slice(0, 10),
      derivationPrefix: FIXED_ADDRESS_PREFIX,
      derivationSuffix: FIXED_ADDRESS_SUFFIX,
      senderIdentityKey: await fixedAddressSenderKey(wallet, 'admin.com')
    })
    const pay = paymentTo(address, 700)
    mockFetch(url =>
      url.includes('/unspent/all')
        ? { json: { result: [{ tx_hash: pay.txid, tx_pos: 0, value: 700, isSpentInMempoolTx: false }] } }
        : { text: pay.hex }
    )

    const outcomes = await runSweep({ wallet: wallet as never, storage, adminOriginator: 'admin.com', woc })

    expect(outcomes).toEqual([{ address, importedSatoshis: 700, failureCount: 0 }])
    expect(wallet.internalizeAction.mock.calls[0][0].outputs[0].paymentRemittance).toEqual({
      senderIdentityKey: ROOT.toPublicKey().toString(),
      derivationPrefix: FIXED_ADDRESS_PREFIX,
      derivationSuffix: FIXED_ADDRESS_SUFFIX
    })
  })
})

describe('vault guard', () => {
  it('treats the fixed key ID as an address-rail key', () => {
    expect(isAddressRailKeyID(FIXED_ADDRESS_KEY_ID)).toBe(true)
    expect(isAddressRailKeyID('bGVnYWN5 YWRkcmVzcw==x')).toBe(false)
    expect(isAddressRailKeyID('bGVnYWN5')).toBe(false)
  })
})
