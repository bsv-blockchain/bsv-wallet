/**
 * A paymail typed into the universal send form: the domain check, the
 * registry gate, the legacy rail and the held-payment protection.
 * The mock setup follows universalSend.test.tsx.
 */
jest.mock('expo-haptics', () => ({
  selectionAsync: jest.fn(() => Promise.resolve()),
  impactAsync: jest.fn(() => Promise.resolve()),
  notificationAsync: jest.fn(() => Promise.resolve()),
  ImpactFeedbackStyle: { Light: 'light', Medium: 'medium', Heavy: 'heavy' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' }
}))
jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }))
jest.mock('expo-local-authentication', () => require('../__mocks__/localAuthFake').fake)
jest.mock('expo-secure-store', () => require('../__mocks__/secureStoreFake').fake)
jest.mock('expo-status-bar', () => ({ StatusBar: 'StatusBar' }))
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  SafeAreaProvider: ({ children }: { children: React.ReactNode }) => children
}))
jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} }
}))
const mockRouterPush = jest.fn()
jest.mock('expo-router', () => ({
  router: { push: mockRouterPush, back: jest.fn(), replace: jest.fn(), dismissTo: jest.fn(), canGoBack: () => true },
  useLocalSearchParams: () => ({}),
  useFocusEffect: () => {}
}))
jest.mock('../../ui/components/QRScanner', () => 'QRScanner')
jest.mock('../../ui/screens/WalletCheckScreen', () => ({ promptCheckWallet: jest.fn() }))
jest.mock('../../ui/components/pay/AvailableBalance', () => {
  const { Text } = require('react-native')
  return { __esModule: true, default: () => <Text testID="available-balance">balance</Text> }
})
jest.mock('../../ui/components/wallet/AmountInput', () => {
  const { TextInput } = require('react-native')
  return {
    __esModule: true,
    SEND_MAX_VALUE: '2099999999999999',
    AmountInput: ({ value, onChangeText }: { value: string; onChangeText: (v: string) => void }) => (
      <TextInput testID="amount-input" value={value} onChangeText={onChangeText} />
    )
  }
})
type MockStorage = { getKeyValue: (k: string) => Promise<string | undefined>; setKeyValue: () => Promise<void> }
let mockStorage: MockStorage | undefined
let mockManagers: { permissionsManager: unknown } | null = null
const mockRegistrySearch = jest.fn()
jest.mock('../../core/identity/handleRegistry/client', () => ({
  createHandleRegistryClient: () => ({ domain: 'deggen.com', search: mockRegistrySearch })
}))
jest.mock('../../ui/hooks/useContactsStore', () => ({ useContactsStore: () => null }))
jest.mock('../../ui/resolveIdentity', () => ({
  ...jest.requireActual('../../ui/resolveIdentity'),
  searchIdentities: jest.fn(async () => [])
}))
/** The domain check's network call: what each domain's capability map says. */
const mockDiscover = jest.fn()
const mockPaymailClient = { name: 'legacy-paymail-client' }
const mockSendViaPaymail = jest.fn()
const mockCancelPaymail = jest.fn()
jest.mock('../../core/pay/rails/paymail', () => ({
  ...jest.requireActual('../../core/pay/rails/paymail'),
  sendViaPaymail: (...args: unknown[]) => mockSendViaPaymail(...args),
  cancelPaymailPayment: (...args: unknown[]) => mockCancelPaymail(...args)
}))
const mockShowAlert = jest.fn()
jest.mock('../../ui/components/ui/AlertCard', () => ({
  ...jest.requireActual('../../ui/components/ui/AlertCard'),
  showAlert: (...args: unknown[]) => mockShowAlert(...args)
}))
jest.mock('@bsv/expo-wallet-toolbox', () => ({
  ...jest.requireActual('@bsv/expo-wallet-toolbox'),
  useWallet: () => ({
    managers: mockManagers,
    adminOriginator: 'admin.com',
    storage: mockStorage,
    walletUserId: 1,
    selectedNetwork: 'test'
  }),
  useWalletManagers: () => ({ managers: mockManagers, adminOriginator: 'admin.com', storage: mockStorage }),
  createRegistryResolver: () => ({ discoverCapabilities: mockDiscover, clearCache: jest.fn() }),
  createLegacyPaymailClient: () => mockPaymailClient,
  listPendingResendRequests: jest.fn(async () => ({ pending: [] }))
}))

import React from 'react'
import { act, fireEvent, render, waitFor } from '@testing-library/react-native'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { configureToolbox, resetToolboxConfig, ThemeProvider } from '@bsv/expo-wallet-toolbox'
import UniversalSend, { type UniversalSendHandle } from '../../ui/components/pay/UniversalSend'
import { PaymailSendError } from '../../core/pay/rails/paymail'

const PAYMAIL = 'deggen@handcash.io'
const LEGACY_CAPS = {
  '2a40af698840': 'https://cloud.handcash.io/api/bsvalias/p2p-payment-destination/{alias}@{domain.tld}',
  '5c55a7fdb7bb': 'https://cloud.handcash.io/api/bsvalias/beef/{alias}@{domain.tld}'
}
const PEERPAY_CAPS = { '0ace65da5987': 'https://registry.other.example/api/handle/{query}' }
const OTHER_KEY = '03' + 'ab'.repeat(32)

/** Outbox rows, readable and replaceable while the form is mounted. */
let rows: unknown[] = []
const storage = (): MockStorage => ({
  getKeyValue: async (k: string) => (k === 'peerpay_outbox' ? JSON.stringify(rows) : undefined),
  setKeyValue: async () => {}
})
const paymailRow = (over: Record<string, unknown> = {}) => ({
  kind: 'paymail',
  id: 'pm_1',
  createdAt: new Date().toISOString(),
  status: 'unsent',
  txid: 'ab'.repeat(32),
  paymail: PAYMAIL,
  endpoint: 'https://cloud.handcash.io/beef',
  paymailReference: 'ref',
  beefHex: '00',
  satoshis: 500,
  ...over
})

let sendRef: React.RefObject<UniversalSendHandle | null>
const draw = () => {
  sendRef = React.createRef<UniversalSendHandle>()
  return render(
    <ThemeProvider>
      <UniversalSend ref={sendRef} onNearbySession={jest.fn()} />
    </ThemeProvider>
  )
}
const pressBack = () => {
  act(() => {
    sendRef.current?.back()
  })
}
const type = (s: ReturnType<typeof draw>, text: string) =>
  fireEvent.changeText(s.getByPlaceholderText('recipient_placeholder'), text)
/** Past the 400 ms debounces of the check and the registry. */
const waitPastDebounce = async () => {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 450))
  })
}
/** From "who" with a resolved recipient to the review step, 500 sats. */
const toReview = async (s: ReturnType<typeof draw>) => {
  await waitFor(() => expect(s.getByText('pay_step_continue')).toBeTruthy())
  fireEvent.press(s.getByText('pay_step_continue'))
  fireEvent.changeText(s.getByTestId('amount-input'), '500')
  fireEvent.press(s.getByText('pay_step_continue'))
  await waitFor(() => expect(s.getByLabelText('send')).toBeTruthy())
}

describe('UniversalSend — paymail', () => {
  let errorSpy: jest.SpyInstance
  beforeEach(async () => {
    rows = []
    mockStorage = storage()
    mockManagers = { permissionsManager: {} }
    mockRegistrySearch.mockReset()
    mockRegistrySearch.mockResolvedValue([])
    mockDiscover.mockReset()
    mockDiscover.mockImplementation(async (domain: string) =>
      domain === 'handcash.io'
        ? { kind: 'ok', origin: 'https://cloud.handcash.io', capabilities: LEGACY_CAPS }
        : { kind: 'ok', origin: `https://${domain}`, capabilities: PEERPAY_CAPS }
    )
    mockSendViaPaymail.mockReset()
    mockCancelPaymail.mockReset()
    mockShowAlert.mockReset()
    mockSendViaPaymail.mockResolvedValue({
      outboxId: 'pm_1',
      txid: 'ab'.repeat(32),
      satoshis: 500,
      broadcastPending: false
    })
    resetToolboxConfig()
    configureToolbox({
      backupUrl: null,
      handleRegistry: { test: { domain: 'deggen.com', url: 'https://registry.example' } }
    })
    await AsyncStorage.clear()
    errorSpy = jest.spyOn(console, 'error')
  })
  afterEach(() => {
    errorSpy.mockRestore()
    resetToolboxConfig()
  })

  it('never asks the registry for an address on a legacy domain, so no outage banner', async () => {
    // What the real client does for a domain with no registry (client.ts).
    mockRegistrySearch.mockRejectedValue(new Error('handleRegistry: no registry for handcash.io'))
    const s = draw()
    // Half-typed first: `handcash.i` passes the registry's domain rule too.
    type(s, 'deggen@handcash.i')
    await waitPastDebounce()
    type(s, PAYMAIL)
    await waitFor(() => expect(s.getByTestId('pay-recipient-paymail')).toBeTruthy())
    await waitPastDebounce()
    expect(mockRegistrySearch).not.toHaveBeenCalled()
    expect(s.queryByText('identity_search_unavailable')).toBeNull()
    expect(errorSpy).not.toHaveBeenCalledWith('Handle registry search error:', expect.anything())
    expect(mockDiscover).toHaveBeenCalledWith('handcash.io')
  })

  it('says it is checking, then why an address cannot be paid, with a retry when the domain did not answer', async () => {
    mockDiscover.mockResolvedValue({ kind: 'failed' })
    const s = draw()
    type(s, 'a@nowhere.example')
    expect(s.getByText('paymail_checking')).toBeTruthy()
    await waitFor(() => expect(s.getByText('paymail_unreachable_address')).toBeTruthy())
    expect(s.queryByText('pay_step_continue')).toBeNull()
    mockDiscover.mockResolvedValue({ kind: 'unsecured' })
    fireEvent.press(s.getByText('paymail_try_again'))
    await waitFor(() => expect(s.getByText('paymail_unsecured')).toBeTruthy())
    expect(mockRegistrySearch).not.toHaveBeenCalled()
  })

  it('pays a legacy paymail through the paymail rail, with the review naming the address', async () => {
    const s = draw()
    type(s, 'Deggen@HandCash.io')
    await toReview(s)
    expect(s.getByText(PAYMAIL)).toBeTruthy()
    expect(s.getByText('paymail_arrives: paymail_arrives_accepted')).toBeTruthy()
    fireEvent.changeText(s.getByPlaceholderText('pay_review_note_edit'), 'lunch')
    fireEvent.press(s.getByLabelText('send'))
    await waitFor(() => expect(mockSendViaPaymail).toHaveBeenCalledTimes(1))
    expect(mockSendViaPaymail).toHaveBeenCalledWith(
      expect.objectContaining({
        paymail: PAYMAIL,
        satoshis: 500,
        note: 'lunch',
        adminOriginator: 'admin.com',
        client: mockPaymailClient
      })
    )
    await waitFor(() => expect(s.getByText('paymail_sent_note')).toBeTruthy())
  })

  it('routes a paymail on a PeerPay domain to the registry, and the picked row is a handle, not a paymail', async () => {
    mockRegistrySearch.mockResolvedValue([
      {
        identityKey: OTHER_KEY,
        paymail: 'alice@other.example',
        handle: 'alice',
        domain: 'other.example',
        displayName: 'Alice',
        issuedAt: new Date(),
        certificate: {}
      }
    ])
    const s = draw()
    type(s, 'alice@other.example')
    await waitFor(() => expect(s.getByText('Alice')).toBeTruthy())
    expect(mockDiscover).toHaveBeenCalledWith('other.example')
    expect(mockRegistrySearch).toHaveBeenCalledWith('alice@other.example')
    fireEvent.press(s.getByText('Alice'))
    await waitFor(() => expect(s.getByText('pay_step_continue')).toBeTruthy())
    expect(s.queryByTestId('pay-recipient-paymail')).toBeNull()
    expect(mockSendViaPaymail).not.toHaveBeenCalled()
  })

  it('asks the registry for an address on its own domain at once, with no domain check', async () => {
    const s = draw()
    type(s, 'dee@deggen.com')
    await waitFor(() => expect(mockRegistrySearch).toHaveBeenCalledWith('dee@deggen.com'))
    expect(mockDiscover).not.toHaveBeenCalled()
  })

  it('holds a paymail whose payment may have reached the payee: no second payment', async () => {
    mockSendViaPaymail.mockImplementation(async () => {
      // The rail wrote its row before the receiver went quiet.
      rows = [paymailRow()]
      throw new PaymailSendError('maybe_sent', 'no answer', 'no_answer')
    })
    const s = draw()
    type(s, PAYMAIL)
    await toReview(s)
    fireEvent.press(s.getByLabelText('send'))
    await waitFor(() => expect(s.getAllByText('paymail_maybe_sent_unclear').length).toBeGreaterThan(0))
    expect(s.getByTestId('pay-paymail-held')).toBeTruthy()
    expect(s.getByLabelText('send').props.accessibilityState).toEqual(expect.objectContaining({ disabled: true }))
    fireEvent.press(s.getByLabelText('send'))
    await waitPastDebounce()
    expect(mockSendViaPaymail).toHaveBeenCalledTimes(1)
  })

  it('frees the paymail again once its row is cancelled from the Outgoing list', async () => {
    mockSendViaPaymail.mockImplementationOnce(async () => {
      rows = [paymailRow()]
      throw new PaymailSendError('maybe_sent', 'no answer', 'no_answer')
    })
    mockShowAlert.mockResolvedValue('cancel_payment')
    mockCancelPaymail.mockImplementation(async () => {
      rows = []
      return { aborted: true, sent: false }
    })
    const s = draw()
    type(s, PAYMAIL)
    await toReview(s)
    fireEvent.press(s.getByLabelText('send'))
    await waitFor(() => expect(s.getByTestId('pay-paymail-held')).toBeTruthy())
    pressBack()
    pressBack()
    await waitFor(() => expect(s.getByText('cancel')).toBeTruthy())
    fireEvent.press(s.getByText('cancel'))
    await waitFor(() => expect(mockCancelPaymail).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(s.queryByText('cancel')).toBeNull())
    await toReview(s)
    expect(s.queryByTestId('pay-paymail-held')).toBeNull()
    fireEvent.press(s.getByLabelText('send'))
    await waitFor(() => expect(mockSendViaPaymail).toHaveBeenCalledTimes(2))
  })

  it('keeps the hold when a cancel leaves the row open', async () => {
    mockSendViaPaymail.mockImplementationOnce(async () => {
      rows = [paymailRow()]
      throw new PaymailSendError('maybe_sent', 'no answer', 'no_answer')
    })
    mockShowAlert.mockResolvedValue('cancel_payment')
    mockCancelPaymail.mockRejectedValue(new PaymailSendError('maybe_sent', 'kept', 'status_unavailable'))
    const s = draw()
    type(s, PAYMAIL)
    await toReview(s)
    fireEvent.press(s.getByLabelText('send'))
    await waitFor(() => expect(s.getByTestId('pay-paymail-held')).toBeTruthy())
    pressBack()
    pressBack()
    await waitFor(() => expect(s.getByText('cancel')).toBeTruthy())
    fireEvent.press(s.getByText('cancel'))
    await waitFor(() => expect(mockCancelPaymail).toHaveBeenCalledTimes(1))
    await toReview(s)
    expect(s.getByTestId('pay-paymail-held')).toBeTruthy()
  })

  it('reads the outbox fresh before it pays: a row written after the form opened blocks the payment', async () => {
    const s = draw()
    type(s, PAYMAIL)
    await toReview(s)
    // Another screen (or the drain) wrote a row the form has not loaded.
    rows = [paymailRow()]
    fireEvent.press(s.getByLabelText('send'))
    await waitFor(() => expect(s.getAllByText('paymail_pending_row').length).toBeGreaterThan(0))
    expect(mockSendViaPaymail).not.toHaveBeenCalled()
  })

  it('names a refusal as "not sent" and does not hold the paymail', async () => {
    mockSendViaPaymail.mockRejectedValue(new PaymailSendError('not_sent', 'gone', 'unreachable'))
    const s = draw()
    type(s, PAYMAIL)
    await toReview(s)
    fireEvent.press(s.getByLabelText('send'))
    await waitFor(() => expect(s.getByText('paymail_not_sent_unreachable')).toBeTruthy())
    expect(s.queryByTestId('pay-paymail-held')).toBeNull()
  })
})
