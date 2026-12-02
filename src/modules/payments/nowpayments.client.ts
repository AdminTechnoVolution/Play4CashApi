import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { Injectable, ServiceUnavailableException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import { createHmac, timingSafeEqual } from 'crypto';
import { canonical } from './canonical';
import { SETTLEMENT_CURRENCY } from './payments-policy.service';
import { nowPaymentsMode } from './nowpayments-mode';

export function parseProviderJson(raw: string): any {
  // Preserve numeric tokens as decimal strings rather than losing precision in JSON.parse.
  return JSON.parse(raw.replace(/"(?:[^"\\]|\\.)*"|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
    (token, number) => number ? JSON.stringify(number) : token));
}
export function verifyIpn(body: unknown, signature: string | undefined, secret: string): boolean {
  if (!secret || !signature || !/^[a-fA-F0-9]{128}$/.test(signature)) return false;
  const expected = createHmac('sha512', secret).update(canonical(body)).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

/** Provider error fields are logged and stored, so keep them short, printable and on one line. */
function providerText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  return value.replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) || null;
}

/** Only an explicit negative provider response proves rejection; transport errors remain uncertain. */
/** One-line, credential-free description of a worker failure for logs. */
export function describeError(error: unknown): string {
  if (error instanceof NowPaymentsRejectedError) return `error=NOWPAYMENTS_REJECTED ${error.describe()}`;
  const message = providerText(error instanceof Error ? error.message : String(error), 200) ?? 'unknown';
  const diagnostic = (error as any)?.diagnostic;
  return `error=${JSON.stringify(message)}${typeof diagnostic === 'string' ? ` ${diagnostic}` : ''}`;
}

export class NowPaymentsRejectedError extends ServiceUnavailableException {
  constructor(readonly providerStatus: number, readonly providerCode: string | null = null, readonly providerMessage: string | null = null) {
    super({ message: 'NOWPAYMENTS_REJECTED', providerStatus });
  }
  /** The provider's stated reason. Its response body never echoes our request headers or credentials. */
  get reason() {
    return { status: this.providerStatus, code: this.providerCode, message: this.providerMessage };
  }
  describe(): string {
    return `status=${this.providerStatus} code=${this.providerCode ?? '-'} message=${JSON.stringify(this.providerMessage ?? '')}`;
  }
}

@Injectable()
export class NowPaymentsClient {
  constructor(private readonly config: ConfigService, @Optional() @InjectConnection() private readonly db?: Connection) {}
  async claimSubmissionSlot(kind: 'deposit' | 'payout'): Promise<boolean> {
    if (!this.db) throw new Error('PROVIDER_RATE_LIMIT_REQUIRES_MONGODB');
    const now = Date.now();
    try {
      const result = await this.db.collection('finance_provider_limits').findOneAndUpdate({ _id: kind as any,
        $or: [{ nextAt: { $lte: now } }, { nextAt: { $exists: false } }] },
        { $set: { nextAt: now + (kind === 'deposit' ? 500 : 1000) } }, { upsert: true, returnDocument: 'after' });
      return !!result;
    } catch (error) {
      if ((error as any).code === 11000) return false;
      throw error;
    }
  }

  verify(body: unknown, signature?: string) {
    return verifyIpn(body, signature, this.config.get<string>('NOWPAYMENTS_IPN_SECRET') ?? '');
  }
  private async request(method: 'GET' | 'POST', path: string, data?: unknown, token?: string, plainText = false) {
    const baseURL = this.config.get<string>('NOWPAYMENTS_BASE_URL');
    // Only the sandbox URL, or the live URL with NOWPAYMENTS_LIVE=true, may be contacted.
    if (!this.mode()) throw new ServiceUnavailableException('NOWPAYMENTS_MODE_MISCONFIGURED');
    const key = this.config.get<string>('NOWPAYMENTS_API_KEY');
    if (!key) throw new ServiceUnavailableException('NOWPAYMENTS_NOT_CONFIGURED');
    try {
      const response = await axios.request({ baseURL, url: path, method,
        ...(method === 'GET' ? { params: data } : { data }), timeout: 10000, maxRedirects: 0,
        // Some endpoints (payout/validate-address) answer 200 with a bare text body such as "OK".
        transformResponse: [(raw: string) => {
          if (!plainText) return parseProviderJson(raw);
          try { return parseProviderJson(raw); } catch { return typeof raw === 'string' ? raw.trim() : raw; }
        }],
        maxContentLength: 1024 * 1024, maxBodyLength: 64 * 1024,
        headers: { 'x-api-key': key, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      });
      return response.data;
    } catch (error) {
      const response = axios.isAxiosError(error) ? error.response : undefined;
      const body = response?.data;
      if ([400, 401, 403, 404, 422].includes(response?.status ?? 0)
        && body && typeof body === 'object' && body.status === false
        && !body.payment_id && !body.id && !body.batch_withdrawal_id && !body.batch_id && !body.payout_id
        && (!Array.isArray(body.withdrawals) || body.withdrawals.length === 0)) {
        throw new NowPaymentsRejectedError(response!.status, providerText(body.code, 64), providerText(body.message, 300));
      }
      // Axios errors contain request credentials. Never log/return the original error: keep only safe diagnostics.
      throw Object.assign(new ServiceUnavailableException('NOWPAYMENTS_REQUEST_UNRESOLVED'), { diagnostic:
        `path=${path.split('?')[0]} http=${response?.status ?? 'none'}${axios.isAxiosError(error) && error.code ? ` code=${error.code}` : ''}`
          // The provider's own error text (response body, never the request) carries no credentials.
          + (body && typeof body === 'object' ? ` providerCode=${providerText(body.code, 64) ?? '-'} providerMessage=${JSON.stringify(providerText(body.message, 300) ?? '')}`
            : typeof body === 'string' ? ` providerBody=${JSON.stringify(providerText(body, 300) ?? '')}` : '') });
    }
  }
  merchantCoins() { return this.request('GET', '/merchant/coins'); }
  currencies() { return this.request('GET', '/full-currencies'); }
  /** Minimum NOWPayments accepts for a payment in `currency`, converted into the settlement wallet with fees on us. */
  minimum(currency: string) {
    return this.request('GET', '/min-amount', { currency_from: currency, currency_to: SETTLEMENT_CURRENCY,
      is_fixed_rate: false, is_fee_paid_by_user: false });
  }
  createDeposit(orderId: string, amount: string, currency: string, callback: string) {
    return this.request('POST', '/payment', { order_id: orderId, price_amount: amount,
      // NOWPayments rejects outcome_currency on /payment (400 "outcome_currency is not allowed"); it settles in
      // pay_currency by default, and reconcileDeposit still refuses to credit any other outcome_currency.
      price_currency: currency, pay_currency: currency,
      // Fee paid by user doubles the service fee (1% vs 0.5%) and raises minimums without charging the payer more
      // for same-currency payments, so the merchant settles each deposit net of fees instead.
      ipn_callback_url: callback, is_fee_paid_by_user: false,
      // In sandbox NOWPayments emulates payment processing for this scenario; live never sends a test case.
      ...(this.mode() === 'sandbox' ? { case: this.sandboxCase() } : {}) });
  }
  mode() { return nowPaymentsMode(key => this.config.get<string>(key)); }
  private sandboxCase(): string {
    const value = this.config.get<string>('NOWPAYMENTS_SANDBOX_CASE') || 'success';
    if (!['success', 'common', 'partially_paid', 'failed'].includes(value)) {
      throw new ServiceUnavailableException('INVALID_NOWPAYMENTS_SANDBOX_CASE');
    }
    return value;
  }
  deposit(id: string) { return this.request('GET', `/payment/${encodeURIComponent(id)}`); }
  /** Resolves when NOWPayments accepts the address (200 "OK"); an invalid address is a 400 NowPaymentsRejectedError. */
  async validateAddress(currency: string, address: string) {
    const result = await this.request('POST', '/payout/validate-address', { currency, address }, undefined, true);
    if (result !== 'OK' && !(result && typeof result === 'object' && result.status !== false)) {
      throw new ServiceUnavailableException('NOWPAYMENTS_REQUEST_UNRESOLVED');
    }
    return result;
  }
  payoutFee(currency: string, amount: string) { return this.request('GET', '/payout/fee', { currency, amount }); }
  balances() { return this.request('GET', '/balance'); }
  async authenticate(): Promise<string> {
    // Only the separately deployed worker receives these credentials.
    if (this.config.get('PAYMENTS_WORKER') !== 'true') throw new Error('PAYOUT_WORKER_REQUIRED');
    const email = this.config.get<string>('NOWPAYMENTS_PAYOUT_EMAIL');
    const password = this.config.get<string>('NOWPAYMENTS_PAYOUT_PASSWORD');
    if (!email || !password) throw new Error('PAYOUT_AUTH_NOT_CONFIGURED');
    const result = await this.request('POST', '/auth', { email, password });
    if (!result?.token) throw new Error('PAYOUT_AUTH_FAILED');
    return result.token;
  }
  createPayout(id: string, currency: string, address: string, amount: string, callback: string, token: string) {
    return this.request('POST', '/payout', { ipn_callback_url: callback, withdrawals: [{
      address, currency, amount, unique_external_id: id,
    }] }, token);
  }
  verifyPayout(batchId: string, code: string, token: string) {
    return this.request('POST', `/payout/${encodeURIComponent(batchId)}/verify`, { verification_code: code }, token);
  }
  payout(id: string, token: string) { return this.request('GET', `/payout/${encodeURIComponent(id)}`, undefined, token); }
  /** One page of this account's payouts (GET /v1/payout), newest first. */
  listPayouts(page: number, limit: number, token: string) {
    return this.request('GET', '/payout', { order_by: 'dateCreated', order: 'desc', limit, page }, token);
  }
}
