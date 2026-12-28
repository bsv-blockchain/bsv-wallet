/**
 * One YubiKey in the vaults of several wallet profiles: each vault keeps its own
 * slot for it, and nothing that destroys a key's slots runs while ANY profile on
 * this phone still uses that YubiKey.
 */
// The jest config maps AsyncStorage to its mock. The lazy `require(...).default`
// in the stores needs `.default` here too.
jest.mock('@react-native-async-storage/async-storage', () => {
  const actual = jest.requireActual('@react-native-async-storage/async-storage')
  return { ...actual, default: actual }
})
jest.mock('expo-secure-store', () => {
  const store: Record<string, string> = {}
  return {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'wudo',
    getItemAsync: jest.fn(async (k: string) => store[k] ?? null),
    setItemAsync: jest.fn(async (k: string, v: string) => {
      store[k] = v
    }),
    deleteItemAsync: jest.fn(async (k: string) => {
      delete store[k]
    }),
    __store: store
  }
})

import AsyncStorage from '@react-native-async-storage/async-storage'
import * as SecureStore from 'expo-secure-store'
import { p256 } from '@noble/curves/nist.js'
import { Utils } from '@bsv/sdk'
import { appendProfile, resetProfiles, updateProfile } from '../../core/profiles/profileStore'
import { setMockDriver } from '../../core/services/vault/driver'
import { enrolledSerialRegistry } from '../../core/services/vault/enrolledSerialRegistry'
import { MockYubiKey } from '../../core/services/vault/mockYubiKey'
import { resetPivApplication } from '../../core/services/vault/pivReset'
import { disableVault } from '../../core/services/vault/VaultKeyService'
import { vaultStore, type VaultKeyRecord, type VaultMeta } from '../../core/services/vault/vaultStore'
import { vaultPqcSerialRegistry } from '../../core/services/vaultPqc/serialRegistry'
import { forgetVaultsOfRemovedProfile } from '../../core/services/vaultScopes'

const store = (SecureStore as unknown as { __store: Record<string, string> }).__store
const A = '02' + 'aa'.repeat(32)
const B = '02' + 'bb'.repeat(32)
const SHARED = 'MOCK-SHARED'

const rec = (serial: string, slot: number, seed: number): VaultKeyRecord => ({
  serial,
  slot,
  pubkey: Utils.toHex(Array.from(p256.getPublicKey(new Uint8Array(32).fill(seed), true))),
  nickname: serial,
  enrolledAt: 1
})
const meta = (id: string, keys: VaultKeyRecord[]): VaultMeta => ({
  v: 6,
  vaultId: id.repeat(32),
  revision: 1,
  createdAt: 1,
  keys
})
const open = (identityKey: string, profileIndex: number) =>
  vaultStore.configureScope({ identityKey, chain: 'main', profileIndex })

beforeEach(async () => {
  for (const k of Object.keys(store)) delete store[k]
  await AsyncStorage.clear()
  await resetProfiles()
  await updateProfile(0, { identityKey: A })
  await appendProfile('main')
  await updateProfile(1, { identityKey: B })
  // the same YubiKey: slot 82 for the first wallet, slot 86 for the second
  open(A, 0)
  await vaultStore.createEnrollment(meta('0a', [rec(SHARED, 0x82, 1), rec('MOCK-A', 0x82, 2)]))
  open(B, 1)
  await vaultStore.createEnrollment(meta('0b', [rec(SHARED, 0x86, 3), rec('MOCK-B', 0x83, 4)]))
  for (const s of [SHARED, 'MOCK-A', 'MOCK-B']) await enrolledSerialRegistry.record(s)
})
afterEach(() => setMockDriver(null))

test('each vault remembers its own slot for the shared YubiKey', async () => {
  const slotHere = async () => (await vaultStore.getMeta())!.keys.find(k => k.serial === SHARED)!.slot
  expect(await slotHere()).toBe(0x86)
  open(A, 0)
  expect(await slotHere()).toBe(0x82)
})

test('a YubiKey of any profile counts as enrolled', async () => {
  expect((await vaultStore.enrolledSerialsAcrossChains()).sort()).toEqual(['MOCK-A', 'MOCK-B', SHARED].sort())
})

test('one wallet drops its vault: the shared YubiKey is still refused for a reset', async () => {
  const card = new MockYubiKey()
  card.insertKey(SHARED)
  setMockDriver(card)
  const wipe = jest.spyOn(card, 'resetPivApplication')
  await disableVault()
  expect(await enrolledSerialRegistry.has(SHARED)).toBe(true)
  expect(await enrolledSerialRegistry.has('MOCK-B')).toBe(false)
  // the registry is best effort: the other wallet's own record is enough
  await enrolledSerialRegistry.clearAll()
  await expect(
    resetPivApplication({
      serial: SHARED,
      acknowledgeDestroysAllCredentials: true,
      acknowledgeFundsLoss: true,
      acknowledgeUnrecognizedVaultKey: true
    })
  ).rejects.toMatchObject({ code: 'key-already-enrolled' })
  expect(wipe).not.toHaveBeenCalled()
})

describe('a wallet removed from this phone', () => {
  const pqcKey = (id: string) => `vault_pqc_meta_v1_main_${id}`

  beforeEach(async () => {
    store[pqcKey(B)] = JSON.stringify({ keys: [{ serial: 'MOCK-PQ' }, { serial: SHARED }] })
    store[pqcKey(A)] = JSON.stringify({ keys: [{ serial: SHARED }] })
    for (const s of ['MOCK-PQ', SHARED]) await vaultPqcSerialRegistry.record(s)
    open(A, 0)
    await updateProfile(1, { deleted: true })
  })

  test('takes its vault records along, and frees only the YubiKeys nobody else uses', async () => {
    await forgetVaultsOfRemovedProfile(B)
    expect(Object.keys(store).filter(k => k.includes(B))).toEqual([])
    expect(await vaultStore.getMeta()).toMatchObject({ vaultId: '0a'.repeat(32) })
    expect(await enrolledSerialRegistry.has('MOCK-B')).toBe(false)
    expect(await enrolledSerialRegistry.has(SHARED)).toBe(true)
    expect(await vaultPqcSerialRegistry.has('MOCK-PQ')).toBe(false)
    expect(await vaultPqcSerialRegistry.has(SHARED)).toBe(true)
  })

  test('runs again without harm, and never touches the open wallet', async () => {
    await forgetVaultsOfRemovedProfile(B)
    await forgetVaultsOfRemovedProfile(B)
    await expect(forgetVaultsOfRemovedProfile(A)).rejects.toMatchObject({ code: 'scope-changed' })
    expect(await vaultStore.getMeta()).not.toBeNull()
  })
})
