import { Injectable, Logger } from '@nestjs/common';
import { Cron, Interval } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import Decimal from 'decimal.js';
import { NowPaymentsClient, NowPaymentsRejectedError, describeError } from './nowpayments.client';
import { LedgerService } from './ledger.service';
import { PaymentsService } from './payments.service';
import { positiveMoney, providerFee } from './money';
import { refundCancelledParticipant } from './tournament-finance';
import { assertWithdrawalAuthorization, withdrawalAuthorization } from './withdrawal-authorization';
import { fingerprint } from './canonical';
import { settleGameRoom } from './game-finance';
import { totp } from './totp';
import { DEFAULT_USDT_NETWORKS, PaymentsPolicy } from './payments-policy.service';
import { extractTxHash } from './tx-hash';

// NOWPayments settles every payment into the merchant's payout currency (e.g. USDTBSC deposits into USDTMATIC).
// The ledger holds one USDT balance, so any USDT network is an acceptable settlement; nothing else is ever credited.
const USDT_SETTLEMENTS = new Set<string>(Object.values(DEFAULT_USDT_NETWORKS));

/** NOWPayments' quote of what settles after fees. Display-only: the ledger always credits the final outcome_amount. */
function expectedCredit(value: unknown): { expectedCredit?: string } {
  try { return { expectedCredit: positiveMoney(new Decimal(String(value)).toDecimalPlaces(6, Decimal.ROUND_DOWN).toFixed(6)) }; }
  catch { return {}; }
}

/** A finite Decimal, or null for null/undefined/empty/non-numeric input — never throws, so a missing provider field
 *  cannot crash reconciliation with "[DecimalError] Invalid argument: undefined". */
function finiteDecimal(value: unknown): Decimal | null {
  if (value === null || value === undefined || value === '') return null;
  try { const d = new Decimal(String(value)); return d.isFinite() ? d : null; }
  catch { return null; }
}

/** The one withdrawal in a provider payout response that is ours. GET /payout/{id} may return the single payout
 *  object OR a batch wrapper { id: <batchId>, withdrawals: [ ... ] }; identity must come from the matching
 *  withdrawal, never from the batch envelope (whose top-level id/currency/address belong to the batch). Matches by
 *  the payout id we stored, or by our order id echoed back as unique_external_id. Null when none matches. */
function ourPayout(result: any, providerId: string, orderId: string): any | null {
  const list = Array.isArray(result?.withdrawals) && result.withdrawals.length ? result.withdrawals : [result];
  return list.find((w: any) => w && (String(w.id) === String(providerId) || String(w.unique_external_id) === String(orderId))) ?? null;
}

/** An uncertain payout is checked for absence only after the provider has had time to list anything it created. */
const ABSENCE_SETTLE_MS = 15 * 60000;
const ABSENCE_PAGE_SIZE = 100;
const ABSENCE_MAX_PAGES = 50;

/** How long the worker keeps checking a cancelled deposit address for late funds (NOWPayments expires them sooner). */
const CANCELLED_WATCH_MS = 8 * 86400000;

/** NOWPayments may report `finished` before it exposes the on-chain hash; keep looking for it this long afterwards. */
const HASH_BACKFILL_MS = 86400000;

@Injectable()
export class PaymentsWorker {
  private readonly logger = new Logger(PaymentsWorker.name);
  private running = false;
  private draining = false;
  constructor(@InjectConnection() private readonly db: Connection, private readonly config: ConfigService,
    private readonly provider: NowPaymentsClient, private readonly ledger: LedgerService,
    private readonly payments: PaymentsService) {}

  @Interval(500)
  async drain() {
    if (this.draining || this.config.get('PAYMENTS_WORKER') !== 'true') return;
    this.draining = true;
    try {
      const [deposits, withdrawals] = await Promise.all([
        this.config.get('PAYMENTS_DEPOSITS_ENABLED') === 'true' ? this.db.collection('finance_orders').find({ kind: 'deposit', status: 'created' }).sort({ createdAt: 1 }).limit(2).toArray() : [],
        this.config.get('PAYMENTS_WITHDRAWALS_ENABLED') === 'true' ? this.db.collection('finance_orders').find({ kind: 'withdrawal', status: 'reserved', $or: [{ liquidityRetryAt: { $exists: false } }, { liquidityRetryAt: { $lte: new Date() } }] }).sort({ checkedAt: 1, createdAt: 1 }).limit(1).toArray() : [],
      ]);
      const queued = [...deposits, ...withdrawals];
      for (const order of queued) {
        try {
          if (order.kind === 'deposit') await this.submitDeposit(order);
          else await this.submitWithdrawal(order);
        } catch (error) { this.logger.warn(`event=payment_queue_deferred id=${order._id} ${describeError(error)}`); }
      }
    } finally { this.draining = false; }
  }
  async submitDeposit(order: any) {
    if (this.config.get('PAYMENTS_DEPOSITS_ENABLED') !== 'true') return;
    const callback = this.payments.callback();
    if (!await this.provider.claimSubmissionSlot('deposit')) return;
    const claimed = await this.db.collection('finance_orders').findOneAndUpdate({ _id: order._id, status: 'created' },
      { $set: { status: 'submitting', submittedAt: new Date() } }, { returnDocument: 'after' });
    if (!claimed) return;
    try {
      const result = await this.provider.createDeposit(String(order._id), order.amount, order.currency, callback);
      if (!result.payment_id || !result.pay_address || result.pay_currency !== order.currency) throw new Error('INVALID_PROVIDER_PAYMENT');
      await this.db.collection('finance_orders').updateOne({ _id: order._id, status: 'submitting' }, { $set: {
        providerId: String(result.payment_id), address: result.pay_address,
        payAmount: positiveMoney(String(result.pay_amount)), status: 'waiting', ...expectedCredit(result.amount_received),
      } });
    } catch (error) {
      const rejected = error instanceof NowPaymentsRejectedError ? error : null;
      await this.db.collection('finance_orders').updateOne({ _id: order._id, status: 'submitting' },
        { $set: { status: rejected ? 'rejected' : 'uncertain', reviewReason: rejected ? 'provider_rejected' : 'provider_result_unknown',
          ...(rejected ? { providerError: rejected.reason } : {}) } });
      this.logger.error(rejected ? `event=deposit_provider_rejected id=${order._id} ${rejected.describe()}`
        : `event=deposit_creation_uncertain id=${order._id}`);
    }
  }

  @Cron('0 * * * * *')
  async tick() {
    if (this.running || this.config.get('PAYMENTS_WORKER') !== 'true') return;
    this.running = true;
    try {
      await this.db.collection('finance_orders').updateMany({ status: 'pending_verify', verificationExpiresAt: { $lte: new Date() } }, { $set: { status: 'expired' } });
      const stalled = await this.db.collection('finance_orders').countDocuments({ reservedAt: { $lte: new Date(Date.now() - 900000) },
        status: { $in: ['reserved', 'review', 'submitting', 'processing', 'verification_pending', 'uncertain'] } });
      if (stalled) this.logger.error(`event=withdrawal_reservations_stalled count=${stalled}`);
      if (process.env.FINANCE_V2_ENABLED === 'true') {
        const cancelled = await this.db.collection('tournaments').find({ status: 'cancelled' }).limit(30).toArray();
        for (const tournament of cancelled) {
          const participants = await this.db.collection('tournamentparticipants').find({ tournament_id: tournament._id, status: { $ne: 'refunded' } }).limit(100).toArray();
          for (const participant of participants) {
            try { await refundCancelledParticipant(this.db, String(tournament._id), String(participant.user_id)); }
            catch { this.logger.error(`event=tournament_refund_pending tournament=${tournament._id}`); }
          }
        }
        const rooms = await this.db.collection('rooms').find({ status: 'finished', source: { $ne: 'tournament' },
          finance_settled: { $ne: true } }).sort({ finished_at: 1 }).limit(30).toArray();
        for (const room of rooms) {
          try { await settleGameRoom(this.db, String(room._id)); }
          catch { this.logger.error(`event=game_settlement_pending room=${room._id}`); }
        }
      }
      const resolutions = await this.db.collection('finance_resolution_requests').find({ status: 'pending' }).sort({ checkedAt: 1, createdAt: 1 }).limit(10).toArray();
      for (const request of resolutions) {
        try { await this.resolveUncertain(request); }
        catch (error) { this.logger.warn(`event=payment_resolution_pending id=${request._id} ${describeError(error)}`); }
        finally { await this.db.collection('finance_resolution_requests').updateOne({ _id: request._id }, { $set: { checkedAt: new Date() } }); }
      }
      const inbox = await this.db.collection('finance_ipn').find({ processed: false }).sort({ receivedAt: 1 }).limit(30).toArray();
      for (const event of inbox) {
        try {
          // Treat IPNs as a wake-up signal; authoritative amounts/status come from the provider API.
          const body = event.body;
          if (body.payment_id) {
            const order = await this.db.collection('finance_orders').findOne({ kind: 'deposit', $or: [
              { providerId: String(body.payment_id) },
              ...(Types.ObjectId.isValid(body.order_id ?? '') ? [{ _id: new Types.ObjectId(body.order_id) }] : []),
            ] });
            if (!order) throw new Error('UNMATCHED_IPN');
            await this.reconcileDeposit(order, String(body.payment_id));
          } else if (body.id) {
            const order = await this.db.collection('finance_orders').findOne({ kind: 'withdrawal', providerId: String(body.id) });
            if (!order) throw new Error('UNMATCHED_PAYOUT_IPN');
            await this.reconcileWithdrawal(order);
          } else throw new Error('UNKNOWN_IPN');
          await this.db.collection('finance_ipn').updateOne({ _id: event._id }, { $set: { processed: true, processedAt: new Date() } });
        } catch { this.logger.warn(`event=payment_ipn_pending id=${event._id}`); }
      }
      const orders = await this.db.collection('finance_orders').find({ $or: [
        { status: { $in: ['reserved', 'submitting', 'uncertain', 'waiting', 'confirming', 'partially_paid', 'verification_pending', 'processing'] } },
        // A cancelled address can still receive funds until the provider expires the payment; keep checking it.
        { kind: 'deposit', status: 'cancelled', providerId: { $exists: true }, cancelledAt: { $gte: new Date(Date.now() - CANCELLED_WATCH_MS) } },
      ] }).sort({ checkedAt: 1, createdAt: 1 }).limit(30).toArray();
      for (const order of orders) {
        try {
          if (order.kind === 'deposit' && order.providerId) await this.reconcileDeposit(order, order.providerId);
          else if (order.kind === 'withdrawal' && order.status === 'reserved') await this.submitWithdrawal(order);
          else if (order.kind === 'withdrawal' && order.providerId) await this.reconcileWithdrawal(order);
          else if (order.submittedAt && Date.now() - order.submittedAt.getTime() > 60000) {
            await this.db.collection('finance_orders').updateOne({ _id: order._id, status: { $in: ['submitting', 'uncertain'] } },
              { $set: { status: 'uncertain', reviewReason: 'provider_result_unknown' } });
            this.logger.error(`event=payment_uncertain id=${order._id}`);
          }
        } catch (error) { this.logger.warn(`event=payment_reconcile_pending id=${order._id} ${describeError(error)}`); }
        finally { await this.db.collection('finance_orders').updateOne({ _id: order._id }, { $set: { checkedAt: new Date() } }); }
      }
      const missingHash = await this.db.collection('finance_orders').find({ kind: 'withdrawal', status: 'confirmed',
        providerId: { $exists: true }, txHash: { $exists: false }, confirmedAt: { $gte: new Date(Date.now() - HASH_BACKFILL_MS) } })
        .sort({ hashCheckedAt: 1, confirmedAt: 1 }).limit(20).toArray();
      for (const order of missingHash) {
        try { await this.refreshWithdrawalHash(order); }
        catch (error) { this.logger.warn(`event=payout_hash_pending id=${order._id} ${describeError(error)}`); }
        finally { await this.db.collection('finance_orders').updateOne({ _id: order._id }, { $set: { hashCheckedAt: new Date() } }); }
      }
    } finally { this.running = false; }
  }

  async reconcileDeposit(order: any, providerId: string) {
    const payment = await this.provider.deposit(providerId);
    if (String(payment.payment_id) !== providerId || payment.order_id !== String(order._id)
      || payment.pay_currency !== order.currency) throw new Error('PROVIDER_DEPOSIT_MISMATCH');
    // A partial payment is credited for what actually settled: exchanges often deduct their withdrawal fee, and the
    // provider has already converted those funds into the merchant balance. Without a settled amount it stays pending.
    const settledPartial = payment.payment_status === 'partially_paid' && new Decimal(String(payment.outcome_amount ?? 0)).gt(0);
    if (payment.payment_status !== 'finished' && !settledPartial) {
      if (!['waiting', 'confirming', 'confirmed', 'sending', 'partially_paid', 'expired', 'failed', 'refunded'].includes(payment.payment_status)) return;
      // A cancelled deposit stays cancelled while nothing arrives; any payment activity revives it.
      if (order.status === 'cancelled' && ['waiting', 'expired', 'failed'].includes(payment.payment_status)) return;
      await this.db.collection('finance_orders').updateOne({ _id: order._id, status: { $nin: ['confirmed', 'review'] } },
        { $set: { providerId, status: payment.payment_status === 'confirmed' ? 'confirming' : payment.payment_status } });
      return;
    }
    if (!USDT_SETTLEMENTS.has(String(payment.outcome_currency).toLowerCase())) throw new Error('SETTLEMENT_CURRENCY_MISMATCH');
    const settled = positiveMoney(String(payment.outcome_amount));
    let limitBreach: string | null = null;
    await this.ledger.transaction(async session => {
      limitBreach = null;
      const current = await this.db.collection('finance_orders').findOne({ _id: order._id }, { session });
      if (!current) throw new Error('ORDER_NOT_FOUND');
      if (current.status === 'review') return;
      const previous = current.status === 'confirmed' ? new Decimal(String(current.credited)) : new Decimal(0);
      const delta = new Decimal(settled).minus(previous);
      // The provider total only grows (a player completing a partial payment); a smaller total needs a human.
      if (delta.isNegative()) throw new Error('SETTLED_AMOUNT_CHANGED');
      if (delta.isZero()) return;
      const amount = delta.toFixed(6);
      // The first credit keeps its historical id; a later completion is a separate, idempotent journal.
      await this.ledger.post(previous.isZero() ? `deposit:${order._id}` : `deposit:${order._id}:settled:${settled}`, [
        { account: 'external:nowpayments', amount: delta.negated().toFixed(6) },
        { account: `user:${order.userId}:available`, amount },
      ], session);
      await this.db.collection('users').updateOne({ _id: new Types.ObjectId(order.userId) }, { $inc: { total_recharged: Types.Decimal128.fromString(amount) } }, { session });
      await this.db.collection('finance_orders').updateOne({ _id: order._id }, { $set: {
        providerId, status: 'confirmed', credited: settled, settledCurrency: String(payment.outcome_currency).toLowerCase(),
        confirmedAt: current.confirmedAt ?? new Date(), providerStatus: payment.payment_status,
        amountRelation: new Decimal(payment.actually_paid).cmp(payment.pay_amount),
      } }, { session });
      if (current.aml_flag) return;
      // The limit is checked on the requested amount, but the ledger credits what actually settled: a player can request
      // 10 and send far more. Arrived funds are still credited; the order is flagged for AML review instead.
      const since = new Date(Date.now() - 86400000);
      const others = await this.db.collection('finance_orders').find({ userId: order.userId, kind: 'deposit', status: 'confirmed',
        confirmedAt: { $gte: since }, _id: { $ne: order._id } }, { session, projection: { credited: 1 } }).toArray();
      const total = others.reduce((sum, o) => sum.plus(String(o.credited ?? '0')), new Decimal(settled));
      let limit: string | null = null;
      try { limit = new PaymentsPolicy(this.config, this.db).depositLimit24h(); } catch { limit = null; }
      // A malformed limit cannot prove the credit is within bounds, so it is flagged too (fail closed).
      if (limit !== null && !total.gt(limit)) return;
      await this.db.collection('finance_orders').updateOne({ _id: order._id }, { $set: {
        aml_flag: 'deposit_limit_exceeded', aml_flagged_at: new Date(), aml_credited_24h: total.toFixed(6), aml_limit_24h: limit,
      } }, { session });
      limitBreach = `total=${total.toFixed(6)} limit=${limit ?? 'misconfigured'}`;
    });
    if (limitBreach) this.logger.warn(`event=deposit_limit_exceeded_on_credit id=${order._id} user=${order.userId} ${limitBreach}`);
  }

  async resolveUncertain(request: any) {
    const order = await this.db.collection('finance_orders').findOne({ _id: new Types.ObjectId(request.orderId), status: 'uncertain' });
    if (!order || order.providerId) {
      await this.db.collection('finance_resolution_requests').updateOne({ _id: request._id, status: 'pending' }, { $set: { status: 'obsolete', completedAt: new Date() } });
      return;
    }
    if (request.type === 'absence') return this.proveWithdrawalAbsence(request, order);
    let result: any;
    try {
      result = order.kind === 'deposit' ? await this.provider.deposit(request.providerId)
        : await this.provider.payout(request.providerId, await this.provider.authenticate());
    } catch (error) {
      // An explicit 404 means the typed identifier is not one of this account's operations: close the request
      // instead of retrying it forever. The order itself is untouched.
      if (!(error instanceof NowPaymentsRejectedError) || error.providerStatus !== 404) throw error;
      await this.db.collection('finance_resolution_requests').updateOne({ _id: request._id, status: 'pending' },
        { $set: { status: 'rejected', reasonCode: 'PROVIDER_ID_NOT_FOUND', completedAt: new Date() } });
      return;
    }
    // Address and amount alone are insufficient: a different payout could have the same values. For a withdrawal,
    // take the matching withdrawal out of a possible batch wrapper (see ourPayout) before proving identity.
    const payout = order.kind === 'withdrawal' ? ourPayout(result, request.providerId, String(order._id)) : null;
    const identityMatches = order.kind === 'deposit'
      ? String(result.payment_id) === request.providerId && result.order_id === String(order._id) && result.pay_currency === order.currency
      : !!payout && String(payout.unique_external_id ?? '') === String(order._id)
        && String(payout.currency ?? '').toLowerCase() === String(order.currency ?? '').toLowerCase()
        && String(payout.address ?? '').toLowerCase() === String(order.address ?? '').toLowerCase()
        // unique_external_id (our order id, embedded at payout creation) is what proves identity here; the amount is a
        // redundant guard and is only enforced when both sides parse to a finite number, so a missing provider amount
        // cannot crash resolution.
        && (() => { const a = finiteDecimal(payout.amount); const n = finiteDecimal(order.net); return a === null || n === null ? true : a.eq(n); })();
    if (!identityMatches) {
      await this.db.collection('finance_resolution_requests').updateOne({ _id: request._id, status: 'pending' },
        { $set: { status: 'rejected', reasonCode: 'PROVIDER_IDENTITY_NOT_PROVEN', completedAt: new Date() } });
      return;
    }
    await this.ledger.transaction(async session => {
      const bound = await this.db.collection('finance_orders').updateOne({ _id: order._id, status: 'uncertain', providerId: { $exists: false } },
        { $set: { providerId: request.providerId, ...((payout?.batch_withdrawal_id ?? result.batch_withdrawal_id) ? { batchId: String(payout?.batch_withdrawal_id ?? result.batch_withdrawal_id) } : {}), resolutionRequestId: request._id } }, { session });
      if (!bound.modifiedCount) return;
      await this.db.collection('finance_resolution_requests').updateOne({ _id: request._id, status: 'pending' },
        { $set: { status: 'verified', completedAt: new Date() } }, { session });
      await this.db.collection('finance_admin_audit').insertOne({ orderId: request.orderId, adminId: request.adminId,
        decision: 'bind_verified_provider_id', providerId: request.providerId, reason: request.reason, createdAt: new Date() }, { session });
    });
    // Normal reconciliation applies confirmed provider results; binding alone never moves money.
  }

  /**
   * Moves an uncertain withdrawal to review only after the provider's own payout list shows nothing that could be it.
   * Any payout with this order's external id, or to the same address and currency, blocks the release: the admin
   * must then bind it instead. An incomplete or unrecognized listing throws and the request stays pending.
   */
  async proveWithdrawalAbsence(request: any, order: any) {
    const reject = (reasonCode: string, extra: Record<string, unknown> = {}) => this.db.collection('finance_resolution_requests')
      .updateOne({ _id: request._id, status: 'pending' }, { $set: { status: 'rejected', reasonCode, completedAt: new Date(), ...extra } });
    if (order.kind !== 'withdrawal' || order.batchId) return reject('ORDER_NOT_UNBOUND_UNCERTAIN_WITHDRAWAL');
    const sentAt = order.submittedAt ?? order.reservedAt ?? order.createdAt;
    if (!sentAt || Date.now() - new Date(sentAt).getTime() < ABSENCE_SETTLE_MS) return;
    const token = await this.provider.authenticate();
    const seen = new Map<string, any>();
    let complete = false;
    // Page numbering (0- or 1-based) and the page-size cap are not documented: read until a page comes back empty.
    for (let page = 0; page < ABSENCE_MAX_PAGES; page++) {
      const result = await this.provider.listPayouts(page, ABSENCE_PAGE_SIZE, token);
      if (!result || !Array.isArray(result.payouts)) throw new Error('PAYOUT_LIST_UNRECOGNIZED');
      if (result.payouts.length === 0) { complete = true; break; }
      for (const payout of result.payouts) {
        if (!payout || payout.id === undefined || payout.id === null) throw new Error('PAYOUT_LIST_UNRECOGNIZED');
        seen.set(String(payout.id), payout);
      }
    }
    if (!complete) throw new Error('PAYOUT_LIST_INCOMPLETE');
    const orderId = String(order._id);
    const address = String(order.address).toLowerCase();
    const sameDestination = [...seen.values()].filter(payout => String(payout.unique_external_id ?? '') !== orderId
      && String(payout.address ?? '').toLowerCase() === address && String(payout.currency ?? '').toLowerCase() === order.currency);
    // A payout to the same wallet already bound to another order is that order's, not this one's.
    const bound = new Set((await this.db.collection('finance_orders').find({ _id: { $ne: order._id },
      providerId: { $in: sameDestination.map(p => String(p.id)) } }, { projection: { providerId: 1 } }).toArray()).map(o => String(o.providerId)));
    const matches = [...seen.values()].filter(payout => String(payout.unique_external_id ?? '') === orderId)
      .concat(sameDestination.filter(payout => !bound.has(String(payout.id))));
    if (matches.length) {
      this.logger.warn(`event=payout_absence_disproved id=${orderId} candidates=${matches.map(m => m.id).join(',')}`);
      return reject('PROVIDER_PAYOUT_FOUND', { candidates: matches.slice(0, 20).map(m => String(m.id)) });
    }
    await this.ledger.transaction(async session => {
      const moved = await this.db.collection('finance_orders').updateOne(
        { _id: order._id, status: 'uncertain', providerId: { $exists: false }, batchId: { $exists: false } },
        { $set: { status: 'review', reviewReason: 'provider_absence_verified', absenceVerifiedAt: new Date(), resolutionRequestId: request._id } }, { session });
      if (!moved.modifiedCount) return;
      await this.db.collection('finance_resolution_requests').updateOne({ _id: request._id, status: 'pending' },
        { $set: { status: 'verified', completedAt: new Date(), payoutsChecked: seen.size } }, { session });
      await this.db.collection('finance_admin_audit').insertOne({ orderId, adminId: request.adminId, decision: 'verify_provider_absence',
        payoutsChecked: seen.size, reason: request.reason, createdAt: new Date() }, { session });
    });
    // Moving to review never moves money: the admin still decides, and rejection releases the reserve through the ledger.
  }

  async submitWithdrawal(order: any) {
    if (this.config.get('PAYMENTS_WITHDRAWALS_ENABLED') !== 'true') return;
    const current = await this.db.collection('finance_orders').findOne({ _id: order._id, status: 'reserved' });
    if (!current || (current.liquidityRetryAt && current.liquidityRetryAt > new Date())) return;
    try { await assertWithdrawalAuthorization(this.db, current, undefined, true); }
    catch {
      await this.db.collection('finance_orders').updateOne({ _id: current._id, status: 'reserved' },
        { $set: { status: 'review', reviewReason: 'authorization_not_proven' } });
      this.logger.error(`event=payout_authorization_not_proven id=${current._id}`);
      return;
    }
    const seed = this.config.get<string>('NOWPAYMENTS_PAYOUT_TOTP_SECRET');
    if (!seed) throw new Error('WORKER_TOTP_REQUIRED');
    // Check before claiming so local configuration/auth failures cannot mark an unsent payment uncertain.
    if (!await this.provider.claimSubmissionSlot('payout')) return;
    const token = await this.provider.authenticate();
    const callback = this.payments.callback();
    const fee = await this.provider.payoutFee(order.currency, order.net);
    if (!new Decimal(providerFee(fee?.fee)).eq(order.fee)) {
      await this.db.collection('finance_orders').updateOne({ _id: order._id, status: 'reserved' },
        { $set: { status: 'review', reviewReason: 'fee_changed' } });
      return;
    }
    const balances = await this.provider.balances();
    const balance = balances?.[order.currency]?.amount;
    if (balance === undefined || !new Decimal(String(balance)).isFinite() || new Decimal(String(balance)).isNegative()) {
      throw new Error('PROVIDER_LIQUIDITY_UNVERIFIED');
    }
    if (new Decimal(String(balance)).lt(order.amount)) {
      await this.db.collection('finance_orders').updateOne({ _id: order._id, status: 'reserved' },
        { $set: { liquidityRetryAt: new Date(Date.now() + 60000), liquidityBlockedAt: new Date() } });
      this.logger.error(`event=payout_low_liquidity currency=${order.currency}`);
      return;
    }
    const claimed = await this.ledger.transaction(async session => {
      const latest = await this.db.collection('finance_orders').findOne({ _id: order._id, status: 'reserved' }, { session });
      if (!latest) return null;
      await assertWithdrawalAuthorization(this.db, latest, session, true);
      if (fingerprint(withdrawalAuthorization(latest)) !== fingerprint(withdrawalAuthorization(order))) throw new Error('WITHDRAWAL_CHANGED_BEFORE_SUBMISSION');
      return this.db.collection('finance_orders').findOneAndUpdate({ _id: order._id, status: 'reserved' },
        { $set: { status: 'submitting', submittedAt: new Date() } }, { session, returnDocument: 'after' });
    });
    if (!claimed) return;
    try {
      const batch = await this.provider.createPayout(String(order._id), order.currency, order.address, order.net, callback, token);
      const payout = batch.withdrawals?.[0];
      if (!batch.id || !payout?.id) throw new Error('INVALID_PAYOUT_RESPONSE');
      // Persist IDs BEFORE verification; retry verification, never creation.
      await this.db.collection('finance_orders').updateOne({ _id: order._id, status: 'submitting' },
        { $set: { providerId: String(payout.id), batchId: String(batch.id), status: 'verification_pending' } });
      await this.provider.verifyPayout(String(batch.id), totp(seed), token);
      await this.db.collection('finance_orders').updateOne({ _id: order._id, status: 'verification_pending' }, { $set: { status: 'processing' } });
    } catch (error) {
      if (error instanceof NowPaymentsRejectedError) {
        const rejected = await this.ledger.transaction(async session => {
          const current = await this.db.collection('finance_orders').findOne({ _id: order._id, status: 'submitting' }, { session });
          // A batch ID already persisted means verification failed: reconcile that batch, never refund here.
          if (!current || current.providerId || current.batchId) return false;
          await assertWithdrawalAuthorization(this.db, current, session);
          await this.ledger.post(`withdrawal:provider-reject:${order._id}`, [
            { account: `user:${current.userId}:withdrawals`, amount: new Decimal(current.amount).negated().toFixed(6) },
            { account: `user:${current.userId}:available`, amount: current.amount },
          ], session);
          await this.db.collection('finance_orders').updateOne({ _id: order._id, status: 'submitting' },
            { $set: { status: 'rejected', reviewReason: 'provider_rejected', rejectedAt: new Date(), providerError: error.reason } }, { session });
          return true;
        });
        if (rejected) { this.logger.warn(`event=payout_provider_rejected id=${order._id} ${error.describe()}`); return; }
      }
      await this.db.collection('finance_orders').updateOne({ _id: order._id, status: 'submitting' }, { $set: { status: 'uncertain' } });
      this.logger.error(`event=payout_requires_reconciliation id=${order._id} ${describeError(error)}`);
    }
  }

  async reconcileWithdrawal(order: any) {
    await assertWithdrawalAuthorization(this.db, order);
    const token = await this.provider.authenticate();
    const result = await this.provider.payout(order.providerId, token);
    // GET /payout/{id} may answer with the single payout object OR a batch wrapper { id, withdrawals: [...] }. Take
    // the withdrawal that is ours (matched by the payout id we stored / our order id), never the batch envelope —
    // reading identity from the envelope is what produced "id=false currency=false address=false" on a valid payout.
    const payout = ourPayout(result, order.providerId, String(order._id));
    if (!payout) {
      throw new Error(`PAYOUT_NOT_FOUND providerId=${order.providerId} topKeys=${Object.keys(result ?? {}).join(',')} withdrawalIds=${(Array.isArray(result?.withdrawals) ? result.withdrawals : []).map((w: any) => w?.id).join(',')}`);
    }
    // Currency and on-chain address are case-insensitive identifiers: an EVM address differs only by its EIP-55
    // checksum case, and NOWPayments echoes both back in a different case than we submitted. Comparing them exactly
    // would make a correctly-sent, already-finished payout fail reconciliation forever (status stuck, ledger never
    // settled). Identity is already pinned by the matched payout id above; the amount is a redundant cross-check, and
    // the provider does not always echo an `amount`, so parsing an absent value with Decimal() must not crash and
    // stall the order. Compare the amount only when BOTH sides parse to a finite number; otherwise skip that one
    // guard (logging the shape). The ledger settlement always uses our stored order amounts, never the provider's.
    const sameCurrency = String(payout.currency ?? '').toLowerCase() === String(order.currency ?? '').toLowerCase();
    const sameAddress = String(payout.address ?? '').toLowerCase() === String(order.address ?? '').toLowerCase();
    const providerAmount = finiteDecimal(payout.amount ?? payout.net_amount);
    const orderNet = finiteDecimal(order.net);
    const sameAmount = providerAmount !== null && orderNet !== null ? providerAmount.eq(orderNet) : true;
    if (providerAmount === null || orderNet === null) {
      this.logger.warn(`event=payout_amount_uncheckable id=${order._id} providerAmount=${JSON.stringify(payout.amount)} net=${JSON.stringify(order.net)} keys=${Object.keys(payout).join(',')}`);
    }
    if (!sameCurrency || !sameAddress || !sameAmount) {
      throw new Error(`PAYOUT_MISMATCH currency=${sameCurrency} address=${sameAddress} amount=${sameAmount}`);
    }
    const txHash = await this.storeTxHash(order, payout);
    const status = String(payout.status ?? payout.payout_status ?? result.status ?? result.payout_status).toLowerCase();
    if (order.status === 'verification_pending' && ['new', 'creating', 'waiting'].includes(status)) {
      const seed = this.config.get<string>('NOWPAYMENTS_PAYOUT_TOTP_SECRET');
      if (!seed || this.config.get('PAYMENTS_WITHDRAWALS_ENABLED') !== 'true') return;
      await this.provider.verifyPayout(order.batchId, totp(seed), token);
    }
    if (!['finished', 'rejected', 'cancelled'].includes(status)) return;
    await this.ledger.transaction(async session => {
      const claimed = await this.db.collection('finance_orders').findOneAndUpdate({ _id: order._id,
        status: { $in: ['verification_pending', 'processing', 'uncertain'] } },
        { $set: { status: status === 'finished' ? 'confirmed' : 'rejected', confirmedAt: new Date(), ...(txHash ? { txHash } : {}) } }, { session, returnDocument: 'after' });
      if (!claimed) return;
      if (status === 'finished') await this.db.collection('users').updateOne({ _id: new Types.ObjectId(order.userId) }, { $inc: { total_witdrawal: Types.Decimal128.fromString(order.amount) } }, { session });
      await this.ledger.post(`withdrawal:settle:${order._id}`, [
        { account: `user:${order.userId}:withdrawals`, amount: new Decimal(order.amount).negated().toFixed(6) },
        { account: status === 'finished' ? 'external:nowpayments' : `user:${order.userId}:available`, amount: order.amount },
      ], session);
    });
  }

  /** Persists the payout's on-chain hash once the provider exposes it, so the user can verify delivery on-chain. */
  private async storeTxHash(order: any, payout: any): Promise<string | null> {
    const txHash = extractTxHash(payout);
    if (!txHash || txHash === order.txHash) return txHash;
    await this.db.collection('finance_orders').updateOne({ _id: order._id, kind: 'withdrawal' }, { $set: { txHash, txHashAt: new Date() } });
    this.logger.log(`event=payout_hash id=${order._id} hash=${txHash}`);
    return txHash;
  }

  /** Looks up the hash of an already-settled payout. Read-only towards status and ledger. */
  async refreshWithdrawalHash(order: any) {
    const token = await this.provider.authenticate();
    const result = await this.provider.payout(order.providerId, token);
    const payout = ourPayout(result, order.providerId, String(order._id));
    if (!payout) throw new Error(`PAYOUT_NOT_FOUND providerId=${order.providerId}`);
    if (String(payout.address ?? '').toLowerCase() !== String(order.address ?? '').toLowerCase()) throw new Error('PAYOUT_MISMATCH address=false');
    await this.storeTxHash(order, payout);
  }

  @Cron('0 0 3 * * *', { timeZone: 'UTC' })
  async audit() {
    if (this.config.get('PAYMENTS_WORKER') !== 'true') return;
    const expected = new Map<string, Decimal>();
    for await (const journal of this.db.collection('finance_journals').find({})) {
      let total = new Decimal(0);
      for (const posting of journal.postings) {
        const amount = new Decimal(posting.amount.toString());
        total = total.plus(amount);
        expected.set(posting.account, (expected.get(posting.account) ?? new Decimal(0)).plus(amount));
      }
      if (!total.isZero()) this.logger.error(`event=journal_imbalance id=${journal._id}`);
    }
    const mismatches: Array<{ account: string; difference: string }> = [];
    let difference = new Decimal(0);
    for await (const account of this.db.collection('finance_accounts').find({})) {
      const actual = new Decimal(account.balance.toString());
      const delta = actual.minus(expected.get(account.account) ?? 0);
      difference = difference.plus(actual);
      if (!delta.isZero()) mismatches.push({ account: account.account, difference: delta.toFixed(6) });
      expected.delete(account.account);
    }
    for (const [account, amount] of expected) if (!amount.isZero()) mismatches.push({ account, difference: amount.negated().toFixed(6) });
    let providerBalances: unknown;
    try { providerBalances = await this.provider.balances(); }
    catch { providerBalances = { unavailable: true }; }
    const providerAccount = await this.db.collection('finance_accounts').findOne({ account: 'external:nowpayments' });
    const expectedProvider = new Decimal(providerAccount?.balance?.toString() ?? '0').negated();
    // The ledger holds one USDT balance; the provider may hold it on any USDT network.
    const currencies = Object.values(DEFAULT_USDT_NETWORKS);
    let providerAmount = new Decimal(0);
    let providerUsable = false;
    if (providerBalances && typeof providerBalances === 'object' && !Array.isArray(providerBalances) && !(providerBalances as any).unavailable) {
      // A currency NOWPayments does not list holds nothing, so a valid reply without USDT is a zero balance.
      providerUsable = true;
      for (const currency of currencies) {
        const balance = (providerBalances as any)[currency];
        if (balance?.amount !== undefined) { providerAmount = providerAmount.plus(String(balance.amount)); providerUsable = true; }
      }
    }
    const providerDifference = providerUsable ? providerAmount.minus(expectedProvider).toFixed(6) : null;
    const unresolved = await this.db.collection('finance_orders').countDocuments({ status: { $in: ['submitting', 'uncertain', 'verification_pending', 'processing'] } });
    await this.db.collection('finance_reconciliations').insertOne({ createdAt: new Date(),
      balanced: difference.isZero() && mismatches.length === 0, difference: difference.toFixed(6),
      accountMismatches: mismatches, providerBalances, providerDifference, unresolved });
    if (!difference.isZero() || mismatches.length) this.logger.error('event=ledger_imbalance');
    if (providerDifference !== null && !new Decimal(providerDifference).isZero() && unresolved === 0) this.logger.error('event=provider_balance_difference');

  }
}
