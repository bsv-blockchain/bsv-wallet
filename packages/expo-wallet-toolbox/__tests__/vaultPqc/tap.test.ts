/**
 * Post-quantum Vault tap session: one tap, key-set and check-value gates.
 */
import { MockYubiKey } from '../../core/services/vault/mockYubiKey'
import { setMockDriver } from '../../core/services/vault/driver'
import { checkChallenge } from '../../core/services/vaultPqc/derive'
import { withPqcTap } from '../../core/services/vaultPqc/tap'

const HEX80 = /^[0-9a-f]{80}$/
const VAULT_ID = 'cd'.repeat(32)
const S1 = '0b'.repeat(20)
const S2 = '0c'.repeat(20)

function mockWith(serials: Record<string, [string, string]>): MockYubiKey {
  const m = new MockYubiKey()
  for (const [serial, [a, b]] of Object.entries(serials)) m.presetOtpSlots(serial, a, b)
  setMockDriver(m)
  return m
}

async function checkOf(m: MockYubiKey, serial: string): Promise<string> {
  m.insertKey(serial)
  return m.otpChallenge(serial, checkChallenge(VAULT_ID))
}

const flush = () => new Promise<void>(r => setTimeout(r, 0))

afterEach(() => setMockDriver(null))

describe('withPqcTap', () => {
  test('runs work with the tapped serial and returns 80 hex', async () => {
    const m = mockWith({ A: [S1, S2] })
    const check = await checkOf(m, 'A')
    const out = await withPqcTap('Sign', ['A', 'B'], check, VAULT_ID, async tap => {
      expect(tap.serial).toBe('A')
      return tap.challenge('ab'.repeat(32))
    })
    expect(out).toMatch(HEX80)
  })

  test('with no expected check (setup), work runs without a comparison', async () => {
    const m = mockWith({ A: [S1, S2] })
    m.insertKey('A')
    const ran = jest.fn(async () => 1)
    await withPqcTap('Set up', ['A'], null, VAULT_ID, ran)
    expect(ran).toHaveBeenCalled()
  })

  test('refuses a key whose check value differs; work never runs', async () => {
    const m = mockWith({ A: [S1, S2], B: ['01'.repeat(20), '02'.repeat(20)] })
    const check = await checkOf(m, 'A')
    m.insertKey('B')
    const work = jest.fn(async () => 1)
    await expect(withPqcTap('Sign', ['A', 'B'], check, VAULT_ID, work)).rejects.toMatchObject({
      code: 'pqc-check-mismatch'
    })
    expect(work).not.toHaveBeenCalled()
  })

  test('a key not in enrolled is wrong-key with its serial; no challenge is sent', async () => {
    const m = mockWith({ C: [S1, S2] })
    m.insertKey('C')
    const spy = jest.spyOn(m, 'otpChallenge')
    const work = jest.fn(async () => 1)
    await expect(withPqcTap('Sign', ['A', 'B'], null, VAULT_ID, work)).rejects.toMatchObject({
      code: 'wrong-key',
      details: { serial: 'C' }
    })
    expect(work).not.toHaveBeenCalled()
    expect(spy).not.toHaveBeenCalled()
  })

  test('challenge rejects anything but 64 lowercase hex before any hardware call', async () => {
    const m = mockWith({ A: [S1, S2] })
    m.insertKey('A')
    const spy = jest.spyOn(m, 'otpChallenge')
    await withPqcTap('Sign', ['A'], null, VAULT_ID, async tap => {
      for (const bad of ['ab'.repeat(31), 'AB'.repeat(32), 'zz'.repeat(32), '']) {
        await expect(tap.challenge(bad)).rejects.toMatchObject({ code: 'otp-bad-challenge' })
      }
    })
    expect(spy).not.toHaveBeenCalled()
  })

  test('a second tap while one is open is ceremony-active', async () => {
    const m = mockWith({ A: [S1, S2] })
    m.insertKey('A')
    await withPqcTap('Sign', ['A'], null, VAULT_ID, async () => {
      await expect(withPqcTap('Sign', ['A'], null, VAULT_ID, async () => 1)).rejects.toMatchObject({
        code: 'ceremony-active'
      })
    })
    // lease released afterwards
    await expect(withPqcTap('Sign', ['A'], null, VAULT_ID, async () => 2)).resolves.toBe(2)
  })

  test('an abandoned tap cannot use its challenge result once a newer session began', async () => {
    const m = mockWith({ A: [S1, S2] })
    ;(m as unknown as { sessionBased: boolean }).sessionBased = true
    const real = m.otpChallenge.bind(m)
    let release!: () => void
    const gate = new Promise<void>(r => (release = r))
    jest.spyOn(m, 'otpChallenge').mockImplementationOnce(async (s, c) => {
      await gate
      return real(s, c)
    })
    let inner: Promise<string> | undefined
    const stuck = withPqcTap(
      'Sign',
      ['A'],
      null,
      VAULT_ID,
      async tap => {
        inner = tap.challenge('ab'.repeat(32))
        return inner
      },
      { workTimeoutMs: 20 }
    )
    await flush()
    m.insertKey('A')
    await expect(stuck).rejects.toMatchObject({ code: 'nfc-lost' })
    const newer = withPqcTap('Sign', ['A'], null, VAULT_ID, async () => 1)
    await flush()
    m.insertKey('A')
    await newer
    release()
    await expect(inner).rejects.toMatchObject({ code: 'scope-changed' })
  })

  test('no OTP-capable driver is unsupported-platform', async () => {
    setMockDriver(null)
    await expect(withPqcTap('Sign', ['A'], null, VAULT_ID, async () => 1)).rejects.toMatchObject({
      code: 'unsupported-platform'
    })
  })
})
