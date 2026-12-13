jest.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'wudo',
  getItemAsync: jest.fn(async () => null),
  setItemAsync: jest.fn(async () => undefined),
  deleteItemAsync: jest.fn(async () => undefined)
}))

import { Utils } from '@bsv/sdk'
import { p256 } from '@noble/curves/nist.js'
import { decodeVaultInstructions, encodeVaultInstructionsV7 } from '../../core/services/vault/r1comb'
import {
  resolveVaultSlot,
  selectEmptyRetiredSlot,
  VAULT_SLOT,
  vaultAttestationSubjectCn
} from '../../core/services/vault/pivSlot'
import { isVaultKeyRecord, type VaultKeyRecord } from '../../core/services/vault/vaultStore'

const compressed = (byte: number) => {
  const secret = new Uint8Array(32)
  secret[31] = byte
  return Utils.toHex(Array.from(p256.getPublicKey(secret, true)))
}

const key = (over: Partial<VaultKeyRecord> = {}): VaultKeyRecord => ({
  serial: '39024384',
  slot: VAULT_SLOT,
  pubkey: compressed(3),
  nickname: 'Desk',
  enrolledAt: 1,
  ...over
})

describe('retired vault slots', () => {
  test('omitted slot is 0x82', () => {
    expect(resolveVaultSlot(undefined)).toBe(0x82)
    expect(resolveVaultSlot(null)).toBe(0x82)
  })

  test('0x82 through 0x95 are accepted', () => {
    expect(resolveVaultSlot(0x82)).toBe(0x82)
    expect(resolveVaultSlot(0x90)).toBe(0x90)
    expect(resolveVaultSlot(0x95)).toBe(0x95)
  })

  test.each([0x9a, 0x9c, 0x9d, 0x9e, 0x9b, 0xf9, 0x80, 0x81, 0x96, 1.5, Number.NaN])('rejects %s', slot => {
    expect(() => resolveVaultSlot(slot)).toThrow(expect.objectContaining({ code: 'slot-invalid' }))
  })

  test('auto-select walks 0x82 upward and fails when the card is full', () => {
    expect(selectEmptyRetiredSlot(new Set())).toBe(0x82)
    expect(selectEmptyRetiredSlot(new Set([0x82, 0x83]))).toBe(0x84)
    const full = new Set<number>()
    for (let slot = 0x82; slot <= 0x95; slot++) full.add(slot)
    expect(() => selectEmptyRetiredSlot(full)).toThrow(expect.objectContaining({ code: 'no-free-vault-slot' }))
  })

  test('attestation subject names the selected slot', () => {
    expect(vaultAttestationSubjectCn(0x82)).toBe('YubiKey PIV Attestation 82')
    expect(vaultAttestationSubjectCn(0x95)).toBe('YubiKey PIV Attestation 95')
  })

  test('a stored key must name a retired slot, and the check does not change the record', () => {
    // Every record ever written carries `slot` (master required 0x82), so a
    // missing slot is malformed, not a legacy record to fill in.
    const noSlot = { serial: '39024384', pubkey: compressed(3), nickname: 'Desk', enrolledAt: 1 }
    expect(isVaultKeyRecord(noSlot)).toBe(false)
    expect('slot' in noSlot).toBe(false)
    expect(isVaultKeyRecord(key({ slot: 0x95 }))).toBe(true)
    expect(isVaultKeyRecord(key({ slot: 0x9a }))).toBe(false)
  })

  test('output recovery metadata keeps the member slot and refuses a missing one', () => {
    const instructions = {
      v: 7 as const,
      type: 'R1C' as const,
      saltKeyId: '1',
      chain: 'main' as const,
      vaultId: 'ab'.repeat(32),
      revision: 1,
      createdAt: 1,
      keys: [key({ slot: 0x83 }), key({ serial: '39024385', pubkey: compressed(4), slot: 0x90 })]
    }
    const encoded = encodeVaultInstructionsV7(instructions)
    expect(decodeVaultInstructions(encoded)?.keys.map(item => item.slot)).toEqual([0x83, 0x90])

    const parsed = JSON.parse(encoded) as { keys: Array<Record<string, unknown>> }
    delete parsed.keys[0].slot
    expect(decodeVaultInstructions(JSON.stringify(parsed))).toBeNull()

    parsed.keys[0].slot = 0x83
    parsed.keys[1].slot = 0x9a
    expect(decodeVaultInstructions(JSON.stringify(parsed))).toBeNull()
  })
})
