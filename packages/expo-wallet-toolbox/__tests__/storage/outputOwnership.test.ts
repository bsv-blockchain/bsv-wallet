import { Beef, LockingScript, Transaction } from '@bsv/sdk'
import { StorageProvider } from '@bsv/wallet-toolbox-mobile'

const TXID = 'ab'.repeat(32)

describe('stored output ownership invariants', () => {
  it('relinquishOutput verifies the output actual basket inside one transaction', async () => {
    const updateOutput = jest.fn()
    const trx = { id: 'trx' }
    const storage: any = {
      transaction: jest.fn(async (fn: (token: unknown) => unknown) => await fn(trx)),
      findOutputs: jest.fn(async () => [{ outputId: 7, basketId: 2 }]),
      findOutputBaskets: jest.fn(async () => [{ basketId: 1, name: 'ordinary' }]),
      updateOutput
    }
    // wallet-toolbox-mobile 2.18 runs the write inside the storage that
    // activeWriteTransaction() returns; the fake is its own write transaction.
    storage.activeWriteTransaction = jest.fn(async () => storage)

    await expect(
      StorageProvider.prototype.relinquishOutput.call(
        storage,
        { userId: 1, identityKey: 'k' },
        { basket: 'ordinary', output: `${TXID}.0` }
      )
    ).rejects.toThrow(/basket/i)
    expect(updateOutput).not.toHaveBeenCalled()
    expect(storage.findOutputs).toHaveBeenCalledWith(expect.objectContaining({ trx }))
    expect(storage.findOutputBaskets).toHaveBeenCalledWith(expect.objectContaining({ trx }))
  })

  it('relinquishOutput removes an output only when the stored basket matches', async () => {
    const updateOutput = jest.fn(async () => 1)
    const trx = { id: 'trx' }
    const storage: any = {
      transaction: jest.fn(async (fn: (token: unknown) => unknown) => await fn(trx)),
      findOutputs: jest.fn(async () => [{ outputId: 7, basketId: 2 }]),
      findOutputBaskets: jest.fn(async () => [{ basketId: 2, name: 'ordinary' }]),
      updateOutput
    }
    // wallet-toolbox-mobile 2.18 runs the write inside the storage that
    // activeWriteTransaction() returns; the fake is its own write transaction.
    storage.activeWriteTransaction = jest.fn(async () => storage)

    await expect(
      StorageProvider.prototype.relinquishOutput.call(
        storage,
        { userId: 1, identityKey: 'k' },
        { basket: 'ordinary', output: `${TXID}.0` }
      )
    ).resolves.toBe(1)
    expect(updateOutput).toHaveBeenCalledWith(7, { basketId: undefined }, trx)
  })

  it('internalizeAction cannot move an existing custom output to another basket', async () => {
    const tx = new Transaction()
    tx.addOutput({ satoshis: 1, lockingScript: LockingScript.fromHex('51') })
    const beef = new Beef()
    beef.mergeTransaction(tx)
    const storage: any = {
      getServices: () => ({ getChainTracker: jest.fn(async () => ({})) }),
      findOutputBaskets: jest.fn(async ({ partial }: any) => {
        if (partial.name === 'default') return [{ basketId: 1, userId: 1, name: 'default' }]
        if (partial.basketId === 2) return [{ basketId: 2, userId: 1, name: 'admin vault' }]
        return []
      }),
      findTransactions: jest.fn(async () => [
        {
          transactionId: 3,
          userId: 1,
          txid: tx.id('hex'),
          status: 'completed',
          satoshis: 0
        }
      ]),
      findOutputs: jest.fn(async () => [
        {
          outputId: 7,
          transactionId: 3,
          userId: 1,
          txid: tx.id('hex'),
          vout: 0,
          basketId: 2,
          satoshis: 1,
          type: 'custom',
          change: false,
          providedBy: 'you',
          purpose: '',
          spendable: true
        }
      ]),
      updateOutput: jest.fn(),
      transaction: jest.fn(async (fn: (token: unknown) => unknown) => await fn({ id: 'trx' }))
    }
    storage.activeWriteTransaction = jest.fn(async () => storage)
    const verify = jest.spyOn(Beef.prototype, 'verify').mockResolvedValue(true)
    try {
      await expect(
        StorageProvider.prototype.internalizeAction.call(storage, { userId: 1 } as never, {
          tx: beef.toBinaryAtomic(tx.id('hex')),
          description: 'Try moving protected output',
          labels: [],
          outputs: [
            {
              outputIndex: 0,
              protocol: 'basket insertion',
              insertionRemittance: { basket: 'ordinary' }
            }
          ]
        })
      ).rejects.toThrow(/cannot be reclassified/i)
      expect(storage.updateOutput).not.toHaveBeenCalled()
    } finally {
      verify.mockRestore()
    }
  })
})
