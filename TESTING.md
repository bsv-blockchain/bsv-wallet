# Testing

BSV Wallet is a React Native + Expo app. The wallet logic and screens live in `packages/expo-wallet-toolbox`. Tests stay off mainnet: chain clients are mocked, sends used in these suites pass `noSend`, and the only keys are fixtures or keys generated in the test process.

## Why these tools

Jest with `jest-expo` and React Native Testing Library is already how this repo tests. The suite is thousands of cases written against that preset (SQLite via `node:sqlite`, the BRC-185 router, screen renders). Vitest would mean a second transform of the same React Native modules, so the new layers stay on Jest.

End-to-end uses Playwright (Chromium). The browser wallet bridge is an HTTP loopback on `127.0.0.1`, which is what Android Chrome and the `bsv-browser` client speak. A real browser can drive that without a phone. Maestro drives the installed iOS and Android apps (see [Device end-to-end (Maestro)](#device-end-to-end-maestro)). Those jobs need a harness build and a simulator or emulator, so they run only for the `release` label, a `v*` tag, or by hand. They are not a substitute for the Playwright gate.

## Vault PIV slots

Vault enrollment, occupancy, attestation and signing take an optional retired
slot. Jest covers the default (`0x82`), the range `0x82`–`0x95`, rejection of
`0x9A`/`0x9C`/`0x9D`/`0x9E`/`0x9B`/`0xF9`/`0x80`/`0x81`, first-empty selection,
and `no-free-vault-slot`. It also covers the two enrollment paths: a new
YubiKey (factory PIN) and a YubiKey already in use (its own PIN, the
management key read from the card behind it, the next empty slot). The mock
card gives out that management key only after a correct PIN, as a real card
does. The Android unit suite is `packages/react-native-yubikey/android` →
`VaultPivSlotTest`, `PivmanDataTest` (the `ykman` PIN-protected key format) and
the attestation test, which binds the statement to the selected slot.

No Jest test reaches a real YubiKey. Before release, run on hardware: set up a
new YubiKey, add a second Vault key to it from a second phone with the same
PIN, and check with `ykman piv info` that the card reports a PIN-protected
management key.

```bash
pnpm exec jest packages/expo-wallet-toolbox/__tests__/vault/pivSlot.test.ts packages/expo-wallet-toolbox/__tests__/vault/vaultKeyService.test.ts --watchman=false
```

## Layers

| Layer            | What it covers                                                                                                                                | Command                 |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| Unit             | Keys, shares, storage SQL, pay rails, permissions, bridge protocol, and the app-root config tests in `__tests__/`                             | `pnpm test:unit`        |
| Component        | Screens and sheets under `packages/expo-wallet-toolbox/__tests__/ui`                                                                          | `pnpm test:ui`          |
| Integration      | Module journeys (restore → SQLite → testnet address → P2PKH send → approved BRC-100 `createAction`) plus the existing bridge integration test | `pnpm test:integration` |
| All of the above | Default local suite                                                                                                                           | `pnpm test`             |
| End-to-end       | Chromium: create, restore, receive, settings, connect, approve, pay 1 sat with `noSend`                                                       | `pnpm test:e2e`         |
| Coverage         | `pnpm test` without the byte-budget file, writing `coverage/`. CI runs this as `pnpm test:ci`                                                 | `pnpm test:coverage`    |

`pnpm test` does not launch a browser. `pnpm test:e2e` does. The first e2e run needs Chromium:

```bash
pnpm exec playwright install chromium
pnpm test:e2e
```

On Linux CI the browser install is `pnpm exec playwright install --with-deps chromium`.

## What the end-to-end test drives

`e2e/bridge-wallet.e2e.test.ts` starts the real loopback router and the real bridge dispatcher, bundles `e2e/browser/page.ts` (the Android loopback page client) and opens it in Chromium at `http://localhost`. The page:

1. Creates a wallet and restores the same phrase (real BIP-39 / BIP-32).
2. Shows a testnet receive address derived from that key.
3. Reads settings as testnet with broadcasts off.
4. Connects as a site, using the launch-intent and describe/connect proofs.
5. Asks for the identity key. The call parks until **Approve** is clicked (real consent store).
6. Pays 1 satoshi. The wallet records `noSend: true` and returns a fixture txid. No transaction is broadcast.

## Device end-to-end (Maestro)

Maestro drives the installed iOS and Android apps. The flows are YAML, the same shape used for the sibling wallets. They run against a **harness build** that cannot select mainnet and never talks to a real broadcaster.

### Why Maestro

The app is Expo SDK 57 with a development client, the New Architecture, and Nitro modules (secp, the transaction engine, YubiKey, local payments) plus React Native Firebase. Detox has to be linked into the native projects that `expo prebuild` regenerates, and that link fights this setup. Maestro talks to the installed binary from outside, on an iOS simulator and an Android emulator, locally and in CI. `testID`s are already how the bridge sheets are addressed.

A harness build is a normal release-or-debug binary with `EXPO_PUBLIC_E2E=true`. It is not Expo Go, and it does not need Metro once the JavaScript is bundled.

### What the harness changes

Nothing changes unless `EXPO_PUBLIC_E2E` is the string `true`. Development and production profiles do not set it.

When it is set, `app/_layout.tsx` passes `e2e: { broadcasterUrl }` into `configureToolbox` and turns backup, the vault, and push off. The toolbox then:

- Opens **testnet**. A request for mainnet, including a stored profile, is forced to test. The network picker does not offer Mainnet. `configureToolbox` throws if an E2E config also names mainnet services, a backup URL, the vault, or push.
- Stores a new key **without a biometric prompt** (`dev-plain`), so a simulator with Face ID enrolled and one with nothing enrolled take the same path. Relaunch is the unlock journey.
- On Pay → review → Send for a BSV address, posts `{ chain: "test", to, satoshis }` to the mock and stays on the review step. The real address rail is not called. The mock **never forwards** a transaction.

The mock listens on port 8787.

| Where the app runs | Broadcaster URL                   |
| ------------------ | --------------------------------- |
| Android emulator   | `http://10.0.2.2:8787`            |
| iOS simulator      | `http://127.0.0.1:8787`           |
| Anywhere else      | `EXPO_PUBLIC_E2E_BROADCASTER_URL` |

`plugins/withE2eCleartext.js` allows that HTTP only when the prebuild sees `EXPO_PUBLIC_E2E=true`. A production prebuild does not.

The EAS profile is `e2e` in `eas.json` (internal APK, iOS simulator). Local scripts use `expo prebuild` plus a release Android APK or an iOS Release simulator build, which do not need Apple or Play signing. The Android release variant is signed with the debug keystore from the Expo template. A debug APK does not embed the JavaScript bundle and waits for Metro, so it is not a harness binary. The harness turns R8 and resource shrinking off for that APK. The store build in `app.json` still minifies.

The application id stays `org.bsvblockchain.wallet`. An E2E install shares the keychain with a normal install of this app. Use a dedicated simulator or emulator. Do not install the harness over a wallet that holds funds.

### The recovery phrase

`e2e/fixtures/bip39-test-vector.txt` is the **published BIP-39 test vector** (`abandon` × 11, then `about`). It is not a secret, and it is not a wallet anyone should fund. The restore flow types it. The harness cannot put that wallet on mainnet. Do not replace the file with any other phrase. The scripts refuse to start if the file changes.

The send flow pays `mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn`, a public testnet address (version byte `0x6f`), not a key.

### Flows

| Flow                           | What it covers                                                                                                                                                          |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `01-first-launch`              | Fresh install: balance, Pay, Get paid, empty history, import prompt, no Vault button, Settings locked to Testnet                                                        |
| `02-create-wallet`             | Create New Wallet, the recovery words, the app's own 15s delay, Confirm, home without the import prompt                                                                 |
| `03-restore-and-unlock`        | Import the BIP-39 test vector, empty history, relaunch with no biometric unlock                                                                                         |
| `04-send`                      | Pay form, review, confirm, mock broadcaster receipt                                                                                                                     |
| `05-receive-and-history`       | Get paid → BSV address, QR, copy chip, empty activity                                                                                                                   |
| `06-settings-and-screens`      | Profile switcher (shows Testnet), Profile, Identifier, Contacts, New Contact, Trust, Connections, Debugging, Troubleshooting, Vault unavailable, Settings, log out      |
| `07-pair-permission-deeplinks` | `bsv-wallet://pair` Approve/Reject, the BRC-100 connection sheet (`bridge-deny` / `bridge-approve`), retired `/payments` link, blocked external import link, `peerpay:` |
| `08-scan-shares`               | Scan Backup Shares, including the camera permission buttons when the OS shows them                                                                                      |

`02-create-wallet` waits up to 40s for Confirm because the screen hides it for 15s on purpose (`HANDWRITTEN_BACKUP_DELAY_MS`). That wait is not a retry. Flows do not retry a failed assertion.

### Run it locally

Install Maestro once:

```bash
curl -Ls "https://get.maestro.mobile.dev" | bash
```

Boot a simulator or emulator, then:

```bash
npm run e2e:android    # prebuild, release APK, install, mock, Maestro
npm run e2e:ios        # macOS only: prebuild, Release simulator build, mock, Maestro
npm run e2e            # app already installed; starts the mock and runs Maestro
npm run e2e:mock       # only the mock, on port 8787
```

`E2E_SKIP_BUILD=1` skips the native build. `E2E_CLEAN=1` passes `--clean` to prebuild. The first Android build, and every iOS build, compiles the Nitro modules and (on iOS) React Native from source. Expect that to take a long time.

The mock's unit tests do not need a device:

```bash
node --test e2e/mock/server.test.mjs
```

The harness rules (no mainnet, no biometric probe) are also covered by Jest:

```bash
npx jest packages/expo-wallet-toolbox/__tests__/e2e/harness.test.ts
```

#### Add a flow

1. Add `testID`s on the controls the flow taps. Prefer an id over copy. Do not change behaviour to make a screen easier to reach.
2. Put the YAML in `e2e/flows/`. Give it an `appId: org.bsvblockchain.wallet` header. Shared steps go in `e2e/subflows/` and are pulled in with `runFlow`.
3. Start from a fresh install (`e2e/subflows/launch-fresh.yaml`) unless the flow is specifically about a relaunch.
4. Point any new network call at the mock, and teach `e2e/mock/server.mjs` to answer it without forwarding.
5. Run `npm run e2e` (or one file: `maestro test --config e2e/config.yaml -e E2E_MNEMONIC=... e2e/flows/04-send.yaml` from a shell that has sourced `e2e/scripts/common.sh`).

`e2e/subflows/go-home.yaml` opens `bsv-wallet://`, which lands on the wallet. Use it instead of counting back buttons.

#### Debug a failure

Maestro writes screenshots and a hierarchy into `e2e/artifacts/` (`--debug-output`). The mock appends one JSON line per request to `e2e/mock/requests.log`. Both paths are gitignored.

Useful checks:

- The screen never shows `e2e-harness`. The installed binary was not built with `EXPO_PUBLIC_E2E=true`, it is a debug APK still waiting for Metro, or it was installed before a prebuild that included `withE2eCleartext`. Rebuild the release APK. `E2E_CLEAN=1` if the native project already existed. On a slow emulator, a "System UI isn't responding" dialog can cover the marker. `launch-fresh` taps Wait. Do not tap Close app.
- Send fails with a connection error. The mock is not running, or the device cannot reach the host. An emulator uses `10.0.2.2`. A physical device needs `EXPO_PUBLIC_E2E_BROADCASTER_URL=http://<lan-ip>:8787` at **bundle** time, then a rebuild.
- Create sits on "Secure Your Wallet". Continue is `biometric-continue`. The harness must not raise a system biometric sheet. If it does, the binary is not a harness build.
- Restore does not finish. Confirm `E2E_MNEMONIC` is the fixture line. The scripts set it. A hand-run `maestro test` must pass `-e E2E_MNEMONIC=...`.
- Android cleartext is blocked. Prebuild ran without `EXPO_PUBLIC_E2E=true`, so `android:usesCleartextTraffic` was not set.

On a booted emulator, `adb logcat` is the app log. On a booted simulator, `xcrun simctl spawn booted log show --last 5m` is the same idea. `maestro hierarchy` prints the accessibility tree of the current screen.

### Device CI

The device jobs do not run on an ordinary pull request or push. The repo has no pre-existing release label, so both workflows use one label, `release`. Create that label in the repository (this token cannot), then apply it to the pull request that should be gated. A later push to a pull request that still carries `release` runs the suite again. Pushing a version tag `v*` (the same pattern as Publish APK) is the backstop, and `workflow_dispatch` starts a run by hand.

| Workflow                            | When                                                                                                                                                                                                              | Runner                           |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `.github/workflows/e2e-android.yml` | Label `release`, a later push while it is applied, tag `v*`, `workflow_dispatch`                                                                                                                                  | `ubuntu-latest`, API 34 emulator |
| `.github/workflows/e2e-ios.yml`     | The same gate. The job selects the newest Xcode 26 (Swift tools 6.2). On 26.2 or 26.3 it compiles ExpoModulesCore as Swift 5.10; 26.4+ compiles it as shipped. Then the Rust xcframeworks and the simulator build | `macos-15` simulator             |

Jest runs in `.github/workflows/ci.yml` (see [CI](#ci)), and `publish.yaml` stays the npm publish gate. Neither is part of these device jobs.

Both device jobs upload `e2e/artifacts` and `e2e/mock/requests.log` when the suite fails, and the Android job also saves `logcat`.

There is no retry wrapper around Maestro. A red run is a failed assertion, a missing id, or a crash. A flow that fails because of the app, not the harness, stays as written and is recorded as a bug. It is not edited to go green, and the app is not changed in the harness pull request to satisfy it.

### Gaps

These are real limits of this suite, not skipped assertions.

- **Send does not spend a coin.** The confirm button posts a description to the mock. Coin selection, signing, and ARC submission stay on the unit-tested wallet path. Funding a regtest or testnet wallet inside CI would mean holding a key that can spend, which this repo will not do. A later harness can teach the mock a chaintracks tip and a UTXO if deggen wants a signed broadcast that still never leaves the runner.
- **History is the empty state.** There is no seeded activity row. The demo ledger is dev-only and is compiled out of release binaries, including this harness. Empty history plus the filter control is what the flow asserts.
- **No in-app browser.** This repo does not ship a WebView. The Android and Safari bridge packages are libraries (Jest covers their conformance). The wallet side of that bridge is the pair screen and the PermissionSheet. `07-pair-permission-deeplinks` opens both. `bsv-wallet://e2e-consent` exists only to raise the sheet; in a non-harness build the route redirects home and registers nothing.
- **YubiKey, nearby radio, and push** are off. Vault is asserted as "Not available yet". NFC and a second device are not in CI.
- **Camera.** `08-scan-shares` opens the scanner and accepts the OS permission dialog. It does not decode a share QR.
- **Same application id as production.** See the warning above.
- **This environment did not boot an emulator or a simulator.** The mock's tests and the Jest harness tests are what can run here. The GitHub workflows are the device runs.

### Decisions

1. Device jobs run only for the `release` label (and again on each push while that label is on the pull request), for a `v*` tag, or by `workflow_dispatch`. They do not run on ordinary pull requests. The label does not exist in the repo yet; it has to be created before it can be applied.
2. The send hook stops at the mock. A signed regtest broadcast is a follow-up if deggen wants one.
3. The harness uses the production application id. A separate id would isolate the keychain, but `google-services.json` is pinned to `org.bsvblockchain.wallet`, so the Firebase plugin would have to be dropped from the harness or given a second client.

## CI

`.github/workflows/ci.yml` runs on every pull request and on `master`:

- **Unit, component, and integration** — `pnpm test:ci` (coverage on), Node 24.22.1, pnpm cache. The summary is uploaded as the `coverage` artifact.
- **End-to-end (browser)** — Playwright Chromium, `pnpm test:e2e`.

The Maestro device jobs (`e2e-android.yml`, `e2e-ios.yml`) are separate. See [Device end-to-end (Maestro)](#device-end-to-end-maestro).

`publish.yaml`'s **Verify** job is still the npm publish gate for `@bsv/expo-wallet-toolbox`. It runs when that package (or the workflow file) changes. A leading-zero private key used to fail its Shamir round-trip about once in 256 runs; the share test now uses fixed keys, including one whose first byte is zero.

## Coverage

Collected from `packages/expo-wallet-toolbox/core`, `ui`, `app`, `utils` and `hooks`, with Jest's V8 provider. The workspace pins `minimatch` 10, whose export shape breaks `babel-plugin-istanbul`, so the Istanbul provider cannot instrument this repo. The i18n dictionary (`core/i18n/translations.tsx`) is excluded: it is string data, and counting it would hide regressions in the logic. Reports:

- `coverage/coverage-summary.json`
- `coverage/lcov.info`

```bash
pnpm test:coverage
```

Global thresholds in `package.json` are statements 85, branches 80, functions 82, lines 85. The CI run on 2026-11-09 measured 88.82% statements, 85.12% branches, 86.84% functions, 88.82% lines.

`walletConnectionMemoryBudget.test.tsx` (paired-connection byte budget) is part of `pnpm test` and of Verify. The coverage command skips it: its multi-megabyte ciphertext makes the assertion flake once the worker is also collecting coverage. CI runs `pnpm test:memory-budget` immediately afterwards, without coverage.
