import { ExecutionContext, HttpException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { RateLimitGuard } from './rate-limit.guard';
import { RATE_LIMIT_KEY } from '../rate-limit/rate-limit.decorator';

function makeFakeRedis() {
  const store = new Map<string, number>();
  return {
    store,
    eval: jest.fn(async (_script: string, options: { keys: string[]; arguments: string[] }) => {
      const key = options.keys[0];
      const limit = Number(options.arguments[1]);
      const count = (store.get(key) ?? 0) + 1;
      store.set(key, count);
      return [Math.max(0, limit - count), 60_000, count <= limit ? 1 : 0];
    }),
  };
}

class AdminPaymentsController {
  review(): void {}
}
class PublicController {
  stats(): void {}
}

const routeLimited = AdminPaymentsController.prototype.review;
Reflect.defineMetadata(RATE_LIMIT_KEY, { limit: 3, ttlMs: 60_000 }, routeLimited);
const unlimited = PublicController.prototype.stats;

function context(req: Record<string, unknown>, handler: () => void, cls: new () => unknown): ExecutionContext {
  const res = { setHeader: jest.fn() };
  return {
    getType: () => 'http',
    getHandler: () => handler,
    getClass: () => cls,
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as unknown as ExecutionContext;
}

function makeGuard(globalLimit = 100) {
  const redis = makeFakeRedis();
  const config = {
    get: (key: string) => ({ 'throttle.limit': globalLimit, 'throttle.ttlMs': 60_000 } as Record<string, number>)[key],
  } as unknown as ConfigService;
  return { guard: new RateLimitGuard(new Reflector(), config, redis), redis };
}

async function attempt(guard: RateLimitGuard, ctx: ExecutionContext): Promise<number> {
  try {
    await guard.canActivate(ctx);
    return 200;
  } catch (error) {
    if (error instanceof HttpException) return error.getStatus();
    throw error;
  }
}

describe('RateLimitGuard', () => {
  it('ignores non-http contexts (websocket path unaffected)', async () => {
    const { guard, redis } = makeGuard();
    const ctx = { getType: () => 'ws' } as unknown as ExecutionContext;
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it('enforces route limits on trusted gateway requests (no blanket bypass)', async () => {
    const { guard } = makeGuard();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      statuses.push(await attempt(guard, context({
        headers: {},
        gatewayTrusted: true,
        gatewayClientIp: '203.0.113.7',
        user: { id: 'admin-1', actor_type: 'admin', role: 'admin' },
        ip: '10.0.0.5',
      }, routeLimited, AdminPaymentsController)));
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  it('caps an authenticated actor even when the client IP rotates', async () => {
    const { guard } = makeGuard();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      statuses.push(await attempt(guard, context({
        headers: {},
        gatewayTrusted: true,
        gatewayClientIp: `198.51.100.${i + 1}`,
        user: { id: 'admin-1', actor_type: 'admin', role: 'admin' },
      }, routeLimited, AdminPaymentsController)));
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  it('keys unauthenticated gateway traffic by the forwarded client IP, not the gateway socket', async () => {
    const { guard, redis } = makeGuard();
    for (let i = 0; i < 3; i += 1) {
      expect(await attempt(guard, context(
        { headers: {}, gatewayClientIp: '203.0.113.1', ip: '10.0.0.5' }, routeLimited, AdminPaymentsController,
      ))).toBe(200);
    }
    expect(await attempt(guard, context(
      { headers: {}, gatewayClientIp: '203.0.113.1', ip: '10.0.0.5' }, routeLimited, AdminPaymentsController,
    ))).toBe(429);
    // A different real client behind the same gateway is not affected.
    expect(await attempt(guard, context(
      { headers: {}, gatewayClientIp: '203.0.113.2', ip: '10.0.0.5' }, routeLimited, AdminPaymentsController,
    ))).toBe(200);
    expect([...redis.store.keys()].some((k) => k.includes('10.0.0.5'))).toBe(false);
  });

  it('skips only the global bucket for gateway traffic', async () => {
    const { guard, redis } = makeGuard(1);
    for (let i = 0; i < 3; i += 1) {
      expect(await attempt(guard, context(
        { headers: {}, gatewayClientIp: '203.0.113.1' }, unlimited, PublicController,
      ))).toBe(200);
    }
    expect([...redis.store.keys()].some((k) => k.startsWith('rate-limit:global:'))).toBe(false);
  });

  it('still enforces the global limit on direct (non-gateway) traffic', async () => {
    const { guard } = makeGuard(2);
    const req = () => ({ headers: {}, ip: '198.51.100.9' });
    expect(await attempt(guard, context(req(), unlimited, PublicController))).toBe(200);
    expect(await attempt(guard, context(req(), unlimited, PublicController))).toBe(200);
    expect(await attempt(guard, context(req(), unlimited, PublicController))).toBe(429);
  });

  it('adds a per-token bucket for direct calls where the user is not resolved yet', async () => {
    const { guard } = makeGuard();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      statuses.push(await attempt(guard, context({
        headers: { cookie: 'p4c_admin_access=stolen-token' },
        ip: `198.51.100.${i + 1}`,
      }, routeLimited, AdminPaymentsController)));
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
  });

  it('ignores spoofable user/gatewayClientIp-like headers on direct requests', async () => {
    const { guard } = makeGuard();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      statuses.push(await attempt(guard, context({
        headers: { 'x-p4c-client-ip': `198.51.100.${i + 1}` },
        ip: '203.0.113.50',
      }, routeLimited, AdminPaymentsController)));
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
  });
});
