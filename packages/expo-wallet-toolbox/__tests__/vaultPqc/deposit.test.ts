/**
 * Post-quantum Vault deposit: gates, pool index use, the two pinned outputs
 * (vault lock_i + marker), and the pool index rule (returned before the
 * broadcast attempt, kept after it). Runs against FakeVaultWallet, whose
 * signable transactions are real @bsv/sdk Transactions.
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
  isVaultAvailable: jest.fn(() => true)
}))
jest.mock('../../core/backup/preference', () => ({
  isBackupPushEnabled: jest.fn(async () => true)
}))

import * as SecureStore from 'expo-secure-store'
import { Hash, LockingScript, P2PKH, PublicKey, Transaction, Utils } from '@bsv/sdk'
import { isBackupPushEnabled } from '../../core/backup/preference'
import { getBackupUrl, isVaultAvailable, isVaultEnabled } from '../../core/toolboxConfig'
import { VAULT_DEPOSIT_MIN } from '../../core/services/vault/transfers'
import { VaultError } from '../../core/services/vault/types'
import { FakeChain, FakeVaultWallet } from '../vault/testSupport/fakeVaultChain'
import { depositToVaultPqc, VAULT_PQC_BASKET } from '../../core/services/vaultPqc/deposit'
import {
  markerKeyId,
  VAULT_PQC_KEY_PROTOCOL,
  VAULT_PQC_MARKER_PROTOCOL,
  wotsKeysFromM
} from '../../core/services/vaultPqc/derive'
import { computeVaultPqcMetaTag } from '../../core/services/vaultPqc/metaAuthority'
import { vaultPqcStore, type VaultPqcMeta } from '../../core/services/vaultPqc/store'
import { PostQuantumWallet, VAULT_PQC_LOCK_LEN } from '../../core/services/vaultPqc/template'

const ADMIN = 'admin.test'
const PRIMARY = Array.from({ length: 32 }, (_, k) => (k * 13 + 5) & 0xff)
const GENERATION = 1
const CREATED_AT = 1_700_000_000_000
const POOL = 3

/** A fixed 40-byte OTP response per index, standing in for the key's m_i. */
const mFor = (i: number): string => Utils.toHex(Array.from({ length: 40 }, (_, k) => (k * 7 + i * 31 + 3) & 0xff))
const wotsHashFor = (i: number): string =>
  Utils.toHex(Array.from(PostQuantumWallet.wotsPublicKeyHash(wotsKeysFromM(mFor(i)).publicKey)))

let w: FakeVaultWallet
let scope: { identityKey: string; chain: 'test' }
const tagger = (m: VaultPqcMeta) => computeVaultPqcMetaTag(w as any, ADMIN, m, scope)

function makeMeta(): VaultPqcMeta {
  return {
    v: 1,
    vaultId: 'cd'.repeat(32),
    generation: GENERATION,
    createdAt: CREATED_AT,
    keys: [
      { serial: 'K1', nickname: 'one', enrolledAt: 1 },
      { serial: 'K2', nickname: 'two', enrolledAt: 2 }
    ],
    check: 'ef'.repeat(40),
    nextIndex: POOL,
    pool: Array.from({ length: POOL }, (_, i) => ({ index: i, wotsPublicKeyHash: wotsHashFor(i) }))
  }
}

async function seedMeta(meta: VaultPqcMeta = makeMeta()): Promise<void> {
  await vaultPqcStore.writeMeta(vaultPqcStore.captureScopeToken(), meta, tagger)
}

async function poolIndices(): Promise<number[]> {
  return ((await vaultPqcStore.getMeta()) as VaultPqcMeta).pool.map(p => p.index)
}

async function expectedLock(i: number): Promise<string> {
  const { publicKey } = await w.crypto.getPublicKey({
    protocolID: [...VAULT_PQC_KEY_PROTOCOL],
    keyID: `${GENERATION}-${i}`,
    counterparty: 'self'
  })
  const lock = new PostQuantumWallet().lock(
    Hash.hash160(Utils.toArray(publicKey, 'hex') as number[]),
    Utils.toArray(wotsHashFor(i), 'hex') as number[]
  )
  return LockingScript.fromBinary(lock.toBinary()).toHex()
}

async function expectedMarker(i: number): Promise<string> {
  const { publicKey } = await w.crypto.getPublicKey({
    protocolID: [...VAULT_PQC_MARKER_PROTOCOL],
    keyID: markerKeyId('test', GENERATION, i),
    counterparty: 'self'
  })
  return new P2PKH().lock(PublicKey.fromString(publicKey).toAddress()).toHex()
}

/** createAction calls that build a transaction (not the sendWith release). */
const buildCalls = (spy: jest.SpyInstance) => spy.mock.calls.filter(([args]) => !(args as any)?.options?.sendWith)

beforeEach(async () => {
  ;(SecureStore as any).__clear()
  jest.clearAllMocks()
  ;(isVaultEnabled as jest.Mock).mockReturnValue(true)
  ;(isVaultAvailable as jest.Mock).mockReturnValue(true)
  ;(getBackupUrl as jest.Mock).mockReturnValue('https://backup.example')
  ;(isBackupPushEnabled as jest.Mock).mockResolvedValue(true)
  w = new FakeVaultWallet(PRIMARY, new FakeChain())
  const { publicKey } = await w.crypto.getPublicKey({ identityKey: true })
  scope = { identityKey: publicKey, chain: 'test' }
  vaultPqcStore.configureScope(scope)
})
afterEach(() => vaultPqcStore.clearScope())

describe('depositToVaultPqc', () => {
  test('creates the vault and marker outputs from pool index 0', async () => {
    await seedMeta()
    const create = jest.spyOn(w, 'createAction')
    const sign = jest.spyOn(w, 'signAction')

    const result = await depositToVaultPqc(w, ADMIN, 250_000)

    expect(result.index).toBe(0)
    expect(await poolIndices()).toEqual([1, 2])
    const [args] = buildCalls(create)[0] as [any]
    expect(args.version).toBe(1)
    expect(args.labels).toEqual(['vault', 'vault-deposit'])
    expect(args.options).toEqual({ randomizeOutputs: false, noSend: true, signAndProcess: false })
    expect(args.outputs).toHaveLength(2)
    const [vault, marker] = args.outputs
    expect(vault.satoshis).toBe(250_000)
    expect(vault.lockingScript).toBe(await expectedLock(0))
    expect(vault.lockingScript.length / 2).toBe(VAULT_PQC_LOCK_LEN)
    expect(vault.basket).toBe('admin vault pqc')
    expect(VAULT_PQC_BASKET).toBe('admin vault pqc')
    expect(vault.tags).toEqual(['vault'])
    expect(JSON.parse(vault.customInstructions)).toEqual({
      v: 1,
      type: 'PQC',
      generation: GENERATION,
      index: 0,
      createdAt: CREATED_AT
    })
    expect(marker.satoshis).toBe(1)
    expect(marker.lockingScript).toBe(await expectedMarker(0))
    expect(marker.basket).toBeUndefined()

    expect(sign).toHaveBeenCalledWith(expect.objectContaining({ spends: {}, options: { noSend: true } }), ADMIN)
    const release = create.mock.calls.find(([a]) => (a as any)?.options?.sendWith)![0] as any
    expect(release.options.sendWith).toEqual([result.txid])
    // The broadcast transaction carries both outputs at 0 and 1.
    const tx = Transaction.fromAtomicBEEF((await sign.mock.results[0].value).tx)
    expect(tx.id('hex')).toBe(result.txid)
    expect(tx.outputs[0].lockingScript.toHex()).toBe(vault.lockingScript)
    expect(tx.outputs[1].lockingScript.toHex()).toBe(marker.lockingScript)

    // The next deposit takes the next index.
    expect((await depositToVaultPqc(w, ADMIN, 100_000)).index).toBe(1)
    expect(await poolIndices()).toEqual([2])
  })

  test('returns the index when createAction fails', async () => {
    await seedMeta()
    const real = w.createAction.bind(w)
    const create = jest.spyOn(w, 'createAction').mockRejectedValueOnce(new Error('insufficient funds'))
    const abort = jest.spyOn(w, 'abortAction')

    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toThrow('insufficient funds')
    expect(await poolIndices()).toEqual([0, 1, 2])
    expect(abort).not.toHaveBeenCalled()

    create.mockImplementation(real)
    expect((await depositToVaultPqc(w, ADMIN, 200_000)).index).toBe(0)
  })

  test('refuses with an empty pool before any createAction', async () => {
    await seedMeta({ ...makeMeta(), pool: [] })
    const create = jest.spyOn(w, 'createAction')

    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'pqc-pool-empty' })
    expect(create).not.toHaveBeenCalled()
  })

  test('refuses a wallet that changes the vault output script before signing', async () => {
    await seedMeta()
    const real = w.createAction.bind(w)
    const other = await expectedLock(1)
    jest
      .spyOn(w, 'createAction')
      .mockImplementation(async (args: any) =>
        args?.options?.sendWith
          ? real(args)
          : real({ ...args, outputs: [{ ...args.outputs[0], lockingScript: other }, ...args.outputs.slice(1)] })
      )
    const sign = jest.spyOn(w, 'signAction')
    const abort = jest.spyOn(w, 'abortAction')

    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'no-transaction' })
    expect(sign).not.toHaveBeenCalled()
    expect(abort).toHaveBeenCalledWith({ reference: 'ref-1' }, ADMIN)
    expect(await poolIndices()).toEqual([0, 1, 2])
  })

  test('keeps the index used once the broadcast was attempted', async () => {
    await seedMeta()
    const real = w.createAction.bind(w)
    jest
      .spyOn(w, 'createAction')
      .mockImplementation(async (args: any) =>
        args?.options?.sendWith ? Promise.reject(new Error('network down')) : real(args)
      )
    const abort = jest.spyOn(w, 'abortAction')

    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toThrow('network down')
    expect(abort).not.toHaveBeenCalled()
    expect(await poolIndices()).toEqual([1, 2])
  })

  test('refuses below VAULT_DEPOSIT_MIN without touching the pool', async () => {
    await seedMeta()
    const create = jest.spyOn(w, 'createAction')

    await expect(depositToVaultPqc(w, ADMIN, VAULT_DEPOSIT_MIN - 1)).rejects.toMatchObject({ code: 'below-dust' })
    expect(create).not.toHaveBeenCalled()
    expect(await poolIndices()).toEqual([0, 1, 2])
  })

  test('refuses a meta whose authority tag does not verify', async () => {
    await seedMeta()
    const token = vaultPqcStore.captureScopeToken()
    // A storage-only writer swaps the pool hash without the wallet root.
    const forged = {
      ...makeMeta(),
      pool: [{ index: 0, wotsPublicKeyHash: '11'.repeat(20) }, ...makeMeta().pool.slice(1)]
    }
    await SecureStore.setItemAsync(token.storageKey, JSON.stringify(forged))
    const create = jest.spyOn(w, 'createAction')

    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'template-invalid' })
    expect(create).not.toHaveBeenCalled()
    expect(await poolIndices()).toEqual([0, 1, 2])
  })

  test('refuses when the taken pool entry is not the authenticated one', async () => {
    await seedMeta()
    const take = jest
      .spyOn(vaultPqcStore, 'takePoolEntry')
      .mockResolvedValueOnce({ index: 0, wotsPublicKeyHash: '11'.repeat(20) })
    const create = jest.spyOn(w, 'createAction')
    try {
      await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'template-invalid' })
      expect(create).not.toHaveBeenCalled()
    } finally {
      take.mockRestore()
    }
  })

  test('refuses without a Post-quantum Vault', async () => {
    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'pqc-not-enrolled' })
  })

  test('applies the release, mainnet, online and backup gates before the pool', async () => {
    await seedMeta()
    const create = jest.spyOn(w, 'createAction')

    ;(isVaultEnabled as jest.Mock).mockReturnValueOnce(false)
    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'not-released' })
    ;(isVaultAvailable as jest.Mock).mockReturnValueOnce(false)
    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'not-on-mainnet' })
    expect(isVaultAvailable).toHaveBeenLastCalledWith('test', 0)

    await expect(depositToVaultPqc(w, ADMIN, 200_000, { isOnline: async () => false })).rejects.toMatchObject({
      code: 'requires-online'
    })
    ;(isBackupPushEnabled as jest.Mock).mockResolvedValueOnce(false)
    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'backup-off' })

    expect(create).not.toHaveBeenCalled()
    expect(await poolIndices()).toEqual([0, 1, 2])
  })

  test('refuses a profile other than 0', async () => {
    vaultPqcStore.configureScope({ ...scope, profileIndex: 1 })
    await seedMeta()
    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toBeInstanceOf(VaultError)
    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'not-released' })
  })
})
