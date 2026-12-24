import { Hash, type ListActionsArgs } from '@bsv/sdk'
import { guardVaultAccess, isVaultPqcLockingScript, VaultAccessDenied } from '../../core/services/vault/guard'
import { WotsPlusRfc8391 } from '../../core/services/vaultPqc/template'

const ADMIN = 'admin.com'
const PQC_PROTOCOL_NAMES = ['vault pqc id', 'vault pqc salt', 'vault pqc', 'vault pqc marker', 'vault pqc meta']

const pqcLock = () =>
  new WotsPlusRfc8391().lock(Hash.hash160([2, ...new Array(32).fill(1)]), Hash.sha256(new Array(104).fill(2))).toHex()

function fakeWallet(storedActions: any[] = []) {
  const calls: { method: string; args: any }[] = []
  const rec = (method: string) => (args: any) => {
    calls.push({ method, args })
    return Promise.resolve({ ok: true })
  }
  const listActions = async (args: ListActionsArgs) => {
    calls.push({ method: 'listActions', args })
    const offset = args.offset ?? 0
    const limit = args.limit ?? 10
    return { totalActions: storedActions.length, actions: storedActions.slice(offset, offset + limit) }
  }
  const wallet = {
    getPublicKey: rec('getPublicKey'),
    createSignature: rec('createSignature'),
    createHmac: rec('createHmac'),
    listActions
  } as any
  return { wallet, calls }
}

const action = (over: Record<string, unknown> = {}) => ({
  txid: 'cd'.repeat(32),
  satoshis: 1,
  status: 'completed',
  isOutgoing: false,
  description: 'Normal action',
  version: 1,
  lockTime: 0,
  reference: 'normal-ref',
  labels: ['normal'],
  inputs: [],
  outputs: [
    {
      satoshis: 1,
      spendable: true,
      tags: [],
      outputIndex: 0,
      outputDescription: 'Normal output',
      basket: 'normal',
      lockingScript: '51'
    }
  ],
  ...over
})

describe('guard: Post-quantum Vault', () => {
  test.each(
    PQC_PROTOCOL_NAMES.flatMap(name =>
      (['createHmac', 'getPublicKey', 'createSignature'] as const).map(method => [method, name] as const)
    )
  )('refuses a non-admin originator %s under %p', async (method, name) => {
    const { wallet, calls } = fakeWallet()
    const guarded = guardVaultAccess(wallet, ADMIN)
    await expect(
      (guarded[method] as any)({ protocolID: [2, name], keyID: '1', counterparty: 'self' }, 'evil.com')
    ).rejects.toBeInstanceOf(VaultAccessDenied)
    expect(calls.find(c => c.method === method)).toBeUndefined()
  })

  test('refuses case and whitespace variants', async () => {
    const { wallet } = fakeWallet()
    const guarded = guardVaultAccess(wallet, ADMIN)
    await expect(
      guarded.getPublicKey({ protocolID: [2, ' Vault PQC Marker '], keyID: '1', counterparty: 'self' } as any, 'evil.com')
    ).rejects.toBeInstanceOf(VaultAccessDenied)
  })

  test('lets the admin originator through', async () => {
    const { wallet, calls } = fakeWallet()
    const guarded = guardVaultAccess(wallet, ADMIN)
    await guarded.getPublicKey({ protocolID: [2, 'vault pqc'], keyID: '1-0', counterparty: 'self' } as any, ADMIN)
    expect(calls.find(c => c.method === 'getPublicKey')).toBeDefined()
  })

  test('recognizes a wots-plus-rfc8391 lock and nothing malformed', () => {
    const lock = pqcLock()
    expect(isVaultPqcLockingScript(lock)).toBe(true)
    expect(isVaultPqcLockingScript(` ${lock}\n`)).toBe(true)
    const other = new WotsPlusRfc8391().lock(new Array(20).fill(7), new Array(32).fill(8)).toHex()
    expect(isVaultPqcLockingScript(other)).toBe(true)
    expect(isVaultPqcLockingScript(lock.slice(0, -2) + (lock.endsWith('00') ? '01' : '00'))).toBe(false)
    expect(isVaultPqcLockingScript('51')).toBe(false)
    expect(isVaultPqcLockingScript('zz')).toBe(false)
    expect(isVaultPqcLockingScript(undefined)).toBe(false)
    expect(isVaultPqcLockingScript(`${'00'.repeat(39619)}`)).toBe(false)
    // The old PostQuantumWallet size is not a Vault lock any more.
    expect(isVaultPqcLockingScript(`${'00'.repeat(19636)}`)).toBe(false)
    expect(isVaultPqcLockingScript(lock.replace('76', '77'))).toBe(false)
  })

  test('hides an action that spends or creates a wots-plus-rfc8391 lock from an external listing', async () => {
    const spends = action({
      txid: 'ab'.repeat(32),
      inputs: [{ sourceOutpoint: `${'11'.repeat(32)}.0`, sourceSatoshis: 5, sourceLockingScript: pqcLock() }]
    })
    const creates = action({
      txid: 'ef'.repeat(32),
      outputs: [{ ...action().outputs[0], lockingScript: pqcLock() }]
    })
    const { wallet } = fakeWallet([action(), spends, creates])
    const guarded = guardVaultAccess(wallet, ADMIN)
    await expect(
      guarded.listActions(
        { labels: [], includeInputs: true, includeInputSourceLockingScripts: true, includeOutputs: true, limit: 10 } as any,
        'evil.com'
      )
    ).resolves.toMatchObject({ totalActions: 1, actions: [{ txid: 'cd'.repeat(32) }] })
  })
})
