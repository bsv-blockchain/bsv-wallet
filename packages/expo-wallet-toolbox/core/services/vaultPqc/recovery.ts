/**
 * Post-quantum Vault recovery from chain. Markers are 1-sat P2PKH outputs to a
 * wallet key per (chain, generation, index), so the wallet root and a chain
 * lookup are enough to find which generations and indices were used.
 *
 * Mirrors R1Comb's chainRecovery.ts (scanVaultChain, recoverOneCandidate):
 * - scanVaultPqc needs no tap. For the highest generation with markers it
 *   scans i = 0, 1, … until `gap` consecutive indices have no marker history.
 *   At each marker it takes the output right before the marker (deposits and
 *   remainder re-locks are [vault, marker]), requires a PostQuantumWallet lock
 *   whose ECDSA half is the wallet's key for (g, i), and internalizes it into
 *   `admin vault pqc` when it is unspent, confirmed and at least
 *   VAULT_SCAN_MIN_SATS. The WOTS+ half cannot be checked without the key, so
 *   every output is reported `verified: false`.
 * - verifyRecoveredVaultPqc runs the scan again, then one tap of any key:
 *   it recomputes every found lock from the key's answers, and only when all
 *   of them match writes the meta (create-only) with the tapped key, the check
 *   value and a pool refilled above the highest used index.
 *
 * highestIndex counts every index whose marker has history or an unclear
 * answer, whatever its output turned out to be (spent, unconfirmed, foreign):
 * a spent index already has a WOTS+ signature out and is never handed out
 * again.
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
import { VAULT_PQC_BASKET, vaultPqcMetaTagger, type VaultPqcDepositWallet } from './deposit'
import {
  buildLock,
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
import { PostQuantumWallet, VAULT_PQC_LOCK_LEN } from './template'
import { scanVaultOutputPages } from './transferHelpers'
import { answerRefill, refillSaltsFor } from './withdraw'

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

/**
 * The last generation g = 1, 2, … whose index-0 marker has chain history (0
 * when none). An unclear lookup answer with no rows throws `lookup-unknown`:
 * reading it as "none" could hand a used generation to a new Vault.
 */
export async function findHighestGeneration(
  w: PqcWallet,
  admin: string,
  lookup: VaultChainLookup,
  chain: AppChain
): Promise<number> {
  for (let g = 1; g <= MAX_GENERATIONS; g++) {
    const history = await lookupMarker(lookup, await deriveVaultPqcMarkerScript(w, admin, chain, g, 0))
    if (history.status === 'none') return g - 1
    if (history.status === 'unknown' && history.txids.length === 0) {
      throw new VaultError('lookup-unknown', 'Could not read the Post-quantum Vault markers', undefined, {
        reason: history.reason,
        index: 0
      })
    }
  }
  throw new VaultError('lookup-unknown', 'Too many Post-quantum Vault generations on chain', undefined, {
    reason: 'probe-limit'
  })
}

/** Recovery gap: pool size + 20 consecutive indices without marker history. */
export const VAULT_PQC_RECOVERY_GAP = 40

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
}

interface ScannedOutput extends VaultPqcRecoveredOutput {
  verified: false
  /** The output's real locking script, for the verify tap. */
  lockingScriptHex: string
}

type Candidate =
  | { kind: 'ready'; output: ScannedOutput; beef: number[] }
  | { kind: 'skip' }
  | { kind: 'problem'; reason: string }

/** The vault output before index i's marker in one transaction, checked
 * without a tap. Never throws. */
async function inspectCandidate(
  lookup: VaultChainLookup,
  txid: string,
  markerScriptHex: string,
  index: number,
  ecdsaPublicKeyHashHex: string
): Promise<Candidate> {
  let entry: { beef: number[]; confirmed: boolean } | null
  try {
    entry = await lookup.transactionForTxid(txid)
  } catch {
    return { kind: 'problem', reason: 'chain lookup failed to fetch transaction bytes' }
  }
  if (!entry) return { kind: 'problem', reason: 'no transaction bytes available' }
  let tx: Transaction
  try {
    tx = Transaction.fromAtomicBEEF(entry.beef)
  } catch {
    try {
      tx = Transaction.fromBEEF(entry.beef)
    } catch {
      return { kind: 'problem', reason: 'malformed transaction bytes' }
    }
  }
  if (tx.id('hex') !== txid) return { kind: 'problem', reason: 'transaction bytes do not match their txid' }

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
    if (!PostQuantumWallet.isPostQuantumWallet({ toUint8Array: () => view } as never)) throw new Error('template')
    ecdsaHashHex = Utils.toHex(
      Array.from(PostQuantumWallet.decode({ toUint8Array: () => view } as never).ecdsaPublicKeyHash)
    )
  } catch {
    return { kind: 'skip' }
  }
  if (ecdsaHashHex !== ecdsaPublicKeyHashHex) {
    return { kind: 'problem', reason: "the output before the marker is not locked to this wallet's key" }
  }
  // Every deposit and remainder is at least VAULT_DEPOSIT_MIN; smaller is a copy or dust.
  if (vault.satoshis === undefined || vault.satoshis < VAULT_SCAN_MIN_SATS) return { kind: 'skip' }
  let status: 'unspent' | 'spent' | 'unknown'
  try {
    status = await lookup.outputStatus({ txid, vout })
  } catch {
    status = 'unknown'
  }
  if (status === 'spent') return { kind: 'skip' }
  if (status === 'unknown') return { kind: 'problem', reason: 'could not confirm the vault output is unspent' }
  if (!entry.confirmed) return { kind: 'problem', reason: 'pending confirmation' }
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

async function scanCore(
  w: VaultPqcDepositWallet,
  admin: string,
  lookup: VaultChainLookup,
  chain: AppChain,
  gap: number,
  token: VaultScopeToken
): Promise<{ result: VaultPqcScanResult; scanned: ScannedOutput[] }> {
  if (!Number.isSafeInteger(gap) || gap < 1) {
    throw new VaultError('template-invalid', 'Vault recovery gap must be a positive integer')
  }
  if (token.chain !== chain) {
    throw new VaultError('scope-changed', 'Wallet or network changed during the vault operation')
  }
  const generation = await findHighestGeneration(w, admin, lookup, chain)
  vaultPqcStore.assertScope(token)
  const problems: VaultPqcScanResult['problems'] = []
  if (generation === 0) {
    return { result: { generation, outputs: [], highestIndex: -1, problems }, scanned: [] }
  }

  const ready: { output: ScannedOutput; beef: number[] }[] = []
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
      if (rows.length === 0) {
        if (++consecutiveProblems >= VAULT_PQC_RECOVERY_MAX_CONSECUTIVE_PROBLEMS) throw tooManyProblems()
        i++
        continue
      }
    }
    consecutiveProblems = 0
    consecutiveMisses = 0
    const ecdsaHashHex = Utils.toHex(
      Hash.hash160(Utils.toArray(await deriveEcdsaPublicKey(w, admin, generation, i), 'hex') as number[])
    )
    vaultPqcStore.assertScope(token)
    for (const txid of rows) {
      const candidate = await inspectCandidate(lookup, txid, markerScriptHex, i, ecdsaHashHex)
      vaultPqcStore.assertScope(token)
      if (candidate.kind === 'problem') problems.push({ index: i, reason: candidate.reason })
      else if (candidate.kind === 'ready') {
        const outpoint = `${candidate.output.txid}.${candidate.output.vout}`
        if (!ready.some(r => `${r.output.txid}.${r.output.vout}` === outpoint)) ready.push(candidate)
      }
    }
    i++
  }

  // Merge by outpoint: what the basket already holds is reported, never re-added.
  const known = await knownBasketOutpoints(w, admin, token)
  const scanned: ScannedOutput[] = []
  for (const { output, beef } of ready) {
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
      problems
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
  gap: number = VAULT_PQC_RECOVERY_GAP
): Promise<VaultPqcScanResult> {
  const token = vaultPqcStore.captureScopeToken()
  return (await scanCore(w, admin, lookup, chain, gap, token)).result
}

/**
 * Rebuild the Post-quantum Vault meta after a recovery scan, with one tap of
 * any key. Refuses before the tap when a meta exists (`pqc-exists`) or the
 * chain holds no unspent output to check the key against (`vault-empty`).
 * In the tap: the check value, then every found lock recomputed from the
 * key's answers; any mismatch refuses (`pqc-check-mismatch`) and writes
 * nothing. Then the pool is filled to 20 from highestIndex + 1 in the same
 * tap and the meta is written create-only, with the tapped key alone
 * ("Recovered key").
 */
export async function verifyRecoveredVaultPqc(
  w: VaultPqcDepositWallet,
  admin: string,
  reason: string,
  opts?: Omit<PqcTapOptions, 'anyKey'> & { gap?: number }
): Promise<{ meta: VaultPqcMeta; outputs: (VaultPqcRecoveredOutput & { verified: true })[] }> {
  const { gap = VAULT_PQC_RECOVERY_GAP, ...tapOpts } = opts ?? {}
  const token = vaultPqcStore.captureScopeToken()
  if ((await vaultPqcStore.getMeta(token)) !== null) {
    throw new VaultError('pqc-exists', 'This wallet already has a Post-quantum Vault')
  }
  const tagger = vaultPqcMetaTagger(w, admin)
  const { result, scanned } = await scanCore(w, admin, getVaultChainLookup(token.chain), token.chain, gap, token)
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
  const nextIndex = highestIndex + 1
  const refillSalts = await refillSaltsFor(w, admin, { vaultId, nextIndex, pool: [] } as unknown as VaultPqcMeta)
  vaultPqcStore.assertScope(token)

  const tapped = await withPqcTap(
    reason,
    [],
    null,
    vaultId,
    async tap => {
      const check = await tap.challenge(checkChallenge(vaultId))
      for (const { output, salt, ecdsaPublicKey } of checks) {
        const keys = wotsKeysFromM(await tap.challenge(salt))
        keys.seed.fill(0)
        keys.pubSeed.fill(0)
        if (buildLock(ecdsaPublicKey, keys.publicKey).toHex() !== output.lockingScriptHex) {
          throw new VaultError('pqc-check-mismatch', 'This key does not match the Post-quantum Vault on chain')
        }
      }
      const pool = await answerRefill(tap, refillSalts)
      return { serial: tap.serial, check, pool }
    },
    { ...tapOpts, anyKey: true }
  )
  vaultPqcStore.assertScope(token)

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
  await vaultPqcStore.createMeta(token, meta, tagger)
  return { meta, outputs: result.outputs.map(o => ({ ...o, verified: true as const })) }
}
