/**
 * OTP driver surface: the software mock's challenge-response behaviour and the
 * native adapter's parsing and error mapping.
 */
import { createHmac } from 'crypto'
import { MockYubiKey } from '../../core/services/vault/mockYubiKey'
import { getVaultOtpDriver, setMockDriver } from '../../core/services/vault/driver'

const C = 'ab'.repeat(32)
const HEX80 = /^[0-9a-f]{80}$/

describe('MockYubiKey OTP', () => {
  test('begin, write A, write B: equal responses; a new enrollment changes A', async () => {
    const m = new MockYubiKey()
    await m.beginOtpEnrollment()
    m.insertKey('A')
    await m.writeOtpEnrollment('A')
    m.insertKey('B')
    await m.writeOtpEnrollment('B')
    m.endOtpEnrollment()
    const b = await m.otpChallenge('B', C)
    m.insertKey('A')
    const a = await m.otpChallenge('A', C)
    expect(a).toMatch(HEX80)
    expect(a).toBe(b)
    await m.beginOtpEnrollment()
    await m.writeOtpEnrollment('A')
    expect(await m.otpChallenge('A', C)).not.toBe(a)
  })

  test('slot state reflects enrollment', async () => {
    const m = new MockYubiKey()
    m.insertKey('A')
    expect((await m.otpSlotState('A')).slot1.configured).toBe(false)
    await m.beginOtpEnrollment()
    await m.writeOtpEnrollment('A')
    expect(await m.otpSlotState('A')).toEqual({
      slot1: { configured: true, touch: false },
      slot2: { configured: true, touch: false }
    })
  })

  test('write without begin, or after end, is otp-no-enrollment', async () => {
    const m = new MockYubiKey()
    m.insertKey('A')
    await expect(m.writeOtpEnrollment('A')).rejects.toMatchObject({ code: 'otp-no-enrollment' })
    await m.beginOtpEnrollment()
    m.endOtpEnrollment()
    await expect(m.writeOtpEnrollment('A')).rejects.toMatchObject({ code: 'otp-no-enrollment' })
  })

  test('wrong serial is serial-mismatch', async () => {
    const m = new MockYubiKey()
    m.insertKey('A')
    await m.beginOtpEnrollment()
    await expect(m.writeOtpEnrollment('B')).rejects.toMatchObject({ code: 'serial-mismatch' })
    await expect(m.otpChallenge('B', C)).rejects.toMatchObject({ code: 'serial-mismatch' })
    await expect(m.otpSlotState('B')).rejects.toMatchObject({ code: 'serial-mismatch' })
  })

  test('a protected slot is otp-slot-protected', async () => {
    const m = new MockYubiKey()
    m.insertKey('A')
    m.setOtpSlotProtected(2)
    await m.beginOtpEnrollment()
    await expect(m.writeOtpEnrollment('A')).rejects.toMatchObject({ code: 'otp-slot-protected' })
  })

  test('bad challenges are otp-bad-challenge', async () => {
    const m = new MockYubiKey()
    m.insertKey('A')
    m.presetOtpSlots('A', '00'.repeat(20), '11'.repeat(20))
    for (const bad of ['ab'.repeat(31), 'AB'.repeat(32), 'zz'.repeat(32)]) {
      await expect(m.otpChallenge('A', bad)).rejects.toMatchObject({ code: 'otp-bad-challenge' })
    }
  })

  test('presetOtpSlots gives HMAC1 then HMAC2 of the challenge (node crypto)', async () => {
    const m = new MockYubiKey()
    m.insertKey('A')
    m.presetOtpSlots('A', '0b'.repeat(20), '0c'.repeat(20))
    const h = (k: string) =>
      createHmac('sha1', Buffer.from(k.repeat(20), 'hex'))
        .update(Buffer.from(C, 'hex'))
        .digest('hex')
    expect(await m.otpChallenge('A', C)).toBe(h('0b') + h('0c'))
  })
})

describe('native adapter OTP', () => {
  const load = (native: Record<string, unknown> | null) => {
    let out: ReturnType<typeof getVaultOtpDriver> = null
    jest.isolateModules(() => {
      // Not `{ virtual: true }`: react-native-yubikey resolves, so a virtual
      // mock gets a different module ID from driver.ts's require of it. Jest
      // caches that ID per worker, so after any file that loaded the real
      // module (vault/driver.test.ts, vaultPqc/tap.test.ts) the mock was missed.
      jest.doMock('react-native-yubikey', () => ({ getYubiKeyPiv: () => native }))
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const d = require('../../core/services/vault/driver')
      d.setMockDriver(null)
      out = d.getVaultOtpDriver()
    })
    return out as unknown as NonNullable<ReturnType<typeof getVaultOtpDriver>>
  }
  const base = (over: Record<string, unknown>) => ({
    isSupported: () => true,
    otpSlotState: async () => '{"slot1":{"configured":true,"touch":false},"slot2":{"configured":false,"touch":true}}',
    beginOtpEnrollment: async () => '{"ok":true}',
    writeOtpEnrollment: async () => '{"ok":true}',
    endOtpEnrollment: () => undefined,
    otpChallenge: async () => JSON.stringify({ response: 'a'.repeat(80) }),
    ...over
  })

  afterEach(() => jest.dontMock('react-native-yubikey'))

  test('parses slot state and response', async () => {
    const d = load(base({}))
    expect(await d.otpSlotState('S')).toEqual({
      slot1: { configured: true, touch: false },
      slot2: { configured: false, touch: true }
    })
    expect(await d.otpChallenge('S', C)).toBe('a'.repeat(80))
    await expect(d.beginOtpEnrollment()).resolves.toBeUndefined()
    await expect(d.writeOtpEnrollment('S')).resolves.toBeUndefined()
  })

  test('rejects a 79-hex response', async () => {
    const d = load(base({ otpChallenge: async () => JSON.stringify({ response: 'a'.repeat(79) }) }))
    await expect(d.otpChallenge('S', C)).rejects.toMatchObject({ code: 'driver-unavailable' })
  })

  test('touch-timeout maps to wrong-key on OTP calls', async () => {
    const d = load(
      base({
        otpChallenge: async () => {
          throw new Error('VAULT_ERR:touch-timeout:x')
        }
      })
    )
    await expect(d.otpChallenge('S', C)).rejects.toMatchObject({ code: 'wrong-key' })
  })

  test('other native OTP codes pass through', async () => {
    const d = load(
      base({
        writeOtpEnrollment: async () => {
          throw new Error('VAULT_ERR:otp-slot-protected:slot 2')
        }
      })
    )
    await expect(d.writeOtpEnrollment('S')).rejects.toMatchObject({ code: 'otp-slot-protected' })
  })

  test('null when the native module lacks the OTP methods', () => {
    expect(load({ isSupported: () => true })).toBeNull()
  })
})

test('getVaultOtpDriver returns an injected mock, and null with none', () => {
  const m = new MockYubiKey()
  setMockDriver(m)
  expect(getVaultOtpDriver()).toBe(m)
  setMockDriver(null)
})
