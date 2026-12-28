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
  isVaultAvailable: jest.fn(() => true),
  isVaultPqcAvailable: jest.fn(() => true)
}))
jest.mock('../../core/backup/preference', () => ({
  isBackupPushEnabled: jest.fn(async () => true)
}))

import * as SecureStore from 'expo-secure-store'
import { Hash, LockingScript, P2PKH, PublicKey, Transaction, Utils } from '@bsv/sdk'
import { isBackupPushEnabled } from '../../core/backup/preference'
import { getBackupUrl, isVaultAvailable, isVaultEnabled } from '../../core/toolboxConfig'
import { VAULT_DEPOSIT_MIN } from '../../core/services/vault/transfers'
import { setVaultChainLookup } from '../../core/services/vault/markerLookup'
import { FakeChain, fakeChainLookup, FakeVaultWallet } from '../vault/testSupport/fakeVaultChain'
import { depositToVaultPqc, resolveHeldVaultPqcDeposit, VAULT_PQC_BASKET } from '../../core/services/vaultPqc/deposit'
import {
  markerKeyId,
  VAULT_PQC_KEY_PROTOCOL,
  VAULT_PQC_MARKER_PROTOCOL,
  wotsKeysFromM
} from '../../core/services/vaultPqc/derive'
import { computeVaultPqcMetaTag, verifyVaultPqcMetaTag } from '../../core/services/vaultPqc/metaAuthority'
import { vaultPqcStore, type VaultPqcMeta } from '../../core/services/vaultPqc/store'
import { VAULT_PQC_LOCK_LEN, WotsPlusRfc8391 } from '../../core/services/vaultPqc/template'

const ADMIN = 'admin.test'
const PRIMARY = Array.from({ length: 32 }, (_, k) => (k * 13 + 5) & 0xff)
const GENERATION = 1
const CREATED_AT = 1_700_000_000_000
const POOL = 3

/** A fixed 40-byte OTP response per index, standing in for the key's m_i. */
const mFor = (i: number): string => Utils.toHex(Array.from({ length: 40 }, (_, k) => (k * 7 + i * 31 + 3) & 0xff))
const wotsHashFor = (i: number): string =>
  Utils.toHex(Array.from(WotsPlusRfc8391.wotsPublicKeyHash(wotsKeysFromM(mFor(i)).publicKey)))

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

const META_KEY = () => `vault_pqc_meta_v1_test_${scope.identityKey}`
const TAG_KEY = () => `vault_pqc_meta_authority_tag_v1_test_${scope.identityKey}`

async function seedMeta(meta: VaultPqcMeta = makeMeta()): Promise<void> {
  await vaultPqcStore.createMeta(vaultPqcStore.captureScopeToken(), meta, tagger)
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
  const lock = new WotsPlusRfc8391().lock(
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

/** A held deposit action as listActions reports it, built like
 * depositToVaultPqc builds one for pool index `i`. `lockIndex` lets a test
 * put another index's lock (wrong ECDSA half) under index `i`. */
async function heldAction(status: 'unsigned' | 'nosend', i: number, lockIndex = i, txid = 'f1'.repeat(32)) {
  return {
    ...(status === 'unsigned' ? {} : { txid }),
    reference: `held-${status}-${i}-${txid.slice(0, 4)}`,
    status,
    labels: ['vault', 'vault-deposit', 'vault-pqc'],
    inputs: [
      {
        sourceOutpoint: `${'f2'.repeat(32)}.0`,
        sourceSatoshis: 300_000,
        sourceLockingScript: new P2PKH().lock(Utils.toArray('f3'.repeat(20), 'hex')).toHex()
      }
    ],
    outputs: [
      {
        satoshis: 250_000,
        spendable: true,
        customInstructions: JSON.stringify({
          v: 1,
          type: 'PQC',
          generation: GENERATION,
          index: i,
          createdAt: CREATED_AT
        }),
        lockingScript: await expectedLock(lockIndex),
        outputIndex: 0,
        basket: 'admin vault pqc'
      },
      { satoshis: 1, spendable: true, lockingScript: await expectedMarker(i), outputIndex: 1, basket: '' },
      {
        satoshis: 49_000,
        spendable: true,
        lockingScript: new P2PKH().lock(Utils.toArray('f4'.repeat(20), 'hex')).toHex(),
        outputIndex: 2,
        basket: 'default'
      }
    ]
  }
}

/** Take index 0 as a deposit does, leaving the pool at [1, 2]. */
async function takeIndexZero(): Promise<void> {
  const token = vaultPqcStore.captureScopeToken()
  await vaultPqcStore.takePoolEntry(token, (await vaultPqcStore.getMeta(token))!, tagger)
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
  const chain = new FakeChain()
  setVaultChainLookup(fakeChainLookup(chain))
  w = new FakeVaultWallet(PRIMARY, chain)
  const { publicKey } = await w.crypto.getPublicKey({ identityKey: true })
  scope = { identityKey: publicKey, chain: 'test' }
  vaultPqcStore.configureScope(scope)
})
afterEach(() => {
  setVaultChainLookup(null)
  vaultPqcStore.clearScope()
})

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
    expect(args.labels).toEqual(['vault', 'vault-deposit', 'vault-pqc'])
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

  test('keeps the index used when abortAction rejects after signAction', async () => {
    await seedMeta()
    const realSign = w.signAction.bind(w)
    // The signed-transaction check fails: the reported txid disagrees.
    jest.spyOn(w, 'signAction').mockImplementation(async (args: any) => ({
      ...(await realSign(args)),
      txid: '00'.repeat(32)
    }))
    const abort = jest.spyOn(w, 'abortAction').mockRejectedValue(new Error('abort refused'))
    const create = jest.spyOn(w, 'createAction')

    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'no-transaction' })
    expect(abort).toHaveBeenCalledWith({ reference: 'ref-1' }, ADMIN)
    expect(create.mock.calls.some(([a]) => (a as any)?.options?.sendWith)).toBe(false)
    // The signed action may survive, so index 0 must not be offered again.
    expect(await poolIndices()).toEqual([1, 2])
  })

  test('returns the index when the abort after signAction succeeds', async () => {
    await seedMeta()
    const realSign = w.signAction.bind(w)
    jest.spyOn(w, 'signAction').mockImplementation(async (args: any) => ({
      ...(await realSign(args)),
      txid: '00'.repeat(32)
    }))
    const abort = jest.spyOn(w, 'abortAction')

    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'no-transaction' })
    expect(abort).toHaveBeenCalledWith({ reference: 'ref-1' }, ADMIN)
    expect(await poolIndices()).toEqual([0, 1, 2])
  })

  test('keeps the index used when the created action has no reference to abort', async () => {
    await seedMeta()
    // createAction returns without a signable transaction (and without bytes).
    jest.spyOn(w, 'createAction').mockResolvedValue({ txid: 'ab'.repeat(32) })
    const abort = jest.spyOn(w, 'abortAction')

    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'no-transaction' })
    expect(abort).not.toHaveBeenCalled()
    expect(await poolIndices()).toEqual([1, 2])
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
      pool: [{ index: 0, wotsPublicKeyHash: '11'.repeat(32) }, ...makeMeta().pool.slice(1)]
    }
    await SecureStore.setItemAsync(token.storageKey, JSON.stringify(forged))
    const create = jest.spyOn(w, 'createAction')

    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'template-invalid' })
    expect(create).not.toHaveBeenCalled()
    expect(await poolIndices()).toEqual([0, 1, 2])
  })

  test('refuses when the stored meta changes after it was authenticated', async () => {
    await seedMeta()
    const token = vaultPqcStore.captureScopeToken()
    const forged = {
      ...makeMeta(),
      pool: [{ index: 0, wotsPublicKeyHash: '11'.repeat(32) }, ...makeMeta().pool.slice(1)]
    }
    // The held-deposit scan runs between authentication and the take.
    jest.spyOn(w, 'listActions').mockImplementationOnce(async () => {
      await SecureStore.setItemAsync(token.storageKey, JSON.stringify(forged))
      return { actions: [], totalActions: 0 }
    })
    const create = jest.spyOn(w, 'createAction')

    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({
      code: 'template-invalid',
      message: 'Vault metadata changed after authentication; reload and retry'
    })
    expect(create).not.toHaveBeenCalled()
    // The forged meta was not re-tagged.
    expect(await verifyVaultPqcMetaTag(w as any, ADMIN, forged, scope, await vaultPqcStore.getMetaTag(token))).toBe(
      false
    )
  })

  test.each(['nosend', 'unsigned'] as const)(
    'refuses with action-pending while a Post-quantum deposit is held (%s)',
    async status => {
      await seedMeta()
      jest.spyOn(w, 'listActions').mockResolvedValue({ actions: [await heldAction(status, 0)], totalActions: 1 })
      const create = jest.spyOn(w, 'createAction')

      await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'action-pending' })
      expect(create).not.toHaveBeenCalled()
      expect(await poolIndices()).toEqual([0, 1, 2])
    }
  )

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
    expect(isVaultAvailable).toHaveBeenLastCalledWith('test')

    await expect(depositToVaultPqc(w, ADMIN, 200_000, { isOnline: async () => false })).rejects.toMatchObject({
      code: 'requires-online'
    })
    ;(isBackupPushEnabled as jest.Mock).mockResolvedValueOnce(false)
    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'backup-off' })

    expect(create).not.toHaveBeenCalled()
    expect(await poolIndices()).toEqual([0, 1, 2])
  })

  test('a recovered Vault, whose first pool index is above 0, deposits without a lookup', async () => {
    const ask = jest.fn(async (): Promise<never> => {
      throw new Error('not to be asked')
    })
    setVaultChainLookup({ transactionsForLockingScript: ask, transactionForTxid: ask, outputStatus: ask })
    const recovered = makeMeta()
    await seedMeta({ ...recovered, pool: recovered.pool.slice(1) })
    await expect(depositToVaultPqc(w, ADMIN, 200_000)).resolves.toMatchObject({ index: 1 })
    expect(ask).not.toHaveBeenCalled()
  })

  test('works on a profile other than 0', async () => {
    vaultPqcStore.configureScope({ ...scope, profileIndex: 1 })
    await seedMeta()
    await expect(depositToVaultPqc(w, ADMIN, 200_000)).resolves.toMatchObject({ index: 0 })
  })
})

describe('resolveHeldVaultPqcDeposit', () => {
  test('reports nothing-held when no deposit is held', async () => {
    await seedMeta()
    expect(await resolveHeldVaultPqcDeposit(w, ADMIN)).toEqual({ kind: 'nothing-held' })
  })

  test('aborts an unsigned held deposit and leaves its index used', async () => {
    await seedMeta()
    await takeIndexZero()
    const held = await heldAction('unsigned', 0)
    jest.spyOn(w, 'listActions').mockResolvedValue({ actions: [held], totalActions: 1 })
    const abort = jest.spyOn(w, 'abortAction')
    const create = jest.spyOn(w, 'createAction')
    const token = vaultPqcStore.captureScopeToken()
    const before = await vaultPqcStore.getMeta(token)
    const tagBefore = await vaultPqcStore.getMetaTag(token)

    expect(await resolveHeldVaultPqcDeposit(w, ADMIN)).toEqual({ kind: 'aborted', indices: [0] })
    expect(abort).toHaveBeenCalledWith({ reference: held.reference }, ADMIN)
    expect(create).not.toHaveBeenCalled()
    // The WOTS+ hash in the action record is unverifiable: index 0 is not returned.
    expect(await poolIndices()).toEqual([1, 2])
    expect(await vaultPqcStore.getMeta(token)).toEqual(before)
    expect(await vaultPqcStore.getMetaTag(token)).toBe(tagBefore)
  })

  test('re-sends a signed held deposit, never aborts it, and keeps its index used', async () => {
    await seedMeta()
    await takeIndexZero()
    const held = await heldAction('nosend', 0)
    jest.spyOn(w, 'listActions').mockResolvedValue({ actions: [held], totalActions: 1 })
    const create = jest.spyOn(w, 'createAction').mockImplementation(async (args: any) => ({
      sendWithResults: [{ txid: args.options.sendWith[0], status: 'sending' }]
    }))
    const abort = jest.spyOn(w, 'abortAction')

    expect(await resolveHeldVaultPqcDeposit(w, ADMIN)).toEqual({ kind: 'broadcast' })
    expect(create).toHaveBeenCalledWith(
      { description: 'Broadcast Post-quantum Vault deposit', options: { sendWith: [held.txid] } },
      ADMIN
    )
    expect(abort).not.toHaveBeenCalled()
    expect(await poolIndices()).toEqual([1, 2])
  })

  test('reports already-known when the wallet says the re-sent deposit is already accepted', async () => {
    await seedMeta()
    await takeIndexZero()
    jest.spyOn(w, 'listActions').mockResolvedValue({ actions: [await heldAction('nosend', 0)], totalActions: 1 })
    jest.spyOn(w, 'createAction').mockImplementation(async (args: any) => ({
      sendWithResults: [{ txid: args.options.sendWith[0], status: 'unproven' }]
    }))
    expect(await resolveHeldVaultPqcDeposit(w, ADMIN)).toEqual({ kind: 'already-known' })
  })

  test('reports failed, without aborting, when the release is not confirmed', async () => {
    await seedMeta()
    await takeIndexZero()
    jest.spyOn(w, 'listActions').mockResolvedValue({ actions: [await heldAction('nosend', 0)], totalActions: 1 })
    jest.spyOn(w, 'createAction').mockResolvedValue({})
    const abort = jest.spyOn(w, 'abortAction')

    expect(await resolveHeldVaultPqcDeposit(w, ADMIN)).toMatchObject({
      kind: 'failed',
      error: expect.objectContaining({ code: 'no-transaction' })
    })
    expect(abort).not.toHaveBeenCalled()
    expect(await poolIndices()).toEqual([1, 2])
  })

  test('refuses two signed held deposits', async () => {
    await seedMeta()
    await takeIndexZero()
    jest.spyOn(w, 'listActions').mockResolvedValue({
      actions: [await heldAction('nosend', 0), await heldAction('nosend', 0, 0, 'f5'.repeat(32))],
      totalActions: 2
    })
    const create = jest.spyOn(w, 'createAction')
    expect(await resolveHeldVaultPqcDeposit(w, ADMIN)).toMatchObject({
      kind: 'failed',
      error: expect.objectContaining({ code: 'action-pending' })
    })
    expect(create).not.toHaveBeenCalled()
  })

  test('reports a signed held deposit it cannot verify as failed, not nothing-held', async () => {
    await seedMeta()
    await takeIndexZero()
    // Index 0's instructions over index 1's lock: the ECDSA half is wrong.
    jest.spyOn(w, 'listActions').mockResolvedValue({ actions: [await heldAction('nosend', 0, 1)], totalActions: 1 })
    const abort = jest.spyOn(w, 'abortAction')
    const create = jest.spyOn(w, 'createAction')

    expect(await resolveHeldVaultPqcDeposit(w, ADMIN)).toMatchObject({
      kind: 'failed',
      error: expect.objectContaining({ code: 'action-pending' })
    })
    expect(abort).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
    expect(await poolIndices()).toEqual([1, 2])
    // The deposit gate refuses on the same action.
    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'action-pending' })
  })

  // A never-signed deposit cannot have reached the network, so aborting it is
  // safe whatever the record says. Without this, a held deposit the resolver
  // cannot verify blocks deposits and forgetVaultPqcSetup for good.
  test('aborts a never-signed held deposit it cannot verify, without a pool write', async () => {
    await seedMeta()
    await takeIndexZero()
    const held = await heldAction('unsigned', 0, 1)
    const listed = jest.spyOn(w, 'listActions').mockResolvedValue({ actions: [held], totalActions: 1 })
    const abort = jest.spyOn(w, 'abortAction')
    const create = jest.spyOn(w, 'createAction')
    const token = vaultPqcStore.captureScopeToken()
    const before = await vaultPqcStore.getMeta(token)
    const tagBefore = await vaultPqcStore.getMetaTag(token)

    expect(await resolveHeldVaultPqcDeposit(w, ADMIN)).toEqual({ kind: 'aborted', indices: [] })
    expect(abort).toHaveBeenCalledWith({ reference: held.reference }, ADMIN)
    expect(create).not.toHaveBeenCalled()
    expect(await vaultPqcStore.getMeta(token)).toEqual(before)
    expect(await vaultPqcStore.getMetaTag(token)).toBe(tagBefore)
    listed.mockResolvedValue({ actions: [], totalActions: 0 })
    expect((await depositToVaultPqc(w, ADMIN, 200_000)).index).toBe(1)
  })

  test('aborts a never-signed held deposit whose index is still in the pool, and leaves the pool alone', async () => {
    await seedMeta()
    const held = await heldAction('unsigned', 0)
    jest.spyOn(w, 'listActions').mockResolvedValue({ actions: [held], totalActions: 1 })
    const abort = jest.spyOn(w, 'abortAction')

    expect(await resolveHeldVaultPqcDeposit(w, ADMIN)).toEqual({ kind: 'aborted', indices: [] })
    expect(abort).toHaveBeenCalledWith({ reference: held.reference }, ADMIN)
    expect(await poolIndices()).toEqual([0, 1, 2])
  })

  test.each([
    ['an unauthenticated meta', async () => SecureStore.setItemAsync(TAG_KEY(), 'stale-tag')],
    ['a corrupt meta', async () => SecureStore.setItemAsync(META_KEY(), '{nope')]
  ])('aborts a never-signed held deposit under %s', async (_name, damage) => {
    await seedMeta()
    await takeIndexZero()
    await damage()
    const held = await heldAction('unsigned', 0)
    jest.spyOn(w, 'listActions').mockResolvedValue({ actions: [held], totalActions: 1 })
    const abort = jest.spyOn(w, 'abortAction')
    const stored = await SecureStore.getItemAsync(META_KEY())

    expect(await resolveHeldVaultPqcDeposit(w, ADMIN)).toEqual({ kind: 'aborted', indices: [] })
    expect(abort).toHaveBeenCalledWith({ reference: held.reference }, ADMIN)
    expect(await SecureStore.getItemAsync(META_KEY())).toBe(stored)
  })

  test('never aborts or sends a signed held deposit under an unauthenticated meta', async () => {
    await seedMeta()
    await takeIndexZero()
    await SecureStore.setItemAsync(TAG_KEY(), 'stale-tag')
    jest.spyOn(w, 'listActions').mockResolvedValue({
      actions: [await heldAction('nosend', 0), await heldAction('unsigned', 1)],
      totalActions: 2
    })
    const abort = jest.spyOn(w, 'abortAction')
    const create = jest.spyOn(w, 'createAction')

    expect(await resolveHeldVaultPqcDeposit(w, ADMIN)).toMatchObject({
      kind: 'failed',
      error: expect.objectContaining({ code: 'action-pending' })
    })
    expect(abort).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  })

  test('with nothing held, an unauthenticated meta is still reported', async () => {
    await seedMeta()
    await SecureStore.setItemAsync(TAG_KEY(), 'stale-tag')
    expect(await resolveHeldVaultPqcDeposit(w, ADMIN)).toMatchObject({
      kind: 'failed',
      error: expect.objectContaining({ code: 'template-invalid' })
    })
  })

  test('fails closed on a signed held deposit whose index is still in the pool', async () => {
    await seedMeta()
    jest.spyOn(w, 'listActions').mockResolvedValue({ actions: [await heldAction('nosend', 0)], totalActions: 1 })
    const abort = jest.spyOn(w, 'abortAction')

    expect(await resolveHeldVaultPqcDeposit(w, ADMIN)).toMatchObject({
      kind: 'failed',
      error: expect.objectContaining({ code: 'action-pending' })
    })
    expect(abort).not.toHaveBeenCalled()
    expect(await poolIndices()).toEqual([0, 1, 2])
  })

  test('after an unsigned held deposit is resolved, the next deposit uses the next free index', async () => {
    await seedMeta()
    await takeIndexZero()
    const listed = jest
      .spyOn(w, 'listActions')
      .mockResolvedValue({ actions: [await heldAction('unsigned', 0)], totalActions: 1 })
    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'action-pending' })

    expect(await resolveHeldVaultPqcDeposit(w, ADMIN)).toEqual({ kind: 'aborted', indices: [0] })
    listed.mockResolvedValue({ actions: [], totalActions: 0 })
    expect((await depositToVaultPqc(w, ADMIN, 200_000)).index).toBe(1)
    expect(await poolIndices()).toEqual([2])
  })
})
