/**
 * Wallet-root-authenticated integrity tag for the Post-quantum Vault meta.
 * Mirrors vault/metaAuthority.ts: an HMAC over a canonical encoding of the
 * fields that confer authority (vault id, generation, key serials, check
 * value, pool), under the admin-reserved `vault pqc meta` protocol. A party
 * that can only write SecureStore cannot forge it. Cosmetic fields (key
 * nicknames, enrolledAt) are excluded so renames need no re-tag.
 */
import type { WalletInterface } from '@bsv/sdk'
import type { VaultPqcMeta } from './store'
import type { VaultStoreScope } from '../vault/vaultStore'

export const VAULT_PQC_META_PROTOCOL_ID = [2, 'vault pqc meta'] as const

export type VaultPqcHmacWallet = Pick<WalletInterface, 'createHmac' | 'verifyHmac'>

type TaggedFields = Pick<VaultPqcMeta, 'vaultId' | 'generation' | 'createdAt' | 'keys' | 'check' | 'nextIndex' | 'pool'>

function message(meta: TaggedFields, scope: Pick<VaultStoreScope, 'identityKey' | 'chain'>): number[] {
  return Array.from(
    new TextEncoder().encode(
      JSON.stringify({
        v: 1,
        kind: 'vault-pqc-meta',
        identityKey: scope.identityKey,
        chain: scope.chain,
        vaultId: meta.vaultId,
        generation: meta.generation,
        createdAt: meta.createdAt,
        keys: meta.keys.map(k => k.serial),
        check: meta.check,
        nextIndex: meta.nextIndex,
        pool: meta.pool.map(p => ({ index: p.index, wotsPublicKeyHash: p.wotsPublicKeyHash }))
      })
    )
  )
}

function keyId(scope: Pick<VaultStoreScope, 'chain'>): string {
  return `${scope.chain}:meta`
}

export async function computeVaultPqcMetaTag(
  wallet: VaultPqcHmacWallet,
  adminOriginator: string,
  meta: TaggedFields,
  scope: Pick<VaultStoreScope, 'identityKey' | 'chain'>
): Promise<string> {
  const { hmac } = await wallet.createHmac(
    {
      protocolID: [...VAULT_PQC_META_PROTOCOL_ID],
      keyID: keyId(scope),
      counterparty: 'self',
      data: message(meta, scope)
    },
    adminOriginator
  )
  return Buffer.from(hmac).toString('base64url')
}

/** Never throws: any failure is "not authentic". */
export async function verifyVaultPqcMetaTag(
  wallet: VaultPqcHmacWallet,
  adminOriginator: string,
  meta: TaggedFields,
  scope: Pick<VaultStoreScope, 'identityKey' | 'chain'>,
  tag: string | null | undefined
): Promise<boolean> {
  if (!tag) return false
  try {
    const hmac = Array.from(Buffer.from(tag, 'base64url'))
    if (hmac.length === 0) return false
    const { valid } = await wallet.verifyHmac(
      {
        protocolID: [...VAULT_PQC_META_PROTOCOL_ID],
        keyID: keyId(scope),
        counterparty: 'self',
        data: message(meta, scope),
        hmac
      },
      adminOriginator
    )
    return valid === true
  } catch {
    return false
  }
}
