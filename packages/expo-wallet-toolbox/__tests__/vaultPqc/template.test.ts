import { Hash, PrivateKey, Script, Spend, Transaction } from '@bsv/sdk'
import { R1C_VERIFY_FLAGS } from '../../core/services/vault/r1comb'
import {
  VAULT_PQC_LOCK_LEN,
  VAULT_PQC_UNLOCK_LEN,
  WotsPlusRfc8391,
  wotsPlusKeygen,
  wotsPlusSign,
  wotsPlusVerify
} from '../../core/services/vaultPqc/template'

const key = wotsPlusKeygen(new Array(32).fill(7), new Array(32).fill(9))

describe('vault pqc template adapter', () => {
  it('is the wots-plus-rfc8391 template: 39,619-byte lock, 2,361-byte unlock', () => {
    expect(WotsPlusRfc8391.templateId).toBe('wots-plus-rfc8391')
    expect(WotsPlusRfc8391.templateSha256).toBe('4abc163a4cbe11f158f7a19abb91b674574b103ecd1be09e379c33099dea1747')
    expect(WotsPlusRfc8391.templateHash).toBe('ac209e2592844c0a2892fbe028270b96f1f62f36081d85e921a0dff05bf6e769')
    const lock = new WotsPlusRfc8391().lock(new Array(20).fill(1), new Array(32).fill(2))
    expect(lock.toBinary().length).toBe(VAULT_PQC_LOCK_LEN)
    expect(VAULT_PQC_LOCK_LEN).toBe(39619)
    expect(VAULT_PQC_UNLOCK_LEN).toBe(2361)
  })

  it('refuses a 20-byte WOTS+ hash (a HASH160 width no WOTS+ key can unlock)', () => {
    expect(() => new WotsPlusRfc8391().lock(new Array(20).fill(1), new Array(20).fill(2))).toThrow()
  })

  it('validates a full spend through Spend with R1C_VERIFY_FLAGS; the WOTS+ key signs SHA-256(ecdsaSig)', () => {
    const ecdsaKey = PrivateKey.fromRandom()
    const ecdsaPk = ecdsaKey.toPublicKey().encode(true) as number[]
    const lock = new WotsPlusRfc8391().lock(Hash.hash160(ecdsaPk), WotsPlusRfc8391.wotsPublicKeyHash(key.publicKey))

    const source = new Transaction(1, [], [{ lockingScript: lock as any, satoshis: 100000 }], 0)
    const tx = new Transaction(
      1,
      [{ sourceTransaction: source, sourceOutputIndex: 0, sequence: 0xffffffff, unlockingScript: new Script() }],
      [{ lockingScript: Script.fromASM('OP_TRUE'), satoshis: 99000 }],
      0
    )
    const preimage = WotsPlusRfc8391.sighashPreimage(tx as any, 0)
    const der = ecdsaKey.sign(Hash.sha256(preimage)).toDER() as number[]
    const checksig = WotsPlusRfc8391.ecdsaChecksigSignature(der, preimage, ecdsaPk)
    expect(checksig[checksig.length - 1]).toBe(0x41)
    const message = WotsPlusRfc8391.wotsMessage(checksig)
    expect(message).toEqual(Hash.sha256(checksig))
    const wotsSig = wotsPlusSign(message, key)
    expect(wotsSig).toHaveLength(2144)
    expect(wotsPlusVerify(message, wotsSig, key.publicKey)).toBe(true)
    // A WOTS+ signature over any other message is refused.
    expect(() =>
      WotsPlusRfc8391.unlockingScript({
        ecdsaSignature: checksig,
        ecdsaPublicKey: ecdsaPk,
        wotsSignature: wotsPlusSign(Hash.sha256(Hash.sha256(checksig)), key),
        wotsPublicKey: key.publicKey
      })
    ).toThrow()
    const unlockingScript = WotsPlusRfc8391.unlockingScript({
      ecdsaSignature: checksig,
      ecdsaPublicKey: ecdsaPk,
      wotsSignature: wotsSig,
      wotsPublicKey: key.publicKey
    })
    expect(unlockingScript.toBinary().length).toBeLessThanOrEqual(VAULT_PQC_UNLOCK_LEN)

    const spend = new Spend({
      sourceTXID: source.id('hex'),
      sourceOutputIndex: 0,
      sourceSatoshis: 100000,
      lockingScript: lock as any,
      transactionVersion: tx.version,
      otherInputs: [],
      outputs: tx.outputs,
      inputIndex: 0,
      unlockingScript: unlockingScript as any,
      inputSequence: 0xffffffff,
      lockTime: tx.lockTime,
      verifyFlags: [...R1C_VERIFY_FLAGS]
    })
    expect(spend.validate()).toBe(true)
  })
})
