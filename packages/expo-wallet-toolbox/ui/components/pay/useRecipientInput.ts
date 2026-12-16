/**
 * Recipient state for the universal send form.
 *
 * Typed text goes through classifyRecipientInput; a scanned code goes through
 * classifyScan. Both are pure and live in core/pay/rails. This hook only holds
 * the resulting state and the identity search that free text turns into.
 *
 * Unrecognised junk in front of the camera is ignored and the scanner keeps
 * looking; a malformed `peerpay:` code is different — it closes the scanner and
 * reports the validator's message in the banner, as pasting the same string does.
 *
 * Grew out of useIdentitySearch (handle-only). The search machinery is the
 * same; what is new is that an address is a first-class outcome and a nearby
 * session is handed up to whoever mounted the form.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Keyboard } from 'react-native'
import { IdentityClient } from '@bsv/sdk'
import type { DisplayableIdentity } from '@bsv/sdk'
import { identityClientOptions, searchIdentities } from '../../resolveIdentity'
import {
  classifyRecipientInput,
  classifyScan,
  foreignPaymail,
  peerPayValidationMessage,
  useWallet,
  validatePeerPayURI,
  type AppChain,
  type PayTarget,
  type Session
} from '@bsv/expo-wallet-toolbox'
import { usePaymailCheck, usePaymailTools, type PaymailCheck, type PaymailTools } from './usePaymailCheck'

export { peerPayValidationMessage }

/** Any throw from the overlay lookup is an outage, not “no such person”. */
export function classifyIdentitySearchError(_e: unknown): boolean {
  return true
}

/**
 * A `paymail` target is a legacy paymail (HandCash and similar): its domain
 * serves the paymail P2P pair and no PeerPay registry. It pays through
 * `sendViaPaymail`. A paymail on a PeerPay domain is never this kind: the
 * registry resolves it to an identity key, and it is a `handle`.
 */
export type RecipientTarget = Extract<PayTarget, { kind: 'handle' | 'address' }> | { kind: 'paymail'; paymail: string }
export type RecipientInlineError = 'invalid_bsv_address'

export interface UseRecipientInputOptions {
  wallet: unknown
  adminOriginator: string | undefined
  /**
   * A recipient known before the form opened (deep link, scan on the way in).
   * Compared by content; a new object with the same fields does not re-adopt.
   */
  initialTarget?: RecipientTarget
  /**
   * A link or code named a money, and maybe a figure: `sats` is a BSV
   * request; `asset` is a token request (its genesis outpoint), with `amount`
   * in that token's base units or absent for an open request.
   */
  onPeerPayRequest?: (request: PeerPayRequest) => void
  /** A peerpay link that did not validate; the message is the validator's. */
  onPeerPayError?: (message: string) => void
  /** A nearby-session code was scanned: this form is the wrong surface for it. */
  onNearbySession?: (session: Session) => void
  /**
   * The chain whose handle registry config names the wallet's own domain and
   * pins the resolver. Default: the wallet's selected network.
   */
  network?: AppChain
  /** The paymail check's resolver, client and own domains, to share them or to replace them in a test. */
  paymailTools?: PaymailTools
}

/**
 * What a peerpay link asked for, in exactly one money — and for WHOM: a
 * request that has to wait (holdings not known yet) is applied only if the
 * recipient is still the one the link named.
 */
export type PeerPayRequest = { identityKey: string; sats?: number; asset?: string; amount?: bigint }

/** The request a classified handle carries, or null when it named no money at all. */
function requestOf(input: {
  identityKey: string
  sats?: number
  asset?: string
  amount?: bigint
}): PeerPayRequest | null {
  if (input.sats === undefined && input.asset === undefined) return null
  return {
    identityKey: input.identityKey,
    ...(input.sats !== undefined ? { sats: input.sats } : {}),
    ...(input.asset !== undefined ? { asset: input.asset } : {}),
    ...(input.amount !== undefined ? { amount: input.amount } : {})
  }
}

const SEARCH_DEBOUNCE_MS = 400

function textFor(target: RecipientTarget): string {
  return target.kind === 'handle' ? target.identityKey : target.kind === 'paymail' ? target.paymail : target.address
}

export function useRecipientInput({
  wallet,
  adminOriginator,
  initialTarget,
  onPeerPayRequest,
  onPeerPayError,
  onNearbySession,
  network,
  paymailTools
}: UseRecipientInputOptions) {
  const { selectedNetwork } = useWallet()
  const ownTools = usePaymailTools(network ?? selectedNetwork)
  const tools = paymailTools ?? ownTools

  const identityClientRef = useRef<IdentityClient | null>(null)
  useEffect(() => {
    if (!wallet) return
    try {
      identityClientRef.current = new IdentityClient(wallet as never, identityClientOptions(), adminOriginator)
    } catch {
      // Identity search is decorative; a client that will not build leaves the form usable.
    }
  }, [wallet, adminOriginator])

  const [inputText, setInputText] = useState(initialTarget ? textFor(initialTarget) : '')
  // A paymail is never held here: it becomes a target only once the domain
  // check says `legacy` (see `paymailTarget` below), so a link that names a
  // paymail on a domain that cannot be paid that way arms nothing.
  const [target, setTarget] = useState<RecipientTarget | null>(
    initialTarget && initialTarget.kind !== 'paymail' ? initialTarget : null
  )
  const [inlineError, setInlineError] = useState<RecipientInlineError | null>(null)
  const [selectedIdentity, setSelectedIdentity] = useState<DisplayableIdentity | null>(null)
  const [searchResults, setSearchResults] = useState<DisplayableIdentity[]>([])
  const [isSearching, setIsSearching] = useState(false)
  const [searchError, setSearchError] = useState(false)
  const [scannerVisible, setScannerVisible] = useState(false)
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const stopSearch = useCallback(() => {
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current)
    searchTimerRef.current = null
    setSearchResults([])
    setIsSearching(false)
  }, [])

  const setDirectTarget = useCallback(
    (next: RecipientTarget) => {
      stopSearch()
      setInputText(textFor(next))
      setTarget(next.kind === 'paymail' ? null : next)
      setSelectedIdentity(null)
      setSearchError(false)
      setInlineError(null)
    },
    [stopSearch]
  )

  const onChangeText = useCallback(
    (text: string) => {
      setInputText(text)
      setSelectedIdentity(null)
      setTarget(null)
      setInlineError(null)
      setSearchError(false)
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current)

      const input = classifyRecipientInput(text)
      // A complete address on another domain is no name to search for: the
      // domain check decides it (usePaymailCheck), and the overlay is not asked.
      if (input.kind === 'search' && foreignPaymail(text, tools.own)) {
        stopSearch()
        return
      }
      switch (input.kind) {
        case 'empty':
          stopSearch()
          return
        case 'address':
          stopSearch()
          setTarget({ kind: 'address', address: input.address })
          return
        case 'invalid_address':
          stopSearch()
          setInlineError('invalid_bsv_address')
          return
        case 'handle':
          stopSearch()
          setTarget({
            kind: 'handle',
            identityKey: input.identityKey,
            ...(input.messageBoxUrl ? { messageBoxUrl: input.messageBoxUrl } : {})
          })
          const request = requestOf(input)
          if (request) onPeerPayRequest?.(request)
          return
        case 'invalid_link':
          stopSearch()
          onPeerPayError?.(input.message)
          return
        case 'search':
          setSearchResults([])
          setIsSearching(true)
          searchTimerRef.current = setTimeout(async () => {
            const client = identityClientRef.current
            if (!client) {
              setIsSearching(false)
              return
            }
            try {
              setSearchResults(await searchIdentities(client, input.query))
              setSearchError(false)
            } catch (error) {
              console.error('Identity search error:', error)
              if (classifyIdentitySearchError(error)) setSearchError(true)
              setSearchResults([])
            } finally {
              setIsSearching(false)
            }
          }, SEARCH_DEBOUNCE_MS)
          return
      }
    },
    [onPeerPayRequest, onPeerPayError, stopSearch, tools.own]
  )

  const selectIdentity = useCallback(
    (identity: DisplayableIdentity) => {
      stopSearch()
      setSelectedIdentity(identity)
      setTarget({ kind: 'handle', identityKey: identity.identityKey })
      setInputText(identity.name || identity.abbreviatedKey)
      setSearchError(false)
      setInlineError(null)
      Keyboard.dismiss()
    },
    [stopSearch]
  )

  const clearRecipient = useCallback(() => {
    stopSearch()
    setSelectedIdentity(null)
    setTarget(null)
    setInputText('')
    setSearchError(false)
    setInlineError(null)
  }, [stopSearch])

  // Compared by content, not reference: a caller may rebuild this object every
  // render, and a re-render must never clobber what the user has typed. The ref
  // carries the latest object so the effect can adopt it without depending on it.
  // A link that was adopted and then withdrawn (a second, malformed link) must
  // not leave the first recipient armed. Declared below clearRecipient, which it needs.
  const initialTargetKey = initialTarget
    ? `${initialTarget.kind}:${textFor(initialTarget)}:${initialTarget.kind === 'handle' ? (initialTarget.messageBoxUrl ?? '') : ''}`
    : ''
  const initialTargetRef = useRef(initialTarget)
  initialTargetRef.current = initialTarget
  const adoptedKeyRef = useRef('')
  useEffect(() => {
    const next = initialTargetRef.current
    if (next) {
      setDirectTarget(next)
      adoptedKeyRef.current = initialTargetKey
    } else if (adoptedKeyRef.current) {
      adoptedKeyRef.current = ''
      clearRecipient()
    }
  }, [initialTargetKey, setDirectTarget, clearRecipient])

  const clearSearchError = useCallback(() => setSearchError(false), [])
  const openScanner = useCallback(() => setScannerVisible(true), [])

  const onScan = useCallback(
    (data: string) => {
      const scanned = classifyScan(data)
      if (!scanned) {
        // A code that names the peerpay scheme was recognised and rejected: silence in front of
        // a live camera is a dead end, so say why and get out of the way. Anything else is
        // unclassifiable junk — QRScanner is in multiScan mode and keeps looking.
        const text = data.trim()
        if (text.toLowerCase().startsWith('peerpay:')) {
          const message = peerPayValidationMessage(validatePeerPayURI(text))
          if (message) {
            setScannerVisible(false)
            onPeerPayError?.(message)
          }
        }
        return
      }
      setScannerVisible(false)
      if (scanned.kind === 'nearby') {
        onNearbySession?.(scanned.session)
        return
      }
      if (scanned.kind === 'handle') {
        setDirectTarget({
          kind: 'handle',
          identityKey: scanned.identityKey,
          ...(scanned.messageBoxUrl ? { messageBoxUrl: scanned.messageBoxUrl } : {})
        })
        const request = requestOf(scanned)
        if (request) onPeerPayRequest?.(request)
        return
      }
      setDirectTarget({ kind: 'address', address: scanned.address })
    },
    [onNearbySession, onPeerPayRequest, onPeerPayError, setDirectTarget]
  )

  // Only typed text is checked. A picked person's name (`selectIdentity`), or
  // a key or address that already resolved, is no address to look up.
  const { check: paymailCheck, retry: retryPaymailCheck } = usePaymailCheck(
    target || selectedIdentity ? '' : inputText,
    tools
  )
  // Derived, never set from the check's callback: the check is keyed by the
  // text on screen, so an answer for an earlier address can never arm a payee.
  const legacyPaymail = paymailCheck.state === 'legacy' ? paymailCheck.paymail : null
  const paymailTarget = useMemo<RecipientTarget | null>(
    () => (legacyPaymail ? { kind: 'paymail', paymail: legacyPaymail } : null),
    [legacyPaymail]
  )

  return {
    inputText,
    target: target ?? paymailTarget,
    /** The domain check for a typed `name@domain` on another domain. `idle` for anything else. */
    paymailCheck: paymailCheck as PaymailCheck,
    /** Ask the domain check again, without the debounce and the resolver's cached answer. */
    retryPaymailCheck,
    /** The resolver and legacy paymail client the check used. Pass `client` to `sendViaPaymail`. */
    paymailTools: tools,
    inlineError,
    selectedIdentity,
    searchResults,
    isSearching,
    searchError,
    clearSearchError,
    onChangeText,
    selectIdentity,
    clearRecipient,
    scannerVisible,
    setScannerVisible,
    openScanner,
    onScan
  }
}
