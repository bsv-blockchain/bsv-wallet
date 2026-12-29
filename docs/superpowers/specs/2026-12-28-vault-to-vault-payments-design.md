# Vault-to-vault payments: design

Date: 2026-12-28. Target: toolbox 2.3.0, app 1.1.4.

## Intent

A person pays from their vault directly into the vault of another person. The money does not
rest in an everyday balance on either phone. Each side can have an ECDSA vault (R1Comb) or a
post-quantum vault (WOTS+ RFC 8391). All four combinations work.

## Goals

- Use the vault addresses that exist: BRC-267 (ECDSA) and BRC-269 (post-quantum).
- Use the signed request that exists (BRC-268, BRC-270) and extend it only where it blocks us.
- Keep each message small enough for BLE, animated QR, Message Box and WebRTPay.
- Phrase plus YubiKey must still find each received output after the loss of the phone.
- The payment must arrive even when the reply message does not.

## Non-goals

- A payment from everyday money into the vault of another person.
- More than one vault output in one request made by this app. The format permits more.
- A permanent vault address. Each address is for one payment.

## What the standards give, and the gap

| Need | Standard | Result |
| --- | --- | --- |
| ECDSA vault address | BRC-267, type 0x01 | Use as it is |
| Post-quantum vault address | BRC-269, type 0x02 | Use as it is |
| Signed request | BRC-268, BRC-270 | Extend |
| Compact transaction | none | New |

BRC-268 says that the sender must not add any other output for the recipient. Our recovery
needs two such outputs for an ECDSA vault (a marker and an encrypted record) and one for a
post-quantum vault (a marker). Without them, a lost phone means that the wallet cannot find
the output. BRC-268 also has no network field and no compact format. A new standard, which
extends 268 and 270, fills these gaps. The number is the lowest free number at the time of the
pull request (282 at the time of this text).

BRC-267 section 3 describes the derivation of the salt differently from this wallet. The salt is
opaque to the sender, so payments are not affected. The new standard says this. Stored records
and derivation strings do not change.

## Approaches

1. **The recipient signs its own companion outputs (chosen).** The request lists the vault
   address and, directly after it, the marker and the record. The sender copies them. Recovery
   works without a change. The request grows by some hundred bytes.
2. **The recipient makes a second transaction with its marker.** BRC-268 stays as it is. The
   output is not recoverable until that second transaction confirms, and the recipient pays a
   second fee.
3. **The sender derives the marker from a shared secret.** The request is smaller. Recovery then
   needs the identity key of each sender, which a new phone does not know.

Approach 1 keeps the recovery rule "phrase plus key" true at all times.

## Request format (payload v2)

Lines joined by a line feed, with no final line feed:

```
vault-payment
v2
<network: main | test>
<recipient identity key, 66 hex>
<expiry, unix seconds>
<nonce, 32 hex>
<count of output lines>
<satoshis> <V address>
<satoshis> r <locking script, base64url>
```

- An `r` line is a companion of the V address line before it. The first output line is a V address.
- A companion script is P2PKH (1 to 1,000 satoshis) or `OP_FALSE OP_RETURN` data (0 satoshis).
- Limits: 2 companions for each address, 2,500 bytes for each script, 16 output lines.
- The first `count` outputs of the transaction are these lines, in this order.
- The signature is that of BRC-268: protocol `[2, 'vault payment']`, key ID `1`, counterparty `anyone`.

The compact form is binary. It holds the same fields, and a decoder builds the text again before
it checks the signature:

```
ff 56 32 56 | version 01 | kind 01 | network(1) | identity key(33) | expiry(varint)
| nonce(16) | count(varint) | outputs | signature(varint length + DER) | extensions
output:  satoshis(varint) | 01 | length | address bytes without the checksum
         satoshis(varint) | 02 | length | script
extension: type(1) | length(varint) | value
```

Extension 01 is a nearby session (the `bsvpay1:` text). It is not under the signature. It only
tells the sender how to return the transaction by radio.

## Compact transaction format

A vault lock is 39 to 45 KB, and almost all of it is constant. The compact form replaces each
lock by a template number and its parameters:

```
ff 56 32 56 | version 01 | kind 02 | nonce(16) | full length(varint) | sha256 of the full bytes(32)
| segments
segment: 00 | length | literal bytes
         01 | N | N x commitment(20)                     R1Comb
         02 | ECDSA hash(20) | WOTS+ hash(32)            WOTS+ RFC 8391
```

- The full bytes are Atomic BEEF (BRC-95).
- The R1Comb lock does not contain the salt, so the segment does not carry it.
- The text form for text carriers is `bsvvault:` and the base64url of the bytes.
- The encoder replaces a script only when the template builds exactly the same bytes.
- The decoder limits the full length to 4 MB, builds the bytes and compares the hash. It
  refuses the message on any difference.
- The first byte `ff` is not the start of any BEEF or payment frame, so an old parser refuses it.
- Unlocking scripts stay as they are (about 2.5 KB for each input).

## Carriers

| Carrier | Request | Transaction |
| --- | --- | --- |
| Still or animated QR | compact form through `@bsv/air-gap` | compact form through `@bsv/air-gap` |
| Nearby (AWDL, Google Nearby, BLE) | by the QR, with extension 01 | frame kind 0x03, sealed with the session key |
| Message Box | box `payment_requests`, type `vault_payment_request` | new box `vault_payments` |
| WebRTPay | not used | `payment` message with full Atomic BEEF |

- WebRTPay checks that a payment is Atomic BEEF, so it carries the full form. Its limit in the
  toolbox is 1 MB. An old wallet refuses the payment, and no money is at risk.
- The radio limit is 32,768 bytes for the smallest carrier. A larger transaction goes by another
  carrier. The chain watch always finds the payment.
- The sender broadcasts the transaction itself, before it hands the transaction over. A failed
  hand-over is therefore never a failed payment.

## Recipient

1. All deposit gates run: release, network, online, private backup, authenticated vault record.
2. The amount is at least 100,000 satoshis (`VAULT_DEPOSIT_MIN`).
3. ECDSA: allocate a salt index, build the lock, prove possession with one YubiKey touch.
   Post-quantum: take one entry from the pool. No touch is necessary.
4. Store the request on the phone **before** the signature. The record holds the index, the lock
   hash, the companion scripts, the amount, the nonce and the expiry.
5. Sign and show the request.

Index rules:

- An issued ECDSA index raises the salt floor for every path that makes an output, also after a
  restart. An issued post-quantum index never returns to the pool.
- Open requests are limited to 10 (ECDSA) and 15 (post-quantum). The recovery gaps are 20 and 40.
- The app shows an open request again. It does not make a second one for the same purpose.
- Known limit: a new phone does not know the open requests of the old phone and can issue the same
  index again. The expiry (24 hours) and the duplicate rules of the recovery scan bound this.

Receive works in two ways, and both end in the same check:

- A delivered transaction, by any carrier.
- A chain watch: the wallet looks up the marker of each open request until 7 days after expiry.

The check: the first outputs equal the request byte for byte, and the transaction is valid (SPV).
The wallet then inserts the vault output into its own vault basket with its own record.

A request belongs to the vault that made it. After a person forgets a vault and sets up another one,
the old request is not listed or watched, and its payment does not enter the new vault. A recovery of
the same vault makes the request valid again.

Two people can pay one request. An ECDSA vault takes both transactions and can spend both. A
post-quantum vault takes the first one only, because its one-time key may sign once.

## Sender

1. Check the signature, the expiry, the nonce, the network, the amounts, the templates and that no
   script occurs twice.
2. Show the amount, the identity of the recipient, the kind of vault and the fee. Ask for consent.
3. Spend through the existing withdrawal code of the vault of the sender. The outputs are: the
   request outputs, then the own remainder with its companions, then change.
4. Sign without a send, check every byte, then send. This order is forced, because the outputs of
   the recipient have no basket of this wallet.
5. Store the nonce as paid. Hand the compact transaction over.

The fee and the companions come out of the vault of the sender. A remainder below 100,000 satoshis
becomes everyday change, as in a normal withdrawal. A second payment of one nonce is refused.

## Where a person starts

This was an open question. My choice: **both, with one page behind them.**

- Receive: "Receive into vault" on the Vault page.
- Send: "Pay another vault" on the Vault page. The normal Pay scanner also recognises a vault
  request and opens the same page.

The funds always come from the vault. "Pay with another source" on the Pay page would mix two sets
of rules (a YubiKey, a fee of some thousand satoshis, online only) into a flow without them.

## Tests

- Vectors: BRC-267 section 9, BRC-269 section 8, all six V prefixes.
- The compact form: a round trip, a changed byte, a wrong hash, a too large length, a near miss.
- The four combinations with two wallets on one fake chain, real cryptography and the real script
  interpreter. After each payment, the recipient spends the received output, and a new phone finds it.
- The simulator cannot move vault money, because vaults are for the main network only. A run
  with real keys on the main network is for the user.
