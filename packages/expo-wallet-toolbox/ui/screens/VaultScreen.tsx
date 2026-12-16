/**
 * The Vault screen — spec §3.4 / §5.4.
 *
 * Five states:
 *   • vaultEnabled off, not enrolled   → hero, "Not available yet" notice, inert CTA
 *   • off mainnet, not enrolled        → hero, "mainnet only" notice, inert CTA
 *   • driver unsupported, not enrolled → hero, "Needs a YubiKey" notice, inert CTA
 *   • not enrolled                     → hero; "Set up vault" opens the EnrollWizard
 *   • enrolled                         → balance, deposit / withdraw, the key list with
 *                                        coverage badges, add / rename / remove / re-lock,
 *                                        export wallet data, disable
 *
 * An enrolled vault remains visible with the release flag off, and likewise on
 * testnet: a tester who enrolled before the mainnet-only rule can still see and
 * withdraw what is there, but nothing may create a new output or enrol a key.
 *
 * Wallet-scoped metadata means setup first creates or unlocks the wallet
 * identity. A fresh device restores records only from authenticated live locks,
 * then requires a physical possession challenge for each YubiKey before that
 * key can sign.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  TextInput,
  AppState
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ArrowDownToLine, ArrowLeft, ArrowUpFromLine, CircleAlert, Lock } from 'lucide-react-native'
import { GroupedSection } from '../components/ui/GroupedList'
import { ListRow } from '../components/ui/ListRow'
import PressableScale from '../components/ui/PressableScale'
import Sheet from '../components/ui/Sheet'
import AmountDisplay from '../components/wallet/AmountDisplay'
import { BiometricAdvisoryModal } from '../components/wallet/BiometricAdvisoryModal'
import { showAlert, type AlertButton } from '../components/ui/AlertCard'
import { showToast } from '../components/ui/Toast'
import { EnrollWizard, type HardwareKeyArtComponent } from '../components/vault/EnrollWizard'
import { KeyChooser, vaultKeyLabel, formatVaultSerial } from '../components/vault/KeyChooser'
import { VaultBackdrop } from '../components/vault/VaultBackdrop'
import { BalancedText } from '../components/ui/BalancedText'
import { vaultErrorCopy } from '../components/vault/vaultErrorCopy'
import { profileLabel } from '../../core/profiles/profileLabel'
import { useVaultBalance } from '../hooks/useVaultBalance'
import { useVaultCoverage } from '../hooks/useVaultCoverage'
import { useExportWalletData } from '../hooks/useExportWalletData'
import {
  useTheme,
  spacing,
  radii,
  typography,
  useWallet,
  useLocalStorage,
  relockVault,
  recoverVaultMetaFromOutputs,
  requireAuthenticatedMeta,
  computeVaultMetaAuthorityTag,
  recoverVaultFromChain,
  recoverVaultWithKey,
  proveHeldVaultKey,
  wocChainLookup,
  resolveHeldVaultDeposit,
  adoptVaultKey,
  beginVaultKeyRemoval,
  finalizeVaultKeyRemoval,
  estimateRelockFee,
  R1C_LOCK_LEN,
  type VaultWallet,
  type HmacCapableWallet,
  type VaultSpendResult,
  vaultStore,
  type VaultMeta,
  type VaultKeyRecord,
  type VaultScopeToken,
  type AdoptPhase,
  VAULT_MIN_KEYS,
  VAULT_MAX_KEYS,
  VAULT_MAX_ACTIVE_KEYS,
  getVaultDriver,
  isVaultEnabled,
  isVaultAvailable,
  isBackupPushEnabled,
  getBackupUrl,
  disableVault,
  disableVaultWhenSafe,
  forgetUnreachableVaultOutputs,
  getOnline,
  generateMnemonicWallet,
  backupAttestation,
  readBackupAttestation,
  VaultError,
  haptics,
  i18n,
  resolveProvisioningPolicy
} from '@bsv/expo-wallet-toolbox'

const t = (k: string, o?: Record<string, unknown>) => i18n.t(k, o) as string

/** How often a removal whose re-lock is not yet accepted is re-checked. */
const REMOVAL_RECHECK_MS = 30_000

/**
 * lucide, the family this app draws every other glyph from (its settings rows,
 * its headers, its sheets). Imported at module scope, unlike
 * @expo/vector-icons: lucide-react-native ships a CJS entry for `require`, so
 * it needs no transform and reaches no native module at import time, which is
 * what this package's lazy icon loads exist to avoid.
 */

/**
 * expo-router is required lazily rather than imported at module scope: this
 * file is barrel-exported from the package's `ui` entry point, and a static
 * top-level `import` of expo-router pulls in its own untransformed JSX
 * source (Navigator.js etc.), which Jest cannot parse for any consumer of the
 * barrel, even one that never navigates. Same pattern as
 * core/context/WalletContext.tsx's and WalletHomeScreen.tsx's lazy
 * expo-router load.
 */
type ExpoRouterModule = typeof import('expo-router')
let expoRouterMod: ExpoRouterModule | undefined
function loadExpoRouter(): ExpoRouterModule {
  if (!expoRouterMod) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    expoRouterMod = require('expo-router') as ExpoRouterModule
  }
  return expoRouterMod
}

/** Swallows the sheet's dismiss while a re-lock is in flight. */
const noop = (): void => {}

interface RelockRequest {
  /** The reason line the ceremony sheet shows and relockVault passes to the
   * card scan. Not the action's description — that is fixed. */
  reason: string
  /** A serial to leave out of the chooser — the key just added, which cannot open the old outputs. */
  exclude?: string
  /** Present for two-phase removal. Metadata remains until every real output
   * has been re-locked without this key and reconciled by the service. */
  revoke?: VaultKeyRecord
}

export function VaultScreen({ keyArt: KeyArt }: { keyArt?: HardwareKeyArtComponent } = {}) {
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  const { router } = loadExpoRouter()
  const { balance, loading, refresh } = useVaultBalance()
  const { coverage, refresh: refreshCoverage } = useVaultCoverage()
  const { exportData, exporting } = useExportWalletData()
  const {
    managers,
    adminOriginator,
    selectedNetwork,
    storage,
    walletBuilding,
    buildWalletFromMnemonic,
    activeProfile,
    profiles
  } = useWallet()
  const { createMnemonic, hasStoredIdentity, secretsReady } = useLocalStorage()

  /** undefined = loading; null = not enrolled. */
  const [meta, setMeta] = useState<VaultMeta | null | undefined>(undefined)
  const metaRef = useRef<VaultMeta | null>(null)
  const [wizard, setWizard] = useState<'enroll' | 'add-key' | null>(null)
  /** What back does while the wizard is up: it says so itself (onBackChange),
   * because only it knows which of its pages is showing. */
  const [wizardBack, setWizardBack] = useState<(() => void) | null>(null)
  // The setter would take a function as an updater, so it is wrapped in one.
  const takeWizardBack = useCallback((back: () => void) => setWizardBack(() => back), [])
  const serialsBeforeAdd = useRef<Set<string>>(new Set())
  const [renaming, setRenaming] = useState<VaultKeyRecord | null>(null)
  const [renameText, setRenameText] = useState('')
  const [relock, setRelock] = useState<RelockRequest | null>(null)
  const [relockSerial, setRelockSerial] = useState<string | undefined>(undefined)
  const [relocking, setRelocking] = useState(false)
  const [relockError, setRelockError] = useState<string | null>(null)
  const [showBiometricAdvisory, setShowBiometricAdvisory] = useState(false)
  const [creatingWallet, setCreatingWallet] = useState(false)
  const [walletCreationIntent, setWalletCreationIntent] = useState<'deposit' | 'enroll'>('deposit')
  // XR-114: whether provisioning would actually land on a disclosed
  // (non-biometric) policy for this device/build, so the advisory below
  // never promises Face ID/fingerprint protection it will not deliver.
  const [advisoryDegraded, setAdvisoryDegraded] = useState(false)
  const [recoveryError, setRecoveryError] = useState<string | null>(null)
  const [adopting, setAdopting] = useState<{ record: VaultKeyRecord; scopeToken: VaultScopeToken } | null>(null)
  const [adoptionPin, setAdoptionPin] = useState('')
  const [adoptionPhase, setAdoptionPhase] = useState<AdoptPhase | null>(null)
  const [adoptionBusy, setAdoptionBusy] = useState(false)
  const [adoptionError, setAdoptionError] = useState<string | null>(null)
  // F-04: a signed but unbroadcast deposit left by a crash refuses every
  // vault-mutating call with 'action-pending' forever until it is
  // reconciled. Once any of that surfaces here, offer the one safe manual
  // resolution (resolveHeldVaultDeposit) instead of leaving the vault stuck.
  const [actionPendingNotice, setActionPendingNotice] = useState(false)
  const [resolvingDeposit, setResolvingDeposit] = useState(false)
  // Chain recovery (v7 marker/descriptor, spec v7 §1.2 item 3): offered only
  // while this wallet has no local vault meta at all. Never needs a YubiKey —
  // only the wallet identity — so it is not gated on `supported`.
  const [restoringFromChain, setRestoringFromChain] = useState(false)
  const [restoreNotice, setRestoreNotice] = useState<string | null>(null)

  // Release flag AND mainnet (task 11). Read from the reactive `selectedNetwork`
  // so everything this gates collapses on a network switch without a remount —
  // in particular the two doors into EnrollWizard, whose factory-reset offer is
  // the fund-loss path a testnet vault reopens.
  const enabled = isVaultAvailable(selectedNetwork, activeProfile)
  // Which refusal to print when it is off. A build with the flag off says so
  // first (spec §5.5); a released build that is simply on the wrong network owes
  // the user that reason instead — "not available yet" would describe an
  // unreleased build, not a vault they had working a moment ago.
  const unavailableCopy = isVaultEnabled() ? 'vault_not_on_mainnet_body' : 'vault_not_released_body'
  const backupConfigured = getBackupUrl() !== ''
  const supported = getVaultDriver()?.isSupported() ?? false
  const pm = managers?.permissionsManager

  const reload = useCallback(async (): Promise<VaultMeta | null> => {
    if (!pm) {
      metaRef.current = null
      setMeta(null)
      setRecoveryError(null)
      return null
    }
    // INT-07 / XR-007: recoverVaultMetaFromOutputs used to run only when the
    // local cache was EMPTY. A stale-but-PRESENT local record (an iOS
    // reinstall Keychain survives, or a revision bump made elsewhere for the
    // same enrollment) then skipped this reconciliation forever — every
    // subsequent spend against the newer on-chain revision failed closed
    // with 'template-invalid', with no in-app way to force it (disableVault
    // refuses on any funded vault). recoverVaultMetaFromOutputs already keeps
    // the cached record whenever the authenticated scan does not supersede it
    // (recoveredSupersedesExisting), so calling it unconditionally only
    // widens WHEN that existing ratchet runs, never what it decides.
    let cached: VaultMeta | null = null
    try {
      cached = await vaultStore.getMeta()
    } catch {
      // Nothing to fall back to either; the scan below still gets a chance.
    }
    try {
      const m = await recoverVaultMetaFromOutputs(pm as unknown as VaultWallet, adminOriginator)
      metaRef.current = m
      setMeta(m)
      setRecoveryError(null)
      return m
    } catch (error) {
      // A scan that cannot complete (offline, a pending action another call
      // site already surfaces its own notice for, etc.) must not regress an
      // already-correct cached record's instant, offline-safe display into a
      // hard recoveryError screen — only a device with NOTHING cached has
      // nothing safe to fall back to.
      if (cached) {
        metaRef.current = cached
        setMeta(cached)
        setRecoveryError(null)
        return cached
      }
      metaRef.current = null
      setRecoveryError(vaultErrorCopy(error instanceof VaultError ? error.code : undefined))
      throw error
    }
  }, [pm, adminOriginator])

  useEffect(() => {
    void reload().catch(error => console.error('[vault] recovery scan failed:', error))
  }, [reload])

  const retryRecovery = useCallback(() => {
    setRecoveryError(null)
    setMeta(undefined)
    void reload().catch(error => console.error('[vault] recovery scan failed:', error))
  }, [reload])

  /**
   * Restore vault from the blockchain (spec v7 §1.2 item 3 / item 7):
   * scans for chain-published v7 markers and internalizes every confirmed,
   * unspent, authenticated one — no local DB, SecureStore, or backup needed,
   * and no YubiKey either (that is only needed afterward, to spend). Shown
   * only while this wallet has no local vault meta at all.
   */
  const onRestoreFromChain = useCallback(async () => {
    if (!pm || restoringFromChain) return
    setRestoringFromChain(true)
    setRestoreNotice(null)
    try {
      const result = await recoverVaultFromChain(
        pm as unknown as VaultWallet,
        adminOriginator,
        wocChainLookup(selectedNetwork),
        selectedNetwork
      )
      // An earlier setup's deposits authenticate but no key held now opens
      // them; say so, or they read as "nothing found" and look lost.
      const skipped = result.unreachable > 0 ? ` ${t('vault_restore_unreachable', { count: result.unreachable })}` : ''
      if (result.found > 0) {
        haptics.success()
        setRestoreNotice(t('vault_restore_found', { count: result.found }) + skipped)
        await reload()
      } else if (result.needsKey) {
        // a vault was seen and nothing was restored: the next step is a tap, never "none found"
        setRestoreNotice(t('vault_restore_needs_key') + skipped)
      } else if (result.pendingConfirmation > 0) {
        setRestoreNotice(t('vault_restore_pending', { count: result.pendingConfirmation }) + skipped)
      } else {
        setRestoreNotice((skipped ? '' : t('vault_restore_none_found')) + skipped.trim())
      }
    } catch (error) {
      haptics.error()
      setRestoreNotice(vaultErrorCopy(error instanceof VaultError ? error.code : undefined))
    } finally {
      setRestoringFromChain(false)
    }
  }, [pm, restoringFromChain, adminOriginator, selectedNetwork, reload])

  // Restore with one tapped YubiKey: its signature picks (and proves) the
  // setup whose deposits it can open, so nothing is guessed from setup dates.
  const [keyRestoreOpen, setKeyRestoreOpen] = useState(false)
  const [keyRestorePin, setKeyRestorePin] = useState('')
  const [keyRestoreBusy, setKeyRestoreBusy] = useState(false)
  const [keyRestorePhase, setKeyRestorePhase] = useState<'scanning' | AdoptPhase | null>(null)
  const [keyRestoreError, setKeyRestoreError] = useState<string | null>(null)

  const closeKeyRestore = useCallback(() => {
    if (keyRestoreBusy) return
    setKeyRestoreOpen(false)
    setKeyRestorePin('')
    setKeyRestorePhase(null)
    setKeyRestoreError(null)
  }, [keyRestoreBusy])

  const runKeyRestore = useCallback(async () => {
    if (!pm || keyRestoreBusy || !/^[0-9]{6,8}$/.test(keyRestorePin)) return
    setKeyRestoreBusy(true)
    setKeyRestoreError(null)
    setKeyRestorePhase('scanning')
    setRestoreNotice(null)
    try {
      const result = await recoverVaultWithKey(
        pm as unknown as VaultWallet,
        adminOriginator,
        wocChainLookup(selectedNetwork),
        selectedNetwork,
        records =>
          proveHeldVaultKey({
            records,
            getPin: async () => keyRestorePin,
            onPhase: setKeyRestorePhase,
            nfcMessage: t('vault_nfc_adopt_message')
          })
      )
      if (result.found === 0 && result.pendingConfirmation === 0) {
        haptics.error()
        setKeyRestoreError(t('vault_restore_none_found'))
        return
      }
      setKeyRestoreOpen(false)
      setKeyRestorePin('')
      if (result.found > 0) {
        haptics.success()
        showToast(t('vault_restore_found', { count: result.found }), { type: 'success' })
        await reload()
      } else {
        setRestoreNotice(t('vault_restore_pending', { count: result.pendingConfirmation }))
      }
    } catch (error) {
      haptics.error()
      const vaultError = error instanceof VaultError ? error : undefined
      if (vaultError?.code === 'pin-invalid') setKeyRestorePin('')
      setKeyRestoreError(vaultErrorCopy(vaultError?.code, { count: vaultError?.retriesLeft }))
    } finally {
      setKeyRestoreBusy(false)
      setKeyRestorePhase(null)
    }
  }, [pm, keyRestoreBusy, keyRestorePin, adminOriginator, selectedNetwork, reload])

  /** F-04: surface the one recovery action for a signed deposit crash left
   * behind — every other vault call keeps refusing with 'action-pending'
   * until this resolves it, and there was previously no in-app way to. */
  const onResolveHeldDeposit = useCallback(async () => {
    if (!pm || !metaRef.current || resolvingDeposit) return
    setResolvingDeposit(true)
    try {
      const result = await resolveHeldVaultDeposit(pm as unknown as VaultWallet, adminOriginator, metaRef.current)
      if (result.kind === 'failed') {
        console.error('[vault] could not resolve the held deposit:', result.error)
        showToast(vaultErrorCopy('action-pending'), { type: 'error' })
        return
      }
      if (result.kind === 'nothing-held') {
        // XR-006 / INT-03: 'nothing-held' means no held deposit OR
        // withdraw/relock this function knows how to authenticate was
        // found — it does NOT mean the underlying action-pending block is
        // gone. Reporting success here previously cleared the notice while
        // the freeze remained, silently reappearing on the very next vault
        // operation.
        showToast(t('vault_resolve_held_deposit_none'), { type: 'error' })
        return
      }
      setActionPendingNotice(false)
      haptics.success()
      showToast(t('vault_resolve_held_deposit_done'), { type: 'success' })
      await reload()
    } catch (e) {
      console.error('[vault] could not resolve the held deposit:', e)
      showToast(t('vault_resolve_held_deposit_failed'), { type: 'error' })
    } finally {
      setResolvingDeposit(false)
    }
  }, [pm, adminOriginator, resolvingDeposit, reload, t])

  // A removal whose re-lock is broadcast finishes once the network accepts
  // that re-lock ('unproven'). Usually that is already true when the re-lock
  // returns; when the toolbox is still retrying ('sending'), nothing else
  // reloads this screen when it lands. Re-check while it waits (and on return
  // to the foreground) so the user is not told to leave and come back. A
  // 'prepared' removal is not polled: it needs a re-lock, which reconciles on
  // its own.
  const removalState = meta?.pendingRemoval?.state
  useEffect(() => {
    if (!pm || !meta?.pendingRemoval) return
    let stale = false
    let running = false
    const reconcile = () => {
      if (running) return
      running = true
      void finalizeVaultKeyRemoval(pm as unknown as VaultWallet, adminOriginator)
        .then(async complete => {
          if (stale) return
          if (complete) {
            await reload()
            return
          }
          // Reconciliation can itself infer 'broadcast' for a crash-interrupted
          // re-lock; show that without a full rescan.
          const current = await vaultStore.getMeta()
          if (!stale && current?.pendingRemoval?.state !== metaRef.current?.pendingRemoval?.state) {
            metaRef.current = current
            setMeta(current)
          }
        })
        .catch(error => console.error('[vault] pending key-removal reconciliation failed:', error))
        .finally(() => {
          running = false
        })
    }
    reconcile()
    if (removalState !== 'broadcast') {
      return () => {
        stale = true
      }
    }
    const timer = setInterval(reconcile, REMOVAL_RECHECK_MS)
    const foreground = AppState.addEventListener('change', next => {
      if (next === 'active') reconcile()
    })
    return () => {
      stale = true
      clearInterval(timer)
      foreground.remove()
    }
  }, [pm, meta?.pendingRemoval, removalState, adminOriginator, reload])

  // ── helpers ─────────────────────────────────────────────────────────
  /** `nickname ·` full serial for each referenced key; a key no longer in meta shows its pubkey tail. */
  const namesFor = useCallback(
    (refs: { serial?: string; pubkey: string }[]): string =>
      refs
        .map(r => {
          const current = metaRef.current
          const rec = [...(current?.keys ?? []), ...(current?.pendingRemoval ? [current.pendingRemoval.key] : [])].find(
            k => (r.serial !== undefined && k.serial === r.serial) || k.pubkey === r.pubkey
          )
          return rec ? vaultKeyLabel(rec) : `…${r.pubkey.slice(-4)}`
        })
        .join(', '),
    []
  )

  const privateBackupEnabled = useCallback(async (): Promise<boolean> => {
    if (!backupConfigured) return false
    try {
      return await isBackupPushEnabled()
    } catch {
      return false
    }
  }, [backupConfigured])

  const backupOffAlert = useCallback(async () => {
    haptics.error()
    const choice = await showAlert({
      title: t('vault_backup_off_title'),
      message: t('vault_backup_off_body'),
      buttons: backupConfigured
        ? [
            { text: t('vault_backup_off_cta'), key: 'settings' },
            { text: t('vault_cancel'), key: 'cancel', style: 'cancel' }
          ]
        : [{ text: t('vault_ok'), key: 'ok' }]
    })
    if (choice === 'settings') router.push('/wallet-config?section=backup' as never)
  }, [backupConfigured, router])

  const closeAdoption = useCallback(() => {
    if (adoptionBusy) return
    setAdopting(null)
    setAdoptionPin('')
    setAdoptionPhase(null)
    setAdoptionError(null)
  }, [adoptionBusy])

  const openAdoption = useCallback((record: VaultKeyRecord) => {
    try {
      setAdopting({ record, scopeToken: vaultStore.captureScopeToken() })
      setAdoptionPin('')
      setAdoptionPhase(null)
      setAdoptionError(null)
    } catch (error) {
      showToast(vaultErrorCopy(error instanceof VaultError ? error.code : undefined), { type: 'error' })
    }
  }, [])

  const runAdoption = useCallback(async () => {
    if (!adopting || adoptionBusy || !/^[0-9]{6,8}$/.test(adoptionPin)) return
    setAdoptionBusy(true)
    setAdoptionError(null)
    try {
      await adoptVaultKey({
        record: adopting.record,
        scopeToken: adopting.scopeToken,
        onPhase: setAdoptionPhase,
        getPin: async () => adoptionPin,
        nfcMessage: t('vault_nfc_adopt_message')
      })
      await reload()
      haptics.success()
      showToast(t('vault_recovery_verified'), { type: 'success' })
      setAdopting(null)
      setAdoptionPin('')
      setAdoptionPhase(null)
    } catch (error) {
      haptics.error()
      const vaultError = error instanceof VaultError ? error : undefined
      if (vaultError?.code === 'scope-changed') {
        setAdopting(null)
        setAdoptionPin('')
        setAdoptionPhase(null)
        showToast(vaultErrorCopy('scope-changed'), { type: 'error' })
        return
      }
      if (vaultError?.code === 'pin-invalid') setAdoptionPin('')
      setAdoptionError(
        vaultErrorCopy(vaultError?.code, {
          count: vaultError?.retriesLeft,
          names: metaRef.current?.keys.map(vaultKeyLabel).join(', ') || undefined
        })
      )
    } finally {
      setAdoptionBusy(false)
    }
  }, [adopting, adoptionBusy, adoptionPin, reload])

  const transferOpts = useCallback(
    () => ({
      // Lets the reservation heal find the reserving transaction with one
      // indexed query instead of paging every action in the wallet.
      findSpendingReferences: storage ? (outpoints: string[]) => storage.findSpendingReferences(outpoints) : undefined,
      isOnline: getOnline,
      backupEnabled: privateBackupEnabled
    }),
    [storage, privateBackupEnabled]
  )

  // ── re-lock ─────────────────────────────────────────────────────────
  const openRelock = useCallback((request: RelockRequest) => {
    const m = metaRef.current
    if (!m) return
    const candidates = request.exclude ? m.keys.filter(k => k.serial !== request.exclude) : m.keys
    const lastUsed = candidates.find(k => k.serial === m.lastUsedSerial)
    setRelockSerial((lastUsed ?? candidates[0])?.serial)
    setRelockError(null)
    setRelock(request)
  }, [])

  const closeRelock = useCallback(() => {
    setRelock(null)
    setRelockError(null)
  }, [])

  const runRelock = useCallback(async () => {
    if (!relock || !relockSerial || relocking) return
    if (!pm) {
      // The manage row is reachable with no built wallet (enrolment needs
      // none). Nothing can be listed or signed, so say so in the sheet rather
      // than swallow the tap.
      setRelockError(vaultErrorCopy(undefined))
      return
    }
    setRelocking(true)
    setRelockError(null)
    try {
      const w = pm as unknown as VaultWallet
      let result: VaultSpendResult
      let previousCapped = Number.POSITIVE_INFINITY
      // Keep moving capped outputs until the authenticated scan is exhausted.
      // A strict progress check avoids both a fixed page/output ceiling and an
      // infinite retry if the wallet monitor stops advancing reservations.
      do {
        result = await relockVault(w, adminOriginator, relock.reason, relockSerial, {
          ...transferOpts(),
          revokePubkey: relock.revoke?.pubkey
        })
        if (result.cappedInputs >= previousCapped) {
          throw new VaultError('template-invalid', 'Vault re-lock made no progress')
        }
        previousCapped = result.cappedInputs
        if (result.cappedInputs > 0)
          showToast(t('vault_relock_capped', { count: result.cappedInputs }), { type: 'info' })
      } while (result.cappedInputs > 0)
      refresh()
      refreshCoverage()
      if (result.unreachable.count > 0) {
        // Outputs this key is NOT committed to: another key has to finish
        // the job (whatever the cap left behind, this key cannot open these).
        await showAlert({
          title: t('vault_relock_row'),
          message: t('vault_relock_unreachable', {
            count: result.unreachable.count,
            names: namesFor(result.unreachable.keys)
          }),
          buttons: [{ text: t('vault_ok'), key: 'ok' }]
        })
        // Keep the revocation sheet open and choose a remaining key that can
        // reach the untouched outputs. The target stays in pendingRemoval.
        if (relock.revoke) {
          const next = metaRef.current?.keys.find(
            k => k.serial !== relock.revoke?.serial && result.unreachable.keys.some(r => r.pubkey === k.pubkey)
          )
          setRelockSerial(next?.serial)
        } else {
          closeRelock()
        }
      } else if (result.cappedInputs === 0) {
        if (relock.revoke) {
          const removed = await finalizeVaultKeyRemoval(w, adminOriginator)
          await reload()
          if (removed) {
            haptics.warning()
            showToast(t('vault_key_removed_toast'), { type: 'info' })
          } else {
            showToast(t('tx_still_pending'), { type: 'info' })
          }
        } else {
          showToast(t('vault_relock_done'), { type: 'success' })
        }
        closeRelock()
      }
    } catch (e) {
      console.error('[vault] re-lock failed:', e instanceof Error ? e.message : e, e)
      const code = e instanceof VaultError ? e.code : undefined
      if (code === 'action-pending') setActionPendingNotice(true)
      if (code === 'backup-off') {
        await backupOffAlert()
        return
      }
      haptics.error()
      setRelockError(
        vaultErrorCopy(code, {
          names: metaRef.current?.keys.map(vaultKeyLabel).join(', ') || undefined
        })
      )
    } finally {
      setRelocking(false)
    }
  }, [
    pm,
    relock,
    relockSerial,
    relocking,
    adminOriginator,
    transferOpts,
    closeRelock,
    refresh,
    refreshCoverage,
    namesFor,
    reload,
    backupOffAlert
  ])

  // ── wizard hand-offs ────────────────────────────────────────────────
  /**
   * Every way out of the wizard — done or cancel — comes through here. The
   * wizard persists keys as it goes, so meta may have changed however it
   * closed; a cancel that skipped the reload would leave a stale
   * not-enrolled hero over a persisted key list, or an add-key list missing
   * the new key. Returns the fresh meta so onKeyAdded can diff it.
   */
  const closeWizard = useCallback(async (): Promise<VaultMeta | null> => {
    setWizard(null)
    const m = await reload()
    refreshCoverage()
    return m
  }, [reload, refreshCoverage])

  const onEnrolled = useCallback(async () => {
    await closeWizard()
    refresh()
  }, [closeWizard, refresh])

  const openAddKey = useCallback(() => {
    serialsBeforeAdd.current = new Set(metaRef.current?.keys.map(k => k.serial) ?? [])
    setWizard('add-key')
  }, [])

  const onKeyAdded = useCallback(async () => {
    const m = await closeWizard()
    if (!m) return
    const before = serialsBeforeAdd.current
    const added = m.keys.filter(k => !before.has(k.serial))
    const others = m.keys.filter(k => before.has(k.serial))
    // The new key can open deposits made from now on; a re-lock makes it open
    // everything. Pointless on an empty vault, so only offered when it holds
    // something — the wizard's done step already said so either way.
    // Not at six keys either: a lock holds five, so the key being replaced has
    // to be removed first, and that removal's re-lock covers both changes.
    if (added.length > 0 && (balance ?? 0) > 0 && m.keys.length <= VAULT_MAX_KEYS) {
      openRelock({
        reason: t('vault_relock_reason', { names: others.map(vaultKeyLabel).join(', ') }),
        exclude: added[0].serial
      })
    }
  }, [closeWizard, balance, openRelock])

  // ── rename / remove ─────────────────────────────────────────────────
  const saveRename = useCallback(async () => {
    if (!renaming) return
    const next = renameText.trim()
    if (next && next !== renaming.nickname) {
      try {
        // XR-002: renameKey only changes a nickname, but its `next` meta
        // still bumps revision — never trust the CURRENT record as the basis
        // for a freshly tagged one without re-verifying it first (the same
        // laundering caveat as vaultStore.addKey).
        if (!pm) throw new VaultError('driver-unavailable', 'Wallet is not ready for a vault operation')
        const currentMeta = metaRef.current
        if (!currentMeta) throw new VaultError('not-enrolled', 'Vault is not set up')
        const scopeToken = vaultStore.captureScopeToken()
        const authenticatedMeta = await requireAuthenticatedMeta(
          pm as unknown as VaultWallet,
          adminOriginator,
          scopeToken,
          currentMeta
        )
        const scope = vaultStore.getScope()
        if (!scope) throw new VaultError('not-enrolled', 'Wallet vault scope is not configured')
        await vaultStore.renameKey(
          renaming.serial,
          next,
          scopeToken,
          nextMeta =>
            computeVaultMetaAuthorityTag(pm as unknown as HmacCapableWallet, adminOriginator, nextMeta, scope),
          authenticatedMeta
        )
        await reload()
      } catch (e) {
        haptics.error()
        showToast(vaultErrorCopy(e instanceof VaultError ? e.code : undefined), { type: 'error' })
      }
    }
    setRenaming(null)
  }, [renaming, renameText, reload, pm, adminOriginator])

  const removeKey = useCallback(
    async (rec: VaultKeyRecord) => {
      const m = metaRef.current
      if (!m) return
      const title = t('vault_remove_title', { nickname: rec.nickname })
      // Availability first, before any other refusal and long before the
      // service is called. beginVaultKeyRemoval writes a DURABLE pendingRemoval
      // tombstone and only a re-lock clears it — and a re-lock creates a vault
      // output, so it is exactly what this gate refuses. Starting a removal
      // here would wedge the vault with no exit: `transfersBlocked` then kills
      // withdraw, deep-linking the transfer screen refuses with
      // relock-required, cancelUnbroadcastKeyRemoval has no UI caller, and
      // disable is refused while a tombstone is set. The tombstone-before-gate
      // ordering is the underlying defect; refusing up front is the fix that
      // does not reorder the two-phase service.
      if (!enabled) {
        await showAlert({ title, message: t(unavailableCopy), buttons: [{ text: t('vault_ok'), key: 'ok' }] })
        return
      }
      if (m.keys.length <= VAULT_MIN_KEYS) {
        await showAlert({ title, message: vaultErrorCopy('last-keys'), buttons: [{ text: t('vault_ok'), key: 'ok' }] })
        return
      }
      const ok = [{ text: t('vault_ok'), key: 'ok' }]
      if (!pm) {
        await showAlert({ title, message: vaultErrorCopy(undefined), buttons: ok })
        return
      }
      const fee = estimateRelockFee(Math.max(coverage?.outputs ?? 1, 1), R1C_LOCK_LEN(m.keys.length - 1))
      const buttons: AlertButton[] = [
        { text: t('vault_remove_only'), key: 'remove', style: 'destructive' },
        { text: t('vault_cancel'), key: 'cancel', style: 'cancel' }
      ]
      const choice = await showAlert({
        title,
        message: t('vault_remove_body', { nickname: rec.nickname, fee: fee.toLocaleString('en-US') }),
        buttons
      })
      if (choice !== 'remove') return
      try {
        const started = await beginVaultKeyRemoval(pm as unknown as VaultWallet, adminOriginator, rec.serial)
        await reload()
        refreshCoverage()
        if (started.complete) {
          haptics.warning()
          showToast(t('vault_key_removed_toast'), { type: 'info' })
          return
        }
        // The tombstone already dropped this key from the list; the sheet asks
        // for the re-lock that makes the keys still on it open every deposit.
        openRelock({
          reason: t('vault_relock_reason_remaining', {
            names: m.keys
              .filter(k => k.serial !== rec.serial)
              .map(vaultKeyLabel)
              .join(', ')
          }),
          revoke: rec
        })
      } catch (e) {
        haptics.error()
        const code = e instanceof VaultError ? e.code : undefined
        if (code === 'action-pending') setActionPendingNotice(true)
        await showAlert({
          title,
          message: vaultErrorCopy(code),
          buttons: [{ text: t('vault_ok'), key: 'ok' }]
        })
        return
      }
    },
    [coverage, pm, adminOriginator, reload, refreshCoverage, openRelock, enabled, unavailableCopy]
  )

  const keyActions = useCallback(
    async (rec: VaultKeyRecord) => {
      // Remove only when it leaves at least VAULT_MIN_KEYS, and one removal at
      // a time. To replace a key in a two-key vault, add the new one first.
      const current = metaRef.current
      const canRemove = !!current && !current.pendingRemoval && current.keys.length > VAULT_MIN_KEYS
      const buttons: AlertButton[] = [{ text: t('vault_key_action_rename'), key: 'rename' }]
      if (canRemove) buttons.push({ text: t('vault_key_action_remove'), key: 'remove', style: 'destructive' })
      buttons.push({ text: t('vault_cancel'), key: 'cancel', style: 'cancel' })
      const choice = await showAlert({ title: vaultKeyLabel(rec), buttons })
      if (choice === 'rename') {
        setRenameText(rec.nickname)
        setRenaming(rec)
      } else if (choice === 'remove') {
        await removeKey(rec)
      }
    },
    [removeKey]
  )

  // ── disable ─────────────────────────────────────────────────────────
  const [forgetting, setForgetting] = useState(false)
  const confirmForgetUnreachable = useCallback(async () => {
    const count = coverage?.unreachableOutputs ?? 0
    if (!pm || forgetting || count === 0) return
    const choice = await showAlert({
      title: t('vault_forget_unreachable_title'),
      message: t('vault_forget_unreachable_message', { count }),
      buttons: [
        { text: t('vault_forget_unreachable_confirm'), key: 'confirm', style: 'destructive' },
        { text: t('vault_cancel'), key: 'cancel', style: 'cancel' }
      ]
    })
    if (choice !== 'confirm') return
    setForgetting(true)
    try {
      const { forgotten } = await forgetUnreachableVaultOutputs(pm as unknown as VaultWallet, adminOriginator)
      haptics.success()
      showToast(t('vault_forget_unreachable_done', { count: forgotten }), { type: 'success' })
    } catch (e) {
      console.error('[vault] could not forget unreachable deposits:', e instanceof Error ? e.message : e)
      haptics.error()
      const code = e instanceof VaultError ? e.code : undefined
      if (code === 'action-pending') setActionPendingNotice(true)
      await showAlert({
        title: t('vault_forget_unreachable_title'),
        message: vaultErrorCopy(code),
        buttons: [{ text: t('vault_ok'), key: 'ok' }]
      })
    } finally {
      setForgetting(false)
      refresh()
      refreshCoverage()
    }
  }, [coverage, pm, forgetting, adminOriginator, refresh, refreshCoverage])

  const confirmDisable = useCallback(async () => {
    // Refuse while funds remain: disabling forgets the key list, and with it
    // the only in-app way to sign for those outputs.
    if (!pm || balance === null || loading || balance > 0) {
      await showAlert({
        title: t('vault_disable_blocked_title'),
        message: t('vault_disable_blocked_message'),
        buttons: [{ text: t('vault_ok'), key: 'ok' }]
      })
      return
    }
    const choice = await showAlert({
      title: t('vault_disable_title'),
      message: t('vault_disable_message'),
      buttons: [
        { text: t('vault_disable_confirm'), key: 'confirm', style: 'destructive' },
        { text: t('vault_cancel'), key: 'cancel', style: 'cancel' }
      ]
    })
    if (choice !== 'confirm') return
    let disabled = false
    try {
      disabled = await disableVaultWhenSafe(pm as unknown as VaultWallet, adminOriginator, disableVault)
    } catch (e) {
      // A failed check is not a funded vault. Saying "withdraw funds first"
      // over a read error sends the user to look for money that is not there.
      console.error('[vault] safe disable check failed:', e instanceof Error ? e.message : e)
      haptics.error()
      await showAlert({
        title: t('vault_disable_title'),
        message: vaultErrorCopy(e instanceof VaultError ? e.code : undefined),
        buttons: [{ text: t('vault_ok'), key: 'ok' }]
      })
      return
    }
    if (!disabled) {
      haptics.error()
      await showAlert({
        title: t('vault_disable_blocked_title'),
        message: t('vault_disable_blocked_message'),
        buttons: [{ text: t('vault_ok'), key: 'ok' }]
      })
      return
    }
    haptics.warning()
    showToast(t('vault_disabled_toast'), { type: 'info' })
    await reload()
  }, [pm, balance, loading, adminOriginator, reload])

  // ── wallet-scoped setup / deposit ───────────────────────────────────
  /**
   * Apple HIG: never ask for Face ID/Touch ID before the user has done
   * something that explains why. Vault metadata is scoped to the wallet
   * identity and chain, so both enrollment and deposits create/unlock the
   * wallet first. Same flow as WalletHomeScreen's
   * destinationPress → BiometricAdvisoryModal → ensureWalletExists.
   */
  const creatingWalletRef = useRef(false)
  // XR-003: set only on the branch below that generates a BRAND NEW mnemonic.
  // A freshly generated wallet is certainly unattested (markPending was just
  // written for it); onAdvisoryContinue reads this to skip a redundant
  // attestation lookup and go straight to the mandatory seed-preservation
  // screen, rather than risk a stale `managers.permissionsManager` closure
  // read immediately after this same call just built it.
  const justCreatedIdentityRef = useRef<string | null>(null)
  const ensureWalletExists = useCallback(async (): Promise<boolean> => {
    if (managers.permissionsManager) return true
    if (!secretsReady || walletBuilding || creatingWalletRef.current) return false
    creatingWalletRef.current = true
    try {
      // A missing manager during migration, unlock, or a failed build does
      // not mean the device has no wallet. Never replace that stored identity.
      if (await hasStoredIdentity()) return false
      const wallet = generateMnemonicWallet()
      const stored = await createMnemonic(wallet.mnemonic)
      if (!stored) {
        // Biometric access was needed and unavailable/declined — same dead
        // end onboarding's own generate flow hits. Send the user there to
        // retry explicitly rather than silently failing the tap.
        if (!(await hasStoredIdentity())) router.replace('/auth/mnemonic')
        return false
      }
      justCreatedIdentityRef.current = wallet.identityKey
      try {
        await backupAttestation.markPending(wallet.identityKey)
      } catch (error) {
        console.warn('[vault] Could not record pending backup reminder:', error)
      }
      await buildWalletFromMnemonic(wallet.mnemonic)
      return true
    } catch (error) {
      console.warn('[vault] Wallet creation did not complete:', error)
      return false
    } finally {
      creatingWalletRef.current = false
    }
  }, [
    managers.permissionsManager,
    secretsReady,
    walletBuilding,
    hasStoredIdentity,
    createMnemonic,
    buildWalletFromMnemonic,
    router
  ])

  /**
   * XR-003: neither the enroll wizard nor a deposit may be reached before the
   * mnemonic that alone can recover this vault (I1/I2 — YubiKeys carry no
   * seed) has been durably preserved off-device at least once. Distinct from
   * the ordinary wallet's dismissible backupAttestation reminder (which stays
   * non-blocking): here the same record BLOCKS instead of reminding, because
   * real money is about to depend on it. `knownUnattested` skips the lookup
   * for the one caller (onAdvisoryContinue, immediately after generating a
   * brand new mnemonic) where `managers.permissionsManager` may still be a
   * stale pre-build closure read.
   */
  const requireBackupAttested = useCallback(
    async (knownUnattested = false): Promise<boolean> => {
      const attested = knownUnattested
        ? null
        : await readBackupAttestation(managers.permissionsManager, adminOriginator)
      if (attested) return true
      router.push('/auth/mnemonic?flow=backup')
      return false
    },
    [managers.permissionsManager, adminOriginator, router]
  )

  const onDeposit = useCallback(async () => {
    if (managers.permissionsManager) {
      if (!(await requireBackupAttested())) return
      router.push('/vault-transfer?direction=deposit')
      return
    }
    if (!secretsReady || walletBuilding) return
    try {
      if (await hasStoredIdentity()) return
    } catch {
      return
    }
    setAdvisoryDegraded((await resolveProvisioningPolicy()).disclose)
    setWalletCreationIntent('deposit')
    setShowBiometricAdvisory(true)
  }, [managers.permissionsManager, requireBackupAttested, secretsReady, walletBuilding, hasStoredIdentity, router])

  const onBeginEnrollment = useCallback(async () => {
    if (managers.permissionsManager) {
      if (!(await requireBackupAttested())) return
      setWizard('enroll')
      return
    }
    if (!secretsReady || walletBuilding) return
    try {
      if (await hasStoredIdentity()) return
    } catch {
      return
    }
    setAdvisoryDegraded((await resolveProvisioningPolicy()).disclose)
    setWalletCreationIntent('enroll')
    setShowBiometricAdvisory(true)
  }, [managers.permissionsManager, requireBackupAttested, secretsReady, walletBuilding, hasStoredIdentity])

  const onAdvisoryContinue = useCallback(() => {
    // Kept up (with a spinner in place of the label) until wallet creation
    // actually settles: the mnemonic math is real, blocking JS-thread work.
    setCreatingWallet(true)
    void (async () => {
      try {
        // Yield once so the spinner paints before the blocking key math starts.
        await new Promise(resolve => setTimeout(resolve, 0))
        const created = await ensureWalletExists()
        setShowBiometricAdvisory(false)
        if (created) {
          const justCreated = justCreatedIdentityRef.current !== null
          justCreatedIdentityRef.current = null
          if (!(await requireBackupAttested(justCreated))) return
          if (walletCreationIntent === 'enroll') setWizard('enroll')
          else router.push('/vault-transfer?direction=deposit')
        }
      } finally {
        setCreatingWallet(false)
      }
    })()
  }, [ensureWalletExists, requireBackupAttested, router, walletCreationIntent])

  // ── header ──────────────────────────────────────────────────────────
  // While the wizard is up this chevron is the wizard's own back: a page back
  // inside a key, and otherwise its leave-confirm (it owns the pending keys).
  // Its pages carry no Back button -- the keyboard covers that corner -- so
  // until it has said what back means, there is nothing here to press.
  const headerBack = wizard ? wizardBack : () => router.back()
  const Header = (
    <View style={[styles.header, { borderBottomColor: colors.separator }]}>
      {headerBack ? (
        <TouchableOpacity onPress={headerBack} style={styles.iconBtn}>
          <View style={[styles.headerBackWell, { backgroundColor: colors.surfaceSunken }]}>
            <ArrowLeft size={16} color={colors.textPrimary} />
          </View>
        </TouchableOpacity>
      ) : (
        <View style={styles.iconBtn} />
      )}
      <Text style={[styles.headerTitle, { color: colors.textPrimary }]}>{t('vault_title')}</Text>
      <View style={styles.iconBtn} />
    </View>
  )

  // Only the default profile has a vault. Reachable here only through a deep
  // link or a back stack that outlived a profile switch: no door, not even
  // withdraw or chain restore, opens on another profile's identity.
  if (activeProfile !== 0) {
    return (
      <View style={[styles.container, { backgroundColor: colors.backgroundSecondary, paddingTop: insets.top }]}>
        {Header}
        <View style={styles.centered}>
          <Lock size={44} color={colors.textSecondary} />
          <BalancedText style={[styles.p, { color: colors.textPrimary }]}>
            {t('vault_profile_only_default', {
              profile: profileLabel(profiles.find(p => p.index === 0) ?? { index: 0 }, t)
            })}
          </BalancedText>
        </View>
      </View>
    )
  }

  if (recoveryError) {
    return (
      <View style={[styles.container, { backgroundColor: colors.backgroundSecondary, paddingTop: insets.top }]}>
        {Header}
        <View style={styles.centered}>
          <CircleAlert size={44} color={colors.error} />
          <BalancedText style={[styles.p, { color: colors.textPrimary }]}>{recoveryError}</BalancedText>
          <PressableScale
            haptic="tap"
            onPress={retryRecovery}
            style={[styles.primary, { backgroundColor: colors.accent }]}
          >
            <Text style={[styles.primaryLabel, { color: colors.textOnAccent }]}>{t('vault_retry')}</Text>
          </PressableScale>
        </View>
      </View>
    )
  }

  if (meta === undefined) {
    return (
      <View style={[styles.container, { backgroundColor: colors.backgroundSecondary, paddingTop: insets.top }]}>
        {Header}
        <View style={styles.centered}>
          <ActivityIndicator color={colors.accent} />
        </View>
      </View>
    )
  }

  // ── enrollment / add-key wizard ─────────────────────────────────────
  if (wizard) {
    return (
      <View style={[styles.container, { backgroundColor: colors.backgroundSecondary, paddingTop: insets.top }]}>
        {Header}
        <EnrollWizard
          mode={wizard}
          onDone={wizard === 'enroll' ? onEnrolled : onKeyAdded}
          onCancel={() => void closeWizard()}
          onBackChange={takeWizardBack}
          keyArt={KeyArt}
        />
      </View>
    )
  }

  // ── not enrolled ─────────────────────────────────────────────────────
  if (meta === null) {
    const canEnroll = enabled && supported
    return (
      <View style={[styles.container, { backgroundColor: colors.backgroundSecondary, paddingTop: insets.top }]}>
        {Header}
        {/* Art is clipped to the area below the header rather than laid over
            the whole screen, so it never crosses the title bar. The host's own
            key drawing when it supplies one — the same key the enrolment
            wizard's touch step shows, so the vault is one object throughout —
            and the package's line-art backdrop otherwise. */}
        <View style={styles.heroArea}>
          <View style={[styles.heroArt, !!KeyArt && styles.heroArtObject]}>
            {KeyArt ? <KeyArt size={288} /> : <VaultBackdrop color={colors.textPrimary} />}
          </View>
          <ScrollView contentContainerStyle={styles.heroScroll}>
            {/* 1:4 spacers sit the copy block high, just under the header,
                clear of the drawing — a ratio rather than a magic padding. */}
            <View style={styles.heroSpacerTop} />
            <View style={styles.heroCopy}>
              <Text style={[styles.h1, { color: colors.textPrimary }]}>{t('vault_hero_title')}</Text>
              <BalancedText style={[styles.p, { color: colors.textSecondary }]}>{t('vault_hero_body')}</BalancedText>
              <PressableScale
                haptic="confirm"
                onPress={canEnroll ? () => void onBeginEnrollment() : undefined}
                accessibilityState={{ disabled: !canEnroll }}
                style={[
                  styles.primary,
                  canEnroll
                    ? { backgroundColor: colors.accent }
                    : {
                        backgroundColor: 'transparent',
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: colors.separator
                      }
                ]}
              >
                <Text style={[styles.primaryLabel, { color: canEnroll ? colors.textOnAccent : colors.textTertiary }]}>
                  {t('vault_enroll_begin')}
                </Text>
              </PressableScale>
              {/* Availability gate first (spec §5.5): a build with the flag off,
                  or a wallet on testnet, says so before it says anything about
                  hardware. */}
              {!enabled && (
                <View style={styles.heroNotice}>
                  <BalancedText style={[styles.heroNoticeBody, { color: colors.textSecondary }]}>
                    {t(unavailableCopy)}
                  </BalancedText>
                </View>
              )}
              {enabled && !supported && (
                <View style={styles.heroNotice}>
                  <BalancedText style={[styles.heroNoticeTitle, { color: colors.error }]}>
                    {t('vault_unsupported_title')}
                  </BalancedText>
                  <BalancedText style={[styles.heroNoticeBody, { color: colors.textSecondary }]}>
                    {t('vault_unsupported_body')}
                  </BalancedText>
                </View>
              )}
              {/* No local vault meta at all: a wiped device / reinstall with
                  the same wallet identity may still have vault deposits
                  on-chain. Needs the wallet identity (pm) but never a
                  YubiKey — that is only needed afterward, to spend. */}
              {enabled && !!pm && (
                <View style={styles.heroNotice}>
                  {supported && (
                    <PressableScale
                      haptic="tap"
                      onPress={restoringFromChain ? undefined : () => setKeyRestoreOpen(true)}
                      accessibilityState={{ disabled: restoringFromChain }}
                      style={styles.secondary}
                    >
                      <Text style={[styles.secondaryLabel, { color: colors.accent }]}>
                        {t('vault_restore_with_key')}
                      </Text>
                    </PressableScale>
                  )}
                  <PressableScale
                    haptic="tap"
                    onPress={restoringFromChain ? undefined : () => void onRestoreFromChain()}
                    accessibilityState={{ disabled: restoringFromChain }}
                    style={styles.secondary}
                  >
                    {restoringFromChain ? (
                      <ActivityIndicator color={colors.accent} />
                    ) : (
                      <Text style={[styles.secondaryLabel, { color: colors.accent }]}>
                        {t('vault_restore_from_chain')}
                      </Text>
                    )}
                  </PressableScale>
                  {restoreNotice && (
                    <BalancedText style={[styles.heroNoticeBody, { color: colors.textSecondary }]}>
                      {restoreNotice}
                    </BalancedText>
                  )}
                </View>
              )}
            </View>
            <View style={styles.heroSpacerBottom} />
          </ScrollView>
        </View>
        <Sheet
          visible={keyRestoreOpen}
          onClose={keyRestoreBusy ? noop : closeKeyRestore}
          title={t('vault_restore_with_key')}
          fitContent
        >
          <View style={styles.sheetBody}>
            <BalancedText style={[styles.p, { color: colors.textSecondary }]}>
              {t('vault_restore_with_key_body')}
            </BalancedText>
            <Text style={[styles.sheetLabel, { color: colors.textPrimary }]}>{t('vault_enter_pin')}</Text>
            <TextInput
              accessibilityLabel={t('vault_enter_pin')}
              style={[styles.input, { color: colors.textPrimary, backgroundColor: colors.backgroundSecondary }]}
              value={keyRestorePin}
              onChangeText={text => {
                setKeyRestoreError(null)
                setKeyRestorePin(text)
              }}
              placeholder="••••••"
              placeholderTextColor={colors.textTertiary}
              keyboardType="number-pad"
              secureTextEntry={keyRestorePin.length > 0}
              maxLength={8}
              editable={!keyRestoreBusy}
              autoFocus
            />
            {keyRestoreBusy && (
              <View style={styles.adoptionProgress}>
                <ActivityIndicator color={colors.accent} />
                <BalancedText style={[styles.p, { color: colors.textSecondary }]}>
                  {keyRestorePhase === 'scanning'
                    ? t('vault_restore_scanning')
                    : keyRestorePhase === 'challenging'
                      ? t('vault_touch_when_blinks')
                      : t('vault_reading_key')}
                </BalancedText>
              </View>
            )}
            {keyRestoreError && (
              <BalancedText style={[styles.err, { color: colors.error }]}>{keyRestoreError}</BalancedText>
            )}
            <PressableScale
              haptic="confirm"
              onPress={!keyRestoreBusy && /^[0-9]{6,8}$/.test(keyRestorePin) ? () => void runKeyRestore() : undefined}
              accessibilityState={{ disabled: keyRestoreBusy || !/^[0-9]{6,8}$/.test(keyRestorePin) }}
              style={[
                styles.primary,
                {
                  backgroundColor: colors.accent,
                  opacity: !keyRestoreBusy && /^[0-9]{6,8}$/.test(keyRestorePin) ? 1 : 0.5
                }
              ]}
            >
              {keyRestoreBusy ? (
                <ActivityIndicator color={colors.textOnAccent} />
              ) : (
                <Text style={[styles.primaryLabel, { color: colors.textOnAccent }]}>{t('vault_continue')}</Text>
              )}
            </PressableScale>
            <PressableScale onPress={keyRestoreBusy ? undefined : closeKeyRestore} style={styles.secondary}>
              <Text style={[styles.secondaryLabel, { color: colors.textSecondary }]}>{t('vault_cancel')}</Text>
            </PressableScale>
          </View>
        </Sheet>
        <BiometricAdvisoryModal
          visible={showBiometricAdvisory}
          loading={creatingWallet}
          degraded={advisoryDegraded}
          onCancel={() => setShowBiometricAdvisory(false)}
          onContinue={onAdvisoryContinue}
        />
      </View>
    )
  }

  // ── enrolled ─────────────────────────────────────────────────────────
  const canAdd = enabled && !meta.pendingRemoval && meta.keys.length < VAULT_MAX_ACTIVE_KEYS
  // Six keys: one more than a lock holds, so nothing that creates a Vault
  // output runs until one is removed. A full withdrawal creates none.
  const overLockLimit = meta.keys.length > VAULT_MAX_KEYS
  const adoptedSerials = new Set(meta.recovery?.adoptedSerials ?? [])
  const recoveryRequired = meta.recovery?.required === true
  const adoptedKeyCount = meta.keys.filter(key => adoptedSerials.has(key.serial)).length
  const hasAdoptedKey = !recoveryRequired || adoptedKeyCount > 0
  const hasRecoveryRedundancy = !recoveryRequired || adoptedKeyCount >= VAULT_MIN_KEYS
  const transfersBlocked = !!meta.pendingRemoval
  // Re-lock signed and broadcast: nothing is left to re-lock, only the
  // network's acceptance to wait for (the effect above re-checks).
  const removalAwaitingNetwork = meta.pendingRemoval?.state === 'broadcast'
  const canDeposit = enabled && !transfersBlocked && hasRecoveryRedundancy && !overLockLimit
  const canWithdraw = !transfersBlocked && hasAdoptedKey
  const missingNames = coverage
    ? meta.keys
        .filter(k => coverage.missingKeys.includes(k.pubkey))
        .map(k => k.nickname)
        .join(', ')
    : ''
  const relockCandidates = relock?.exclude ? meta.keys.filter(k => k.serial !== relock.exclude) : meta.keys
  const openGenericRelock =
    enabled && !overLockLimit
      ? () => openRelock({ reason: t('vault_relock_reason_generic'), revoke: meta.pendingRemoval?.key })
      : undefined
  // The header counts the removed key while its removal is pending, but never
  // reads "6 of 5": over the limit it drops the "of 5".
  const listedKeys = meta.keys.length + (meta.pendingRemoval ? 1 : 0)
  const keySectionHeader = overLockLimit
    ? t('vault_key_section_over_limit', { count: meta.keys.length })
    : t('vault_key_section', { count: listedKeys > VAULT_MAX_KEYS ? meta.keys.length : listedKeys })

  return (
    <View style={[styles.container, { backgroundColor: colors.backgroundSecondary, paddingTop: insets.top }]}>
      {Header}
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.balanceBlock}>
          <Text style={[styles.balanceLabel, { color: colors.textSecondary }]}>{t('vault_balance_label')}</Text>
          <TouchableOpacity onPress={refresh} activeOpacity={0.7}>
            {/* Unknown is not zero. `balance ?? 0` rendered both the same, so a
                vault whose balance had not been read yet — or whose read
                failed — looked emptied. Spin until there is a real figure;
                `loading` no longer gates it, because a failed read leaves the
                balance unknown with nothing in flight. */}
            {balance === null ? (
              <ActivityIndicator color={colors.accent} />
            ) : (
              <Text style={[styles.balance, { color: colors.textPrimary }]}>
                <AmountDisplay>{balance}</AmountDisplay>
              </Text>
            )}
          </TouchableOpacity>
        </View>

        <View style={styles.actions}>
          <PressableScale
            haptic="confirm"
            onPress={canDeposit ? () => void onDeposit() : undefined}
            accessibilityState={{ disabled: !canDeposit }}
            style={[styles.actionBtn, { backgroundColor: canDeposit ? colors.accent : colors.backgroundElevated }]}
          >
            <ArrowDownToLine size={16} color={canDeposit ? colors.textOnAccent : colors.textTertiary} />
            <Text style={[styles.actionLabel, { color: canDeposit ? colors.textOnAccent : colors.textTertiary }]}>
              {t('vault_deposit_cta')}
            </Text>
          </PressableScale>
          {/* Existing funds remain withdrawable with private backup off. A
              full withdrawal creates no new Vault output; partial withdrawal
              may ask the user to enable backup before preserving a remainder. */}
          <PressableScale
            haptic="confirm"
            onPress={canWithdraw ? () => router.push('/vault-transfer?direction=withdraw') : undefined}
            accessibilityState={{ disabled: !canWithdraw }}
            style={[
              styles.actionBtn,
              {
                backgroundColor: colors.backgroundElevated,
                borderColor: colors.separator,
                borderWidth: StyleSheet.hairlineWidth
              }
            ]}
          >
            <ArrowUpFromLine size={16} color={canWithdraw ? colors.accent : colors.textTertiary} />
            <Text style={[styles.actionLabel, { color: canWithdraw ? colors.accent : colors.textTertiary }]}>
              {t('vault_withdraw_cta')}
            </Text>
          </PressableScale>
        </View>
        {!enabled && (
          <BalancedText style={[styles.notice, { color: colors.textSecondary }]}>{t(unavailableCopy)}</BalancedText>
        )}
        {transfersBlocked && (
          <BalancedText style={[styles.notice, { color: colors.warning }]}>
            {t(removalAwaitingNetwork ? 'vault_removal_awaiting_network' : 'vault_err_relock_required')}
          </BalancedText>
        )}
        {overLockLimit && !transfersBlocked && (
          <BalancedText style={[styles.notice, { color: colors.warning }]}>
            {t('vault_err_too_many_active_keys')}
          </BalancedText>
        )}
        {recoveryRequired && !hasRecoveryRedundancy && (
          <BalancedText style={[styles.notice, { color: colors.warning }]}>
            {t('vault_err_key_not_adopted')}
          </BalancedText>
        )}
        {actionPendingNotice && (
          <View style={[styles.notice, styles.actionPendingBlock]}>
            <BalancedText style={[styles.heroNoticeBody, { color: colors.warning }]}>
              {vaultErrorCopy('action-pending')}
            </BalancedText>
            <PressableScale
              haptic="confirm"
              onPress={resolvingDeposit ? undefined : () => void onResolveHeldDeposit()}
              accessibilityState={{ disabled: resolvingDeposit }}
            >
              {resolvingDeposit ? (
                <ActivityIndicator color={colors.accent} />
              ) : (
                <Text style={[typography.footnote, { color: colors.accent, fontWeight: '600', textAlign: 'center' }]}>
                  {t('vault_resolve_held_deposit_action')}
                </Text>
              )}
            </PressableScale>
          </View>
        )}

        <GroupedSection header={keySectionHeader} footer={t('vault_footnote')}>
          {/* Deposits no key on the list can open (an earlier setup's) are
              counted once, here: a re-lock cannot reach them, so they are kept
              out of the two re-lock badges below. */}
          {coverage && coverage.unreachableOutputs > 0 && (
            <ListRow
              label={t('vault_badge_unreachable', { count: coverage.unreachableOutputs })}
              icon="close-circle-outline"
              iconColor={colors.error}
              showChevron={false}
              onPress={forgetting ? undefined : () => void confirmForgetUnreachable()}
              trailing={forgetting ? <ActivityIndicator size="small" /> : undefined}
            />
          )}
          {coverage && coverage.missingKeys.length > 0 && coverage.stale > coverage.unreachableOutputs && (
            <ListRow
              label={t('vault_badge_missing', {
                count: coverage.stale - coverage.unreachableOutputs,
                nickname: missingNames
              })}
              icon="alert-circle-outline"
              iconColor={colors.warning}
              showChevron={false}
              onPress={openGenericRelock}
            />
          )}
          {coverage && coverage.removedKeyOutputs > coverage.unreachableOutputs && (
            <ListRow
              label={t('vault_badge_removed', { count: coverage.removedKeyOutputs - coverage.unreachableOutputs })}
              icon="alert-circle-outline"
              iconColor={colors.warning}
              showChevron={false}
              onPress={openGenericRelock}
            />
          )}
          {meta.keys.map((rec, i) => {
            const adopted = !recoveryRequired || adoptedSerials.has(rec.serial)
            return (
              <ListRow
                key={rec.serial}
                label={`${rec.nickname} · ${formatVaultSerial(rec.serial)}`}
                subtitle={adopted ? new Date(rec.enrolledAt).toLocaleDateString() : t('vault_err_key_not_adopted')}
                icon={adopted ? 'key-outline' : 'shield-checkmark-outline'}
                iconColor={adopted ? undefined : colors.warning}
                showChevron={false}
                onPress={adopted ? () => void keyActions(rec) : () => openAdoption(rec)}
                isLast={i === meta.keys.length - 1 && !canAdd}
              />
            )
          })}
          {meta.pendingRemoval && (
            <ListRow
              key={`pending-${meta.pendingRemoval.key.serial}`}
              label={`${meta.pendingRemoval.key.nickname} · ${formatVaultSerial(meta.pendingRemoval.key.serial)}`}
              subtitle={t(removalAwaitingNetwork ? 'vault_key_removal_awaiting_network' : 'vault_key_pending_removal')}
              icon="time-outline"
              iconColor={colors.warning}
              showChevron={false}
              onPress={removalAwaitingNetwork ? undefined : openGenericRelock}
              isLast={!canAdd}
            />
          )}
          {canAdd && (
            <ListRow
              label={t('vault_add_key_row')}
              icon="add-circle-outline"
              iconColor={colors.info}
              onPress={openAddKey}
              isLast
            />
          )}
        </GroupedSection>

        <GroupedSection header={t('vault_manage_section')} footer={t('vault_export_explainer')}>
          {/* No standalone "re-lock now" row here (spec revision): re-locking
              is a consequence, not a user action in its own right. It runs
              automatically after adding a key to a funded vault (onKeyAdded
              below) and is offered contextually from the coverage badges
              above (a missing or removed key really does need one) — a
              generic button with no problem to point at just confused
              people into tapping it unprompted. */}
          {/* Same action, label and styling as the Settings row (spec §3.4). */}
          <ListRow
            label={t('export_wallet_data')}
            icon="share-outline"
            showChevron={false}
            onPress={exporting ? undefined : () => void exportData()}
            trailing={exporting ? <ActivityIndicator size="small" /> : undefined}
            isLast
          />
        </GroupedSection>

        <GroupedSection>
          <ListRow
            label={t('vault_disable_row')}
            icon="lock-open"
            iconColor={colors.error}
            destructive
            onPress={() => void confirmDisable()}
            isLast
          />
        </GroupedSection>
      </ScrollView>

      {/* Rename — nickname only. */}
      <Sheet
        visible={renaming !== null}
        onClose={() => setRenaming(null)}
        title={renaming ? t('vault_rename_title', { nickname: renaming.nickname }) : ''}
        fitContent
      >
        <View style={styles.sheetBody}>
          <TextInput
            accessibilityLabel={renaming ? t('vault_rename_title', { nickname: renaming.nickname }) : ''}
            style={[styles.input, { color: colors.textPrimary, backgroundColor: colors.backgroundSecondary }]}
            value={renameText}
            onChangeText={setRenameText}
            placeholder={renaming?.nickname}
            placeholderTextColor={colors.textTertiary}
            maxLength={32}
            autoCapitalize="words"
            returnKeyType="done"
            onSubmitEditing={() => void saveRename()}
            autoFocus
          />
          <PressableScale
            haptic="confirm"
            onPress={() => void saveRename()}
            style={[styles.primary, { backgroundColor: colors.accent }]}
          >
            <Text style={[styles.primaryLabel, { color: colors.textOnAccent }]}>{t('vault_rename_save')}</Text>
          </PressableScale>
          <PressableScale onPress={() => setRenaming(null)} style={styles.secondary}>
            <Text style={[styles.secondaryLabel, { color: colors.textSecondary }]}>{t('vault_cancel')}</Text>
          </PressableScale>
        </View>
      </Sheet>

      {/* Fresh-device recovery: prove this exact recovered key with a random
          challenge before the transfer chooser is allowed to offer it. */}
      <Sheet
        visible={adopting !== null}
        onClose={adoptionBusy ? noop : closeAdoption}
        title={adopting ? vaultKeyLabel(adopting.record) : ''}
        fitContent
      >
        <View style={styles.sheetBody}>
          <BalancedText style={[styles.p, { color: colors.textSecondary }]}>
            {t('vault_err_key_not_adopted')}
          </BalancedText>
          <Text style={[styles.sheetLabel, { color: colors.textPrimary }]}>{t('vault_enter_pin')}</Text>
          <TextInput
            accessibilityLabel={t('vault_enter_pin')}
            style={[styles.input, { color: colors.textPrimary, backgroundColor: colors.backgroundSecondary }]}
            value={adoptionPin}
            onChangeText={text => {
              setAdoptionError(null)
              setAdoptionPin(text)
            }}
            placeholder="••••••"
            placeholderTextColor={colors.textTertiary}
            keyboardType="number-pad"
            secureTextEntry={adoptionPin.length > 0}
            maxLength={8}
            editable={!adoptionBusy}
            autoFocus
          />
          {adoptionBusy && (
            <View style={styles.adoptionProgress}>
              <ActivityIndicator color={colors.accent} />
              <BalancedText style={[styles.p, { color: colors.textSecondary }]}>
                {adoptionPhase === 'challenging' ? t('vault_touch_when_blinks') : t('vault_reading_key')}
              </BalancedText>
            </View>
          )}
          {adoptionError && <BalancedText style={[styles.err, { color: colors.error }]}>{adoptionError}</BalancedText>}
          <PressableScale
            haptic="confirm"
            onPress={!adoptionBusy && /^[0-9]{6,8}$/.test(adoptionPin) ? () => void runAdoption() : undefined}
            accessibilityState={{ disabled: adoptionBusy || !/^[0-9]{6,8}$/.test(adoptionPin) }}
            style={[
              styles.primary,
              { backgroundColor: colors.accent, opacity: !adoptionBusy && /^[0-9]{6,8}$/.test(adoptionPin) ? 1 : 0.5 }
            ]}
          >
            {adoptionBusy ? (
              <ActivityIndicator color={colors.textOnAccent} />
            ) : (
              <Text style={[styles.primaryLabel, { color: colors.textOnAccent }]}>{t('vault_continue')}</Text>
            )}
          </PressableScale>
          <PressableScale onPress={adoptionBusy ? undefined : closeAdoption} style={styles.secondary}>
            <Text style={[styles.secondaryLabel, { color: colors.textSecondary }]}>{t('vault_cancel')}</Text>
          </PressableScale>
        </View>
      </Sheet>

      {/* Re-lock — choose the key, then one ceremony tap per pass. */}
      <Sheet
        visible={relock !== null}
        onClose={relocking ? noop : closeRelock}
        title={t('vault_relock_row')}
        fitContent
      >
        <View style={styles.sheetBody}>
          {relock?.reason ? (
            <BalancedText style={[styles.p, { color: colors.textSecondary }]}>{relock.reason}</BalancedText>
          ) : null}
          <Text style={[styles.sheetLabel, { color: colors.textPrimary }]}>{t('vault_relock_choose')}</Text>
          <KeyChooser keys={relockCandidates} selected={relockSerial} onSelect={setRelockSerial} />
          {relockError && <BalancedText style={[styles.err, { color: colors.error }]}>{relockError}</BalancedText>}
          <PressableScale
            haptic="confirm"
            onPress={relockSerial && !relocking ? () => void runRelock() : undefined}
            accessibilityState={{ disabled: !relockSerial || relocking }}
            style={[styles.primary, { backgroundColor: colors.accent, opacity: relockSerial && !relocking ? 1 : 0.5 }]}
          >
            {relocking ? (
              <ActivityIndicator color={colors.textOnAccent} />
            ) : (
              <Text style={[styles.primaryLabel, { color: colors.textOnAccent }]}>{t('vault_relock_now')}</Text>
            )}
          </PressableScale>
          <PressableScale onPress={relocking ? undefined : closeRelock} style={styles.secondary}>
            <Text style={[styles.secondaryLabel, { color: colors.textSecondary }]}>{t('vault_cancel')}</Text>
          </PressableScale>
        </View>
      </Sheet>

      <BiometricAdvisoryModal
        visible={showBiometricAdvisory}
        loading={creatingWallet}
        degraded={advisoryDegraded}
        onCancel={() => setShowBiometricAdvisory(false)}
        onContinue={onAdvisoryContinue}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  headerBackWell: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center'
  },
  container: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  iconBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { ...typography.headline },
  centered: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.xl, gap: spacing.lg },
  // NO horizontal padding here. GroupedSection insets itself (its card carries
  // marginHorizontal: spacing.lg, its header paddingHorizontal: spacing.xl), so
  // padding this container would double-inset every grouped card. Direct
  // children carry their own gutter instead.
  content: { paddingTop: spacing.lg, paddingBottom: spacing.xxxl },
  heroArea: { flex: 1, overflow: 'hidden' },
  heroArt: { position: 'absolute', bottom: '7%', left: 0, right: 0, height: '56%' },
  // a backdrop fills its slot; a drawn object sits in the middle of it
  heroArtObject: { alignItems: 'center', justifyContent: 'center' },
  heroScroll: { flexGrow: 1 },
  heroNotice: { alignItems: 'center', gap: spacing.xs },
  heroNoticeTitle: { ...typography.subhead, fontWeight: '600', textAlign: 'center' },
  heroNoticeBody: { ...typography.footnote, textAlign: 'center' },
  heroSpacerTop: { flex: 1 },
  heroSpacerBottom: { flex: 4 },
  heroCopy: { alignSelf: 'stretch', alignItems: 'center', paddingHorizontal: spacing.xl, gap: spacing.lg },
  h1: { ...typography.title1, textAlign: 'center' },
  p: { ...typography.subhead, textAlign: 'center' },
  notice: { ...typography.footnote, textAlign: 'center', paddingHorizontal: spacing.xl, marginBottom: spacing.xxl },
  actionPendingBlock: { gap: spacing.sm },
  primary: { width: '100%', borderRadius: radii.md, paddingVertical: spacing.lg, alignItems: 'center' },
  primaryLabel: { ...typography.headline },
  secondary: { paddingVertical: spacing.md, alignItems: 'center' },
  secondaryLabel: { ...typography.body },
  err: { ...typography.footnote, textAlign: 'center' },
  balanceBlock: { alignItems: 'center', gap: spacing.xs, paddingVertical: spacing.lg, paddingHorizontal: spacing.lg },
  // No textTransform, matching the wallet screen: "Vault holds" is a phrase
  // leading into the amount, and casing belongs to the translation.
  balanceLabel: { ...typography.footnote },
  // tabular-nums so the balance does not jitter as digits change.
  balance: { ...typography.display, fontVariant: ['tabular-nums'] },
  actions: { flexDirection: 'row', gap: spacing.md, paddingHorizontal: spacing.lg, marginBottom: spacing.xxl },
  actionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    borderRadius: radii.md,
    paddingVertical: spacing.lg
  },
  actionLabel: { ...typography.headline },
  sheetBody: { paddingHorizontal: spacing.xl, paddingBottom: spacing.xxl, gap: spacing.lg },
  sheetLabel: { ...typography.headline },
  adoptionProgress: { alignItems: 'center', gap: spacing.sm },
  input: {
    width: '100%',
    borderRadius: radii.md,
    paddingVertical: spacing.md,
    paddingHorizontal: spacing.lg,
    ...typography.body
  }
})
