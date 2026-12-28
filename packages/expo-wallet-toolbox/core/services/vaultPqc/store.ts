/**
 * Post-quantum Vault store: public metadata only (no OTP secret, no m_i, no
 * seed). Mirrors vault/vaultStore.ts's mechanics: a SecureStore item scoped to
 * wallet identity + chain, a scope token checked around every operation, one
 * serialised mutation queue, and a wallet-root authority tag kept in a
 * separate item (metaAuthority.ts) that is computed before the meta write, so
 * a tagger failure leaves storage untouched.
 */
import * as SecureStore from 'expo-secure-store'
import { VaultError } from '../vault/types'
import { APP_CHAINS, isAppChain } from '../../networks'
import type { VaultScopeToken, VaultStoreScope } from '../vault/vaultStore'
import { vaultPqcSerialRegistry } from './serialRegistry'

const META_KEY_PREFIX = 'vault_pqc_meta_v1'
const META_TAG_KEY_PREFIX = 'vault_pqc_meta_authority_tag_v1'
const SECURE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY
}
/** A Vault recovered from chain holds only the tapped key; setup enforces 2 to 5. */
const MIN_KEYS = 1
const MAX_KEYS = 5
const SERIAL_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/

export interface VaultPqcPoolEntry {
  index: number
  /** SHA-256 of the 104-byte RFC 8391 WOTS+ public key for this index (64 hex). */
  wotsPublicKeyHash: string
}

export interface VaultPqcKeyRecord {
  serial: string
  nickname: string
  enrolledAt: number
}

export interface VaultPqcMeta {
  v: 1
  vaultId: string
  generation: number
  createdAt: number
  keys: VaultPqcKeyRecord[]
  check: string
  nextIndex: number
  pool: VaultPqcPoolEntry[]
}

/** Computes the authority tag over the exact meta about to be written. */
export type VaultPqcMetaTagger = (next: VaultPqcMeta) => Promise<string>

let activeScope: VaultStoreScope | null = null
let scopeGeneration = 0
let mutationTail: Promise<void> = Promise.resolve()
const scopeListeners = new Set<() => void>()

function notifyScopeChange(): void {
  for (const listener of scopeListeners) listener()
}

/** Serialise every scoped write. A rejected mutation never poisons the queue. */
function enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
  const result = mutationTail.then(operation, operation)
  mutationTail = result.then(
    () => undefined,
    () => undefined
  )
  return result
}

function normalizeScope(scope: VaultStoreScope): VaultStoreScope {
  if (typeof scope.identityKey !== 'string' || !/^0[23][0-9a-f]{64}$/.test(scope.identityKey)) {
    throw new VaultError('template-invalid', 'Vault scope requires a canonical wallet identity key')
  }
  if (!isAppChain(scope.chain)) {
    throw new VaultError('template-invalid', 'Vault scope requires a supported chain')
  }
  const profileIndex = scope.profileIndex ?? 0
  if (!Number.isInteger(profileIndex) || profileIndex < 0) {
    throw new VaultError('template-invalid', 'Vault scope requires a valid profile index')
  }
  return { identityKey: scope.identityKey, chain: scope.chain, profileIndex }
}

function scopedKey(scope = activeScope): string | null {
  return scope ? `${META_KEY_PREFIX}_${scope.chain}_${scope.identityKey}` : null
}

const SCOPE_KEY_PATTERN = /^vault_pqc_meta_v1_(main|test|teratest|scaletest)_(0[23][0-9a-f]{64})$/

function metaTagKey(token: VaultScopeToken): string {
  const match = SCOPE_KEY_PATTERN.exec(token.storageKey)
  if (!match) throw new VaultError('template-invalid', 'Invalid captured vault scope')
  return `${META_TAG_KEY_PREFIX}_${match[1]}_${match[2]}`
}

function captureScope(required: true): VaultScopeToken
function captureScope(required: false): VaultScopeToken | null
function captureScope(required: boolean): VaultScopeToken | null {
  const storageKey = scopedKey()
  if (!storageKey) {
    if (required) throw new VaultError('pqc-not-enrolled', 'Wallet post-quantum vault scope is not configured')
    return null
  }
  return {
    generation: scopeGeneration,
    storageKey,
    chain: activeScope!.chain,
    profileIndex: activeScope!.profileIndex ?? 0
  }
}

function assertScope(token: VaultScopeToken): void {
  if (
    token.generation !== scopeGeneration ||
    token.storageKey !== scopedKey() ||
    token.chain !== activeScope?.chain ||
    (token.profileIndex ?? 0) !== (activeScope?.profileIndex ?? 0)
  ) {
    throw new VaultError('scope-changed', 'Wallet or network changed during the vault operation')
  }
}

function isSafeInt(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min
}

function isPoolEntry(value: unknown): value is VaultPqcPoolEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const e = value as Record<string, unknown>
  if (Object.keys(e).some(k => k !== 'index' && k !== 'wotsPublicKeyHash')) return false
  return isSafeInt(e.index, 0) && typeof e.wotsPublicKeyHash === 'string' && /^[0-9a-f]{64}$/.test(e.wotsPublicKeyHash)
}

function isKeyRecord(value: unknown): value is VaultPqcKeyRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const k = value as Record<string, unknown>
  if (Object.keys(k).some(n => n !== 'serial' && n !== 'nickname' && n !== 'enrolledAt')) return false
  return (
    typeof k.serial === 'string' &&
    SERIAL_PATTERN.test(k.serial) &&
    typeof k.nickname === 'string' &&
    k.nickname.length <= 64 &&
    isSafeInt(k.enrolledAt, 0)
  )
}

export function isVaultPqcMeta(value: unknown): value is VaultPqcMeta {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const m = value as Record<string, unknown>
  const allowed = ['v', 'vaultId', 'generation', 'createdAt', 'keys', 'check', 'nextIndex', 'pool']
  if (Object.keys(m).some(n => !allowed.includes(n))) return false
  if (m.v !== 1) return false
  if (typeof m.vaultId !== 'string' || !/^[0-9a-f]{64}$/.test(m.vaultId)) return false
  if (!isSafeInt(m.generation, 1) || !isSafeInt(m.createdAt, 1)) return false
  if (typeof m.check !== 'string' || !/^[0-9a-f]{80}$/.test(m.check)) return false
  if (!Array.isArray(m.keys) || m.keys.length < MIN_KEYS || m.keys.length > MAX_KEYS) return false
  if (!m.keys.every(isKeyRecord)) return false
  if (new Set((m.keys as VaultPqcKeyRecord[]).map(k => k.serial)).size !== m.keys.length) return false
  if (!isSafeInt(m.nextIndex, 0) || !Array.isArray(m.pool) || !m.pool.every(isPoolEntry)) return false
  const indices = (m.pool as VaultPqcPoolEntry[]).map(p => p.index)
  if (new Set(indices).size !== indices.length) return false
  return indices.every(i => i < (m.nextIndex as number))
}

function parseStoredMeta(raw: string | null): VaultPqcMeta | null {
  if (!raw) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new VaultError('template-invalid', 'Stored post-quantum vault metadata is corrupt')
  }
  if (!isVaultPqcMeta(parsed)) {
    throw new VaultError('template-invalid', 'Stored post-quantum vault metadata is corrupt')
  }
  return parsed
}

async function readMeta(token: VaultScopeToken): Promise<VaultPqcMeta | null> {
  assertScope(token)
  const raw = await SecureStore.getItemAsync(token.storageKey, SECURE_OPTIONS)
  assertScope(token)
  return parseStoredMeta(raw)
}

function sortedPool(pool: readonly VaultPqcPoolEntry[]): VaultPqcPoolEntry[] {
  return pool.map(p => ({ index: p.index, wotsPublicKeyHash: p.wotsPublicKeyHash })).sort((a, b) => a.index - b.index)
}

/** Tag first, then meta, then tag: a tagger failure leaves storage untouched. */
async function writeMetaAndTag(token: VaultScopeToken, meta: VaultPqcMeta, tagger: VaultPqcMetaTagger): Promise<void> {
  if (!isVaultPqcMeta(meta)) throw new VaultError('template-invalid', 'Invalid post-quantum vault metadata')
  const next: VaultPqcMeta = { ...meta, pool: sortedPool(meta.pool) }
  const tag = await tagger(next)
  if (typeof tag !== 'string' || tag.length === 0) {
    throw new VaultError('template-invalid', 'Invalid vault meta authority tag')
  }
  assertScope(token)
  await SecureStore.setItemAsync(token.storageKey, JSON.stringify(next), SECURE_OPTIONS)
  await SecureStore.setItemAsync(metaTagKey(token), tag, SECURE_OPTIONS)
  // The write targeted the captured namespace; its caller must not continue as
  // though it updated a newly active wallet.
  assertScope(token)
}

/** As vault/vaultStore.ts's requireAuthenticatedSnapshot: the meta read inside
 * the mutation must be JSON-equal to the snapshot its caller authenticated. */
function requireAuthenticatedSnapshot(meta: VaultPqcMeta, expected: VaultPqcMeta): void {
  if (JSON.stringify(meta) !== JSON.stringify(expected)) {
    throw new VaultError('template-invalid', 'Vault metadata changed after authentication; reload and retry')
  }
}

async function requireMeta(token: VaultScopeToken): Promise<VaultPqcMeta> {
  const meta = await readMeta(token)
  if (!meta) throw new VaultError('pqc-not-enrolled', 'No post-quantum vault is set up')
  return meta
}

/** The key serials a stored record lists, read without validating it. */
function recordSerials(raw: string | null): string[] {
  const serials = new Set<string>()
  if (raw) {
    try {
      const keys: unknown = (JSON.parse(raw) as { keys?: unknown } | null)?.keys
      for (const key of Array.isArray(keys) ? keys : []) {
        const serial: unknown = (key as { serial?: unknown } | null)?.serial
        if (typeof serial === 'string' && SERIAL_PATTERN.test(serial)) serials.add(serial)
      }
    } catch {
      // Not JSON: nothing to read from it.
    }
  }
  return [...serials]
}

export const vaultPqcStore = {
  configureScope(scope: VaultStoreScope): void {
    activeScope = normalizeScope(scope)
    scopeGeneration++
    notifyScopeChange()
  },

  clearScope(): void {
    activeScope = null
    scopeGeneration++
    notifyScopeChange()
  },

  onScopeChange(cb: () => void): () => void {
    scopeListeners.add(cb)
    return () => {
      scopeListeners.delete(cb)
    }
  },

  getScope(): VaultStoreScope | null {
    return activeScope ? { ...activeScope } : null
  },

  captureScopeToken(): VaultScopeToken {
    return captureScope(true)
  },

  assertScope(token: VaultScopeToken): void {
    assertScope(token)
  },

  async getMeta(scopeToken?: VaultScopeToken): Promise<VaultPqcMeta | null> {
    const token = scopeToken ?? captureScope(false)
    return token ? readMeta(token) : null
  },

  async getMetaTag(scopeToken?: VaultScopeToken): Promise<string | null> {
    const token = scopeToken ?? captureScope(true)
    return (await SecureStore.getItemAsync(metaTagKey(token), SECURE_OPTIONS)) || null
  },

  /**
   * What is stored for the scope, read without validating it: a corrupt or
   * forged record must still be found, so it can be forgotten. `stored` is
   * true when a meta or a tag item exists. `serials` are the key serials a
   * parseable record lists (none for a record that is not JSON).
   */
  async peekRecord(token: VaultScopeToken): Promise<{ stored: boolean; serials: string[] }> {
    assertScope(token)
    const raw = await SecureStore.getItemAsync(token.storageKey, SECURE_OPTIONS)
    const tag = await SecureStore.getItemAsync(metaTagKey(token), SECURE_OPTIONS)
    assertScope(token)
    return { stored: Boolean(raw) || Boolean(tag), serials: recordSerials(raw) }
  },

  /** True when a meta is on file for the active scope. Corrupt counts as enrolled-but-broken: it throws. */
  async isEnrolled(): Promise<boolean> {
    return (await this.getMeta()) !== null
  },

  /**
   * Create-only write (setup and chain recovery): refuses with `pqc-exists`
   * when a meta is already stored, checked inside the mutation queue so a
   * concurrent setup or recovery can never overwrite the other's Vault.
   */
  async createMeta(token: VaultScopeToken, meta: VaultPqcMeta, tagger: VaultPqcMetaTagger): Promise<void> {
    return enqueueMutation(async () => {
      if ((await readMeta(token)) !== null) {
        throw new VaultError('pqc-exists', 'This wallet already has a Post-quantum Vault')
      }
      await writeMetaAndTag(token, meta, tagger)
      for (const key of meta.keys) await vaultPqcSerialRegistry.record(key.serial)
    })
  },

  /**
   * Removes the lowest-index pool entry and returns it with the meta as now
   * stored. `expected` is the meta snapshot the caller authenticated; the
   * stored meta must still equal it, so a meta replaced in storage is never
   * re-tagged.
   */
  async takePoolEntry(
    token: VaultScopeToken,
    expected: VaultPqcMeta,
    tagger: VaultPqcMetaTagger
  ): Promise<{ entry: VaultPqcPoolEntry; meta: VaultPqcMeta }> {
    return enqueueMutation(async () => {
      const meta = await requireMeta(token)
      requireAuthenticatedSnapshot(meta, expected)
      const pool = sortedPool(meta.pool)
      const taken = pool.shift()
      if (!taken) throw new VaultError('pqc-pool-empty', 'The post-quantum vault has no unused indices')
      const next = { ...meta, pool }
      await writeMetaAndTag(token, next, tagger)
      return { entry: taken, meta: next }
    })
  },

  /** Puts a taken entry back (the spend that took it did not go out).
   * `expected` is the caller's authenticated snapshot, as for takePoolEntry. */
  async returnPoolEntry(
    token: VaultScopeToken,
    entry: VaultPqcPoolEntry,
    expected: VaultPqcMeta,
    tagger: VaultPqcMetaTagger
  ): Promise<VaultPqcMeta> {
    return enqueueMutation(async () => {
      const meta = await requireMeta(token)
      requireAuthenticatedSnapshot(meta, expected)
      if (!isPoolEntry(entry) || entry.index >= meta.nextIndex || meta.pool.some(p => p.index === entry.index)) {
        throw new VaultError('template-invalid', 'Pool entry cannot be returned')
      }
      const next = { ...meta, pool: sortedPool([...meta.pool, entry]) }
      await writeMetaAndTag(token, next, tagger)
      return next
    })
  },

  /** Appends fresh entries, moves nextIndex past them and returns the meta as
   * now stored. `expected` is the caller's authenticated snapshot, as for
   * takePoolEntry. */
  async addPoolEntries(
    token: VaultScopeToken,
    entries: readonly VaultPqcPoolEntry[],
    expected: VaultPqcMeta,
    tagger: VaultPqcMetaTagger
  ): Promise<VaultPqcMeta> {
    return enqueueMutation(async () => {
      const meta = await requireMeta(token)
      requireAuthenticatedSnapshot(meta, expected)
      // Recovery scans indices without gaps, so new entries run on from nextIndex.
      entries.forEach((e, i) => {
        if (!isPoolEntry(e) || e.index !== meta.nextIndex + i) {
          throw new VaultError('template-invalid', 'Pool entries must be contiguous from nextIndex')
        }
      })
      const nextIndex = meta.nextIndex + entries.length
      const next = { ...meta, nextIndex, pool: sortedPool([...meta.pool, ...entries]) }
      await writeMetaAndTag(token, next, tagger)
      return next
    })
  },

  /**
   * Replaces a Vault that never used an index by the same keys in a higher
   * generation. Refuses once any index was taken: outputs may then be locked
   * to the stored generation. `expected` as for takePoolEntry.
   */
  async moveUnusedVault(
    token: VaultScopeToken,
    next: VaultPqcMeta,
    expected: VaultPqcMeta,
    tagger: VaultPqcMetaTagger
  ): Promise<void> {
    return enqueueMutation(async () => {
      const meta = await requireMeta(token)
      requireAuthenticatedSnapshot(meta, expected)
      const unused = meta.pool.length === meta.nextIndex && meta.pool.some(p => p.index === 0)
      if (!unused || next.generation <= meta.generation || JSON.stringify(next.keys) !== JSON.stringify(meta.keys)) {
        throw new VaultError('template-invalid', 'Only an unused Post-quantum Vault can move to a new generation')
      }
      await writeMetaAndTag(token, next, tagger)
    })
  },

  /**
   * Drop every local Post-quantum record of a wallet profile that was removed
   * from this phone (see vaultStore.forgetIdentity). A YubiKey holds one
   * Post-quantum secret, so its serial is free again, unless the record of
   * another profile names it too.
   */
  async forgetIdentity(identityKey: string, otherIdentityKeys: readonly string[]): Promise<void> {
    return enqueueMutation(async () => {
      if (activeScope?.identityKey === identityKey) {
        throw new VaultError('scope-changed', 'The active wallet cannot be forgotten')
      }
      const kept = new Set<string>()
      for (const other of otherIdentityKeys) {
        for (const chain of APP_CHAINS) {
          const raw = await SecureStore.getItemAsync(`${META_KEY_PREFIX}_${chain}_${other}`, SECURE_OPTIONS)
          for (const serial of recordSerials(raw)) kept.add(serial)
        }
      }
      for (const chain of APP_CHAINS) {
        const storageKey = `${META_KEY_PREFIX}_${chain}_${identityKey}`
        const raw = await SecureStore.getItemAsync(storageKey, SECURE_OPTIONS)
        for (const serial of recordSerials(raw)) {
          if (!kept.has(serial)) await vaultPqcSerialRegistry.forget(serial)
        }
        await SecureStore.deleteItemAsync(storageKey, SECURE_OPTIONS)
        await SecureStore.deleteItemAsync(`${META_TAG_KEY_PREFIX}_${chain}_${identityKey}`, SECURE_OPTIONS)
      }
    })
  },

  /** Remove the scope's meta and tag. Does not touch the chain, the basket or
   * the serial registry; callers use forgetVaultPqcSetup (forget.ts). */
  async clear(token: VaultScopeToken): Promise<void> {
    return enqueueMutation(async () => {
      assertScope(token)
      await SecureStore.deleteItemAsync(token.storageKey, SECURE_OPTIONS)
      await SecureStore.deleteItemAsync(metaTagKey(token), SECURE_OPTIONS)
      assertScope(token)
    })
  }
}

/** The part of the store an app screen needs: read the record and follow
 * scope changes. Everything that writes stays inside the toolbox. `getMeta`
 * and `isEnrolled` throw `template-invalid` on a corrupt record (the way out
 * is forgetVaultPqcSetup); neither says whether the record's authority tag
 * verifies. */
export const vaultPqcStoreReader = {
  getMeta: (): Promise<VaultPqcMeta | null> => vaultPqcStore.getMeta(),
  isEnrolled: (): Promise<boolean> => vaultPqcStore.isEnrolled(),
  getScope: (): VaultStoreScope | null => vaultPqcStore.getScope(),
  onScopeChange: (cb: () => void): (() => void) => vaultPqcStore.onScopeChange(cb)
}
