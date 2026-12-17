/**
 * The restore step of the "import an existing wallet" flow.
 *
 * A recovery phrase alone cannot rebuild a wallet: change outputs carry a random
 * derivation suffix and BRC-29 receipts carry sender-chosen derivation data, none of it
 * on-chain. The encrypted backup log holds that metadata, so an import has to replay it
 * BEFORE the wallet is handed to the user.
 *
 * Two ordering rules are load-bearing, and both are why this runs where it does
 * (WalletContext's buildWallet, straight after `migrate` and before the monitor exists):
 *
 *  1. **Before this device's first push.** `pushOnce` writes under this device's own
 *     device id, and `restoreFromBackup`'s default target is the most recently updated
 *     device in the manifest. Let the monitor push once and the newest entry becomes this
 *     device's own near-empty log — restore would then replay nothing and report success.
 *     Belt and braces: this module resolves every target itself and passes each one
 *     through explicitly, so the default is never consulted even if the ordering slips.
 *  2. **Into a fresh database.** `restoreFromBackup` documents its storage argument as a
 *     fresh, migrated provider. Replay merges by record identity, so re-running it after a
 *     failed attempt converges rather than duplicating — but it is not a repair tool for a
 *     wallet that has already been transacting.
 *
 * Every DEVICE in the manifest is replayed into the same storage, not only the single
 * highest-ranked one (see XR-015): each device's own log is an independent, non-overlapping
 * history — a change/receipt record unique to one device is never duplicated into another's
 * — so restoring only the "best" candidate would silently drop the rest. This is safe
 * because it merges by record identity exactly as ordinary live multi-device sync already
 * does; the highest-ranked device (by `restore.ts`'s own verified-first-then-newest rule)
 * still decides the `deviceId`/`generation`/`verified` this module reports, so a
 * single-device manifest — the overwhelming common case — behaves exactly as before.
 *
 * Errors propagate. A partial or forked log must stop the import: a wallet that looks
 * healthy while missing the outputs it needs to spend is worse than one that plainly
 * failed to restore.
 */
import type { StorageExpoSQLite } from '../storage/StorageExpoSQLite'
import { applyAppData, mergeAppData } from './appData'
import { applyContacts } from './contactsBackup'
import type { ContactsDb } from '../contacts/contactsStore'
import { BackupClient } from './client'
import { BackupKeyMismatchError, type AppDataSnapshot } from './codec'
import type { BackupChain } from './constants'
import { deriveBackupEncryptionKey } from './encryptionKey'
import { listBackups, pickTarget, restoreFromBackup } from './restore'

export interface RestoreOnImportDeps {
  /** A fresh, migrated storage provider to replay into. */
  storage: StorageExpoSQLite
  /** The wallet's m/0'/n' key. Derives the backup identity (the server account) only. */
  primaryKey: number[]
  /**
   * The profile's 32-byte m/1651209584'/n' key (ProfileKeys.backupKey), which derives the
   * decryption key. Undefined for a wallet with no seed (restored from a WIF or legacy
   * shares): such a wallet has no backup, and the server is never asked.
   */
  backupKey: number[] | undefined
  /** The network being imported. Selects which per-network backup account to consult. */
  chain: BackupChain
  /** The wallet's real identity key, for the local user record. Never sent. */
  identityKey: string
  /** Backup server origin. Empty or absent means the feature is off for this build. */
  baseUrl?: string
  /** Injected transport, for tests. Takes precedence over `baseUrl`. */
  client?: BackupClient
  /**
   * Chunks replayed so far, and how many this generation holds. Scoped to whichever
   * device is currently replaying — with more than one device in the manifest this fires
   * once per device, each restarting from its own generation's own total.
   */
  onProgress?: (chunks: number, total: number) => void
  /**
   * Called whenever the restore finishes a step that is not a chunk: each candidate it
   * ranks, before and during proof reconciliation, and before the coin review.
   * See RestoreDeps.onActivity.
   */
  onActivity?: () => void
  /**
   * After a successful replay, check that restored coins are still spendable.
   * Awaited before this function resolves, but best-effort: a failure is logged and
   * never fails the restore (the monitor and Check Wallet rerun it). Absent on a
   * no-backup / unconfigured import, which has nothing to validate.
   */
  validateRestoredCoins?: () => Promise<void>
}

export interface RestoreOnImportResult {
  restored: boolean
  /** Total chunks replayed across every device in the manifest, not only the primary one. */
  chunks: number
  /** The highest-ranked (primary) device replayed — see this module's own docstring. */
  deviceId?: string
  /** The primary device's own replayed generation. */
  generation?: number
  /** Why nothing was replayed. Absent when `restored` is true. */
  reason?: 'not-configured' | 'no-backup' | 'no-seed' | 'other-key'
  /**
   * True only when EVERY device replayed had a newest entry carrying a seal proving it
   * complete — see restore.ts's RestoreResult and P1-backup-incomplete-generation. False if
   * any one of them could not be verified. Absent when nothing was replayed.
   */
  verified?: boolean
}

export async function restoreOnImport(deps: RestoreOnImportDeps): Promise<RestoreOnImportResult> {
  // Checked before any request: without the seed there is no decryption key, so there is
  // nothing this wallet could replay, and nothing to ask the server about.
  const backupKey = deps.backupKey
  if (backupKey == null) {
    return { restored: false, chunks: 0, reason: 'no-seed' }
  }
  const client =
    deps.client ?? (hasUrl(deps.baseUrl) ? new BackupClient(deps.baseUrl!, deps.primaryKey, deps.chain) : null)
  if (client == null) {
    return { restored: false, chunks: 0, reason: 'not-configured' }
  }

  const devices = await listBackups({ primaryKey: deps.primaryKey, chain: deps.chain, client })
  if (devices.length === 0) {
    // Nothing was ever pushed under this seed. An ordinary outcome — a phrase from a
    // wallet that predates backups, or one that never went online — so the import
    // continues with an empty history rather than failing.
    return { restored: false, chunks: 0, reason: 'no-backup' }
  }

  // Resolved HERE, via the same verified-first ranking restore.ts's pickTarget applies, and
  // passed through explicitly below — never left to restoreFromBackup's own default, which
  // this device's own first push would win as soon as the monitor starts (see this
  // module's docstring). Mirrors restore.ts's pickTarget deliberately: an older but sealed
  // generation is preferred over a newer one still mid-rotation. This PRIMARY target is
  // still what deviceId/generation on the result below describe, so a single-device
  // manifest — the overwhelming common case — restores exactly as before.
  const key = deriveBackupEncryptionKey(backupKey, deps.chain)
  const settings = await deps.storage.makeAvailable()
  let primary: Awaited<ReturnType<typeof pickTarget>>
  try {
    primary = await pickTarget(devices, client, key, deps.chain, settings, undefined, undefined, deps.onActivity)
  } catch (e) {
    // Every generation on the server was written under another key: logs from before the
    // backup key left the primary key. Nothing here can read them, so the import goes on
    // with an empty history, as for a wallet that was never backed up.
    if (e instanceof BackupKeyMismatchError) {
      console.warn('[backup] no generation decrypts under this backup key; continuing without history')
      return { restored: false, chunks: 0, reason: 'other-key' }
    }
    throw e
  }

  const primaryResult = await restoreFromBackup({
    storage: deps.storage,
    primaryKey: deps.primaryKey,
    backupKey,
    chain: deps.chain,
    identityKey: deps.identityKey,
    client,
    manifest: devices,
    deviceId: primary.deviceId,
    generation: primary.generation,
    onProgress: deps.onProgress,
    onActivity: deps.onActivity
  })

  let chunks = primaryResult.chunks
  let verified = primaryResult.verified
  // Folded together across every device before the single write below (XR-011) — never
  // applied per-device: each restoreFromBackup call only RETURNS its own appData rather than
  // writing it, precisely so one device's snapshot can never clobber another's (see
  // mergeAppData's own docs on why this is a union, not last-write-wins).
  let appData: AppDataSnapshot | undefined = primaryResult.appData

  // Every OTHER device in the manifest is an independent, non-overlapping backup history
  // (see XR-015) — a device's own change/receipt records exist ONLY in its own log, never
  // duplicated into another device's. Restoring only the single highest-ranked device would
  // silently drop anything unique to the rest. Replay each remaining device's own best
  // generation into the SAME storage: safe because it merges by record identity exactly as
  // ordinary live multi-device sync already does (see restoreFromBackup/processSyncChunk),
  // and each device gets its own pickTarget ranking (verified-first, same rule as above)
  // rather than blindly taking its newest generation.
  const otherDeviceIds = [...new Set(devices.map(d => d.deviceId))].filter(id => id !== primary.deviceId)
  for (const deviceId of otherDeviceIds) {
    let target: Awaited<ReturnType<typeof pickTarget>>
    try {
      target = await pickTarget(devices, client, key, deps.chain, settings, deviceId, undefined, deps.onActivity)
    } catch (e) {
      // This device holds only generations under another key (it has not pushed since the
      // backup key moved). Its log cannot be read; the other devices still restore.
      if (e instanceof BackupKeyMismatchError) {
        console.warn(`[backup] skipping device ${deviceId}: its log is under another key`)
        continue
      }
      throw e
    }
    const result = await restoreFromBackup({
      storage: deps.storage,
      primaryKey: deps.primaryKey,
      backupKey,
      chain: deps.chain,
      identityKey: deps.identityKey,
      client,
      manifest: devices,
      deviceId: target.deviceId,
      generation: target.generation,
      onProgress: deps.onProgress,
      onActivity: deps.onActivity
    })
    chunks += result.chunks
    verified = verified && result.verified
    appData = mergeAppData(appData, result.appData)
  }

  // Written once, here, BEFORE validateRestoredCoins/reviewSpendableOutputs and well before
  // the caller marks the wallet built (WalletContext.tsx) — the existing background
  // pending-queue effect and the outbox's own consumers pick these rows up on their own next
  // tick, through their own existing guards, exactly as if this device had written them
  // itself. No new hook, and nothing here ever internalizes, broadcasts or releases anything
  // (see appData.ts's applyAppData docs).
  if (appData !== undefined) {
    await applyAppData(deps.storage, appData)
    // the contacts, for this wallet's own local user (contactsBackup.ts); a failure here
    // costs the contacts, never the restore
    if (appData.contacts !== undefined) {
      try {
        const db = deps.storage.sqliteDb
        if (db) {
          const { user } = await deps.storage.findOrInsertUser(deps.identityKey)
          await applyContacts(db as unknown as ContactsDb, user.userId, appData.contacts)
        }
      } catch (error) {
        console.warn('[backup] contacts could not be restored', (error as Error)?.message)
      }
    }
  }

  if (deps.validateRestoredCoins) {
    deps.onActivity?.()
    try {
      await deps.validateRestoredCoins()
    } catch (error) {
      // Everything above is already replayed; uncertainty about some coins must not
      // take the recovered history away from the user.
      console.warn('[backup] post-restore coin validation did not finish; restore kept:', error)
    }
  }

  return {
    restored: true,
    chunks,
    deviceId: primary.deviceId,
    generation: primary.generation,
    verified
  }
}

const hasUrl = (u?: string): boolean => u != null && u !== ''
