/**
 * Label on every Post-quantum Vault action. A leaf module (no imports) so both
 * R1Comb's transfers.ts, which skips such actions, and vaultPqc/deposit.ts can
 * share one definition without an import cycle.
 */
export const VAULT_PQC_ACTION_LABEL = 'vault-pqc'
