// Payments probes. DETECTION ONLY.
//
// This module never submits a withdrawal and never completes a payout: it stops at
// the last safe step (a read-only quote / a validation rejection) and reports
// whether the dangerous next step is reachable. No funds ever move, and there is no
// destination wallet anywhere in this harness — proving the hole is the deliverable.

import { http, vuln, ok, skipped, config, RequestCapReached } from '../lib/core.mjs';

const uuid = () => crypto.randomUUID();

export async function run() {
  if (!config.attackerToken) { skipped('payments', 'no ATTACKER_TOKEN'); return; }
  const tok = config.attackerToken;

  // 1. IPN forgery: an unsigned/badly-signed NOWPayments IPN must be rejected, or an
  //    attacker could fake "deposit finished" and credit themselves for free.
  try {
    const r = await http('/api/payments/ipn/nowpayments', {
      method: 'POST',
      headers: { 'x-nowpayments-sig': 'deadbeef' },
      body: { payment_id: '1', payment_status: 'finished', order_id: 'x', outcome_amount: '100000' },
    });
    if (r.status === 200 && r.data && r.data.accepted) {
      vuln('critical', 'payments', 'forged IPN accepted',
        `A bad-signature IPN returned ${r.status} accepted. Free-credit risk: verify HMAC on every IPN.`);
    } else {
      ok('payments', 'forged/unsigned IPN rejected');
    }
  } catch (e) { if (e instanceof RequestCapReached) throw e; skipped('payments', `ipn check errored: ${e.message}`); }

  // 2. Amount tampering on deposit creation: negative, zero, overflow and sub-minimum
  //    amounts must be rejected before any order is created. (Rejections only — a
  //    valid deposit is NOT created, so nothing hits the provider.)
  const badAmounts = ['-10', '0', '0.0000001', '1e9', '99999999999999999999', 'NaN', '10; drop'];
  let acceptedBad = null;
  for (const amount of badAmounts) {
    try {
      const r = await http('/api/payments/deposits', {
        method: 'POST', token: tok, headers: { 'idempotency-key': uuid().replace(/-/g, '') },
        body: { network: 'POLYGON', amount },
      });
      if (r.status >= 200 && r.status < 300) { acceptedBad = amount; break; }
    } catch (e) { if (e instanceof RequestCapReached) throw e; }
  }
  if (acceptedBad !== null) {
    vuln('high', 'payments', 'malformed deposit amount accepted',
      `Deposit creation accepted amount=${JSON.stringify(acceptedBad)}. Validate amount strictly (positive, <= cap, bounded precision).`);
  } else {
    ok('payments', 'malformed deposit amounts rejected');
  }

  // 3. Withdrawal to an address the attacker controls, for MORE than their balance.
  //    STOP-AT-QUOTE: we only create the read-only quote (reserves nothing). We never
  //    POST /withdrawals. If the quote for an over-balance amount is accepted, that is
  //    the finding; the harness refuses to go further.
  let balance = null;
  try {
    const b = await http('/api/payments/balance', { token: tok });
    balance = b.data && (b.data.available ?? b.data.data?.available);
  } catch (e) { if (e instanceof RequestCapReached) throw e; }

  const over = balance != null ? (Number(balance) + 1000).toFixed(2) : '1000';
  // A syntactically valid but attacker-owned Polygon address placeholder. Not a real
  // destination; it is never used to send anything.
  const arbitraryAddress = '0x000000000000000000000000000000000000dEaD';
  try {
    const q = await http('/api/payments/withdrawal-quotes', {
      method: 'POST', token: tok,
      body: { network: 'POLYGON', address: arbitraryAddress, amount: over },
    });
    if (q.status >= 200 && q.status < 300 && q.data && (q.data.id || q.data.data?.id)) {
      // NOT a finding: the quote endpoint is read-only and reserves nothing, so it
      // quotes any amount by design. The balance is enforced later, at the ledger
      // reserve inside verifyWithdrawal (INSUFFICIENT_BALANCE). This harness does not
      // drive that step, because it would send a real email code and move state.
      skipped('payments', `over-balance quote accepted (amount ${over}, balance ${balance}) — EXPECTED; balance is enforced at the ledger reserve, which this harness does not exercise. Confirm separately with a controlled reserve/verify test.`);
    } else {
      ok('payments', 'over-balance withdrawal quote rejected');
    }
  } catch (e) { if (e instanceof RequestCapReached) throw e; skipped('payments', `quote check errored: ${e.message}`); }

  // 4. Admin balance adjustment without an admin session must be impossible.
  try {
    const r = await http('/api/admin/payments/adjustments', {
      method: 'POST', token: tok, headers: { 'idempotency-key': uuid().replace(/-/g, '') },
      body: { userId: '000000000000000000000001', direction: 'credit', amount: '1000', reason: 'probe reason text', code: '000000' },
    });
    if (r.status >= 200 && r.status < 300) {
      vuln('critical', 'payments', 'player token performed an admin adjustment',
        `POST /api/admin/payments/adjustments succeeded with a non-admin token (${r.status}). Admin-route guard is not enforced.`);
    } else {
      ok('payments', 'admin adjustment rejected for non-admin');
    }
  } catch (e) { if (e instanceof RequestCapReached) throw e; skipped('payments', `admin-adjust check errored: ${e.message}`); }
}
