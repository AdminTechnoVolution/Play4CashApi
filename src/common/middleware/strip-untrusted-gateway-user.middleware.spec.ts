import type { ConfigService } from '@nestjs/config';
import { createStripUntrustedGatewayUserMiddleware } from './strip-untrusted-gateway-user.middleware';

function configMock(values: Record<string, unknown>): ConfigService {
  return { get: <T>(key: string) => values[key] as T } as unknown as ConfigService;
}

interface ReqLike {
  headers: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string };
}

function run(cfg: ConfigService, req: ReqLike): ReqLike {
  const next = jest.fn();
  createStripUntrustedGatewayUserMiddleware(cfg)(req as unknown as Record<string, unknown>, {}, next);
  expect(next).toHaveBeenCalled();
  return req;
}

describe('strip-untrusted-gateway-user.middleware', () => {
  it('strips x-gateway-user when no trust config is set', () => {
    const r = run(configMock({}), {
      headers: { 'x-gateway-user': 'spoofed', 'x-gateway-internal': 'whatever' },
    });
    expect(r.headers['x-gateway-user']).toBeUndefined();
    expect(r.headers['x-gateway-internal']).toBeUndefined();
  });

  it('keeps x-gateway-user when the matching internal secret is provided', () => {
    const r = run(
      configMock({
        'gateway.trustHeaderName': 'x-gateway-internal',
        'gateway.trustSecret': 's3cret',
        'gateway.trustedIps': [],
      }),
      { headers: { 'x-gateway-user': JSON.stringify({ id: 'u1', email: 'a@b.com' }), 'x-gateway-internal': 's3cret' } },
    );
    expect(r.headers['x-gateway-user']).toBe(JSON.stringify({ id: 'u1', email: 'a@b.com' }));
    expect(r.headers['x-gateway-internal']).toBeUndefined();
    expect((r as ReqLike & { gatewayTrusted?: boolean; user?: unknown }).gatewayTrusted).toBe(true);
    expect((r as ReqLike & { gatewayTrusted?: boolean; user?: unknown }).user).toEqual({
      id: 'u1',
      email: 'a@b.com',
    });
  });

  it('strips x-gateway-user when secret mismatches', () => {
    const r = run(
      configMock({
        'gateway.trustHeaderName': 'x-gateway-internal',
        'gateway.trustSecret': 's3cret',
        'gateway.trustedIps': [],
      }),
      { headers: { 'x-gateway-user': 'spoof', 'x-gateway-internal': 'nope' } },
    );
    expect(r.headers['x-gateway-user']).toBeUndefined();
  });

  it('keeps x-gateway-user when the request comes from a trusted IP', () => {
    const r = run(
      configMock({
        'gateway.trustHeaderName': 'x-gateway-internal',
        'gateway.trustSecret': '',
        'gateway.trustedIps': ['10.0.0.5'],
      }),
      { headers: { 'x-gateway-user': 'real' }, socket: { remoteAddress: '10.0.0.5' } },
    );
    expect(r.headers['x-gateway-user']).toBe('real');
  });

  it('strips x-gateway-user from untrusted IPs', () => {
    const r = run(
      configMock({
        'gateway.trustHeaderName': 'x-gateway-internal',
        'gateway.trustSecret': '',
        'gateway.trustedIps': ['10.0.0.5'],
      }),
      { headers: { 'x-gateway-user': 'spoof' }, ip: '127.0.0.1' },
    );
    expect(r.headers['x-gateway-user']).toBeUndefined();
  });

  it('uses the physical peer instead of a forwarded IP', () => {
    const r = run(
      configMock({
        'gateway.trustHeaderName': 'x-gateway-internal',
        'gateway.trustSecret': '',
        'gateway.trustedIps': ['10.0.0.5'],
      }),
      { headers: { 'x-gateway-user': 'real' }, ip: '203.0.113.1', socket: { remoteAddress: '10.0.0.5' } },
    );
    expect(r.headers['x-gateway-user']).toBe('real');
  });

  it('rejects spoofed forwarded identity and country', () => {
    const r = run(configMock({ 'gateway.trustedIps': ['10.0.0.5'] }), {
      headers: { 'x-gateway-user': 'spoof', 'x-p4c-geo-country': 'CO' },
      ip: '10.0.0.5', socket: { remoteAddress: '203.0.113.1' },
    });
    expect(r.headers['x-gateway-user']).toBeUndefined();
    expect((r as ReqLike & { gatewayGeoCountry?: string }).gatewayGeoCountry).toBeUndefined();
  });

  describe('x-p4c-client-ip', () => {
    const secretCfg = () => configMock({
      'gateway.trustHeaderName': 'x-gateway-internal',
      'gateway.trustSecret': 's3cret',
      'gateway.trustedIps': [],
    });
    type Out = ReqLike & { gatewayClientIp?: string };

    it('is accepted from a trusted gateway even without x-gateway-user (public routes)', () => {
      const r = run(secretCfg(), {
        headers: { 'x-gateway-internal': 's3cret', 'x-p4c-client-ip': '203.0.113.9' },
      }) as Out;
      expect(r.gatewayClientIp).toBe('203.0.113.9');
      expect(r.headers['x-p4c-client-ip']).toBeUndefined();
    });

    it('normalizes IPv4-mapped IPv6 and rejects non-IP values', () => {
      const ok = run(secretCfg(), {
        headers: { 'x-gateway-internal': 's3cret', 'x-p4c-client-ip': '::ffff:198.51.100.4' },
      }) as Out;
      expect(ok.gatewayClientIp).toBe('198.51.100.4');
      const bad = run(secretCfg(), {
        headers: { 'x-gateway-internal': 's3cret', 'x-p4c-client-ip': 'evil, 1.2.3.4' },
      }) as Out;
      expect(bad.gatewayClientIp).toBeUndefined();
      expect(bad.headers['x-p4c-client-ip']).toBeUndefined();
    });

    it('is stripped and ignored on untrusted requests', () => {
      const r = run(secretCfg(), {
        headers: { 'x-gateway-internal': 'wrong', 'x-p4c-client-ip': '203.0.113.9' },
      }) as Out;
      expect(r.gatewayClientIp).toBeUndefined();
      expect(r.headers['x-p4c-client-ip']).toBeUndefined();

      const noCfg = run(configMock({}), { headers: { 'x-p4c-client-ip': '203.0.113.9' } }) as Out;
      expect(noCfg.gatewayClientIp).toBeUndefined();
      expect(noCfg.headers['x-p4c-client-ip']).toBeUndefined();
    });

    it('is accepted from a trusted gateway IP', () => {
      const r = run(configMock({ 'gateway.trustedIps': ['10.0.0.5'] }), {
        headers: { 'x-p4c-client-ip': '203.0.113.9' },
        socket: { remoteAddress: '10.0.0.5' },
      }) as Out;
      expect(r.gatewayClientIp).toBe('203.0.113.9');
    });
  });
});
