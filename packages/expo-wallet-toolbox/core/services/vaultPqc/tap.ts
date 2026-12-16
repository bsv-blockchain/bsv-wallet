/**
 * Post-quantum Vault tap session: one tap of one enrolled key, inside the one
 * process-wide hardware lease (withKeySession). Gates the key by the enrolled
 * serial set and, once the Vault exists, by its stored check value, before any
 * caller work. Hands work a challenge function that returns only the
 * driver-validated 80-hex response.
 */
import { getVaultOtpDriver, type OtpSlotState } from '../vault/driver'
import { withKeySession } from '../vault/session'
import { VaultError } from '../vault/types'
import { checkChallenge } from './derive'

export interface PqcTap {
  /** Serial of the tapped key (always one of `enrolled`). */
  serial: string
  /** HMAC-SHA1 of a 32-byte challenge on both slots: 80 lowercase hex. */
  challenge(hex32: string): Promise<string>
  /** Which OTP slots of the tapped key hold a configuration. */
  slotState(): Promise<OtpSlotState>
  /** Write the pending setup secrets to both slots of the tapped key and verify
   * them. Needs a begun OTP enrollment (setup only). */
  writeEnrollment(): Promise<void>
}

export interface PqcTapOptions {
  attachTimeoutMs?: number
  workTimeoutMs?: number
  /** Accept a key outside `enrolled` (only for reading a key before setup). */
  anyKey?: boolean
}

const HEX64 = /^[0-9a-f]{64}$/
const HEX80 = /^[0-9a-f]{80}$/

export async function withPqcTap<T>(
  reason: string,
  enrolled: string[],
  expectedCheck: string | null,
  vaultId: string,
  work: (tap: PqcTap) => Promise<T>,
  opts?: PqcTapOptions
): Promise<T> {
  const { anyKey = false, ...sessionOpts } = opts ?? {}
  const driver = getVaultOtpDriver()
  if (!driver) throw new VaultError('unsupported-platform', 'This device cannot read a key one-time password')
  return withKeySession(
    driver,
    async session => {
      const { serial } = await driver.getKeyInfo()
      session.assertCurrent()
      if (!anyKey && !enrolled.includes(serial)) {
        // R1Comb's code for a key outside the Vault's set. `pqc-not-enrolled`
        // means only that no Post-quantum Vault (or scope) exists.
        throw new VaultError('wrong-key', 'This key is not part of the Post-quantum Vault', undefined, { serial })
      }
      const challenge = async (hex32: string): Promise<string> => {
        if (!HEX64.test(hex32)) {
          throw new VaultError('otp-bad-challenge', 'Challenge must be 32 bytes of lowercase hex')
        }
        session.assertCurrent()
        const out = await driver.otpChallenge(serial, hex32)
        session.assertCurrent()
        if (!HEX80.test(out)) throw new VaultError('otp-verify-failed', 'The key gave an invalid response')
        return out
      }
      if (expectedCheck !== null && (await challenge(checkChallenge(vaultId))) !== expectedCheck) {
        throw new VaultError('pqc-check-mismatch', 'This key does not match the Post-quantum Vault')
      }
      const slotState = async (): Promise<OtpSlotState> => {
        session.assertCurrent()
        const state = await driver.otpSlotState(serial)
        session.assertCurrent()
        return state
      }
      const writeEnrollment = async (): Promise<void> => {
        session.assertCurrent()
        await driver.writeOtpEnrollment(serial)
        session.assertCurrent()
      }
      return work({ serial, challenge, slotState, writeEnrollment })
    },
    undefined,
    { nfcMessage: reason, ...sessionOpts }
  )
}
