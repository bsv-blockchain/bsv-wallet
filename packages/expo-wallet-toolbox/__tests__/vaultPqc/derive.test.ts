import { CompletedProtoWallet, Hash, PrivateKey, Utils, WalletInterface } from '@bsv/sdk'
import {
  VAULT_PQC_ID_PROTOCOL,
  VAULT_PQC_KEY_PROTOCOL,
  VAULT_PQC_MARKER_PROTOCOL,
  VAULT_PQC_SALT_PROTOCOL,
  buildVaultPqcLock,
  checkChallenge,
  deriveEcdsaPublicKey,
  deriveSalt,
  deriveVaultId,
  ecdsaKeyId,
  markerKeyId,
  wotsKeysFromM
} from '../../core/services/vaultPqc/derive'
import { PostQuantumWallet, VAULT_PQC_LOCK_LEN, wotsPlusPublicKey } from '../../core/services/vaultPqc/template'

const ADMIN = 'admin.test'
const w: WalletInterface = new CompletedProtoWallet(PrivateKey.fromString('11'.repeat(32)))
const utf8 = (s: string): number[] => Utils.toArray(s, 'utf8') as number[]
const M_HEX = Array.from({ length: 40 }, (_, k) => (k * 7 + 3) & 0xff)
  .map(b => b.toString(16).padStart(2, '0'))
  .join('')
const M = Utils.toArray(M_HEX, 'hex') as number[]

describe('vault pqc derivation', () => {
  it('exposes the protocol constants', () => {
    expect(VAULT_PQC_ID_PROTOCOL).toEqual([2, 'vault pqc id'])
    expect(VAULT_PQC_SALT_PROTOCOL).toEqual([2, 'vault pqc salt'])
    expect(VAULT_PQC_KEY_PROTOCOL).toEqual([2, 'vault pqc'])
    expect(VAULT_PQC_MARKER_PROTOCOL).toEqual([2, 'vault pqc marker'])
  })

  it('derives the vault id from an hmac with the exact formula arguments', async () => {
    const id1 = await deriveVaultId(w, ADMIN, 1)
    const id2 = await deriveVaultId(w, ADMIN, 2)
    const { hmac } = await w.createHmac(
      { protocolID: [2, 'vault pqc id'], keyID: '1', counterparty: 'self', data: utf8('vault pqc id') },
      ADMIN
    )
    expect(id1).toBe(Utils.toHex(hmac))
    expect(id1).toHaveLength(64)
    expect(id1).not.toBe(id2)
    expect(id1).toBe('5e0b7059d8d536e3f1264b5b9292d9a4c82e59330a5a4eac45ab1248476a32bf')
    expect(id2).toBe('a31bfad42b54ffa1b46e3ddc67502faeca0e2585d9d8148b854aca4e86737139')
  })

  it('derives the salt from an hmac over the vault id bytes', async () => {
    const vaultId = await deriveVaultId(w, ADMIN, 1)
    const s0 = await deriveSalt(w, ADMIN, vaultId, 0)
    const s1 = await deriveSalt(w, ADMIN, vaultId, 1)
    const { hmac } = await w.createHmac(
      {
        protocolID: [2, 'vault pqc salt'],
        keyID: '0',
        counterparty: 'self',
        data: Utils.toArray(vaultId, 'hex') as number[]
      },
      ADMIN
    )
    expect(s0).toEqual(hmac)
    expect(s0).toHaveLength(32)
    expect(s0).not.toEqual(s1)
    expect(Utils.toHex(s0)).toBe('12cecfdc5bd65304e86a64ed9916c21b7db43aa82c58cc7f28a0c6cf7e8fa10c')
    expect(Utils.toHex(s1)).toBe('b3cdeac400158ea2f748751586c2b915e6f0982b1b1759f1e57e3b7cf6a3d551')
  })

  it('computes the check challenge as sha256(prefix || vault id bytes)', async () => {
    const vaultId = await deriveVaultId(w, ADMIN, 1)
    const expected = Utils.toHex(
      Hash.sha256([...utf8('bsv vault pqc check'), ...(Utils.toArray(vaultId, 'hex') as number[])])
    )
    expect(checkChallenge(vaultId)).toBe(expected)
    expect(checkChallenge(vaultId)).toHaveLength(64)
    expect(checkChallenge(vaultId)).not.toBe(checkChallenge(await deriveVaultId(w, ADMIN, 2)))
  })

  it('derives wots seeds from m with distinct prefixes', () => {
    const { seed, pubSeed, publicKey } = wotsKeysFromM(M_HEX)
    expect(seed).toEqual(Hash.sha256([...utf8('bsv vault pqc wots seed'), ...M]))
    expect(pubSeed).toEqual(Hash.sha256([...utf8('bsv vault pqc wots pub seed'), ...M]))
    expect(seed).not.toEqual(pubSeed)
    expect(publicKey).toEqual(Array.from(wotsPlusPublicKey(Uint8Array.from(seed), Uint8Array.from(pubSeed))))
    expect(Utils.toHex(publicKey)).toBe(
      'd31c874e499d9f8e94afd4557f2f3a36696b9b2c9c2cb6ba076346088288f652d2d959164cdf22f597fd83fc7ca0f9b71774e2f1936e09aa8b2e9b789b8531a0'
    )
  })

  // Fixed vectors: any change to a prefix, a hash or the WOTS+ parameters
  // moves every lock, so funds already locked would not be found again.
  it('pins seed, pubSeed, the WOTS+ public-key hash and the lock script hash for a fixed m', async () => {
    expect(M_HEX).toBe('030a11181f262d343b424950575e656c737a81888f969da4abb2b9c0c7ced5dce3eaf1f8ff060d14')
    const { seed, pubSeed, publicKey } = wotsKeysFromM(M_HEX)
    expect(Utils.toHex(seed)).toBe('b367e856d9ad431781d9653c2db2bba982be7a6f9da65da22fead23cb9394846')
    expect(Utils.toHex(pubSeed)).toBe('d31c874e499d9f8e94afd4557f2f3a36696b9b2c9c2cb6ba076346088288f652')
    expect(Utils.toHex(PostQuantumWallet.wotsPublicKeyHash(publicKey))).toBe('6daed82e6682ddf72f1193ed4e5ea7372b03167f')
    expect(Utils.toHex(Hash.hash160(publicKey))).toBe('6daed82e6682ddf72f1193ed4e5ea7372b03167f')
    const ecdsaPk = await deriveEcdsaPublicKey(w, ADMIN, 1, 0)
    expect(ecdsaPk).toBe('03aed6767ab73150c1faa35dc0f05c68f7b715b1a84b5e0afdfeeec4e3e3681db7')
    const lock = buildVaultPqcLock(ecdsaPk, publicKey)
    expect(Utils.toHex(Hash.sha256(lock.toBinary()))).toBe(
      '2aad44ebde73f2984b3c51672251c4c5cdea5e294114cfd50d67256d419bebb5'
    )
    expect(Utils.toHex(Hash.hash160(lock.toBinary()))).toBe('5966947cbea1e6ef3e98e005076142a6cf6c3a7a')
  })

  it('builds key ids', () => {
    expect(ecdsaKeyId(2, 7)).toBe('2-7')
    expect(markerKeyId('main', 2, 7)).toBe('main:2-7')
  })

  it('derives the ecdsa public key under the key protocol and "<g>-<i>"', async () => {
    const pk = await deriveEcdsaPublicKey(w, ADMIN, 1, 3)
    const { publicKey } = await w.getPublicKey(
      { protocolID: [2, 'vault pqc'], keyID: '1-3', counterparty: 'self' },
      ADMIN
    )
    expect(pk).toBe(publicKey)
    expect(pk).not.toBe(await deriveEcdsaPublicKey(w, ADMIN, 2, 3))
    expect(pk).not.toBe(await deriveEcdsaPublicKey(w, ADMIN, 1, 4))
  })

  it('builds a 19,636-byte lock equal to the template lock of the two hash160s', async () => {
    const pk = await deriveEcdsaPublicKey(w, ADMIN, 1, 0)
    const { publicKey: wotsPk } = wotsKeysFromM(M_HEX)
    const lock = buildVaultPqcLock(pk, wotsPk)
    expect(lock.toBinary().length).toBe(VAULT_PQC_LOCK_LEN)
    const direct = new PostQuantumWallet().lock(
      Hash.hash160(Utils.toArray(pk, 'hex') as number[]),
      Hash.hash160(wotsPk)
    )
    expect(lock.toHex()).toBe(direct.toHex())
    expect(Utils.toHex(Hash.sha256(lock.toBinary()))).toBe(
      '2aad44ebde73f2984b3c51672251c4c5cdea5e294114cfd50d67256d419bebb5'
    )
  })

  it('gives a different lock for the same m with a different (g,i)', async () => {
    const { publicKey: wotsPk } = wotsKeysFromM(M_HEX)
    const a = buildVaultPqcLock(await deriveEcdsaPublicKey(w, ADMIN, 1, 0), wotsPk)
    const b = buildVaultPqcLock(await deriveEcdsaPublicKey(w, ADMIN, 1, 1), wotsPk)
    const c = buildVaultPqcLock(await deriveEcdsaPublicKey(w, ADMIN, 2, 0), wotsPk)
    expect(a.toHex()).not.toBe(b.toHex())
    expect(a.toHex()).not.toBe(c.toHex())
  })
})
