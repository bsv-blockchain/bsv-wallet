/**
 * Troubleshooting — a pushed, determinate repair destination.
 *
 * All four steps are on screen from the first frame as a checklist, each
 * ticking as it settles. A single in-progress line could not be trusted: on a
 * healthy wallet the steps resolve in one frame, so the user saw a flicker and
 * had no way to tell what had actually been checked. A list that fills in
 * leaves the evidence standing after the run.
 *
 * Back always works. Done is quiet copy and a haptic, not Celebration.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ArrowLeft, Circle, CircleCheck, CircleMinus, CircleSlash, TriangleAlert } from 'lucide-react-native'
import { useTranslation } from 'react-i18next'
import { PeerPayClient } from '@bsv/message-box-client'
import { showAlert } from '../components/ui/AlertCard'
import { makeCreditClassifier } from '../../core/pay/creditErrors'
import { creditInboxOnce } from '../../core/pay/creditInbox'
import { inboxSeenStore } from '../../core/directpay/receive'
import { makeBeefRepair } from '../../core/pay/beefRepair'
import {
  acceptWithRetry,
  bindMessageBoxNetwork,
  internalizeIncoming,
  readMessageBoxUrl
} from '../../core/pay/rails/handle'
import {
  derivationPrefixFor,
  getPaymentAddress,
  recoveryDatesToScan,
  sweepAddress,
  sweepFixedAddress,
  wocConfigFor
} from '../../core/pay/rails/address'
import { getIssuedDates } from '../../core/pay/receiveHistory'
import {
  runWalletCheck,
  type WalletCheckPorts,
  type WalletCheckSkips,
  type WalletCheckStepId,
  type WalletCheckStepStatus
} from '../../core/walletRepair/runWalletCheck'
import { userFacingPayError } from '../../core/pay/userError'
import { backupAttestation } from '../../core/services/vault/backupAttestation'
import { getBackupUploadState } from '../../core/backup/status'
import { getOnline, haptics, spacing, typography, useTheme, useWallet } from '@bsv/expo-wallet-toolbox'
import { BalancedText } from '../components/ui/BalancedText'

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
 * barrel, even one that never navigates.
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

/** Display order, and the order runWalletCheck runs them in. Coins last: it is
 *  the only step that can take minutes. */
const STEPS: { id: WalletCheckStepId; labelKey: string }[] = [
  { id: 'online', labelKey: 'wallet_check_step_online' },
  { id: 'records', labelKey: 'wallet_check_step_records' },
  { id: 'tokens', labelKey: 'wallet_check_step_tokens' },
  { id: 'proofs', labelKey: 'wallet_check_step_proofs' },
  { id: 'backup', labelKey: 'wallet_check_step_backup' },
  { id: 'phrase_backup', labelKey: 'wallet_check_step_phrase' },
  { id: 'missed_payments', labelKey: 'wallet_check_step_missed' },
  { id: 'coins', labelKey: 'wallet_check_step_coins' }
]

/**
 * Why a step does not apply, shown under its label. Only the backup step can be
 * `not_applicable` today: a wallet with no seed has no backup key (2.0.0).
 */
const NOT_APPLICABLE_REASON: Partial<Record<WalletCheckStepId, string>> = {
  backup: 'wallet_check_backup_no_seed'
}

export function isReviewActionsError(error: unknown): boolean {
  return userFacingPayError(error).offerWalletCheck
}

export async function promptCheckWallet(t: (key: string) => string): Promise<'check_wallet' | 'cancel'> {
  const choice = await showAlert({
    title: t('wallet_check_stuck_title'),
    message: t('wallet_check_stuck_message'),
    buttons: [
      { text: t('cancel'), key: 'cancel', style: 'cancel' },
      { text: t('check_wallet'), key: 'check_wallet' }
    ]
  })
  return choice === 'check_wallet' ? 'check_wallet' : 'cancel'
}

function parseCount(text: string, re: RegExp): number {
  const match = text.match(re)
  return match ? Number(match[1]) || 0 : 0
}

function countNeedle(text: string, needle: string): number {
  if (!text) return 0
  let n = 0
  let i = 0
  while ((i = text.indexOf(needle, i)) !== -1) {
    n++
    i += needle.length
  }
  return n
}

function useWalletCheckPorts(): WalletCheckPorts {
  const {
    managers,
    adminOriginator,
    storage,
    selectedNetwork,
    getBackupPseudonym,
    hasSeed,
    checkUtxoSpendability,
    releaseStuckReservations,
    runMonitorTask,
    peekLastMissHeight,
    mandala
  } = useWallet()
  const wallet = managers?.permissionsManager

  return useMemo<WalletCheckPorts>(
    () => ({
      checkOnline: async () => ({ online: await getOnline() }),
      // Scoped to THIS wallet's own identity — see XR-009 / getBackupUploadState. No
      // pseudonym yet (no wallet built for this chain) can never match a real cursor key,
      // so `enabled` still reads the ordinary opt-out preference while `uploaded` is false.
      // A wallet with no seed has no backup key and never backs up, so the step does not
      // apply to it (`supported: false`). Only a known `false` says so: null (no wallet
      // built) keeps the earlier answer.
      checkBackup: async () => ({
        ...(await getBackupUploadState(selectedNetwork, getBackupPseudonym(selectedNetwork) ?? '')),
        supported: hasSeed !== false
      }),
      checkPhraseBackup: async () => {
        // Advisory: it records that someone pressed "I have written these
        // down" or completed a print. Nothing verifies the paper exists — but
        // the absence of the record does mean nobody ever said they had.
        if (!wallet) return { backedUp: false }
        const { publicKey } = await wallet.getPublicKey({ identityKey: true }, adminOriginator)
        return { backedUp: (await backupAttestation.get(publicKey)) !== null }
      },
      reviewSpendable: async () => {
        const log = await checkUtxoSpendability()
        // Stuck-reservation releases are counted by releaseStuck, not here.
        return {
          released: parseCount(log, /(\d+) stale output\(s\) marked unspendable/),
          recovered: parseCount(log, /(\d+) spending tx\(s\) internalized/)
        }
      },
      reviewTokens: async () => {
        if (!mandala?.available) return { settled: 0, removed: 0, unattested: 0 }
        const { settled, pending, unreachable } = await mandala.reviewTokenHoldings()
        if (unreachable) throw new Error('token overlay unreachable')
        // 1Color (B7): the review is the host's settle pass plus a count of where every
        // journal row stands. It removes nothing itself (a refused hand-over's
        // coins come back through its own abort, counted nowhere here), so
        // `removed` is 0 and never inflates freedCoins with history. Rows
        // still waiting on the issuer are what the step reports for attention.
        return { settled, removed: 0, unattested: pending }
      },
      checkProofs: async () => {
        await runMonitorTask('CheckForProofs')
        return { repaired: 0 }
      },
      reviewStatus: async () => {
        if (!storage?.reviewStatus) return { failedTxs: 0, restoredInputs: 0 }
        const { log } = await storage.reviewStatus({ agedLimit: new Date() })
        return {
          failedTxs: countNeedle(log, "updated to status of 'failed'"),
          restoredInputs: countNeedle(log, 'updated to spendable because spentBy is failed')
        }
      },
      releaseStuck: async () => {
        const log = await releaseStuckReservations()
        return { released: parseCount(log, /Released (\d+) stuck/) }
      },
      creditInbox: async () => {
        if (!wallet) return { accepted: 0 }
        const messageBoxUrl = await readMessageBoxUrl(selectedNetwork)
        if (!messageBoxUrl) return { accepted: 0 }
        const client = bindMessageBoxNetwork(
          new PeerPayClient({
            messageBoxHost: messageBoxUrl,
            walletClient: wallet as never,
            originator: adminOriginator
          }),
          selectedNetwork
        )
        const repairBeef = makeBeefRepair({ woc: wocConfigFor(selectedNetwork), online: getOnline })
        const classify = await makeCreditClassifier({ getOnline, peekLastMissHeight })
        // With direct payments on, one that arrived live as well is credited once.
        const identity = await wallet
          .getPublicKey({ identityKey: true }, adminOriginator)
          .then(r => r.publicKey)
          .catch(() => undefined)
        const seen = inboxSeenStore(identity, selectedNetwork)
        const outcome = await creditInboxOnce({
          client,
          messageBoxUrl,
          storage: storage ?? undefined,
          classify,
          accept: payment =>
            acceptWithRetry(client, messageBoxUrl, payment, p =>
              internalizeIncoming(wallet as never, client, adminOriginator, p, repairBeef, seen)
            )
        })
        return { accepted: outcome.accepted }
      },
      sweepAddresses: async () => {
        const woc = wocConfigFor(selectedNetwork)
        if (!wallet || !woc) return { imported: 0 }
        let imported = 0
        // The fixed address first: it needs no recorded history, so a restored
        // device reaches it too.
        try {
          const fixed = await sweepFixedAddress({ wallet: wallet as never, adminOriginator, woc })
          if (fixed.importedSatoshis > 0) imported++
        } catch {
          // A miss here must not skip the dated scan below.
        }
        // XR-055: scan every date this device has actually issued a receive address for
        // (pay/receiveHistory.ts), not a fixed 30-day lookback — a payer who sat on a
        // legitimately-displayed address longer than that had no shipped path back to
        // internalizeAction. Falls back to the old fixed-window loop only when there is no
        // recorded history at all (unchanged behaviour for that case).
        const recorded = storage ? await getIssuedDates(storage as never) : []
        for (const date of recoveryDatesToScan(recorded)) {
          try {
            const prefix = derivationPrefixFor(date)
            const address = await getPaymentAddress(wallet, adminOriginator, prefix, woc.network)
            const result = await sweepAddress({
              wallet: wallet as never,
              adminOriginator,
              woc,
              address,
              derivationPrefix: prefix
            })
            if (result.importedSatoshis > 0) imported++
          } catch {
            // One date's miss must not skip the rest of the scan.
          }
        }
        return { imported }
      }
    }),
    [
      adminOriginator,
      checkUtxoSpendability,
      getBackupPseudonym,
      hasSeed,
      mandala,
      releaseStuckReservations,
      runMonitorTask,
      selectedNetwork,
      storage,
      peekLastMissHeight,
      wallet
    ]
  )
}

export function WalletCheckScreen(props?: { ports?: WalletCheckPorts }) {
  const { t } = useTranslation()
  const { colors } = useTheme()
  const insets = useSafeAreaInsets()
  const { router } = loadExpoRouter()
  const contextPorts = useWalletCheckPorts()
  const ports = props?.ports ?? contextPorts
  const portsRef = useRef(ports)
  portsRef.current = ports

  const [statuses, setStatuses] = useState<Partial<Record<WalletCheckStepId, WalletCheckStepStatus>>>({})
  /**
   * Skip state lives in refs, not state: the running pass reads it through
   * closures the runner already holds, and a re-render must not hand it a
   * different Set. Each id gets a promise the runner can race, resolved by the
   * Skip button.
   */
  const skippedRef = useRef<Set<WalletCheckStepId>>(new Set())
  const waitersRef = useRef<Map<WalletCheckStepId, { promise: Promise<void>; resolve: () => void }>>(new Map())
  const waiterFor = useCallback((id: WalletCheckStepId) => {
    const existing = waitersRef.current.get(id)
    if (existing) return existing
    let resolve: () => void = () => {}
    const promise = new Promise<void>(r => {
      resolve = r
    })
    const entry = { promise, resolve }
    waitersRef.current.set(id, entry)
    return entry
  }, [])
  const skips = useMemo<WalletCheckSkips>(
    () => ({
      isSkipped: id => skippedRef.current.has(id),
      whenSkipped: id => waiterFor(id).promise
    }),
    [waiterFor]
  )
  const skipCurrent = useCallback(
    (id: WalletCheckStepId) => {
      skippedRef.current.add(id)
      waiterFor(id).resolve()
    },
    [waiterFor]
  )
  const [running, setRunning] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [summary, setSummary] = useState<{
    freedCoins: number
    recoveredPayments: number
    allOk: boolean
    allClear: boolean
  } | null>(null)

  const run = useCallback(async () => {
    setError(null)
    setSummary(null)
    setStatuses({})
    skippedRef.current = new Set()
    waitersRef.current = new Map()
    setRunning(true)
    try {
      const result = await runWalletCheck(
        portsRef.current,
        // Start-of-step is not tracked: activeStep is derived from what has
        // settled, which cannot disagree with the ticks beside it.
        () => {},
        (id: WalletCheckStepId, status: WalletCheckStepStatus) => setStatuses(prev => ({ ...prev, [id]: status })),
        skips
      )
      setSummary({
        freedCoins: result.freedCoins,
        recoveredPayments: result.recoveredPayments,
        allOk: result.allOk,
        allClear: result.allClear
      })
      if (result.allClear) haptics.success()
      else haptics.error()
    } catch {
      setError(t('wallet_check_failed'))
      haptics.error()
    } finally {
      setRunning(false)
    }
  }, [t, skips])

  useEffect(() => {
    void run()
  }, [run])

  // The first step with no status yet is the one in flight: steps settle in
  // order, so this needs no separate "which step started" state to drift from.
  const activeStep = running ? STEPS.find(x => statuses[x.id] === undefined) : undefined
  const doneCopy =
    summary == null || !summary.allOk
      ? null
      : !summary.allClear
        ? // Ran end to end, but something is worth seeing: offline, no backup,
          // no phrase written down. Saying "everything looks good" over an
          // amber row would be the screen contradicting itself. A step that
          // does not apply (no seed, so no backup) is not one of these.
          t('wallet_check_attention')
        : summary.freedCoins === 0 && summary.recoveredPayments === 0
          ? t('wallet_check_ok')
          : t('wallet_check_summary', { freed: summary.freedCoins, recovered: summary.recoveredPayments })
  const couldntCheck = Boolean(summary && !summary.allOk)

  return (
    <View style={{ flex: 1, backgroundColor: colors.backgroundSecondary, paddingTop: insets.top }}>
      <View style={[styles.header, { borderBottomColor: colors.separator }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.headerBack} accessibilityRole="button">
          <View style={[styles.headerBackWell, { backgroundColor: colors.surfaceSunken }]}>
            <ArrowLeft size={16} color={colors.textPrimary} />
          </View>
        </TouchableOpacity>
        <View style={styles.headerBack} />
      </View>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: spacing.lg, paddingTop: spacing.md, paddingBottom: spacing.xxxl }}
      >
        <Text style={[styles.title, { color: colors.textPrimary }]}>{t('check_wallet')}</Text>
        <View style={styles.progressBlock}>
          {/* Every step is listed from the first frame, so the list never
              reflows as it fills and a finished check stays on screen as its
              own evidence. */}
          {STEPS.map((s, i) => {
            const status = statuses[s.id]
            const active = activeStep?.id === s.id
            const reasonKey = status === 'not_applicable' ? NOT_APPLICABLE_REASON[s.id] : undefined
            const muted = status === 'skipped' || status === 'not_applicable' || (status === undefined && !active)
            return (
              <View key={s.id} style={styles.checkRow}>
                <View style={styles.checkIcon}>
                  {active ? (
                    <ActivityIndicator size="small" color={colors.textSecondary} />
                  ) : status === 'ok' ? (
                    <CircleCheck size={20} color={colors.success} />
                  ) : status === 'attention' || status === 'error' ? (
                    <TriangleAlert size={20} color={colors.warning} />
                  ) : status === 'skipped' ? (
                    <CircleMinus size={20} color={colors.textTertiary} />
                  ) : status === 'not_applicable' ? (
                    <CircleSlash size={20} color={colors.textTertiary} />
                  ) : (
                    <Circle size={20} color={colors.textQuaternary} />
                  )}
                </View>
                {/* The label and, for a step that does not apply, the reason under
                    it: one column, so the reason wraps under the label and not
                    beside the tag. */}
                <View style={styles.checkText}>
                  <Text
                    style={[styles.checkLabel, { color: muted ? colors.textTertiary : colors.textPrimary }]}
                    accessibilityLabel={`${t(s.labelKey)}${status === 'ok' ? ' ✓' : ''}`}
                  >
                    {t(s.labelKey)}
                  </Text>
                  {reasonKey && (
                    <Text style={[styles.checkReason, { color: colors.textSecondary }]}>{t(reasonKey)}</Text>
                  )}
                </View>
                {status === 'skipped' && (
                  <Text style={[styles.skippedTag, { color: colors.textTertiary }]}>{t('wallet_check_skipped')}</Text>
                )}
                {status === 'not_applicable' && (
                  <Text style={[styles.skippedTag, { color: colors.textTertiary }]}>
                    {t('wallet_check_not_applicable')}
                  </Text>
                )}
              </View>
            )
          })}
          {/* Where the progress bar used to be. A bar only told the user to
              keep waiting; this lets them stop waiting on the step that is
              holding them up — which, once coins runs last, is the only step
              that ever does. */}
          {activeStep && (
            <TouchableOpacity
              onPress={() => skipCurrent(activeStep.id)}
              style={[styles.skip, { borderColor: colors.separator }]}
              accessibilityRole="button"
              accessibilityLabel={t('wallet_check_skip')}
            >
              <Text style={[styles.retryLabel, { color: colors.accent }]}>{t('wallet_check_skip')}</Text>
            </TouchableOpacity>
          )}
        </View>
        {/* The verdict sits under the list it summarises, not above it: the
            checklist is the evidence, and this is what it adds up to. */}
        {!running && (doneCopy || couldntCheck || error) && (
          <View style={styles.resultBlock}>
            <BalancedText style={[styles.done, styles.centered, { color: colors.textPrimary }]}>
              {couldntCheck ? t('wallet_check_couldnt') : error ? error : doneCopy}
            </BalancedText>
            {couldntCheck && (
              <BalancedText style={[styles.body, styles.centered, { color: colors.textSecondary }]}>
                {t('wallet_check_couldnt_body')}
              </BalancedText>
            )}
            {(couldntCheck || error) && (
              // Outlined, because Done below is filled: two accent-filled
              // full-width buttons would read as equally weighted, and Done is
              // the one that ends the task.
              <TouchableOpacity
                onPress={() => void run()}
                style={[styles.retry, { borderColor: colors.separator }]}
                accessibilityRole="button"
              >
                <Text style={[styles.retryLabel, { color: colors.accent }]}>{t('retry')}</Text>
              </TouchableOpacity>
            )}
            {/* The way out, and the only thing on this screen the user still
                has to do — so it carries the accent and the full width rather
                than competing with Retry as an equal. */}
            <TouchableOpacity
              onPress={() => router.replace('/' as any)}
              style={[styles.doneButton, { backgroundColor: colors.accent }]}
              accessibilityRole="button"
            >
              <Text style={[styles.retryLabel, { color: colors.textOnAccent }]}>{t('done')}</Text>
            </TouchableOpacity>
          </View>
        )}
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
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  headerBack: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center'
  },
  title: {
    ...typography.largeTitle,
    marginBottom: spacing.xl
  },
  progressBlock: {
    gap: spacing.sm
  },
  checkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.sm
  },
  checkIcon: {
    width: 22,
    height: 22,
    alignItems: 'center',
    justifyContent: 'center'
  },
  checkText: {
    flex: 1,
    gap: 2
  },
  checkLabel: {
    ...typography.body
  },
  checkReason: {
    ...typography.footnote
  },
  skip: {
    alignSelf: 'stretch',
    marginTop: spacing.md,
    minHeight: 44,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center'
  },
  skippedTag: {
    ...typography.footnote
  },
  done: {
    ...typography.title3
  },
  body: {
    ...typography.body
  },
  resultBlock: {
    gap: spacing.lg,
    alignItems: 'center',
    marginTop: spacing.xxl
  },
  centered: {
    textAlign: 'center'
  },
  doneButton: {
    alignSelf: 'stretch',
    minHeight: 50,
    paddingHorizontal: spacing.lg,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center'
  },
  retry: {
    alignSelf: 'stretch',
    borderWidth: StyleSheet.hairlineWidth,
    minHeight: 44,
    paddingHorizontal: spacing.lg,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center'
  },
  retryLabel: {
    ...typography.headline
  }
})
