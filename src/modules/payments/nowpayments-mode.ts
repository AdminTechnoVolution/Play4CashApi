export const NOWPAYMENTS_SANDBOX_URL = 'https://api-sandbox.nowpayments.io/v1';
export const NOWPAYMENTS_LIVE_URL = 'https://api.nowpayments.io/v1';
export type NowPaymentsMode = 'sandbox' | 'live';

/**
 * Real money needs two settings that agree: the live base URL and NOWPAYMENTS_LIVE=true. Either one alone,
 * or any other URL, is a misconfiguration (null), so a copied URL or a stray flag can never move real funds.
 */
export function nowPaymentsMode(get: (key: string) => string | undefined): NowPaymentsMode | null {
  const url = get('NOWPAYMENTS_BASE_URL');
  const live = get('NOWPAYMENTS_LIVE') === 'true';
  if (url === NOWPAYMENTS_SANDBOX_URL && !live) return 'sandbox';
  if (url === NOWPAYMENTS_LIVE_URL && live) return 'live';
  return null;
}
