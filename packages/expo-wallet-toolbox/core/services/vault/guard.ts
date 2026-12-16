/**
 * External-wallet boundary for the Vault.
 *
 * BRC-100 reserves `admin`-prefixed baskets for the wallet itself, and
 * WalletPermissionsManager already refuses a connected app that names one.
 * Some operations name an existing output by outpoint or a held transaction by
 * txid instead, which the permissions manager does not check against baskets.
 * For those, this guard asks storage about the named rows only
 * (`VaultGuardLookup`), never the wallet's whole history:
 *
 *  - createAction inputs, relinquishOutput and internalizeAction outputs are
 *    refused when a named outpoint sits in an admin-prefixed basket, or has
 *    no basket but is still tagged or labelled as Vault/admin state (a Vault
 *    output relinquished by "forget unreachable deposits").
 *    StorageExpoSQLite.validateResolvedActionInput repeats the input check
 *    inside createAction itself.
 *  - createAction/signAction `options.sendWith` is refused when a named txid
 *    is a Vault or admin transaction, so a held Vault transaction cannot be
 *    broadcast by someone else.
 *
 * WalletPermissionsManager labels every action with its originator and month
 * (`admin originator <o>`, `admin month YYYY-MM`) for spend tracking. Those
 * labels make another originator's action admin state, but not the caller's
 * own, so a site can internalize, spend and sendWith what it created itself.
 *
 * The admin originator (this app's own code) passes straight through. R1C
 * locking scripts are not special here: an app may create and spend R1C
 * outputs in its own baskets.
 */
import {
  LockingScript,
  Transaction,
  Utils,
  Validation,
  type ListActionsArgs,
  type ListActionsResult,
  type ListOutputsArgs,
  type WalletAction,
  type WalletInterface
} from '@bsv/sdk'
import { DB_EXPORT_PROTOCOL } from '../../storage/encryptedDbImage'
import { ownOriginatorLabel } from '../../storage/methods/vaultGuardSql'
import { bakedCommitments, R1C_LOCK_LEN, R1C_MAX_KEYS } from './r1comb'
import {
  VAULT_PQC_ID_PROTOCOL,
  VAULT_PQC_KEY_PROTOCOL,
  VAULT_PQC_MARKER_PROTOCOL,
  VAULT_PQC_SALT_PROTOCOL
} from '../vaultPqc/derive'
import { VAULT_PQC_META_PROTOCOL_ID } from '../vaultPqc/metaAuthority'
import { PostQuantumWallet, VAULT_PQC_LOCK_LEN } from '../vaultPqc/template'

const VAULT_LABEL = 'vault'
// An R1C locking script is about 45 KB before JS string/object overhead. Keep
// only a small enriched page live at once; the scanners below stream rows and
// retain only compact identifiers or the caller's requested visible slice.
const ACTION_PAGE = 32
const MAX_ACTION_SCAN = 10_000
const MAX_EXTERNAL_ACTION_RESULTS = 500
const MAX_EXTERNAL_ACTION_LABELS = 64
const MAX_EXTERNAL_ACTION_LABEL_BYTES = 4096
const MAX_EXTERNAL_ACTION_OFFSET = MAX_ACTION_SCAN
/**
 * XR-019: listOutputs had no bridge-level bound at all beyond the SDK's own
 * hard ceiling (limit <= 10000) — a normal-sized *request* from an
 * authenticated paired peer can still force a normal-sized *response* to
 * balloon, because each row can carry a full aggregate BEEF
 * (includeTransactions) or a locking script. These stay well below the SDK's
 * 10000 cap but must admit the largest page the SDK's own clients request:
 * ContactsManager.getContacts asks for 1000 rows with locking scripts
 * (MAX_CONTACTS), and its save/remove lookups 100 with entire transactions.
 * Anything tighter refuses IdentityClient.resolveByAttributes and friends in
 * every dApp. The transactions variant is tighter because the response then
 * also carries those rows' BEEF, not just an outpoint + locking script.
 */
const MAX_EXTERNAL_LIST_OUTPUTS_RESULTS = 1000
const MAX_EXTERNAL_LIST_OUTPUTS_RESULTS_WITH_TRANSACTIONS = 100
/** Permission-backed reads must never retain the exclusive listActions slot
 * indefinitely while a connected origin leaves a prompt unanswered. */
export const EXTERNAL_ACTION_READ_TIMEOUT_MS = 30_000
/** Bound queued scans as well as active scans. A connected origin can issue
 * concurrent RPCs, so serialization alone would otherwise turn the promise
 * queue into another unbounded memory sink. */
const MAX_GUARDED_QUEUE = 16
const LIST_ACTION_BOOLEAN_FIELDS = [
  'includeLabels',
  'includeInputs',
  'includeInputSourceLockingScripts',
  'includeInputUnlockingScripts',
  'includeOutputs',
  'includeOutputLockingScripts',
  'seekPermission'
] as const
const LIST_ACTION_FIELDS = new Set<string>([
  'labels',
  'labelQueryMode',
  ...LIST_ACTION_BOOLEAN_FIELDS,
  'limit',
  'offset'
])

/** BRC-100 methods that accept `privileged: true` and would return or use the
 * wallet's root key. Vault keys do not live in that hierarchy, but exposing the
 * root key to a connected application would still compromise the wallet. */
const PRIVILEGED_CAPABLE = new Set<keyof WalletInterface>([
  'getPublicKey',
  'revealCounterpartyKeyLinkage',
  'revealSpecificKeyLinkage',
  'encrypt',
  'decrypt',
  'createHmac',
  'verifyHmac',
  'createSignature',
  'verifySignature',
  'acquireCertificate',
  'proveCertificate',
  'listCertificates'
])
/** Protocol namespaces whose derived keys are internal Vault state. The
 * permissions manager deliberately exempts ordinary public-key revelation,
 * so this boundary must reserve them even when `privileged` is false.
 *
 * XR-001 / XR-002: `vault meta` is the namespace metaAuthority.ts computes
 * every vault-meta and enrollment-draft integrity tag under (see its own
 * header). Reserving it here means a connected/paired origin can never mint
 * or verify one of those tags itself over the site-scoped WalletClient's
 * forwarded createHmac/verifyHmac (WalletConnectionContext.tsx's
 * IMPLEMENTED_METHODS) — only an admin-originator call from this package's
 * own vault code ever reaches it. */
const VAULT_PROTOCOL_NAMES = new Set([
  'vault',
  'vault salt',
  'vault marker',
  'vault descriptor',
  'vault meta',
  // Post-quantum Vault namespaces (vaultPqc/derive.ts, vaultPqc/metaAuthority.ts).
  VAULT_PQC_ID_PROTOCOL[1],
  VAULT_PQC_SALT_PROTOCOL[1],
  VAULT_PQC_KEY_PROTOCOL[1],
  VAULT_PQC_MARKER_PROTOCOL[1],
  VAULT_PQC_META_PROTOCOL_ID[1]
])

/** The 1Color token protocols (`[2, 'p color <assetTag> <prefix> <suffix>']`)
 * are not reserved here: their `'p '` prefix routes every call under them to
 * the BRC-207 color module (`permissionModules.color`, core/mandala/colorModule.ts),
 * which signs only through a signature envelope binding the signature to a
 * transaction the user approved, and refuses a bare digest (A.13).
 *
 * BRC-29 (`[2, '3241645161d8']`) was reserved here too (XR-020) and is not any
 * more: it is the standard BRC-100 payment protocol, and refusing it broke
 * every external payment app that signs under it. External signing under it
 * goes through the permissions manager's protocol prompt instead
 * (seekProtocolPermissionsForSigning in WalletContext.tsx), except for the
 * address rail's own key IDs, which stay refused (isAddressRailKeyID). */

/** base64('legacy'), the suffix every address-rail key ID ends in
 * (pay/rails/address.ts's LEGACY_DERIVATION_SUFFIX). */
const ADDRESS_RAIL_KEY_SUFFIX = Utils.toBase64(Utils.toArray('legacy', 'utf8'))

/** The fixed address's key ID, `base64('legacy') + ' ' + base64('address')`
 * (pay/rails/address.ts's FIXED_ADDRESS_KEY_ID). Spelled out here, like the
 * suffix above, so the guard does not import the rail. */
const FIXED_ADDRESS_RAIL_KEY_ID = `${ADDRESS_RAIL_KEY_SUFFIX} ${Utils.toBase64(Utils.toArray('address', 'utf8'))}`

/** True for a key ID of the BRC-29 address rail's own: a dated one,
 * `base64(YYYY-MM-DD) + ' ' + base64('legacy')` (pay/rails/address.ts's
 * legacyKeyId), or the fixed one (FIXED_ADDRESS_KEY_ID). Those keys hold this
 * wallet's BSV-address receipts, so no connected origin has a reason to ask
 * for them: refused outright, for every method and counterparty, whatever
 * permission the user has given. For the fixed key this also keeps the address
 * private: an origin that got its public key could link the address to this
 * wallet. KeyDeriver uses the key ID verbatim, so the comparison is exact. */
export function isAddressRailKeyID(keyID: unknown): boolean {
  if (typeof keyID !== 'string') return false
  if (keyID === FIXED_ADDRESS_RAIL_KEY_ID) return true
  const parts = keyID.split(' ')
  if (parts.length !== 2 || parts[1] !== ADDRESS_RAIL_KEY_SUFFIX) return false
  try {
    const bytes = Utils.toArray(parts[0], 'base64')
    if (Utils.toBase64(bytes) !== parts[0]) return false
    return /^\d{4}-\d{2}-\d{2}$/.test(Utils.toUTF8(bytes))
  } catch {
    return false
  }
}

/** BRC-29's protocol name, under which the address rail derives. */
const BRC29_PROTOCOL_NAME = '3241645161d8'

function requestsAddressRailKey(args: unknown): boolean {
  return (
    matchesProtocolNamespace(args, new Set([BRC29_PROTOCOL_NAME])) &&
    isAddressRailKeyID((args as { keyID?: unknown }).keyID)
  )
}

/** XR-027: protocol namespace this package's own saved-pairing authority tag
 * is derived under. A saved connection's approved (origin, topic, protocolID,
 * backendIdentityKey) tuple is MAC'd with the admin-scoped wallet at approval
 * time (core/services/connectionAuthority.ts) and re-verified before every
 * reconnect. A connected/paired origin must never be able to mint or verify
 * this tag itself: the site-scoped WalletClient handed to a paired peer
 * forwards createHmac/verifyHmac for any NON-reserved namespace (see
 * IMPLEMENTED_METHODS in WalletConnectionContext.tsx), so computing this tag
 * there would make it trivially reproducible by that same peer over the
 * already-allowlisted RPC method -- worse than no tag at all. Reserving the
 * namespace here, exactly like Vault's own, is what makes the admin-only
 * computation in connectionAuthority.ts actually mean something. */
const CONNECTION_AUTHORITY_PROTOCOL_NAMES = new Set(['connection authority'])

/** XR-102 (non-Vault residual): protocol namespace `core/localpay/
 * pendingAbortAuthority.ts`'s HMAC tag is derived under. `pending_aborts` is a
 * plain KV record with no MAC of its own; `queuePendingAbort` tags each entry
 * it writes, and `replayPendingAborts` drops any entry whose tag is missing or
 * does not verify before ever calling `abortAction` -- see that module's own
 * doc. Reserved for exactly the same reason as `connection authority` above:
 * a connected/paired origin's site-scoped WalletClient forwards createHmac/
 * verifyHmac for any non-reserved namespace, so without this reservation that
 * same peer could mint or verify the tag itself over the already-allowlisted
 * RPC method, authenticating nothing. */
const PENDING_ABORT_AUTHORITY_PROTOCOL_NAMES = new Set(['pending abort authority'])

/** Browser bridge: the `bridge site authority` namespace tags site-consent records and the
 * stored permission policy (core/bridge/permissionPolicy.ts). Reserved for the same reason as
 * `connection authority`: a connected origin must not be able to mint or verify the tag. */
const BRIDGE_SITE_AUTHORITY_PROTOCOL_NAMES = new Set(['bridge site authority'])

/** Export headers wrap the database's AES key under this ordinary self key.
 * Only the admin may use it, including imports of already-created exports. */
const DB_EXPORT_PROTOCOL_NAMES = new Set([DB_EXPORT_PROTOCOL[1]])

function matchesProtocolNamespace(args: unknown, names: Set<string>): boolean {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return false
  const protocolID = (args as { protocolID?: unknown }).protocolID
  // Match KeyDeriver.computeInvoiceNumber's namespace normalization exactly.
  // Otherwise e.g. ` VAULT SALT ` reaches the same child key while evading a
  // literal boundary comparison. Reject matching malformed/extended tuples
  // here too; validation deeper in the wallet is not an authorization layer.
  return Array.isArray(protocolID) && typeof protocolID[1] === 'string' && names.has(protocolID[1].toLowerCase().trim())
}

function requestsVaultProtocol(args: unknown): boolean {
  return matchesProtocolNamespace(args, VAULT_PROTOCOL_NAMES)
}

function requestsConnectionAuthorityProtocol(args: unknown): boolean {
  return matchesProtocolNamespace(args, CONNECTION_AUTHORITY_PROTOCOL_NAMES)
}

function requestsBridgeSiteAuthorityProtocol(args: unknown): boolean {
  return matchesProtocolNamespace(args, BRIDGE_SITE_AUTHORITY_PROTOCOL_NAMES)
}

function requestsPendingAbortAuthorityProtocol(args: unknown): boolean {
  return matchesProtocolNamespace(args, PENDING_ABORT_AUTHORITY_PROTOCOL_NAMES)
}

/** Operations whose arguments can name an existing output by outpoint, or a
 * held transaction by txid (`options.sendWith`), without going through the
 * permissions manager's basket checks. */
const OUTPUT_NAMING = new Set<keyof WalletInterface>([
  'createAction',
  'internalizeAction',
  'relinquishOutput',
  'signAction'
])

/**
 * Point lookups against the wallet's own storage. StorageExpoSQLite implements
 * both (see core/storage/methods/vaultGuardSql.ts); each reads only the rows
 * named and never a locking script.
 */
export interface VaultGuardLookup {
  /** True when any canonical `txid.vout` is held in an `admin`-prefixed
   * basket, or has no basket but is tagged `vault` or was created by a
   * transaction labelled `vault` or with an admin label other than a month
   * label or `ownLabel` (a relinquished Vault output, or another originator's
   * action). `ownLabel` is the caller's own originator label, or null. */
  anyAdminOutpoint(outpoints: string[], ownLabel: string | null): Promise<boolean>
  /** True when any lowercase txid is labelled `vault` or with an admin label
   * other than a month label or `ownLabel`, or creates or spends an output in
   * an `admin`-prefixed basket. */
  anyAdminTransaction(txids: string[], ownLabel: string | null): Promise<boolean>
}

export interface GuardVaultAccessOptions {
  /** Required for an external call that names an outpoint or a sendWith txid;
   * without it such a call is refused. Supplied once, where the wallet is
   * built; re-wrapping the same wallet later keeps it. */
  lookup?: VaultGuardLookup
}

interface ExtendedWalletAction extends WalletAction {
  reference?: string
}

interface GuardRuntime {
  tail: Promise<void>
  queued: number
  /** Concurrent byte-identical external listActions reads share one scan.
   * Entries exist only while the scan is in flight; there is no stale cache. */
  reads: Map<string, Promise<ListActionsResult>>
  lookup?: VaultGuardLookup
}

/** One runtime per underlying wallet even if it is wrapped more than once. */
const GUARD_RUNTIMES = new WeakMap<object, GuardRuntime>()
/** Keep wrapping idempotent. Call sites compose wallet capabilities in several
 * layers, and wrapping an existing guard again must not acquire a second slot
 * around the first one and deadlock. Different admin authorities still get
 * distinct proxies, backed by the same underlying runtime. */
const GUARD_TARGETS = new WeakMap<object, object>()
const GUARDED_PROXIES = new WeakMap<object, Map<string, object>>()

function underlyingWallet(wallet: object): object {
  return GUARD_TARGETS.get(wallet) ?? wallet
}

function runtimeFor(wallet: object): GuardRuntime {
  let runtime = GUARD_RUNTIMES.get(wallet)
  if (!runtime) {
    runtime = { tail: Promise.resolve(), queued: 0, reads: new Map() }
    GUARD_RUNTIMES.set(wallet, runtime)
  }
  return runtime
}

/** Run one external enriched listActions scan at a time, with a bounded queue,
 * so concurrent reads from a connected app cannot pile up history pages in
 * memory. */
async function withGuardSlot<T>(runtime: GuardRuntime, work: () => Promise<T>): Promise<T> {
  if (runtime.queued >= MAX_GUARDED_QUEUE) throw new Error('Too many guarded wallet operations')
  runtime.queued++
  const predecessor = runtime.tail
  let release!: () => void
  runtime.tail = new Promise<void>(resolve => {
    release = resolve
  })
  await predecessor
  try {
    return await work()
  } finally {
    runtime.queued--
    release()
  }
}

type ValidatedListActionsArgs = ReturnType<typeof Validation.validateListActionsArgs>

/** Apply bridge-specific structural and aggregate bounds before serialising a
 * read key. The SDK validates each label but places no bound on their count and
 * ignores unknown fields, so calling JSON.stringify on the raw object would
 * duplicate an attacker-sized graph before the guarded queue can refuse it. */
function validateExternalListActionsArgs(args: unknown): ValidatedListActionsArgs {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('Invalid listActions arguments')
  }
  const raw = args as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (!LIST_ACTION_FIELDS.has(key)) throw new Error(`Unknown listActions field ${key}`)
  }
  if (raw.labels !== undefined && !Array.isArray(raw.labels)) throw new Error('Invalid listActions labels')
  const labels = (raw.labels ?? []) as unknown[]
  if (labels.length > MAX_EXTERNAL_ACTION_LABELS) throw new Error('Too many listActions labels')
  let labelBytes = 0
  for (const label of labels) {
    if (typeof label !== 'string' || label.length > 300) throw new Error('Invalid listActions label')
    labelBytes += new TextEncoder().encode(label).length
    if (labelBytes > MAX_EXTERNAL_ACTION_LABEL_BYTES) throw new Error('listActions labels are too large')
  }
  for (const field of LIST_ACTION_BOOLEAN_FIELDS) {
    if (raw[field] !== undefined && typeof raw[field] !== 'boolean') {
      throw new Error(`Invalid listActions ${field}`)
    }
  }
  const requested = Validation.validateListActionsArgs(args as ListActionsArgs)
  if (requested.limit > MAX_EXTERNAL_ACTION_RESULTS) throw new Error('listActions limit is too large')
  if (requested.offset > MAX_EXTERNAL_ACTION_OFFSET) throw new Error('listActions offset is too large')
  return requested
}

function externalReadKey(args: ValidatedListActionsArgs, originator: string): string {
  // `args` is a small, normalized object produced by the validator above.
  return `${originator}\0${JSON.stringify(args)}`
}

type ValidatedListOutputsArgs = ReturnType<typeof Validation.validateListOutputsArgs>

/**
 * XR-019: bound limit/offset for an external listOutputs call BEFORE it
 * reaches the underlying wallet, mirroring validateExternalListActionsArgs
 * above. The SDK's own validateListOutputsArgs already clamps limit to
 * [1, 10000] and offset to a non-negative integer — this only tightens that
 * ceiling for a non-admin caller, it does not relax anything the SDK enforces.
 */
function validateExternalListOutputsArgs(args: unknown): ValidatedListOutputsArgs {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('Invalid listOutputs arguments')
  }
  const requested = Validation.validateListOutputsArgs(args as ListOutputsArgs)
  const cap = requested.includeTransactions
    ? MAX_EXTERNAL_LIST_OUTPUTS_RESULTS_WITH_TRANSACTIONS
    : MAX_EXTERNAL_LIST_OUTPUTS_RESULTS
  if (requested.limit > cap) throw new Error('listOutputs limit is too large')
  if (requested.offset > MAX_EXTERNAL_ACTION_OFFSET) throw new Error('listOutputs offset is too large')
  return requested
}

interface ReadDeadline {
  expiresAt: number
}

async function beforeReadDeadline<T>(promise: Promise<T>, deadline: ReadDeadline): Promise<T> {
  const remaining = deadline.expiresAt - Date.now()
  if (remaining <= 0) throw new Error('Guarded wallet read timed out')
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Guarded wallet read timed out')), remaining)
    promise.then(
      value => {
        clearTimeout(timer)
        resolve(value)
      },
      error => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

export class VaultAccessDenied extends Error {
  readonly code = 6

  constructor(method: string, originator: string) {
    super(`Wallet operation "${method}" is not permitted for origin "${originator || 'unknown'}"`)
    this.name = 'VaultAccessDenied'
  }
}

function deny(method: string, originator?: string): never {
  throw new VaultAccessDenied(method, originator ?? '')
}

/** Exact parser, including byte-for-byte regeneration of the current template. */
export function isR1CLockingScript(lockingScript: unknown): boolean {
  if (typeof lockingScript !== 'string') return false
  // The SDK trims locking-script strings during createAction validation. Match
  // that normalization here so whitespace cannot turn an exact R1C lock into
  // something the guard overlooks but the wallet later accepts.
  const normalized = lockingScript.trim()
  if (!/^[0-9a-fA-F]+$/.test(normalized) || normalized.length % 2 !== 0) {
    return false
  }
  const bytes = normalized.length / 2
  let possible = false
  for (let n = 1; n <= R1C_MAX_KEYS; n++) possible ||= bytes === R1C_LOCK_LEN(n)
  if (!possible) return false
  try {
    bakedCommitments(LockingScript.fromHex(normalized))
    return true
  } catch {
    return false
  }
}

/** A Post-quantum Vault lock: the PostQuantumWallet template with any two
 * commitments. Never throws; anything malformed is simply not a match. */
export function isVaultPqcLockingScript(lockingScript: unknown): boolean {
  if (typeof lockingScript !== 'string') return false
  const normalized = lockingScript.trim()
  if (normalized.length !== VAULT_PQC_LOCK_LEN * 2 || !/^[0-9a-fA-F]+$/.test(normalized)) return false
  try {
    // The template only reads the script's bytes, so this package's @bsv/sdk
    // LockingScript satisfies it although the linked template has its own copy.
    return PostQuantumWallet.isPostQuantumWallet(LockingScript.fromHex(normalized) as any)
  } catch {
    return false
  }
}

function isSensitiveAction(action: ExtendedWalletAction): boolean {
  if (action.labels?.includes(VAULT_LABEL)) return true
  if (
    action.outputs?.some(
      output =>
        output.basket.startsWith('admin') ||
        isR1CLockingScript(output.lockingScript) ||
        isVaultPqcLockingScript(output.lockingScript)
    )
  ) {
    return true
  }
  return !!action.inputs?.some(
    input => isR1CLockingScript(input.sourceLockingScript) || isVaultPqcLockingScript(input.sourceLockingScript)
  )
}

function enrichedArgs(args: ListActionsArgs, offset: number): ListActionsArgs {
  return {
    ...args,
    includeLabels: true,
    includeInputs: true,
    includeInputSourceLockingScripts: true,
    includeInputUnlockingScripts: false,
    includeOutputs: true,
    includeOutputLockingScripts: true,
    limit: ACTION_PAGE,
    offset
  }
}

/** Stream one stable logical list so protected rows cannot distort pagination
 * without retaining thousands of enriched R1C scripts in memory. */
async function scanAllActions(
  call: (args: ListActionsArgs, originator?: string) => Promise<ListActionsResult>,
  args: ListActionsArgs,
  originator: string,
  visit: (action: ExtendedWalletAction) => void,
  deadline?: ReadDeadline
): Promise<void> {
  const seen = new Set<string>()
  let expectedTotal: number | undefined
  let offset = 0
  for (;;) {
    const request = call(enrichedArgs(args, offset), originator)
    const page = deadline ? await beforeReadDeadline(request, deadline) : await request
    if (!page || !Array.isArray(page.actions) || !Number.isSafeInteger(page.totalActions) || page.totalActions < 0) {
      throw new Error('Wallet returned an invalid action page')
    }
    if (page.totalActions > MAX_ACTION_SCAN || page.actions.length > ACTION_PAGE) {
      throw new Error('Wallet action list exceeds the guarded scan bound')
    }
    if (expectedTotal === undefined) expectedTotal = page.totalActions
    else if (expectedTotal !== page.totalActions) throw new Error('Wallet action list changed while it was inspected')

    for (const action of page.actions as ExtendedWalletAction[]) {
      const identity = action.txid || (action.reference ? `reference:${action.reference}` : '')
      if (!identity || seen.has(identity)) throw new Error('Wallet returned a duplicate or unidentified action')
      seen.add(identity)
      visit(action)
    }
    if (page.actions.length === 0) {
      if (offset < page.totalActions) throw new Error('Wallet action list stopped before its reported total')
      break
    }
    offset += page.actions.length
    if (offset > page.totalActions) throw new Error('Wallet action list exceeded its reported total')
    if (offset === page.totalActions) break
  }
}

function sanitizeAction(action: ExtendedWalletAction, requested: ListActionsArgs): ExtendedWalletAction {
  const safe: ExtendedWalletAction = { ...action }
  if (!requested.includeLabels) delete safe.labels
  if (!requested.includeInputs) delete safe.inputs
  else if (safe.inputs) {
    safe.inputs = safe.inputs.map(input => {
      const copy = { ...input }
      if (!requested.includeInputSourceLockingScripts) delete copy.sourceLockingScript
      if (!requested.includeInputUnlockingScripts) delete copy.unlockingScript
      return copy
    })
  }
  if (!requested.includeOutputs) delete safe.outputs
  else if (safe.outputs) {
    // XR-037 (defense-in-depth): customInstructions is wallet-private
    // metadata (a BRC-42 keyID/counterparty derivation tuple, for a Mandala
    // output) that only the app's own admin originator may ever see. The
    // vendored Wallet.listActions patch already strips it beneath this
    // layer, but this external-facing sanitizer must not rely solely on
    // that patch surviving a future @bsv/wallet-toolbox-mobile bump — it
    // never reaches a non-admin caller through THIS path either way.
    const stripLockingScript = !requested.includeOutputLockingScripts
    safe.outputs = safe.outputs.map(output => {
      const copy = { ...output }
      if (stripLockingScript) delete copy.lockingScript
      delete copy.customInstructions
      return copy
    })
  }
  return safe
}

async function listActionsForExternal(
  call: (args: ListActionsArgs, originator?: string) => Promise<ListActionsResult>,
  requested: ValidatedListActionsArgs,
  originator: string,
  deadline: ReadDeadline
): Promise<ListActionsResult> {
  const { offset, limit } = requested
  let visibleCount = 0
  const visible: ExtendedWalletAction[] = []
  await scanAllActions(
    call,
    { ...requested, limit: undefined, offset: undefined },
    originator,
    action => {
      if (isSensitiveAction(action)) return
      if (visibleCount >= offset && visible.length < limit) visible.push(sanitizeAction(action, requested))
      visibleCount++
    },
    deadline
  )
  return {
    totalActions: visibleCount,
    actions: visible
  }
}

/** `sendWith` is a broadcast capability for a previously signed noSend action.
 * Both createAction and signAction accept it, including when the surrounding
 * request names no input or output at all. */
function requestedSendWithTxids(method: keyof WalletInterface, args: any): string[] | undefined {
  if (method !== 'createAction' && method !== 'signAction') return []
  const value = args?.options?.sendWith
  if (value === undefined) return []
  if (!Array.isArray(value)) return undefined
  const txids: string[] = []
  for (const txid of value) {
    if (typeof txid !== 'string' || !/^[0-9a-fA-F]{64}$/.test(txid)) return undefined
    txids.push(txid.toLowerCase())
  }
  return txids
}

function canonicalOutpoint(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const parts = value.split('.')
  if (parts.length !== 2 || !/^[0-9a-fA-F]{64}$/.test(parts[0])) return undefined
  // Mirror the SDK's Number(...) normalization so alternate spellings accepted
  // downstream ("00", "0e0", "-0", or even an empty suffix) cannot evade an
  // exact string comparison here.
  const vout = Number(parts[1])
  if (!Number.isSafeInteger(vout) || vout < 0) return undefined
  return `${parts[0].toLowerCase()}.${vout}`
}

function requestedOutpoints(method: keyof WalletInterface, args: any): string[] | undefined {
  let values: unknown[]
  if (method === 'createAction') values = (args?.inputs ?? []).map((input: any) => input?.outpoint)
  else if (method === 'relinquishOutput') values = [args?.output]
  else if (method !== 'internalizeAction') return []
  else {
    try {
      const txid = Transaction.fromAtomicBEEF(args?.tx).id('hex').toLowerCase()
      values = (args?.outputs ?? []).map((output: any) => `${txid}.${String(output?.outputIndex ?? '')}`)
    } catch {
      return undefined
    }
  }
  const canonical = values.map(canonicalOutpoint)
  return canonical.some(value => value === undefined) ? undefined : (canonical as string[])
}

/** Whether an external output-naming call names an admin-state outpoint or a
 * Vault/admin transaction. The caller's own actions do not count merely for
 * the originator and month labels WalletPermissionsManager gave them (see
 * ownOriginatorLabel). Unparseable arguments, a missing lookup and a failed
 * lookup all count as yes. */
async function namesAdminState(
  runtime: GuardRuntime,
  method: keyof WalletInterface,
  args: any,
  originator: string | undefined,
  adminOriginator: string
): Promise<boolean> {
  const outpoints = requestedOutpoints(method, args)
  const sendWith = requestedSendWithTxids(method, args)
  if (outpoints === undefined || sendWith === undefined) return true
  if (outpoints.length === 0 && sendWith.length === 0) return false
  const lookup = runtime.lookup
  if (!lookup) return true
  const ownLabel = ownOriginatorLabel(originator, adminOriginator)
  try {
    if (outpoints.length > 0 && (await lookup.anyAdminOutpoint(outpoints, ownLabel))) return true
    return sendWith.length > 0 && (await lookup.anyAdminTransaction(sendWith, ownLabel))
  } catch {
    return true
  }
}

/** Wrap every wallet handed to an external caller. */
export function guardVaultAccess<T extends WalletInterface>(
  wallet: T,
  adminOriginator: string,
  options: GuardVaultAccessOptions = {}
): T {
  const targetWallet = underlyingWallet(wallet as object) as T
  if (options.lookup) runtimeFor(targetWallet as object).lookup = options.lookup
  let byAuthority = GUARDED_PROXIES.get(targetWallet as object)
  const existing = byAuthority?.get(adminOriginator)
  if (existing) return existing as T

  const runtime = runtimeFor(targetWallet as object)
  const guarded = new Proxy(targetWallet, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function') return value
      const method = prop as keyof WalletInterface
      const bound = (value as (a: any, o?: string) => Promise<any>).bind(target)

      if (method === 'listActions') {
        return async (args: ListActionsArgs, originator?: string) => {
          if (originator === adminOriginator) return await bound(args, originator)
          const externalOriginator = originator ?? ''
          try {
            if (externalOriginator.length > 250) return deny(String(method), originator)
            const requested = validateExternalListActionsArgs(args)
            const key = externalReadKey(requested, externalOriginator)
            const existing = runtime.reads.get(key)
            if (existing) return await existing
            // The deadline starts before queueing. If one permission prompt
            // stalls, later reads expire together instead of each retaining the
            // critical slot for another full timeout.
            const deadline = { expiresAt: Date.now() + EXTERNAL_ACTION_READ_TIMEOUT_MS }
            const pending = withGuardSlot(runtime, () =>
              listActionsForExternal(bound, requested, externalOriginator, deadline)
            )
            runtime.reads.set(key, pending)
            try {
              return await pending
            } finally {
              if (runtime.reads.get(key) === pending) runtime.reads.delete(key)
            }
          } catch {
            return deny(String(method), originator)
          }
        }
      }

      // XR-019: listOutputs had no bridge-level bound at all — a non-admin
      // caller could request an arbitrarily (well, SDK-cap-arbitrarily: up to
      // 10000) large page, and includeTransactions makes each row carry a
      // full aggregate BEEF, big enough to plausibly OOM a mobile app. This
      // is a resource bound, not a Vault-outpoint check, so it runs for every
      // non-admin originator regardless of PRIVILEGED_CAPABLE/OUTPUT_NAMING
      // membership, exactly like the listActions case above.
      if (method === 'listOutputs') {
        return async (args: unknown, originator?: string) => {
          if (originator === adminOriginator) return await bound(args, originator)
          // Only the bound-validation step is caught here: a rejection from
          // `bound` itself (the underlying wallet/permissions-manager call)
          // must propagate unchanged, not be swallowed into a generic
          // "not permitted" — the admin-basket rule that already refuses an
          // admin-vault listOutputs one layer further out (see this test's
          // own file: proofBar.railIsolation.test.ts's I3 listOutputs case)
          // throws its own specific error, and this bound must never mask it.
          try {
            validateExternalListOutputsArgs(args)
          } catch {
            return deny(String(method), originator)
          }
          // Forward the caller's own args, not the validated form: that swaps
          // `include` for includeTransactions/includeLockingScripts, and the
          // wallet validates again, so passing it on would drop both.
          return await bound(args, originator)
        }
      }

      if (!PRIVILEGED_CAPABLE.has(method) && !OUTPUT_NAMING.has(method)) return value.bind(target)

      return async (args: any, originator?: string) => {
        if (originator === adminOriginator) return await bound(args, originator)
        // Counterparty linkage reveals a root shared secret without naming a
        // protocol. It cannot honor namespace reservations, including the
        // export self key when a caller chooses a related public key.
        if (method === 'revealCounterpartyKeyLinkage') return deny(String(method), originator)
        if (
          PRIVILEGED_CAPABLE.has(method) &&
          (args?.privileged ||
            requestsVaultProtocol(args) ||
            requestsConnectionAuthorityProtocol(args) ||
            requestsPendingAbortAuthorityProtocol(args) ||
            requestsBridgeSiteAuthorityProtocol(args) ||
            matchesProtocolNamespace(args, DB_EXPORT_PROTOCOL_NAMES) ||
            requestsAddressRailKey(args))
        ) {
          return deny(String(method), originator)
        }
        if (OUTPUT_NAMING.has(method) && (await namesAdminState(runtime, method, args, originator, adminOriginator))) {
          return deny(String(method), originator)
        }
        return await bound(args, originator)
      }
    }
  })
  if (!byAuthority) {
    byAuthority = new Map()
    GUARDED_PROXIES.set(targetWallet as object, byAuthority)
  }
  byAuthority.set(adminOriginator, guarded as object)
  GUARD_TARGETS.set(guarded as object, targetWallet as object)
  return guarded
}
