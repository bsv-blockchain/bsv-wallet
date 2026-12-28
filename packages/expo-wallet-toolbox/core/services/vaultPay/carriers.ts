/**
 * How a vault payment travels between two phones (BRC-282 section 6), over the
 * carriers this package already has: the nearby radios (localpay), a live
 * WebRTC link (directpay) and an animated QR code (air-gap). The message box
 * is the host's. None of them moves money: the sender's wallet broadcasts, and
 * the recipient finds the payment on the chain when no carrier works.
 */
import { AirGapDecoder, AirGapEncoder, isAirGapPart } from '@bsv/air-gap'
import { Utils } from '@bsv/sdk'
import { Platform } from 'react-native'
import { FRAME_VERSION } from '../../localpay/codec'
import { capsFromProbe, prepareBle, probeDeviceCaps } from '../../localpay/deviceCaps'
import { requestNearbyPermissions } from '../../localpay/nearbyPermissions'
import { decodeSession, encodeSession, mintSession } from '../../localpay/session'
import { awdlTransport } from '../../localpay/transport/awdl'
import { bleTransport } from '../../localpay/transport/ble'
import { nearbyTransport } from '../../localpay/transport/nearby'
import { raceReceivers } from '../../localpay/transport/race'
import {
  failedBeforeConnect,
  fallbackRadio,
  localSupportsAwdl,
  localSupportsBle,
  localSupportsNearby,
  selectTransport,
  type TransportKind
} from '../../localpay/transport/select'
import type { LocalPaymentTransport } from '../../localpay/types'
import type { DirectPayClientLike } from '../../directpay/webrtpay'
import { VaultPayError } from './errors'
import { decodeVaultPayMessage } from './message'
import { VAULT_DIRECT_PREFIX } from './plan'
import type { VaultPaymentReceipt } from './receive'
import type { VaultPaymentSent } from './send'

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const nonceBase64 = (nonce: string): string => Utils.toBase64(Utils.toArray(nonce, 'hex') as number[])

// ── nearby ───────────────────────────────────────────────────────────────

const RADIOS: Record<Exclude<TransportKind, 'qr'>, LocalPaymentTransport> = {
  awdl: awdlTransport,
  nearby: nearbyTransport,
  ble: bleTransport
}

const MAX_LISTEN_FAILURES = 5
const LISTEN_AGAIN_MS = 1_500

export interface VaultPayListener {
  /** Goes into the request, unsigned: `encodeVaultRequest({ ...request, session })`. */
  session: string
  /** Takes messages until `signal` aborts. `take` gets the full Atomic BEEF. */
  listen: (signal: AbortSignal, take: (beef: number[]) => Promise<VaultPaymentReceipt>) => Promise<void>
}

/**
 * Gets this phone's radios ready for the answer to one request. This can show
 * the phone's own Bluetooth and local network questions. Null when no radio
 * works: the request then has no nearby link.
 */
export async function hostVaultPayListener(a: {
  identityKey: string
  nonce: string
  network: string
}): Promise<VaultPayListener | null> {
  const granted = Platform.OS === 'android' ? await requestNearbyPermissions() : true
  const awdl = localSupportsAwdl()
  const nearby = granted && localSupportsNearby()
  const bluetooth = granted && localSupportsBle() ? await prepareBle() : 'unsupported'
  const ble = bluetooth === 'poweredOn'
  const radios = [...(awdl ? [RADIOS.awdl] : nearby ? [RADIOS.nearby] : []), ...(ble ? [RADIOS.ble] : [])]
  if (radios.length === 0) return null
  const session = mintSession({
    identityKey: a.identityKey,
    derivationPrefix: VAULT_DIRECT_PREFIX,
    derivationSuffix: nonceBase64(a.nonce),
    supportsAwdl: awdl,
    supportsNearby: nearby,
    supportsBle: ble,
    supportsBleScan: ble && Platform.OS === 'ios',
    hints: capsFromProbe({ ...(await probeDeviceCaps()), bluetooth }),
    os: Platform.OS === 'ios' ? 'ios' : 'android',
    network: a.network
  })
  return {
    session: encodeSession(session),
    listen: async (signal, take) => {
      let failures = 0
      while (!signal.aborted) {
        let got
        try {
          got = await raceReceivers(radios, session, signal, (kind, e) =>
            console.log(`[vault-pay] ${kind} is not listening:`, messageOf(e))
          )
        } catch {
          // Aborted, or every radio stopped (also after unreadable data).
          if (signal.aborted || ++failures >= MAX_LISTEN_FAILURES) return
          await new Promise(resolve => setTimeout(resolve, LISTEN_AGAIN_MS))
          continue
        }
        failures = 0
        const { frame, confirm } = got
        try {
          const message = frame.kind === 'vault' ? decodeVaultPayMessage(frame.transaction) : null
          if (message?.kind !== 'transaction') throw new VaultPayError('message-invalid', 'Not a vault payment')
          await take(message.beef)
          await confirm(true)
        } catch (e) {
          console.log('[vault-pay] a nearby message was refused:', messageOf(e))
          await confirm(false, 'decode_failed')
        }
      }
    }
  }
}

/** Hands the payment over by radio. True when the recipient's phone confirmed it. */
export async function deliverVaultPaymentNearby(
  sessionText: string,
  sent: Pick<VaultPaymentSent, 'message'>,
  nonce: string,
  payerKey: string,
  signal: AbortSignal
): Promise<boolean> {
  try {
    const session = decodeSession(sessionText)
    const first = selectTransport(session)
    if (first === 'qr') return false
    let kind: Exclude<TransportKind, 'qr'> = first
    if (Platform.OS === 'android' && !(await requestNearbyPermissions())) return false
    const frame = {
      version: FRAME_VERSION,
      kind: 'vault' as const,
      senderIdentityKey: payerKey,
      outputIndex: 0,
      derivationPrefix: VAULT_DIRECT_PREFIX,
      derivationSuffix: nonceBase64(nonce),
      transaction: Uint8Array.from(sent.message)
    }
    for (;;) {
      try {
        return (await RADIOS[kind].send(session, frame, signal)).ok
      } catch (e) {
        const next: TransportKind | null = failedBeforeConnect(e) ? fallbackRadio(session, kind) : null
        if (!next || next === 'qr' || signal.aborted) throw e
        kind = next
      }
    }
  } catch (e) {
    console.log('[vault-pay] not delivered nearby:', messageOf(e))
    return false
  }
}

// ── a live WebRTC link ───────────────────────────────────────────────────

/** Hands the payment over by a live link. The recipient answers only while its
 * request is on screen. True when its wallet has the payment. */
export async function deliverVaultPaymentDirect(
  client: Pick<DirectPayClientLike, 'connect' | 'sendPayment'>,
  recipient: string,
  sent: Pick<VaultPaymentSent, 'beef' | 'firstOutput'>,
  nonce: string,
  signal: AbortSignal
): Promise<boolean> {
  let peer
  try {
    peer = await client.connect(recipient, { signal })
    if (peer.peerIdentityKey !== recipient) return false
    const ack = await client.sendPayment(peer, {
      customInstructions: { derivationPrefix: VAULT_DIRECT_PREFIX, derivationSuffix: nonceBase64(nonce) },
      transaction: sent.beef,
      amount: sent.firstOutput,
      outputIndex: 0
    })
    return ack.status !== 'rejected'
  } catch (e) {
    console.log('[vault-pay] not delivered over a live link:', messageOf(e))
    return false
  } finally {
    peer?.close()
  }
}

// ── QR ───────────────────────────────────────────────────────────────────

/** The longest text one still code shows at a size a phone reads easily. */
const STILL_CODE_CHARS = 1_400
/** Small blocks: this code moves, so each picture has to read at once. */
const CODE_BLOCK_BYTES = 480

export interface VaultPayCode {
  /** 1: a still code. */
  count: number
  at: (n: number) => string
}

/** The pictures of a message: its text when it is short, else air-gap parts. */
export function vaultPayCode(message: number[], text: string): VaultPayCode {
  if (text.length <= STILL_CODE_CHARS) return { count: 1, at: () => text }
  const encoder = new AirGapEncoder(Uint8Array.from(message), { blockBytes: CODE_BLOCK_BYTES })
  // Past the systematic parts the sequence goes on with mixtures, then starts again.
  return { count: encoder.blockCount * 64, at: n => encoder.partAt(n % (encoder.blockCount * 64)) }
}

export { isAirGapPart as isVaultPayCodePart }

/** Collects the parts of a moving code. `message` is there when it is complete. */
export class VaultPayCodeReader {
  private decoder = new AirGapDecoder()
  accept(part: string): { have: number; total: number; message?: number[] } | null {
    const s = this.decoder.accept(part)
    if (!s.ok) return null
    const bytes = s.done ? this.decoder.message() : null
    return { have: s.have, total: s.total, ...(bytes ? { message: Array.from(bytes) } : {}) }
  }
}
