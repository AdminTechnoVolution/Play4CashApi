/**
 * Halma (checkers) gateway authority: seat resolution from the persisted game + JWT player_id,
 * one move per turn, enforced jump chains and no free end_turn passes.
 */
import { Logger } from '@nestjs/common';
import { Types } from 'mongoose';
import { HalmaGateway } from './halma.gateway';
import { HalmaBoard, P1_NORMAL, P2_NORMAL } from './halma-game.logic';

const emptyBoard = (): HalmaBoard => Array.from({ length: 8 }, () => Array(8).fill(0));

type Emitted = { success: boolean; data?: any; messages?: string[] };

function setup(board: HalmaBoard, overrides: Record<string, unknown> = {}) {
  const roomId = new Types.ObjectId();
  const p1 = new Types.ObjectId();
  const p2 = new Types.ObjectId();
  const game: any = {
    room_id: roomId,
    player1_id: p1,
    player2_id: p2,
    board,
    current_player: 1,
    pending_captures: [],
    must_end_turn: false,
    jumping_piece: null,
    turn_start_time: new Date(),
    markModified: jest.fn(),
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  const room: any = {
    _id: roomId,
    status: 'started',
    players: [{ playerId: p1, moves: [] }, { playerId: p2, moves: [] }],
    game_id: { _id: new Types.ObjectId() },
    bet_amount: 10,
    house_edge: 0,
  };

  const gateway = Object.create(HalmaGateway.prototype) as any;
  gateway.logger = new Logger('HalmaGatewaySpec');
  jest.spyOn(gateway.logger, 'log').mockImplementation(() => undefined);
  jest.spyOn(gateway.logger, 'warn').mockImplementation(() => undefined);
  gateway.halmaModel = { findOne: jest.fn().mockResolvedValue(game) };
  gateway.roomModel = {
    findById: jest.fn().mockResolvedValue(room),
    updateOne: jest.fn().mockResolvedValue({}),
  };
  gateway.server = { in: jest.fn(() => ({ fetchSockets: jest.fn().mockResolvedValue([]) })) };
  gateway.i18n = { translate: (key: string) => key };
  gateway.redis = { incr: jest.fn().mockResolvedValue(1), expire: jest.fn().mockResolvedValue(1) };
  gateway.turnDeadlines = { schedule: jest.fn().mockResolvedValue(undefined), cancel: jest.fn() };
  gateway.webPush = { notifyYourTurn: jest.fn() };
  gateway.getCachedUsername = jest.fn().mockResolvedValue('user');

  const makeClient = (playerId: Types.ObjectId, data: Record<string, unknown> = {}) => {
    const emitted: Emitted[] = [];
    const client: any = {
      id: `sock-${playerId.toString()}-${Math.random()}`,
      handshake: { query: {} },
      data: { player_id: playerId.toString(), ...data },
      emit: jest.fn((_event: string, payload: Emitted) => { emitted.push(payload); }),
    };
    return { client, emitted };
  };

  return { gateway, game, room, roomId: roomId.toString(), p1, p2, makeClient };
}

const move = (room_id: string, from: [number, number], to: [number, number]) => ({ room_id, move: { from, to } });

describe('HalmaGateway authority', () => {
  const prevReliable = process.env.RELIABLE_COMMANDS_ENABLED;
  beforeAll(() => { process.env.RELIABLE_COMMANDS_ENABLED = 'false'; });
  afterAll(() => { process.env.RELIABLE_COMMANDS_ENABLED = prevReliable; });
  // startTimer arms a local 30 s turn timeout when reliable commands are off.
  beforeEach(() => { jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] }); });
  afterEach(() => { jest.clearAllTimers(); jest.useRealTimers(); });

  it('a fresh socket for player 2 that skipped join cannot act as player 1', async () => {
    const b = emptyBoard();
    b[2][1] = P1_NORMAL;
    b[5][2] = P2_NORMAL;
    const { gateway, game, roomId, p2, makeClient } = setup(b);
    const { client, emitted } = makeClient(p2); // no playerNum on socket.data

    await gateway.handleMove(client, move(roomId, [2, 1], [3, 0]));
    expect(emitted[0].success).toBe(false);
    expect(emitted[0].messages).toEqual(['ws.games.notYourTurn']);
    expect(game.board[2][1]).toBe(P1_NORMAL);
    expect(game.save).not.toHaveBeenCalled();

    // Even a forged socket.data.playerNum is ignored.
    const forged = makeClient(p2, { playerNum: 1 });
    await gateway.handleMove(forged.client, move(roomId, [2, 1], [3, 0]));
    expect(forged.emitted[0].success).toBe(false);
    expect(game.save).not.toHaveBeenCalled();

    game.must_end_turn = true;
    await gateway.handleEndTurn(forged.client, { room_id: roomId });
    expect(game.current_player).toBe(1);
    expect(game.save).not.toHaveBeenCalled();
  });

  it('rejects users that are not seated in the game', async () => {
    const b = emptyBoard();
    b[2][1] = P1_NORMAL;
    const { gateway, game, roomId, makeClient } = setup(b);
    const { client, emitted } = makeClient(new Types.ObjectId());
    await gateway.handleMove(client, move(roomId, [2, 1], [3, 0]));
    expect(emitted[0]).toMatchObject({ success: false, messages: ['ws.games.notInRoom'] });
    expect(game.save).not.toHaveBeenCalled();
  });

  it('a no-join socket resolves its real seat (player 1) from the JWT player_id', async () => {
    const b = emptyBoard();
    b[2][1] = P1_NORMAL;
    const { gateway, game, roomId, p1, makeClient } = setup(b);
    const { client, emitted } = makeClient(p1);
    await gateway.handleMove(client, move(roomId, [2, 1], [3, 0]));
    expect(emitted[0].success).toBe(true);
    expect(game.board[3][0]).toBe(P1_NORMAL);
  });

  it('rejects a second move after a simple step (must end turn)', async () => {
    const b = emptyBoard();
    b[2][1] = P1_NORMAL;
    b[2][3] = P1_NORMAL;
    const { gateway, game, roomId, p1, makeClient } = setup(b);
    const { client, emitted } = makeClient(p1);

    await gateway.handleMove(client, move(roomId, [2, 1], [3, 0]));
    expect(emitted[0]).toMatchObject({ success: true, data: { mustEndTurn: true } });
    expect(game.must_end_turn).toBe(true);
    expect(game.save).toHaveBeenCalledTimes(1);

    await gateway.handleMove(client, move(roomId, [2, 3], [3, 4]));
    expect(emitted[1].success).toBe(false);
    expect(emitted[1].data).toMatchObject({ yourTurn: true, mustEndTurn: true });
    expect(game.board[2][3]).toBe(P1_NORMAL);
    expect(game.board[3][4]).toBe(0);
    expect(game.save).toHaveBeenCalledTimes(1);
  });

  it('rejects end_turn before any move (no free pass)', async () => {
    const b = emptyBoard();
    b[2][1] = P1_NORMAL;
    b[5][2] = P2_NORMAL;
    const { gateway, game, roomId, p1, makeClient } = setup(b);
    const { client, emitted } = makeClient(p1);
    await gateway.handleEndTurn(client, { room_id: roomId });
    expect(emitted[0].success).toBe(false);
    expect(game.current_player).toBe(1);
    expect(game.save).not.toHaveBeenCalled();

    await gateway.handleMove(client, move(roomId, [2, 1], [3, 0]));
    await gateway.handleEndTurn(client, { room_id: roomId });
    expect(game.current_player).toBe(2);
    expect(game.must_end_turn).toBe(false);
  });

  it('a jump chain must continue with the same piece and cannot step', async () => {
    const b = emptyBoard();
    b[2][1] = P1_NORMAL; // jumper
    b[3][2] = P2_NORMAL; // first capture
    b[5][4] = P2_NORMAL; // second capture available from (4,3)
    b[2][5] = P1_NORMAL; // another P1 piece
    b[3][6] = P2_NORMAL; // capturable by the other piece
    b[7][0] = P2_NORMAL; // keeps P2 alive so end_turn does not finish the match
    const { gateway, game, roomId, p1, makeClient } = setup(b);
    const { client, emitted } = makeClient(p1);

    await gateway.handleMove(client, move(roomId, [2, 1], [4, 3]));
    expect(emitted[0]).toMatchObject({ success: true, data: { continuingJump: true, jumpingPiece: { row: 4, col: 3 } } });
    expect(game.jumping_piece).toEqual({ row: 4, col: 3 });
    expect(game.pending_captures).toEqual([[3, 2]]);

    // Another piece cannot jump mid-chain.
    await gateway.handleMove(client, move(roomId, [2, 5], [4, 7]));
    expect(emitted[1].success).toBe(false);
    expect(emitted[1].data).toMatchObject({ continuingJump: true, jumpingPiece: { row: 4, col: 3 } });
    // The chain piece cannot make a simple step.
    await gateway.handleMove(client, move(roomId, [4, 3], [3, 4]));
    expect(emitted[2].success).toBe(false);
    // It cannot jump back over the piece already pending capture.
    await gateway.handleMove(client, move(roomId, [4, 3], [2, 1]));
    expect(emitted[3].success).toBe(false);
    expect(game.save).toHaveBeenCalledTimes(1);

    // Continuing with the same piece is accepted and ends the chain.
    await gateway.handleMove(client, move(roomId, [4, 3], [6, 5]));
    expect(emitted[4]).toMatchObject({ success: true, data: { mustEndTurn: true } });
    expect(game.jumping_piece).toBeNull();
    expect(game.pending_captures).toEqual([[3, 2], [5, 4]]);

    await gateway.handleEndTurn(client, { room_id: roomId });
    expect(game.board[3][2]).toBe(0);
    expect(game.board[5][4]).toBe(0);
    expect(game.jumping_piece).toBeNull();
    expect(game.current_player).toBe(2);
  });

  it('allows stopping a jump chain with end_turn (PWA shows the button mid-chain)', async () => {
    const b = emptyBoard();
    b[2][1] = P1_NORMAL;
    b[3][2] = P2_NORMAL;
    b[5][4] = P2_NORMAL;
    const { gateway, game, roomId, p1, makeClient } = setup(b);
    const { client } = makeClient(p1);
    await gateway.handleMove(client, move(roomId, [2, 1], [4, 3]));
    expect(game.jumping_piece).toEqual({ row: 4, col: 3 });
    await gateway.handleEndTurn(client, { room_id: roomId });
    expect(game.current_player).toBe(2);
    expect(game.jumping_piece).toBeNull();
    expect(game.board[3][2]).toBe(0);
  });

  it('hopping over an own piece moves without capturing', async () => {
    const b = emptyBoard();
    b[2][1] = P1_NORMAL;
    b[3][2] = P1_NORMAL;
    b[7][0] = P2_NORMAL;
    const { gateway, game, roomId, p1, makeClient } = setup(b);
    const { client, emitted } = makeClient(p1);
    await gateway.handleMove(client, move(roomId, [2, 1], [4, 3]));
    expect(emitted[0].success).toBe(true);
    expect(game.board[4][3]).toBe(P1_NORMAL);
    expect(game.board[3][2]).toBe(P1_NORMAL);
    expect(game.pending_captures).toEqual([]);
  });

  it('rejects jumping with the opponent piece through the gateway', async () => {
    const b = emptyBoard();
    b[5][2] = P2_NORMAL;
    b[4][3] = P2_NORMAL;
    b[2][1] = P1_NORMAL;
    const { gateway, game, roomId, p1, makeClient } = setup(b);
    const { client, emitted } = makeClient(p1);
    await gateway.handleMove(client, move(roomId, [5, 2], [3, 4]));
    expect(emitted[0].success).toBe(false);
    expect(game.board[5][2]).toBe(P2_NORMAL);
    expect(game.pending_captures).toEqual([]);
  });

  it('rejects moves once the room is no longer started', async () => {
    const b = emptyBoard();
    b[2][1] = P1_NORMAL;
    const { gateway, game, room, roomId, p1, makeClient } = setup(b);
    room.status = 'finished';
    const { client, emitted } = makeClient(p1);
    await gateway.handleMove(client, move(roomId, [2, 1], [3, 0]));
    expect(emitted[0].success).toBe(false);
    expect(game.save).not.toHaveBeenCalled();
  });
});
