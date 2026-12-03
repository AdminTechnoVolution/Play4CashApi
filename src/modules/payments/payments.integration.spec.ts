import { ConfigService } from '@nestjs/config';
import { Connection, createConnection, Types } from 'mongoose';
import { LedgerService } from './ledger.service';
import { PaymentsService } from './payments.service';
import { PaymentsWorker } from './payments.worker';
import { PaymentsPolicy } from './payments-policy.service';
import { bsonMoney } from './money';
import { randomUUID } from 'crypto';
import * as bcrypt from 'bcryptjs';
import { PaymentsAdminController } from './payments-admin.controller';
import { NowPaymentsClient, NowPaymentsRejectedError } from './nowpayments.client';
import { totp } from './totp';
import { withdrawalAuthorization } from './withdrawal-authorization';
import { fingerprint } from './canonical';

// Run only against the dedicated ephemeral replica set. Never application .env data.
const uri = process.env.P4C_TEST_MONGO_URI;
const suite = uri ? describe : describe.skip;
suite('MongoDB financial transactions and restart recovery', () => {
  let db: Connection;
  let ledger: LedgerService;
  let payments: PaymentsService;
  let worker: PaymentsWorker;
  const userId = '507f1f77bcf86cd799439011';
  const otherId = '507f1f77bcf86cd799439012';
  const env = { FINANCE_V2_ENABLED: 'true', PAYMENTS_WORKER: 'true', PAYMENTS_DEPOSITS_ENABLED: 'true',
    PAYMENTS_WITHDRAWALS_ENABLED: 'true', NOWPAYMENTS_BASE_URL: 'https://api-sandbox.nowpayments.io/v1',
    NOWPAYMENTS_IPN_URL: 'https://example.test/api/payments/ipn/nowpayments',
    NOWPAYMENTS_PAYOUT_TOTP_SECRET: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
    FINANCE_ADMIN_TOTP_SECRETS: '{"507f1f77bcf86cd799439012":"GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"}' };
  const config = new ConfigService(env);
  const provider: any = { claimSubmissionSlot: jest.fn(async () => true), deposit: jest.fn(), authenticate: jest.fn(async () => 'test-token'),
    balances: jest.fn(async () => ({ usdttrc20: { amount: '100000.000000' } })),
    payoutFee: jest.fn(async () => ({ fee: '1' })), createPayout: jest.fn(), verifyPayout: jest.fn(), payout: jest.fn(), listPayouts: jest.fn(),
    merchantCoins: jest.fn(async () => ({ selectedCurrencies: ['usdttrc20'] })),
    minimum: jest.fn(async () => ({ min_amount: '1' })), createDeposit: jest.fn(),
    validateAddress: jest.fn(async () => ({})), verify: jest.fn(() => true) };
  const email: any = { sendWithdrawalVerification: jest.fn(async () => {}) };
  beforeAll(async () => {
    if (!/^mongodb:\/\/127\.0\.0\.1:27184\//.test(uri!)) throw new Error('Dedicated local test database required');
    db = await createConnection(uri!, { dbName: `p4c_finance_test_${randomUUID().replace(/-/g, '')}` }).asPromise();
    ledger = new LedgerService(db);
    payments = new PaymentsService(db, ledger, provider, new PaymentsPolicy(config, db), config, email);
    worker = new PaymentsWorker(db, config, provider, ledger, payments);
    await ledger.onModuleInit(); await payments.onModuleInit();
  });
  beforeEach(async () => {
    for (const name of ['finance_requests', 'finance_accounts', 'finance_journals', 'finance_orders', 'finance_quotes', 'finance_challenges', 'finance_eligibility', 'finance_ipn', 'finance_resolution_requests', 'finance_admin_audit', 'finance_admin_limits', 'finance_mfa_uses', 'finance_return_requests', 'finance_provider_limits', 'users']) {
      await db.collection(name).deleteMany({});
    }
    jest.clearAllMocks();
    await db.collection('users').insertOne({ _id: new Types.ObjectId(userId), email: 'test@example.test', username: 'test', status: 'active' });
    await db.collection('finance_eligibility').insertOne({ userId, verifiedCountry: 'CO', observedCountry: 'CO', adultVerified: true, observedAt: new Date(), expiresAt: new Date(Date.now() + 3600000) });
  });
  afterAll(async () => { await db.dropDatabase(); await db.close(); });
  async function fund(amount: string) {
    await ledger.transaction(s => ledger.post('test:opening', [
      { account: 'external:opening', amount: `-${amount}` }, { account: `user:${userId}:available`, amount },
    ], s));
  }
  async function verificationOrder(amount: string) {
    const id = new Types.ObjectId();
    await db.collection('finance_orders').insertOne({ _id: id, userId, kind: 'withdrawal', key: randomUUID(), amount, net: amount, fee: '0.000000', network: 'TRC20', currency: 'usdttrc20', address: 'fixture-address', status: 'pending_verify' });
    await db.collection('finance_challenges').insertOne({ orderId: String(id), userId, hash: await bcrypt.hash('123456', 4), attempts: 0, expiresAt: new Date(Date.now() + 60000) });
    return String(id);
  }
  async function sealWithdrawal(order: any) {
    const authorization = withdrawalAuthorization(order);
    await db.collection('finance_requests').insertOne({ _id: `withdrawal:verify:fixture:${order._id}` as any,
      authorization, authorizationHash: fingerprint(authorization), createdAt: new Date() });
  }
  it('deduplicates administrative adjustments and rejects reuse of the MFA counter', async () => {
    await fund('100');
    const admin = new PaymentsAdminController(db, config, ledger);
    const actor: any = { id: otherId };
    const body: any = { userId, amount: '10', direction: 'debit', reason: 'Sandbox audited correction', code: totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ') };
    await admin.adjust(actor, body, 'test-adjustment-id-0001');
    await admin.adjust(actor, body, 'test-adjustment-id-0001');
    await expect(admin.adjust(actor, { ...body, amount: '11' }, 'test-adjustment-id-0001')).rejects.toThrow('IDEMPOTENCY_CONFLICT');
    await expect(admin.adjust(actor, body, 'test-adjustment-id-0002')).rejects.toThrow('INVALID_FINANCIAL_MFA');
    expect((await ledger.balances(userId)).available).toBe('90.000000');
    expect(await db.collection('finance_admin_audit').countDocuments({})).toBe(1);
  });
  it('surfaces a withdrawal stuck in-flight past the threshold in the review list, but not a fresh one', async () => {
    const admin = new PaymentsAdminController(db, config, ledger);
    const old = new Date(Date.now() - 3600_000);
    const fresh = new Date();
    await db.collection('finance_orders').insertMany([
      { _id: new Types.ObjectId(), userId, kind: 'withdrawal', key: randomUUID(), amount: '5', net: '5', fee: '0', currency: 'usdtmatic', network: 'POLYGON', address: '0xAbC', status: 'verification_pending', providerId: 'stuck-old', submittedAt: old, createdAt: old },
      { _id: new Types.ObjectId(), userId, kind: 'withdrawal', key: randomUUID(), amount: '5', net: '5', fee: '0', currency: 'usdtmatic', network: 'POLYGON', address: '0xAbC', status: 'processing', providerId: 'inflight-fresh', submittedAt: fresh, createdAt: fresh },
    ]);
    const surfaced = (await admin.list()).map((o: any) => o.providerId);
    expect(surfaced).toContain('stuck-old');
    expect(surfaced).not.toContain('inflight-fresh');
  });
  async function fundHouse(amount: string) {
    await ledger.transaction(s => ledger.post('test:house-opening', [
      { account: 'external:opening', amount: `-${amount}` }, { account: 'house:main', amount },
    ], s));
  }
  it('caps a single manual adjustment at ADMIN_ADJUSTMENT_MAX_USDT without consuming the MFA code', async () => {
    await fundHouse('1000');
    const admin = new PaymentsAdminController(db, config, ledger);
    const code = totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    const body: any = { userId, amount: '500.000001', direction: 'credit', reason: 'Sandbox audited correction', code };
    await expect(admin.adjust({ id: otherId } as any, body, 'test-adjustment-cap-0001')).rejects.toThrow('ADJUSTMENT_LIMIT_EXCEEDED');
    await expect(admin.adjust({ id: otherId } as any, { ...body, direction: 'debit' }, 'test-adjustment-cap-0002')).rejects.toThrow('ADJUSTMENT_LIMIT_EXCEEDED');
    const configured = new PaymentsAdminController(db, new ConfigService({ ...env, ADMIN_ADJUSTMENT_MAX_USDT: '20' }), ledger);
    await expect(configured.adjust({ id: otherId } as any, { ...body, amount: '20.5' }, 'test-adjustment-cap-0003')).rejects.toThrow('ADJUSTMENT_LIMIT_EXCEEDED');
    expect(await db.collection('finance_journals').countDocuments({})).toBe(1);
    // The rejected attempts did not burn the TOTP counter.
    await admin.adjust({ id: otherId } as any, { ...body, amount: '500' }, 'test-adjustment-cap-0004');
    expect((await ledger.balances(userId)).available).toBe('500.000000');
  });
  it('caps each admin\'s rolling 24 hour adjustment total at ADMIN_ADJUSTMENT_DAILY_MAX_USDT', async () => {
    await fundHouse('1000');
    const recent = new Date(Date.now() - 3600000);
    const old = new Date(Date.now() - 2 * 86400000);
    await db.collection('finance_admin_audit').insertMany([
      { _id: `admin:adjustment:${otherId}:fixture-0001` as any, adminId: otherId, result: { amount: '400.000000', direction: 'credit' }, createdAt: recent },
      { _id: `admin:adjustment:${otherId}:fixture-0002` as any, adminId: otherId, result: { amount: '450.000000', direction: 'debit' }, createdAt: recent },
      { _id: `admin:adjustment:${otherId}:fixture-0003` as any, adminId: otherId, result: { amount: '500.000000', direction: 'credit' }, createdAt: old },
      { _id: `admin:adjustment:${userId}:fixture-0004` as any, adminId: userId, result: { amount: '500.000000', direction: 'credit' }, createdAt: recent },
      { _id: `admin:review:${otherId}:fixture-0005` as any, adminId: otherId, result: { id: 'x', status: 'rejected' }, createdAt: recent },
    ]);
    const admin = new PaymentsAdminController(db, new ConfigService({ ...env, ADMIN_ADJUSTMENT_DAILY_MAX_USDT: '1000' }), ledger);
    const body: any = { userId, amount: '150.000001', direction: 'credit', reason: 'Sandbox audited correction', code: totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ') };
    await expect(admin.adjust({ id: otherId } as any, body, 'test-adjustment-day-0001')).rejects.toThrow('ADJUSTMENT_DAILY_LIMIT_EXCEEDED');
    await admin.adjust({ id: otherId } as any, { ...body, amount: '150' }, 'test-adjustment-day-0002');
    expect((await ledger.balances(userId)).available).toBe('150.000000');
    // The successful adjustment now counts toward the window as well.
    const next = { ...body, amount: '0.000001', code: totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', Date.now() + 30000) };
    await expect(admin.adjust({ id: otherId } as any, next, 'test-adjustment-day-0003')).rejects.toThrow('ADJUSTMENT_DAILY_LIMIT_EXCEEDED');
  });
  it.each([['ADMIN_ADJUSTMENT_MAX_USDT', 'abc'], ['ADMIN_ADJUSTMENT_MAX_USDT', '0'], ['ADMIN_ADJUSTMENT_DAILY_MAX_USDT', '-1'], ['ADMIN_ADJUSTMENT_DAILY_MAX_USDT', '1e9']])(
    'refuses every adjustment when %s is malformed (%s)', async (key, value) => {
      const admin = new PaymentsAdminController(db, new ConfigService({ ...env, [key]: value }), ledger);
      const body: any = { userId, amount: '1', direction: 'credit', reason: 'Sandbox audited correction', code: totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ') };
      await expect(admin.adjust({ id: otherId } as any, body, 'test-adjustment-bad-0001')).rejects.toThrow('ADJUSTMENT_LIMIT_MISCONFIGURED');
      expect(await db.collection('finance_journals').countDocuments({})).toBe(0);
      expect(await db.collection('finance_admin_audit').countDocuments({})).toBe(0);
    });
  it('shares provider submission limits across concurrent workers', async () => {
    const client = new NowPaymentsClient(config, db);
    const attempts = await Promise.all(Array.from({ length: 10 }, () => client.claimSubmissionSlot('deposit')));
    expect(attempts.filter(Boolean)).toHaveLength(1);
  });
  it('discovers USDT networks without custom configuration and excludes unenabled coins', async () => {
    const defaults = new ConfigService({});
    const policy = new PaymentsPolicy(defaults, db);
    const service = new PaymentsService(db, ledger, provider, policy, defaults, email);
    provider.merchantCoins.mockResolvedValueOnce({ selectedCurrencies: ['BTC', 'USDTTRC20'] });
    expect(await service.networks()).toEqual([{ network: 'TRC20', currency: 'usdttrc20', asset: 'USDT' }]);
  });
  it('stores the provider net quote on submission without letting a missing quote fail the deposit', async () => {
    const quoted = { _id: new Types.ObjectId(), userId, kind: 'deposit', key: randomUUID(), amount: '100.000000', currency: 'usdttrc20', status: 'created' };
    const unquoted = { ...quoted, _id: new Types.ObjectId(), key: randomUUID() };
    await db.collection('finance_orders').insertMany([quoted, unquoted]);
    const payment = { pay_address: 'fixture-address', pay_currency: 'usdttrc20', pay_amount: '100' };
    provider.createDeposit.mockResolvedValueOnce({ ...payment, payment_id: 'quoted-1', amount_received: '93.6149871' })
      .mockResolvedValueOnce({ ...payment, payment_id: 'unquoted-1' });
    await worker.submitDeposit(quoted);
    await worker.submitDeposit(unquoted);
    expect(await payments.get(userId, String(quoted._id))).toMatchObject({ status: 'waiting', expectedCredit: '93.614987' });
    const plain = await db.collection('finance_orders').findOne({ _id: unquoted._id });
    expect(plain).toMatchObject({ status: 'waiting' });
    expect(plain).not.toHaveProperty('expectedCredit');
  });
  it('estimates deposit fees per network from recent provider quotes', async () => {
    const quote = (network: string, amount: string, expectedCredit: string, daysAgo = 0) => ({ _id: new Types.ObjectId(), userId, kind: 'deposit',
      key: randomUUID(), network, amount, expectedCredit, status: 'waiting', createdAt: new Date(Date.now() - daysAgo * 86400000) });
    await db.collection('finance_orders').insertMany([
      // TRC20 fixed part: 100 - 93.989 - 0.5 = 5.511, 1000 - 989.4 - 5 = 5.6, 50 - 44.3 - 0.25 = 5.45 → median 5.511
      quote('TRC20', '100.000000', '93.989000'), quote('TRC20', '1000.000000', '989.400000'), quote('TRC20', '50.000000', '44.300000'),
      quote('BEP20', '100.000000', '99.000000'),
      quote('SOLANA', '100.000000', '10.000000', 31),
    ]);
    provider.merchantCoins.mockResolvedValueOnce({ selectedCurrencies: ['USDTTRC20', 'USDTBSC', 'USDTSOL'] });
    expect(await payments.networkOptions()).toEqual([
      { network: 'TRC20', currency: 'usdttrc20', asset: 'USDT', depositable: true, withdrawable: false, minDeposit: '1.05', depositFee: { fixed: '5.511000', rate: '0.005' } },
      { network: 'BEP20', currency: 'usdtbsc', asset: 'USDT', depositable: true, withdrawable: false, minDeposit: '1.05', depositFee: { fixed: '0.500000', rate: '0.005' } },
      { network: 'SOLANA', currency: 'usdtsol', asset: 'USDT', depositable: true, withdrawable: false, minDeposit: '1.05' },
      // Payouts leave from the Polygon payout wallet even though players do not deposit with it.
      { network: 'POLYGON', currency: 'usdtmatic', asset: 'USDT', depositable: false, withdrawable: true },
    ]);
  });
  it('quotes withdrawals only on Polygon, before contacting the provider', async () => {
    for (const network of ['BEP20', 'TRC20']) {
      await expect(payments.quote(userId, network, '0xFixtureAddress000000000000000000000000', '10')).rejects.toThrow('WITHDRAWAL_NETWORK_UNAVAILABLE');
    }
    expect(provider.validateAddress).not.toHaveBeenCalled();
    expect(provider.payoutFee).not.toHaveBeenCalled();
    expect(await payments.quote(userId, 'POLYGON', '0xFixtureAddress000000000000000000000000', '10'))
      .toMatchObject({ network: 'POLYGON', net: '10.000000' });
    expect(provider.validateAddress).toHaveBeenCalledWith('usdtmatic', '0xFixtureAddress000000000000000000000000');
  });
  it('records a provider-rejected deposit without credit or resend', async () => {
    const order = { _id: new Types.ObjectId(), userId, kind: 'deposit', key: randomUUID(), amount: '10.000000', currency: 'usdttrc20', status: 'created' };
    await db.collection('finance_orders').insertOne(order);
    provider.createDeposit.mockRejectedValueOnce(new NowPaymentsRejectedError(400, 'INVALID_REQUEST_PARAMS', 'case is not allowed'));
    await worker.submitDeposit(order);
    await worker.submitDeposit(order);
    expect(provider.createDeposit).toHaveBeenCalledTimes(1);
    expect(await db.collection('finance_orders').findOne({ _id: order._id })).toMatchObject({ status: 'rejected',
      providerError: { status: 400, code: 'INVALID_REQUEST_PARAMS', message: 'case is not allowed' } });
    expect(await payments.get(userId, String(order._id))).not.toHaveProperty('providerError');
    expect(await db.collection('finance_journals').countDocuments({})).toBe(0);
  });
  it('cancels a deposit before payment, never after, and frees the daily limit', async () => {
    const created = await payments.deposit(userId, 'cancel-deposit-key-0001', 'TRC20', '600');
    expect(await payments.cancelDeposit(userId, created.id)).toMatchObject({ status: 'cancelled' });
    expect((await payments.cancelDeposit(userId, created.id)).status).toBe('cancelled');
    // The worker never creates a provider payment for an order cancelled while still `created`.
    await worker.submitDeposit(await db.collection('finance_orders').findOne({ _id: new Types.ObjectId(created.id) }));
    expect(provider.createDeposit).not.toHaveBeenCalled();
    // A cancelled order no longer counts against the 1000 USDT limit.
    const waiting = await payments.deposit(userId, 'cancel-deposit-key-0002', 'TRC20', '600');
    await db.collection('finance_orders').updateOne({ _id: new Types.ObjectId(waiting.id) }, { $set: { status: 'waiting', providerId: 'cancel-1' } });
    expect((await payments.cancelDeposit(userId, waiting.id)).status).toBe('cancelled');
    const confirming = await payments.deposit(userId, 'cancel-deposit-key-0003', 'TRC20', '10');
    await db.collection('finance_orders').updateOne({ _id: new Types.ObjectId(confirming.id) }, { $set: { status: 'confirming' } });
    await expect(payments.cancelDeposit(userId, confirming.id)).rejects.toThrow('DEPOSIT_NOT_CANCELLABLE');
    await expect(payments.cancelDeposit(otherId, waiting.id)).rejects.toThrow('PAYMENT_NOT_FOUND');
  });
  it('credits a partial payment for what settled, then only the difference if the player completes it', async () => {
    const order = { _id: new Types.ObjectId(), userId, kind: 'deposit', key: randomUUID(), amount: '15.000000', currency: 'usdtmatic',
      status: 'waiting', providerId: 'partial-1' };
    await db.collection('finance_orders').insertOne(order);
    const payment = { payment_id: 'partial-1', order_id: String(order._id), pay_currency: 'usdtmatic', pay_amount: '15', outcome_currency: 'usdttrc20' };
    // Not yet converted: nothing to credit, the order only records the provider status.
    provider.deposit.mockResolvedValueOnce({ ...payment, payment_status: 'partially_paid', actually_paid: '14.97' });
    await worker.reconcileDeposit(order, 'partial-1');
    expect(await db.collection('finance_orders').findOne({ _id: order._id })).toMatchObject({ status: 'partially_paid' });
    expect(await ledger.balances(userId)).toMatchObject({ available: '0.000000' });
    provider.deposit.mockResolvedValue({ ...payment, payment_status: 'partially_paid', actually_paid: '14.97', outcome_amount: '14.724351' });
    await worker.reconcileDeposit(order, 'partial-1');
    await worker.reconcileDeposit(order, 'partial-1');
    expect(await db.collection('finance_orders').findOne({ _id: order._id })).toMatchObject({ status: 'confirmed', credited: '14.724351', amountRelation: -1 });
    expect(await payments.get(userId, String(order._id))).toMatchObject({ status: 'confirmed', underpaid: true });
    expect(await ledger.balances(userId)).toMatchObject({ available: '14.724351' });
    provider.deposit.mockResolvedValue({ ...payment, payment_status: 'finished', actually_paid: '15', outcome_amount: '14.754' });
    await worker.reconcileDeposit(order, 'partial-1');
    await worker.reconcileDeposit(order, 'partial-1');
    expect(await ledger.balances(userId)).toMatchObject({ available: '14.754000' });
    expect(await payments.get(userId, String(order._id))).not.toHaveProperty('underpaid');
    expect(await db.collection('finance_journals').countDocuments({ operationId: { $regex: `^deposit:${order._id}` } })).toBe(2);
    provider.deposit.mockResolvedValue({ ...payment, payment_status: 'finished', actually_paid: '15', outcome_amount: '14' });
    await expect(worker.reconcileDeposit(order, 'partial-1')).rejects.toThrow('SETTLED_AMOUNT_CHANGED');
    provider.deposit.mockReset();
  });
  it('still credits funds that reach a cancelled deposit address', async () => {
    const order = { _id: new Types.ObjectId(), userId, kind: 'deposit', key: randomUUID(), amount: '10.000000', currency: 'usdttrc20',
      status: 'cancelled', providerId: 'late-1', cancelledAt: new Date() };
    await db.collection('finance_orders').insertOne(order);
    const payment = { payment_id: 'late-1', order_id: String(order._id), pay_currency: 'usdttrc20', pay_amount: '10' };
    provider.deposit.mockResolvedValueOnce({ ...payment, payment_status: 'waiting' });
    await worker.reconcileDeposit(order, 'late-1');
    expect(await db.collection('finance_orders').findOne({ _id: order._id })).toMatchObject({ status: 'cancelled' });
    provider.deposit.mockResolvedValueOnce({ ...payment, payment_status: 'finished', outcome_currency: 'usdttrc20', outcome_amount: '9.5', actually_paid: '10' });
    await worker.reconcileDeposit(order, 'late-1');
    expect(await db.collection('finance_orders').findOne({ _id: order._id })).toMatchObject({ status: 'confirmed', credited: '9.500000' });
    expect(await ledger.balances(userId)).toMatchObject({ available: '9.500000' });
  });
  it('credits an overpaid deposit that breaks the 24h limit, flags it for AML and reviews later withdrawals', async () => {
    await db.collection('finance_orders').insertOne({ userId, kind: 'deposit', key: 'earlier-credited', amount: '600.000000', credited: '600.000000',
      status: 'confirmed', currency: 'usdttrc20', createdAt: new Date(), confirmedAt: new Date() });
    // Within the limit: credited, not flagged.
    const small: any = { _id: new Types.ObjectId(), userId, kind: 'deposit', key: randomUUID(), amount: '10.000000', currency: 'usdttrc20', status: 'waiting', providerId: 'aml-ok' };
    await db.collection('finance_orders').insertOne(small);
    provider.deposit.mockResolvedValueOnce({ payment_id: 'aml-ok', order_id: String(small._id), pay_currency: 'usdttrc20', pay_amount: '10',
      payment_status: 'finished', actually_paid: '400', outcome_currency: 'usdttrc20', outcome_amount: '400' });
    await worker.reconcileDeposit(small, 'aml-ok');
    expect(await db.collection('finance_orders').findOne({ _id: small._id })).not.toHaveProperty('aml_flag');
    // Requested 10 but sent 50000: the funds are credited in full, and the order is flagged.
    const order: any = { _id: new Types.ObjectId(), userId, kind: 'deposit', key: randomUUID(), amount: '10.000000', currency: 'usdttrc20', status: 'waiting', providerId: 'aml-1' };
    await db.collection('finance_orders').insertOne(order);
    provider.deposit.mockResolvedValue({ payment_id: 'aml-1', order_id: String(order._id), pay_currency: 'usdttrc20', pay_amount: '10',
      payment_status: 'finished', actually_paid: '50000', outcome_currency: 'usdttrc20', outcome_amount: '50000' });
    const warn = jest.spyOn((worker as any).logger, 'warn').mockImplementation(() => undefined);
    await worker.reconcileDeposit(order, 'aml-1');
    await worker.reconcileDeposit(order, 'aml-1');
    expect(warn.mock.calls.filter(([line]) => String(line).includes('event=deposit_limit_exceeded_on_credit'))).toHaveLength(1);
    warn.mockRestore();
    provider.deposit.mockReset();
    const flagged = await db.collection('finance_orders').findOne({ _id: order._id });
    expect(flagged).toMatchObject({ status: 'confirmed', credited: '50000.000000', aml_flag: 'deposit_limit_exceeded', aml_credited_24h: '51000.000000', aml_limit_24h: '1000.000000' });
    expect(flagged?.aml_flagged_at).toBeInstanceOf(Date);
    expect(await ledger.balances(userId)).toMatchObject({ available: '50400.000000' });
    const admin = new PaymentsAdminController(db, config, ledger);
    expect((await admin.amlFlags()).map(o => String(o._id))).toEqual([String(order._id)]);
    // A small withdrawal that would normally be reserved goes to review while the flag is open.
    const first = await verificationOrder('10.000000');
    expect(await payments.verifyWithdrawal(userId, first, '123456', randomUUID())).toMatchObject({ status: 'review', reviewReason: 'aml' });
    const body = { reason: 'Source of funds documented', code: totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ') };
    await admin.acknowledgeAmlFlag({ id: otherId } as any, { id: String(order._id) }, body, 'aml-ack-key-0001');
    expect(await admin.acknowledgeAmlFlag({ id: otherId } as any, { id: String(order._id) }, body, 'aml-ack-key-0001')).toEqual({ id: String(order._id), acknowledged: true });
    expect(await db.collection('finance_orders').findOne({ _id: order._id })).toMatchObject({ aml_acknowledged_by: otherId });
    expect(await admin.amlFlags()).toHaveLength(0);
    const second = await verificationOrder('10.000000');
    expect(await payments.verifyWithdrawal(userId, second, '123456', randomUUID())).toMatchObject({ status: 'reserved' });
  });
  it('flags a credited deposit when DEPOSIT_LIMIT_24H is malformed instead of withholding it', async () => {
    const misconfigured = new ConfigService({ ...env, DEPOSIT_LIMIT_24H: 'none' });
    const strictWorker = new PaymentsWorker(db, misconfigured, provider, ledger, payments);
    const order: any = { _id: new Types.ObjectId(), userId, kind: 'deposit', key: randomUUID(), amount: '10.000000', currency: 'usdttrc20', status: 'waiting', providerId: 'aml-2' };
    await db.collection('finance_orders').insertOne(order);
    provider.deposit.mockResolvedValueOnce({ payment_id: 'aml-2', order_id: String(order._id), pay_currency: 'usdttrc20', pay_amount: '10',
      payment_status: 'finished', actually_paid: '10', outcome_currency: 'usdttrc20', outcome_amount: '10' });
    await strictWorker.reconcileDeposit(order, 'aml-2');
    expect(await db.collection('finance_orders').findOne({ _id: order._id })).toMatchObject({ status: 'confirmed', credited: '10.000000', aml_flag: 'deposit_limit_exceeded', aml_limit_24h: null });
    expect(await ledger.balances(userId)).toMatchObject({ available: '10.000000' });
  });
  it('accepts a sandbox deposit without local country or KYC provisioning', async () => {
    await db.collection('finance_eligibility').deleteMany({});
    const order = await payments.deposit(userId, 'global-deposit-key-0001', 'TRC20', '10');
    expect(order.status).toBe('created');
    await db.collection('finance_eligibility').insertOne({ userId, verifiedCountry: 'XX', observedCountry: 'ZZ' });
    expect((await payments.deposit(userId, 'global-deposit-key-0002', 'TRC20', '10')).status).toBe('created');
  });
  it('limits deposits to 1000 USDT per rolling 24 hours, counting live and credited orders', async () => {
    const old = new Date(Date.now() - 2 * 86400000);
    await db.collection('finance_orders').insertMany([
      { userId, kind: 'deposit', key: 'live-deposit', amount: '300.000000', status: 'waiting', createdAt: new Date() },
      { userId, kind: 'deposit', key: 'overpaid-deposit', amount: '100.000000', credited: '400.000000', status: 'confirmed', createdAt: new Date(), confirmedAt: new Date() },
      { userId, kind: 'deposit', key: 'expired-deposit', amount: '900.000000', status: 'expired', createdAt: new Date() },
      { userId, kind: 'deposit', key: 'old-deposit', amount: '900.000000', credited: '900.000000', status: 'confirmed', createdAt: old, confirmedAt: old },
      { userId: otherId, kind: 'deposit', key: 'other-user-deposit', amount: '900.000000', status: 'waiting', createdAt: new Date() },
    ]);
    await expect(payments.deposit(userId, 'limit-deposit-key-0001', 'TRC20', '300.000001')).rejects.toThrow('DEPOSIT_DAILY_LIMIT');
    expect((await payments.deposit(userId, 'limit-deposit-key-0002', 'TRC20', '300')).status).toBe('created');
    await expect(payments.deposit(userId, 'limit-deposit-key-0003', 'TRC20', '2')).rejects.toThrow('DEPOSIT_DAILY_LIMIT');
    // Replaying an accepted request returns the same order instead of counting it twice.
    expect((await payments.deposit(userId, 'limit-deposit-key-0002', 'TRC20', '300')).status).toBe('created');
    expect(await db.collection('finance_orders').countDocuments({ userId, kind: 'deposit', status: 'created' })).toBe(1);
  });
  it('enforces the settlement-converted provider minimum per network, with headroom', async () => {
    const service = new PaymentsService(db, ledger, provider, new PaymentsPolicy(config, db), config, email);
    provider.minimum.mockResolvedValueOnce({ min_amount: 11.463924 });
    await expect(service.deposit(userId, 'minimum-deposit-key-01', 'TRC20', '12.03')).rejects.toThrow('DEPOSIT_BELOW_MINIMUM');
    expect((await service.deposit(userId, 'minimum-deposit-key-02', 'TRC20', '12.04')).status).toBe('created');
    // The minimum is cached briefly, so listing networks and creating deposits agree without extra provider calls.
    provider.merchantCoins.mockResolvedValueOnce({ selectedCurrencies: ['USDTTRC20'] });
    expect(await service.networkOptions()).toEqual([expect.objectContaining({ network: 'TRC20', minDeposit: '12.04' }),
      expect.objectContaining({ network: 'POLYGON', depositable: false })]);
    expect(provider.minimum).toHaveBeenCalledTimes(1);
  });
  it('applies the deposit limit configured in DEPOSIT_LIMIT_24H', async () => {
    const limited = new ConfigService({ ...env, DEPOSIT_LIMIT_24H: '50' });
    const service = new PaymentsService(db, ledger, provider, new PaymentsPolicy(limited, db), limited, email);
    await expect(service.deposit(userId, 'configured-limit-key-01', 'TRC20', '50.000001')).rejects.toThrow('DEPOSIT_DAILY_LIMIT');
    expect((await service.deposit(userId, 'configured-limit-key-02', 'TRC20', '50')).status).toBe('created');
  });
  it('serializes concurrent deposit requests so both cannot fit under the daily limit', async () => {
    const results = await Promise.allSettled(['concurrent-deposit-01', 'concurrent-deposit-02']
      .map(key => payments.deposit(userId, key, 'TRC20', '600')));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(r => r.status === 'rejected').map(r => (r as PromiseRejectedResult).reason.message)).toEqual(['DEPOSIT_DAILY_LIMIT']);
    expect(await db.collection('finance_orders').countDocuments({ userId, kind: 'deposit' })).toBe(1);
  });
  it('releases a provider-rejected payout reservation once, with no resubmission', async () => {
    await fund('100');
    const order: any = { _id: new Types.ObjectId(), userId, kind: 'withdrawal', key: randomUUID(), amount: '11.000000',
      net: '10.000000', fee: '1.000000', currency: 'usdttrc20', address: 'test-address', status: 'reserved' };
    await db.collection('finance_orders').insertOne(order);
    await ledger.transaction(session => ledger.post(`withdrawal:reserve:${order._id}`, [
      { account: `user:${userId}:available`, amount: '-11' }, { account: `user:${userId}:withdrawals`, amount: '11' },
    ], session));
    await sealWithdrawal(order);
    provider.createPayout.mockRejectedValueOnce(new NowPaymentsRejectedError(403));
    await worker.submitWithdrawal(order);
    await worker.submitWithdrawal(order);
    expect(provider.createPayout).toHaveBeenCalledTimes(1);
    expect(await ledger.balances(userId)).toMatchObject({ available: '100.000000', reserved: '0.000000' });
    expect((await db.collection('finance_orders').findOne({ _id: order._id }))?.status).toBe('rejected');
    expect(await db.collection('finance_journals').countDocuments({ operationId: `withdrawal:provider-reject:${order._id}` })).toBe(1);
  });
  it('retains the reservation and does not send when provider liquidity is insufficient', async () => {
    await fund('100');
    const order: any = { _id: new Types.ObjectId(), userId, kind: 'withdrawal', key: randomUUID(), amount: '11.000000',
      net: '10.000000', fee: '1.000000', currency: 'usdttrc20', address: 'test-address', status: 'reserved' };
    await db.collection('finance_orders').insertOne(order);
    await ledger.transaction(session => ledger.post(`withdrawal:reserve:${order._id}`, [
      { account: `user:${userId}:available`, amount: '-11' }, { account: `user:${userId}:withdrawals`, amount: '11' },
    ], session));
    provider.balances.mockResolvedValueOnce({ usdttrc20: { amount: '10.000000' } });
    await sealWithdrawal(order);
    await worker.submitWithdrawal(order);
    expect(provider.createPayout).not.toHaveBeenCalled();
    expect(await ledger.balances(userId)).toMatchObject({ available: '89.000000', reserved: '11.000000' });
    expect((await db.collection('finance_orders').findOne({ _id: order._id }))?.liquidityRetryAt).toBeInstanceOf(Date);
  });
  it('allows a restricted-country return case without creating a payout or changing funds', async () => {
    await db.collection('finance_eligibility').updateOne({ userId }, { $set: { verifiedCountry: 'XX', observedCountry: 'XX' } });
    const key = 'restricted-return-id-0001';
    const first = await payments.requestFundReturn(userId, key, 'Country no longer enabled');
    expect(await payments.requestFundReturn(userId, key, 'Country no longer enabled')).toEqual(first);
    expect(await db.collection('finance_return_requests').countDocuments({})).toBe(1);
    expect(await db.collection('finance_journals').countDocuments({})).toBe(0);
    expect(provider.createPayout).not.toHaveBeenCalled();
  });
  it('does not submit an order merely because it claims to be reserved', async () => {
    const order: any = { _id: new Types.ObjectId(), userId, kind: 'withdrawal', key: randomUUID(), amount: '11.000000', fee: '1.000000', net: '10.000000',
      network: 'TRC20', currency: 'usdttrc20', address: 'fixture-address', status: 'reserved' };
    await db.collection('finance_orders').insertOne(order);
    await worker.submitWithdrawal(order);
    expect(provider.authenticate).not.toHaveBeenCalled();
    expect(provider.createPayout).not.toHaveBeenCalled();
    expect((await db.collection('finance_orders').findOne({ _id: order._id }))?.reviewReason).toBe('authorization_not_proven');
  });
  it('blocks a destination changed after the player authorized and reserved the withdrawal', async () => {
    await fund('100');
    const id = await verificationOrder('10.000000');
    await payments.verifyWithdrawal(userId, id, '123456', randomUUID());
    await db.collection('finance_orders').updateOne({ _id: new Types.ObjectId(id) }, { $set: { address: 'changed-destination' } });
    const changed = await db.collection('finance_orders').findOne({ _id: new Types.ObjectId(id) });
    await worker.submitWithdrawal(changed);
    expect(provider.createPayout).not.toHaveBeenCalled();
    expect(await ledger.balances(userId)).toMatchObject({ available: '90.000000', reserved: '10.000000' });
    expect((await db.collection('finance_orders').findOne({ _id: new Types.ObjectId(id) }))?.status).toBe('review');
  });
  it('consumes concurrent OTP verifications once and creates one reservation', async () => {
    await fund('100');
    const id = await verificationOrder('10.000000');
    const attempts = await Promise.allSettled([payments.verifyWithdrawal(userId, id, '123456', randomUUID()), payments.verifyWithdrawal(userId, id, '123456', randomUUID())]);
    expect(attempts.filter(a => a.status === 'fulfilled')).toHaveLength(1);
    expect(await db.collection('finance_journals').countDocuments({ operationId: `withdrawal:reserve:${id}` })).toBe(1);
    expect(await ledger.balances(userId)).toMatchObject({ available: '90.000000', reserved: '10.000000' });
  });
  it('recovers the original verification result after a lost response without reserving again', async () => {
    await fund('100');
    const id = await verificationOrder('10.000000');
    const key = randomUUID();
    const first = await payments.verifyWithdrawal(userId, id, '123456', key);
    config.set('PAYMENTS_WITHDRAWALS_ENABLED', 'false');
    try {
      expect(await payments.verifyWithdrawal(userId, id, '123456', key)).toEqual(first);
      expect(await db.collection('finance_journals').countDocuments({ operationId: `withdrawal:reserve:${id}` })).toBe(1);
      await expect(payments.verifyWithdrawal(userId, String(new Types.ObjectId()), '123456', key)).rejects.toThrow('IDEMPOTENCY_CONFLICT');
    } finally { config.set('PAYMENTS_WITHDRAWALS_ENABLED', 'true'); }
  });
  it('replays an administrative rejection after a lost response without releasing the reserve twice', async () => {
    await fund('100');
    const id = new Types.ObjectId();
    await ledger.transaction(session => ledger.post(`withdrawal:reserve:${id}`, [
      { account: `user:${userId}:available`, amount: '-10' }, { account: `user:${userId}:withdrawals`, amount: '10' },
    ], session));
    const order = { _id: id, userId, kind: 'withdrawal', key: randomUUID(), amount: '10.000000', net: '10.000000', fee: '0.000000', currency: 'usdttrc20', network: 'TRC20', address: 'fixture-address', status: 'review' };
    await db.collection('finance_orders').insertOne(order);
    await sealWithdrawal(order);
    const admin = new PaymentsAdminController(db, config, ledger);
    const actor: any = { id: otherId };
    const body: any = { decision: 'reject', reason: 'Sandbox review rejection', code: totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ') };
    const key = randomUUID();
    const first = await admin.decide(actor, { id: String(id) }, body, key);
    expect(await admin.decide(actor, { id: String(id) }, body, key)).toEqual(first);
    await expect(admin.decide(actor, { id: String(id) }, { ...body, decision: 'approve' }, key)).rejects.toThrow('IDEMPOTENCY_CONFLICT');
    expect(await ledger.balances(userId)).toMatchObject({ available: '100.000000', reserved: '0.000000' });
    expect(await db.collection('finance_journals').countDocuments({ operationId: `withdrawal:reject:${id}` })).toBe(1);
  });
  it('serializes rolling review limits across concurrent reservations', async () => {
    await fund('2000');
    await db.collection('finance_orders').insertOne({ userId, kind: 'withdrawal', key: 'prior-confirmed', amount: '100.000000', status: 'confirmed', reservedAt: new Date() });
    const ids = await Promise.all([verificationOrder('500.000000'), verificationOrder('500.000000')]);
    await Promise.all(ids.map(id => payments.verifyWithdrawal(userId, id, '123456', randomUUID())));
    const orders = await db.collection('finance_orders').find({ _id: { $in: ids.map(id => new Types.ObjectId(id)) } }).toArray();
    expect(orders.map(o => o.status).sort()).toEqual(['reserved', 'review']);
    expect(await ledger.balances(userId)).toMatchObject({ available: '1000.000000', reserved: '1000.000000' });
  });
  it('counts old active reservations and recently paid withdrawals using the payout date', async () => {
    await fund('2000');
    const old = new Date(Date.now() - 2 * 86400000);
    await db.collection('finance_orders').insertMany([
      { userId, kind: 'withdrawal', key: 'old-still-active', amount: '400.000000', status: 'uncertain', reservedAt: old },
      { userId, kind: 'withdrawal', key: 'old-reserved-paid-today', amount: '400.000000', status: 'confirmed', reservedAt: old, confirmedAt: new Date() },
    ]);
    const id = await verificationOrder('300.000000');
    const result = await payments.verifyWithdrawal(userId, id, '123456', randomUUID());
    expect(result.status).toBe('review');
  });
  it('refuses to bind an uncertain payout using only matching address and amount', async () => {
    const id = new Types.ObjectId();
    await db.collection('finance_orders').insertOne({ _id: id, userId, kind: 'withdrawal', key: 'unbound-test', status: 'uncertain', currency: 'usdttrc20', address: 'test-address', net: '10.000000' });
    const request: any = { _id: new Types.ObjectId(), orderId: String(id), providerId: 'foreign-payout', adminId: otherId, reason: 'Sandbox investigation', status: 'pending' };
    await db.collection('finance_resolution_requests').insertOne(request);
    provider.payout.mockResolvedValue({ id: 'foreign-payout', currency: 'usdttrc20', address: 'test-address', amount: '10', unique_external_id: 'other-order' });
    await worker.resolveUncertain(request);
    expect((await db.collection('finance_orders').findOne({ _id: id }))?.providerId).toBeUndefined();
    expect((await db.collection('finance_resolution_requests').findOne({ _id: request._id }))?.status).toBe('rejected');
    expect(await db.collection('finance_journals').countDocuments({})).toBe(0);
  });
  it('closes a link request whose provider identifier does not exist, leaving the order uncertain', async () => {
    const id = new Types.ObjectId();
    await db.collection('finance_orders').insertOne({ _id: id, userId, kind: 'withdrawal', key: 'missing-id-test', status: 'uncertain', currency: 'usdtmatic', address: 'test-address', net: '10.000000' });
    const request: any = { _id: new Types.ObjectId(), orderId: String(id), providerId: 'nowpayment', adminId: otherId, reason: 'Typed a wrong identifier', status: 'pending' };
    await db.collection('finance_resolution_requests').insertOne(request);
    provider.payout.mockRejectedValueOnce(new NowPaymentsRejectedError(404, null, 'Endpoint not found'));
    await worker.resolveUncertain(request);
    expect(await db.collection('finance_resolution_requests').findOne({ _id: request._id })).toMatchObject({ status: 'rejected', reasonCode: 'PROVIDER_ID_NOT_FOUND' });
    expect((await db.collection('finance_orders').findOne({ _id: id }))?.status).toBe('uncertain');
  });
  it('binds a proven provider operation without sending or moving funds again', async () => {
    const id = new Types.ObjectId();
    await db.collection('finance_orders').insertOne({ _id: id, userId, kind: 'withdrawal', key: 'proven-test', status: 'uncertain', currency: 'usdttrc20', address: 'test-address', net: '10.000000' });
    const request: any = { _id: new Types.ObjectId(), orderId: String(id), providerId: 'proven-payout', adminId: otherId, reason: 'Sandbox investigation', status: 'pending' };
    await db.collection('finance_resolution_requests').insertOne(request);
    provider.payout.mockResolvedValue({ id: 'proven-payout', currency: 'usdttrc20', address: 'test-address', amount: '10', unique_external_id: String(id) });
    await Promise.all([worker.resolveUncertain(request), worker.resolveUncertain(request)]);
    expect((await db.collection('finance_orders').findOne({ _id: id }))?.providerId).toBe('proven-payout');
    expect(await db.collection('finance_admin_audit').countDocuments({ orderId: String(id) })).toBe(1);
    expect(provider.createPayout).not.toHaveBeenCalled();
    expect(await db.collection('finance_journals').countDocuments({})).toBe(0);
  });
  async function uncertainWithdrawal(extra: Record<string, unknown> = {}) {
    await fund('100');
    const id = new Types.ObjectId();
    await ledger.transaction(session => ledger.post(`withdrawal:reserve:${id}`, [
      { account: `user:${userId}:available`, amount: '-11' }, { account: `user:${userId}:withdrawals`, amount: '11' },
    ], session));
    const order = { _id: id, userId, kind: 'withdrawal', key: randomUUID(), amount: '11.000000', net: '10.000000', fee: '1.000000',
      currency: 'usdtmatic', network: 'POLYGON', address: '0xAbC0000000000000000000000000000000000001', status: 'uncertain',
      reservedAt: new Date(Date.now() - 3600000), submittedAt: new Date(Date.now() - 3600000), ...extra };
    await db.collection('finance_orders').insertOne(order);
    await sealWithdrawal(order);
    return order;
  }
  async function requestAbsence(id: Types.ObjectId) {
    const admin = new PaymentsAdminController(db, config, ledger);
    await admin.requestAbsenceCheck({ id: otherId } as any, { id: String(id) }, { reason: 'Payout not created: 2FA lock', code: totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ') }, randomUUID());
    return db.collection('finance_resolution_requests').findOne({ orderId: String(id), type: 'absence' });
  }
  it('moves an uncertain withdrawal to review only after the full provider payout list proves absence, then rejects once', async () => {
    const order = await uncertainWithdrawal();
    const request = await requestAbsence(order._id);
    provider.listPayouts.mockImplementation(async (page: number) => ({ payouts: page === 0
      ? [{ id: 'other-1', address: '0xdead', currency: 'usdtmatic', unique_external_id: 'someone-else' }] : [] }));
    await Promise.all([worker.resolveUncertain(request), worker.resolveUncertain(request)]);
    const moved = await db.collection('finance_orders').findOne({ _id: order._id });
    expect(moved).toMatchObject({ status: 'review', reviewReason: 'provider_absence_verified' });
    expect((await db.collection('finance_resolution_requests').findOne({ _id: request!._id }))?.status).toBe('verified');
    expect(await db.collection('finance_admin_audit').countDocuments({ orderId: String(order._id), decision: 'verify_provider_absence' })).toBe(1);
    expect(await db.collection('finance_journals').countDocuments({ operationId: { $regex: 'reject' } })).toBe(0);
    const admin = new PaymentsAdminController(db, config, ledger);
    await admin.decide({ id: otherId } as any, { id: String(order._id) }, { decision: 'reject', reason: 'Payout never created', code: totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', Date.now() + 30000) } as any, randomUUID());
    expect(await ledger.balances(userId)).toMatchObject({ available: '100.000000', reserved: '0.000000' });
    expect(provider.createPayout).not.toHaveBeenCalled();
  });
  it('keeps the order uncertain when the provider lists a payout with its external id or an unbound one to the same wallet', async () => {
    for (const payout of [{ id: 'p-ext', address: '0xother', currency: 'usdtmatic', unique_external_id: '' },
      { id: 'p-wallet', address: '0xabc0000000000000000000000000000000000001', currency: 'USDTMATIC', unique_external_id: null }]) {
      await db.collection('finance_orders').deleteMany({}); await db.collection('finance_resolution_requests').deleteMany({});
      await db.collection('finance_mfa_uses').deleteMany({}); await db.collection('finance_admin_audit').deleteMany({});
      await db.collection('finance_accounts').deleteMany({}); await db.collection('finance_journals').deleteMany({});
      const order = await uncertainWithdrawal();
      if (payout.id === 'p-ext') payout.unique_external_id = String(order._id);
      const request = await requestAbsence(order._id);
      provider.listPayouts.mockImplementation(async (page: number) => ({ payouts: page === 0 ? [payout] : [] }));
      await worker.resolveUncertain(request);
      expect((await db.collection('finance_orders').findOne({ _id: order._id }))?.status).toBe('uncertain');
      expect(await db.collection('finance_resolution_requests').findOne({ _id: request!._id })).toMatchObject({ status: 'rejected', reasonCode: 'PROVIDER_PAYOUT_FOUND', candidates: [payout.id] });
    }
  });
  it('ignores same-wallet payouts already bound to other orders', async () => {
    const order = await uncertainWithdrawal();
    await db.collection('finance_orders').insertOne({ userId, kind: 'withdrawal', key: 'earlier-paid', status: 'confirmed', providerId: 'p-earlier' });
    const request = await requestAbsence(order._id);
    provider.listPayouts.mockImplementation(async (page: number) => ({ payouts: page === 0
      ? [{ id: 'p-earlier', address: order.address, currency: 'usdtmatic', unique_external_id: 'earlier' }] : [] }));
    await worker.resolveUncertain(request);
    expect((await db.collection('finance_orders').findOne({ _id: order._id }))?.status).toBe('review');
  });
  it('leaves the check pending when the payout list is unrecognized, never ends, or the order is too recent', async () => {
    const order = await uncertainWithdrawal();
    const request = await requestAbsence(order._id);
    provider.listPayouts.mockResolvedValue({ data: [] });
    await expect(worker.resolveUncertain(request)).rejects.toThrow('PAYOUT_LIST_UNRECOGNIZED');
    provider.listPayouts.mockResolvedValue({ payouts: [{ id: 'same-page-forever', address: '0xdead', currency: 'usdtmatic' }] });
    await expect(worker.resolveUncertain(request)).rejects.toThrow('PAYOUT_LIST_INCOMPLETE');
    await db.collection('finance_orders').updateOne({ _id: order._id }, { $set: { submittedAt: new Date() } });
    provider.listPayouts.mockClear();
    await worker.resolveUncertain(request);
    expect(provider.listPayouts).not.toHaveBeenCalled();
    expect((await db.collection('finance_orders').findOne({ _id: order._id }))?.status).toBe('uncertain');
    expect((await db.collection('finance_resolution_requests').findOne({ _id: request!._id }))?.status).toBe('pending');
  });
  it('refuses an absence check for a withdrawal that already has provider identifiers', async () => {
    const order = await uncertainWithdrawal({ batchId: 'batch-1' });
    await expect(requestAbsence(order._id)).rejects.toThrow('ORDER_NOT_UNBOUND_UNCERTAIN_WITHDRAWAL');
  });
  it('rolls back the journal and both accounts when interrupted before commit', async () => {
    await expect(ledger.transaction(async s => {
      await ledger.post('interrupted', [{ account: 'external:opening', amount: '-10' }, { account: `user:${userId}:available`, amount: '10' }], s);
      throw new Error('simulated crash');
    })).rejects.toThrow('simulated crash');
    expect(await db.collection('finance_journals').countDocuments()).toBe(0);
    expect(await ledger.balances(userId)).toMatchObject({ available: '0.000000' });
  });
  it('replays an operation and rejects a changed payload without changing money', async () => {
    await fund('100'); await fund('100');
    await expect(fund('101')).rejects.toThrow('IDEMPOTENCY_CONFLICT');
    expect(await db.collection('finance_journals').countDocuments()).toBe(1);
    expect((await ledger.balances(userId)).available).toBe('100.000000');
  });
  it('credits duplicated concurrent finished notifications once after a worker restart', async () => {
    const order = { _id: new Types.ObjectId(), userId, kind: 'deposit', key: 'deposit-test-key', hash: 'test',
      network: 'TRC20', currency: 'usdttrc20', amount: '10.000000', providerId: '123', status: 'waiting' };
    await db.collection('finance_orders').insertOne(order);
    provider.deposit.mockResolvedValue({ payment_id: '123', order_id: String(order._id), pay_currency: 'usdttrc20',
      outcome_currency: 'usdttrc20', payment_status: 'finished', outcome_amount: '9.8', actually_paid: '10', pay_amount: '10' });
    await Promise.all(Array.from({ length: 10 }, () => worker.reconcileDeposit(order, '123')));
    const restarted = new PaymentsWorker(db, config, provider, ledger, payments);
    await restarted.reconcileDeposit(order, '123');
    expect((await ledger.balances(userId)).available).toBe('9.800000');
    expect(await db.collection('finance_journals').countDocuments()).toBe(1);
  });
  it('credits a USDT deposit that NOWPayments settles into another USDT network', async () => {
    const order = { _id: new Types.ObjectId(), userId, kind: 'deposit', key: 'cross-network-key', hash: 'test',
      network: 'BEP20', currency: 'usdtbsc', amount: '100.000000', providerId: '456', status: 'waiting' };
    await db.collection('finance_orders').insertOne(order);
    provider.deposit.mockResolvedValue({ payment_id: '456', order_id: String(order._id), pay_currency: 'usdtbsc',
      outcome_currency: 'usdttrc20', payment_status: 'finished', outcome_amount: '99.150086', actually_paid: '0', pay_amount: '100' });
    await worker.reconcileDeposit(order, '456');
    expect((await ledger.balances(userId)).available).toBe('99.150086');
    expect(await db.collection('finance_orders').findOne({ _id: order._id })).toMatchObject({ status: 'confirmed', settledCurrency: 'usdttrc20' });
  });
  it('never credits a settlement outside USDT', async () => {
    const order = { _id: new Types.ObjectId(), userId, kind: 'deposit', key: 'non-usdt-settlement', hash: 'test',
      network: 'TRC20', currency: 'usdttrc20', amount: '10.000000', providerId: '789', status: 'waiting' };
    await db.collection('finance_orders').insertOne(order);
    provider.deposit.mockResolvedValue({ payment_id: '789', order_id: String(order._id), pay_currency: 'usdttrc20',
      outcome_currency: 'btc', payment_status: 'finished', outcome_amount: '0.0001', actually_paid: '10', pay_amount: '10' });
    await expect(worker.reconcileDeposit(order, '789')).rejects.toThrow('SETTLEMENT_CURRENCY_MISMATCH');
    expect(await db.collection('finance_journals').countDocuments()).toBe(0);
    expect((await db.collection('finance_orders').findOne({ _id: order._id }))?.status).toBe('waiting');
  });
  it('rejects a deposit in the wrong network/currency', async () => {
    provider.deposit.mockResolvedValue({ payment_id: '123', order_id: 'x', pay_currency: 'btc' });
    await expect(worker.reconcileDeposit({ _id: 'x', currency: 'usdttrc20' }, '123')).rejects.toThrow('MISMATCH');
    expect(await db.collection('finance_journals').countDocuments()).toBe(0);
  });
  it('keeps a withdrawal reserved after a provider creation timeout and never re-sends', async () => {
    await fund('100');
    const order: any = { _id: new Types.ObjectId(), userId, kind: 'withdrawal', key: 'withdraw-test-key', amount: '11.000000',
      fee: '1.000000', net: '10.000000', network: 'TRC20', currency: 'usdttrc20', address: 'test-wallet-address', status: 'reserved' };
    await db.collection('finance_orders').insertOne(order);
    await ledger.transaction(s => ledger.post(`withdrawal:reserve:${order._id}`, [
      { account: `user:${userId}:available`, amount: '-11' }, { account: `user:${userId}:withdrawals`, amount: '11' },
    ], s));
    await sealWithdrawal(order);
    provider.createPayout.mockRejectedValue(new Error('timeout after provider accepted'));
    await worker.submitWithdrawal(order); await worker.submitWithdrawal(order);
    expect(provider.createPayout).toHaveBeenCalledTimes(1);
    expect((await ledger.balances(userId)).reserved).toBe('11.000000');
    expect((await db.collection('finance_orders').findOne({ _id: order._id }))?.status).toBe('uncertain');
  });
  it('releases a definitively rejected payout exactly once', async () => {
    await fund('100');
    const order: any = { _id: new Types.ObjectId(), userId, kind: 'withdrawal', key: 'withdraw-reject-key', amount: '11.000000',
      fee: '1.000000', net: '10.000000', currency: 'usdttrc20', address: 'test-wallet-address', status: 'processing', providerId: 'payout-1' };
    await db.collection('finance_orders').insertOne(order);
    await ledger.transaction(s => ledger.post(`withdrawal:reserve:${order._id}`, [
      { account: `user:${userId}:available`, amount: '-11' }, { account: `user:${userId}:withdrawals`, amount: '11' },
    ], s));
    await sealWithdrawal(order);
    provider.payout.mockResolvedValue({ id: 'payout-1', currency: 'usdttrc20', address: order.address, amount: '10', status: 'REJECTED' });
    await Promise.all(Array.from({ length: 10 }, () => worker.reconcileWithdrawal(order)));
    expect((await ledger.balances(userId)).available).toBe('100.000000');
    expect((await ledger.balances(userId)).reserved).toBe('0.000000');
  });
  it('settles a finished payout even when the provider echoes the address in a different case', async () => {
    await fund('100');
    const checksum = '0x7067B1Fc6A5af4A6E6D9138D93c520909781F8d3';
    const order: any = { _id: new Types.ObjectId(), userId, kind: 'withdrawal', key: 'withdraw-case-key', amount: '11.000000',
      fee: '1.000000', net: '10.000000', currency: 'usdtmatic', address: checksum, status: 'processing', providerId: 'payout-case' };
    await db.collection('finance_orders').insertOne(order);
    await ledger.transaction(s => ledger.post(`withdrawal:reserve:${order._id}`, [
      { account: `user:${userId}:available`, amount: '-11' }, { account: `user:${userId}:withdrawals`, amount: '11' },
    ], s));
    await sealWithdrawal(order);
    // NOWPayments returns the EVM address lowercased and the currency uppercased — same payout, different case.
    provider.payout.mockResolvedValue({ id: 'payout-case', currency: 'USDTMATIC', address: checksum.toLowerCase(), amount: '10', status: 'finished' });
    await Promise.all(Array.from({ length: 5 }, () => worker.reconcileWithdrawal(order)));
    expect((await db.collection('finance_orders').findOne({ _id: order._id }))?.status).toBe('confirmed');
    expect(await ledger.balances(userId)).toMatchObject({ available: '89.000000', reserved: '0.000000' });
  });
  it('settles a finished payout when the provider omits the amount field (id/address/currency still match)', async () => {
    await fund('100');
    const checksum = '0x7067B1Fc6A5af4A6E6D9138D93c520909781F8d3';
    const order: any = { _id: new Types.ObjectId(), userId, kind: 'withdrawal', key: 'withdraw-noamount-key', amount: '11.000000',
      fee: '1.000000', net: '10.000000', currency: 'usdtmatic', address: checksum, status: 'processing', providerId: 'payout-noamt' };
    await db.collection('finance_orders').insertOne(order);
    await ledger.transaction(s => ledger.post(`withdrawal:reserve:${order._id}`, [
      { account: `user:${userId}:available`, amount: '-11' }, { account: `user:${userId}:withdrawals`, amount: '11' },
    ], s));
    await sealWithdrawal(order);
    // No `amount` key at all — must not crash with a Decimal(undefined) and must still settle.
    provider.payout.mockResolvedValue({ id: 'payout-noamt', currency: 'usdtmatic', address: checksum.toLowerCase(), status: 'finished' });
    await Promise.all(Array.from({ length: 5 }, () => worker.reconcileWithdrawal(order)));
    expect((await db.collection('finance_orders').findOne({ _id: order._id }))?.status).toBe('confirmed');
    expect(await ledger.balances(userId)).toMatchObject({ available: '89.000000', reserved: '0.000000' });
  });
  it('stores the on-chain hash while sending, keeps it on settlement and backfills it after finished', async () => {
    await fund('100');
    const checksum = '0x7067B1Fc6A5af4A6E6D9138D93c520909781F8d3';
    const hash = '0x' + 'cd34'.repeat(16);
    const order: any = { _id: new Types.ObjectId(), userId, kind: 'withdrawal', key: 'withdraw-hash-key', amount: '11.000000',
      fee: '1.000000', net: '10.000000', network: 'POLYGON', currency: 'usdtmatic', address: checksum, status: 'processing', providerId: 'payout-hash' };
    await db.collection('finance_orders').insertOne(order);
    await ledger.transaction(s => ledger.post(`withdrawal:reserve:${order._id}`, [
      { account: `user:${userId}:available`, amount: '-11' }, { account: `user:${userId}:withdrawals`, amount: '11' },
    ], s));
    await sealWithdrawal(order);
    provider.payout.mockResolvedValue({ id: 'payout-hash', currency: 'usdtmatic', address: checksum, amount: '10', status: 'sending', hash });
    await worker.reconcileWithdrawal(order);
    let stored = await db.collection('finance_orders').findOne({ _id: order._id });
    expect(stored).toMatchObject({ status: 'processing', txHash: hash });
    // finished without hash must not erase the stored one
    provider.payout.mockResolvedValue({ id: 'payout-hash', currency: 'usdtmatic', address: checksum, amount: '10', status: 'finished' });
    await worker.reconcileWithdrawal(stored);
    stored = await db.collection('finance_orders').findOne({ _id: order._id });
    expect(stored).toMatchObject({ status: 'confirmed', txHash: hash });
    // a confirmed order without hash is backfilled, without touching status or ledger
    await db.collection('finance_orders').updateOne({ _id: order._id }, { $unset: { txHash: '' } });
    provider.payout.mockResolvedValue({ id: 'payout-hash', currency: 'usdtmatic', address: checksum, amount: '10', status: 'finished', hash });
    await worker.refreshWithdrawalHash(await db.collection('finance_orders').findOne({ _id: order._id }));
    expect(await db.collection('finance_orders').findOne({ _id: order._id })).toMatchObject({ status: 'confirmed', txHash: hash });
    expect(await ledger.balances(userId)).toMatchObject({ available: '89.000000', reserved: '0.000000' });
  });
  it('settles when the provider returns a batch wrapper and our withdrawal is nested in withdrawals[]', async () => {
    await fund('100');
    const checksum = '0x7067B1Fc6A5af4A6E6D9138D93c520909781F8d3';
    const order: any = { _id: new Types.ObjectId(), userId, kind: 'withdrawal', key: 'withdraw-batch-key', amount: '11.000000',
      fee: '1.000000', net: '10.000000', currency: 'usdtmatic', address: checksum, status: 'verification_pending', providerId: 'payout-nested', batchId: 'batch-9' };
    await db.collection('finance_orders').insertOne(order);
    await ledger.transaction(s => ledger.post(`withdrawal:reserve:${order._id}`, [
      { account: `user:${userId}:available`, amount: '-11' }, { account: `user:${userId}:withdrawals`, amount: '11' },
    ], s));
    await sealWithdrawal(order);
    // Batch envelope: top-level id/currency/address belong to the batch; ours is inside withdrawals[], address lowercased.
    provider.payout.mockResolvedValue({ id: 'batch-9', withdrawals: [
      { id: 'other-payout', currency: 'usdtmatic', address: '0xdead', amount: '1', status: 'finished' },
      { id: 'payout-nested', unique_external_id: String(order._id), currency: 'USDTMATIC', address: checksum.toLowerCase(), amount: '10', status: 'finished' },
    ] });
    await Promise.all(Array.from({ length: 5 }, () => worker.reconcileWithdrawal(order)));
    expect((await db.collection('finance_orders').findOne({ _id: order._id }))?.status).toBe('confirmed');
    expect(await ledger.balances(userId)).toMatchObject({ available: '89.000000', reserved: '0.000000' });
  });
  it.each(['timeout', 'rejected'])('retains payout IDs when verification returns %s instead of refunding an accepted batch', async failure => {
    await fund('100');
    const order: any = { _id: new Types.ObjectId(), userId, kind: 'withdrawal', key: 'verify-failed-key',
      amount: '11.000000', fee: '1.000000', net: '10.000000', currency: 'usdttrc20', address: 'test-wallet-address', status: 'reserved' };
    await db.collection('finance_orders').insertOne(order);
    await ledger.transaction(session => ledger.post(`withdrawal:reserve:${order._id}`, [
      { account: `user:${userId}:available`, amount: '-11' }, { account: `user:${userId}:withdrawals`, amount: '11' },
    ], session));
    await sealWithdrawal(order);
    provider.createPayout.mockResolvedValue({ id: 'batch-1', withdrawals: [{ id: 'payout-1' }] });
    provider.verifyPayout.mockRejectedValue(failure === 'rejected' ? new NowPaymentsRejectedError(403) : new Error('2FA temporarily unavailable'));
    await worker.submitWithdrawal(order);
    const saved = await db.collection('finance_orders').findOne({ _id: order._id });
    expect(saved).toMatchObject({ status: 'verification_pending', providerId: 'payout-1', batchId: 'batch-1' });
    expect(await ledger.balances(userId)).toMatchObject({ available: '89.000000', reserved: '11.000000' });
    expect(provider.createPayout).toHaveBeenCalledTimes(1);
  });
  it('prevents two concurrent reservations from overspending one balance', async () => {
    await fund('10');
    const outcomes = await Promise.allSettled(['a', 'b'].map(id => ledger.transaction(s => ledger.post(`reserve:${id}`, [
      { account: `user:${userId}:available`, amount: '-7' }, { account: `user:${userId}:withdrawals`, amount: '7' },
    ], s))));
    expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1);
    expect((await ledger.balances(userId)).available).toBe('3.000000');
  });
  it('does not expose another user payment', async () => {
    const id = new Types.ObjectId();
    await db.collection('finance_orders').insertOne({ _id: id, userId: otherId, kind: 'deposit', key: 'private-key' });
    await expect(payments.get(userId, String(id))).rejects.toThrow('PAYMENT_NOT_FOUND');
  });
});
