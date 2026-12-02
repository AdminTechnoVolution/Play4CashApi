import axios from 'axios';
import { ConfigService } from '@nestjs/config';
import { NowPaymentsClient, NowPaymentsRejectedError } from './nowpayments.client';
const base = { NOWPAYMENTS_BASE_URL: 'https://api-sandbox.nowpayments.io/v1', NOWPAYMENTS_API_KEY: 'fixture' };
describe('NOWPayments sandbox requests', () => {
  afterEach(() => jest.restoreAllMocks());
  it('requests the provider success scenario without sending chain funds', async () => {
    const request = jest.spyOn(axios, 'request').mockResolvedValue({ data: { payment_id: '1' } });
    await new NowPaymentsClient(new ConfigService(base)).createDeposit('order', '10.000000', 'usdttrc20', 'https://gateway.test/ipn');
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ case: 'success', order_id: 'order' }) }));
  });
  it('omits outcome_currency, which NOWPayments rejects on /payment, and settles fees on the merchant side', async () => {
    const request = jest.spyOn(axios, 'request').mockResolvedValue({ data: { payment_id: '1' } });
    await new NowPaymentsClient(new ConfigService(base)).createDeposit('order', '10.000000', 'usdttrc20', 'https://gateway.test/ipn');
    const data = (request.mock.calls[0][0] as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({ price_currency: 'usdttrc20', pay_currency: 'usdttrc20', is_fee_paid_by_user: false });
    expect(data).not.toHaveProperty('outcome_currency');
  });
  it.each(['common', 'failed', 'partially_paid'])('supports documented sandbox case %s', async value => {
    const request = jest.spyOn(axios, 'request').mockResolvedValue({ data: {} });
    await new NowPaymentsClient(new ConfigService({ ...base, NOWPAYMENTS_SANDBOX_CASE: value })).createDeposit('order', '10', 'usdttrc20', 'https://gateway.test/ipn');
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ case: value }) }));
  });
  it('rejects an invalid scenario before contacting the provider', async () => {
    const request = jest.spyOn(axios, 'request');
    expect(() => new NowPaymentsClient(new ConfigService({ ...base, NOWPAYMENTS_SANDBOX_CASE: 'bad' })).createDeposit('order', '10', 'usdttrc20', 'https://gateway.test/ipn')).toThrow('INVALID_NOWPAYMENTS_SANDBOX_CASE');
    expect(request).not.toHaveBeenCalled();
  });
  it('recognizes only explicit negative structured replies as definitive provider rejection', async () => {
    const request = jest.spyOn(axios, 'request');
    const client = new NowPaymentsClient(new ConfigService(base));
    request.mockRejectedValueOnce({ isAxiosError: true, response: { status: 403, data: { status: false, message: 'private upstream details' } } });
    await expect(client.createDeposit('order', '10', 'usdttrc20', 'https://gateway.test/ipn')).rejects.toBeInstanceOf(NowPaymentsRejectedError);
    for (const response of [undefined, { status: 503, data: { status: false } }, { status: 403, data: 'HTML' }, { status: 400, data: { status: false, payment_id: 'already-created' } }, { status: 400, data: { status: false, withdrawals: [{ id: 'created' }] } }]) {
      request.mockRejectedValueOnce({ isAxiosError: true, response });
      await expect(client.createDeposit('order', '10', 'usdttrc20', 'https://gateway.test/ipn')).rejects.toThrow('NOWPAYMENTS_REQUEST_UNRESOLVED');
    }
  });
  it('keeps the provider rejection reason, single-line and bounded, for logs and the order', async () => {
    jest.spyOn(axios, 'request').mockRejectedValueOnce({ isAxiosError: true, response: { status: 400,
      data: { status: false, statusCode: 400, code: 'AMOUNT_MINIMAL_ERROR', message: `amountTo is too small\n${'x'.repeat(400)}` } } });
    const error = await new NowPaymentsClient(new ConfigService(base)).createDeposit('order', '10', 'usdttrc20', 'https://gateway.test/ipn')
      .catch((e: unknown) => e) as NowPaymentsRejectedError;
    expect(error).toBeInstanceOf(NowPaymentsRejectedError);
    expect(error.reason).toEqual({ status: 400, code: 'AMOUNT_MINIMAL_ERROR', message: `amountTo is too small ${'x'.repeat(278)}` });
    expect(error.describe()).toMatch(/^status=400 code=AMOUNT_MINIMAL_ERROR message="amountTo is too small x+"$/);
    // The reason is internal: the exception body sent to clients stays generic.
    expect(error.getResponse()).toEqual({ message: 'NOWPAYMENTS_REJECTED', providerStatus: 400 });
  });
  it('accepts the plain-text "OK" that payout/validate-address returns, but no other text', async () => {
    // Run the real transformResponse against the raw body, as axios would.
    const reply = (raw: string) => async (config: any) => ({ data: config.transformResponse.reduce((d: any, f: any) => f(d), raw) });
    const request = jest.spyOn(axios, 'request');
    const client = new NowPaymentsClient(new ConfigService(base));
    request.mockImplementationOnce(reply('OK'));
    await expect(client.validateAddress('usdttrc20', 'TAddr')).resolves.toBe('OK');
    request.mockImplementationOnce(reply('<html>maintenance</html>'));
    await expect(client.validateAddress('usdttrc20', 'TAddr')).rejects.toThrow('NOWPAYMENTS_REQUEST_UNRESOLVED');
    request.mockImplementationOnce(reply('OK'));
    await expect(client.payoutFee('usdttrc20', '10')).rejects.toThrow('NOWPAYMENTS_REQUEST_UNRESOLVED');
  });
  it('asks for the minimum converted into the settlement wallet with fees on the merchant', async () => {
    const request = jest.spyOn(axios, 'request').mockResolvedValue({ data: { min_amount: 12.14829 } });
    await new NowPaymentsClient(new ConfigService(base)).minimum('usdtbsc');
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ method: 'GET', url: '/min-amount',
      params: { currency_from: 'usdtbsc', currency_to: 'usdtmatic', is_fixed_rate: false, is_fee_paid_by_user: false } }));
  });
});

describe('NOWPayments live mode', () => {
  afterEach(() => jest.restoreAllMocks());
  const live = { NOWPAYMENTS_BASE_URL: 'https://api.nowpayments.io/v1', NOWPAYMENTS_LIVE: 'true', NOWPAYMENTS_API_KEY: 'fixture' };
  it('sends no sandbox case to the live provider', async () => {
    const request = jest.spyOn(axios, 'request').mockResolvedValue({ data: { payment_id: '1' } });
    await new NowPaymentsClient(new ConfigService({ ...live, NOWPAYMENTS_SANDBOX_CASE: 'failed' })).createDeposit('order', '10', 'usdttrc20', 'https://gateway.test/ipn');
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ baseURL: live.NOWPAYMENTS_BASE_URL }));
    expect((request.mock.calls[0][0] as { data: Record<string, unknown> }).data).not.toHaveProperty('case');
  });
  it.each([
    { NOWPAYMENTS_BASE_URL: 'https://api.nowpayments.io/v1' },
    { NOWPAYMENTS_BASE_URL: 'https://api-sandbox.nowpayments.io/v1', NOWPAYMENTS_LIVE: 'true' },
    { NOWPAYMENTS_BASE_URL: 'https://evil.example/v1', NOWPAYMENTS_LIVE: 'true' },
  ])('refuses to contact any provider when URL and NOWPAYMENTS_LIVE disagree: %o', async env => {
    const request = jest.spyOn(axios, 'request');
    await expect(new NowPaymentsClient(new ConfigService({ ...env, NOWPAYMENTS_API_KEY: 'fixture' })).balances())
      .rejects.toThrow('NOWPAYMENTS_MODE_MISCONFIGURED');
    expect(request).not.toHaveBeenCalled();
  });
});
