import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { createHash } from 'crypto';
import { Request, Response } from 'express';
import { REDIS_CLIENT } from '../redis/redis.module';
import { RATE_LIMIT_KEY, RateLimitOptions } from '../rate-limit/rate-limit.decorator';

const ACCESS_TOKEN_COOKIES = ['p4c_admin_access', 'p4c_access'];

type RateLimitedRequest = Request & {
  ip?: string;
  ips?: string[];
  gatewayTrusted?: boolean;
  gatewayClientIp?: string;
  user?: unknown;
};

interface RateLimitCheck {
  allowed: boolean;
  remaining: number;
  ttlMs: number;
}

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly config: ConfigService,
    @Inject(REDIS_CLIENT) private readonly redis: any,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;

    const request = context.switchToHttp().getRequest<RateLimitedRequest>();
    const response = context.switchToHttp().getResponse<Response>();

    // Requests proxied by the gateway (proven by the internal secret / trusted IP in
    // StripUntrustedGatewayUserMiddleware) carry the real client IP in `gatewayClientIp`.
    // The gateway already enforces a global per-IP limit, so only the global bucket is skipped
    // for them; route-specific @RateLimit limits are ALWAYS enforced.
    const gatewayClientIp =
      typeof request.gatewayClientIp === 'string' && request.gatewayClientIp ? request.gatewayClientIp : undefined;
    const viaGateway = request.gatewayTrusted === true || !!gatewayClientIp;
    const actorKey = this.resolveActorKey(request);
    // A gateway request without a forwarded client IP (older gateway) would otherwise share the
    // gateway's own socket IP across every user, so rely on the actor bucket when we have one.
    const ipKey = gatewayClientIp
      ?? (viaGateway && actorKey ? undefined : normalizeIp(this.resolveClientIp(request)));
    const globalLimit = this.getDefaultLimit();
    const globalTtlMs = this.getDefaultTtlMs();

    const routeOptions =
      this.reflector.getAllAndOverride<RateLimitOptions | undefined>(RATE_LIMIT_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? undefined;

    try {
      if (routeOptions) {
        const routeKey = this.getRouteKey(context);
        const limit = routeOptions.limit ?? globalLimit;
        const ttlMs = routeOptions.ttlMs ?? globalTtlMs;
        // Key route limits by client IP AND by authenticated actor, so rotating IPs with one
        // stolen session (e.g. brute-forcing an admin MFA code) is still capped per actor.
        const routeKeys = [
          ipKey ? `rate-limit:route:${routeKey}:${ipKey}` : undefined,
          actorKey ? `rate-limit:route:${routeKey}:actor:${actorKey}` : undefined,
        ].filter((key): key is string => !!key);

        for (const key of routeKeys) {
          const routeCheck = await this.consume({ key, ttlMs, limit });
          if (!routeCheck.allowed) {
            this.applyRateLimitHeaders(response, limit, routeCheck);
            throw this.tooManyRequests(limit, routeCheck, context);
          }
        }
      }

      if (!viaGateway && ipKey) {
        const globalCheck = await this.consume({
          key: `rate-limit:global:${ipKey}`,
          ttlMs: globalTtlMs,
          limit: globalLimit,
        });

        if (!globalCheck.allowed) {
          this.applyRateLimitHeaders(response, globalLimit, globalCheck);
          throw this.tooManyRequests(globalLimit, globalCheck, context);
        }
      }
    } catch (error) {
      if (error instanceof HttpException) throw error;
      console.error('[RateLimitGuard] Rate limit backend error', error);
      this.applyRateLimitHeaders(response, globalLimit, { allowed: false, remaining: 0, ttlMs: globalTtlMs });
      throw this.tooManyRequests(globalLimit, { allowed: false, remaining: 0, ttlMs: globalTtlMs }, context);
    }

    return true;
  }

  private async consume(input: { key: string; ttlMs: number; limit: number }): Promise<RateLimitCheck> {
    const ttlMs = Math.max(1, Math.trunc(input.ttlMs));
    const limit = Math.max(1, Math.trunc(input.limit));
    const script = `
      local current = redis.call('INCR', KEYS[1])
      if current == 1 then
        redis.call('PEXPIRE', KEYS[1], ARGV[1])
      end
      local ttl = redis.call('PTTL', KEYS[1])
      if ttl < 0 then
        redis.call('PEXPIRE', KEYS[1], ARGV[1])
        ttl = ARGV[1]
      end
      if current > tonumber(ARGV[2]) then
        return {0, ttl, 0}
      end
      return {tonumber(ARGV[2]) - current, ttl, 1}
    `;
    const result = (await this.redis.eval(script, {
      keys: [input.key],
      arguments: [String(ttlMs), String(limit)],
    })) as Array<string | number>;

    const remaining = Number(result?.[0] ?? 0);
    const ttl = Number(result?.[1] ?? ttlMs);
    const allowed = Number(result?.[2] ?? 0) === 1;

    return {
      allowed,
      remaining: Number.isFinite(remaining) ? remaining : 0,
      ttlMs: Number.isFinite(ttl) && ttl > 0 ? ttl : ttlMs,
    };
  }

  private getDefaultLimit(): number {
    return this.getPositiveInt('throttle.limit', 50);
  }

  private getDefaultTtlMs(): number {
    return this.getPositiveInt('throttle.ttlMs', 60_000);
  }

  private getPositiveInt(path: string, fallback: number): number {
    const value = this.config.get<number>(path);
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
    return Math.trunc(value);
  }

  /**
   * Stable identity for per-actor route limits. Global guards run before controller-level guards
   * (AdminAuthGuard) and before AuthGuard (APP_GUARD order), so `request.user` is only populated
   * here for trusted gateway requests (StripUntrustedGatewayUserMiddleware sets it from the
   * verified `x-gateway-user`, for both player and admin routes). For direct (non-gateway) calls
   * we fall back to a hash of the presented access token: unverified, but it only ever ADDS a
   * bucket on top of the IP bucket, so a forged token cannot be used to escape a limit.
   */
  private resolveActorKey(request: RateLimitedRequest): string | undefined {
    const user = request.user as Record<string, unknown> | undefined;
    const id = user && (user.id ?? user.sub ?? user._id);
    if (typeof id === 'string' || typeof id === 'number') {
      const actorType = user?.actor_type === 'admin' || user?.role === 'admin' ? 'admin' : 'user';
      return `${actorType}:${String(id)}`;
    }

    const token = this.extractAccessToken(request);
    if (!token) return undefined;
    return `token:${createHash('sha256').update(token).digest('hex').slice(0, 32)}`;
  }

  private extractAccessToken(request: RateLimitedRequest): string | undefined {
    const authorization = request.headers?.authorization;
    if (typeof authorization === 'string' && authorization.startsWith('Bearer ')) {
      const bearer = authorization.slice(7).trim();
      if (bearer) return bearer;
    }
    const cookieHeader = request.headers?.cookie;
    if (typeof cookieHeader !== 'string' || !cookieHeader) return undefined;
    for (const name of ACCESS_TOKEN_COOKIES) {
      const value = readCookie(cookieHeader, name);
      if (value) return value;
    }
    return undefined;
  }

  private resolveClientIp(request: RateLimitedRequest): string {
    const ip =
      request.ip ||
      (Array.isArray(request.ips) && request.ips.length > 0 ? request.ips[0] : undefined) ||
      request.socket?.remoteAddress ||
      this.extractForwardedFor(request.headers['x-forwarded-for']);

    return ip || 'unknown';
  }

  private extractForwardedFor(value: unknown): string | undefined {
    if (typeof value !== 'string' || !value.trim()) return undefined;
    return value.split(',')[0]?.trim();
  }

  private getRouteKey(context: ExecutionContext): string {
    const controller = context.getClass()?.name || 'UnknownController';
    const handler = context.getHandler()?.name || 'unknownHandler';
    return `${controller}.${handler}`;
  }

  private applyRateLimitHeaders(response: Response, limit: number, check: RateLimitCheck): void {
    response.setHeader('Retry-After', String(Math.max(1, Math.ceil(check.ttlMs / 1000))));
    response.setHeader('X-RateLimit-Limit', String(limit));
    response.setHeader('X-RateLimit-Remaining', String(Math.max(0, check.remaining)));
    response.setHeader('X-RateLimit-Reset', String(Date.now() + check.ttlMs));
  }

  private tooManyRequests(limit: number, check: RateLimitCheck, context: ExecutionContext): HttpException {
    return new HttpException({
      message: 'ERROR_RATE_LIMIT_EXCEEDED',
      limit,
      remaining: Math.max(0, check.remaining),
      resetAt: Date.now() + check.ttlMs,
      path: context.switchToHttp().getRequest<Request>().url,
    }, HttpStatus.TOO_MANY_REQUESTS);
  }
}

function normalizeIp(ip: string): string {
  if (!ip) return 'unknown';
  return ip.startsWith('::ffff:') ? ip.slice('::ffff:'.length) : ip;
}

function readCookie(cookieHeader: string, name: string): string | undefined {
  for (const part of cookieHeader.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    const value = part.slice(index + 1).trim();
    if (!value) return undefined;
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return undefined;
}
