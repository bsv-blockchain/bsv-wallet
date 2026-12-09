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
import { previewPqcKey, setupVaultPqc } from '../../core/services/vaultPqc/setup'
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
  { serial: 'A', nickname: 'a' },
  { serial: 'B', nickname: 'b' }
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
  it('previewPqcKey', async () => {
    await expect(previewPqcKey()).rejects.toMatchObject(notReleased)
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
  it('exposes the Post-quantum modules from core/index', () => {
    for (const name of [
      'vaultPqcStore',
      'vaultPqcSerialRegistry',
      'PostQuantumWallet',
      'deriveVaultId',
      'computeVaultPqcMetaTag',
      'withPqcTap',
      'setupVaultPqc',
      'previewPqcKey',
      'depositToVaultPqc',
      'resolveHeldVaultPqcDeposit',
      'withdrawFromVaultPqc',
      'resolveHeldVaultPqcWithdrawal',
      'refillVaultPqcPool',
      'scanVaultPqc',
      'verifyRecoveredVaultPqc',
      'isVaultPqcAvailable'
    ]) {
      expect((core as any)[name]).toBeDefined()
    }
  })
})
