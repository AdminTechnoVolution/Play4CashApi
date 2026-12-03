// Shared plumbing: config, a rate-limited/capped HTTP client, and a finding sink.
// Everything the probes do goes through `http()` so the global request cap and the
// requests/sec ceiling are always enforced — this is a test tool, not a DoS tool.

import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function loadEnv() {
  // Minimal .env loader so the harness has no dotenv dependency.
  try {
    const raw = readFileSync(resolve(here, '..', '.env'), 'utf8');
    for (const line of raw.split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
    }
  } catch { /* no .env: rely on real env */ }
}
loadEnv();

const int = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.trunc(Number(v)) : d);

export const config = {
  target: (process.env.TARGET_URL || '').replace(/\/+$/, ''),
  ws: (process.env.WS_URL || process.env.TARGET_URL || '').replace(/\/+$/, ''),
  attackerToken: process.env.ATTACKER_TOKEN || '',
  victimToken: process.env.VICTIM_TOKEN || '',
  adminToken: process.env.ADMIN_TOKEN || '',
  roomId: process.env.ROOM_ID || '',
  gameId: process.env.GAME_ID || '',
  maxRequests: int(process.env.MAX_REQUESTS, 2000),
  ratePerSec: int(process.env.RATE_PER_SEC, 20),
};

if (!config.target) {
  console.error('TARGET_URL is required. Copy .env.example to .env and fill it in.');
  process.exit(2);
}
if (/^https?:\/\/(localhost|127\.|0\.0\.0\.0)/.test(config.target)) {
  console.warn('[harness] target looks local — fine for dev.');
}

let used = 0;
let windowStart = Date.now();
let windowCount = 0;

async function throttle() {
  const now = Date.now();
  if (now - windowStart >= 1000) { windowStart = now; windowCount = 0; }
  if (windowCount >= config.ratePerSec) {
    await new Promise(r => setTimeout(r, 1000 - (now - windowStart)));
    windowStart = Date.now(); windowCount = 0;
  }
  windowCount++;
}

export class RequestCapReached extends Error {}

/** The ONLY way probes touch the network. Enforces the global cap + rate ceiling. */
export async function http(path, { method = 'GET', token, body, headers = {}, raw = false } = {}) {
  if (used >= config.maxRequests) throw new RequestCapReached(`request cap ${config.maxRequests} reached`);
  used++;
  await throttle();
  const url = raw ? path : `${config.target}${path}`;
  const h = { 'content-type': 'application/json', ...headers };
  if (token) h['authorization'] = `Bearer ${token}`;
  const res = await fetch(url, {
    method,
    headers: h,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    redirect: 'manual',
  });
  let data = null;
  const text = await res.text().catch(() => '');
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, headers: res.headers, data };
}

export function requestsUsed() { return used; }

// ── Findings ────────────────────────────────────────────────────────────────
const findings = [];
const info = [];

/** Record a confirmed hole. `severity`: 'critical' | 'high' | 'medium' | 'low'. */
export function vuln(severity, probe, title, detail) {
  findings.push({ severity, probe, title, detail, at: new Date().toISOString() });
  console.log(`\n  🔴 [${severity.toUpperCase()}] ${probe}: ${title}\n     ${detail}\n`);
}
/** Record that a probe ran and the defense held. */
export function ok(probe, title) {
  info.push({ probe, title, result: 'defended', at: new Date().toISOString() });
  console.log(`  🟢 ${probe}: ${title} — defended`);
}
/** Record a probe that could not run (missing creds, etc.). */
export function skipped(probe, why) {
  info.push({ probe, result: 'skipped', why, at: new Date().toISOString() });
  console.log(`  ⚪ ${probe}: skipped — ${why}`);
}

export function report() { return { findings, info, requests: used }; }
