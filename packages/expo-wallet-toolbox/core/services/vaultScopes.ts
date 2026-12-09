/**
 * The wallet's scope for both Vaults. The R1Comb store and the Post-quantum
 * store are scoped to the same identity, chain and profile, and every site
 * that configures or clears one must do the same to the other, so a wallet
 * switch, logout or forget never leaves a stale scope behind.
 */
import { vaultStore, type VaultStoreScope } from './vault/vaultStore'
import { vaultPqcStore } from './vaultPqc/store'

// try/finally: a store notifies its scope listeners inside configure/clear,
// and a listener that throws must not leave the other store on the old scope.
export function configureVaultScopes(scope: VaultStoreScope): void {
  try {
    vaultStore.configureScope(scope)
  } finally {
    vaultPqcStore.configureScope(scope)
  }
}

export function clearVaultScopes(): void {
  try {
    vaultStore.clearScope()
  } finally {
    vaultPqcStore.clearScope()
  }
}
