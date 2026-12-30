/**
 * Post-quantum Vault recovery from chain. Markers are 1-sat P2PKH outputs to a
 * wallet key per (chain, generation, index), so the wallet root and a chain
 * lookup are enough to find which generations and indices were used.
 *
 * Mirrors R1Comb's chainRecovery.ts (scanVaultChain, recoverOneCandidate):
 * - scanVaultPqc needs no tap. For the highest generation with markers it
 *   scans i = 0, 1, … until `gap` consecutive indices have no marker history.
 *   At each marker it takes the output right before the marker (deposits and
 *   remainder re-locks are [vault, marker]), requires a wots-plus-rfc8391 lock
 *   whose ECDSA half is the wallet's key for (g, i), and internalizes it into
 *   `admin vault pqc` when it is unspent, confirmed and at least
 *   VAULT_SCAN_MIN_SATS. The WOTS+ half cannot be checked without the key, so
 *   every output is reported `verified: false`.
 * - verifyRecoveredVaultPqc runs the scan again, then one tap of any key:
 *   it recomputes every found lock from the key's answers. At least one must
 *   match (that proves the key); outputs that do not match are excluded and
 *   relinquished. Then it writes the meta (create-only) with the tapped key,
 *   the check value and a pool refilled above the highest used index.
 * - One output per index: of several outputs with one index (anyone can pay
 *   a copy of a published lock and marker) the largest is kept.
 *
 * highestIndex counts every index whose marker has history or an unclear
 * answer, whatever its output turned out to be (spent, unconfirmed, foreign):
 * a spent index already has a WOTS+ signature out and is never handed out
 * again.
 *
 * An index is uncertain when the lookup could not say what one of its marker
 * transactions is or whether its vault output is spent (fetch failure, no or
 * malformed bytes, bytes of another transaction, spend status unknown). That
 * transaction could be the real output, already spent, so the scan takes no
 * output at that index (a copy there would be signed with a key that has
 * signed) and reports it in `uncertainIndices` for a later scan. What a
 * stranger can plant (a foreign ECDSA half, an unconfirmed output) is not
 * uncertainty: it must not block real funds.
 *
 * A failed request is not yet uncertainty either: anyone can pay a marker
 * address, and with many rows one rate-limited request per scan would keep a
 * real index uncertain. A row's missing bytes or unknown spend status is
 * asked again (VaultPqcScanRetry) and only a row that stays unreadable makes
 * its index uncertain. `indexReads` gives the rows read and the rows that
 * stayed unreadable per index.
 */
import { Hash, P2PKH, PublicKey, Transaction, Utils } from '@bsv/sdk'
import type { AppChain } from '../../config'
import { VAULT_PQC_ACTION_LABEL } from '../vault/pqcLabel'
import {
  getVaultChainLookup,
  lookupMarker,
  VAULT_SCAN_MIN_SATS,
  type MarkerHistory,
  type VaultChainLookup
} from '../vault/markerLookup'
import { VaultError } from '../vault/types'
import type { VaultScopeToken } from '../vault/vaultStore'
import { issuedPqcFloor, noteRestored, VAULT_REQUEST_LIMIT, vaultPqcMark } from '../vaultPay/issued'
import { VAULT_PQC_BASKET, vaultPqcMetaTagger, type VaultPqcDepositWallet } from './deposit'
import {
  buildVaultPqcLock,
  checkChallenge,
  deriveEcdsaPublicKey,
  deriveSalt,
  deriveVaultId,
  markerKeyId,
  VAULT_PQC_MARKER_PROTOCOL,
  wotsKeysFromM,
  type PqcWallet
} from './derive'
import { vaultPqcStore, type VaultPqcMeta } from './store'
import { withPqcTap, type PqcTapOptions } from './tap'
import { VAULT_PQC_LOCK_LEN, WotsPlusRfc8391 } from './template'
import {
  requirePqcReleased,
  requirePqcReleasedOrEnrolled,
  scanVaultOutputPages,
  withVaultMutation
} from './transferHelpers'
import { vaultPqcAnswerRefill, vaultPqcRefillSaltsFor } from './withdraw'

/** Backstop against a lookup that answers "found" for every script. */
const MAX_GENERATIONS = 1000

/** The P2PKH marker script for index `i` of generation `g` on `chain`, as hex. */
export async function deriveVaultPqcMarkerScript(
  w: PqcWallet,
  admin: string,
  chain: AppChain,
  g: number,
  i: number
): Promise<string> {
  const { publicKey } = await w.getPublicKey(
    {
      protocolID: [...VAULT_PQC_MARKER_PROTOCOL],
      keyID: markerKeyId(chain, g, i),
      counterparty: 'self',
      seekPermission: false
    },
    admin
  )
  return new P2PKH().lock(PublicKey.fromString(publicKey).toAddress()).toHex()
}

/** Recovery gap: pool size + 20 consecutive indices without marker history. */
export const VAULT_PQC_RECOVERY_GAP = 40

/**
 * The last generation g = 1, 2, … with chain history at any of its first
 * VAULT_PQC_RECOVERY_GAP markers (0 when none). Not index 0 alone: a
 * generation whose index 0 never reached the chain (an index left used by a
 * failed deposit) would look unused, and a new Vault would share its marker
 * and ECDSA keys (not its WOTS+ keys: those also depend on the secrets that
 * each setup makes new). An unclear lookup answer with no
 * rows throws `lookup-unknown`: reading it as "none" could hand a used
 * generation to a new Vault.
 */
export async function findHighestGeneration(
  w: PqcWallet,
  admin: string,
  lookup: VaultChainLookup,
  chain: AppChain
): Promise<number> {
  for (let g = 1; g <= MAX_GENERATIONS; g++) {
    const markers: string[] = []
    for (let i = 0; i < VAULT_PQC_RECOVERY_GAP; i++) {
      markers.push(await deriveVaultPqcMarkerScript(w, admin, chain, g, i))
    }
    // One question for all of them where the lookup can ask it. Only a clear
    // answer counts; otherwise each marker is asked for by itself.
    const all = (await lookup.anyMarkerUsed?.(markers)) ?? 'unknown'
    if (all === 'none') return g - 1
    if (all === 'used') continue
    let used = false
    for (let i = 0; i < VAULT_PQC_RECOVERY_GAP && !used; i++) {
      const history = await lookupMarker(lookup, markers[i])
      if (history.status === 'unknown' && history.txids.length === 0) {
        throw new VaultError('lookup-unknown', 'Could not read the Post-quantum Vault markers', undefined, {
          reason: history.reason,
          index: i
        })
      }
      used = history.status !== 'none'
    }
    if (!used) return g - 1
  }
  throw new VaultError('lookup-unknown', 'Too many Post-quantum Vault generations on chain', undefined, {
    reason: 'probe-limit'
  })
}

/** As R1Comb's VAULT_RECOVERY_MAX_CONSECUTIVE_PROBLEMS: a persistent run of
 * derivation or lookup failures ends the scan with `chain-scan-failed`
 * instead of looping, because a failure is never counted as a miss. */
const VAULT_PQC_RECOVERY_MAX_CONSECUTIVE_PROBLEMS = 20

export interface VaultPqcRecoveredOutput {
  txid: string
  vout: number
  satoshis: number
  index: number
  verified: boolean
}

export interface VaultPqcScanResult {
  /** Highest generation with markers; 0 when the chain has none. */
  generation: number
  /** Unspent, confirmed outputs of that generation, in the basket now. */
  outputs: (VaultPqcRecoveredOutput & { verified: false })[]
  /** Highest index used in that generation (-1 when none). */
  highestIndex: number
  /** Indices whose marker could not be fully read or whose output was not
   * taken (unconfirmed, not this wallet's lock, internalize failure). */
  problems: { index: number; reason: string }[]
  /** Indices where the lookup could not read a marker transaction or the
   * spend status of its vault output. Nothing is taken there; scan again. */
  uncertainIndices: number[]
  /** Per index with marker rows: how many transactions pay its marker
   * (`rows`) and how many of them could not be read (`unreadable`; above 0
   * exactly when the index is uncertain or spent with an unread row). The
   * first unreadable row had every attempt; the rows after it get one
   * attempt each, so `unreadable` is an upper bound of the rows that would
   * fail every attempt. Many rows at an uncertain index point to a flood of
   * payments to its marker address. */
  indexReads: VaultPqcIndexRead[]
}

export interface VaultPqcIndexRead {
  index: number
  rows: number
  unreadable: number
}

/** How often and how patiently one row's lookup is asked before it makes its
 * index uncertain. */
export interface VaultPqcScanRetry {
  /** Attempts per request, the first included. Default 3. */
  attempts?: number
  /** Wait before attempt 2, 3, …; the last entry repeats. Default 500, 1500. */
  delaysMs?: number[]
  /** For tests. Default: a timer. */
  sleep?: (ms: number) => Promise<void>
}

const DEFAULT_SCAN_ATTEMPTS = 3
const DEFAULT_SCAN_DELAYS_MS = [500, 1500]

interface ResolvedRetry {
  attempts: number
  delaysMs: number[]
  sleep: (ms: number) => Promise<void>
}

function resolveRetry(retry: VaultPqcScanRetry | undefined): ResolvedRetry {
  const attempts = retry?.attempts ?? DEFAULT_SCAN_ATTEMPTS
  return {
    attempts: Number.isSafeInteger(attempts) && attempts >= 1 ? attempts : 1,
    delaysMs: retry?.delaysMs ?? DEFAULT_SCAN_DELAYS_MS,
    sleep: retry?.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
  }
}

/** `ask` until `settled` accepts its answer, at most `retry.attempts` times
 * with the backoff between. A throw counts as an unsettled answer; the last
 * answer (or `fallback` after a throw) is returned either way. */
async function askWithRetry<T>(
  retry: ResolvedRetry,
  ask: () => Promise<T>,
  settled: (answer: T) => boolean,
  fallback: T
): Promise<{ answer: T; threw: boolean }> {
  let answer = fallback
  let threw = false
  for (let attempt = 1; attempt <= retry.attempts; attempt++) {
    if (attempt > 1 && retry.delaysMs.length > 0) {
      await retry.sleep(retry.delaysMs[Math.min(attempt - 2, retry.delaysMs.length - 1)])
    }
    try {
      answer = await ask()
      threw = false
    } catch {
      answer = fallback
      threw = true
    }
    if (!threw && settled(answer)) break
  }
  return { answer, threw }
}

interface ScannedOutput extends VaultPqcRecoveredOutput {
  verified: false
  /** The output's real locking script, for the verify tap. */
  lockingScriptHex: string
}

type Candidate =
  | { kind: 'ready'; output: ScannedOutput; beef: number[] }
  | { kind: 'skip' }
  /** This wallet's lock at this index, already spent: its WOTS+ key has signed. */
  | { kind: 'spent' }
  /** `uncertain`: the lookup failed, so this could be a spent output of this
   * wallet's lock. Not set for what a stranger can plant. `pending`: this
   * wallet's lock, unspent, waiting for its confirmation. */
  | { kind: 'problem'; reason: string; uncertain?: true; pending?: true }

/** The vault output before index i's marker in one transaction, checked
 * without a tap. Never throws. Missing bytes and an unknown spend status are
 * asked again per `retry`; wrong bytes are final. */
async function inspectCandidate(
  lookup: VaultChainLookup,
  txid: string,
  markerScriptHex: string,
  index: number,
  ecdsaPublicKeyHashHex: string,
  retry: ResolvedRetry
): Promise<Candidate> {
  const fetched = await askWithRetry<{ beef: number[]; confirmed: boolean } | null>(
    retry,
    () => lookup.transactionForTxid(txid),
    answer => answer !== null,
    null
  )
  const entry = fetched.answer
  if (!entry) {
    return {
      kind: 'problem',
      reason: fetched.threw ? 'chain lookup failed to fetch transaction bytes' : 'no transaction bytes available',
      uncertain: true
    }
  }
  let tx: Transaction
  try {
    tx = Transaction.fromAtomicBEEF(entry.beef)
  } catch {
    try {
      tx = Transaction.fromBEEF(entry.beef)
    } catch {
      return { kind: 'problem', reason: 'malformed transaction bytes', uncertain: true }
    }
  }
  if (tx.id('hex') !== txid) {
    return { kind: 'problem', reason: 'transaction bytes do not match their txid', uncertain: true }
  }

  const markerIndex = tx.outputs.findIndex(o => o.lockingScript.toHex() === markerScriptHex)
  // Structural noise: anyone can pay a marker address.
  if (markerIndex < 1) return { kind: 'skip' }
  const vout = markerIndex - 1
  const vault = tx.outputs[vout]
  const bytes = vault.lockingScript.toBinary()
  let ecdsaHashHex: string
  try {
    if (bytes.length !== VAULT_PQC_LOCK_LEN) throw new Error('size')
    const view = Uint8Array.from(bytes)
    if (!WotsPlusRfc8391.isWotsPlusRfc8391({ toUint8Array: () => view } as never)) throw new Error('template')
    ecdsaHashHex = Utils.toHex(
      Array.from(WotsPlusRfc8391.decode({ toUint8Array: () => view } as never).ecdsaPublicKeyHash)
    )
  } catch {
    return { kind: 'skip' }
  }
  if (ecdsaHashHex !== ecdsaPublicKeyHashHex) {
    return { kind: 'problem', reason: "the output before the marker is not locked to this wallet's key" }
  }
  // Every deposit and remainder is at least VAULT_DEPOSIT_MIN; smaller is a copy or dust.
  if (vault.satoshis === undefined || vault.satoshis < VAULT_SCAN_MIN_SATS) return { kind: 'skip' }
  // Asked for an unconfirmed row too: the production lookup also answers
  // `confirmed: false` when its confirmations request fails, so the spent
  // real output can arrive here looking unconfirmed, and it must still count
  // as spent. Only this wallet's lock with at least VAULT_SCAN_MIN_SATS gets
  // this far, so a stranger cannot make these requests cheaply.
  const { answer: status } = await askWithRetry<'unspent' | 'spent' | 'unknown'>(
    retry,
    () => lookup.outputStatus({ txid, vout }),
    answer => answer !== 'unknown',
    'unknown'
  )
  if (status === 'spent') return { kind: 'spent' }
  // Unknown before unconfirmed: `confirmed: false` can mean unreadable, so an
  // unconfirmed row whose status cannot be read may be the spent real output
  // and the index must not take a confirmed copy. Accepted residual: an
  // unconfirmed copy with an unreadable status blocks its index until it reads.
  if (status === 'unknown') {
    return { kind: 'problem', reason: 'could not confirm the vault output is unspent', uncertain: true }
  }
  if (!entry.confirmed) return { kind: 'problem', reason: 'pending confirmation', pending: true }
  return {
    kind: 'ready',
    beef: entry.beef,
    output: {
      txid,
      vout,
      satoshis: vault.satoshis,
      index,
      verified: false,
      lockingScriptHex: vault.lockingScript.toHex()
    }
  }
}

async function knownBasketOutpoints(
  w: VaultPqcDepositWallet,
  admin: string,
  token: VaultScopeToken
): Promise<Set<string>> {
  const known = new Set<string>()
  await scanVaultOutputPages(
    w,
    admin,
    VAULT_PQC_BASKET,
    'locking scripts',
    rows => {
      for (const row of rows) known.add(row.outpoint.toLowerCase())
    },
    token
  )
  return known
}

/** What the chain shows for one generation, read without a tap and without
 * touching the wallet's basket. */
interface GenerationChainScan {
  /** The outputs to take: unspent, confirmed, one per lock and index. */
  kept: { output: ScannedOutput; beef: number[] }[]
  highestIndex: number
  problems: VaultPqcScanResult['problems']
  uncertainIndices: number[]
  indexReads: VaultPqcIndexRead[]
  /** Indices with an output of this wallet's lock that waits for its confirmation. */
  pendingIndices: number[]
  /** Indices whose marker key or marker history could not be read at all. */
  unreadIndices: number[]
}

/** Scan generation `generation` (1 or above) on chain. Needs only the
 * wallet's public keys; writes nothing. */
async function scanGenerationOnChain(
  w: PqcWallet,
  admin: string,
  lookup: VaultChainLookup,
  chain: AppChain,
  generation: number,
  gap: number,
  token: VaultScopeToken,
  scanRetry?: VaultPqcScanRetry
): Promise<GenerationChainScan> {
  const retry = resolveRetry(scanRetry)
  /** For the other rows of an index that is already uncertain: more attempts
   * cannot clear it, and a flood of rows would multiply the waits. */
  const oneAttempt: ResolvedRetry = { ...retry, attempts: 1 }
  if (!Number.isSafeInteger(gap) || gap < 1) {
    throw new VaultError('template-invalid', 'Vault recovery gap must be a positive integer')
  }
  if (token.chain !== chain) {
    throw new VaultError('scope-changed', 'Wallet or network changed during the vault operation')
  }
  const problems: VaultPqcScanResult['problems'] = []
  const pending = new Set<number>()
  const unread = new Set<number>()

  const ready: { output: ScannedOutput; beef: number[] }[] = []
  /** Indices with a spent output of this wallet's lock. */
  const spentIndices = new Set<number>()
  /** Indices with a marker transaction the lookup could not read or whose
   * spend status it could not give. */
  const uncertain = new Set<number>()
  const indexReads: VaultPqcIndexRead[] = []
  let highestIndex = -1
  let consecutiveMisses = 0
  let consecutiveProblems = 0
  let i = 0
  const tooManyProblems = (): VaultError =>
    new VaultError(
      'chain-scan-failed',
      `Post-quantum Vault recovery scan could not complete: ${consecutiveProblems} consecutive lookup failures, most recently at index ${i}`
    )
  while (consecutiveMisses < gap) {
    let markerScriptHex: string
    try {
      markerScriptHex = await deriveVaultPqcMarkerScript(w, admin, chain, generation, i)
    } catch {
      // Not evidence of an unused index: never a miss, and the index counts as used.
      problems.push({ index: i, reason: 'could not derive the marker key for this index' })
      unread.add(i)
      highestIndex = i
      if (++consecutiveProblems >= VAULT_PQC_RECOVERY_MAX_CONSECUTIVE_PROBLEMS) throw tooManyProblems()
      i++
      continue
    }
    let history: MarkerHistory
    try {
      history = await lookupMarker(lookup, markerScriptHex)
    } catch {
      history = { status: 'unknown', reason: 'request-failed', txids: [] }
    }
    vaultPqcStore.assertScope(token)
    if (history.status === 'none') {
      consecutiveProblems = 0
      consecutiveMisses++
      i++
      continue
    }
    // History, or an unclear answer: the index may be used, so it is never
    // handed out again.
    highestIndex = i
    const rows = [...new Set(history.txids.map(t => t.toLowerCase()))]
    if (history.status === 'unknown') {
      problems.push({ index: i, reason: `lookup incomplete: ${history.reason}` })
      unread.add(i)
      if (rows.length === 0) {
        if (++consecutiveProblems >= VAULT_PQC_RECOVERY_MAX_CONSECUTIVE_PROBLEMS) throw tooManyProblems()
        i++
        continue
      }
    }
    consecutiveProblems = 0
    consecutiveMisses = 0
    let spentHere = false
    const ecdsaHashHex = Utils.toHex(
      Hash.hash160(Utils.toArray(await deriveEcdsaPublicKey(w, admin, generation, i), 'hex') as number[])
    )
    vaultPqcStore.assertScope(token)
    let unreadable = 0
    for (const txid of rows) {
      const candidate = await inspectCandidate(
        lookup,
        txid,
        markerScriptHex,
        i,
        ecdsaHashHex,
        unreadable > 0 ? oneAttempt : retry
      )
      vaultPqcStore.assertScope(token)
      if (candidate.kind === 'problem') {
        problems.push({ index: i, reason: candidate.reason })
        if (candidate.uncertain) {
          uncertain.add(i)
          unreadable++
        }
        if (candidate.pending) pending.add(i)
      } else if (candidate.kind === 'spent') spentHere = true
      else if (candidate.kind === 'ready') {
        const outpoint = `${candidate.output.txid}.${candidate.output.vout}`
        if (!ready.some(r => `${r.output.txid}.${r.output.vout}` === outpoint)) ready.push(candidate)
      }
    }
    if (spentHere) spentIndices.add(i)
    if (rows.length > 0) indexReads.push({ index: i, rows: rows.length, unreadable })
    i++
  }
  // A spent index is settled: no later scan can change it.
  for (const index of spentIndices) uncertain.delete(index)

  // One output per index: two spends of one index would need two WOTS+
  // signatures of one one-time key, and anyone can pay a copy of a published
  // lock and marker.
  // - An index whose lock was already spent keeps nothing: its key has signed.
  // - An uncertain index keeps nothing: the transaction the lookup could not
  //   read may be that spent output.
  // - Of outputs with the same lock, the largest is kept.
  // - Outputs of one index with different locks are all kept for the verify
  //   tap, which rebuilds the one real lock and relinquishes the others. (The
  //   largest alone could be a stranger's copy with a wrong WOTS+ half that
  //   hides the real output.)
  const kept: { output: ScannedOutput; beef: number[] }[] = []
  const notTaken = (r: { output: ScannedOutput }, why: string) =>
    problems.push({ index: r.output.index, reason: `${r.output.txid}.${r.output.vout} is not taken: ${why}` })
  const byIndex = new Map<number, { output: ScannedOutput; beef: number[] }[]>()
  for (const r of ready) byIndex.set(r.output.index, [...(byIndex.get(r.output.index) ?? []), r])
  for (const [index, rs] of byIndex) {
    if (spentIndices.has(index)) {
      for (const r of rs) notTaken(r, 'an output of this index was already spent')
      continue
    }
    if (uncertain.has(index)) {
      for (const r of rs) notTaken(r, 'the lookup could not show that this index was never spent; scan again')
      continue
    }
    const byLock = new Map<string, { output: ScannedOutput; beef: number[] }>()
    for (const r of rs) {
      const best = byLock.get(r.output.lockingScriptHex)
      if (!best || r.output.satoshis > best.output.satoshis) byLock.set(r.output.lockingScriptHex, r)
    }
    for (const r of rs) {
      if (byLock.get(r.output.lockingScriptHex) !== r) notTaken(r, 'a larger copy of its lock is kept')
    }
    kept.push(...byLock.values())
  }
  kept.sort((a, b) => a.output.index - b.output.index)
  const sorted = (indices: Set<number>): number[] => [...indices].sort((a, b) => a - b)
  return {
    kept,
    highestIndex,
    problems,
    uncertainIndices: sorted(uncertain),
    indexReads,
    pendingIndices: sorted(pending),
    unreadIndices: sorted(unread)
  }
}

/**
 * What a new setup would put at risk in generation `generation`: the chain's
 * unspent outputs of this wallet's locks there (`outputs`, `satoshis`) and the
 * indices that are not settled (`unclear`): a marker or transaction the lookup
 * could not read, a spend status it could not give, or an output that waits
 * for its confirmation. No tap: the WOTS+ half is not checked, so a copy
 * someone paid to this wallet's lock counts too. An output locked to another
 * key (anyone can pay a marker address) is not counted. Throws
 * `chain-scan-failed` on a persistent run of lookup failures.
 */
export async function vaultPqcGenerationFunds(
  w: PqcWallet,
  admin: string,
  lookup: VaultChainLookup,
  chain: AppChain,
  generation: number,
  token: VaultScopeToken,
  scanRetry?: VaultPqcScanRetry
): Promise<{ outputs: number; satoshis: number; unclear: number }> {
  const scan = await scanGenerationOnChain(
    w,
    admin,
    lookup,
    chain,
    generation,
    VAULT_PQC_RECOVERY_GAP,
    token,
    scanRetry
  )
  return {
    outputs: scan.kept.length,
    satoshis: scan.kept.reduce((sum, r) => sum + r.output.satoshis, 0),
    unclear: new Set([...scan.uncertainIndices, ...scan.pendingIndices, ...scan.unreadIndices]).size
  }
}

/**
 * Before the first deposit of a Vault: the generation it has to move to, or
 * null when it can stay where it is. Setup does not read the chain for keys
 * with an empty OTP slot 2, so the generation it chose can be one that an
 * earlier Vault of this wallet used. Two Vaults in one generation share their
 * marker and ECDSA keys, and a later recovery then leaves out new money at an
 * index the earlier Vault spent.
 *
 * Only a Vault that never used an index is asked about: index 0 is the first
 * one taken, so a pool that still has it means that nothing was locked. For
 * any other Vault this returns null without a lookup, because its own markers
 * are on chain and its generation must never change.
 *
 * Throws `pqc-funds-at-risk` when the earlier Vault may still hold money: a
 * recovery scans the highest generation only, so a deposit above it would hide
 * that money. Throws `lookup-unknown` when the chain gives no clear answer.
 */
export async function vaultPqcGenerationToMoveTo(
  w: PqcWallet,
  admin: string,
  meta: VaultPqcMeta,
  token: VaultScopeToken
): Promise<number | null> {
  if (!meta.pool.some(p => p.index === 0)) return null
  const lookup = getVaultChainLookup(token.chain)
  const highest = await findHighestGeneration(w, admin, lookup, token.chain)
  vaultPqcStore.assertScope(token)
  if (highest < meta.generation) return null
  const funds = await vaultPqcGenerationFunds(w, admin, lookup, token.chain, highest, token)
  vaultPqcStore.assertScope(token)
  if (funds.outputs > 0 || funds.unclear > 0) {
    throw new VaultError(
      'pqc-funds-at-risk',
      'An earlier Post-quantum Vault of this wallet may still hold funds; recover it before a deposit to a new one',
      undefined,
      { generation: highest, ...funds }
    )
  }
  return highest + 1
}

async function scanCore(
  w: VaultPqcDepositWallet,
  admin: string,
  lookup: VaultChainLookup,
  chain: AppChain,
  gap: number,
  token: VaultScopeToken,
  scanRetry?: VaultPqcScanRetry
): Promise<{ result: VaultPqcScanResult; scanned: ScannedOutput[] }> {
  if (!Number.isSafeInteger(gap) || gap < 1) {
    throw new VaultError('template-invalid', 'Vault recovery gap must be a positive integer')
  }
  if (token.chain !== chain) {
    throw new VaultError('scope-changed', 'Wallet or network changed during the vault operation')
  }
  const generation = await findHighestGeneration(w, admin, lookup, chain)
  vaultPqcStore.assertScope(token)
  if (generation === 0) {
    return {
      result: { generation, outputs: [], highestIndex: -1, problems: [], uncertainIndices: [], indexReads: [] },
      scanned: []
    }
  }
  const { kept, highestIndex, problems, uncertainIndices, indexReads } = await scanGenerationOnChain(
    w,
    admin,
    lookup,
    chain,
    generation,
    gap,
    token,
    scanRetry
  )

  // Merge by outpoint: what the basket already holds is reported, never re-added.
  const known = await knownBasketOutpoints(w, admin, token)
  const scanned: ScannedOutput[] = []
  for (const { output, beef } of kept) {
    const outpoint = `${output.txid}.${output.vout}`
    if (!known.has(outpoint)) {
      vaultPqcStore.assertScope(token)
      try {
        await w.internalizeAction(
          {
            tx: beef,
            outputs: [
              {
                outputIndex: output.vout,
                protocol: 'basket insertion',
                insertionRemittance: {
                  basket: VAULT_PQC_BASKET,
                  // No block time from the lookup: createdAt is 0 for recovered outputs.
                  customInstructions: JSON.stringify({
                    v: 1,
                    type: 'PQC',
                    generation,
                    index: output.index,
                    createdAt: 0
                  }),
                  tags: ['vault']
                }
              }
            ],
            labels: ['vault', VAULT_PQC_ACTION_LABEL],
            description: 'Recovered Post-quantum Vault deposit',
            seekPermission: false
          },
          admin
        )
      } catch (e) {
        problems.push({
          index: output.index,
          reason: `could not internalize the recovered output: ${(e as Error)?.message ?? 'unknown error'}`
        })
        continue
      }
      vaultPqcStore.assertScope(token)
      known.add(outpoint)
    }
    scanned.push(output)
  }
  return {
    result: {
      generation,
      outputs: scanned.map(({ lockingScriptHex: _lock, ...o }) => o),
      highestIndex,
      problems,
      uncertainIndices,
      indexReads
    },
    scanned
  }
}

/**
 * Find the Post-quantum Vault on chain without a tap and put its unspent,
 * confirmed outputs into `admin vault pqc` (unverified). Writes no meta.
 * Throws `lookup-unknown` when the generation cannot be read, and
 * `chain-scan-failed` on a persistent run of lookup failures.
 */
export async function scanVaultPqc(
  w: VaultPqcDepositWallet,
  admin: string,
  lookup: VaultChainLookup,
  chain: AppChain,
  gap: number = VAULT_PQC_RECOVERY_GAP,
  retry?: VaultPqcScanRetry
): Promise<VaultPqcScanResult> {
  const token = vaultPqcStore.captureScopeToken()
  // In the Post-quantum queue: a scan internalizes outputs, and must not
  // change the basket under a running withdrawal, deposit or resolver.
  return await withVaultMutation(async () => {
    vaultPqcStore.assertScope(token)
    await requirePqcReleasedOrEnrolled(token, 'Scanning for a Post-quantum Vault')
    return (await scanCore(w, admin, lookup, chain, gap, token, retry)).result
  })
}

/**
 * Rebuild the Post-quantum Vault meta after a recovery scan, with one tap of
 * any key. Refuses before the tap when a meta exists (`pqc-exists`) or the
 * chain holds no unspent output to check the key against (`vault-empty`).
 * In the tap: the check value, then every found lock recomputed from the
 * key's answers. When no lock matches, the key is not this Vault's: refused
 * (`pqc-check-mismatch`), nothing written. When at least one matches, the
 * key is proven; an output whose lock differs (anyone can pay a copy of a
 * marker) is excluded: reported, relinquished from `admin vault pqc` so no
 * withdrawal selects it, and used for nothing but the conservative
 * nextIndex. Then the pool is filled to 20 from nextIndex in the same tap and
 * the meta is written create-only, with the tapped key alone ("Recovered
 * key"). An uncertain index gives no output to check; it is reported and stays
 * below nextIndex (highestIndex counts it).
 */
export async function verifyRecoveredVaultPqc(
  w: VaultPqcDepositWallet,
  admin: string,
  reason: string,
  opts?: Omit<PqcTapOptions, 'anyKey'> & { gap?: number; scanRetry?: VaultPqcScanRetry }
): Promise<{
  meta: VaultPqcMeta
  outputs: (VaultPqcRecoveredOutput & { verified: true })[]
  /** Found outputs whose lock this key does not rebuild: not this Vault's. */
  excluded: (VaultPqcRecoveredOutput & { verified: false })[]
  /** Indices the scan could not read: nothing taken there, counted as used
   * in nextIndex. A later scanVaultPqc can find their outputs. */
  uncertainIndices: number[]
  /** As VaultPqcScanResult.indexReads. */
  indexReads: VaultPqcIndexRead[]
}> {
  const { gap = VAULT_PQC_RECOVERY_GAP, scanRetry, ...tapOpts } = opts ?? {}
  const token = vaultPqcStore.captureScopeToken()
  // In the Post-quantum queue, as scanVaultPqc: it internalizes and
  // relinquishes basket outputs and writes the meta.
  return await withVaultMutation(async () => {
    vaultPqcStore.assertScope(token)
    requirePqcReleased(token, 'Recovering a Post-quantum Vault')
    if ((await vaultPqcStore.getMeta(token)) !== null) {
      throw new VaultError('pqc-exists', 'This wallet already has a Post-quantum Vault')
    }
    const tagger = vaultPqcMetaTagger(w, admin)
    const lookup = getVaultChainLookup(token.chain)
    const { result, scanned } = await scanCore(w, admin, lookup, token.chain, gap, token, scanRetry)
    if (result.generation === 0 || scanned.length === 0) {
      throw new VaultError('vault-empty', 'No Post-quantum Vault output on chain to check a key against')
    }
    const { generation, highestIndex } = result

    // Everything the tap does not need is derived before it.
    const vaultId = await deriveVaultId(w, admin, generation)
    const checks: { output: ScannedOutput; salt: string; ecdsaPublicKey: string }[] = []
    for (const output of scanned) {
      checks.push({
        output,
        salt: Utils.toHex(await deriveSalt(w, admin, vaultId, output.index)),
        ecdsaPublicKey: await deriveEcdsaPublicKey(w, admin, generation, output.index)
      })
    }
    // An unpaid payment request keeps its index: a payer may hold it. This phone
    // knows its own; those of a lost phone are the next VAULT_REQUEST_LIMIT at most.
    const nextIndex =
      Math.max(highestIndex + VAULT_REQUEST_LIMIT.pqc, await issuedPqcFloor(token.storageKey, generation)) + 1
    const draft = { vaultId, nextIndex, pool: [] } as unknown as VaultPqcMeta
    const refillSalts = await vaultPqcRefillSaltsFor(w, admin, draft)
    vaultPqcStore.assertScope(token)

    const tapped = await withPqcTap(
      reason,
      [],
      null,
      vaultId,
      async tap => {
        const check = await tap.challenge(checkChallenge(vaultId))
        const matched: ScannedOutput[] = []
        const mismatched: ScannedOutput[] = []
        for (const { output, salt, ecdsaPublicKey } of checks) {
          const keys = wotsKeysFromM(await tap.challenge(salt))
          keys.seed.fill(0)
          keys.pubSeed.fill(0)
          const same = buildVaultPqcLock(ecdsaPublicKey, keys.publicKey).toHex() === output.lockingScriptHex
          ;(same ? matched : mismatched).push(output)
        }
        if (matched.length === 0) {
          throw new VaultError('pqc-check-mismatch', 'This key does not match the Post-quantum Vault on chain')
        }
        const pool = await vaultPqcAnswerRefill(tap, refillSalts)
        return { serial: tap.serial, check, pool, matched, mismatched }
      },
      { ...tapOpts, anyKey: true }
    )
    vaultPqcStore.assertScope(token)

    // Before the meta: an excluded output left in the basket would make every
    // withdrawal that selects it refuse at its lock check. A failure here writes
    // nothing; a new verify scans again (known outputs are not re-added) and
    // retries.
    for (const output of tapped.mismatched) {
      await w.relinquishOutput({ basket: VAULT_PQC_BASKET, output: `${output.txid}.${output.vout}` }, admin)
      vaultPqcStore.assertScope(token)
    }

    const now = Date.now()
    const meta: VaultPqcMeta = {
      v: 1,
      vaultId,
      generation,
      createdAt: now,
      keys: [{ serial: tapped.serial, nickname: 'Recovered key', enrolledAt: now }],
      check: tapped.check,
      nextIndex: nextIndex + tapped.pool.length,
      pool: tapped.pool
    }
    await noteRestored(token.storageKey, vaultPqcMark(meta), nextIndex)
    vaultPqcStore.assertScope(token)
    await vaultPqcStore.createMeta(token, meta, tagger)
    const publicOf = ({ lockingScriptHex: _lock, ...o }: ScannedOutput) => o
    return {
      meta,
      outputs: tapped.matched.map(o => ({ ...publicOf(o), verified: true as const })),
      excluded: tapped.mismatched.map(publicOf),
      uncertainIndices: result.uncertainIndices,
      indexReads: result.indexReads
    }
  })
}
