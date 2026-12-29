/** The V addresses (BRC-267 section 9, BRC-269 section 8) and the compact messages (BRC-282). */
import { Beef, Hash, P2PKH, PrivateKey, ProtoWallet, Transaction, UnlockingScript, Utils } from '@bsv/sdk'
import {
  decodeVaultAddress,
  encodeVaultAddress,
  vaultAddressLock,
  type VaultAddress
} from '../../core/services/vaultPay/address'
import {
  decodeVaultPayMessage,
  encodeVaultRequest,
  encodeVaultTransaction,
  parseVaultRequestPayload,
  VAULT_PAYMENT_SIGNATURE,
  vaultPayBytesFromText,
  vaultPayText,
  vaultRequestOutputs,
  vaultRequestPayload,
  verifyVaultRequestSignature,
  type VaultRequest,
  type VaultRequestTerms
} from '../../core/services/vaultPay/message'

const sha = (b: number[]) => Utils.toHex(Hash.sha256(b) as number[])
const R1C_1: VaultAddress = { type: 'r1c', salt: '11'.repeat(32), commitments: ['22'.repeat(20)] }
const R1C_2: VaultAddress = { type: 'r1c', salt: '11'.repeat(32), commitments: ['22'.repeat(20), '33'.repeat(20)] }
const PQC: VaultAddress = {
  type: 'pqc',
  ecdsaHash: 'c9c1c35bfcc335fba396fddd419ba330035c7584',
  wotsHash: 'a6e25994ad3f4cf6f4f9ac3dbc2d757f8f7174ab5a8db99d319bfafde9418efd'
}
const V_R1C = 'V2R6GyYjL2FWGUMZsrj45MbnYbv8V5UWPqRfLZ2bhXWfdMJhV8JMoS6kgLo99ur3zGa9QBbe1Cm5irsmN'
const V_PQC = 'V1SyGcd2zAfuLzjmux7k9eJkRqgZYF5VhkGpXXXdoXKvW1WrGjR1VkACz8UpFFNri4EHcoDF6AgnWpQv'
const MARKER = `76a914${'44'.repeat(20)}88ac`
const RECORD = `006a04${'72316337'}03abcdef`
const NONCE = '00112233445566778899aabbccddeeff'

const key = new PrivateKey(7)
const signer = new ProtoWallet(key)

function terms(outputs: VaultRequestTerms['outputs']): VaultRequestTerms {
  return { network: 'main', identityKey: key.toPublicKey().toString(), expiry: 1893456000, nonce: NONCE, outputs }
}
const FULL = terms([
  { satoshis: 100_000, address: R1C_2 },
  { satoshis: 1, script: MARKER },
  { satoshis: 0, script: RECORD },
  { satoshis: 250_000, address: PQC }
])

async function sign(t: VaultRequestTerms): Promise<VaultRequest> {
  const { signature } = await signer.createSignature({
    data: Utils.toArray(vaultRequestPayload(t), 'utf8') as number[],
    ...VAULT_PAYMENT_SIGNATURE
  })
  return { ...t, signature }
}

describe('V addresses', () => {
  it('match the vectors of BRC-267 and BRC-269', () => {
    expect(encodeVaultAddress(R1C_1)).toBe(V_R1C)
    expect(encodeVaultAddress(PQC)).toBe(V_PQC)
    expect(decodeVaultAddress(V_R1C)).toEqual(R1C_1)
    expect(decodeVaultAddress(V_PQC)).toEqual(PQC)
    expect(sha(vaultAddressLock(PQC).toBinary())).toBe(
      '33e1ffa805d500cd7df84f6f0ef84edc7c846d97aa6d6c6a91407a6ca44e113d'
    )
  })

  it('start with V for every key count and have the lengths of BRC-267', () => {
    const lengths = [81, 109, 136, 163, 190]
    for (let n = 1; n <= 5; n++) {
      for (const edge of ['00', 'ff']) {
        const commitments = Array.from(
          { length: n },
          (_, i) => edge.repeat(19) + (10 + i).toString(16).padStart(2, '0')
        )
        const a: VaultAddress = { type: 'r1c', salt: edge.repeat(32), commitments }
        const text = encodeVaultAddress(a)
        expect(text[0]).toBe('V')
        expect(text).toHaveLength(lengths[n - 1])
        expect(decodeVaultAddress(text)).toEqual(a)
      }
    }
  })

  it('refuse a wrong character, a wrong prefix and a duplicate commitment', () => {
    expect(() => decodeVaultAddress(V_R1C.slice(0, -1) + 'P')).toThrow('V address')
    const body = Utils.toArray(`01${'01'}${'11'.repeat(32)}${'22'.repeat(20)}`, 'hex') as number[]
    expect(() => decodeVaultAddress(Utils.toBase58Check(body, [0x2c, 0x4e]))).toThrow('V address')
    expect(() =>
      encodeVaultAddress({ type: 'r1c', salt: '11'.repeat(32), commitments: ['22'.repeat(20), '22'.repeat(20)] })
    ).toThrow('duplicate')
  })

  it('build the R1 Comb lock that @bsv/templates builds', () => {
    // SHA-256 of buildLock in @bsv/templates 2.4.0 (dist/src/R1Comb.js, not exported by its index).
    expect(sha(vaultAddressLock(R1C_1).toBinary())).toBe(
      'd464ab548ba358eb4e068ee6645279cf6e79f0edb8c283dd3cfd515878f049de'
    )
    expect(sha(vaultAddressLock(R1C_2).toBinary())).toBe(
      '8a30ec4fcd753c9094899529ae092dbe2cef91931fcb8ddcdb4986930a3f3606'
    )
  })
})

describe('the request', () => {
  it('round-trips as text and as bytes, and its signature verifies', async () => {
    const payload = vaultRequestPayload(FULL)
    expect(payload.split('\n').slice(0, 7)).toEqual([
      'vault-payment',
      'v2',
      'main',
      FULL.identityKey,
      '1893456000',
      NONCE,
      '4'
    ])
    expect(parseVaultRequestPayload(payload)).toEqual(FULL)
    const request = { ...(await sign(FULL)), session: 'bsvpay1:abc' }
    const bytes = encodeVaultRequest(request)
    expect(decodeVaultPayMessage(vaultPayBytesFromText(vaultPayText(bytes)))).toEqual({ kind: 'request', request })
    expect(await verifyVaultRequestSignature(request)).toBe(true)
    expect(vaultRequestOutputs(request).map(o => o.satoshis)).toEqual([100_000, 1, 0, 250_000])
  })

  it('does not verify after a change of an amount, a companion or the network', async () => {
    const request = await sign(FULL)
    const changed = (outputs: VaultRequestTerms['outputs']) => verifyVaultRequestSignature({ ...request, outputs })
    expect(await changed([{ satoshis: 100_001, address: R1C_2 }, ...FULL.outputs.slice(1)])).toBe(false)
    expect(
      await changed([FULL.outputs[0], { satoshis: 1, script: MARKER.replace('44', '45') }, ...FULL.outputs.slice(2)])
    ).toBe(false)
    expect(await verifyVaultRequestSignature({ ...request, network: 'test' })).toBe(false)
  })

  it.each([
    ['a companion first', [{ satoshis: 1, script: MARKER }]],
    ['a payment as a companion', [{ satoshis: 5_000, script: MARKER }]],
    ['an address twice', [{ satoshis: 1_000, address: R1C_2 }]],
    ['the same lock under another salt', [{ satoshis: 1_000, address: { ...R1C_2, salt: '77'.repeat(32) } }]],
    ['another script', [{ satoshis: 1, script: '51' }]]
  ])('refuses %s', (name, extra) => {
    const outputs = (name === 'a companion first' ? extra : [FULL.outputs[0], ...extra]) as VaultRequestTerms['outputs']
    expect(() => vaultRequestPayload(terms(outputs))).toThrow()
  })

  it('refuses each shortened message', async () => {
    const bytes = encodeVaultRequest(await sign(FULL))
    for (let n = 0; n < bytes.length; n++) expect(() => decodeVaultPayMessage(bytes.slice(0, n))).toThrow()
  })
})

describe('the transaction', () => {
  function beefWith(scripts: VaultAddress[]): number[] {
    const fund = new Transaction()
    fund.addOutput({ satoshis: 900_000, lockingScript: vaultAddressLock(R1C_1) })
    const tx = new Transaction(1)
    tx.addInput({
      sourceTransaction: fund,
      sourceOutputIndex: 0,
      sequence: 0xffffffff,
      unlockingScript: UnlockingScript.fromHex('4c' + 'fd' + 'fd8fb0'.repeat(84) + 'fd')
    })
    for (const a of scripts) tx.addOutput({ satoshis: 1_000, lockingScript: vaultAddressLock(a) })
    tx.addOutput({ satoshis: 5, lockingScript: new P2PKH().lock(Utils.toArray('44'.repeat(20), 'hex')) })
    return tx.toAtomicBEEF()
  }

  it('gives back the exact bytes, and is small', () => {
    const beef = beefWith([R1C_2, PQC])
    expect(beef.length).toBeGreaterThan(125_000)
    const message = encodeVaultTransaction(NONCE, beef)
    expect(message.length).toBeLessThan(1_200)
    const read = decodeVaultPayMessage(message)
    expect(read).toEqual({ kind: 'transaction', nonce: NONCE, beef })
    expect(Beef.fromBinary(beef).txs.length).toBeGreaterThan(0)
  })

  it('leaves a script alone that differs in one byte', () => {
    const beef = beefWith([PQC])
    const at = beef.length - 20_000 // inside the constant part of the last lock
    beef[at] ^= 1
    const message = encodeVaultTransaction(NONCE, beef)
    expect(message.length).toBeGreaterThan(39_000)
    expect(decodeVaultPayMessage(message)).toEqual({ kind: 'transaction', nonce: NONCE, beef })
  })

  it('refuses a changed parameter, a wrong length, a huge length and a shortened message', () => {
    const message = encodeVaultTransaction(NONCE, beefWith([R1C_2]))
    const flip = (i: number) => message.map((b, k) => (k === i ? b ^ 1 : b))
    expect(() => decodeVaultPayMessage(flip(message.length - 60))).toThrow()
    expect(() => decodeVaultPayMessage(flip(24))).toThrow()
    expect(() => decodeVaultPayMessage(message.slice(0, -1))).toThrow()
    const head = message.slice(0, 22)
    expect(() => decodeVaultPayMessage([...head, 0xfe, 0xff, 0xff, 0xff, 0x7f, ...message.slice(27)])).toThrow(
      'too large'
    )
  })
})

/** BRC-282, "Test vectors". A change of these bytes breaks every other wallet. */
describe('the test vectors of BRC-282', () => {
  const wallet = new ProtoWallet(PrivateKey.fromHex('11'.repeat(32)))
  const vector: VaultRequestTerms = {
    network: 'main',
    identityKey: '034f355bdcb7cc0af728ef3cceb9615d90684bb5b2ca5f859ab0f0b704075871aa',
    expiry: 1893456000,
    nonce: NONCE,
    outputs: [
      { satoshis: 100_000, address: R1C_1 },
      { satoshis: 1, script: `76a914${'33'.repeat(20)}88ac` },
      { satoshis: 0, script: '006a04deadbeef' },
      { satoshis: 200_000, address: PQC },
      { satoshis: 1, script: MARKER }
    ]
  }

  it('request', async () => {
    const { signature } = await wallet.createSignature({
      data: Utils.toArray(vaultRequestPayload(vector), 'utf8') as number[],
      ...VAULT_PAYMENT_SIGNATURE
    })
    expect(Utils.toHex(signature)).toBe(
      '3045022100c38d62104338fd37ea7e90f0a545770f3a6755c48d6a29fc8e6efb069c8cb75d022008c334d6c2aefb718c7e26996320cd4c997845590dbfb41333e226bc635dcd52'
    )
    expect(Utils.toHex(encodeVaultRequest({ ...vector, signature }))).toBe(
      'ff563256010100034f355bdcb7cc0af728ef3cceb9615d90684bb5b2ca5f859ab0f0b704075871aafe80d8db7000112233445566778899aabbccddeeff05fea0860100013802ba01011111111111111111111111111111111111111111111111111111111111111111222222222222222222222222222222222222222201021976a914333333333333333333333333333333333333333388ac000207006a04deadbeeffe400d030001370c0702c9c1c35bfcc335fba396fddd419ba330035c7584a6e25994ad3f4cf6f4f9ac3dbc2d757f8f7174ab5a8db99d319bfafde9418efd01021976a914444444444444444444444444444444444444444488ac473045022100c38d62104338fd37ea7e90f0a545770f3a6755c48d6a29fc8e6efb069c8cb75d022008c334d6c2aefb718c7e26996320cd4c997845590dbfb41333e226bc635dcd52'
    )
  })

  it('transaction', () => {
    const compact =
      'ff563256010200112233445566778899aabbccddeefffe1b4c0100e81812878b039c4e979029f5895c3ceddd11e0d2dc0fb654df4f623bc47c898a0066010101018fd576bc1f70c47ec8fe0d5628abca3b230ae6d32d4ecdeebf59f15735cc76a20200beef00010001000000015555555555555555555555555555555555555555555555555555555555555555000000000151ffffffff05a086010000000000fd8fb001012222222222222222222222222222222222222222003d01000000000000001976a914333333333333333333333333333333333333333388ac000000000000000007006a04deadbeef400d030000000000fdc39a02c9c1c35bfcc335fba396fddd419ba330035c7584a6e25994ad3f4cf6f4f9ac3dbc2d757f8f7174ab5a8db99d319bfafde9418efd002601000000000000001976a914444444444444444444444444444444444444444488ac00000000'
    const message = decodeVaultPayMessage(Utils.toArray(compact, 'hex') as number[])
    if (message.kind !== 'transaction') throw new Error('not a transaction')
    expect(sha(message.beef)).toBe('e81812878b039c4e979029f5895c3ceddd11e0d2dc0fb654df4f623bc47c898a')
    const tx = Transaction.fromAtomicBEEF(message.beef)
    expect(tx.id('hex')).toBe('a276cc3557f159bfeecd4e2dd3e60a233bcaab28560dfec87ec4701fbc76d58f')
    expect(tx.outputs.map(o => [o.satoshis, o.lockingScript.toHex()])).toEqual(
      vaultRequestOutputs(vector).map(o => [o.satoshis, o.lockingScript])
    )
    expect(Utils.toHex(encodeVaultTransaction(NONCE, message.beef))).toBe(compact)
  })
})
