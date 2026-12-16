import { Hash, PrivateKey, Script, Spend, Transaction } from '@bsv/sdk'
import { R1C_VERIFY_FLAGS } from '../../core/services/vault/r1comb'
import {
  PostQuantumWallet,
  VAULT_PQC_LOCK_LEN,
  VAULT_PQC_UNLOCK_LEN,
  wotsPlusPublicKey,
  wotsPlusSign
} from '../../core/services/vaultPqc/template'

const seed = new Uint8Array(32).fill(7)
const pubSeed = new Uint8Array(32).fill(9)

describe('vault pqc template adapter', () => {
  it('locks to 19,636 bytes and declares the 2,320-byte unlock length', () => {
    const lock = new PostQuantumWallet().lock(new Array(20).fill(1), new Array(20).fill(2))
    expect(lock.toBinary().length).toBe(VAULT_PQC_LOCK_LEN)
    expect(VAULT_PQC_LOCK_LEN).toBe(19636)
    expect(PostQuantumWallet.maxUnlockingScriptLength).toBe(VAULT_PQC_UNLOCK_LEN)
    expect(VAULT_PQC_UNLOCK_LEN).toBe(2320)
  })

  it('validates a full spend through Spend with R1C_VERIFY_FLAGS', () => {
    const key = PrivateKey.fromRandom()
    const ecdsaPk = key.toPublicKey().encode(true) as number[]
    const wotsPk = Array.from(wotsPlusPublicKey(seed, pubSeed))
    const lock = new PostQuantumWallet().lock(Hash.hash160(ecdsaPk), Hash.hash160(wotsPk))

    const source = new Transaction(1, [], [{ lockingScript: lock, satoshis: 100000 }], 0)
    const tx = new Transaction(
      1,
      [{ sourceTransaction: source, sourceOutputIndex: 0, sequence: 0xffffffff, unlockingScript: new Script() }],
      [{ lockingScript: Script.fromASM('OP_TRUE'), satoshis: 99000 }],
      0
    )
    const preimage = PostQuantumWallet.sighashPreimage(tx, 0)
    const der = key.sign(Hash.sha256(preimage)).toDER() as number[]
    const checksig = PostQuantumWallet.ecdsaChecksigSignature(der, preimage, ecdsaPk)
    const wotsSig = wotsPlusSign(Uint8Array.from(checksig), seed, pubSeed)
    const unlockingScript = PostQuantumWallet.unlockingScript({
      ecdsaSignature: checksig,
      ecdsaPublicKey: ecdsaPk,
      wotsSignature: wotsSig,
      wotsPublicKey: wotsPk
    })
    expect(unlockingScript.toBinary().length).toBeLessThanOrEqual(VAULT_PQC_UNLOCK_LEN)

    const spend = new Spend({
      sourceTXID: source.id('hex'),
      sourceOutputIndex: 0,
      sourceSatoshis: 100000,
      lockingScript: lock,
      transactionVersion: tx.version,
      otherInputs: [],
      outputs: tx.outputs,
      inputIndex: 0,
      unlockingScript,
      inputSequence: 0xffffffff,
      lockTime: tx.lockTime,
      verifyFlags: [...R1C_VERIFY_FLAGS]
    })
    expect(spend.validate()).toBe(true)
  })
})
