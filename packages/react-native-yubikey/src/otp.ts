import type { OtpSlotInfo, OtpSlotState } from './types'

const CHALLENGE_RE = /^[0-9a-f]{64}$/
const RESPONSE_RE = /^[0-9a-f]{80}$/

/**
 * Error carrying a string `code`, for errors this module raises in JS. Native
 * errors do not have this shape: they reach JS as an Error whose message is
 * `VAULT_ERR:<code>:<detail>`.
 */
function otpError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

/** An OTP challenge is exactly 32 bytes as 64 lowercase hex chars. */
export function assertOtpChallenge(hex: string): void {
  if (typeof hex !== 'string' || !CHALLENGE_RE.test(hex)) {
    throw otpError('otp-bad-challenge', 'OTP challenge must be 64 lowercase hex characters')
  }
}

function parseSlot(v: unknown, name: string): OtpSlotInfo {
  const o = v as { configured?: unknown; touch?: unknown } | null
  if (!o || typeof o.configured !== 'boolean' || typeof o.touch !== 'boolean') {
    throw new Error(`Malformed OTP slot state: ${name}`)
  }
  return { configured: o.configured, touch: o.touch }
}

export function parseOtpSlotState(json: string): OtpSlotState {
  const o = JSON.parse(json) as { slot1?: unknown; slot2?: unknown } | null
  if (!o || typeof o !== 'object') throw new Error('Malformed OTP slot state')
  return { slot1: parseSlot(o.slot1, 'slot1'), slot2: parseSlot(o.slot2, 'slot2') }
}

/** Returns the 80 lowercase hex chars (HMAC1 followed by HMAC2). */
export function parseOtpResponse(json: string): string {
  const o = JSON.parse(json) as { response?: unknown } | null
  if (!o || typeof o.response !== 'string' || !RESPONSE_RE.test(o.response)) {
    throw new Error('Malformed OTP response')
  }
  return o.response
}
