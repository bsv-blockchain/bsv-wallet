/**
 * Post-quantum Vault withdraw: one tap, then per input the OTP value m_i, the
 * lock recompute, the wallet's ECDSA signature and the WOTS+ signature; strict
 * Spend of every input before signAction; a remainder re-lock with a marker;
 * the pool refill in the same tap. Deposits are made with depositToVaultPqc
 * against FakeVaultWallet, and the YubiKey is a MockYubiKey preset to the
 * Vault's OTP secrets, so every lock and unlock here is real.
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
// Spy on WOTS+ signing while keeping the real implementation.
jest.mock('../../core/services/vaultPqc/template', () => {
  const actual = jest.requireActual('../../core/services/vaultPqc/template')
  return { ...actual, wotsPlusSign: jest.fn(actual.wotsPlusSign) }
})

import { isVaultPqcAvailable } from '../../core/toolboxConfig'
import * as SecureStore from 'expo-secure-store'
import { Hash, LockingScript, P2PKH, PublicKey, Spend, Transaction, UnlockingScript, Utils } from '@bsv/sdk'
import { setMockDriver } from '../../core/services/vault/driver'
import { MockYubiKey } from '../../core/services/vault/mockYubiKey'
import { R1C_VERIFY_FLAGS, verifyVaultInput } from '../../core/services/vault/r1comb'
import { getVaultBalance } from '../../core/services/vault/transfers'
import { vaultStore } from '../../core/services/vault/vaultStore'
import { setVaultChainLookup } from '../../core/services/vault/markerLookup'
import { FakeChain, fakeChainLookup, FakeVaultWallet } from '../vault/testSupport/fakeVaultChain'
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
import { vaultPqcStore, type VaultPqcMeta } from '../../core/services/vaultPqc/store'
import { VAULT_PQC_UNLOCK_LEN, WotsPlusRfc8391, wotsPlusSign } from '../../core/services/vaultPqc/template'
import {
  refillVaultPqcPool,
  resolveHeldVaultPqcWithdrawal,
  withdrawFromVaultPqc
} from '../../core/services/vaultPqc/withdraw'

const ADMIN = 'admin.test'
const PRIMARY = Array.from({ length: 32 }, (_, k) => (k * 17 + 3) & 0xff)
const GENERATION = 1
const CREATED_AT = 1_700_000_000_000
const SECRET_1 = '0b'.repeat(20)
const SECRET_2 = '0c'.repeat(20)

let w: FakeVaultWallet
let chain: FakeChain
let yk: MockYubiKey
let scope: { identityKey: string; chain: 'test' }
let vaultId: string
const tagger = (m: VaultPqcMeta) => computeVaultPqcMetaTag(w as any, ADMIN, m, scope)

/** The key's answer for index i: what a tap gives for salt_i. */
async function mOf(i: number, serial = 'K1'): Promise<string> {
  const salt = Utils.toHex(await deriveSalt(w as any, ADMIN, vaultId, i))
  yk.insertKey(serial)
  return yk.otpChallenge(serial, salt)
}

async function wotsHashOf(i: number): Promise<string> {
  return Utils.toHex(WotsPlusRfc8391.wotsPublicKeyHash(wotsKeysFromM(await mOf(i)).publicKey))
}

/** A Vault whose check value and pool come from K1's real answers. K1 and K2
 * share the secret; K3 is listed but holds another secret. */
async function setupVault(poolSize = 20): Promise<VaultPqcMeta> {
  vaultId = await deriveVaultId(w as any, ADMIN, GENERATION)
  yk.insertKey('K1')
  const check = await yk.otpChallenge('K1', checkChallenge(vaultId))
  const pool = []
  for (let i = 0; i < poolSize; i++) pool.push({ index: i, wotsPublicKeyHash: await wotsHashOf(i) })
  const meta: VaultPqcMeta = {
    v: 1,
    vaultId,
    generation: GENERATION,
    createdAt: CREATED_AT,
    keys: [
      { serial: 'K1', nickname: 'one', enrolledAt: 1 },
      { serial: 'K2', nickname: 'two', enrolledAt: 2 },
      { serial: 'K3', nickname: 'other', enrolledAt: 3 }
    ],
    check,
    nextIndex: poolSize,
    pool
  }
  await vaultPqcStore.createMeta(vaultPqcStore.captureScopeToken(), meta, tagger)
  return meta
}

const currentMeta = async () => (await vaultPqcStore.getMeta()) as VaultPqcMeta

async function ecdsaPk(i: number): Promise<string> {
  return (
    await w.crypto.getPublicKey({
      protocolID: [...VAULT_PQC_KEY_PROTOCOL],
      keyID: `${GENERATION}-${i}`,
      counterparty: 'self'
    })
  ).publicKey
}

async function lockFor(i: number, wotsHashHex?: string): Promise<string> {
  const lock = new WotsPlusRfc8391().lock(
    Hash.hash160(Utils.toArray(await ecdsaPk(i), 'hex') as number[]),
    Utils.toArray(wotsHashHex ?? (await wotsHashOf(i)), 'hex') as number[]
  )
  return LockingScript.fromBinary(lock.toBinary()).toHex()
}

async function markerFor(i: number): Promise<string> {
  const { publicKey } = await w.crypto.getPublicKey({
    protocolID: [...VAULT_PQC_MARKER_PROTOCOL],
    keyID: markerKeyId('test', GENERATION, i),
    counterparty: 'self'
  })
  return new P2PKH().lock(PublicKey.fromString(publicKey).toAddress()).toHex()
}

/** Every input of a published spend passes Spend with R1C_VERIFY_FLAGS. */
function expectEveryInputSpends(tx: Transaction): void {
  tx.inputs.forEach((input, inputIndex) => {
    const source = input.sourceTransaction!.outputs[input.sourceOutputIndex]
    expect(WotsPlusRfc8391.isWotsPlusRfc8391(source.lockingScript as any)).toBe(true)
    expect(input.unlockingScript!.toBinary().length).toBeLessThanOrEqual(VAULT_PQC_UNLOCK_LEN)
    expect(
      verifyVaultInput({
        tx,
        inputIndex,
        sourceSatoshis: source.satoshis!,
        lockingScript: source.lockingScript,
        unlockingScript: input.unlockingScript!
      })
    ).toBe(true)
  })
  expect(R1C_VERIFY_FLAGS).toContain('CLEANSTACK')
}

/** createAction calls that build a transaction (not the sendWith release). */
const buildCalls = (spy: jest.SpyInstance) => spy.mock.calls.filter(([args]) => !(args as any)?.options?.sendWith)

/** Put a confirmed output with `lockHex` into `admin vault pqc` under index `i`. */
async function plantOutput(i: number, lockHex: string, satoshis: number, generation = GENERATION): Promise<string> {
  const tx = new Transaction(1, [], [{ satoshis, lockingScript: LockingScript.fromHex(lockHex) }], 0)
  chain.publish(tx)
  await w.internalizeAction({
    tx: tx.toAtomicBEEF(),
    outputs: [
      {
        outputIndex: 0,
        insertionRemittance: {
          basket: 'admin vault pqc',
          customInstructions: JSON.stringify({ v: 1, type: 'PQC', generation, index: i, createdAt: CREATED_AT })
        }
      }
    ]
  })
  return `${tx.id('hex')}.0`
}

beforeEach(async () => {
  ;(isVaultPqcAvailable as jest.Mock).mockReturnValue(true)
  ;(SecureStore as any).__clear()
  jest.clearAllMocks()
  chain = new FakeChain()
  setVaultChainLookup(fakeChainLookup(chain))
  w = new FakeVaultWallet(PRIMARY, chain)
  const { publicKey } = await w.crypto.getPublicKey({ identityKey: true })
  scope = { identityKey: publicKey, chain: 'test' }
  vaultPqcStore.configureScope(scope)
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

describe('withdrawFromVaultPqc', () => {
  test('withdraws all of two deposits in one transaction to the default basket', async () => {
    await setupVault()
    const small = await depositToVaultPqc(w, ADMIN, 200_000)
    const large = await depositToVaultPqc(w, ADMIN, 300_000)
    expect(w.localVaultPqcOutpoints()).toHaveLength(2)
    const create = jest.spyOn(w, 'createAction')
    const sign = jest.spyOn(w, 'signAction')
    const createSignature = jest.spyOn(w, 'createSignature')
    yk.insertKey('K2')

    const result = await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')

    expect(result).toEqual({
      txid: expect.stringMatching(/^[0-9a-f]{64}$/),
      cappedInputs: 0,
      unreachable: { count: 0, satoshis: 0, keys: [] },
      relinquished: []
    })
    const builds = buildCalls(create)
    expect(builds).toHaveLength(1)
    const [args] = builds[0] as [any]
    expect(args.version).toBe(1)
    expect(args.labels).toEqual(['vault', 'vault-withdraw', 'vault-pqc'])
    expect(args.outputs).toEqual([])
    expect(args.inputBEEF?.length).toBeGreaterThan(0)
    expect(args.options).toEqual({ randomizeOutputs: false, acceptDelayedBroadcast: false, trustSelf: 'known' })
    expect(args.inputs).toHaveLength(2)
    for (const input of args.inputs) expect(input.unlockingScriptLength).toBe(VAULT_PQC_UNLOCK_LEN)
    // Largest first.
    expect(args.inputs.map((i: any) => i.outpoint)).toEqual([`${large.txid}.0`, `${small.txid}.0`])
    expect(createSignature).toHaveBeenCalledTimes(2)
    for (const [sigArgs] of createSignature.mock.calls as any[]) {
      expect(sigArgs.protocolID).toEqual([2, 'vault pqc'])
      expect(sigArgs.counterparty).toBe('self')
      expect(sigArgs.hashToDirectlySign).toHaveLength(32)
    }
    expect(createSignature.mock.calls.map(([a]: any) => a.keyID).sort()).toEqual(['1-0', '1-1'])
    expect(wotsPlusSign).toHaveBeenCalledTimes(2)
    // No new Vault output: signAction broadcasts directly.
    expect(sign).toHaveBeenCalledWith(expect.objectContaining({ options: { acceptDelayedBroadcast: false } }), ADMIN)

    const tx = chain.tx(result.txid)!
    expect(tx.inputs).toHaveLength(2)
    expectEveryInputSpends(tx)
    // Every output is wallet change (P2PKH in the default basket); none is a Vault output.
    for (const output of tx.outputs) expect(output.lockingScript.toBinary()).toHaveLength(25)
    expect(w.localVaultPqcOutpoints()).toEqual([])
  })

  test('a partial withdrawal re-locks the remainder to a new index with a marker; it is spendable later', async () => {
    await setupVault()
    await depositToVaultPqc(w, ADMIN, 300_000)
    await depositToVaultPqc(w, ADMIN, 200_000)
    const create = jest.spyOn(w, 'createAction')
    const sign = jest.spyOn(w, 'signAction')
    yk.insertKey('K1')

    const result = await withdrawFromVaultPqc(w, ADMIN, 150_000, 'Withdraw')

    const [args] = buildCalls(create)[0] as [any]
    expect(args.labels).toEqual(['vault', 'vault-withdraw', 'vault-pqc'])
    expect(args.outputs).toHaveLength(2)
    const [vault, marker] = args.outputs
    expect(vault.satoshis).toBe(350_000)
    expect(vault.basket).toBe('admin vault pqc')
    expect(vault.lockingScript).toBe(await lockFor(2))
    expect(JSON.parse(vault.customInstructions)).toEqual({
      v: 1,
      type: 'PQC',
      generation: GENERATION,
      index: 2,
      createdAt: CREATED_AT
    })
    expect(marker).toEqual(expect.objectContaining({ satoshis: 1, lockingScript: await markerFor(2) }))
    expect(marker.basket).toBeUndefined()
    // A new Vault output: signed into noSend, then released with sendWith.
    expect(sign).toHaveBeenCalledWith(expect.objectContaining({ options: { noSend: true } }), ADMIN)
    const release = create.mock.calls.find(([a]) => (a as any)?.options?.sendWith)![0] as any
    expect(release.options.sendWith).toEqual([result.txid])

    const tx = chain.tx(result.txid)!
    expectEveryInputSpends(tx)
    expect(tx.outputs[0].lockingScript.toHex()).toBe(vault.lockingScript)
    expect(tx.outputs[1].lockingScript.toHex()).toBe(marker.lockingScript)
    expect((await currentMeta()).pool.map(p => p.index)).toEqual([...Array(17).keys()].map(k => k + 3))
    expect(w.localVaultPqcOutpoints()).toEqual([`${result.txid}.0`])

    // The re-locked remainder is itself spendable.
    const again = await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    const next = chain.tx(again.txid)!
    expect(next.inputs).toHaveLength(1)
    expect(next.inputs[0].sourceTransaction!.id('hex')).toBe(result.txid)
    expectEveryInputSpends(next)
    expect(w.localVaultPqcOutpoints()).toEqual([])
  })

  test('refuses an output whose lock differs', async () => {
    await setupVault()
    // A real deposit at index 0 is the larger input, so it comes first.
    await depositToVaultPqc(w, ADMIN, 400_000)
    // Index 1 leaves the pool as a deposit would, but its output carries
    // another WOTS+ hash: the ECDSA half matches, the tap-time recompute does not.
    const token = vaultPqcStore.captureScopeToken()
    await vaultPqcStore.takePoolEntry(token, await currentMeta(), tagger)
    const foreign = await plantOutput(1, await lockFor(1, '11'.repeat(32)), 150_000)
    const createSignature = jest.spyOn(w, 'createSignature')
    const sign = jest.spyOn(w, 'signAction')
    const abort = jest.spyOn(w, 'abortAction')
    const relinquish = jest.spyOn(w, 'relinquishOutput')
    yk.insertKey('K1')

    await expect(withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')).rejects.toMatchObject({
      code: 'pqc-foreign-output',
      details: expect.objectContaining({ index: 1, outpoints: foreign, count: 1, relinquished: foreign })
    })
    // No input was signed, not even the valid one before the mismatch.
    expect(createSignature).not.toHaveBeenCalled()
    expect(wotsPlusSign).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
    expect(abort).toHaveBeenCalledWith({ reference: expect.any(String) }, ADMIN)
    // Set aside after the abort, so the next withdrawal no longer selects it.
    expect(relinquish).toHaveBeenCalledTimes(1)
    expect(relinquish).toHaveBeenCalledWith({ basket: 'admin vault pqc', output: foreign }, ADMIN)
    expect(abort.mock.invocationCallOrder[0]).toBeLessThan(relinquish.mock.invocationCallOrder[0])
    expect(w.localVaultPqcOutpoints()).not.toContain(foreign)
  })

  test('refuses an output whose ECDSA half is not the wallet key for its index, before createAction', async () => {
    await setupVault()
    const token = vaultPqcStore.captureScopeToken()
    await vaultPqcStore.takePoolEntry(token, await currentMeta(), tagger)
    // Index 1's lock filed under index 0.
    await plantOutput(0, await lockFor(1), 400_000)
    const create = jest.spyOn(w, 'createAction')
    yk.insertKey('K1')

    await expect(withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')).rejects.toMatchObject({
      code: 'template-invalid'
    })
    expect(create).not.toHaveBeenCalled()
  })

  test('a key from another set is pqc-check-mismatch before any signature', async () => {
    await setupVault()
    await depositToVaultPqc(w, ADMIN, 300_000)
    const createSignature = jest.spyOn(w, 'createSignature')
    const sign = jest.spyOn(w, 'signAction')
    const abort = jest.spyOn(w, 'abortAction')
    const challenge = jest.spyOn(yk, 'otpChallenge')
    yk.insertKey('K3')

    await expect(withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')).rejects.toMatchObject({
      code: 'pqc-check-mismatch'
    })
    // Only the check challenge went to the key.
    expect(challenge).toHaveBeenCalledTimes(1)
    expect(createSignature).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
    expect(abort).toHaveBeenCalled()
    expect(w.localVaultPqcOutpoints()).toHaveLength(1)
  })

  test('the pool falls below 5: refilled to 20 in the same tap', async () => {
    await setupVault(6)
    await depositToVaultPqc(w, ADMIN, 300_000)
    await depositToVaultPqc(w, ADMIN, 200_000)
    expect((await currentMeta()).pool).toHaveLength(4)
    const challenge = jest.spyOn(yk, 'otpChallenge')
    yk.insertKey('K2')

    await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')

    // One tap: the check, two inputs, sixteen new indices.
    expect(challenge).toHaveBeenCalledTimes(1 + 2 + 16)
    const meta = await currentMeta()
    expect(meta.nextIndex).toBe(22)
    expect(meta.pool.map(p => p.index)).toEqual([...Array(20).keys()].map(k => k + 2))
    for (const entry of meta.pool.slice(4)) expect(entry.wotsPublicKeyHash).toBe(await wotsHashOf(entry.index))
    const token = vaultPqcStore.captureScopeToken()
    expect(await verifyVaultPqcMetaTag(w as any, ADMIN, meta, scope, await vaultPqcStore.getMetaTag(token))).toBe(true)
  })

  describe('with the Post-quantum switch off and a Vault enrolled', () => {
    test("withdraw 'all' succeeds, spends everything, and refills no pool", async () => {
      await setupVault(6)
      await depositToVaultPqc(w, ADMIN, 300_000)
      await depositToVaultPqc(w, ADMIN, 200_000)
      const poolBefore = (await currentMeta()).pool
      expect(poolBefore).toHaveLength(4)
      ;(isVaultPqcAvailable as jest.Mock).mockReturnValue(false)
      const challenge = jest.spyOn(yk, 'otpChallenge')
      const addEntries = jest.spyOn(vaultPqcStore, 'addPoolEntries')
      const take = jest.spyOn(vaultPqcStore, 'takePoolEntry')
      yk.insertKey('K2')

      const result = await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')

      expect(result.txid).toMatch(/^[0-9a-f]{64}$/)
      expect(w.localVaultPqcOutpoints()).toEqual([])
      // The tap and the check value still run: the check and two inputs, no refill answers.
      expect(challenge).toHaveBeenCalledTimes(1 + 2)
      expect(addEntries).not.toHaveBeenCalled()
      expect(take).not.toHaveBeenCalled()
      expect((await currentMeta()).pool).toEqual(poolBefore)
    })

    test('a partial withdrawal refuses with not-released before createAction', async () => {
      await setupVault()
      await depositToVaultPqc(w, ADMIN, 300_000)
      await depositToVaultPqc(w, ADMIN, 200_000)
      ;(isVaultPqcAvailable as jest.Mock).mockReturnValue(false)
      const create = jest.spyOn(w, 'createAction')
      await expect(withdrawFromVaultPqc(w, ADMIN, 100_000, 'Withdraw')).rejects.toMatchObject({ code: 'not-released' })
      expect(buildCalls(create)).toHaveLength(0)
      expect(w.localVaultPqcOutpoints()).toHaveLength(2)
    })
  })

  test('does not refill a pool of 5 or more', async () => {
    await setupVault(7)
    await depositToVaultPqc(w, ADMIN, 300_000)
    await depositToVaultPqc(w, ADMIN, 200_000)
    const challenge = jest.spyOn(yk, 'otpChallenge')
    yk.insertKey('K1')

    await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')

    expect(challenge).toHaveBeenCalledTimes(1 + 2)
    expect((await currentMeta()).pool.map(p => p.index)).toEqual([2, 3, 4, 5, 6])
  })

  test('returns the remainder index when the tap fails before signAction', async () => {
    await setupVault()
    await depositToVaultPqc(w, ADMIN, 300_000)
    yk.insertKey('K3')

    await expect(withdrawFromVaultPqc(w, ADMIN, 100_000, 'Withdraw')).rejects.toMatchObject({
      code: 'pqc-check-mismatch'
    })
    expect((await currentMeta()).pool[0].index).toBe(1)
  })

  /** A held Post-quantum withdrawal of the deposit at `txid`, as listActions reports it. */
  const heldWithdraw = (txid: string, status: 'nosend' | 'unsigned') => ({
    ...(status === 'unsigned' ? {} : { txid: 'ab'.repeat(32) }),
    reference: `held-${status}`,
    status,
    labels: ['vault', 'vault-withdraw', 'vault-pqc'],
    inputs: [
      {
        sourceOutpoint: `${txid}.0`,
        sourceSatoshis: 300_000,
        sourceLockingScript: chain.tx(txid)!.outputs[0].lockingScript.toHex()
      }
    ],
    outputs: []
  })

  test('refuses while a signed Post-quantum withdrawal is held, even though its output is not listed', async () => {
    await setupVault()
    const { txid } = await depositToVaultPqc(w, ADMIN, 300_000)
    jest.spyOn(w, 'listActions').mockResolvedValue({ actions: [heldWithdraw(txid, 'nosend')], totalActions: 1 })
    // The reserved output is not spendable, so the wallet does not list it.
    jest.spyOn(w, 'listOutputs').mockResolvedValue({ outputs: [], totalOutputs: 0 })
    const create = jest.spyOn(w, 'createAction')
    const abort = jest.spyOn(w, 'abortAction')
    yk.insertKey('K1')

    await expect(withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')).rejects.toMatchObject({ code: 'action-pending' })
    expect(create).not.toHaveBeenCalled()
    expect(abort).not.toHaveBeenCalled()
  })

  test('aborts an unsigned orphan withdrawal that hides its output, then withdraws', async () => {
    await setupVault()
    const { txid } = await depositToVaultPqc(w, ADMIN, 300_000)
    const realList = w.listOutputs.bind(w)
    let orphanAborted = false
    jest
      .spyOn(w, 'listActions')
      .mockImplementation(async () =>
        orphanAborted
          ? { actions: [], totalActions: 0 }
          : { actions: [heldWithdraw(txid, 'unsigned')], totalActions: 1 }
      )
    jest
      .spyOn(w, 'listOutputs')
      .mockImplementation(async (args: any) => (orphanAborted ? realList(args) : { outputs: [], totalOutputs: 0 }))
    const realAbort = w.abortAction.bind(w)
    const abort = jest.spyOn(w, 'abortAction').mockImplementation(async (args: any) => {
      if (args.reference === 'held-unsigned') orphanAborted = true
      return realAbort(args)
    })
    yk.insertKey('K1')

    const result = await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')

    expect(abort).toHaveBeenCalledWith({ reference: 'held-unsigned' }, ADMIN)
    expect(chain.tx(result.txid)!.inputs[0].sourceTransaction!.id('hex')).toBe(txid)
  })

  test('leaves an output of another generation alone and reports it as unreachable', async () => {
    await setupVault()
    const { txid } = await depositToVaultPqc(w, ADMIN, 300_000)
    await plantOutput(0, await lockFor(5), 250_000, GENERATION + 1)
    yk.insertKey('K1')

    const result = await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')

    expect(result.unreachable).toEqual({ count: 1, satoshis: 250_000, keys: [] })
    const tx = chain.tx(result.txid)!
    expect(tx.inputs.map(i => i.sourceTransaction!.id('hex'))).toEqual([txid])
    expectEveryInputSpends(tx)
    expect(w.localVaultPqcOutpoints()).toHaveLength(1)
  })

  /** The wallet's record of completed withdrawals: listActions reports them
   * with their inputs' source scripts, as the real wallet does. */
  function recordWithdrawals(): { record: (txid: string) => void } {
    const rows: any[] = []
    jest.spyOn(w, 'listActions').mockImplementation(async () => ({ actions: rows, totalActions: rows.length }))
    return {
      record: (txid: string) => {
        const tx = chain.tx(txid)!
        rows.push({
          txid,
          status: 'completed',
          labels: ['vault', 'vault-withdraw', 'vault-pqc'],
          inputs: tx.inputs.map(i => ({
            sourceOutpoint: `${i.sourceTransaction!.id('hex')}.${i.sourceOutputIndex}`,
            sourceSatoshis: i.sourceTransaction!.outputs[i.sourceOutputIndex].satoshis,
            sourceLockingScript: i.sourceTransaction!.outputs[i.sourceOutputIndex].lockingScript.toHex()
          }))
        })
      }
    }
  }

  test('two copies of one lock at one index: spends the largest, sets the copy aside after the broadcast; the index never signs again', async () => {
    await setupVault()
    const token = vaultPqcStore.captureScopeToken()
    await vaultPqcStore.takePoolEntry(token, await currentMeta(), tagger)
    const lock = await lockFor(0)
    const large = await plantOutput(0, lock, 400_000)
    const small = await plantOutput(0, lock, 300_000)
    const wallet = recordWithdrawals()
    const relinquish = jest.spyOn(w, 'relinquishOutput')
    const sign = jest.spyOn(w, 'signAction')
    yk.insertKey('K1')

    const result = await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')

    expect(result.unreachable).toEqual({ count: 1, satoshis: 300_000, keys: [] })
    expect(result.relinquished).toEqual([small])
    const tx = chain.tx(result.txid)!
    expect(tx.inputs.map(i => `${i.sourceTransaction!.id('hex')}.${i.sourceOutputIndex}`)).toEqual([large])
    expectEveryInputSpends(tx)
    // Removed only after the spend was handed to the network.
    expect(relinquish).toHaveBeenCalledWith({ basket: 'admin vault pqc', output: small }, ADMIN)
    expect(sign.mock.invocationCallOrder[0]).toBeLessThan(relinquish.mock.invocationCallOrder[0])
    expect(w.localVaultPqcOutpoints()).toEqual([])
    wallet.record(result.txid)

    const next = await depositToVaultPqc(w, ADMIN, 200_000)
    const createSignature = jest.spyOn(w, 'createSignature')
    yk.insertKey('K1')
    const second = await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    expect(createSignature.mock.calls.map(([a]: any) => a.keyID)).toEqual([`${GENERATION}-${next.index}`])
    expect(chain.tx(second.txid)!.inputs.map(i => i.sourceTransaction!.id('hex'))).toEqual([next.txid])
  })

  test('the copy survives a failed set-aside; the next withdrawal leaves it out, proves it and sets it aside', async () => {
    await setupVault()
    const token = vaultPqcStore.captureScopeToken()
    await vaultPqcStore.takePoolEntry(token, await currentMeta(), tagger)
    const lock = await lockFor(0)
    await plantOutput(0, lock, 400_000)
    const small = await plantOutput(0, lock, 300_000)
    const wallet = recordWithdrawals()
    const realRelinquish = w.relinquishOutput.bind(w)
    const relinquish = jest.spyOn(w, 'relinquishOutput').mockRejectedValueOnce(new Error('database locked'))
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined)
    yk.insertKey('K1')

    const first = await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    expect(first.relinquished).toEqual([])
    expect(log).toHaveBeenCalledWith('[vault-pqc] spent copy not set aside:', 'database locked')
    log.mockRestore()
    expect(w.localVaultPqcOutpoints()).toEqual([small])
    wallet.record(first.txid)

    relinquish.mockImplementation(realRelinquish)
    const next = await depositToVaultPqc(w, ADMIN, 200_000)
    const createSignature = jest.spyOn(w, 'createSignature')
    yk.insertKey('K1')
    const second = await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')

    // Index 0 never signs again: only the new deposit's index does.
    expect(createSignature.mock.calls.map(([a]: any) => a.keyID)).toEqual([`${GENERATION}-${next.index}`])
    expect(chain.tx(second.txid)!.inputs.map(i => i.sourceTransaction!.id('hex'))).toEqual([next.txid])
    expect(second.unreachable).toEqual({ count: 1, satoshis: 300_000, keys: [] })
    expect(second.relinquished).toEqual([small])
    expect(w.localVaultPqcOutpoints()).toEqual([])
  })

  test('an earlier withdrawal whose inputs the wallet cannot show: refused before createAction', async () => {
    await setupVault()
    await depositToVaultPqc(w, ADMIN, 200_000)
    jest.spyOn(w, 'listActions').mockImplementation(async () => ({
      actions: [
        {
          txid: 'dd'.repeat(32),
          status: 'completed',
          labels: ['vault', 'vault-withdraw', 'vault-pqc'],
          inputs: [{ sourceOutpoint: `${'ee'.repeat(32)}.0`, sourceSatoshis: 1 }]
        }
      ],
      totalActions: 1
    }))
    const create = jest.spyOn(w, 'createAction')
    yk.insertKey('K1')

    await expect(withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')).rejects.toMatchObject({ code: 'no-transaction' })
    expect(create).not.toHaveBeenCalled()
  })

  test('a larger foreign copy at the index of a real output: the first withdrawal sets it aside, the second spends the real one', async () => {
    await setupVault()
    const real = await depositToVaultPqc(w, ADMIN, 200_000)
    const foreign = await plantOutput(0, await lockFor(0, 'ab'.repeat(32)), 500_000)
    const createSignature = jest.spyOn(w, 'createSignature')
    const relinquish = jest.spyOn(w, 'relinquishOutput')
    yk.insertKey('K1')

    await expect(withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')).rejects.toMatchObject({
      code: 'pqc-foreign-output',
      details: expect.objectContaining({ outpoints: foreign, relinquished: foreign })
    })
    expect(createSignature).not.toHaveBeenCalled()
    expect(wotsPlusSign).not.toHaveBeenCalled()
    expect(relinquish).toHaveBeenCalledTimes(1)
    expect(w.localVaultPqcOutpoints()).toEqual([`${real.txid}.0`])

    yk.insertKey('K1')
    const result = await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    const tx = chain.tx(result.txid)!
    expect(tx.inputs.map(i => i.sourceTransaction!.id('hex'))).toEqual([real.txid])
    expectEveryInputSpends(tx)
    expect(w.localVaultPqcOutpoints()).toEqual([])
  })

  test('a foreign copy with an unauthenticated meta: refused, nothing relinquished', async () => {
    await setupVault()
    const real = await depositToVaultPqc(w, ADMIN, 200_000)
    const foreign = await plantOutput(0, await lockFor(0, 'ab'.repeat(32)), 500_000)
    await SecureStore.setItemAsync(`vault_pqc_meta_authority_tag_v1_test_${scope.identityKey}`, 'forged')
    const createSignature = jest.spyOn(w, 'createSignature')
    const relinquish = jest.spyOn(w, 'relinquishOutput')
    yk.insertKey('K1')

    await expect(withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')).rejects.toMatchObject({
      code: 'pqc-foreign-output'
    })
    expect(createSignature).not.toHaveBeenCalled()
    expect(wotsPlusSign).not.toHaveBeenCalled()
    expect(relinquish).not.toHaveBeenCalled()
    expect(w.localVaultPqcOutpoints()).toEqual([`${real.txid}.0`, foreign].sort())
  })

  test('never aborts once the remainder broadcast was attempted, and keeps its index used', async () => {
    await setupVault()
    await depositToVaultPqc(w, ADMIN, 300_000)
    const real = w.createAction.bind(w)
    jest
      .spyOn(w, 'createAction')
      .mockImplementation(async (args: any) =>
        args?.options?.sendWith ? Promise.reject(new Error('network down')) : real(args)
      )
    const abort = jest.spyOn(w, 'abortAction')
    yk.insertKey('K1')

    await expect(withdrawFromVaultPqc(w, ADMIN, 100_000, 'Withdraw')).rejects.toThrow('network down')
    expect(abort).not.toHaveBeenCalled()
    // Index 1 went to the remainder and stays out of the pool.
    expect((await currentMeta()).pool[0].index).toBe(2)
  })

  test('rethrows a reservation refusal from createAction: no abort, no retry, no signature', async () => {
    await setupVault()
    const { txid } = await depositToVaultPqc(w, ADMIN, 300_000)
    const refusal = new Error(
      `The inputs[0] parameter must be spendable output. output ${txid}:0 appears to have been spent (spendable=false). [WERR_INVALID_PARAMETER]`
    )
    const create = jest.spyOn(w, 'createAction').mockRejectedValue(refusal)
    const listActions = jest.spyOn(w, 'listActions')
    const abort = jest.spyOn(w, 'abortAction')
    const createSignature = jest.spyOn(w, 'createSignature')
    const sign = jest.spyOn(w, 'signAction')
    const challenge = jest.spyOn(yk, 'otpChallenge')
    yk.insertKey('K1')

    await expect(withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')).rejects.toBe(refusal)
    expect(create).toHaveBeenCalledTimes(1)
    // Only the held-spend scan listed actions; no all-label reservation scan.
    for (const [args] of listActions.mock.calls as any[]) expect(args.labels).toEqual(['vault-pqc'])
    expect(abort).not.toHaveBeenCalled()
    expect(challenge).not.toHaveBeenCalled()
    expect(createSignature).not.toHaveBeenCalled()
    expect(wotsPlusSign).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
  })

  test.each([
    ['a non-final input sequence', (tx: Transaction) => (tx.inputs[0].sequence = 0xfffffffe)],
    ['a lockTime', (tx: Transaction) => (tx.lockTime = 500_000)]
  ])('refuses a signable transaction with %s before any signature', async (_what, mutate) => {
    await setupVault()
    await depositToVaultPqc(w, ADMIN, 300_000)
    const real = w.createAction.bind(w)
    jest.spyOn(w, 'createAction').mockImplementation(async (args: any) => {
      const result = await real(args)
      if (!result.signableTransaction) return result
      const tx = Transaction.fromAtomicBEEF(result.signableTransaction.tx)
      mutate(tx)
      return { signableTransaction: { ...result.signableTransaction, tx: tx.toAtomicBEEF() } }
    })
    const createSignature = jest.spyOn(w, 'createSignature')
    const abort = jest.spyOn(w, 'abortAction')
    yk.insertKey('K1')

    await expect(withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')).rejects.toMatchObject({ code: 'no-transaction' })
    expect(createSignature).not.toHaveBeenCalled()
    expect(wotsPlusSign).not.toHaveBeenCalled()
    expect(abort).toHaveBeenCalledWith({ reference: expect.any(String) }, ADMIN)
  })

  test('a partial withdrawal with an empty pool refuses with pqc-pool-empty before createAction', async () => {
    await setupVault(1)
    await depositToVaultPqc(w, ADMIN, 300_000)
    expect((await currentMeta()).pool).toEqual([])
    const create = jest.spyOn(w, 'createAction')
    yk.insertKey('K1')

    await expect(withdrawFromVaultPqc(w, ADMIN, 100_000, 'Withdraw')).rejects.toMatchObject({ code: 'pqc-pool-empty' })
    expect(create).not.toHaveBeenCalled()
  })

  test('refuses an amount above the balance and a bad amount before any tap', async () => {
    await setupVault()
    await depositToVaultPqc(w, ADMIN, 300_000)
    const challenge = jest.spyOn(yk, 'otpChallenge')
    yk.insertKey('K1')

    await expect(withdrawFromVaultPqc(w, ADMIN, 400_000, 'Withdraw')).rejects.toMatchObject({
      code: 'amount-exceeds-balance'
    })
    await expect(withdrawFromVaultPqc(w, ADMIN, 0, 'Withdraw')).rejects.toMatchObject({ code: 'below-dust' })
    await expect(
      withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw', { isOnline: async () => false })
    ).rejects.toMatchObject({
      code: 'requires-online'
    })
    expect(challenge).not.toHaveBeenCalled()
  })

  test('an empty Post-quantum Vault is vault-empty', async () => {
    await setupVault()
    await expect(withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')).rejects.toMatchObject({ code: 'vault-empty' })
  })
})

describe('R1Comb isolation', () => {
  test('a held Post-quantum withdrawal does not make R1Comb refuse', async () => {
    await setupVault()
    const { txid } = await depositToVaultPqc(w, ADMIN, 300_000)
    const source = chain.tx(txid)!.outputs[0]
    const held = {
      txid: 'ab'.repeat(32),
      reference: 'held-withdraw',
      status: 'nosend',
      labels: ['vault', 'vault-withdraw', 'vault-pqc'],
      inputs: [
        { sourceOutpoint: `${txid}.0`, sourceSatoshis: 300_000, sourceLockingScript: source.lockingScript.toHex() }
      ],
      outputs: [
        {
          satoshis: 150_000,
          spendable: true,
          lockingScript: await lockFor(1),
          outputIndex: 0,
          basket: 'admin vault pqc'
        }
      ]
    }
    const listActions = jest.spyOn(w, 'listActions').mockResolvedValue({ actions: [held], totalActions: 1 })
    vaultStore.configureScope(scope)

    await expect(getVaultBalance(w, ADMIN)).resolves.toBe(0)

    // The same action without the label is an R1Comb spend R1Comb cannot read.
    listActions.mockResolvedValue({ actions: [{ ...held, labels: ['vault', 'vault-withdraw'] }], totalActions: 1 })
    await expect(getVaultBalance(w, ADMIN)).rejects.toMatchObject({ code: 'template-invalid' })
  })
})

describe('resolveHeldVaultPqcWithdrawal', () => {
  /** A held withdrawal row as listActions reports it, spending the deposit at `txid`. */
  const heldRow = (txid: string, extra: { status: string } & Record<string, unknown>) => ({
    reference: 'held-ref',
    labels: ['vault', 'vault-withdraw', 'vault-pqc'],
    inputs: [
      {
        sourceOutpoint: `${txid}.0`,
        sourceSatoshis: 300_000,
        sourceLockingScript: chain.tx(txid)!.outputs[0].lockingScript.toHex()
      }
    ],
    outputs: [],
    ...extra
  })

  test('reports nothing-held when no withdrawal is held', async () => {
    await setupVault()
    expect(await resolveHeldVaultPqcWithdrawal(w, ADMIN)).toEqual({ kind: 'nothing-held' })
  })

  test('re-sends an interrupted remainder withdrawal with the same txid; a later withdrawal works', async () => {
    await setupVault()
    const { txid: depositTxid } = await depositToVaultPqc(w, ADMIN, 300_000)
    const realCreate = w.createAction.bind(w)
    const create = jest
      .spyOn(w, 'createAction')
      .mockImplementation(async (args: any) =>
        args?.options?.sendWith ? Promise.reject(new Error('network down')) : realCreate(args)
      )
    const sign = jest.spyOn(w, 'signAction')
    const abort = jest.spyOn(w, 'abortAction')
    yk.insertKey('K1')
    await expect(withdrawFromVaultPqc(w, ADMIN, 100_000, 'Withdraw')).rejects.toThrow('network down')
    const heldTxid = (await sign.mock.results[0].value).txid as string
    const listActions = jest
      .spyOn(w, 'listActions')
      .mockResolvedValue({ actions: [heldRow(depositTxid, { status: 'nosend', txid: heldTxid })], totalActions: 1 })

    // The withdrawal gate refuses while it is held.
    await expect(withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')).rejects.toMatchObject({ code: 'action-pending' })

    create.mockImplementation(realCreate)
    expect(await resolveHeldVaultPqcWithdrawal(w, ADMIN)).toEqual({ kind: 'broadcast' })
    expect(create).toHaveBeenLastCalledWith(
      { description: 'Broadcast Post-quantum Vault withdrawal', options: { sendWith: [heldTxid] } },
      ADMIN
    )
    expect(abort).not.toHaveBeenCalled()
    expect(chain.tx(heldTxid)).toBeDefined()
    expectEveryInputSpends(chain.tx(heldTxid)!)

    // The remainder it created is spendable once nothing is held.
    listActions.mockResolvedValue({ actions: [], totalActions: 0 })
    const later = await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    expect(chain.tx(later.txid)!.inputs[0].sourceTransaction!.id('hex')).toBe(heldTxid)
  })

  test('reports failed, without aborting, when the re-send is not confirmed', async () => {
    await setupVault()
    const { txid } = await depositToVaultPqc(w, ADMIN, 300_000)
    jest
      .spyOn(w, 'listActions')
      .mockResolvedValue({ actions: [heldRow(txid, { status: 'nosend', txid: 'cd'.repeat(32) })], totalActions: 1 })
    jest.spyOn(w, 'createAction').mockResolvedValue({})
    const abort = jest.spyOn(w, 'abortAction')

    expect(await resolveHeldVaultPqcWithdrawal(w, ADMIN)).toMatchObject({
      kind: 'failed',
      error: expect.objectContaining({ code: 'no-transaction' })
    })
    expect(abort).not.toHaveBeenCalled()
  })

  test('aborts an unsigned held withdrawal and leaves the pool alone', async () => {
    await setupVault()
    const { txid } = await depositToVaultPqc(w, ADMIN, 300_000)
    jest
      .spyOn(w, 'listActions')
      .mockResolvedValue({ actions: [heldRow(txid, { status: 'unsigned' })], totalActions: 1 })
    const abort = jest.spyOn(w, 'abortAction')
    const create = jest.spyOn(w, 'createAction')
    const poolBefore = (await currentMeta()).pool

    expect(await resolveHeldVaultPqcWithdrawal(w, ADMIN)).toEqual({ kind: 'aborted', references: ['held-ref'] })
    expect(abort).toHaveBeenCalledWith({ reference: 'held-ref' }, ADMIN)
    expect(create).not.toHaveBeenCalled()
    expect((await currentMeta()).pool).toEqual(poolBefore)
  })

  test('reports an unrecognised held withdrawal as failed; the withdrawal refuses on it too', async () => {
    await setupVault()
    const { txid } = await depositToVaultPqc(w, ADMIN, 300_000)
    // A signed held "withdrawal" whose input is ordinary P2PKH, not a Vault lock.
    const row = heldRow(txid, { status: 'nosend', txid: 'cd'.repeat(32) })
    row.inputs[0].sourceLockingScript = new P2PKH().lock(Utils.toArray('f3'.repeat(20), 'hex')).toHex()
    jest.spyOn(w, 'listActions').mockResolvedValue({ actions: [row], totalActions: 1 })
    const abort = jest.spyOn(w, 'abortAction')
    const create = jest.spyOn(w, 'createAction')

    expect(await resolveHeldVaultPqcWithdrawal(w, ADMIN)).toMatchObject({
      kind: 'failed',
      error: expect.objectContaining({ code: 'action-pending' })
    })
    expect(abort).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
    yk.insertKey('K1')
    await expect(withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')).rejects.toMatchObject({ code: 'action-pending' })
  })

  test('refuses two signed held withdrawals', async () => {
    await setupVault()
    const { txid } = await depositToVaultPqc(w, ADMIN, 300_000)
    jest.spyOn(w, 'listActions').mockResolvedValue({
      actions: [
        heldRow(txid, { status: 'nosend', txid: 'cd'.repeat(32), reference: 'a' }),
        heldRow(txid, { status: 'nosend', txid: 'ce'.repeat(32), reference: 'b' })
      ],
      totalActions: 2
    })
    const create = jest.spyOn(w, 'createAction')
    expect(await resolveHeldVaultPqcWithdrawal(w, ADMIN)).toMatchObject({
      kind: 'failed',
      error: expect.objectContaining({ code: 'action-pending' })
    })
    expect(create).not.toHaveBeenCalled()
  })
})

describe('refillVaultPqcPool', () => {
  test('refills an empty pool to 20 entries contiguous from nextIndex', async () => {
    await setupVault(3)
    const token = vaultPqcStore.captureScopeToken()
    for (let k = 0; k < 3; k++) await vaultPqcStore.takePoolEntry(token, await currentMeta(), tagger)
    expect((await currentMeta()).pool).toEqual([])
    const challenge = jest.spyOn(yk, 'otpChallenge')
    yk.insertKey('K2')

    expect(await refillVaultPqcPool(w, ADMIN, 'Refill')).toBe(20)

    expect(challenge).toHaveBeenCalledTimes(1 + 20)
    const meta = await currentMeta()
    expect(meta.nextIndex).toBe(23)
    expect(meta.pool.map(p => p.index)).toEqual([...Array(20).keys()].map(k => k + 3))
    for (const entry of meta.pool) expect(entry.wotsPublicKeyHash).toBe(await wotsHashOf(entry.index))
    expect(await verifyVaultPqcMetaTag(w as any, ADMIN, meta, scope, await vaultPqcStore.getMetaTag(token))).toBe(true)

    // The refilled pool serves a partial withdrawal's remainder.
    await depositToVaultPqc(w, ADMIN, 300_000)
    yk.insertKey('K1')
    await expect(withdrawFromVaultPqc(w, ADMIN, 100_000, 'Withdraw')).resolves.toMatchObject({ cappedInputs: 0 })
  })

  test('a key from another set is pqc-check-mismatch and nothing is added', async () => {
    await setupVault(2)
    const before = await currentMeta()
    yk.insertKey('K3')

    await expect(refillVaultPqcPool(w, ADMIN, 'Refill')).rejects.toMatchObject({ code: 'pqc-check-mismatch' })
    expect(await currentMeta()).toEqual(before)
  })

  test('a full pool adds nothing, without a tap', async () => {
    await setupVault(20)
    const challenge = jest.spyOn(yk, 'otpChallenge')
    yk.insertKey('K1')

    expect(await refillVaultPqcPool(w, ADMIN, 'Refill')).toBe(0)
    expect(challenge).not.toHaveBeenCalled()
  })

  test('refuses a meta whose authority tag does not verify, and the release gate', async () => {
    await setupVault(2)
    const token = vaultPqcStore.captureScopeToken()
    const meta = await currentMeta()
    await SecureStore.setItemAsync(token.storageKey, JSON.stringify({ ...meta, pool: [] }))
    const challenge = jest.spyOn(yk, 'otpChallenge')
    yk.insertKey('K1')

    await expect(refillVaultPqcPool(w, ADMIN, 'Refill')).rejects.toMatchObject({ code: 'template-invalid' })
    await expect(refillVaultPqcPool(w, ADMIN, 'Refill', { vaultEnabled: () => false })).rejects.toMatchObject({
      code: 'not-released'
    })
    expect(challenge).not.toHaveBeenCalled()
  })
})

/**
 * The withdrawal transaction the toolbox builds, run through the @bsv/sdk
 * script interpreter. The source lock is checked against the
 * script-templates wots-plus-rfc8391 SPEC (length, head bytes and template
 * hash, computed here, not by the template library), so a toolbox that
 * built any other script fails here even if its own lock and unlock agree.
 */
describe('withdrawal against the wots-plus-rfc8391 standard', () => {
  // SPEC section 2.3: hash256 of bytes 0..2, 23..29 and 62..end.
  const TEMPLATE_HASH = 'ac209e2592844c0a2892fbe028270b96f1f62f36081d85e921a0dff05bf6e769'

  function spendInput(tx: Transaction, inputIndex: number, unlockingScript: UnlockingScript): boolean {
    const input = tx.inputs[inputIndex]
    const source = input.sourceTransaction!.outputs[input.sourceOutputIndex]
    try {
      return new Spend({
        sourceTXID: input.sourceTransaction!.id('hex'),
        sourceOutputIndex: input.sourceOutputIndex,
        sourceSatoshis: source.satoshis!,
        lockingScript: source.lockingScript,
        transactionVersion: tx.version,
        otherInputs: tx.inputs.filter((_, i) => i !== inputIndex),
        outputs: tx.outputs,
        unlockingScript,
        inputIndex,
        inputSequence: input.sequence ?? 0xffffffff,
        lockTime: tx.lockTime
      }).validate()
    } catch {
      return false
    }
  }

  test('input 0 is a canonical lock, and the interpreter accepts it and rejects a tampered WOTS+ signature', async () => {
    await setupVault()
    await depositToVaultPqc(w, ADMIN, 250_000)
    yk.insertKey('K1')

    const result = await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')

    const tx = chain.tx(result.txid)!
    const input = tx.inputs[0]
    const lock = input.sourceTransaction!.outputs[input.sourceOutputIndex].lockingScript.toBinary()
    expect(lock).toHaveLength(39_619)
    expect(Utils.toHex(lock.slice(0, 3))).toBe('76a914')
    expect(Utils.toHex(lock.slice(23, 30))).toBe('88787cad78a820')
    const templateHash = Hash.hash256([...lock.slice(0, 3), ...lock.slice(23, 30), ...lock.slice(62)])
    expect(Utils.toHex(templateHash)).toBe(TEMPLATE_HASH)
    // ecdsaHash commits to the wallet's key for index 0.
    expect(Utils.toHex(lock.slice(3, 23))).toBe(Utils.toHex(Hash.hash160(Utils.toArray(await ecdsaPk(0), 'hex'))))

    // Unlock: push(wotsSig 2,144) push(wotsPk 104) push(ecdsaSig) push(ecdsaPk 33).
    const unlock = input.unlockingScript!
    const chunks = unlock.chunks.map(c => c.data ?? [])
    expect(chunks.map(c => c.length).filter((_, k) => k !== 2)).toEqual([2144, 104, 33])
    expect(unlock.toBinary().length).toBeLessThanOrEqual(2361)
    const [wotsSig, wotsPk, ecdsaSig] = chunks
    expect(ecdsaSig[ecdsaSig.length - 1]).toBe(0x41)
    expect(Utils.toHex(Hash.sha256(wotsPk))).toBe(Utils.toHex(lock.slice(30, 62)))
    expect(Utils.toHex(Hash.sha256(wotsPk))).toBe(await wotsHashOf(0))

    expect(spendInput(tx, 0, UnlockingScript.fromBinary(unlock.toBinary()))).toBe(true)

    const tampered = [...wotsSig]
    tampered[100] ^= 0x01
    const bad = new UnlockingScript().writeBin(tampered).writeBin(wotsPk).writeBin(ecdsaSig).writeBin(chunks[3])
    expect(bad.toBinary()).toHaveLength(unlock.toBinary().length)
    expect(spendInput(tx, 0, bad)).toBe(false)
  })
})

describe('the first deposit of a Vault that setup made without a look at the chain', () => {
  /** What an earlier Vault of this wallet left at index 0 of generation 1. */
  async function earlierVault(spent: boolean): Promise<void> {
    const lock = LockingScript.fromHex(await lockFor(0, '77'.repeat(32)))
    const marker = LockingScript.fromHex(await markerFor(0))
    const old = new Transaction(
      1,
      [],
      [
        { satoshis: 200_000, lockingScript: lock },
        { satoshis: 1, lockingScript: marker }
      ],
      0
    )
    const txid = chain.publish(old)
    if (!spent) return
    const change = { satoshis: 1, lockingScript: new P2PKH().lock(Array(20).fill(1)) }
    const input = {
      sourceTXID: txid,
      sourceOutputIndex: 0,
      sequence: 0xffffffff,
      unlockingScript: LockingScript.fromHex('') as never
    }
    chain.publish(new Transaction(1, [input], [change], 0))
  }

  test('a Vault that already took a deposit is never asked about and never moves', async () => {
    await setupVault()
    await depositToVaultPqc(w, ADMIN, 300_000)
    const before = await currentMeta()
    // its own marker is on chain now: an answer "generation 1 is used" is about itself
    const ask = jest.fn(async () => {
      throw new Error('not to be asked')
    })
    setVaultChainLookup({ transactionsForLockingScript: ask, transactionForTxid: ask, outputStatus: ask })

    expect((await depositToVaultPqc(w, ADMIN, 200_000)).index).toBe(1)
    expect(await refillVaultPqcPool(w, ADMIN, 'Refill')).toBe(2)

    expect(ask).not.toHaveBeenCalled()
    expect(await currentMeta()).toMatchObject({ generation: 1, vaultId: before.vaultId, check: before.check })
    await expect(withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')).resolves.toMatchObject({
      unreachable: { count: 0 }
    })
  })

  test('no earlier Vault: it deposits at once and stays', async () => {
    await setupVault()
    expect((await depositToVaultPqc(w, ADMIN, 200_000)).index).toBe(0)
    expect((await currentMeta()).generation).toBe(1)
  })

  test('an emptied earlier Vault: one tap moves this one, and its money can come out', async () => {
    const old = await setupVault()
    await earlierVault(true)
    const create = jest.spyOn(w, 'createAction')
    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'pqc-pool-empty' })
    expect(create).not.toHaveBeenCalled()
    expect(await currentMeta()).toEqual(old)

    // a key of another set proves nothing, so nothing moves
    yk.insertKey('K3')
    await expect(refillVaultPqcPool(w, ADMIN, 'Refill')).rejects.toMatchObject({ code: 'pqc-check-mismatch' })
    expect(await currentMeta()).toEqual(old)

    yk.insertKey('K2')
    expect(await refillVaultPqcPool(w, ADMIN, 'Refill')).toBe(20)
    const moved = await currentMeta()
    expect(moved).toMatchObject({ generation: 2, keys: old.keys, nextIndex: 20 })
    expect(moved.vaultId).toBe(await deriveVaultId(w as any, ADMIN, 2))
    const tag = await vaultPqcStore.getMetaTag(vaultPqcStore.captureScopeToken())
    expect(await verifyVaultPqcMetaTag(w as any, ADMIN, moved, scope, tag)).toBe(true)

    await depositToVaultPqc(w, ADMIN, 300_000)
    yk.insertKey('K1')
    const out = await withdrawFromVaultPqc(w, ADMIN, 'all', 'Withdraw')
    expect(out.unreachable.count).toBe(0)
    expectEveryInputSpends(chain.tx(out.txid)!)
  })

  test('an earlier Vault with money refuses the deposit and the move', async () => {
    const old = await setupVault()
    await earlierVault(false)
    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'pqc-funds-at-risk' })
    yk.insertKey('K1')
    await expect(refillVaultPqcPool(w, ADMIN, 'Refill')).rejects.toMatchObject({ code: 'pqc-funds-at-risk' })
    expect(await currentMeta()).toEqual(old)
  })

  test('no clear answer from the chain: no deposit', async () => {
    await setupVault()
    const down = async (): Promise<never> => {
      throw new Error('down')
    }
    setVaultChainLookup({ transactionsForLockingScript: down, transactionForTxid: down, outputStatus: down })
    await expect(depositToVaultPqc(w, ADMIN, 200_000)).rejects.toMatchObject({ code: 'lookup-unknown' })
    expect((await currentMeta()).pool).toHaveLength(20)
  })

  test('the store refuses to move a Vault once an index was taken', async () => {
    const meta = await setupVault()
    const token = vaultPqcStore.captureScopeToken()
    const { meta: used } = await vaultPqcStore.takePoolEntry(token, meta, tagger)
    await expect(vaultPqcStore.moveUnusedVault(token, { ...meta, generation: 2 }, used, tagger)).rejects.toMatchObject({
      code: 'template-invalid'
    })
    expect(await currentMeta()).toEqual(used)
  })
})
