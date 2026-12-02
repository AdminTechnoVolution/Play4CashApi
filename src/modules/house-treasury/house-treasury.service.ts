import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import Decimal from 'decimal.js';
import { Connection, Model } from 'mongoose';
import { HouseLedger, HouseLedgerDocument } from './schemas/house-ledger.schema';
import { nowPaymentsMode } from '../payments/nowpayments-mode';
import { NowPaymentsClient } from '../payments/nowpayments.client';
import { DEFAULT_USDT_NETWORKS } from '../payments/payments-policy.service';
import {
  HouseLedgerQueryDto,
  HouseMovementKind,
  HouseMovementsQueryDto,
  HouseSummaryQueryDto,
} from './dtos/house-treasury.dto';

const HOUSE = 'house:main';
const fixed = (value: unknown) => new Decimal(String(value ?? 0)).toFixed(6);

/** Operation id prefixes that post to house:main, and the movement kind each one represents. */
const KIND_PATTERNS: Array<[HouseMovementKind, RegExp]> = [
  ['room_fee', /^room:settle:/],
  ['tournament_fee', /^tournament:settle:/],
  ['adjustment', /^admin:adjustment:/],
  ['audit_refund', /^game-audit-refund:/],
];
const COMMISSION_PREFIX = /^(room|tournament):settle:/;

export function movementKind(operationId: string): HouseMovementKind {
  return KIND_PATTERNS.find(([, pattern]) => pattern.test(operationId))?.[0] ?? 'other';
}

/** The room, tournament or user an operation refers to, read from its id or its postings. */
export function movementReference(operationId: string, postings: Array<{ account: string }>): string | null {
  const [, scope, id] = /^(room|tournament):settle:([a-f0-9]{24})$/.exec(operationId) ?? [];
  if (scope && id) return id;
  const audit = /^game-audit-refund:([a-f0-9]{24}):/.exec(operationId);
  if (audit) return audit[1];
  const user = postings.find(p => p.account.startsWith('user:'));
  return user ? user.account.split(':')[1] : null;
}

/**
 * Treasury over the double-entry ledger (finance_accounts / finance_journals). NOWPayments holds the funds,
 * so the ledger's mirror of the provider (external:nowpayments) is compared against the provider's own balance.
 */
@Injectable()
export class HouseTreasuryService {
  private providerSnapshot?: { at: number; value: Record<string, unknown> };

  constructor(
    @InjectConnection() private readonly connection: Connection,
    @InjectModel(HouseLedger.name) private readonly ledgerModel: Model<HouseLedgerDocument>,
    private readonly provider: NowPaymentsClient,
  ) {}

  private async sumAccounts(pattern: RegExp): Promise<string> {
    const [row] = await this.connection.collection('finance_accounts').aggregate<{ total: unknown }>([
      { $match: { account: { $regex: pattern.source } } },
      { $group: { _id: null, total: { $sum: { $toDecimal: '$balance' } } } },
    ]).toArray();
    return fixed(row?.total);
  }

  private async houseFlows(from?: Date, to?: Date): Promise<{ commissions: string; adjustments: string }> {
    const rows = await this.connection.collection('finance_journals').aggregate<{ _id: boolean; total: unknown }>([
      { $match: { 'postings.account': HOUSE, ...this.dateRange(from, to) } },
      { $unwind: '$postings' },
      { $match: { 'postings.account': HOUSE } },
      { $group: {
        _id: { $regexMatch: { input: '$operationId', regex: COMMISSION_PREFIX.source } },
        total: { $sum: { $toDecimal: '$postings.amount' } },
      } },
    ]).toArray();
    return {
      commissions: fixed(rows.find(r => r._id === true)?.total),
      adjustments: fixed(rows.find(r => r._id === false)?.total),
    };
  }

  private dateRange(from?: Date, to?: Date) {
    return from || to ? { createdAt: { ...(from ? { $gte: from } : {}), ...(to ? { $lte: to } : {}) } } : {};
  }

  /** Live provider balance. Cached for 15 s so repeated clicks do not hammer NOWPayments. */
  private async providerBalance(): Promise<Record<string, unknown>> {
    if (this.providerSnapshot && Date.now() - this.providerSnapshot.at < 15_000) return this.providerSnapshot.value;
    let value: Record<string, unknown>;
    try {
      const balances = (await this.provider.balances()) as Record<string, { amount?: unknown; pendingAmount?: unknown }>;
      if (!balances || typeof balances !== 'object' || Array.isArray(balances)) throw new Error('INVALID_BALANCE');
      // The ledger holds one USDT balance; NOWPayments may hold it on any USDT network. A currency it does not
      // list holds nothing, so an empty reply is a zero balance.
      const usdt = new Set<string>(Object.values(DEFAULT_USDT_NETWORKS));
      const rows = Object.entries(balances)
        .filter(([currency, row]) => usdt.has(currency) && row?.amount !== undefined)
        .map(([currency, row]) => ({ currency, amount: fixed(row.amount), pending: fixed(row.pendingAmount) }));
      value = {
        available: true,
        amount: fixed(rows.reduce((sum, row) => sum.plus(row.amount), new Decimal(0))),
        pending: fixed(rows.reduce((sum, row) => sum.plus(row.pending), new Decimal(0))),
        by_currency: rows.filter(row => !new Decimal(row.amount).isZero() || !new Decimal(row.pending).isZero()),
        queried_at: new Date(),
      };
    } catch {
      value = { available: false, error: 'NOWPAYMENTS_BALANCE_UNAVAILABLE', queried_at: new Date() };
    }
    this.providerSnapshot = { at: Date.now(), value };
    return value;
  }

  async getSummary(query: HouseSummaryQueryDto = {}): Promise<Record<string, unknown>> {
    const accounts = this.connection.collection('finance_accounts');
    const [house, providerAccount, userLiability, inPlay, allTime, period, lastAudit, unresolved] = await Promise.all([
      accounts.findOne({ account: HOUSE }),
      accounts.findOne({ account: 'external:nowpayments' }),
      this.sumAccounts(/^user:[a-f0-9]{24}:(available|withdrawals)$/),
      this.sumAccounts(/^escrow:/),
      this.houseFlows(),
      query.from || query.to ? this.houseFlows(query.from, query.to) : Promise.resolve(null),
      this.connection.collection('finance_reconciliations').find({}).sort({ createdAt: -1 }).limit(1).next(),
      this.connection.collection('finance_orders').countDocuments({ status: { $in: ['submitting', 'uncertain', 'verification_pending', 'processing'] } }),
    ]);
    // Deposits debit external:nowpayments and payouts credit it, so its negation is what NOWPayments should hold.
    const expectedProvider = new Decimal(String(providerAccount?.balance ?? 0)).negated().toFixed(6);
    const provider = query.refresh_provider ? await this.providerBalance() : null;
    const difference = provider?.available
      ? new Decimal(String(provider.amount)).minus(expectedProvider).toFixed(6)
      : null;
    return {
      currency: 'USDT',
      mode: nowPaymentsMode(key => process.env[key]),
      house_balance: fixed(house?.balance),
      user_liability: userLiability,
      in_play: inPlay,
      expected_provider: expectedProvider,
      commissions: allTime.commissions,
      adjustments: allTime.adjustments,
      period: period ? { from: query.from ?? null, to: query.to ?? null, ...period } : null,
      provider,
      difference,
      unresolved_operations: unresolved,
      last_reconciliation: lastAudit ? {
        created_at: lastAudit.createdAt,
        balanced: lastAudit.balanced,
        provider_difference: lastAudit.providerDifference ?? null,
        unresolved: lastAudit.unresolved ?? 0,
        account_mismatches: Array.isArray(lastAudit.accountMismatches) ? lastAudit.accountMismatches.length : 0,
      } : null,
    };
  }

  async movements(query: HouseMovementsQueryDto): Promise<Record<string, unknown>> {
    const kindPattern = query.kind && query.kind !== 'other'
      ? KIND_PATTERNS.find(([kind]) => kind === query.kind)![1].source
      : null;
    const filter: Record<string, unknown> = {
      'postings.account': HOUSE,
      ...this.dateRange(query.from, query.to),
      ...(kindPattern ? { operationId: { $regex: kindPattern } } : {}),
      ...(query.kind === 'other'
        ? { operationId: { $not: new RegExp(KIND_PATTERNS.map(([, p]) => `(${p.source})`).join('|')) } }
        : {}),
    };
    const page = query.page || 1;
    const limit = query.limit || 25;
    const journals = this.connection.collection('finance_journals');
    const [rows, total] = await Promise.all([
      journals.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
      journals.countDocuments(filter),
    ]);
    const items = rows.map(row => {
      const postings = (row.postings ?? []).map((p: any) => ({ account: String(p.account), amount: fixed(p.amount) }));
      return {
        id: String(row._id),
        operation_id: row.operationId,
        kind: movementKind(row.operationId),
        amount: postings.find((p: { account: string }) => p.account === HOUSE)?.amount ?? '0.000000',
        reference: movementReference(row.operationId, postings),
        created_at: row.createdAt,
        postings,
      };
    });
    return { items, total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) };
  }

  /** Pre-V2 house ledger, read only. */
  async list(query: HouseLedgerQueryDto): Promise<Record<string, unknown>> {
    const filter: Record<string, unknown> = {};
    for (const key of ['type', 'game_code', 'room_id', 'tournament_id', 'administrator_id']) {
      const value = query[key as keyof HouseLedgerQueryDto];
      if (value) filter[key] = value;
    }
    if (query.from || query.to) {
      filter.occurred_at = {
        ...(query.from ? { $gte: query.from } : {}),
        ...(query.to ? { $lte: query.to } : {}),
      };
    }
    const page = query.page || 1;
    const limit = query.limit || 25;
    const [items, total] = await Promise.all([
      this.ledgerModel
        .find(filter)
        .populate('administrator_id', 'username email')
        .sort({ occurred_at: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      this.ledgerModel.countDocuments(filter),
    ]);
    return { items, total, page, limit, pages: Math.ceil(total / limit) };
  }

  async getById(id: string): Promise<HouseLedgerDocument> {
    const item = await this.ledgerModel
      .findById(id)
      .populate('administrator_id', 'username email');
    if (!item) throw new NotFoundException('Movimiento contable no encontrado');
    return item;
  }
}
