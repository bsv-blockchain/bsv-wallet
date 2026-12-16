// The Post-quantum Vault release gate, the scope wiring and the public exports.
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

jest.mock('../../core/services/vault/ceremonyHost', () => ({
  requestVaultSigner: jest.fn(),
  noteVaultProgress: jest.fn(),
  openVaultSignerSession: jest.fn()
}))

import * as SecureStore from 'expo-secure-store'
import { configureToolbox, isVaultPqcAvailable, resetToolboxConfig } from '../../core/toolboxConfig'
import { vaultStore } from '../../core/services/vault/vaultStore'
import { vaultPqcStore } from '../../core/services/vaultPqc/store'
import { previewVaultPqcKey, setupVaultPqc } from '../../core/services/vaultPqc/setup'
import { depositToVaultPqc, resolveHeldVaultPqcDeposit } from '../../core/services/vaultPqc/deposit'
import {
  refillVaultPqcPool,
  resolveHeldVaultPqcWithdrawal,
  withdrawFromVaultPqc
} from '../../core/services/vaultPqc/withdraw'
import { scanVaultPqc, verifyRecoveredVaultPqc } from '../../core/services/vaultPqc/recovery'
import { clearVaultScopes, configureVaultScopes } from '../../core/services/vaultScopes'
import * as core from '../../core/index'

const IDENTITY = '02' + 'ab'.repeat(32)
const SCOPE = { identityKey: IDENTITY, chain: 'main' as const, profileIndex: 0 }
const w: any = {}
const KEYS = [
  { serial: 'A', nickname: 'a', overwriteSlot2: false },
  { serial: 'B', nickname: 'b', overwriteSlot2: false }
]
const META = {
  v: 1 as const,
  vaultId: 'cd'.repeat(32),
  generation: 1,
  createdAt: 1,
  keys: [{ serial: 'A', nickname: 'a', enrolledAt: 1 }],
  check: 'ef'.repeat(40),
  nextIndex: 0,
  pool: []
}

beforeEach(() => {
  ;(SecureStore as any).__clear()
  vaultPqcStore.configureScope(SCOPE)
})
afterEach(() => {
  vaultPqcStore.clearScope()
  vaultStore.clearScope()
  resetToolboxConfig()
})

const notReleased = { code: 'not-released' }

describe('isVaultPqcAvailable', () => {
  it('needs vaultEnabled, vaultPqcEnabled, main and profile 0', () => {
    expect(isVaultPqcAvailable('main', 0)).toBe(false) // unconfigured
    configureToolbox({ backupUrl: null, vaultEnabled: true })
    expect(isVaultPqcAvailable('main', 0)).toBe(false)
    configureToolbox({ backupUrl: null, vaultPqcEnabled: true })
    expect(isVaultPqcAvailable('main', 0)).toBe(false)
    configureToolbox({ backupUrl: null, vaultEnabled: true, vaultPqcEnabled: true })
    expect(isVaultPqcAvailable('main', 0)).toBe(true)
    expect(isVaultPqcAvailable('test', 0)).toBe(false)
    expect(isVaultPqcAvailable('main', 1)).toBe(false)
  })

  it('treats anything but true as off, and an E2E build cannot enable it', () => {
    configureToolbox({ backupUrl: null, vaultEnabled: true, vaultPqcEnabled: 'true' as any })
    expect(isVaultPqcAvailable('main', 0)).toBe(false)
    expect(() =>
      configureToolbox({
        backupUrl: null,
        vaultPqcEnabled: true,
        e2e: { broadcasterUrl: 'http://localhost:8080' }
      } as any)
    ).toThrow(/must not enable/)
  })
})

describe('entry points refuse with not-released while the flag is off', () => {
  beforeEach(() => configureToolbox({ backupUrl: null, vaultEnabled: true }))

  it('setupVaultPqc', async () => {
    await expect(setupVaultPqc(w, 'admin', KEYS)).rejects.toMatchObject(notReleased)
  })
  it('previewVaultPqcKey', async () => {
    await expect(previewVaultPqcKey()).rejects.toMatchObject(notReleased)
  })
  it('depositToVaultPqc', async () => {
    await expect(depositToVaultPqc(w, 'admin', 200_000)).rejects.toMatchObject(notReleased)
  })
  it('withdrawFromVaultPqc', async () => {
    await expect(withdrawFromVaultPqc(w, 'admin', 'all', 'r')).rejects.toMatchObject(notReleased)
  })
  it('refillVaultPqcPool', async () => {
    await expect(refillVaultPqcPool(w, 'admin', 'r')).rejects.toMatchObject(notReleased)
  })
  it('verifyRecoveredVaultPqc', async () => {
    await expect(verifyRecoveredVaultPqc(w, 'admin', 'r')).rejects.toMatchObject(notReleased)
  })
  it('scanVaultPqc, resolvers: refuse when no Post-quantum meta exists', async () => {
    await expect(scanVaultPqc(w, 'admin', {} as any, 'main')).rejects.toMatchObject(notReleased)
    expect(await resolveHeldVaultPqcDeposit(w, 'admin')).toMatchObject({ kind: 'failed', error: notReleased })
    expect(await resolveHeldVaultPqcWithdrawal(w, 'admin')).toMatchObject({ kind: 'failed', error: notReleased })
  })

  it('scanVaultPqc, resolvers: pass the gate when a meta already exists (unsticking funds)', async () => {
    await vaultPqcStore.createMeta(vaultPqcStore.captureScopeToken(), META, async () => 'tag')
    const scan = await scanVaultPqc(w, 'admin', {} as any, 'main').then(
      () => null,
      e => e
    )
    expect(scan?.code).not.toBe('not-released')
    const dep = await resolveHeldVaultPqcDeposit(w, 'admin')
    expect((dep as any).error?.code).not.toBe('not-released')
    const wd = await resolveHeldVaultPqcWithdrawal(w, 'admin')
    expect((wd as any).error?.code).not.toBe('not-released')
  })

  it('every entry point also refuses when only vaultPqcEnabled is on', async () => {
    resetToolboxConfig()
    configureToolbox({ backupUrl: null, vaultPqcEnabled: true })
    await expect(depositToVaultPqc(w, 'admin', 200_000)).rejects.toMatchObject(notReleased)
    await expect(setupVaultPqc(w, 'admin', KEYS)).rejects.toMatchObject(notReleased)
  })
})

describe('wallet scope wiring', () => {
  it('configureVaultScopes configures both stores and clearVaultScopes clears both', () => {
    vaultPqcStore.clearScope()
    configureVaultScopes(SCOPE)
    expect(vaultStore.getScope()).toMatchObject({ identityKey: IDENTITY, chain: 'main' })
    expect(vaultPqcStore.getScope()).toMatchObject({ identityKey: IDENTITY, chain: 'main' })
    clearVaultScopes()
    expect(vaultStore.getScope()).toBeNull()
    expect(vaultPqcStore.getScope()).toBeNull()
  })

  it('a throwing R1Comb scope listener never leaves the Post-quantum scope behind', () => {
    const off = vaultStore.onScopeChange(() => {
      throw new Error('listener failed')
    })
    try {
      vaultPqcStore.clearScope()
      expect(() => configureVaultScopes(SCOPE)).toThrow('listener failed')
      expect(vaultPqcStore.getScope()).toMatchObject({ identityKey: IDENTITY, chain: 'main' })
      const token = vaultPqcStore.captureScopeToken()
      expect(() => clearVaultScopes()).toThrow('listener failed')
      expect(vaultPqcStore.getScope()).toBeNull()
      expect(() => vaultPqcStore.assertScope(token)).toThrow()
    } finally {
      off()
    }
  })

  it('a wallet switch leaves no stale Post-quantum scope', () => {
    configureVaultScopes(SCOPE)
    const token = vaultPqcStore.captureScopeToken()
    clearVaultScopes()
    expect(() => vaultPqcStore.assertScope(token)).toThrow()
    configureVaultScopes({ ...SCOPE, identityKey: '03' + 'cd'.repeat(32) })
    expect(vaultPqcStore.getScope()?.identityKey).toBe('03' + 'cd'.repeat(32))
  })
})

describe('exports', () => {
  const PUBLIC = [
    'VAULT_PQC_ACTION_LABEL',
    'VAULT_PQC_BASKET',
    'VAULT_PQC_MAX_KEYS',
    'VAULT_PQC_MIN_KEYS',
    'VAULT_PQC_POOL_SIZE',
    'VAULT_PQC_RECOVERY_GAP',
    'depositToVaultPqc',
    'forgetVaultPqcSetup',
    'isVaultPqcAvailable',
    // From vault/guard.ts (exported with `export *`): the guard's lock recognizer.
    'isVaultPqcLockingScript',
    'previewVaultPqcKey',
    'refillVaultPqcPool',
    'resolveHeldVaultPqcDeposit',
    'resolveHeldVaultPqcWithdrawal',
    'scanVaultPqc',
    'setupVaultPqc',
    'vaultPqcStoreReader',
    'verifyRecoveredVaultPqc',
    'withdrawFromVaultPqc'
  ]

  it('core/index exposes exactly the public Post-quantum API', () => {
    for (const name of PUBLIC) expect([name, typeof (core as any)[name]]).not.toEqual([name, 'undefined'])
    expect(
      Object.keys(core)
        .filter(name => /pqc/i.test(name))
        .sort()
    ).toEqual([...PUBLIC].sort())
  })

  it('keeps the internals out of core/index', () => {
    for (const name of [
      'vaultPqcStore',
      'vaultPqcSerialRegistry',
      'isVaultPqcMeta',
      'PostQuantumWallet',
      'wotsPlusPublicKey',
      'wotsPlusSign',
      'wotsPlusVerify',
      'deriveVaultId',
      'deriveSalt',
      'checkChallenge',
      'ecdsaKeyId',
      'markerKeyId',
      'wotsKeysFromM',
      'deriveEcdsaPublicKey',
      'buildVaultPqcLock',
      'computeVaultPqcMetaTag',
      'verifyVaultPqcMetaTag',
      'withPqcTap',
      'previewPqcKey',
      'findHighestGeneration',
      'deriveVaultPqcMarkerScript',
      'vaultPqcGenerationFunds',
      'vaultPqcMetaTagger',
      'buildVaultPqcPoolLock',
      'requireNoHeldVaultPqcDeposit',
      'vaultPqcRefillSaltsFor',
      'vaultPqcAnswerRefill'
    ]) {
      expect([name, (core as any)[name]]).toEqual([name, undefined])
    }
  })

  it('the store reader reads and subscribes, and cannot write', async () => {
    const reader = (core as any).vaultPqcStoreReader
    expect(Object.keys(reader).sort()).toEqual(['getMeta', 'getScope', 'isEnrolled', 'onScopeChange'])
    expect(await reader.isEnrolled()).toBe(false)
    expect(await reader.getMeta()).toBeNull()
    await vaultPqcStore.createMeta(vaultPqcStore.captureScopeToken(), META, async () => 'tag')
    expect(await reader.isEnrolled()).toBe(true)
    expect(await reader.getMeta()).toEqual(META)
    expect(reader.getScope()).toMatchObject({ identityKey: IDENTITY, chain: 'main' })
    const seen = jest.fn()
    const off = reader.onScopeChange(seen)
    vaultPqcStore.clearScope()
    expect(seen).toHaveBeenCalledTimes(1)
    off()
    vaultPqcStore.configureScope(SCOPE)
    expect(seen).toHaveBeenCalledTimes(1)
  })
})
