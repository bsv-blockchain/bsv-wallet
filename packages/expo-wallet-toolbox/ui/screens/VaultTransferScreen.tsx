/**
 * Vault deposit / withdraw — full screen, not a drawer. Spec §4.1 / §4.2.
 *
 * Direction comes from the `direction` search param ('deposit' | 'withdraw').
 *
 * Deposit proves a live enrolled key, then builds an R1C output committed to every
 * enrolled key and broadcasts it (depositToVault). The screen shows the floor
 * and the fee inline, confirms the FIRST deposit into an empty vault, and
 * refuses while encrypted private backup is unavailable. The salt is
 * deterministic and public in the lock; backup preserves the authenticated
 * YubiKey records and wallet history a replacement device needs for recovery.
 *
 * Withdraw asks which key will be tapped BEFORE anything runs (the NFC sheet is
 * modal), previews what the chosen key can select (previewVaultWithdrawal —
 * a database read, nothing reserved or tapped) so the remainder-fold
 * confirmation is computed against THAT total rather than the whole balance,
 * confirms when the remainder would fall under the vault floor, and reports
 * what did NOT move afterwards as alerts rather than toasts: outputs the
 * chosen key cannot open, and outputs left behind by the input cap.
 *
 * Lazy wallet creation is the Vault screen's job (its Deposit button); with no
 * built wallet the CTA here is simply inert.
 */
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { View, Text, StyleSheet, ActivityIndicator, ScrollView, TouchableOpacity } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ArrowLeft } from 'lucide-react-native'
import { AmountInput, SEND_MAX_VALUE } from '../components/wallet/AmountInput'
import PressableScale from '../components/ui/PressableScale'
import AmountDisplay from '../components/wallet/AmountDisplay'
import AvailableBalance from '../components/pay/AvailableBalance'
import { showToast } from '../components/ui/Toast'
import { showAlert } from '../components/ui/AlertCard'
import { KeyChooser, vaultKeyLabel } from '../components/vault/KeyChooser'
import { vaultErrorCopy, type VaultErrorParams } from '../components/vault/vaultErrorCopy'
import { expectVaultBalance, useVaultBalance } from '../hooks/useVaultBalance'
import { profileLabel } from '../../core/profiles/profileLabel'
import {
  useTheme,
  spacing,
  radii,
  typography,
  useWallet,
  ExchangeRateContext,
  formatAmount,
  vaultStore,
  depositToVault,
  previewVaultWithdrawal,
  withdrawFromVault,
  VAULT_DEPOSIT_MIN,
  VAULT_MAX_KEYS,
  estimateRelockFee,
  R1C_LOCK_LEN,
  isVaultEnabled,
  isVaultAvailable,
  isBackupPushEnabled,
  getBackupUrl,
  readBackupAttestation,
  type VaultWallet,
  type VaultMeta,
  type VaultSpendResult,
  getOnline,
  VaultError,
  haptics,
  sounds,
  i18n
} from '@bsv/expo-wallet-toolbox'
import { BalancedText } from '../components/ui/BalancedText'

const t = (k: string, o?: Record<string, unknown>) => i18n.t(k, o) as string

/**
 * lucide, the family this app draws every other glyph from (its settings rows,
 * its headers, its sheets). Imported at module scope, unlike
 * @expo/vector-icons: lucide-react-native ships a CJS entry for `require`, so
 * it needs no transform and reaches no native module at import time, which is
 * what this package's lazy icon loads exist to avoid.
 */

/**
 * expo-router is required lazily rather than imported at module scope: this
 * file is barrel-exported from the package's `ui` entry point, and a static
 * top-level `import` of expo-router pulls in its own untransformed JSX
 * source (Navigator.js etc.), which Jest cannot parse for any consumer of the
 * barrel, even one that never navigates. `useLocalSearchParams` is a hook, but
 * calling it via `loadExpoRouter().useLocalSearchParams()` is the exact same
 * function reference on every render, which is what the rules of hooks
 * actually require (a stable, unconditional call per render).
 */
type ExpoRouterModule = typeof import('expo-router')
let expoRouterMod: ExpoRouterModule | undefined
function loadExpoRouter(): ExpoRouterModule {
  if (!expoRouterMod) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    expoRouterMod = require('expo-router') as ExpoRouterModule
  }
  return expoRouterMod
}

/**
 * Optional structured details services attach to a VaultError per the
 * DECISION: `key-cannot-cover` → `{ reachable, total }` (what the chosen key
 * can reach and the vault's total); `serial-mismatch` → `{ tapped, chosen }`
 * (both serials, so the sheet can say "That's X — you chose Y"). Read
 * structurally so this file depends on no service type; when absent the copy
 * degrades per vaultErrorCopy.
 */
function readErrorDetails(e: unknown): { reachable?: number; total?: number; tapped?: string; chosen?: string } {
  const details = (e as { details?: unknown } | null)?.details
  if (!details || typeof details !== 'object') return {}
  const d = details as Record<string, unknown>
  return {
    reachable: typeof d.reachable === 'number' ? d.reachable : undefined,
    total: typeof d.total === 'number' ? d.total : undefined,
    tapped: typeof d.tapped === 'string' ? d.tapped : undefined,
    chosen: typeof d.chosen === 'string' ? d.chosen : undefined
  }
}

export function VaultTransferScreen() {
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  const { router, useLocalSearchParams } = loadExpoRouter()
  const { direction } = useLocalSearchParams<{ direction?: string }>()
  const { managers, adminOriginator, selectedNetwork, storage, settings, activeProfile, profiles } = useWallet()
  const { satoshisPerUSD, usdToFiat = {} } = useContext(ExchangeRateContext)
  const { balance, refresh } = useVaultBalance()
  const [meta, setMeta] = useState<VaultMeta | null>(null)
  const [amount, setAmount] = useState('')
  const [chosenSerial, setChosenSerial] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // Guards run()'s whole lifetime, not just the `busy` render state: without
  // it a second tap that lands before React commits the busy state can re-enter
  // run() while canRun is still true and busy is still false.
  const runningRef = useRef(false)

  const isDeposit = direction !== 'withdraw'
  const isMax = amount === SEND_MAX_VALUE
  // Release flag AND mainnet (task 11): deposits create a vault output, and one
  // must never land off mainnet. Withdrawal of pre-existing outputs is never
  // gated — that is how a testnet tester gets their coins back out.
  const released = isVaultAvailable(selectedNetwork, activeProfile)
  // See VaultScreen: "not available yet" describes an unreleased build, not a
  // released build on the wrong network.
  const unavailableCopy = isVaultEnabled() ? 'vault_not_on_mainnet_body' : 'vault_not_released_body'
  const backupConfigured = getBackupUrl() !== ''
  const pm = managers?.permissionsManager
  const currency = settings?.currency || 'BSV'
  // The same formatter AmountDisplay wraps; a component cannot be interpolated
  // into i18n.t, so the alerts and the floor line take the string form.
  const fmt = useCallback(
    (sats: number) => formatAmount(sats, currency, satoshisPerUSD, { usdToFiat }),
    [currency, satoshisPerUSD, usdToFiat]
  )
  const privateBackupEnabled = useCallback(async (): Promise<boolean> => {
    if (!backupConfigured) return false
    try {
      return await isBackupPushEnabled()
    } catch {
      return false
    }
  }, [backupConfigured])

  useEffect(() => {
    let alive = true
    void vaultStore.getMeta().then(m => {
      if (!alive) return
      setMeta(m)
      if (!m || m.keys.length === 0) return
      // Restored records are offered only after this device has proved live
      // possession. Default to the last eligible key, then the first.
      const eligible = m.recovery?.required ? m.keys.filter(k => m.recovery!.adoptedSerials.includes(k.serial)) : m.keys
      const lastUsed = eligible.find(k => k.serial === m.lastUsedSerial)
      setChosenSerial((lastUsed ?? eligible[0])?.serial)
    })
    return () => {
      alive = false
    }
  }, [])

  // Memoised: several useCallback deps below read it, and a fresh `[]` on
  // every render would invalidate them all.
  const allKeys = useMemo(() => meta?.keys ?? [], [meta])
  const keys = useMemo(
    () =>
      meta?.recovery?.required ? allKeys.filter(key => meta.recovery!.adoptedSerials.includes(key.serial)) : allKeys,
    [meta, allKeys]
  )
  const chosen = keys.find(k => k.serial === chosenSerial)
  const allNames = keys.map(vaultKeyLabel).join(', ')

  // The lock's own size at the toolbox rate, plus its 10 % margin. The funding
  // input adds ~15 sat on top; "about" is the right word for the copy.
  const depositFee = estimateRelockFee(0, R1C_LOCK_LEN(Math.min(VAULT_MAX_KEYS, Math.max(1, allKeys.length))))

  const sats = parseInt(amount, 10)
  const validAmount = isDeposit
    ? Number.isFinite(sats) && sats >= VAULT_DEPOSIT_MIN
    : isMax || (Number.isFinite(sats) && sats > 0)
  const transfersBlocked = !!meta?.pendingRemoval
  // Six keys is one more than a lock holds (a replacement waiting for the
  // removal of the key it replaces), so nothing that creates a Vault output
  // runs. A deposit always would; a withdrawal only when its remainder is
  // re-vaulted, which run() learns from the preview.
  const overLockLimit = allKeys.length > VAULT_MAX_KEYS
  const canRun =
    validAmount &&
    !busy &&
    !transfersBlocked &&
    !(isDeposit && overLockLimit) &&
    !!pm &&
    balance !== null &&
    chosen !== undefined &&
    (!isDeposit || released)

  /** `nickname ·` full serial for each referenced key; a key no longer in meta shows its pubkey tail. */
  const namesFor = useCallback(
    (refs: { serial?: string; pubkey: string }[]): string =>
      refs
        .map(r => {
          const rec = keys.find(k => (r.serial !== undefined && k.serial === r.serial) || k.pubkey === r.pubkey)
          return rec ? vaultKeyLabel(rec) : `…${r.pubkey.slice(-4)}`
        })
        .join(', '),
    [keys]
  )

  const backupOffAlert = useCallback(async () => {
    haptics.error()
    const choice = await showAlert({
      title: t('vault_backup_off_title'),
      message: t('vault_backup_off_body'),
      buttons: backupConfigured
        ? [
            { text: t('vault_backup_off_cta'), key: 'settings' },
            { text: t('vault_cancel'), key: 'cancel', style: 'cancel' }
          ]
        : [{ text: t('vault_ok'), key: 'ok' }]
    })
    // Keep this screen on the stack so the user can switch backup on, return,
    // and retry the same transfer.
    if (choice === 'settings') router.push('/wallet-config?section=backup' as never)
  }, [backupConfigured, router])

  /**
   * XR-003: a distinct, blocking check from `privateBackupEnabled` above —
   * that one gates the encrypted REMOTE backup upload; this one gates the
   * LOCAL mnemonic that alone can recover this vault (I1/I2 — YubiKeys carry
   * no seed) ever having been preserved off-device. VaultScreen's own
   * deposit/enroll entry points already require this before reaching this
   * screen, but a session that reached here some other way (a deep link, or
   * one that skipped the ceremony before this fix shipped) must still be
   * caught at the funding boundary rather than only at first creation.
   */
  const seedNotPreservedAlert = useCallback(async () => {
    haptics.error()
    const choice = await showAlert({
      title: t('vault_seed_not_preserved_title'),
      message: t('vault_seed_not_preserved_body'),
      buttons: [
        { text: t('vault_seed_not_preserved_cta'), key: 'backup' },
        { text: t('vault_cancel'), key: 'cancel', style: 'cancel' }
      ]
    })
    if (choice === 'backup') router.push('/auth/mnemonic?flow=backup' as never)
  }, [router])

  /** Everything vaultErrorCopy can name for this screen's errors. */
  const errorParams = useCallback(
    (e: unknown): VaultErrorParams => {
      const details = readErrorDetails(e)
      // The DECISION: serial-mismatch carries { tapped, chosen } in
      // VaultError.details, not in message — details.tapped is only ever an
      // enrolled serial (or absent), so a lookup miss degrades to undefined
      // exactly like every other missing param. The chosen key is read from
      // details first (the serial the service actually ran with) and falls
      // back to the in-app choice when a service attaches none.
      const tapped = details.tapped ? keys.find(k => k.serial === details.tapped) : undefined
      const chosenRec = (details.chosen ? keys.find(k => k.serial === details.chosen) : undefined) ?? chosen
      const others = keys.filter(k => k.serial !== chosenRec?.serial)
      return {
        nickname: chosenRec ? vaultKeyLabel(chosenRec) : undefined,
        chosenName: chosenRec ? vaultKeyLabel(chosenRec) : undefined,
        tappedName: tapped ? vaultKeyLabel(tapped) : undefined,
        otherNames: others.length ? others.map(vaultKeyLabel).join(', ') : undefined,
        names: allNames || undefined,
        reachable: details.reachable !== undefined ? fmt(details.reachable) : undefined,
        total: details.total !== undefined ? fmt(details.total) : undefined,
        count: e instanceof VaultError ? e.retriesLeft : undefined
      }
    },
    [keys, chosen, allNames, fmt]
  )

  const run = useCallback(async () => {
    if (!pm || !canRun) return
    // Whole-lifetime re-entrancy guard (not just `busy`): a second tap that
    // lands before this function's first `await` still sees canRun true and
    // busy false, so `busy` alone cannot stop it.
    if (runningRef.current) return
    runningRef.current = true
    const w = pm as unknown as VaultWallet
    const total = balance ?? 0
    setError(null)
    try {
      if (isDeposit) {
        if (!chosen) return
        // XR-003: checked before privateBackupEnabled and before the
        // first-deposit confirmation, for the same reason both of those run
        // early — the user must never be asked to approve a transfer that a
        // missing recovery prerequisite would make catastrophic instead of
        // merely rejected.
        if (!(await readBackupAttestation(pm, adminOriginator))) {
          await seedNotPreservedAlert()
          return
        }
        // Check before first-deposit confirmation so the user is never asked
        // to approve a transfer the service must reject. The service receives
        // the same callback and checks again at the output-creation boundary.
        if (!(await privateBackupEnabled())) {
          await backupOffAlert()
          return
        }
        // The first deposit is the moment the recovery model becomes real
        // money: say it once, with the names of the keys that hold it.
        if (total === 0) {
          const choice = await showAlert({
            title: t('vault_first_deposit_title'),
            message: t('vault_first_deposit_body', { amount: fmt(sats), count: keys.length, names: allNames }),
            buttons: [
              { text: t('vault_deposit_cta'), key: 'deposit' },
              { text: t('vault_cancel'), key: 'cancel', style: 'cancel' }
            ]
          })
          if (choice !== 'deposit') return
        }
        setBusy(true)
        await depositToVault(w, adminOriginator, sats, {
          outputKeySerial: chosen.serial,
          isOnline: getOnline,
          backupEnabled: privateBackupEnabled
        })
        expectVaultBalance(total + sats)
        // The success toast carries the success haptic (Toast.tsx); the tone
        // is the vault's own (see useConfirmationSound's pairing rules).
        sounds.vaultDeposit()
        showToast(t('vault_deposit_done'), { type: 'success' })
      } else {
        if (!chosen) return
        let withdrawAll = isMax
        // What THIS key would select — a database read; nothing reserved or
        // tapped. Its total can be less than the balance (outputs only other
        // keys can open, or the input cap), and it is the figure the service
        // folds or re-vaults the remainder against, so the remainder rule
        // below must use it. A refusal here (key-cannot-cover, …) lands in
        // the catch and shows inline, before any NFC sheet.
        const preview = await previewVaultWithdrawal(w, adminOriginator, chosen.serial, withdrawAll ? 'all' : sats)
        const remainder = preview.selectedTotal - (withdrawAll ? preview.selectedTotal : sats)
        // Remainder rule (spec §4.2 step 4): a leftover under the floor cannot
        // be re-vaulted, so everything this key can select would move. Say so
        // before running.
        if (!withdrawAll && remainder > 0 && remainder < VAULT_DEPOSIT_MIN) {
          const choice = await showAlert({
            title: t('vault_remainder_title'),
            message: t('vault_remainder_body', { amount: fmt(sats), remainder: fmt(remainder) }),
            buttons: [
              { text: t('vault_remainder_all'), key: 'all' },
              { text: t('vault_remainder_change'), key: 'change', style: 'cancel' }
            ]
          })
          if (choice !== 'all') return
          withdrawAll = true
        }
        // A remainder that goes back into the vault needs a lock, and six
        // keys is one more than a lock holds. Refuse before any NFC sheet;
        // the service refuses too.
        if (overLockLimit && !withdrawAll && remainder >= VAULT_DEPOSIT_MIN) {
          haptics.error()
          setError(vaultErrorCopy('too-many-active-keys'))
          return
        }
        setBusy(true)
        const result: VaultSpendResult = await withdrawFromVault(
          w,
          adminOriginator,
          withdrawAll ? 'all' : sats,
          // Becomes the NFC sheet's text for every tap of this withdrawal.
          t('vault_withdraw_reason', { amount: withdrawAll ? total : sats }),
          chosen.serial,
          {
            // Lets the reservation heal find the reserving transaction with one
            // indexed query instead of paging every action in the wallet.
            findSpendingReferences: storage ? outpoints => storage.findSpendingReferences(outpoints) : undefined,
            isOnline: getOnline,
            backupEnabled: privateBackupEnabled
          }
        )
        // The withdrawal itself succeeded whether or not everything moved —
        // play the tone once here rather than only in the plain-success
        // branch below, so a partial (unreachable/capped) withdrawal still
        // gets it.
        sounds.vaultWithdraw()
        // Alerts, not toasts, for what did NOT move (spec §4.2 step 8): the
        // user has to act on both, and a toast can be missed.
        const moved = withdrawAll ? Math.max(0, total - result.unreachable.satoshis) : sats
        // Publish what the vault now holds before the alerts below, so the
        // screen behind them is already right and nothing has to read it back.
        expectVaultBalance(Math.max(0, total - moved))
        let reported = false
        if (result.unreachable.count > 0) {
          reported = true
          await showAlert({
            title: t('vault_unreachable_title'),
            message: t('vault_unreachable_body', {
              moved: fmt(moved),
              count: result.unreachable.count,
              amount: fmt(result.unreachable.satoshis),
              names: namesFor(result.unreachable.keys)
            }),
            buttons: [{ text: t('vault_ok'), key: 'ok' }]
          })
        }
        if (result.cappedInputs > 0) {
          reported = true
          await showAlert({
            title: t('vault_withdraw_done'),
            message: t('vault_withdraw_partial', { count: result.cappedInputs }),
            buttons: [{ text: t('vault_ok'), key: 'ok' }]
          })
        }
        if (!reported) showToast(t('vault_withdraw_done'), { type: 'success' })
      }
      setAmount('')
      refresh()
      router.back()
    } catch (e) {
      console.error('[vault] transfer failed:', e instanceof Error ? e.message : e, e)
      const code = e instanceof VaultError ? e.code : undefined
      if (code === 'backup-off') {
        await backupOffAlert()
        return
      }
      haptics.error()
      setError(vaultErrorCopy(code, errorParams(e)))
    } finally {
      setBusy(false)
      runningRef.current = false
    }
  }, [
    pm,
    canRun,
    balance,
    isDeposit,
    isMax,
    overLockLimit,
    sats,
    keys.length,
    allNames,
    chosen,
    adminOriginator,
    storage,
    fmt,
    namesFor,
    privateBackupEnabled,
    backupOffAlert,
    seedNotPreservedAlert,
    errorParams,
    refresh,
    router
  ])

  // Only the default profile has a vault — see VaultScreen.
  if (activeProfile !== 0) {
    return (
      <View style={[styles.container, { backgroundColor: colors.backgroundSecondary, paddingTop: insets.top }]}>
        <View style={[styles.header, { borderBottomColor: colors.separator }]}>
          <TouchableOpacity onPress={() => router.back()} style={styles.iconBtn}>
            <View style={[styles.headerBackWell, { backgroundColor: colors.surfaceSunken }]}>
              <ArrowLeft size={16} color={colors.textPrimary} />
            </View>
          </TouchableOpacity>
          <Text style={[styles.headerTitle, { color: colors.textPrimary }]}>{t('vault_title')}</Text>
          <View style={styles.iconBtn} />
        </View>
        <View style={styles.body}>
          <Text style={{ ...typography.body, color: colors.textSecondary, textAlign: 'center' }}>
            {t('vault_profile_only_default', {
              profile: profileLabel(profiles.find(p => p.index === 0) ?? { index: 0 }, t)
            })}
          </Text>
        </View>
      </View>
    )
  }

  return (
    <View style={[styles.container, { backgroundColor: colors.backgroundSecondary, paddingTop: insets.top }]}>
      <View style={[styles.header, { borderBottomColor: colors.separator }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.iconBtn}>
          <View style={[styles.headerBackWell, { backgroundColor: colors.surfaceSunken }]}>
            <ArrowLeft size={16} color={colors.textPrimary} />
          </View>
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.textPrimary }]}>
          {isDeposit ? t('vault_deposit_title') : t('vault_withdraw_title')}
        </Text>
        <View style={styles.iconBtn} />
      </View>

      <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
        <View style={styles.balanceBlock}>
          <Text style={[styles.balanceLabel, { color: colors.textSecondary }]}>{t('vault_balance_label')}</Text>
          {/* Unknown is not zero — see the same guard on VaultScreen. */}
          {balance === null ? (
            <ActivityIndicator color={colors.accent} />
          ) : (
            <Text style={[styles.balance, { color: colors.textPrimary }]}>
              <AmountDisplay>{balance}</AmountDisplay>
            </Text>
          )}
        </View>

        <BalancedText style={[styles.sub, { color: colors.textSecondary }]}>
          {isDeposit ? t('vault_deposit_sub') : t('vault_withdraw_sub')}
        </BalancedText>

        {keys.length > 0 && (
          <View style={styles.chooser}>
            <Text style={[styles.chooserLabel, { color: colors.textPrimary }]}>{t('vault_choose_key')}</Text>
            {/* Frozen while a ceremony runs: the highlighted key must stay the
                one the NFC sheet is asking for. */}
            <KeyChooser keys={keys} selected={chosenSerial} onSelect={busy ? () => {} : setChosenSerial} />
          </View>
        )}

        <AmountInput value={amount} onChangeText={setAmount} showMax={!isDeposit} maxLabelKey="entire_vault_balance" />

        {/* What a deposit draws from is the WALLET's spendable balance, not the
            vault's (shown above already) — the same line PayForm shows under
            its amount input, for the same reason: "how much can I actually
            put in this field". */}
        {isDeposit && <AvailableBalance />}

        {isDeposit && (
          <BalancedText style={[styles.floor, { color: colors.textSecondary }]}>
            {t('vault_floor_line', {
              floorDisplay: fmt(VAULT_DEPOSIT_MIN),
              floorSats: VAULT_DEPOSIT_MIN.toLocaleString('en-US'),
              feeDisplay: fmt(depositFee)
            })}
          </BalancedText>
        )}

        {isDeposit && !released && (
          <BalancedText style={[styles.floor, { color: colors.textSecondary }]}>{t(unavailableCopy)}</BalancedText>
        )}

        {transfersBlocked && (
          <BalancedText style={[styles.floor, { color: colors.warning }]}>
            {t(
              meta?.pendingRemoval?.state === 'broadcast'
                ? 'vault_removal_awaiting_network'
                : 'vault_err_relock_required'
            )}
          </BalancedText>
        )}

        {isDeposit && overLockLimit && !transfersBlocked && (
          <BalancedText style={[styles.floor, { color: colors.warning }]}>
            {t('vault_err_too_many_active_keys')}
          </BalancedText>
        )}

        {!isDeposit && meta?.recovery?.required && keys.length === 0 && (
          <BalancedText style={[styles.floor, { color: colors.warning }]}>
            {t('vault_err_key_not_adopted')}
          </BalancedText>
        )}

        {error && <BalancedText style={[styles.err, { color: colors.error }]}>{error}</BalancedText>}

        <PressableScale
          haptic="confirm"
          onPress={canRun ? () => void run() : undefined}
          accessibilityState={{ disabled: !canRun }}
          style={[
            styles.primary,
            { backgroundColor: canRun ? colors.accent : colors.backgroundElevated, opacity: busy ? 0.6 : 1 }
          ]}
        >
          {busy ? (
            <ActivityIndicator color={colors.textOnAccent} />
          ) : (
            <Text style={[styles.primaryLabel, { color: canRun ? colors.textOnAccent : colors.textTertiary }]}>
              {isDeposit ? t('vault_deposit_cta') : t('vault_withdraw_cta')}
            </Text>
          )}
        </PressableScale>
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  headerBackWell: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center'
  },
  container: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  iconBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { ...typography.headline },
  body: { padding: spacing.xl, gap: spacing.lg },
  balanceBlock: { alignItems: 'center', gap: spacing.xs, paddingBottom: spacing.md },
  balanceLabel: { ...typography.footnote, textTransform: 'uppercase' },
  balance: { ...typography.title1, fontVariant: ['tabular-nums'] },
  sub: { ...typography.subhead, textAlign: 'center' },
  chooser: { gap: spacing.sm },
  chooserLabel: { ...typography.headline },
  floor: { ...typography.footnote, textAlign: 'center' },
  err: { ...typography.footnote, textAlign: 'center' },
  primary: { borderRadius: radii.md, paddingVertical: spacing.lg, alignItems: 'center' },
  primaryLabel: { ...typography.headline }
})
