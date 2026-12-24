# Post-quantum Vault, Plan 2: toolbox `vaultPqc` module

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give `@bsv/expo-wallet-toolbox` a second, separate Vault kind (setup, pool, deposit, withdraw and chain recovery for `admin vault pqc`), built on the `PostQuantumWallet` template and the YubiKey OTP functions that Plan 1 proved on hardware.

**Architecture:** A new module `core/services/vaultPqc/` sits beside `core/services/vault/` and does not change R1Comb behaviour. It reuses only the hardware primitives (`driver.ts`, `session.ts` `withKeySession`, `hardwareLease.ts`) and the generic transfer exports. Additive edits to shared files: the driver gains an OTP surface, `VaultErrorCode` gains the OTP codes, and `guard.ts` gains the PQC protocol names. Taps go through `withKeySession`, not the PIV `CeremonyController`.

**Tech Stack:** TypeScript, `@bsv/sdk` 4, `@bsv/templates` with `PostQuantumWallet` (2.4.0 candidate), Jest 29 (`jest-expo`), pnpm 11 workspace.

> **Superseded template facts (2026-12-18):** this plan was carried out on the `PostQuantumWallet` template (19,636-byte lock, 2,320-byte unlock, HASH160 of a 64-byte WOTS+ key). The toolbox now uses the canonical `wots-plus-rfc8391` template (`WotsPlusRfc8391`: 39,619-byte lock, 2,361-byte unlock, SHA-256 of a 104-byte RFC 8391 WOTS+ key, WOTS+ signs SHA-256 of the ECDSA signature). The spec has the current facts; the steps below are kept as the historical record.

**Spec:** `docs/superpowers/specs/2026-12-07-vault-wots-pqc-design.md` (hardware results: `docs/superpowers/specs/2026-12-vault-pqc-otp-spike-report.md`)

## Global Constraints

- Never delete or change R1Comb behaviour. Edits to existing Vault files are additive only: `driver.ts`, `mockYubiKey.ts`, `types.ts`, `guard.ts`, `toolboxConfig.ts`, `core/index.ts`, and the test helper `__tests__/vault/testSupport/fakeVaultChain.ts`.
- Basket `admin vault pqc`. One Post-quantum Vault per wallet (identity + chain), main chain and profile 0 only, behind `isVaultEnabled()` **and** a new `vaultPqcEnabled` flag.
- No secret on disk: no OTP secret, no `m_i`, no seed. Store only public data.
- Derivation, exact:
  - `vaultId = hex(createHmac([2,'vault pqc id'], keyID String(g), 'self', utf8("vault pqc id")))`
  - `salt_i = createHmac([2,'vault pqc salt'], keyID String(i), 'self', data = vaultId bytes)` (32 bytes)
  - `m_i = otpChallenge(salt_i)` (40 bytes)
  - `seed_i = SHA-256(utf8("bsv vault pqc wots seed") ‖ m_i)`
  - `pubSeed_i = SHA-256(utf8("bsv vault pqc wots pub seed") ‖ m_i)`
  - `wotsPk_i = wotsPlusPublicKey(seed_i, pubSeed_i)`
  - `ecdsaPk_i = getPublicKey([2,'vault pqc'], keyID "<g>-<i>", 'self')`
  - `lock_i = PostQuantumWallet.lock(hash160(ecdsaPk_i), hash160(wotsPk_i))`
- Check value: `check = otpChallenge(C)` with `C = SHA-256(utf8("bsv vault pqc check") ‖ vaultId bytes)`. Every later tap compares it before any signing.
- Sizes: lock 19,636 bytes; declared `unlockingScriptLength` 2,320 (`PostQuantumWallet.maxUnlockingScriptLength`).
- Pool: size 20; refill to 20 at a tap when fewer than 5 remain. Recovery gap: pool size + 20 = 40.
- Keys: 2 to 5 per Vault, added only in the setup session. No add, remove or rotation later.
- Marker: 1-sat P2PKH to `getPublicKey([2,'vault pqc marker'], keyID "<chain>:<g>-<i>", 'self')`, at the output index after the vault output. No descriptor output.
- Withdrawals go to the default basket only. A remainder of at least `VAULT_DEPOSIT_MIN` (100,000) re-locks to a fresh pool index.
- Strict local `Spend` validation (`R1C_VERIFY_FLAGS`) of every input before `signAction`. Staged `noSend` → `sendWith` broadcast as R1Comb. No abort after a broadcast attempt.
- Export names in `core/index.ts` are unique (prefix `vaultPqc` / `VAULT_PQC_`), because the index uses `export *`.
- Driver rules from Plan 1: await `beginOtpEnrollment` before any write or end. OTP calls never surface `touch-timeout`; map it to `wrong-key`.
- Build files and logs go to `/Volumes/External/eas-builds`. Tell the owner if it is not mounted.

## Plan decisions beyond the spec

- The ECDSA key ID is `"<g>-<i>"`, not `String(i)`. With `String(i)`, two generations would reuse the same ECDSA key for the same index.
- The marker key ID is `"<chain>:<g>-<i>"`, not `"<g>-<i>"`. R1Comb also keys markers by chain, which keeps the networks apart.
- There is no descriptor output. The scan position gives `g` and `i`, and nothing else is needed to rebuild a lock.
- The PIV `CeremonyController` is not reused. It is PIN- and `signEcdsa`-bound, so taps use `withKeySession` instead.

## Review Focus

1. **A key from another set, or a key whose slots something overwrote.** Expected: refused with `pqc-check-mismatch` before any `createSignature` or WOTS+ signing. Covered: Task 5 test `refuses a key whose check value differs`.
2. **A deposit fails before broadcast.** Expected: its index goes back to the pool, and the next deposit reuses it; no index is lost or used twice. Covered: Task 8 test `returns the index when createAction fails`.
3. **The pool is empty and no key is near.** Expected: the deposit refuses with `pqc-pool-empty`. It does not derive a lock without a tap. Covered: Task 8 test `refuses with an empty pool`.
4. **A listed output's script differs from the recomputed `lock_i`.** Expected: the withdrawal refuses that input before signing. Covered: Task 9 test `refuses an output whose lock differs`.
5. **The app restarts with an empty store but outputs on chain.** Expected: recovery finds every generation and index, shows the outputs unverified, and verifies them at the first tap. Index allocation resumes above the highest found. Covered: Task 10 tests.

---

### Task 1: Template dependency and adapter

**Files:**
- Modify: `pnpm-workspace.yaml` (`catalog` and `overrides` entries for `@bsv/templates`), `packages/expo-wallet-toolbox/package.json` (peer range), `pnpm-lock.yaml`
- Create: `packages/expo-wallet-toolbox/core/services/vaultPqc/template.ts`
- Test: `packages/expo-wallet-toolbox/__tests__/vaultPqc/template.test.ts`

**Interfaces:**
- Produces: `template.ts` re-exports `PostQuantumWallet`, `wotsPlusPublicKey`, `wotsPlusSign`, `wotsPlusVerify` from `@bsv/templates/PostQuantumWallet.ts`, and `VAULT_PQC_LOCK_LEN = 19636`, `VAULT_PQC_UNLOCK_LEN = 2320`.

- [ ] **Step 1: Point the workspace at the PR build.** Build the ts-stack PR branch package (`cd ~/git/ts-stack-pq-wallet/packages/helpers/ts-templates && pnpm build`). Set `'@bsv/templates': 'link:../ts-stack-pq-wallet/packages/helpers/ts-templates'` in both `catalog` and `overrides`, relax the toolbox peer to `>=2.2.0`, and run `pnpm install`. Add a line `# TEMPORARY (PR 1858): switch to ^2.4.0 in Task 12` above each changed entry.
- [ ] **Step 2: Write the failing test** `template.test.ts`:
  - `lock` with 20-byte hashes gives 19,636 bytes, and `PostQuantumWallet.maxUnlockingScriptLength === VAULT_PQC_UNLOCK_LEN`.
  - A full spend validates through `@bsv/sdk` `Spend` with `R1C_VERIFY_FLAGS`. Build it with `sighashPreimage` → `ecdsaChecksigSignature` (sign with a `PrivateKey` over `hash256(preimage)`) → `wotsPlusSign` → `unlockingScript`.
- [ ] **Step 3: Run it.** `pnpm jest --watchman=false packages/expo-wallet-toolbox/__tests__/vaultPqc/template.test.ts`. Expected: FAIL (`template.ts` missing).
- [ ] **Step 4: Write `template.ts`.**
- [ ] **Step 5: Run it.** Expected: PASS. Then `pnpm jest --watchman=false packages/expo-wallet-toolbox/__tests__/vault` stays green.
- [ ] **Step 6: Commit** `feat(vault-pqc): PostQuantumWallet template dependency (temporary link to PR 1858 build)`.

### Task 2: OTP driver surface and error codes

**Files:**
- Modify: `core/services/vault/driver.ts`, `core/services/vault/mockYubiKey.ts`, `core/services/vault/types.ts`
- Test: `__tests__/vaultPqc/otpDriver.test.ts`

**Interfaces:**
- Produces, in `driver.ts`:
  - `export interface VaultOtpDriver` with:
    - `otpSlotState(expectedSerial: string): Promise<OtpSlotState>`
    - `beginOtpEnrollment(): Promise<void>`
    - `writeOtpEnrollment(expectedSerial: string): Promise<void>`
    - `endOtpEnrollment(): void`
    - `otpChallenge(expectedSerial: string, challengeHex: string): Promise<string>` (80 hex)
  - `export interface OtpSlotState { slot1: { configured: boolean; touch: boolean }; slot2: { configured: boolean; touch: boolean } }`
  - `export function getVaultOtpDriver(): (VaultDriver & VaultOtpDriver) | null`. It uses the same selection as `getVaultDriver()`, and returns null when the native module lacks the OTP methods.
- `types.ts`: add `'otp-no-enrollment' | 'otp-slot-protected' | 'otp-verify-failed' | 'otp-bad-challenge' | 'pqc-check-mismatch' | 'pqc-pool-empty' | 'pqc-not-enrolled'` to `VaultErrorCode`.
- `MockYubiKey implements VaultOtpDriver`:
  - Per-serial slot secrets, and a pending enrollment pair.
  - HMAC-SHA1 over the 32-byte challenge, with the `@bsv/sdk` `Hash`.
  - Test knobs: `setOtpSlotProtected(slot: 1|2)` and `presetOtpSlots(serial, s1Hex, s2Hex)`.

- [ ] **Step 1: Write the failing tests:**
  - The mock: begin → write A → write B → `otpChallenge` is equal on A and B, and different after a new begin + write on A.
  - Write without begin → `otp-no-enrollment`.
  - Wrong serial → `serial-mismatch`.
  - A protected slot → `otp-slot-protected`.
  - A 31-byte challenge → `otp-bad-challenge`.
  - Adapter: a native `VAULT_ERR:touch-timeout:x` on `otpChallenge` maps to `wrong-key`.
  - The adapter parses `{"response":…}` and rejects a 79-hex response.
- [ ] **Step 2: Run** `pnpm jest --watchman=false packages/expo-wallet-toolbox/__tests__/vaultPqc/otpDriver.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Extend the local `NativeYubiKeyPiv` with the five Nitro methods, and add them to `adaptNative` with `parse`. `beginOtpEnrollment` must be awaited by callers (document it on the interface).
- [ ] **Step 4: Run** the test, then the whole `__tests__/vault` folder. Expected: PASS.
- [ ] **Step 5: Commit** `feat(vault-pqc): OTP driver surface, mock and error codes`.

### Task 3: Derivation

**Files:**
- Create: `core/services/vaultPqc/derive.ts`
- Test: `__tests__/vaultPqc/derive.test.ts`

**Interfaces:**
- Consumes: the Task 1 template exports.
- Produces:
  - `type PqcWallet = Pick<WalletInterface, 'createHmac' | 'getPublicKey' | 'createSignature'>`
  - `deriveVaultId(w, admin, g: number): Promise<string>`
  - `deriveSalt(w, admin, vaultId: string, i: number): Promise<number[]>`
  - `checkChallenge(vaultId: string): string` (64 hex)
  - `wotsKeysFromM(mHex: string): { seed: number[]; pubSeed: number[]; publicKey: number[] }`
  - `ecdsaKeyId(g: number, i: number): string`, which returns `"<g>-<i>"`
  - `deriveEcdsaPublicKey(w, admin, g, i): Promise<string>`
  - `buildLock(ecdsaPublicKeyHex: string, wotsPublicKey: number[]): LockingScript`
  - `markerKeyId(chain: string, g: number, i: number): string`, which returns `"<chain>:<g>-<i>"`
  - Constants `VAULT_PQC_ID_PROTOCOL`, `VAULT_PQC_SALT_PROTOCOL`, `VAULT_PQC_KEY_PROTOCOL = [2,'vault pqc']` and `VAULT_PQC_MARKER_PROTOCOL`.

- [ ] **Step 1: Write the failing tests.** Use a `CompletedProtoWallet` with a fixed root key and a fixed `m_i` of 40 bytes:
  - Pin `deriveVaultId(g=1)` and `deriveVaultId(g=2)`, and assert that they differ.
  - Pin `deriveSalt` for i=0 and i=1, and the `wotsKeysFromM` public key hex.
  - Assert that `seed` and `pubSeed` differ and that `buildLock` is 19,636 bytes.
  - The same `m_i` and different `(g,i)` give a different lock.

  Generate the pinned hex once from the implementation, then review it against the formulas in Global Constraints by hand.
- [ ] **Step 2: Run** `…/__tests__/vaultPqc/derive.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `derive.ts`** exactly as the formulas in Global Constraints.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(vault-pqc): key, salt and lock derivation`.

### Task 4: Store, authority tag and key registry

**Files:**
- Create: `core/services/vaultPqc/store.ts`, `core/services/vaultPqc/metaAuthority.ts`, `core/services/vaultPqc/serialRegistry.ts`
- Test: `__tests__/vaultPqc/store.test.ts`

**Interfaces:**
- Produces:
  - `interface VaultPqcMeta { v: 1; vaultId: string; generation: number; createdAt: number; keys: { serial: string; nickname: string; enrolledAt: number }[]; check: string; nextIndex: number; pool: { index: number; wotsPublicKeyHash: string }[] }`
  - `vaultPqcStore`, with `configureScope`, `clearScope`, `captureScopeToken`, `assertScope`, `getMeta`, `writeMeta(token, meta, tagger)`, `takePoolEntry(token, tagger): Promise<{ index; wotsPublicKeyHash }>` (throws `pqc-pool-empty`), `returnPoolEntry(token, entry, tagger)`, `addPoolEntries(token, entries, tagger)`, `clear(token)` and `isEnrolled()`. Every write recomputes the tag through `tagger`, then writes the meta and then the tag, as `writeMetaAndTag` does.
  - Keys `vault_pqc_meta_v1_<chain>_<identityKey>` and `vault_pqc_meta_authority_tag_v1_<chain>_<identityKey>`, SecureStore with `WHEN_UNLOCKED_THIS_DEVICE_ONLY`.
  - `computeVaultPqcMetaTag(w, admin, meta, scope)` and `verifyVaultPqcMetaTag(...)` with protocol `[2,'vault pqc meta']`, keyID `"<chain>:meta"`, and canonical `{v:1, kind:'vault-pqc-meta', identityKey, chain, vaultId, generation, createdAt, keys:[serial…], check, nextIndex, pool}`. Nicknames and `enrolledAt` are excluded from the tag.
  - `vaultPqcSerialRegistry` with `record`, `forget`, `has` and `clearAll` (AsyncStorage key `vault_pqc_serial_registry_v1`).
  - `isVaultPqcMeta(x): x is VaultPqcMeta`: a strict field allowlist, `vaultId` 64 hex, `generation >= 1`, 2–5 keys, `check` 80 hex, unique pool indices `< nextIndex`.

- [ ] **Step 1: Write the failing tests:**
  - A round-trip write/read with a valid tag.
  - A tampered `pool` entry fails `verifyVaultPqcMetaTag`.
  - `takePoolEntry` returns the lowest index and removes it. `returnPoolEntry` puts it back.
  - An empty pool → `pqc-pool-empty`.
  - A scope change between capture and write → `scope-changed`.
  - `isVaultPqcMeta` rejects an extra field, 1 key, 6 keys and a duplicate pool index.
- [ ] **Step 2: Run** `…/__tests__/vaultPqc/store.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement,** mirroring `vaultStore.ts` (mutation queue, scope token, parse guards) and `metaAuthority.ts`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(vault-pqc): store, authority tag and key registry`.

### Task 5: Tap session

**Files:**
- Create: `core/services/vaultPqc/tap.ts`
- Test: `__tests__/vaultPqc/tap.test.ts`

**Interfaces:**
- Consumes: `getVaultOtpDriver`, `withKeySession`, `acquireVaultHardwareLease`, and the Task 3–4 exports.
- Produces: `withPqcTap<T>(reason: string, enrolled: string[], expectedCheck: string | null, vaultId: string, work: (tap: PqcTap) => Promise<T>): Promise<T>`, where `PqcTap = { serial: string; challenge(hex32: string): Promise<string> }`.
  - It opens one session for any key in `enrolled`. A key outside it → `pqc-not-enrolled`.
  - When `expectedCheck` is set, it compares `challenge(checkChallenge(vaultId))` first, and refuses with `pqc-check-mismatch` before `work`.
  - It calls `assertCurrent()` around each challenge.

- [ ] **Step 1: Write the failing tests:**
  - With the mock and a preset matching key, `work` runs and `challenge` returns 80 hex.
  - `refuses a key whose check value differs`: `pqc-check-mismatch`, and `work` never runs.
  - A key not in `enrolled` → `pqc-not-enrolled`.
  - A second tap while one is open → `ceremony-active`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(vault-pqc): one-tap OTP session with key-set check`.

### Task 6: Setup

**Files:**
- Create: `core/services/vaultPqc/setup.ts`, `core/services/vaultPqc/recovery.ts` (only `findHighestGeneration` in this task)
- Test: `__tests__/vaultPqc/setup.test.ts`

**Interfaces:**
- Produces:
  - `previewPqcKey(): Promise<{ serial: string; slots: OtpSlotState; registered: boolean }>`: one tap that reads the slot state.
  - `setupVaultPqc(w, admin, keys: { serial: string; nickname: string; overwriteSlot2: boolean }[], onProgress?): Promise<VaultPqcMeta>`.

  Steps inside `setupVaultPqc`:
  1. Refuse when a Post-quantum Vault exists, or when a serial is in the registry.
  2. Refuse a configured slot 2 without `overwriteSlot2`.
  3. `g = findHighestGeneration(...) + 1`. `findHighestGeneration(w, admin, lookup, chain): Promise<number>` lives in `recovery.ts`: it probes the marker at index 0 of `g = 1, 2, …` through `VaultChainLookup` and returns the last `g` with marker history (0 when none).
  4. Await `beginOtpEnrollment`.
  5. Write each key in its own tap, with a retry allowed per key.
  6. Compute `check` on the last key, and fill the pool (20 entries) in that same tap.
  7. Write the meta with its tag, record the serials, and `endOtpEnrollment` in `finally`.

  A cancel or a failure before step 7 writes nothing to the store.

- [ ] **Step 1: Write the failing tests:**
  - Two mock keys → meta with 2 keys, 20 pool entries, indices 0–19, `nextIndex` 20, and a valid tag. Both keys give the same `check`.
  - A third key fails once, then the retry succeeds.
  - Cancel after key 1 → no meta, and `endOtpEnrollment` called.
  - 1 key or 6 keys → `template-invalid`.
  - A configured slot 2 without `overwriteSlot2` → refused before any write.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(vault-pqc): setup session with shared OTP secret and pool`.

### Task 7: Guard protocol names

**Files:**
- Modify: `core/services/vault/guard.ts` (`VAULT_PROTOCOL_NAMES`, sensitive-action check)
- Test: `__tests__/vaultPqc/guard.test.ts`

- [ ] **Step 1: Write the failing test.** A non-admin originator is refused `createHmac`, `getPublicKey` and `createSignature` under each of `vault pqc id`, `vault pqc salt`, `vault pqc`, `vault pqc marker` and `vault pqc meta`. An action that spends a `PostQuantumWallet` lock is sensitive.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Add the five names,** and use `PostQuantumWallet.isPostQuantumWallet` in the lock recognizer.
- [ ] **Step 4: Run** the test and the whole `__tests__/vault` folder. Expected: PASS.
- [ ] **Step 5: Commit** `fix(vault-guard): protect the Post-quantum Vault protocol names`.

### Task 8: Deposit

**Files:**
- Create: `core/services/vaultPqc/deposit.ts`
- Modify: `__tests__/vault/testSupport/fakeVaultChain.ts` (forward `createSignature` to the inner `CompletedProtoWallet`)
- Test: `__tests__/vaultPqc/deposit.test.ts`

**Interfaces:**
- Produces: `depositToVaultPqc(w: VaultWallet & PqcWallet, admin: string, satoshis: number, opts?: VaultTransferOptions): Promise<{ txid: string; index: number }>`.
  - Same gates as `depositToVault`: release, mainnet, profile 0, `VAULT_DEPOSIT_MIN`, online, private backup.
  - The meta tag is verified before use.
  - It takes a pool entry and builds outputs `[vault (lock_i, basket 'admin vault pqc', customInstructions {v:1,type:'PQC',generation,index,createdAt}, tags ['vault']), marker]`.
  - It checks that the built vault output equals `lock_i`, the ECDSA key from the wallet plus the pool `wotsPublicKeyHash`.
  - Staged `noSend` → `sendWith`.

- [ ] **Step 1: Write the failing tests** with `FakeVaultWallet` and a seeded meta:
  - A deposit creates the two outputs and uses pool index 0.
  - `returns the index when createAction fails`: index 0 is back in the pool, and the next deposit uses it.
  - `refuses with an empty pool`: `pqc-pool-empty`, and no `createAction` call.
  - A wallet that changes the vault output script before signing → refused.
  - Below `VAULT_DEPOSIT_MIN` → refused.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Copy the needed non-exported helpers from `transfers.ts` into `vaultPqc/transferHelpers.ts`, unchanged in behaviour, with a header comment naming their origin. Do not export them from `transfers.ts`.
- [ ] **Step 4: Run** the test and the whole `__tests__/vault` folder. Expected: PASS.
- [ ] **Step 5: Commit** `feat(vault-pqc): deposit from the pool`.

### Task 9: Withdraw

**Files:**
- Create: `core/services/vaultPqc/withdraw.ts`
- Test: `__tests__/vaultPqc/withdraw.test.ts`

**Interfaces:**
- Produces: `withdrawFromVaultPqc(w, admin, amount: number | 'all', reason: string, opts?): Promise<VaultSpendResult>`.
  - It selects from `admin vault pqc` (largest first, at most `VAULT_MAX_INPUTS`).
  - It runs `createAction` with `version 1`, `unlockingScriptLength: VAULT_PQC_UNLOCK_LEN`, the `inputBEEF` of the listed outputs, and outputs to the default basket.
  - It opens one `withPqcTap`. For each input, in order:
    1. `m_i` = `tap.challenge(salt_i)`.
    2. Recompute `lock_i` and compare it with the listed script; refuse on a mismatch.
    3. `preimage` = `PostQuantumWallet.sighashPreimage`.
    4. `der` = `createSignature({ hashToDirectlySign: hash256(preimage), protocolID [2,'vault pqc'], keyID "<g>-<i>", counterparty 'self' })`.
    5. `sigE` = `ecdsaChecksigSignature(der, preimage, ecdsaPk_i)`.
    6. `wotsPlusSign(sigE, seed_i, pubSeed_i)`.
    7. `unlockingScript`.
    8. Drop `m_i` and the seeds.
  - Then `verifyVaultInput`-style strict `Spend` for every input, and `signAction`.
  - A remainder of at least 100,000 re-locks with a fresh pool entry (or a tap-time refill) and a marker.
  - Refill the pool in the same tap when fewer than 5 entries remain.

- [ ] **Step 1: Write the failing tests:**
  - Withdraw all from 2 deposits → one tx; every input passes `Spend` with `R1C_VERIFY_FLAGS`; the outputs go to the default basket.
  - A partial withdrawal → a remainder output in `admin vault pqc` with a new index, plus a marker.
  - `refuses an output whose lock differs`: a forged listed output → refused, and `createSignature` never called.
  - A key from another set → `pqc-check-mismatch` before any signature.
  - The pool falls below 5 → refilled to 20 in the same tap.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(vault-pqc): withdraw with ECDSA and WOTS+ per input`.

### Task 10: Chain recovery

**Files:**
- Modify: `core/services/vaultPqc/recovery.ts`
- Test: `__tests__/vaultPqc/recovery.test.ts`

**Interfaces:**
- Consumes: `findHighestGeneration` from Task 6.
- Produces:
  - `scanVaultPqc(w, admin, lookup, chain, gap = 40): Promise<{ generation: number; outputs: { txid; vout; satoshis; index; verified: false }[]; highestIndex: number }>`.
    - It scans `g = 1, 2, …` until a generation has no marker.
    - For the last generation with markers, it internalizes the confirmed vault outputs into `admin vault pqc`.
  - `verifyRecoveredVaultPqc(w, admin, …)`: one tap, which recomputes each found lock and fails on any mismatch. It rebuilds the meta (`check` from the tap; keys from the tapped serial only, nickname "Recovered key"), refills the pool, and sets `nextIndex = highestIndex + 1`.
  - Uses `VaultChainLookup` from `markerLookup.ts`.

- [ ] **Step 1: Write the failing tests** with `FakeChain` / `fakeChainLookup`:
  - Two deposits in g=1, then an empty store → the scan finds both, unverified.
  - The verify tap marks them verified; the next deposit uses index 2 or higher.
  - Generations 1 and 2 on chain → the scan returns g=2.
  - A recompute mismatch at the verify tap → refused, and no meta written.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(vault-pqc): chain recovery by generation and marker`.

### Task 11: Gating and exports

**Files:**
- Modify: `core/toolboxConfig.ts` (field `vaultPqcEnabled`, `isVaultPqcAvailable(chain, profileIndex)`), `core/index.ts` (export the `vaultPqc` modules)
- Modify: `core/context/WalletContext.tsx`: call `vaultPqcStore.configureScope` / `clearScope` at every site that configures or clears `vaultStore` (about lines 2852, 3180, 3228, 4062, 4074 and 4183).
- Test: `__tests__/vaultPqc/gating.test.ts`

- [ ] **Step 1: Write the failing test:**
  - `isVaultPqcAvailable` is false unless `vaultEnabled` and `vaultPqcEnabled` are both true, the chain is `main` and the profile is 0.
  - `depositToVaultPqc` and `setupVaultPqc` refuse with `not-released` when it is false.
  - Every `vaultPqc` export is importable from `core/index.ts`.
  - Configuring and clearing the wallet scope configures and clears `vaultPqcStore` too, so that a wallet switch leaves no stale scope behind.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Add the gate check to setup, deposit and withdraw.
- [ ] **Step 4: Run** `pnpm test:unit` and `pnpm tsc --noEmit -p packages/expo-wallet-toolbox` (or the repo's typecheck script). Expected: all pass.
- [ ] **Step 5: Commit** `feat(vault-pqc): release gate and exports`.

### Task 12: Published template (blocked until `@bsv/templates` 2.4.0 is on npm)

- [ ] **Step 1:** `npm view @bsv/templates versions` shows `2.4.0` or later. If not, stop and report blocked.
- [ ] **Step 2:** Replace the two `link:` entries with `^2.4.0`. Set the toolbox peer to `^2.4.0`. Add a `minimumReleaseAgeExclude` entry if the release is younger than the minimum age. Run `pnpm install`.
- [ ] **Step 3:** Run `pnpm test:unit` and the typecheck. Expected: all pass.
- [ ] **Step 4: Commit** `chore(vault-pqc): use the published @bsv/templates 2.4.0`.
