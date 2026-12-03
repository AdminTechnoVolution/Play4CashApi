import { BadRequestException, ConflictException, Injectable, NotFoundException, OnModuleInit, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { ClientSession, Connection, Types } from 'mongoose';
import { randomInt, randomUUID } from 'crypto';
import * as bcrypt from 'bcryptjs';
import Decimal from 'decimal.js';
import { LedgerService } from './ledger.service';
import { NowPaymentsClient, NowPaymentsRejectedError } from './nowpayments.client';
import { PaymentsPolicy, WITHDRAWAL_NETWORKS } from './payments-policy.service';
import { fingerprint } from './canonical';
import { positiveMoney, money, providerFee, reviewRequired, depositLimitExceeded } from './money';
import { EmailService } from '../../common/email/email.service';
import { assertFinanceEligibility } from './eligibility';
import { withdrawalAuthorization } from './withdrawal-authorization';

export function idempotencyKey(value?: string): string {
  if (!value || !/^[a-zA-Z0-9_-]{16,100}$/.test(value)) throw new BadRequestException('IDEMPOTENCY_KEY_REQUIRED');
  return value;
}
/** Headroom over NOWPayments' current minimum, so a deposit accepted here is not refused moments later. */
const DEPOSIT_MINIMUM_MARGIN = '1.05';
/** NOWPayments service fee for same-currency payments; the rest of each quoted fee is the network cost. */
export const DEPOSIT_SERVICE_RATE = '0.005';
const median = (values: Decimal[]) => {
  const sorted = [...values].sort((a, b) => a.cmp(b));
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : sorted[middle - 1].plus(sorted[middle]).div(2);
};
/** Deposits the player may cancel: nothing has been paid to the address yet. */
export const CANCELLABLE_DEPOSIT = ['created', 'waiting'];

@Injectable()
export class PaymentsService implements OnModuleInit {
  private readonly minimums = new Map<string, { value: Promise<string>; expiresAt: number }>();
  constructor(@InjectConnection() private readonly db: Connection, private readonly ledger: LedgerService,
    private readonly provider: NowPaymentsClient, private readonly policy: PaymentsPolicy,
    private readonly config: ConfigService, private readonly email: EmailService) {}
  async onModuleInit() {
    const orders = this.db.collection('finance_orders');
    await orders.createIndex({ userId: 1, kind: 1, key: 1 }, { unique: true });
    await orders.createIndex({ providerId: 1, kind: 1 }, { unique: true, partialFilterExpression: { providerId: { $type: 'string' } } });
    await orders.createIndex({ userId: 1, reservedAt: 1 });
    await orders.createIndex({ status: 1, checkedAt: 1 });
    await orders.createIndex({ kind: 1, createdAt: -1 });
    await this.db.collection('finance_ipn').createIndex({ hash: 1 }, { unique: true });
    await this.db.collection('finance_ipn').createIndex({ processed: 1, receivedAt: 1 });
    await this.db.collection('finance_challenges').createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await this.db.collection('finance_eligibility').createIndex({ userId: 1 }, { unique: true });
    await this.db.collection('finance_requests').createIndex({ 'authorization.orderId': 1 }, { unique: true, sparse: true });
  }
  callback(): string {
    const url = this.config.get<string>('NOWPAYMENTS_IPN_URL') ?? '';
    if (!url.startsWith('https://')) throw new BadRequestException('IPN_HTTPS_URL_REQUIRED');
    return url;
  }
  async requestFundReturn(userId: string, rawKey: string, reason: string) {
    // A restricted country must not prevent a user from opening a supervised return case.
    // This does not bypass provider eligibility, authorize a payout or change balances.
    const key = idempotencyKey(rawKey);
    const id = `return:${userId}:${key}`;
    const hash = fingerprint({ reason });
    return this.ledger.transaction(async session => {
      const previous = await this.db.collection('finance_return_requests').findOne({ _id: id as any }, { session });
      if (previous) {
        if (previous.hash !== hash) throw new ConflictException('IDEMPOTENCY_CONFLICT');
        return { id, status: previous.status };
      }
      const user = await this.db.collection('users').findOne({ _id: new Types.ObjectId(userId) }, { session });
      if (!user) throw new BadRequestException('USER_NOT_FOUND');
      await this.db.collection('finance_return_requests').insertOne({ _id: id as any, userId, reason, hash,
        status: 'review', createdAt: new Date() }, { session });
      return { id, status: 'review' };
    });
  }
  async networks() {
    const configured = this.policy.networks();
    const response = await this.provider.merchantCoins();
    const coins: string[] = response.selectedCurrencies ?? response.currencies ?? [];
    if (!Array.isArray(coins) || coins.some(c => typeof c !== 'string')) throw new Error('INVALID_MERCHANT_COINS');
    // /merchant/coins returns uppercase tickers (USDTTRC20); our codes are lowercase.
    const enabled = new Set(coins.map(c => c.toLowerCase()));
    return Object.entries(configured).filter(([, code]) => enabled.has(code)).map(([network, currency]) => ({ network, currency, asset: 'USDT' }));
  }
  /** Networks for the client, with an approximate deposit fee where recent provider quotes exist. */
  async networkOptions() {
    const [rows, fees] = await Promise.all([this.networks(), this.depositFeeEstimates()]);
    // A network whose minimum is momentarily unavailable is still listed; deposit() re-checks it.
    const minimums = await Promise.all(rows.map(row => this.depositMinimum(row.currency).catch(() => null)));
    const deposits = rows.map((row, index) => ({ ...row, depositable: true, withdrawable: WITHDRAWAL_NETWORKS.has(row.network),
      ...(minimums[index] ? { minDeposit: minimums[index] } : {}), ...(fees[row.network] ? { depositFee: fees[row.network] } : {}) }));
    // Payout networks are listed even when players cannot pay with them, flagged as withdrawal-only.
    const configured = this.policy.networks();
    const payoutOnly = [...WITHDRAWAL_NETWORKS]
      .filter(network => configured[network] && !rows.some(row => row.network === network))
      .map(network => ({ network, currency: configured[network], asset: 'USDT', depositable: false, withdrawable: true }));
    return [...deposits, ...payoutOnly];
  }
  /**
   * NOWPayments converts every deposit into the settlement wallet and refuses payments below that conversion's
   * minimum, which moves with network fees. The margin absorbs drift until the worker creates the payment.
   */
  async depositMinimum(currency: string): Promise<string> {
    const cached = this.minimums.get(currency);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const value = this.provider.minimum(currency).then((result: any) =>
      new Decimal(String(result.min_amount)).times(DEPOSIT_MINIMUM_MARGIN).toDecimalPlaces(2, Decimal.ROUND_UP).toFixed(2));
    this.minimums.set(currency, { value, expiresAt: Date.now() + 300_000 });
    value.catch(() => this.minimums.delete(currency));
    return value;
  }
  /**
   * NOWPayments has no fee estimate for incoming payments, but quotes amount_received when each deposit is created.
   * The fixed network part is the median of the latest quotes per network: fee = fixed + amount × rate.
   */
  async depositFeeEstimates(): Promise<Record<string, { fixed: string; rate: string }>> {
    const rows = await this.db.collection('finance_orders').find(
      { kind: 'deposit', expectedCredit: { $exists: true }, createdAt: { $gte: new Date(Date.now() - 30 * 86400000) } },
      { projection: { network: 1, amount: 1, expectedCredit: 1 }, sort: { createdAt: -1 }, limit: 200 }).toArray();
    const samples: Record<string, Decimal[]> = {};
    for (const row of rows) {
      const list = (samples[row.network] ??= []);
      if (list.length >= 10) continue;
      const amount = new Decimal(String(row.amount));
      list.push(Decimal.max(0, amount.minus(String(row.expectedCredit)).minus(amount.times(DEPOSIT_SERVICE_RATE))));
    }
    return Object.fromEntries(Object.entries(samples).map(([network, list]) =>
      [network, { fixed: median(list).toDecimalPlaces(6, Decimal.ROUND_UP).toFixed(6), rate: DEPOSIT_SERVICE_RATE }]));
  }
  /**
   * Currency a payout is sent in. Payouts come from the payout wallet balance, not from what players may pay with,
   * so this does not depend on the merchant's accepted deposit coins.
   */
  withdrawalCurrency(network: string): string {
    const currency = WITHDRAWAL_NETWORKS.has(network) ? this.policy.networks()[network] : undefined;
    if (!currency) throw new BadRequestException('WITHDRAWAL_NETWORK_UNAVAILABLE');
    return currency;
  }
  async currency(network: string): Promise<string> {
    const found = (await this.networks()).find(n => n.network === network);
    if (!found) throw new BadRequestException('USDT_NETWORK_UNAVAILABLE');
    return found.currency;
  }
  private expose(order: any) {
    return { id: String(order._id), kind: order.kind, asset: 'USDT', network: order.network,
      amount: order.amount, credited: order.credited, fee: order.fee, net: order.net, status: order.status,
      address: order.address, payAmount: order.payAmount, expectedCredit: order.expectedCredit, expiresAt: order.expiresAt,
      createdAt: order.createdAt, reviewReason: order.reviewReason,
      ...(order.kind === 'withdrawal' && order.txHash ? { txHash: order.txHash } : {}),
      ...(order.kind === 'deposit' && order.status === 'confirmed' && order.amountRelation < 0 ? { underpaid: true } : {}) };
  }
  async get(userId: string, id: string) {
    const order = await this.db.collection('finance_orders').findOne({ _id: new Types.ObjectId(id), userId });
    if (!order) throw new NotFoundException('PAYMENT_NOT_FOUND');
    return this.expose(order);
  }
  async history(userId: string) {
    return (await this.db.collection('finance_orders').find({ userId }).sort({ createdAt: -1 }).limit(100).toArray()).map(o => this.expose(o));
  }
  private async insertOrder(userId: string, kind: string, key: string, input: any, session?: ClientSession) {
    const hash = fingerprint(input);
    const orders = this.db.collection('finance_orders');
    try {
      const order = { _id: new Types.ObjectId(), userId, kind, key: idempotencyKey(key), hash,
        ...input, status: 'created', createdAt: new Date() };
      await orders.insertOne(order, { session });
      return order as any;
    } catch (err) {
      // Inside a transaction a duplicate aborts it; callers check the key first.
      if ((err as any).code !== 11000 || session) throw err;
      const existing = await orders.findOne({ userId, kind, key });
      if (!existing || existing.hash !== hash) throw new ConflictException('IDEMPOTENCY_CONFLICT');
      return existing;
    }
  }
  async deposit(userId: string, key: string, network: string, rawAmount: string) {
    this.policy.enabled('deposits');
    await this.policy.eligibility(userId);
    const amount = positiveMoney(rawAmount);
    const currency = await this.currency(network);
    if (new Decimal(amount).lt(await this.depositMinimum(currency))) throw new BadRequestException('DEPOSIT_BELOW_MINIMUM');
    const callback = this.callback();
    const input = { amount, network, currency };
    const order = await this.ledger.transaction(async session => {
      const orders = this.db.collection('finance_orders');
      // Writing the user serializes concurrent requests, so two orders cannot both fit under the limit.
      await this.db.collection('users').updateOne({ _id: new Types.ObjectId(userId) },
        { $set: { last_deposit_request_at: new Date() } }, { session });
      const existing = await orders.findOne({ userId, kind: 'deposit', key: idempotencyKey(key) }, { session });
      if (existing) {
        if (existing.hash !== fingerprint(input)) throw new ConflictException('IDEMPOTENCY_CONFLICT');
        return existing;
      }
      // Every live or credited deposit counts: requested amount, or the credited one if the player sent more.
      const since = new Date(Date.now() - 86400000);
      const recent = await orders.find({ userId, kind: 'deposit', status: { $nin: ['expired', 'failed', 'refunded', 'rejected', 'cancelled'] },
        $or: [{ createdAt: { $gte: since } }, { confirmedAt: { $gte: since } }] }, { session }).toArray();
      const total = recent.reduce((sum, o) => sum.plus(Decimal.max(o.amount, o.credited ?? '0')), new Decimal(0));
      if (depositLimitExceeded(amount, total.toFixed(6), this.policy.depositLimit24h())) throw new BadRequestException('DEPOSIT_DAILY_LIMIT');
      return this.insertOrder(userId, 'deposit', key, input, session);
    });
    // The durable worker creates the provider payment under the shared merchant rate limit.
    return this.get(userId, String(order._id));
  }

  /**
   * The player abandons a deposit before any payment is seen. Only `created` (no provider payment yet) and `waiting`
   * (address issued, nothing received) qualify; the conditional update loses any race with the worker or an IPN.
   * Funds that still reach a cancelled address are credited: the worker keeps reconciling cancelled deposits.
   */
  async cancelDeposit(userId: string, id: string) {
    const result = await this.db.collection('finance_orders').findOneAndUpdate(
      { _id: new Types.ObjectId(id), userId, kind: 'deposit', status: { $in: CANCELLABLE_DEPOSIT } },
      { $set: { status: 'cancelled', cancelledAt: new Date() } }, { returnDocument: 'after' });
    if (result) return this.expose(result);
    const current = await this.db.collection('finance_orders').findOne({ _id: new Types.ObjectId(id), userId, kind: 'deposit' });
    if (!current) throw new NotFoundException('PAYMENT_NOT_FOUND');
    if (current.status === 'cancelled') return this.expose(current);
    throw new ConflictException('DEPOSIT_NOT_CANCELLABLE');
  }

  async receiveIpn(body: any, signature?: string) {
    if (!this.provider.verify(body, signature)) throw new UnauthorizedException('INVALID_IPN_SIGNATURE');
    const hash = fingerprint(body);
    await this.db.collection('finance_ipn').updateOne({ hash }, { $setOnInsert: {
      hash, body, receivedAt: new Date(), processed: false,
    } }, { upsert: true });
    return { accepted: true };
  }
  async quote(userId: string, network: string, address: string, rawNet: string) {
    this.policy.enabled('withdrawals');
    await this.policy.eligibility(userId);
    const net = positiveMoney(rawNet);
    const currency = this.withdrawalCurrency(network);
    try {
      await this.provider.validateAddress(currency, address);
    } catch (error) {
      if (error instanceof NowPaymentsRejectedError) {
        // The provider rejects the whole currency (e.g. USDTMATIC on the sandbox) with the same status as a bad
        // address; tell them apart so the player is not told to fix an address that is fine.
        if (/not supported/i.test(error.providerMessage ?? '')) throw new ServiceUnavailableException('PAYOUT_CURRENCY_UNSUPPORTED');
        throw new BadRequestException('INVALID_WITHDRAWAL_ADDRESS');
      }
      throw error;
    }
    const result = await this.provider.payoutFee(currency, net);
    const fee = providerFee(result?.fee);
    const amount = money(new Decimal(net).plus(fee).toFixed(6));
    const quote = { _id: new Types.ObjectId(), userId, network, currency, address, net, fee, amount,
      expiresAt: new Date(Date.now() + 120000), createdAt: new Date() };
    await this.db.collection('finance_quotes').insertOne(quote);
    return { id: String(quote._id), network, address, net, fee, amount, expiresAt: quote.expiresAt };
  }
  /**
   * What a withdrawal costs before an address is given: the provider fee for the requested amount, the total that
   * leaves the balance, and the most the player can receive once the fee is taken. Read-only; it reserves nothing.
   */
  async withdrawalEstimate(userId: string, network: string, rawNet?: string) {
    this.policy.enabled('withdrawals');
    await this.policy.eligibility(userId);
    const currency = this.withdrawalCurrency(network);
    const { available } = await this.ledger.balances(userId);
    const fee = async (amount: string) => providerFee((await this.provider.payoutFee(currency, amount))?.fee);
    let requested: { net: string; fee: string; total: string; enough: boolean } | null = null;
    if (rawNet !== undefined) {
      const net = positiveMoney(rawNet);
      const requestedFee = await fee(net);
      const total = money(new Decimal(net).plus(requestedFee).toFixed(6));
      requested = { net, fee: requestedFee, total, enough: new Decimal(total).lte(available) };
    }
    return { network, asset: 'USDT', available, maxNet: await this.maxWithdrawal(available, fee), requested, quotedAt: new Date() };
  }
  /** Largest amount (2 decimals, rounded down) whose net plus provider fee fits the balance; null if the fee is unknown. */
  private async maxWithdrawal(available: string, fee: (amount: string) => Promise<string>): Promise<string | null> {
    const balance = new Decimal(available);
    if (balance.lte(0)) return money('0');
    const floor = (value: Decimal) => Decimal.max(0, value.toDecimalPlaces(2, Decimal.ROUND_DOWN));
    try {
      // The fee can depend on the amount, so check it again at the candidate and step down if it no longer fits.
      let candidate = floor(balance.minus(await fee(balance.toFixed(6))));
      for (let i = 0; i < 3 && candidate.gt(0); i++) {
        const atCandidate = new Decimal(await fee(candidate.toFixed(6)));
        if (candidate.plus(atCandidate).lte(balance)) break;
        candidate = floor(balance.minus(atCandidate));
      }
      return money(candidate.toFixed(6));
    } catch {
      return null;
    }
  }
  async requestWithdrawal(userId: string, key: string, quoteId: string) {
    this.policy.enabled('withdrawals');
    await this.policy.eligibility(userId);
    const existing = await this.db.collection('finance_orders').findOne({ userId, kind: 'withdrawal', key: idempotencyKey(key) });
    if (existing) {
      if (existing.quoteId !== quoteId) throw new ConflictException('IDEMPOTENCY_CONFLICT');
      return this.expose(existing);
    }
    const quote = await this.db.collection('finance_quotes').findOne({ _id: new Types.ObjectId(quoteId), userId, expiresAt: { $gt: new Date() } });
    if (!quote) throw new BadRequestException('QUOTE_EXPIRED');
    const user = await this.db.collection('users').findOne({ _id: new Types.ObjectId(userId), status: 'active' });
    if (!user?.email) throw new BadRequestException('USER_NOT_ACTIVE');
    const order = await this.insertOrder(userId, 'withdrawal', key, { quoteId, network: quote.network,
      currency: quote.currency, address: quote.address, net: quote.net, fee: quote.fee, amount: quote.amount });
    const code = randomInt(100000, 1000000).toString();
    const hash = await bcrypt.hash(code, 10);
    const installed = await this.ledger.transaction(async session => {
      const claimed = await this.db.collection('finance_orders').updateOne({ _id: order._id, status: 'created' },
        { $set: { status: 'pending_verify', verificationExpiresAt: new Date(Date.now() + 10 * 60000) } }, { session });
      if (!claimed.modifiedCount) return false;
      await this.db.collection('finance_challenges').insertOne({ orderId: String(order._id), userId, hash,
        attempts: 0, expiresAt: new Date(Date.now() + 10 * 60000) }, { session });
      return true;
    });
    if (installed) {
      // Failure is explicit, never roll back an already consumed challenge or financial reservation.
      try { await this.email.sendWithdrawalVerification(user.email, user.username, code, 10, 'es', { network: order.network, address: order.address, amount: order.amount, net: order.net, fee: order.fee }); }
      catch {
        await this.db.collection('finance_orders').updateOne({ _id: order._id, status: 'pending_verify' },
          { $set: { status: 'verification_delivery_failed' } });
      }
    }
    return this.get(userId, String(order._id));
  }
  async verifyWithdrawal(userId: string, id: string, code: string, rawKey: string) {
    const requestId = `withdrawal:verify:${userId}:${idempotencyKey(rawKey)}`;
    // Authentication codes are credentials, not operation content. The immutable withdrawal defines destination and amount.
    const hash = fingerprint({ orderId: id });
    const previous = await this.db.collection('finance_requests').findOne({ _id: requestId as any });
    if (previous) {
      if (previous.hash !== hash) throw new ConflictException('IDEMPOTENCY_CONFLICT');
      return previous.result;
    }
    this.policy.enabled('withdrawals');
    await this.policy.eligibility(userId);
    // Claim an attempt BEFORE expensive verification; concurrent guesses also count.
    const challenge = await this.db.collection('finance_challenges').findOneAndUpdate({
      orderId: id, userId, consumed: { $ne: true }, expiresAt: { $gt: new Date() }, attempts: { $lt: 5 },
    }, { $inc: { attempts: 1 } }, { returnDocument: 'after' });
    if (!challenge || !await bcrypt.compare(code, challenge.hash)) {
      const completed = await this.db.collection('finance_requests').findOne({ _id: requestId as any });
      if (completed?.hash === hash) return completed.result;
      throw new BadRequestException('INVALID_VERIFICATION_CODE');
    }
    return this.ledger.transaction(async session => {
      const completed = await this.db.collection('finance_requests').findOne({ _id: requestId as any }, { session });
      if (completed) {
        if (completed.hash !== hash) throw new ConflictException('IDEMPOTENCY_CONFLICT');
        return completed.result;
      }
      const order = await this.db.collection('finance_orders').findOne({ _id: new Types.ObjectId(id), userId, status: 'pending_verify' }, { session });
      if (!order) throw new ConflictException('WITHDRAWAL_ALREADY_PROCESSED');
      const claimed = await this.db.collection('finance_challenges').updateOne({ _id: challenge._id,
        consumed: { $ne: true }, expiresAt: { $gt: new Date() }, attempts: { $lte: 5 } }, { $set: { consumed: true } }, { session });
      if (!claimed.modifiedCount) throw new ConflictException('VERIFICATION_ALREADY_USED');
      // Shared user account update serializes concurrent reservations across requests/pods.
      await this.ledger.post(`withdrawal:reserve:${id}`, [
        { account: `user:${userId}:available`, amount: new Decimal(order.amount).negated().toFixed(6) },
        { account: `user:${userId}:withdrawals`, amount: order.amount },
      ], session);
      const prior = await this.db.collection('finance_orders').find({ userId, kind: 'withdrawal',
        $or: [
          { status: { $in: ['review', 'reserved', 'submitting', 'processing', 'verification_pending', 'uncertain'] }, reservedAt: { $exists: true } },
          { status: 'confirmed', $or: [{ confirmedAt: { $gte: new Date(Date.now() - 86400000) } },
            { confirmedAt: { $exists: false }, reservedAt: { $gte: new Date(Date.now() - 86400000) } }] },
        ] }, { session }).toArray();
      const total = prior.reduce((sum, o) => sum.plus(o.amount), new Decimal(0));
      const evidence = await assertFinanceEligibility(this.db, userId, session);
      // A credited deposit that broke the 24h deposit limit keeps every withdrawal in review until an admin acknowledges it.
      const aml = !!await this.db.collection('finance_orders').findOne({ userId, kind: 'deposit',
        aml_flag: { $type: 'string' }, aml_acknowledged_at: null }, { session, projection: { _id: 1 } });
      const review = aml || reviewRequired(order.amount, total.toFixed(6), evidence.risk === true);
      const reviewReason = review ? (evidence.risk ? 'risk' : aml ? 'aml' : 'limit') : null;
      await this.db.collection('finance_orders').updateOne({ _id: order._id }, { $set: {
        status: review ? 'review' : 'reserved', reservedAt: new Date(), reviewReason,
      } }, { session });
      const result = JSON.parse(JSON.stringify(this.expose({ ...order, status: review ? 'review' : 'reserved', reviewReason })));
      const authorization = withdrawalAuthorization(order);
      await this.db.collection('finance_requests').insertOne({ _id: requestId as any, hash, result, authorization, authorizationHash: fingerprint(authorization), createdAt: new Date() }, { session });
      return result;
    });
  }
}
