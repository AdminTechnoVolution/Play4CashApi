import { Body, Controller, Get, Headers, Param, Post, UseGuards, ConflictException, ForbiddenException, Optional } from '@nestjs/common';
import { IsIn, IsMongoId, IsString, Length, Matches } from 'class-validator';
import { InjectConnection } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { Connection, Types } from 'mongoose';
import Decimal from 'decimal.js';
import { AdminRoute } from '../../common/decorators/admin-route.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { JwtPayload } from '../../common/decorators/current-user.decorator';
import { AdminAuthGuard } from '../admin-auth/admin-auth.guard';
import { RateLimit } from '../../common/rate-limit/rate-limit.decorator';
import { LedgerService } from './ledger.service';
import { money, positiveMoney } from './money';
import { fingerprint } from './canonical';
import type { ClientSession } from 'mongoose';
import { consumeFinancialMfa } from './financial-mfa';
import { commandMetrics } from '../../common/reliable-commands/metrics';
import { commandQueueDepth } from '../../common/reliable-commands/reliable-commands';
import { idempotencyKey, PaymentsService } from './payments.service';
import { assertWithdrawalAuthorization } from './withdrawal-authorization';
import { nowPaymentsMode } from './nowpayments-mode';
import { NowPaymentsClient } from './nowpayments.client';
import { PaymentsPolicy, SETTLEMENT_CURRENCY, WITHDRAWAL_NETWORKS } from './payments-policy.service';
class Params { @IsMongoId() id: string; }
class Decision {
  @IsIn(['approve', 'reject']) decision: 'approve' | 'reject';
  @IsString() @Length(10, 500) reason: string;
  @IsString() @Matches(/^\d{6}$/) code: string;
}
class Adjustment {
  @IsMongoId() userId: string;
  @IsIn(['credit', 'debit']) direction: 'credit' | 'debit';
  @IsString() @Matches(/^\d{1,18}(\.\d{1,6})?$/) amount: string;
  @IsString() @Length(10, 500) reason: string;
  @IsString() @Matches(/^\d{6}$/) code: string;
}
class ReconciliationRequest {
  @IsString() @Matches(/^[a-zA-Z0-9_-]{1,100}$/) providerId: string;
  @IsString() @Length(10, 500) reason: string;
  @IsString() @Matches(/^\d{6}$/) code: string;
}
class AmlAcknowledgement {
  @IsString() @Length(10, 500) reason: string;
  @IsString() @Matches(/^\d{6}$/) code: string;
}
class AbsenceRequest {
  @IsString() @Length(10, 500) reason: string;
  @IsString() @Matches(/^\d{6}$/) code: string;
}
@AdminRoute()
@UseGuards(AdminAuthGuard)
@Controller('admin/payments')
export class PaymentsAdminController {
  constructor(@InjectConnection() private readonly db: Connection, private readonly config: ConfigService, private readonly ledger: LedgerService,
    @Optional() private readonly payments?: PaymentsService, @Optional() private readonly policy?: PaymentsPolicy,
    @Optional() private readonly provider?: NowPaymentsClient) {}
  /**
   * NOWPayments set-up as the API sees it. Secrets are reported only as present or missing. Payout credentials
   * live on the payments worker, so they are not visible here.
   */
  @Get('gateway') async gateway() {
    const policy = this.policy!;
    const [networks, lastAudit, payoutSupported] = await Promise.all([
      this.payments!.networkOptions().then(rows => ({ rows, error: null as string | null }))
        .catch(() => ({ rows: [], error: 'NOWPAYMENTS_UNAVAILABLE' })),
      this.db.collection('finance_reconciliations').find({}).sort({ createdAt: -1 }).limit(1).next(),
      // Whether the provider account can pay out in the payout wallet currency at all; null when it cannot be read.
      this.provider!.currencies().then((result: any) => {
        const codes = (Array.isArray(result?.currencies) ? result.currencies : []).map((c: any) => String(c?.code ?? c).toLowerCase());
        return codes.length ? codes.includes(SETTLEMENT_CURRENCY) : null;
      }).catch(() => null),
    ]);
    let depositLimit24h: string | null = null;
    try { depositLimit24h = policy.depositLimit24h(); } catch { depositLimit24h = null; }
    return {
      provider: 'NOWPayments',
      mode: policy.mode(),
      base_url: this.config.get<string>('NOWPAYMENTS_BASE_URL') ?? null,
      finance_v2: this.config.get('FINANCE_V2_ENABLED') === 'true',
      deposits_enabled: this.config.get('PAYMENTS_DEPOSITS_ENABLED') === 'true',
      withdrawals_enabled: this.config.get('PAYMENTS_WITHDRAWALS_ENABLED') === 'true',
      deposit_limit_24h: depositLimit24h,
      settlement_currency: SETTLEMENT_CURRENCY,
      withdrawal_networks: [...WITHDRAWAL_NETWORKS],
      payout_currency_supported: payoutSupported,
      networks: networks.rows,
      networks_error: networks.error,
      credentials: {
        api_key: !!this.config.get('NOWPAYMENTS_API_KEY'),
        ipn_secret: !!this.config.get('NOWPAYMENTS_IPN_SECRET'),
      },
      last_audit: lastAudit ? { created_at: lastAudit.createdAt, balanced: lastAudit.balanced,
        provider_difference: lastAudit.providerDifference ?? null, unresolved: lastAudit.unresolved ?? 0 } : null,
    };
  }
  @Get('review') async list() {
    // Withdrawals normally pass through submitting/verification_pending/processing in seconds. When one stays there
    // (e.g. a verify that never confirmed, or a reconciliation that keeps failing) nothing else surfaces it: it is
    // not in the manual-action statuses, so it is invisible to admins while the reserve stays held. Flag such a
    // withdrawal once it is older than the threshold, so genuinely stuck payouts become visible without drowning the
    // panel in normal in-flight ones.
    const minutes = Number(this.config.get('PAYMENTS_STUCK_WITHDRAWAL_MINUTES'));
    const stuckBefore = new Date(Date.now() - (Number.isFinite(minutes) && minutes > 0 ? minutes : 15) * 60000);
    return this.db.collection('finance_orders').find({
      $or: [
        { status: { $in: ['review', 'uncertain', 'verification_delivery_failed'] } },
        { kind: 'withdrawal', status: { $in: ['submitting', 'verification_pending', 'processing'] }, submittedAt: { $lt: stuckBefore } },
      ],
    }).sort({ createdAt: 1 }).limit(100).toArray();
  }
  /**
   * Credited deposits that took the player over the rolling 24h deposit limit (the player paid more than requested).
   * The funds were credited; while a flag is unacknowledged the player's withdrawals go to manual review.
   */
  @Get('aml-flags') amlFlags() {
    return this.db.collection('finance_orders').find({ kind: 'deposit', aml_flag: { $type: 'string' }, aml_acknowledged_at: null })
      .sort({ aml_flagged_at: 1 }).limit(100).toArray();
  }
  @Post('aml-flags/:id/acknowledge') @RateLimit({ limit: 10, ttlMs: 60000 })
  async acknowledgeAmlFlag(@CurrentUser() admin: JwtPayload, @Param() params: Params, @Body() body: AmlAcknowledgement, @Headers('idempotency-key') rawKey: string) {
    const requestId = `admin:aml:${admin.id}:${idempotencyKey(rawKey)}`;
    const hash = fingerprint({ orderId: params.id, reason: body.reason });
    return this.ledger.transaction(async session => {
      const previous = await this.db.collection('finance_admin_audit').findOne({ _id: requestId as any }, { session });
      if (previous) {
        if (previous.hash !== hash) throw new ConflictException('IDEMPOTENCY_CONFLICT');
        return previous.result;
      }
      await this.consumeMfa(admin.id, body.code, session);
      const updated = await this.db.collection('finance_orders').updateOne({ _id: new Types.ObjectId(params.id), kind: 'deposit',
        aml_flag: { $type: 'string' }, aml_acknowledged_at: null },
        { $set: { aml_acknowledged_at: new Date(), aml_acknowledged_by: admin.id, aml_acknowledged_reason: body.reason } }, { session });
      if (!updated.modifiedCount) throw new ConflictException('AML_FLAG_NOT_OPEN');
      const result = { id: params.id, acknowledged: true };
      await this.db.collection('finance_admin_audit').insertOne({ _id: requestId as any, adminId: admin.id, orderId: params.id, hash, result, reason: body.reason, decision: 'acknowledge_aml_flag', createdAt: new Date() }, { session });
      return result;
    });
  }
  @Get('reconciliations') reconciliations() {
    return this.db.collection('finance_reconciliations').find({}).sort({ createdAt: -1 }).limit(30).toArray();
  }
  @Get('health') async health() {
    const [uncertain, pendingCommands, reserved, house, liquidityBlocked, stalledReservations, pendingDisconnects] = await Promise.all([
      this.db.collection('finance_orders').countDocuments({ status: 'uncertain' }),
      this.db.collection('game_outbox').countDocuments({ published: false }),
      this.db.collection('finance_orders').countDocuments({ status: { $in: ['reserved', 'review', 'processing', 'verification_pending'] } }),
      this.db.collection('finance_accounts').findOne({ account: 'house:main' }),
      this.db.collection('finance_orders').countDocuments({ status: 'reserved', liquidityRetryAt: { $gt: new Date() } }),
      this.db.collection('finance_orders').countDocuments({ reservedAt: { $lte: new Date(Date.now() - 900000) }, status: { $in: ['reserved', 'review', 'submitting', 'processing', 'verification_pending', 'uncertain'] } }),
      this.db.collection('game_disconnects').countDocuments({ completed: false }),
    ]);
    return { uncertain, pendingEvents: pendingCommands, reservedWithdrawals: reserved,
      houseBalance: house?.balance?.toString() ?? '0.000000', sandboxOnly: nowPaymentsMode(key => process.env[key]) !== 'live', commands: commandMetrics(), commandQueueDepth: commandQueueDepth(), liquidityBlocked, stalledReservations, pendingDisconnects };
  }
  @Get('journals') journals() {
    return this.db.collection('finance_journals').find({}).sort({ createdAt: -1 }).limit(100).toArray();
  }
  @Get('return-requests') returns() {
    return this.db.collection('finance_return_requests').find({ status: 'review' }).sort({ createdAt: 1 }).limit(100).toArray();
  }
  @Get('resolution-requests') resolutions() {
    return this.db.collection('finance_resolution_requests').find({}).sort({ createdAt: -1 }).limit(100).toArray();
  }
  @Post('reconcile/:id') @RateLimit({ limit: 10, ttlMs: 60000 })
  async requestReconciliation(@CurrentUser() admin: JwtPayload, @Param() params: Params, @Body() body: ReconciliationRequest, @Headers('idempotency-key') rawKey: string) {
    const requestId = `admin:resolution:${admin.id}:${idempotencyKey(rawKey)}`;
    const hash = fingerprint({ orderId: params.id, providerId: body.providerId, reason: body.reason });
    return this.ledger.transaction(async session => {
      const previous = await this.db.collection('finance_admin_audit').findOne({ _id: requestId as any }, { session });
      if (previous) {
        if (previous.hash !== hash) throw new ConflictException('IDEMPOTENCY_CONFLICT');
        return previous.result;
      }
      await this.consumeMfa(admin.id, body.code, session);
      const order = await this.db.collection('finance_orders').findOne({ _id: new Types.ObjectId(params.id), status: 'uncertain' }, { session });
      if (!order || order.providerId) throw new ConflictException('ORDER_NOT_UNBOUND_UNCERTAIN');
      await this.db.collection('finance_resolution_requests').insertOne({ orderId: params.id, providerId: body.providerId,
        adminId: admin.id, reason: body.reason, status: 'pending', createdAt: new Date() }, { session });
      const result = { status: 'pending', message: 'El trabajador verificará la identidad de la operación antes de vincularla.' };
      await this.db.collection('finance_admin_audit').insertOne({ _id: requestId as any, adminId: admin.id, orderId: params.id, hash, result, reason: body.reason, decision: 'request_provider_resolution', createdAt: new Date() }, { session });
      return result;
    });
  }
  /** Asks the worker to prove, from the provider's payout list, that an uncertain withdrawal never created a payout. */
  @Post('verify-absence/:id') @RateLimit({ limit: 10, ttlMs: 60000 })
  async requestAbsenceCheck(@CurrentUser() admin: JwtPayload, @Param() params: Params, @Body() body: AbsenceRequest, @Headers('idempotency-key') rawKey: string) {
    const requestId = `admin:absence:${admin.id}:${idempotencyKey(rawKey)}`;
    const hash = fingerprint({ orderId: params.id, reason: body.reason });
    return this.ledger.transaction(async session => {
      const previous = await this.db.collection('finance_admin_audit').findOne({ _id: requestId as any }, { session });
      if (previous) {
        if (previous.hash !== hash) throw new ConflictException('IDEMPOTENCY_CONFLICT');
        return previous.result;
      }
      await this.consumeMfa(admin.id, body.code, session);
      const order = await this.db.collection('finance_orders').findOne({ _id: new Types.ObjectId(params.id), kind: 'withdrawal', status: 'uncertain' }, { session });
      if (!order || order.providerId || order.batchId) throw new ConflictException('ORDER_NOT_UNBOUND_UNCERTAIN_WITHDRAWAL');
      const open = await this.db.collection('finance_resolution_requests').findOne({ orderId: params.id, type: 'absence', status: 'pending' }, { session });
      if (open) throw new ConflictException('ABSENCE_CHECK_ALREADY_PENDING');
      await this.db.collection('finance_resolution_requests').insertOne({ orderId: params.id, type: 'absence',
        adminId: admin.id, reason: body.reason, status: 'pending', createdAt: new Date() }, { session });
      const result = { status: 'pending', message: 'El trabajador comprobará en NOWPayments que el payout no existe antes de pasar el retiro a revisión.' };
      await this.db.collection('finance_admin_audit').insertOne({ _id: requestId as any, adminId: admin.id, orderId: params.id, hash, result, reason: body.reason, decision: 'request_provider_absence_check', createdAt: new Date() }, { session });
      return result;
    });
  }
  @Post('review/:id') @RateLimit({ limit: 10, ttlMs: 60000 })
  async decide(@CurrentUser() admin: JwtPayload, @Param() params: Params, @Body() body: Decision, @Headers('idempotency-key') rawKey: string) {
    const requestId = `admin:review:${admin.id}:${idempotencyKey(rawKey)}`;
    const hash = fingerprint({ orderId: params.id, decision: body.decision, reason: body.reason });
    return this.ledger.transaction(async session => {
      const previous = await this.db.collection('finance_admin_audit').findOne({ _id: requestId as any }, { session });
      if (previous) {
        if (previous.hash !== hash) throw new ConflictException('IDEMPOTENCY_CONFLICT');
        return previous.result;
      }
      await this.consumeMfa(admin.id, body.code, session);
      const order = await this.db.collection('finance_orders').findOne({ _id: new Types.ObjectId(params.id), kind: 'withdrawal', status: 'review' }, { session });
      if (!order) throw new ConflictException('WITHDRAWAL_NOT_REVIEWABLE');
      await assertWithdrawalAuthorization(this.db, order, session);
      if (order.reviewReason === 'fee_changed' && body.decision === 'approve') {
        throw new ConflictException('NEW_PLAYER_QUOTE_REQUIRED');
      }
      if (body.decision === 'reject') await this.ledger.post(`withdrawal:reject:${params.id}`, [
        { account: `user:${order.userId}:withdrawals`, amount: new Decimal(order.amount).negated().toFixed(6) },
        { account: `user:${order.userId}:available`, amount: order.amount },
      ], session);
      await this.db.collection('finance_orders').updateOne({ _id: order._id }, { $set: {
        status: body.decision === 'approve' ? 'reserved' : 'rejected', reviewedAt: new Date(),
        reviewedBy: admin.id, reviewDecision: body.decision, reviewNote: body.reason,
      } }, { session });
      const result = { id: params.id, status: body.decision === 'approve' ? 'reserved' : 'rejected' };
      await this.db.collection('finance_admin_audit').insertOne({ _id: requestId as any, orderId: params.id, adminId: admin.id,
        hash, result, decision: body.decision, reason: body.reason, createdAt: new Date() }, { session });
      return result;
    });
  }
  private async consumeMfa(adminId: string, code: string, session: ClientSession) {
    return consumeFinancialMfa(this.db, this.config, adminId, code, session);
  }
  @Post('adjustments') @RateLimit({ limit: 10, ttlMs: 60000 })
  async adjust(@CurrentUser() admin: JwtPayload, @Body() body: Adjustment, @Headers('idempotency-key') key: string) {
    if (!key || !/^[a-zA-Z0-9_-]{16,100}$/.test(key)) throw new ConflictException('IDEMPOTENCY_KEY_REQUIRED');
    const amount = positiveMoney(body.amount);
    const hash = fingerprint({ userId: body.userId, direction: body.direction, amount, reason: body.reason });
    const requestId = `admin:adjustment:${admin.id}:${key}`;
    return this.ledger.transaction(async session => {
      const previous = await this.db.collection('finance_admin_audit').findOne({ _id: requestId as any }, { session });
      if (previous) {
        if (previous.hash !== hash) throw new ConflictException('IDEMPOTENCY_CONFLICT');
        return previous.result;
      }
      await this.assertAdjustmentLimits(admin.id, amount, session);
      await this.consumeMfa(admin.id, body.code, session);
      const delta = new Decimal(amount).mul(body.direction === 'credit' ? 1 : -1);
      await this.ledger.post(requestId, [
        { account: `user:${body.userId}:available`, amount: delta.toFixed(6) },
        { account: 'house:main', amount: delta.negated().toFixed(6) },
      ], session);
      const result = { userId: body.userId, amount, direction: body.direction };
      await this.db.collection('finance_admin_audit').insertOne({ _id: requestId as any, adminId: admin.id, hash, result, reason: body.reason, decision: 'adjustment', createdAt: new Date() }, { session });
      return result;
    });
  }
  /**
   * Caps manual adjustments (credits and debits alike) per operation and per admin over a rolling 24 hours, so one
   * compromised or careless admin session cannot move unbounded funds against house:main. A malformed cap refuses
   * every adjustment.
   */
  private async assertAdjustmentLimits(adminId: string, amount: string, session: ClientSession) {
    const policy = this.policy ?? new PaymentsPolicy(this.config, this.db);
    const perOperation = policy.adminAdjustmentMax();
    const daily = policy.adminAdjustmentDailyMax();
    if (new Decimal(amount).gt(perOperation)) throw new ForbiddenException('ADJUSTMENT_LIMIT_EXCEEDED');
    // Writing a per-admin document serializes this admin's concurrent adjustments, so two cannot both fit the total.
    await this.db.collection('finance_admin_limits').updateOne({ _id: `adjustment:${adminId}` as any },
      { $set: { lastAdjustmentAt: new Date() } }, { upsert: true, session });
    const recent = await this.db.collection('finance_admin_audit').find({ adminId, _id: { $regex: /^admin:adjustment:/ } as any,
      createdAt: { $gte: new Date(Date.now() - 86400000) } }, { session, projection: { 'result.amount': 1 } }).toArray();
    const total = recent.reduce((sum, entry) => sum.plus(String(entry.result?.amount ?? '0')), new Decimal(0));
    if (total.plus(amount).gt(daily)) throw new ForbiddenException('ADJUSTMENT_DAILY_LIMIT_EXCEEDED');
  }

}
