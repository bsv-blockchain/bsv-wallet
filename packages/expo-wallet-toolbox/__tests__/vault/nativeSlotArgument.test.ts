/**
 * An optional number must not cross the Nitro bridge as an argument. On iOS, Swift 6.4 passes
 * `std::optional<std::variant<NullType, double>>` in two registers from C++ and reads three in Swift, so every
 * argument after it is wrong: generateVaultKey and signEcdsa crashed on a phone (app 1.1.0 and 1.1.1).
 * The mock YubiKey has no bridge, so only these checks see it.
 */
import { readFileSync, readdirSync } from 'fs'
import { join } from 'path'

const mockNative = {
  isSupported: () => true,
  setKeyListener: jest.fn(),
  preflightDedicatedPiv: jest.fn(async () => '{"ok":true,"managementKey":"default","pinDefault":true}'),
  generateVaultKey: jest.fn(async () => '{"publicKey":"04","manufacturerAttestation":"verified","slot":131}'),
  readVaultPublicKey: jest.fn(async () => '{"publicKey":null}'),
  isVaultSlotOccupied: jest.fn(async () => '{"occupied":false}'),
  signEcdsa: jest.fn(async () => '{"signature":"30"}')
}
jest.mock('react-native-nitro-modules', () => ({
  NitroModules: { createHybridObject: () => mockNative }
}))

import { getVaultDriver } from '../../core/services/vault/driver'

const S = '12345678'

test('no slot goes to the native module as 0', async () => {
  const d = getVaultDriver()!
  await d.preflightDedicatedPiv(S)
  await d.generateVaultKey(S, null, false, null)
  await d.readVaultPublicKey(S)
  await d.isVaultSlotOccupied(S, null)
  await d.signEcdsa(S, '123456', 'ab', undefined, '02aa')
  expect(mockNative.preflightDedicatedPiv).toHaveBeenLastCalledWith(S, false, 0)
  expect(mockNative.generateVaultKey).toHaveBeenLastCalledWith(S, 0, false, null)
  expect(mockNative.readVaultPublicKey).toHaveBeenLastCalledWith(S, 0)
  expect(mockNative.isVaultSlotOccupied).toHaveBeenLastCalledWith(S, 0)
  expect(mockNative.signEcdsa).toHaveBeenLastCalledWith(S, '123456', 'ab', 0, '02aa')
})

test('an explicit slot goes through as it is', async () => {
  const d = getVaultDriver()!
  await d.preflightDedicatedPiv(S, true, 0x83)
  await d.generateVaultKey(S, 0x83, true, '123456')
  await d.isVaultSlotOccupied(S, 0x95)
  await d.signEcdsa(S, '123456', 'ab', 0x83, '02aa')
  expect(mockNative.preflightDedicatedPiv).toHaveBeenLastCalledWith(S, true, 0x83)
  expect(mockNative.generateVaultKey).toHaveBeenLastCalledWith(S, 0x83, true, '123456')
  expect(mockNative.isVaultSlotOccupied).toHaveBeenLastCalledWith(S, 0x95)
  expect(mockNative.signEcdsa).toHaveBeenLastCalledWith(S, '123456', 'ab', 0x83, '02aa')
})

test('a caller that passes 0 as a slot is refused, not read as "no slot"', async () => {
  mockNative.generateVaultKey.mockClear()
  await expect(getVaultDriver()!.generateVaultKey(S, 0, true, null)).rejects.toMatchObject({ code: 'slot-invalid' })
  expect(mockNative.generateVaultKey).not.toHaveBeenCalled()
})

test('no native interface takes an optional number or boolean', () => {
  const packages = join(__dirname, '../../..')
  const specs = readdirSync(packages).flatMap(p => {
    try {
      const dir = join(packages, p, 'src/specs')
      return readdirSync(dir).map(f => join(dir, f))
    } catch {
      return []
    }
  })
  expect(specs.length).toBeGreaterThanOrEqual(5)
  const code = (f: string) => readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '')
  const bad = specs.flatMap(
    f => code(f).match(/\w+\?:\s*(number|boolean)\b|\w+:\s*(number|boolean)\s*\|\s*(null|undefined)/g) ?? []
  )
  expect(bad).toEqual([])
})
