/**
 * forgetVaultPqcSetup: the exit from a Post-quantum Vault record that fails
 * authentication, is corrupt, or is out of step with the basket. It removes
 * the local record and the serials it lists, never a basket output, and
 * refuses while a Post-quantum action is pending. Each stuck state here ends
 * in a working Vault after forget and chain recovery (or a new setup).
 */
jest.mock('@react-native-async-storage/async-storage', () => {
  const store: Record<string, string> = {}
  return {
    __esModule: true,
    default: {
      getItem: async (k: string) => store[k] ?? null,
      setItem: async (k: string, v: string) => {
        store[k] = v
      },
      removeItem: async (k: string) => {
        delete store[k]
      },
      getAllKeys: async () => Object.keys(store),
      multiRemove: async (keys: string[]) => {
        for (const k of keys) delete store[k]
      },
      clear: async () => {
        for (const k of Object.keys(store)) delete store[k]
      }
    }
  }
})
jest.mock('expo-secure-store', () => {
  const store: Record<string, string> = {}
  return {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'wutdo',
    getItemAsync: jest.fn(async (k: string) => store[k] ?? null),
    setItemAsync: jest.fn(async (k: string, v: string) => {
      store[k] = v
    }),
    deleteItemAsync: jest.fn(async (k: string) => {
      delete store[k]
    }),
    __clear: () => {
      for (const k of Object.keys(store)) delete store[k]
    }
  }
})
// transfers.ts (imported for its exported constants) loads the R1Comb ceremony.
jest.mock('../../core/services/vault/ceremonyHost', () => ({
  requestVaultSigner: jest.fn(),
  noteVaultProgress: jest.fn(),
  openVaultSignerSession: jest.fn()
}))
jest.mock('../../core/toolboxConfig', () => ({
  getBackupUrl: jest.fn(() => 'https://backup.example'),
  isVaultEnabled: jest.fn(() => true),
  isVaultAvailable: jest.fn(() => true),
  isVaultPqcAvailable: jest.fn(() => true)
}))
jest.mock('../../core/backup/preference', () => ({
  isBackupPushEnabled: jest.fn(async () => true)
}))

import AsyncStorage from '@react-native-async-storage/async-storage'
import * as SecureStore from 'expo-secure-store'
import { Hash, LockingScript, P2PKH, PublicKey, Transaction, Utils } from '@bsv/sdk'
import { isVaultPqcAvailable } from '../../core/toolboxConfig'
import { setMockDriver } from '../../core/services/vault/driver'
import { MockYubiKey } from '../../core/services/vault/mockYubiKey'
import { setVaultChainLookup } from '../../core/services/vault/markerLookup'
import { vaultStore } from '../../core/services/vault/vaultStore'
import { FakeChain, FakeVaultWallet, fakeChainLookup } from '../vault/testSupport/fakeVaultChain'
import { depositToVaultPqc, resolveHeldVaultPqcDeposit } from '../../core/services/vaultPqc/deposit'
import {
  checkChallenge,
  deriveSalt,
  deriveVaultId,
  markerKeyId,
  VAULT_PQC_KEY_PROTOCOL,
  VAULT_PQC_MARKER_PROTOCOL,
  wotsKeysFromM
} from '../../core/services/vaultPqc/derive'
import { forgetVaultPqcSetup } from '../../core/services/vaultPqc/forget'
import { computeVaultPqcMetaTag, verifyVaultPqcMetaTag } from '../../core/services/vaultPqc/metaAuthority'
import { scanVaultPqc, verifyRecoveredVaultPqc } from '../../core/services/vaultPqc/recovery'
import { vaultPqcSerialRegistry } from '../../core/services/vaultPqc/serialRegistry'
import { setupVaultPqc } from '../../core/services/vaultPqc/setup'
import { vaultPqcStore, type VaultPqcMeta } from '../../core/services/vaultPqc/store'
import { PostQuantumWallet } from '../../core/services/vaultPqc/template'
import { withVaultMutation } from '../../core/services/vaultPqc/transferHelpers'
import { refillVaultPqcPool, withdrawFromVaultPqc } from '../../core/services/vaultPqc/withdraw'

const ADMIN = 'admin.test'
const PRIMARY = Array.from({ length: 32 }, (_, k) => (k * 31 + 11) & 0xff)
const CREATED_AT = 1_700_000_000_000
const SECRET_1 = '0b'.repeat(20)
const SECRET_2 = '0c'.repeat(20)
const NO_WAIT = { attempts: 2, delaysMs: [1], sleep: async () => {} }

let w: FakeVaultWallet
let chain: FakeChain
let yk: MockYubiKey
let scope: { identityKey: string; chain: 'test' }
const tagger = (m: VaultPqcMeta) => computeVaultPqcMetaTag(w as any, ADMIN, m, scope)
const metaKey = () => `vault_pqc_meta_v1_test_${scope.identityKey}`
const tagKey = () => `vault_pqc_meta_authority_tag_v1_test_${scope.identityKey}`

async function wotsHashOf(g: number, i: number): Promise<string> {
  const salt = Utils.toHex(await deriveSalt(w as any, ADMIN, await deriveVaultId(w as any, ADMIN, g), i))
  yk.insertKey('K1')
  const m = await yk.otpChallenge('K1', salt)
  return Utils.toHex(PostQuantumWallet.wotsPublicKeyHash(wotsKeysFromM(m).publicKey))
}

/** A Vault of generation 1 with keys K1 and K2, as a setup stores it. */
async function setupVault(poolSize = 5): Promise<VaultPqcMeta> {
  const vaultId = await deriveVaultId(w as any, ADMIN, 1)
  yk.insertKey('K1')
  const check = await yk.otpChallenge('K1', checkChallenge(vaultId))
  const pool = []
  for (let i = 0; i < poolSize; i++) pool.push({ index: i, wotsPublicKeyHash: await wotsHashOf(1, i) })
  const meta: VaultPqcMeta = {
    v: 1,
    vaultId,
    generation: 1,
    createdAt: CREATED_AT,
    keys: [
      { serial: 'K1', nickname: 'one', enrolledAt: 1 },
      { serial: 'K2', nickname: 'two', enrolledAt: 2 }
    ],
    check,
    nextIndex: poolSize,
    pool
  }
  await vaultPqcStore.createMeta(vaultPqcStore.captureScopeToken(), meta, tagger)
  return meta
}

const storedMeta = async () => (await vaultPqcStore.getMeta()) as VaultPqcMeta
const authentic = async () =>
  verifyVaultPqcMetaTag(w as any, ADMIN, await storedMeta(), scope, await vaultPqcStore.getMetaTag())

/** One tap of K1 rebuilds the meta from chain. */
async function recover() {
  yk.insertKey('K1')
  return verifyRecoveredVaultPqc(w, ADMIN, 'Check', { scanRetry: NO_WAIT })
}

async function ecdsaPkHash(i: number): Promise<number[]> {
  const { publicKey } = await w.crypto.getPublicKey({
    protocolID: [...VAULT_PQC_KEY_PROTOCOL],
    keyID: `1-${i}`,
    counterparty: 'self'
  })
  return Hash.hash160(Utils.toArray(publicKey, 'hex') as number[])
}

async function markerFor(i: number): Promise<string> {
  const { publicKey } = await w.crypto.getPublicKey({
    protocolID: [...VAULT_PQC_MARKER_PROTOCOL],
    keyID: markerKeyId('test', 1, i),
    counterparty: 'self'
  })
  return new P2PKH().lock(PublicKey.fromString(publicKey).toAddress()).toHex()
}

/** A held or in-flight Post-quantum action row, as listActions reports it. */
function actionRow(status: string, kind: 'vault-deposit' | 'vault-withdraw' | null) {
  return {
    ...(status === 'unsigned' ? {} : { txid: 'f1'.repeat(32) }),
    reference: `ref-${status}`,
    status,
    labels: ['vault', ...(kind ? [kind] : []), 'vault-pqc']
  }
}
const listing = (...rows: object[]) =>
  jest.spyOn(w, 'listActions').mockResolvedValue({ actions: rows as never, totalActions: rows.length })

beforeEach(async () => {
  ;(isVaultPqcAvailable as jest.Mock).mockReturnValue(true)
  ;(SecureStore as any).__clear()
  await AsyncStorage.clear()
  jest.clearAllMocks()
  chain = new FakeChain()
  w = new FakeVaultWallet(PRIMARY, chain)
  const { publicKey } = await w.crypto.getPublicKey({ identityKey: true })
  scope = { identityKey: publicKey, chain: 'test' }
  vaultPqcStore.configureScope(scope)
  setVaultChainLookup(fakeChainLookup(chain))
  yk = new MockYubiKey()
  yk.presetOtpSlots('K1', SECRET_1, SECRET_2)
  yk.presetOtpSlots('K2', SECRET_1, SECRET_2)
  setMockDriver(yk)
})
afterEach(() => {
  setMockDriver(null)
  setVaultChainLookup(null)
  vaultPqcStore.clearScope()
  vaultStore.clearScope()
})

describe('forgetVaultPqcSetup', () => {
  test('removes the meta, its tag and its serials; the basket and every wallet action stay', async () => {
    await setupVault()
    const deposit = await depositToVaultPqc(w, ADMIN, 200_000)
    const calls = (['createAction', 'signAction', 'abortAction', 'relinquishOutput', 'internalizeAction'] as const).map(
      name => jest.spyOn(w, name)
    )

    expect(await forgetVaultPqcSetup(w, ADMIN)).toEqual({ forgotten: true, serials: ['K1', 'K2'] })

    expect(await SecureStore.getItemAsync(metaKey())).toBeNull()
    expect(await SecureStore.getItemAsync(tagKey())).toBeNull()
    expect(await vaultPqcStore.getMeta()).toBeNull()
    expect(await vaultPqcSerialRegistry.has('K1')).toBe(false)
    expect(await vaultPqcSerialRegistry.has('K2')).toBe(false)
    expect(w.localVaultPqcOutpoints()).toEqual([`${deposit.txid}.0`])
    for (const call of calls) expect(call).not.toHaveBeenCalled()
  })

  test('keeps a serial that another record registered', async () => {
    await setupVault()
    await vaultPqcSerialRegistry.record('OTHER')
    await forgetVaultPqcSetup(w, ADMIN)
    expect(await vaultPqcSerialRegistry.has('OTHER')).toBe(true)
  })

  test('does not touch the R1Comb stores', async () => {
    await setupVault()
    const r1cMeta = `vault_meta_v6_test_${scope.identityKey}`
    const r1cTag = `vault_meta_authority_tag_v1_test_${scope.identityKey}`
    await SecureStore.setItemAsync(r1cMeta, '{"r1comb":"meta"}')
    await SecureStore.setItemAsync(r1cTag, 'r1comb-tag')
    await AsyncStorage.setItem('vault_enrolled_serial_registry_v1', '["K1","K9"]')
    const r1cScope = jest.spyOn(vaultStore, 'clearScope')
    const before = Object.fromEntries(
      await Promise.all(
        (await AsyncStorage.getAllKeys())
          .filter(k => !k.startsWith('vault_pqc_'))
          .map(async k => [k, await AsyncStorage.getItem(k)] as const)
      )
    )

    await forgetVaultPqcSetup(w, ADMIN)

    expect(await SecureStore.getItemAsync(r1cMeta)).toBe('{"r1comb":"meta"}')
    expect(await SecureStore.getItemAsync(r1cTag)).toBe('r1comb-tag')
    for (const [k, v] of Object.entries(before)) expect(await AsyncStorage.getItem(k)).toBe(v)
    expect(await AsyncStorage.getItem('vault_enrolled_serial_registry_v1')).toBe('["K1","K9"]')
    const deleted = (SecureStore.deleteItemAsync as jest.Mock).mock.calls.map(([k]) => k).sort()
    expect(deleted).toEqual([tagKey(), metaKey()].sort())
    expect(r1cScope).not.toHaveBeenCalled()
    r1cScope.mockRestore()
  })

  test.each([
    ['an unsigned deposit', actionRow('unsigned', 'vault-deposit'), { held: 1, inFlight: 0 }],
    ['a signed, unsent deposit', actionRow('nosend', 'vault-deposit'), { held: 1, inFlight: 0 }],
    ['an unsigned withdrawal', actionRow('unsigned', 'vault-withdraw'), { held: 1, inFlight: 0 }],
    ['a signed, unsent withdrawal', actionRow('nosend', 'vault-withdraw'), { held: 1, inFlight: 0 }],
    ['an unprocessed action', actionRow('unprocessed', 'vault-withdraw'), { held: 1, inFlight: 0 }],
    ['a held action of an unknown kind', actionRow('nonfinal', null), { held: 1, inFlight: 0 }],
    ['a deposit being sent', actionRow('sending', 'vault-deposit'), { held: 0, inFlight: 1 }],
    ['an unconfirmed withdrawal', actionRow('unproven', 'vault-withdraw'), { held: 0, inFlight: 1 }]
  ])('refuses (action-pending) while %s is pending, and changes nothing', async (_name, row, details) => {
    const meta = await setupVault()
    const tag = await vaultPqcStore.getMetaTag()
    listing(row)

    await expect(forgetVaultPqcSetup(w, ADMIN)).rejects.toMatchObject({ code: 'action-pending', details })

    expect(await vaultPqcStore.getMeta()).toEqual(meta)
    expect(await vaultPqcStore.getMetaTag()).toBe(tag)
    expect(await vaultPqcSerialRegistry.has('K1')).toBe(true)
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
  })

  test('settled actions and a recovered output that waits for its proof do not block', async () => {
    await setupVault()
    listing(
      actionRow('completed', 'vault-deposit'),
      actionRow('failed', 'vault-withdraw'),
      // What the recovery scan internalized: not a transfer of this wallet.
      actionRow('unproven', null)
    )
    expect((await forgetVaultPqcSetup(w, ADMIN)).forgotten).toBe(true)
  })

  test('refuses when the wallet cannot list its actions', async () => {
    await setupVault()
    ;(w as any).listActions = undefined
    await expect(forgetVaultPqcSetup(w, ADMIN)).rejects.toMatchObject({ code: 'no-transaction' })
    expect(await vaultPqcStore.isEnrolled()).toBe(true)
  })

  test('forgets a corrupt record, and the serials it can still read', async () => {
    await setupVault()
    await SecureStore.setItemAsync(metaKey(), '{nope')
    await expect(vaultPqcStore.getMeta()).rejects.toMatchObject({ code: 'template-invalid' })
    expect(await forgetVaultPqcSetup(w, ADMIN)).toEqual({ forgotten: true, serials: [] })
    expect(await vaultPqcStore.getMeta()).toBeNull()

    await setupVault()
    // Valid JSON, not a valid meta (no pool): the key list is still readable.
    await SecureStore.setItemAsync(metaKey(), JSON.stringify({ v: 1, keys: [{ serial: 'K1' }, { serial: 7 }, 'x'] }))
    expect(await forgetVaultPqcSetup(w, ADMIN)).toEqual({ forgotten: true, serials: ['K1'] })
    expect(await vaultPqcSerialRegistry.has('K1')).toBe(false)
    expect(await vaultPqcSerialRegistry.has('K2')).toBe(true)
  })

  test('forgets a tag left without a meta', async () => {
    await SecureStore.setItemAsync(tagKey(), 'stale')
    expect(await forgetVaultPqcSetup(w, ADMIN)).toEqual({ forgotten: true, serials: [] })
    expect(await SecureStore.getItemAsync(tagKey())).toBeNull()
  })

  test('with nothing stored it changes nothing', async () => {
    expect(await forgetVaultPqcSetup(w, ADMIN)).toEqual({ forgotten: false, serials: [] })
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
  })

  test('switched off: allowed when a record exists (even a corrupt one), refused when none does', async () => {
    ;(isVaultPqcAvailable as jest.Mock).mockReturnValue(false)
    await expect(forgetVaultPqcSetup(w, ADMIN)).rejects.toMatchObject({ code: 'not-released' })

    ;(isVaultPqcAvailable as jest.Mock).mockReturnValue(true)
    await setupVault()
    ;(isVaultPqcAvailable as jest.Mock).mockReturnValue(false)
    await SecureStore.setItemAsync(metaKey(), '{nope')
    expect((await forgetVaultPqcSetup(w, ADMIN)).forgotten).toBe(true)
  })

  test('a registry that cannot be written keeps the record, so forget can run again', async () => {
    const meta = await setupVault()
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const write = jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('disk full'))

    await expect(forgetVaultPqcSetup(w, ADMIN)).rejects.toThrow(/key registry/)
    expect(await vaultPqcStore.getMeta()).toEqual(meta)
    expect(await vaultPqcSerialRegistry.has('K1')).toBe(true)

    write.mockRestore()
    expect(await forgetVaultPqcSetup(w, ADMIN)).toEqual({ forgotten: true, serials: ['K1', 'K2'] })
    expect(await vaultPqcSerialRegistry.has('K1')).toBe(false)
    warn.mockRestore()
  })

  test('refuses after a wallet switch and leaves the new scope alone', async () => {
    await setupVault()
    const real = w.listActions.bind(w)
    jest.spyOn(w, 'listActions').mockImplementation(async () => {
      vaultPqcStore.configureScope({ ...scope, identityKey: '02' + 'ab'.repeat(32) })
      return real()
    })
    await expect(forgetVaultPqcSetup(w, ADMIN)).rejects.toMatchObject({ code: 'scope-changed' })
    expect(await SecureStore.getItemAsync(metaKey())).not.toBeNull()
  })

  test('waits for a running Post-quantum operation', async () => {
    await setupVault()
    let open!: () => void
    const other = withVaultMutation(() => new Promise<void>(resolve => (open = resolve)))
    const forgetting = forgetVaultPqcSetup(w, ADMIN)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled()
    expect(await vaultPqcStore.isEnrolled()).toBe(true)
    open()
    await other
    expect((await forgetting).forgotten).toBe(true)
  })
})

describe('stuck states end in a working Vault after forget and recovery', () => {
  test('a crash between the meta write and the tag write: refused everywhere, then forget + recovery', async () => {
    await setupVault()
    const first = await depositToVaultPqc(w, ADMIN, 400_000)
    // The app dies after the meta is stored and before its tag is: the next
    // deposit's pool take writes the meta, and the tag write never lands.
    const realSet = (SecureStore.setItemAsync as jest.Mock).getMockImplementation()!
    ;(SecureStore.setItemAsync as jest.Mock).mockImplementation(async (k: string, v: string) => {
      if (k === tagKey()) throw new Error('process killed')
      return realSet(k, v)
    })
    const create = jest.spyOn(w, 'createAction')
    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toThrow('process killed')
    ;(SecureStore.setItemAsync as jest.Mock).mockImplementation(realSet)
    expect(create).not.toHaveBeenCalled()
    create.mockRestore()

    // The stored meta is the new one, the tag the old one: it fails closed.
    expect((await storedMeta()).pool.map(p => p.index)).toEqual([2, 3, 4])
    expect(await authentic()).toBe(false)
    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'template-invalid' })
    await expect(refillVaultPqcPool(w, ADMIN, 'Refill')).rejects.toMatchObject({ code: 'template-invalid' })
    yk.insertKey('K1')
    await expect(withdrawFromVaultPqc(w, ADMIN, 150_000, 'Withdraw')).rejects.toMatchObject({
      code: 'template-invalid'
    })
    // Neither recovery nor a new setup can replace it while it is stored.
    await expect(recover()).rejects.toMatchObject({ code: 'pqc-exists' })
    await expect(
      setupVaultPqc(w as any, ADMIN, [
        { serial: 'K1', nickname: 'one', overwriteSlot2: true },
        { serial: 'K2', nickname: 'two', overwriteSlot2: true }
      ])
    ).rejects.toMatchObject({ code: 'pqc-exists' })

    expect((await forgetVaultPqcSetup(w, ADMIN)).forgotten).toBe(true)
    const recovered = await recover()

    expect(recovered.outputs.map(o => [o.txid, o.index, o.verified])).toEqual([[first.txid, 0, true]])
    expect(await authentic()).toBe(true)
    expect((await storedMeta()).pool).toHaveLength(20)
    const next = await depositToVaultPqc(w, ADMIN, 200_000)
    expect(next.index).toBeGreaterThanOrEqual(1)
    yk.insertKey('K1')
    const partial = await withdrawFromVaultPqc(w, ADMIN, 150_000, 'Withdraw')
    expect(chain.tx(partial.txid)).toBeDefined()
    expect(await refillVaultPqcPool(w, ADMIN, 'Refill')).toBeGreaterThanOrEqual(0)
    yk.insertKey('K1')
    await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    expect(w.localVaultPqcOutpoints()).toEqual([])
  })

  test("a stranger's copy in the basket under an unauthenticated meta: withdraw-all sticks, then forget + recovery", async () => {
    await setupVault()
    const real = await depositToVaultPqc(w, ADMIN, 200_000)
    // Anyone can pay a larger copy to index 0's published marker, with this
    // wallet's ECDSA half and another WOTS+ half. A scan takes it in.
    const foreign = new PostQuantumWallet().lock(await ecdsaPkHash(0), Array(20).fill(9))
    const copyTxid = chain.publish(
      new Transaction(
        1,
        [],
        [
          { satoshis: 300_000, lockingScript: LockingScript.fromBinary(foreign.toBinary()) },
          { satoshis: 1, lockingScript: LockingScript.fromHex(await markerFor(0)) }
        ],
        0
      )
    )
    await scanVaultPqc(w, ADMIN, fakeChainLookup(chain), 'test', undefined, NO_WAIT)
    expect(w.localVaultPqcOutpoints()).toEqual([`${copyTxid}.0`, `${real.txid}.0`].sort())
    await SecureStore.setItemAsync(tagKey(), 'stale-tag')

    // The tap proves the copy foreign, but an unauthenticated meta may not
    // set it aside, so every attempt ends the same way.
    for (let attempt = 0; attempt < 2; attempt++) {
      yk.insertKey('K1')
      await expect(withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')).rejects.toMatchObject({
        code: 'pqc-foreign-output'
      })
      expect(w.localVaultPqcOutpoints()).toContain(`${copyTxid}.0`)
    }

    await forgetVaultPqcSetup(w, ADMIN)
    const recovered = await recover()

    expect(recovered.outputs.map(o => o.txid)).toEqual([real.txid])
    expect(recovered.excluded.map(o => o.txid)).toEqual([copyTxid])
    expect(w.localVaultPqcOutpoints()).toEqual([`${real.txid}.0`])
    yk.insertKey('K1')
    const spent = await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    expect(chain.isSpent(real.txid, 0)).toBe('spent')
    expect(chain.tx(spent.txid)).toBeDefined()
    expect(w.localVaultPqcOutpoints()).toEqual([])
  })

  test('a basket output whose index the meta still offers: every withdrawal refuses, then forget + recovery', async () => {
    const original = await setupVault()
    const deposit = await depositToVaultPqc(w, ADMIN, 200_000)
    // The record is out of step: index 0 is locked on chain and still in the pool.
    const token = vaultPqcStore.captureScopeToken()
    await vaultPqcStore.clear(token)
    await vaultPqcStore.createMeta(token, original, tagger)
    expect(await authentic()).toBe(true)
    for (const amount of ['all', 150_000] as const) {
      yk.insertKey('K1')
      await expect(withdrawFromVaultPqc(w, ADMIN, amount, 'Withdraw')).rejects.toMatchObject({
        code: 'template-invalid'
      })
    }

    await forgetVaultPqcSetup(w, ADMIN)
    const recovered = await recover()

    expect(recovered.meta.pool.map(p => p.index)).not.toContain(0)
    expect(recovered.meta.nextIndex).toBe(21)
    yk.insertKey('K1')
    await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    expect(chain.isSpent(deposit.txid, 0)).toBe('spent')
  })

  test('empty it and set up a new one: forget frees the keys and setup takes the next generation', async () => {
    await setupVault()
    await depositToVaultPqc(w, ADMIN, 200_000)
    yk.insertKey('K1')
    await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    const keys = [
      { serial: 'K1', nickname: 'one', overwriteSlot2: true },
      { serial: 'K2', nickname: 'two', overwriteSlot2: true }
    ]
    const present = (e: { type: string; pending?: string[] }) => {
      if (e.type === 'tap') yk.insertKey(e.pending![0])
    }
    const setup = () => setupVaultPqc(w as any, ADMIN, keys, present as never, { scanRetry: NO_WAIT })
    await expect(setup()).rejects.toMatchObject({ code: 'pqc-exists' })

    expect(await forgetVaultPqcSetup(w, ADMIN)).toEqual({ forgotten: true, serials: ['K1', 'K2'] })

    // Nothing is left on chain to recover, and the keys are free again.
    await expect(recover()).rejects.toMatchObject({ code: 'vault-empty' })
    const meta = await setup()
    expect(meta.generation).toBe(2)
    expect(meta.keys.map(k => k.serial)).toEqual(['K1', 'K2'])
    expect(await authentic()).toBe(true)
    const deposit = await depositToVaultPqc(w, ADMIN, 200_000)
    yk.insertKey('K2')
    await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    expect(chain.isSpent(deposit.txid, 0)).toBe('spent')
  })

  test('a never-signed held deposit under an unauthenticated meta: resolve it, then forget + recovery', async () => {
    await setupVault()
    const deposit = await depositToVaultPqc(w, ADMIN, 200_000)
    await SecureStore.setItemAsync(tagKey(), 'stale-tag')
    const listed = listing(actionRow('unsigned', 'vault-deposit'))
    const abort = jest.spyOn(w, 'abortAction')

    // Forget never leaves a held deposit behind for a rebuilt record...
    await expect(forgetVaultPqcSetup(w, ADMIN)).rejects.toMatchObject({ code: 'action-pending' })
    // ...and the resolver can clear a never-signed one without the record.
    expect(await resolveHeldVaultPqcDeposit(w, ADMIN)).toEqual({ kind: 'aborted', indices: [] })
    expect(abort).toHaveBeenCalledWith({ reference: 'ref-unsigned' }, ADMIN)
    listed.mockResolvedValue({ actions: [], totalActions: 0 })

    await forgetVaultPqcSetup(w, ADMIN)
    const recovered = await recover()
    expect(recovered.outputs.map(o => o.txid)).toEqual([deposit.txid])
    expect((await depositToVaultPqc(w, ADMIN, 200_000)).index).toBeGreaterThanOrEqual(1)
  })

  test('without forget, the registry alone keeps the keys out of a new setup', async () => {
    await setupVault()
    const token = vaultPqcStore.captureScopeToken()
    await vaultPqcStore.clear(token)
    await expect(
      setupVaultPqc(w as any, ADMIN, [
        { serial: 'K1', nickname: 'one', overwriteSlot2: true },
        { serial: 'K2', nickname: 'two', overwriteSlot2: true }
      ])
    ).rejects.toMatchObject({ code: 'key-already-enrolled' })
  })
})
