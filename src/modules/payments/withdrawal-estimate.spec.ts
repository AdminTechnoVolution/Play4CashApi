import { ConfigService } from '@nestjs/config';
import { PaymentsService } from './payments.service';
import { NowPaymentsRejectedError } from './nowpayments.client';

function service(available: string, payoutFee: (currency: string, amount: string) => unknown, validateAddress = jest.fn()) {
  const policy = { enabled: jest.fn(), eligibility: jest.fn(), networks: () => ({ TRC20: 'usdttrc20', POLYGON: 'usdtmatic' }) };
  const provider = {
    merchantCoins: jest.fn().mockResolvedValue({ selectedCurrencies: ['USDTTRC20'] }), // no USDTMATIC, as in the sandbox account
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
    const result = await instance.withdrawalEstimate('u', 'POLYGON', '14');
    expect(result.requested).toEqual({ net: '14.000000', fee: '4.679349', total: '18.679349', enough: false });
    // 14.724351 − 4.679349 = 10.045002, rounded down to cents.
    expect(result.maxNet).toBe('10.040000');
  });
  it('steps the maximum down when the fee at the candidate amount no longer fits', async () => {
    // fee(100) = 4 suggests 96, but fee(96) = 6 makes 102; it must settle on 94 (94 + 6 = 100).
    const { instance } = service('100', (_c, amount) => ({ fee: Number(amount) > 96 ? '4' : '6' }));
    const { maxNet } = await instance.withdrawalEstimate('u', 'POLYGON');
    expect(maxNet).toBe('94.000000');
  });
  it('reports no maximum when the provider fee is unavailable, and zero for an empty balance', async () => {
    expect((await service('10', () => { throw new Error('down'); }).instance.withdrawalEstimate('u', 'POLYGON')).maxNet).toBeNull();
    expect((await service('0.000000', () => ({ fee: 1 })).instance.withdrawalEstimate('u', 'POLYGON')).maxNet).toBe('0.000000');
  });
  it('rejects networks that cannot pay out, including the former TRC20', async () => {
    for (const network of ['ERC20', 'TRC20']) {
      await expect(service('10', () => ({ fee: 1 })).instance.withdrawalEstimate('u', network)).rejects.toThrow('WITHDRAWAL_NETWORK_UNAVAILABLE');
    }
  });
  it('pays out in USDT on Polygon even though players cannot deposit with it', async () => {
    const { instance, provider } = service('20', () => ({ fee: '0.0604515' }));
    const result = await instance.withdrawalEstimate('u', 'POLYGON', '10');
    expect(provider.payoutFee).toHaveBeenCalledWith('usdtmatic', '10.000000');
    expect(result.requested).toEqual({ net: '10.000000', fee: '0.060452', total: '10.060452', enough: true });
  });
  it('lists Polygon as a withdrawal-only network next to the deposit networks', async () => {
    const { instance } = service('20', () => ({ fee: 1 }));
    jest.spyOn(instance, 'depositMinimum').mockResolvedValue('10.00');
    jest.spyOn(instance as any, 'depositFeeEstimates').mockResolvedValue({});
    expect(await instance.networkOptions()).toEqual([
      expect.objectContaining({ network: 'TRC20', depositable: true, withdrawable: false }),
      { network: 'POLYGON', currency: 'usdtmatic', asset: 'USDT', depositable: false, withdrawable: true },
    ]);
  });
});

describe('PaymentsService.quote', () => {
  it('says payouts are unavailable when the provider does not support the payout currency', async () => {
    const validate = jest.fn().mockRejectedValue(new NowPaymentsRejectedError(400, 'BAD_ADDRESS_VALIDATION_REQUEST',
      'Currency USDTMATIC is not supported: USDTMATIC 0x52908400098527886E0F7030069857D2E4169EE7'));
    const { instance } = service('20', () => ({ fee: 1 }), validate);
    await expect(instance.quote('u', 'POLYGON', '0x52908400098527886E0F7030069857D2E4169EE7', '5')).rejects.toThrow('PAYOUT_CURRENCY_UNSUPPORTED');
  });
  it('explains a provider-rejected address instead of a generic provider error', async () => {
    const validate = jest.fn().mockRejectedValue(new NowPaymentsRejectedError(400, null, 'invalid address'));
    const { instance, provider } = service('20', () => ({ fee: 1 }), validate);
    await expect(instance.quote('u', 'POLYGON', '0xbad-address-123', '5')).rejects.toThrow('INVALID_WITHDRAWAL_ADDRESS');
    expect(provider.payoutFee).not.toHaveBeenCalled();
  });
});
