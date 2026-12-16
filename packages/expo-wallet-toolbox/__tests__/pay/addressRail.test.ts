import {
  availableUtxos,
  derivationPrefixFor,
  fetchBalance,
  getCurrentDate,
  getInternalizedUtxos,
  getProcessedTransactions,
  getUtxosForAddress,
  MAX_MANUAL_RECOVERY_DAYS,
  MAX_RECOVERY_DAYS,
  MAX_SWEEP_TXIDS_PER_PASS,
  parseWocBeefBody,
  payerAddressOf,
  recoveryDatesToScan,
  sendToAddress,
  sweepAddress,
  WocRateLimited,
  wocConfigFor
} from '../../core/pay/rails/address'
import { configureToolbox, resetToolboxConfig } from '../../core/toolboxConfig'
import {
  abbreviateKey,
  addressLabel,
  counterpartyOf,
  FROM_ADDRESS_LABEL_PREFIX,
  TO_ADDRESS_LABEL_PREFIX
} from '../../core/pay/counterparty'
import { configureWocLimiter, resetWocLimiter } from '../../core/net/wocLimiter'

// These tests are about the sweep, not the pacing: the shared WhatsOnChain
// limiter is tested in __tests__/net/wocLimiter.test.ts.
beforeAll(() => configureWocLimiter({ intervalMs: 0, pauseMs: 0 }))
afterAll(() => resetWocLimiter())

const woc = wocConfigFor('main')!
const ADDRESS = '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2'

// A coinbase-shaped spend: one input with an empty unlocking script, one
// P2PKH output to ADDRESS. Nothing about the payer can be read off it.
const UNSIGNED_INPUT_TX_HEX =
  '0100000001000000000000000000000000000000000000000000000000000000000000000000000000000000000001e8030000000000001976a914' +
  '0000000000000000000000000000000000000000' +
  '88ac00000000'

function mockFetchOnce(handler: (url: string) => { json?: unknown; text?: string; ok?: boolean }) {
  global.fetch = jest.fn(async (url: string) => {
    const r = handler(String(url))
    return {
      ok: r.ok ?? true,
      json: async () => r.json,
      text: async () => r.text ?? ''
    } as unknown as Response
  }) as unknown as typeof fetch
}

function paymentBeef(satoshis: number) {
  const { Beef, Transaction, P2PKH } = require('@bsv/sdk')
  const tx = new Transaction()
  tx.addOutput({ lockingScript: new P2PKH().lock(ADDRESS), satoshis })
  const beef = new Beef()
  beef.mergeRawTx(tx.toBinary())
  return {
    txid: tx.id('hex') as string,
    hex: Buffer.from(beef.toBinary()).toString('hex'),
    satoshis
  }
}

/**
 * What a conventional wallet's payment looks like once WoC hands it back: a
 * bare transaction whose zeroth input carries a real P2PKH unlocking script
 * (signature, then the payer's compressed key). Re-parsed from hex so no
 * sourceTransaction rides along the way it would in the signing wallet.
 */
async function p2pkhSpendBeef(payerKeyScalar: number, satoshis: number) {
  const { Beef, Transaction, P2PKH, PrivateKey } = require('@bsv/sdk')
  const payerKey = new PrivateKey(payerKeyScalar)
  const payerAddress: string = payerKey.toPublicKey().toAddress()
  const source = new Transaction()
  source.addOutput({ lockingScript: new P2PKH().lock(payerAddress), satoshis: satoshis + 500 })
  const signing = new Transaction()
  signing.addInput({
    sourceTransaction: source,
    sourceOutputIndex: 0,
    unlockingScriptTemplate: new P2PKH().unlock(payerKey)
  })
  signing.addOutput({ lockingScript: new P2PKH().lock(ADDRESS), satoshis })
  await signing.sign()
  const tx = Transaction.fromHex(signing.toHex())
  const beef = new Beef()
  beef.mergeRawTx(tx.toBinary())
  return {
    tx,
    txid: tx.id('hex') as string,
    hex: Buffer.from(beef.toBinary()).toString('hex'),
    satoshis,
    payerAddress
  }
}

afterEach(() => {
  jest.restoreAllMocks()
})

describe('payerAddressOf', () => {
  it('reads the payer address off a P2PKH-unlocked zeroth input', async () => {
    const spend = await p2pkhSpendBeef(7, 1000)
    expect(payerAddressOf(spend.tx)).toBe(spend.payerAddress)
  })

  it('encodes the payer address for the requested network', async () => {
    const { PrivateKey } = require('@bsv/sdk')
    const spend = await p2pkhSpendBeef(7, 1000)
    expect(payerAddressOf(spend.tx, 'testnet')).toBe(new PrivateKey(7).toPublicKey().toAddress('testnet'))
  })

  it('is undefined when the zeroth input has no unlocking script', () => {
    const { Transaction } = require('@bsv/sdk')
    expect(payerAddressOf(Transaction.fromHex(UNSIGNED_INPUT_TX_HEX))).toBeUndefined()
  })

  it('is undefined for a two-push unlocking script whose second push is not a compressed key', () => {
    const { Transaction, UnlockingScript } = require('@bsv/sdk')
    const tx = new Transaction()
    tx.addInput({
      sourceTXID: '00'.repeat(32),
      sourceOutputIndex: 0,
      unlockingScript: UnlockingScript.fromASM('0102 0304')
    })
    expect(payerAddressOf(tx)).toBeUndefined()
  })

  it('is undefined for a transaction with no inputs', () => {
    const { Transaction } = require('@bsv/sdk')
    expect(payerAddressOf(new Transaction())).toBeUndefined()
  })
})

describe('parseWocBeefBody', () => {
  it('returns undefined when the response is not ok', () => {
    expect(parseWocBeefBody({ ok: false, text: 'deadbeef' })).toBeUndefined()
  })

  it('returns undefined for a prose body', () => {
    expect(parseWocBeefBody({ ok: true, text: 'Transaction not found' })).toBeUndefined()
  })

  it('returns bytes for even-length hex', () => {
    expect(parseWocBeefBody({ ok: true, text: '0a0b' })).toEqual([0x0a, 0x0b])
  })

  it('returns undefined for odd-length hex', () => {
    expect(parseWocBeefBody({ ok: true, text: 'abc' })).toBeUndefined()
  })

  it('XR-059: rejects an oversized body before hex-decoding it', () => {
    // A well-formed but absurdly large hex body (well beyond any real BEEF for
    // a wallet payment) must be rejected before Utils.toArray/Beef.mergeBeef
    // ever run on it — that decode+merge is the expensive step being guarded.
    const oversized = '00'.repeat(9_000_000)
    expect(parseWocBeefBody({ ok: true, text: oversized })).toBeUndefined()
  })
})

describe('getUtxosForAddress', () => {
  it('maps the WoC unspent shape and drops mempool-spent outputs', async () => {
    mockFetchOnce(() => ({
      json: {
        result: [
          { tx_hash: 'aa', tx_pos: 0, value: 1000, isSpentInMempoolTx: false },
          { tx_hash: 'bb', tx_pos: 1, value: 2000, isSpentInMempoolTx: true }
        ]
      }
    }))
    await expect(getUtxosForAddress(woc, ADDRESS)).resolves.toEqual([{ txid: 'aa', vout: 0, satoshis: 1000 }])
  })

  it('drops rows held under a non-P2PKH associated script (bare pubkey or multisig)', async () => {
    // From 2026-12-14 WoC also lists outputs under the address's other
    // associated scripts and marks them with `script` + `scriptType`. The sweep
    // internalizes rows as BRC-29 P2PKH payments, which these are not.
    mockFetchOnce(() => ({
      json: {
        result: [
          { tx_hash: 'aa', tx_pos: 0, value: 1000, isSpentInMempoolTx: false },
          { tx_hash: 'bb', tx_pos: 0, value: 2090, isSpentInMempoolTx: false, script: 'eb7d', scriptType: 'pubkey' },
          { tx_hash: 'cc', tx_pos: 1, value: 1051, isSpentInMempoolTx: false, script: 'f00d', scriptType: 'multisig' }
        ]
      }
    }))
    await expect(getUtxosForAddress(woc, ADDRESS)).resolves.toEqual([{ txid: 'aa', vout: 0, satoshis: 1000 }])
  })

  it('calls the network-specific unspent/all endpoint', async () => {
    mockFetchOnce(() => ({ json: { result: [] } }))
    await getUtxosForAddress(woc, ADDRESS)
    expect(global.fetch).toHaveBeenCalledWith(`https://api.whatsonchain.com/v1/bsv/main/address/${ADDRESS}/unspent/all`)
  })

  it('XR-059: caps how many rows of an oversized listing are ever processed', async () => {
    // A compromised/misbehaving indexer returning far more rows than any real
    // address could hold must not turn into unbounded parse work and, in
    // sweepAddress, one BEEF fetch per row.
    const huge = Array.from({ length: 500_000 }, (_, i) => ({
      tx_hash: `t${i}`,
      tx_pos: 0,
      value: 1,
      isSpentInMempoolTx: false
    }))
    mockFetchOnce(() => ({ json: { result: huge } }))
    const result = await getUtxosForAddress(woc, ADDRESS)
    expect(result.length).toBeLessThan(huge.length)
  })
})

describe('getInternalizedUtxos', () => {
  it('keys already-imported outputs as txid.outputIndex', async () => {
    const wallet = {
      listActions: jest.fn().mockResolvedValue({
        actions: [{ txid: 'aa', outputs: [{ outputIndex: 0 }, { outputIndex: 3 }] }]
      })
    }
    const set = await getInternalizedUtxos(wallet as never, 'admin.com', ADDRESS)
    expect([...set].sort()).toEqual(['aa.0', 'aa.3'])
  })

  it('queries by the address label with labelQueryMode all', async () => {
    const wallet = { listActions: jest.fn().mockResolvedValue({ actions: [] }) }
    await getInternalizedUtxos(wallet as never, 'admin.com', ADDRESS)
    expect(wallet.listActions).toHaveBeenCalledWith(
      { labels: [ADDRESS], labelQueryMode: 'all', includeOutputs: true, limit: 1000, offset: 0 },
      'admin.com'
    )
  })

  it('returns an empty set when listActions throws, so a read failure never blocks a sweep', async () => {
    const wallet = { listActions: jest.fn().mockRejectedValue(new Error('db')) }
    await expect(getInternalizedUtxos(wallet as never, 'admin.com', ADDRESS)).resolves.toEqual(new Set())
  })
})

describe('availableUtxos', () => {
  it('excludes outputs already internalized', () => {
    const all = [
      { txid: 'aa', vout: 0, satoshis: 10 },
      { txid: 'bb', vout: 1, satoshis: 20 }
    ]
    expect(availableUtxos(all, new Set(['aa.0']))).toEqual([{ txid: 'bb', vout: 1, satoshis: 20 }])
  })

  it('is identity when nothing has been internalized', () => {
    const all = [{ txid: 'aa', vout: 0, satoshis: 10 }]
    expect(availableUtxos(all, new Set())).toEqual(all)
  })
})

describe('fetchBalance', () => {
  it('sums only the not-yet-internalized outputs', async () => {
    mockFetchOnce(() => ({
      json: {
        result: [
          { tx_hash: 'aa', tx_pos: 0, value: 1000, isSpentInMempoolTx: false },
          { tx_hash: 'bb', tx_pos: 0, value: 500, isSpentInMempoolTx: false }
        ]
      }
    }))
    const wallet = {
      listActions: jest.fn().mockResolvedValue({ actions: [{ txid: 'aa', outputs: [{ outputIndex: 0 }] }] })
    }
    await expect(fetchBalance(wallet as never, 'admin.com', woc, ADDRESS)).resolves.toBe(500)
  })
})

describe('getProcessedTransactions', () => {
  it('sums output satoshis, reads the ts: label as an import time, and sorts newest first', async () => {
    const wallet = {
      listActions: jest.fn().mockResolvedValue({
        actions: [
          { txid: 'old', status: 'completed', outputs: [{ satoshis: 100 }], labels: ['ts:1000'] },
          { txid: 'new', status: 'completed', outputs: [{ satoshis: 50 }, { satoshis: 25 }], labels: ['ts:2000'] }
        ]
      })
    }
    const rows = await getProcessedTransactions(wallet as never, 'admin.com', ADDRESS)
    expect(rows.map(r => r.txid)).toEqual(['new', 'old'])
    expect(rows[0].satoshis).toBe(75)
    expect(rows[0].importedAt).toEqual(new Date(2000 * 1000))
  })

  it('returns [] rather than throwing when listActions fails', async () => {
    const wallet = { listActions: jest.fn().mockRejectedValue(new Error('db')) }
    await expect(getProcessedTransactions(wallet as never, 'admin.com', ADDRESS)).resolves.toEqual([])
  })
})

describe('sweepAddress', () => {
  const prefix = derivationPrefixFor('2026-07-28')

  function walletWithNothingImported() {
    return {
      listActions: jest.fn().mockResolvedValue({ actions: [] }),
      internalizeAction: jest.fn().mockResolvedValue({ accepted: true })
    }
  }

  it('imports nothing and reports zero when the address is empty', async () => {
    mockFetchOnce(() => ({ json: { result: [] } }))
    const wallet = walletWithNothingImported()
    await expect(
      sweepAddress({
        wallet: wallet as never,
        adminOriginator: 'admin.com',
        woc,
        address: ADDRESS,
        derivationPrefix: prefix
      })
    ).resolves.toEqual({ importedSatoshis: 0, failureCount: 0, foundOnChain: false })
    expect(wallet.internalizeAction).not.toHaveBeenCalled()
  })

  it('internalizes with the legacy remittance and the generic description when the payer is unreadable', async () => {
    // One UTXO, and a BEEF response the SDK can parse: use a real Beef built in
    // the test so this exercises the production merge path. The input carries
    // no unlocking script, so there is no payer address to name or label.
    const { Beef, Transaction } = require('@bsv/sdk')
    const tx = Transaction.fromHex(UNSIGNED_INPUT_TX_HEX)
    const beef = new Beef()
    beef.mergeRawTx(tx.toBinary())
    const txid = tx.id('hex')

    mockFetchOnce(url =>
      url.includes('/unspent/all')
        ? { json: { result: [{ tx_hash: txid, tx_pos: 0, value: 1000, isSpentInMempoolTx: false }] } }
        : { text: Buffer.from(beef.toBinary()).toString('hex') }
    )

    const wallet = walletWithNothingImported()
    const result = await sweepAddress({
      wallet: wallet as never,
      adminOriginator: 'admin.com',
      woc,
      address: ADDRESS,
      derivationPrefix: prefix,
      nowSeconds: 1_700_000_000
    })

    expect(result.importedSatoshis).toBe(1000)
    expect(result.foundOnChain).toBe(true)
    const [args, originator] = wallet.internalizeAction.mock.calls[0]
    expect(originator).toBe('admin.com')
    expect(args.description).toBe('Payment to your address')
    expect(args.labels).toEqual(['legacy', 'inbound', 'bsvbrowser', ADDRESS, 'ts:1700000000'])
    expect(args.outputs[0]).toMatchObject({
      outputIndex: 0,
      protocol: 'wallet payment',
      paymentRemittance: { derivationPrefix: prefix, derivationSuffix: 'bGVnYWN5' }
    })
    // The sender key is a fixed sentinel — PrivateKey(1)'s public key — not a real peer.
    expect(args.outputs[0].paymentRemittance.senderIdentityKey).toBe(
      new (require('@bsv/sdk').PrivateKey)(1).toPublicKey().toString()
    )
  })

  it('names and labels the payer when the zeroth input is a P2PKH spend', async () => {
    const spend = await p2pkhSpendBeef(7, 1000)
    mockFetchOnce(url =>
      url.includes('/unspent/all')
        ? { json: { result: [{ tx_hash: spend.txid, tx_pos: 0, value: 1000, isSpentInMempoolTx: false }] } }
        : { text: spend.hex }
    )

    const wallet = walletWithNothingImported()
    const result = await sweepAddress({
      wallet: wallet as never,
      adminOriginator: 'admin.com',
      woc,
      address: ADDRESS,
      derivationPrefix: prefix,
      nowSeconds: 1_700_000_000
    })

    expect(result.importedSatoshis).toBe(1000)
    const [args] = wallet.internalizeAction.mock.calls[0]
    expect(args.description).toBe(abbreviateKey(spend.payerAddress))
    expect(args.description).toHaveLength(13)
    expect(args.description).toContain('…')
    // The bare receive-address label and the ts: label are what dedup and the
    // history view key on; the from-label rides alongside them, never replaces them.
    const fromLabel = addressLabel(FROM_ADDRESS_LABEL_PREFIX, spend.payerAddress)
    expect(args.labels).toEqual(['legacy', 'inbound', 'bsvbrowser', ADDRESS, 'ts:1700000000', fromLabel])
    // The wallet folds labels to lower case before storing them, and base58 is
    // case-sensitive, so the label must not carry the address's own spelling.
    expect(fromLabel).toBe(fromLabel.toLowerCase())
    expect(fromLabel).not.toContain(spend.payerAddress)
    expect(counterpartyOf({ labels: [fromLabel.toLowerCase()] })).toEqual({
      kind: 'address',
      value: spend.payerAddress
    })
    expect(args.outputs[0].paymentRemittance.senderIdentityKey).toBe(
      new (require('@bsv/sdk').PrivateKey)(1).toPublicKey().toString()
    )
  })

  it('counts a rejected internalize as a failure and imports nothing', async () => {
    const { Beef, Transaction } = require('@bsv/sdk')
    const tx = Transaction.fromHex(UNSIGNED_INPUT_TX_HEX)
    const beef = new Beef()
    beef.mergeRawTx(tx.toBinary())
    mockFetchOnce(url =>
      url.includes('/unspent/all')
        ? { json: { result: [{ tx_hash: tx.id('hex'), tx_pos: 0, value: 1000, isSpentInMempoolTx: false }] } }
        : { text: Buffer.from(beef.toBinary()).toString('hex') }
    )
    const wallet = {
      listActions: jest.fn().mockResolvedValue({ actions: [] }),
      internalizeAction: jest.fn().mockResolvedValue({ accepted: false })
    }
    await expect(
      sweepAddress({
        wallet: wallet as never,
        adminOriginator: 'admin.com',
        woc,
        address: ADDRESS,
        derivationPrefix: prefix
      })
    ).resolves.toEqual({ importedSatoshis: 0, failureCount: 1, foundOnChain: true })
  })

  it('imports a sibling UTXO when one BEEF fetch fails', async () => {
    const bad = paymentBeef(1000)
    const good = paymentBeef(2000)
    mockFetchOnce(url => {
      if (url.includes('/unspent/all')) {
        return {
          json: {
            result: [
              { tx_hash: bad.txid, tx_pos: 0, value: bad.satoshis, isSpentInMempoolTx: false },
              { tx_hash: good.txid, tx_pos: 0, value: good.satoshis, isSpentInMempoolTx: false }
            ]
          }
        }
      }
      if (url.includes(bad.txid)) return { ok: false, text: 'Transaction not found' }
      return { text: good.hex }
    })
    const wallet = walletWithNothingImported()
    await expect(
      sweepAddress({
        wallet: wallet as never,
        adminOriginator: 'admin.com',
        woc,
        address: ADDRESS,
        derivationPrefix: prefix
      })
    ).resolves.toEqual({ importedSatoshis: good.satoshis, failureCount: 1, foundOnChain: true })
    expect(wallet.internalizeAction).toHaveBeenCalledTimes(1)
  })

  it('XR-056: importedSatoshis reflects the parsed transaction output, not the untrusted indexer listing value', async () => {
    // The real, committed output pays 1 satoshi; the indexer's `/unspent/all`
    // listing claims a wildly inflated value for the same txid/vout. The
    // reported imported amount must come from the parsed BEEF, not the
    // listing — an indexer that lies about `value` must not be able to
    // inflate the receipt shown to the user.
    const real = paymentBeef(1)
    mockFetchOnce(url =>
      url.includes('/unspent/all')
        ? { json: { result: [{ tx_hash: real.txid, tx_pos: 0, value: 100_000_000, isSpentInMempoolTx: false }] } }
        : { text: real.hex }
    )
    const wallet = walletWithNothingImported()
    const result = await sweepAddress({
      wallet: wallet as never,
      adminOriginator: 'admin.com',
      woc,
      address: ADDRESS,
      derivationPrefix: prefix
    })
    expect(result.importedSatoshis).toBe(1)
  })

  // XR-054: dusting a published receive address with many small, distinct-
  // txid payments used to make sweepAddress fetch+verify every one of them
  // sequentially, every 30s sweeper.ts pass, forever — no per-pass budget
  // existed beyond getUtxosForAddress's own row cap (XR-059).
  it('XR-054: caps the number of distinct transactions fetched in a single sweep pass', async () => {
    const utxoCount = MAX_SWEEP_TXIDS_PER_PASS + 50
    const listing = Array.from({ length: utxoCount }, (_, i) => ({
      tx_hash: `dust${i}`,
      tx_pos: 0,
      value: 1,
      isSpentInMempoolTx: false
    }))
    let beefFetches = 0
    mockFetchOnce(url => {
      if (url.includes('/unspent/all')) return { json: { result: listing } }
      beefFetches++
      return { ok: false, text: 'Transaction not found' }
    })
    const wallet = walletWithNothingImported()
    const result = await sweepAddress({
      wallet: wallet as never,
      adminOriginator: 'admin.com',
      woc,
      address: ADDRESS,
      derivationPrefix: prefix
    })
    expect(beefFetches).toBe(MAX_SWEEP_TXIDS_PER_PASS)
    expect(result.failureCount).toBe(MAX_SWEEP_TXIDS_PER_PASS)
    expect(result.foundOnChain).toBe(true)
  })

  it('skips outputs already internalized, so a second sweep is a no-op', async () => {
    mockFetchOnce(() => ({
      json: { result: [{ tx_hash: 'aa', tx_pos: 0, value: 1000, isSpentInMempoolTx: false }] }
    }))
    const wallet = {
      listActions: jest.fn().mockResolvedValue({ actions: [{ txid: 'aa', outputs: [{ outputIndex: 0 }] }] }),
      internalizeAction: jest.fn()
    }
    await expect(
      sweepAddress({
        wallet: wallet as never,
        adminOriginator: 'admin.com',
        woc,
        address: ADDRESS,
        derivationPrefix: prefix
      })
    ).resolves.toEqual({ importedSatoshis: 0, failureCount: 0, foundOnChain: false })
    expect(wallet.internalizeAction).not.toHaveBeenCalled()
  })
})

describe('sendToAddress', () => {
  it('locks a P2PKH output for the recipient, names the recipient and labels the action legacy/outbound/to:', async () => {
    const wallet = { createAction: jest.fn().mockResolvedValue({}) }
    await sendToAddress({ wallet: wallet as never, adminOriginator: 'admin.com', address: ADDRESS, satoshis: 1234 })
    const [args, originator] = wallet.createAction.mock.calls[0]
    expect(originator).toBe('admin.com')
    expect(args.description).toBe(abbreviateKey(ADDRESS))
    expect(args.description).toBe('1BvBMSEY…NVN2')
    const toLabel = addressLabel(TO_ADDRESS_LABEL_PREFIX, ADDRESS)
    expect(args.labels).toEqual(['legacy', 'outbound', toLabel])
    // Same reason as the sweep's from: label: it must read back after the
    // wallet has folded it to lower case.
    expect(toLabel).toBe(toLabel.toLowerCase())
    expect(counterpartyOf({ labels: [toLabel.toLowerCase()] })).toEqual({ kind: 'address', value: ADDRESS })
    expect(args.outputs).toEqual([
      {
        lockingScript: new (require('@bsv/sdk').P2PKH)().lock(ADDRESS).toHex(),
        satoshis: 1234,
        outputDescription: 'BSV for recipient address'
      }
    ])
  })

  it('uses the sender’s own note as the description when one is given', async () => {
    const wallet = { createAction: jest.fn().mockResolvedValue({}) }
    await sendToAddress({
      wallet: wallet as never,
      adminOriginator: 'admin.com',
      address: ADDRESS,
      satoshis: 1234,
      note: 'rent split'
    })
    const [args] = wallet.createAction.mock.calls[0]
    expect(args.description).toBe('rent split')
  })

  it('pads a short note to the 5-byte minimum a description must have', async () => {
    const wallet = { createAction: jest.fn().mockResolvedValue({}) }
    await sendToAddress({
      wallet: wallet as never,
      adminOriginator: 'admin.com',
      address: ADDRESS,
      satoshis: 1234,
      note: 'hi'
    })
    const [args] = wallet.createAction.mock.calls[0]
    expect(args.description).toBe('hi   ')
  })

  it('falls back to the abbreviated address when no note is given', async () => {
    const wallet = { createAction: jest.fn().mockResolvedValue({}) }
    await sendToAddress({ wallet: wallet as never, adminOriginator: 'admin.com', address: ADDRESS, satoshis: 1234 })
    const [args] = wallet.createAction.mock.calls[0]
    expect(args.description).toBe(abbreviateKey(ADDRESS))
  })

  it('reports the requested amount as paid for an ordinary send', async () => {
    const wallet = { createAction: jest.fn().mockResolvedValue({}) }
    await expect(
      sendToAddress({ wallet: wallet as never, adminOriginator: 'admin.com', address: ADDRESS, satoshis: 1234 })
    ).resolves.toEqual({ paidSatoshis: 1234 })
  })

  it('pins output order on a send-max and reads the real figure off output 0', async () => {
    const { Transaction, P2PKH } = require('@bsv/sdk')
    const tx = new Transaction()
    tx.addOutput({ lockingScript: new P2PKH().lock(ADDRESS), satoshis: 4990 })
    const wallet = { createAction: jest.fn().mockResolvedValue({ tx: tx.toAtomicBEEF() }) }
    await expect(
      sendToAddress({
        wallet: wallet as never,
        adminOriginator: 'admin.com',
        address: ADDRESS,
        satoshis: 2099999999999999
      })
    ).resolves.toEqual({ paidSatoshis: 4990 })
    const [args] = wallet.createAction.mock.calls[0]
    expect(args.options).toEqual({ randomizeOutputs: false })
    expect(args.outputs[0].satoshis).toBe(2099999999999999)
  })

  it('refuses a non-positive amount before touching the wallet', async () => {
    const wallet = { createAction: jest.fn() }
    await expect(
      sendToAddress({ wallet: wallet as never, adminOriginator: 'admin.com', address: ADDRESS, satoshis: 0 })
    ).rejects.toThrow(/amount/i)
    expect(wallet.createAction).not.toHaveBeenCalled()
  })

  it('refuses an invalid address before touching the wallet', async () => {
    const wallet = { createAction: jest.fn() }
    await expect(
      sendToAddress({ wallet: wallet as never, adminOriginator: 'admin.com', address: 'nope', satoshis: 10 })
    ).rejects.toThrow(/address/i)
    expect(wallet.createAction).not.toHaveBeenCalled()
  })

  // XR-057 (SEC2-065): the address rail only ever builds a P2PKH lock (see
  // the D4 comment above — P2SH is deliberately unsupported), so a
  // structurally valid P2SH address must never reach wallet.createAction.
  // This used to hold only because @bsv/sdk's own P2PKH.lock() throws for a
  // non-P2PKH version byte; the guard below makes it a repo-owned guarantee
  // that does not depend on that upstream internal staying that way.
  it('XR-057: rejects a well-formed P2SH address before touching the wallet, independent of the SDK', async () => {
    const P2SH_ADDRESS = '3P14159f73E4gFr7JterCCQh9QjiTjiZrG'
    const wallet = { createAction: jest.fn() }
    await expect(
      sendToAddress({ wallet: wallet as never, adminOriginator: 'admin.com', address: P2SH_ADDRESS, satoshis: 10 })
    ).rejects.toThrow(/address/i)
    expect(wallet.createAction).not.toHaveBeenCalled()
  })
})

describe('XR-055: recoveryDatesToScan', () => {
  const NOW = new Date('2026-09-25T12:00:00.000Z')

  it('falls back to the fixed MAX_RECOVERY_DAYS lookback when there is no recorded history', () => {
    const dates = recoveryDatesToScan([], NOW)
    expect(dates).toHaveLength(MAX_RECOVERY_DAYS)
    expect(dates[0]).toBe(getCurrentDate(0, NOW))
    expect(dates[MAX_RECOVERY_DAYS - 1]).toBe(getCurrentDate(MAX_RECOVERY_DAYS - 1, NOW))
  })

  it('reaches a date issued 45 days ago when it is in the recorded history — the fixed 30-day loop never would', () => {
    // The ledger's own regression scenario: an address issued at day 0, funded 45 days
    // later. A payer this patient has no shipped recovery path under the fixed
    // day < MAX_RECOVERY_DAYS(=30) loop; the persisted issued-date history fixes that
    // regardless of how old the date is.
    const issuedDayZero = getCurrentDate(45, NOW)
    expect(recoveryDatesToScan([issuedDayZero], NOW)).toEqual([issuedDayZero])
    // Confirms the premise: that date really is outside the old fixed window.
    const oldFixedWindow = Array.from({ length: MAX_RECOVERY_DAYS }, (_, day) => getCurrentDate(day, NOW))
    expect(oldFixedWindow).not.toContain(issuedDayZero)
  })

  it('deduplicates recorded dates', () => {
    expect(recoveryDatesToScan(['2026-08-01', '2026-08-01'], NOW)).toEqual(['2026-08-01'])
  })

  it('scans every recorded date regardless of order or count', () => {
    const recorded = ['2026-01-01', '2025-01-01', '2026-09-01']
    expect(recoveryDatesToScan(recorded, NOW).sort()).toEqual([...recorded].sort())
  })
})

describe('XR-055: MAX_MANUAL_RECOVERY_DAYS', () => {
  it('is comfortably larger than the automatic-scan bound, for the manual stepper last-resort case', () => {
    expect(MAX_MANUAL_RECOVERY_DAYS).toBeGreaterThan(MAX_RECOVERY_DAYS)
  })
})

// The address sweep now polls every 5 s. wocConfigFor deliberately carries no
// key (the host's app-wide key is shared with broadcast, and a fleet polling at
// 5 s would drain it), so these tests build the config with an explicit key to
// prove the header path a caller can still opt into.
describe('WhatsOnChain API key', () => {
  afterEach(() => {
    resetToolboxConfig()
  })

  describe('wocConfigFor', () => {
    it('never fills in the host key, even when the toolbox is configured with one', () => {
      configureToolbox({
        backupUrl: null,
        services: {
          main: { whatsOnChainApiKey: 'main-key' },
          test: { whatsOnChainApiKey: 'test-key' },
          teratest: { whatsOnChainApiKey: 'teratest-key' }
        }
      })
      for (const chain of ['main', 'test', 'teratest'] as const) {
        const config = wocConfigFor(chain)!
        expect(config.apiKey).toBeUndefined()
        expect('apiKey' in config).toBe(false)
        expect(JSON.stringify(config)).not.toContain('-key')
      }
    })

    it('answers undefined for a network with no WhatsOnChain', () => {
      expect(wocConfigFor('scaletest')).toBeUndefined()
    })

    it('does not throw before the toolbox is configured', () => {
      expect(() => wocConfigFor('main')!).not.toThrow()
      expect(wocConfigFor('main')!.apiKey).toBeUndefined()
    })
  })

  describe('getUtxosForAddress', () => {
    it('sends the key as woc-api-key when the config carries one', async () => {
      mockFetchOnce(() => ({ json: { result: [] } }))
      await getUtxosForAddress({ ...woc, apiKey: 'secret' }, ADDRESS)
      expect(global.fetch).toHaveBeenCalledWith(
        `https://api.whatsonchain.com/v1/bsv/main/address/${ADDRESS}/unspent/all`,
        { headers: { 'woc-api-key': 'secret' } }
      )
    })

    it('sends no key header when the config has none', async () => {
      mockFetchOnce(() => ({ json: { result: [] } }))
      await getUtxosForAddress({ ...woc, apiKey: undefined }, ADDRESS)
      const init = (global.fetch as jest.Mock).mock.calls[0][1]
      expect(init?.headers?.['woc-api-key']).toBeUndefined()
    })

    it('throws WocRateLimited on HTTP 429, without trying to read a listing out of the body', async () => {
      const json = jest.fn()
      global.fetch = jest.fn(async () => ({ ok: false, status: 429, json })) as unknown as typeof fetch
      await expect(getUtxosForAddress(woc, ADDRESS)).rejects.toBeInstanceOf(WocRateLimited)
      expect(json).not.toHaveBeenCalled()
    })

    it('keeps a WocRateLimited distinguishable from any other failure', async () => {
      global.fetch = jest.fn(async () => ({ ok: false, status: 429 })) as unknown as typeof fetch
      const err = await getUtxosForAddress(woc, ADDRESS).catch(e => e)
      expect(err).toBeInstanceOf(Error)
      expect(err.name).toBe('WocRateLimited')
    })

    it('does not mistake an ordinary server error for a rate limit', async () => {
      global.fetch = jest.fn(async () => ({
        ok: false,
        status: 500,
        json: async () => {
          throw new Error('not json')
        }
      })) as unknown as typeof fetch
      const err = await getUtxosForAddress(woc, ADDRESS).catch(e => e)
      expect(err).not.toBeInstanceOf(WocRateLimited)
    })
  })

  describe('sweepAddress BEEF fetch', () => {
    const prefix = derivationPrefixFor('2026-07-28')
    const wallet = () => ({
      listActions: jest.fn().mockResolvedValue({ actions: [] }),
      internalizeAction: jest.fn().mockResolvedValue({ accepted: true })
    })

    it('sends the key on the BEEF request too', async () => {
      const payment = paymentBeef(1000)
      const seen: [string, unknown][] = []
      global.fetch = jest.fn(async (url: string, init?: unknown) => {
        seen.push([String(url), init])
        return url.includes('/unspent/all')
          ? ({
              ok: true,
              json: async () => ({
                result: [{ tx_hash: payment.txid, tx_pos: 0, value: 1000, isSpentInMempoolTx: false }]
              })
            } as unknown as Response)
          : ({ ok: true, text: async () => payment.hex } as unknown as Response)
      }) as unknown as typeof fetch

      await sweepAddress({
        wallet: wallet() as never,
        adminOriginator: 'admin.com',
        woc: { ...woc, apiKey: 'secret' },
        address: ADDRESS,
        derivationPrefix: prefix
      })

      const beefCall = seen.find(([url]) => url.endsWith(`/tx/${payment.txid}/beef`))
      expect(beefCall?.[1]).toEqual({ headers: { 'woc-api-key': 'secret' } })
    })

    it('sends no key header on the BEEF request when the config has none', async () => {
      const payment = paymentBeef(1000)
      const seen: [string, any][] = []
      global.fetch = jest.fn(async (url: string, init?: unknown) => {
        seen.push([String(url), init])
        return url.includes('/unspent/all')
          ? ({
              ok: true,
              json: async () => ({
                result: [{ tx_hash: payment.txid, tx_pos: 0, value: 1000, isSpentInMempoolTx: false }]
              })
            } as unknown as Response)
          : ({ ok: true, text: async () => payment.hex } as unknown as Response)
      }) as unknown as typeof fetch

      await sweepAddress({
        wallet: wallet() as never,
        adminOriginator: 'admin.com',
        woc,
        address: ADDRESS,
        derivationPrefix: prefix
      })

      const beefCall = seen.find(([url]) => url.endsWith(`/tx/${payment.txid}/beef`))
      expect(beefCall?.[1]?.headers?.['woc-api-key']).toBeUndefined()
    })

    it('lets a 429 on a BEEF fetch escape instead of counting it as one failed payment', async () => {
      const payment = paymentBeef(1000)
      global.fetch = jest.fn(async (url: string) =>
        url.includes('/unspent/all')
          ? ({
              ok: true,
              status: 200,
              json: async () => ({
                result: [{ tx_hash: payment.txid, tx_pos: 0, value: 1000, isSpentInMempoolTx: false }]
              })
            } as unknown as Response)
          : ({ ok: false, status: 429, text: async () => 'Too Many Requests' } as unknown as Response)
      ) as unknown as typeof fetch

      await expect(
        sweepAddress({
          wallet: wallet() as never,
          adminOriginator: 'admin.com',
          woc,
          address: ADDRESS,
          derivationPrefix: prefix
        })
      ).rejects.toBeInstanceOf(WocRateLimited)
    })
  })
})
