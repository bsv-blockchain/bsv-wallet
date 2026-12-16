/**
 * vaultErrorCopy is the ONLY place a VaultErrorCode becomes words. Every code
 * in the union must resolve to a real key (never the raw key, never a string
 * with `{{placeholders}}` left in it), and copy that names keys or amounts
 * must degrade to param-free copy when the caller has nothing to name.
 */
const mockT = (k: string, o?: Record<string, unknown>) => (o && Object.keys(o).length ? `${k}:${JSON.stringify(o)}` : k)

// `mockT` is referenced lazily (inside an arrow) so the hoisted factory never
// touches it before the `const` above has initialised.
jest.mock('@bsv/expo-wallet-toolbox', () => ({
  i18n: { t: (k: string, o?: Record<string, unknown>) => mockT(k, o) }
}))

import { vaultErrorCopy, RETRYABLE_VAULT_ERRORS } from '../../ui/components/vault/vaultErrorCopy'
import type { VaultErrorCode } from '../../core/services/vault/types'

const ALL_CODES: VaultErrorCode[] = [
  'unsupported-platform',
  'no-key',
  'wrong-key',
  'pin-required',
  'pin-invalid',
  'pin-locked',
  'puk-invalid',
  'puk-locked',
  'touch-timeout',
  'key-removed-mid-op',
  'ceremony-active',
  'scope-changed',
  'mgmt-key-custom',
  'attestation-invalid',
  'slot-occupied',
  'slot-invalid',
  'no-free-vault-slot',
  'enrollment-partial',
  'template-invalid',
  'serial-mismatch',
  'user-cancelled',
  'not-enrolled',
  'driver-unavailable',
  'vault-empty',
  'amount-exceeds-balance',
  'below-dust',
  'no-transaction',
  'nfc-lost',
  'too-many-inputs',
  'requires-online',
  'not-released',
  'not-on-mainnet',
  'backup-off',
  'not-enough-keys',
  'key-already-enrolled',
  'key-not-adopted',
  'too-many-keys',
  'too-many-active-keys',
  'last-keys',
  'relock-required',
  'action-pending',
  'key-not-committed',
  'key-cannot-cover',
  'too-small-to-relock',
  'bad-version',
  'lookup-unknown',
  'keys-unproven',
  'not-enough-proven-keys',
  'chain-check-required',
  'no-mnemonic',
  'otp-no-enrollment',
  'otp-slot-protected',
  'otp-verify-failed',
  'otp-bad-challenge',
  'pqc-check-mismatch',
  'pqc-pool-empty',
  'pqc-not-enrolled',
  'pqc-exists',
  'pqc-foreign-output',
  'pqc-funds-at-risk'
]

describe('vaultErrorCopy', () => {
  test('every code resolves to a vault_err_* key, never the generic fallback', () => {
    for (const code of ALL_CODES) {
      const params = {
        nickname: 'Desk · 12 340 001',
        names: 'Desk · 12 340 001, Safe · 12 340 002',
        otherNames: 'Safe · 12 340 002',
        tappedName: 'Safe · 12 340 002',
        chosenName: 'Desk · 12 340 001',
        reachable: '40,000 satoshis',
        total: '100,000 satoshis',
        count: 2
      }
      const copy = vaultErrorCopy(code, params)
      expect(copy.startsWith('vault_err_')).toBe(true)
      expect(copy).not.toBe('vault_err_generic')
      expect(copy).not.toMatch(/{{/)
    }
  })

  test('every code has copy in every locale, and setup copy does not promise the my.yubico.com link goes away', async () => {
    // The translations module logs its language detection while it loads and
    // once more when i18n has initialised.
    const quiet = [jest.spyOn(console, 'log'), jest.spyOn(console, 'warn')].map(spy => spy.mockImplementation(() => {}))
    try {
      const { resources } = jest.requireActual('../../core/i18n/translations')
      for (const [locale, { translation }] of Object.entries(resources) as [
        string,
        { translation: Record<string, string> }
      ][]) {
        for (const code of ALL_CODES) {
          const key = `vault_err_${code.replace(/-/g, '_')}`
          expect([locale, key, typeof translation[key]]).toEqual([locale, key, 'string'])
          expect(translation[key].length).toBeGreaterThan(0)
          if (/^vault_err_(otp|pqc)_/.test(key)) expect(translation[key]).not.toMatch(/yubico\.com/i)
        }
      }
      await new Promise(resolve => setTimeout(resolve, 50))
    } finally {
      quiet.forEach(spy => spy.mockRestore())
    }
  })

  test('undefined and unknown codes fall back to the generic line', () => {
    expect(vaultErrorCopy(undefined)).toBe('vault_err_generic')
    expect(vaultErrorCopy('seal-corrupt' as unknown as VaultErrorCode)).toBe('vault_err_generic')
  })

  test('plain codes use the code-derived key (aliases from the old ERROR_COPY are gone)', () => {
    expect(vaultErrorCopy('key-removed-mid-op')).toBe('vault_err_key_removed_mid_op')
    expect(vaultErrorCopy('driver-unavailable')).toBe('vault_err_driver_unavailable')
    expect(vaultErrorCopy('mgmt-key-custom')).toBe('vault_err_mgmt_key_custom')
    expect(vaultErrorCopy('attestation-invalid')).toBe('vault_err_attestation_invalid')
    expect(vaultErrorCopy('pin-required')).toBe('vault_err_pin_required')
    expect(vaultErrorCopy('puk-locked')).toBe('vault_err_puk_locked')
    expect(vaultErrorCopy('ceremony-active')).toBe('vault_err_ceremony_active')
    expect(vaultErrorCopy('scope-changed')).toBe('vault_err_scope_changed')
    expect(vaultErrorCopy('enrollment-partial')).toBe('vault_err_enrollment_partial')
    expect(vaultErrorCopy('key-not-adopted')).toBe('vault_err_key_not_adopted')
    expect(vaultErrorCopy('not-released')).toBe('vault_err_not_released')
    // Distinct from not-released on purpose: vault_err_not_released says the
    // BUILD is off, which is false for a released build on testnet and hides
    // the one thing the user can act on.
    expect(vaultErrorCopy('not-on-mainnet')).toBe('vault_err_not_on_mainnet')
    expect(vaultErrorCopy('not-on-mainnet')).not.toBe(vaultErrorCopy('not-released'))
    expect(vaultErrorCopy('backup-off')).toBe('vault_err_backup_off')
    expect(vaultErrorCopy('bad-version')).toBe('vault_err_bad_version')
  })

  test('serial-mismatch names the tapped and chosen keys when both are known', () => {
    expect(vaultErrorCopy('serial-mismatch', { tappedName: 'Safe · 12 340 002', chosenName: 'Desk · 12 340 001' })).toBe(
      'vault_err_serial_mismatch_chosen:{"tappedName":"Safe · 12 340 002","chosenName":"Desk · 12 340 001"}'
    )
  })

  test('serial-mismatch lists the vault keys when only their names are known', () => {
    expect(vaultErrorCopy('serial-mismatch', { names: 'Desk · 12 340 001, Safe · 12 340 002' })).toBe(
      'vault_err_serial_mismatch:{"names":"Desk · 12 340 001, Safe · 12 340 002"}'
    )
  })

  test('serial-mismatch with no names degrades to the plain wrong-key line', () => {
    expect(vaultErrorCopy('serial-mismatch')).toBe('vault_err_wrong_key')
  })

  test('key-already-enrolled names the duplicate, or says nothing specific without a name', () => {
    expect(vaultErrorCopy('key-already-enrolled', { nickname: 'Desk' })).toBe(
      'vault_err_key_already_enrolled:{"nickname":"Desk"}'
    )
    expect(vaultErrorCopy('key-already-enrolled')).toBe('vault_err_generic')
  })

  test('key-cannot-cover needs all four params, else falls back to amount-exceeds-balance', () => {
    expect(
      vaultErrorCopy('key-cannot-cover', {
        nickname: 'Desk · 12 340 001',
        reachable: '40,000 satoshis',
        total: '100,000 satoshis',
        otherNames: 'Safe · 12 340 002'
      })
    ).toBe(
      'vault_err_key_cannot_cover:{"nickname":"Desk · 12 340 001","reachable":"40,000 satoshis","total":"100,000 satoshis","otherNames":"Safe · 12 340 002"}'
    )
    expect(vaultErrorCopy('key-cannot-cover', { nickname: 'Desk · 12 340 001' })).toBe('vault_err_amount_exceeds_balance')
  })

  test('key-not-committed needs the nickname', () => {
    expect(vaultErrorCopy('key-not-committed', { nickname: 'Desk · 12 340 001' })).toBe(
      'vault_err_key_not_committed:{"nickname":"Desk · 12 340 001"}'
    )
    expect(vaultErrorCopy('key-not-committed')).toBe('vault_err_generic')
  })

  test('pin-invalid appends the attempts-left line when a count is given', () => {
    expect(vaultErrorCopy('pin-invalid', { count: 2 })).toBe('vault_err_pin_invalid vault_pin_retries:{"count":2}')
    expect(vaultErrorCopy('pin-invalid')).toBe('vault_err_pin_invalid')
  })

  test('puk-invalid appends the attempts-left line when a count is given', () => {
    expect(vaultErrorCopy('puk-invalid', { count: 1 })).toBe('vault_err_puk_invalid vault_pin_retries:{"count":1}')
    expect(vaultErrorCopy('puk-invalid')).toBe('vault_err_puk_invalid')
  })

  test('the retryable set is exactly the two tap-again codes', () => {
    expect([...RETRYABLE_VAULT_ERRORS].sort()).toEqual(['nfc-lost', 'touch-timeout'])
  })

  test('every retryable UI code is in the ceremony retry set (no dead Retry button)', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../../core/services/vault/ceremony.ts'),
      'utf8'
    )
    const m = src.match(/RETRYABLE_TAP_ERRORS = new Set\(\[([^\]]*)\]\)/)
    expect(m).not.toBeNull()
    const ceremony = (m![1].match(/'([^']+)'/g) ?? []).map((x: string) => x.slice(1, -1))
    for (const c of RETRYABLE_VAULT_ERRORS) expect(ceremony).toContain(c)
  })
})
