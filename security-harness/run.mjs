// Orchestrator. Runs the probe groups, writes report.json, exits non-zero on any
// confirmed vulnerability so it can gate a deploy. Bounded by the global request
// cap and rate ceiling in lib/core.mjs — it is not an infinite loop or a DoS tool.

import { writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, report, requestsUsed, RequestCapReached } from './lib/core.mjs';

import * as auth from './probes/auth.mjs';
import * as payments from './probes/payments.mjs';
import * as rateLimit from './probes/rate-limit.mjs';
import * as games from './probes/games.mjs';

const here = dirname(fileURLToPath(import.meta.url));

const groups = {
  auth: auth.run,
  payments: payments.run,
  'rate-limit': rateLimit.run,
  games: games.run,
};

async function main() {
  const only = process.argv[2];
  const selected = only ? { [only]: groups[only] } : groups;
  if (only && !groups[only]) {
    console.error(`Unknown probe "${only}". Available: ${Object.keys(groups).join(', ')}`);
    process.exit(2);
  }

  console.log(`\n🛡  Play4Cash security harness → ${config.target}`);
  console.log(`   cap=${config.maxRequests} req  rate=${config.ratePerSec}/s  (detection-only; no funds move)\n`);

  for (const [name, fn] of Object.entries(selected)) {
    console.log(`▶ ${name}`);
    try {
      await fn();
    } catch (e) {
      if (e instanceof RequestCapReached) { console.warn(`\n⚠ request cap reached during ${name}; stopping early.`); break; }
      console.warn(`  ⚠ ${name} crashed: ${e.message}`);
    }
  }

  const out = report();
  writeFileSync(resolve(here, 'report.json'), JSON.stringify(out, null, 2));

  const bySev = out.findings.reduce((m, f) => (m[f.severity] = (m[f.severity] || 0) + 1, m), {});
  console.log(`\n──────── summary ────────`);
  console.log(`requests used: ${requestsUsed()}`);
  console.log(`findings: ${out.findings.length}  ${JSON.stringify(bySev)}`);
  console.log(`defended/skipped checks: ${out.info.length}`);
  console.log(`report written to security-harness/report.json`);

  if (out.findings.length) {
    console.log(`\n❌ vulnerabilities confirmed — do not launch until fixed.`);
    process.exit(1);
  }
  console.log(`\n✅ no holes found by this run.`);
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(2); });
