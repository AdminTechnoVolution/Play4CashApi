# Play4Cash security harness

An **adversarial, detection-only** test harness. It actively tries to break auth,
game integrity and the payments flow, then **stops and reports** when it reaches a
hole. It never completes a theft: on the payments path it stops at the last step
*before* a real payout is submitted, so no funds ever move.

This is a pre-production safety check: run it against your own test deployment,
read the report, fix anything it flags, re-run until clean, then launch.

## What it does NOT do

- It never submits/executes a real NOWPayments payout, and it has no wallet
  destination baked in. Demonstrating that an unauthorized withdrawal is
  *reachable* is the finding; actually moving money is not part of a security test
  and is irreversible.
- It is rate-limited and time-boxed. It is not a DoS tool and not an infinite loop.

## Setup

```bash
cd Play4CashApi/security-harness
npm install            # installs socket.io-client (or run from a workspace that has it)
cp .env.example .env   # fill in TARGET_URL and two test accounts
```

You must provide credentials for **two disposable test accounts** (the game
impersonation probes need a victim and an attacker) and, optionally, an admin
session token to exercise the admin-MFA brute-force probe. Never put real
production admin credentials here.

### Required env

| var | meaning |
|---|---|
| `TARGET_URL` | base URL, e.g. `https://play4cash.net` |
| `WS_URL` | socket.io base if different from `TARGET_URL` |
| `ATTACKER_TOKEN` | access token (JWT) for the attacker test account |
| `VICTIM_TOKEN` | access token for the victim test account |
| `ADMIN_TOKEN` | (optional) admin access token for the MFA brute-force probe |
| `MAX_REQUESTS` | hard cap on total requests (default 2000) |
| `RATE_PER_SEC` | requests/sec ceiling (default 20) |

Tokens: log in each test account once in the browser and copy the `p4c_access`
cookie / bearer, or use the app's test-login if enabled in the test env.

### Game probes (chess / halma / naval) — how to make them conclusive

These test the "act on the opponent's turn without `join`" cheat, so they need a
**live, started match** between the two test accounts and the probe account must be
**waiting (the opponent is to move)**:

1. Start a real match between both test accounts in a game room; note its id → `ROOM_ID`.
2. Use `ATTACKER_TOKEN` for the account whose turn it is **not** right now.
3. Run `node run.mjs games`.

If it reports `skipped — it's this account's turn`, make the opponent move (or swap
which token is the attacker) and re-run. A 🟢 means the seat/turn gate held; a 🔴
means a cold socket was able to act for the current player.

## Run

```bash
node run.mjs                 # runs every probe, writes report.json, exits 1 if any hole found
node run.mjs payments        # run one probe group
```

Exit code is non-zero when a vulnerability is confirmed, so it can gate a deploy.

## Scheduling ("persistent" use)

Run it from CI on every deploy to the test env, or as a cron. Because it exits
non-zero on a finding and writes `report.json`, wire it like any other gate. Keep
it pointed at a **non-public test deployment** until launch.
