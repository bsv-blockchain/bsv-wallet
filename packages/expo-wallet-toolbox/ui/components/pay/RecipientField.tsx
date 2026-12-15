/**
 * The universal recipient field: one input that takes a handle, a public key,
 * an address or a peerpay link, plus the QR button that scans the same set. It
 * shows the search dropdown for free text, a status row for a resolved target
 * or a checksum failure, and collapses to an identity card once a search hit
 * is chosen. What the text MEANS is decided in core/pay/rails and held by
 * useRecipientInput; this file only renders that state.
 */
import React from 'react'
import { ActivityIndicator, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native'
import type { DisplayableIdentity } from '@bsv/sdk'
import Animated, { FadeInDown, useReducedMotion } from 'react-native-reanimated'
import { spacing, typography, radii, springs, paymailCheckCopyKey, type PaymailCheck } from '@bsv/expo-wallet-toolbox'
import ContactSigil from '../wallet/ContactSigil'
import type { RecipientInlineError, RecipientTarget } from './useRecipientInput'

/**
 * @expo/vector-icons' index barrel re-exports every icon set (AntDesign,
 * etc.), one of which reaches expo-font -> expo-asset -- untransformed ESM
 * that Jest cannot parse when eagerly pulled in via the `ui` package barrel.
 * Ionicons is loaded lazily, only when actually rendering, same pattern as
 * this package's other native-module-boundary fixes (expo-router, expo-blur).
 */
type IoniconsComponent = typeof import('@expo/vector-icons').Ionicons
let ioniconsComponent: IoniconsComponent | undefined
function loadIonicons(): IoniconsComponent {
  if (!ioniconsComponent) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ioniconsComponent = require('@expo/vector-icons').Ionicons as IoniconsComponent
  }
  return ioniconsComponent
}

/**
 * A dropdown row. `DisplayableIdentity` is a fixed seven-string SDK interface
 * with nowhere to put a handle, so the one line this list needs that it does
 * not carry is added here — supplied by the caller, because only the caller
 * knows whether a row came from a contact, the registry or the overlay.
 */
export interface RecipientRow extends DisplayableIdentity {
  /** Drawn under the name: a registry row's full `handle@domain`, a contact's
   * `cachedHandle`. Falls back to the abbreviated identity key. */
  readonly secondaryLine?: string
}

interface RecipientFieldProps {
  readonly selectedIdentity: DisplayableIdentity | null
  readonly inputText: string
  readonly target: RecipientTarget | null
  readonly inlineError: RecipientInlineError | null
  readonly isSearching: boolean
  readonly searchResults: RecipientRow[]
  readonly colors: ReturnType<typeof import('@bsv/expo-wallet-toolbox').useTheme>['colors']
  readonly t: ReturnType<typeof import('react-i18next').useTranslation>['t']
  readonly onChangeText: (v: string) => void
  readonly onSelectIdentity: (i: RecipientRow) => void
  readonly onClear: () => void
  readonly onOpenScanner: () => void
  /**
   * Token mode. When an asset is selected, an address is not a recipient this
   * payment can have: the output locks to an ECDH product of the recipient's
   * identity key, so there is nothing an address could be turned into (D4).
   *
   * The refusal is INLINE and NON-DESTRUCTIVE — the typed text stays exactly
   * where it is, in a warning tone with a plain reason, and switching the
   * picker back to BSV makes it valid again with no retyping. Deleting the
   * user's input to enforce a rule they have not been told about yet would be
   * the wallet punishing them for a choice it made.
   */
  readonly assetTicker?: string
  /**
   * A status line the caller owns, for facts this component cannot know —
   * today the recipient's standing with the issuer (blocked, unregistered).
   * Rendered in place of the resolved-target line.
   */
  readonly statusOverride?: { readonly text: string; readonly tone: 'warning' | 'error' }
  /**
   * A heading shown above the dropdown when it is showing local contacts on
   * an empty query rather than overlay search hits (Pay's "Recent" tier,
   * 2026-09 design). The caller merges local contacts into `searchResults`
   * itself — this component only draws the label they ask for.
   */
  readonly recentLabel?: string
  /**
   * The domain check for a typed `name@domain` on another domain
   * (`useRecipientInput().paymailCheck`). The field says it is checking, or
   * why the address cannot be paid. A `legacy` answer is the `paymail` target.
   */
  readonly paymailCheck?: PaymailCheck
  /** Shown as "Try again" when the check could not reach the domain. */
  readonly onRetryPaymailCheck?: () => void
}

export default function RecipientField({
  selectedIdentity,
  inputText,
  target,
  inlineError,
  isSearching,
  searchResults,
  colors,
  t,
  onChangeText,
  onSelectIdentity,
  onClear,
  onOpenScanner,
  assetTicker,
  statusOverride,
  recentLabel,
  paymailCheck,
  onRetryPaymailCheck
}: RecipientFieldProps) {
  const Ionicons = loadIonicons()
  const reducedMotion = useReducedMotion()
  /** An address typed while a token is selected: refused, but not erased. */
  const addressRefused =
    !!assetTicker && (target?.kind === 'address' || target?.kind === 'paymail' || inlineError === 'invalid_bsv_address')
  // A complete address on a domain that cannot be paid: a warning, with the reason.
  const paymailCopyKey = !target && paymailCheck ? paymailCheckCopyKey(paymailCheck) : null
  const paymailChecking = !target && paymailCheck?.state === 'checking'
  if (selectedIdentity) {
    const identityEntering = reducedMotion
      ? undefined
      : FadeInDown.springify().stiffness(springs.snappy.stiffness).damping(springs.snappy.damping)
    return (
      <Animated.View
        entering={identityEntering}
        style={[styles.selectedRecipient, { backgroundColor: colors.backgroundSecondary }]}
      >
        {/* Their avatar, else their sigil — never an initials/person placeholder
            (2026-09-18 ruling): the same face Contacts and the review card draw. */}
        <ContactSigil
          identityKey={selectedIdentity.identityKey}
          avatarUrl={selectedIdentity.avatarURL || undefined}
          size={36}
          radius={18}
        />
        <View style={styles.selectedInfo}>
          <Text style={[styles.selectedName, { color: colors.textPrimary }]} numberOfLines={1}>
            {selectedIdentity.name || t('unknown')}
          </Text>
          <Text style={[styles.selectedKey, { color: colors.textSecondary }]} numberOfLines={1}>
            {selectedIdentity.abbreviatedKey || `${selectedIdentity.identityKey.slice(0, 10)}...`}
          </Text>
        </View>
        <TouchableOpacity onPress={onClear} style={styles.clearButton}>
          <Ionicons name="close-circle" size={20} color={colors.textTertiary} />
        </TouchableOpacity>
      </Animated.View>
    )
  }
  const showDropdown = (isSearching || searchResults.length > 0) && !target && !inlineError
  const overrideColor = statusOverride?.tone === 'error' ? colors.error : colors.warning
  const borderColor = addressRefused
    ? colors.warning
    : statusOverride
      ? overrideColor
      : paymailCopyKey
        ? colors.warning
        : inlineError
          ? colors.error
          : target
            ? colors.success
            : colors.separator
  const borderWidth =
    addressRefused || statusOverride || paymailCopyKey || inlineError || target ? 1 : StyleSheet.hairlineWidth
  return (
    <>
      <View style={[styles.inputRow, { backgroundColor: colors.backgroundSecondary, borderColor, borderWidth }]}>
        <TextInput
          value={inputText}
          onChangeText={onChangeText}
          placeholder={t('recipient_placeholder')}
          placeholderTextColor={colors.textTertiary}
          autoCapitalize="none"
          autoCorrect={false}
          testID="pay-recipient"
          style={[styles.recipientInput, { color: colors.textPrimary }]}
        />
        <TouchableOpacity onPress={onOpenScanner} style={styles.inputAction} accessibilityLabel={t('scan_qr_code')}>
          <Ionicons name="qr-code-outline" size={20} color={colors.accent} />
        </TouchableOpacity>
      </View>
      {addressRefused ? (
        // A sentence, not just a colour: no state in this app is communicated
        // by colour alone.
        <View style={styles.statusRow}>
          <Ionicons name="alert-circle-outline" size={14} color={colors.warning} />
          <Text style={[styles.statusText, { color: colors.warning }]}>
            {t('pay_asset_address_status', { ticker: assetTicker })}
          </Text>
        </View>
      ) : statusOverride ? (
        <View style={styles.statusRow}>
          <Ionicons name="alert-circle-outline" size={14} color={overrideColor} />
          <Text style={[styles.statusText, { color: overrideColor }]}>{statusOverride.text}</Text>
        </View>
      ) : inlineError ? (
        <View style={styles.statusRow}>
          <Ionicons name="close-circle-outline" size={14} color={colors.error} />
          <Text style={[styles.statusText, { color: colors.error }]}>{t(inlineError)}</Text>
        </View>
      ) : target?.kind === 'handle' ? (
        <View style={styles.statusRow}>
          <Ionicons name="key-outline" size={14} color={colors.success} />
          <Text style={[styles.statusText, { color: colors.success }]}>{t('valid_identity_key')}</Text>
        </View>
      ) : target?.kind === 'address' ? (
        <View style={styles.statusRow}>
          <Ionicons name="wallet-outline" size={14} color={colors.success} />
          <Text style={[styles.statusText, { color: colors.success }]}>{t('valid_bsv_address')}</Text>
        </View>
      ) : target?.kind === 'paymail' ? (
        <View style={styles.statusRow} testID="pay-recipient-paymail">
          <Ionicons name="at-outline" size={14} color={colors.success} />
          <Text style={[styles.statusText, { color: colors.success }]}>{t('paymail_pay_this_address')}</Text>
        </View>
      ) : paymailChecking ? (
        <View style={styles.statusRow} testID="pay-recipient-paymail-checking">
          <ActivityIndicator size="small" color={colors.textSecondary} />
          <Text style={[styles.statusText, { color: colors.textSecondary }]}>{t('paymail_checking')}</Text>
        </View>
      ) : paymailCopyKey ? (
        <View style={styles.statusRow} testID="pay-recipient-paymail-refused">
          <Ionicons name="alert-circle-outline" size={14} color={colors.warning} />
          <Text style={[styles.statusText, styles.flexText, { color: colors.warning }]}>{t(paymailCopyKey)}</Text>
          {paymailCheck?.state === 'failed' && onRetryPaymailCheck && (
            <TouchableOpacity onPress={onRetryPaymailCheck} accessibilityRole="button" hitSlop={8}>
              <Text style={[styles.statusText, { color: colors.accent }]}>{t('paymail_try_again')}</Text>
            </TouchableOpacity>
          )}
        </View>
      ) : null}
      {showDropdown && (
        <View
          style={[styles.searchResults, { backgroundColor: colors.backgroundSecondary, borderColor: colors.separator }]}
        >
          {!!recentLabel && inputText.trim() === '' && (
            <Text style={[styles.recentLabel, { color: colors.textTertiary }]}>{recentLabel}</Text>
          )}
          {searchResults.map((identity, idx) => (
            <TouchableOpacity
              key={identity.identityKey + idx}
              onPress={() => onSelectIdentity(identity)}
              style={[
                styles.searchResultRow,
                (idx < searchResults.length - 1 || isSearching) && {
                  borderBottomWidth: StyleSheet.hairlineWidth,
                  borderBottomColor: colors.separator
                }
              ]}
            >
              <View style={styles.searchAvatar}>
                <ContactSigil
                  identityKey={identity.identityKey}
                  avatarUrl={identity.avatarURL || undefined}
                  size={32}
                  radius={16}
                />
              </View>
              <View style={styles.searchResultInfo}>
                <Text style={[styles.searchResultName, { color: colors.textPrimary }]} numberOfLines={1}>
                  {identity.name || t('unknown')}
                </Text>
                <Text style={[styles.searchResultKey, { color: colors.textSecondary }]} numberOfLines={1}>
                  {identity.secondaryLine || identity.abbreviatedKey || `${identity.identityKey.slice(0, 20)}...`}
                </Text>
              </View>
              {identity.badgeLabel ? (
                <View style={[styles.badge, { backgroundColor: colors.fill }]}>
                  <Text style={[styles.badgeText, { color: colors.accent }]}>{identity.badgeLabel}</Text>
                </View>
              ) : null}
            </TouchableOpacity>
          ))}
          {/* A footer, not a replacement: the instant tier is already on screen
              and hiding it for the remote tier's whole debounce made "instant"
              a claim the user never saw. */}
          {isSearching && (
            <View style={styles.searchLoading}>
              <ActivityIndicator size="small" color={colors.accent} />
              <Text style={[styles.searchLoadingText, { color: colors.textSecondary }]}>{t('searching')}</Text>
            </View>
          )}
        </View>
      )}
    </>
  )
}

const styles = StyleSheet.create({
  // Selected recipient
  selectedRecipient: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: spacing.md,
    borderRadius: radii.md
  },
  selectedInfo: {
    flex: 1,
    marginLeft: spacing.md
  },
  selectedName: {
    ...typography.subhead,
    fontWeight: '600'
  },
  selectedKey: {
    ...typography.caption1,
    fontFamily: 'monospace'
  },
  clearButton: {
    padding: spacing.xs
  },

  // Status row (resolved target or inline error)
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    marginTop: spacing.sm
  },
  statusText: {
    ...typography.caption1,
    fontWeight: '500'
  },
  flexText: {
    flex: 1
  },

  // Search results
  searchResults: {
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: spacing.sm,
    overflow: 'hidden'
  },
  searchLoading: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.md,
    gap: spacing.sm
  },
  searchLoadingText: {
    ...typography.subhead
  },
  recentLabel: {
    ...typography.caption2,
    fontWeight: '700',
    letterSpacing: 0.8,
    textTransform: 'uppercase',
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
    paddingBottom: spacing.xs
  },
  searchResultRow: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: spacing.md
  },
  searchAvatar: {
    marginRight: spacing.md
  },
  searchResultInfo: {
    flex: 1
  },
  searchResultName: {
    ...typography.subhead,
    fontWeight: '500'
  },
  searchResultKey: {
    ...typography.caption1,
    fontFamily: 'monospace'
  },
  badge: {
    paddingHorizontal: spacing.xs,
    paddingVertical: 1,
    borderRadius: 3,
    marginLeft: spacing.sm,
    flexShrink: 1
  },
  badgeText: {
    ...typography.caption2,
    fontWeight: '600',
    fontSize: 10
  },

  // Recipient input row (text field + QR scan button)
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden'
  },
  recipientInput: {
    ...typography.body,
    flex: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md
  },
  inputAction: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center'
  }
})
