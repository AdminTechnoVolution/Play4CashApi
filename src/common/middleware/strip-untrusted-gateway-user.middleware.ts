import type { ConfigService } from '@nestjs/config';
import { isIP } from 'net';

export const GATEWAY_CLIENT_IP_HEADER = 'x-p4c-client-ip';

/**
 * Removes spoofable `x-gateway-user` unless the request is trusted:
 * - Matching `GATEWAY_INTERNAL_SECRET` on header `GATEWAY_TRUST_HEADER_NAME` (default x-gateway-internal), or
 * - Client IP in `TRUSTED_GATEWAY_IPS`.
 *
 * If neither secret nor IPs are configured, **always** strips `x-gateway-user` (direct API access).
 * Always removes the internal trust header before the rest of the pipeline runs.
 *
 * `x-p4c-client-ip` (real client IP as resolved by the gateway) is accepted only from a trusted
 * request and exposed as `req.gatewayClientIp`; RateLimitGuard keys limits by it. The header is
 * always removed so it can never be spoofed by direct callers.
 */
export function createStripUntrustedGatewayUserMiddleware(config: ConfigService) {
  return (req: Record<string, unknown>, _res: unknown, next: () => void): void => {
    const headers = req.headers as Record<string, string | string[] | undefined>;
    const trustHeaderName = config.get<string>('gateway.trustHeaderName') || 'x-gateway-internal';
    const secret = config.get<string>('gateway.trustSecret') || '';
    const trustedIps = config.get<string[]>('gateway.trustedIps') || [];

    const incomingTrust = headers[trustHeaderName];
    const trustToken = Array.isArray(incomingTrust) ? incomingTrust[0] : incomingTrust;

    let trusted = false;
    if (secret && trustToken === secret) {
      trusted = true;
    } else if (trustedIps.length > 0) {
      const ip =
        (req as { socket?: { remoteAddress?: string } }).socket?.remoteAddress ||
        '';
      trusted = trustedIps.some((allowed) => allowed === ip);
    }

    delete (req as Record<string, unknown>).gatewayGeoCountry;
    if (trusted && typeof headers['x-p4c-geo-country'] === 'string' && /^[A-Z]{2}$/.test(headers['x-p4c-geo-country'])) {
      (req as Record<string, unknown>).gatewayGeoCountry = headers['x-p4c-geo-country'];
    }
    delete headers['x-p4c-geo-country'];
    delete (req as Record<string, unknown>).gatewayClientIp;
    const clientIp = trusted ? parseClientIp(headers[GATEWAY_CLIENT_IP_HEADER]) : undefined;
    if (clientIp) {
      (req as Record<string, unknown>).gatewayClientIp = clientIp;
    }
    delete headers[GATEWAY_CLIENT_IP_HEADER];
    const hasTrustConfig = !!secret || trustedIps.length > 0;
    if (!hasTrustConfig || !trusted) {
      delete headers['x-gateway-user'];
      delete (req as Record<string, unknown>).gatewayTrusted;
      delete (req as Record<string, unknown>).gatewayUser;
      delete (req as Record<string, unknown>).user;
    } else {
      const gatewayUser = parseGatewayUser(headers['x-gateway-user']);
      if (gatewayUser) {
        (req as Record<string, unknown>).gatewayTrusted = true;
        (req as Record<string, unknown>).gatewayUser = gatewayUser;
        (req as Record<string, unknown>).user = gatewayUser;
      }
    }

    delete headers[trustHeaderName];
    next();
  };
}

function parseGatewayUser(value: string | string[] | undefined): Record<string, unknown> | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return undefined;

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function parseClientIp(value: string | string[] | undefined): string | undefined {
  const raw = (Array.isArray(value) ? value[0] : value)?.trim();
  if (!raw) return undefined;
  const ip = raw.startsWith('::ffff:') ? raw.slice('::ffff:'.length) : raw;
  return isIP(ip) ? ip : undefined;
}
