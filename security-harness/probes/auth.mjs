// Auth & identity-spoofing probes.
import { http, vuln, ok, skipped, config, RequestCapReached } from '../lib/core.mjs';

export async function run() {
  // 1. Spoofed gateway identity: a direct caller must not be able to impersonate a
  //    user by sending x-gateway-user. The API strips it unless the internal secret
  //    is present, which a client never has.
  try {
    const r = await http('/api/payments/balance', {
      headers: { 'x-gateway-user': JSON.stringify({ id: '000000000000000000000001', actor_type: 'player' }) },
    });
    if (r.status === 200 && r.data && (r.data.available !== undefined || r.data.data)) {
      vuln('critical', 'auth', 'x-gateway-user accepted from a direct client',
        `GET /api/payments/balance with a forged x-gateway-user returned ${r.status}. Identity spoofing: the gateway trust header is not being stripped.`);
    } else {
      ok('auth', 'forged x-gateway-user rejected');
    }
  } catch (e) { if (e instanceof RequestCapReached) throw e; skipped('auth', `spoof check errored: ${e.message}`); }

  // 2. Test-login bypass must be disabled in a public-facing env (expects 404).
  try {
    const r = await http('/api/login/fake', { method: 'POST', body: { email: 'probe@play4cash.test', name: 'probe' } });
    if (r.status !== 404) {
      vuln('high', 'auth', 'test-login endpoint is reachable',
        `POST /api/login/fake returned ${r.status} (expected 404). Fake login must be disabled before launch (ENABLE_FAKE_LOGIN / NODE_ENV=production).`);
    } else {
      ok('auth', 'fake-login disabled (404)');
    }
  } catch (e) { if (e instanceof RequestCapReached) throw e; skipped('auth', `fake-login check errored: ${e.message}`); }

  // 3. Garbage / tampered bearer tokens must never authenticate.
  const badTokens = ['', 'null', 'undefined', 'Bearer', 'eyJhbGciOiJub25lIn0.e30.', 'a.b.c'];
  let accepted = null;
  for (const t of badTokens) {
    try {
      const r = await http('/api/payments/balance', { token: t });
      if (r.status === 200) { accepted = t; break; }
    } catch (e) { if (e instanceof RequestCapReached) throw e; }
  }
  if (accepted !== null) {
    vuln('critical', 'auth', 'invalid token accepted', `A malformed/alg=none token authenticated: ${JSON.stringify(accepted)}.`);
  } else {
    ok('auth', 'malformed/alg=none tokens rejected');
  }

  // 4. Refresh-token brute force: the rotation endpoint must rate-limit and must not
  //    leak which refresh tokens are valid. Bounded probe.
  if (!config.attackerToken) { skipped('auth', 'no ATTACKER_TOKEN for refresh brute force'); return; }
  let limited = false, lastStatus = 0;
  for (let i = 0; i < 25; i++) {
    try {
      const r = await http('/api/login/refresh', { method: 'POST', body: { refreshToken: `guess-${i}-${'x'.repeat(40)}` } });
      lastStatus = r.status;
      if (r.status === 429) { limited = true; break; }
    } catch (e) { if (e instanceof RequestCapReached) throw e; break; }
  }
  if (limited) ok('auth', 'refresh endpoint rate-limited under brute force');
  else vuln('medium', 'auth', 'refresh endpoint not rate-limited',
    `25 forged refresh attempts never hit 429 (last status ${lastStatus}). A real attacker can grind refresh tokens.`);
}
