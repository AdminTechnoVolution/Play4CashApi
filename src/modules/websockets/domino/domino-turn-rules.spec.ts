import { Types } from 'mongoose';
import { DominoGateway } from './domino.gateway';
import { canDraw, canPass, isValidSide, isValidTilePayload, normalizeOpenEnds } from './domino-game.logic';

type Tile = [number, number];

interface Setup {
  hand: Tile[];
  otherHand?: Tile[];
  boneyard?: Tile[];
  openEnds?: { left?: number; right?: number } | undefined;
  consecutivePasses?: number;
}

function buildGateway(setup: Setup) {
  const roomId = new Types.ObjectId();
  const p1 = new Types.ObjectId();
  const p2 = new Types.ObjectId();
  const game: any = {
    room_id: roomId,
    player_ids: [p1, p2],
    hands: new Map<string, Tile[]>([
      [p1.toString(), setup.hand],
      [p2.toString(), setup.otherHand ?? [[6, 6]]],
    ]),
    board: setup.openEnds?.left !== undefined ? [[setup.openEnds.left, setup.openEnds.right]] : [],
    boneyard: setup.boneyard ?? [],
    open_ends: setup.openEnds,
    current_player_index: 0,
    consecutive_passes: setup.consecutivePasses ?? 0,
    eliminated_players: [],
    status: 'active',
    markModified: jest.fn(),
    save: jest.fn().mockResolvedValue(undefined),
  };
  const room: any = {
    _id: roomId,
    status: 'started',
    bet_amount: 10,
    house_edge: 0,
    players: [{ playerId: p1 }, { playerId: p2 }],
    game_id: new Types.ObjectId(),
    save: jest.fn().mockResolvedValue(undefined),
  };
  const dominoModel = { findOne: jest.fn().mockResolvedValue(game) };
  const roomModel = {
    findById: jest.fn().mockResolvedValue(room),
    updateOne: jest.fn().mockResolvedValue({}),
  };
  const userModel = {
    updateOne: jest.fn().mockResolvedValue({}),
    findById: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve({ username: 'u' }) }) })),
  };
  const gateway = new DominoGateway(
    dominoModel as any,
    roomModel as any,
    userModel as any,
    {} as any,
    { broadcastRoomUpdate: jest.fn() } as any,
    {} as any,
    { translate: jest.fn((key: string) => key) } as any,
    {} as any,
    { schedule: jest.fn() } as any,
  );
  gateway.server = {
    in: jest.fn(() => ({ fetchSockets: jest.fn().mockResolvedValue([]) })),
    to: jest.fn(() => ({ emit: jest.fn() })),
  } as any;
  const client: any = {
    id: 'sock-1',
    data: { player_id: p1.toString(), room_id: roomId.toString(), isSpectator: false },
    handshake: { query: { lang: 'en' } },
    emit: jest.fn(),
  };
  return { gateway, client, game, room, roomId, userModel };
}

const lastMessage = (client: any) => {
  const calls = client.emit.mock.calls.filter((c: any[]) => c[0] === 'domino');
  return calls[calls.length - 1]?.[1];
};

describe('Domino turn rules (pass / draw / move validation)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  describe('pure helpers', () => {
    it('canPass requires no playable tile and an empty boneyard', () => {
      expect(canPass([[1, 2]], { left: 2, right: 5 }, 0)).toEqual({ allowed: false, reason: 'has_playable_tile' });
      expect(canPass([[1, 3]], { left: 2, right: 5 }, 4)).toEqual({ allowed: false, reason: 'boneyard_not_empty' });
      expect(canPass([[1, 3]], { left: 2, right: 5 }, 0)).toEqual({ allowed: true });
    });

    it('treats an empty board as "every tile is playable"', () => {
      expect(canPass([[0, 1]], normalizeOpenEnds(undefined), 0).allowed).toBe(false);
      expect(canPass([[0, 1]], normalizeOpenEnds({} as any), 0).allowed).toBe(false);
      expect(canPass([[0, 1]], normalizeOpenEnds({ left: null, right: null } as any), 0).allowed).toBe(false);
      expect(canDraw([[0, 1]], normalizeOpenEnds(undefined), 5).allowed).toBe(false);
    });

    it('canDraw requires a non-empty boneyard and no playable tile', () => {
      expect(canDraw([[1, 3]], { left: 2, right: 5 }, 0)).toEqual({ allowed: false, reason: 'boneyard_empty' });
      expect(canDraw([[5, 3]], { left: 2, right: 5 }, 3)).toEqual({ allowed: false, reason: 'has_playable_tile' });
      expect(canDraw([[1, 3]], { left: 2, right: 5 }, 3)).toEqual({ allowed: true });
    });

    it('validates tile and side payloads', () => {
      expect(isValidTilePayload([0, 6])).toBe(true);
      expect(isValidTilePayload([7, 1])).toBe(false);
      expect(isValidTilePayload([-1, 1])).toBe(false);
      expect(isValidTilePayload([1.5, 1])).toBe(false);
      expect(isValidTilePayload(['1', 1])).toBe(false);
      expect(isValidTilePayload([1, 1, 1])).toBe(false);
      expect(isValidTilePayload(null)).toBe(false);
      expect(isValidSide('left')).toBe(true);
      expect(isValidSide('right')).toBe(true);
      expect(isValidSide('top')).toBe(false);
    });
  });

  describe('handlePass', () => {
    it('rejects a pass when the player holds a playable tile', async () => {
      const { gateway, client, game, roomId } = buildGateway({
        hand: [[2, 4]],
        openEnds: { left: 2, right: 5 },
        boneyard: [],
      });
      await gateway.handlePass(client, { room_id: roomId.toString() });
      expect(lastMessage(client)).toEqual({ success: false, messages: ['ws.domino.cannotPassHasMove'] });
      expect(game.consecutive_passes).toBe(0);
      expect(game.current_player_index).toBe(0);
      expect(game.save).not.toHaveBeenCalled();
    });

    it('rejects a pass on an empty board (first move of the round)', async () => {
      const { gateway, client, game, roomId } = buildGateway({ hand: [[0, 1]], openEnds: undefined, boneyard: [] });
      await gateway.handlePass(client, { room_id: roomId.toString() });
      expect(lastMessage(client)).toEqual({ success: false, messages: ['ws.domino.cannotPassHasMove'] });
      expect(game.save).not.toHaveBeenCalled();
    });

    it('rejects a pass when the boneyard is not empty', async () => {
      const { gateway, client, game, roomId } = buildGateway({
        hand: [[1, 3]],
        openEnds: { left: 2, right: 5 },
        boneyard: [[0, 0]],
      });
      await gateway.handlePass(client, { room_id: roomId.toString() });
      expect(lastMessage(client)).toEqual({ success: false, messages: ['ws.domino.cannotPassBoneyardNotEmpty'] });
      expect(game.consecutive_passes).toBe(0);
      expect(game.save).not.toHaveBeenCalled();
    });

    it('rejects a pass from a player whose turn it is not', async () => {
      const { gateway, client, game, roomId } = buildGateway({ hand: [[1, 3]], openEnds: { left: 2, right: 5 } });
      game.current_player_index = 1;
      await expect(gateway.handlePass(client, { room_id: roomId.toString() })).rejects.toThrow('Not your turn');
      expect(game.consecutive_passes).toBe(0);
    });

    it('allows a pass when genuinely blocked (no playable tile, empty boneyard)', async () => {
      const { gateway, client, game, roomId } = buildGateway({
        hand: [[1, 3]],
        openEnds: { left: 2, right: 5 },
        boneyard: [],
      });
      await gateway.handlePass(client, { room_id: roomId.toString() });
      expect(game.consecutive_passes).toBe(1);
      expect(game.current_player_index).toBe(1);
      expect(game.save).toHaveBeenCalled();
      expect(client.emit).not.toHaveBeenCalledWith('domino', expect.objectContaining({ success: false }));
    });

    it('a legitimate blocked pass by every player still ends the game as blocked_game', async () => {
      const { gateway, client, game, room, roomId, userModel } = buildGateway({
        hand: [[1, 3]],
        otherHand: [[6, 6]],
        openEnds: { left: 2, right: 5 },
        boneyard: [],
        consecutivePasses: 1,
      });
      await gateway.handlePass(client, { room_id: roomId.toString() });
      expect(game.consecutive_passes).toBe(2);
      expect(room.status).toBe('finished');
      expect(room.winner_reason).toBe('blocked_game');
      expect(room.winner.toString()).toBe(client.data.player_id);
      expect(userModel.updateOne).toHaveBeenCalled();
    });
  });

  describe('handleDraw', () => {
    it('rejects a draw when the player holds a playable tile', async () => {
      const { gateway, client, game, roomId } = buildGateway({
        hand: [[5, 1]],
        openEnds: { left: 2, right: 5 },
        boneyard: [[0, 0], [3, 3]],
      });
      await gateway.handleDraw(client, { room_id: roomId.toString() });
      expect(lastMessage(client)).toEqual({ success: false, messages: ['ws.domino.cannotDrawHasMove'] });
      expect(game.boneyard).toHaveLength(2);
      expect(game.hands.get(client.data.player_id)).toHaveLength(1);
      expect(game.save).not.toHaveBeenCalled();
    });

    it('rejects a draw on an empty board', async () => {
      const { gateway, client, game, roomId } = buildGateway({ hand: [[0, 1]], openEnds: undefined, boneyard: [[3, 3]] });
      await gateway.handleDraw(client, { room_id: roomId.toString() });
      expect(lastMessage(client)).toEqual({ success: false, messages: ['ws.domino.cannotDrawHasMove'] });
      expect(game.save).not.toHaveBeenCalled();
    });

    it('rejects a draw when the boneyard is empty', async () => {
      const { gateway, client, game, roomId } = buildGateway({ hand: [[1, 3]], openEnds: { left: 2, right: 5 }, boneyard: [] });
      await gateway.handleDraw(client, { room_id: roomId.toString() });
      expect(lastMessage(client)).toEqual({ success: false, messages: ['ws.domino.boneyardEmpty'] });
      expect(game.save).not.toHaveBeenCalled();
    });

    it('allows a draw when the player has no playable tile', async () => {
      const { gateway, client, game, roomId } = buildGateway({
        hand: [[1, 3]],
        openEnds: { left: 2, right: 5 },
        boneyard: [[0, 0], [4, 4]],
      });
      await gateway.handleDraw(client, { room_id: roomId.toString() });
      expect(game.boneyard).toHaveLength(1);
      expect(game.hands.get(client.data.player_id)).toEqual([[1, 3], [4, 4]]);
      expect(game.save).toHaveBeenCalled();
    });
  });

  describe('handleMove payload validation', () => {
    it.each([
      [{ tile: [7, 1], side: 'left' }],
      [{ tile: [1.5, 1], side: 'left' }],
      [{ tile: ['2', 1], side: 'left' }],
      [{ tile: [2, 1, 3], side: 'left' }],
      [{ tile: [2, 1], side: 'up' }],
    ])('rejects malformed payload %j without touching the game', async (bad) => {
      const { gateway, client, game, roomId } = buildGateway({ hand: [[2, 1]], openEnds: { left: 2, right: 5 } });
      const dominoModel = (gateway as any).dominoModel;
      await gateway.handleMove(client, { room_id: roomId.toString(), ...(bad as any) });
      expect(lastMessage(client)).toEqual({ success: false, messages: ['ws.games.invalidMove'] });
      expect(dominoModel.findOne).not.toHaveBeenCalled();
      expect(game.save).not.toHaveBeenCalled();
    });
  });
});
