/**
 * Naval Battle turn ownership: only the persisted `current_shooter_id` may fire, the turn switches atomically,
 * resyncs never extend the durable deadline, and only the persisted shooter can lose on time.
 */
import { Types } from 'mongoose';
import { NavalBattleGateway, remainingTurnSeconds } from './naval-battle.gateway';

const p1 = new Types.ObjectId();
const p2 = new Types.ObjectId();
const P1 = p1.toString();
const P2 = p2.toString();
const roomId = new Types.ObjectId();
const ROOM = roomId.toString();

const fleet = [
  { type: 'destroyer', startRow: 0, startCol: 0, isHorizontal: true, cells: [[0, 0], [0, 1]] },
  { type: 'cruiser', startRow: 2, startCol: 0, isHorizontal: true, cells: [[2, 0], [2, 1], [2, 2]] },
];

function makeSocket(player_id: string, id: string) {
  return { id, data: { player_id, room_id: ROOM, isSpectator: false }, handshake: { query: {} },
    emit: jest.fn(), join: jest.fn(), to: jest.fn(() => ({ emit: jest.fn() })) } as any;
}
const lastPayload = (socket: any) => socket.emit.mock.calls.at(-1)?.[1];

function setup(opts: { shooter?: Types.ObjectId | null; deadline?: any; myShots?: number[][]; turnStart?: Date } = {}) {
  const room: any = {
    _id: roomId, status: 'started', game_id: { _id: new Types.ObjectId(), turn_timer_seconds: 30 },
    players: [{ playerId: p1, moves: [] }, { playerId: p2, moves: [] }], spectators: [],
    current_shooter_id: opts.shooter === undefined ? p1 : opts.shooter, bet_amount: 10, house_edge: 10,
    turn_start_time: opts.turnStart ?? new Date(), game_ready_at: new Date(),
  };
  const placements: any[] = [
    { _id: new Types.ObjectId(), player_id: p1, ships: fleet, shotsFired: [...(opts.myShots ?? [])], status: 'ready' },
    { _id: new Types.ObjectId(), player_id: p2, ships: fleet, shotsFired: [], status: 'ready' },
  ];
  let deadline = opts.deadline ?? null;

  const matchesRoom = (filter: any) => {
    if (filter.status && room.status !== filter.status) return false;
    if ('current_shooter_id' in filter && String(room.current_shooter_id ?? null) !== String(filter.current_shooter_id ?? null)) return false;
    if (filter.$or && !filter.$or.some((f: any) => String(room.current_shooter_id ?? null) === String(f.current_shooter_id ?? null))) return false;
    if (filter.turn_start_time && room.turn_start_time !== filter.turn_start_time) return false;
    return true;
  };
  const roomModel: any = {
    findById: jest.fn(() => ({ populate: () => Promise.resolve(room) })),
    // Synchronous match+apply: models MongoDB's atomic findOneAndUpdate.
    findOneAndUpdate: jest.fn((filter: any, update: any) => {
      if (!matchesRoom(filter)) return Promise.resolve(null);
      Object.assign(room, update.$set ?? {});
      return Promise.resolve(room);
    }),
    updateOne: jest.fn((filter: any, update: any) => {
      if (update.$push) {
        const p = room.players.find((x: any) => String(x.playerId) === String(filter['players.playerId']));
        p.moves.push(update.$push['players.$.moves']);
      } else if (matchesRoom(filter)) Object.assign(room, update.$set ?? {});
      return Promise.resolve({});
    }),
    db: { collection: jest.fn(() => ({ findOne: jest.fn(async () => deadline) })) },
  };
  const placementModel: any = {
    findOne: jest.fn(async (f: any) => placements.find(p => String(p.player_id) === String(f.player_id)) ?? null),
    findOneAndUpdate: jest.fn((filter: any, update: any) => {
      const p = placements.find(x => x._id === filter._id);
      if (!p || p.shotsFired.length !== filter.shotsFired.$size) return Promise.resolve(null);
      p.shotsFired.push(update.$push.shotsFired);
      return Promise.resolve(p);
    }),
  };
  const userModel: any = {
    findById: jest.fn((id: any) => ({ select: () => ({ lean: async () => ({ username: String(id) === P1 ? 'alice' : 'bob' }) }) })),
    findOneAndUpdate: jest.fn(async () => ({})), updateOne: jest.fn(async () => ({})),
  };
  const turnDeadlines: any = {
    schedule: jest.fn(async (_g: string, _r: string, player_id: string, ttl: number) => { deadline = { player_id, expires_at: new Date(Date.now() + ttl * 1000) }; }),
    cancel: jest.fn(async () => { deadline = null; }),
    registerHandler: jest.fn(),
  };
  const i18n: any = { translate: (key: string) => key };
  const redis: any = { get: jest.fn(async () => null), set: jest.fn(), del: jest.fn() };
  const roomsGateway: any = { broadcastRoomUpdate: jest.fn() };
  const gateway = new NavalBattleGateway(placementModel, roomModel, userModel, {} as any, roomsGateway, redis, i18n, {} as any, turnDeadlines);
  const s1 = makeSocket(P1, 'sock-1');
  const s2 = makeSocket(P2, 'sock-2');
  gateway.server = { in: jest.fn(() => ({ fetchSockets: async () => [s1, s2] })) } as any;
  return { gateway, room, placements, roomModel, placementModel, turnDeadlines, s1, s2, getDeadline: () => deadline };
}

describe('NavalBattleGateway turn ownership', () => {
  beforeEach(() => { jest.useFakeTimers(); delete process.env.RELIABLE_COMMANDS_ENABLED; });
  afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); });

  it('rejects a shot from the player who does not hold the turn', async () => {
    const t = setup({ shooter: p1 });
    await t.gateway.handleFire(t.s2, { room_id: ROOM, target: { row: 0, col: 0 } });
    expect(lastPayload(t.s2)).toEqual({ success: false, messages: ['ws.games.notYourTurn'] });
    expect(t.placements[1].shotsFired).toEqual([]);
    expect(t.roomModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(t.room.players[1].moves).toEqual([]);
  });

  it('a miss passes the turn to the opponent (persisted + durable deadline) and blocks a follow-up shot', async () => {
    const t = setup({ shooter: p1 });
    await t.gateway.handleFire(t.s1, { room_id: ROOM, target: { row: 9, col: 9 } });
    expect(lastPayload(t.s1)).toMatchObject({ success: true, data: { outcome: 'miss', yourTurn: false } });
    expect(lastPayload(t.s2)).toMatchObject({ success: true, data: { outcome: 'miss', yourTurn: true } });
    expect(String(t.room.current_shooter_id)).toBe(P2);
    expect(t.turnDeadlines.schedule).toHaveBeenLastCalledWith('naval-battle', ROOM, P2, 30);

    await t.gateway.handleFire(t.s1, { room_id: ROOM, target: { row: 9, col: 8 } });
    expect(lastPayload(t.s1)).toEqual({ success: false, messages: ['ws.games.notYourTurn'] });
    expect(t.placements[0].shotsFired).toEqual([[9, 9]]);
  });

  it('a hit keeps the turn with the shooter', async () => {
    const t = setup({ shooter: p1 });
    await t.gateway.handleFire(t.s1, { room_id: ROOM, target: { row: 2, col: 0 } });
    expect(lastPayload(t.s1)).toMatchObject({ success: true, data: { outcome: 'hit', yourTurn: true } });
    expect(lastPayload(t.s2)).toMatchObject({ data: { outcome: 'hit', yourTurn: false } });
    expect(String(t.room.current_shooter_id)).toBe(P1);
    expect(t.turnDeadlines.schedule).toHaveBeenLastCalledWith('naval-battle', ROOM, P1, 30);

    await t.gateway.handleFire(t.s1, { room_id: ROOM, target: { row: 2, col: 1 } });
    expect(lastPayload(t.s1)).toMatchObject({ success: true, data: { outcome: 'hit' } });
  });

  it('sinking a ship passes the turn (existing product rule)', async () => {
    const t = setup({ shooter: p1, myShots: [[0, 0]] });
    await t.gateway.handleFire(t.s1, { room_id: ROOM, target: { row: 0, col: 1 } });
    expect(lastPayload(t.s1)).toMatchObject({ data: { outcome: 'sunk', yourTurn: false } });
    expect(String(t.room.current_shooter_id)).toBe(P2);
  });

  it('two concurrent shots after a miss: only one is applied', async () => {
    const t = setup({ shooter: p1 });
    await Promise.all([
      t.gateway.handleFire(t.s1, { room_id: ROOM, target: { row: 9, col: 9 } }),
      t.gateway.handleFire(t.s1, { room_id: ROOM, target: { row: 8, col: 8 } }),
    ]);
    expect(t.placements[0].shotsFired).toHaveLength(1);
    expect(t.room.players[0].moves).toHaveLength(1);
    expect(String(t.room.current_shooter_id)).toBe(P2);
    const rejected = t.s1.emit.mock.calls.map((c: any[]) => c[1]).filter((p: any) => p.success === false);
    expect(rejected).toEqual([{ success: false, messages: ['ws.games.notYourTurn'] }]);
  });

  it('a scripted client cannot fire the whole board in a row', async () => {
    const t = setup({ shooter: p1 });
    for (let r = 5; r < 10; r++) for (let c = 0; c < 10; c++) {
      await t.gateway.handleFire(t.s1, { room_id: ROOM, target: { row: r, col: c } });
    }
    expect(t.placements[0].shotsFired).toEqual([[5, 0]]);
    expect(t.room.status).toBe('started');
  });

  it('get_state for the shooter does not reschedule an existing deadline', async () => {
    const expires = new Date(Date.now() + 7000);
    const t = setup({ shooter: p1, deadline: { player_id: P1, expires_at: expires } });
    for (let i = 0; i < 5; i++) await t.gateway.handleGetState(t.s1, { room_id: ROOM });
    expect(t.turnDeadlines.schedule).not.toHaveBeenCalled();
    expect(t.getDeadline().expires_at).toBe(expires);
    expect(lastPayload(t.s1)).toMatchObject({ success: true, data: { yourTurn: true, turnOf: 'alice', gameStarted: true } });
  });

  it('get_state for the waiting player reports the persisted shooter and never touches the deadline', async () => {
    const t = setup({ shooter: p2, deadline: { player_id: P2, expires_at: new Date(Date.now() + 9000) } });
    await t.gateway.handleGetState(t.s1, { room_id: ROOM });
    expect(lastPayload(t.s1)).toMatchObject({ data: { yourTurn: false, turnOf: 'bob' } });
    expect(t.turnDeadlines.schedule).not.toHaveBeenCalled();
  });

  it('get_state re-arms only the remaining time when the deadline was lost', async () => {
    const t = setup({ shooter: p1, turnStart: new Date(Date.now() - 20_000) });
    await t.gateway.handleGetState(t.s1, { room_id: ROOM });
    expect(t.turnDeadlines.schedule).toHaveBeenCalledWith('naval-battle', ROOM, P1, 10);
  });

  it('timeout of a stale deadline (not the persisted shooter) does not end the match', async () => {
    const t = setup({ shooter: p1, deadline: { player_id: P2, expires_at: new Date(Date.now() - 1000) } });
    await (t.gateway as any).executeNavalTurnTimeout(ROOM, P2);
    expect(t.room.status).toBe('started');
    expect(t.turnDeadlines.schedule).toHaveBeenCalledWith('naval-battle', ROOM, P1, expect.any(Number));
  });

  it('timeout of the persisted shooter awards the opponent', async () => {
    const t = setup({ shooter: p1, deadline: { player_id: P1, expires_at: new Date(Date.now() - 1000) } });
    await (t.gateway as any).executeNavalTurnTimeout(ROOM, P1);
    expect(t.room.status).toBe('finished');
    expect(String(t.room.winner)).toBe(P2);
    expect(t.room.winner_reason).toBe('timeout');
  });

  it('legacy rooms without current_shooter_id fall back to the deadline owner', async () => {
    const t = setup({ shooter: null, deadline: { player_id: P2, expires_at: new Date(Date.now() + 9000) } });
    await t.gateway.handleFire(t.s1, { room_id: ROOM, target: { row: 9, col: 9 } });
    expect(lastPayload(t.s1)).toEqual({ success: false, messages: ['ws.games.notYourTurn'] });
    await t.gateway.handleFire(t.s2, { room_id: ROOM, target: { row: 9, col: 9 } });
    expect(lastPayload(t.s2)).toMatchObject({ success: true, data: { outcome: 'miss' } });
    expect(String(t.room.current_shooter_id)).toBe(P1);
  });

  it('remainingTurnSeconds never grants more than the turn left (min 5 s)', () => {
    expect(remainingTurnSeconds({ turn_start_time: new Date(Date.now() - 12_000), game_id: { turn_timer_seconds: 30 } })).toBe(18);
    expect(remainingTurnSeconds({ turn_start_time: new Date(Date.now() - 60_000) })).toBe(5);
  });
});
