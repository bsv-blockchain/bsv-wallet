# Post-quantum Vault (WOTS+) beside the R1Comb Vault

Date: 2026-12-07. Status: draft for approval.

## Intent

The Vault today locks coins with R1Comb: a 1-of-N (N = 2..5) P-256 lock that
any one enrolled YubiKey opens through its PIV slot `0x82`. P-256 is not
quantum-safe. The owner wants a second Vault kind that is: an output that a
quantum attacker cannot spend, even one who recovers an ECDSA key.

The new kind uses the canonical `wots-plus-rfc8391` script template
(bsv-blockchain/script-templates, `templates/wots-plus-rfc8391/SPEC.md`),
through `WotsPlusRfc8391` in `@bsv/templates/WotsPlusRfc8391.ts` (ts-stack
PR 1970). It replaced the earlier `PostQuantumWallet` template (ts-stack PR
1858, 19,636-byte lock) before release. A spend needs an ECDSA signature from
the phone wallet and a one-time RFC 8391 WOTS+ (WOTSP-SHA2_256) signature over
SHA-256 of that ECDSA signature. The WOTS+ keys come from a secret that only the enrolled
YubiKeys hold.

The user picks the kind at Vault setup. R1Comb stays as it is.

## Goals

1. A Vault setup choice: **R1Comb** (today) or **Post-quantum** (new). A
   wallet can have one Vault of each kind at the same time.
2. Post-quantum deposits and withdrawals that feel like R1Comb ones: deposits
   need no YubiKey tap; a withdrawal needs one tap of any enrolled key.
3. Any enrolled YubiKey can do every operation, including a pool refill.
4. Recovery from the wallet recovery phrase plus any one enrolled YubiKey.
5. No WOTS+ key signs two different messages in normal operation.

## Non-goals

- Several Vaults of the same kind in one wallet.
- Adding or removing a key after setup (no rotation in this version). To change
  the key set, the user empties the Post-quantum Vault and sets up a new one.
- A YubiKey PIN for the Post-quantum Vault. Touch (the NFC tap or the USB
  connection) plus the phone wallet is enough to spend.
- A persistent signing ledger or a no-wallet-inputs rule for withdrawals. The
  owner judged these unnecessary: a UTXO is spent once, and the app validates
  each spend locally before broadcast.
- Shared code between R1Comb and Post-quantum transfers (a possible later
  refactor).

## Anti-goals

- Any change to R1Comb behaviour, storage, basket or screens. Do not delete or
  rewrite the R1Comb paths.
- Any secret on disk: no OTP secret, no WOTS+ seed and no salt-derived secret is
  ever written to storage, logs or backups.
- Any UI hint of the Post-quantum Vault in builds where its flag is off (see
  the hidden-features rule).

## Constraints

- **YubiKey hardware.** The only YubiKey function that holds a symmetric secret
  the app can write is the OTP application: two slots, each an HMAC-SHA1
  challenge-response secret of 20 bytes, write-only. FIDO2 and PIV cannot
  import a symmetric secret. PIV slot `0x82` (R1Comb) and the OTP slots do not
  overlap, so one key can serve one Vault of each kind.
- **Writing slot 1 replaces the factory Yubico OTP credential.** The user's
  key no longer gives Yubico OTPs for other services, and a tap no longer opens
  my.yubico.com (to confirm on hardware). This needs explicit opt-in at setup.
  It also supersedes the parked plan to turn off OTP over NFC: that would block
  the challenge-response this mode needs.
- **Quantum margin.** One 20-byte secret is 160 bits, which Grover's algorithm
  halves to about 80. Both slots hold independent secrets, so the combined
  secret is 320 bits.
- **No public derivation.** A WOTS+ public key needs the secret, so deposits use
  a pool of public keys computed during a tap.
- **Sizes.** Lock 39,619 bytes per output. Unlock at most 2,361 bytes per input
  (WOTS+ signature 2,144 bytes, WOTS+ public key 104 bytes).
- **Gating.** The Vault is on in development and preview builds only
  (`vaultEnabled`), main chain, profile 0 (`isVaultAvailable`). The
  Post-quantum kind gets its own flag on top.
- **Dependencies.** The `@bsv/templates` release that includes
  `WotsPlusRfc8391` (ts-stack PR 1970). Until it is published the toolbox
  links a local build of that PR.
- **iPhone is a release gate (owner decision).** Setup, refill, spend and
  recovery must all work on an iPhone over NFC. If an iPhone cannot write the
  OTP slots and send challenges, through YubiKit or raw APDUs to the OTP
  applet, the feature is cancelled. A hardware spike on an iPhone comes first,
  before any toolbox work.
- **Native SDKs.** iOS YubiKit `~> 4.4.1`; Android yubikit 3.1.0
  (`android`, `core`, `piv`). OTP needs the yubikit `yubiotp` module on Android.
- **Where code lives.** Toolbox: `~/git/bsv-wallet`
  (`packages/expo-wallet-toolbox`), published to npm. Native module: the app's
  copy at `bsv-wallet-app/packages/react-native-yubikey` (the app builds that
  copy; the toolbox repo has an identical copy, to keep in step). App:
  `bsv-wallet-app`.

## Approaches considered

- **A. A separate Post-quantum module (picked).** New store record, setup,
  pool, transfers and recovery files. It reuses the hardware session code
  (`ceremonyHost`, `driver`) and small helpers only. R1Comb files do not change.
  Cost: some repeated logic (selection, staged broadcast), about 1,500–2,500
  lines, and a fix in one copy must go to the other.
- **B. One Vault service with a kind switch.** Shared transfers, selection and
  recovery behind an interface. Rewrites the R1Comb paths in `transfers.ts`
  (3,900 lines, shipping). Rejected: it puts the working Vault at risk.
- **C. A, then a later refactor into shared helpers.** Not picked; the owner
  chose A.

Key-secret options considered:

- **Per-key FIDO2 `hmac-secret` with a 1-of-5 WOTS+ lock.** Rejected: a deposit
  needs a public key from every key, so a pool refill needs all keys present.
- **One shared OTP secret on all keys (picked).** Any key refills the pool and
  spends. The secret exists on the phone once, during the setup session.
- **One WOTS+ key plus a recovery path.** Rejected: a P-256 recovery path is not
  quantum-safe.

Adding keys later: the owner chose **setup session only**. The secret is never
shown, exported or stored, so a key cannot be added later.

## Design

### Secrets and derivation

At setup the phone generates two independent 20-byte secrets `S1`, `S2` with
the platform CSPRNG. It writes `S1` to OTP slot 1 and `S2` to OTP slot 2 of
every enrolled key, as HMAC-SHA1 challenge-response with a 64-byte-or-less
variable challenge and **without** the touch-required flag (the NFC tap or USB
connection is the presence check). Then it overwrites both buffers and drops
them. They exist only in memory, for the length of the setup session.

**Vault ID (builder-check call).** The wallet derives the ID from a
generation number `g` (1, 2, ...):
`vaultId = wallet.createHmac(protocolID [2, 'vault pqc id'], keyID String(g),
counterparty 'self', data = "vault pqc id")`. A new Post-quantum Vault after the
user empties the old one takes `g + 1`, so salts and indices of two Vaults never
collide. The store record keeps `g`. Recovery finds `g` from the markers
(below), so nothing about the ID goes on chain.

For output index `i` of Vault `v`:

```
salt_i   = wallet.createHmac(protocolID [2, 'vault pqc salt'],
                             keyID String(i), counterparty 'self',
                             data = vaultId bytes)                 // 32 bytes
m_i      = HMAC-SHA1(S1, salt_i) || HMAC-SHA1(S2, salt_i)           // YubiKey, 40 bytes
seed_i   = SHA-256("bsv vault pqc wots seed" || m_i)                // secret
pubSeed_i= SHA-256("bsv vault pqc wots pub seed" || m_i)            // public
wotsPk_i = wotsPlusKeygen(seed_i, pubSeed_i).publicKey              // 104 bytes
           // RFC 8391: pubSeed || otsAddress || ltreeAddress || leaf,
           // layer 0, tree 0, index 0 (SPEC section 4.2)
ecdsaPk_i= wallet.getPublicKey(protocolID [2, 'vault pqc'],
                               keyID "<g>-<i>", counterparty 'self')
lock_i   = WotsPlusRfc8391.lock(HASH160(ecdsaPk_i), SHA-256(wotsPk_i))  // 20 + 32 bytes
```

- `seed_i` and `pubSeed_i` are independent one-way functions of `m_i`, so the
  published `pubSeed_i` reveals nothing about `seed_i`.
- `salt_i` needs the wallet; `m_i` needs a YubiKey. Neither alone gives a seed.
- Each output has its own ECDSA key, so no two outputs share a locking script.

**Key-set check value.** At setup the app stores
`check = HMAC-SHA1(S1, C) || HMAC-SHA1(S2, C)` for the public challenge
`C = SHA-256("bsv vault pqc check" || vaultId)`. At every later tap it asks the
key for the same response and compares. A mismatch means a key from another
set, or slots that something overwrote; the app stops before any signing.

### Native module (`react-native-yubikey`)

New Nitro methods, iOS and Android, both NFC and USB. The secrets `S1`, `S2`
are generated and held in native memory only, so they never cross the JS
bridge (plan call; detail in Plan 1):

- `otpSlotState(serial)` → which slots are configured, and whether each needs
  touch.
- `beginOtpEnrollment()` → native generates `S1`, `S2` for one setup session.
- `writeOtpEnrollment(serial)` → writes `S1` to slot 1 and `S2` to slot 2
  (HMAC-SHA1, variable challenge, no touch flag), then checks both slots with a
  random challenge against the native HMAC.
- `endOtpEnrollment()` → zeroes `S1`, `S2` (also on app background).
- `otpChallenge(serial, challengeHex)` → `HMAC1 ‖ HMAC2` for a 32-byte
  challenge, 40 bytes hex. This is `m_i` for `challenge = salt_i`.

iOS writes slots with raw APDUs to the OTP applet, because YubiKit 4.4.1 has
no slot-write call; challenges use `YKFChallengeResponseSession`. Android uses
yubikit `YubiOtpSession`. The driver (`VaultDriver`, `driver.ts`) and the mock
(`mockYubiKey.ts`) gain the same methods. The mock models two slots per key.

### Toolbox module (`core/services/vaultPqc/`)

- **Store record** `vault_pqc_meta_v1`, per wallet identity and chain, in
  SecureStore with the same wallet-root integrity tag as `vault_meta_v6`.
  Fields: `vaultId`, `createdAt`, enrolled keys (serial, nickname, enrolledAt),
  `check`, `nextIndex`, and the pool: a list of
  `{ index, wotsPublicKeyHash }` (`wotsPublicKeyHash` = SHA-256 of the 104-byte
  WOTS+ public key, 64 hex). Only public data.
- **Basket** `admin vault pqc`. The `admin` prefix keeps it admin-reserved.
- **Setup.** One session, in two phases (builder-check call):
  1. Tap every key and read `otpSlotState`. Refuse a key that is already in
     the Post-quantum key registry. Slot 1 with the factory Yubico OTP
     credential is covered by the setup opt-in. Any other configured slot needs
     a separate confirm for that key.
  2. `beginOtpEnrollment`, then `writeOtpEnrollment` on each key (it writes and
     checks both slots). A failed key can be retried
     while the screen holds the secrets. Store `check` and fill the pool from
     the last key.

  A cancel or an app kill before the last key aborts setup: no Vault record is
  written and the secrets are gone. Keys written so far keep the new slot
  contents; they hold no funds. There is no resume. Minimum 2 keys, maximum 5,
  as R1Comb.
- **Key registry.** Post-quantum keys go into their own device-wide registry,
  separate from `enrolledSerialRegistry`. A PIV reset does not touch the OTP
  slots, so R1Comb's reset protection does not apply to Post-quantum keys, and
  one key may belong to one Vault of each kind.
- **Pool.** Default size 20, refilled to 20 when a tap happens and fewer than 5
  remain. A refill costs 2 HMAC challenges and about 1,000 SHA-256 calls per
  index. A deposit takes the next pool entry and marks it used in the record
  before it builds the transaction. With an empty pool, deposit asks for a tap.
  A deposit that fails before broadcast returns its index to the pool; after a
  broadcast attempt the index stays used.
- **Deposit.** Internal move from the default basket, as R1Comb: the toolbox
  funds it and keeps change. Output: `lock_i` in `admin vault pqc`, with
  versioned customInstructions `{ v: 1, type: 'PQC', generation, index,
  createdAt }` and no secrets. A chain marker with its own protocol
  `[2, 'vault pqc marker']`, key ID `"<chain>:<g>-<i>"`, records the index, as R1Comb
  markers do. Before `signAction`, the app checks that the built output script
  equals `lock_i` from the pool entry (as R1Comb's `outputAuthority` does).
- **Withdraw.** As R1Comb: the value goes to the wallet's default basket only,
  and a partial withdrawal re-locks the remainder into `admin vault pqc` with a
  fresh pool index (builder-check call). Select outputs, build the
  transaction, tap any enrolled key and check `check`. For each input, first
  recompute `lock_i` from the tap and compare it with the real script of the
  listed output; refuse on a mismatch (builder-check call). Then: `sighashPreimage` → `hash256` →
  `wallet.createSignature({ hashToDirectlySign })` → `ecdsaChecksigSignature` →
  `m_i` from the key → `wotsPlusSign` → `unlockingScript`. Verify every input
  with the SDK `Spend` interpreter and the strict flags before `signAction`,
  then broadcast with the same staged flow as R1Comb. Drop `m_i` and the seeds
  after each input.
- **Recovery.** On a new phone: for `g = 1, 2, ...`, scan the
  `[2, 'vault pqc marker']` key IDs `"<chain>:<g>-<i>"` with a gap of pool size + 20,
  and stop at the first generation with no markers. List the outputs at once,
  shown as unverified. The first tap with any enrolled key recomputes each
  found output's lock and confirms it, in batches per tap, then restores
  `check` and refills the pool. Index allocation resumes above the highest
  index found (builder-check call).

### App (`bsv-wallet-app`)

- Vault setup screen: a kind choice, **R1Comb** or **Post-quantum**. A kind the
  wallet already has is not offered.
- Post-quantum setup flow: explain the slot overwrite and get opt-in; tap each
  key (2–5); show progress; finish.
- Vault home: one card per Vault kind that exists. Deposit, withdraw and key
  list as R1Comb, without add, remove or replace for Post-quantum.
- A new flag (pattern `src/home/flags.ts`) hides all Post-quantum UI when off.

### One signature per WOTS+ key

- Each output has a fresh index, so a fresh seed, WOTS+ key and ECDSA key.
- The withdraw flow signs each input once: the WOTS+ key of input `i` signs
  `SHA-256(ecdsaSig_i)` (DER and the `0x41` sighash byte). SPEC section 7
  requires a deterministic ECDSA signer, so that signing the same transaction
  again gives the same message.
- Local `Spend` validation before broadcast stops an invalid transaction from
  ever being published.
- Residual risk, accepted: if a broadcast fails after its signatures were
  published, and the app later builds a different transaction for the same
  outputs, a WOTS+ key signs twice. Only a quantum attacker who can also forge
  the ECDSA signature can use that, and only until the coin is spent.

### Tests

- **First: iPhone hardware spike (go or no-go).** On an iPhone over NFC, write
  an HMAC-SHA1 configuration to both slots, send challenges, and confirm the
  NDEF link behaviour. If it fails, stop and cancel the feature.
- Mock YubiKey with OTP slots; unit tests for derivation (fixed vectors),
  setup, pool, deposit, withdraw and recovery.
- Every withdrawal unlock runs through `Spend` with strict flags in tests.
- Hardware run on one iPhone and one Android phone, over NFC and USB: write,
  challenge, check value, NDEF link behaviour after slot 1 is written.
- One small main-chain deposit and withdrawal before the flag goes on in
  preview builds.

## Calls made after the builder check

Marked in the text as "builder-check call". The owner can override any of
them: the Vault ID from a wallet-derived generation number; recovery that lists
first and verifies at the first tap; partial withdrawal and destinations as
R1Comb; a separate Post-quantum key registry; lock recompute at withdraw and an
output check at deposit; two-phase setup with no resume; an index returned to
the pool when a deposit fails before broadcast, and a recovery gap of pool
size + 20.

## Left to the builder

- Exact screen copy and layout, following the existing Vault screens.
- Native details for the iPhone spike: YubiKit 4.4.1 OTP calls or raw APDUs to
  the OTP applet. The spike result is a go or no-go for the whole feature.
- Pool size and refill threshold, if hardware timing suggests other values.
- Batch size per tap for withdrawals (R1Comb uses 16 inputs per tap).
