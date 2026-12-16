import {
  foreignPaymail,
  isPaymailAddress,
  ownPaymailDomains,
  parsePaymailInput,
  paymailCheckCopyKey,
  paymailFailureOutcome,
  recipientSearchRoute
} from '../../core/pay/paymail/recipient'
import { PaymailSendError } from '../../core/pay/rails/paymail'
import { resources } from '../../core/i18n/translations'

const OWN = ['bitcoinsv.com']

describe('parsePaymailInput', () => {
  it('trims, lower-cases and drops one leading @', () => {
    expect(parsePaymailInput('  @Deggen@HandCash.io ')).toEqual({
      paymail: 'deggen@handcash.io',
      domain: 'handcash.io'
    })
  })

  it.each(['deggen', '@deggen', 'deggen@', 'deggen@handcash', 'deggen@handcash.i', 'a@b@c.io', 'dég@handcash.io'])(
    'is null for %s',
    text => {
      expect(parsePaymailInput(text)).toBeNull()
    }
  )

  it('accepts only the exact lower-case form in isPaymailAddress', () => {
    expect(isPaymailAddress('deggen@handcash.io')).toBe(true)
    expect(isPaymailAddress('Deggen@handcash.io')).toBe(false)
  })
})

describe('ownPaymailDomains', () => {
  it('is the registry domain, lower case, or nothing', () => {
    expect(ownPaymailDomains('BitcoinSV.com')).toEqual(['bitcoinsv.com'])
    expect(ownPaymailDomains(undefined)).toEqual([])
    expect(ownPaymailDomains('  ')).toEqual([])
  })
})

describe('foreignPaymail', () => {
  it('names a complete address on another domain', () => {
    expect(foreignPaymail('deggen@handcash.io', OWN)).toEqual({ paymail: 'deggen@handcash.io', domain: 'handcash.io' })
  })

  it('is null for an address on the own domain', () => {
    expect(foreignPaymail('deggen@BitcoinSV.com', OWN)).toBeNull()
  })
})

describe('recipientSearchRoute', () => {
  it.each([
    ['a full paymail on the own domain', 'deggen@bitcoinsv.com', 'registry'],
    ['an own-domain address still typed', 'deggen@bitcoin', 'registry'],
    ['an address with no domain yet', 'deggen@', 'registry'],
    ['@name', '@deggen', 'registry'],
    ['a bare name', 'deggen', 'registry'],
    ['a full paymail on a foreign domain', 'deggen@handcash.io', 'paymail'],
    ['a foreign paymail with a leading @', '@deggen@handcash.io', 'paymail'],
    ['a foreign domain still typed', 'deggen@handcash.i', 'none'],
    ['a foreign domain with no dot yet', 'deggen@handcash', 'none']
  ])('%s goes to %s', (_name, text, route) => {
    expect(recipientSearchRoute(text, OWN)).toBe(route)
  })

  it('sends every complete address to the check when no registry is configured', () => {
    expect(recipientSearchRoute('deggen@bitcoinsv.com', [])).toBe('paymail')
    expect(recipientSearchRoute('deggen', [])).toBe('registry')
  })
})

describe('paymailCheckCopyKey', () => {
  it('names why an address cannot be paid, and nothing otherwise', () => {
    expect(paymailCheckCopyKey({ state: 'failed', paymail: 'a@b.io' })).toBe('paymail_unreachable_address')
    expect(paymailCheckCopyKey({ state: 'unsupported', paymail: 'a@b.io', reason: 'unsecured' })).toBe(
      'paymail_unsecured'
    )
    expect(paymailCheckCopyKey({ state: 'unsupported', paymail: 'a@b.io', reason: 'no_capabilities' })).toBe(
      'paymail_no_capabilities'
    )
    expect(paymailCheckCopyKey({ state: 'legacy', paymail: 'a@b.io' })).toBeNull()
    expect(paymailCheckCopyKey({ state: 'checking', paymail: 'a@b.io' })).toBeNull()
    expect(paymailCheckCopyKey({ state: 'idle' })).toBeNull()
  })
})

describe('paymailFailureOutcome', () => {
  it('holds the paymail for every maybe-sent failure', () => {
    expect(paymailFailureOutcome(new PaymailSendError('maybe_sent', 'x', 'no_answer'))).toEqual({
      key: 'paymail_maybe_sent_unclear',
      maybeSent: true
    })
    expect(paymailFailureOutcome(new PaymailSendError('abort_failed', 'x', 'abort_failed'))).toEqual({
      key: 'paymail_maybe_sent_abort_failed',
      maybeSent: true
    })
    expect(paymailFailureOutcome(new PaymailSendError('maybe_sent', 'x', 'something_new'))).toEqual({
      key: 'paymail_maybe_sent_generic',
      maybeSent: true
    })
  })

  it('says nothing was sent for a refusal, by code', () => {
    expect(paymailFailureOutcome(new PaymailSendError('not_sent', 'x', 'unreachable'))).toEqual({
      key: 'paymail_not_sent_unreachable',
      refused: true
    })
    expect(paymailFailureOutcome(new PaymailSendError('refused', 'x', 'recipient_refused'))).toEqual({
      key: 'paymail_not_sent_recipient_refused',
      refused: true
    })
    expect(paymailFailureOutcome({ kind: 'not_sent', code: 'toString' })).toEqual({
      key: 'paymail_not_sent_fallback',
      refused: true
    })
  })

  it('keeps the message of an error it does not know', () => {
    expect(paymailFailureOutcome(new Error('disk full'))).toEqual({
      key: 'paymail_not_sent_fallback',
      message: 'disk full'
    })
    expect(paymailFailureOutcome(null)).toEqual({ key: 'paymail_not_sent_fallback' })
  })

  it('maps only to keys that every locale has', () => {
    const keys = new Set<string>()
    for (const [kind, codes] of [
      [
        'maybe_sent',
        ['no_answer', 'unreadable_receipt', 'status_unavailable', 'already_delivered', 'abort_failed', 'x']
      ],
      [
        'not_sent',
        [
          'send_all_unsupported',
          'invalid_paymail',
          'unsupported',
          'unreachable',
          'refused',
          'invalid_destination',
          'mint_failed',
          'invalid_amount',
          'recipient_refused',
          'x'
        ]
      ]
    ] as const) {
      for (const code of codes) keys.add(paymailFailureOutcome({ kind, code }).key)
    }
    for (const [lang, bundle] of Object.entries(resources)) {
      const translation = bundle.translation as Record<string, string>
      for (const key of keys) expect([lang, key, typeof translation[key]]).toEqual([lang, key, 'string'])
    }
  })
})
