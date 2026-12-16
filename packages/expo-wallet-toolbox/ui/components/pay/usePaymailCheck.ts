/**
 * The domain check for a typed paymail, and the tools it shares with the
 * paymail rail.
 *
 * Ported from BSV Wallet (`src/pay/usePaymailCheck.ts`, `src/pay/usePaymailTools.ts`).
 * One registry resolver and one legacy paymail client per network: the check
 * and `sendViaPaymail` share the resolver's cache, so a domain is classified once.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  classifyPaymailDomainDetailed,
  createLegacyPaymailClient,
  createRegistryResolver,
  foreignPaymail,
  getHandleRegistryConfig,
  ownPaymailDomains,
  type AppChain,
  type LegacyPaymailClient,
  type PaymailCheck,
  type RegistryResolver
} from '@bsv/expo-wallet-toolbox'

export type { PaymailCheck }

export interface PaymailTools {
  resolver: Pick<RegistryResolver, 'discoverCapabilities' | 'clearCache'>
  client: LegacyPaymailClient
  /** The wallet's own handle domains. A complete address on one of these goes to the registry, not the check. */
  own: readonly string[]
}

/** The resolver, client and own domains for `network`, from the host's handle registry config. */
export function usePaymailTools(network: AppChain | undefined): PaymailTools {
  // Two strings, not the config object: the getter builds a new object on every call.
  const registry = network ? getHandleRegistryConfig(network) : undefined
  const domain = registry?.domain
  const url = registry?.url
  return useMemo(() => {
    const resolver = createRegistryResolver(domain && url ? { pinned: { domain, url } } : {})
    const client = createLegacyPaymailClient({ resolver })
    return { resolver, client, own: ownPaymailDomains(domain) }
  }, [domain, url])
}

type Answer =
  | { kind: 'peerpay' }
  | { kind: 'legacy' }
  | { kind: 'unsupported'; reason: 'unsecured' | 'no_capabilities' }
  | { kind: 'failed' }

/** Wait this long after the last keystroke, so a half-typed domain is never asked. */
export const PAYMAIL_CHECK_DEBOUNCE_MS = 400

/**
 * Classifies the domain of a complete typed `name@domain` on a domain that is
 * not the wallet's own. Anything else is `idle`. The answer is keyed by the
 * domain, so an answer for an earlier domain is never shown for a new one.
 */
export function usePaymailCheck(query: string, tools: PaymailTools): { check: PaymailCheck; retry: () => void } {
  const { resolver, own } = tools
  // By content: a host may build `own` anew on every render.
  const ownKey = own.join(' ')
  const parsed = useMemo(() => foreignPaymail(query, ownKey ? ownKey.split(' ') : []), [query, ownKey])
  const domain = parsed?.domain ?? null

  const [answer, setAnswer] = useState<{ domain: string; value: Answer } | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const requestId = useRef(0)
  const immediate = useRef(false)

  useEffect(() => {
    if (!domain) return
    const id = ++requestId.current
    const run = async () => {
      let value: Answer
      try {
        value = (await classifyPaymailDomainDetailed(
          { resolver, ownDomains: ownKey ? ownKey.split(' ') : [] },
          domain
        )) as Answer
      } catch {
        value = { kind: 'failed' }
      }
      if (id === requestId.current) setAnswer({ domain, value })
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    if (immediate.current) {
      immediate.current = false
      void run()
    } else {
      timer = setTimeout(() => void run(), PAYMAIL_CHECK_DEBOUNCE_MS)
    }
    return () => {
      if (timer) clearTimeout(timer)
      // A newer query (or unmount) makes any pending answer stale.
      requestId.current++
    }
  }, [domain, retryCount, resolver, ownKey])

  const retry = useCallback(() => {
    if (!domain) return
    resolver.clearCache(domain)
    immediate.current = true
    setAnswer(null)
    setRetryCount(n => n + 1)
  }, [domain, resolver])

  let check: PaymailCheck = { state: 'idle' }
  if (parsed) {
    const paymail = parsed.paymail
    const value = answer && answer.domain === parsed.domain ? answer.value : null
    if (!value) check = { state: 'checking', paymail }
    else if (value.kind === 'unsupported') check = { state: 'unsupported', paymail, reason: value.reason }
    else check = { state: value.kind, paymail }
  }
  return { check, retry }
}
