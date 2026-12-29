/**
 * Post-quantum Vault setup: one shared OTP secret in every key, the check
 * value and the first 20 pool entries; findHighestGeneration.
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

jest.mock('../../core/toolboxConfig', () => ({
  isVaultPqcAvailable: jest.fn(() => true)
}))

import * as SecureStore from 'expo-secure-store'
import {
  CompletedProtoWallet,
  Hash,
  LockingScript,
  P2PKH,
  PrivateKey,
  PublicKey,
  Transaction,
  UnlockingScript,
  Utils
} from '@bsv/sdk'
import { FakeChain, fakeChainLookup } from '../vault/testSupport/fakeVaultChain'
import { MockYubiKey } from '../../core/services/vault/mockYubiKey'
import { setMockDriver } from '../../core/services/vault/driver'
import { setVaultChainLookup, type VaultChainLookup } from '../../core/services/vault/markerLookup'
import { vaultPqcStore } from '../../core/services/vaultPqc/store'
import { verifyVaultPqcMetaTag } from '../../core/services/vaultPqc/metaAuthority'
import { vaultPqcSerialRegistry } from '../../core/services/vaultPqc/serialRegistry'
import {
  checkChallenge,
  deriveSalt,
  deriveVaultId,
  markerKeyId,
  wotsKeysFromM,
  VAULT_PQC_KEY_PROTOCOL,
  VAULT_PQC_MARKER_PROTOCOL
} from '../../core/services/vaultPqc/derive'
import { WotsPlusRfc8391 } from '../../core/services/vaultPqc/template'
import { previewVaultPqcKey, setupVaultPqc, type VaultPqcSetupEvent } from '../../core/services/vaultPqc/setup'
import { findHighestGeneration } from '../../core/services/vaultPqc/recovery'
import { VaultError } from '../../core/services/vault/types'

const ADMIN = 'admin.test'
const IDENTITY = '02' + 'ab'.repeat(32)
const SCOPE = { identityKey: IDENTITY, chain: 'main' as const }
const wallet = new CompletedProtoWallet(PrivateKey.fromHex('11'.repeat(32)))

/** Marker scripts with history; everything else is a miss. */
function lookupWith(scripts: Set<string>): VaultChainLookup {
  const unused = async (): Promise<never> => {
    throw new Error('not used')
  }
  return {
    transactionsForLockingScript: async hex => (scripts.has(hex) ? ['aa'.repeat(32)] : []),
    transactionForTxid: unused,
    outputStatus: unused
  }
}

async function markerScript(g: number, i = 0): Promise<string> {
  const { publicKey } = await wallet.getPublicKey({
    protocolID: [...VAULT_PQC_MARKER_PROTOCOL],
    keyID: markerKeyId('main', g, i),
    counterparty: 'self'
  })
  return new P2PKH().lock(PublicKey.fromString(publicKey).toAddress()).toHex()
}

const ACK = { acknowledgeFundsLoss: true }
const CHECK = { checkChain: true }
/** No real waits between the scan's lookup attempts. */
const NO_WAIT = { scanRetry: { attempts: 2, delaysMs: [1], sleep: async () => {} } }

/** This wallet's Post-quantum lock for (g, i); the WOTS+ half is a stand-in
 * (the funds check needs no tap, so it never sees that half). */
async function walletLock(g: number, i: number, walletKey = wallet): Promise<LockingScript> {
  const { publicKey } = await walletKey.getPublicKey({
    protocolID: [...VAULT_PQC_KEY_PROTOCOL],
    keyID: `${g}-${i}`,
    counterparty: 'self'
  })
  const lock = new WotsPlusRfc8391().lock(Hash.hash160(Utils.toArray(publicKey, 'hex') as number[]), Array(32).fill(7))
  return LockingScript.fromBinary(lock.toBinary())
}

/** Publish a [vault, marker] deposit for (g, i) on `chain`. */
async function publishDeposit(
  chain: FakeChain,
  g: number,
  i: number,
  opts: { satoshis?: number; confirmed?: boolean; lock?: LockingScript } = {}
): Promise<string> {
  const tx = new Transaction(
    1,
    [],
    [
      { satoshis: opts.satoshis ?? 200_000, lockingScript: opts.lock ?? (await walletLock(g, i)) },
      { satoshis: 1, lockingScript: LockingScript.fromHex(await markerScript(g, i)) }
    ],
    0
  )
  return chain.publish(tx, { confirmed: opts.confirmed ?? true })
}

/** Publish a transaction that spends output 0 of `txid`. */
function spendOnChain(chain: FakeChain, txid: string): void {
  chain.publish(
    new Transaction(
      1,
      [{ sourceTXID: txid, sourceOutputIndex: 0, sequence: 0xffffffff, unlockingScript: new UnlockingScript() }],
      [{ satoshis: 1, lockingScript: new P2PKH().lock(Array(20).fill(1)) }],
      0
    )
  )
}

const key = (serial: string, overwriteSlot2 = false) => ({ serial, nickname: `key ${serial}`, overwriteSlot2 })

/** Each tap presents the first key not yet written. */
function presentNextKey(m: MockYubiKey, events: VaultPqcSetupEvent[] = []) {
  return (e: VaultPqcSetupEvent) => {
    events.push(e)
    if (e.type === 'tap') m.insertKey(e.pending[0])
  }
}

let m: MockYubiKey

beforeEach(async () => {
  ;(SecureStore as any).__clear()
  await vaultPqcSerialRegistry.clearAll()
  vaultPqcStore.configureScope(SCOPE)
  setVaultChainLookup(lookupWith(new Set()))
  m = new MockYubiKey()
  setMockDriver(m)
})
afterEach(() => {
  setMockDriver(null)
  setVaultChainLookup(null)
  vaultPqcStore.clearScope()
})

describe('setupVaultPqc', () => {
  test('two keys: one shared secret, check value, 20 pool entries, valid tag', async () => {
    const meta = await setupVaultPqc(wallet, ADMIN, [key('A'), key('B')], presentNextKey(m))

    expect(meta.generation).toBe(1)
    expect(meta.vaultId).toBe(await deriveVaultId(wallet, ADMIN, 1))
    expect(meta.keys.map(k => [k.serial, k.nickname])).toEqual([
      ['A', 'key A'],
      ['B', 'key B']
    ])
    expect(meta.pool.map(p => p.index)).toEqual([...Array(20).keys()])
    expect(meta.nextIndex).toBe(20)

    // Both keys answer the check challenge with the stored check value.
    for (const serial of ['A', 'B']) {
      m.insertKey(serial)
      expect(await m.otpChallenge(serial, checkChallenge(meta.vaultId))).toBe(meta.check)
    }
    // Pool entries recompute from either key.
    for (const [serial, i] of [
      ['A', 0],
      ['B', 19]
    ] as const) {
      m.insertKey(serial)
      const salt = Utils.toHex(await deriveSalt(wallet, ADMIN, meta.vaultId, i))
      const mi = await m.otpChallenge(serial, salt)
      const hash = Utils.toHex(WotsPlusRfc8391.wotsPublicKeyHash(wotsKeysFromM(mi).publicKey))
      expect(meta.pool[i]).toEqual({ index: i, wotsPublicKeyHash: hash })
    }

    const token = vaultPqcStore.captureScopeToken()
    expect(await vaultPqcStore.getMeta(token)).toEqual(meta)
    const tag = await vaultPqcStore.getMetaTag(token)
    expect(await verifyVaultPqcMetaTag(wallet, ADMIN, meta, SCOPE, tag)).toBe(true)
    expect(await vaultPqcSerialRegistry.has('A')).toBe(true)
    expect(await vaultPqcSerialRegistry.has('B')).toBe(true)
  })

  test('a third key fails once; the retry succeeds', async () => {
    const real = m.writeOtpEnrollment.bind(m)
    let failed = false
    jest.spyOn(m, 'writeOtpEnrollment').mockImplementation(async serial => {
      if (serial === 'C' && !failed) {
        failed = true
        throw new VaultError('key-removed-mid-op', 'lifted')
      }
      return real(serial)
    })
    const events: VaultPqcSetupEvent[] = []
    const present = presentNextKey(m, events)
    const meta = await setupVaultPqc(wallet, ADMIN, [key('A'), key('B'), key('C')], e => {
      present(e)
      if (e.type === 'tap-failed') return true
    })
    expect(meta.keys.map(k => k.serial)).toEqual(['A', 'B', 'C'])
    const failures = events.filter(e => e.type === 'tap-failed')
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({ error: { code: 'key-removed-mid-op' }, written: 2 })
    const cTaps = events.filter(e => e.type === 'tap' && e.written === 2)
    expect(cTaps.map(e => (e as { attempt: number }).attempt)).toEqual([1, 2])
    m.insertKey('C')
    expect(await m.otpChallenge('C', checkChallenge(meta.vaultId))).toBe(meta.check)
  })

  test('a failure is not retried unless the callback asks; nothing is stored', async () => {
    jest.spyOn(m, 'writeOtpEnrollment').mockRejectedValueOnce(new VaultError('nfc-lost', 'lost'))
    await expect(setupVaultPqc(wallet, ADMIN, [key('A'), key('B')], presentNextKey(m))).rejects.toMatchObject({
      code: 'nfc-lost'
    })
    expect(await vaultPqcStore.getMeta()).toBeNull()
  })

  test('the retry of a key whose own write landed skips the slot 2 refusal', async () => {
    const real = m.otpChallenge.bind(m)
    jest
      .spyOn(m, 'otpChallenge')
      .mockImplementationOnce(async () => {
        throw new VaultError('key-removed-mid-op', 'lifted')
      })
      .mockImplementation(real)
    const meta = await setupVaultPqc(wallet, ADMIN, [key('A'), key('B')], e => {
      presentNextKey(m)(e)
      if (e.type === 'tap-failed') return true
    })
    expect(meta.keys).toHaveLength(2)
  })

  test('cancel after key 1: no meta, no registry entry, enrollment ended', async () => {
    ;(m as unknown as { sessionBased: boolean }).sessionBased = true
    const end = jest.spyOn(m, 'endOtpEnrollment')
    const onProgress = (e: VaultPqcSetupEvent) => {
      if (e.type !== 'tap') return
      if (e.written === 0) {
        m.insertKey('A')
      } else {
        m.removeKey()
        setTimeout(() => m.failSession('user-cancelled'), 0)
      }
    }
    await expect(setupVaultPqc(wallet, ADMIN, [key('A'), key('B')], onProgress)).rejects.toMatchObject({
      code: 'user-cancelled'
    })
    expect(end).toHaveBeenCalledTimes(1)
    expect(await vaultPqcStore.getMeta()).toBeNull()
    expect(await vaultPqcSerialRegistry.has('A')).toBe(false)
  })

  test.each([1, 6])('%i keys is template-invalid, before any tap', async n => {
    const begin = jest.spyOn(m, 'beginOtpEnrollment')
    const keys = Array.from({ length: n }, (_, i) => key(`K${i}`))
    await expect(setupVaultPqc(wallet, ADMIN, keys, presentNextKey(m))).rejects.toMatchObject({
      code: 'template-invalid'
    })
    expect(begin).not.toHaveBeenCalled()
  })

  test('duplicate serials or a nickname over 64 characters is template-invalid', async () => {
    await expect(setupVaultPqc(wallet, ADMIN, [key('A'), key('A')])).rejects.toMatchObject({ code: 'template-invalid' })
    await expect(
      setupVaultPqc(wallet, ADMIN, [key('A'), { serial: 'B', nickname: 'x'.repeat(65), overwriteSlot2: false }])
    ).rejects.toMatchObject({ code: 'template-invalid' })
  })

  test('a configured slot 2 without overwriteSlot2 is refused before its write', async () => {
    m.presetOtpSlots('A', '01'.repeat(20), '02'.repeat(20))
    const write = jest.spyOn(m, 'writeOtpEnrollment')
    const end = jest.spyOn(m, 'endOtpEnrollment')
    await expect(setupVaultPqc(wallet, ADMIN, [key('A'), key('B')], presentNextKey(m))).rejects.toMatchObject({
      code: 'slot-occupied',
      details: { serial: 'A' }
    })
    expect(write).not.toHaveBeenCalled()
    expect(end).toHaveBeenCalledTimes(1)
    expect(await vaultPqcStore.getMeta()).toBeNull()
  })

  test('a failing endOtpEnrollment does not fail a setup whose keys are all written', async () => {
    const end = jest.spyOn(m, 'endOtpEnrollment').mockImplementation(() => {
      throw new Error('native end failed')
    })
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const meta = await setupVaultPqc(wallet, ADMIN, [key('A'), key('B')], presentNextKey(m))
    expect(end).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith('[vault-pqc] endOtpEnrollment failed:', 'native end failed')
    expect(await vaultPqcStore.getMeta()).toEqual(meta)
    warn.mockRestore()
  })

  test('a failing endOtpEnrollment does not mask the error that ended setup', async () => {
    m.presetOtpSlots('A', '01'.repeat(20), '02'.repeat(20))
    jest.spyOn(m, 'endOtpEnrollment').mockImplementation(() => {
      throw new Error('native end failed')
    })
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(setupVaultPqc(wallet, ADMIN, [key('A'), key('B')], presentNextKey(m))).rejects.toMatchObject({
      code: 'slot-occupied'
    })
    warn.mockRestore()
  })

  test('a configured slot 2 with overwriteSlot2 is overwritten', async () => {
    m.presetOtpSlots('A', '01'.repeat(20), '02'.repeat(20))
    const meta = await setupVaultPqc(wallet, ADMIN, [key('A', true), key('B')], presentNextKey(m))
    m.insertKey('A')
    expect(await m.otpChallenge('A', checkChallenge(meta.vaultId))).toBe(meta.check)
  })

  test('a key whose check value differs from the first key fails with otp-verify-failed, unretried', async () => {
    const real = m.otpChallenge.bind(m)
    jest.spyOn(m, 'otpChallenge').mockImplementation(async (serial, c) => {
      const out = await real(serial, c)
      return serial === 'B' ? (out[0] === '0' ? '1' : '0') + out.slice(1) : out
    })
    const onProgress = jest.fn((e: VaultPqcSetupEvent) => {
      presentNextKey(m)(e)
      return true
    })
    await expect(setupVaultPqc(wallet, ADMIN, [key('A'), key('B')], onProgress)).rejects.toMatchObject({
      code: 'otp-verify-failed'
    })
    expect(onProgress.mock.calls.some(([e]) => e.type === 'tap-failed')).toBe(false)
    expect(await vaultPqcStore.getMeta()).toBeNull()
  })

  test('refuses when a Post-quantum Vault exists or a serial is registered, before any tap', async () => {
    const begin = jest.spyOn(m, 'beginOtpEnrollment')
    await vaultPqcSerialRegistry.record('B')
    await expect(setupVaultPqc(wallet, ADMIN, [key('A'), key('B')], presentNextKey(m))).rejects.toMatchObject({
      code: 'key-already-enrolled',
      details: { serial: 'B' }
    })
    await vaultPqcSerialRegistry.clearAll()

    await setupVaultPqc(wallet, ADMIN, [key('A'), key('B')], presentNextKey(m))
    await vaultPqcSerialRegistry.clearAll()
    begin.mockClear()
    await expect(setupVaultPqc(wallet, ADMIN, [key('C'), key('D')], presentNextKey(m))).rejects.toMatchObject({
      code: 'pqc-exists'
    })
    expect(begin).not.toHaveBeenCalled()
  })

  test('a meta stored during setup: the final create-only write refuses (pqc-exists) and keeps it', async () => {
    const raced = {
      v: 1 as const,
      vaultId: 'cd'.repeat(32),
      generation: 1,
      createdAt: 1_700_000_000_000,
      keys: [{ serial: 'Z', nickname: 'other', enrolledAt: 1 }],
      check: 'ef'.repeat(40),
      nextIndex: 1,
      pool: [{ index: 0, wotsPublicKeyHash: '00'.repeat(32) }]
    }
    const events: VaultPqcSetupEvent[] = []
    const next = presentNextKey(m, events)
    const onProgress = async (e: VaultPqcSetupEvent) => {
      next(e)
      if (e.type === 'saving') {
        await vaultPqcStore.createMeta(vaultPqcStore.captureScopeToken(), raced, async () => 'tag')
      }
    }

    await expect(setupVaultPqc(wallet, ADMIN, [key('A'), key('B')], onProgress)).rejects.toMatchObject({
      code: 'pqc-exists'
    })
    expect(await vaultPqcStore.getMeta()).toEqual(raced)
    expect(await vaultPqcSerialRegistry.has('A')).toBe(false)
    expect(events.some(e => e.type === 'saving')).toBe(true)
  })

  test('a generation with markers only at index 3 counts as used: setup takes the next one', async () => {
    setVaultChainLookup(lookupWith(new Set([await markerScript(1, 3)])))
    expect(await findHighestGeneration(wallet, ADMIN, lookupWith(new Set([await markerScript(1, 3)])), 'main')).toBe(1)
    // lookupWith cannot show what the marker's transaction is, so the funds
    // check would refuse; the owner's acknowledgement skips it.
    const meta = await setupVaultPqc(wallet, ADMIN, [key('A'), key('B')], presentNextKey(m), { ...ACK, ...CHECK })
    expect(meta.generation).toBe(2)
  })

  test('a marker at index 40 or above does not make a generation used', async () => {
    expect(await findHighestGeneration(wallet, ADMIN, lookupWith(new Set([await markerScript(1, 40)])), 'main')).toBe(0)
  })

  test('takes the generation after the highest one with markers on chain', async () => {
    setVaultChainLookup(lookupWith(new Set([await markerScript(1)])))
    const meta = await setupVaultPqc(wallet, ADMIN, [key('A'), key('B')], presentNextKey(m), { ...ACK, ...CHECK })
    expect(meta.generation).toBe(2)
    expect(meta.vaultId).toBe(await deriveVaultId(wallet, ADMIN, 2))
  })

  test('an unclear chain answer refuses a setup that looks, before any tap', async () => {
    const begin = jest.spyOn(m, 'beginOtpEnrollment')
    const down = async () => {
      throw new Error('down')
    }
    setVaultChainLookup({ ...lookupWith(new Set()), transactionsForLockingScript: down })
    const run = (keys: ReturnType<typeof key>[], opts?: Parameters<typeof setupVaultPqc>[4]) =>
      setupVaultPqc(wallet, ADMIN, keys, presentNextKey(m), opts)
    await expect(run([key('A'), key('B')], CHECK)).rejects.toMatchObject({ code: 'lookup-unknown' })
    // one key whose slot 2 is replaced is enough: its old secret may open a Vault
    await expect(run([key('A'), key('B', true)])).rejects.toMatchObject({ code: 'lookup-unknown' })
    expect(begin).not.toHaveBeenCalled()
  })

  test('a replaced slot 2: checkChain false asks the chain nothing, and no choice still looks', async () => {
    const asked = jest.fn()
    const refuse = new Proxy({}, { get: () => async () => (asked(), Promise.reject(new Error('offline'))) })
    setVaultChainLookup(refuse as Parameters<typeof setVaultChainLookup>[0])
    m.presetOtpSlots('A', '01'.repeat(20), '02'.repeat(20))
    await expect(setupVaultPqc(wallet, ADMIN, [key('A', true), key('B')], presentNextKey(m))).rejects.toThrow()
    expect(asked).toHaveBeenCalled()
    expect(await vaultPqcStore.getMeta()).toBeNull()

    asked.mockClear()
    const meta = await setupVaultPqc(wallet, ADMIN, [key('A', true), key('B')], presentNextKey(m), {
      checkChain: false
    })
    expect(asked).not.toHaveBeenCalled()
    expect(meta.generation).toBe(1)
  })

  test('keys with an empty slot 2 are set up without one question to the chain', async () => {
    const ask = jest.fn(async () => {
      throw new Error('offline')
    })
    setVaultChainLookup({ transactionsForLockingScript: ask, transactionForTxid: ask, outputStatus: ask })
    const meta = await setupVaultPqc(wallet, ADMIN, [key('A'), key('B')], presentNextKey(m))
    expect(meta.generation).toBe(1)
    expect(ask).not.toHaveBeenCalled()
  })
})

describe('setupVaultPqc over an earlier generation (funds check)', () => {
  let chain: FakeChain
  let begin: jest.SpyInstance
  beforeEach(() => {
    chain = new FakeChain()
    setVaultChainLookup(fakeChainLookup(chain))
    begin = jest.spyOn(m, 'beginOtpEnrollment')
  })
  const setup = (opts?: Parameters<typeof setupVaultPqc>[4]) =>
    setupVaultPqc(wallet, ADMIN, [key('A', true), key('B', true)], presentNextKey(m), { ...NO_WAIT, ...opts })

  test('an unspent output in the latest generation refuses before any tap or write', async () => {
    await publishDeposit(chain, 1, 0)
    await publishDeposit(chain, 1, 2, { satoshis: 300_000 })
    await expect(setup()).rejects.toMatchObject({
      code: 'pqc-funds-at-risk',
      details: { generation: 1, outputs: 2, satoshis: 500_000, unclear: 0 }
    })
    expect(begin).not.toHaveBeenCalled()
    expect(await vaultPqcStore.getMeta()).toBeNull()
    expect(await vaultPqcSerialRegistry.has('A')).toBe(false)
  })

  test('acknowledgeFundsLoss: true proceeds over a funded generation', async () => {
    await publishDeposit(chain, 1, 0)
    const meta = await setup(ACK)
    expect(meta.generation).toBe(2)
    expect(await vaultPqcStore.getMeta()).toEqual(meta)
  })

  test('anything but exactly true is not an acknowledgement', async () => {
    await publishDeposit(chain, 1, 0)
    await expect(setup({ acknowledgeFundsLoss: 'true' as never })).rejects.toMatchObject({ code: 'pqc-funds-at-risk' })
  })

  test('an emptied earlier generation proceeds without an acknowledgement', async () => {
    spendOnChain(chain, await publishDeposit(chain, 1, 0))
    spendOnChain(chain, await publishDeposit(chain, 1, 1))
    const meta = await setup()
    expect(meta.generation).toBe(2)
  })

  test('only the latest generation is checked', async () => {
    await publishDeposit(chain, 1, 0)
    spendOnChain(chain, await publishDeposit(chain, 2, 0))
    const meta = await setup()
    expect(meta.generation).toBe(3)
  })

  test('an unconfirmed deposit counts as funds', async () => {
    await publishDeposit(chain, 1, 0, { confirmed: false })
    await expect(setup()).rejects.toMatchObject({
      code: 'pqc-funds-at-risk',
      details: { generation: 1, outputs: 0, unclear: 1 }
    })
    expect(begin).not.toHaveBeenCalled()
  })

  test.each([
    ['the transaction cannot be fetched', { transactionForTxid: async () => null }],
    [
      'the transaction fetch throws',
      {
        transactionForTxid: async () => {
          throw new Error('down')
        }
      }
    ],
    ['the spend status is unknown', { outputStatus: async () => 'unknown' as const }]
  ])('fails closed when %s', async (_name, broken) => {
    spendOnChain(chain, await publishDeposit(chain, 1, 0))
    setVaultChainLookup({ ...fakeChainLookup(chain), ...broken })
    await expect(setup()).rejects.toMatchObject({
      code: 'pqc-funds-at-risk',
      details: { generation: 1, outputs: 0, unclear: 1 }
    })
    expect(begin).not.toHaveBeenCalled()
  })

  test('fails closed when a marker history is incomplete', async () => {
    spendOnChain(chain, await publishDeposit(chain, 1, 0))
    const base = fakeChainLookup(chain)
    const second = await markerScript(1, 1)
    setVaultChainLookup({
      ...base,
      markerHistory: async hex => {
        if (hex === second) return { status: 'unknown', reason: 'request-failed', txids: [] }
        const txids = await base.transactionsForLockingScript(hex)
        return txids.length ? { status: 'found', txids } : { status: 'none' }
      }
    } as VaultChainLookup)
    await expect(setup()).rejects.toMatchObject({ code: 'pqc-funds-at-risk', details: { outputs: 0, unclear: 1 } })
  })

  test("a stranger's lock at this wallet's marker is not funds", async () => {
    spendOnChain(chain, await publishDeposit(chain, 1, 0))
    const stranger = new CompletedProtoWallet(PrivateKey.fromHex('22'.repeat(32)))
    await publishDeposit(chain, 1, 1, { lock: await walletLock(1, 1, stranger) })
    const meta = await setup()
    expect(meta.generation).toBe(2)
  })

  test('an acknowledgement never bypasses an unreadable generation probe', async () => {
    setVaultChainLookup({
      ...fakeChainLookup(chain),
      transactionsForLockingScript: async () => {
        throw new Error('down')
      }
    })
    await expect(setup(ACK)).rejects.toMatchObject({ code: 'lookup-unknown' })
    expect(begin).not.toHaveBeenCalled()
  })

  test('a first setup (no generation on chain) reads no transaction', async () => {
    const lookup = fakeChainLookup(chain)
    const fetch = jest.spyOn(lookup, 'transactionForTxid')
    setVaultChainLookup(lookup)
    const meta = await setup()
    expect(meta.generation).toBe(1)
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('previewVaultPqcKey', () => {
  test('one tap of any key reads its slots and registry state', async () => {
    m.insertKey('Z')
    expect(await previewVaultPqcKey()).toEqual({
      serial: 'Z',
      slots: { slot1: { configured: false, touch: false }, slot2: { configured: false, touch: false } },
      registered: false
    })
    await vaultPqcSerialRegistry.record('Z')
    m.presetOtpSlots('Z', '01'.repeat(20), '02'.repeat(20))
    expect(await previewVaultPqcKey()).toMatchObject({
      serial: 'Z',
      slots: { slot2: { configured: true } },
      registered: true
    })
  })
})

describe('findHighestGeneration', () => {
  test('no markers → 0', async () => {
    expect(await findHighestGeneration(wallet, ADMIN, lookupWith(new Set()), 'main')).toBe(0)
  })

  test('markers for g=1 and g=2 → 2', async () => {
    const lookup = lookupWith(new Set([await markerScript(1), await markerScript(2)]))
    expect(await findHighestGeneration(wallet, ADMIN, lookup, 'main')).toBe(2)
  })

  test('any of indices 0..39 counts; markers are per chain', async () => {
    expect(await findHighestGeneration(wallet, ADMIN, lookupWith(new Set([await markerScript(1, 1)])), 'main')).toBe(1)
    expect(await findHighestGeneration(wallet, ADMIN, lookupWith(new Set([await markerScript(1)])), 'test')).toBe(0)
  })

  test('one bulk question per generation, and no single lookups after a clear answer', async () => {
    const used = new Set([await markerScript(1, 39)])
    const markerHistory = jest.fn()
    const anyMarkerUsed = jest.fn(
      async (hexes: string[]) => (hexes.some(h => used.has(h)) ? 'used' : 'none') as 'used' | 'none'
    )
    const lookup: VaultChainLookup = { ...lookupWith(used), markerHistory, anyMarkerUsed }
    expect(await findHighestGeneration(wallet, ADMIN, lookup, 'main')).toBe(1)
    expect(anyMarkerUsed.mock.calls.map(c => c[0].length)).toEqual([40, 40])
    expect(markerHistory).not.toHaveBeenCalled()
  })

  test('an unclear bulk answer asks for each marker, and still finds the vault', async () => {
    const lookup: VaultChainLookup = {
      ...lookupWith(new Set([await markerScript(1, 5)])),
      anyMarkerUsed: async () => 'unknown'
    }
    expect(await findHighestGeneration(wallet, ADMIN, lookup, 'main')).toBe(1)
  })

  test('an unknown answer with no rows is lookup-unknown, never a miss', async () => {
    const lookup: VaultChainLookup = {
      ...lookupWith(new Set()),
      markerHistory: async () => ({ status: 'unknown', reason: 'rate-limited', txids: [] })
    }
    await expect(findHighestGeneration(wallet, ADMIN, lookup, 'main')).rejects.toMatchObject({ code: 'lookup-unknown' })
  })
})
