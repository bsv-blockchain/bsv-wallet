import React from 'react'
import { act, fireEvent, render } from '@testing-library/react-native'
import type { BackupAttestation } from '../../core/services/vault/backupAttestation'

const mockT = (k: string, o?: Record<string, unknown>) => (o && Object.keys(o).length ? `${k}:${JSON.stringify(o)}` : k)
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() }
const mockShowAlert = jest.fn()
const mockShowToast = jest.fn()
const mockGetMeta = jest.fn()
const mockRenameKey = jest.fn()
// XR-002: saveRename now authenticates the current meta before renaming.
// Real end-to-end coverage of requireAuthenticatedMeta/computeVaultMetaAuthorityTag
// lives in transfers.test.ts / vaultKeyService.test.ts; this file only needs
// to prove VaultScreen actually calls them with a sane admin wallet before
// calling vaultStore.renameKey.
const mockRequireAuthenticatedMeta = jest.fn(async (_w: unknown, _o: unknown, _scope: unknown, meta: unknown) => meta)
const mockComputeVaultMetaAuthorityTag = jest.fn(
  async (_wallet: unknown, _o: unknown, _meta: unknown, _scope: unknown) => 'mock-meta-tag'
)
const mockRelock = jest.fn()
const mockRecover = jest.fn()
const mockRecoverFromChain = jest.fn()
const mockWocChainLookup = jest.fn<{ marker: boolean }, unknown[]>(() => ({ marker: true }))
const mockAdopt = jest.fn()
const mockBeginRemoval = jest.fn()
const mockFinalizeRemoval = jest.fn()
const mockResolveHeldDeposit = jest.fn()
const mockDisable = jest.fn()
const mockDisableWhenSafe = jest.fn()
const mockForgetUnreachable = jest.fn()
const mockRecoverWithKey = jest.fn()
const mockProveHeldKey = jest.fn()
const mockRefreshCoverage = jest.fn()
const mockExportData = jest.fn()
let mockVaultEnabled = true
let mockSupported = true
let mockBackupOn = true
let mockBackupUrl = 'https://backup.example.test'
let mockBalance: number | null = 0
let mockCoverage: unknown = null
let mockWallet: any
const mockIsBackupPushEnabled = jest.fn(async () => mockBackupOn)
// XR-003: attested by default so every existing deposit/enroll-initiation
// test — none of which is about seed preservation — keeps its current
// "a wallet exists, proceed" shape. The unattested case gets its own tests.
const mockReadBackupAttestation = jest.fn<Promise<BackupAttestation | null>, unknown[]>(async () => ({
  v: 1,
  medium: 'phrase',
  at: 1
}))

jest.mock('@bsv/expo-wallet-toolbox', () => ({
  ...jest.requireActual('../../core/theme/tokens'),
  useTheme: () => ({ colors: {} }),
  i18n: { t: (k: string, o?: Record<string, unknown>) => mockT(k, o) },
  useWallet: () => mockWallet,
  useLocalStorage: () => ({ hasStoredIdentity: async () => true, createMnemonic: jest.fn(), secretsReady: true }),
  VaultError: jest.requireActual('../../core/services/vault/types').VaultError,
  vaultStore: {
    captureScopeToken: () => ({ identityKey: 'scope', chain: 'test', generation: 1 }),
    getScope: () => ({ identityKey: 'scope', chain: 'test' }),
    getMeta: (...a: unknown[]) => mockGetMeta(...a),
    renameKey: (...a: unknown[]) => mockRenameKey(...a)
  },
  requireAuthenticatedMeta: (w: unknown, o: unknown, scope: unknown, meta: unknown) =>
    mockRequireAuthenticatedMeta(w, o, scope, meta),
  computeVaultMetaAuthorityTag: (wallet: unknown, o: unknown, meta: unknown, scope: unknown) =>
    mockComputeVaultMetaAuthorityTag(wallet, o, meta, scope),
  getVaultDriver: () => ({ isSupported: () => mockSupported }),
  isVaultEnabled: () => mockVaultEnabled,
  isVaultAvailable: (chain: string) => mockVaultEnabled && chain === 'main',
  isBackupPushEnabled: () => mockIsBackupPushEnabled(),
  getBackupUrl: () => mockBackupUrl,
  disableVault: (...a: unknown[]) => mockDisable(...a),
  disableVaultWhenSafe: (...a: unknown[]) => mockDisableWhenSafe(...a),
  forgetUnreachableVaultOutputs: (...a: unknown[]) => mockForgetUnreachable(...a),
  relockVault: (...a: unknown[]) => mockRelock(...a),
  recoverVaultMetaFromOutputs: (...a: unknown[]) => mockRecover(...a),
  recoverVaultFromChain: (...a: unknown[]) => mockRecoverFromChain(...a),
  recoverVaultWithKey: (...a: unknown[]) => mockRecoverWithKey(...a),
  proveHeldVaultKey: (...a: unknown[]) => mockProveHeldKey(...a),
  wocChainLookup: (...a: unknown[]) => mockWocChainLookup(...a),
  adoptVaultKey: (...a: unknown[]) => mockAdopt(...a),
  beginVaultKeyRemoval: (...a: unknown[]) => mockBeginRemoval(...a),
  finalizeVaultKeyRemoval: (...a: unknown[]) => mockFinalizeRemoval(...a),
  resolveHeldVaultDeposit: (...a: unknown[]) => mockResolveHeldDeposit(...a),
  estimateRelockFee: () => 2900,
  R1C_LOCK_LEN: () => 45204,
  VAULT_MIN_KEYS: 2,
  VAULT_MAX_KEYS: 5,
  VAULT_MAX_ACTIVE_KEYS: 6,
  getOnline: async () => true,
  generateMnemonicWallet: jest.fn(),
  backupAttestation: { markPending: jest.fn() },
  readBackupAttestation: (...a: unknown[]) => mockReadBackupAttestation(...a),
  sounds: { vaultOpen: jest.fn(), vaultClose: jest.fn() },
  haptics: { tap: jest.fn(), confirm: jest.fn(), success: jest.fn(), warning: jest.fn(), error: jest.fn() }
}))
jest.mock('expo-router', () => ({ router: mockRouter, useLocalSearchParams: () => ({}), useFocusEffect: () => {} }))
jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null, MaterialCommunityIcons: () => null }))
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }))
jest.mock('../../ui/components/ui/PressableScale', () => {
  const React = require('react')
  const { Pressable } = require('react-native')
  return ({ children, onPress, ...props }: any) => React.createElement(Pressable, { onPress, ...props }, children)
})
jest.mock('../../ui/components/ui/AlertCard', () => ({ showAlert: (...a: unknown[]) => mockShowAlert(...a) }))
jest.mock('../../ui/components/ui/Toast', () => ({ showToast: (...a: unknown[]) => mockShowToast(...a) }))
jest.mock('../../ui/components/ui/ListRow', () => {
  const React = require('react')
  const { Pressable, Text } = require('react-native')
  return {
    ListRow: ({ label, subtitle, value, onPress }: any) =>
      React.createElement(
        Pressable,
        { onPress, accessibilityState: { disabled: !onPress } },
        React.createElement(Text, null, label),
        subtitle ? React.createElement(Text, null, subtitle) : null,
        value ? React.createElement(Text, null, value) : null
      )
  }
})
jest.mock('../../ui/components/ui/GroupedList', () => {
  const React = require('react')
  const { Text } = require('react-native')
  return {
    GroupedSection: ({ header, footer, children }: any) =>
      React.createElement(
        React.Fragment,
        null,
        header ? React.createElement(Text, null, header) : null,
        children,
        footer ? React.createElement(Text, null, footer) : null
      )
  }
})
jest.mock('../../ui/components/ui/Sheet', () => {
  const React = require('react')
  return {
    __esModule: true,
    default: ({ visible, children }: any) => (visible ? React.createElement(React.Fragment, null, children) : null)
  }
})
jest.mock('../../ui/components/wallet/AmountDisplay', () => {
  const React = require('react')
  const { Text } = require('react-native')
  return { __esModule: true, default: ({ children }: any) => React.createElement(Text, null, `${children} sats`) }
})
jest.mock('../../ui/components/wallet/BiometricAdvisoryModal', () => ({ BiometricAdvisoryModal: () => null }))
jest.mock('../../ui/components/vault/VaultBackdrop', () => ({ VaultBackdrop: () => null }))
jest.mock('../../ui/components/vault/EnrollWizard', () => {
  const React = require('react')
  const { Pressable, Text } = require('react-native')
  return {
    EnrollWizard: ({ mode, onDone, onCancel }: any) =>
      React.createElement(
        React.Fragment,
        null,
        React.createElement(Text, null, `WIZARD:${mode}`),
        React.createElement(Pressable, { onPress: onDone }, React.createElement(Text, null, 'WIZARD_DONE')),
        React.createElement(Pressable, { onPress: onCancel }, React.createElement(Text, null, 'WIZARD_CANCEL'))
      )
  }
})
jest.mock('../../ui/hooks/useVaultBalance', () => ({
  useVaultBalance: () => ({ balance: mockBalance, loading: false, refresh: jest.fn() })
}))
jest.mock('../../ui/hooks/useVaultCoverage', () => ({
  useVaultCoverage: () => ({ coverage: mockCoverage, refresh: mockRefreshCoverage })
}))
jest.mock('../../ui/hooks/useExportWalletData', () => ({
  useExportWalletData: () => ({ exportData: mockExportData, exporting: false })
}))

import { VaultScreen } from '../../ui/screens/VaultScreen'

const PUB = (c: string) => '02' + c.repeat(64)
const key = (n: number, nickname: string, c: string) => ({
  serial: `1234000${n}`,
  slot: 0x82,
  pubkey: PUB(c),
  nickname,
  enrolledAt: 1_700_000_000_000 + n
})
const META2 = {
  v: 6,
  vaultId: '11'.repeat(32),
  revision: 1,
  createdAt: 1,
  lastUsedSerial: '12340002',
  keys: [key(1, 'Desk', 'a'), key(2, 'Safe', 'b')]
}
const META3 = { ...META2, keys: [...META2.keys, key(3, 'Car', 'c')] }
const META5 = { ...META2, keys: [...META3.keys, key(4, 'Bank', 'd'), key(5, 'Parents', 'e')] }
const META6 = { ...META2, keys: [...META5.keys, key(6, 'Spare', 'f')] }
const CLEAN = { outputs: 4, stale: 0, missingKeys: [], removedKeyOutputs: 0, unreachableOutputs: 0 }
const NO_UNREACHABLE = { count: 0, satoshis: 0, keys: [] }

const settle = async () => {
  await act(async () => {
    await new Promise(r => setImmediate(r))
  })
}

async function renderVault() {
  const screen = render(<VaultScreen />)
  await settle()
  return screen
}

function actionAccessibilityState(screen: Awaited<ReturnType<typeof renderVault>>, label: string) {
  let node: any = screen.getByText(label)
  while (node && node.props.accessibilityState === undefined) node = node.parent
  return node?.props.accessibilityState
}

beforeEach(() => {
  jest.clearAllMocks()
  mockVaultEnabled = true
  mockSupported = true
  mockBackupOn = true
  mockBackupUrl = 'https://backup.example.test'
  mockBalance = 0
  mockCoverage = CLEAN
  mockGetMeta.mockReset().mockResolvedValue(META2)
  mockRenameKey.mockReset().mockResolvedValue(META2)
  mockRelock.mockReset()
  // INT-07/XR-007: reload() now calls this unconditionally, even when a
  // cached record already exists. The real recoverVaultMetaFromOutputs keeps
  // the existing record whenever the chain scan does not supersede it — the
  // default here mirrors that "nothing new, keep the cache" behavior so every
  // existing enrolled-vault test (seeded via mockGetMeta) keeps working
  // without having to know this call now happens. Tests about the scan
  // itself (found-on-chain, offline fallback) override it explicitly.
  mockRecover.mockReset().mockImplementation(async () => mockGetMeta())
  mockRecoverFromChain.mockReset().mockResolvedValue({ found: 0, pendingConfirmation: 0, problems: [], scanned: 20 })
  mockWocChainLookup.mockClear()
  mockAdopt.mockReset().mockResolvedValue(undefined)
  mockBeginRemoval.mockReset().mockResolvedValue({ complete: true, meta: META2 })
  mockFinalizeRemoval.mockReset().mockResolvedValue(false)
  mockResolveHeldDeposit.mockReset().mockResolvedValue({ kind: 'broadcast' })
  mockDisable.mockReset().mockResolvedValue(undefined)
  mockDisableWhenSafe.mockReset().mockResolvedValue(true)
  mockForgetUnreachable.mockReset().mockResolvedValue({ forgotten: 2 })
  mockRecoverWithKey.mockReset()
  mockProveHeldKey.mockReset()
  mockShowAlert.mockReset()
  mockIsBackupPushEnabled.mockReset().mockImplementation(async () => mockBackupOn)
  mockReadBackupAttestation.mockReset().mockResolvedValue({ v: 1, medium: 'phrase', at: 1 })
  mockWallet = {
    activeProfile: 0,
    profiles: [
      { index: 0, network: 'main', name: 'Main' },
      { index: 1, network: 'main' }
    ],
    managers: { permissionsManager: { listOutputs: jest.fn() } },
    adminOriginator: 'admin.test',
    selectedNetwork: 'main',
    storage: null,
    walletBuilding: false,
    buildWalletFromMnemonic: jest.fn()
  }
})

describe('wallet profiles', () => {
  test('off the default profile: only the notice — no enroll, restore or deposit door', async () => {
    mockWallet.activeProfile = 1
    mockGetMeta.mockResolvedValue(META2)
    const screen = await renderVault()
    // The notice names the profile that does have the vault, by its own name.
    expect(screen.getByText('vault_profile_only_default:{"profile":"Main"}')).toBeTruthy()
    expect(screen.queryByText('vault_enroll_begin')).toBeNull()
    expect(screen.queryByText('vault_restore_with_key')).toBeNull()
    expect(screen.queryByText('vault_deposit')).toBeNull()
  })
})

describe('not enrolled', () => {
  test('flag off: hero with the not-released notice and an inert CTA', async () => {
    mockVaultEnabled = false
    mockGetMeta.mockResolvedValue(null)
    const screen = await renderVault()
    expect(screen.getByText('vault_hero_title')).toBeTruthy()
    expect(screen.getByText('vault_not_released_body')).toBeTruthy()
    await act(async () => fireEvent.press(screen.getByText('vault_enroll_begin')))
    expect(screen.queryByText('WIZARD:enroll')).toBeNull()
  })

  test('driver unsupported: hero with the needs-a-YubiKey notice and an inert CTA', async () => {
    mockSupported = false
    mockGetMeta.mockResolvedValue(null)
    const screen = await renderVault()
    expect(screen.getByText('vault_unsupported_title')).toBeTruthy()
    await act(async () => fireEvent.press(screen.getByText('vault_enroll_begin')))
    expect(screen.queryByText('WIZARD:enroll')).toBeNull()
  })

  test('flag on, supported: the CTA opens the wizard in enroll mode', async () => {
    mockGetMeta.mockResolvedValue(null)
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_enroll_begin')))
    expect(screen.getByText('WIZARD:enroll')).toBeTruthy()
  })

  test('XR-003: enrollment never opens the wizard while the recovery phrase is unattested', async () => {
    mockReadBackupAttestation.mockResolvedValue(null)
    mockGetMeta.mockResolvedValue(null)
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_enroll_begin')))
    expect(screen.queryByText('WIZARD:enroll')).toBeNull()
    expect(mockRouter.push).toHaveBeenCalledWith('/auth/mnemonic?flow=backup')
  })

  describe('restore with a YubiKey', () => {
    const openAndSubmit = async (screen: Awaited<ReturnType<typeof renderVault>>, pin = '123456') => {
      await act(async () => fireEvent.press(screen.getByText('vault_restore_with_key')))
      fireEvent.changeText(screen.getByLabelText('vault_enter_pin'), pin)
      await act(async () => fireEvent.press(screen.getByText('vault_continue')))
    }

    test('is offered next to the plain restore, and needs NFC hardware', async () => {
      mockGetMeta.mockResolvedValue(null)
      expect((await renderVault()).getByText('vault_restore_with_key')).toBeTruthy()
    })

    test('is not offered when the driver is unsupported', async () => {
      mockSupported = false
      mockGetMeta.mockResolvedValue(null)
      expect((await renderVault()).queryByText('vault_restore_with_key')).toBeNull()
    })

    test('scans, proves the tapped key with the entered PIN, then reloads into the restored vault', async () => {
      mockGetMeta.mockResolvedValueOnce(null).mockResolvedValueOnce(META2)
      mockRecover.mockResolvedValueOnce(null)
      const records = [{ keys: [] }]
      mockRecoverWithKey.mockImplementationOnce(async (_w, _o, _lookup, _chain, prove) => {
        await prove(records)
        return { found: 1, pendingConfirmation: 0, unreachable: 0, problems: [], scanned: 3, key: { serial: 'YK-1' } }
      })
      mockProveHeldKey.mockResolvedValueOnce({ serial: 'YK-1' })
      const screen = await renderVault()
      await openAndSubmit(screen)

      expect(mockRecoverWithKey).toHaveBeenCalledWith(
        mockWallet.managers.permissionsManager,
        'admin.test',
        { marker: true },
        'main',
        expect.any(Function)
      )
      const proveArgs = mockProveHeldKey.mock.calls[0][0]
      expect(proveArgs.records).toBe(records)
      expect(await proveArgs.getPin()).toBe('123456')
      expect(mockShowToast).toHaveBeenCalledWith('vault_restore_found:{"count":1}', { type: 'success' })
      expect(screen.getByText('vault_balance_label')).toBeTruthy()
    })

    test('a card that opens nothing keeps the sheet open with that copy', async () => {
      mockGetMeta.mockResolvedValue(null)
      mockRecoverWithKey.mockRejectedValueOnce(
        new (jest.requireActual('../../core/services/vault/types').VaultError)('key-opens-nothing', 'none')
      )
      const screen = await renderVault()
      await openAndSubmit(screen)
      expect(screen.getByText('vault_err_key_opens_nothing')).toBeTruthy()
      expect(screen.getByLabelText('vault_enter_pin')).toBeTruthy()
    })

    test('only pending deposits: says so and stays unrestored', async () => {
      mockGetMeta.mockResolvedValue(null)
      mockRecoverWithKey.mockResolvedValueOnce({
        found: 0,
        pendingConfirmation: 1,
        unreachable: 0,
        problems: [],
        scanned: 3,
        key: { serial: 'YK-1' }
      })
      const screen = await renderVault()
      await openAndSubmit(screen)
      expect(screen.getByText('vault_restore_pending:{"count":1}')).toBeTruthy()
    })
  })

  describe('restore from the blockchain (v7 chain recovery)', () => {
    test('is offered when a wallet exists and the vault is available', async () => {
      mockGetMeta.mockResolvedValue(null)
      const screen = await renderVault()
      expect(screen.getByText('vault_restore_from_chain')).toBeTruthy()
    })

    test('is not offered while the flag is off (no availability, even with a wallet)', async () => {
      mockVaultEnabled = false
      mockGetMeta.mockResolvedValue(null)
      const screen = await renderVault()
      expect(screen.queryByText('vault_restore_from_chain')).toBeNull()
    })

    test('is not offered before a wallet identity exists', async () => {
      mockWallet.managers.permissionsManager = undefined
      mockGetMeta.mockResolvedValue(null)
      const screen = await renderVault()
      expect(screen.queryByText('vault_restore_from_chain')).toBeNull()
    })

    test('never needs a YubiKey — still offered when the driver is unsupported', async () => {
      mockSupported = false
      mockGetMeta.mockResolvedValue(null)
      const screen = await renderVault()
      expect(screen.getByText('vault_restore_from_chain')).toBeTruthy()
    })

    test('found: scans with the wallet, admin originator and current network, then reloads meta', async () => {
      mockGetMeta.mockResolvedValueOnce(null).mockResolvedValueOnce(META2)
      // INT-07/XR-007: reload() now reconciles unconditionally. Keep the
      // initial mount genuinely "nothing found yet" so the not-enrolled hero
      // (and its restore-from-chain offer) is what the test presses.
      mockRecover.mockResolvedValueOnce(null)
      mockRecoverFromChain.mockResolvedValueOnce({ found: 1, pendingConfirmation: 0, problems: [], scanned: 1 })
      const screen = await renderVault()
      await act(async () => fireEvent.press(screen.getByText('vault_restore_from_chain')))
      expect(mockRecoverFromChain).toHaveBeenCalledWith(
        mockWallet.managers.permissionsManager,
        'admin.test',
        { marker: true },
        'main'
      )
      expect(mockWocChainLookup).toHaveBeenCalledWith('main')
      // The balance/key list view replaces the hero (and its restore notice)
      // once meta is non-null again.
      expect(screen.getByText('vault_balance_label')).toBeTruthy()
    })

    test('pending: reports pendingConfirmation without reloading into the enrolled view', async () => {
      mockGetMeta.mockResolvedValue(null)
      mockRecoverFromChain.mockResolvedValueOnce({ found: 0, pendingConfirmation: 2, problems: [], scanned: 1 })
      const screen = await renderVault()
      await act(async () => fireEvent.press(screen.getByText('vault_restore_from_chain')))
      expect(screen.getByText('vault_restore_pending:{"count":2}')).toBeTruthy()
      expect(screen.queryByText('vault_balance_label')).toBeNull()
    })

    test("an earlier setup's skipped deposits are named, not reported as none found", async () => {
      mockGetMeta.mockResolvedValue(null)
      mockRecoverFromChain.mockResolvedValueOnce({
        found: 0,
        pendingConfirmation: 0,
        unreachable: 2,
        problems: [],
        scanned: 20
      })
      const screen = await renderVault()
      await act(async () => fireEvent.press(screen.getByText('vault_restore_from_chain')))
      expect(screen.getByText('vault_restore_unreachable:{"count":2}')).toBeTruthy()
      expect(screen.queryByText(/vault_restore_none_found/)).toBeNull()
    })

    test('none found: reports the none-found copy', async () => {
      mockGetMeta.mockResolvedValue(null)
      mockRecoverFromChain.mockResolvedValueOnce({ found: 0, pendingConfirmation: 0, problems: [], scanned: 20 })
      const screen = await renderVault()
      await act(async () => fireEvent.press(screen.getByText('vault_restore_from_chain')))
      expect(screen.getByText('vault_restore_none_found')).toBeTruthy()
    })

    test('a scan failure shows the standard error copy instead of throwing', async () => {
      mockGetMeta.mockResolvedValue(null)
      mockRecoverFromChain.mockRejectedValueOnce(
        Object.assign(new (jest.requireActual('../../core/services/vault/types').VaultError)('no-transaction', 'boom'))
      )
      const screen = await renderVault()
      await act(async () => fireEvent.press(screen.getByText('vault_restore_from_chain')))
      expect(screen.getByText('vault_restore_from_chain')).toBeTruthy() // still on the hero, not crashed
    })
  })
})

// INT-07 / XR-007: recoverVaultMetaFromOutputs' authenticated reconciliation
// must run on every reload, not only when vaultStore.getMeta() returns null
// — otherwise a stale-but-present local record can never be corrected
// against a newer verified on-chain revision, with no in-app escape hatch.
describe('stale local metadata reconciliation (INT-07 / XR-007)', () => {
  test('reload reconciles against chain evidence even when a non-null local record already exists', async () => {
    // The suite's own default: mockGetMeta resolves META2 (non-null).
    const screen = await renderVault()
    expect(mockRecover).toHaveBeenCalledWith(mockWallet.managers.permissionsManager, 'admin.test')
    expect(screen.queryByText('vault_retry')).toBeNull()
  })

  test('a failed reconciliation scan (offline, etc.) still shows the cached record rather than a hard recovery error', async () => {
    mockRecover
      .mockReset()
      .mockRejectedValue(
        new (jest.requireActual('../../core/services/vault/types').VaultError)('no-transaction', 'offline')
      )
    const screen = await renderVault()
    // The scan must actually have been attempted (proving this is a real
    // fallback, not merely the old "never called it" behavior) and still
    // fail over to the cached META2 record — its keys are on screen — rather
    // than a hard recovery-error state.
    expect(mockRecover).toHaveBeenCalled()
    expect(screen.getByText('Desk · 12 340 001')).toBeTruthy()
    expect(screen.queryByText('vault_retry')).toBeNull()
  })
})

describe('enrolled', () => {
  // `balance ?? 0` renders "unknown" and "empty" identically, so a vault that
  // simply has not been read yet reads as one that has been emptied — the
  // exact scare a withdrawal must not produce.
  test('shows the spinner rather than a zero balance while the figure is unknown', async () => {
    mockBalance = null
    const screen = await renderVault()
    expect(screen.queryByText('0 sats')).toBeNull()
  })

  test('lists every key as nickname · full serial (grouped in threes) with the footnote and the key-count header', async () => {
    const screen = await renderVault()
    expect(screen.getByText('vault_key_section:{"count":2}')).toBeTruthy()
    expect(screen.getByText('Desk · 12 340 001')).toBeTruthy()
    expect(screen.getByText('Safe · 12 340 002')).toBeTruthy()
    expect(screen.getByText('vault_footnote')).toBeTruthy()
    expect(screen.getByText('vault_export_explainer')).toBeTruthy()
    expect(screen.getByText('export_wallet_data')).toBeTruthy()
  })

  test('shows the not-yet-open badge when outputs are stale and it opens re-lock', async () => {
    mockCoverage = { outputs: 4, stale: 3, missingKeys: [PUB('b')], removedKeyOutputs: 0, unreachableOutputs: 0 }
    mockBalance = 300_000
    const screen = await renderVault()
    const badge = screen.getByText('vault_badge_missing:{"count":3,"nickname":"Safe"}')
    expect(screen.queryByText(/vault_badge_removed/)).toBeNull()
    fireEvent.press(badge)
    expect(screen.getByText('vault_relock_choose')).toBeTruthy()
    expect(screen.getByText('vault_relock_reason_generic')).toBeTruthy()
  })

  test('shows the removed-key badge', async () => {
    mockCoverage = { outputs: 4, stale: 2, missingKeys: [], removedKeyOutputs: 2, unreachableOutputs: 0 }
    const screen = await renderVault()
    expect(screen.getByText('vault_badge_removed:{"count":2}')).toBeTruthy()
  })

  test('deposits no listed key opens get their own row and leave the re-lock badges', async () => {
    mockCoverage = { outputs: 4, stale: 3, missingKeys: [PUB('b')], removedKeyOutputs: 2, unreachableOutputs: 2 }
    const screen = await renderVault()
    expect(screen.getByText('vault_badge_unreachable:{"count":2}')).toBeTruthy()
    expect(screen.getByText('vault_badge_missing:{"count":1,"nickname":"Safe"}')).toBeTruthy()
    expect(screen.queryByText(/vault_badge_removed/)).toBeNull()
  })

  test('forgetting unopenable deposits asks first, then calls the service and refreshes', async () => {
    mockCoverage = { outputs: 4, stale: 2, missingKeys: [], removedKeyOutputs: 2, unreachableOutputs: 2 }
    mockShowAlert.mockResolvedValueOnce('confirm')
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_badge_unreachable:{"count":2}')))
    expect(mockShowAlert.mock.calls[0][0].message).toBe('vault_forget_unreachable_message:{"count":2}')
    expect(mockForgetUnreachable).toHaveBeenCalledWith(mockWallet.managers.permissionsManager, 'admin.test')
    expect(mockShowToast).toHaveBeenCalledWith('vault_forget_unreachable_done:{"count":2}', { type: 'success' })
    expect(mockRefreshCoverage).toHaveBeenCalled()
  })

  test('cancelling the forget prompt leaves every deposit in place', async () => {
    mockCoverage = { outputs: 4, stale: 2, missingKeys: [], removedKeyOutputs: 2, unreachableOutputs: 2 }
    mockShowAlert.mockResolvedValueOnce('cancel')
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_badge_unreachable:{"count":2}')))
    expect(mockForgetUnreachable).not.toHaveBeenCalled()
  })

  test('no badges when every output carries the current key set', async () => {
    const screen = await renderVault()
    expect(screen.queryByText(/vault_badge_/)).toBeNull()
  })

  test('Add key is shown below five keys and opens the wizard in add-key mode', async () => {
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_add_key_row')))
    expect(screen.getByText('WIZARD:add-key')).toBeTruthy()
  })

  // Owner rule 2026-09-25: a full vault adds the replacement first (a sixth
  // key, never locked to), then removes the key it replaces; one re-lock at
  // five covers both.
  test('Add key is still offered at five keys, so a replacement can be added before the removal', async () => {
    mockGetMeta.mockResolvedValue(META5)
    const screen = await renderVault()
    expect(screen.getByText('vault_key_section:{"count":5}')).toBeTruthy()
    await act(async () => fireEvent.press(screen.getByText('vault_add_key_row')))
    expect(screen.getByText('WIZARD:add-key')).toBeTruthy()
  })

  test('six keys: no Add, no deposit, no re-lock offer, a remove-one notice, and a header that never reads "6 of 5"', async () => {
    mockGetMeta.mockResolvedValue(META6)
    mockBalance = 300_000
    mockCoverage = { outputs: 4, stale: 4, missingKeys: [PUB('f')], removedKeyOutputs: 0, unreachableOutputs: 0 }
    const screen = await renderVault()
    expect(screen.queryByText('vault_add_key_row')).toBeNull()
    expect(screen.getByText('vault_key_section_over_limit:{"count":6}')).toBeTruthy()
    expect(screen.queryByText(/vault_key_section:/)).toBeNull()
    expect(screen.getByText('vault_err_too_many_active_keys')).toBeTruthy()
    expect(actionAccessibilityState(screen, 'vault_deposit_cta')).toEqual({ disabled: true })
    // A full withdrawal creates no Vault output, so it stays open.
    expect(actionAccessibilityState(screen, 'vault_withdraw_cta')).toEqual({ disabled: false })
    await act(async () => fireEvent.press(screen.getByText('vault_badge_missing:{"count":4,"nickname":"Spare"}')))
    expect(screen.queryByText('vault_relock_choose')).toBeNull()
  })

  test('six keys offer Remove, and removing one brings the header back to "of 5"', async () => {
    mockGetMeta.mockResolvedValue(META6)
    mockBalance = 300_000
    const PENDING = {
      ...META6,
      keys: META6.keys.filter(k => k.serial !== '12340001'),
      pendingRemoval: { key: META6.keys[0], keyIndex: 0, startedAt: 1, revision: 2, state: 'prepared' as const }
    }
    mockBeginRemoval.mockImplementation(async () => {
      mockGetMeta.mockResolvedValue(PENDING)
      return { complete: false, meta: PENDING }
    })
    mockShowAlert.mockResolvedValueOnce('remove').mockResolvedValueOnce('remove')
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('Desk · 12 340 001')))
    await settle()
    expect(mockShowAlert.mock.calls[0][0].buttons.map((b: any) => b.key)).toEqual(['rename', 'remove', 'cancel'])
    expect(mockBeginRemoval).toHaveBeenCalledWith(mockWallet.managers.permissionsManager, 'admin.test', '12340001')
    expect(screen.getByText('vault_relock_choose')).toBeTruthy()
    expect(screen.getByText('vault_key_section:{"count":5}')).toBeTruthy()
    expect(screen.queryByText('vault_err_too_many_active_keys')).toBeNull()
  })

  test('finishing the add-key wizard at five keys does not open a re-lock sheet that would lock to six', async () => {
    mockBalance = 300_000
    mockGetMeta.mockResolvedValue(META5)
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_add_key_row')))
    mockGetMeta.mockResolvedValue(META6)
    await act(async () => fireEvent.press(screen.getByText('WIZARD_DONE')))
    await settle()
    expect(screen.getByText('vault_key_section_over_limit:{"count":6}')).toBeTruthy()
    expect(screen.queryByText('vault_relock_choose')).toBeNull()
  })

  test('cancelling the add-key wizard reloads the key list and offers no re-lock', async () => {
    mockBalance = 300_000
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_add_key_row')))
    expect(screen.getByText('WIZARD:add-key')).toBeTruthy()
    // The wizard persisted a third key, then closed via onCancel.
    mockGetMeta.mockResolvedValue(META3)
    mockRefreshCoverage.mockClear()
    await act(async () => fireEvent.press(screen.getByText('WIZARD_CANCEL')))
    await settle()
    expect(screen.queryByText('WIZARD:add-key')).toBeNull()
    expect(screen.getByText('vault_key_section:{"count":3}')).toBeTruthy()
    expect(screen.getByText('Car · 12 340 003')).toBeTruthy()
    expect(mockRefreshCoverage).toHaveBeenCalled()
    expect(screen.queryByText('vault_relock_choose')).toBeNull()
  })

  test('finishing the add-key wizard with a funded vault offers a re-lock that excludes the new key', async () => {
    mockBalance = 300_000
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_add_key_row')))
    mockGetMeta.mockResolvedValue(META3)
    await act(async () => fireEvent.press(screen.getByText('WIZARD_DONE')))
    await settle()
    expect(screen.getByText('vault_key_section:{"count":3}')).toBeTruthy()
    expect(screen.getByText('vault_relock_choose')).toBeTruthy()
    expect(screen.getByText('vault_relock_reason:{"names":"Desk · 12 340 001, Safe · 12 340 002"}')).toBeTruthy()
    expect(screen.getAllByRole('radio')).toHaveLength(2)
  })

  test('Add key is inert while the flag is off, but the enrolled view stays', async () => {
    mockVaultEnabled = false
    const screen = await renderVault()
    expect(screen.getByText('vault_withdraw_cta')).toBeTruthy()
    expect(screen.getByText('vault_not_released_body')).toBeTruthy()
    expect(screen.queryByText('vault_add_key_row')).toBeNull()
  })

  test('removing a key uses the two-phase service; an empty vault needs no re-lock', async () => {
    mockGetMeta.mockResolvedValue(META3)
    mockShowAlert.mockResolvedValueOnce('remove').mockResolvedValueOnce('remove')
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('Desk · 12 340 001')))
    await settle()
    expect(mockShowAlert).toHaveBeenCalledTimes(2)
    expect(mockShowAlert.mock.calls[0][0].buttons.map((b: any) => b.text)).toEqual([
      'vault_key_action_rename',
      'vault_key_action_remove',
      'vault_cancel'
    ])
    const confirm = mockShowAlert.mock.calls[1][0]
    expect(confirm.title).toBe('vault_remove_title:{"nickname":"Desk"}')
    expect(confirm.message).toBe('vault_remove_body:{"nickname":"Desk","fee":"2,900"}')
    expect(confirm.buttons.map((b: any) => b.text)).toEqual(['vault_remove_only', 'vault_cancel'])
    expect(mockBeginRemoval).toHaveBeenCalledWith(mockWallet.managers.permissionsManager, 'admin.test', '12340001')
    expect(mockShowToast).toHaveBeenCalledWith('vault_key_removed_toast', { type: 'info' })
    expect(screen.queryByText('vault_relock_choose')).toBeNull()
  })

  test('a funded vault drops the key from the list at once and asks for a re-lock naming the keys that remain', async () => {
    mockBalance = 300_000
    mockGetMeta.mockResolvedValue(META3)
    const PENDING = {
      ...META3,
      keys: [META3.keys[1], META3.keys[2]],
      pendingRemoval: { key: META3.keys[0], state: 'prepared', startedAt: 1 }
    }
    mockBeginRemoval.mockImplementation(async () => {
      mockGetMeta.mockResolvedValue(PENDING)
      return { complete: false, meta: PENDING }
    })
    mockShowAlert.mockResolvedValueOnce('remove').mockResolvedValueOnce('remove')
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('Desk · 12 340 001')))
    await settle()

    expect(mockBeginRemoval).toHaveBeenCalledWith(mockWallet.managers.permissionsManager, 'admin.test', '12340001')
    expect(screen.getByText('vault_relock_choose')).toBeTruthy()
    expect(screen.getByText('vault_relock_reason_remaining:{"names":"Safe · 12 340 002, Car · 12 340 003"}')).toBeTruthy()
  })

  // beginVaultKeyRemoval writes a durable pendingRemoval tombstone, and ONLY a
  // re-lock clears it — but a re-lock creates a vault output, which is what the
  // availability gate refuses. Starting the removal would therefore wedge the
  // vault with no exit at all: transfersBlocked kills withdraw, the transfer
  // screen refuses with relock-required even when deep-linked,
  // cancelUnbroadcastKeyRemoval has no UI caller, and disable is refused while
  // a tombstone is set. So removal must be refused BEFORE the service is
  // called, for both halves of the gate.
  test('flag off: removal is refused before the service is called, naming the build', async () => {
    mockVaultEnabled = false
    mockGetMeta.mockResolvedValue(META3)
    mockShowAlert.mockResolvedValueOnce('remove').mockResolvedValueOnce('ok')
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('Desk · 12 340 001')))
    await settle()
    expect(mockShowAlert).toHaveBeenCalledTimes(2)
    const refusal = mockShowAlert.mock.calls[1][0]
    expect(refusal.title).toBe('vault_remove_title:{"nickname":"Desk"}')
    expect(refusal.message).toBe('vault_not_released_body')
    expect(mockBeginRemoval).not.toHaveBeenCalled()
    expect(screen.queryByText('vault_relock_choose')).toBeNull()
  })

  test('testnet: removal is refused before the service is called, naming the network', async () => {
    mockWallet.selectedNetwork = 'test'
    mockGetMeta.mockResolvedValue(META3)
    mockShowAlert.mockResolvedValueOnce('remove').mockResolvedValueOnce('ok')
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('Desk · 12 340 001')))
    await settle()
    expect(mockShowAlert).toHaveBeenCalledTimes(2)
    // Not vault_not_released_body: this build IS released, it is on the wrong
    // network, and switching back is the remedy the user can act on.
    expect(mockShowAlert.mock.calls[1][0].message).toBe('vault_not_on_mainnet_body')
    expect(mockBeginRemoval).not.toHaveBeenCalled()
    expect(screen.queryByText('vault_relock_choose')).toBeNull()
  })

  test('removing a key from a funded vault removes, then opens the re-lock sheet on its own — no choice offered', async () => {
    mockGetMeta.mockResolvedValue(META3)
    mockBeginRemoval.mockResolvedValue({ complete: false, meta: META2 })
    mockBalance = 300_000
    mockShowAlert.mockResolvedValueOnce('remove').mockResolvedValueOnce('remove')
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('Car · 12 340 003')))
    await settle()
    expect(mockBeginRemoval).toHaveBeenCalledWith(mockWallet.managers.permissionsManager, 'admin.test', '12340003')
    expect(screen.getByText('vault_relock_choose')).toBeTruthy()
  })

  test('removal is refused at two keys', async () => {
    mockShowAlert.mockResolvedValueOnce('remove').mockResolvedValueOnce('ok')
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('Desk · 12 340 001')))
    await settle()
    // Owner rule 2026-09-25: the key menu does not offer Remove below three
    // keys (a re-lock to one key must never be reachable)...
    expect(mockShowAlert.mock.calls[0][0].buttons.map((b: any) => b.key)).toEqual(['rename', 'cancel'])
    // ...and removeKey still refuses on its own if it is reached anyway.
    expect(mockShowAlert.mock.calls[1][0].message).toBe('vault_err_last_keys')
    expect(mockBeginRemoval).not.toHaveBeenCalled()
  })

  test('the key menu offers Remove at three keys but not while another removal is pending', async () => {
    mockGetMeta.mockResolvedValue(META3)
    mockShowAlert.mockResolvedValue('cancel')
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('Desk · 12 340 001')))
    expect(mockShowAlert.mock.calls[0][0].buttons.map((b: any) => b.key)).toEqual(['rename', 'remove', 'cancel'])
    screen.unmount()

    mockShowAlert.mockClear()
    mockGetMeta.mockResolvedValue({
      ...META5,
      keys: META5.keys.slice(1),
      pendingRemoval: { key: META5.keys[0], keyIndex: 0, startedAt: 1, revision: 2, state: 'prepared' as const }
    })
    const pending = await renderVault()
    await act(async () => fireEvent.press(pending.getByText('Safe · 12 340 002')))
    expect(mockShowAlert.mock.calls[0][0].buttons.map((b: any) => b.key)).toEqual(['rename', 'cancel'])
  })

  test('removal failure from the authoritative two-phase service is shown and never opens re-lock', async () => {
    mockGetMeta.mockResolvedValue(META3)
    const { VaultError } = jest.requireActual('../../core/services/vault/types')
    mockBeginRemoval.mockRejectedValueOnce(new VaultError('relock-required'))
    mockShowAlert.mockResolvedValueOnce('remove').mockResolvedValueOnce('remove').mockResolvedValueOnce('ok')
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('Desk · 12 340 001')))
    await settle()
    expect(mockShowAlert).toHaveBeenCalledTimes(3)
    expect(mockShowAlert.mock.calls[2][0].message).toBe('vault_err_relock_required')
    expect(screen.queryByText('vault_relock_choose')).toBeNull()
  })

  test('rename saves through vaultStore.renameKey', async () => {
    mockShowAlert.mockResolvedValueOnce('rename')
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('Safe · 12 340 002')))
    await settle()
    const field = screen.getByLabelText('vault_rename_title:{"nickname":"Safe"}')
    fireEvent.changeText(field, 'Office safe')
    await act(async () => fireEvent.press(screen.getByText('vault_rename_save')))
    await settle()
    expect(mockRenameKey).toHaveBeenCalledWith(
      '12340002',
      'Office safe',
      expect.anything(),
      expect.any(Function),
      META2
    )
    // XR-002: the current meta was re-verified before renameKey ever ran.
    expect(mockRequireAuthenticatedMeta).toHaveBeenCalled()
    const tagger = mockRenameKey.mock.calls[0][3]
    const next = { ...META2, revision: META2.revision + 1 }
    await expect(tagger(next)).resolves.toBe('mock-meta-tag')
    expect(mockComputeVaultMetaAuthorityTag).toHaveBeenCalledWith(
      mockWallet.managers.permissionsManager,
      mockWallet.adminOriginator,
      next,
      { identityKey: 'scope', chain: 'test' }
    )
  })

  test('re-lock defaults to the last-used key, loops while capped, then reports the unreachable keys', async () => {
    mockBalance = 300_000
    // No standalone "re-lock now" row (spec revision): reach the same sheet
    // through a coverage badge, same as a real missing-key situation would.
    mockCoverage = { outputs: 4, stale: 1, missingKeys: [PUB('a')], removedKeyOutputs: 0, unreachableOutputs: 0 }
    mockRelock
      .mockResolvedValueOnce({ txid: 'a', cappedInputs: 2, unreachable: NO_UNREACHABLE })
      .mockResolvedValueOnce({
        txid: 'b',
        cappedInputs: 0,
        unreachable: { count: 1, satoshis: 50_000, keys: [{ serial: '12340001', pubkey: PUB('a') }] }
      })
    mockShowAlert.mockResolvedValueOnce('ok')
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_badge_missing:{"count":1,"nickname":"Desk"}')))
    const radios = screen.getAllByRole('radio')
    expect(radios[1].props.accessibilityState).toEqual({ selected: true }) // Safe = lastUsedSerial

    await act(async () => fireEvent.press(screen.getByText('vault_relock_now')))
    await settle()
    expect(mockRelock).toHaveBeenCalledTimes(2)
    expect(mockRelock.mock.calls[0].slice(1, 4)).toEqual(['admin.test', 'vault_relock_reason_generic', '12340002'])
    expect(mockShowToast).toHaveBeenCalledWith('vault_relock_capped:{"count":2}', { type: 'info' })
    expect(mockShowAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'vault_relock_unreachable:{"count":1,"names":"Desk · 12 340 001"}'
      })
    )
    expect(mockRefreshCoverage).toHaveBeenCalled()
  })

  test('a clean re-lock toasts done', async () => {
    mockBalance = 300_000
    mockCoverage = { outputs: 4, stale: 1, missingKeys: [PUB('a')], removedKeyOutputs: 0, unreachableOutputs: 0 }
    mockRelock.mockResolvedValueOnce({ txid: 'a', cappedInputs: 0, unreachable: NO_UNREACHABLE })
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_badge_missing:{"count":1,"nickname":"Desk"}')))
    await act(async () => fireEvent.press(screen.getByText('vault_relock_now')))
    await settle()
    expect(mockShowToast).toHaveBeenCalledWith('vault_relock_done', { type: 'success' })
    expect(screen.queryByText('vault_relock_choose')).toBeNull()
  })

  test('a re-lock that makes no progress stops after the second authenticated pass', async () => {
    mockBalance = 300_000
    mockCoverage = { outputs: 4, stale: 1, missingKeys: [PUB('a')], removedKeyOutputs: 0, unreachableOutputs: 0 }
    mockRelock.mockResolvedValue({ txid: 'a', cappedInputs: 1, unreachable: NO_UNREACHABLE })
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_badge_missing:{"count":1,"nickname":"Desk"}')))
    await act(async () => fireEvent.press(screen.getByText('vault_relock_now')))
    await settle()
    expect(mockRelock).toHaveBeenCalledTimes(2)
    expect(mockShowToast).toHaveBeenCalledWith('vault_relock_capped:{"count":1}', { type: 'info' })
    expect(mockShowToast).not.toHaveBeenCalledWith('vault_relock_done', expect.anything())
    expect(mockShowAlert).not.toHaveBeenCalled()
    expect(screen.getByText('vault_relock_choose')).toBeTruthy()
    expect(screen.getByText('vault_err_template_invalid')).toBeTruthy()
  })

  test('a re-lock error stays in the sheet with its copy', async () => {
    mockBalance = 50_000
    mockCoverage = { outputs: 4, stale: 1, missingKeys: [PUB('a')], removedKeyOutputs: 0, unreachableOutputs: 0 }
    const { VaultError } = jest.requireActual('../../core/services/vault/types')
    mockRelock.mockRejectedValueOnce(new VaultError('too-small-to-relock'))
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_badge_missing:{"count":1,"nickname":"Desk"}')))
    await act(async () => fireEvent.press(screen.getByText('vault_relock_now')))
    await settle()
    expect(screen.getByText('vault_err_too_small_to_relock')).toBeTruthy()
    expect(screen.getByText('vault_relock_choose')).toBeTruthy()
  })

  // F-04: reconcileHeldVaultDeposits' action-pending refusal previously had
  // no in-app resolution anywhere; this offers resolveHeldVaultDeposit.
  test('an action-pending re-lock error offers to resolve the held deposit, and resolving clears the notice', async () => {
    mockBalance = 50_000
    mockCoverage = { outputs: 4, stale: 1, missingKeys: [PUB('a')], removedKeyOutputs: 0, unreachableOutputs: 0 }
    const { VaultError } = jest.requireActual('../../core/services/vault/types')
    mockRelock.mockRejectedValueOnce(new VaultError('action-pending'))
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_badge_missing:{"count":1,"nickname":"Desk"}')))
    await act(async () => fireEvent.press(screen.getByText('vault_relock_now')))
    await settle()
    expect(screen.getAllByText('vault_err_action_pending').length).toBeGreaterThan(0)
    expect(screen.getByText('vault_resolve_held_deposit_action')).toBeTruthy()

    await act(async () => fireEvent.press(screen.getByText('vault_resolve_held_deposit_action')))
    await settle()
    expect(mockResolveHeldDeposit).toHaveBeenCalledWith(expect.anything(), 'admin.test', META2)
    expect(mockShowToast).toHaveBeenCalledWith('vault_resolve_held_deposit_done', { type: 'success' })
    expect(screen.queryByText('vault_resolve_held_deposit_action')).toBeNull()
  })

  test('XR-006 / INT-03: "nothing-held" is never reported as success — the notice and offer both stay', async () => {
    mockBalance = 50_000
    mockCoverage = { outputs: 4, stale: 1, missingKeys: [PUB('a')], removedKeyOutputs: 0, unreachableOutputs: 0 }
    const { VaultError } = jest.requireActual('../../core/services/vault/types')
    mockRelock.mockRejectedValueOnce(new VaultError('action-pending'))
    // The real function's shape when a held signed action exists that this
    // resolve path does not (yet, or ever) know how to authenticate — e.g. a
    // held vault-withdraw/vault-relock before XR-006/INT-03, or any future
    // shape it still cannot recognize. This must never be read as "resolved".
    mockResolveHeldDeposit.mockReset().mockResolvedValueOnce({ kind: 'nothing-held' })
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_badge_missing:{"count":1,"nickname":"Desk"}')))
    await act(async () => fireEvent.press(screen.getByText('vault_relock_now')))
    await settle()
    expect(screen.getByText('vault_resolve_held_deposit_action')).toBeTruthy()

    await act(async () => fireEvent.press(screen.getByText('vault_resolve_held_deposit_action')))
    await settle()
    expect(mockResolveHeldDeposit).toHaveBeenCalledWith(expect.anything(), 'admin.test', META2)
    // No false success: the done toast never fires, and the offer/notice —
    // the underlying block is still there — both survive.
    expect(mockShowToast).not.toHaveBeenCalledWith('vault_resolve_held_deposit_done', { type: 'success' })
    expect(mockShowToast).toHaveBeenCalledWith('vault_resolve_held_deposit_none', { type: 'error' })
    expect(screen.getByText('vault_resolve_held_deposit_action')).toBeTruthy()
    expect(screen.getAllByText('vault_err_action_pending').length).toBeGreaterThan(0)
  })

  test('backup-off during re-lock opens backup settings and leaves the sheet available to retry', async () => {
    mockBalance = 300_000
    mockCoverage = { outputs: 4, stale: 1, missingKeys: [PUB('a')], removedKeyOutputs: 0, unreachableOutputs: 0 }
    const { VaultError } = jest.requireActual('../../core/services/vault/types')
    mockRelock.mockRejectedValueOnce(new VaultError('backup-off'))
    mockShowAlert.mockResolvedValueOnce('settings')
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_badge_missing:{"count":1,"nickname":"Desk"}')))
    await act(async () => fireEvent.press(screen.getByText('vault_relock_now')))
    await settle()
    expect(mockShowAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'vault_backup_off_title',
        message: 'vault_backup_off_body'
      })
    )
    expect(mockRouter.push).toHaveBeenCalledWith('/wallet-config?section=backup')
    expect(screen.getByText('vault_relock_choose')).toBeTruthy()
    expect(screen.queryByText('vault_err_backup_off')).toBeNull()
  })

  test('disable is refused while the vault holds funds and clears meta when empty', async () => {
    mockBalance = 10
    mockShowAlert.mockResolvedValueOnce('ok')
    let screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_disable_row')))
    await settle()
    expect(mockShowAlert).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'vault_disable_blocked_title' }))
    expect(mockDisable).not.toHaveBeenCalled()

    screen.unmount()
    mockBalance = 0
    mockShowAlert.mockResolvedValueOnce('confirm')
    screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_disable_row')))
    await settle()
    expect(mockDisableWhenSafe).toHaveBeenCalledWith(
      mockWallet.managers.permissionsManager,
      'admin.test',
      expect.any(Function)
    )
    const clear = mockDisableWhenSafe.mock.calls[0][2]
    const token = { identityKey: 'scope', chain: 'test', generation: 1 }
    await clear(token)
    expect(mockDisable).toHaveBeenCalledWith(token)
  })

  test('a failed disable check reports the error instead of claiming the vault holds funds', async () => {
    const { VaultError } = jest.requireActual('../../core/services/vault/types')
    mockBalance = 0
    mockDisableWhenSafe.mockRejectedValueOnce(new VaultError('template-invalid', 'unreadable history'))
    mockShowAlert.mockResolvedValueOnce('confirm')
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_disable_row')))
    await settle()
    expect(mockShowAlert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: 'vault_disable_title',
        message: 'vault_err_template_invalid'
      })
    )
    expect(mockDisable).not.toHaveBeenCalled()
  })

  test('a recovered key requires a live adoption challenge and keeps the opening scope token', async () => {
    const recovered = { ...META2, recovery: { required: true, adoptedSerials: [] } }
    const adopted = { ...META2, recovery: { required: true, adoptedSerials: ['12340001'] } }
    // INT-07/XR-007: reload() now always reconciles via recoverVaultMetaFromOutputs,
    // so this sequence (not the local-cache read) is what the screen ends up
    // showing on each of the two reloads exercised here.
    mockRecover.mockReset().mockResolvedValueOnce(recovered).mockResolvedValueOnce(adopted)
    const screen = await renderVault()
    expect(screen.getAllByText('vault_err_key_not_adopted').length).toBeGreaterThan(0)

    await act(async () => fireEvent.press(screen.getByText('Desk · 12 340 001')))
    fireEvent.changeText(screen.getByLabelText('vault_enter_pin'), '654321')
    await act(async () => fireEvent.press(screen.getByText('vault_continue')))
    await settle()

    expect(mockAdopt).toHaveBeenCalledWith(
      expect.objectContaining({
        record: META2.keys[0],
        scopeToken: { identityKey: 'scope', chain: 'test', generation: 1 }
      })
    )
    await expect(mockAdopt.mock.calls[0][0].getPin()).resolves.toBe('654321')
    expect(mockShowToast).toHaveBeenCalledWith('vault_recovery_verified', { type: 'success' })
  })

  test('recovery adoption gates deposits at two keys but permits withdrawal with one proven key', async () => {
    mockGetMeta.mockResolvedValue({ ...META2, recovery: { required: true, adoptedSerials: ['12340001'] } })
    const screen = await renderVault()
    expect(actionAccessibilityState(screen, 'vault_deposit_cta')).toEqual({ disabled: true })
    expect(actionAccessibilityState(screen, 'vault_withdraw_cta')).toEqual({ disabled: false })

    screen.unmount()
    mockGetMeta.mockResolvedValue({ ...META2, recovery: { required: true, adoptedSerials: ['12340001', '12340002'] } })
    const redundant = await renderVault()
    expect(actionAccessibilityState(redundant, 'vault_deposit_cta')).toEqual({ disabled: false })
    expect(actionAccessibilityState(redundant, 'vault_withdraw_cta')).toEqual({ disabled: false })
  })

  test('pending key removal disables ordinary deposits and withdrawals and stays visible', async () => {
    const pendingMeta = {
      ...META2,
      keys: [META2.keys[0]],
      pendingRemoval: {
        key: META2.keys[1],
        keyIndex: 1,
        startedAt: 2,
        revision: 2,
        state: 'prepared' as const
      }
    }
    mockGetMeta.mockResolvedValue(pendingMeta)
    const screen = await renderVault()
    expect(actionAccessibilityState(screen, 'vault_deposit_cta')).toEqual({ disabled: true })
    expect(actionAccessibilityState(screen, 'vault_withdraw_cta')).toEqual({ disabled: true })
    expect(screen.getByText('Safe · 12 340 002')).toBeTruthy()
    // Not 'tx_still_pending': this row is a key the vault has stopped using,
    // not a transaction waiting for confirmation, and only a re-lock ends it.
    expect(screen.getByText('vault_key_pending_removal')).toBeTruthy()
    expect(screen.queryByText('tx_still_pending')).toBeNull()
  })

  // Physical-device report 2026-09-25: after a removal's re-lock was signed
  // and broadcast, the screen still said "re-lock the vault first" and the
  // removed key's row opened a second re-lock sheet. Nothing is left to
  // re-lock; the tombstone clears once the network accepts the re-lock.
  const BROADCAST_REMOVAL = {
    ...META3,
    revision: 2,
    keys: [META3.keys[0], META3.keys[2]],
    pendingRemoval: { key: META3.keys[1], keyIndex: 1, startedAt: 2, revision: 2, state: 'broadcast' as const }
  }

  test('a broadcast removal says it is waiting for the network and offers no second re-lock', async () => {
    mockBalance = 300_000
    mockGetMeta.mockResolvedValue(BROADCAST_REMOVAL)
    const screen = await renderVault()
    expect(actionAccessibilityState(screen, 'vault_deposit_cta')).toEqual({ disabled: true })
    expect(actionAccessibilityState(screen, 'vault_withdraw_cta')).toEqual({ disabled: true })
    expect(screen.getByText('vault_removal_awaiting_network')).toBeTruthy()
    expect(screen.queryByText('vault_err_relock_required')).toBeNull()
    expect(screen.getByText('vault_key_removal_awaiting_network')).toBeTruthy()
    expect(screen.queryByText('vault_key_pending_removal')).toBeNull()
    await act(async () => fireEvent.press(screen.getByText('Safe · 12 340 002')))
    expect(screen.queryByText('vault_relock_choose')).toBeNull()
  })

  test('a broadcast removal is re-checked while the screen stays open and clears once the re-lock is accepted', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] })
    try {
      mockBalance = 300_000
      mockGetMeta.mockResolvedValue(BROADCAST_REMOVAL)
      const screen = await renderVault()
      expect(mockFinalizeRemoval).toHaveBeenCalledTimes(1)
      expect(screen.getByText('vault_removal_awaiting_network')).toBeTruthy()

      // Accepted: the reconciliation clears the tombstone.
      const FINAL = { ...BROADCAST_REMOVAL }
      delete (FINAL as { pendingRemoval?: unknown }).pendingRemoval
      mockFinalizeRemoval.mockImplementation(async () => {
        mockGetMeta.mockResolvedValue(FINAL)
        return true
      })
      await act(async () => {
        jest.advanceTimersByTime(30_000)
      })
      await settle()
      expect(mockFinalizeRemoval).toHaveBeenCalledTimes(2)
      expect(screen.queryByText('vault_removal_awaiting_network')).toBeNull()
      expect(screen.queryByText('Safe · 12 340 002')).toBeNull()
      expect(actionAccessibilityState(screen, 'vault_withdraw_cta')).toEqual({ disabled: false })
    } finally {
      jest.useRealTimers()
    }
  })

  test('a prepared removal is not polled: only a re-lock can move it on', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] })
    try {
      mockGetMeta.mockResolvedValue({
        ...BROADCAST_REMOVAL,
        pendingRemoval: { ...BROADCAST_REMOVAL.pendingRemoval, state: 'prepared' as const }
      })
      const screen = await renderVault()
      expect(screen.getByText('vault_err_relock_required')).toBeTruthy()
      expect(screen.getByText('vault_key_pending_removal')).toBeTruthy()
      const calls = mockFinalizeRemoval.mock.calls.length
      await act(async () => {
        jest.advanceTimersByTime(180_000)
      })
      await settle()
      expect(mockFinalizeRemoval.mock.calls.length).toBe(calls)
    } finally {
      jest.useRealTimers()
    }
  })

  test('a removal re-lock the network accepts at once finishes the removal and says so', async () => {
    mockBalance = 300_000
    mockGetMeta.mockResolvedValue(META3)
    const PENDING = {
      ...META3,
      keys: [META3.keys[0], META3.keys[1]],
      pendingRemoval: { key: META3.keys[2], keyIndex: 2, startedAt: 1, revision: 2, state: 'prepared' as const }
    }
    mockBeginRemoval.mockImplementation(async () => {
      mockGetMeta.mockResolvedValue(PENDING)
      return { complete: false, meta: PENDING }
    })
    mockShowAlert.mockResolvedValueOnce('remove').mockResolvedValueOnce('remove')
    mockRelock.mockResolvedValueOnce({ txid: 'a', cappedInputs: 0, unreachable: NO_UNREACHABLE })
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('Car · 12 340 003')))
    await settle()
    const FINAL = { ...META3, revision: 2, keys: [META3.keys[0], META3.keys[1]] }
    mockFinalizeRemoval.mockImplementation(async () => {
      mockGetMeta.mockResolvedValue(FINAL)
      return true
    })
    await act(async () => fireEvent.press(screen.getByText('vault_relock_now')))
    await settle()
    expect(mockRelock).toHaveBeenCalledWith(
      mockWallet.managers.permissionsManager,
      'admin.test',
      expect.anything(),
      expect.any(String),
      expect.objectContaining({ revokePubkey: META3.keys[2].pubkey })
    )
    expect(mockShowToast).toHaveBeenCalledWith('vault_key_removed_toast', { type: 'info' })
    expect(mockShowToast).not.toHaveBeenCalledWith('tx_still_pending', expect.anything())
    expect(screen.queryByText('Car · 12 340 003')).toBeNull()
    expect(actionAccessibilityState(screen, 'vault_deposit_cta')).toEqual({ disabled: false })
  })

  test('a broadcast removal is re-checked when the app returns to the foreground', async () => {
    const { AppState } = require('react-native')
    const listeners: ((s: string) => void)[] = []
    const spy = jest.spyOn(AppState, 'addEventListener').mockImplementation((...args: unknown[]) => {
      const [event, cb] = args as [string, (s: string) => void]
      if (event === 'change') listeners.push(cb)
      return { remove: () => listeners.splice(listeners.indexOf(cb), 1) }
    })
    try {
      mockGetMeta.mockResolvedValue(BROADCAST_REMOVAL)
      const screen = await renderVault()
      expect(mockFinalizeRemoval).toHaveBeenCalledTimes(1)
      expect(listeners).toHaveLength(1)
      await act(async () => listeners[0]('background'))
      expect(mockFinalizeRemoval).toHaveBeenCalledTimes(1)
      await act(async () => listeners[0]('active'))
      await settle()
      expect(mockFinalizeRemoval).toHaveBeenCalledTimes(2)
      screen.unmount()
      expect(listeners).toHaveLength(0)
    } finally {
      spy.mockRestore()
    }
  })

  test('the export row runs the shared export action', async () => {
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('export_wallet_data')))
    expect(mockExportData).toHaveBeenCalledTimes(1)
  })

  test('deposit pushes the transfer route when a wallet exists; withdraw always does', async () => {
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_deposit_cta')))
    expect(mockRouter.push).toHaveBeenCalledWith('/vault-transfer?direction=deposit')
    await act(async () => fireEvent.press(screen.getByText('vault_withdraw_cta')))
    expect(mockRouter.push).toHaveBeenCalledWith('/vault-transfer?direction=withdraw')
  })

  test('XR-003: deposit never reaches the transfer route while the recovery phrase is unattested', async () => {
    mockReadBackupAttestation.mockResolvedValue(null)
    const screen = await renderVault()
    await act(async () => fireEvent.press(screen.getByText('vault_deposit_cta')))
    expect(mockRouter.push).toHaveBeenCalledWith('/auth/mnemonic?flow=backup')
    expect(mockRouter.push).not.toHaveBeenCalledWith('/vault-transfer?direction=deposit')
  })
})
