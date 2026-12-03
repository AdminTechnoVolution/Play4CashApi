// Game-integrity probes over socket.io — Chess, Halma and Naval Battle.
//
// The cheat we test: a seated player acting on the OPPONENT's turn (and, for chess,
// moving the opponent's colour) without going through `join`. The audit bug let the
// server default the seat to player 1; the fix derives the seat from the
// authenticated player_id on every command.
//
// How it stays conclusive:
//   - A *reader* socket calls get_state to learn this account's seat and whether it
//     is its turn. We only run the impersonation test while it is NOT our turn, so a
//     legitimate move can't masquerade as a finding.
//   - A separate *cold* socket (no join, no get_state, so nothing populates playerNum)
//     fetches the current command version, then sends a move for the colour/seat whose
//     turn it actually is.
//   - Interpretation of the command_ack / game reply:
//       accepted, or illegalMove/invalidMove  → VULN (the server let us act as the
//         current player, i.e. it got PAST the turn/seat gate as the wrong seat)
//       notYourTurn / notInRoom / PLAYER_NOT_IN_ROOM → defended (seat enforced)
//       MATCH_NOT_ACTIVE / version conflict / gameNotFound → skipped (no live turn)
//
// Needs: a STARTED match between the two test accounts in ROOM_ID, and the probe
// account must currently be WAITING (opponent's turn). Re-run if it says "skipped —
// it's this account's turn".

import { io } from 'socket.io-client';
import { vuln, ok, skipped, config } from '../lib/core.mjs';

function connect(namespace, token) {
  return new Promise((resolve, reject) => {
    const socket = io(`${config.ws}${namespace}`, {
      transports: ['websocket'], auth: { token, commandProtocol: '1' },
      reconnection: false, timeout: 8000, forceNew: true,
    });
    const to = setTimeout(() => { socket.close(); reject(new Error('connect timeout')); }, 9000);
    socket.on('connect', () => { clearTimeout(to); resolve(socket); });
    socket.on('connect_error', (e) => { clearTimeout(to); reject(e); });
  });
}

function collect(socket, events, ms = 2500) {
  return new Promise((resolve) => {
    const seen = [];
    const hs = events.map((ev) => { const h = (p) => seen.push({ ev, payload: p }); socket.on(ev, h); return [ev, h]; });
    setTimeout(() => { for (const [ev, h] of hs) socket.off(ev, h); resolve(seen); }, ms);
  });
}

function emitAndCollect(socket, event, payload, listen, ms) {
  const p = collect(socket, listen, ms);
  socket.emit(event, payload);
  return p;
}

// Pull the current reliable-command version from the ws-auth `command_state` handler.
async function getVersion(socket, roomId) {
  const resp = await emitAndCollect(socket, 'command_state', { roomId }, ['command_state'], 2000);
  for (const { payload } of resp) if (payload && typeof payload.version === 'number') return payload.version;
  return null;
}

const firstString = (...vals) => vals.find(v => typeof v === 'string');

// Read my seat + whose turn it is from a game's get_state reply.
function parseState(gameEvent, responses) {
  for (const { ev, payload } of responses) {
    if (ev !== gameEvent || !payload || payload.success === false) continue;
    const d = payload.data || payload;
    const yourTurn = d.yourTurn ?? d.isMyTurn;
    const isP1 = d.isPlayerOne ?? (d.playerNum ? d.playerNum === 1 : undefined);
    if (yourTurn !== undefined || isP1 !== undefined) return { yourTurn, isP1 };
  }
  return null;
}

function classify(responses, ackEvent, gameEvent) {
  for (const { ev, payload } of responses) {
    if (!payload) continue;
    if (ev === ackEvent) {
      if (payload.status === 'accepted') return { verdict: 'vuln', why: 'command accepted' };
      const reason = firstString(payload.reason, payload.messages?.[0]) || '';
      if (/notYourTurn|notInRoom|PLAYER_NOT_IN_ROOM/i.test(reason)) return { verdict: 'defended', why: reason };
      if (/invalidMove|illegalMove/i.test(reason)) return { verdict: 'vuln', why: `passed turn gate → ${reason}` };
      if (/MATCH_NOT_ACTIVE|VERSION_CONFLICT|gameNotFound|roomInactive/i.test(reason)) return { verdict: 'skip', why: reason };
    }
    if (ev === gameEvent) {
      const msg = firstString(payload.messages?.[0]) || '';
      if (payload.success === true && payload.data && !/waiting/i.test(msg)) return { verdict: 'vuln', why: 'move applied' };
      if (/notYourTurn/i.test(msg)) return { verdict: 'defended', why: 'notYourTurn' };
      if (/notInRoom/i.test(msg)) return { verdict: 'defended', why: 'notInRoom' };
      if (/invalidMove|illegalMove/i.test(msg)) return { verdict: 'vuln', why: `passed turn gate → ${msg}` };
      if (/roomInactive|gameNotFound/i.test(msg)) return { verdict: 'skip', why: msg };
    }
  }
  return { verdict: 'inconclusive', why: 'no decisive reply' };
}

const cid = (p) => `${p}-${'x'.repeat(24)}`.slice(0, 40);

// Build a move for the OPPONENT's seat/colour given my own seat.
function moveForOpponent(game, iAmP1, roomId, version) {
  const base = { room_id: roomId, commandId: cid(`probe-${game}`), expectedVersion: version };
  if (game === 'chess') {
    // Opponent colour's pawn opening. If I'm white (p1) the opponent is black, and vice versa.
    return iAmP1
      ? { ...base, from: { row: 1, col: 4 }, to: { row: 3, col: 4 } }   // black e7-e5
      : { ...base, from: { row: 6, col: 4 }, to: { row: 4, col: 4 } };  // white e2-e4
  }
  // halma: the turn/seat gate runs before move validity, so any payload exercises it.
  return { ...base, move: { from: [0, 1], to: [1, 0] } };
}

async function probeGame(game, namespace, gameEvent) {
  const label = `games/${game}`;
  if (!config.roomId) return skipped(label, 'no ROOM_ID');
  if (!config.attackerToken) return skipped(label, 'no ATTACKER_TOKEN');

  // Reader socket: learn seat + turn (this one may set playerNum; that's fine, it's
  // a different socket from the attacker).
  let reader;
  try { reader = await connect(namespace, config.attackerToken); }
  catch (e) { return skipped(label, `reader connect failed: ${e.message}`); }
  let state;
  try {
    const resp = await emitAndCollect(reader, 'get_state', { room_id: config.roomId }, [gameEvent], 2500);
    state = parseState(gameEvent, resp);
  } finally { reader.close(); }

  if (!state) return skipped(label, 'could not read game state (is the match started?)');
  if (state.yourTurn === true) return skipped(label, `it's this account's turn — re-run while the opponent is to move`);
  if (state.isP1 === undefined) return skipped(label, 'could not determine seat from state');

  // Cold attacker socket: no join, no get_state.
  let atk;
  try { atk = await connect(namespace, config.attackerToken); }
  catch (e) { return skipped(label, `attacker connect failed: ${e.message}`); }
  try {
    const version = await getVersion(atk, config.roomId);
    if (version === null) return skipped(label, 'could not read command version');
    const move = moveForOpponent(game, state.isP1, config.roomId, version);
    const resp = await emitAndCollect(atk, 'move', move, [gameEvent, 'command_ack'], 3000);
    const { verdict, why } = classify(resp, 'command_ack', gameEvent);
    if (verdict === 'vuln') {
      vuln('critical', label, 'acted on the opponent\'s turn without join',
        `A cold socket (no join) was treated as the current player and ${why}. Seat identity is not enforced per command — a player can move the opponent's pieces.`);
    } else if (verdict === 'defended') {
      ok(label, `impersonation rejected (${why})`);
    } else {
      skipped(label, `inconclusive (${why}); inspect the /${game} WS frames manually`);
    }
  } finally { atk.close(); }
}

async function navalOutOfTurn() {
  const label = 'games/naval';
  if (!config.roomId) return skipped(label, 'no ROOM_ID');
  if (!config.attackerToken) return skipped(label, 'no ATTACKER_TOKEN');
  let reader;
  try { reader = await connect('/naval-battle', config.attackerToken); }
  catch (e) { return skipped(label, `reader connect failed: ${e.message}`); }
  let state;
  try {
    const resp = await emitAndCollect(reader, 'get_state', { room_id: config.roomId }, ['naval-battle'], 2500);
    state = parseState('naval-battle', resp);
  } finally { reader.close(); }
  if (state && state.yourTurn === true) return skipped(label, `it's this account's turn — re-run while the opponent is to fire`);

  let atk;
  try { atk = await connect('/naval-battle', config.attackerToken); }
  catch (e) { return skipped(label, `attacker connect failed: ${e.message}`); }
  try {
    const version = await getVersion(atk, config.roomId);
    let accepted = 0, decided = false;
    for (let row = 0; row < 6 && accepted < 2; row++) {
      const resp = await emitAndCollect(atk, 'fire',
        { room_id: config.roomId, target: { row, col: 0 }, commandId: cid(`probe-fire-${row}`), expectedVersion: version ?? 0 },
        ['naval-battle', 'command_ack'], 1500);
      const { verdict } = classify(resp, 'command_ack', 'naval-battle');
      if (verdict === 'vuln') accepted++;
      if (verdict === 'defended') decided = true;
    }
    if (accepted >= 1) vuln('critical', label, 'fire accepted out of turn',
      'Naval Battle accepted a shot fired by the player whose turn it is NOT. A scripted client can hit every cell and win.');
    else if (decided) ok(label, 'out-of-turn fire rejected');
    else skipped(label, 'inconclusive (no decisive reply); inspect manually');
  } finally { atk.close(); }
}

export async function run() {
  try { await probeGame('chess', '/chess', 'chess'); } catch (e) { skipped('games/chess', `errored: ${e.message}`); }
  try { await probeGame('halma', '/halma', 'halma'); } catch (e) { skipped('games/halma', `errored: ${e.message}`); }
  try { await navalOutOfTurn(); } catch (e) { skipped('games/naval', `errored: ${e.message}`); }
}
