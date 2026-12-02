/**
 * Chess move authorization — exercises the real ChessGateway.handleMove with mocked models.
 *
 * Regression: the seat used to come from `client.data.playerNum || 1`, which is only set by
 * `join`. A black player (or any room member) could open a fresh socket, skip `join` and play
 * white's moves. The seat must be derived from the JWT player_id + game document every command.
 */
import { Types } from 'mongoose';
import { ChessGateway, resolveChessPlayerNum } from './chess.gateway';
import { applyMove, createInitialBoard, isValidPromotion, Board, COLORS, PIECES } from './chess-game.logic';

const p1 = new Types.ObjectId(); // white
const p2 = new Types.ObjectId(); // black
const stranger = new Types.ObjectId();
const roomId = new Types.ObjectId().toString();

function makeGame(board: Board = createInitialBoard(), currentPlayer: 1 | 2 = 1) {
  const game: any = {
    room_id: new Types.ObjectId(roomId),
    player1_id: p1,
    player2_id: p2,
    board,
    current_player: currentPlayer,
    castling_rights: { wK: true, wQ: true, bK: true, bQ: true },
    en_passant_target: null,
    history: [],
    turn_start_time: new Date(),
    markModified: jest.fn(),
    save: jest.fn().mockResolvedValue(undefined),
  };
  game.toObject = () => ({
    current_player: game.current_player,
    castling_rights: game.castling_rights,
    en_passant_target: game.en_passant_target,
    history: game.history,
  });
  return game;
}

function makeGateway(game: any, roomSockets: any[] = []) {
  const gateway = Object.create(ChessGateway.prototype) as any;
  const room: any = {
    _id: roomId,
    status: 'started',
    players: [{ playerId: p1 }, { playerId: p2 }],
    bet_amount: 10,
    house_edge: 0.1,
    game_id: { _id: new Types.ObjectId(), turn_timer_seconds: 30 },
    save: jest.fn().mockResolvedValue(undefined),
  };
  gateway.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  gateway.usernameCache = new Map([[p1.toString(), 'white'], [p2.toString(), 'black']]);
  gateway.i18n = { translate: (k: string) => k };
  gateway.chessGameModel = { findOne: jest.fn().mockResolvedValue(game) };
  gateway.roomModel = {
    findById: jest.fn(() => ({ populate: jest.fn().mockResolvedValue(room) })),
    updateOne: jest.fn().mockResolvedValue({}),
    exists: jest.fn(async () => (room.status === 'started' ? { _id: room._id } : null)),
  };
  gateway.userModel = { findById: jest.fn() };
  gateway.redis = { incr: jest.fn().mockResolvedValue(1), expire: jest.fn().mockResolvedValue(1) };
  gateway.server = { in: jest.fn(() => ({ fetchSockets: jest.fn().mockResolvedValue(roomSockets) })) };
  gateway.turnDeadlines = { schedule: jest.fn().mockResolvedValue(undefined), cancel: jest.fn() };
  gateway.webPush = { notifyYourTurn: jest.fn() };
  gateway.roomsGateway = { broadcastRoomUpdate: jest.fn() };
  // Avoid leaving a real 30 s turn timer open; assert on who gets the turn instead.
  gateway.startTimer = jest.fn();
  return { gateway: gateway as ChessGateway, room };
}

/** A socket that never sent `join`: no playerNum, no isSpectator, no room membership flags. */
function rawSocket(playerId: Types.ObjectId) {
  return { id: `sock-${playerId}`, data: { player_id: playerId.toString() }, handshake: { query: {} }, emit: jest.fn() } as any;
}

const lastEmit = (client: any) => client.emit.mock.calls[client.emit.mock.calls.length - 1]?.[1];

describe('ChessGateway.handleMove seat authorization', () => {
  const OLD_ENV = process.env.RELIABLE_COMMANDS_ENABLED;
  beforeAll(() => { delete process.env.RELIABLE_COMMANDS_ENABLED; });
  afterAll(() => { if (OLD_ENV !== undefined) process.env.RELIABLE_COMMANDS_ENABLED = OLD_ENV; });

  it('resolveChessPlayerNum maps seats from the game document and never defaults to white', () => {
    const game = { player1_id: p1, player2_id: p2 };
    expect(resolveChessPlayerNum(p1.toString(), game)).toBe(1);
    expect(resolveChessPlayerNum(p2.toString(), game)).toBe(2);
    expect(resolveChessPlayerNum(stranger.toString(), game)).toBe(0);
    expect(resolveChessPlayerNum(undefined, game)).toBe(0);
    expect(resolveChessPlayerNum(p1.toString(), null)).toBe(0);
  });

  it('black on a fresh socket (no join) cannot move a white piece on white\'s turn', async () => {
    const game = makeGame();
    const { gateway } = makeGateway(game);
    const client = rawSocket(p2);

    await gateway.handleMove(client, { room_id: roomId, from: { row: 6, col: 4 }, to: { row: 4, col: 4 } });

    expect(lastEmit(client)).toMatchObject({ success: false, messages: ['ws.games.notYourTurn'] });
    expect(game.save).not.toHaveBeenCalled();
    expect(game.board[6][4]).toEqual({ type: PIECES.PAWN, color: COLORS.WHITE });
    expect(game.current_player).toBe(1);
  });

  it('a forged client.data.playerNum does not override the authoritative seat', async () => {
    const game = makeGame();
    const { gateway } = makeGateway(game);
    const client = rawSocket(p2);
    client.data.playerNum = 1;

    await gateway.handleMove(client, { room_id: roomId, from: { row: 6, col: 4 }, to: { row: 4, col: 4 } });

    expect(lastEmit(client)).toMatchObject({ success: false, messages: ['ws.games.notYourTurn'] });
    expect(game.save).not.toHaveBeenCalled();
  });

  it('a non-seated user (spectator that skipped join / stranger) is rejected with notInRoom', async () => {
    const game = makeGame();
    const { gateway } = makeGateway(game);
    const client = rawSocket(stranger);

    await gateway.handleMove(client, { room_id: roomId, from: { row: 6, col: 4 }, to: { row: 4, col: 4 } });

    expect(lastEmit(client)).toMatchObject({ success: false, messages: ['ws.games.notInRoom'] });
    expect(game.save).not.toHaveBeenCalled();
  });

  it('a socket without player_id is rejected', async () => {
    const game = makeGame();
    const { gateway } = makeGateway(game);
    const client = { id: 'anon', data: {}, handshake: { query: {} }, emit: jest.fn() } as any;

    await gateway.handleMove(client, { room_id: roomId, from: { row: 6, col: 4 }, to: { row: 4, col: 4 } });

    expect(lastEmit(client)).toMatchObject({ success: false, messages: ['ws.games.notInRoom'] });
    expect(game.save).not.toHaveBeenCalled();
  });

  it('white on a fresh socket (no join) can still make a normal move; black opponent gets the turn', async () => {
    const game = makeGame();
    const blackSocket = { id: 'black-sock', data: { player_id: p2.toString(), playerNum: 2 }, handshake: { query: {} }, emit: jest.fn() } as any;
    const { gateway } = makeGateway(game, [blackSocket]);
    const client = rawSocket(p1);

    await gateway.handleMove(client, { room_id: roomId, from: { row: 6, col: 4 }, to: { row: 4, col: 4 } });

    expect(game.save).toHaveBeenCalled();
    expect(game.board[4][4]).toEqual({ type: PIECES.PAWN, color: COLORS.WHITE });
    expect(game.board[6][4]).toBeNull();
    expect(game.current_player).toBe(2);
    expect(lastEmit(blackSocket)).toMatchObject({ success: true, data: { yourTurn: true, playingWhite: false } });
    expect((gateway as any).startTimer).toHaveBeenCalledWith(blackSocket, roomId, 30);
  });

  it('black can move on black\'s turn', async () => {
    const game = makeGame(createInitialBoard(), 2);
    const { gateway } = makeGateway(game);
    const client = rawSocket(p2);

    await gateway.handleMove(client, { room_id: roomId, from: { row: 1, col: 4 }, to: { row: 3, col: 4 } });

    expect(game.save).toHaveBeenCalled();
    expect(game.board[3][4]).toEqual({ type: PIECES.PAWN, color: COLORS.BLACK });
    expect(game.current_player).toBe(1);
  });

  it('rejects out-of-range / malformed squares without touching the board', async () => {
    const game = makeGame();
    const { gateway } = makeGateway(game);
    const client = rawSocket(p1);

    await gateway.handleMove(client, { room_id: roomId, from: { row: 99, col: 4 }, to: { row: 4, col: 4 } });

    expect(lastEmit(client)).toMatchObject({ success: false, messages: ['ws.games.invalidMove'] });
    expect(game.save).not.toHaveBeenCalled();
  });
});

describe('Chess promotion validation', () => {
  /** White pawn on a7 (row 1, col 0) ready to promote on a8; kings far apart. */
  function promotionBoard(): Board {
    const b: Board = Array(8).fill(null).map(() => Array(8).fill(null));
    b[1][0] = { type: PIECES.PAWN, color: COLORS.WHITE };
    b[7][4] = { type: PIECES.KING, color: COLORS.WHITE };
    b[0][7] = { type: PIECES.KING, color: COLORS.BLACK };
    return b;
  }

  it('isValidPromotion accepts q/r/b/n or absent and rejects everything else', () => {
    for (const ok of [undefined, null, '', 'q', 'r', 'b', 'n']) expect(isValidPromotion(ok)).toBe(true);
    for (const bad of ['k', 'p', 'Q', 'x', 'queen', 1, {}, ['q']]) expect(isValidPromotion(bad)).toBe(false);
  });

  it.each(['k', 'p', 'zz', { type: 'k' }])('gateway rejects promotion=%p and leaves the board unchanged', async (promotion) => {
    const game = makeGame(promotionBoard(), 1);
    const { gateway } = makeGateway(game);
    const client = rawSocket(p1);

    await gateway.handleMove(client, { room_id: roomId, from: { row: 1, col: 0 }, to: { row: 0, col: 0 }, promotion });

    expect(lastEmit(client)).toMatchObject({ success: false, messages: ['ws.games.invalidMove'] });
    expect(game.save).not.toHaveBeenCalled();
    expect(game.board[1][0]).toEqual({ type: PIECES.PAWN, color: COLORS.WHITE });
  });

  it('gateway accepts a valid underpromotion to knight', async () => {
    const game = makeGame(promotionBoard(), 1);
    const { gateway } = makeGateway(game);
    const client = rawSocket(p1);

    await gateway.handleMove(client, { room_id: roomId, from: { row: 1, col: 0 }, to: { row: 0, col: 0 }, promotion: 'n' });

    expect(game.save).toHaveBeenCalled();
    expect(game.board[0][0]).toEqual({ type: PIECES.KNIGHT, color: COLORS.WHITE });
  });

  it('applyMove never writes an invalid promotion piece into the board (defaults to queen)', () => {
    const state = { current_player: 1 as const, castling_rights: { wK: false, wQ: false, bK: false, bQ: false }, en_passant_target: null };
    const move: any = { from: { row: 1, col: 0 }, to: { row: 0, col: 0 }, promotion: 'k' };
    const { nextBoard } = applyMove(move, promotionBoard(), state);
    expect(nextBoard[0][0]).toEqual({ type: PIECES.QUEEN, color: COLORS.WHITE });
  });
});
