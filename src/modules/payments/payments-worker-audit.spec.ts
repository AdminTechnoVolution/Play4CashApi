import { ConfigService } from '@nestjs/config';
import { Types } from 'mongoose';
import { PaymentsWorker } from './payments.worker';

const d = (value: string) => Types.Decimal128.fromString(value);

/** A cursor-like stub: `for await` over a find() result. */
function cursor(rows: unknown[]) {
  return { async *[Symbol.asyncIterator]() { yield* rows; } };
}

function worker(balances: unknown) {
  const inserted: any[] = [];
  const journals = [{ _id: 'j1', postings: [{ account: 'external:nowpayments', amount: d('-30') }, { account: 'user:u:available', amount: d('30') }] }];
  const accounts = [{ account: 'external:nowpayments', balance: d('-30') }, { account: 'user:u:available', balance: d('30') }];
  const db = { collection: (name: string) => ({
    find: () => cursor(name === 'finance_journals' ? journals : accounts),
    findOne: async () => accounts[0],
    countDocuments: async () => 0,
    insertOne: async (row: unknown) => { inserted.push(row); },
  }) };
  const provider = { balances: typeof balances === 'function' ? balances : jest.fn().mockResolvedValue(balances) };
  const instance = new PaymentsWorker(db as any, new ConfigService({ PAYMENTS_WORKER: 'true' }), provider as any, {} as any, {} as any);
  return { instance, inserted };
}

describe('PaymentsWorker.audit provider reconciliation', () => {
  it('sums USDT on every network against the ledger mirror of NOWPayments', async () => {
    const { instance, inserted } = worker({ usdttrc20: { amount: 20 }, usdtbsc: { amount: '6' }, btc: { amount: 1 } });
    await instance.audit();
    expect(inserted[0]).toMatchObject({ balanced: true, providerDifference: '-4.000000' });
  });
  it('reports a provider holding no USDT as a full shortfall, not as unknown', async () => {
    const { instance, inserted } = worker({});
    await instance.audit();
    expect(inserted[0].providerDifference).toBe('-30.000000');
  });
  it('leaves the difference unknown when NOWPayments cannot be reached', async () => {
    const { instance, inserted } = worker(jest.fn().mockRejectedValue(new Error('down')));
    await instance.audit();
    expect(inserted[0].providerDifference).toBeNull();
  });
});
