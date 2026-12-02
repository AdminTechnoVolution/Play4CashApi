import { HouseTreasuryService, movementKind, movementReference } from './house-treasury.service';

const ROOM = 'a'.repeat(24);
const USER = 'b'.repeat(24);

function collection(overrides: Record<string, unknown> = {}) {
  return {
    findOne: jest.fn().mockResolvedValue(null),
    aggregate: jest.fn(() => ({ toArray: jest.fn().mockResolvedValue([]) })),
    find: jest.fn(() => ({ sort: () => ({ limit: () => ({ next: jest.fn().mockResolvedValue(null) }) }) })),
    countDocuments: jest.fn().mockResolvedValue(0),
    ...overrides,
  };
}

function service(provider: { balances: jest.Mock }, accounts: Record<string, string>) {
  const collections: Record<string, any> = {
    finance_accounts: collection({
      findOne: jest.fn(async ({ account }: { account: string }) => (accounts[account] ? { balance: accounts[account] } : null)),
    }),
    finance_journals: collection(),
    finance_reconciliations: collection(),
    finance_orders: collection(),
  };
  const connection = { collection: (name: string) => collections[name] };
  return new HouseTreasuryService(connection as any, {} as any, provider as any);
}

describe('house movements', () => {
  it('classifies operations that post to the house account', () => {
    expect(movementKind(`room:settle:${ROOM}`)).toBe('room_fee');
    expect(movementKind(`tournament:settle:${ROOM}`)).toBe('tournament_fee');
    expect(movementKind(`admin:adjustment:${USER}:key`)).toBe('adjustment');
    expect(movementKind(`game-audit-refund:${ROOM}:${USER}`)).toBe('audit_refund');
    expect(movementKind('something:else')).toBe('other');
  });

  it('references the room, tournament or user of the operation', () => {
    expect(movementReference(`room:settle:${ROOM}`, [])).toBe(ROOM);
    expect(movementReference(`game-audit-refund:${ROOM}:${USER}`, [])).toBe(ROOM);
    expect(movementReference('admin:adjustment:x:key', [{ account: `user:${USER}:available` }, { account: 'house:main' }])).toBe(USER);
    expect(movementReference('other', [{ account: 'house:main' }])).toBeNull();
  });
});

describe('HouseTreasuryService.getSummary', () => {
  it('does not contact NOWPayments unless asked', async () => {
    const provider = { balances: jest.fn() };
    const summary = await service(provider, { 'external:nowpayments': '-25.5' }).getSummary();
    expect(provider.balances).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ expected_provider: '25.500000', provider: null, difference: null });
  });

  it('compares the USDT held on every network with what the ledger expects', async () => {
    const provider = { balances: jest.fn().mockResolvedValue({
      usdttrc20: { amount: 20, pendingAmount: 0 }, usdtbsc: { amount: '5.5', pendingAmount: 1 }, btc: { amount: 9 },
    }) };
    const summary = await service(provider, { 'external:nowpayments': '-30', 'house:main': '4' }).getSummary({ refresh_provider: true });
    expect(summary).toMatchObject({ house_balance: '4.000000', expected_provider: '30.000000', difference: '-4.500000' });
    expect(summary.provider).toMatchObject({ available: true, amount: '25.500000', pending: '1.000000' });
  });

  it('treats an empty provider reply as a zero balance, so missing funds still show', async () => {
    const provider = { balances: jest.fn().mockResolvedValue({}) };
    const summary = await service(provider, { 'external:nowpayments': '-10' }).getSummary({ refresh_provider: true });
    expect(summary).toMatchObject({ difference: '-10.000000', provider: { available: true, amount: '0.000000' } });
  });

  it('reports the provider as unavailable when the balance request fails', async () => {
    const provider = { balances: jest.fn().mockRejectedValue(new Error('down')) };
    const summary = await service(provider, {}).getSummary({ refresh_provider: true });
    expect(summary).toMatchObject({ difference: null, provider: { available: false, error: 'NOWPAYMENTS_BALANCE_UNAVAILABLE' } });
  });
});
