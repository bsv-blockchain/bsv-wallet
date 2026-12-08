/**
 * Post-quantum Vault recovery from chain. Markers are 1-sat P2PKH outputs to a
 * wallet key per (chain, generation, index), so the wallet root and a chain
 * lookup are enough to find which generations were used.
 */
import { P2PKH, PublicKey } from '@bsv/sdk'
import type { AppChain } from '../../config'
import { lookupMarker, type VaultChainLookup } from '../vault/markerLookup'
import { VaultError } from '../vault/types'
import { markerKeyId, VAULT_PQC_MARKER_PROTOCOL, type PqcWallet } from './derive'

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
