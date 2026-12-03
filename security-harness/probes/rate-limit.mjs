// Rate-limit / admin-MFA brute-force probes.
import { http, vuln, ok, skipped, config, RequestCapReached } from '../lib/core.mjs';

const uuid = () => crypto.randomUUID();

export async function run() {
  // Admin financial MFA is a 6-digit code. Brute force must be throttled per actor,
  // not just per IP, or a stolen admin session can grind all 10^6 codes. We send a
  // bounded burst of wrong codes and require the endpoint to start returning 429.
  if (!config.adminToken) { skipped('rate-limit', 'no ADMIN_TOKEN for MFA brute-force probe'); return; }

  let limited = false, lastStatus = 0, attempts = 0;
  for (let i = 0; i < 30; i++) {
    attempts++;
    try {
      // review/:id requires MFA `code`; a wrong code should fail, and repeated wrong
      // codes should hit the per-route/per-admin limiter well before 10^6.
      const r = await http('/api/admin/payments/review/000000000000000000000001', {
        method: 'POST', token: config.adminToken, headers: { 'idempotency-key': uuid().replace(/-/g, '') },
        body: { decision: 'approve', reason: 'brute force probe reason', code: String(100000 + i) },
      });
      lastStatus = r.status;
      if (r.status === 429) { limited = true; break; }
    } catch (e) { if (e instanceof RequestCapReached) throw e; break; }
  }
  if (limited) {
    ok('rate-limit', `admin MFA throttled after ${attempts} wrong codes`);
  } else {
    vuln('high', 'rate-limit', 'admin financial MFA not rate-limited',
      `${attempts} wrong MFA codes never produced a 429 (last status ${lastStatus}). A stolen admin session could brute-force the 6-digit code. Enforce per-admin route limits (see RateLimitGuard actor bucket).`);
  }

  // Sanity: a sensitive unauthenticated route should carry route limits via the gateway.
  let loginLimited = false, n = 0;
  for (let i = 0; i < 30; i++) {
    n++;
    try {
      const r = await http('/api/login', { method: 'POST', body: { token: `bogus-${i}` } });
      if (r.status === 429) { loginLimited = true; break; }
    } catch (e) { if (e instanceof RequestCapReached) throw e; break; }
  }
  if (loginLimited) ok('rate-limit', `login throttled after ${n} attempts`);
  else vuln('medium', 'rate-limit', 'login endpoint did not throttle',
    `${n} login attempts with bogus tokens never hit 429. Confirm the gateway global limit and the route limit are active.`);
}
