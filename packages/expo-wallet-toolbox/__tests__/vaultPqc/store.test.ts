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

import * as SecureStore from 'expo-secure-store'
import { CompletedProtoWallet, PrivateKey } from '@bsv/sdk'
import { vaultPqcStore, isVaultPqcMeta, type VaultPqcMeta } from '../../core/services/vaultPqc/store'
import { computeVaultPqcMetaTag, verifyVaultPqcMetaTag } from '../../core/services/vaultPqc/metaAuthority'
import { vaultPqcSerialRegistry } from '../../core/services/vaultPqc/serialRegistry'

const ADMIN = 'admin.test'
const IDENTITY = '02' + 'ab'.repeat(32)
const SCOPE = { identityKey: IDENTITY, chain: 'test' as const }
const h64 = (n: number) => n.toString(16).padStart(64, '0')

const wallet = new CompletedProtoWallet(PrivateKey.fromRandom())
const tagger = (m: VaultPqcMeta) => computeVaultPqcMetaTag(wallet, ADMIN, m, SCOPE)

function makeMeta(over: Partial<VaultPqcMeta> = {}): VaultPqcMeta {
  return {
    v: 1,
    vaultId: 'cd'.repeat(32),
    generation: 1,
    createdAt: 1_700_000_000_000,
    keys: [
      { serial: 'K1', nickname: 'one', enrolledAt: 1 },
      { serial: 'K2', nickname: 'two', enrolledAt: 2 }
    ],
    check: 'ef'.repeat(40),
    nextIndex: 3,
    pool: [0, 1, 2].map(i => ({ index: i, wotsPublicKeyHash: h64(i) })),
    ...over
  }
}

beforeEach(() => {
  ;(SecureStore as any).__clear()
  vaultPqcStore.configureScope(SCOPE)
})
afterEach(() => vaultPqcStore.clearScope())

describe('vaultPqcStore', () => {
  it('round-trips meta with a valid tag', async () => {
    const token = vaultPqcStore.captureScopeToken()
    const meta = makeMeta()
    await vaultPqcStore.createMeta(token, meta, tagger)
    expect(await vaultPqcStore.getMeta(token)).toEqual(meta)
    expect(await vaultPqcStore.isEnrolled()).toBe(true)
    const tag = await SecureStore.getItemAsync(`vault_pqc_meta_authority_tag_v1_test_${IDENTITY}`)
    expect(await verifyVaultPqcMetaTag(wallet, ADMIN, meta, SCOPE, tag)).toBe(true)
    expect(await SecureStore.getItemAsync(`vault_pqc_meta_v1_test_${IDENTITY}`)).toBeTruthy()
  })

  it('is not enrolled with no meta', async () => {
    expect(await vaultPqcStore.isEnrolled()).toBe(false)
    expect(await vaultPqcStore.getMeta()).toBeNull()
  })

  it('fails the tag on a tampered pool entry and ignores cosmetic fields', async () => {
    const meta = makeMeta()
    const tag = await tagger(meta)
    const tampered = makeMeta({ pool: [{ index: 0, wotsPublicKeyHash: h64(99) }, ...meta.pool.slice(1)] })
    expect(await verifyVaultPqcMetaTag(wallet, ADMIN, tampered, SCOPE, tag)).toBe(false)
    const renamed = makeMeta({ keys: [{ serial: 'K1', nickname: 'x', enrolledAt: 9 }, meta.keys[1]] })
    expect(await verifyVaultPqcMetaTag(wallet, ADMIN, renamed, SCOPE, tag)).toBe(true)
    const swapped = makeMeta({ keys: [{ serial: 'K9', nickname: 'one', enrolledAt: 1 }, meta.keys[1]] })
    expect(await verifyVaultPqcMetaTag(wallet, ADMIN, swapped, SCOPE, tag)).toBe(false)
    expect(await verifyVaultPqcMetaTag(wallet, ADMIN, meta, SCOPE, null)).toBe(false)
    expect(await verifyVaultPqcMetaTag(wallet, ADMIN, meta, SCOPE, '!!')).toBe(false)
  })

  it('takes the lowest pool index and returns it', async () => {
    const token = vaultPqcStore.captureScopeToken()
    await vaultPqcStore.createMeta(
      token,
      makeMeta({ pool: [2, 0, 1].map(i => ({ index: i, wotsPublicKeyHash: h64(i) })) }),
      tagger
    )
    const { entry: taken, meta: afterTake } = await vaultPqcStore.takePoolEntry(
      token,
      (await vaultPqcStore.getMeta(token))!,
      tagger
    )
    expect(taken).toEqual({ index: 0, wotsPublicKeyHash: h64(0) })
    let meta = (await vaultPqcStore.getMeta(token))!
    expect(meta).toEqual(afterTake)
    expect(meta.pool.map(p => p.index)).toEqual([1, 2])
    const tag = await vaultPqcStore.getMetaTag(token)
    expect(await verifyVaultPqcMetaTag(wallet, ADMIN, meta, SCOPE, tag)).toBe(true)

    expect(await vaultPqcStore.returnPoolEntry(token, taken, afterTake, tagger)).toEqual(
      await vaultPqcStore.getMeta(token)
    )
    meta = (await vaultPqcStore.getMeta(token))!
    expect(meta.pool.map(p => p.index)).toEqual([0, 1, 2])
    expect(await verifyVaultPqcMetaTag(wallet, ADMIN, meta, SCOPE, await vaultPqcStore.getMetaTag(token))).toBe(true)
  })

  it('rejects returning a duplicate or never-issued index', async () => {
    const token = vaultPqcStore.captureScopeToken()
    await vaultPqcStore.createMeta(token, makeMeta(), tagger)
    const snap = (await vaultPqcStore.getMeta(token))!
    await expect(
      vaultPqcStore.returnPoolEntry(token, { index: 1, wotsPublicKeyHash: h64(1) }, snap, tagger)
    ).rejects.toMatchObject({ code: 'template-invalid' })
    await expect(
      vaultPqcStore.returnPoolEntry(token, { index: 3, wotsPublicKeyHash: h64(3) }, snap, tagger)
    ).rejects.toMatchObject({ code: 'template-invalid' })
  })

  it('refuses to take or return when the stored meta differs from the authenticated snapshot', async () => {
    const token = vaultPqcStore.captureScopeToken()
    await vaultPqcStore.createMeta(token, makeMeta(), tagger)
    const snap = (await vaultPqcStore.getMeta(token))!
    // A storage-only writer replaces the meta (and leaves the old tag).
    const forged = { ...snap, pool: [{ index: 0, wotsPublicKeyHash: h64(99) }, ...snap.pool.slice(1)] }
    await SecureStore.setItemAsync(`vault_pqc_meta_v1_test_${IDENTITY}`, JSON.stringify(forged))
    const tagBefore = await vaultPqcStore.getMetaTag(token)

    await expect(vaultPqcStore.takePoolEntry(token, snap, tagger)).rejects.toMatchObject({
      code: 'template-invalid',
      message: 'Vault metadata changed after authentication; reload and retry'
    })
    await expect(
      vaultPqcStore.returnPoolEntry(token, { index: 5, wotsPublicKeyHash: h64(5) }, snap, tagger)
    ).rejects.toMatchObject({ code: 'template-invalid' })
    // Nothing was re-tagged: the forged meta still fails verification.
    expect(await vaultPqcStore.getMetaTag(token)).toBe(tagBefore)
    expect(await verifyVaultPqcMetaTag(wallet, ADMIN, forged, SCOPE, tagBefore)).toBe(false)
  })

  it('throws pqc-pool-empty on an empty pool', async () => {
    const token = vaultPqcStore.captureScopeToken()
    await vaultPqcStore.createMeta(token, makeMeta({ pool: [] }), tagger)
    await expect(
      vaultPqcStore.takePoolEntry(token, (await vaultPqcStore.getMeta(token))!, tagger)
    ).rejects.toMatchObject({ code: 'pqc-pool-empty' })
  })

  it('adds pool entries and moves nextIndex past them', async () => {
    const token = vaultPqcStore.captureScopeToken()
    await vaultPqcStore.createMeta(token, makeMeta(), tagger)
    const returned = await vaultPqcStore.addPoolEntries(
      token,
      [3, 4].map(i => ({ index: i, wotsPublicKeyHash: h64(i) })),
      (await vaultPqcStore.getMeta(token))!,
      tagger
    )
    const meta = (await vaultPqcStore.getMeta(token))!
    expect(returned).toEqual(meta)
    expect(meta.nextIndex).toBe(5)
    expect(meta.pool.map(p => p.index)).toEqual([0, 1, 2, 3, 4])
    expect(await verifyVaultPqcMetaTag(wallet, ADMIN, meta, SCOPE, await vaultPqcStore.getMetaTag(token))).toBe(true)
    await expect(
      vaultPqcStore.addPoolEntries(token, [{ index: 4, wotsPublicKeyHash: h64(4) }], meta, tagger)
    ).rejects.toMatchObject({ code: 'template-invalid' })
  })

  it('refuses to add pool entries when the stored meta differs from the snapshot', async () => {
    const token = vaultPqcStore.captureScopeToken()
    await vaultPqcStore.createMeta(token, makeMeta(), tagger)
    const stale = makeMeta({ pool: [] })
    await expect(
      vaultPqcStore.addPoolEntries(token, [{ index: 3, wotsPublicKeyHash: h64(3) }], stale, tagger)
    ).rejects.toMatchObject({
      code: 'template-invalid',
      message: 'Vault metadata changed after authentication; reload and retry'
    })
    expect((await vaultPqcStore.getMeta(token))!.nextIndex).toBe(3)
  })

  it('rejects non-contiguous pool additions', async () => {
    const token = vaultPqcStore.captureScopeToken()
    await vaultPqcStore.createMeta(token, makeMeta(), tagger)
    const e = (i: number) => ({ index: i, wotsPublicKeyHash: h64(i) })
    const snap = (await vaultPqcStore.getMeta(token))!
    await expect(vaultPqcStore.addPoolEntries(token, [e(4)], snap, tagger)).rejects.toMatchObject({
      code: 'template-invalid'
    })
    await expect(vaultPqcStore.addPoolEntries(token, [e(3), e(5)], snap, tagger)).rejects.toMatchObject({
      code: 'template-invalid'
    })
    await expect(vaultPqcStore.addPoolEntries(token, [e(4), e(3)], snap, tagger)).rejects.toMatchObject({
      code: 'template-invalid'
    })
    expect((await vaultPqcStore.getMeta(token))!.nextIndex).toBe(3)
  })

  it('throws pqc-not-enrolled when the scope is not configured', () => {
    vaultPqcStore.clearScope()
    expect(() => vaultPqcStore.captureScopeToken()).toThrow(expect.objectContaining({ code: 'pqc-not-enrolled' }))
  })

  it('leaves storage untouched when the tagger fails', async () => {
    const token = vaultPqcStore.captureScopeToken()
    const meta = makeMeta()
    await vaultPqcStore.createMeta(token, meta, tagger)
    await expect(
      vaultPqcStore.takePoolEntry(token, (await vaultPqcStore.getMeta(token))!, async () =>
        Promise.reject(new Error('boom'))
      )
    ).rejects.toThrow('boom')
    expect(await vaultPqcStore.getMeta(token)).toEqual(meta)
  })

  it('refuses a write after the scope changed', async () => {
    const token = vaultPqcStore.captureScopeToken()
    vaultPqcStore.configureScope({ ...SCOPE, chain: 'main' })
    await expect(vaultPqcStore.createMeta(token, makeMeta(), tagger)).rejects.toMatchObject({ code: 'scope-changed' })
    await expect(vaultPqcStore.takePoolEntry(token, makeMeta(), tagger)).rejects.toMatchObject({
      code: 'scope-changed'
    })
  })

  it('serialises concurrent takes: one snapshot allows one take', async () => {
    const token = vaultPqcStore.captureScopeToken()
    await vaultPqcStore.createMeta(token, makeMeta(), tagger)
    const snap = (await vaultPqcStore.getMeta(token))!
    const got = await Promise.allSettled([
      vaultPqcStore.takePoolEntry(token, snap, tagger),
      vaultPqcStore.takePoolEntry(token, snap, tagger),
      vaultPqcStore.takePoolEntry(token, snap, tagger)
    ])
    expect(got.filter(g => g.status === 'fulfilled')).toHaveLength(1)
    expect((got[0] as PromiseFulfilledResult<{ entry: { index: number } }>).value.entry.index).toBe(0)
    expect((await vaultPqcStore.getMeta(token))!.pool.map(p => p.index)).toEqual([1, 2])
  })

  it('throws template-invalid on corrupt stored meta', async () => {
    await SecureStore.setItemAsync(`vault_pqc_meta_v1_test_${IDENTITY}`, '{nope')
    await expect(vaultPqcStore.getMeta()).rejects.toMatchObject({ code: 'template-invalid' })
  })

  it('has no overwriting meta write: createMeta is the only way to store a new meta', () => {
    expect('writeMeta' in vaultPqcStore).toBe(false)
  })

  it('clear removes meta and tag', async () => {
    const token = vaultPqcStore.captureScopeToken()
    await vaultPqcStore.createMeta(token, makeMeta(), tagger)
    await vaultPqcStore.clear(token)
    expect(await vaultPqcStore.getMeta(token)).toBeNull()
    expect(await vaultPqcStore.getMetaTag(token)).toBeNull()
  })
})

describe('vaultPqcStore.createMeta', () => {
  it('writes the meta and tag and records the serials when no meta exists', async () => {
    await vaultPqcSerialRegistry.clearAll()
    const token = vaultPqcStore.captureScopeToken()
    const meta = makeMeta()
    await vaultPqcStore.createMeta(token, meta, tagger)
    expect(await vaultPqcStore.getMeta(token)).toEqual(meta)
    expect(await verifyVaultPqcMetaTag(wallet, ADMIN, meta, SCOPE, await vaultPqcStore.getMetaTag(token))).toBe(true)
    expect(await vaultPqcSerialRegistry.has('K1')).toBe(true)
    expect(await vaultPqcSerialRegistry.has('K2')).toBe(true)
  })

  it('refuses with pqc-exists when a meta exists, leaving meta, tag and registry untouched', async () => {
    await vaultPqcSerialRegistry.clearAll()
    const token = vaultPqcStore.captureScopeToken()
    const existing = makeMeta({ keys: [{ serial: 'K9', nickname: 'nine', enrolledAt: 9 }] })
    await vaultPqcStore.createMeta(token, existing, tagger)
    const tag = await vaultPqcStore.getMetaTag(token)
    const t = jest.fn(tagger)

    await expect(vaultPqcStore.createMeta(token, makeMeta(), t)).rejects.toMatchObject({ code: 'pqc-exists' })
    expect(t).not.toHaveBeenCalled()
    expect(await vaultPqcStore.getMeta(token)).toEqual(existing)
    expect(await vaultPqcStore.getMetaTag(token)).toBe(tag)
    expect(await vaultPqcSerialRegistry.has('K1')).toBe(false)
  })
})

describe('tag tamper matrix', () => {
  const base = makeMeta()
  const k = (serial: string) => ({ serial, nickname: 'n', enrolledAt: 1 })
  const e = (i: number, h = i) => ({ index: i, wotsPublicKeyHash: h64(h) })
  const authority: Record<string, Partial<VaultPqcMeta>> = {
    vaultId: { vaultId: '11'.repeat(32) },
    generation: { generation: 2 },
    createdAt: { createdAt: base.createdAt + 1 },
    'key serial': { keys: [k('KX'), base.keys[1]] },
    'key order': { keys: [base.keys[1], base.keys[0]] },
    'added key': { keys: [...base.keys, k('K3')] },
    'removed key': { keys: [base.keys[0]] },
    check: { check: '22'.repeat(40) },
    nextIndex: { nextIndex: 4 },
    'pool index': { pool: [e(0), e(1), { index: 5, wotsPublicKeyHash: h64(2) }] },
    'pool hash': { pool: [e(0), e(1), e(2, 77)] },
    'added pool entry': { pool: [...base.pool, e(3)], nextIndex: 4 },
    'removed pool entry': { pool: base.pool.slice(1) }
  }
  it.each(Object.keys(authority))('fails when %s changes', async name => {
    const tag = await tagger(base)
    expect(await verifyVaultPqcMetaTag(wallet, ADMIN, { ...base, ...authority[name] }, SCOPE, tag)).toBe(false)
  })
  it('fails under a different identityKey or chain', async () => {
    const tag = await tagger(base)
    expect(
      await verifyVaultPqcMetaTag(wallet, ADMIN, base, { ...SCOPE, identityKey: '03' + 'ab'.repeat(32) }, tag)
    ).toBe(false)
    expect(await verifyVaultPqcMetaTag(wallet, ADMIN, base, { ...SCOPE, chain: 'main' }, tag)).toBe(false)
  })
  it('stays valid when only a nickname or enrolledAt changes', async () => {
    const tag = await tagger(base)
    const cosmetic = {
      ...base,
      keys: base.keys.map(x => ({ ...x, nickname: 'renamed', enrolledAt: x.enrolledAt + 50 }))
    }
    expect(await verifyVaultPqcMetaTag(wallet, ADMIN, cosmetic, SCOPE, tag)).toBe(true)
  })
})

describe('isVaultPqcMeta', () => {
  it('accepts a valid meta, including a single recovered key', () => {
    expect(isVaultPqcMeta(makeMeta())).toBe(true)
    expect(isVaultPqcMeta(makeMeta({ keys: [{ serial: 'K1', nickname: 'a', enrolledAt: 1 }] }))).toBe(true)
  })
  it('rejects an extra field, 0 keys, 6 keys and a duplicate pool index', () => {
    expect(isVaultPqcMeta({ ...makeMeta(), extra: 1 })).toBe(false)
    expect(isVaultPqcMeta(makeMeta({ keys: [] }))).toBe(false)
    const six = Array.from({ length: 6 }, (_, i) => ({ serial: `K${i}`, nickname: 'n', enrolledAt: 1 }))
    expect(isVaultPqcMeta(makeMeta({ keys: six }))).toBe(false)
    expect(isVaultPqcMeta(makeMeta({ pool: [0, 0].map(i => ({ index: i, wotsPublicKeyHash: h64(i) })) }))).toBe(false)
  })
  it('accepts only 32-byte (64-hex) WOTS+ public-key hashes', () => {
    expect(isVaultPqcMeta(makeMeta())).toBe(true)
    const pool = (hex: (i: number) => string) =>
      makeMeta({ pool: [0, 1, 2].map(i => ({ index: i, wotsPublicKeyHash: hex(i) })) })
    expect(isVaultPqcMeta(pool(i => `0${i}`.repeat(32)))).toBe(true)
    // A record from the old PostQuantumWallet script (20-byte HASH160) does not load.
    expect(isVaultPqcMeta(pool(i => `0${i}`.repeat(20)))).toBe(false)
    expect(isVaultPqcMeta(pool(i => `0${i}`.repeat(31)))).toBe(false)
    expect(isVaultPqcMeta(pool(i => `0${i}`.repeat(33)))).toBe(false)
    expect(isVaultPqcMeta(pool(i => `A${i}`.repeat(32)))).toBe(false)
  })
  it('rejects bad scalars', () => {
    expect(isVaultPqcMeta(makeMeta({ generation: 0 }))).toBe(false)
    expect(isVaultPqcMeta(makeMeta({ vaultId: 'zz' }))).toBe(false)
    expect(isVaultPqcMeta(makeMeta({ check: 'ab' }))).toBe(false)
    expect(isVaultPqcMeta(makeMeta({ pool: [{ index: 3, wotsPublicKeyHash: h64(3) }] }))).toBe(false)
    expect(
      isVaultPqcMeta(
        makeMeta({
          keys: [
            { serial: 'K1', nickname: 'a', enrolledAt: 1 },
            { serial: 'K1', nickname: 'b', enrolledAt: 2 }
          ]
        })
      )
    ).toBe(false)
    expect(isVaultPqcMeta(null)).toBe(false)
  })
})

describe('vaultPqcSerialRegistry', () => {
  it('records, checks and forgets serials', async () => {
    await vaultPqcSerialRegistry.clearAll()
    expect(await vaultPqcSerialRegistry.has('K1')).toBe(false)
    await vaultPqcSerialRegistry.record('K1')
    expect(await vaultPqcSerialRegistry.has('K1')).toBe(true)
    await vaultPqcSerialRegistry.forget('K1')
    expect(await vaultPqcSerialRegistry.has('K1')).toBe(false)
    await vaultPqcSerialRegistry.record('K2')
    await vaultPqcSerialRegistry.clearAll()
    expect(await vaultPqcSerialRegistry.has('K2')).toBe(false)
  })
})
