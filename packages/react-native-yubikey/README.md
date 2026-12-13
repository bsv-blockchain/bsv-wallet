# react-native-yubikey

Nitro module for YubiKey PIV. The Vault uses it to generate a non-extractable
secp256r1 (P-256) key, attest it in the same session, and sign 32-byte digests.

## Retired slot

`preflightDedicatedPiv`, `generateVaultKey`, `readVaultPublicKey`,
`isVaultSlotOccupied` and `signEcdsa` take a slot.

| Argument                             | When omitted                                                                           |
| ------------------------------------ | -------------------------------------------------------------------------------------- |
| `generateVaultKey` slot              | First empty retired slot, scanning `0x82`, `0x83`, … `0x95`. A fresh card gets `0x82`. |
| Every other call                     | `0x82`                                                                                 |
| `generateVaultKey` `replaceOccupied` | `false`. `true` overwrites only the selected slot (`0x82` when the slot is omitted).   |

Allowed values are the retired slots `0x82` through `0x95` (Retired 1–20).
Anything else — including authentication slots `0x9A`, `0x9C`, `0x9D`, `0x9E`,
card-management `0x9B`, attestation `0xF9`, and `0x80` / `0x81` — is
`VAULT_ERR:slot-invalid`. A card whose twenty retired slots are full is
`VAULT_ERR:no-free-vault-slot`.

Key type, PIN policy (once) and touch policy (cached) do not change. The
attestation certificate subject must be `YubiKey PIV Attestation <hex>` for
the slot that was just written (`82` … `95`).

The TypeScript vault service stores that slot on the key record. Every
record names its slot; one without a slot is malformed. Signing passes the stored slot and the recorded
public key; native checks the card's point in that slot before it signs.

A vault's members are `(serial, slot)` pairs. Two keys in one vault may use
different slots. One serial still has one slot inside a single vault. The
on-chain salt HMAC is still computed from serials only, so outputs that
already exist keep spending.

## Fresh card vs a card that already has Vault keys

A card with no retired key and the factory management key is enrolled exactly
as before: default PIN is changed, the PUK is rotated, the key is generated
in the chosen slot ( `0x82` when none was requested), and the management key
is replaced with CSPRNG bytes.

Those bytes used to be thrown away. They are now wrapped in the iOS keychain
or Android Keystore, keyed by serial, and never sent to JavaScript. A later
enrollment on **this device** authenticates with that secret (or the factory
default, if that is still what the card has), does not change the PIN, PUK
or management key, and writes only an empty retired slot. Authentication
slots `0x9A` / `0x9C` / `0x9D` / `0x9E` must still be empty.

### Security

- The phone can administer the PIV applet after enrollment. Anyone who can
  read that device secret can replace slot keys. It does not leave the
  device, and signing does not use it.
- A different phone that only knows the PIN can sign existing slots. It
  cannot generate another slot unless the management key is still the
  factory default.
- Reinstalling the app drops the stored management key. Existing keys still
  sign. New slots then fail with `mgmt-key-custom`.
- Tolerating occupied retired slots means the card is no longer proven empty
  of other PIV identities in `0x82`–`0x95`. Those keys are not overwritten
  unless the caller passes `replaceOccupied` for that exact slot.
- Resetting the PIV application still destroys every slot and deletes the
  stored management key. The device-wide serial registry still blocks a reset
  of a serial that is an enrolled vault key.
- One physical YubiKey can be a member of several vaults, one key per retired
  slot. Losing the card and the PIN exposes every vault that card can spend.
