export const CANARY_UI = 'ui'

// Shared UI primitives (components/ui)
export type { DismissTarget } from './dismissTarget'
export { showAlert, AlertHost } from './components/ui/AlertCard'
export type { AlertButton, AlertOptions } from './components/ui/AlertCard'
export { restorePrompts } from './recoveryPrompts'
export { showChoiceSheet, choiceSheetOrder } from './components/ui/ChoiceSheet'
export { default as AppLogo } from './components/ui/AppLogo'
export { BlurChrome } from './components/ui/BlurChrome'
export { default as Celebration } from './components/ui/Celebration'
export { default as CustomSafeArea } from './components/ui/CustomSafeArea'
export { ErrorBoundary } from './components/ui/ErrorBoundary'
export { GroupedList, GroupedSection } from './components/ui/GroupedList'
export { IconButton } from './components/ui/IconButton'
export { ListRow } from './components/ui/ListRow'
export { default as PermissionSheet } from './components/ui/PermissionSheet'
export { default as PressableScale } from './components/ui/PressableScale'
export { default as PresenceRow } from './components/ui/PresenceRow'
export type { PresenceState } from './components/ui/PresenceRow'
export { default as ScreenGradient } from './components/ui/ScreenGradient'
export { default as Sheet } from './components/ui/Sheet'
export { showToast, ToastHost } from './components/ui/Toast'
export type { ToastType } from './components/ui/Toast'

// Security UI (components/security)
export { default as WalletLockNotice } from './components/security/WalletLockNotice'

// Wallet UI (components/wallet) — AmountDisplay pre-moved here (Task 19) as a
// hard dependency of PermissionSheet; the rest moved in Task 20.
export { default as AmountDisplay } from './components/wallet/AmountDisplay'
export { default as ActivityRow, formatRowTime, type ActivityAction } from './components/wallet/ActivityRow'
export { AmountInput, SatsAmountInput, SEND_MAX_VALUE } from './components/wallet/AmountInput'
export { default as Balance } from './components/wallet/Balance'

// Wallet home screen (Task 20 — extracted from app/index.tsx)
export { WalletHomeScreen } from './screens/WalletHomeScreen'
export type { WalletHomeScreenProps } from './screens/WalletHomeScreen'

// Wallet-screen support utilities, moved alongside the screen (Task 20)
export * from './txStatus'
export { exportTransactionsAsCsv, listAllActions } from './exportTransactions'

// Identity resolution and spendable-balance helpers, promoted here (Task 21)
// as hard dependencies of the pay UI below — same flat-at-root treatment as
// txStatus.ts/exportTransactions.ts (Task 20).
export * from './resolveIdentity'
export { useSpendableBalance } from './hooks/useSpendableBalance'

// QR scanner (components/QRScanner) — pulled forward from its originally
// planned Task 24 move because UniversalSend/NearbyFlow below
// depend on it directly; see Task 21 report for the full rationale.
export { default as QRScanner } from './components/QRScanner'

// Pay + local-payment UI (components/pay), the P2P payment surfaces (Task 21)
export { default as AddressReceive } from './components/pay/AddressReceive'
export { default as AvailableBalance } from './components/pay/AvailableBalance'
export { default as HandleReceive } from './components/pay/HandleReceive'
export { useMessageBoxConfig, ConfigPanel } from './components/pay/MessageBoxConfig'
export {
  default as NearbyFlow,
  type NearbyConfirm,
  type NearbyDone,
  type NearbyFailed,
  type NearbyFailureCause,
  type NearbyFlowProps,
  type NearbyReceived,
  type NearbySending,
  type NearbyShowCode
} from './components/pay/NearbyFlow'
export { NearbyAdvisoryModal } from './components/pay/NearbyAdvisoryModal'
export { NotificationAdvisoryModal } from './components/pay/NotificationAdvisoryModal'
export { default as OfflineNotice, offlineActionDetails, type OfflineNoticeProps } from './components/pay/OfflineNotice'
export { default as PayCellRow, type PayCellRowProps } from './components/pay/PayCellRow'
export {
  default as RequestHub,
  requestSatsFrom,
  type RequestHubProps,
  type RequestMethod
} from './components/pay/RequestHub'
export { PayField, PayAmountField, ConsequenceNote, PayCta, RecipientSummary } from './components/pay/PayForm'
export { default as PaymentQrDisplay } from './components/pay/PaymentQrDisplay'
export { default as PaymentSuccessOverlay, type ReceivedOverlayProps } from './components/pay/PaymentSuccessOverlay'
export { default as RecipientField } from './components/pay/RecipientField'
export { default as ResultBanner } from './components/pay/ResultBanner'
export { default as UniversalSend, type UniversalSendProps } from './components/pay/UniversalSend'
export {
  peerPayValidationMessage,
  classifyIdentitySearchError,
  useRecipientInput,
  type RecipientTarget,
  type RecipientInlineError,
  type PeerPayRequest,
  type UseRecipientInputOptions
} from './components/pay/useRecipientInput'
export {
  usePaymailCheck,
  usePaymailTools,
  PAYMAIL_CHECK_DEBOUNCE_MS,
  type PaymailTools
} from './components/pay/usePaymailCheck'

// Pay screen (Task 21 — extracted from app/pay.tsx) and the online-status hook
// it, and several pay cells above, depend on.
export { PayScreen } from './screens/PayScreen'
export type { PayScreenProps } from './screens/PayScreen'
export { useOnline } from './hooks/useOnline'

// Settings + wallet-config screens (Task 22 — extracted from app/settings.tsx
// and app/wallet-config.tsx), plus the recovery/backup utilities they, the
// share-scanning route (app/auth/scan-shares.tsx) and scripts/generate-pdf.ts
// depend on. backupShares.ts moved in alongside printRecoveryShares.ts
// (rather than staying a `@/utils` import reaching outside the package) so
// printRecoveryShares.ts never imports across the package boundary.
export { SettingsScreen } from './screens/SettingsScreen'
export { WalletConfigScreen } from './screens/WalletConfigScreen'
export { WalletCheckScreen, isReviewActionsError, promptCheckWallet } from './screens/WalletCheckScreen'
export { exportAllWalletDatabases } from './exportDatabases'
export { importWalletDatabase, type ImportResult } from './importDatabases'
export { printRecoveryShares, type PrintSharesSources, type PrintSharesResult } from './printRecoveryShares'
export {
  parseShare,
  validateShareCompatibility,
  recoverSecretFromShares,
  generatePrintHTML,
  type ParsedShare,
  type RecoveredSecret
} from './backupShares'

// Vault UI (components/vault) + vault screens (app/vault.tsx,
// app/vault-transfer.tsx). Also home to VaultCeremonySheet, mounted at the
// app-shell level (app/_layout.tsx) alongside PermissionSheet/ToastHost above.
// The 1-of-N YubiKey vault has no phrase path: PassphraseField,
// PhraseBackupSheet and VaultRecoverScreen are gone (spec §3.5).
export { EnrollWizard, type HardwareKeyArtComponent } from './components/vault/EnrollWizard'
export { KeyChooser, vaultKeyLabel } from './components/vault/KeyChooser'
export { vaultErrorCopy, RETRYABLE_VAULT_ERRORS, type VaultErrorParams } from './components/vault/vaultErrorCopy'
export { BackupReminderSheet } from './components/wallet/BackupReminderSheet'
export { BiometricAdvisoryModal } from './components/wallet/BiometricAdvisoryModal'
export { ImportFromBackupPrompt } from './components/wallet/ImportFromBackupPrompt'
export { VaultCeremonySheet } from './components/vault/VaultCeremonySheet'
export { useVaultBalance } from './hooks/useVaultBalance'
export { useVaultCoverage } from './hooks/useVaultCoverage'
export { useExportWalletData } from './hooks/useExportWalletData'
export { VaultScreen } from './screens/VaultScreen'
export { VaultTransferScreen } from './screens/VaultTransferScreen'

// Connections, pair, trust, and logs screens (Task 24 — extracted from
// app/connections.tsx, app/pair.tsx, app/trust.tsx, app/logs.tsx).
// validateTrust.ts/isImageUrl.ts moved alongside TrustScreen as its only
// dependency in app-root utils/ (deterministicColor.ts/deterministicImage.ts
// were unused dead code and have since been deleted). QRScanner was
// already pulled forward in Task 21; see the components section above.
export { ConnectionsScreen } from './screens/ConnectionsScreen'
export { PairScreen } from './screens/PairScreen'
export { TrustScreen } from './screens/TrustScreen'
export { LogsScreen } from './screens/LogsScreen'
export { default as validateTrust } from './validateTrust'
export { default as isImageUrl } from './isImageUrl'

// ── Stablecoins ──────────────────────────────────────────────────────
//
// Every token surface in this package, and the one hook they all read from.
// `useMandala()` resolves the runtime from `useWallet().mandala`; a host that
// builds its own runtime (or a test) can wrap in `MandalaProvider` instead.
// Nothing here imports `@bsv/mandala`: the runtime is the only door.
export {
  MandalaProvider,
  useMandala,
  useMandalaRuntime,
  useTokenActivity,
  tokenActivityByTxid,
  type MandalaState,
  type MandalaActivityState
} from './hooks/useMandala'
export {
  formatTokenAmount,
  formatTokenAmountWithUnit,
  parseTokenAmount,
  tokenAmountInputText,
  tokenAmountMask,
  tokenAmountParts
} from './tokenFormat'
export {
  tokenStatusKey,
  tokenRowStatusView,
  tokenStatusTone,
  tokenStatusDetailKey,
  type TokenStatusTone
} from './tokenStatus'
export { SEEN_ASSETS_KEY, SEEN_EVICTIONS_KEY, markSeen, readSeen, useSeenSet, type SeenSet } from './tokenSeen'
export { default as AssetAmount, type AssetAmountProps } from './components/wallet/AssetAmount'
export { announceEviction, evictionsFrom, type EvictionNotice } from './components/wallet/tokenEviction'
export { default as AssetPicker, type AssetPickerProps } from './components/pay/AssetPicker'
export { default as AdmissionNotice, type AdmissionNoticeProps } from './components/pay/AdmissionNotice'
export {
  tokenSendCopy,
  tokenRefusalCopy,
  tokenThrowCopy,
  tokenUnavailableCopy,
  type TokenSendCopy,
  type TokenSendContext
} from './components/pay/tokenSendCopy'
export type { HandleReceiveProps } from './components/pay/HandleReceive'
export type { AmountInputAsset } from './components/wallet/AmountInput'

// Contacts, profile, and the pencil-edit affordance they share (2026-09-18)
export { ContactsScreen } from './screens/ContactsScreen'
export { ContactScreen } from './screens/ContactScreen'
export { NewContactScreen } from './screens/NewContactScreen'
export { ProfileScreen } from './screens/ProfileScreen'
export { IdentifierScreen } from './screens/IdentifierScreen'
export { default as ProfileButton } from './components/wallet/ProfileButton'
export { default as ContactSigil } from './components/wallet/ContactSigil'
export { PencilEditField, type PencilEditFieldProps } from './components/ui/PencilEditField'

export {
  default as TransactionDetailScreen,
  type TransactionDetailParams,
  type TransactionAction
} from './screens/TransactionDetailScreen'

export { default as SlideOverFromRight } from './components/ui/SlideOverFromRight'

export { default as UserAvatar, AvatarGlyph } from './components/wallet/UserAvatar'
export { AVATAR_ICON_GROUPS, type AvatarIconOption, type AvatarIconGroup } from './components/wallet/avatarIcons'

export { default as IconPickerSheet } from './components/wallet/IconPickerSheet'
export { default as EditPictureSheet, type EditPictureOption } from './components/wallet/EditPictureSheet'

// Android bridge sheet: relays the first React root's contexts to the sheet's second root.
export { ContextRelayPublisher, ContextRelaySubscriber, resetContextRelay } from './bridgeSheet/ContextRelay'
export { RELAYED_CONTEXTS } from './bridgeSheet/relayedContexts'
