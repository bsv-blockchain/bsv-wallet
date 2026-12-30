/**
 * Post-quantum Vault chain recovery: the scan finds the highest generation
 * and its outputs by marker without a tap (ECDSA half checked, WOTS+ half
 * unverified), internalizes the unspent confirmed ones, and the verify tap
 * recomputes every lock before it writes a create-only meta with a refilled
 * pool above the highest used index. Deposits are made with depositToVaultPqc
 * against FakeVaultWallet and a MockYubiKey preset to the Vault's OTP
 * secrets, so every lock is real.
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
import { setMockDriver } from '../../core/services/vault/driver'
import { MockYubiKey } from '../../core/services/vault/mockYubiKey'
import {
  lookupMarker,
  setVaultChainLookup,
  type MarkerHistory,
  type VaultChainLookup
} from '../../core/services/vault/markerLookup'
import { vaultStore } from '../../core/services/vault/vaultStore'
import { FakeChain, FakeVaultWallet, fakeChainLookup } from '../vault/testSupport/fakeVaultChain'
import { depositToVaultPqc } from '../../core/services/vaultPqc/deposit'
import {
  checkChallenge,
  deriveSalt,
  deriveVaultId,
  markerKeyId,
  VAULT_PQC_KEY_PROTOCOL,
  VAULT_PQC_MARKER_PROTOCOL,
  wotsKeysFromM
} from '../../core/services/vaultPqc/derive'
import { computeVaultPqcMetaTag, verifyVaultPqcMetaTag } from '../../core/services/vaultPqc/metaAuthority'
import { scanVaultPqc, verifyRecoveredVaultPqc } from '../../core/services/vaultPqc/recovery'
import { vaultPqcSerialRegistry } from '../../core/services/vaultPqc/serialRegistry'
import { vaultPqcStore, type VaultPqcMeta } from '../../core/services/vaultPqc/store'
import { WotsPlusRfc8391 } from '../../core/services/vaultPqc/template'
import { withVaultMutation } from '../../core/services/vaultPqc/transferHelpers'
import { withdrawFromVaultPqc } from '../../core/services/vaultPqc/withdraw'

const ADMIN = 'admin.test'
const PRIMARY = Array.from({ length: 32 }, (_, k) => (k * 29 + 7) & 0xff)
const CREATED_AT = 1_700_000_000_000
const SECRET_1 = '0b'.repeat(20)
const SECRET_2 = '0c'.repeat(20)

let w: FakeVaultWallet
let chain: FakeChain
let yk: MockYubiKey
let scope: { identityKey: string; chain: 'test' }
const tagger = (m: VaultPqcMeta) => computeVaultPqcMetaTag(w as any, ADMIN, m, scope)

/** K1's answer for index i of generation g: what a tap gives for salt_i. */
async function mOf(g: number, i: number): Promise<string> {
  const salt = Utils.toHex(await deriveSalt(w as any, ADMIN, await deriveVaultId(w as any, ADMIN, g), i))
  yk.insertKey('K1')
  return yk.otpChallenge('K1', salt)
}

async function wotsHashOf(g: number, i: number): Promise<string> {
  return Utils.toHex(WotsPlusRfc8391.wotsPublicKeyHash(wotsKeysFromM(await mOf(g, i)).publicKey))
}

/** A Vault of generation g whose check value and pool come from K1's real
 * answers. K1 and K2 share the secret; K3 holds another secret. */
async function setupVault(g = 1, poolSize = 5): Promise<VaultPqcMeta> {
  const vaultId = await deriveVaultId(w as any, ADMIN, g)
  yk.insertKey('K1')
  const check = await yk.otpChallenge('K1', checkChallenge(vaultId))
  const pool = []
  for (let i = 0; i < poolSize; i++) pool.push({ index: i, wotsPublicKeyHash: await wotsHashOf(g, i) })
  const meta: VaultPqcMeta = {
    v: 1,
    vaultId,
    generation: g,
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

/** Phone lost: no meta, no tag, no serial registry, empty wallet database. */
async function loseThePhone(): Promise<void> {
  ;(SecureStore as any).__clear()
  await vaultPqcSerialRegistry.clearAll()
  w.wipeLocalState()
}

async function ecdsaPkHash(g: number, i: number): Promise<number[]> {
  const { publicKey } = await w.crypto.getPublicKey({
    protocolID: [...VAULT_PQC_KEY_PROTOCOL],
    keyID: `${g}-${i}`,
    counterparty: 'self'
  })
  return Hash.hash160(Utils.toArray(publicKey, 'hex') as number[])
}

async function markerFor(g: number, i: number): Promise<string> {
  const { publicKey } = await w.crypto.getPublicKey({
    protocolID: [...VAULT_PQC_MARKER_PROTOCOL],
    keyID: markerKeyId('test', g, i),
    counterparty: 'self'
  })
  return new P2PKH().lock(PublicKey.fromString(publicKey).toAddress()).toHex()
}

/** Publish (confirmed) a [lock, marker] transaction for (g, i), as a stranger
 * or a damaged deposit could. */
function plantOnChain(lock: number[] | LockingScript, marker: string, satoshis = 200_000): string {
  const script = Array.isArray(lock) ? LockingScript.fromBinary(lock) : lock
  const tx = new Transaction(
    1,
    [],
    [
      { satoshis, lockingScript: script },
      { satoshis: 1, lockingScript: LockingScript.fromHex(marker) }
    ],
    0
  )
  return chain.publish(tx)
}

function pqcLock(ecdsaHash: number[], wotsHashHex: string): LockingScript {
  const lock = new WotsPlusRfc8391().lock(ecdsaHash, Utils.toArray(wotsHashHex, 'hex') as number[])
  return LockingScript.fromBinary(lock.toBinary())
}

const lookup = () => fakeChainLookup(chain)

/** Three attempts with no real wait; `waits` records the delays asked for. */
function instantRetry(): {
  attempts: number
  delaysMs: number[]
  sleep: (ms: number) => Promise<void>
  waits: number[]
} {
  const waits: number[] = []
  return {
    attempts: 3,
    delaysMs: [10, 20],
    sleep: async ms => {
      waits.push(ms)
    },
    waits
  }
}

beforeEach(async () => {
  ;(SecureStore as any).__clear()
  await vaultPqcSerialRegistry.clearAll()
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
  yk.presetOtpSlots('K3', '01'.repeat(20), '02'.repeat(20))
  setMockDriver(yk)
})
afterEach(() => {
  setMockDriver(null)
  setVaultChainLookup(null)
  vaultPqcStore.clearScope()
  vaultStore.clearScope()
})

describe('scanVaultPqc', () => {
  test('two deposits in g=1 and an empty store: the scan finds both, unverified, and internalizes them', async () => {
    await setupVault()
    const a = await depositToVaultPqc(w, ADMIN, 200_000)
    const b = await depositToVaultPqc(w, ADMIN, 300_000)
    await loseThePhone()
    const internalize = jest.spyOn(w, 'internalizeAction')

    const found = await scanVaultPqc(w, ADMIN, lookup(), 'test')

    expect(found.generation).toBe(1)
    expect(found.highestIndex).toBe(1)
    expect(found.outputs).toEqual([
      { txid: a.txid, vout: 0, satoshis: 200_000, index: 0, verified: false },
      { txid: b.txid, vout: 0, satoshis: 300_000, index: 1, verified: false }
    ])
    expect(w.localVaultPqcOutpoints()).toEqual([`${a.txid}.0`, `${b.txid}.0`].sort())
    expect(internalize).toHaveBeenCalledTimes(2)
    const [args, originator] = internalize.mock.calls[0] as unknown as [any, string]
    expect(originator).toBe(ADMIN)
    expect(args.seekPermission).toBe(false)
    expect(args.labels).toEqual(['vault', 'vault-pqc'])
    expect(args.outputs).toEqual([
      {
        outputIndex: 0,
        protocol: 'basket insertion',
        insertionRemittance: {
          basket: 'admin vault pqc',
          customInstructions: JSON.stringify({ v: 1, type: 'PQC', generation: 1, index: 0, createdAt: 0 }),
          tags: ['vault']
        }
      }
    ])
    // Nothing is written to the store before a tap.
    expect(await vaultPqcStore.getMeta()).toBeNull()

    // A second scan reports the same outputs and internalizes nothing again.
    internalize.mockClear()
    const again = await scanVaultPqc(w, ADMIN, lookup(), 'test')
    expect(again.outputs).toEqual(found.outputs)
    expect(internalize).not.toHaveBeenCalled()
  })

  test('generations 1 and 2 on chain: the scan returns g=2 and only its outputs', async () => {
    await setupVault(1)
    await depositToVaultPqc(w, ADMIN, 200_000)
    await depositToVaultPqc(w, ADMIN, 200_000)
    ;(SecureStore as any).__clear()
    await setupVault(2)
    const g2 = await depositToVaultPqc(w, ADMIN, 400_000)
    await loseThePhone()

    const found = await scanVaultPqc(w, ADMIN, lookup(), 'test')

    expect(found.generation).toBe(2)
    expect(found.highestIndex).toBe(0)
    expect(found.outputs).toEqual([{ txid: g2.txid, vout: 0, satoshis: 400_000, index: 0, verified: false }])
    expect(w.localVaultPqcOutpoints()).toEqual([`${g2.txid}.0`])
  })

  test('no marker on chain: generation 0, nothing found', async () => {
    const found = await scanVaultPqc(w, ADMIN, lookup(), 'test')
    expect(found).toMatchObject({ generation: 0, outputs: [], highestIndex: -1 })
  })

  test('an output whose ECDSA half is not the wallet key is excluded and not internalized; its index still counts', async () => {
    await setupVault()
    const a = await depositToVaultPqc(w, ADMIN, 200_000)
    await loseThePhone()
    // Index 1: right marker, a lock with another ECDSA hash.
    plantOnChain(pqcLock(await ecdsaPkHash(1, 7), await wotsHashOf(1, 1)), await markerFor(1, 1))
    const internalize = jest.spyOn(w, 'internalizeAction')

    const found = await scanVaultPqc(w, ADMIN, lookup(), 'test')

    expect(found.outputs.map(o => o.txid)).toEqual([a.txid])
    expect(found.highestIndex).toBe(1)
    expect(internalize).toHaveBeenCalledTimes(1)
    expect(w.localVaultPqcOutpoints()).toEqual([`${a.txid}.0`])
  })

  test('spent and unconfirmed outputs are not internalized, but their indices count as used', async () => {
    await setupVault()
    await depositToVaultPqc(w, ADMIN, 200_000)
    await depositToVaultPqc(w, ADMIN, 200_000)
    yk.insertKey('K1')
    await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    const pending = await depositToVaultPqc(w, ADMIN, 300_000)
    chain.setConfirmed(pending.txid, false)
    await loseThePhone()

    const found = await scanVaultPqc(w, ADMIN, lookup(), 'test')

    expect(found.outputs).toEqual([])
    expect(found.highestIndex).toBe(2)
    expect(w.localVaultPqcOutpoints()).toEqual([])
  })

  test('an exact copy of a lock at one index: only the largest output is taken', async () => {
    await setupVault()
    const a = await depositToVaultPqc(w, ADMIN, 200_000)
    await loseThePhone()
    const lock0 = chain.tx(a.txid)!.outputs[0].lockingScript
    const copy = plantOnChain(lock0, await markerFor(1, 0), 500_000)

    const found = await scanVaultPqc(w, ADMIN, lookup(), 'test')

    expect(found.outputs).toEqual([{ txid: copy, vout: 0, satoshis: 500_000, index: 0, verified: false }])
    expect(found.problems).toEqual(
      expect.arrayContaining([expect.objectContaining({ index: 0, reason: expect.stringContaining(`${a.txid}.0`) })])
    )
    expect(w.localVaultPqcOutpoints()).toEqual([`${copy}.0`])
  })

  test('a copy of a lock whose index was already spent is never taken', async () => {
    await setupVault()
    const a = await depositToVaultPqc(w, ADMIN, 200_000)
    yk.insertKey('K1')
    await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    await loseThePhone()
    plantOnChain(chain.tx(a.txid)!.outputs[0].lockingScript, await markerFor(1, 0), 500_000)

    const found = await scanVaultPqc(w, ADMIN, lookup(), 'test')

    expect(found.outputs).toEqual([])
    expect(found.highestIndex).toBe(0)
    expect(w.localVaultPqcOutpoints()).toEqual([])
  })

  test('spend status unknown for the spent real output: a copy at that index is not taken and the index is reported uncertain', async () => {
    await setupVault()
    const a = await depositToVaultPqc(w, ADMIN, 200_000)
    yk.insertKey('K1')
    await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    await loseThePhone()
    const copy = plantOnChain(chain.tx(a.txid)!.outputs[0].lockingScript, await markerFor(1, 0), 500_000)
    const base = lookup()
    const unsure: VaultChainLookup = {
      ...base,
      outputStatus: async o => (o.txid === a.txid ? 'unknown' : base.outputStatus(o))
    }
    const internalize = jest.spyOn(w, 'internalizeAction')

    const statusAsked = jest.spyOn(unsure, 'outputStatus')
    const retry = instantRetry()

    const found = await scanVaultPqc(w, ADMIN, unsure, 'test', undefined, retry)

    expect(found.outputs).toEqual([])
    expect(found.uncertainIndices).toEqual([0])
    // The real row was asked three times before it made the index uncertain.
    expect(statusAsked.mock.calls.filter(([o]) => o.txid === a.txid)).toHaveLength(3)
    expect(retry.waits).toEqual([10, 20])
    expect(found.indexReads).toEqual([{ index: 0, rows: 2, unreadable: 1 }])
    expect(found.highestIndex).toBe(0)
    expect(internalize).not.toHaveBeenCalled()
    expect(w.localVaultPqcOutpoints()).toEqual([])
    expect(found.problems).toEqual(
      expect.arrayContaining([expect.objectContaining({ index: 0, reason: expect.stringContaining(`${copy}.0`) })])
    )

    // A later scan with a clear answer: the index is spent, no longer uncertain.
    const again = await scanVaultPqc(w, ADMIN, base, 'test')
    expect(again.outputs).toEqual([])
    expect(again.uncertainIndices).toEqual([])
    expect(w.localVaultPqcOutpoints()).toEqual([])
  })

  test.each([
    ['the fetch fails', async () => Promise.reject(new Error('offline'))],
    ['there are no bytes', async () => null],
    ['the bytes are malformed', async () => ({ beef: [1, 2, 3], confirmed: true })],
    [
      'the bytes are another transaction',
      async (other: string) => ({ beef: chain.tx(other)!.toAtomicBEEF(), confirmed: true })
    ]
  ] as [string, (other: string) => Promise<{ beef: number[]; confirmed: boolean } | null>][])(
    'the spent real transaction cannot be read (%s): a copy at that index is not taken',
    async (_name, answer) => {
      await setupVault()
      const a = await depositToVaultPqc(w, ADMIN, 200_000)
      yk.insertKey('K1')
      await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
      await loseThePhone()
      const copy = plantOnChain(chain.tx(a.txid)!.outputs[0].lockingScript, await markerFor(1, 0), 500_000)
      const base = lookup()
      const unsure: VaultChainLookup = {
        ...base,
        transactionForTxid: async txid => (txid === a.txid ? answer(copy) : base.transactionForTxid(txid))
      }

      const found = await scanVaultPqc(w, ADMIN, unsure, 'test', undefined, instantRetry())

      expect(found.outputs).toEqual([])
      expect(found.uncertainIndices).toEqual([0])
      expect(found.indexReads).toEqual([{ index: 0, rows: 2, unreadable: 1 }])
      expect(w.localVaultPqcOutpoints()).toEqual([])
    }
  )

  test('an output a stranger controls (foreign ECDSA half, or unconfirmed) does not make its index uncertain', async () => {
    await setupVault()
    const a = await depositToVaultPqc(w, ADMIN, 200_000)
    const b = await depositToVaultPqc(w, ADMIN, 300_000)
    await loseThePhone()
    plantOnChain(pqcLock(await ecdsaPkHash(1, 7), await wotsHashOf(1, 0)), await markerFor(1, 0), 500_000)
    const pending = plantOnChain(chain.tx(b.txid)!.outputs[0].lockingScript, await markerFor(1, 1), 500_000)
    chain.setConfirmed(pending, false)

    const found = await scanVaultPqc(w, ADMIN, lookup(), 'test')

    expect(found.uncertainIndices).toEqual([])
    expect(found.outputs.map(o => o.txid)).toEqual([a.txid, b.txid])
    expect(w.localVaultPqcOutpoints()).toEqual([`${a.txid}.0`, `${b.txid}.0`].sort())
  })

  test.each([
    ['no transaction bytes', 'transactionForTxid'],
    ['an unknown spend status', 'outputStatus']
  ] as [string, 'transactionForTxid' | 'outputStatus'][])(
    'a first answer of %s that is good on the second attempt does not make the index uncertain',
    async (_name, method) => {
      await setupVault()
      const a = await depositToVaultPqc(w, ADMIN, 200_000)
      await loseThePhone()
      const base = lookup()
      let failures = 1
      const flaky: VaultChainLookup = {
        ...base,
        transactionForTxid: async txid =>
          method === 'transactionForTxid' && failures-- > 0 ? null : base.transactionForTxid(txid),
        outputStatus: async o => (method === 'outputStatus' && failures-- > 0 ? 'unknown' : base.outputStatus(o))
      }
      const retry = instantRetry()

      const found = await scanVaultPqc(w, ADMIN, flaky, 'test', undefined, retry)

      expect(found.uncertainIndices).toEqual([])
      expect(found.outputs).toEqual([{ txid: a.txid, vout: 0, satoshis: 200_000, index: 0, verified: false }])
      expect(found.indexReads).toEqual([{ index: 0, rows: 1, unreadable: 0 }])
      expect(retry.waits).toEqual([10])
      expect(w.localVaultPqcOutpoints()).toEqual([`${a.txid}.0`])
    }
  )

  test('bytes that are wrong for good (malformed) are not asked for again', async () => {
    await setupVault()
    const a = await depositToVaultPqc(w, ADMIN, 200_000)
    await loseThePhone()
    const base = lookup()
    const broken: VaultChainLookup = {
      ...base,
      transactionForTxid: jest.fn(async () => ({ beef: [1, 2, 3], confirmed: true }))
    }
    const retry = instantRetry()

    const found = await scanVaultPqc(w, ADMIN, broken, 'test', undefined, retry)

    expect(found.uncertainIndices).toEqual([0])
    expect(broken.transactionForTxid).toHaveBeenCalledTimes(1)
    expect(retry.waits).toEqual([])
    expect(a.txid).toBeDefined()
  })

  test('once an index is uncertain, its other unreadable rows get one attempt each', async () => {
    await setupVault()
    const a = await depositToVaultPqc(w, ADMIN, 200_000)
    await loseThePhone()
    const lock0 = chain.tx(a.txid)!.outputs[0].lockingScript
    for (let k = 0; k < 3; k++) plantOnChain(lock0, await markerFor(1, 0), 300_000 + k)
    const base = lookup()
    const dead: VaultChainLookup = { ...base, transactionForTxid: jest.fn(async () => null) }
    const retry = instantRetry()

    const found = await scanVaultPqc(w, ADMIN, dead, 'test', undefined, retry)

    expect(found.uncertainIndices).toEqual([0])
    expect(found.indexReads).toEqual([{ index: 0, rows: 4, unreadable: 4 }])
    // 3 attempts for the first row, then 1 for each of the other 3.
    expect(dead.transactionForTxid).toHaveBeenCalledTimes(6)
    expect(retry.waits).toEqual([10, 20])
  })

  test('an unconfirmed copy whose spend status stays unknown makes its index uncertain', async () => {
    await setupVault()
    const a = await depositToVaultPqc(w, ADMIN, 200_000)
    await loseThePhone()
    const pending = plantOnChain(chain.tx(a.txid)!.outputs[0].lockingScript, await markerFor(1, 0), 500_000)
    chain.setConfirmed(pending, false)
    const base = lookup()
    const unsure: VaultChainLookup = {
      ...base,
      outputStatus: async o => (o.txid === pending ? 'unknown' : base.outputStatus(o))
    }

    const found = await scanVaultPqc(w, ADMIN, unsure, 'test', undefined, instantRetry())

    // Accepted residual: its status cannot be read, so the index stays blocked.
    expect(found.uncertainIndices).toContain(0)
  })

  test('a genuine row with unreadable confirmations and unknown status makes the index uncertain, a confirmed copy is not taken', async () => {
    await setupVault()
    const a = await depositToVaultPqc(w, ADMIN, 200_000)
    yk.insertKey('K1')
    await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    await loseThePhone()
    plantOnChain(chain.tx(a.txid)!.outputs[0].lockingScript, await markerFor(1, 0), 500_000)
    const base = lookup()
    const unreadable: VaultChainLookup = {
      ...base,
      transactionForTxid: async txid => {
        const entry = await base.transactionForTxid(txid)
        return entry && txid === a.txid ? { ...entry, confirmed: false } : entry
      },
      outputStatus: async o => (o.txid === a.txid ? 'unknown' : base.outputStatus(o))
    }

    const found = await scanVaultPqc(w, ADMIN, unreadable, 'test', undefined, instantRetry())

    expect(found.outputs).toEqual([])
    expect(found.uncertainIndices).toEqual([0])
    expect(w.localVaultPqcOutpoints()).toEqual([])
  })

  test('the spent real transaction read as unconfirmed still counts as spent: a confirmed copy is not taken', async () => {
    await setupVault()
    const a = await depositToVaultPqc(w, ADMIN, 200_000)
    yk.insertKey('K1')
    await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    await loseThePhone()
    plantOnChain(chain.tx(a.txid)!.outputs[0].lockingScript, await markerFor(1, 0), 500_000)
    const base = lookup()
    // As the production lookup when its confirmations request fails: bytes, confirmed false.
    const noConfirmations: VaultChainLookup = {
      ...base,
      transactionForTxid: async txid => {
        const entry = await base.transactionForTxid(txid)
        return entry && txid === a.txid ? { ...entry, confirmed: false } : entry
      }
    }

    const found = await scanVaultPqc(w, ADMIN, noConfirmations, 'test', undefined, instantRetry())

    expect(found.outputs).toEqual([])
    expect(found.uncertainIndices).toEqual([])
    expect(w.localVaultPqcOutpoints()).toEqual([])
  })

  test('a generation with markers only at index 3 is found', async () => {
    await setupVault()
    await loseThePhone()
    const lock3 = pqcLock(await ecdsaPkHash(1, 3), await wotsHashOf(1, 3))
    const txid = plantOnChain(lock3, await markerFor(1, 3))

    const found = await scanVaultPqc(w, ADMIN, lookup(), 'test')

    expect(found.generation).toBe(1)
    expect(found.highestIndex).toBe(3)
    expect(found.outputs).toEqual([{ txid, vout: 0, satoshis: 200_000, index: 3, verified: false }])
  })

  test('a persistent unclear lookup fails the scan with chain-scan-failed', async () => {
    await setupVault()
    await depositToVaultPqc(w, ADMIN, 200_000)
    await loseThePhone()
    const unclear = new Set<string>()
    for (let i = 1; i <= 30; i++) unclear.add(await markerFor(1, i))
    const base = fakeChainLookup(chain)
    const flaky: VaultChainLookup = {
      ...base,
      markerHistory: async (hex: string): Promise<MarkerHistory> =>
        unclear.has(hex) ? { status: 'unknown', reason: 'request-failed', txids: [] } : lookupMarker(base, hex)
    }

    await expect(scanVaultPqc(w, ADMIN, flaky, 'test')).rejects.toMatchObject({ code: 'chain-scan-failed' })
  })
})

describe('verifyRecoveredVaultPqc', () => {
  test('one tap marks the outputs verified, writes the meta create-only, and the next deposit skips the indexes a lost phone may have in requests', async () => {
    await setupVault()
    await depositToVaultPqc(w, ADMIN, 200_000)
    await depositToVaultPqc(w, ADMIN, 300_000)
    yk.insertKey('K1')
    const originalCheck = await yk.otpChallenge('K1', checkChallenge(await deriveVaultId(w as any, ADMIN, 1)))
    await loseThePhone()
    await scanVaultPqc(w, ADMIN, lookup(), 'test')
    yk.insertKey('K2')
    const before = Date.now()

    const result = await verifyRecoveredVaultPqc(w, ADMIN, 'Hold your key to check the Vault')

    expect(result.outputs.map(o => [o.index, o.verified])).toEqual([
      [0, true],
      [1, true]
    ])
    const meta = (await vaultPqcStore.getMeta()) as VaultPqcMeta
    expect(result.meta).toEqual(meta)
    expect(meta.generation).toBe(1)
    expect(meta.vaultId).toBe(await deriveVaultId(w as any, ADMIN, 1))
    expect(meta.check).toBe(originalCheck)
    expect(meta.keys).toEqual([{ serial: 'K2', nickname: 'Recovered key', enrolledAt: expect.any(Number) }])
    expect(meta.keys[0].enrolledAt).toBeGreaterThanOrEqual(before)
    expect(meta.createdAt).toBeGreaterThanOrEqual(before)
    // The highest used index is 1. The next 15 may be in unpaid requests of the lost phone.
    expect(meta.pool.map(p => p.index)).toEqual(Array.from({ length: 20 }, (_, k) => 17 + k))
    expect(meta.nextIndex).toBe(37)
    expect(meta.pool[0].wotsPublicKeyHash).toBe(await wotsHashOf(1, 17))
    expect(await verifyVaultPqcMetaTag(w as any, ADMIN, meta, scope, await vaultPqcStore.getMetaTag())).toBe(true)
    expect(await vaultPqcSerialRegistry.has('K2')).toBe(true)

    const next = await depositToVaultPqc(w, ADMIN, 250_000)
    expect(next.index).toBe(17)

    // The unchanged withdraw path spends recovered and new outputs alike.
    yk.insertKey('K2')
    await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    expect(w.localVaultPqcOutpoints()).toEqual([])
  })

  test('an uncertain index gives nothing to verify, is reported, and still counts as used in nextIndex', async () => {
    await setupVault()
    const a = await depositToVaultPqc(w, ADMIN, 200_000)
    const b = await depositToVaultPqc(w, ADMIN, 300_000)
    await loseThePhone()
    plantOnChain(chain.tx(b.txid)!.outputs[0].lockingScript, await markerFor(1, 1), 500_000)
    const base = lookup()
    // verify reads the configured lookup.
    setVaultChainLookup({
      ...base,
      outputStatus: async o => (o.txid === b.txid ? 'unknown' : base.outputStatus(o))
    })
    yk.insertKey('K1')

    const result = await verifyRecoveredVaultPqc(w, ADMIN, 'Check', { scanRetry: instantRetry() })

    expect(result.outputs).toEqual([{ txid: a.txid, vout: 0, satoshis: 200_000, index: 0, verified: true }])
    expect(result.excluded).toEqual([])
    expect(result.uncertainIndices).toEqual([1])
    expect(result.indexReads).toEqual([
      { index: 0, rows: 1, unreadable: 0 },
      { index: 1, rows: 2, unreadable: 1 }
    ])
    expect(w.localVaultPqcOutpoints()).toEqual([`${a.txid}.0`])
    // Index 1 is used: the pool starts at 1 + 15 + 1.
    expect(result.meta.pool.map(p => p.index)).toEqual(Array.from({ length: 20 }, (_, k) => 17 + k))
    expect(result.meta.nextIndex).toBe(37)
  })

  test('a key with another secret: refused (pqc-check-mismatch) and no meta written', async () => {
    await setupVault()
    await depositToVaultPqc(w, ADMIN, 200_000)
    await loseThePhone()
    await scanVaultPqc(w, ADMIN, lookup(), 'test')
    yk.insertKey('K3')

    await expect(verifyRecoveredVaultPqc(w, ADMIN, 'Check')).rejects.toMatchObject({ code: 'pqc-check-mismatch' })
    expect(await vaultPqcStore.getMeta()).toBeNull()
    expect(await vaultPqcSerialRegistry.has('K3')).toBe(false)
  })

  test('a found lock whose WOTS+ half does not recompute is excluded and relinquished; the matching ones prove the key', async () => {
    await setupVault()
    const a = await depositToVaultPqc(w, ADMIN, 200_000)
    await loseThePhone()
    // Index 1: the wallet's ECDSA half (passes the scan), a foreign WOTS+ hash.
    const foreign = plantOnChain(pqcLock(await ecdsaPkHash(1, 1), 'ab'.repeat(32)), await markerFor(1, 1))
    const found = await scanVaultPqc(w, ADMIN, lookup(), 'test')
    expect(found.outputs.map(o => o.index)).toEqual([0, 1])
    expect(w.localVaultPqcOutpoints()).toContain(`${foreign}.0`)
    const relinquish = jest.spyOn(w, 'relinquishOutput')
    yk.insertKey('K1')

    const result = await verifyRecoveredVaultPqc(w, ADMIN, 'Check')

    expect(result.outputs).toEqual([{ txid: a.txid, vout: 0, satoshis: 200_000, index: 0, verified: true }])
    expect(result.excluded).toEqual([{ txid: foreign, vout: 0, satoshis: 200_000, index: 1, verified: false }])
    expect(relinquish).toHaveBeenCalledWith({ basket: 'admin vault pqc', output: `${foreign}.0` }, ADMIN)
    expect(w.localVaultPqcOutpoints()).toEqual([`${a.txid}.0`])
    // The excluded index still counts as used.
    expect(result.meta.nextIndex).toBe(37)
    expect(result.meta.pool[0].index).toBe(17)

    yk.insertKey('K1')
    const out = await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    expect(chain.tx(out.txid)!.inputs.map(i => i.sourceTransaction!.id('hex'))).toEqual([a.txid])
  })

  test('a larger foreign-WOTS+ copy at the index of a real output does not hide it', async () => {
    await setupVault()
    const a = await depositToVaultPqc(w, ADMIN, 200_000)
    await loseThePhone()
    const foreign = plantOnChain(pqcLock(await ecdsaPkHash(1, 0), 'ab'.repeat(32)), await markerFor(1, 0), 900_000)
    const found = await scanVaultPqc(w, ADMIN, lookup(), 'test')
    expect(found.outputs.map(o => o.txid).sort()).toEqual([a.txid, foreign].sort())
    yk.insertKey('K2')

    const result = await verifyRecoveredVaultPqc(w, ADMIN, 'Check')

    expect(result.outputs.map(o => o.txid)).toEqual([a.txid])
    expect(result.excluded.map(o => o.txid)).toEqual([foreign])
    expect(w.localVaultPqcOutpoints()).toEqual([`${a.txid}.0`])
    yk.insertKey('K2')
    await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    expect(w.localVaultPqcOutpoints()).toEqual([])
  })

  test('a meta already exists: refused (pqc-exists) before any tap, the meta unchanged', async () => {
    const meta = await setupVault()
    await depositToVaultPqc(w, ADMIN, 200_000)
    const challenge = jest.spyOn(yk, 'otpChallenge')
    const stored = await vaultPqcStore.getMeta()
    yk.insertKey('K1')

    await expect(verifyRecoveredVaultPqc(w, ADMIN, 'Check')).rejects.toMatchObject({ code: 'pqc-exists' })
    expect(challenge).not.toHaveBeenCalled()
    expect(await vaultPqcStore.getMeta()).toEqual(stored)
    expect(stored?.vaultId).toBe(meta.vaultId)
  })

  test('a meta written during the tap: the create-only write refuses (pqc-exists) and keeps it', async () => {
    await setupVault()
    await depositToVaultPqc(w, ADMIN, 200_000)
    const raced = (await vaultPqcStore.getMeta()) as VaultPqcMeta
    await loseThePhone()
    await scanVaultPqc(w, ADMIN, lookup(), 'test')
    yk.insertKey('K1')
    // A concurrent setup stores its meta while the recovery tap runs.
    const real = yk.otpChallenge.bind(yk)
    let written = false
    jest.spyOn(yk, 'otpChallenge').mockImplementation(async (serial: string, hex: string) => {
      if (!written) {
        written = true
        await vaultPqcStore.createMeta(vaultPqcStore.captureScopeToken(), raced, tagger)
      }
      return real(serial, hex)
    })

    await expect(verifyRecoveredVaultPqc(w, ADMIN, 'Check')).rejects.toMatchObject({ code: 'pqc-exists' })
    expect(await vaultPqcStore.getMeta()).toEqual(raced)
  })

  test('nothing unspent on chain to check a key against: refused (vault-empty) and no meta written', async () => {
    await setupVault()
    await depositToVaultPqc(w, ADMIN, 200_000)
    yk.insertKey('K1')
    await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    await loseThePhone()
    yk.insertKey('K1')

    await expect(verifyRecoveredVaultPqc(w, ADMIN, 'Check')).rejects.toMatchObject({ code: 'vault-empty' })
    expect(await vaultPqcStore.getMeta()).toBeNull()
  })
})

describe('serialised with the other Post-quantum operations', () => {
  /** Lets a test hold a wallet call open until it says so. */
  function gate(): { opened: Promise<void>; open: () => void } {
    let open!: () => void
    const opened = new Promise<void>(resolve => {
      open = resolve
    })
    return { opened, open }
  }
  const settle = () => new Promise(resolve => setTimeout(resolve, 20))

  test('a scan started during a withdrawal reads and changes nothing until the withdrawal is done', async () => {
    await setupVault()
    const deposit = await depositToVaultPqc(w, ADMIN, 200_000)
    const order: string[] = []
    const hold = gate()
    const realCreate = w.createAction.bind(w)
    jest.spyOn(w, 'createAction').mockImplementation(async (args: any) => {
      if (!args?.options?.sendWith && !order.includes('withdrawal builds')) {
        order.push('withdrawal builds')
        await hold.opened
      }
      return realCreate(args)
    })
    const chainLookup = lookup()
    const history = jest.spyOn(chainLookup, 'transactionsForLockingScript').mockImplementation(async hex => {
      if (!order.includes('scan reads the chain')) order.push('scan reads the chain')
      return chain.txidsForScript(hex)
    })
    const internalize = jest.spyOn(w, 'internalizeAction')

    yk.insertKey('K1')
    const withdrawal = withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw').then(r => {
      order.push('withdrawal done')
      return r
    })
    while (!order.includes('withdrawal builds')) await settle()
    const scan = scanVaultPqc(w, ADMIN, chainLookup, 'test')
    await settle()
    expect(history).not.toHaveBeenCalled()
    expect(order).toEqual(['withdrawal builds'])

    hold.open()
    await withdrawal
    const found = await scan
    expect(order).toEqual(['withdrawal builds', 'withdrawal done', 'scan reads the chain'])
    // The scan saw the chain after the spend: the spent deposit is not put back.
    expect(found.outputs).toEqual([])
    expect(internalize).not.toHaveBeenCalled()
    expect(w.localVaultPqcOutpoints()).not.toContain(`${deposit.txid}.0`)
  })

  test('a verify started during another Post-quantum operation waits for it', async () => {
    await setupVault()
    await depositToVaultPqc(w, ADMIN, 200_000)
    await loseThePhone()
    const hold = gate()
    const other = withVaultMutation(async () => {
      await hold.opened
    })
    const chainLookup = lookup()
    const reads = jest.spyOn(chainLookup, 'transactionsForLockingScript')
    setVaultChainLookup(chainLookup)
    const tap = jest.spyOn(yk, 'otpChallenge')
    ;(SecureStore.getItemAsync as jest.Mock).mockClear()

    yk.insertKey('K1')
    const verify = verifyRecoveredVaultPqc(w, ADMIN, 'Check')
    await settle()
    expect(SecureStore.getItemAsync).not.toHaveBeenCalled()
    expect(reads).not.toHaveBeenCalled()
    expect(tap).not.toHaveBeenCalled()

    hold.open()
    await other
    const result = await verify
    expect(result.outputs.map(o => o.index)).toEqual([0])
    expect(reads).toHaveBeenCalled()
  })
})
