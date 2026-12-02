import { ConfigService } from '@nestjs/config';
import { PaymentsService } from './payments.service';
import { NowPaymentsRejectedError } from './nowpayments.client';

function service(available: string, payoutFee: (currency: string, amount: string) => unknown, validateAddress = jest.fn()) {
  const policy = { enabled: jest.fn(), eligibility: jest.fn(), networks: () => ({ TRC20: 'usdttrc20' }) };
  const provider = {
    merchantCoins: jest.fn().mockResolvedValue({ selectedCurrencies: ['USDTTRC20'] }),
    payoutFee: jest.fn(async (currency: string, amount: string) => payoutFee(currency, amount)),
    validateAddress,
  };
  const ledger = { balances: jest.fn().mockResolvedValue({ asset: 'USDT', available, reserved: '0.000000' }) };
  const db = { collection: () => ({ insertOne: jest.fn() }) };
  const instance = new PaymentsService(db as any, ledger as any, provider as any, policy as any, new ConfigService({}), {} as any);
  return { instance, provider };
}

describe('PaymentsService.withdrawalEstimate', () => {
  it('shows the fee, the total debited and that it does not fit the balance', async () => {
    const { instance } = service('14.724351', () => ({ fee: 4.67934833 }));
    const result = await instance.withdrawalEstimate('u', 'TRC20', '14');
    expect(result.requested).toEqual({ net: '14.000000', fee: '4.679349', total: '18.679349', enough: false });
    // 14.724351 − 4.679349 = 10.045002, rounded down to cents.
    expect(result.maxNet).toBe('10.040000');
  });
  it('steps the maximum down when the fee at the candidate amount no longer fits', async () => {
    // fee(100) = 4 suggests 96, but fee(96) = 6 makes 102; it must settle on 94 (94 + 6 = 100).
    const { instance } = service('100', (_c, amount) => ({ fee: Number(amount) > 96 ? '4' : '6' }));
    const { maxNet } = await instance.withdrawalEstimate('u', 'TRC20');
    expect(maxNet).toBe('94.000000');
  });
  it('reports no maximum when the provider fee is unavailable, and zero for an empty balance', async () => {
    expect((await service('10', () => { throw new Error('down'); }).instance.withdrawalEstimate('u', 'TRC20')).maxNet).toBeNull();
    expect((await service('0.000000', () => ({ fee: 1 })).instance.withdrawalEstimate('u', 'TRC20')).maxNet).toBe('0.000000');
  });
  it('rejects networks that cannot pay out', async () => {
    await expect(service('10', () => ({ fee: 1 })).instance.withdrawalEstimate('u', 'ERC20')).rejects.toThrow('WITHDRAWAL_NETWORK_UNAVAILABLE');
  });
});

describe('PaymentsService.quote', () => {
  it('explains a provider-rejected address instead of a generic provider error', async () => {
    const validate = jest.fn().mockRejectedValue(new NowPaymentsRejectedError(400, null, 'invalid address'));
    const { instance, provider } = service('20', () => ({ fee: 1 }), validate);
    await expect(instance.quote('u', 'TRC20', 'Tbad-address-123', '5')).rejects.toThrow('INVALID_WITHDRAWAL_ADDRESS');
    expect(provider.payoutFee).not.toHaveBeenCalled();
  });
});
