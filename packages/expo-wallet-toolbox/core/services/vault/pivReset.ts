/**
 * Resetting a YubiKey's PIV application back to factory state.
 *
 * Kept out of VaultKeyService.ts on purpose: this is a destructive maintenance
 * operation with its own failure modes, not part of the enrollment state
 * machine. It runs in its own card session — never folded into an enrollment
 * tap — so a dropped session can never leave the enrollment quarantine
 * machinery in a state it was not designed for.
 *
 * SAFETY. A PIV reset destroys the P-256 key in Vault slot 0x82. The vault
 * script accepts a signature from ANY ONE of its enrolled keys (1-of-N, not a
 * threshold scheme), so resetting one enrolled key does not by itself lock
 * funds committed to multiple keys — but it permanently removes that key's
 * own ability to satisfy the script, and if the vault currently has only one
 * enrolled key (or an output was locked before other keys were added), that
 * reset destroys the only remaining way to spend those outputs. The
 * enrolled-serial refusal below runs before the card is touched AND again
 * inside the session, and is deliberately not overridable by any caller flag
 * — unlike `replaceOccupiedVaultSlot`, which consents to replacing a slot
 * that is by definition not yet part of the vault.
 *
 * "Enrolled" is read wider than `getMeta` reads it, on purpose:
 *
 *  - a key in `pendingRemoval` is NOT in `meta.keys` (isVaultMeta enforces
 *    their disjointness), but it is still recoverable — `cancelUnbroadcastKeyRemoval`
 *    splices it back into the active list — so wiping it would leave the vault
 *    listing an active signer whose card holds no key;
 *  - metadata is namespaced per wallet+chain, but a YubiKey is one physical
 *    object. The card enrolled in the mainnet vault is the same card the
 *    testnet enrollment wizard sees as unknown, so the refusal set comes from
 *    `vaultStore.enrolledSerialsAcrossChains`, not `getMeta`.
 *
 * XQ-014 UPDATE. `vaultStore.enrolledSerialsAcrossChains` reads the vault of
 * every wallet profile on this phone, so a YubiKey shared by two profiles stays
 * refused until both have dropped it. A vault of a wallet that is not in the
 * profile store (another recovery phrase, used here before) is invisible to it,
 * because SecureStore cannot be enumerated. `enrolledSerialRegistry.ts` covers
 * most of that: a device-wide set of bare serials, checked below and refused
 * exactly as unconditionally. What is left is one physical key shared with such
 * a wallet, after a wallet here dropped its own copy. Against THAT there is
 * still the one last, purely local signal — a key in any retired slot
 * (0x82–0x95) means this card is a vault key for SOME vault — so it is refused
 * unless the caller passes `acknowledgeUnrecognizedVaultKey`. That one IS
 * overridable, because a card left over from a vault the user has already
 * abandoned is the whole reason this service exists; neither enrolled-serial
 * refusal above is.
 *
 * That occupancy question goes to `isVaultSlotOccupied`, which both platforms
 * answer from the card (iOS attests the slot; Android reads its metadata) and
 * which fails closed — only an explicit reference-not-found reports the slot
 * empty. It is deliberately NOT `readVaultPublicKey() !== null`: that returns
 * a public key, and iOS cannot read a retired slot's certificate at all, so it
 * reports null for every 0x82 and this refusal would never fire there.
 */
import { getVaultDriver, type VaultDriver } from './driver'
import { enrolledSerialRegistry } from './enrolledSerialRegistry'
import { withKeySession, VaultSessionGuard } from './session'
import { requireFundsGate, type VaultResetClearance } from './resetClearance'
import { VaultError } from './types'
import { isVaultSerial, vaultStore, type VaultScopeToken } from './vaultStore'

/**
 * XR-004: mirrors VaultKeyService.ts's assertSessionCurrent — the same
 * wallet/chain scope check this reset already runs before every mutation,
 * plus session.assertCurrent so a timed-out/detached session's continuation
 * (the native reset/discard calls it wraps cannot be cancelled) refuses its
 * next write once a NEWER Vault hardware session has been acquired, instead
 * of racing a retry's.
 */
function assertSessionCurrent(session: VaultSessionGuard, scopeToken: VaultScopeToken): void {
  session.assertCurrent()
  vaultStore.assertScopeToken(scopeToken)
}

/** Codes with which a card answers the preflight but does not say which slots are in use. */
const CARD_CANNOT_SAY: readonly string[] = ['slot-occupied', 'attestation-invalid', 'wrong-key', 'mgmt-key-custom']

/** Whether any retired slot holds a key. A card that does not say counts as yes: the consent then decides, so such a
 * card can still be reset. A lost connection is thrown on, for a new tap. */
async function anotherSlotHoldsKey(driver: VaultDriver, serial: string): Promise<boolean> {
  try {
    const { occupiedRetiredSlots } = await driver.preflightDedicatedPiv(serial, true)
    return occupiedRetiredSlots === undefined || occupiedRetiredSlots.length > 0
  } catch (e) {
    if (e instanceof VaultError && CARD_CANNOT_SAY.includes(e.code)) return true
    throw e
  }
}

export type PivResetPhase = 'waiting' | 'resetting'

export async function resetPivApplication(args: {
  /** The reset tap must present exactly this key. */
  serial: string
  /** Serials the caller holds beyond the stored meta — a wizard's pending
   * records. Refused alongside meta. */
  refuseSerials?: readonly string[]
  /** Explicit acknowledgement that this destroys every credential on the
   * token, not only Vault's slot. */
  acknowledgeDestroysAllCredentials: true
  /** Consent to wiping a card whose Vault slot already holds a key that belongs
   * to no vault this device can see — an abandoned vault, or one enrolled under
   * another wallet identity. Never a way past the enrolled-serial refusal. */
  acknowledgeUnrecognizedVaultKey?: true
  /** The result of `checkVaultCardFunds` for this serial: a complete chain scan
   * found no Vault record that names this card. Without it, a reset needs
   * `acknowledgeFundsLoss`. */
  fundsClearance?: VaultResetClearance
  /** The owner's explicit affirmation that any earlier funds this key opens are
   * lost for good. The only way to reset without a clearance (for example when
   * the chain check could not finish). Never a way past the enrolled-serial
   * refusal. */
  acknowledgeFundsLoss?: true
  scopeToken?: VaultScopeToken
  nfcMessage?: string
  onPhase?: (p: PivResetPhase) => void
}): Promise<void> {
  const driver = getVaultDriver()
  if (!driver) throw new VaultError('driver-unavailable')
  if (args.acknowledgeDestroysAllCredentials !== true) {
    throw new VaultError('template-invalid', 'Confirm that resetting destroys every credential on this YubiKey')
  }
  if (!isVaultSerial(args.serial)) {
    throw new VaultError('template-invalid', 'Invalid YubiKey serial')
  }
  const scopeToken = args.scopeToken ?? vaultStore.captureScopeToken()

  // The chain gate (reset-new-phone). The local guards below read local data
  // only, which is empty on a restored phone. Runs first, before any card
  // contact and before `refuse()`, and again inside the session.
  const requireChainCheck = () => requireFundsGate(args, scopeToken, args.serial)
  requireChainCheck()

  const refuse = async () => {
    // Across every profile and chain, and including a key mid-removal. See the header.
    const enrolled = new Set<string>([
      ...(await vaultStore.enrolledSerialsAcrossChains(scopeToken)),
      ...(args.refuseSerials ?? [])
    ])
    if (enrolled.has(args.serial)) {
      // The message IS the serial, matching enrollKey's convention.
      throw new VaultError('key-already-enrolled', args.serial, undefined, { serial: args.serial })
    }
    // XQ-014: the device-wide registry can see a serial committed under a
    // DIFFERENT wallet identity's vault on this device — never overridable
    // by `acknowledgeUnrecognizedVaultKey`, exactly like the identity-scoped
    // check above (see this module's header).
    if (await enrolledSerialRegistry.has(args.serial)) {
      throw new VaultError('key-already-enrolled', args.serial, undefined, { serial: args.serial })
    }
  }

  // Guard 1: before any card contact.
  await refuse()
  vaultStore.assertScopeToken(scopeToken)

  await withKeySession(
    driver,
    async session => {
      assertSessionCurrent(session, scopeToken)
      const info = await driver.getKeyInfo()
      if (info.serial !== args.serial) {
        throw new VaultError('serial-mismatch', 'A different YubiKey was presented', undefined, {
          tapped: info.serial,
          chosen: args.serial
        })
      }
      // The clearance can expire while the user fetches the card.
      requireChainCheck()
      // Guard 2: re-read inside the session. Meta can change between the
      // first check and the tap, and this is the last chance before an
      // irreversible destruction.
      await refuse()
      assertSessionCurrent(session, scopeToken)

      // Guard 3: the card's own answer, for the vaults no namespace on this
      // device can show us. Reused code, not new copy: 'slot-occupied' is
      // already enrollment's "slot 0x82 is not empty".
      //
      // `isVaultSlotOccupied`, never `readVaultPublicKey`: the latter returns a
      // public KEY, and iOS cannot read a retired slot's certificate, so it
      // answers null for every 0x82 — occupied or not. Asked that way this
      // guard was a no-op on iOS and the whole consent below it unreachable
      // there. Occupancy fails closed on both platforms: anything short of the
      // card saying "no key here" counts as occupied and takes the consent.
      //
      // A vault of another wallet can hold a key in any retired slot, with 0x82
      // empty. Enrollment's preflight reports all of them in one read-only call.
      if (args.acknowledgeUnrecognizedVaultKey !== true) {
        const holdsKey =
          (await driver.isVaultSlotOccupied(args.serial)).occupied || (await anotherSlotHoldsKey(driver, args.serial))
        assertSessionCurrent(session, scopeToken)
        if (holdsKey) {
          throw new VaultError(
            'slot-occupied',
            'This YubiKey already holds a vault key that belongs to no vault on this device',
            undefined,
            { serial: args.serial }
          )
        }
      }
      assertSessionCurrent(session, scopeToken)

      args.onPhase?.('resetting')
      await driver.resetPivApplication(args.serial)

      // The reset destroyed whatever partial state these described. Leaving
      // them would refuse this key forever — but XR-004 still applies here:
      // if this continuation is only resuming now because the native reset
      // call stalled and a NEWER session has since run (e.g. re-enrolling
      // this same, now-actually-reset serial), these discards must not wipe
      // out whatever fresh draft/quarantine state that session just wrote.
      // Refusing here leaves a stale entry that the next explicit reset
      // attempt clears — a mild extra tap, not a permanent block, since the
      // card is by then already factory and that retry completes at once.
      assertSessionCurrent(session, scopeToken)
      await vaultStore.discardEnrollmentDraft(args.serial, scopeToken)
      await vaultStore.discardEnrollmentQuarantine(args.serial, scopeToken)
    },
    () => args.onPhase?.('waiting'),
    { nfcMessage: args.nfcMessage }
  )
}
