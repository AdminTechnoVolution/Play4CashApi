import { ConfigService } from '@nestjs/config';
import { PaymentsPolicy } from './payments-policy.service';

const policy = (env: Record<string, string>) => new PaymentsPolicy(new ConfigService(env), {} as any);

describe('PaymentsPolicy.depositLimit24h', () => {
  it('defaults to 1000 USDT when DEPOSIT_LIMIT_24H is not configured', () => {
    expect(policy({}).depositLimit24h()).toBe('1000.000000');
    expect(policy({ DEPOSIT_LIMIT_24H: ' ' }).depositLimit24h()).toBe('1000.000000');
  });

  it('uses the configured limit', () => {
    expect(policy({ DEPOSIT_LIMIT_24H: '500' }).depositLimit24h()).toBe('500.000000');
    expect(policy({ DEPOSIT_LIMIT_24H: ' 250.5 ' }).depositLimit24h()).toBe('250.500000');
  });

  it.each(['abc', '0', '0.000000', '-5', '1e3', '1,000', '10.1234567'])('refuses deposits when the limit is malformed: %s', (value) => {
    expect(() => policy({ DEPOSIT_LIMIT_24H: value }).depositLimit24h()).toThrow('DEPOSIT_LIMIT_MISCONFIGURED');
  });
});

describe('PaymentsPolicy admin adjustment caps', () => {
  it('defaults to 500 USDT per operation and 2000 USDT per admin per rolling 24 hours', () => {
    expect(policy({}).adminAdjustmentMax()).toBe('500.000000');
    expect(policy({}).adminAdjustmentDailyMax()).toBe('2000.000000');
  });

  it('uses the configured caps', () => {
    const configured = policy({ ADMIN_ADJUSTMENT_MAX_USDT: '100', ADMIN_ADJUSTMENT_DAILY_MAX_USDT: ' 750.5 ' });
    expect(configured.adminAdjustmentMax()).toBe('100.000000');
    expect(configured.adminAdjustmentDailyMax()).toBe('750.500000');
  });

  it.each(['abc', '0', '-5', '1e3', 'Infinity', '10.1234567'])('refuses adjustments when a cap is malformed: %s', (value) => {
    expect(() => policy({ ADMIN_ADJUSTMENT_MAX_USDT: value }).adminAdjustmentMax()).toThrow('ADJUSTMENT_LIMIT_MISCONFIGURED');
    expect(() => policy({ ADMIN_ADJUSTMENT_DAILY_MAX_USDT: value }).adminAdjustmentDailyMax()).toThrow('ADJUSTMENT_LIMIT_MISCONFIGURED');
  });
});
