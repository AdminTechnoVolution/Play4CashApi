import { ReliableDisconnectAction, registerReliableDisconnectHandler } from '../../../common/reliable-commands/reliable-commands';
import { durableEmit, ReliableAction, ReliableInternalAction, ReliableReadAction } from '../../../common/reliable-commands/reliable-commands';
import { gameFinancialUpdate } from '../../payments/game-finance';
import {
  WebSocketGateway, WebSocketServer, SubscribeMessage,
  MessageBody, ConnectedSocket, OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit,
} from '@nestjs/websockets';
import { Inject, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { GracePeriodService } from '../../../common/grace-period/grace-period.service';
import { TurnDeadlineService } from '../../../common/turn-deadline/turn-deadline.service';
import { enrichGamePayload } from '../../../common/utils/game-state-version.util';
import { WebPushService } from '../../../common/web-push/web-push.service';
import { ConfigService } from '@nestjs/config';
import { Server, Socket } from 'socket.io';
import { Model, Types } from 'mongoose';
import { buildWebSocketCorsOptions } from '../../../common/cors/origin-policy';
import { applyWsAuth } from '../../../common/guards/ws-auth.middleware';
import { REDIS_CLIENT } from '../../../common/redis/redis.module';
import { RoomsGateway } from '../rooms/rooms.gateway';
import { ChessGame, ChessGameDocument } from './schemas/chess-game.schema';
import { I18nService } from '../../../common/i18n/i18n.service';
import { calculateWinnerSettlement, winnerDisplayedPrize, winnerBalanceUpdate } from '../../../common/utils/game-prize.util';
import { TournamentMatchService } from '../../tournament/services/tournament-match.service';
import {
  createInitialBoard,
  getLegalMoves,
  applyMove,
  getGameResult,
  isCheck,
  isCastlingLegal,
  isValidPromotion,
  COLORS,
  Board,
  GameState,
} from './chess-game.logic';
import {
  agentDebugLog,
  buildFinishedRoomSyncData,
  emitDbOpponentJoinedIfPresent,
  initialTurnDeadlineSeconds,
  scheduleWaitingRoomReconcile,
} from '../../../common/ws/waiting-room-sync.util';
import { acquireGameStartLease, publishGameStarted, releaseGameStartLease } from '../../../common/ws/game-start-coordinator';
import { recordGameAuditAction } from '../../../common/game-audit-evidence.util';

/**
 * Authoritative seat lookup: 1 (white) / 2 (black) from the game document's player ids,
 * 0 when `playerId` is not a seated player (spectator, stranger, missing id).
 * Never trust `socket.data.playerNum`: it is only set by `join`, and a client can skip `join`.
 */
export function resolveChessPlayerNum(
  playerId: unknown,
  game: { player1_id?: unknown; player2_id?: unknown } | null | undefined,
): 0 | 1 | 2 {
  if (!playerId || !game) return 0;
  const pid = String(playerId);
  if (game.player1_id && game.player1_id.toString() === pid) return 1;
  if (game.player2_id && game.player2_id.toString() === pid) return 2;
  return 0;
}

const toCoord = (v: any): any => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v);
const normalizeSquare = (sq: any): any =>
  sq && typeof sq === 'object' ? { row: toCoord(sq.row), col: toCoord(sq.col) } : sq;

const isBoardSquare = (sq: any): boolean =>
  !!sq && typeof sq === 'object' &&
  Number.isInteger(sq.row) && Number.isInteger(sq.col) &&
  sq.row >= 0 && sq.row < 8 && sq.col >= 0 && sq.col < 8;

// Timer map stored in-memory per pod (acceptable for single-instance deployments)
const turnTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearTimer(socketId: string) {
  const t = turnTimers.get(socketId);
  if (t) { clearTimeout(t); turnTimers.delete(socketId); }
}

@WebSocketGateway({ namespace: '/chess', cors: buildWebSocketCorsOptions() })
export class ChessGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect, OnModuleInit {
  @WebSocketServer() server: Server;
  private readonly logger = new Logger(ChessGateway.name);
  private usernameCache = new Map<string, string>();

  private async getCachedUsername(userId: string): Promise<string> {
    if (this.usernameCache.has(userId)) return this.usernameCache.get(userId)!;
    const user = await this.userModel.findById(userId).select('username').lean();
    const username = user?.username || 'Unknown';
    if (user) this.usernameCache.set(userId, username);
    return username;
  }

  private getLang(client: Socket): string {
    return (client.handshake?.query?.lang as string) || (client.data?.lang as string) || 'en';
  }

  constructor(
    @InjectModel(ChessGame.name) private readonly chessGameModel: Model<ChessGameDocument>,
    @InjectModel('Room') private readonly roomModel: Model<any>,
    @InjectModel('User') private readonly userModel: Model<any>,
    private readonly config: ConfigService,
    private readonly roomsGateway: RoomsGateway,
    @Inject(REDIS_CLIENT) private readonly redis: any,
    private readonly i18n: I18nService,
    private readonly grace: GracePeriodService,
    private readonly turnDeadlines: TurnDeadlineService,
    private readonly webPush: WebPushService,
    @Optional() private readonly tournamentMatchService?: TournamentMatchService,
  ) {}

  /** Phase B: register the forfeit handler with the distributed grace sweeper. */
  onModuleInit() {
    this.grace.registerHandler('chess', (playerId, roomId) => this.executeForfeit(roomId, playerId));
    this.turnDeadlines.registerHandler('chess', (_playerId, roomId) =>
      this.executeTurnTimeout(roomId),
    );
  }

  afterInit(server: Server) { applyWsAuth(server, this.config, this.redis);
    registerReliableDisconnectHandler((server as any).name, data => this.handleDisconnect({ id: data.id, data: data.data, handshake: { query: {} }, to: (room: string) => (server as any).to(room).except(`player:${data.data.player_id}`) } as unknown as Socket)); }

  /** Compute castling availability for a given player */
  private getCastlingAvailable(board: Board, state: GameState, playerNum: 1 | 2) {
    const playerState: GameState = { ...state, current_player: playerNum };
    return {
      kingSide: isCastlingLegal(board, playerState, 'K').legal,
      queenSide: isCastlingLegal(board, playerState, 'Q').legal,
    };
  }

  handleConnection(client: Socket) { this.logger.log(`[Chess] Connected: ${client.id}`); }

  @ReliableDisconnectAction()
  async handleDisconnect(client: Socket) {
    clearTimer(client.id);
    const { room_id, player_id } = client.data;
    if (!room_id || !player_id) return;

    const roomObjId = new Types.ObjectId(room_id);
    const playerObjId = new Types.ObjectId(player_id);

    const room = await this.roomModel.findOne({ _id: roomObjId, $or: [{ 'players.playerId': playerObjId }, { spectators: playerObjId }] });
    if (!room || room.status === 'finished') return;

    const isSpectator = room.spectators?.some((id: any) => id.toString() === player_id);
    if (isSpectator) {
      const updated = await this.roomModel.findOneAndUpdate({ _id: room_id }, { $pull: { spectators: playerObjId } }, { returnDocument: 'after' });
      durableEmit(client.to(room_id), 'chess', { success: true, data: { spectatorsCount: updated?.spectators?.length || 0 }, messages: [] });
      return;
    }

    if (room.status === 'waiting' || (room.status === 'started' && !room.game_ready_at)) {
      const updated = await this.roomModel.findOneAndUpdate(
        { _id: roomObjId, 'players.playerId': playerObjId },
        {
          $pull: { players: { playerId: playerObjId } },
          $set: { status: 'waiting', updated_at: new Date() },
          $unset: { started_at: 1, game_ready_at: 1, start_lock: 1, start_locked_at: 1 },
        },
        { returnDocument: 'after' },
      );
      if (!updated) return;
      const gameIdForLobby = (room.game_id as any)?._id?.toString() || room.game_id?.toString();
      if (updated.players.length === 0) {
        await this.roomModel.findOneAndDelete({ _id: room_id, players: { $size: 0 } });
        this.server.serverSideEmit?.('roomDeleted', { id: room_id });
        // Phase D: broadcast to lobby subscribers (rooms namespace) as well, not
        // just to chess-namespace peers.
        if (gameIdForLobby) this.roomsGateway.broadcastRoomUpdate(gameIdForLobby, 'roomDeleted', { id: room_id });
      } else {
        const sLang = this.getLang(client);
        durableEmit(client.to(room_id), 'chess', { success: true, messages: [this.i18n.translate('ws.games.opponentLeft', sLang)], data: { opponentLeft: true, waitingForOpponent: true } });
        // Phase D: refresh lobby player count.
        if (gameIdForLobby) {
          const populated = await this.roomModel
            .findById(roomObjId)
            .populate('game_id', '-created_at')
            .populate('players.playerId', 'username')
            .lean();
          if (populated) this.roomsGateway.broadcastRoomUpdate(gameIdForLobby, 'roomUpdated', populated);
        }
      }
      return;
    }

    if (room.status === 'started') {
      // Phase B: distributed grace via Mongo + sweep cron. The service clamps to
      // `MIN_GRACE_SECS` (30 s) so a disconnect at the tail end of a turn still gives
      // the mobile user the product-minimum window to reconnect.
      const game = await this.chessGameModel.findOne({ room_id: roomObjId });
      let remainingTurnSecs = 0;
      if (game) {
        const turnStart = game.turn_start_time?.getTime();
        const limit = (room.game_id?.turn_timer_seconds || 30) * 1000;
        if (turnStart) remainingTurnSecs = Math.ceil((limit - (Date.now() - turnStart)) / 1000);
      }
      const hasStartedPlay = room.players.some((player: any) => (player.moves?.length || 0) > 0);
      await this.grace.start('chess', player_id, room_id, hasStartedPlay ? 30 : 60);
    }
  }

  @ReliableInternalAction()
  private async executeForfeit(room_id: string, player_id: string) {
    const room = await this.roomModel.findOne({ _id: new Types.ObjectId(room_id), status: 'started' });
    if (!room) return;

    const winner_id = room.players.find((p: any) => p.playerId.toString() !== player_id.toString())?.playerId;
    if (!winner_id) return;

    room.status = 'finished' as any;
    room.winner = winner_id;
    room.winner_reason = 'forfeit';
    room.finished_at = new Date();
    await room.save();

    await this.tournamentMatchService?.tryCompleteFromFinishedRoom(
      room,
      winner_id.toString(),
      'forfeit',
    );

    const settlement = calculateWinnerSettlement(room.bet_amount, room.house_edge, room.players.length);
    await gameFinancialUpdate(this.userModel, 'findByIdAndUpdate', [winner_id, winnerBalanceUpdate(settlement)], room_id);

    const winnerUsername = await this.getCachedUsername(winner_id.toString());
    const sockets = await this.server.in(room_id).fetchSockets();
    for (const s of sockets) {
      const sIsSpectator = (s as any).data.isSpectator || false;
      const sLang = this.getLang(s as unknown as Socket);
      durableEmit((s as unknown as Socket), 'chess', {
        success: false,
        messages: sIsSpectator ? [this.i18n.translate('ws.games.winsForfeit', sLang, { username: winnerUsername })] : [this.i18n.translate('ws.games.playerDisconnected', sLang)],
        data: { outcome: 'opponent_disconnected', gameEnded: true, winner: sIsSpectator ? winnerUsername : winner_id, isSpectator: sIsSpectator }
      });
    }
    const gameId = (room.game_id as any)?._id?.toString() || room.game_id?.toString();
    if (gameId) this.roomsGateway.broadcastRoomUpdate(gameId, 'roomDeleted', { id: room_id });
  }

  @SubscribeMessage('join')
  @ReliableReadAction()
  async handleJoin(@ConnectedSocket() client: Socket, @MessageBody() payload: { room_id: string }) {
    const lang = this.getLang(client);
    const player_id = client.data.player_id;

    const room_id = payload?.room_id;
    // Phase B: cancel any open disconnect grace via the distributed service.
    await this.grace.cancel('chess', player_id);

    if (!room_id) return durableEmit(client, 'chess', { success: false, messages: [this.i18n.translate('ws.invalidMessageFormat', lang)] });
    
    const room = await this.roomModel.findById(room_id).populate('game_id', 'turn_timer_seconds');
    if (!room) return durableEmit(client, 'chess', { success: false, messages: [this.i18n.translate('ws.games.gameNotFound', lang)] });
    if (room.status === 'finished') {
      agentDebugLog('chess.gateway.ts:handleJoin', 'finished_resync', { room_id, player_id, reason: room.winner_reason }, 'H4');
      return durableEmit(client, 'chess', {
        success: true,
        messages: [this.i18n.translate('ws.games.playerDisconnected', lang)],
        data: buildFinishedRoomSyncData(room, player_id),
      });
    }

    const isMember = room.players.some((p: any) => p.playerId.toString() === player_id);
    const isSpectator = room.spectators?.some((id: any) => id.toString() === player_id);
    if (!isMember && !isSpectator) return durableEmit(client, 'chess', { success: false, messages: [this.i18n.translate('ws.games.notInRoom', lang)] });

    await client.join(room_id);
    client.data.room_id = room_id;
    client.data.isSpectator = !isMember;

    // Start decisions below must see this player as ready, not the room as it was before the update.
    let readyRoom: any = null;
    if (isMember && (room.status === 'waiting' || room.status === 'started')) {
      readyRoom = await this.roomModel.findOneAndUpdate(
        { _id: room_id, status: { $in: ['waiting', 'started'] }, 'players.playerId': new Types.ObjectId(player_id) },
        { $set: { 'players.$.ready': true, 'players.$.ready_at': new Date(), 'players.$.game_socket_joined_at': new Date() } },
        { returnDocument: 'after' },
      );
    }

    if (client.data.isSpectator) {
      this.logger.log(`[Chess] 👀 Spectator joined | room=${room_id} | player=${player_id}`);
      const game = await this.chessGameModel.findOne({ room_id });
      if (game) {
        const p1Id = room.players[0]?.playerId?.toString();
        const p2Id = room.players[1]?.playerId?.toString();
        const player1 = p1Id ? await this.getCachedUsername(p1Id) : 'Unknown';
        const player2 = p2Id ? await this.getCachedUsername(p2Id) : 'Unknown';

        const shotFrom = game.current_player === 1 ? player1 : player2;

        durableEmit(client, 'chess', { success: true, messages: [], data: {
          board: game.board,
          yourTurn: false, turnTimerSeconds: 30,
          waitingForOpponent: false, 
          isPlayerOne: false, playingWhite: false, 
          gameStarted: true, youWon: false,
          isSpectator: true,
          spectatorsCount: room.spectators.length,
          castlingAvailable: { kingSide: false, queenSide: false },
          player1, player2, shotFrom, turnOf: shotFrom,
          history: (game.history || []).map((m: any) => ({
            ...m,
            player: m.player === 1 ? player1 : (m.player === 2 ? player2 : m.player)
          }))
        }});
        durableEmit(client.to(room_id), 'chess', { success: true, data: { spectatorsCount: room.spectators.length }, messages: [] });
        return;
      } else {
        return durableEmit(client, 'chess', { success: false, messages: [this.i18n.translate('ws.games.gameNotFound', lang)] });
      }
    }

    const playerIndex = room.players.findIndex((p: any) => p.playerId.toString() === player_id);
    const playerNum = playerIndex === 0 ? 1 : 2;
    client.data.playerNum = playerNum;

    if (room.status === 'started') {
      const game = await this.chessGameModel.findOne({ room_id });
      if (game) {
        const totalTimerSeconds = room.game_id?.turn_timer_seconds || 30;
        let timerSeconds = totalTimerSeconds;
        if (room.turn_start_time) {
          const elapsed = (Date.now() - new Date(room.turn_start_time).getTime()) / 1000;
          timerSeconds = Math.max(5, Math.ceil(totalTimerSeconds - elapsed));
        }

        const isMyTurn = game.current_player === playerNum;
        const currentBoard = game.board;
        const currentState = game.toObject() as any;

        if (isMyTurn) {
          this.startTimer(client, room_id, timerSeconds);
        }

        return durableEmit(client, 'chess', { success: true, messages: [], data: {
          board: currentBoard,
          yourTurn: isMyTurn, turnTimerSeconds: timerSeconds,
          waitingForOpponent: false, isPlayerOne: playerNum === 1, playingWhite: playerNum === 1, gameStarted: true, youWon: false, isSpectator: false,
          castlingAvailable: this.getCastlingAvailable(currentBoard, currentState, playerNum as 1 | 2),
        }});
      }
    }

    durableEmit(client, 'chess', { success: true, messages: [this.i18n.translate('ws.games.waitingOpponent', lang)], data: { room_id, waitingForOpponent: true, isPlayerOne: playerNum === 1, isSpectator: false, playersJoined: room.players.length, maxPlayers: 2 } });

    const socketsInRoom = await this.server.in(room_id).fetchSockets();
    agentDebugLog('chess.gateway.ts:handleJoin', 'waiting_join', {
      room_id,
      player_id,
      dbPlayers: room.players.length,
      socketCount: socketsInRoom.length,
      roomStatus: room.status,
    }, 'H1');

    await emitDbOpponentJoinedIfPresent({
      room,
      joiningPlayerId: player_id,
      getUsername: (id) => this.getCachedUsername(id),
      notifyJoiner: (opponentName) => {
        durableEmit(client, 'chess', {
          success: true,
          messages: [this.i18n.translate('ws.games.opponentJoined', lang, { username: opponentName })],
          data: { opponentJoined: true, opponentName },
        });
      },
      notifyOthers: (joinerName) => {
        durableEmit(client.to(room_id), 'chess', {
          success: true,
          messages: [this.i18n.translate('ws.games.opponentJoined', lang, { username: joinerName })],
          data: { opponentJoined: true, opponentName: joinerName },
        });
      },
    });

    if (room.players.length >= 2 && (readyRoom ?? room).players.every((player: any) => player.ready) && (room.status === 'waiting' || room.status === 'started')) {
      await this.tryStartChessGame(room_id, lang);
    }
    scheduleWaitingRoomReconcile(room_id, () => this.tryStartChessGame(room_id, lang));
  }

  @SubscribeMessage('get_state')
  @ReliableReadAction()
  async handleGetState(@ConnectedSocket() client: Socket, @MessageBody() payload: { room_id: string }) {
    return this.handleJoin(client, payload);
  }

  /** Idempotent start when DB has two players; socket count must not gate start. */
  @ReliableInternalAction()
  private async tryStartChessGame(room_id: string, lang: string): Promise<void> {
    const room = await this.roomModel.findById(room_id).populate('game_id', 'turn_timer_seconds');
    if (!room || (room.status !== 'waiting' && room.status !== 'started')) return;
    if (room.players.length < 2 || !room.players[0]?.playerId || !room.players[1]?.playerId || !room.players.every((player: any) => player.ready)) {
      return;
    }

    const socketsInRoom = await this.server.in(room_id).fetchSockets();
    agentDebugLog('chess.gateway.ts:tryStartChessGame', 'start_attempt', {
      room_id,
      dbPlayers: room.players.length,
      socketCount: socketsInRoom.length,
    }, 'H2');

    const lease = await acquireGameStartLease(this.roomModel, room_id);
    if (!lease) return;

    const [p1id, p2id] = [room.players[0].playerId, room.players[1].playerId];
    const paid: any[] = [];
    let createdGameId: Types.ObjectId | null = null;

    const compensate = async (errKey: string, reason: string) => {
      this.logger.error(`event=chess_start_failed room=${room_id} reason=${reason}`);
      for (const pid of paid) {
        await gameFinancialUpdate(this.userModel, 'updateOne', [{ _id: pid }, { $inc: { balance: room.bet_amount } }], room_id)
          .catch((e) => this.logger.error(`[Chess] Refund failed | player=${pid}`, e));
      }
      if (createdGameId) {
        await this.chessGameModel
          .deleteOne({ _id: createdGameId })
          .catch((e) => this.logger.error(`[Chess] Game cleanup failed | room=${room_id}`, e));
      }
      await releaseGameStartLease(this.roomModel, room_id, lease.token)
        .catch((e) => this.logger.error(`[Chess] Room status reset failed | room=${room_id}`, e));
      durableEmit(this.server
        .to(room_id), 'chess', { success: false, messages: [this.i18n.translate(errKey, lang)] });
    };

    const deduct1 = await gameFinancialUpdate(this.userModel, 'findOneAndUpdate', [{ _id: p1id, balance: { $gte: room.bet_amount } }, { $inc: { balance: -room.bet_amount } }, { returnDocument: 'after' }], room_id);
    if (!deduct1) {
      await compensate('ws.games.insufficientBalance', 'p1_insufficient');
      return;
    }
    paid.push(p1id);

    const deduct2 = await gameFinancialUpdate(this.userModel, 'findOneAndUpdate', [{ _id: p2id, balance: { $gte: room.bet_amount } }, { $inc: { balance: -room.bet_amount } }, { returnDocument: 'after' }], room_id);
    if (!deduct2) {
      await compensate('ws.games.insufficientBalance', 'p2_insufficient');
      return;
    }
    paid.push(p2id);

    const board = createInitialBoard();
    try {
      const created = await this.chessGameModel.create({
        room_id,
        player1_id: p1id,
        player2_id: p2id,
        board,
        current_player: 1,
        castling_rights: { wK: true, wQ: true, bK: true, bQ: true },
        en_passant_target: null,
        turn_start_time: new Date(),
      });
      createdGameId = created._id;
    } catch (e) {
      this.logger.error(`[Chess] Game create failed | room=${room_id}`, e);
      await compensate('ws.games.matchmakingError', 'game_create_failed');
      return;
    }
    const started = await publishGameStarted(this.roomModel, room_id, lease.token);
    if (!started) {
      await compensate('ws.games.matchmakingError', 'start_lease_lost');
      return;
    }
    const timerSeconds = room.game_id?.turn_timer_seconds ?? 30;

    const initialState: GameState = { current_player: 1, castling_rights: { wK:true,wQ:true,bK:true,bQ:true }, en_passant_target: null };
    const freshSockets = await this.server.in(room_id).fetchSockets();
    agentDebugLog('chess.gateway.ts:tryStartChessGame', 'game_started', {
      room_id,
      emitSocketCount: freshSockets.length,
    }, 'H2');

    for (const s of freshSockets) {
      const sPNum = (s as any).data.playerNum;
      const sIsSpectator = (s as any).data.isSpectator || false;
      const isFirst = sPNum === 1;
      const sLang = this.getLang(s as unknown as Socket);
      durableEmit((s as unknown as Socket), 'chess', { success: true, data: { board, yourTurn: isFirst && !sIsSpectator, turnTimerSeconds: timerSeconds, waitingForOpponent: false, isPlayerOne: isFirst, playingWhite: isFirst, gameStarted: true, youWon: false, isSpectator: sIsSpectator,
        castlingAvailable: this.getCastlingAvailable(board, initialState, sPNum as 1 | 2) },
        messages: sIsSpectator ? [this.i18n.translate('ws.games.gameStarted', sLang)] : [isFirst ? this.i18n.translate('ws.games.yourTurn', sLang) : this.i18n.translate('ws.games.waitingOpponent', sLang)] });
      if (isFirst) {
        this.startTimer(
          s as unknown as Socket,
          room_id,
          initialTurnDeadlineSeconds(timerSeconds),
        );
      }
    }
    const gId = (room.game_id as any)?._id?.toString() || room.game_id?.toString();
    const populated = await this.roomModel.findById(room_id).populate('game_id', '-created_at').populate('players.playerId', 'username').lean();
    if (gId) this.roomsGateway.broadcastRoomUpdate(gId, 'roomUpdated', populated);
  }


  @SubscribeMessage('move')
  @ReliableAction()
  async handleMove(@ConnectedSocket() client: Socket, @MessageBody() payload: any) {
    const lang = this.getLang(client);
    if (client.data.isSpectator) return durableEmit(client, 'chess', { success: false, messages: [this.i18n.translate('ws.games.spectatorActionDenied', lang)] });
    const room_id = payload.room_id || client.data.room_id;
    this.logger.log(`[Chess] ♟ Move received | room=${room_id} | player=${client.data.player_id} | payload=${JSON.stringify(payload)}`);
    const { promotion } = payload;
    let { from, to } = payload;

    if (!from && payload.from_row !== undefined && payload.from_col !== undefined) {
      from = { row: Number(payload.from_row), col: Number(payload.from_col) };
    }
    if (!to && payload.to_row !== undefined && payload.to_col !== undefined) {
      to = { row: Number(payload.to_row), col: Number(payload.to_col) };
    }

    from = normalizeSquare(from);
    to = normalizeSquare(to);
    if (!room_id || !Types.ObjectId.isValid(room_id) || !isBoardSquare(from) || !isBoardSquare(to)) {
      this.logger.warn(`[Chess] ❌ Invalid move payload (missing fields) | player=${client.data.player_id} | room_id=${room_id} | payload=${JSON.stringify(payload)} | socketRoom=${client.data.room_id}`);
      return durableEmit(client, 'chess', { success: false, messages: [this.i18n.translate('ws.games.invalidMove', lang)] });
    }

    if (!isValidPromotion(promotion)) {
      this.logger.warn(`[Chess] ❌ Invalid promotion | player=${client.data.player_id} | room=${room_id} | promotion=${JSON.stringify(promotion)}`);
      return durableEmit(client, 'chess', { success: false, messages: [this.i18n.translate('ws.games.invalidMove', lang)] });
    }

    const game = await this.chessGameModel.findOne({ room_id: new Types.ObjectId(room_id) });
    if (!game) return durableEmit(client, 'chess', { success: false, messages: [this.i18n.translate('ws.games.gameNotFound', lang)] });
    // Seat is derived from the verified JWT player_id + game document on every command, never from
    // socket state set by `join` (a client may skip join and would otherwise default to white).
    const playerNum = resolveChessPlayerNum(client.data.player_id, game);
    if (!playerNum) {
      this.logger.warn(`[Chess] ❌ Move from non-seated player | player=${client.data.player_id} | room=${room_id}`);
      return durableEmit(client, 'chess', { success: false, messages: [this.i18n.translate('ws.games.notInRoom', lang)] });
    }
    if (game.current_player !== playerNum) return durableEmit(client, 'chess', { success: false, messages: [this.i18n.translate('ws.games.notYourTurn', lang)] });
    // canPlay() lets legacy-protocol rooms through even when finished: never mutate the board of an ended match.
    const activeRoom = await this.roomModel.exists({ _id: new Types.ObjectId(room_id), status: 'started' });
    if (!activeRoom) return durableEmit(client, 'chess', { success: false, messages: [this.i18n.translate('ws.games.roomInactive', lang)] });

    const playerColor = playerNum === 1 ? COLORS.WHITE : COLORS.BLACK;
    const legalMoves = getLegalMoves(from.row, from.col, game.board, game.toObject() as any);
    const move = legalMoves.find((m: any) => m.to.row === to.row && m.to.col === to.col);
    if (!move) {
      const inCheck = isCheck(playerColor, game.board, game.toObject() as any);
      this.logger.warn(`[Chess] ❌ Illegal move | player=${client.data.player_id} | from=[${from.row},${from.col}] | to=[${to.row},${to.col}] | inCheck=${inCheck}`);
      return durableEmit(client, 'chess', {
        success: false,
        messages: [this.i18n.translate(inCheck ? 'ws.chess.illegalMoveInCheck' : 'ws.chess.illegalMove', lang)],
        data: { board: game.board, yourTurn: true, inCheck },
      });
    }
    if (promotion) move.promotion = promotion;
    else delete move.promotion;

    const { nextBoard, nextState } = applyMove(move, game.board, game.toObject() as any);
    const result = getGameResult(nextBoard, nextState);

    game.board = nextBoard;
    game.current_player = nextState.current_player;
    game.castling_rights = nextState.castling_rights;
    game.en_passant_target = nextState.en_passant_target;
    const movingPlayerUsername = await this.getCachedUsername(client.data.player_id);
    game.history.push({ player: movingPlayerUsername, from, to, moveType: move.castle ? 'castle' : move.enPassant ? 'enPassant' : 'normal' });
    game.turn_start_time = new Date();
    game.markModified('board');
    await game.save();
    await recordGameAuditAction(this.roomModel, room_id, client.data.player_id, 'move', { from, to });

    const room = await this.roomModel.findById(room_id).populate('game_id', 'turn_timer_seconds');
    if (!room) return durableEmit(client, 'chess', { success: false, messages: [this.i18n.translate('ws.games.gameNotFound', lang)] });
    
    const limit = room.game_id?.turn_timer_seconds || 30;
    const sockets = await this.server.in(room_id).fetchSockets();
    const opponent = sockets.find(s => !(s as any).data.isSpectator && resolveChessPlayerNum((s as any).data.player_id, game) === game.current_player);
    clearTimer(client.id);
    if (opponent) {
      this.startTimer(opponent as unknown as Socket, room_id, limit);
      const opponentId = (opponent as any).data?.player_id as string | undefined;
      if (opponentId && !result.finished) {
        this.webPush.notifyYourTurn(opponentId, 'chess', room_id);
      }
    }
    
    room.turn_start_time = new Date();
    await room.save();
    
    if (room.status === 'finished') {
      return durableEmit(client, 'chess', { success: false, messages: [this.i18n.translate('ws.games.roomInactive', lang)] });
    }

    if (result.finished) {
      room.status = 'finished'; room.winner_reason = result.reason; room.finished_at = new Date();
      if (result.winner) {
        const winnerId = result.winner === 1 ? game.player1_id : game.player2_id;
        room.winner = winnerId;
        const settlement = calculateWinnerSettlement(
          room.bet_amount,
          room.house_edge,
          room.players.length,
        );
        await gameFinancialUpdate(this.userModel, 'updateOne', [{ _id: winnerId }, winnerBalanceUpdate(settlement)], room_id);
      }
      await room.save();
      if (result.winner) {
        const winnerId = result.winner === 1 ? game.player1_id : game.player2_id;
        await this.tournamentMatchService?.tryCompleteFromFinishedRoom(
          room,
          winnerId.toString(),
          result.reason || 'normal',
        );
      }
      clearTimer(client.id);

      const gameId = (room.game_id as any)?._id?.toString() || room.game_id?.toString();
      if (gameId) this.roomsGateway.broadcastRoomUpdate(gameId, 'roomDeleted', { id: room_id });
    }

    const p1Id = room.players[0]?.playerId?.toString();
    const p2Id = room.players[1]?.playerId?.toString();
    const player1Name = p1Id ? await this.getCachedUsername(p1Id) : 'Unknown';
    const player2Name = p2Id ? await this.getCachedUsername(p2Id) : 'Unknown';
    const shotFrom = movingPlayerUsername;

    const displayPrize = winnerDisplayedPrize(
      room.bet_amount,
      room.house_edge,
      room.players.length,
    );

    const inCheckNow = isCheck(game.current_player === 1 ? COLORS.WHITE : COLORS.BLACK, nextBoard, nextState);
    const myCastling = this.getCastlingAvailable(nextBoard, nextState, playerNum as 1 | 2);

    for (const s of sockets) {
      const sLang = this.getLang(s as unknown as Socket);
      const sIsSpectator = (s as any).data.isSpectator || false;
      const sPNum = sIsSpectator ? 0 : resolveChessPlayerNum((s as any).data.player_id, game);
      const isWinner = result.winner === sPNum;
      const isDraw = result.finished && !result.winner;
      
      const sData: any = { 
        board: nextBoard, lastMove: { from, to }, yourTurn: !sIsSpectator && sPNum === game.current_player && !result.finished, 
        turnTimerSeconds: limit, turn_start_time: room.turn_start_time, inCheck: inCheckNow,
        outcome: result.finished ? (result.winner ? (isWinner ? 'win' : 'lose') : 'draw') : '', 
        youWon: !isDraw && isWinner && !sIsSpectator, 
        gameEnded: result.finished, 
        winner: result.winner === 1 ? game.player1_id : (result.winner === 2 ? game.player2_id : null), 
        reason: result.reason, isPlayerOne: sPNum === 1, playingWhite: sPNum === 1, 
        prize: (result.finished && isWinner) ? displayPrize : 0, 
        castlingAvailable: sIsSpectator ? { white: { short: true, long: true }, black: { short: true, long: true } } : this.getCastlingAvailable(nextBoard, nextState, sPNum as 1 | 2),
        isSpectator: sIsSpectator
      };
      
      if (sIsSpectator) { 
         sData.player1 = player1Name; sData.player2 = player2Name; sData.shotFrom = shotFrom;
         sData.turnOf = game.current_player === 1 ? player1Name : player2Name;
         sData.winner = result.winner === 1 ? player1Name : (result.winner === 2 ? player2Name : null);
      }

      let msg = '';
      if (result.finished) {
        msg = isDraw ? this.i18n.translate('ws.games.drawGeneric', sLang) : (isWinner ? this.i18n.translate('ws.games.win', sLang) : this.i18n.translate('ws.games.lose', sLang));
        if (sIsSpectator && result.winner) msg = this.i18n.translate('ws.games.wins', sLang, { username: sData.winner });
      } else {
        msg = inCheckNow ? this.i18n.translate('ws.chess.check', sLang) : (s.id === client.id ? this.i18n.translate('ws.games.moveAccepted', sLang) : this.i18n.translate('ws.games.opponentMoved', sLang));
      }

      durableEmit((s as unknown as Socket), 'chess', {
        success: true,
        data: await enrichGamePayload(this.redis, 'chess', room_id, sData, {
          turnStart: room.turn_start_time,
          timerSeconds: limit,
        }),
        messages: [msg],
      });
    }
  }

  @SubscribeMessage('end_turn')
  @ReliableAction()
  async handleEndTurn(@ConnectedSocket() client: Socket, @MessageBody() payload: { room_id: string }) {
    const lang = this.getLang(client);
    return durableEmit(client, 'chess', { success: false, messages: [this.i18n.translate('ws.games.chessAutoTurn', lang)] });
  }


  private startTimer(socket: Socket, room_id: string, seconds: number) {
    clearTimer(socket.id);
    const playerId = (socket.data.player_id as string) || '';
    if (playerId) void this.turnDeadlines.schedule('chess', room_id, playerId, seconds);
    if (process.env.RELIABLE_COMMANDS_ENABLED === 'true') return;
    const t = setTimeout(() => void this.executeTurnTimeout(room_id, socket.id), seconds * 1000);
    turnTimers.set(socket.id, t);
  }

  @ReliableInternalAction()
  private async executeTurnTimeout(room_id: string, socketId?: string): Promise<void> {
    if (socketId) clearTimer(socketId);
    await this.turnDeadlines.cancel('chess', room_id);
      const game = await this.chessGameModel.findOne({ room_id: new Types.ObjectId(room_id) });
      if (!game) return;
      const winnerNum = game.current_player === 1 ? 2 : 1;
      const winnerId = winnerNum === 1 ? game.player1_id : game.player2_id;
      const room = await this.roomModel.findById(room_id);
      if (room && room.status === 'started') {
        room.status = 'finished'; room.winner = winnerId; room.winner_reason = 'timeout'; room.finished_at = new Date();
        await room.save();
        await this.tournamentMatchService?.tryCompleteFromFinishedRoom(
          room,
          winnerId.toString(),
          'timeout',
        );
        const settlement = calculateWinnerSettlement(
          room.bet_amount,
          room.house_edge,
          room.players.length,
        );
        const displayPrize = settlement.netPrize;
        await gameFinancialUpdate(this.userModel, 'updateOne', [{ _id: winnerId }, winnerBalanceUpdate(settlement)], room_id);
        
        const sockets = await this.server.in(room_id).fetchSockets();
        const winnerUsername = await this.getCachedUsername(winnerId.toString());
        for (const s of sockets) {
          const sIsSpectator = (s as any).data.isSpectator || false;
          const isWinnerFound = !sIsSpectator && resolveChessPlayerNum((s as any).data.player_id, game) === winnerNum;
          const sLang = this.getLang(s as unknown as Socket);

          durableEmit((s as unknown as Socket), 'chess', {
            success: true,
            data: {
              gameEnded: true, outcome: isWinnerFound ? 'win' : 'timeout_loss', youWon: isWinnerFound && !sIsSpectator,
              winner: sIsSpectator ? winnerUsername : winnerId, reason: 'timeout', prize: isWinnerFound ? displayPrize : 0, isSpectator: sIsSpectator
            },
            messages: sIsSpectator ? [this.i18n.translate('ws.games.winsTimeout', sLang, { username: winnerUsername })] : [isWinnerFound ? this.i18n.translate('ws.games.timeoutWin', sLang) : this.i18n.translate('ws.games.timeoutLoss', sLang)]
          });
        }
        
        const gameId = (room.game_id as any)?._id?.toString() || room.game_id?.toString();
        if (gameId) this.roomsGateway.broadcastRoomUpdate(gameId, 'roomDeleted', { id: room_id });
      }
  }
}
