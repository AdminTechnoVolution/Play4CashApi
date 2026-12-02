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
import { HalmaGame, HalmaGameDocument } from './schemas/halma-game.schema';
import { createHalmaBoard, isValidStep, isValidJump, canJumpFurther, getJumpedSquare, isOwner, HalmaBoard, P1_NORMAL, P2_NORMAL, P1_KING, P2_KING } from './halma-game.logic';
import { I18nService } from '../../../common/i18n/i18n.service';
import { calculateWinnerSettlement, winnerDisplayedPrize, winnerBalanceUpdate } from '../../../common/utils/game-prize.util';
import { TournamentMatchService } from '../../tournament/services/tournament-match.service';
import {
  buildFinishedRoomSyncData,
  emitDbOpponentJoinedIfPresent,
  initialTurnDeadlineSeconds,
  scheduleWaitingRoomReconcile,
} from '../../../common/ws/waiting-room-sync.util';
import { acquireGameStartLease, publishGameStarted, releaseGameStartLease } from '../../../common/ws/game-start-coordinator';

const turnTimers = new Map<string, ReturnType<typeof setTimeout>>();
const clearTimer = (id: string) => { const t = turnTimers.get(id); if (t) { clearTimeout(t); turnTimers.delete(id); } };

@WebSocketGateway({ namespace: '/halma', cors: buildWebSocketCorsOptions() })
export class HalmaGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect, OnModuleInit {
  @WebSocketServer() server: Server;
  private readonly logger = new Logger(HalmaGateway.name);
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
    @InjectModel(HalmaGame.name) private readonly halmaModel: Model<HalmaGameDocument>,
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
    this.grace.registerHandler('halma', (playerId, roomId) => this.executeForfeit(roomId, playerId));
    this.turnDeadlines.registerHandler('halma', (_playerId, roomId) =>
      this.executeHalmaTurnTimeout(roomId),
    );
  }

  afterInit(server: Server) { applyWsAuth(server, this.config, this.redis);
    registerReliableDisconnectHandler((server as any).name, data => this.handleDisconnect({ id: data.id, data: data.data, handshake: { query: {} }, to: (room: string) => (server as any).to(room).except(`player:${data.data.player_id}`) } as unknown as Socket)); }

  handleConnection(client: Socket) { this.logger.log(`[Halma] Connected: ${client.id}`); }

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
      durableEmit(client.to(room_id), 'halma', { success: true, data: { spectatorsCount: updated?.spectators?.length || 0 }, messages: [] });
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
      const gameIdForLobby = (room.game_id as any)?._id?.toString() || room.game_id?.toString();
      if (updated?.players.length === 0) {
        await this.roomModel.findOneAndDelete({ _id: roomObjId, players: { $size: 0 } });
        // Phase D: keep the lobby in sync when the last player leaves an empty waiting room.
        if (gameIdForLobby) this.roomsGateway.broadcastRoomUpdate(gameIdForLobby, 'roomDeleted', { id: room_id });
      } else {
        durableEmit(client.to(room_id), 'halma', { success: true, data: { opponentLeft: true }, messages: ['Opponent left.'] });
        // Phase D: broadcast the new player count so the lobby join button updates.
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
      // Phase B: distributed grace. `MIN_GRACE_SECS` floor of 30 s; restart-safe.
      const game = await this.halmaModel.findOne({ room_id: roomObjId });
      let remainingTurnSecs = 0;
      if (game?.turn_start_time) {
        const limit = (room.game_id?.turn_timer_seconds || 30) * 1000;
        remainingTurnSecs = Math.ceil((limit - (Date.now() - game.turn_start_time.getTime())) / 1000);
      }
      const hasStartedPlay = room.players.some((player: any) => (player.moves?.length || 0) > 0);
      await this.grace.start('halma', player_id, room_id, hasStartedPlay ? 30 : 60);
    }
  }

  @ReliableInternalAction()
  private async executeForfeit(room_id: string, player_id: string) {
    const room = await this.roomModel.findOne({ _id: new Types.ObjectId(room_id), status: 'started' });
    if (!room) return;
    if (room.players.length < 2) return;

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
      durableEmit((s as unknown as Socket), 'halma', {
        success: false,
        data: { outcome: 'opponent_disconnected', gameEnded: true, winner: sIsSpectator ? winnerUsername : winner_id, isSpectator: sIsSpectator },
        messages: sIsSpectator ? [this.i18n.translate('ws.games.winsForfeit', sLang, { username: winnerUsername })] : [this.i18n.translate('ws.games.playerDisconnected', sLang)]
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
    await this.grace.cancel('halma', player_id);

    if (!room_id) return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.invalidMessageFormat', lang)] });

    const room = await this.roomModel.findById(room_id).populate('game_id', 'turn_timer_seconds');
    if (!room) return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.gameNotFound', lang)] });
    if (room.status === 'finished') {
      return durableEmit(client, 'halma', {
        success: true,
        messages: [this.i18n.translate('ws.games.playerDisconnected', lang)],
        data: buildFinishedRoomSyncData(room, player_id),
      });
    }

    const isMember = room.players.some((p: any) => p.playerId.toString() === player_id);
    const isSpectator = room.spectators?.some((id: any) => id.toString() === player_id);
    if (!isMember && !isSpectator) return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.notInRoom', lang)] });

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
      this.logger.log(`[Halma] 👀 Spectator joined | room=${room_id} | player=${player_id}`);
      const game = await this.halmaModel.findOne({ room_id });
      if (game) {
        const p1Id = room.players[0]?.playerId?.toString();
        const player1 = p1Id ? await this.getCachedUsername(p1Id) : 'Unknown';
        const p2Id = room.players[1]?.playerId?.toString();
        const player2 = p2Id ? await this.getCachedUsername(p2Id) : 'Unknown';

        const shotFrom = game.current_player === 1 ? player1 : player2;

        const now = new Date();
        const elapsed = Math.floor((now.getTime() - game.turn_start_time.getTime()) / 1000);
        const remaining = Math.max(0, 30 - elapsed);

        durableEmit(client, 'halma', { success: true, messages: [], data: {
          board: game.board,
          pendingCaptures: game.pending_captures || [],
          yourTurn: false, turnTimerSeconds: remaining,
          waitingForOpponent: false, isPlayerOne: false, gameStarted: true, youWon: false,
          isSpectator: true,
          spectatorsCount: room.spectators.length,
          player1, player2,
          shotFrom,
          turnOf: shotFrom,
          history: room.players.flatMap((p, i) => p.moves.map(m => ({ ...m.data, player: i === 0 ? player1 : player2 })))
        }});
        durableEmit(client.to(room_id), 'halma', { success: true, data: { spectatorsCount: room.spectators.length }, messages: [] });
        return;
      }
      return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.gameNotFound', lang)] });
    }

    const playerIndex = room.players.findIndex((p: any) => p.playerId.toString() === player_id);
    const playerNum = playerIndex + 1;
    client.data.playerNum = playerNum;

    if (room.status === 'started') {
      const game = await this.halmaModel.findOne({ room_id });
      if (game) {
        const isMyTurn = game.current_player === playerNum;
        const totalTimerSeconds = (room.game_id as any)?.turn_timer_seconds || 30;
        const elapsed = game.turn_start_time
          ? Math.floor((Date.now() - game.turn_start_time.getTime()) / 1000)
          : 0;
        const remaining = Math.max(5, totalTimerSeconds - elapsed);
        // Phase B: re-arm the server-side turn timer for the reconnecting player so
        // a sustained disconnect doesn't translate into "free time" once they
        // reconnect — without this the only timeout enforcement was the in-process
        // setTimeout created when the turn first started, which is wiped on pod
        // restart and never restarts on rejoin.
        if (isMyTurn) {
          this.startTimer(client, room_id, remaining);
        }
        return durableEmit(client, 'halma', { success: true, messages: [], data: {
          // Mid-turn state (pending captures / mustEndTurn / continuingJump) so a reconnect resumes correctly.
          ...(isMyTurn ? this.ownTurnState(game, playerNum as 1 | 2) : { pendingCaptures: game.pending_captures || [] }),
          board: game.board,
          yourTurn: isMyTurn, turnTimerSeconds: remaining,
          waitingForOpponent: false, isPlayerOne: playerNum === 1, gameStarted: true, youWon: false, isSpectator: false
        }});
      }
    }

    durableEmit(client, 'halma', { success: true, data: { waitingForOpponent: true, isPlayerOne: playerNum === 1, isSpectator: false, playersJoined: room.players.length, maxPlayers: room.player_limit || room.game_id?.max_players || 2 }, messages: [this.i18n.translate('ws.games.waitingOpponent', lang)] });

    await emitDbOpponentJoinedIfPresent({
      room,
      joiningPlayerId: player_id,
      getUsername: (id) => this.getCachedUsername(id),
      notifyJoiner: (opponentName) => {
        durableEmit(client, 'halma', {
          success: true,
          data: { opponentJoined: true, opponentName },
          messages: [this.i18n.translate('ws.games.opponentJoined', lang, { username: opponentName })],
        });
      },
      notifyOthers: (joinerName) => {
        durableEmit(client.to(room_id), 'halma', {
          success: true,
          data: { opponentJoined: true, opponentName: joinerName },
          messages: [this.i18n.translate('ws.games.opponentJoined', lang, { username: joinerName })],
        });
      },
    });

    const maxPlayers = room.player_limit || room.game_id?.max_players || 2;
    if (room.players.length >= maxPlayers && (readyRoom ?? room).players.every((player: any) => player.ready) && (room.status === 'waiting' || room.status === 'started')) {
      await this.tryStartHalmaGame(room_id, lang);
    }
    scheduleWaitingRoomReconcile(room_id, () => this.tryStartHalmaGame(room_id, lang));
  }

  @SubscribeMessage('get_state')
  @ReliableReadAction()
  async handleGetState(@ConnectedSocket() client: Socket, @MessageBody() payload: { room_id: string }) {
    return this.handleJoin(client, payload);
  }

  @ReliableInternalAction()
  private async tryStartHalmaGame(room_id: string, lang: string): Promise<void> {
    const room = await this.roomModel.findById(room_id).populate('game_id', 'turn_timer_seconds');
    if (!room || (room.status !== 'waiting' && room.status !== 'started')) return;

    const maxPlayers = room.player_limit || room.game_id?.max_players || 2;
    if (room.players.length < maxPlayers || !room.players[0]?.playerId || !room.players[1]?.playerId || !room.players.every((player: any) => player.ready)) {
      return;
    }

    const lease = await acquireGameStartLease(this.roomModel, room_id);
    if (!lease) return;

    const [p1id, p2id] = [room.players[0].playerId, room.players[1].playerId];
    const paid: any[] = [];
    let createdGameId: Types.ObjectId | null = null;

    const compensate = async (errKey: string, reason: string) => {
      this.logger.error(`event=halma_start_failed room=${room_id} reason=${reason}`);
      for (const pid of paid) {
        await gameFinancialUpdate(this.userModel, 'updateOne', [{ _id: pid }, { $inc: { balance: room.bet_amount } }], room_id)
          .catch((e) => this.logger.error(`[Halma] Refund failed | player=${pid}`, e));
      }
      if (createdGameId) {
        await this.halmaModel
          .deleteOne({ _id: createdGameId })
          .catch((e) => this.logger.error(`[Halma] Game cleanup failed | room=${room_id}`, e));
      }
      await releaseGameStartLease(this.roomModel, room_id, lease.token)
        .catch((e) => this.logger.error(`[Halma] Room status reset failed | room=${room_id}`, e));
      durableEmit(this.server
        .to(room_id), 'halma', { success: false, messages: [this.i18n.translate(errKey, lang)] });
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

    const board = createHalmaBoard();
    try {
      const created = await this.halmaModel.create({ room_id, player1_id: p1id, player2_id: p2id, board, current_player: 1, turn_start_time: new Date() });
      createdGameId = created._id;
    } catch (e) {
      this.logger.error(`[Halma] Game create failed | room=${room_id}`, e);
      await compensate('ws.games.matchmakingError', 'game_create_failed');
      return;
    }

    const started = await publishGameStarted(this.roomModel, room_id, lease.token);
    if (!started) {
      await compensate('ws.games.matchmakingError', 'start_lease_lost');
      return;
    }

    const freshSockets = await this.server.in(room_id).fetchSockets();
    for (const s of freshSockets) {
      const sIsSpectator = (s as any).data.isSpectator || false;
      // Seat from the persisted players, not socket state; unseated/spectator sockets get 0.
      const pNum = sIsSpectator ? 0 : this.seatOf({ player1_id: p1id, player2_id: p2id }, (s as any).data?.player_id);
      const isTurn = pNum === 1;
      const sLang = this.getLang(s as unknown as Socket);
      durableEmit((s as unknown as Socket), 'halma', {
        success: true,
        data: { board, yourTurn: isTurn && !sIsSpectator, isPlayerOne: pNum === 1, gameStarted: true, turnTimerSeconds: 30, isSpectator: sIsSpectator },
        messages: sIsSpectator ? [this.i18n.translate('ws.games.gameStarted', sLang)] : [isTurn ? this.i18n.translate('ws.games.yourTurn', sLang) : this.i18n.translate('ws.games.waitingOpponent', sLang)],
      });
      if (isTurn) {
        this.startTimer(s as unknown as Socket, room_id, initialTurnDeadlineSeconds(30));
      }
    }
    const gId = (room.game_id as any)?._id?.toString() || room.game_id?.toString();
    const populated = await this.roomModel.findById(room_id).populate('game_id', '-created_at').populate('players.playerId', 'username').lean();
    if (gId) this.roomsGateway.broadcastRoomUpdate(gId, 'roomUpdated', populated);
  }

  /**
   * Seat (1 | 2) of a user in a game, resolved from the persisted game players and the
   * JWT-bound `player_id`. Never trusts `client.data.playerNum` (only set by `join`, so a
   * fresh socket that skips `join` would otherwise default to player 1). 0 = not seated.
   */
  private seatOf(game: { player1_id?: any; player2_id?: any } | null | undefined, playerId: unknown): 0 | 1 | 2 {
    if (!game || typeof playerId !== 'string' || !playerId) return 0;
    if (game.player1_id && game.player1_id.toString() === playerId) return 1;
    if (game.player2_id && game.player2_id.toString() === playerId) return 2;
    return 0;
  }

  /** Seat of a connected socket (spectators are never seated). */
  private socketSeat(socket: any, game: { player1_id?: any; player2_id?: any } | null | undefined): 0 | 1 | 2 {
    if (socket?.data?.isSpectator) return 0;
    return this.seatOf(game, socket?.data?.player_id);
  }

  private turnSecondsRemaining(game: HalmaGameDocument): number {
    const started = game.turn_start_time ? new Date(game.turn_start_time).getTime() : Date.now();
    return Math.max(0, 30 - Math.floor((Date.now() - started) / 1000));
  }

  /**
   * Authoritative mid-turn state for the player whose turn it is. Attached to rejections so the
   * PWA (which treats any payload with a board as a sync) restores the correct turn UI instead
   * of flipping to "opponent's turn" or staying stuck on a pending move.
   */
  private ownTurnState(game: HalmaGameDocument, playerNum: 1 | 2): Record<string, unknown> {
    const data: Record<string, unknown> = {
      board: game.board,
      pendingCaptures: game.pending_captures || [],
      yourTurn: true,
      turnTimerSeconds: this.turnSecondsRemaining(game),
      outcome: '',
      isPlayerOne: playerNum === 1,
      isSpectator: false,
    };
    if (game.jumping_piece) {
      data.continuingJump = true;
      data.jumpingPiece = { row: game.jumping_piece.row, col: game.jumping_piece.col };
    } else if (game.must_end_turn) {
      data.mustEndTurn = true;
    }
    return data;
  }

  @SubscribeMessage('move')
  @ReliableAction()
  async handleMove(@ConnectedSocket() client: Socket, @MessageBody() payload: any) {
    const lang = this.getLang(client);
    if (client.data.isSpectator) return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.spectatorActionDenied', lang)] });
    this.logger.log(`[Halma] ♟ Move received | room=${payload?.room_id} | player=${client.data.player_id}`);
    const room_id = payload?.room_id || client.data.room_id;
    let move = payload?.move;
    const player_id = client.data.player_id;

    // Support flattened payload structure (compatibility with frontend)
    if (!move && payload?.from_row !== undefined && payload?.from_col !== undefined) {
      move = {
        from: [Number(payload.from_row), Number(payload.from_col)],
        to: [Number(payload.to_row), Number(payload.to_col)]
      };
    }

    if (!room_id || !move || !Types.ObjectId.isValid(String(room_id))) {
      this.logger.warn(`[Halma] ❌ Invalid move payload (missing room_id or move) | player=${player_id} | payload=${JSON.stringify(payload)} | socketRoom=${client.data.room_id}`);
      return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.invalidMove', lang)] });
    }

    const game = await this.halmaModel.findOne({ room_id: new Types.ObjectId(room_id) });
    if (!game) return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.gameNotFound', lang)] });

    // Authority: seat comes from the persisted game + JWT player_id, never from socket state.
    const playerNum = this.seatOf(game, player_id);
    if (playerNum === 0) {
      this.logger.warn(`[Halma] ❌ Move from non-seated player | room=${room_id} | player=${player_id}`);
      return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.notInRoom', lang)] });
    }

    const room = await this.roomModel.findById(room_id);
    if (!room || room.status !== 'started') {
      return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.roomInactive', lang)] });
    }

    if (game.current_player !== playerNum) return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.notYourTurn', lang)] });

    // One move per turn: after a step (or a finished jump chain) only `end_turn` is accepted.
    if (game.must_end_turn) {
      return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.moveAcceptedEndTurn', lang)], data: this.ownTurnState(game, playerNum) });
    }

    const { from, to } = move;
    if (!from || !to || !Array.isArray(from) || !Array.isArray(to)) {
      this.logger.warn(`[Halma] ❌ Invalid move coordinates | player=${player_id} | move=${JSON.stringify(move)}`);
      return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.invalidMove', lang)], data: this.ownTurnState(game, playerNum) });
    }

    const board = game.board as HalmaBoard;
    const [fr, fc] = [Number(from[0]), Number(from[1])];
    const [tr, tc] = [Number(to[0]), Number(to[1])];
    const pendingBefore = (game.pending_captures || []) as [number, number][];

    const chainPiece = game.jumping_piece;
    let isStep: boolean;
    let isJump: boolean;
    if (chainPiece) {
      // Mid-chain: only another jump by the same piece is allowed.
      isStep = false;
      isJump = fr === chainPiece.row && fc === chainPiece.col
        && isValidJump(board, fr, fc, tr, tc, playerNum, pendingBefore);
      if (!isJump) {
        this.logger.warn(`[Halma] ❌ Illegal chain move | player=${player_id} | pNum=${playerNum} | chainPiece=[${chainPiece.row},${chainPiece.col}] | from=[${fr},${fc}] | to=[${tr},${tc}]`);
        return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.canJumpAgain', lang)], data: this.ownTurnState(game, playerNum) });
      }
    } else {
      isStep = isValidStep(board, fr, fc, tr, tc, playerNum);
      isJump = !isStep && isValidJump(board, fr, fc, tr, tc, playerNum, pendingBefore);
    }

    if (!isStep && !isJump) {
      this.logger.warn(`[Halma] ❌ Illegal move (isStep=${isStep}, isJump=${isJump}) | player=${player_id} | pNum=${playerNum} | from=[${fr},${fc}] | to=[${tr},${tc}]`);
      return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.invalidMove', lang)], data: this.ownTurnState(game, playerNum) });
    }

    // Captured square must be computed before the board is mutated. Hops over own pieces capture nothing.
    const jumped = isJump ? getJumpedSquare(board, fr, fc, tr, tc) : null;
    const captured = jumped && !isOwner(board[jumped[0]][jumped[1]], playerNum) ? jumped : null;

    // Execute Move
    board[tr][tc] = board[fr][fc];
    board[fr][fc] = 0;

    // 1. Promotion logic
    if (playerNum === 1 && tr === 7 && board[tr][tc] === P1_NORMAL) {
      board[tr][tc] = P1_KING;
    } else if (playerNum === 2 && tr === 0 && board[tr][tc] === P2_NORMAL) {
      board[tr][tc] = P2_KING;
    }

    // 2. Capture logic (isValidJump guarantees an opponent `captured` piece is not yet pending).
    const pendingCaptures: [number, number][] = [...pendingBefore];
    if (captured) pendingCaptures.push([captured[0], captured[1]]);

    // 3. Chain check (pending captures cannot be jumped again)
    const chainPossible = isJump && canJumpFurther(board, tr, tc, pendingCaptures);

    game.board = board;
    game.markModified('board');
    game.pending_captures = pendingCaptures;
    game.markModified('pending_captures');
    if (chainPossible) {
      game.jumping_piece = { row: tr, col: tc };
      game.must_end_turn = false;
      // Do not extend the turn clock per chain jump: with own-piece hops a chain can cycle
      // indefinitely, which would let the mover stall the opponent forever.
    } else {
      game.jumping_piece = null;
      game.must_end_turn = true;
    }
    game.markModified('jumping_piece');
    await game.save();

    await this.roomModel.updateOne(
      { _id: new Types.ObjectId(room_id), 'players.playerId': new Types.ObjectId(client.data.player_id) },
      { $push: { 'players.$.moves': { data: { from, to, type: 'move' } } } }
    );

    const remaining = this.turnSecondsRemaining(game);

    const sockets = await this.server.in(room_id).fetchSockets();

    if (chainPossible) {
      durableEmit(client, 'halma', {
        success: true,
        data: { board, pendingCaptures, yourTurn: true, turnTimerSeconds: remaining, outcome: '', isPlayerOne: playerNum === 1, continuingJump: true, jumpingPiece: { row: tr, col: tc }, isSpectator: false },
        messages: [this.i18n.translate('ws.games.canJumpAgain', lang)]
      });
    } else {
      durableEmit(client, 'halma', {
        success: true,
        data: { board, pendingCaptures, yourTurn: true, turnTimerSeconds: remaining, outcome: '', isPlayerOne: playerNum === 1, mustEndTurn: true, isSpectator: false },
        messages: [this.i18n.translate('ws.games.moveAcceptedEndTurn', lang)]
      });
    }

    // The initial turn gets extra time for both clients to join. Once the
    // player has made a move, align the authoritative deadline with the
    // 30-second countdown shown in the game.
    this.startTimer(client, room_id, remaining);

    const p1Name = await this.getCachedUsername(game.player1_id.toString());
    const p2Name = await this.getCachedUsername(game.player2_id.toString());

    for (const s of sockets) {
      if (s.id === client.id) continue;
      const sIsSpectator = (s as any).data.isSpectator || false;
      const sLang = this.getLang(s as unknown as Socket);
      const sData: any = { board, pendingCaptures, yourTurn: false, turnTimerSeconds: remaining, outcome: '', isPlayerOne: this.socketSeat(s, game) === 1, isSpectator: sIsSpectator };
      if (sIsSpectator) {
        sData.player1 = p1Name;
        sData.player2 = p2Name;
        sData.shotFrom = playerNum === 1 ? p1Name : p2Name;
        sData.turnOf = playerNum === 1 ? p1Name : p2Name; // During chain jump or mustEndTurn, it's still the moving player's logically defined turn in this emit
      }
      durableEmit((s as unknown as Socket), 'halma', {
        success: true,
        data: await enrichGamePayload(this.redis, 'halma', room_id, sData, {
          turnStart: game.turn_start_time,
          timerSeconds: remaining,
        }),
        messages: sIsSpectator ? [this.i18n.translate(chainPossible ? 'ws.games.continuingJump' : 'ws.games.opponentMoved', sLang)] : [this.i18n.translate(chainPossible ? 'ws.games.opponentContinuingJump' : 'ws.games.opponentMoved', sLang)]
      });
    }
  }

  @SubscribeMessage('end_turn')
  @ReliableAction()
  async handleEndTurn(@ConnectedSocket() client: Socket, @MessageBody() payload: { room_id: string }) {
    const lang = this.getLang(client);
    if (client.data.isSpectator) return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.spectatorActionDenied', lang)] });
    const room_id = payload?.room_id || client.data.room_id;
    if (!room_id || !Types.ObjectId.isValid(String(room_id))) return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.invalidMove', lang)] });
    const game = await this.halmaModel.findOne({ room_id: new Types.ObjectId(room_id) });
    if (!game) return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.gameNotFound', lang)] });
    // Authority: seat comes from the persisted game + JWT player_id, never from socket state.
    const playerNum = this.seatOf(game, client.data.player_id);
    if (playerNum === 0) {
      this.logger.warn(`[Halma] ❌ end_turn from non-seated player | room=${room_id} | player=${client.data.player_id}`);
      return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.notInRoom', lang)] });
    }
    if (game.current_player !== playerNum) return;
    const activeRoom = await this.roomModel.findById(room_id);
    if (!activeRoom || activeRoom.status !== 'started') {
      return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.roomInactive', lang)] });
    }
    // No free passes: a turn can only be ended after at least one move (a step, a finished
    // jump chain, or a jump chain the player chooses to stop).
    if (!game.must_end_turn && !game.jumping_piece) {
      return durableEmit(client, 'halma', { success: false, messages: [this.i18n.translate('ws.games.invalidMove', lang)], data: this.ownTurnState(game, playerNum) });
    }

    // 1. Finalize Captures
    if (game.pending_captures && game.pending_captures.length > 0) {
      const b = game.board as number[][];
      for (const [cr, cc] of game.pending_captures) { b[cr][cc] = 0; }
      game.board = b;
      game.pending_captures = [];
      game.markModified('board');
    }

    game.current_player = (playerNum === 1 ? 2 : 1) as 1 | 2;
    game.turn_start_time = new Date();
    game.must_end_turn = false;
    game.jumping_piece = null;
    game.markModified('jumping_piece');
    await game.save();

    await this.roomModel.updateOne(
      { _id: new Types.ObjectId(room_id), 'players.playerId': new Types.ObjectId(client.data.player_id) },
      { $push: { 'players.$.moves': { data: { type: 'end_turn' } } } }
    );

    const timerSec = 30;
    const sockets = await this.server.in(room_id).fetchSockets();
    const opponent = sockets.find(s => this.socketSeat(s, game) === game.current_player);

    clearTimer(client.id);
    if (opponent) {
      this.startTimer(opponent as unknown as Socket, room_id, timerSec);
      const opponentId = (opponent as any).data?.player_id as string | undefined;
      if (opponentId) this.webPush.notifyYourTurn(opponentId, 'halma', room_id);
    }

    // 2. Win Condition Check
    const b = game.board as number[][];
    const p1All = b.flat().filter(p => p === 1 || p === 3);
    const p2All = b.flat().filter(p => p === 2 || p === 4);
    const p1Pieces = p1All.length;
    const p2Pieces = p2All.length;

    let automatedWinner = 0;
    let isDraw = false;
    let winReason = 'elimination';

    if (p1Pieces === 0) automatedWinner = 2;
    else if (p2Pieces === 0) automatedWinner = 1;
    else if (p1Pieces === 1 && p2Pieces === 1) {
      const p1IsKing = p1All[0] === 3;
      const p2IsKing = p2All[0] === 4;
      if (p1IsKing && p2IsKing) isDraw = true;
    }

    if (automatedWinner !== 0 || isDraw) {
        const room = await this.roomModel.findById(room_id);
        room.status = 'finished';
        room.finished_at = new Date();

        if (isDraw) {
          room.winner = null;
          room.winner_reason = 'draw';
          await room.save();
          await gameFinancialUpdate(this.userModel, 'updateOne', [{ _id: game.player1_id }, { $inc: { balance: room.bet_amount } }], room_id);
          await gameFinancialUpdate(this.userModel, 'updateOne', [{ _id: game.player2_id }, { $inc: { balance: room.bet_amount } }], room_id);
        } else {
          const winnerId = automatedWinner === 1 ? game.player1_id : game.player2_id;
          room.winner = winnerId; room.winner_reason = winReason;
          await room.save();
          await this.tournamentMatchService?.tryCompleteFromFinishedRoom(
            room,
            winnerId.toString(),
            winReason,
          );
          const settlement = calculateWinnerSettlement(
            room.bet_amount,
            room.house_edge,
            room.players.length,
          );
          await gameFinancialUpdate(this.userModel, 'updateOne', [{ _id: winnerId }, winnerBalanceUpdate(settlement)], room_id);
        }

        const winnerUsername = !isDraw ? await this.getCachedUsername((automatedWinner === 1 ? game.player1_id : game.player2_id).toString()) : null;
        const displayPrize = winnerDisplayedPrize(
          room.bet_amount,
          room.house_edge,
          room.players.length,
        );

        for (const s of sockets) {
          const sIsSpectator = (s as any).data.isSpectator || false;
          const isWinner = this.socketSeat(s, game) === automatedWinner;
          const sLang = this.getLang(s as unknown as Socket);

          const sData: any = {
            board: game.board, gameEnded: true, outcome: isDraw ? 'draw' : (isWinner ? 'win' : 'lose'), youWon: !isDraw && isWinner && !sIsSpectator,
            winner: isDraw ? null : (sIsSpectator ? winnerUsername : (automatedWinner === 1 ? game.player1_id : game.player2_id)),
            reason: isDraw ? 'draw' : winReason,
            prize: isDraw ? 0 : (isWinner ? displayPrize : 0),
            isSpectator: sIsSpectator
          };

          durableEmit((s as unknown as Socket), 'halma', {
            success: true,
            data: sData,
            messages: sIsSpectator ? (isDraw ? [this.i18n.translate('ws.games.drawKing', sLang)] : [this.i18n.translate('ws.games.wins', sLang, { username: winnerUsername! })]) : (isDraw ? [this.i18n.translate('ws.games.drawKing', sLang)] : [isWinner ? this.i18n.translate('ws.games.win', sLang) : this.i18n.translate('ws.games.lose', sLang)])
          });
        }
        const gameId = (room.game_id as any)?._id?.toString() || room.game_id?.toString();
        if (gameId) this.roomsGateway.broadcastRoomUpdate(gameId, 'roomDeleted', { id: room_id });
        return;
    }

    const p1NameUser = await this.getCachedUsername(game.player1_id.toString());
    const p2NameUser = await this.getCachedUsername(game.player2_id.toString());

    for (const s of sockets) {
      const sPNum = this.socketSeat(s, game);
      const sIsSpectator = (s as any).data.isSpectator || false;
      const isMyTurn = sIsSpectator ? false : sPNum === game.current_player;
      const sLang = this.getLang(s as unknown as Socket);
      const msg = sIsSpectator ? [this.i18n.translate('ws.games.turnEnded', sLang)] : [(isMyTurn ? this.i18n.translate('ws.games.yourTurn', sLang) : this.i18n.translate('ws.games.opponentEndedTurn', sLang))];
      const sData: any = { board: game.board, yourTurn: isMyTurn, turnTimerSeconds: timerSec, outcome: '', isPlayerOne: sPNum === 1, isSpectator: sIsSpectator };
      if (sIsSpectator) {
        sData.player1 = p1NameUser;
        sData.player2 = p2NameUser;
        sData.turnOf = game.current_player === 1 ? p1NameUser : p2NameUser;
      }
      durableEmit((s as unknown as Socket), 'halma', {
        success: true,
        data: await enrichGamePayload(this.redis, 'halma', room_id, sData, {
          turnStart: game.turn_start_time,
          timerSeconds: timerSec,
        }),
        messages: msg,
      });
    }
  }

  private startTimer(socket: Socket, room_id: string, seconds: number) {
    clearTimer(socket.id);
    const playerId = (socket.data?.player_id as string) || '';
    if (playerId) void this.turnDeadlines.schedule('halma', room_id, playerId, seconds);
    if (process.env.RELIABLE_COMMANDS_ENABLED === 'true') return;
    const t = setTimeout(() => void this.executeHalmaTurnTimeout(room_id), seconds * 1000);
    turnTimers.set(socket.id, t);
  }

  @ReliableInternalAction()
  private async executeHalmaTurnTimeout(room_id: string): Promise<void> {
    await this.turnDeadlines.cancel('halma', room_id);
    const game = await this.halmaModel.findOne({ room_id: new Types.ObjectId(room_id) });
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
          const isWinnerFound = this.socketSeat(s, game) === winnerNum;
          const sLang = this.getLang(s as unknown as Socket);

          durableEmit((s as unknown as Socket), 'halma', {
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
