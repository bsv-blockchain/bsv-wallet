/** The carriers of a vault payment: the nearby frame, a live link and the QR code. */
import { LockingScript, Transaction } from '@bsv/sdk'
import { decodeFrame, encodeFrame, FRAME_VERSION, sealFrame, unsealFrame } from '../../core/localpay/codec'
import { decodeSession } from '../../core/localpay/session'
import { verifyFramePayment } from '../../core/localpay/verify'
import { receiveDirectPayment } from '../../core/directpay/receive'
import { loadWebRTPay, type WebRTPayModule } from '../../core/directpay/webrtpay'
import {
  deliverVaultPaymentDirect,
  deliverVaultPaymentNearby,
  hostVaultPayListener,
  vaultPayCode,
  VaultPayCodeReader
} from '../../core/services/vaultPay/carriers'
import { encodeVaultTransaction, vaultPayText } from '../../core/services/vaultPay/message'
import { VAULT_DIRECT_PREFIX } from '../../core/services/vaultPay/plan'

type Frame = Parameters<typeof encodeFrame>[0]
const mockRadio: { deliver?: (f: Frame) => Promise<{ ok: boolean; error?: string }>; sent: Frame[]; fail?: string } = {
  sent: []
}
jest.mock('../../core/localpay/transport/awdl', () => ({
  awdlTransport: {
    kind: 'awdl',
    receive: (_s: unknown, signal: AbortSignal) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('cancelled')))
        mockRadio.deliver = frame =>
          new Promise(answer =>
            resolve({ frame, confirm: async (ok: boolean, error?: string) => answer({ ok, error }) })
          )
      }),
    send: async (_s: unknown, frame: Frame) => {
      mockRadio.sent.push(frame)
      if (mockRadio.fail) throw new Error(mockRadio.fail)
      return { ok: true }
    }
  }
}))
jest.mock('../../core/localpay/transport/select', () => ({
  ...jest.requireActual('../../core/localpay/transport/select'),
  localSupportsAwdl: () => true,
  localSupportsBle: () => false,
  localSupportsNearby: () => false,
  selectTransport: () => 'awdl',
  fallbackRadio: () => null
}))
jest.mock('../../core/localpay/deviceCaps', () => ({
  ...jest.requireActual('../../core/localpay/deviceCaps'),
  probeDeviceCaps: async () => ({ bluetooth: 'unsupported' }),
  prepareBle: async () => 'unsupported'
}))

const KEY = `02${'ab'.repeat(32)}`
const NONCE = '00112233445566778899aabbccddeeff'

function beefOf(satoshis = 5_000): number[] {
  const parent = new Transaction()
  parent.addOutput({ lockingScript: LockingScript.fromHex('51'), satoshis })
  return parent.toAtomicBEEF(true)
}
const BEEF = beefOf()
const MESSAGE = encodeVaultTransaction(NONCE, BEEF)
const settle = () => new Promise(r => setTimeout(r, 20))

beforeEach(() => {
  mockRadio.sent = []
  mockRadio.fail = undefined
  mockRadio.deliver = undefined
})

const frame = (over: Partial<Frame> = {}): Frame => ({
  version: FRAME_VERSION,
  kind: 'vault',
  senderIdentityKey: KEY,
  outputIndex: 0,
  derivationPrefix: VAULT_DIRECT_PREFIX,
  derivationSuffix: 'ABEiM0RVZneImaq7zN3u/w==',
  transaction: Uint8Array.from(MESSAGE),
  ...over
})

describe('nearby', () => {
  it('a vault frame has its own kind byte and survives the seal', () => {
    expect(encodeFrame(frame())[1]).toBe(3)
    expect(decodeFrame(encodeFrame(frame()))).toEqual(frame())
    const psk = new Uint8Array(32).fill(7)
    expect(unsealFrame(sealFrame(frame(), psk), psk)).toEqual(frame())
  })

  it('the ordinary nearby flow refuses a vault frame', async () => {
    const deps = { wallet: {} as never, chainTracker: {} as never }
    await expect(verifyFramePayment(deps, frame({ transaction: Uint8Array.from(BEEF) }), 'admin')).rejects.toThrow(
      /vault payment/
    )
  })

  it('the recipient confirms a payment, refuses other data and goes on listening', async () => {
    const host = (await hostVaultPayListener({ identityKey: KEY, nonce: NONCE, network: 'main' }))!
    expect(decodeSession(host.session)).toMatchObject({ identityKey: KEY, derivationPrefix: VAULT_DIRECT_PREFIX })
    const stop = new AbortController()
    const taken: number[][] = []
    const done = host.listen(stop.signal, async beef => {
      taken.push(beef)
      return { state: 'received', txid: '', satoshis: 1, nonce: NONCE, repeat: false }
    })
    await settle()
    await expect(mockRadio.deliver!(frame({ kind: 'bsv' }))).resolves.toEqual({ ok: false, error: 'decode_failed' })
    await settle()
    await expect(mockRadio.deliver!(frame())).resolves.toEqual({ ok: true, error: undefined })
    expect(Transaction.fromAtomicBEEF(taken[0]).id('hex')).toBe(Transaction.fromAtomicBEEF(BEEF).id('hex'))
    stop.abort()
    await done
  })

  it('the sender hands over the compact message, and a radio that fails is false, not an error', async () => {
    const { session } = (await hostVaultPayListener({ identityKey: KEY, nonce: NONCE, network: 'main' }))!
    const signal = new AbortController().signal
    await expect(deliverVaultPaymentNearby(session, { message: MESSAGE }, NONCE, KEY, signal)).resolves.toBe(true)
    expect(mockRadio.sent[0]).toEqual(frame())
    mockRadio.fail = 'no route to peer'
    await expect(deliverVaultPaymentNearby(session, { message: MESSAGE }, NONCE, KEY, signal)).resolves.toBe(false)
    await expect(deliverVaultPaymentNearby('nonsense', { message: MESSAGE }, NONCE, KEY, signal)).resolves.toBe(false)
  })
})

describe('a live link', () => {
  const webrtpay = loadWebRTPay() as WebRTPayModule
  const sent = { beef: BEEF, firstOutput: 5_000 }

  it('sends a token that the package accepts, and pays only the recipient of the request', async () => {
    const sendPayment = jest.fn(async (_p: unknown, token: never) => {
      webrtpay.validatePaymentToken(token)
      return { status: 'accepted' as const }
    })
    const close = jest.fn()
    const client = { connect: async () => ({ peerIdentityKey: KEY, isOpen: true, close }), sendPayment }
    const signal = new AbortController().signal
    await expect(deliverVaultPaymentDirect(client as never, KEY, sent, NONCE, signal)).resolves.toBe(true)
    await expect(deliverVaultPaymentDirect(client as never, `03${KEY.slice(2)}`, sent, NONCE, signal)).resolves.toBe(
      false
    )
    expect(sendPayment).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(2)
  })

  it('goes to the vault and never to the ordinary wallet', async () => {
    const internalizeAction = jest.fn()
    const takeVault = jest.fn(async () => ({
      state: 'received' as const,
      txid: 'x',
      satoshis: 1,
      nonce: NONCE,
      repeat: false
    }))
    const receive = (take?: typeof takeVault) =>
      receiveDirectPayment({
        webrtpay,
        wallet: { internalizeAction } as never,
        originator: 'admin',
        store: {} as never,
        payment: {
          messageId: 'm',
          sender: KEY,
          token: {
            customInstructions: { derivationPrefix: VAULT_DIRECT_PREFIX, derivationSuffix: 'AA==' },
            transaction: BEEF,
            amount: 5_000,
            outputIndex: 0
          }
        },
        classify: () => 'retry' as never,
        takeVault: take
      })
    await expect(receive(takeVault)).resolves.toEqual({ status: 'accepted', repeat: false, added: true })
    takeVault.mockRejectedValueOnce(new Error('no request'))
    await expect(receive(takeVault)).rejects.toMatchObject({ code: 'rejected' })
    await expect(receive()).rejects.toMatchObject({ code: 'rejected' })
    expect(internalizeAction).not.toHaveBeenCalled()
  })
})

describe('the QR code', () => {
  it('is still for a short message', () => {
    const code = vaultPayCode(MESSAGE, vaultPayText(MESSAGE))
    expect(code.count).toBe(1)
    expect(code.at(0)).toBe(vaultPayText(MESSAGE))
  })

  it('moves for a long message, and a reader that misses every third picture gets it all', () => {
    const message = Array.from({ length: 12_000 }, (_, i) => (i * 31 + (i >> 8)) & 0xff)
    const code = vaultPayCode(message, vaultPayText(message))
    const reader = new VaultPayCodeReader()
    let got: number[] | undefined
    for (let n = 0; n < code.count && !got; n++) if (n % 3) got = reader.accept(code.at(n))?.message
    expect(got).toEqual(message)
    expect(reader.accept('something else')).toBeNull()
  })
})
