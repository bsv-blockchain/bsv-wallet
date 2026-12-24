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
is replaced with CSPRNG bytes.

Those bytes are stored **on the card**, behind the PIN, in the format ykman
uses for a PIN-protected management key: object `0x5FC109` holds
`88 { 89 <key> }` (readable only after PIN VERIFY) and object `0x5FFF00` has
flag `0x02` set. The card is therefore ykman-compatible
(`ykman piv access change-management-key --protect` produces the same
layout). The key is 24 bytes: AES-192 on firmware 5.7+, 3DES before. It never
crosses the JS bridge and nothing is kept on the phone.
`protectManagementKey(serial, pin)` writes the protected data first, the flag
second and sets the new management key last, so an interrupted run leaves the
factory key working.

Any phone that knows the PIN can then add a key to another retired slot:
`generateVaultKey(..., pin)` VERIFYs the PIN, reads the stored key and
authenticates with it (a card with no stored key falls back to the factory
key, else rejects `mgmt-key-unavailable`). It does not change the PIN, PUK or
management key, and writes only an empty retired slot. Keys in the
authentication slots `0x9A` / `0x9C` / `0x9D` / `0x9E` stay as they are. On a
card with the factory PIN or management key those slots must be empty, because
first-time setup changes the credentials that guard them.

`preflightDedicatedPiv` issues no VERIFY. It reads the PIN and management-key
metadata and reports `pinDefault` and `managementKey` (`default` or `custom`).
A custom management key is no longer rejected there.

### Security

- Anyone who knows the PIN and holds the card can administer the PIV applet:
  the PIN unlocks the management key. Signing does not use it.
- A card with a custom management key that is not PIN-protected cannot get
  another slot from the app (`mgmt-key-custom` / `mgmt-key-unavailable`).
- Reinstalling the app loses nothing: the key lives on the card.
- Tolerating occupied retired slots means the card is no longer proven empty
  of other PIV identities in `0x82`–`0x95`. Those keys are not overwritten
  unless the caller passes `replaceOccupied` for that exact slot.
- Resetting the PIV application still destroys every slot and the stored
  management key. The device-wide serial registry still blocks a reset
  of a serial that is an enrolled vault key.
- One physical YubiKey can be a member of several vaults, one key per retired
  slot. Losing the card and the PIN exposes every vault that card can spend.
