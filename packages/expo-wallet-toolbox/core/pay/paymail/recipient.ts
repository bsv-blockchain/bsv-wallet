/**
 * A typed paymail recipient: parse it, decide where it is looked up, and name
 * the outcome of a paymail send as translation keys.
 *
 * Ported from BSV Wallet's own send screen (`src/pay/paymailRecipient.ts`), so
 * every screen that uses `useRecipientInput` shares one rule. Pure: no wallet,
 * no network, no i18n instance. The words live in `core/i18n/translations.tsx`
 * under the `paymail_*` keys; the caller translates the key it gets back.
 */

const LOCAL_RE = /^[a-z0-9][a-z0-9._+-]{0,63}$/
const LABEL_RE = /^[a-z0-9-]+$/
const TLD_RE = /^[a-z]{2,}$/

/** Strict: the exact text `local@domain`, lower case, nothing else. */
export function isPaymailAddress(text: string): boolean {
  if (typeof text !== 'string' || text.length > 254) return false
  const parts = text.split('@')
  if (parts.length !== 2) return false
  const [local, domain] = parts
  if (!LOCAL_RE.test(local)) return false
  const labels = domain.split('.')
  if (labels.length < 2) return false
  if (!labels.every(l => LABEL_RE.test(l))) return false
  return TLD_RE.test(labels[labels.length - 1])
}

/** For typed input: trim, lower-case, drop one leading `@`, then validate. */
export function parsePaymailInput(text: string): { paymail: string; domain: string } | null {
  if (typeof text !== 'string') return null
  let t = text.trim().toLowerCase()
  if (t.startsWith('@')) t = t.slice(1)
  if (!isPaymailAddress(t)) return null
  return { paymail: t, domain: t.slice(t.indexOf('@') + 1) }
}

/**
 * The wallet's own handle domains: the configured registry domain for this
 * network, when there is one. A complete address on one of these is a handle,
 * and the handle registry answers it.
 */
export function ownPaymailDomains(registryDomain?: string | null): string[] {
  const d = registryDomain?.trim().toLowerCase()
  return d ? [d] : []
}

/**
 * The paymail a typed text names on a domain that is not the wallet's own, or
 * null. Only such an address goes to the domain check (`classifyPaymailDomainDetailed`).
 */
export function foreignPaymail(
  text: string,
  ownDomains: readonly string[]
): { paymail: string; domain: string } | null {
  const parsed = parsePaymailInput(text)
  if (!parsed) return null
  return ownDomains.some(own => own.toLowerCase() === parsed.domain) ? null : parsed
}

/**
 * Where free text that `classifyRecipientInput` calls `search` is looked up.
 *
 * - `registry`: `@name`, a bare name, or an address on the wallet's own
 *   domain, complete or still typed (a prefix of the own domain). The handle
 *   registry searches it.
 * - `paymail`: a complete `name@domain` on any other domain. The domain check
 *   decides it first. The registry is asked only when the check says the
 *   domain is a PeerPay registry (`peerpay`). A legacy domain such as
 *   HandCash has no registry, and a search there throws.
 * - `none`: an address on another domain that is not complete yet, such as
 *   `deggen@handcash.i`. Nothing is asked until it is complete: the registry
 *   client reads `handcash.i` as a domain and throws "no registry" for it.
 */
export type RecipientSearchRoute = 'registry' | 'paymail' | 'none'

export function recipientSearchRoute(text: string, ownDomains: readonly string[]): RecipientSearchRoute {
  if (foreignPaymail(text, ownDomains)) return 'paymail'
  let t = typeof text === 'string' ? text.trim().toLowerCase() : ''
  if (t.startsWith('@')) t = t.slice(1)
  const at = t.indexOf('@')
  if (at < 0) return 'registry'
  const typed = t.slice(at + 1)
  return ownDomains.some(own => own.toLowerCase().startsWith(typed)) ? 'registry' : 'none'
}

/** The domain check's answer for a typed paymail, as the screen shows it. */
export type PaymailCheck =
  | { state: 'idle' }
  | { state: 'checking'; paymail: string }
  | { state: 'peerpay'; paymail: string }
  | { state: 'legacy'; paymail: string }
  | { state: 'unsupported'; paymail: string; reason: 'unsecured' | 'no_capabilities' }
  | { state: 'failed'; paymail: string }

/** The sentence for a check that cannot be paid. A translation key. */
export function paymailCheckCopyKey(check: PaymailCheck): string | null {
  if (check.state === 'failed') return 'paymail_unreachable_address'
  if (check.state !== 'unsupported') return null
  return check.reason === 'unsecured' ? 'paymail_unsecured' : 'paymail_no_capabilities'
}

const NOT_SENT_KEYS: Record<string, string> = {
  send_all_unsupported: 'paymail_not_sent_send_all_unsupported',
  invalid_paymail: 'paymail_not_sent_invalid_paymail',
  unsupported: 'paymail_no_capabilities',
  unreachable: 'paymail_not_sent_unreachable',
  refused: 'paymail_not_sent_refused',
  invalid_destination: 'paymail_not_sent_invalid_destination',
  mint_failed: 'paymail_not_sent_mint_failed',
  invalid_amount: 'paymail_not_sent_invalid_amount',
  recipient_refused: 'paymail_not_sent_recipient_refused'
}

const MAYBE_SENT_KEYS: Record<string, string> = {
  no_answer: 'paymail_maybe_sent_unclear',
  unreadable_receipt: 'paymail_maybe_sent_unclear',
  status_unavailable: 'paymail_maybe_sent_unclear',
  already_delivered: 'paymail_maybe_sent_already_delivered',
  abort_failed: 'paymail_maybe_sent_abort_failed'
}

const has = (o: Record<string, string>, k: string) => Object.prototype.hasOwnProperty.call(o, k)

/**
 * What a failed `sendViaPaymail` means for the payer. Read by shape (`kind`,
 * `code`), so a `PaymailSendError` from another copy of the package maps too.
 *
 * `maybeSent`: the payment may be with the payee. The screen must block a
 * second payment to the same paymail; the outbox row is retried or cancelled
 * from the Outgoing list. `refused`: nothing was sent. Otherwise `message` is
 * the error's own text, or null when it has none (show the fallback key).
 */
export function paymailFailureOutcome(error: unknown): {
  key: string
  message?: string
  refused?: boolean
  maybeSent?: boolean
} {
  const e =
    error !== null && typeof error === 'object'
      ? (error as { kind?: unknown; code?: unknown; message?: unknown })
      : null
  const kind = e?.kind
  const code = typeof e?.code === 'string' ? e.code : ''
  if (kind === 'maybe_sent' || kind === 'abort_failed') {
    return { key: has(MAYBE_SENT_KEYS, code) ? MAYBE_SENT_KEYS[code] : 'paymail_maybe_sent_generic', maybeSent: true }
  }
  if (kind === 'not_sent' || kind === 'refused') {
    return { key: has(NOT_SENT_KEYS, code) ? NOT_SENT_KEYS[code] : 'paymail_not_sent_fallback', refused: true }
  }
  const message = typeof e?.message === 'string' && e.message.length > 0 ? e.message : undefined
  return { key: 'paymail_not_sent_fallback', ...(message ? { message } : {}) }
}
