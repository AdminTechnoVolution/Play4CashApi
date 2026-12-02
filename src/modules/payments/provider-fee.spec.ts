import { providerFee } from './money';

describe('providerFee', () => {
  it('rounds NOWPayments fees with more than 6 decimals up to USDT precision', () => {
    expect(providerFee('4.67934833')).toBe('4.679349');
    expect(providerFee(4.67934833)).toBe('4.679349');
    expect(providerFee('1.5')).toBe('1.500000');
    expect(providerFee('0')).toBe('0.000000');
  });
  it('rejects missing, negative or non-numeric fees', () => {
    for (const bad of [undefined, null, '-1', 'abc', 'NaN', 'Infinity']) {
      expect(() => providerFee(bad)).toThrow('INVALID_PROVIDER_FEE');
    }
  });
});
