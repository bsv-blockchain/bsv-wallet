// The hook imports from the package root, which pulls LocalStorageProvider's
// secrets stack (expo-secure-store / expo-local-authentication) at module load.
jest.mock('expo-secure-store', () => require('../__mocks__/secureStoreFake').fake)
jest.mock('expo-local-authentication', () => require('../__mocks__/localAuthFake').fake)

import { act, renderHook } from '@testing-library/react-native'
import { classifyIdentitySearchError, useRecipientInput } from '../../ui/components/pay/useRecipientInput'
import { encodeSession, mintSession } from '../../core/localpay/session'

const KEY = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
const ADDRESS = '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2'
const BROKEN_ADDRESS = ADDRESS.slice(0, -1) + '3'

// wallet: null → no IdentityClient is built, so search resolves to nothing
// without touching the network. Everything else here is pure classification.
const draw = (extra: Partial<Parameters<typeof useRecipientInput>[0]> = {}) =>
  renderHook(() => useRecipientInput({ wallet: null, adminOriginator: 'admin.com', ...extra }))

describe('classifyIdentitySearchError', () => {
  it('treats any thrown overlay lookup failure as an outage, not “no such person”', () => {
    expect(classifyIdentitySearchError(new Error('timeout'))).toBe(true)
  })
})

describe('useRecipientInput — typing', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it('starts empty', () => {
    const { result } = draw()
    expect(result.current.target).toBeNull()
    expect(result.current.inputText).toBe('')
    expect(result.current.inlineError).toBeNull()
  })

  it('makes an address target from a valid address, with no search', () => {
    const { result } = draw()
    act(() => result.current.onChangeText(ADDRESS))
    expect(result.current.target).toEqual({ kind: 'address', address: ADDRESS })
    expect(result.current.isSearching).toBe(false)
  })

  it('flags a checksum-broken address inline and keeps the target null', () => {
    const { result } = draw()
    act(() => result.current.onChangeText(BROKEN_ADDRESS))
    expect(result.current.target).toBeNull()
    expect(result.current.inlineError).toBe('invalid_bsv_address')
    expect(result.current.isSearching).toBe(false)
  })

  it('makes a handle target from a compressed key, lowercased', () => {
    const { result } = draw()
    act(() => result.current.onChangeText(KEY.toUpperCase()))
    expect(result.current.target).toEqual({ kind: 'handle', identityKey: KEY })
  })

  it('makes a handle target from a peerpay link and reports its amount and host', () => {
    const onPeerPayRequest = jest.fn()
    const { result } = draw({ onPeerPayRequest })
    act(() => result.current.onChangeText(`peerpay:${KEY}?sats=99&url=${encodeURIComponent('https://mb.example')}`))
    expect(result.current.target).toEqual({ kind: 'handle', identityKey: KEY, messageBoxUrl: 'https://mb.example' })
    expect(onPeerPayRequest).toHaveBeenCalledWith({ identityKey: KEY, sats: 99 })
  })

  it('reports a malformed peerpay link through onPeerPayError', () => {
    const onPeerPayError = jest.fn()
    const { result } = draw({ onPeerPayError })
    act(() => result.current.onChangeText('peerpay:nope'))
    expect(result.current.target).toBeNull()
    expect(onPeerPayError).toHaveBeenCalledWith(expect.stringContaining('identity key'))
  })

  it('searches for free text after the debounce, and stops when there is no client', () => {
    const { result } = draw()
    act(() => result.current.onChangeText('alice'))
    expect(result.current.isSearching).toBe(true)
    expect(result.current.target).toBeNull()
    act(() => {
      jest.advanceTimersByTime(450)
    })
    expect(result.current.isSearching).toBe(false)
    expect(result.current.searchResults).toEqual([])
  })

  it('clears everything on an empty string', () => {
    const { result } = draw()
    act(() => result.current.onChangeText(ADDRESS))
    act(() => result.current.onChangeText(''))
    expect(result.current.target).toBeNull()
    expect(result.current.inlineError).toBeNull()
  })

  it('adopts an initial target and shows its text', () => {
    const { result } = draw({
      initialTarget: { kind: 'handle', identityKey: KEY, messageBoxUrl: 'https://mb.example' }
    })
    expect(result.current.target).toEqual({ kind: 'handle', identityKey: KEY, messageBoxUrl: 'https://mb.example' })
    expect(result.current.inputText).toBe(KEY)
  })

  it('clearRecipient resets to empty', () => {
    const { result } = draw({ initialTarget: { kind: 'address', address: ADDRESS } })
    act(() => result.current.clearRecipient())
    expect(result.current.target).toBeNull()
    expect(result.current.inputText).toBe('')
  })

  it('does not clobber typing when the caller rebuilds an identical initialTarget object', () => {
    const { result, rerender } = renderHook(
      (props: { initialTarget?: { kind: 'handle'; identityKey: string } }) =>
        useRecipientInput({ wallet: null, adminOriginator: 'admin.com', ...props }),
      { initialProps: { initialTarget: { kind: 'handle' as const, identityKey: KEY } } }
    )
    act(() => result.current.onChangeText(ADDRESS))
    expect(result.current.target).toEqual({ kind: 'address', address: ADDRESS })
    rerender({ initialTarget: { kind: 'handle' as const, identityKey: KEY } }) // new reference, same content
    expect(result.current.target).toEqual({ kind: 'address', address: ADDRESS })
    expect(result.current.inputText).toBe(ADDRESS)
  })

  it('adopts a genuinely new initialTarget after mount', () => {
    const OTHER = '03' + KEY.slice(2) // same x, odd-y prefix: a different valid compressed key
    const { result, rerender } = renderHook(
      (props: { initialTarget?: { kind: 'handle'; identityKey: string } }) =>
        useRecipientInput({ wallet: null, adminOriginator: 'admin.com', ...props }),
      { initialProps: { initialTarget: { kind: 'handle' as const, identityKey: KEY } } }
    )
    rerender({ initialTarget: { kind: 'handle' as const, identityKey: OTHER } })
    expect(result.current.target).toEqual({ kind: 'handle', identityKey: OTHER })
    expect(result.current.inputText).toBe(OTHER)
  })

  it('clears the recipient when an adopted initialTarget is withdrawn', () => {
    const { result, rerender } = renderHook(
      (props: { initialTarget?: { kind: 'handle'; identityKey: string } }) =>
        useRecipientInput({ wallet: null, adminOriginator: 'admin.com', ...props }),
      { initialProps: { initialTarget: { kind: 'handle' as const, identityKey: KEY } } }
    )
    expect(result.current.target).toEqual({ kind: 'handle', identityKey: KEY })
    rerender({ initialTarget: undefined }) // a second, malformed link: nothing to adopt
    expect(result.current.target).toBeNull()
    expect(result.current.inputText).toBe('')
  })

  it('leaves a typed recipient alone when no initialTarget was ever adopted', () => {
    const { result, rerender } = renderHook(
      (props: { initialTarget?: { kind: 'handle'; identityKey: string } }) =>
        useRecipientInput({ wallet: null, adminOriginator: 'admin.com', ...props }),
      { initialProps: {} as { initialTarget?: { kind: 'handle'; identityKey: string } } }
    )
    act(() => result.current.onChangeText(ADDRESS))
    rerender({ initialTarget: undefined })
    expect(result.current.target).toEqual({ kind: 'address', address: ADDRESS })
    expect(result.current.inputText).toBe(ADDRESS)
  })
})

describe('useRecipientInput — scanning', () => {
  it('sets an address target from an address QR and closes the scanner', () => {
    const { result } = draw()
    act(() => result.current.openScanner())
    expect(result.current.scannerVisible).toBe(true)
    act(() => result.current.onScan(`bitcoin:${ADDRESS}`))
    expect(result.current.target).toEqual({ kind: 'address', address: ADDRESS })
    expect(result.current.scannerVisible).toBe(false)
  })

  it('sets a handle target from a peerpay QR and reports the amount', () => {
    const onPeerPayRequest = jest.fn()
    const { result } = draw({ onPeerPayRequest })
    act(() => result.current.openScanner())
    act(() => result.current.onScan(`peerpay:${KEY}?sats=12`))
    expect(result.current.target).toEqual({ kind: 'handle', identityKey: KEY })
    expect(onPeerPayRequest).toHaveBeenCalledWith({ identityKey: KEY, sats: 12 })
    expect(result.current.scannerVisible).toBe(false)
  })

  it('hands a nearby session up and closes the scanner without setting a target', () => {
    const onNearbySession = jest.fn()
    const { result } = draw({ onNearbySession })
    const session = mintSession({
      identityKey: KEY,
      derivationPrefix: 'ZGV2LXByZWZpeA==',
      derivationSuffix: 'ZGV2LXN1ZmZpeA==',
      supportsAwdl: false
    })
    act(() => result.current.openScanner())
    act(() => result.current.onScan(encodeSession(session)))
    expect(onNearbySession).toHaveBeenCalledWith(expect.objectContaining({ identityKey: KEY }))
    expect(result.current.target).toBeNull()
    expect(result.current.scannerVisible).toBe(false)
  })

  it('closes the scanner and reports a malformed peerpay code', () => {
    const onPeerPayError = jest.fn()
    const { result } = draw({ onPeerPayError })
    act(() => result.current.openScanner())
    act(() => result.current.onScan('peerpay:nope'))
    expect(onPeerPayError).toHaveBeenCalledWith(expect.stringContaining('identity key'))
    expect(result.current.scannerVisible).toBe(false)
    expect(result.current.target).toBeNull()
  })

  it('ignores junk and leaves the scanner open', () => {
    const { result } = draw()
    act(() => result.current.openScanner())
    act(() => result.current.onScan('hello world'))
    expect(result.current.target).toBeNull()
    expect(result.current.scannerVisible).toBe(true)
  })
})

describe('useRecipientInput — paymail', () => {
  const LEGACY_CAPS = {
    '2a40af698840': 'https://cloud.handcash.io/api/bsvalias/p2p-payment-destination/{alias}@{domain.tld}',
    '5c55a7fdb7bb': 'https://cloud.handcash.io/api/bsvalias/beef/{alias}@{domain.tld}'
  }
  const PEERPAY_CAPS = { '0ace65da5987': 'https://registry.example/api/handle/{query}' }

  type Discovery = Awaited<ReturnType<import('../../core').RegistryResolver['discoverCapabilities']>>
  const makeTools = (answer: (domain: string) => Promise<Discovery>) => ({
    resolver: { discoverCapabilities: jest.fn(answer), clearCache: jest.fn() },
    client: {} as never,
    own: ['bitcoinsv.com']
  })
  const ok = (capabilities: Record<string, string>): Promise<Discovery> =>
    Promise.resolve({ kind: 'ok', domain: 'x.example', origin: 'https://x.example', capabilities } as Discovery)

  /** Past the 400 ms debounce, then let the resolver's promise settle. */
  const pastDebounce = async () => {
    await act(async () => {
      jest.advanceTimersByTime(450)
    })
  }

  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it('checks a foreign paymail after the debounce and makes a legacy domain a paymail target', async () => {
    const tools = makeTools(() => ok(LEGACY_CAPS))
    const { result } = draw({ paymailTools: tools })
    act(() => result.current.onChangeText('Deggen@HandCash.io'))
    expect(result.current.paymailCheck).toEqual({ state: 'checking', paymail: 'deggen@handcash.io' })
    expect(result.current.target).toBeNull()
    // No overlay search for an address: the check decides it.
    expect(result.current.isSearching).toBe(false)
    act(() => {
      jest.advanceTimersByTime(300)
    })
    expect(tools.resolver.discoverCapabilities).not.toHaveBeenCalled()
    await pastDebounce()
    expect(tools.resolver.discoverCapabilities).toHaveBeenCalledWith('handcash.io')
    expect(result.current.paymailCheck).toEqual({ state: 'legacy', paymail: 'deggen@handcash.io' })
    expect(result.current.target).toEqual({ kind: 'paymail', paymail: 'deggen@handcash.io' })
  })

  it('asks the domain once while the address is typed, not once per keystroke', async () => {
    const tools = makeTools(() => ok(LEGACY_CAPS))
    const { result } = draw({ paymailTools: tools })
    act(() => result.current.onChangeText('deggen@handcash.co'))
    act(() => {
      jest.advanceTimersByTime(100)
    })
    act(() => result.current.onChangeText('deggen@handcash.io'))
    await pastDebounce()
    expect(tools.resolver.discoverCapabilities).toHaveBeenCalledTimes(1)
    expect(tools.resolver.discoverCapabilities).toHaveBeenCalledWith('handcash.io')
  })

  it('reports a PeerPay domain and arms no target: the registry resolves it to a key', async () => {
    const { result } = draw({ paymailTools: makeTools(() => ok(PEERPAY_CAPS)) })
    act(() => result.current.onChangeText('alice@other-wallet.example'))
    await pastDebounce()
    expect(result.current.paymailCheck).toEqual({ state: 'peerpay', paymail: 'alice@other-wallet.example' })
    expect(result.current.target).toBeNull()
  })

  it.each([
    ['unsecured', { kind: 'unsecured' }, { state: 'unsupported', paymail: 'a@b.example', reason: 'unsecured' }],
    ['none', { kind: 'none' }, { state: 'unsupported', paymail: 'a@b.example', reason: 'no_capabilities' }],
    [
      'no capability',
      { kind: 'ok', domain: 'b.example', origin: 'https://b.example', capabilities: {} },
      {
        state: 'unsupported',
        paymail: 'a@b.example',
        reason: 'no_capabilities'
      }
    ],
    ['failed', { kind: 'failed' }, { state: 'failed', paymail: 'a@b.example' }]
  ])('reports %s as a check that arms no target', async (_name, discovery, check) => {
    const { result } = draw({ paymailTools: makeTools(() => Promise.resolve(discovery as Discovery)) })
    act(() => result.current.onChangeText('a@b.example'))
    await pastDebounce()
    expect(result.current.paymailCheck).toEqual(check)
    expect(result.current.target).toBeNull()
  })

  it('reports a resolver that throws as failed, and retries at once without the cache', async () => {
    let calls = 0
    const tools = makeTools(() => (++calls === 1 ? Promise.reject(new Error('dns')) : ok(LEGACY_CAPS)))
    const { result } = draw({ paymailTools: tools })
    act(() => result.current.onChangeText('deggen@handcash.io'))
    await pastDebounce()
    expect(result.current.paymailCheck.state).toBe('failed')
    await act(async () => {
      result.current.retryPaymailCheck()
    })
    expect(tools.resolver.clearCache).toHaveBeenCalledWith('handcash.io')
    expect(result.current.paymailCheck.state).toBe('legacy')
    expect(result.current.target).toEqual({ kind: 'paymail', paymail: 'deggen@handcash.io' })
  })

  it('never shows an answer for an earlier domain', async () => {
    let release: (d: Discovery) => void = () => {}
    const tools = makeTools(domain =>
      domain === 'slow.example' ? new Promise<Discovery>(r => (release = r)) : ok(PEERPAY_CAPS)
    )
    const { result } = draw({ paymailTools: tools })
    act(() => result.current.onChangeText('a@slow.example'))
    await pastDebounce()
    act(() => result.current.onChangeText('a@fast.example'))
    await act(async () => {
      release({
        kind: 'ok',
        domain: 'slow.example',
        origin: 'https://slow.example',
        capabilities: LEGACY_CAPS
      } as Discovery)
    })
    expect(result.current.paymailCheck).toEqual({ state: 'checking', paymail: 'a@fast.example' })
    expect(result.current.target).toBeNull()
    await pastDebounce()
    expect(result.current.paymailCheck).toEqual({ state: 'peerpay', paymail: 'a@fast.example' })
  })

  it('drops the paymail target as soon as the text changes', async () => {
    const { result } = draw({ paymailTools: makeTools(() => ok(LEGACY_CAPS)) })
    act(() => result.current.onChangeText('deggen@handcash.io'))
    await pastDebounce()
    expect(result.current.target).toEqual({ kind: 'paymail', paymail: 'deggen@handcash.io' })
    act(() => result.current.onChangeText('deggen@handcash.i'))
    expect(result.current.target).toBeNull()
    expect(result.current.paymailCheck).toEqual({ state: 'idle' })
    act(() => result.current.clearRecipient())
    expect(result.current.paymailCheck).toEqual({ state: 'idle' })
  })

  it.each([
    ['an address on the own domain', 'deggen@bitcoinsv.com'],
    ['@name', '@deggen'],
    ['a bare name', 'deggen']
  ])('does not check %s: it is a name for the registry and the overlay', async (_name, text) => {
    const tools = makeTools(() => ok(LEGACY_CAPS))
    const { result } = draw({ paymailTools: tools })
    act(() => result.current.onChangeText(text))
    expect(result.current.isSearching).toBe(true)
    await pastDebounce()
    expect(tools.resolver.discoverCapabilities).not.toHaveBeenCalled()
    expect(result.current.paymailCheck).toEqual({ state: 'idle' })
    expect(result.current.target).toBeNull()
  })

  it('does not check the name of a picked person, even one shaped like an address', async () => {
    const tools = makeTools(() => ok(LEGACY_CAPS))
    const { result } = draw({ paymailTools: tools })
    act(() =>
      result.current.selectIdentity({
        identityKey: KEY,
        name: 'alice@gmail.com',
        avatarURL: '',
        abbreviatedKey: 'x',
        badgeIconURL: '',
        badgeLabel: '',
        badgeClickURL: ''
      })
    )
    expect(result.current.inputText).toBe('alice@gmail.com')
    await pastDebounce()
    expect(tools.resolver.discoverCapabilities).not.toHaveBeenCalled()
    expect(result.current.paymailCheck).toEqual({ state: 'idle' })
    expect(result.current.target).toEqual({ kind: 'handle', identityKey: KEY })
  })

  it('checks a paymail named by an initial target before it arms it', async () => {
    const tools = makeTools(() => ok(LEGACY_CAPS))
    const { result } = draw({ paymailTools: tools, initialTarget: { kind: 'paymail', paymail: 'deggen@handcash.io' } })
    expect(result.current.inputText).toBe('deggen@handcash.io')
    expect(result.current.target).toBeNull()
    await pastDebounce()
    expect(result.current.target).toEqual({ kind: 'paymail', paymail: 'deggen@handcash.io' })
  })
})
