/**
 * One backup push pass.
 *
 * Reads a delta `SyncChunk` straight from the local storage provider, encrypts it, and
 * appends it to the remote log.
 *
 * It deliberately does NOT go through `WalletStorageManager`. `updateBackups` and
 * `syncToWriter` take the manager's sync lock via `runAsSync`, which blocks every read and
 * write against active storage for the duration — unacceptable against the project's
 * standing "chrome never JS-blocked" goal. Registering a remote as a backup store also hits
 * the `_conflictingActives` trap, where a fresh remote user reports itself as the active
 * storage and `updateBackups()` then throws `WERR_NOT_ACTIVE`.
 *
 * Reading without the lock means a chunk can be taken mid-write. That is safe here: chunks
 * are `since`-based and replay is idempotent, so a torn read corrects itself on the next
 * pass.
 */
import { Hash, Utils, type SymmetricKey } from '@bsv/sdk'
import type { StorageExpoSQLite } from '../storage/StorageExpoSQLite'
import { captureAppDataSnapshot, isEmptyAppData } from './appData'
import { captureContacts } from './contactsBackup'
import type { ContactsDb } from '../contacts/contactsStore'
import { BackupClient, BackupHttpError, ERR_SEQ_CONFLICT } from './client'
import {
  BackupKeyMismatchError,
  decodeEntry,
  encodeChunk,
  estimateAppDataBytes,
  estimateEncodedBytes,
  isEmptyChunk,
  type BackupSeal
} from './codec'
import { GENERATION_CHUNK_THRESHOLD, MAX_ITEMS, MAX_ROUGH_SIZE, type BackupChain } from './constants'
import {
  CURSOR_FORMAT_VERSION,
  ENTITY_NAMES,
  ENTITY_TO_CHUNK_ARRAY,
  freshCursor,
  loadCursor,
  offsetsToArgs,
  saveCursor,
  zeroOffsets,
  type PushCursor
} from './cursor'
import { backupPseudonym } from './derive'
import { deriveBackupEncryptionKey } from './encryptionKey'
import { getDeviceId } from './deviceId'
import { isBackupPushEnabled } from './preference'
import type { SyncChunk } from '../toolboxTypes'

export interface PushDeps {
  storage: StorageExpoSQLite
  /** The wallet's m/0'/n' key. Derives the backup identity (the server account) only. */
  primaryKey: number[]
  /**
   * The profile's 32-byte m/1651209584'/n' key (ProfileKeys.backupKey). The encryption key
   * derives from it alone. Only a seed gives it: a wallet with no seed does not back up.
   */
  backupKey: number[]
  /**
   * The network the wallet database belongs to. Folded into the derivation, so each
   * network pushes to its own server account under its own encryption key — a chunk from
   * a testnet database can never land in, or restore into, the mainnet log.
   */
  chain: BackupChain
  /** The wallet's real identity key — used only for the LOCAL user lookup, never sent. */
  identityKey: string
  /** Supply exactly one of these. */
  baseUrl?: string
  client?: BackupClient
  deviceId?: string
  /**
   * The profile this pass belongs to; its opt-out is the one consulted. Pass the index the
   * wallet was built for, so a pass that outlives a profile switch still reads the
   * departing profile's flag rather than whichever is active by then. Defaults to the
   * active profile.
   */
  profileIndex?: number
}

export interface PushResult {
  /** Chunks appended this pass (0 or 1). */
  pushed: number
  /** Ciphertext bytes appended. */
  bytes: number
  /** True when the `since` window closed and the cursor advanced. */
  windowClosed: boolean
  /** True when a new generation was started. */
  rotated: boolean
  /** True when the chunk was too large for the server and nothing was sent. */
  oversized?: boolean
  /** True when the user has opted out of pushing; nothing was read or sent. */
  optedOut?: boolean
}

/**
 * Take at most one chunk and append it.
 *
 * One chunk per pass rather than draining in a loop: the monitor runs tasks back-to-back
 * without yielding, so a long pass would stall the JS thread. Successive passes drain the
 * backlog.
 */
export async function pushOnce(deps: PushDeps): Promise<PushResult> {
  // Checked FIRST, ahead of even reading the local database: the opt-out means no wallet
  // data leaves this device, and the cheapest way to guarantee that is to do nothing at
  // all. The cursor is left untouched, so opting back in resumes from where the log
  // stopped instead of skipping everything written while it was off.
  if (!(await isBackupPushEnabled(deps.profileIndex))) {
    return { pushed: 0, bytes: 0, windowClosed: false, rotated: false, optedOut: true }
  }

  const client = resolveClient(deps)
  const pseudonym = backupPseudonym(deps.primaryKey, deps.chain)
  const deviceId = deps.deviceId ?? (await getDeviceId())

  let cursor = await loadCursor(deps.chain, pseudonym, deviceId)
  // A generation written in an older format starts over as a new snapshot. Format 2 and
  // earlier encrypted under a different key (and before 2, without authenticated
  // positions), so appending to one would leave a generation that no single key decrypts.
  // The older generations are then deleted, once the new one is confirmed on the server:
  // see upgradeRotate and pruneLegacyGenerations.
  if (cursor.formatVersion !== CURSOR_FORMAT_VERSION) {
    cursor = upgradeRotate(cursor)
  } else if (
    (cursor.seq > 0 && !/^[0-9a-f]{64}$/.test(cursor.prevSha256 ?? '')) ||
    (cursor.initialChunkCount != null && !/^[0-9a-f]{64}$/.test(cursor.initialHeadSha256 ?? ''))
  ) {
    cursor = rotate(cursor)
  }

  // Clock-regression guard: `since` only ever advances forward via nextInstant, and the
  // column comparison is `>=`, so a record stamped BELOW a window this cursor already
  // closed can never be selected by any future incremental pass — the exact scenario a
  // backward-moving device clock creates (see nextInstant's own docs). `maxObservedWallClock`
  // tracks the highest wall-clock value ever seen at push time, independent of `since` (which
  // only moves when a window happens to close), so a clock that is now BEHIND it is
  // detected here regardless of what `since` currently holds. Treated as a fresh generation
  // rather than merely resetting `since`: a full snapshot sees every record regardless of
  // its timestamp, so this is the only reset that is actually safe to trust.
  const nowIso = new Date().toISOString()
  if (cursor.maxObservedWallClock != null && nowIso < cursor.maxObservedWallClock) {
    cursor = rotate(cursor)
  }
  cursor = {
    ...cursor,
    maxObservedWallClock:
      cursor.maxObservedWallClock != null && cursor.maxObservedWallClock > nowIso ? cursor.maxObservedWallClock : nowIso
  }

  const key = deriveBackupEncryptionKey(deps.backupKey, deps.chain)

  // Old-key generations stay readable to anyone who breaks the identity key, so they go as
  // soon as this device's new-key snapshot is complete and confirmed on the server. Best
  // effort: a failure here never stops the push, and the next pass tries again.
  if (cursor.legacyPrune === true && cursor.initialChunkCount != null) {
    try {
      const pruned = await pruneLegacyGenerations(client, key, deps.chain, deviceId, cursor)
      if (pruned.legacyPrune !== cursor.legacyPrune) {
        cursor = pruned
        await saveCursor(deps.chain, pseudonym, deviceId, cursor)
      }
    } catch (e) {
      console.warn(`[backup] old-key generations not deleted yet: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const chunk = await deps.storage.getSyncChunk({
    identityKey: deps.identityKey,
    fromStorageIdentityKey: deps.identityKey,
    toStorageIdentityKey: pseudonym,
    since: cursor.since != null ? new Date(cursor.since) : undefined,
    maxRoughSize: MAX_ROUGH_SIZE,
    maxItems: MAX_ITEMS,
    offsets: offsetsToArgs(cursor.offsets)
  })

  if (isEmptyChunk(chunk)) {
    // KNOWN, STILL-OPEN GAP (XR-011/XR-055): this branch returns before captureAppDataSnapshot
    // is ever called below, on purpose (see that call's own comment and codec.ts's encodeChunk
    // docs for why an appData-only entry is unsafe to append) — but the practical consequence
    // is that ANY appData queued right now (a just-acknowledged localpay_pending frame, a
    // peerpay_outbox delivery checkpoint, a just-recorded receiveIssuedDates entry) is not
    // merely delayed, it never reaches THIS push at all: the window closes with nothing sent,
    // and the row stays local-only until some unrelated entity change happens to close a
    // later window. See appData.ts's module docstring for the design delta this needs, and
    // __tests__/backup/appDataIsolatedActivity.test.ts, which pins this exact scenario
    // end-to-end (push → restore) rather than only at this function's own unit level.
    //
    // Window exhausted. Advance `since` past everything seen and reset the offsets, as
    // EntitySyncState does when its merge reports done — except that we advance PAST the
    // high-water mark rather than onto it. See nextInstant.
    const advanced: PushCursor = {
      ...cursor,
      since: nextInstant(cursor.maxUpdatedAt) ?? cursor.since,
      maxUpdatedAt: undefined,
      offsets: zeroOffsets(),
      // The window that just closed becomes the generation's initial snapshot — but only
      // the FIRST time this fires for a generation (initialChunkCount still undefined). A
      // later window closing mid-generation (pure delta continuation) must not move it:
      // the seal always references the original initial snapshot, which is what lets
      // verifiedComplete stay true as further deltas land (see RemoteSyncReader).
      initialChunkCount:
        cursor.initialChunkCount ?? (cursor.chunksInGeneration > 0 ? cursor.chunksInGeneration : undefined),
      initialHeadSha256: cursor.initialHeadSha256 ?? (cursor.chunksInGeneration > 0 ? cursor.prevSha256 : undefined)
    }

    const rotated = shouldRotate(advanced)
    const next = rotated ? rotate(advanced) : advanced
    await saveCursor(deps.chain, pseudonym, deviceId, next)
    return { pushed: 0, bytes: 0, windowClosed: true, rotated }
  }

  // Read alongside the chunk, before the size gate below, so a large pending/outbox queue
  // (XR-011) or a long issued-date history (XR-055) counts toward the oversize check exactly
  // like the chunk's own records do — appData rides in the SAME encrypted envelope (see
  // codec.ts's encodeChunk), so it costs real bytes against the same server cap. `undefined`
  // when there is nothing app-owned to add, so a chunk with an empty queue serialises
  // byte-for-byte as the pre-appData envelope (see encodeChunk's own docs).
  const appData = await captureAppDataSnapshot(deps.storage)
  // the contacts too (contactsBackup.ts): a read that fails leaves them out of this push
  // rather than failing it
  try {
    const db = deps.storage.sqliteDb
    if (db) {
      const { user } = await deps.storage.findOrInsertUser(deps.identityKey)
      const contacts = await captureContacts(db as unknown as ContactsDb, user.userId)
      if (contacts !== undefined) appData.contacts = contacts
    }
  } catch {
    // contacts wait for the next push
  }
  const appDataToSend = isEmptyAppData(appData) ? undefined : appData

  // Bail BEFORE the expensive part when the chunk cannot possibly be accepted.
  //
  // maxRoughSize bounds what the toolbox accumulates across records; it cannot bound ONE
  // record. The cap is whatever the server publishes on GET /v1/limits (200 MiB since the
  // transaction-storage-capacity work; cached by the client after the first call) — with
  // records compressed at rest a chunk should never approach it, so tripping this gate
  // now means something is genuinely wrong rather than merely large.
  //
  // Ordering is still the point. Encrypting and signing a doomed payload is synchronous
  // CPU work that blocked the JS thread for ~50s per attempt on device; checking here
  // makes a doomed pass nearly free instead of nearly a minute.
  const estimate = estimateEncodedBytes(chunk) + estimateAppDataBytes(appDataToSend)
  const { maxBlobBytes } = await client.limits()
  if (estimate > maxBlobBytes) {
    // Interpolated, not printf-style: React Native's console does not substitute %d, so a
    // format string prints its own placeholders and pushes the numbers to the end.
    console.log(
      `[backup] chunk too large for the server, skipping push · estimate=${estimate} bytes · ` +
        `cap=${maxBlobBytes} · nothing was encrypted or uploaded. This wallet cannot back ` +
        'up until the oversized record is handled.'
    )
    // Cursor deliberately untouched: advancing past this chunk would silently drop records
    // from the backup, which is worse than not backing up. The pass is now cheap, so the
    // monitor retrying costs nothing until the underlying limit is addressed.
    return { pushed: 0, bytes: 0, windowClosed: false, rotated: false, oversized: true }
  }

  // Every chunk appended once the generation's initial window has closed carries the seal
  // referencing it — never a separate entry (see codec.ts's encodeChunk docs and this
  // module's own docstring on why a dedicated marker is unsafe for an old reader).
  const seal: BackupSeal | undefined =
    cursor.initialChunkCount != null
      ? {
          generation: cursor.generation,
          initialChunkCount: cursor.initialChunkCount,
          initialHeadSha256: cursor.initialHeadSha256
        }
      : undefined
  const seq = cursor.seq + 1
  const ciphertext = await encodeChunk(key, chunk, deps.chain, seal, appDataToSend, {
    deviceId,
    generation: cursor.generation,
    seq,
    prevSha256: cursor.prevSha256
  })
  let sha: string
  try {
    await client.append(deviceId, cursor.generation, seq, cursor.prevSha256, ciphertext)
    // The server's append response is not an authenticated commitment.
    sha = Utils.toHex(Hash.sha256(ciphertext))
  } catch (e) {
    if (e instanceof BackupHttpError && e.code === ERR_SEQ_CONFLICT) {
      // The server and the cursor disagree about the head. Resynchronise from the server's
      // view rather than retrying into the same wall — this happens after a reinstall that
      // kept the log but lost the cursor, or if two devices shared a device id.
      cursor = await resyncFromServer(client, pseudonym, deviceId, cursor)
      await saveCursor(deps.chain, pseudonym, deviceId, cursor)
      return { pushed: 0, bytes: 0, windowClosed: false, rotated: false }
    }
    // Anything else: leave the cursor untouched so the same chunk is retried next pass.
    throw e
  }

  // Only advance after the append succeeded, so a failure never skips records.
  await saveCursor(deps.chain, pseudonym, deviceId, {
    ...cursor,
    offsets: advanceOffsets(cursor, chunk),
    maxUpdatedAt: maxUpdatedAt(cursor.maxUpdatedAt, chunk),
    seq,
    prevSha256: sha,
    chunksInGeneration: cursor.chunksInGeneration + 1
  })

  return { pushed: 1, bytes: ciphertext.length, windowClosed: false, rotated: false }
}

/**
 * One client per (server, pseudonym), reused across passes. The client caches
 * the server's /v1/limits document — needed for the oversize gate and for the
 * identity key every auth proof signs toward — so constructing a fresh client
 * each pass would re-fetch it every minute for no reason.
 */
let cachedClient: { key: string; client: BackupClient } | undefined

function resolveClient(deps: PushDeps): BackupClient {
  if (deps.client != null) return deps.client
  if (deps.baseUrl == null || deps.baseUrl === '') {
    throw new Error('pushOnce requires either a client or a baseUrl')
  }
  const key = `${deps.baseUrl} ${backupPseudonym(deps.primaryKey, deps.chain)}`
  if (cachedClient?.key !== key) {
    cachedClient = { key, client: new BackupClient(deps.baseUrl, deps.primaryKey, deps.chain) }
  }
  return cachedClient.client
}

/**
 * The instant after a closed window's high-water mark — where the next window starts.
 *
 * This is the one place our cursor deliberately DIVERGES from `EntitySyncState`, which
 * sets `when = maxUpdated_at` exactly. The column comparison is `updated_at >= ?`
 * (storage/methods/findSql.ts), so starting the next window ON the high-water mark
 * re-reads every record sharing that timestamp. For the toolbox that is harmless: it
 * syncs into a storage that merges, so a re-read record is merged again and nothing
 * accumulates. Our writer is an append-only blob log, where the same re-read becomes a
 * brand-new encrypted blob — so the boundary record was uploaded again on the very next
 * window, forever, roughly one duplicate every two passes on a wallet that had gone
 * quiet. Each duplicate also counted toward GENERATION_CHUNK_THRESHOLD, so an idle
 * wallet re-uploaded its entire database about every 200 passes.
 *
 * Advancing by one millisecond is exact rather than approximate: SQLite stores these
 * columns as `toISOString()` text, whose resolution IS one millisecond, so this is the
 * next representable instant and no timestamp can hide in the gap.
 *
 * It cannot skip a record either. A window only closes when a chunk comes back empty,
 * which means nothing at or after `since` remained beyond the offsets — so everything up
 * to and including the high-water mark had already been read and appended. Anything
 * written later necessarily carries a greater `updated_at`, because the closing pass runs
 * at least MIN_PUSH_INTERVAL_MS after the pass that set the mark. (A device clock jumping
 * backwards could still orphan a record, but that was equally true of `>=` and is not
 * something a timestamp cursor can defend against.)
 */
function nextInstant(iso: string | undefined): string | undefined {
  if (iso == null) return undefined
  const t = Date.parse(iso)
  // An unparseable timestamp must not silently reset the window to the epoch; leaving it
  // alone means the caller falls back to the existing `since` and re-reads at worst.
  if (Number.isNaN(t)) return undefined
  return new Date(t + 1).toISOString()
}

/** Per-entity consumed counts grow by what this chunk carried. */
function advanceOffsets(cursor: PushCursor, chunk: SyncChunk): PushCursor['offsets'] {
  const c = chunk as unknown as Record<string, unknown[] | undefined>
  const next = { ...cursor.offsets }
  for (const name of ENTITY_NAMES) {
    next[name] = (next[name] ?? 0) + (c[ENTITY_TO_CHUNK_ARRAY[name]]?.length ?? 0)
  }
  return next
}

/** Greatest `updated_at` across everything in this chunk. */
function maxUpdatedAt(current: string | undefined, chunk: SyncChunk): string | undefined {
  const c = chunk as unknown as Record<string, Array<Record<string, unknown>> | undefined> // eslint-disable-line @typescript-eslint/array-type
  let max = current

  for (const name of ENTITY_NAMES) {
    for (const item of c[ENTITY_TO_CHUNK_ARRAY[name]] ?? []) {
      const raw = item.updated_at
      if (raw == null) continue
      const iso = raw instanceof Date ? raw.toISOString() : String(raw)
      if (max == null || iso > max) max = iso
    }
  }
  return max
}

/**
 * Rotate only at a window boundary.
 *
 * A generation is meant to be a coherent snapshot, so starting one mid-window would leave a
 * partially written generation that a restore could not trust.
 */
function shouldRotate(cursor: PushCursor): boolean {
  return cursor.chunksInGeneration >= GENERATION_CHUNK_THRESHOLD
}

/** Begin a new generation: a full snapshot, from sequence one, with no `since` filter. */
function rotate(cursor: PushCursor): PushCursor {
  // A pending old-key deletion outlives an ordinary rotation: it waits for whichever
  // generation is current to be confirmed.
  return { ...freshCursor(cursor.generation + 1), legacyPrune: cursor.legacyPrune }
}

/**
 * Leave an older-format generation for a new one, two numbers up.
 *
 * The server refuses to delete a device's two highest generation numbers (its retention
 * guard: `generation > newest - 2`). Skipping one number puts every older generation
 * outside that window the moment this one exists, so the old-key data can go as soon as
 * the new snapshot is confirmed, not one whole rotation later. The server accepts gaps.
 */
function upgradeRotate(cursor: PushCursor): PushCursor {
  return { ...freshCursor(cursor.generation + 2), legacyPrune: true }
}

/**
 * Delete this device's generations that are under another key, once the current one is
 * safe to rely on. Returns the cursor with `legacyPrune` cleared when nothing is left.
 *
 * "Safe" means two things. The current generation's whole initial snapshot was appended
 * (`initialChunkCount` is set: the first window closed), and the server's manifest head for
 * it matches this cursor exactly (sequence and SHA-256), so the server holds what this
 * device wrote. Until both hold, nothing is deleted.
 *
 * Only generations proven to be under another key go: the first entry of each must fail
 * with BackupKeyMismatchError (after a size and digest check against the index). A
 * generation this key can read, or one that fails for any other reason, stays. Only this
 * device's own generations are considered: another device's log holds history this
 * device's snapshot does not.
 */
export async function pruneLegacyGenerations(
  client: BackupClient,
  key: SymmetricKey,
  chain: BackupChain,
  deviceId: string,
  cursor: PushCursor
): Promise<PushCursor> {
  const mine = (await client.manifest()).filter(d => d.deviceId === deviceId)
  const head = mine.find(d => d.generation === cursor.generation)
  if (
    cursor.formatVersion !== CURSOR_FORMAT_VERSION ||
    cursor.initialChunkCount == null ||
    head == null ||
    head.headSeq !== cursor.seq ||
    head.headSha256 !== cursor.prevSha256
  ) {
    return cursor
  }

  let remaining = false
  for (const d of mine.filter(d => d.generation < cursor.generation)) {
    if (!(await underOtherKey(client, key, chain, deviceId, d.generation))) continue
    try {
      await client.pruneGeneration(deviceId, d.generation)
      console.log(`[backup] deleted old-key generation ${d.generation} of this device`)
    } catch (e) {
      // ERR_RETENTION_GUARD: still inside the server's two-generation window (possible
      // after an ordinary +1 rotation). Anything else: try again on a later pass.
      remaining = true
      console.warn(
        `[backup] could not delete old-key generation ${d.generation}: ${e instanceof Error ? e.message : String(e)}`
      )
    }
  }
  return { ...cursor, legacyPrune: remaining ? true : undefined }
}

/** True only when the generation's first entry is intact and fails under this key. */
async function underOtherKey(
  client: BackupClient,
  key: SymmetricKey,
  chain: BackupChain,
  deviceId: string,
  generation: number
): Promise<boolean> {
  const [first] = await client.index(deviceId, generation, 1, 1)
  if (first == null) return false
  const bytes = Array.from(await client.blob(deviceId, generation, first.seq))
  if (bytes.length !== first.size || Utils.toHex(Hash.sha256(bytes)) !== first.sha256) return false
  try {
    await decodeEntry(key, bytes, chain)
    return false
  } catch (e) {
    return e instanceof BackupKeyMismatchError
  }
}

/**
 * Rebuild the cursor from the server's head after a sequence conflict.
 *
 * The server is authoritative about what it holds. Rather than guess which records the
 * remote log already covers, start a fresh generation — one extra full snapshot is cheap
 * next to a restore with a hole in it.
 */
async function resyncFromServer(
  client: BackupClient,
  _pseudonym: string,
  deviceId: string,
  cursor: PushCursor
): Promise<PushCursor> {
  const devices = await client.manifest()
  const newest = devices
    .filter(d => d.deviceId === deviceId)
    .reduce<number>((max, d) => Math.max(max, d.generation), cursor.generation)

  // Two up, and flagged: a lost cursor says nothing about which key wrote the older
  // generations, so pruneLegacyGenerations checks each one (see upgradeRotate).
  return { ...freshCursor(newest + 2), legacyPrune: true }
}
