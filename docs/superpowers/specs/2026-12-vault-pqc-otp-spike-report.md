# Post-quantum Vault: OTP hardware spike report

Date: 2026-12-08. Plan: `docs/superpowers/plans/2026-12-07-vault-pqc-native-otp-spike.md`, Task 6.

## Result: GO

The iPhone writes the shared HMAC-SHA1 secret into both OTP slots and sends
challenges over NFC. Two keys give the same response, and the session holds
40 calls per tap. Plans 2 (toolbox `vaultPqc` module) and 3 (app screens) may
start.

## Setup

- Phone: iPhone 15 Pro (iPhone16,1), development build of branch
  `feat/vault-pqc-otp-spike` (head `0f26774`), installed by the owner with
  `eas build --local --profile dev-physical`.
- JS: Metro with `--tunnel` and `EXPO_PUBLIC_OTP_SPIKE=true`, screen
  `app/dev-otp.tsx`.
- Keys: two YubiKeys, firmware 5.8.0. Both slots showed as configured.
- Evidence: the results below are the owner's on-screen observations. The
  controller's device-log capture stopped at 11:29:03 after an app relaunch
  and recorded nothing from the test run.

## Checklist (iPhone, NFC)

| # | Check | Result |
| --- | --- | --- |
| 1 | Read state of key A and key B | Pass. Firmware 5.8.0. |
| 2 | Begin enrollment, write A, write B | Pass. |
| 3 | Same challenge on A and B gives the same 80-hex response | Pass. |
| 4 | Key B tapped while key A's serial is expected | Pass, refused. |
| 5 | Key lifted during a write, then written again | Pass. |
| 6 | Access-code-protected slot gives `otp-slot-protected` | Not run. No protected key on hand. |
| 7 | Write after end, and after the app went to the background, gives `otp-no-enrollment` | Pass. |
| 8 | 40 challenges in one NFC session | Pass. 40/40 in 4,064 ms, 101.6 ms per call; the session survived every run. |
| 9 | Tap on the lock screen or in Safari after slot 1 is written | The my.yubico.com link still opens. The page says "No readable data in the URL", because slot 1 no longer gives a Yubico OTP. |
| 10 | USB-C key on the iPhone | No effect. The app waits for an NFC tap: this build gives no USB-C path for the OTP functions on iOS. |

Go rule: items 2, 3, 4 and 7 pass, and one tap holds at least 20 calls
(measured: 40). **GO.**

## What this means for Plans 2 and 3

- **Timing.** One call (`otpChallenge`, 5 APDUs: PIV SELECT, GET SERIAL, OTP
  SELECT, HMAC 1, HMAC 2) takes about 100 ms over NFC. A pool refill of 20
  public keys takes about 2 s of NFC time plus the WOTS+ hashing on the phone.
  A withdrawal input needs one call, so one tap fits many inputs; a cap of 16
  inputs per tap (as R1Comb) is safe.
- **NFC only on iPhone.** Setup, refill and spend on an iPhone need an NFC
  tap. USB-C keys work only on Android.
- **The my.yubico.com link stays.** Writing slot 1 stops the Yubico OTP but
  not the NFC link itself. Setup copy must not promise that the link goes away.
  Turning off the link needs the separate NDEF setting (see the parked OTP-over-NFC note).

## Android pass (2026-12-08)

- Phone: TIGER 13, Android 14, debug development build from this branch.
- Keys: 39024384 and 39024139, firmware 5.8.0.
- Evidence: the controller read the NFC results from screenshots of the phone. The owner reported the USB-C results.

| # | Check | Result |
| --- | --- | --- |
| 1 | Read key over NFC | Pass. 39024384, firmware 5.8.0, both slots configured. |
| 2 | Begin, write both keys over NFC | Pass. |
| 3 | Same challenge on both keys | Pass. `42e367f4…b6ced64c18886`, "same as 39024384". |
| 4 | Key 39024139 tapped while 39024384 is expected | Pass. `serial-mismatch`. |
| 7 | Bad challenge (31 bytes) | Pass. `otp-bad-challenge`. |
| 8 | 40 challenges in one NFC session | Pass on the second run. 40/40 in 5,147 ms, 128.7 ms per call. The first run lost the tag at call 6, because the key moved. |
| — | Same key, same challenge on the iPhone | Pass. The iPhone gives `42e3…8886` for key 39024384, the same as Android. Both platforms compute the same HMAC. |
| 10 | USB-C | First build: read worked, challenge failed with `wrong-key:OTP apdu`. After the fix: pass. 40/40 in 3,901 ms (about 97.5 ms per call), and the challenge response over USB equals the response over NFC. |

**USB-C root cause and fix.** Over USB, the YubiKey refuses HMAC
challenge-response through the smart-card (CCID) interface with status word
`0x6985`. Yubico's own library on a Mac reproduced it with key 39024384. Over
NFC, CCID is the only interface, and there it works. The Android module now uses
yubikit's OTP HID interface (`OtpConnection`) over USB and checks the serial on
that connection (`ManagementSession` device info) before any OTP command
(commit `3d96dc2`, 29 unit tests pass). NFC is unchanged.

## Open items for later hardware runs

- Item 6, the protected-slot code, on both platforms.

## Rulings carried from Plan 1 into Plans 2 and 3

- Serial-read errors in OTP methods still use the PIV error mapper on both
  platforms. The Plan 2 driver must not show `touch-timeout` for OTP calls.
- The Plan 2 driver must await `beginOtpEnrollment` before any write or end.
- On iOS, a rare non-status-word YubiKit error during verify reports
  `wrong-key`, where Android gives a slot verdict.
