const F = 'context/WalletContext'

import React, { useState, useEffect, createContext, useMemo, useCallback, useContext, useRef } from 'react'
import {
  Wallet,
  WalletPermissionsManager,
  PrivilegedKeyManager,
  WalletStorageManager,
  WalletSigner,
  PermissionRequest,
  SimpleWalletManager,
  Monitor,
  WalletSettings,
  WalletSettingsManager
} from '@bsv/wallet-toolbox-mobile'
import { KeyDeriver, PrivateKey, MerklePath, Transaction, Utils } from '@bsv/sdk'
import { DEFAULT_SETTINGS } from './defaultWalletSettings'
import { conformWalletResults } from '../services/conformWalletResults'
import { SigningPolicyPermissionsManager } from '../services/signingPermissionPolicy'
import {
  guardTokenPromptHandlers,
  handleSpendingPrompt,
  withdrawPrompts as withdrawPromptsFrom
} from '../services/permissionPrompts'
import { VAULT_RETENTION_MS, ceremony as vaultCeremony } from '../services/vault/ceremonyHost'
import { getVaultDriver } from '../services/vault/driver'
import { backupAttestation } from '../services/vault/backupAttestation'

/** App-level defaults: library defaults + additional certifiers */
/**
 * Stop a monitor and wait (bounded) for its run loop to drain. stopTasks()
 * only clears a flag the loop checks BETWEEN passes, so tearing storage down
 * immediately after can close the SQLite connection under a task still inside
 * runOnce — the pass rejects, and the loop's own logEvent error write rejects
 * again on the closed handle. Draining first keeps teardown quiet. Bounded:
 * a hung task must not wedge logout/rebuild forever.
 */
async function stopMonitorAndDrain(monitor: Monitor, supervisor?: MonitorSupervisor | null): Promise<void> {
  try {
    monitor.stopTasks()
    // Wake the supervisor's loop if it is sleeping between passes, so the drain
    // below waits only for a pass in flight — not the rest of the interval.
    supervisor?.wake()
    const running = (monitor as unknown as { _tasksRunningPromise?: Promise<void> })._tasksRunningPromise
    if (running) {
      await Promise.race([running, new Promise<void>(resolve => setTimeout(resolve, 7_000))])
    }
  } catch (e) {
    console.warn('[WalletContext] monitor stop/drain failed:', e)
  }
}

/**
 * expo-router's `router` singleton is required lazily (on first call from
 * logout()), rather than imported statically, because this file is
 * barrel-exported from the package root — a static top-level `import` of
 * expo-router pulls in its own untransformed JSX source (Navigator.js etc.),
 * which Jest cannot parse for any consumer of the barrel, even one that never
 * navigates. Same class of issue as hooks/useHaptics.ts's lazy expo-haptics
 * require and services/vault/driver.ts's lazy native require.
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

/**
 * @bsv/btms-permission-module (and its @bsv/btms dependency) ship ESM-only
 * `exports` maps with no `require` condition, which Jest's default CJS
 * resolver cannot follow — required lazily (on first buildWallet call), same
 * reason and same pattern as loadExpoRouter above, so importing this barrel
 * in a test that never builds a wallet never touches either package.
 */
type BtmsPermissionModule = typeof import('@bsv/btms-permission-module')
let btmsPermissionMod: BtmsPermissionModule | undefined
function loadBtmsPermissionModule(): BtmsPermissionModule {
  if (!btmsPermissionMod) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    btmsPermissionMod = require('@bsv/btms-permission-module') as BtmsPermissionModule
  }
  return btmsPermissionMod
}

/**
 * react-native-sse ships an untransformed ESM `export default`, same problem
 * as expo-router/@bsv/btms-permission-module above — required lazily so it is
 * only ever touched from inside buildWallet, never at barrel-import time.
 * QuietEventSource itself must be built lazily too (not just the import):
 * `class X extends Y` evaluates `Y` the moment the class declaration runs, so
 * a top-level class extending RNEventSource would force the eager require
 * right back in even with the import alone made lazy.
 */
type EventSourceCtor = new (url: any, options?: any) => any
let quietEventSourceClass: EventSourceCtor | undefined
function loadQuietEventSourceClass(): EventSourceCtor {
  if (!quietEventSourceClass) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const RNEventSource = require('react-native-sse').default as EventSourceCtor
    // The toolbox's ArcSSEClient constructs the EventSource with `{ debug: true }`,
    // which makes react-native-sse `console.debug()` on EVERY readystate change of a
    // long-lived SSE connection — a continuous flood over the Metro bridge that
    // starves the JS thread and janks every interaction. Force debug off.
    quietEventSourceClass = class QuietEventSource extends (RNEventSource as any) {
      constructor(url: any, options: any = {}) {
        super(url, { ...options, debug: false })
      }
    } as unknown as EventSourceCtor
  }
  return quietEventSourceClass
}

/**
 * Dispose this build's color module and drop it from the ref. Sync,
 * idempotent and never throws: it runs at the head of every teardown, before
 * the storage under the module's store is destroyed, so an in-flight
 * `settle()` resolves but no new overlay submit starts against a closing
 * database (IC §2.3 `dispose`).
 */
function disposeColorModule(ref: { current: BuiltColorModule | undefined }): void {
  const built = ref.current
  ref.current = undefined
  try {
    built?.module.dispose()
  } catch (error) {
    console.warn('[WalletContext] color module dispose failed:', error)
  }
}

import type { AppChain } from '../config'
import { effectiveUnverified, loadStoredPolicy, resolvePermissionPolicy } from '../bridge/permissionPolicy'
import { notifyPromptRaised } from '../bridge/runtime'
import { hasUnattestedTransport, onUnattestedTransportChange } from '../bridge/runtimeFlags'
import { buildUnverifiedPermissionsManager } from '../bridge/unverifiedManager'
import { DEFAULT_STORAGE_URL, DEFAULT_CHAIN, ADMIN_ORIGINATOR, toWalletChain } from '../config'
import { NETWORKS, isAppChain } from '../networks'
import { getBackupUrl, getHandleRegistryConfig, getMandalaEndpoints, getPushAdapter } from '../toolboxConfig'
import { e2eSafeChain } from '../e2e/mode'
import { inboxSeenStore } from '../directpay/receive'
import {
  DEFAULT_AUTO_APPROVE_THRESHOLD,
  AUTO_APPROVE_COOLDOWN_MS,
  AUTO_APPROVE_STORAGE_KEY,
  AUTO_APPROVE_DAILY_CAP_SATS,
  AUTO_APPROVE_LEDGER_STORAGE_KEY,
  arcUrlStorageKey
} from '../constants'
import { createAutoApprovePolicy } from '../services/autoApprovePolicy'
import { deriveCallbackToken } from '../services/callbackToken'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { UserContext } from './UserContext'
import { useLocalStorage } from './LocalStorageProvider'
import { usePermissionQueue } from '../hooks/usePermissionQueue'
import { configureMandala } from '@bsv/mandala'
import { MessageBoxClient } from '@bsv/message-box-client'
import { wrapAbortActionForSettlements } from '../mandala/abortGuard'
import { createColorAccessPolicy } from '../mandala/accessPolicy'
import { buildColorModule, type BuiltColorModule } from '../mandala/colorModule'
import {
  bindOriginator,
  createMandalaKvStorage,
  createMandalaRuntime,
  type MandalaMessageBox
} from '../mandala/createRuntime'
import type { MandalaRuntime } from '../mandala/runtime'
import { mandalaSettlementDeps, type CancelParkedSettlementDeps } from '../offline/cancelParked'
import { drainMandalaInbox } from '../pay/rails/handle'
import { runSessionTeardown } from './sessionTeardown'
import connectionStore from '../stores/ConnectionStore'
import { loadUserAvatarIcon } from '../userAvatar'
import { createServices, chaintracksUrlFor } from '../services/walletServiceConfig'
import { clearArcApiTokensForProfile, getArcApiToken } from '../services/arcTokenStorage'
import {
  boundReviewProvenTxs,
  configureNewHeaderPolling,
  createWalletMonitor,
  createWalletMonitorOptions
} from '../walletMonitor'
import { runBoundedUnfail } from '../monitor/unfailRetry'
import { registerBroadcastProviders } from '../services/arcadeBroadcastProvider'
import { getExchangeRate } from '../services/exchangeRate'
import { devLog, logWithTimestamp } from '../logging'
import { recoverMnemonicWallet } from '../mnemonicWallet'
import { backupProbe, discoverProfiles, registerDiscoveredProfile } from '../profiles/discovery'
import {
  assertDatabasesEmpty,
  assertOtherNetworksEmpty,
  assertProfileEmpty,
  combineEmpty,
  type DatabasesEmptyDeps
} from '../profiles/assertProfileEmpty'
import { takeStartupConfig } from './startupPrewarm'
import { purgeProfile, purgeRemovedProfiles, type PurgeProfileIo } from '../profiles/purgeProfile'
import {
  checkProfileRemoval as runProfileRemovalCheck,
  removalRefusal,
  removeProfileFlow,
  type ProfileRemovalCheck,
  type RemoveProfileDeps,
  type RemoveProfileResult
} from '../profiles/removeProfile'
import { profileLabel } from '../profiles/profileLabel'
import { createHandleRegistryClient } from '../identity/handleRegistry/client'
import type { ProfileSigner } from '../identity/handleRegistry/profileCert'
import { releaseHandle, resumePending } from '../identity/handleRegistry/registration'
import {
  appendProfile,
  getActiveProfile,
  getActiveProfileIndex,
  getProfilesState,
  liveProfiles,
  loadProfiles,
  profileScopedKey,
  PROFILE_KEY_SUFFIX_RE,
  resetProfiles,
  setActiveProfile,
  updateProfile,
  useProfiles,
  type ProfileRecord
} from '../profiles/profileStore'
import { clearVaultScopes, configureVaultScopes, forgetVaultsOfRemovedProfile } from '../services/vaultScopes'
import { guardVaultAccess } from '../services/vault/guard'
import { StorageProvider, ChaintracksServiceClient } from '@bsv/wallet-toolbox-mobile'
import { StorageExpoSQLite } from '../storage'
import { makeBuildGeneration } from './buildGeneration'
import * as SQLite from 'expo-sqlite'
import {
  getAllRegisteredDbs,
  getRegisteredDbs,
  purgeRegisteredDbFiles,
  purgeIdentityDbFiles,
  registerDb,
  selectLatestDb,
  unregisterDb
} from '../walletDbRegistry'
import { AppState, AppStateStatus, InteractionManager } from 'react-native'
import { getOnline, probeOnline, subscribeOnline } from '../net/online'
import { canInternalizePending, processPending } from '../localpay/pending'
import { replayPendingAborts, verifyDeclinedAborts } from '../localpay/pendingAborts'
import { TaskSendOffline } from '../monitor/TaskSendOffline'
import { MONITOR_STALL_MS, MonitorSupervisor } from '../monitor/MonitorSupervisor'
import { mergeInboxResults, TaskCreditInbox, type CreditInboxTaskResult } from '../monitor/TaskCreditInbox'
import { attachPushHandlers } from '../push/events'
import {
  authPostFor,
  derivePushProfileKeys,
  makePushProfile,
  type PushProfile,
  type PushProfileKey
} from '../push/identities'
import { createProfilePush, type ProfilePush } from '../push/profilePush'
import { PUSH_REGISTRATION_KEY, PUSH_REGISTRATION_OWNER_KEY, readPushMarkerIdentities } from '../push/registration'
import { drainUnsentEntries, TaskDrainOutbox } from '../monitor/TaskDrainOutbox'
import { TaskBackupPush } from '../monitor/TaskBackupPush'
import { pushOnce } from '../backup/push'
import { BACKUP_PUSH_ENABLED_KEY } from '../backup/preference'
import { restoreOnImport, type RestoreOnImportResult } from '../backup/restoreOnImport'
import { backupPseudonym } from '../backup/derive'
import { BACKUP_CHAINS, type BackupChain } from '../backup/constants'
import { processOfflineActions } from '../storage/methods/processOfflineActions'
import { findOfflineActions } from '../storage/methods/offlineActions'
import { boundedHexResponse, isChainAbsenceConfirmed, shouldFailUnprovenTx } from '../pay/refreshProofGuard'
import { inputTxidsFromRawTx, shouldDeferSendWaiting } from '../storage/skipQueuedAncestors'
import { provenTxFromBump } from '../pay/provenTxFromBump'
import { recordProof } from '../pay/recordProof'
import { makeCreditClassifier } from '../pay/creditErrors'
import { creditInboxOnce } from '../pay/creditInbox'
import { isReceiveInboxFocused } from '../pay/receiveFocus'
import { sounds } from '../hooks/useConfirmationSound'
import i18n from '../i18n/translations'
import { makeBeefRepair } from '../pay/beefRepair'
import { shouldReleaseUtxo, type UtxoProbe } from '../walletRepair/shouldReleaseUtxo'
import { shouldMarkUnspendable } from '../walletRepair/shouldMarkUnspendable'
import { spenderConsumesOutpoint } from '../walletRepair/spenderConsumesOutpoint'
import { releaseStuckReservationsOnDb } from '../walletRepair/releaseStuckReservations'
import {
  acceptWithRetry,
  bindMessageBoxNetwork,
  internalizeIncoming,
  readMessageBoxUrl,
  retryDelivery
} from '../pay/rails/handle'
import { getOutboxEntries, isPaymailEntry, isPeerPayEntry, pruneExpiredSent, unsentEntries } from '../peerpay/outbox'
import { retryPaymailDelivery } from '../pay/rails/paymail'
import { createLegacyPaymailClient } from '../pay/paymail/client'
import { statusFnFromStorage } from '../pay/paymail/networkCheck'
import { createRegistryResolver } from '../identity/handleRegistry/resolver'
import { MAX_HEX_RESPONSE_CHARS, wocConfigFor } from '../pay/rails/address'
import { PeerPayClient } from '@bsv/message-box-client'
import {
  SWEEP_INTERVAL_MS,
  backoffAfterSweepError,
  consumeBackoff,
  runSweep,
  shouldSweepNow,
  sweptTotal
} from '../pay/sweeper'
import { formatAmount } from '../amountFormatHelpers'
import { useTranslation } from 'react-i18next'
import { HEADER_CHECKPOINTS } from '../headers/checkpoints'
import { expoHeaderFs } from '../headers/fs'
import { HeaderStore } from '../headers/headerStore'
import { OfflineFirstChaintracks } from '../headers/OfflineFirstChaintracks'
import { prewarmOwnRoots } from '../headers/prewarm'
import { syncHeaders } from '../headers/syncHeaders'
import { groupSpendingLimit, clampGroupSpending } from '../services/groupSpendingLimit'
import type { HeaderSource } from '../headers/syncHeaders'
import { startHeaderSyncTriggers } from '../headers/headerSyncTriggers'
import { wocLimitedFetch } from '../net/wocLimiter'

// Auto-approve accounting (misc-p2-04). Previously a single global cooldown
// timer let multiple paired origins accidentally throttle each other while
// placing no ceiling on a single origin's cumulative total. autoApprovePolicy
// keys the cooldown PER ORIGINATOR and adds a global rolling-24h cumulative
// cap across every originator — see services/autoApprovePolicy.ts. Module
// scope, same lifetime as the value it replaces; `threshold` reads a snapshot
// updated on every spendingAuthorizationCallback call (see below) since the
// persisted threshold is itself read fresh per-request.
let autoApproveThresholdSnapshot = 0
const autoApprovePolicy = createAutoApprovePolicy({
  now: () => Date.now(),
  threshold: () => autoApproveThresholdSnapshot,
  cooldownMs: AUTO_APPROVE_COOLDOWN_MS,
  dailyCapSats: AUTO_APPROVE_DAILY_CAP_SATS
})

// Best-effort persistence of the rolling ledger so an app restart does not
// reset the daily cap. The ledger belongs to one wallet profile: it is reloaded
// at startup and after every profile switch, replacing whatever the previous
// profile left in memory. A read/write failure never blocks a spend decision —
// the in-memory ledger stays authoritative either way.
async function reloadAutoApproveLedger(): Promise<void> {
  let entries: unknown = []
  try {
    const stored = await AsyncStorage.getItem(profileScopedKey(AUTO_APPROVE_LEDGER_STORAGE_KEY))
    if (stored) entries = JSON.parse(stored)
  } catch {
    // No persisted ledger to restore — start with an empty one.
  }
  autoApprovePolicy.loadLedger(Array.isArray(entries) ? entries : [])
}
function persistAutoApproveLedger(): void {
  AsyncStorage.setItem(
    profileScopedKey(AUTO_APPROVE_LEDGER_STORAGE_KEY),
    JSON.stringify(autoApprovePolicy.getLedger())
  ).catch(() => {})
}

/**
 * An identity's wallet databases on every network, as the removal checks read
 * them: the registry's list (less `except`, the one already checked through the
 * open wallet) and a connection of their own per file.
 */
const walletDatabasesOf = (identityKey: string, except?: string): DatabasesEmptyDeps => ({
  list: async () => (await getAllRegisteredDbs(identityKey.slice(-8))).filter(file => file !== except),
  open: filename => SQLite.openDatabaseAsync(filename)
})

/** The real stores behind a profile purge (core/profiles/purgeProfile), for a removal and for the startup retry. */
const profilePurgeIo: PurgeProfileIo = {
  purgeDbFiles: async keySuffix => {
    // A file that could not be deleted keeps its registry entry, because the
    // startup retry finds the removed profile's files through it (see
    // purgeIdentityDbFiles). `=== false`: only a purge that says so is unclean.
    if ((await purgeIdentityDbFiles(keySuffix, SQLite.deleteDatabaseAsync, { keepFailed: true })) === false) {
      throw new Error('a database file of the removed profile could not be deleted')
    }
  },
  clearArcTokens: clearArcApiTokensForProfile,
  forgetVaults: forgetVaultsOfRemovedProfile,
  getAllKeys: () => AsyncStorage.getAllKeys(),
  removeKeys: keys => AsyncStorage.multiRemove(keys)
}

// -----
// Context Types
// -----

interface ManagerState {
  walletManager?: SimpleWalletManager
  permissionsManager?: WalletPermissionsManager
  /** The attested manager itself, before the guard and conformance wrappers
   * `permissionsManager` carries. What `withdrawPrompts` retires. */
  signingPermissionsManager?: SigningPolicyPermissionsManager
  /** The manager for unverified (unattested) browser origins, behind the same wrapper stack as
   * `permissionsManager`. Present only when a transport that can deliver unattested calls was
   * registered when the wallet was built (spec 6.5). */
  unverifiedPermissionsManager?: WalletPermissionsManager
  /** The unverified manager itself, before its wrappers. What `withdrawPrompts` retires. */
  unverifiedSigningPermissionsManager?: SigningPolicyPermissionsManager
  settingsManager?: WalletSettingsManager
}

type ConfigStatus = 'editing' | 'configured' | 'initial'

/**
 * Where the import-time restore has got to.
 *
 * 'no-backup' is a success, not a failure: nothing was replayed, so the import continues
 * with an empty history. `reason` says why. 'failed' is the only phase that blocks — see
 * restoreOnImport for why a half-replayed log must never be presented as a wallet.
 */
export interface BackupRestoreState {
  phase: 'idle' | 'checking' | 'restoring' | 'restored' | 'no-backup' | 'failed'
  /** Chunks replayed so far. */
  chunks: number
  /** Chunks in the generation being replayed; 0 until the log index is read. */
  total: number
  error?: string
  /**
   * Set alongside a `'restored'` phase, from `restoreOnImport`'s own `verified` — true
   * unless the replayed generation's newest entry could not be proven complete (see
   * RemoteSyncReader.verifiedComplete). Absent for every other phase.
   */
  verified?: boolean
  /**
   * Set alongside a `'no-backup'` phase, from `restoreOnImport`'s own `reason`, so a host can
   * tell the cases apart. Absent for every other phase.
   *
   *  - `'no-backup'`: the server holds no log under this seed.
   *  - `'other-key'`: the server holds logs, but only under the key before 2.0.0, which
   *    this build does not decrypt.
   *  - `'no-seed'`: the wallet has no seed (a WIF or legacy shares), so it has no backup
   *    key. The server was not asked.
   *  - `'not-configured'`: this build has no backup server.
   */
  reason?: NonNullable<RestoreOnImportResult['reason']>
}

export interface WalletBuildOptions {
  /**
   * Replay the encrypted backup log into the fresh database before the wallet is usable.
   *
   * Set ONLY by the import-an-existing-wallet flows. A newly generated wallet has nothing
   * to restore, and an auto-build on relaunch must not re-import over a live database.
   */
  restoreFromBackup?: boolean
  /**
   * Run the same spendability-reconciliation pass a backup restore runs, once local
   * storage is attached — WITHOUT pulling or replaying the encrypted remote backup.
   *
   * Set ONLY by the raw-database-import flow (ui/importDatabases.ts): that flow already
   * hands over a complete local database, so it must not also overlay a remote backup on
   * top of it, but it still skipped the reconciliation review until this option existed
   * (XR-079).
   */
  reviewImportedCoins?: boolean
}

export interface WalletContextValue {
  // Managers:
  managers: ManagerState
  /** Synchronous, always-current read of managers — see getManagers's own comment. */
  getManagers: () => ManagerState
  // Settings
  settings: WalletSettings
  updateSettings: (newSettings: WalletSettings) => Promise<void>
  /** "Delete Wallet". Resolves to whether the secrets layer verified every
   * legacy plaintext item erased (XR-107) — false means a persistent
   * SecureStore delete failure left something recoverable, and the caller
   * must report that as a failure (offer retry) rather than treat the
   * wallet as gone: this same false also means the attestation was left
   * untouched and no navigation happened. */
  logout: () => Promise<boolean>
  adminOriginator: string
  basketRequests: BasketAccessRequest[]
  certificateRequests: CertificateAccessRequest[]
  protocolRequests: ProtocolAccessRequest[]
  spendingRequests: SpendingRequest[]
  groupRequests: GroupPermissionRequest[]
  btmsRequests: BtmsRequest[]
  mandalaRequests: MandalaRequest[]
  advanceBasketQueue: (requestID?: string) => void
  advanceCertificateQueue: (requestID?: string) => void
  advanceProtocolQueue: (requestID?: string) => void
  advanceSpendingQueue: (requestID?: string) => void
  advanceGroupQueue: (requestID?: string) => void
  advanceBtmsQueue: (approved: boolean) => void
  advanceMandalaQueue: (approved: boolean) => void
  /**
   * Retires the given (replaced) managers, denies what they still hold and
   * empties every permission queue. Idempotent. Runs by itself on every
   * teardown the context performs; the bridge runtime calls it for a wallet it
   * sees replaced some other way.
   */
  withdrawPrompts: (oldManagers: SigningPolicyPermissionsManager[]) => void
  /** Registers something else to clear on a withdrawal (pending connection
   * requests). Returns the unregister function. */
  registerPromptWithdrawal: (clear: () => void) => () => void
  finalizeConfig: (wabConfig: WABConfig) => boolean
  setConfigStatus: (status: ConfigStatus) => void
  configStatus: ConfigStatus
  selectedStorageUrl: string
  selectedMethod: string
  selectedNetwork: AppChain
  buildWalletFromMnemonic: (mnemonic?: string, opts?: WalletBuildOptions) => Promise<void>
  buildWalletFromRecoveredKey: (wif: string, opts?: WalletBuildOptions) => Promise<void>
  /** Progress of the encrypted-log restore that runs during a wallet import. */
  backupRestore: BackupRestoreState
  /**
   * The same value, read fresh.
   *
   * An import flow needs the outcome immediately after its `await` returns, where a
   * captured `backupRestore` is still the pre-build render's value. This reads the ref.
   */
  getBackupRestore: () => BackupRestoreState
  /**
   * This wallet's own backup-server pseudonym for `chain`, or undefined when no wallet is
   * built for that chain (or none at all). Not a secret — it is exactly what the backup
   * server sees as this wallet's account — but deriving it needs the primary key, so it is
   * exposed this way rather than the key itself. See XR-009 / getBackupUploadState.
   */
  getBackupPseudonym: (chain: BackupChain) => string | undefined
  /**
   * Whether the built wallet has a seed: true for a wallet built from a recovery phrase,
   * false for one built from a WIF or legacy (pre-entropy) shares, null whenever no wallet is
   * built (before the first build, during a rebuild, after a failed build). Set by each build from the backup key it takes, so it is the same fact that
   * decides whether this wallet pushes and restores a private backup: a wallet with no seed
   * has no backup key (2.0.0). Use it to say that a backup does not apply, never to decide
   * that one exists.
   */
  hasSeed: boolean | null
  /**
   * The same value as `walletBuilt`, read fresh.
   *
   * Mirrors `getBackupRestore`'s rationale: a caller that awaits a build or rebuild
   * (recoverWallet's retry loop is the motivating case) and then checks whether the
   * wallet is already built must not see a React state snapshot frozen at the render
   * before the await — it must see the ref, which is updated synchronously at every
   * build/teardown transition.
   */
  getWalletBuilt: () => boolean
  switchNetwork: (network: AppChain) => Promise<void>
  /** Tear down the current wallet and re-trigger auto-build (e.g. after DB import).
   * `restoreFromBackup` threads through to the auto-build's replay, for replacing
   * an already-built wallet with an imported one (e.g. onboarding's backup-reminder
   * "import from backup" over an auto-created wallet). `reviewImportedCoins` threads
   * through to a post-storage-attach reconciliation pass (no remote replay) for a raw
   * database import that already carries a complete local database (XR-079). */
  rebuildWallet: (opts?: { restoreFromBackup?: boolean; reviewImportedCoins?: boolean }) => Promise<void>
  /** Index of the active wallet profile (0 = default). See core/profiles/profileStore. */
  activeProfile: number
  /** Every profile on this device, dense by index. */
  profiles: ProfileRecord[]
  /** True once the active wallet was built from a mnemonic. A recovered-key wallet has no profiles. */
  profilesSupported: boolean
  /** Tear down the current profile's wallet and build profile `n` (its own keys, DB and network). */
  switchProfile: (n: number) => Promise<void>
  /** Append the next profile and switch to it, restoring its remote backup if one exists. */
  addProfile: () => Promise<void>
  /** A profile switch is in flight, from the tap until the new profile's wallet is built. */
  switchingProfile: boolean
  /** The profile being removed while a removal runs (its cover reads "Removing …"), else null. */
  removingProfile: number | null
  /**
   * Whether the active profile could be removed right now: the guards, the proof
   * that it holds nothing, and the handle that removal would release. Changes
   * nothing, so the Profile screen can explain a refusal before it asks anyone
   * to confirm. See core/profiles/removeProfile.
   */
  checkProfileRemoval: () => Promise<ProfileRemovalCheck>
  /**
   * Remove the active profile from this device and release its handle, then open
   * profile 0. Re-runs every check itself: what was true when the user was asked
   * to confirm may not be true now. Runs as a profile transition, so the cover
   * shows. Never profile 0.
   */
  removeProfile: () => Promise<RemoveProfileResult>
  storage: StorageExpoSQLite | null
  /**
   * Mandala stablecoins, or undefined.
   *
   * Undefined until the wallet is built, and on every chain the host has not
   * stated endpoints for (mainnet only in v1) — so `mandala === undefined` is
   * exactly "this wallet cannot do stablecoins right now", which is what the UI
   * renders. Consumed through `useMandala()`; nothing above this context may
   * reach `@bsv/mandala` directly.
   */
  mandala: MandalaRuntime | undefined
  /**
   * `cancelParkedPayment`'s `settlement` argument, pre-assembled from
   * `mandala` (FIX J — an online cancel of an already-admitted token payment
   * refuses with `'already-sent'` rather than aborting inputs the overlay
   * considers spent). `undefined` exactly when `mandala` is, which is also
   * the argument a plain BSV cancel needs — nothing else has to branch on it.
   */
  mandalaSettlement: CancelParkedSettlementDeps | undefined
  /** Fetch BUMP from WoC and store merkle proof, advancing tx status to completed */
  refreshProof: (txid: string) => Promise<'confirmed' | 'pending' | 'failed'>
  /** Peek OfflineFirstChaintracks.lastMissHeight for credit-error classification. Does not clear. */
  peekLastMissHeight: () => number | undefined
  /** Incremented when a transaction status changes via SSE, triggers UI refresh */
  txStatusVersion: number
  /** The active user's storage id, for scoping `offline_actions` reads. null if unknown. */
  walletUserId: number | null
  /** True while the wallet is being built (biometric auth pending, async build in progress) */
  walletBuilding: boolean
  /** True once the wallet has been successfully built (mnemonic/key provisioned) */
  walletBuilt: boolean
  /**
   * Notification from background local payment processing.
   * Set when pending payments are internalized in the background (e.g. on
   * wallet build or when connectivity is restored). Cleared by the UI after
   * display. null = no pending notification.
   */
  localPayNotification: { message: string; type: 'success' | 'error' | 'info' } | null
  clearLocalPayNotification: () => void
  /** Run a named monitor task and return its log output */
  runMonitorTask: (taskName: string) => Promise<string>
  /** List available monitor task names */
  getMonitorTaskNames: () => string[]
  /** Check spendability of all UTXOs against WoC */
  checkUtxoSpendability: () => Promise<string>
  releaseStuckReservations: () => Promise<string>
}

export const WalletContext = createContext<WalletContextValue>({
  managers: {},
  getManagers: () => ({}),
  settings: DEFAULT_SETTINGS,
  updateSettings: async () => {},
  logout: async () => false,
  adminOriginator: ADMIN_ORIGINATOR,
  basketRequests: [],
  certificateRequests: [],
  protocolRequests: [],
  spendingRequests: [],
  groupRequests: [],
  btmsRequests: [],
  mandalaRequests: [],
  advanceBasketQueue: () => {},
  advanceCertificateQueue: () => {},
  advanceProtocolQueue: () => {},
  advanceSpendingQueue: () => {},
  advanceGroupQueue: () => {},
  advanceBtmsQueue: () => {},
  advanceMandalaQueue: () => {},
  withdrawPrompts: () => {},
  registerPromptWithdrawal: () => () => {},
  finalizeConfig: () => false,
  setConfigStatus: () => {},
  configStatus: 'initial',
  selectedStorageUrl: '',
  selectedMethod: '',
  selectedNetwork: 'main',
  buildWalletFromMnemonic: async () => {},
  buildWalletFromRecoveredKey: async () => {},
  backupRestore: { phase: 'idle', chunks: 0, total: 0 },
  getBackupRestore: () => ({ phase: 'idle', chunks: 0, total: 0 }),
  getBackupPseudonym: () => undefined,
  hasSeed: null,
  getWalletBuilt: () => false,
  switchNetwork: async () => {},
  rebuildWallet: async () => {},
  activeProfile: 0,
  profiles: [{ index: 0, network: 'main' }],
  profilesSupported: false,
  switchProfile: async () => {},
  addProfile: async () => {},
  switchingProfile: false,
  removingProfile: null,
  checkProfileRemoval: async () => ({ kind: 'refused', reason: 'unsupported' }),
  removeProfile: async () => ({ kind: 'refused', reason: 'unsupported' }),
  storage: null,
  mandala: undefined,
  mandalaSettlement: undefined,
  refreshProof: async () => 'pending',
  peekLastMissHeight: () => undefined,
  txStatusVersion: 0,
  walletUserId: null,
  walletBuilding: false,
  walletBuilt: false,
  localPayNotification: null,
  clearLocalPayNotification: () => {},
  runMonitorTask: async () => '',
  getMonitorTaskNames: () => [],
  checkUtxoSpendability: async () => '',
  releaseStuckReservations: async () => ''
})

/**
 * Stable sub-context carrying ONLY the rarely-changing wallet handles
 * (managers, storage, adminOriginator, walletBuilding). Consumers that just
 * need the manager (e.g. the Browser screen) subscribe here instead of the
 * full WalletContext, whose value identity changes on every queue/tx-status/SSE
 * tick — which previously re-rendered the entire Browser tree dozens of times
 * per second during dApp activity.
 */
export interface WalletManagersSlice {
  managers: ManagerState
  storage: StorageExpoSQLite | null
  adminOriginator: string
  walletBuilding: boolean
}
export const WalletManagersContext = createContext<WalletManagersSlice>({
  managers: {},
  storage: null,
  adminOriginator: ADMIN_ORIGINATOR,
  walletBuilding: false
})

/** Subscribes to just the managers/storage slice — see WalletManagersContext above. */
export const useWalletManagers = (): WalletManagersSlice => useContext(WalletManagersContext)

type PermissionType = 'identity' | 'protocol' | 'renewal' | 'basket'

/** Each prompt callback is bound per manager and each queue item records the
 * manager that raised it; the sheet answers that manager, never whichever one
 * is current, so a stale answer cannot reach a replacement. */
type RaisedBy = { manager?: SigningPolicyPermissionsManager }

type BasketAccessRequest = RaisedBy & {
  requestID: string
  basket?: string
  originator: string
  reason?: string
  renewal?: boolean
}

type CertificateAccessRequest = RaisedBy & {
  requestID: string
  certificate?: {
    certType?: string
    fields?: Record<string, any>
    verifier?: string
  }
  originator: string
  reason?: string
  renewal?: boolean
}

type ProtocolAccessRequest = RaisedBy & {
  requestID: string
  protocolSecurityLevel: number
  protocolID: string
  counterparty?: string
  /** The key ID a BRC-29 signature asks for (SigningPolicyPermissionsManager
   * attaches it; the stock manager's requests carry none). */
  keyID?: string
  originator?: string
  description?: string
  renewal?: boolean
  type?: PermissionType
}

type SpendingRequest = RaisedBy & {
  requestID: string
  originator: string
  description?: string
  transactionAmount: number
  totalPastSpending: number
  amountPreviouslyAuthorized: number
  authorizationAmount: number
  renewal?: boolean
  lineItems: any[]
}

/** A site's grouped permission request, from its manifest's
 * `metanet.groupPermissions` (WalletPermissionsManager.waitForAuthentication). */
export type GroupPermissionRequest = RaisedBy & {
  requestID: string
  originator: string
  permissions: {
    spendingAuthorization?: { amount: number; description?: string }
    protocolPermissions?: Array<{ protocolID: [number, string]; counterparty?: string; description?: string }>
    basketAccess?: Array<{ basket: string; description?: string }>
    certificateAccess?: Array<{ type: string; verifierPublicKey?: string; fields?: string[]; description?: string }>
  }
}

type BtmsRequest = {
  /** The originator (dApp domain) requesting BTMS token access */
  originator: string
  /** The raw message from BasicTokenModule (JSON-encoded promptData) */
  message: string
  /** Resolve the pending Promise from BasicTokenModule — true = approved */
  resolve: (approved: boolean) => void
}

/** Same shape as BtmsRequest — the color module's consent queue item (via createColorAccessPolicy). */
/**
 * Waits on a foreground or reconnect `settleAll()` (single-flight with the
 * drain tick's own settle). A row that settled releases its held tx on the
 * drain's next pass, so that pass is asked for now. Never rejects: a settle
 * that fails leaves every row as it was, for the next tick.
 */
async function releaseAfterTokenSettle(settling: Promise<number> | undefined, when: string): Promise<void> {
  try {
    if (((await settling) ?? 0) > 0) TaskSendOffline.requestNow()
  } catch (e) {
    devLog(`[WalletContext] ${when} token settle failed:`, e)
  }
}

type MandalaRequest = {
  /** The originator (dApp domain) requesting token access */
  originator: string
  /** The raw consent message from the color module (JSON, IC §2.5) */
  message: string
  /** Resolve the pending consent Promise — true = approved */
  resolve: (approved: boolean) => void
}

export interface WABConfig {
  wabUrl: string
  wabInfo?: any // Optional for noWAB (self-custodial) mode
  method: string
  network: AppChain
  storageUrl: string
}

/**
 * Open a legacy (no-timestamp) wallet DB and check whether it already contains
 * a settings row.  If so, it's a real database from a previous version.  If
 * not, the file was freshly created by `openDatabaseAsync` and we clean it up.
 */
async function probeForLegacyDb(legacyName: string): Promise<boolean> {
  let db: SQLite.SQLiteDatabase | undefined
  try {
    db = await SQLite.openDatabaseAsync(legacyName)
    const row = await db.getFirstAsync('SELECT * FROM settings LIMIT 1')
    if (row) {
      // Real legacy database — close and report success
      await db.closeAsync()
      return true
    }
    // Empty / newly-created database — clean up
    await db.closeAsync()
    db = undefined
    await SQLite.deleteDatabaseAsync(legacyName)
    return false
  } catch {
    // Table doesn't exist → file was just created or is invalid
    try {
      await db?.closeAsync()
    } catch {}
    try {
      await SQLite.deleteDatabaseAsync(legacyName)
    } catch {}
    return false
  }
}

/** The i18n key naming each network to the user. */
const NETWORK_LABEL_KEYS: Record<AppChain, string> = {
  main: 'mainnet',
  test: 'testnet',
  teratest: 'teratest',
  scaletest: 'scaletest'
}

/**
 * Minimal shape of the app's toast function. `core` must never import a `ui`
 * component (see context/VaultContext.tsx's identical `VaultToast` for the
 * same boundary), so WalletContextProvider takes an optional toast callback
 * instead of importing one — the host app wires its own toast implementation
 * (e.g. `components/ui/Toast`'s `showToast`) in via the `onToast` prop.
 */
export type WalletContextToast = (message: string, opts?: { type?: 'info' | 'success' | 'error' }) => void

interface WalletContextProps {
  children: React.ReactNode
  onToast?: WalletContextToast
}

export const WalletContextProvider: React.FC<WalletContextProps> = ({ children = <></>, onToast }) => {
  const { t } = useTranslation()
  const [managers, setManagers] = useState<ManagerState>({})
  const [storage, setStorage] = useState<StorageExpoSQLite | null>(null)
  /**
   * Which build may publish itself. Bumped by every teardown (network switch,
   * rebuild, delete); a build captures it at the start and checks it before
   * handing anything to React. See core/context/buildGeneration.ts.
   */
  const buildGenRef = useRef(makeBuildGeneration())
  /**
   * True from the first line of logout() until it returns. Logout resets
   * configStatus and walletBuilt long before it erases the secrets (it awaits
   * the push unregistration, a network call, in between). Without this, the
   * auto-build effect saw "configured, not built" in that window and could
   * build the departing wallet again from the secrets still in the keychain,
   * on top of the teardown (a second database, monitor and key prompt for a
   * wallet being deleted).
   */
  const loggingOutRef = useRef(false)
  const [settings, setSettings] = useState(DEFAULT_SETTINGS)
  const [txStatusVersion, setTxStatusVersion] = useState(0)
  // The active user's storage id, for scoping `offline_actions` reads (see
  // buildWallet's getAuth() call below). null until a wallet is built, or if
  // getAuth() fails — callers treat null as "unscoped" rather than a gate.
  const [walletUserId, setWalletUserId] = useState<number | null>(null)
  /**
   * The Mandala stablecoin runtime, or undefined — before the wallet is built,
   * and on every chain but the one the host stated endpoints for (mainnet in
   * v1). `useMandala()` reads this; nothing else in the app may reach the lib.
   *
   * The ref beside it is what the monitor tasks read. They are registered once,
   * inside the build, and close over whatever the ref holds at the moment they
   * run — so a rebuild or a network switch cannot leave a task draining the
   * previous wallet's settlement tables.
   */
  const [mandala, setMandala] = useState<MandalaRuntime | undefined>(undefined)
  const mandalaRef = useRef<MandalaRuntime | undefined>(undefined)
  /**
   * This build's BRC-207 color module (with its provider and store), or
   * undefined on a chain with no Mandala endpoints, before a build, or when
   * the module could not be built. The runtime and the drain tick read it
   * here; teardown disposes it.
   */
  const colorRef = useRef<BuiltColorModule | undefined>(undefined)
  const appStateRef = useRef<AppStateStatus>(AppState.currentState)
  const monitorSupervisorRef = useRef<MonitorSupervisor | null>(null)
  const monitorRef = useRef<Monitor | null>(null)
  // Push notifications. `pushDetachRef` removes the adapter listeners the
  // current build attached; `pushSyncRef` is that build's registration sync,
  // which the foreground handler calls so a permission granted from OS Settings
  // registers on return. Both are cleared wherever the monitor is torn down.
  const pushDetachRef = useRef<(() => void) | undefined>(undefined)
  const pushSyncRef = useRef<(() => Promise<void>) | undefined>(undefined)
  // Every live profile registers this device for push, so the build keeps all
  // of their signing identities. `profilePushRef` is this build's handle on
  // them (sync, unregister, and which profile a push is for); the keys of the
  // profiles that are NOT open are handed from buildWalletFromMnemonic to the
  // build through `pushOtherProfileKeysRef`, because the wallet manager calls
  // buildWallet with the open profile's keys only. Both are cleared wherever
  // the monitor is torn down, and the keys are consumed by the build that reads them.
  const profilePushRef = useRef<ProfilePush | undefined>(undefined)
  const pushOtherProfileKeysRef = useRef<PushProfileKey[]>([])
  // The open profile's m/1651209584'/n' key, the root of its backup encryption key (see
  // backup/encryptionKey.ts). Handed from buildWalletFromMnemonic to the build the same way
  // as the push keys above, because the wallet manager calls buildWallet with the primary
  // key only. Undefined for a wallet with no seed: that wallet does not back up at all.
  const backupKeyRef = useRef<number[] | undefined>(undefined)
  // Reaches the public switch (with its cover) from the build, which is defined first.
  const switchProfileRef = useRef<((n: number) => Promise<void>) | null>(null)
  // This build's MessageBox credit pass: the very function the CreditInbox
  // monitor task runs, held here so removing a profile can run one pass and see
  // what it left. Set by the build, cleared wherever the monitor is torn down.
  const creditInboxPassRef = useRef<(() => Promise<CreditInboxTaskResult>) | undefined>(undefined)
  // The offline-first chain tracker and the header store it wraps. Populated
  // in buildWallet (tracker synchronously, store once the background open
  // finishes); the reconnect top-up effect below reuses both rather than
  // reopening the store from disk on every reconnect. Cleared together in
  // rebuildWallet, switchNetwork, and the unmount cleanup (alongside
  // monitorRef, which already follows this convention) so the two can never
  // independently point at different chains — a stale pairing would let the
  // reconnect effect sync one chain's store against another chain's tracker.
  const offlineChaintracksRef = useRef<OfflineFirstChaintracks | undefined>(undefined)
  const headerStoreRef = useRef<HeaderStore | undefined>(undefined)
  /**
   * "The transaction tables just changed" — one coalescing bump of
   * `txStatusVersion`, which every balance and activity view keys off. A single
   * user action can touch storage more than once (createAction then signAction
   * for a signable transaction), and each of those should not cost its own
   * round of listOutputs/listActions across three screens, so the bump lands on
   * a short trailing timer instead of per call.
   */
  const ledgerBumpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const noteLedgerChanged = useCallback(() => {
    if (ledgerBumpTimerRef.current) return
    ledgerBumpTimerRef.current = setTimeout(() => {
      ledgerBumpTimerRef.current = null
      setTxStatusVersion(v => v + 1)
    }, 120)
  }, [])
  // Serializes syncHeaders calls against a single store. The init sync and
  // the reconnect top-up both target the same instance; HeaderStore.append
  // checks `firstHeight === tipHeight + 1` synchronously but only advances
  // tipHeight after the async fs write, so two overlapping runs can both pass
  // the check and double-append the same range, corrupting the window.
  const headerSyncInFlightRef = useRef(false)
  const adminOriginator = ADMIN_ORIGINATOR
  const [walletBuilt, setWalletBuilt] = useState<boolean>(false)
  /**
   * Ref twin of walletBuilt, kept in sync at every transition. The builders'
   * repeat-build guard MUST read this, not the state: buildWalletFromMnemonic /
   * buildWalletFromRecoveredKey are useCallbacks whose closures freeze
   * walletBuilt at creation time, and stale holders (the auto-build effect,
   * screens memoizing a handler) can call an old identity after a build
   * succeeded — the frozen `walletBuilt=false` waves the duplicate through,
   * which is how a second wallet+monitor stack gets built over a live one.
   * walletBuildingRef doesn't cover this: it only serializes CONCURRENT
   * builds, both builders clear it on completion.
   */
  const walletBuiltRef = useRef<boolean>(false)
  const walletBuildingRef = useRef<boolean>(false)
  // A failed mnemonic build must not silently fall back to a different stored key.
  const mnemonicMissingRef = useRef(false)
  const [walletBuilding, setWalletBuilding] = useState<boolean>(false)
  const [backupRestore, setBackupRestoreState] = useState<BackupRestoreState>({
    phase: 'idle',
    chunks: 0,
    total: 0
  })
  const backupRestoreRef = useRef<BackupRestoreState>({ phase: 'idle', chunks: 0, total: 0 })
  /** Writes both the render value and the ref the import flow reads back synchronously. */
  const setBackupRestore = useCallback((next: BackupRestoreState) => {
    backupRestoreRef.current = next
    setBackupRestoreState(next)
  }, [])
  const getBackupRestore = useCallback((): BackupRestoreState => backupRestoreRef.current, [])
  /**
   * Counts the restore's steps between chunks (restoreOnImport's onActivity). Only
   * waitForRebuild reads it, to tell a slow restore from a stuck one; a ref, so a
   * restore reconciling thousands of proofs does not re-render the app per step.
   */
  const restoreActivityRef = useRef(0)
  const getWalletBuilt = useCallback((): boolean => walletBuiltRef.current, [])
  /**
   * Set once buildWallet resolves this build's backup chain/pseudonym, so a screen (Wallet
   * Check) can scope a backup-cursor lookup to the CURRENT identity (see XR-009) without
   * ever seeing the primary key itself — the pseudonym is derived from it but is not a
   * secret; it is exactly what the backup server sees as this wallet's account. Cleared on
   * logout so a departed wallet's pseudonym is never read back before the next build sets
   * its own; `getBackupPseudonym` also refuses to answer for any OTHER chain, so a stale
   * entry from a network switch can never be misread as the current one's.
   */
  const backupIdentityRef = useRef<{ chain: BackupChain; pseudonym: string } | null>(null)
  const getBackupPseudonym = useCallback(
    (chain: BackupChain): string | undefined =>
      backupIdentityRef.current?.chain === chain ? backupIdentityRef.current.pseudonym : undefined,
    []
  )
  /**
   * See `hasSeed` on WalletContextValue. Written beside backupIdentityRef, from the same
   * build-local `backupKey` that gates TaskBackupPush and restoreOnImport — not from
   * backupKeyRef, which the build clears as it takes the key, and not from
   * profilesSupported, which a mnemonic build sets before it knows whether it succeeds.
   * Exposed only while a wallet is built (see `hasSeed` below), so a failed build or a
   * teardown reads null.
   */
  const [seedOfLastBuild, setSeedOfLastBuild] = useState<boolean | null>(null)
  const hasSeed = walletBuilt ? seedOfLastBuild : null
  /**
   * Set by an import flow immediately before it hands the primary key over, and consumed
   * (and cleared) by the buildWallet pass it triggers. A ref rather than state because
   * buildWallet is invoked from SimpleWalletManager's authenticate callback, not from a
   * render — a state read there would see whatever was committed, which is a race.
   */
  const restoreIntentRef = useRef(false)
  /**
   * Set by a raw-database-import flow (ui/importDatabases.ts, via
   * rebuildWallet's `reviewImportedCoins` option) immediately before it
   * triggers a rebuild, and consumed (and cleared) once local storage is
   * attached in the build this triggers. Deliberately separate from
   * restoreIntentRef: a raw import already carries a complete local
   * database, so it must NOT also pull and replay the encrypted remote
   * backup — it only needs the same spendability reconciliation pass that
   * restoreIntentRef's path runs after its own replay (XR-079).
   */
  const reviewImportedCoinsRef = useRef(false)
  /**
   * Set by rebuildWallet right before finalizeConfig, cleared by the auto-build
   * effect once it actually starts (or determines there is nothing to build).
   *
   * finalizeConfig only REQUESTS a rebuild — it flips configStatus, and the
   * actual build runs later in the auto-build effect below, once React has
   * committed that state change and run the effect. rebuildWallet's own promise
   * resolves long before any of that happens, so a caller doing
   * `await rebuildWallet(...)` then reading the result (managers, walletBuilt)
   * sees the PRE-rebuild state, not the new wallet. This ref closes that gap:
   * waitForRebuild spins until it (and walletBuildingRef) both go false, i.e.
   * the auto-build effect has run to completion for this generation.
   */
  const pendingAutoBuildRef = useRef(false)
  /**
   * Poll until the auto-build effect triggered by rebuildWallet has actually
   * settled (built, or determined there is nothing to build) for the given
   * generation — see pendingAutoBuildRef's comment. `token` is the generation
   * rebuildWallet bumped to; a later teardown (another rebuild, a network
   * switch) bumps past it and this returns immediately rather than waiting on
   * a build nothing still wants.
   *
   * Resolves true once the build has settled (built or failed), false when it
   * was superseded or is still running at the deadline. Only a settled build
   * may be judged: a false result is never a failure to fall back from.
   */
  const waitForRebuild = useCallback(async (token: number, timeoutMs = 300000): Promise<boolean> => {
    // A restore replays the encrypted backup log INSIDE the build, before
    // walletBuiltRef flips — a large history can legitimately take far longer
    // than the timeout. So the deadline restarts whenever the restore reports
    // anything: a phase change, a chunk, or a step between chunks (ranking a
    // candidate generation, before and during proof reconciliation, and before
    // the coin review; see restoreActivityRef). The timeout then ends the wait
    // only when no single step reports for that long: a stuck build, or one
    // request or coin review that alone outlasts it. The generation check is
    // what bounds this to a superseded rebuild.
    let deadline = Date.now() + timeoutMs
    let seen = backupRestoreRef.current
    let seenActivity = restoreActivityRef.current
    while (buildGenRef.current.isCurrent(token)) {
      if (!pendingAutoBuildRef.current && !walletBuildingRef.current) return true
      if (backupRestoreRef.current !== seen || restoreActivityRef.current !== seenActivity) {
        seen = backupRestoreRef.current
        seenActivity = restoreActivityRef.current
        if (seen.phase === 'checking' || seen.phase === 'restoring') deadline = Date.now() + timeoutMs
      }
      if (Date.now() >= deadline) return false
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    return false
  }, [])
  const [localPayNotification, setLocalPayNotification] = useState<{
    message: string
    type: 'success' | 'error' | 'info'
  } | null>(null)
  const clearLocalPayNotification = useCallback(() => setLocalPayNotification(null), [])
  // Guards against overlapping background retry runs (triggered by both wallet
  // build and NetInfo reconnect events)
  const localPayProcessingRef = useRef<boolean>(false)
  // Guards overlapping address-sweep passes. Same reason as the localpay guard
  // above: a pass writes to the wallet, so two at once can race an internalize.
  const addressSweepingRef = useRef<boolean>(false)
  // Auto-approve: cached threshold (satoshis) and managers ref for use in callback
  const autoApproveThresholdRef = useRef<number>(DEFAULT_AUTO_APPROVE_THRESHOLD)
  const managersRef = useRef<ManagerState>({})
  useEffect(() => {
    managersRef.current = managers
  }, [managers])
  /**
   * Synchronous read of the managers a build just produced.
   *
   * `managers` from render scope is stale inside the async build functions below:
   * setManagers schedules a re-render, but a caller doing
   * `await buildWalletFromMnemonic(...)` then reading `managers.permissionsManager`
   * from its own closure sees the pre-build value, not the one the build just set.
   * updateManagers keeps this ref in lockstep with every setManagers call so
   * callers can read the real, current value immediately after an await.
   */
  const getManagers = useCallback((): ManagerState => managersRef.current, [])
  const updateManagers = useCallback((updater: ManagerState | ((m: ManagerState) => ManagerState)): void => {
    setManagers(m => {
      const next = typeof updater === 'function' ? (updater as (m: ManagerState) => ManagerState)(m) : updater
      managersRef.current = next
      return next
    })
  }, [])

  // [perf] JS-thread-stall watchdog — started at provider MOUNT (not in the
  // monitor setup) so it also covers the cold-start window BEFORE the wallet
  // builds. Logs whenever the JS event loop is blocked >120ms. NOTE: a native/UI
  // thread freeze or an interactive auth wait (Face ID) leaves the JS thread
  // idle, so the watchdog stays silent — that absence is itself a signal.
  useEffect(() => {
    if (!__DEV__) return
    const g = globalThis as any
    if (g.__jsStallWatchdog) return
    g.__jsStallWatchdog = true
    const TICK = 200
    let last = performance.now()
    const tick = () => {
      const now = performance.now()
      const lag = now - last - TICK
      if (lag > 120) console.warn(`[perf] JS thread stalled ${lag.toFixed(0)}ms`)
      last = now
      g.__jsStallWatchdogTimer = setTimeout(tick, TICK)
    }
    g.__jsStallWatchdogTimer = setTimeout(tick, TICK)
  }, [])
  useEffect(() => {
    AsyncStorage.getItem(profileScopedKey(AUTO_APPROVE_STORAGE_KEY)).then(v => {
      if (v !== null) autoApproveThresholdRef.current = Number(v) || 0
    })
    // Restores the rolling auto-approve ledger so an app restart does not
    // reset the daily cap (misc-p2-04). Best-effort — see reloadAutoApproveLedger.
    // Re-run (with the threshold) once the profile store loads; see the config effect.
    reloadAutoApproveLedger()
    AsyncStorage.getItem('walletSettings').then(v => {
      if (v) setSettings(prev => ({ ...prev, ...JSON.parse(v) }))
    })
  }, [])

  const { getItem, setItem, getMnemonic, getRecoveredKey, deleteAllWalletKeys, secretsReady } = useLocalStorage()

  const {
    isFocused,
    onFocusRequested,
    onFocusRelinquished,
    setBasketAccessModalOpen,
    setCertificateAccessModalOpen,
    setProtocolAccessModalOpen,
    setSpendingAuthorizationModalOpen
  } = useContext(UserContext)

  // A prompt raised for a connected site while the app is in the background must pull the user to
  // the sheet; the bridge decides whether that applies (live binding of this originator, not active).
  const notePromptRaised = useCallback((item: unknown) => {
    const originator = (item as { originator?: unknown } | null)?.originator
    if (typeof originator === 'string') notifyPromptRaised(originator)
  }, [])
  const focusOpts = { isFocused, onFocusRequested, onFocusRelinquished, onEnqueue: notePromptRaised }

  const basketQueue = usePermissionQueue<BasketAccessRequest>({
    ...focusOpts,
    openModal: setBasketAccessModalOpen
  })
  const certificateQueue = usePermissionQueue<CertificateAccessRequest>({
    ...focusOpts,
    openModal: setCertificateAccessModalOpen
  })
  const protocolQueue = usePermissionQueue<ProtocolAccessRequest>({
    ...focusOpts,
    openModal: setProtocolAccessModalOpen
  })
  const spendingQueue = usePermissionQueue<SpendingRequest>({
    ...focusOpts,
    openModal: setSpendingAuthorizationModalOpen
  })
  // Shown by the permission sheet whenever it has a head, like BTMS/Mandala.
  const groupQueue = usePermissionQueue<GroupPermissionRequest>(focusOpts)
  const btmsQueue = usePermissionQueue<BtmsRequest>(focusOpts)

  const advanceBtmsQueue = useCallback(
    (approved: boolean) => {
      btmsQueue.advance(head => head.resolve(approved))
    },
    [btmsQueue.advance]
  )

  const btmsPromptHandler = useCallback(
    (originator: string, message: string): Promise<boolean> => {
      return new Promise<boolean>(resolve => {
        btmsQueue.enqueue({ originator, message, resolve })
      })
    },
    [btmsQueue.enqueue]
  )

  // Same usePermissionQueue pattern as BTMS above — a separate queue so a
  // pending BTMS prompt and a pending Mandala prompt never resolve each
  // other's promise.
  const mandalaQueue = usePermissionQueue<MandalaRequest>(focusOpts)

  const advanceMandalaQueue = useCallback(
    (approved: boolean) => {
      mandalaQueue.advance(head => head.resolve(approved))
    },
    [mandalaQueue.advance]
  )

  const mandalaPromptHandler = useCallback(
    (originator: string, message: string): Promise<boolean> => {
      return new Promise<boolean>(resolve => {
        mandalaQueue.enqueue({ originator, message, resolve })
      })
    },
    [mandalaQueue.enqueue]
  )

  // The five manager-backed queues answer by identity: with a requestID only
  // that item is removed, and nothing if it is no longer queued (a withdrawal
  // emptied the queue while the user's answer was on its way).
  const advanceBasketQueue = useCallback(
    (requestID?: string) => basketQueue.advance(undefined, requestID),
    [basketQueue.advance]
  )
  const advanceCertificateQueue = useCallback(
    (requestID?: string) => certificateQueue.advance(undefined, requestID),
    [certificateQueue.advance]
  )
  const advanceProtocolQueue = useCallback(
    (requestID?: string) => protocolQueue.advance(undefined, requestID),
    [protocolQueue.advance]
  )
  const advanceSpendingQueue = useCallback(
    (requestID?: string) => spendingQueue.advance(undefined, requestID),
    [spendingQueue.advance]
  )
  const advanceGroupQueue = useCallback(
    (requestID?: string) => groupQueue.advance(undefined, requestID),
    [groupQueue.advance]
  )

  const promptWithdrawalsRef = useRef(new Set<() => void>())
  const registerPromptWithdrawal = useCallback((clear: () => void) => {
    promptWithdrawalsRef.current.add(clear)
    return () => {
      promptWithdrawalsRef.current.delete(clear)
    }
  }, [])
  const withdrawPrompts = useCallback(
    (oldManagers: SigningPolicyPermissionsManager[]) => {
      withdrawPromptsFrom(oldManagers, {
        managerQueues: [basketQueue, certificateQueue, protocolQueue, spendingQueue, groupQueue],
        tokenQueues: [btmsQueue, mandalaQueue],
        others: [...promptWithdrawalsRef.current]
      })
    },
    [
      basketQueue.clear,
      certificateQueue.clear,
      protocolQueue.clear,
      spendingQueue.clear,
      groupQueue.clear,
      btmsQueue.clear,
      mandalaQueue.clear
    ]
  )
  // Teardown paths are declared far from here and must not re-create on every
  // queue change, so they reach the current function through a ref.
  const withdrawPromptsRef = useRef(withdrawPrompts)
  withdrawPromptsRef.current = withdrawPrompts
  /** Withdraws the prompts of the managers currently published, before the
   * wallet they belong to is torn down. */
  const withdrawCurrentPrompts = useCallback(() => {
    const { signingPermissionsManager, unverifiedSigningPermissionsManager } = managersRef.current
    withdrawPromptsRef.current(
      [signingPermissionsManager, unverifiedSigningPermissionsManager].filter(
        (m): m is SigningPolicyPermissionsManager => m !== undefined
      )
    )
  }, [])

  const updateSettings = useCallback(
    async (newSettings: WalletSettings) => {
      setSettings(newSettings)
      AsyncStorage.setItem('walletSettings', JSON.stringify(newSettings))
    },
    [managers.settingsManager]
  )

  const basketAccessCallback = useCallback(
    (
      incomingRequest: PermissionRequest & {
        requestID: string
        basket?: string
        originator: string
        reason?: string
        renewal?: boolean
      },
      manager?: SigningPolicyPermissionsManager
    ) => {
      if (incomingRequest?.requestID) {
        basketQueue.enqueue({
          requestID: incomingRequest.requestID,
          basket: incomingRequest.basket,
          originator: incomingRequest.originator,
          reason: incomingRequest.reason,
          renewal: incomingRequest.renewal,
          manager
        })
      }
    },
    [basketQueue.enqueue]
  )

  const certificateAccessCallback = useCallback(
    (
      incomingRequest: PermissionRequest & {
        requestID: string
        certificate?: {
          certType?: string
          fields?: string[]
          verifier?: string
        }
        originator: string
        reason?: string
        renewal?: boolean
      },
      manager?: SigningPolicyPermissionsManager
    ) => {
      if (incomingRequest?.requestID) {
        const certificate = incomingRequest.certificate as any
        certificateQueue.enqueue({
          requestID: incomingRequest.requestID,
          originator: incomingRequest.originator,
          verifierPublicKey: certificate?.verifier || '',
          certificateType: certificate?.certType || '',
          fieldsArray: certificate?.fields || [],
          description: incomingRequest.reason,
          renewal: incomingRequest.renewal,
          manager
        } as any)
      }
    },
    [certificateQueue.enqueue]
  )

  const protocolPermissionCallback = useCallback(
    (args: PermissionRequest & { requestID: string }, manager?: SigningPolicyPermissionsManager): Promise<void> => {
      const { requestID, counterparty, originator, reason, renewal, protocolID } = args
      const keyID = (args as { keyID?: unknown }).keyID
      if (!requestID || !protocolID) return Promise.resolve()

      const [protocolSecurityLevel, protocolNameString] = protocolID

      let permissionType: PermissionType = 'protocol'
      if (protocolNameString === 'identity resolution') permissionType = 'identity'
      else if (renewal) permissionType = 'renewal'
      else if (protocolNameString.includes('basket')) permissionType = 'basket'

      protocolQueue.enqueue({
        requestID,
        protocolSecurityLevel,
        protocolID: protocolNameString,
        counterparty,
        keyID: typeof keyID === 'string' ? keyID : undefined,
        originator,
        description: reason,
        renewal,
        type: permissionType,
        manager
      })
      return Promise.resolve()
    },
    [protocolQueue.enqueue]
  )

  const spendingAuthorizationCallback = useCallback(
    async (
      args: PermissionRequest & { requestID: string },
      manager?: SigningPolicyPermissionsManager
    ): Promise<void> => {
      // Auto-approve small transactions if within threshold, per-originator
      // cooldown, and the global rolling 24h cap (misc-p2-04) — accounting
      // lives in autoApprovePolicy.ts. Read the persisted threshold fresh on
      // every request so a change made in wallet-config takes effect
      // immediately (the mount-time ref read alone left the old value live
      // until app restart — felt like auto-approve was "stuck on").
      // The flow itself (including what a withdrawal during that read means)
      // is handleSpendingPrompt's.
      await handleSpendingPrompt<SpendingRequest>(args as never, manager, {
        loadThreshold: async () => {
          try {
            const stored = await AsyncStorage.getItem(profileScopedKey(AUTO_APPROVE_STORAGE_KEY))
            // Unset means this profile never chose one: the default, never another profile's.
            autoApproveThresholdRef.current = stored !== null ? Number(stored) || 0 : DEFAULT_AUTO_APPROVE_THRESHOLD
          } catch {}
        },
        decide: (originator, satoshis) => {
          autoApproveThresholdSnapshot = autoApproveThresholdRef.current
          return autoApprovePolicy.shouldAutoApprove({ originator, satoshis })
        },
        recordAutoApproved: (originator, satoshis) => {
          autoApprovePolicy.record({ originator, satoshis, at: Date.now() })
          persistAutoApproveLedger()
        },
        enqueue: spendingQueue.enqueue,
        currentManager: () => managersRef.current.signingPermissionsManager
      })
    },
    [spendingQueue.enqueue]
  )

  const groupedPermissionCallback = useCallback(
    async (args: GroupPermissionRequest, manager?: SigningPolicyPermissionsManager): Promise<void> => {
      const { requestID, originator, permissions } = args ?? ({} as GroupPermissionRequest)
      if (!requestID || !permissions) return
      const limit = await groupSpendingLimit()
      groupQueue.enqueue({ requestID, originator, permissions: clampGroupSpending(permissions, limit), manager })
    },
    [groupQueue.enqueue]
  )

  // ---- WAB + network + storage configuration ----
  const [selectedMethod, setSelectedMethod] = useState<string>('')
  const [selectedNetwork, setSelectedNetwork] = useState<AppChain>(e2eSafeChain(DEFAULT_CHAIN))
  /**
   * The network a build should use, readable without a closure.
   *
   * `buildWallet` runs inside a SimpleWalletManager callback that a render
   * captured, and a build in flight when the user switches keeps the network
   * that render saw: after switching back to mainnet the app rebuilt TESTNET
   * and published it, leaving a mainnet label over a testnet wallet. The state
   * is what the UI renders; this ref is what the build reads.
   */
  const selectedNetworkRef = useRef<AppChain>(e2eSafeChain(DEFAULT_CHAIN))
  selectedNetworkRef.current = selectedNetwork
  const [selectedStorageUrl, setSelectedStorageUrl] = useState<string>(DEFAULT_STORAGE_URL)
  // Wallet profiles (one mnemonic, many wallets). The store is module state so
  // key builders can read it synchronously; this subscribes the provider to it.
  const profilesState = useProfiles()
  const [profilesSupported, setProfilesSupported] = useState(false)
  /** Bumped to make the auto-build effect run again when nothing it otherwise
   * watches changes — a profile switch away from a failed build on the same
   * network leaves configStatus, walletBuilt and the network all as they were. */
  const [autoBuildRequest, setAutoBuildRequest] = useState(0)
  /** Single flight for profile switches. While set, the auto-build effect holds
   * off: teardown flips walletBuilt, and a build started before the new profile
   * and its network are in place would build the wrong wallet. */
  const profileTransitionRef = useRef(false)
  /** A whole switch or add, from the tap until its build lands (see runProfileTransition). */
  const switchInFlightRef = useRef(false)
  /**
   * Set while the code that started a build has its own fallback and reports a
   * failure itself (a network or profile switch, or a cold start falling back to
   * another network): the build's generic failure toast would be a second
   * message for one event, and no other fallback may act on it. Each owner
   * holds its own token and releases only that, so a later owner keeps its
   * claim when an earlier one finishes.
   */
  const buildFailureReportedRef = useRef<object | null>(null)
  /** Set by buildWallet when it throws; cleared by whoever starts a build and judges its outcome. */
  const buildThrewRef = useRef(false)
  /** Tell the user `network` could not be opened. A ref: the auto-build effect must not re-run on a new toast or t. */
  const reportNetworkFailedRef = useRef<(network: AppChain) => void>(() => {})
  reportNetworkFailedRef.current = network =>
    onToast?.(t('profile_switch_failed', { profile: t(NETWORK_LABEL_KEYS[network]) }), { type: 'error' })
  const [switchingProfile, setSwitchingProfile] = useState(false)
  /** The profile a removal is working on, for the cover's label; null the rest of the time. */
  const [removingProfile, setRemovingProfile] = useState<number | null>(null)

  // Flag that indicates configuration is complete. For returning users,
  // if a snapshot exists we auto-mark configComplete.
  const [configStatus, setConfigStatus] = useState<ConfigStatus>('initial')

  const finalizeConfig = useCallback((wabConfig: WABConfig): boolean => {
    const { method, network, storageUrl } = wabConfig
    if (!isAppChain(network)) {
      console.error('Network selection is required')
      return false
    }
    const chain = e2eSafeChain(network)
    setSelectedMethod(method || 'mnemonic')
    setSelectedNetwork(chain)
    setSelectedStorageUrl(storageUrl || 'local')
    setConfigStatus('configured')
    return true
  }, [])

  /** Re-read the active profile's in-memory device state: the auto-approve
   * threshold and ledger, the avatar and the paired connections. At startup and
   * after every switch — each was read at import or mount time for whichever
   * profile was active then, and none may carry over to another profile. */
  const reloadProfileCaches = useCallback(
    () =>
      Promise.all([
        reloadAutoApproveLedger(),
        loadUserAvatarIcon(),
        connectionStore.reload(),
        AsyncStorage.getItem(profileScopedKey(AUTO_APPROVE_STORAGE_KEY))
          .then(v => {
            autoApproveThresholdRef.current = v !== null ? Number(v) || 0 : DEFAULT_AUTO_APPROVE_THRESHOLD
          })
          .catch(() => {})
      ]).then(() => undefined),
    []
  )

  // Auto-configure on first launch: if no stored config, set defaults
  useEffect(() => {
    ;(async () => {
      if (configStatus !== 'initial') return
      // The active profile picks the network, keys and database, so it must be in
      // memory before anything builds. Per-profile caches that were read at import
      // or mount time (before this resolved) are re-read for the profile it names.
      // begun at startup if the app prewarmed (core/context/startupPrewarm)
      const warm = takeStartupConfig()
      await (warm ? warm.profiles : loadProfiles())
      // A removal that stopped between its tombstone and its purge (a crash, a
      // locked store) still has its history on disk: purge it again. Idempotent,
      // best effort, and never in the way of startup.
      void purgeRemovedProfiles(getProfilesState().profiles, profilePurgeIo).catch(() => {})
      await reloadProfileCaches()
      const storedConfig = warm ? await warm.config : await getItem('finalConfig')
      if (storedConfig) {
        try {
          const config = JSON.parse(storedConfig)
          // The network lives on the active profile, not in finalConfig.
          finalizeConfig({ ...config, network: getActiveProfile().network })
        } catch {
          finalizeConfig({
            wabUrl: 'noWAB',
            method: 'mnemonic',
            network: getActiveProfile().network,
            storageUrl: 'local'
          })
          await setItem(
            'finalConfig',
            JSON.stringify({
              wabUrl: 'noWAB',
              method: 'mnemonic',
              network: e2eSafeChain(DEFAULT_CHAIN),
              storageUrl: 'local'
            })
          )
        }
      } else {
        // First launch: auto-configure with defaults
        finalizeConfig({
          wabUrl: 'noWAB',
          method: 'mnemonic',
          network: getActiveProfile().network,
          storageUrl: 'local'
        })
        await setItem(
          'finalConfig',
          JSON.stringify({
            wabUrl: 'noWAB',
            method: 'mnemonic',
            network: e2eSafeChain(DEFAULT_CHAIN),
            storageUrl: 'local'
          })
        )
      }
    })()
  }, [configStatus]) // Re-run whenever configStatus resets to 'initial' (e.g. after logout)

  // Shared by buildWallet's background init and the reconnect top-up effect,
  // both of which sync the same store — see headerSyncInFlightRef above.
  const runHeaderSync = useCallback(
    async (
      store: HeaderStore,
      client: HeaderSource,
      shouldStop?: () => boolean
    ): Promise<{ added: number; tipHeight: number; presentHeight: number } | undefined> => {
      if (headerSyncInFlightRef.current) return undefined
      headerSyncInFlightRef.current = true
      try {
        return await syncHeaders({ store, client, shouldStop })
      } finally {
        headerSyncInFlightRef.current = false
      }
    },
    []
  )

  // Build wallet function
  const buildWallet = useCallback(
    async (primaryKey: number[], privilegedKeyManager: PrivilegedKeyManager): Promise<any> => {
      // Captured before anything is opened: everything this build publishes is
      // conditional on the app still wanting THIS build by the time it gets there.
      const buildToken = buildGenRef.current.current()
      const stillWanted = () => buildGenRef.current.isCurrent(buildToken)
      // The profile this build belongs to. A switch bumps the build generation,
      // so a build that outlives its profile never reaches the record below.
      const profileIndex = getActiveProfileIndex()
      // The other profiles' push keys, taken now: they were set for THIS build
      // by buildWalletFromMnemonic, and a later build must not inherit them.
      const pushOtherProfileKeys = pushOtherProfileKeysRef.current
      pushOtherProfileKeysRef.current = []
      // Taken now for the same reason: set for THIS build, never inherited by a later one.
      const backupKey = backupKeyRef.current
      backupKeyRef.current = undefined
      try {
        logWithTimestamp(F, 'Building wallet')
        const newManagers = {} as any
        // Deliberately the ref, not the state: see selectedNetworkRef.
        const chain = selectedNetworkRef.current
        // Mandala runs on exactly the chains the host stated endpoints for
        // (currently testnet only, see app/_layout.tsx): an overlay URL with no
        // verifiable identity key is an overlay whose admissions nothing can
        // check, so a partial entry reads as no entry at all (see toolboxConfig).
        const mandalaEndpoints = getMandalaEndpoints(chain)
        // Toolbox chain id ('teratest' -> 'ttn'). App keeps 'teratest' for AsyncStorage keys / env / UI.
        const walletChain = toWalletChain(chain)
        const network = NETWORKS[chain]
        // The backup log's network name. Distinct from walletChain ('ttn' for teratest):
        // the backup derivation is frozen on the app-level names.
        const backupChain: BackupChain = chain
        // See getBackupPseudonym's own docs: this is what lets Wallet Check scope its
        // cursor lookup to THIS identity without the primary key itself leaving this scope.
        backupIdentityRef.current = { chain: backupChain, pseudonym: backupPseudonym(primaryKey, backupChain) }
        // The same fact that decides below whether this wallet pushes a backup at all.
        setSeedOfLastBuild(backupKey != null)
        const keyDeriver = new KeyDeriver(new PrivateKey(primaryKey))
        const storageManager = new WalletStorageManager(keyDeriver.identityKey)
        const signer = new WalletSigner(walletChain, keyDeriver, storageManager)

        const bsvExchangeRate = await getExchangeRate()
        // Derived from PRIVATE key material (misc-p2-06) — was previously the
        // first 32 chars of the PUBLIC identityKey, which any past
        // counterparty can already reconstruct. See callbackToken.ts.
        const callbackToken = deriveCallbackToken(keyDeriver)

        // XR-106: the token half is SecureStore-backed (getArcApiToken also
        // migrates away any plaintext value a pre-fix build left in
        // AsyncStorage under this same key) — only the URL, which is not a
        // credential, still lives in plain AsyncStorage.
        const [arcUrlOverride, arcApiTokenOverride] = await Promise.all([
          AsyncStorage.getItem(profileScopedKey(arcUrlStorageKey(chain))),
          getArcApiToken(chain)
        ])

        // The remote client the wrapper delegates to. Built here rather than
        // inside createServiceOptions so the same instance is both the fallback
        // for root misses and the source for header sync. chaintracksUrlFor is
        // the single source of truth for these URLs — createServiceOptions
        // calls the same function, so there is exactly one table to edit.
        const remoteChaintracks = new ChaintracksServiceClient(walletChain, chaintracksUrlFor(chain))
        const offlineChaintracks = new OfflineFirstChaintracks(remoteChaintracks, getOnline, walletChain)
        offlineChaintracksRef.current = offlineChaintracks

        // Passing offlineChaintracks here does two things, and createServices
        // does both so they cannot come apart: it becomes options.chaintracks
        // (header sync and root misses read it), and it is installed as the
        // chain tracker. Without the second, Services.getChainTracker() wraps
        // options.chaintracks in ChaintracksChainTracker, whose
        // isValidRootForHeight calls findHeaderForHeight rather than the
        // client's own — bypassing the store-first lookup entirely and leaving
        // offline verification dead with nothing to say so. See
        // installOfflineChainTracker's doc comment for the full story.
        const { services, serviceOptions } = createServices(
          chain,
          callbackToken,
          bsvExchangeRate,
          arcUrlOverride || undefined,
          arcApiTokenOverride || undefined,
          offlineChaintracks
        )

        // Replace all default broadcast providers with EF/rawtx-only services.
        // Order: BSV Broadcaster → GorillaPool → WoC → Bitails. UntilSuccess stops at first success.
        // Each fallback is registered only where NETWORKS says it serves the
        // network: GorillaPool on main + test, WhatsOnChain where
        // one exists, Bitails on main + test.
        // 'ArcadeBeef' is the toolbox's own Arcade broadcaster, registered
        // because serviceOptions now carries arcadeUrl (needed for Arcade-first
        // proofs and SSE). Our createArcadeBroadcastService replaces it here so
        // the same tx is not posted to Arcade twice with two header sets.
        registerBroadcastProviders(
          services,
          network,
          serviceOptions.arcUrl!,
          callbackToken,
          serviceOptions.whatsOnChainApiKey,
          (services as any).bitails
        )

        // Replace WoC getMerklePath with BUMP endpoint — no TSC→BUMP conversion needed.
        // The toolbox's 'Arcade' provider stays where Services put it: first.
        // Every tx this wallet sends goes through Arcade, so GET /tx/{txid}
        // there is the one lookup that can answer as soon as it is mined. WoC
        // BUMP and Bitails are re-added after it as fallbacks, in that order.
        const wocApiKey = serviceOptions.whatsOnChainApiKey
        const chaintracksClient = serviceOptions.chaintracks as any
        const getMerklePathSvc = (services as any).getMerklePathServices
        const bitailsGetMerklePath = (services as any).bitails?.getMerklePath?.bind((services as any).bitails)
        getMerklePathSvc.remove('WhatsOnChain')
        getMerklePathSvc.remove('Bitails')
        const wocBumpBase = network.woc ? `${network.woc.apiBase}/v1/bsv/${network.woc.segment}` : undefined
        if (wocBumpBase) {
          getMerklePathSvc.add({
            name: 'WhatsOnChain',
            service: async (txid: string): Promise<any> => {
              const r: any = { name: 'WhatsOnChain', notes: [] }
              try {
                const headers: Record<string, string> = {}
                if (wocApiKey) headers['woc-api-key'] = wocApiKey
                const res = await wocLimitedFetch(`${wocBumpBase}/tx/${txid}/proof/bump`, { headers })
                if (res.status === 404) {
                  r.notes.push({ what: 'getMerklePathNoData', when: new Date().toISOString() })
                  return r
                }
                if (!res.ok) {
                  r.notes.push({
                    what: 'getMerklePathBadStatus',
                    httpStatus: res.status,
                    when: new Date().toISOString()
                  })
                  return r
                }
                const bumpHex = (await res.text()).trim()
                r.merklePath = MerklePath.fromHex(bumpHex)
                const height = r.merklePath.blockHeight
                const header = await chaintracksClient.findHeaderForHeight(height)
                if (header) r.header = { ...header, height }
                r.notes.push({ what: 'getMerklePathSuccess', when: new Date().toISOString() })
              } catch (eu: any) {
                r.error = eu
                r.notes.push({ what: 'getMerklePathError', description: eu?.message, when: new Date().toISOString() })
              }
              return r
            }
          })
        }
        if (bitailsGetMerklePath && network.bitails) {
          getMerklePathSvc.add({ name: 'Bitails', service: bitailsGetMerklePath })
        }

        const wallet = new Wallet(signer, services, undefined, privilegedKeyManager)
        // Names the host's own originator, once, from trusted host code. The
        // wallet toolbox then sets `isAdminOriginator` on the createAction
        // arguments it hands to storage, from the originator WalletClient
        // supplied, so external action fields cannot manufacture it.
        wallet.setAdminOriginator(adminOriginator)

        // Every write to the transaction/output tables refreshes the money on
        // screen immediately. The monitor's onTransactionStatusChanged only
        // fires for transitions it OBSERVES (SSE events, proof checks), so a
        // payment we just signed or funds we just internalized would otherwise
        // sit behind a 30s cache TTL until the network told us about it.
        //
        // Wrapped on the Wallet itself — below the permissions manager and
        // below every originator — so one hook covers in-app payments, vault
        // transfers, and BRC-100 calls coming out of a page's WebView alike.
        for (const method of [
          'createAction',
          'signAction',
          'internalizeAction',
          'abortAction',
          'relinquishOutput'
        ] as const) {
          const original = (wallet as any)[method]
          if (typeof original !== 'function') continue
          const bound = original.bind(wallet)
          ;(wallet as any)[method] = async (...callArgs: any[]) => {
            const result = await bound(...callArgs)
            noteLedgerChanged()
            return result
          }
        }

        // Set default settings including "Who I Am" certifier before first get().
        // config is private in the type declarations but settable at runtime.
        ;(wallet.settingsManager as any).config = { defaultSettings: DEFAULT_SETTINGS }
        newManagers.settingsManager = wallet.settingsManager

        // Use user-selected storage provider
        // Check if user selected local storage
        let phoneStorage: StorageExpoSQLite | undefined
        if (selectedStorageUrl === 'local') {
          console.log('[WalletContext] Using local SQLite storage')

          const identityKey = keyDeriver.identityKey
          const keySuffix = identityKey.slice(-8)
          const chainStr = backupChain

          // ── Select the best database file from the registry ──
          let knownDbs = await getRegisteredDbs(keySuffix, chainStr)

          // Whether THIS build attempt is the one that created selectedDb below, as
          // opposed to reselecting a file that already existed before this attempt
          // started (an already-onboarded identity's real database, or a legacy file
          // discovered on disk). Only true in the "fresh user" branch — see its use at
          // the restore-failure cleanup further down (XR-017 review follow-up).
          let dbWasFreshlyCreatedThisAttempt = false
          // A pre-registry database file was found for this chain: an existing local
          // wallet, which a pending restore must never replay over.
          let adoptedLegacyDb = false

          if (knownDbs.length === 0) {
            // First launch after update or fresh user.
            // Probe for a legacy (no-timestamp) database file.
            const legacyName = `wallet-${keySuffix}-${chainStr}net.db`
            const hasLegacy = await probeForLegacyDb(legacyName)
            if (hasLegacy) {
              await registerDb(keySuffix, chainStr, legacyName)
              knownDbs = [legacyName]
              adoptedLegacyDb = true
              console.log(`[WalletContext] Registered legacy DB: ${legacyName}`)
            } else {
              // Fresh user — create a timestamped database
              const ts = Math.floor(Date.now() / 1000)
              const newName = `wallet-${keySuffix}-${chainStr}net-${ts}.db`
              await registerDb(keySuffix, chainStr, newName)
              knownDbs = [newName]
              dbWasFreshlyCreatedThisAttempt = true
              console.log(`[WalletContext] Created new timestamped DB: ${newName}`)
            }
          }

          const selectedDb = selectLatestDb(knownDbs)
          console.log(`[WalletContext] Selected DB: ${selectedDb} (from ${knownDbs.length} registered)`)

          phoneStorage = new StorageExpoSQLite({
            ...StorageProvider.createStorageBaseOptions(walletChain),
            feeModel: { model: 'sat/kb', value: 100 },
            identityKey,
            databaseName: selectedDb,
            // An unreachable chain service must not let an abort of a noSend
            // transaction release its inputs: retry the chain check instead.
            refuseOfflineNosendAbort: true
          })
          phoneStorage.setServices(services)
          // Lets the createAction input backstop tell a site's own earlier
          // actions from the admin's (see validateResolvedActionInput).
          phoneStorage.setVaultAdminOriginator(adminOriginator)
          await phoneStorage.migrate('bsv-wallet', identityKey)

          console.log('[WalletContext] Local SQLite storage initialized successfully')

          // ── Restore ─────────────────────────────────────────────────────────
          //
          // Deliberately HERE: the database is migrated and empty, nothing has been
          // published to the app yet, and the monitor (with its backup push task) does
          // not exist — so this device cannot have written a log of its own that the
          // restore would then pick as the newest. See utils/backup/restoreOnImport.ts.
          //
          // Two triggers. An import asks for it (restoreIntentRef) on the network it
          // runs on. And each network a profile still has pending (see
          // ProfileRecord.restorePending) replays the first time this device builds
          // the profile there: the networks an import did not run on, those a
          // discovered profile was found backed up on, and every network of an added
          // profile. A wallet created on this device has nothing pending, so it never
          // asks the backup server. An import leaves out every network that already
          // has a local database, and a pre-registry (legacy) file is settled, not
          // replayed. A pending network that does have a database is normally the one
          // its own interrupted replay created. The exception: the profile store can be
          // reset (a replacing import) while the database registry survives, so after
          // a re-import of the original seed, discovery or Add profile can mark a
          // profile's network pending over a database that was in use. That replay
          // is the same as re-importing a seed over its own wallet: wallet records
          // and contacts merge by identity (newer wins), while three app-data rows
          // (pending local payments, outbox, issued receive dates) are written over
          // with the backup's snapshot.
          //
          // A failure throws, which aborts the whole build: the import screen reports it
          // and lets the user retry or continue without history, and a network switch
          // returns to the network it came from. Presenting a half-replayed database as
          // a working wallet is the one outcome to avoid.
          const pendingOf = () => getProfilesState().profiles[profileIndex]?.restorePending ?? []
          /** This network's restore has run, or must not: it is no longer pending. */
          const settleRestore = async () => {
            if (pendingOf().includes(chainStr)) {
              await updateProfile(profileIndex, { restorePending: pendingOf().filter(c => c !== chainStr) })
            }
          }
          const restoreRequested = restoreIntentRef.current
          const restorePending = pendingOf().includes(chainStr) && !adoptedLegacyDb
          if (adoptedLegacyDb) await settleRestore()
          if (restoreRequested) {
            // An import: the other networks restore when they are first built, except
            // one that already has a local wallet.
            const others: BackupChain[] = []
            for (const c of BACKUP_CHAINS) {
              if (c !== chainStr && (await getRegisteredDbs(keySuffix, c)).length === 0) others.push(c)
            }
            await updateProfile(profileIndex, { restorePending: [...pendingOf(), ...others] })
          }

          let localStorageAdded = false
          const addLocalStorage = async () => {
            if (localStorageAdded) return
            await storageManager.addWalletStorageProvider(phoneStorage as any)
            localStorageAdded = true
          }

          if (restoreRequested || restorePending) {
            restoreIntentRef.current = false
            setBackupRestore({ phase: 'checking', chunks: 0, total: 0 })
            try {
              const restored = await restoreOnImport({
                storage: phoneStorage,
                primaryKey,
                backupKey,
                chain: chainStr,
                identityKey,
                baseUrl: getBackupUrl(),
                onProgress: (chunks, total) => setBackupRestore({ phase: 'restoring', chunks, total }),
                onActivity: () => {
                  restoreActivityRef.current++
                },
                // reviewSpendableOutputs talks to Services through the Wallet, which
                // needs this storage attached first. Attach here (idempotent with the
                // call below) so the post-restore pass actually sees the replayed coins.
                validateRestoredCoins: async () => {
                  await addLocalStorage()
                  try {
                    await wallet.reviewSpendableOutputs(false, true)
                  } catch (error) {
                    // The replay above is complete. This review is a best-effort
                    // spendability pass: when it cannot finish (an inconclusive
                    // provider, a lookup outage, anything) the toolbox has changed
                    // nothing, and the monitor and Check Wallet in Settings rerun it.
                    // A restore must never be lost to it, so give the user everything
                    // that was recovered and only log.
                    console.warn('[WalletContext] Post-restore coin review did not finish; kept restore:', error)
                  }
                }
              })
              console.log(
                `[WalletContext] backup restore · restored=${String(restored.restored)} · ` +
                  `chunks=${restored.chunks} · reason=${restored.reason ?? 'none'}`
              )
              await settleRestore()
              // See P1-backup-incomplete-generation: restoreOnImport.pickTarget falls back to
              // an unverified (no seal) target rather than blocking the import, so this is a
              // warning rather than a thrown error — but it must not pass silently, since the
              // replayed generation could be a partial mid-rotation snapshot. The screens
              // that drive `recoverWallet` surface this to the user directly (restoreUnverified
              // in ui/recoveryPrompts.ts); this warn is the equivalent for the import flow,
              // which has no such prompt.
              if (restored.restored && restored.verified === false) {
                console.warn(
                  `[backup] restore completed but could not be verified as a complete ` +
                    `generation · deviceId=${String(restored.deviceId)} · generation=${String(restored.generation)}`
                )
              }
              setBackupRestore(
                restored.restored
                  ? {
                      phase: 'restored',
                      chunks: restored.chunks,
                      total: restored.chunks,
                      verified: restored.verified
                    }
                  : { phase: 'no-backup', chunks: 0, total: 0, reason: restored.reason ?? 'no-backup' }
              )
            } catch (e: any) {
              const message = e instanceof Error ? e.message : String(e)
              console.error('[WalletContext] backup restore failed:', message)
              setBackupRestore({ phase: 'failed', chunks: 0, total: 0, error: message })
              // This storage was never published to the app. Release its
              // connection before a retry opens the same database again.
              try {
                await phoneStorage.destroy()
              } catch {}
              // restoreOnImport's precondition is that the database is freshly migrated
              // and still empty of real data — but that is only actually guaranteed when
              // THIS attempt is the one that just created selectedDb (dbWasFreshlyCreated
              // ThisAttempt). rebuildWallet({restoreFromBackup:true}) takes this same path
              // to "recover over an already-onboarded wallet" (see restoreWallet.ts), and
              // recoverWallet.ts's confirmReplace does not check whether the newly
              // supplied secret differs from the one already active — so selectedDb can
              // instead be a pre-existing, already-registered database (this identity's
              // real, live wallet, or a legacy file just discovered on disk) that this
              // attempt only SELECTED, never created. Deleting that on a restore failure
              // would destroy locally-cached change-output/BRC-29 metadata the seed cannot
              // reconstruct (see XR-017 review follow-up). Only ever discard a database
              // this exact attempt created: a later build that skips another replay
              // (recoverWallet's "skip", or any future restoreFromBackup:false call) would
              // otherwise reselect this SAME partially replayed file via selectLatestDb and
              // publish it as a working wallet. Both steps are best-effort cleanup: the
              // ORIGINAL restore failure above is what must reach the caller, not a failure
              // to tidy up after it.
              if (dbWasFreshlyCreatedThisAttempt) {
                try {
                  await unregisterDb(keySuffix, chainStr, selectedDb)
                } catch {}
                try {
                  await SQLite.deleteDatabaseAsync(selectedDb)
                } catch {}
              }
              throw e
            }
          }

          // A switch landed while this build was opening its database. Publishing
          // now would put the old chain's storage under the new chain's wallet.
          if (!stillWanted()) {
            logWithTimestamp(F, 'Discarding a build the network switch overtook')
            try {
              await phoneStorage.destroy()
            } catch {}
            return null
          }
          setStorage(phoneStorage)

          // addWalletStorageProvider calls makeAvailable internally
          try {
            await addLocalStorage()
            console.log('[WalletContext] Local storage provider added to wallet')
          } catch (error) {
            console.error('[WalletContext] Failed to add local storage provider:', error)
          }

          // A raw database import (ui/importDatabases.ts) armed this instead of
          // restoreIntentRef: the imported database is already a complete local
          // copy, so there is nothing to replay, but it never ran the same
          // spendability reconciliation an encrypted restore runs above before
          // its balance is trusted and displayed (XR-079).
          if (reviewImportedCoinsRef.current) {
            reviewImportedCoinsRef.current = false
            try {
              await wallet.reviewSpendableOutputs(false, true)
            } catch (error) {
              console.error('[WalletContext] Post-import reconciliation failed:', error)
            }
          }

          try {
            const auth = await storageManager.getAuth()
            setWalletUserId(auth.userId ?? null)
          } catch {
            // Scoping is a filter, not a gate: with no id the queue reads fall
            // back to unscoped, which is today's behaviour.
            setWalletUserId(null)
          }

          // Hand `@bsv/mandala` this deployment's endpoints and a DURABLE
          // journal store — before any lib call can run.
          //
          // The storage adapter is the load-bearing half. The lib's journals
          // are its recovery contract: an overlay-accepted, not-yet-broadcast
          // transaction is recoverable only because the 'accepted' entry
          // outlives the process that wrote it. React Native has no
          // localStorage, so a host that injects nothing here gets a
          // process-lifetime Map — i.e. no crash recovery at all — and the
          // failure is silent. See lib/src/storage.ts.
          //
          // Token custody is no longer the lib's: value outputs live in the
          // color module's `p color <assetTag>` baskets (registered below), so
          // no basket is configured here.
          if (mandalaEndpoints) {
            try {
              configureMandala({
                overlayUrl: mandalaEndpoints.overlayUrl,
                overlayIdentityKey: mandalaEndpoints.overlayIdentityKey,
                messageBoxUrl: mandalaEndpoints.messageBoxUrl,
                storage: createMandalaKvStorage(phoneStorage)
              })
            } catch (error) {
              console.error('[WalletContext] configureMandala failed:', error)
            }
          }
        }
        // TODO: Re-add remote storage support in future version

        // Create BTMS permission module, wiring in the prompt handler so that
        // "p btms" operations surface a UI modal rather than silently denying.
        // Both token-module prompt functions are tied to this build: once its
        // manager is retired (the wallet was replaced) they resolve false
        // without enqueueing. The manager below retires them with itself.
        const buildPrompts = guardTokenPromptHandlers({ btms: btmsPromptHandler, mandala: mandalaPromptHandler })
        const btmsModule = loadBtmsPermissionModule().createBtmsModule({ wallet, promptHandler: buildPrompts.btms })

        // The BRC-207 color module (plan 07 Task 10): all token custody and
        // evidence, registered below as `permissionModules.color`, so every
        // `p color` basket, label and protocol call — from any originator —
        // goes through it. Built over the UNDERLYING `wallet`, never the
        // manager: the module derives and signs on it directly.
        //
        // Only with endpoints AND this device's storage: the module's
        // evidence store is the wallet's key_value_store. Otherwise, and when
        // the build throws (a malformed overlay key or url), there is no
        // `color` key at all, so `p color` calls fail closed with
        // "Unsupported P-module scheme" (S5). The broadcast hold and the abort
        // refusal do not depend on the module: they key on the journal and on
        // `mandalaEndpoints`, so a missing module still holds every token tx.
        //
        // Consent goes through createColorAccessPolicy (W2): the wallet's own
        // screens are approved without a prompt, external originators queue on
        // the permission sheet. A fresh policy per build, so a read grant never
        // outlives the wallet that gave it.
        //
        // A previous build's module is disposed first (teardown normally has
        // already): two live modules would each hold selections and settle
        // latches over the same store.
        //
        // Only while this build is still the wanted one. A switch that
        // overtook it has already torn down and may have started the next
        // build, whose LIVE module the ref now holds: disposing that would
        // leave it routing `p color` calls that can never settle again. A
        // stale build touches neither the ref nor a module (it is discarded
        // before publishing, below). The check and the assignment are one
        // synchronous step, so no build can interleave between them.
        let colorModule: BuiltColorModule['module'] | undefined
        if (stillWanted()) {
          disposeColorModule(colorRef)
          if (mandalaEndpoints && phoneStorage) {
            try {
              colorRef.current = buildColorModule({
                wallet,
                endpoints: mandalaEndpoints,
                kv: phoneStorage,
                requestTokenAccess: createColorAccessPolicy({ adminOriginator, prompt: buildPrompts.mandala })
              })
            } catch (error) {
              console.error('[WalletContext] could not build the color module; p color calls will be refused:', error)
            }
          }
          colorModule = colorRef.current?.module
        }

        // The user's stored prompt policy for this profile (spec 6.5), authenticated by the admin
        // key. It applies from this build on; absent or not authentic means the defaults.
        const builtPolicy = resolvePermissionPolicy(
          await loadStoredPolicy(profileScopedKey(''), wallet as never, adminOriginator)
        )

        // Setup permissions with provided callbacks and BTMS module.
        const permissionsManager = new SigningPolicyPermissionsManager(wallet, adminOriginator, {
          differentiatePrivilegedOperations: true,
          // The prompt settings live in core/bridge/permissionPolicy.ts (default: exactly the
          // configuration this literal used to hold).
          ...builtPolicy.verified,
          permissionModules: colorModule ? { btms: btmsModule, color: colorModule } : { btms: btmsModule }
        } as any)

        permissionsManager.onRetire(buildPrompts.retire)

        const bindPromptCallbacks = (mgr: SigningPolicyPermissionsManager) => {
          // Bound per manager: each queue item records the manager that raised
          // it, and the sheet answers that one (see RaisedBy).
          if (protocolPermissionCallback) {
            mgr.bindCallback('onProtocolPermissionRequested', (args: any) => protocolPermissionCallback(args, mgr))
          }
          if (basketAccessCallback) {
            mgr.bindCallback('onBasketAccessRequested', (args: any) => basketAccessCallback(args, mgr))
          }
          if (spendingAuthorizationCallback) {
            mgr.bindCallback('onSpendingAuthorizationRequested', (args: any) =>
              spendingAuthorizationCallback(args, mgr)
            )
          }
          mgr.bindCallback('onGroupedPermissionRequested', ((args: any) => groupedPermissionCallback(args, mgr)) as any)
          if (certificateAccessCallback) {
            mgr.bindCallback('onCertificateAccessRequested', (args: any) => certificateAccessCallback(args, mgr))
          }
        }
        bindPromptCallbacks(permissionsManager)
        newManagers.signingPermissionsManager = permissionsManager

        // Publish one idempotently guarded manager for both trusted in-app
        // Vault calls and external WalletClient calls; external call sites may
        // safely apply guardVaultAccess again. The guard's admin-basket and
        // held-transaction checks are point lookups against this device's
        // SQLite storage; with no local storage those external calls are
        // refused rather than let through.
        //
        // `wrapAbortActionForSettlements` wraps the result-conforming manager
        // and guardVaultAccess is applied to ITS result (never the other way
        // around), so the published object stays the one the guard's own
        // re-wrap dedup recognises — several screens rely on that
        // (`guardVaultAccess(managers.permissionsManager, ADMIN_ORIGINATOR)`
        // again). It is the last line of defence for the 2026-09-15 incident —
        // an `abortAction` against a token payment the payee or the overlay
        // may already have releases inputs that are spent on chain. It reads
        // the `color_transfers` journal LATE, off `mandalaRef`, because the
        // runtime is built below this line and replaced on every rebuild.
        //
        // No createAction input wrapper sits here any more. The color module
        // is reached through `p color` plan labels and baskets, and a `p color`
        // input can only be unlocked through the module's signature-envelope
        // path (a bare digest under a `p color` key is refused, A.13), so a
        // spend that names no plan cannot move tokens around it.
        //
        // XR-034: `mandalaEndpoints` (above, static for this build) is the
        // guard's ONLY "token settlement provably not in use" signal — never
        // `mandalaRef.current`, whose `undefined` also covers a runtime that
        // threw or is mid-rebuild, both of which can leave real journal rows
        // unreadable rather than absent.
        // The unverified manager gets the same stack (spec 6.5).
        const guardedStack = (mgr: SigningPolicyPermissionsManager) =>
          guardVaultAccess(
            wrapAbortActionForSettlements(
              conformWalletResults(adminOriginator, mgr),
              () => mandalaRef.current?.journal,
              () => mandalaEndpoints !== undefined
            ),
            adminOriginator,
            { lookup: phoneStorage }
          )
        newManagers.permissionsManager = guardedStack(permissionsManager)

        if (hasUnattestedTransport()) {
          const unverified = buildUnverifiedPermissionsManager(
            wallet,
            adminOriginator,
            effectiveUnverified(builtPolicy)
          )
          bindPromptCallbacks(unverified)
          newManagers.unverifiedSigningPermissionsManager = unverified
          newManagers.unverifiedPermissionsManager = guardedStack(unverified)
        }

        // THE MANDALA RUNTIME'S ONE CONSTRUCTION SITE.
        //
        // Built here, after the permissions manager, because every lib call it
        // makes must go through the P-module gate — a runtime holding the raw
        // wallet would bypass exactly the routing §8.3 exists to establish. It
        // is published only when `available`: a runtime on a chain with no
        // endpoints could submit nowhere and verify nothing, and `undefined` is
        // what the UI already renders as "not on this network".
        if (phoneStorage) {
          try {
            const runtime = createMandalaRuntime({
              wallet: newManagers.permissionsManager as never,
              adminOriginator,
              storage: phoneStorage,
              chain,
              endpoints: mandalaEndpoints,
              // The module registered above for THIS build (undefined without
              // endpoints, or when its build failed): its host-only
              // `markSettled`, the overlay provider and the host ledger all
              // come from it. Without it the runtime is unavailable rather
              // than half-wired.
              color: colorRef.current?.module,
              provider: colorRef.current?.provider,
              ledger: colorRef.current?.ledger,
              // The UNDERLYING wallet the module was built over (B7): hand-over
              // envelopes are built from its custody, never through the manager.
              hostWallet: colorRef.current ? (wallet as never) : undefined,
              // Lazy: constructing a runtime must do no I/O, and a wallet that
              // never touches stablecoins never opens a MessageBox connection.
              messageBox: mandalaEndpoints
                ? async () =>
                    bindMessageBoxNetwork(
                      new MessageBoxClient({
                        host: mandalaEndpoints.messageBoxUrl,
                        // The client calls getPublicKey / createSignature itself;
                        // those must carry the admin originator or the vault guard
                        // refuses them ("Originator is required for permission checks").
                        walletClient: bindOriginator(
                          newManagers.permissionsManager as object,
                          adminOriginator
                        ) as never,
                        enableLogging: false
                      }),
                      chain
                    ) as unknown as MandalaMessageBox
                : undefined,
              // The one thing `settleNow` asks about connectivity: whether a
              // hand-over that just landed should be followed by this device's
              // own submit now, or left to the drain. The runtime deliberately
              // has no NetInfo dependency of its own, so the app-wide probe is
              // handed to it here.
              isOnline: getOnline
            })
            mandalaRef.current = runtime.available ? runtime : undefined
            setMandala(runtime.available ? runtime : undefined)
          } catch (error) {
            console.error('[WalletContext] could not build the Mandala runtime:', error)
            mandalaRef.current = undefined
            setMandala(undefined)
          }
        }

        // Start background monitor for transaction status updates (sending → unproven → completed)
        try {
          // A previous build's monitor may still be running: logout resets
          // walletBuilt without tearing the wallet down the way rebuildWallet/
          // switchNetwork do, so a re-import after "Delete Wallet" reaches here
          // with monitorRef still live. Overwriting the ref without stopping it
          // orphans an unstoppable duplicate — two monitors on one SQLite file
          // was the contention behind the 2026-08-22 deposit crash (duplicate
          // Clock rows in monitor_events are its fingerprint). Belt to logout's
          // braces: this also covers any future path that resets walletBuilt.
          const staleMonitor = monitorRef.current
          if (staleMonitor) {
            monitorRef.current = null
            try {
              staleMonitor.stopTasks()
            } catch {}
            console.warn('[WalletContext] Stopped a leftover monitor from a previous wallet build')
          }
          const monitorOptions = createWalletMonitorOptions(walletChain, storageManager, services, offlineChaintracks)
          monitorOptions.callbackToken = callbackToken
          monitorOptions.EventSourceClass = loadQuietEventSourceClass()
          monitorOptions.onTransactionStatusChanged = async (_txid: string, _newStatus: string) => {
            setTxStatusVersion(v => v + 1)
            // The database moved, so the backup log has something to catch up on.
            TaskBackupPush.noteChanged()
          }
          if (phoneStorage) {
            const SSE_KEY = 'sse_last_event_id'
            monitorOptions.loadLastSSEEventId = () => phoneStorage!.getKeyValue(SSE_KEY)
            monitorOptions.saveLastSSEEventId = (id: string) => phoneStorage!.setKeyValue(SSE_KEY, id)
          }
          const monitor = await createWalletMonitor(monitorOptions)
          // The MessageBox host this wallet talks to, or undefined when the
          // user turned MessageBox off. One definition for the CreditInbox task
          // and the push registration below, so a device token is always
          // registered on exactly the host the inbox reads. The push
          // registration names the profile it is asking about; the inbox task
          // reads the open profile's. Each network has its own server, so a
          // profile's host follows that profile's network, not this build's.
          const networkOfProfile = (index?: number): AppChain =>
            index === undefined ? chain : (getProfilesState().profiles[index]?.network ?? chain)
          const readMessageBoxHost = async (index?: number): Promise<string | undefined> =>
            readMessageBoxUrl(networkOfProfile(index), index)

          // Release held offline transactions when signal returns — registered
          // BEFORE the defaults, and the order matters. Monitor.runOnce collects
          // and runs due tasks in registration order (Monitor.js:188-215, a plain
          // sequential for loop over _tasks, awaiting each), so with this
          // registered last TaskSendWaiting could post a child of a queued
          // transaction in the same pass, before the drain had posted its parent.
          // A child broadcast without its parent is refused as an orphan, which is
          // exactly what this feature's release ordering exists to prevent.
          //
          // (The old comment here claimed the last slot was wanted so the header
          // window would be topped up first. It is not needed: posting Extended
          // Format uses no headers at all.)
          //
          // Registration order is the cheap half of the ordering fix. After
          // addDefaultTasks we also patch TaskSendWaiting.processUnsent so a
          // child whose parent is still queued/posting is deferred.
          if (phoneStorage) {
            monitor.addTask(
              new TaskSendOffline(monitor, async () => {
                // The color runtime's own pass first: redeliver undelivered
                // hand-overs, the module settle, and the held-receipt
                // reconcile (`MandalaRuntime.tick`, never throws). It runs
                // AHEAD of the release pass on purpose — `processOfflineActions`
                // posts a held 1Color tx only once its `color_transfers` row
                // reads `settled`, so a row this settles goes out in the SAME
                // pass. Read from the ref, not captured: a rebuild replaces the
                // runtime under a task that was registered once, and a
                // torn-down wallet's ref is undefined, so it drains nothing.
                await mandalaRef.current?.tick()
                const r = await processOfflineActions({
                  storage: phoneStorage!,
                  refetchBeef: makeBeefRepair({ woc: wocConfigFor(chain), online: getOnline })
                })
                // The handle rail's `mandala-color` box, on the drain's cadence
                // too: a hand-over credited here is journaled `held` and the
                // next tick settles it. The credit-inbox task drains the same
                // box (its `incomplete` flag feeds the profile removal check);
                // both coalesce on the runtime's receive single flight. Never
                // throws (see drainMandalaInbox).
                const drained = await drainMandalaInbox(mandalaRef.current)
                if (drained.credited > 0) setTxStatusVersion(v => v + 1)
                // The drain writes transaction statuses directly, below the
                // monitor's onTransactionStatusChanged callback — bump the
                // version ourselves so the transactions screen re-fetches.
                //
                // Also bump when the stall itself changes. TaskSendOffline.runTask
                // (utils/monitor/TaskSendOffline.ts) only assigns
                // `TaskSendOffline.lastStall = r.stalledOn` AFTER this lambda
                // returns, so right here `TaskSendOffline.lastStall` still holds the
                // PREVIOUS run's value — comparing against it is what lets this
                // fire on a stall appearing, changing, or clearing. Without it, a
                // pure stall (sent: 0, rejected: 0, stalledOn set — a queued row
                // whose request vanished) never bumps the version, so /pay's queue
                // effect never re-runs and the stall line never appears, even after
                // the user taps "Send now" into it.
                if (r.sent > 0 || r.rejected > 0 || r.stalledOn !== TaskSendOffline.lastStall) {
                  setTxStatusVersion(v => v + 1)
                }
                return r
              })
            )
            // Rows may be sitting in offline_actions from a previous session.
            // Pessimistic: one idle drain clears it the first time we are online.
            TaskSendOffline.noteEnqueued()

            const creditInboxPass = async (): Promise<CreditInboxTaskResult> => {
              const messageBoxUrl = await readMessageBoxHost()
              if (!messageBoxUrl) return { accepted: 0, attention: 0, pending: false }
              let client: PeerPayClient
              try {
                client = bindMessageBoxNetwork(
                  new PeerPayClient({
                    messageBoxHost: messageBoxUrl,
                    walletClient: permissionsManager as never,
                    originator: adminOriginator
                  }),
                  chain
                )
              } catch {
                return { accepted: 0, attention: 0, pending: false }
              }
              const repairBeef = makeBeefRepair({ woc: wocConfigFor(chain), online: getOnline })
              const classify = await makeCreditClassifier({
                getOnline,
                peekLastMissHeight: () => offlineChaintracks.peekLastMissHeight()
              })
              // With direct payments on, a payment that arrived live as well is
              // credited, and announced, once (see core/directpay/receive.ts).
              const seen = inboxSeenStore(keyDeriver.identityKey, chain)
              const r = await creditInboxOnce({
                client,
                messageBoxUrl,
                storage: phoneStorage!,
                classify,
                accept: payment =>
                  acceptWithRetry(client, messageBoxUrl, payment, p =>
                    internalizeIncoming(permissionsManager as never, client, adminOriginator, p, repairBeef, seen)
                  )
              })
              // The SAME rail, a second box. A handle-rail token payment
              // is delivered into 'mandala-payments', not 'payment_inbox',
              // so a receive drain that read only the satoshi box would
              // leave real money sitting in the other one. Never throws
              // (see drainMandalaInbox) — a MessageBox fault on the token
              // side must not take the satoshi inbox down with it.
              const drained = await drainMandalaInbox(mandalaRef.current)
              if (drained.credited > 0) setTxStatusVersion(v => v + 1)
              // A network with tokens whose runtime could not be built has a token
              // box nobody can read: that is no more an empty one than a box that
              // would not answer (see mergeInboxResults).
              const tokens = mandalaEndpoints && !mandalaRef.current ? { ...drained, incomplete: true } : drained
              return mergeInboxResults(r, tokens)
            }
            // The same function the removal flow runs as its inbox pass.
            creditInboxPassRef.current = creditInboxPass
            monitor.addTask(
              new TaskCreditInbox(monitor, creditInboxPass, Date.now, () => {
                if (isReceiveInboxFocused()) return
                sounds.paymentReceive()
                onToast?.(i18n.t('payment_arrived'), { type: 'success' })
              })
            )
            TaskCreditInbox.noteEnqueued()

            // One resolver per wallet build, for the paymail rail's discovery.
            const paymailResolver = createRegistryResolver({ pinned: getHandleRegistryConfig(chain) })
            monitor.addTask(
              new TaskDrainOutbox(
                monitor,
                async () => {
                  const entries = unsentEntries(await getOutboxEntries(phoneStorage!))
                  return drainUnsentEntries({
                    entries,
                    isolate: isPaymailEntry,
                    retry: async entry => {
                      if (isPaymailEntry(entry)) {
                        await retryPaymailDelivery({
                          wallet: permissionsManager as never,
                          adminOriginator,
                          storage: phoneStorage!,
                          client: createLegacyPaymailClient({ resolver: paymailResolver }),
                          getStatusForTxids: statusFnFromStorage(phoneStorage!),
                          entry
                        })
                        return
                      }
                      if (!isPeerPayEntry(entry)) return
                      const client = bindMessageBoxNetwork(
                        new PeerPayClient({
                          messageBoxHost: entry.messageBoxUrl,
                          walletClient: permissionsManager as never,
                          originator: adminOriginator
                        }),
                        chain
                      )
                      await retryDelivery({
                        wallet: permissionsManager as never,
                        adminOriginator,
                        client,
                        storage: phoneStorage!,
                        entry
                      })
                    }
                  })
                },
                Date.now,
                async () => {
                  await pruneExpiredSent(phoneStorage!)
                }
              )
            )
            TaskDrainOutbox.noteEnqueued()

            // Encrypted backup log. The database is required to spend — change outputs
            // carry a random derivation suffix and BRC-29 receipts carry sender-chosen
            // derivation data, none of it on-chain and none of it recoverable from the
            // seed — so without this a user with their recovery phrase still cannot
            // restore their funds.
            //
            // Reads chunks straight from phoneStorage rather than through
            // WalletStorageManager, whose sync lock would block all storage access.
            // A wallet with no seed (restored from a WIF or legacy shares) has no backup
            // encryption key, so it does not push: see backupKeyRef.
            if (getBackupUrl() !== '' && backupKey != null) {
              monitor.addTask(
                new TaskBackupPush(monitor, async () => {
                  return await pushOnce({
                    storage: phoneStorage!,
                    primaryKey,
                    backupKey,
                    chain: backupChain,
                    identityKey: keyDeriver.identityKey,
                    baseUrl: getBackupUrl(),
                    // This build's profile, not whichever is active when the pass runs: a
                    // drain that outlives a switch must read the departing profile's opt-out.
                    profileIndex
                  })
                })
              )
              // Pessimistic: one idle pass clears it if there is nothing to send.
              TaskBackupPush.noteChanged()
            }
          }
          monitor.addDefaultTasks()

          // TaskSendWaiting calls attemptToPostReqsToNetwork as a module
          // function, so the storage hold override never sees it. Skip any req
          // whose inputs still sit in queued/posting offline_actions, and kick
          // the drain so the parent goes out first.
          if (phoneStorage) {
            const sendWaiting = monitor._tasks.find(t => t.name === 'SendWaiting') as
              | {
                  processUnsent?: (
                    reqApis: Array<{ txid: string; rawTx?: number[] }>,
                    indent?: number
                  ) => Promise<string>
                }
              | undefined
            if (sendWaiting?.processUnsent) {
              const orig = sendWaiting.processUnsent.bind(sendWaiting)
              sendWaiting.processUnsent = async (allReqApis, indent) => {
                // Guard #2 for this path: an unsettled 1Color request (its
                // `color_transfers` row is missing or not `settled`, see
                // `colorHeldTxids`) is the drain's to release once the module
                // settles it, never the monitor's. Held here and dropped from
                // this pass.
                const heldTokenTxids = await phoneStorage.holdTokenReqsForDrain(allReqApis as never)
                const reqApis =
                  heldTokenTxids.size > 0 ? allReqApis.filter(r => !heldTokenTxids.has(r.txid)) : allReqApis
                if (heldTokenTxids.size > 0) TaskSendOffline.requestNow()
                let queuedTxids = new Set<string>()
                try {
                  const db = phoneStorage.sqliteDb
                  if (db) {
                    const rows = await findOfflineActions(db, { status: ['queued', 'posting'] })
                    queuedTxids = new Set(rows.map(r => r.txid))
                  }
                } catch {
                  // A queue read failure must not freeze ordinary broadcasts.
                }
                const ready: typeof reqApis = []
                let deferred = 0
                for (const req of reqApis) {
                  if (shouldDeferSendWaiting(inputTxidsFromRawTx(req.rawTx), queuedTxids)) deferred++
                  else ready.push(req)
                }
                if (deferred > 0) TaskSendOffline.requestNow()
                if (ready.length === 0) {
                  const notes: string[] = []
                  if (heldTokenTxids.size > 0)
                    notes.push(`held ${heldTokenTxids.size} token req(s) for the settlement drain`)
                  if (deferred > 0) notes.push(`deferred ${deferred} req(s) behind queued ancestors`)
                  return notes.length > 0 ? `${notes.join('; ')}\n` : ''
                }
                return orig(ready, indent)
              }
            }
          }

          const newHeaderTask = monitor._tasks.find((t: any) => t.name === 'NewHeader') as any
          if (newHeaderTask) {
            configureNewHeaderPolling(newHeaderTask, {
              onFailure: (error, retryAt) => {
                const message = error instanceof Error ? error.message : String(error)
                console.warn(
                  `[TaskNewHeader] Chaintracks request failed; retrying after ${new Date(retryAt).toISOString()}: ${message}`
                )
              }
            })
          }

          // Patch TaskArcadeSSE: treat REJECTED as retryable, not permanent failure.
          // Arcade returns REJECTED with 503 "no available server" for transient infra
          // errors — the default handler marks these as permanently invalid.
          const sseTask = monitor._tasks.find(t => t.name === 'ArcadeSSE') as any
          if (sseTask) {
            const origProcess = sseTask.processStatusEvent.bind(sseTask)
            sseTask.processStatusEvent = async (event: any) => {
              if (event.txStatus === 'REJECTED') {
                console.log(`[TaskArcadeSSE] REJECTED treated as retryable: txid=${event.txid}`)
                return `SSE: txid=${event.txid} status=REJECTED (ignored — retryable)\n`
              }
              // ARC emits SEEN_MULTIPLE_NODES after a tx has propagated to >1 node.
              // Library switch only knows SEEN_ON_NETWORK — normalize so req → unmined
              // and tx → unproven instead of falling through as unhandled.
              if (event.txStatus === 'SEEN_MULTIPLE_NODES') {
                return origProcess({ ...event, txStatus: 'SEEN_ON_NETWORK' })
              }
              return origProcess(event)
            }
          }

          // TaskReviewProvenTxs is the backup audit when live reorg SSE is missing.
          // Bound it to the last 100 eligible heights so it cannot crawl from genesis.
          // getOnline() is async; trigger is sync — TaskSendOffline.onlineNow is the
          // app's single online signal (same subscribeOnline feed as the drain).
          const reviewProvenTxsTask = monitor._tasks.find((t: any) => t.name === 'ReviewProvenTxs') as any
          if (reviewProvenTxsTask) {
            boundReviewProvenTxs(reviewProvenTxsTask, { getOnline: () => TaskSendOffline.onlineNow })
          }

          // TaskCheckForProofs.trigger() only fires when checkNow=true (set by TaskNewHeader).
          // The periodic triggerMsecs fallback is commented out in the library. Patch it back in
          // so proofs are still sought every 2h even when block header events are missed.
          const checkForProofsTask = monitor._tasks.find((t: any) => t.name === 'CheckForProofs') as any
          if (checkForProofsTask) {
            // Re-enable periodic trigger (commented out in library — only fires on checkNow otherwise).
            if (checkForProofsTask.triggerMsecs > 0) {
              const origTrigger = checkForProofsTask.trigger.bind(checkForProofsTask)
              checkForProofsTask.trigger = (nowMsecs: number) => {
                const base = origTrigger(nowMsecs)
                const elapsed = nowMsecs - checkForProofsTask.lastRunMsecsSinceEpoch
                return { run: base.run || elapsed > checkForProofsTask.triggerMsecs }
              }
            }
            // runTask exits immediately when monitor.lastNewHeader is undefined (only set by
            // TaskNewHeader on successful chaintracks response). Fall back to currentHeight().
            const origRunTask = checkForProofsTask.runTask.bind(checkForProofsTask)
            checkForProofsTask.runTask = async () => {
              if (checkForProofsTask.monitor.lastNewHeader === undefined) {
                try {
                  const ct = checkForProofsTask.monitor.chaintracksWithEvents || checkForProofsTask.monitor.chaintracks
                  const height = await ct.currentHeight()
                  checkForProofsTask.monitor.lastNewHeader = { height }
                } catch {
                  // chaintracks still down — can't proceed
                  return ''
                }
              }
              return origRunTask()
            }
            logWithTimestamp(F, `CheckForProofs patched: periodic fallback + lastNewHeader bootstrap`)
          }

          // TaskUnFail only processes 'unfail' status — nothing promotes 'invalid' → 'unfail'.
          // Patch to also process 'invalid' reqs so transactions stuck due to service failures
          // (e.g. WoC 401, chaintracks down) get retried.
          //
          // Bounded, because the first version of this was not: it took every
          // invalid req on every pass. A transaction that will never be mined —
          // one reviewStatus has already failed and released the inputs of —
          // was asked about for the rest of the wallet's life, ten minutes
          // apart, a network call each. See `selectRetryableInvalidReqs`.
          const unFailTask = monitor._tasks.find((t: any) => t.name === 'UnFail') as any
          if (unFailTask) {
            const origRunTask = unFailTask.runTask.bind(unFailTask)
            unFailTask.runTask = async () => {
              const log = await origRunTask()
              return (
                log +
                (await runBoundedUnfail({
                  storage: unFailTask.storage,
                  unfail: (reqs, indent) => unFailTask.unfail(reqs, indent)
                }))
              )
            }
          }

          // ── Perf instrumentation (dev) — find which Monitor task hangs the UI ──
          // The Monitor runs all due tasks back-to-back on the JS thread every
          // ~5s with no yielding between them (Monitor.runOnce), so one task doing
          // heavy SYNCHRONOUS work freezes the UI. Wrap every task's runTask to
          // log wall-clock duration, and run a JS-thread-stall watchdog that fires
          // whenever the event loop is blocked >120ms. Cross-reference: a task
          // whose duration ~matches a stall is the synchronous-CPU culprit; a long
          // duration with NO matching stall is just slow network (non-blocking).
          if (__DEV__) {
            for (const task of monitor._tasks as any[]) {
              const taskName = task.name
              const origRun = task.runTask.bind(task)
              task.runTask = async () => {
                const start = performance.now()
                try {
                  return await origRun()
                } finally {
                  const ms = performance.now() - start
                  if (ms > 50) console.warn(`[perf] monitor task ${taskName}: ${ms.toFixed(0)}ms (wall-clock)`)
                }
              }
            }
            // (JS-thread-stall watchdog now started at provider mount above so it
            // also covers the pre-wallet-build cold-start window.)
          }

          // Assign the ref synchronously so foreground-resume can reach the monitor
          // immediately, but DEFER startTasks() until the current interaction/frame
          // settles. startTasks opens the ARC SSE connection + header polling + proof
          // crawls — kicking that off in the same frame as the heavy synchronous wallet
          // build and the first WebView mount piles network + JS work onto the most
          // fragile moment of cold start. Deferring it costs nothing (background sync is
          // not needed for first paint or CWI page interaction) and eases launch
          // contention that contributes to watchdog/OOM kills on real devices.
          if (!stillWanted()) {
            try {
              await stopMonitorAndDrain(monitor, monitorSupervisorRef.current)
            } catch {}
            return null
          }
          monitorRef.current = monitor

          // Push: a payment for any profile of this wallet wakes the phone (the
          // MessageBox host sends the FCM message), and a push only ever means
          // "look at the inbox now" — the credit, sound and toast come from the
          // CreditInbox pass registered above, so nothing is shown or credited
          // twice.
          //
          // Wired HERE, after the supersession check and with no await between
          // the two, on purpose. A build that was replaced mid-flight never
          // reaches this line, so it can neither register a token against a
          // wallet being torn down nor detach the listeners a newer build wired.
          // Every teardown clears the refs before it yields, so a build that is
          // superseded after this line is cleaned up by whoever superseded it.
          //
          // Every live profile registers this install's token as itself: the
          // open profile from the key this build was given, the others from the
          // keys buildWalletFromMnemonic derived, each signing in through a
          // ProtoWallet (see core/push/identities) and each at the MessageBox host
          // of its own profile. Startup, token refresh and foreground can all
          // fire the sync at once; it never runs twice at a time and folds an
          // overlapping burst into one rerun. Push is an enhancement: nothing
          // here may throw into the build.
          const pushAdapter = getPushAdapter()
          pushDetachRef.current?.()
          pushDetachRef.current = undefined
          if (phoneStorage && pushAdapter) {
            const isRemoved = (index: number) => !!getProfilesState().profiles[index]?.deleted
            const others = pushOtherProfileKeys.filter(k => k.index !== profileIndex)
            const profiles: PushProfile[] = [
              ...others.filter(k => !isRemoved(k.index)).map(k => makePushProfile(k.index, k.primaryKey)),
              makePushProfile(profileIndex, primaryKey)
            ]
            // Removed earlier, registration still on record: only asked to withdraw it.
            const retired: PushProfile[] = others
              .filter(k => isRemoved(k.index))
              .map(k => makePushProfile(k.index, k.primaryKey))
            const profilePush = createProfilePush({
              adapter: pushAdapter,
              profiles,
              retired,
              activeIndex: profileIndex,
              // Only a server that sends push notifications can take a
              // registration (mainnet's, today): a profile on any other
              // network has no host to register at.
              readHost: async index => (NETWORKS[networkOfProfile(index)].push ? readMessageBoxHost(index) : undefined),
              // Still this build's, and not removed: a removal tombstones its profile
              // right after the switch to profile 0, whose build holds the key.
              isCurrent: index => stillWanted() && !isRemoved(index),
              isRemoved,
              makeClient: (wallet, host) =>
                bindMessageBoxNetwork(new MessageBoxClient({ host, walletClient: wallet as never }), chain),
              makePost: authPostFor
            })
            profilePushRef.current = profilePush
            pushSyncRef.current = profilePush.sync
            void profilePush.sync()
            pushDetachRef.current = attachPushHandlers({
              adapter: pushAdapter,
              requestInboxPass: () => TaskCreditInbox.requestNow(),
              openActivity: () => loadExpoRouter().router.push('/transactions'),
              onTokenRefresh: () => void profilePush.sync(),
              resolveInactiveProfile: recipient => profilePush.inactiveProfileFor(recipient),
              // The public switch, so the cover shows. It resolves without saying
              // whether it landed, so ask the store: the profile is open or it is not.
              switchProfile: async index => {
                await switchProfileRef.current?.(index)
                return getActiveProfileIndex() === index
              }
            })
          }
          InteractionManager.runAfterInteractions(() => {
            // Re-check identity: stopTasks() before startTasks() is a no-op
            // (it only clears a flag the loop hasn't set yet), so a rebuild/
            // switchNetwork/unmount landing inside this deferral window would
            // otherwise "stop" a not-yet-started monitor and this callback
            // would then start an unstoppable zombie nothing references.
            if (monitorRef.current !== monitor) return
            // Not monitor.startTasks(): the supervisor drives the same pass
            // loop, but survives a throwing pass and can be restarted by the
            // watchdog below when a pass hangs. See MonitorSupervisor.
            const supervisor = new MonitorSupervisor()
            monitorSupervisorRef.current = supervisor
            supervisor.start(monitor)
          })
          logWithTimestamp(F, 'Monitor scheduled (ARC SSE) after interactions')
        } catch (error: any) {
          console.warn('[WalletContext] Failed to start monitor:', error.message)
        }

        // Header window: open, seed from our own validated proofs, then extend
        // to tip. All three steps are off the critical path — the wallet is
        // usable immediately, it just cannot verify offline until the first
        // sync finishes.
        InteractionManager.runAfterInteractions(() => {
          void (async () => {
            // InteractionManager can delay this past a subsequent
            // rebuildWallet/switchNetwork, which replaces offlineChaintracksRef
            // with a different build's (possibly different chain's) tracker.
            // Guard every mutation of the shared refs behind identity so a
            // stale init never attaches this build's store onto a tracker (or
            // a store) that belongs to a different build.
            const stillCurrent = () => offlineChaintracksRef.current === offlineChaintracks
            try {
              const anchor = HEADER_CHECKPOINTS[network.walletChain]
              if (!anchor) return

              const openStart = Date.now()
              const store = await HeaderStore.open(expoHeaderFs(), walletChain, anchor)
              logWithTimestamp(F, `HeaderStore.open took ${Date.now() - openStart}ms (${store.count} headers)`)
              if (!stillCurrent()) return
              headerStoreRef.current = store
              offlineChaintracksRef.current?.setStore(store)

              const db = phoneStorage?.sqliteDb
              if (db) {
                const rows = (await db.getAllAsync(
                  'SELECT DISTINCT height, merkleRoot FROM proven_txs WHERE height > 0'
                )) as { height: number; merkleRoot: string }[]
                const prewarmStart = Date.now()
                const warmed = await prewarmOwnRoots({ rows, store })
                logWithTimestamp(
                  F,
                  `prewarmOwnRoots took ${Date.now() - prewarmStart}ms, ${warmed} roots from proven_txs`
                )
              }

              if (!stillCurrent()) return
              if (await getOnline()) {
                const r = await runHeaderSync(store, remoteChaintracks, () => !stillCurrent())
                if (r) logWithTimestamp(F, `Header sync: +${r.added} to ${r.tipHeight}/${r.presentHeight}`)
              }
            } catch (e: any) {
              console.warn('[WalletContext] header store unavailable:', e?.message)
            }
          })()
        })

        if (!stillWanted()) {
          logWithTimestamp(F, 'Discarding a build the network switch overtook')
          return null
        }
        configureVaultScopes({ identityKey: keyDeriver.identityKey, chain: backupChain, profileIndex })
        // The identity is public; Delete Wallet needs it to find this profile's
        // databases. The network is where a cold start falls back to (see the
        // auto-build effect).
        void updateProfile(profileIndex, { identityKey: keyDeriver.identityKey, lastBuiltNetwork: chain })
        updateManagers(m => ({ ...m, ...newManagers }))
        logWithTimestamp(F, 'Wallet build completed successfully')

        return permissionsManager
      } catch (error: any) {
        console.error('Error building wallet:', error)
        buildThrewRef.current = true
        if (!buildFailureReportedRef.current) onToast?.('Failed to build wallet: ' + error.message, { type: 'error' })
        logWithTimestamp(F, 'Error building wallet', error.message)
        // SimpleWalletManager authenticates whenever its builder resolves,
        // even to null. Reject so a failed restore cannot mark a wallet built.
        throw error
      }
    },
    [
      setBackupRestore,
      selectedNetwork,
      selectedStorageUrl,
      adminOriginator,
      protocolPermissionCallback,
      basketAccessCallback,
      spendingAuthorizationCallback,
      certificateAccessCallback,
      groupedPermissionCallback,
      btmsPromptHandler,
      mandalaPromptHandler,
      runHeaderSync,
      noteLedgerChanged,
      onToast
    ]
  )

  // NOTE: SimpleWalletManager snapshots are deliberately not persisted. Its
  // snapshot format prepends the encryption key to the ciphertext, so the blob
  // is plaintext-equivalent for anyone who can read it — storing one would hand
  // out the primary key and undo the biometric protection on the mnemonic.

  // TODO: Re-add WAB (WalletAuthenticationManager) support in future version

  /** Lets a build that finished on a stale configuration re-enter this same
   * callback, which cannot name itself inside its own definition. */
  const buildFromMnemonicRef = useRef<((m?: string, o?: WalletBuildOptions) => Promise<void>) | null>(null)

  /** After a seed import, find the other profiles it backed up (see core/profiles/discovery).
   * Fire-and-forget: only the probe runs now; each profile restores each of its
   * networks the first time it is built there. */
  const discoverProfilesRef = useRef<((mnemonic: string) => void) | null>(null)
  discoverProfilesRef.current = (mnemonic: string) => {
    const baseUrl = getBackupUrl()
    if (!baseUrl) return
    // Discovery outlives the build that started it; it must stop adding
    // profiles the moment this seed's store is gone (Delete Wallet, a replacing
    // import), or it would resurrect them into the next wallet's store.
    const owner = getProfilesState().profiles[0]?.identityKey
    const stillOwned = () => getProfilesState().profiles[0]?.identityKey === owner
    void discoverProfiles({
      mnemonic,
      probe: async (primaryKey, chain) => stillOwned() && (await backupProbe(baseUrl)(primaryKey, chain)),
      // A profile removed on this device stays removed (and does not end the search).
      skip: index => !!getProfilesState().profiles[index]?.deleted,
      register: async (index, network, chains) => {
        // Idempotent: a second import of the same seed must not duplicate profiles.
        if (stillOwned()) await registerDiscoveredProfile(index, network, chains)
      }
    })
      .then(n => {
        if (n > 0) logWithTimestamp(F, `Profile discovery registered ${n} profile(s)`)
      })
      .catch(err => console.warn('[WalletContext] profile discovery failed:', err))
  }

  const buildWalletFromMnemonic = useCallback(
    async (providedMnemonic?: string, opts?: WalletBuildOptions) => {
      // Skip if wallet already built or a build is already in progress
      if (walletBuiltRef.current || walletBuildingRef.current) {
        return
      }
      // Never during Delete Wallet: see loggingOutRef.
      if (loggingOutRef.current) return
      const buildToken = buildGenRef.current.current()

      // Only build if wallet is properly configured
      if (configStatus !== 'configured') {
        return
      }

      walletBuildingRef.current = true
      mnemonicMissingRef.current = false
      setWalletBuilding(true)

      try {
        // Use provided mnemonic directly (e.g. from mnemonic screen) or read from secure storage
        // [perf breadcrumbs] attribute the cold-start pre-build gap: getMnemonic
        // can block on Face ID / Keychain (interactive, not a JS hang), while
        // recoverMnemonicWallet runs pure-JS PBKDF2 + BIP32 EC math (JS-thread).
        const __tMnemonicStart = performance.now()
        const mnemonic = providedMnemonic || (await getMnemonic())
        if (__DEV__)
          console.warn(`[perf] getMnemonic (auth/keychain): ${(performance.now() - __tMnemonicStart).toFixed(0)}ms`)
        if (!mnemonic) {
          mnemonicMissingRef.current = true
          walletBuildingRef.current = false
          setWalletBuilding(false)
          return
        }

        // A seed means profiles, whether or not this build succeeds: the switcher
        // must stay reachable so a profile that fails to build can be left.
        setProfilesSupported(true)

        let profileIndex = getActiveProfileIndex()
        const __tRecoverStart = performance.now()
        let { privilegedKey, primaryKey, identityKey, backupKey } = recoverMnemonicWallet(mnemonic, '', profileIndex)
        // The profile store belongs to one seed. A seed installed without Delete
        // Wallet (a replacing import, a lost-key reset) must not inherit another
        // seed's profiles: if profile 0 is recorded under a different identity,
        // start over from this seed's profile 0.
        const recordedP0 = getProfilesState().profiles[0]?.identityKey
        if (recordedP0) {
          const p0Identity = profileIndex === 0 ? identityKey : recoverMnemonicWallet(mnemonic, '', 0).identityKey
          if (p0Identity && p0Identity !== recordedP0) {
            logWithTimestamp(F, 'Profile store belongs to another seed; resetting to profile 0')
            await resetProfiles()
            if (profileIndex !== 0) {
              profileIndex = 0
              ;({ privilegedKey, primaryKey, identityKey, backupKey } = recoverMnemonicWallet(mnemonic, '', 0))
            }
          }
        }
        // Recorded now, not after the build: the database is registered (and a
        // restore may fill it) before the build finishes, and Delete Wallet finds
        // a profile's databases through this identity even if the build fails.
        if (identityKey) void updateProfile(profileIndex, { identityKey })
        if (__DEV__)
          console.warn(
            `[perf] recoverMnemonicWallet (PBKDF2+BIP32): ${(performance.now() - __tRecoverStart).toFixed(0)}ms`
          )

        // The vault no longer routes through the PKM — the YubiKey signs vault
        // inputs directly. The toolbox still requires a privileged key manager,
        // so this returns the profile's own m/1'/n' key (never the BIP32 master,
        // which every profile would otherwise share). guardVaultAccess is what
        // keeps non-admin originators away from it.
        const privilegedKeyManager = new PrivilegedKeyManager(async () => privilegedKey, VAULT_RETENTION_MS)

        // Create SimpleWalletManager and provide keys for authentication
        const swm = new SimpleWalletManager(ADMIN_ORIGINATOR, buildWallet)

        // Armed before the keys go in, because providing both is what triggers
        // buildWallet — the only place a fresh, empty database exists to replay into.
        // An automatic build has no options: preserve the request armed by
        // rebuildWallet until buildWallet consumes it. Explicit false still
        // allows the import screen to continue without restoring on retry.
        if (opts !== undefined) restoreIntentRef.current = opts.restoreFromBackup === true
        if (opts !== undefined) reviewImportedCoinsRef.current = opts.reviewImportedCoins === true
        // Captured before buildWallet consumes it: an import of profile 0 is what
        // triggers discovery of the other profiles this seed has backed up.
        const wantedRestore = restoreIntentRef.current

        // Push registers every live profile, and only this function has the seed to
        // derive the ones that are not open (from one seed-to-root derivation). Set
        // before the keys go in, because providing both is what triggers
        // buildWallet, which takes them. Skipped when there is nothing to register
        // with or only one profile, and push is an enhancement: a derivation that
        // fails leaves the open profile as the only one registered.
        //
        // A removed profile whose registration could not be withdrawn at the time
        // (it still has a marker) is derived too, to ask again: only its signature
        // is needed, never a wallet.
        pushOtherProfileKeysRef.current = []
        if (getPushAdapter()) {
          try {
            const withMarker = new Set((await readPushMarkerIdentities()).map(k => k.toLowerCase()))
            const retired = getProfilesState()
              .profiles.filter(p => p.deleted && p.identityKey && withMarker.has(p.identityKey.toLowerCase()))
              .map(p => p.index)
            const others = [
              ...liveProfiles()
                .map(p => p.index)
                .filter(index => index !== profileIndex),
              ...retired
            ]
            pushOtherProfileKeysRef.current = derivePushProfileKeys(mnemonic, others)
          } catch (e) {
            console.warn(
              `[push] could not derive the other profiles' identities; only the open profile registers: ${e instanceof Error ? e.message : String(e)}`
            )
          }
        }

        // Set with the push keys, before the keys go in, for the same reason.
        backupKeyRef.current = backupKey

        // Provide the primary key and privileged key manager to authenticate the wallet
        await swm.providePrimaryKey(primaryKey)

        await swm.providePrivilegedKeyManager(privilegedKeyManager)

        updateManagers(m => ({
          ...m,
          walletManager: swm
        }))
        walletBuildingRef.current = false

        // The configuration changed while this build ran, so what it produced
        // (if anything — buildWallet refuses to publish a stale build) is not
        // the wallet the app is now asking for. The request that carried the
        // new chain was refused by the in-progress guard at the top of this
        // function, so nothing else will retry: do it here.
        if (!buildGenRef.current.isCurrent(buildToken)) {
          logWithTimestamp(F, 'Configuration changed mid-build, rebuilding')
          walletBuiltRef.current = false
          setWalletBuilt(false)
          await buildFromMnemonicRef.current?.(providedMnemonic, opts)
          return
        }

        walletBuiltRef.current = true
        setWalletBuilt(true)
        setWalletBuilding(false)
        if (wantedRestore && profileIndex === 0) discoverProfilesRef.current?.(mnemonic)

        logWithTimestamp(F, 'Mnemonic wallet build completed')
      } catch (error: any) {
        // Never leave the intent armed: the next build on this device would otherwise be
        // an auto-build on relaunch, which must not re-import over a live database.
        restoreIntentRef.current = false
        reviewImportedCoinsRef.current = false
        pushOtherProfileKeysRef.current = []
        backupKeyRef.current = undefined
        walletBuildingRef.current = false
        setWalletBuilding(false)
        console.error('[WalletContext] Error building mnemonic wallet:', error)
      }
    },
    // walletBuilt deliberately absent: the repeat-build guard reads
    // walletBuiltRef, so the callback identity no longer needs to churn on it.
    [configStatus, getMnemonic, buildWallet]
  )

  buildFromMnemonicRef.current = buildWalletFromMnemonic

  // Build wallet from a recovered PrivateKey (WIF) obtained via backup share scanning
  const buildWalletFromRecoveredKey = useCallback(
    async (wif: string, opts?: WalletBuildOptions) => {
      if (walletBuiltRef.current || walletBuildingRef.current) return
      if (configStatus !== 'configured') return
      // Never during Delete Wallet: see loggingOutRef.
      if (loggingOutRef.current) return

      walletBuildingRef.current = true
      setWalletBuilding(true)
      logWithTimestamp(F, 'Building wallet from recovered key')

      try {
        const recoveredKey = PrivateKey.fromWif(wif)
        const primaryKey = recoveredKey.toArray()
        // A recovered key is a single wallet: no seed, so no other profiles. Nor
        // does it inherit profile 0's record (and its pending restores) from
        // another wallet.
        setProfilesSupported(false)
        const recordedIdentity = getProfilesState().profiles[0]?.identityKey
        if (
          getProfilesState().profiles.length > 1 ||
          getActiveProfileIndex() !== 0 ||
          (recordedIdentity !== undefined && recordedIdentity !== recoveredKey.toPublicKey().toString())
        ) {
          await resetProfiles()
        }

        // The recovered key doubles as the privileged key — there is no seed to
        // derive a separate one from. guardVaultAccess is what keeps non-admin
        // originators away from it.
        const privilegedKeyManager = new PrivilegedKeyManager(async () => recoveredKey, VAULT_RETENTION_MS)

        const swm = new SimpleWalletManager(ADMIN_ORIGINATOR, buildWallet)

        // A single wallet: the open profile is the only identity to register for push.
        pushOtherProfileKeysRef.current = []
        // No seed, so no m/1651209584'/n' key: this wallet neither pushes nor restores a
        // backup. The primary key alone must never decrypt one (see backup/encryptionKey.ts).
        backupKeyRef.current = undefined

        // Same arming point as the mnemonic path — see the comment there.
        // An automatic build has no options: preserve the request armed by
        // rebuildWallet until buildWallet consumes it. Explicit false still
        // allows the import screen to continue without restoring on retry.
        if (opts !== undefined) restoreIntentRef.current = opts.restoreFromBackup === true
        if (opts !== undefined) reviewImportedCoinsRef.current = opts.reviewImportedCoins === true

        await swm.providePrimaryKey(primaryKey)

        await swm.providePrivilegedKeyManager(privilegedKeyManager)

        updateManagers(m => ({
          ...m,
          walletManager: swm
        }))
        walletBuiltRef.current = true
        setWalletBuilt(true)
        walletBuildingRef.current = false
        setWalletBuilding(false)

        logWithTimestamp(F, 'Recovered key wallet build completed')
      } catch (error: any) {
        restoreIntentRef.current = false
        reviewImportedCoinsRef.current = false
        walletBuildingRef.current = false
        setWalletBuilding(false)
        console.error('[WalletContext] Error building wallet from recovered key:', error)
      }
    },
    // Same as buildWalletFromMnemonic: the guard reads walletBuiltRef.
    [configStatus, buildWallet]
  )

  /**
   * Tear the built wallet down but keep the secrets and config: what
   * rebuildWallet, switchNetwork and switchProfile all share. The caller bumps
   * the build generation first. Everything up to the first await runs
   * synchronously, so in-flight Vault operations are invalidated before
   * anything can resume against the departing wallet.
   */
  const teardownBuiltWallet = useCallback(async () => {
    // Prompts raised by the departing wallet are withdrawn, and its managers
    // retired, before anything yields: otherwise a sheet for it survives the
    // switch and answering it throws on the new manager.
    withdrawCurrentPrompts()
    // Invalidate Vault operations before the first teardown await. Otherwise a
    // signer/listing already in flight can resume against the departing wallet.
    clearVaultScopes()
    vaultCeremony.cancel()
    // Same reason for the color module: no new token submit may start once
    // teardown has begun, and its store is about to be destroyed below.
    disposeColorModule(colorRef)

    // Push listeners and the registration sync belong to the wallet being
    // torn down; nothing may fire them against it from here on.
    pushDetachRef.current?.()
    pushDetachRef.current = undefined
    pushSyncRef.current = undefined
    profilePushRef.current = undefined
    pushOtherProfileKeysRef.current = []
    backupKeyRef.current = undefined
    creditInboxPassRef.current = undefined

    // Stop any running monitor and let its current pass drain before the
    // storage teardown below closes the connection under it.
    {
      const monitor = monitorRef.current
      if (monitor) {
        monitorRef.current = null
        await stopMonitorAndDrain(monitor, monitorSupervisorRef.current)
      }
    }
    // Same convention as monitorRef above: clear so a stale deferred header
    // init or reconnect handler from the old build can't pair a leftover
    // store/tracker across the rebuild.
    offlineChaintracksRef.current = undefined
    headerStoreRef.current = undefined

    // Close the current storage connection so the new build can open
    // whichever DB file the registry selects.
    if (storage?.db) {
      try {
        await storage.destroy()
      } catch {}
    }
    // And drop the handle with it. Leaving a destroyed storage in state kept
    // the screens reading the OLD chain's database until the new build
    // replaced it — which is how a testnet wallet displayed mainnet money.
    setStorage(null)
    // The runtime holds this build's settlement store, which is a handle on
    // the database just destroyed. Dropping it here is what stops a monitor
    // task or a screen draining the departed wallet's tables.
    mandalaRef.current = undefined
    setMandala(undefined)

    // Tear down current wallet state (but keep mnemonic / config)
    clearVaultScopes()
    updateManagers({})
    walletBuiltRef.current = false
    setWalletBuilt(false)
    walletBuildingRef.current = false
    setWalletBuilding(false)
  }, [storage])

  // Tear down the current wallet and re-trigger auto-build.
  // Used after DB import and internally by switchNetwork.
  const rebuildWallet = useCallback(
    async (opts?: { restoreFromBackup?: boolean; reviewImportedCoins?: boolean }) => {
      logWithTimestamp(F, 'Rebuilding wallet')
      // Armed before teardown so the auto-build effect this triggers (via
      // finalizeConfig below) replays the backup log the same way an explicit
      // buildWalletFromMnemonic({ restoreFromBackup: true }) would.
      restoreIntentRef.current = opts?.restoreFromBackup === true
      // Same arming pattern, for the raw-import reconciliation pass (XR-079).
      reviewImportedCoinsRef.current = opts?.reviewImportedCoins === true
      // Any build already in flight belongs to the configuration being replaced.
      const token = buildGenRef.current.bump()
      // The bridge's bindings and published managers belong to the wallet being torn down: close
      // and drop them before anything yields (spec G9), not when the next build publishes.
      runSessionTeardown('rebuild')
      await teardownBuiltWallet()

      // Re-finalize with current config — triggers auto-build effect
      const config = { wabUrl: 'noWAB', method: 'mnemonic', network: selectedNetwork, storageUrl: 'local' }
      pendingAutoBuildRef.current = true
      finalizeConfig(config)
      // Rebuilding after a failed build changes nothing the auto-build effect
      // watches; see autoBuildRequest.
      setAutoBuildRequest(r => r + 1)
      logWithTimestamp(F, 'Wallet rebuild triggered')
      // finalizeConfig above only requests the rebuild; without this,
      // rebuildWallet's promise resolved before the auto-build effect had even
      // run, so `await rebuildWallet(...)` callers (e.g. the import screens
      // replacing an auto-created wallet) saw pre-rebuild managers and a
      // pre-rebuild walletBuilt — silently skipping anything gated on the new
      // wallet actually existing, such as recording a backup attestation.
      await waitForRebuild(token)
    },
    [selectedNetwork, teardownBuiltWallet, finalizeConfig, waitForRebuild]
  )

  // A transport that can deliver unattested calls registered after this wallet was built: the
  // unverified manager is made in the build, so build again to get it (spec 6.5). Normally the
  // provider registers before the first build and this never fires.
  const rebuildWalletRef = useRef(rebuildWallet)
  rebuildWalletRef.current = rebuildWallet
  useEffect(
    () =>
      onUnattestedTransportChange(present => {
        if (!present || !walletBuiltRef.current || managersRef.current.unverifiedPermissionsManager) return
        void rebuildWalletRef.current().catch(() => {})
      }),
    []
  )

  // Switch network: tear down wallet, update config, and rebuild on new chain.
  // The network belongs to the active profile, so this changes that profile's.
  //
  // Resolves once the new network's build has settled. If it fails (typically:
  // the network's first restore could not reach the backup server), the
  // previous network is rebuilt and the failure is reported, so a switch never
  // strands the user on an unusable wallet. Switching again retries.
  const switchNetwork = useCallback(
    async (network: AppChain, opts: { fallback?: boolean } = {}) => {
      // The harness cannot be moved onto mainnet, whatever asked.
      if (e2eSafeChain(network) !== network) return
      // The ref, not the state: the fallback below runs inside the same call.
      const from = selectedNetworkRef.current
      if (network === from || switchInFlightRef.current) return
      runSessionTeardown('network')
      logWithTimestamp(F, `Switching network from ${from} to ${network}`)
      const token = buildGenRef.current.bump()
      // Same hold-off as switchProfile: no build may start on the old network
      // between teardown's walletBuilt flip and finalizeConfig below.
      profileTransitionRef.current = true
      // The fallback below reports a failure; a revert (no fallback) leaves it to the build.
      const owner = opts.fallback !== false ? {} : null
      if (owner) buildFailureReportedRef.current = owner
      let settled = false
      const newConfig = { wabUrl: 'noWAB', method: 'mnemonic', network, storageUrl: 'local' }
      try {
        try {
          await teardownBuiltWallet()

          // Persist new config
          await updateProfile(getActiveProfileIndex(), { network })
          await setItem('finalConfig', JSON.stringify(newConfig))

          // Re-finalize with new network — the request below triggers the auto-build effect
          pendingAutoBuildRef.current = true
          finalizeConfig(newConfig)
        } finally {
          profileTransitionRef.current = false
        }
        setAutoBuildRequest(r => r + 1)
        logWithTimestamp(F, `Network switched to ${network}`)
        settled = await waitForRebuild(token)
      } finally {
        if (owner && buildFailureReportedRef.current === owner) buildFailureReportedRef.current = null
      }
      // Still building (a restore that stopped reporting progress): not a
      // failure, and nothing may be built over it, so no revert. Its outcome
      // reports itself: a wallet, or the generic failure toast.
      if (walletBuiltRef.current || !buildGenRef.current.isCurrent(token) || !settled) return

      if (opts.fallback !== false) {
        logWithTimestamp(F, `${network} failed to build; returning to ${from}`)
        reportNetworkFailedRef.current(network)
        await switchNetworkRef.current?.(from, { fallback: false })
      }
    },
    [setItem, teardownBuiltWallet, finalizeConfig, waitForRebuild]
  )
  const switchNetworkRef = useRef<typeof switchNetwork | null>(null)
  switchNetworkRef.current = switchNetwork

  /**
   * Switch to wallet profile `n`: its own keys (m/0'/n', m/1'/n'), database,
   * network and per-profile settings. A profile awaiting restore replays its
   * remote backup during this build (see buildWalletFromMnemonic).
   *
   * Single flight: a second switch (or add) while one is running is ignored,
   * and the auto-build effect holds off until the new profile and its network
   * are fully in place — otherwise teardown's walletBuilt flip could start a
   * build of the wrong profile or on the wrong network. The generation bump
   * comes before any await, so a build already running for the old profile
   * never publishes; the store only flips AFTER teardown, so the departing
   * wallet never reads the new profile's settings.
   *
   * If the new profile fails to build (typically: its first restore could not
   * reach the backup server), the previous profile is rebuilt and the failure
   * is reported, so a switch never strands the user on an unusable wallet.
   */
  const switchProfileImpl = useCallback(
    async (n: number, opts: { fallback?: boolean } = {}): Promise<boolean> => {
      const from = getActiveProfileIndex()
      const record = getProfilesState().profiles[n]
      if (!record) throw new Error(`Unknown profile index: ${n}`)
      if (record.deleted) throw new Error(`Profile ${n} was removed`)
      logWithTimestamp(F, `Switching profile ${from} → ${n}`)
      const __t0 = performance.now()
      const token = buildGenRef.current.bump()
      restoreIntentRef.current = false
      reviewImportedCoinsRef.current = false
      const fallback = opts.fallback !== false && from !== n
      const owner = fallback ? {} : null
      if (owner) buildFailureReportedRef.current = owner
      let settled = false
      let __tBuild = 0
      try {
        // Pairings belong to the departing identity.
        runSessionTeardown('profile')
        profileTransitionRef.current = true
        try {
          await teardownBuiltWallet()
          const __tTeardown = performance.now()
          await setActiveProfile(n)
          await reloadProfileCaches()
          await setItem(
            'finalConfig',
            JSON.stringify({ wabUrl: 'noWAB', method: 'mnemonic', network: record.network, storageUrl: 'local' })
          )
          if (__DEV__) {
            console.warn(
              `[perf] switchProfile teardown ${(__tTeardown - __t0).toFixed(0)}ms, ` +
                `store+caches ${(performance.now() - __tTeardown).toFixed(0)}ms`
            )
          }
          pendingAutoBuildRef.current = true
          finalizeConfig({ wabUrl: 'noWAB', method: 'mnemonic', network: record.network, storageUrl: 'local' })
        } finally {
          profileTransitionRef.current = false
        }
        setAutoBuildRequest(r => r + 1)
        __tBuild = performance.now()
        settled = await waitForRebuild(token)
      } finally {
        if (owner && buildFailureReportedRef.current === owner) buildFailureReportedRef.current = null
      }
      if (__DEV__) {
        console.warn(
          `[perf] switchProfile build ${(performance.now() - __tBuild).toFixed(0)}ms, ` +
            `total ${(performance.now() - __t0).toFixed(0)}ms`
        )
      }
      if (walletBuiltRef.current || !buildGenRef.current.isCurrent(token)) return true
      // Still building: not a failure to fall back from (see switchNetwork).
      if (!settled) return false

      if (fallback) {
        logWithTimestamp(F, `Profile ${n} failed to build; returning to profile ${from}`)
        onToast?.(t('profile_switch_failed', { profile: profileLabel(record, t) }), { type: 'error' })
        await switchProfileImplRef.current?.(from, { fallback: false })
      }
      return false
    },
    [teardownBuiltWallet, reloadProfileCaches, setItem, finalizeConfig, waitForRebuild, onToast, t]
  )
  const switchProfileImplRef = useRef<typeof switchProfileImpl | null>(null)
  switchProfileImplRef.current = switchProfileImpl

  /** One switch or add at a time, reported through `switchingProfile` from the tap until the build lands. */
  const runProfileTransition = useCallback(async (work: () => Promise<unknown>) => {
    if (switchInFlightRef.current) return
    switchInFlightRef.current = true
    setSwitchingProfile(true)
    try {
      await work()
    } finally {
      switchInFlightRef.current = false
      setSwitchingProfile(false)
    }
  }, [])

  const switchProfile = useCallback(
    async (n: number) => {
      const record = getProfilesState().profiles[n]
      if (n === getActiveProfileIndex() || !record || record.deleted) return
      await runProfileTransition(() => switchProfileImpl(n))
    },
    [runProfileTransition, switchProfileImpl]
  )
  switchProfileRef.current = switchProfile

  /** Append the next profile on mainnet and switch to it. If this seed already
   * backed that profile up (a profile discovery missed), its history comes back,
   * on each network the first time the profile is built there. */
  const addProfile = useCallback(async () => {
    if (!profilesSupported) return
    await runProfileTransition(async () => {
      const record = await appendProfile('main', { restorePending: BACKUP_CHAINS })
      await switchProfileImpl(record.index)
    })
  }, [profilesSupported, runProfileTransition, switchProfileImpl])

  /**
   * Withdraw a removed profile's device registration so the phone stops being
   * woken for an identity it no longer shows. Called once the profile is
   * tombstoned and purged, best effort: it never rejects and is bounded in time,
   * so the removal neither fails for it nor waits long on it. It works from what
   * the device recorded when it registered, so the purge having swept the
   * profile's own settings does not matter. The registration is withdrawn
   * through the build that holds the profile's signing identity (the switch to
   * profile 0 built it while the profile was still live). A withdrawal that does
   * not get through leaves the profile's marker on record, and the next build
   * derives the profile's key again to ask once more (see buildWalletFromMnemonic):
   * with no such build now, the marker simply waits for that.
   */
  const unregisterRemovedProfilePush = useCallback(
    async (target: { index: number; identityKey: string }): Promise<void> => {
      await profilePushRef.current?.unregister([target.identityKey])
    },
    []
  )

  /**
   * Everything the removal flow needs, captured NOW. The open storage, the user
   * id, the signer and the inbox pass all change under a switch, and a flow that
   * read them late would be asking the next profile's wallet. The flow itself
   * (core/profiles/removeProfile) decides nothing about this device: it only
   * calls what is handed to it here.
   */
  const makeRemovalDeps = useCallback((): RemoveProfileDeps => {
    const index = getActiveProfileIndex()
    const network = getProfilesState().profiles[index]?.network ?? selectedNetwork
    const openStorage = storage
    const userId = walletUserId
    const permissionsManager = getManagers().permissionsManager
    const creditInbox = creditInboxPassRef.current
    const runtime = mandalaRef.current
    const registry = getHandleRegistryConfig(network)
    const client = registry
      ? createHandleRegistryClient({ pinned: { domain: registry.domain, url: registry.url } })
      : null
    // Bound to the admin originator, like the Profile screen's: signing our own
    // certificate must never raise a permission prompt.
    const signer = permissionsManager
      ? (bindOriginator(permissionsManager, adminOriginator) as unknown as ProfileSigner)
      : null
    const registration = client && signer && openStorage ? { client, signer, storage: openStorage } : null

    return {
      index,
      supported: profilesSupported,
      activeIndex: getActiveProfileIndex,
      record: () => getProfilesState().profiles[index],
      ready: () => walletBuiltRef.current && !!openStorage && userId !== null && !!creditInbox && !!permissionsManager,
      // NetInfo's "offline" is a cached snapshot on iOS; believe it only if a live request agrees.
      online: async () => (await getOnline()) || (await probeOnline()),
      liveIdentityKey: async () =>
        (await permissionsManager?.getPublicKey({ identityKey: true }, adminOriginator))?.publicKey,
      // A release that timed out leaves a journal behind, which the emptiness
      // check would then refuse: finish it first. Only "no answer" leaves it open.
      settleHandleJournal: async () => (registration ? (await resumePending(registration)).kind !== 'pending' : true),
      checkEmpty: async identityKey => {
        if (!openStorage || userId === null || !creditInbox) return { ok: false, reasons: ['check-failed'] }
        const open = await assertProfileEmpty(openStorage, userId, {
          creditInbox: async () => {
            const pass = await creditInbox()
            // A token box that could not be read is an inbox nobody has looked
            // into, which is not an empty one: the check cannot be made.
            if (pass.incomplete) throw new Error('the token inbox could not be read')
            // Not told means not known: a missing flag blocks, as a pending one does.
            return { attention: pass.attention, pending: pass.pending !== false }
          },
          mandalaBalances: runtime ? () => runtime.balances() : undefined
        })
        // The open storage is one network's database, and the removal deletes the
        // profile's databases on every network: look into the rest.
        const rest = await assertOtherNetworksEmpty(identityKey, walletDatabasesOf(identityKey, openStorage.dbName))
        return combineEmpty(open, rest)
      },
      // No registry for this network: no handle can exist, so there is nothing to release.
      lookupHandle: async identityKey => {
        if (!client) return { kind: 'none' }
        const seen = await client.lookupProfile(identityKey)
        return seen.kind === 'found' ? { kind: 'found', paymail: seen.profile.paymail } : { kind: seen.kind }
      },
      releaseHandle: async paymail =>
        registration ? releaseHandle(registration, { paymail }) : { kind: 'unavailable' as const },
      // The normal switch: it also disconnects the paired session before anything
      // is torn down. Built and on profile 0 is what "landed" means.
      switchToDefault: async () => (await switchProfileImpl(0)) && walletBuiltRef.current,
      // The profile's wallet is down now: every one of its databases, from the files.
      checkClosed: identityKey => assertDatabasesEmpty(identityKey, walletDatabasesOf(identityKey)),
      tombstone: identityKey => updateProfile(index, { deleted: true, identityKey }),
      purge: async target => {
        await purgeProfile(target, profilePurgeIo)
      },
      unregisterPush: unregisterRemovedProfilePush
    }
  }, [
    selectedNetwork,
    storage,
    walletUserId,
    getManagers,
    adminOriginator,
    profilesSupported,
    switchProfileImpl,
    unregisterRemovedProfilePush
  ])

  const checkProfileRemoval = useCallback(async (): Promise<ProfileRemovalCheck> => {
    if (switchInFlightRef.current) return { kind: 'refused', reason: 'busy' }
    return runProfileRemovalCheck(makeRemovalDeps())
  }, [makeRemovalDeps])

  const removeProfile = useCallback(async (): Promise<RemoveProfileResult> => {
    // Before the transition, which would otherwise answer a second tap with
    // nothing at all (it ignores a call made while one is running).
    if (switchInFlightRef.current) return { kind: 'refused', reason: 'busy' }
    const deps = makeRemovalDeps()
    const refusal = removalRefusal(deps)
    if (refusal) return { kind: 'refused', reason: refusal }
    let result: RemoveProfileResult = { kind: 'refused', reason: 'busy' }
    await runProfileTransition(async () => {
      setRemovingProfile(deps.index)
      try {
        result = await removeProfileFlow(deps)
      } finally {
        setRemovingProfile(null)
      }
    })
    return result
  }, [makeRemovalDeps, runProfileTransition])

  // Auto-build wallet for returning users (mnemonic first, then recovered key).
  // Sets walletBuilding=true eagerly so other parts of the app (index.tsx
  // navigation) know not to react as if no wallet exists.
  useEffect(() => {
    // A profile switch is mid-way: it requests the build itself once ready.
    if (profileTransitionRef.current) return
    // Delete Wallet is mid-way and the secrets may still be there: building now
    // would bring the departing wallet back. Logout requests a build when it
    // ends (see loggingOutRef), which finds no wallet, or the one a failed
    // erasure left.
    if (loggingOutRef.current) return
    if (configStatus !== 'configured' || walletBuilt) return
    // Signal that a build attempt is starting. buildWalletFromMnemonic /
    // buildWalletFromRecoveredKey will clear this flag on completion or error.
    // Set before the secretsReady gate below, so the migration window is not
    // mistaken by the rest of the app for "this user has no wallet".
    setWalletBuilding(true)
    // Wait for the legacy-secret migration to settle. Reading a secret before
    // it does would report "no wallet" to an existing user on the first launch
    // after upgrading, and this effect would not re-fire to correct it.
    if (!secretsReady) return
    // From here the build actually starts (buildWalletFromMnemonic below sets
    // walletBuildingRef synchronously, in this same tick) — waitForRebuild can
    // stop treating this generation as "not yet started".
    pendingAutoBuildRef.current = false
    // A build on a network still waiting for its restore fails when the restore
    // cannot run (offline, the server down) — typically a cold start after the
    // app was killed during a switch's restore. A switch has its own fallback
    // (buildFailureReportedRef); anything else opens the network this profile
    // last built instead, which has its own database and nothing pending, so
    // nothing replays over it. The network stays pending, so the restore is
    // retried the next time it is built.
    const network = selectedNetworkRef.current
    const profile = getActiveProfile()
    const fallbackNetwork =
      !buildFailureReportedRef.current &&
      profile.restorePending?.includes(network) &&
      profile.lastBuiltNetwork !== undefined &&
      profile.lastBuiltNetwork !== network &&
      !profile.restorePending.includes(profile.lastBuiltNetwork)
        ? profile.lastBuiltNetwork
        : undefined
    const buildToken = buildGenRef.current.current()
    const owner = fallbackNetwork ? {} : null
    ;(async () => {
      if (owner) buildFailureReportedRef.current = owner
      buildThrewRef.current = false
      try {
        // Try mnemonic-based build first (calls getMnemonic internally)
        await buildWalletFromMnemonic()
        // Only missing mnemonic material allows a recovered-key fallback. A
        // restore failure must remain failed so the import screen can offer a
        // retry; a leftover WIF must not build over that partial replay.
        if (mnemonicMissingRef.current && !walletBuiltRef.current && !walletBuildingRef.current) {
          const recoveredWif = await getRecoveredKey()
          if (recoveredWif) {
            await buildWalletFromRecoveredKey(recoveredWif)
          } else {
            // No mnemonic and no recovered key — genuinely no wallet to build
            setWalletBuilding(false)
          }
        }
      } finally {
        if (owner && buildFailureReportedRef.current === owner) buildFailureReportedRef.current = null
      }
      if (
        fallbackNetwork &&
        !walletBuiltRef.current &&
        !walletBuildingRef.current &&
        // The build ran and threw, whatever the step (its restore, migrate, the
        // registry): this owner suppressed the generic toast, so it reports
        // every such failure. Not a missing secret, where no build ran.
        buildThrewRef.current &&
        buildGenRef.current.isCurrent(buildToken)
      ) {
        logWithTimestamp(F, `${network} failed to build; opening ${fallbackNetwork}`)
        reportNetworkFailedRef.current(network)
        await switchNetworkRef.current?.(fallbackNetwork, { fallback: false })
      }
    })()
  }, [
    configStatus,
    walletBuilt,
    secretsReady,
    buildWalletFromMnemonic,
    buildWalletFromRecoveredKey,
    getRecoveredKey,
    autoBuildRequest
  ])

  // Settings are AsyncStorage-only — no on-chain sync needed

  // ── Background local payment pending-queue processing ──
  // After wallet build completes, attempt to internalize any local payments
  // that were received while offline. A NetInfo listener then re-triggers
  // whenever the device comes back online so the queue drains automatically.
  useEffect(() => {
    if (!walletBuilt || !managers.permissionsManager || !storage) return

    const tryProcess = async () => {
      // Two triggers (wallet build + reconnect) can fire close together;
      // processPending mutates a shared queue, so only let one run at a time.
      if (localPayProcessingRef.current) return
      localPayProcessingRef.current = true
      try {
        let online = false
        try {
          online = await getOnline()
        } catch {
          online = false
        }
        if (!canInternalizePending(online)) return
        const results = await processPending(
          managers.permissionsManager as any,
          storage,
          adminOriginator,
          undefined,
          // How a TOKEN frame's receipt settled, for the `color_transfers`
          // journal (held / settled / refused), and the lib's recipient path
          // that verifies and credits it (B7). Read off the ref on every pass:
          // the runtime is rebuilt with the wallet. The journal hook's own
          // failure is never the payment's, and until a row lands the missing
          // row holds the tx from broadcast (W1).
          mandalaRef.current?.nearby.onReceived,
          mandalaRef.current?.nearby.accept
        )
        const successes = results.filter(r => r.success)
        if (successes.length > 0) {
          // The activity list and balance re-read on this version; without it
          // a payment credited here stayed invisible until a manual refresh.
          setTxStatusVersion(v => v + 1)
          setLocalPayNotification({
            message:
              successes.length === 1
                ? t('local_pay_added')
                : t('local_pay_added_multiple', { count: successes.length }),
            type: 'success'
          })
        }
      } catch {
        // Best-effort — failures are recorded per-entry in the queue
      } finally {
        localPayProcessingRef.current = false
      }
    }

    // Run immediately after wallet build
    tryProcess()
    void replayPendingAborts({
      wallet: managers.permissionsManager as {
        abortAction: (args: { reference: string }, originator?: string) => Promise<{ aborted?: boolean } | void>
        verifyHmac: NonNullable<typeof managers.permissionsManager>['verifyHmac']
      },
      storage
    }).then(result => {
      // XR-102: an entry replayPendingAborts dropped as untrusted (missing or
      // mismatching authority tag) never called abortAction at all, so
      // whatever it named — if it was even real — is unaffected; the only
      // thing to tell the user is that a stored release record was ignored,
      // in case a payment still looks stuck (Activity's manual per-row
      // Cancel remains available either way, and does not depend on this
      // queue).
      if (result.droppedUntrusted > 0) {
        setLocalPayNotification({
          message: `${t('local_pay_pending_abort_dropped_title')}. ${t('local_pay_pending_abort_dropped_body')}`,
          type: 'error'
        })
      }
    })
    // P1-3: a decline is the payee's own unverifiable claim that nothing was
    // queued (see build.ts's `watchDeclinedAbort`). Checked at the same
    // cadence as the pending-abort replay above — wallet build and every
    // reconnect — so a declined txid that reaches the chain anyway is
    // surfaced as a background notice rather than silently missed. Never
    // blocks anything: the inputs were already freed when the decline
    // was recorded.
    void verifyDeclinedAborts({
      storage,
      getStatusForTxids: async txids => {
        const services = storage.getServices() as {
          getStatusForTxids?: (txids: string[]) => Promise<{ results?: { txid: string; status: string }[] }>
        }
        if (typeof services.getStatusForTxids !== 'function') return {}
        return services.getStatusForTxids(txids)
      }
    }).then(surfaced => {
      if (surfaced.length > 0) {
        setLocalPayNotification({
          message: `${t('local_pay_decline_broadcast_title')}. ${t('local_pay_decline_broadcast_body')}`,
          type: 'error'
        })
      }
    })

    // Also run when connectivity is restored
    const unsubscribe = subscribeOnline(online => {
      if (online) tryProcess()
    })

    return () => unsubscribe()
  }, [walletBuilt, managers.permissionsManager, storage, adminOriginator, t])

  // ── Background legacy-address sweep ──
  // "Get paid → a conventional wallet" is: show the address, and money appears.
  // The user never has to return to a screen, so the poll cannot live in one.
  // Bounds live in utils/pay/watchlist.ts (which addresses are eligible) and
  // utils/pay/sweeper.ts (when a pass may run at all).
  useEffect(() => {
    const wallet = managers.permissionsManager
    if (!walletBuilt || !wallet || !storage) return
    // Watching an address means asking WhatsOnChain about it; a network with
    // no WhatsOnChain has no address rail to sweep.
    const woc = wocConfigFor(selectedNetwork)
    if (!woc) return

    let cancelled = false
    // Assume online until NetInfo says otherwise: a first pass that fails on a
    // dead network is harmless (every address stays watched), while waiting for
    // the first NetInfo event would delay the common case.
    let online = true
    // Ticks still to sit out after a WhatsOnChain 429. Every tick spends one,
    // including the app-active and back-online ones, so none of them can reach
    // WhatsOnChain while the backoff is pending.
    let backoffTicks = 0

    const tick = async () => {
      if (cancelled) return
      const backoff = consumeBackoff(backoffTicks)
      backoffTicks = backoff.remaining
      if (backoff.skip) return
      if (
        !shouldSweepNow({
          walletBuilt: true,
          appActive: AppState.currentState === 'active',
          online,
          inFlight: addressSweepingRef.current
        })
      ) {
        return
      }
      addressSweepingRef.current = true
      try {
        const outcomes = await runSweep({
          wallet: wallet as any,
          storage: storage as any,
          adminOriginator,
          woc
        })
        const total = sweptTotal(outcomes)
        if (total > 0 && !cancelled) {
          // The internalizeAction inside the sweep IS the inbound history entry
          // (labels: legacy, inbound, …), so a toast is all that is left to do.
          // Formatted in BSV deliberately: formatAmount divides by
          // satoshisPerUSD for a USD display, and this context has no exchange
          // rate — sats are always correct, a fiat figure computed from a zero
          // rate is not.
          setLocalPayNotification({
            message: t('pay_address_swept', { amount: formatAmount(total, 'BSV') }),
            type: 'success'
          })
        }
      } catch (error) {
        // Best-effort. Every address stays watched and the next tick retries —
        // except after a rate limit, which sits out SWEEP_BACKOFF_TICKS first.
        backoffTicks = backoffAfterSweepError(error, backoffTicks)
      } finally {
        addressSweepingRef.current = false
      }
    }

    const netUnsubscribe = subscribeOnline(next => {
      online = next
      // Coming back online is worth a pass now rather than at the next tick.
      if (online) void tick()
    })
    const appSubscription = AppState.addEventListener('change', next => {
      if (next === 'active') void tick()
    })
    const interval = setInterval(() => void tick(), SWEEP_INTERVAL_MS)
    void tick()

    return () => {
      cancelled = true
      clearInterval(interval)
      netUnsubscribe()
      appSubscription.remove()
    }
  }, [walletBuilt, managers.permissionsManager, storage, adminOriginator, selectedNetwork, t])

  // Top the header window up whenever signal returns, so the next time we go
  // underground the window already reaches the tip.
  //
  // Reuses the HeaderStore instance already opened by buildWallet's background
  // init (held in headerStoreRef) instead of calling HeaderStore.open again.
  // Re-opening on every reconnect would re-scan the whole .bin file and rebuild
  // the in-memory roots array from scratch on the JS thread each time — for a
  // year of mainnet headers that's the same ~52,000-iteration cost the initial
  // open pays, and NetInfo can fire "online" repeatedly (wifi↔cellular
  // handoffs) without ever having gone offline. If the background init hasn't
  // populated the ref yet, this pass is skipped — the init's own online check
  // covers that case, and the next reconnect retries.
  //
  // The chain check is defense in depth: offlineChaintracksRef/headerStoreRef
  // are cleared together in rebuildWallet, switchNetwork, and the unmount
  // cleanup, and the background init only pairs them under an identity guard,
  // so the two should never point at different chains — but this effect reads
  // both refs fresh on every reconnect, independent of that init's own
  // guarding, so it re-validates the pairing itself before syncing rather than
  // trusting it was never broken.
  //
  // Reconnects alone left the window hours behind on a phone that stayed on
  // one network, which an offline payee then pays for by refusing any coin
  // mined since. So the same pass also runs on returning to the foreground and
  // every HEADER_SYNC_INTERVAL_MS while online (see headerSyncTriggers.ts).
  useEffect(() => {
    if (!walletBuilt) return
    return startHeaderSyncTriggers({
      sync: async () => {
        const ct = offlineChaintracksRef.current
        const store = headerStoreRef.current
        if (!ct || !store) return
        if (store.chain !== toWalletChain(selectedNetwork)) return
        await runHeaderSync(store, ct)
      },
      isOnline: getOnline,
      subscribeOnline,
      subscribeForeground: cb => {
        const sub = AppState.addEventListener('change', next => {
          if (next === 'active') cb()
        })
        return () => sub.remove()
      }
    })
  }, [walletBuilt, selectedNetwork, runHeaderSync])

  // Feed the drain's and the backup push's online gates, arming an immediate pass on
  // reconnect. Both are gated on the app's single online signal.
  useEffect(() => {
    if (!walletBuilt) return
    return subscribeOnline(online => {
      TaskSendOffline.noteConnectivity(online)
      TaskCreditInbox.noteConnectivity(online)
      TaskDrainOutbox.noteConnectivity(online)
      TaskBackupPush.noteConnectivity(online)
      // Back online: the module settles what was credited or handed over
      // offline (single-flight with the drain tick), and a row that settled
      // releases its held tx on the drain's next pass.
      if (online) void releaseAfterTokenSettle(mandalaRef.current?.settleAll(), 'reconnect')
    })
  }, [walletBuilt])

  // Monitor watchdog. A pass loop that stops — a task's await that never
  // resolves, or a throw out of runOnce's own logging — leaves every unsent
  // request at 'sending' with nothing else in the app able to broadcast it
  // (2026-09-18: two BSV sends stuck until a force-quit). No completed pass
  // for MONITOR_STALL_MS while the app is active means the loop is gone;
  // restart it on the same monitor. 2 min, not 1: a healthy pass is ~5 s
  // apart but a slow network task can legitimately hold one for a while, and
  // restarting a healthy loop is the one thing this must never do.
  useEffect(() => {
    if (!walletBuilt) return
    const check = () => {
      if (AppState.currentState !== 'active') return
      const supervisor = monitorSupervisorRef.current
      if (!supervisor || monitorRef.current === null) return
      if (!supervisor.isStalled(MONITOR_STALL_MS)) return
      const stalledForMs = Date.now() - supervisor.lastPassAt
      console.warn(`[WalletContext] monitor loop stalled for ${Math.round(stalledForMs / 1000)}s; restarting it`)
      if (supervisor.restart()) {
        // Best-effort: the stalled pass may be holding the very connection this
        // writes to. Never awaited, never allowed to throw.
        monitorRef.current
          ?.logEvent('Watchdog', `restarted monitor loop after ${Math.round(stalledForMs / 1000)}s without a pass`)
          .catch(() => {})
      }
    }
    const interval = setInterval(check, 30_000)
    return () => clearInterval(interval)
  }, [walletBuilt])

  // Fetch Arcade status events when app returns to foreground
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextAppState: AppStateStatus) => {
      const wasBackground = appStateRef.current.match(/inactive|background/)
      const isNowForeground = nextAppState === 'active'

      if (wasBackground && isNowForeground) {
        void releaseAfterTokenSettle(mandalaRef.current?.settleAll(), 'foreground')
        // The loop's timers were frozen with the app; the gap is the OS's, not
        // the monitor's. Without this the first watchdog check after a long
        // background would restart a healthy loop.
        monitorSupervisorRef.current?.touch()
        const monitor = monitorRef.current
        if (monitor) {
          monitor.fetchSSEEvents().then(count => {
            if (count > 0) setTxStatusVersion(v => v + 1)
          })
        }

        // Reconnects that happened while backgrounded may not replay as a
        // NetInfo event on resume; if work is pending, ask for a pass and let
        // the trigger's online gate decide.
        if (TaskSendOffline.hasPending) TaskSendOffline.requestNow()
        TaskCreditInbox.requestNow()
        if (TaskDrainOutbox.hasPending) TaskDrainOutbox.requestNow()
        // A notification permission granted from OS Settings, or a token the OS
        // rotated while away, registers on return. No-ops when already current.
        void pushSyncRef.current?.()
      }

      appStateRef.current = nextAppState
    })

    return () => subscription.remove()
  }, [])

  // Relock-on-unplug for injected persistent readers. Native iOS and Android
  // drivers are ceremony-scoped: the ceremony owns discovery and its listener
  // through signer release, including Android USB unplug events.
  //
  // Session-based drivers are skipped here so no hardware reader or NFC sheet
  // is opened at launch. See ceremony.ts for their scoped listener lifecycle.
  useEffect(() => {
    const driver = getVaultDriver()
    if (!driver || driver.sessionBased) return
    driver.start()
    const off = driver.onKeyEvent(e => {
      if (e.type === 'detached') {
        vaultCeremony.notifyKeyDetached()
      } else if (e.type === 'attached') {
        vaultCeremony.notifyKeyAttached()
      } else {
        // session-failed: the session died before any key connected. Never
        // emitted by a persistent reader today, but must not read as attach.
        vaultCeremony.notifySessionFailed(e.code)
      }
    })
    return () => {
      off()
      try {
        driver.stop()
      } catch {}
    }
  }, [])

  // Cleanup monitor on unmount
  useEffect(() => {
    return () => {
      try {
        monitorRef.current?.stopTasks()
      } catch {}
      pushDetachRef.current?.()
      pushDetachRef.current = undefined
      pushSyncRef.current = undefined
      profilePushRef.current = undefined
      pushOtherProfileKeysRef.current = []
      backupKeyRef.current = undefined
      creditInboxPassRef.current = undefined
      if (ledgerBumpTimerRef.current) {
        clearTimeout(ledgerBumpTimerRef.current)
        ledgerBumpTimerRef.current = null
      }
      monitorRef.current = null
      offlineChaintracksRef.current = undefined
      headerStoreRef.current = undefined
      clearVaultScopes()
      vaultCeremony.cancel()
    }
  }, [])

  const logout = useCallback((): Promise<boolean> => {
    logWithTimestamp(F, 'Logout')
    // A build still running for the departing wallet must never publish (nor
    // record its identity into the fresh profile store).
    buildGenRef.current.bump()
    // Synchronous on purpose: invalidate transfer tokens and release any PIN /
    // hardware session before monitor or storage teardown yields.
    clearVaultScopes()
    vaultCeremony.cancel()
    // And stop the color module starting any new token submit; its store is
    // the database destroyed below.
    disposeColorModule(colorRef)
    // XR-018: a live paired RPC socket otherwise outlives logout/wallet
    // deletion — the peer would keep dispatching allowlisted BRC-100 methods
    // against a wallet the user believes they've logged out of.
    runSessionTeardown('logout')
    withdrawCurrentPrompts()
    // The IIFE's promise IS returned (unlike the old fire-and-forget version):
    // XR-107 needs the caller to await the verified outcome of the secret
    // erasure below, not just the synchronous kickoff. This does not
    // reintroduce the yield-before-first-synchronous-step problem the old
    // comment warned about — everything above this point already ran
    // synchronously before any promise existed to await.
    return (async () => {
      try {
        // No build may start until this logout has ended. Set here, in the
        // try, so the finally always clears it; nothing above has yielded, so
        // no effect can have run in between.
        loggingOutRef.current = true
        return await runLogout()
      } finally {
        // The auto-build effect was held off for the whole logout, so ask it
        // once now: with the secrets gone it finds no wallet and settles; if
        // the erasure failed, it opens the wallet that is still there.
        loggingOutRef.current = false
        setAutoBuildRequest(r => r + 1)
      }
    })()

    async function runLogout(): Promise<boolean> {
      // Push listeners and the registration sync belong to the wallet being
      // torn down; nothing may fire them against it from here on.
      pushDetachRef.current?.()
      pushDetachRef.current = undefined
      pushSyncRef.current = undefined
      const profilePush = profilePushRef.current
      profilePushRef.current = undefined
      pushOtherProfileKeysRef.current = []
      backupKeyRef.current = undefined
      creditInboxPassRef.current = undefined
      // The phone must stop being woken for identities this wallet no longer has:
      // withdraw every profile's registration, started now while the build's
      // signing identities are still in hand and awaited before the sweep below
      // takes the markers it works from. Best effort and bounded in time, so a
      // server that does not answer cannot hold Delete Wallet. It never rejects.
      const pushUnregistered = profilePush?.unregister()

      // Tear the wallet down the same way rebuildWallet does. Logout used to
      // skip this, which orphaned a running monitor AND left the SQLite
      // connection open: a re-import of the same phrase then opened a second
      // connection to the SAME file with a second monitor on top — the
      // "database is locked" contention that corrupted expo-sqlite state and
      // crashed the 2026-08-22 vault deposit.
      {
        const monitor = monitorRef.current
        if (monitor) {
          monitorRef.current = null
          await stopMonitorAndDrain(monitor, monitorSupervisorRef.current)
        }
      }
      offlineChaintracksRef.current = undefined
      headerStoreRef.current = undefined
      backupIdentityRef.current = null
      setSeedOfLastBuild(null)
      if (storage) {
        const dbName = storage.dbName
        if (storage.db) {
          try {
            await storage.destroy()
          } catch {}
        }
        // XQ-008: destroy() only closes the connection — it never deleted the
        // underlying .db file(s) or the walletDbRegistry entry that points at
        // them, so a "deleted" wallet's complete plaintext history stayed on
        // disk indefinitely and silently reattached with everything intact if
        // the same mnemonic was ever built again on this device. dbName is a
        // plain field that survives destroy(), so it is still readable after
        // the connection is closed.
        try {
          await purgeRegisteredDbFiles(dbName, SQLite.deleteDatabaseAsync)
        } catch (err) {
          console.warn('[logout] failed to purge wallet db file(s)/registry', err)
        }
      }
      // Every wallet profile is part of this wallet: purge each one's databases
      // on every network (and its ARC token), not just the one that was open.
      // A profile discovered but never built here has no identity recorded and
      // so no database on this device.
      for (const profile of getProfilesState().profiles) {
        if (profile.identityKey) {
          try {
            await purgeIdentityDbFiles(profile.identityKey.slice(-8), SQLite.deleteDatabaseAsync)
          } catch (err) {
            console.warn(`[logout] failed to purge profile ${profile.index} db file(s)`, err)
          }
        }
        await clearArcApiTokensForProfile(profile.index)
      }
      // Back to a single default profile BEFORE configStatus resets below: that
      // re-runs the startup config effect, which must not reload the departed
      // wallet's profile (and its network) from storage. Reset even if the
      // secret erasure further down fails — those databases are already gone.
      await resetProfiles()
      setProfilesSupported(false)
      setStorage(null)
      mandalaRef.current = undefined
      setMandala(undefined)

      clearVaultScopes()
      updateManagers({})
      setConfigStatus('initial')
      walletBuiltRef.current = false
      setWalletBuilt(false)
      walletBuildingRef.current = false
      setWalletBuilding(false)
      setWalletUserId(null)

      // The home screen shows this cached figure immediately on mount, before
      // its own balance read resolves — logout must not leave the departed
      // wallet's number sitting there for the next (walletless) mount to
      // paint. Sweep every network's cache, not just the current one.
      try {
        const keys = await AsyncStorage.getAllKeys()
        const stale = keys.filter(k => k.startsWith('cached_wallet_balance_'))
        // XR-058: the legacy (pre-network-scoping) `Balance` component wrote
        // an exact, unscoped `cached_wallet_balance` key with no trailing
        // underscore, which the prefix filter above never matches. Nothing
        // reads that key any more, but an install that still carries one
        // from before the fix should have it swept here too.
        if (await AsyncStorage.getItem('cached_wallet_balance')) stale.push('cached_wallet_balance')
        if (stale.length > 0) await AsyncStorage.multiRemove(stale)
      } catch (err) {
        console.warn('[logout] failed to clear cached balance', err)
      }

      // A departed wallet's push cursor must not linger to be misread as THIS device
      // already having backed up the next wallet built here — deviceId never changes
      // across a logout/re-import on the same install (see deviceId.ts and XR-009), so an
      // unscoped Wallet Check read would otherwise inherit it. Sweeps every identity's
      // cursor, not just the one just logged out of, same as the balance-cache sweep above.
      // Every non-default profile's device state (avatar, connections, ARC and
      // MessageBox overrides, auto-approve, caches) lives under a `__p<n>` key.
      //
      // The backup opt-out is per profile, so profile 0's bare key goes too: the next
      // wallet built here starts with backup ON instead of inheriting this one's opt-out.
      //
      // The push registration markers (identity keys and the token) are not
      // profile-scoped and belong to this wallet too. The unregistration started above
      // works from them, so it is finished before they go.
      await pushUnregistered
      try {
        const keys = await AsyncStorage.getAllKeys()
        const stale = keys.filter(
          k =>
            PROFILE_KEY_SUFFIX_RE.test(k) ||
            k === BACKUP_PUSH_ENABLED_KEY ||
            k === PUSH_REGISTRATION_KEY ||
            k === PUSH_REGISTRATION_OWNER_KEY
        )
        if (stale.length > 0) await AsyncStorage.multiRemove(stale)
      } catch (err) {
        console.warn('[logout] failed to clear profile state', err)
      }

      try {
        const keys = await AsyncStorage.getAllKeys()
        const stale = keys.filter(k => k.startsWith('backupCursor-'))
        if (stale.length > 0) await AsyncStorage.multiRemove(stale)
      } catch (err) {
        console.warn('[logout] failed to clear backup cursor', err)
      }

      // Awaited, and it removes the KEK along with the ciphertexts: leaving the
      // key behind would make the next cold start prompt for a wallet that no
      // longer exists. Works while locked, since deleting needs no key.
      //
      // XR-107: its result is real, read-back-verified evidence of whether a
      // legacy plaintext mnemonic/recoveredKey/password actually got erased —
      // not a guess. A `false` here must fail closed: skip the attestation
      // clear and the navigation below (both of which tell the rest of the
      // app "this wallet is gone") and report the failure to the caller
      // instead, so the UI can show an error and let the user retry rather
      // than silently behaving as though "Delete Wallet" fully succeeded.
      const erased = await deleteAllWalletKeys()
      if (!erased) {
        console.warn('[logout] legacy secret erasure could not be verified; not reporting Delete Wallet as complete')
        return false
      }

      // The attestation is per wallet. "Delete Wallet" routes here, so leaving
      // it behind would let the NEXT wallet on this device inherit a backup it
      // never made. Deliberately not awaited: a storage failure must not strand
      // the user mid-logout with no navigation.
      backupAttestation.clearAll().catch(err => {
        console.warn('[backupAttestation.clearAll]', err)
      })

      // dismissAll() leaves exactly one screen on the stack, so this has to
      // REPLACE it: push() would add a second /index on top of the one already
      // there and leave two Browsers mounted.
      const { router } = loadExpoRouter()
      router.dismissAll()
      router.replace('/')
      return true
    }
  }, [deleteAllWalletKeys, storage])

  /**
   * Reconcile ONE transaction against the network, and repair it if the local
   * record disagrees with reality.
   *
   * Three outcomes:
   *  - 'confirmed': a merkle proof exists; record it, the tx is settled.
   *  - 'pending':   the tx is on-chain (or too recent to judge) but unproven —
   *                 leave it alone, it is legitimately in flight.
   *  - 'failed':    the tx is NOT on-chain, the local record still claims it is
   *                 in flight, and it is old enough that propagation cannot
   *                 explain it. Mark it failed, which RELEASES the inputs it had
   *                 reserved (see storage's updateTransactionStatus).
   *
   * The 'failed' branch fills a real gap: the monitor's TaskFailAbandoned only
   * reaps 'unprocessed'/'unsigned', so a 'sending' transaction whose broadcast
   * silently failed shows "Broadcasting" forever and holds its inputs hostage.
   */
  const refreshProof = useCallback(
    async (txid: string, opts?: { neverFail?: boolean }): Promise<'confirmed' | 'pending' | 'failed'> => {
      if (!storage) throw new Error('Storage not available')

      // With no WhatsOnChain there is no second opinion to ask: leave the
      // transaction to the monitor's own (Arcade) proof checks.
      const woc = NETWORKS[selectedNetwork].woc
      if (!woc) return 'pending'

      const res = await wocLimitedFetch(`${woc.apiBase}/v1/bsv/${woc.segment}/tx/${txid}/proof/bump`)

      if (res.ok) {
        // XR-059 remainder: a compromised/misbehaving configured indexer must
        // not be able to force an unbounded hex-decode here just by sending
        // back an oversized (or malformed) proof body — same guard as
        // address.ts's parseWocBeefBody / beefRepair.ts's refetchAtomicBeef.
        // An oversized/invalid proof is indistinguishable from "no usable
        // proof yet", so this fails closed to 'pending', exactly like a 404.
        const bumpHex = boundedHexResponse(await res.text(), MAX_HEX_RESPONSE_CHARS)
        if (bumpHex === undefined) return 'pending'
        const merklePath = MerklePath.fromHex(bumpHex)
        const merkleRoot = merklePath.computeRoot(txid)
        const ct = offlineChaintracksRef.current
        if (!ct || !(await ct.isValidRootForHeight(merkleRoot, merklePath.blockHeight))) {
          return 'pending'
        }

        const store = headerStoreRef.current
        let headerHash = store && store.tipHeight === merklePath.blockHeight ? store.tipHash : ''
        if (!headerHash) {
          try {
            const header = await ct.findHeaderForHeight(merklePath.blockHeight)
            headerHash = header?.hash ?? ''
          } catch {
            return 'pending'
          }
        }
        if (!headerHash) return 'pending'

        // Through the req when there is one; written directly when there is
        // not (a half-internalized payment has a row and an output but no req —
        // see pay/recordProof.ts). The direct path needs the raw bytes, which
        // an internalized row may not hold, so they come from the same source
        // as the proof.
        const proof = provenTxFromBump({ merklePath, txid, headerHash })
        await recordProof(storage, {
          txid,
          proof,
          fetchRawTx: async () => {
            const r = await wocLimitedFetch(`${woc.apiBase}/v1/bsv/${woc.segment}/tx/${txid}/hex`)
            if (!r.ok) throw new Error(`raw tx fetch failed: ${r.status}`)
            // XR-059 remainder: same unbounded-hex-decode gap as the BUMP
            // fetch above, on the raw-tx body this time. Throwing here (like
            // the !r.ok case just above) is refreshProof's existing
            // fail-closed shape for a raw-tx read it cannot trust.
            const hex = boundedHexResponse(await r.text(), MAX_HEX_RESPONSE_CHARS)
            if (hex === undefined) throw new Error('raw tx fetch: response too large or not valid hex')
            return Utils.toArray(hex, 'hex')
          }
        })
        setTxStatusVersion(v => v + 1)
        return 'confirmed'
      }

      // No proof. Before judging, find out whether the network has the tx at all.
      // A 404 on the proof endpoint alone is NOT evidence of failure — an
      // unconfirmed but perfectly healthy tx also has no proof.
      let onChain = false
      try {
        const head = await wocLimitedFetch(`${woc.apiBase}/v1/bsv/${woc.segment}/tx/hash/${txid}`)
        onChain = head.ok
        // XR-030: any other non-OK (429/500/401/403/...) is a service
        // problem, not proof of absence — only a 404 is authoritative.
        if (!onChain && !isChainAbsenceConfirmed(head.status)) return 'pending'
      } catch {
        // Network unreachable — we cannot prove absence, so never fail the tx.
        return 'pending'
      }
      if (onChain) return 'pending'

      // Not on chain. Only repair records that still claim to be in flight, and
      // only once propagation can no longer be the explanation — and only when
      // a person asked: the background repair sweep records proofs, it does
      // not decide that money is gone.
      if (opts?.neverFail) return 'pending'
      const txs = await storage.findTransactions({ partial: { txid }, noRawTx: true })
      const tx = txs[0]
      if (!tx || tx.status === 'failed' || tx.status === 'completed') return 'pending'

      // A queued/posting offline payment is expected not to be on chain yet —
      // failing it would release inputs the payee still holds. Same for an
      // 'import_hold' row (XR-085): a raw database import quarantines a
      // copied-in queued/posting row under that status precisely because it
      // may already be broadcast/handed off, so this lookup has to see it
      // too or shouldFailUnprovenTx below never learns the row is held and
      // can fail it on a stale, in-flight tx status alone.
      const db = storage.sqliteDb
      const rows = db ? await findOfflineActions(db, { status: ['queued', 'posting', 'import_hold'] }) : []
      const offlineStatus = rows.find(r => r.txid === txid)?.status
      if (
        shouldFailUnprovenTx({
          offlineStatus,
          txStatus: tx.status,
          updatedAtMs: tx.updated_at ? new Date(tx.updated_at).getTime() : 0,
          nowMs: Date.now()
        }) === 'pending'
      ) {
        if (offlineStatus === 'queued' || offlineStatus === 'posting') TaskSendOffline.requestNow()
        return 'pending'
      }

      // Releases the inputs this transaction had reserved and marks its outputs
      // unspendable — the same repair the monitor performs for abandoned rows.
      await storage.updateTransactionStatus('failed', tx.transactionId)
      setTxStatusVersion(v => v + 1)
      return 'failed'
    },
    [storage, selectedNetwork]
  )

  // ── Proof repair for transactions nothing else will prove ──
  // An `unproven` row with no proven_tx_req is invisible to TaskCheckForProofs
  // (see storage/methods/unprovenWithoutReqSql.ts for how one comes to exist).
  // Refresh each once per wallet build, proof-only: this never marks a
  // transaction failed.
  useEffect(() => {
    if (!walletBuilt || !storage) return
    let cancelled = false
    ;(async () => {
      let txids: string[] = []
      try {
        txids = await storage.findUnprovenTxidsWithoutReq()
      } catch {
        return
      }
      for (const txid of txids) {
        if (cancelled) return
        try {
          await refreshProof(txid, { neverFail: true })
        } catch {
          // Offline, or still unmined: the next build tries again.
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [walletBuilt, storage, refreshProof])

  const peekLastMissHeight = useCallback(() => offlineChaintracksRef.current?.peekLastMissHeight(), [])

  const runMonitorTask = useCallback(async (taskName: string): Promise<string> => {
    const monitor = monitorRef.current
    if (!monitor) return 'Monitor not running'
    try {
      return await monitor.runTask(taskName)
    } catch (e: any) {
      return `Error: ${e.message || 'unknown'}`
    }
  }, [])

  const DIAGNOSTIC_TASKS = new Set([
    'SendWaiting',
    'CheckForProofs',
    'CheckNoSends',
    'ReviewStatus',
    'MonitorCallHistory',
    'ArcadeSSE',
    'UnFail'
  ])

  const getMonitorTaskNames = useCallback((): string[] => {
    const monitor = monitorRef.current
    if (!monitor) return []
    return [...monitor._tasks, ...monitor._otherTasks].map(t => t.name).filter(n => DIAGNOSTIC_TASKS.has(n))
  }, [])

  // Fast, targeted repair. A FAILED transaction never confirms, but the toolbox
  // leaves the inputs it had reserved marked `spentBy` that dead txid — so the
  // coin reads as an unresolvable double-spend forever (WERR_REVIEW_ACTIONS on
  // every new spend, even though the output is still `spendable`). Null out
  // spentBy and restore spendable for every output still reserved by a failed
  // tx. Pure local SQL scoped to failed-tx reservations — NO per-UTXO network
  // scan (unlike checkUtxoSpendability), so it is instant and safe to run often.
  const releaseStuckReservations = useCallback(async (): Promise<string> => {
    if (!storage) return 'Storage not available'
    const db = (storage as any)?.sqliteDb
    if (!db?.runAsync) return 'DB not available'
    try {
      return await releaseStuckReservationsOnDb(db)
    } catch (e: any) {
      return `⚠ Release failed: ${e.message}`
    }
  }, [storage])

  const checkUtxoSpendability = useCallback(async (): Promise<string> => {
    if (!(await getOnline())) throw new Error('offline')
    if (!storage) return 'Storage not available'
    const wallet = managers?.permissionsManager
    if (!wallet) return 'Wallet not ready'

    // Clear stuck failed-tx reservations first (see releaseStuckReservations).
    const releaseResult = await releaseStuckReservations()
    const releasedNote = releaseResult === 'No stuck reservations found.' ? '' : releaseResult + '\n\n'

    const woc = NETWORKS[selectedNetwork].woc
    if (!woc) return releasedNote + 'Spendability check needs WhatsOnChain, which this network does not have.'
    const wocBase = `${woc.apiBase}/v1/bsv/${woc.segment}`

    // The shared WhatsOnChain limiter paces these, together with every other
    // WhatsOnChain request the app sends at the same time.
    const throttledFetch = wocLimitedFetch

    try {
      const outputs = await storage.findOutputs({
        partial: { spendable: true as any },
        noScript: true,
        txStatus: ['completed'] as any
      })
      if (outputs.length === 0) return releasedNote + 'No spendable outputs found.'

      const db = storage.sqliteDb
      const liveRows = db ? await findOfflineActions(db, { status: ['queued', 'posting'] }) : []
      const liveOfflineTxids = new Set(liveRows.map(r => r.txid).filter(Boolean))

      const lines: string[] = [`Found ${outputs.length} spendable output(s). Checking WoC...\n`]
      let spentCount = 0
      let unspentCount = 0
      let errorCount = 0
      let internalizedCount = 0

      for (const o of outputs) {
        if (!o.txid) {
          lines.push(`  outputId=${o.outputId} — no txid, skipped`)
          continue
        }
        let probe: UtxoProbe = { status: 'error' }
        let spendingTxid: string | undefined
        try {
          const controller = new AbortController()
          const timeout = setTimeout(() => controller.abort(), 10_000)
          let resp: Response
          try {
            resp = await throttledFetch(`${wocBase}/tx/${o.txid}/${o.vout}/spent`, {
              signal: controller.signal
            })
          } finally {
            clearTimeout(timeout)
          }
          if (resp.status === 404) {
            probe = { status: 'success', isUtxo: true }
          } else if (!resp.ok) {
            errorCount++
            lines.push(`  ERROR: ${o.txid}:${o.vout} — HTTP ${resp.status}`)
          } else {
            const spentData = await resp.json()
            const txid = spentData?.txid
            if (typeof txid === 'string' && txid) {
              spendingTxid = txid
              probe = { status: 'success', isUtxo: false }
            } else {
              errorCount++
              lines.push(`  ERROR: ${o.txid}:${o.vout} — HTTP 200 with no spending txid`)
            }
          }
        } catch (e: any) {
          errorCount++
          lines.push(`  ERROR: ${o.txid}:${o.vout} — ${e.message}`)
        }

        if (probe.status === 'error') continue
        if (probe.isUtxo === true) {
          unspentCount++
          continue
        }

        const release = shouldReleaseUtxo({
          online: true,
          txStatus: 'completed',
          txid: o.txid,
          liveOfflineTxids,
          probe
        })
        if (!release) {
          lines.push(`  SPENT: ${o.txid}:${o.vout} (${o.satoshis} sat) — not released (live offline_action)`)
          continue
        }

        // Second-source corroboration (misc-p2-01): a single WoC 200-with-txid
        // response is not enough to permanently mark a UTXO unspendable — WoC
        // can be wrong, stale, or answering for the wrong network, and this
        // path never writes spentBy, so nothing can ever restore a wrong call
        // later. Require the toolbox's own configured getUtxoStatus providers
        // to ALSO report the output as no longer a UTXO before committing.
        let utxoStatus: { status: 'success' | 'error'; isUtxo?: boolean } = { status: 'error' }
        try {
          const scriptedRows = await storage.findOutputs({ partial: { outputId: o.outputId } })
          const scripted = scriptedRows[0]
          const utxoServices = storage.getServices() as {
            hashOutputScript?: (script: string) => string
            getUtxoStatus?: (
              output: string,
              outputFormat?: string,
              outpoint?: string
            ) => Promise<{ status: 'success' | 'error'; isUtxo?: boolean }>
          }
          if (scripted?.lockingScript && utxoServices.hashOutputScript && utxoServices.getUtxoStatus) {
            const scriptHash = utxoServices.hashOutputScript(Utils.toHex(scripted.lockingScript))
            const result = await utxoServices.getUtxoStatus(scriptHash, undefined, `${o.txid}.${o.vout}`)
            utxoStatus = { status: result.status, isUtxo: result.isUtxo }
          }
        } catch {
          utxoStatus = { status: 'error' }
        }

        const markUnspendable = shouldMarkUnspendable({
          wocProbe: probe,
          wocSpendingTxid: spendingTxid,
          utxoStatus
        })
        if (!markUnspendable) {
          console.warn(
            `[walletCheck] WoC claims ${o.txid}:${o.vout} spent by ${spendingTxid || '(no txid)'} but the second source did not corroborate — leaving spendable`
          )
          lines.push(
            `  SPENT (unconfirmed by 2nd source): ${o.txid}:${o.vout} (${o.satoshis} sat) — claimed spender ${spendingTxid || '(no txid)'}, left spendable`
          )
          continue
        }

        // XR-031: markUnspendable only means two independent chain-service
        // oracles AGREE the output is spent — neither of them is the spending
        // transaction. Fetch and parse the alleged spender's own BEEF and
        // require it to actually consume this exact outpoint BEFORE
        // committing spendable:false; a claim that fails to fetch, fails to
        // parse, hashes to a different tx, or simply doesn't reference this
        // outpoint is left spendable rather than mutated.
        if (!spendingTxid) continue // shouldMarkUnspendable already requires this; narrows the type below.
        let spenderTx: Transaction | undefined
        try {
          const beefResp = await throttledFetch(`${wocBase}/tx/${spendingTxid}/beef`)
          if (!beefResp.ok) {
            lines.push(
              `  SPENT (unverified, spender BEEF fetch HTTP ${beefResp.status}): ${o.txid}:${o.vout} — left spendable`
            )
            continue
          }
          const beefHex = await beefResp.text()
          const beefBytes = Utils.toArray(beefHex, 'hex')
          const tx = Transaction.fromBEEF(beefBytes)
          const confirmed = spenderConsumesOutpoint({
            parsedTxid: tx.id('hex'),
            expectedTxid: spendingTxid,
            inputs: tx.inputs,
            outpoint: { txid: o.txid, vout: o.vout }
          })
          if (!confirmed) {
            lines.push(
              `  SPENT (unverified, spender does not reference this outpoint): ${o.txid}:${o.vout} — left spendable`
            )
            continue
          }
          spenderTx = tx
        } catch (e: any) {
          lines.push(
            `  SPENT (unverified, could not parse spender BEEF: ${e.message}): ${o.txid}:${o.vout} — left spendable`
          )
          continue
        }

        spentCount++
        lines.push(`  SPENT: ${o.txid}:${o.vout} (${o.satoshis} sat) → by ${spendingTxid}`)
        // Paper trail for a repair pass: `spendingDescription` is a free-text
        // column nothing else in this app reads or writes (unlike
        // `customInstructions`, which carries live BRC-42 derivation data
        // other flows depend on), so it is safe to repurpose as a note here.
        await storage.updateOutput(o.outputId, {
          spendable: false as any,
          spendingDescription: JSON.stringify({ claimedSpender: spendingTxid, checkedAt: new Date().toISOString() })
        } as any)

        try {
          const atomicBeef = spenderTx.toAtomicBEEF()

          const changeOutputs = await storage.findOutputs({
            partial: { change: true as any, spendable: false as any },
            noScript: true
          })
          // Only transactionId is used below; noRawTx keeps rawTx/inputBEEF
          // (and their JS-array expansion) out of the read entirely.
          const txRows = await storage.findTransactions({ partial: { txid: spendingTxid }, noRawTx: true })
          const matchingTxId = txRows.length > 0 ? txRows[0].transactionId : undefined

          const outputsToInternalize: any[] = []
          if (matchingTxId) {
            const txChangeOutputs = changeOutputs.filter(co => co.transactionId === matchingTxId)
            for (const co of txChangeOutputs) {
              if (co.derivationPrefix && co.derivationSuffix) {
                outputsToInternalize.push({
                  outputIndex: co.vout,
                  protocol: 'wallet payment',
                  paymentRemittance: {
                    derivationPrefix: co.derivationPrefix,
                    derivationSuffix: co.derivationSuffix,
                    senderIdentityKey:
                      co.senderIdentityKey ||
                      (await wallet.getPublicKey({ identityKey: true }, adminOriginator)).publicKey
                  }
                })
              }
            }
          }

          if (outputsToInternalize.length > 0) {
            await wallet.internalizeAction(
              {
                tx: atomicBeef,
                outputs: outputsToInternalize,
                description: 'Recovered from stale UTXO check'
              },
              adminOriginator
            )
            internalizedCount++
            lines.push(`    ↳ INTERNALIZED: ${outputsToInternalize.length} change output(s) recovered`)
          } else {
            lines.push(`    ↳ No recoverable change outputs`)
          }
        } catch (e: any) {
          lines.push(`    ↳ Internalize failed: ${e.message}`)
        }
      }

      lines.push(
        `\nSummary: ${unspentCount} unspent, ${spentCount} spent, ${internalizedCount} internalized, ${errorCount} errors`
      )
      if (internalizedCount > 0) {
        lines.push(`✓ ${internalizedCount} spending tx(s) internalized with change outputs`)
      }
      if (spentCount > internalizedCount) {
        lines.push(`⚠ ${spentCount - internalizedCount} stale output(s) marked unspendable (no change to recover)`)
      }
      return releasedNote + lines.join('\n')
    } catch (e: any) {
      return releasedNote + `Error querying outputs: ${e.message}`
    }
  }, [storage, selectedNetwork, managers, adminOriginator, releaseStuckReservations])

  const contextValue = useMemo<WalletContextValue>(
    () => ({
      managers,
      getManagers,
      settings,
      updateSettings,
      logout,
      adminOriginator,
      basketRequests: basketQueue.requests,
      certificateRequests: certificateQueue.requests,
      protocolRequests: protocolQueue.requests,
      spendingRequests: spendingQueue.requests,
      groupRequests: groupQueue.requests,
      btmsRequests: btmsQueue.requests,
      mandalaRequests: mandalaQueue.requests,
      advanceBasketQueue,
      advanceCertificateQueue,
      advanceProtocolQueue,
      advanceSpendingQueue,
      advanceGroupQueue,
      advanceBtmsQueue,
      advanceMandalaQueue,
      withdrawPrompts,
      registerPromptWithdrawal,
      finalizeConfig,
      setConfigStatus,
      configStatus,
      selectedStorageUrl,
      selectedMethod,
      selectedNetwork,
      buildWalletFromMnemonic,
      buildWalletFromRecoveredKey,
      backupRestore,
      getBackupRestore,
      getBackupPseudonym,
      hasSeed,
      getWalletBuilt,
      switchNetwork,
      rebuildWallet,
      activeProfile: profilesState.active,
      profiles: profilesState.profiles,
      profilesSupported,
      switchProfile,
      addProfile,
      switchingProfile,
      removingProfile,
      checkProfileRemoval,
      removeProfile,
      storage,
      mandala,
      mandalaSettlement: mandalaSettlementDeps(mandala),
      refreshProof,
      peekLastMissHeight,
      txStatusVersion,
      walletUserId,
      walletBuilding,
      walletBuilt,
      localPayNotification,
      clearLocalPayNotification,
      runMonitorTask,
      getMonitorTaskNames,
      checkUtxoSpendability,
      releaseStuckReservations
    }),
    [
      managers,
      getManagers,
      settings,
      updateSettings,
      logout,
      adminOriginator,
      basketQueue.requests,
      certificateQueue.requests,
      protocolQueue.requests,
      spendingQueue.requests,
      groupQueue.requests,
      btmsQueue.requests,
      mandalaQueue.requests,
      advanceBasketQueue,
      advanceCertificateQueue,
      advanceProtocolQueue,
      advanceSpendingQueue,
      advanceGroupQueue,
      advanceBtmsQueue,
      advanceMandalaQueue,
      withdrawPrompts,
      registerPromptWithdrawal,
      finalizeConfig,
      setConfigStatus,
      configStatus,
      selectedStorageUrl,
      selectedMethod,
      selectedNetwork,
      buildWalletFromMnemonic,
      buildWalletFromRecoveredKey,
      backupRestore,
      getBackupRestore,
      getBackupPseudonym,
      hasSeed,
      getWalletBuilt,
      switchNetwork,
      rebuildWallet,
      profilesState,
      profilesSupported,
      switchProfile,
      addProfile,
      switchingProfile,
      removingProfile,
      checkProfileRemoval,
      removeProfile,
      storage,
      mandala,
      refreshProof,
      peekLastMissHeight,
      txStatusVersion,
      walletUserId,
      walletBuilding,
      walletBuilt,
      localPayNotification,
      clearLocalPayNotification,
      runMonitorTask,
      getMonitorTaskNames,
      checkUtxoSpendability,
      releaseStuckReservations
    ]
  )

  // Stable handles only — identity changes solely when the managers are
  // (re)built or the building flag flips, NOT on queue/tx-status/SSE churn.
  const managersValue = useMemo<WalletManagersSlice>(
    () => ({ managers, storage, adminOriginator, walletBuilding }),
    [managers, storage, adminOriginator, walletBuilding]
  )

  return (
    <WalletContext.Provider value={contextValue}>
      <WalletManagersContext.Provider value={managersValue}>{children}</WalletManagersContext.Provider>
    </WalletContext.Provider>
  )
}

export const useWallet = () => useContext(WalletContext)

/* -------------------------------------------------------------------------- */
/*                          NARROW SELECTOR HOOKS                             */
/* -------------------------------------------------------------------------- */
//
// `useWallet()` returns the full ~35-field context object — any consumer is
// re-rendered every time *any* field changes (queue mutation, txStatusVersion
// tick, settings update, SSE event, etc.). For components that only need a
// slice (e.g. the chrome shell needs `walletBuilt` but doesn't care about
// `txStatusVersion`), use one of the narrow selector hooks below.
//
// They share the same provider value, so they don't avoid the underlying
// React context re-render — but they do clearly mark each consumer's
// dependency surface, and provide a single seam for a future
// `useSyncExternalStore`-based selector migration when the WalletContext
// is finally split into independent providers.
//
// Returning a stable object via `useMemo` on the slice keys still means a
// consumer that does `const { walletBuilt } = useWalletStatus()` re-renders
// only when walletBuilt itself toggles — because the slice's identity tracks
// just the queried fields. This is the maximum win achievable without
// breaking the existing `useWallet()` API.

export interface WalletStatusSlice {
  walletBuilt: boolean
  walletBuilding: boolean
  configStatus: ConfigStatus
  selectedNetwork: AppChain
}
export const useWalletStatus = (): WalletStatusSlice => {
  const ctx = useContext(WalletContext)
  return useMemo<WalletStatusSlice>(
    () => ({
      walletBuilt: ctx.walletBuilt,
      walletBuilding: ctx.walletBuilding,
      configStatus: ctx.configStatus,
      selectedNetwork: ctx.selectedNetwork
    }),
    [ctx.walletBuilt, ctx.walletBuilding, ctx.configStatus, ctx.selectedNetwork]
  )
}

export interface WalletQueuesSlice {
  basketRequests: BasketAccessRequest[]
  certificateRequests: CertificateAccessRequest[]
  protocolRequests: ProtocolAccessRequest[]
  spendingRequests: SpendingRequest[]
  groupRequests: GroupPermissionRequest[]
  btmsRequests: BtmsRequest[]
  mandalaRequests: MandalaRequest[]
  advanceBasketQueue: (requestID?: string) => void
  advanceCertificateQueue: (requestID?: string) => void
  advanceProtocolQueue: (requestID?: string) => void
  advanceSpendingQueue: (requestID?: string) => void
  advanceGroupQueue: (requestID?: string) => void
  advanceBtmsQueue: (approved: boolean) => void
  advanceMandalaQueue: (approved: boolean) => void
}
export const useWalletQueues = (): WalletQueuesSlice => {
  const ctx = useContext(WalletContext)
  return useMemo<WalletQueuesSlice>(
    () => ({
      basketRequests: ctx.basketRequests,
      certificateRequests: ctx.certificateRequests,
      protocolRequests: ctx.protocolRequests,
      spendingRequests: ctx.spendingRequests,
      groupRequests: ctx.groupRequests,
      btmsRequests: ctx.btmsRequests,
      mandalaRequests: ctx.mandalaRequests,
      advanceBasketQueue: ctx.advanceBasketQueue,
      advanceCertificateQueue: ctx.advanceCertificateQueue,
      advanceProtocolQueue: ctx.advanceProtocolQueue,
      advanceSpendingQueue: ctx.advanceSpendingQueue,
      advanceGroupQueue: ctx.advanceGroupQueue,
      advanceBtmsQueue: ctx.advanceBtmsQueue,
      advanceMandalaQueue: ctx.advanceMandalaQueue
    }),
    [
      ctx.basketRequests,
      ctx.certificateRequests,
      ctx.protocolRequests,
      ctx.spendingRequests,
      ctx.groupRequests,
      ctx.btmsRequests,
      ctx.mandalaRequests,
      ctx.advanceBasketQueue,
      ctx.advanceCertificateQueue,
      ctx.advanceProtocolQueue,
      ctx.advanceSpendingQueue,
      ctx.advanceGroupQueue,
      ctx.advanceBtmsQueue,
      ctx.advanceMandalaQueue
    ]
  )
}

/** For consumers that only care about the SSE-driven transaction tick. */
export const useTxStatusVersion = (): number => {
  const ctx = useContext(WalletContext)
  return ctx.txStatusVersion
}
