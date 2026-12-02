import { isPreparing, MATCH_PREPARATION_MS } from '../../../common/ws/match-start';
import { commandContext } from '../../../common/reliable-commands/context';
import { ReliableDisconnectAction, registerReliableDisconnectHandler } from '../../../common/reliable-commands/reliable-commands';
import { validateFleet } from '../../naval-battle/placement.validation';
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
import { ConfigService } from '@nestjs/config';
import { Server, Socket } from 'socket.io';
import { Model, Types } from 'mongoose';
import { buildWebSocketCorsOptions } from '../../../common/cors/origin-policy';
import { applyWsAuth } from '../../../common/guards/ws-auth.middleware';
import { REDIS_CLIENT } from '../../../common/redis/redis.module';
import { BattleshipPlacement, BattleshipPlacementDocument } from '../../naval-battle/schemas/battleship-placement.schema';
import { Room, RoomStatus, RoomPlayer } from '../../room/schemas/room.schema';
import { RoomsGateway } from '../rooms/rooms.gateway';
import { I18nService } from '../../../common/i18n/i18n.service';
import { calculateWinnerSettlement, winnerBalanceUpdate } from '../../../common/utils/game-prize.util';
import { TournamentMatchService } from '../../tournament/services/tournament-match.service';

const turnTimers = new Map<string, ReturnType<typeof setTimeout>>();
const clearTimer = (id: string) => { const t = turnTimers.get(id); if (t) { clearTimeout(t); turnTimers.delete(id); } };

/** History holds shots only: confirming a fleet over REST also records a move, which has no target cell. */
const isShot = (move: any) => Number.isInteger(move?.data?.row) && Number.isInteger(move?.data?.col);

const NAVAL = 'naval-battle';
/** A local legacy timer may fire a moment before the durable row it mirrors; anything earlier than this is stale. */
const EARLY_TIMEOUT_TOLERANCE_MS = 1500;
const reliableCommands = () => process.env.RELIABLE_COMMANDS_ENABLED === 'true';
const turnSecondsOf = (room: any): number => Number(room?.turn_timer_seconds ?? room?.game_id?.turn_timer_seconds ?? 30) || 30;
/** Seconds left in the persisted turn: a resync re-arms the remainder, never a fresh full turn. */
export const remainingTurnSeconds = (room: any, now = Date.now()): number => {
  const limit = turnSecondsOf(room);
  const started = room?.turn_start_time ? new Date(room.turn_start_time).getTime() : now;
  return Math.max(5, Math.ceil(limit - (now - started) / 1000));
};

@WebSocketGateway({ namespace: '/naval-battle', cors: buildWebSocketCorsOptions() })
export class NavalBattleGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect, OnModuleInit {
  @WebSocketServer() server: Server;
  private readonly logger = new Logger(NavalBattleGateway.name);
  private usernameCache = new Map<string, string>();

  private async getCachedUsername(userId: string): Promise<string> {
    if (this.usernameCache.has(userId)) return this.usernameCache.get(userId)!;
    const user = await this.userModel.findById(userId).select('username').lean();
    const username = user?.username || 'Unknown';
    if (user) this.usernameCache.set(userId, username);
    return username;
  }

  constructor(
    @InjectModel(BattleshipPlacement.name) private readonly placementModel: Model<BattleshipPlacementDocument>,
    @InjectModel('Room') private readonly roomModel: Model<any>,
    @InjectModel('User') private readonly userModel: Model<any>,
    private readonly config: ConfigService,
    private readonly roomsGateway: RoomsGateway,
    @Inject(REDIS_CLIENT) private readonly redis: any,
    private readonly i18n: I18nService,
    private readonly grace: GracePeriodService,
    private readonly turnDeadlines: TurnDeadlineService,
    @Optional() private readonly tournamentMatchService?: TournamentMatchService,
  ) {}

  /** Phase B: register the forfeit handler with the distributed grace sweeper. */
  onModuleInit() {
    this.grace.registerHandler('naval-battle', (playerId, roomId) =>
      this.executeForfeit(roomId, playerId),
    );
    this.turnDeadlines.registerHandler('naval-battle', (playerId, roomId) =>
      this.executeNavalTurnTimeout(roomId, playerId),
    );
  }

  afterInit(server: Server) { applyWsAuth(server, this.config, this.redis);
    registerReliableDisconnectHandler((server as any).name, data => this.handleDisconnect({ id: data.id, data: data.data, handshake: { query: {} }, to: (room: string) => (server as any).to(room).except(`player:${data.data.player_id}`) } as unknown as Socket)); }

  async handleConnection(client: Socket) { 
    const player_id = client.data.player_id;
    if (player_id) {
      const room = await this.roomModel.findOne({ 
        status: { $in: [RoomStatus.STARTED, RoomStatus.WAITING] },
        'players.playerId': new Types.ObjectId(player_id)
      });
      if (room) {
        this.logger.log(`[NavalBattle] 🔄 Auto-reconnection detected | player=${player_id} | room=${room._id}`);
        await client.join(room._id.toString());
        client.data.room_id = room._id.toString();
        await this.syncPlayerState(client, room._id.toString(), player_id);
        
        // Phase B: cancel any open disconnect grace via the distributed service.
        await this.grace.cancel('naval-battle', player_id);
      }
    }
    this.logger.log(`[NavalBattle] Connected: ${client.id}`); 
  }

  @ReliableDisconnectAction()
  async handleDisconnect(client: Socket) {
    const { room_id, player_id } = client.data;
    if (!room_id || !player_id) {
       clearTimer(client.id);
       return;
    }

    const room = await this.roomModel.findById(room_id);
    if (!room) return;

    // Store move count to calculate missed shots on reconnection
    const totalMoves = room.players.reduce((count: number, p: any) => count + (p.moves ?? []).filter(isShot).length, 0);
    await this.redis.set(`last_move_index:naval-battle:${room_id}:${player_id}`, totalMoves.toString(), 'EX', 300);

    // Save remaining turn time BEFORE clearing the timer
    if (turnTimers.has(client.id)) {
      await this.redis.set(`timer:naval-battle:${room_id}`, "30", 'EX', 60);
    }
    clearTimer(client.id);
    
    const isSpectator = room.spectators?.some((id: any) => id.toString() === player_id);
    if (isSpectator) {
      const updated = await this.roomModel.findOneAndUpdate({ _id: room_id }, { $pull: { spectators: new Types.ObjectId(player_id) } }, { returnDocument: 'after' });
      durableEmit(client.to(room_id), 'naval-battle', { success: true, data: { spectatorsCount: updated?.spectators?.length || 0 }, messages: [] });
      return;
    }

    this.processForfeit(client, room_id, player_id);
  }

  private getLang(client: Socket): string {
    return (client.handshake?.query?.lang as string) || (client.data?.lang as string) || 'en';
  }

  private async processForfeit(client: Socket, room_id: string, player_id: string) {
    const room = await this.roomModel.findOne({ _id: new Types.ObjectId(room_id), 'players.playerId': new Types.ObjectId(player_id) }).populate('game_id', 'turn_timer_seconds');
    if (!room || room.status === 'finished') return;
    const lang = this.getLang(client);

    if (room.status === 'waiting' || (room.status === 'started' && !room.game_ready_at)) {
      const updated = await this.roomModel.findOneAndUpdate(
        { _id: new Types.ObjectId(room_id), 'players.playerId': new Types.ObjectId(player_id) },
        {
          $pull: { players: { playerId: new Types.ObjectId(player_id) } },
          $set: { status: 'waiting', updated_at: new Date() },
          $unset: { started_at: 1, game_ready_at: 1, start_lock: 1, start_locked_at: 1, current_shooter_id: 1 },
        },
        { returnDocument: 'after' },
      );
      
      const roomOid = new Types.ObjectId(room_id);
      const allPlacements = await this.placementModel.find({ room_id: roomOid });
      const refundAmount = Number(room.bet_amount);
      
      for (const p of allPlacements) {
        if (refundAmount > 0) {
          await gameFinancialUpdate(this.userModel, 'updateOne', [{ _id: p.player_id }, { $inc: { balance: refundAmount } }], room_id);
        }
      }
      await this.placementModel.deleteMany({ room_id: roomOid });

      if (updated && updated.players.length > 0) {
        await this.roomModel.updateOne({ _id: roomOid }, { $set: { 'players.$[].ready': false } });
      }

      const gameIdForLobby = (room.game_id as any)?._id?.toString() || room.game_id?.toString();
      if (updated?.players.length === 0) {
        await this.roomModel.findOneAndDelete({ _id: room_id, players: { $size: 0 } });
        // Phase D: notify lobby subscribers that this empty room is gone.
        if (gameIdForLobby) this.roomsGateway.broadcastRoomUpdate(gameIdForLobby, 'roomDeleted', { id: room_id });
      } else {
        durableEmit(client.to(room_id), 'naval-battle', { success: true, data: { opponentLeft: true, waitingForOpponent: true, resetPlacement: true }, messages: [this.i18n.translate('ws.games.opponentLeft', lang)] });
        // Phase D: refresh lobby player count so the join button re-enables.
        if (gameIdForLobby) {
          const populated = await this.roomModel
            .findById(roomOid)
            .populate('game_id', '-created_at')
            .populate('players.playerId', 'username')
            .lean();
          if (populated) this.roomsGateway.broadcastRoomUpdate(gameIdForLobby, 'roomUpdated', populated);
        }
      }
      return;
    }
    if (room.status === 'started') {
      // Phase B: distributed grace. The 30 s product floor lives inside
      // `GracePeriodService.start`, so this gateway just supplies the remaining
      // turn time and a non-turn fallback of 60 s.
      const limit = ((room.game_id as any)?.turn_timer_seconds || 30) * 1000;
      let remainingTurnSecs = 0;
      if (room.turn_start_time) {
        remainingTurnSecs = Math.ceil((limit - (Date.now() - new Date(room.turn_start_time).getTime())) / 1000);
      }
      const hasStartedPlay = room.players.some((player: any) => (player.moves?.length || 0) > 0);
      await this.grace.start('naval-battle', player_id, room_id, hasStartedPlay ? 30 : 60);
    }
  }

  @ReliableInternalAction()
  private async executeForfeit(room_id: string, player_id: string) {
    const room = await this.roomModel.findOne({ _id: new Types.ObjectId(room_id), status: 'started' });
    if (!room) return;

    const winner_id = room.players.find((p: any) => p.playerId.toString() !== player_id)?.playerId;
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
      durableEmit((s as unknown as Socket), 'naval-battle', {
        success: false,
        data: { outcome: 'opponent_disconnected', gameEnded: true, winner: sIsSpectator ? winnerUsername : winner_id, isSpectator: sIsSpectator },
        messages: sIsSpectator ? [this.i18n.translate('ws.games.winsForfeit', sLang, { username: winnerUsername })] : [this.i18n.translate('ws.games.playerDisconnected', sLang)]
      });
    }
    const gameId = (room.game_id as any)?._id?.toString() || room.game_id?.toString();
    if (gameId) this.roomsGateway.broadcastRoomUpdate(gameId, 'roomDeleted', { id: room_id });
  }

  /** The durable turn deadline row of this room, read inside the current command transaction when there is one. */
  private async readDeadline(room_id: string): Promise<{ player_id: string; expires_at: Date } | null> {
    const db = (this.roomModel as any)?.db;
    if (!db?.collection) return null;
    return db.collection('turn_deadlines').findOne({ game_name: NAVAL, room_id: String(room_id) },
      { session: commandContext.getStore()?.session }) as any;
  }

  /**
   * The persisted shooter of a started match. Rooms started before `current_shooter_id` existed fall back to the
   * durable deadline owner, or to player 1 when nobody has fired yet; the first accepted shot then persists it.
   */
  private async currentShooterId(room: any): Promise<string | null> {
    if (room?.current_shooter_id) return String(room.current_shooter_id);
    const deadline = await this.readDeadline(String(room._id));
    if (deadline?.player_id && room.players.some((p: any) => p.playerId.toString() === String(deadline.player_id))) return String(deadline.player_id);
    const anyShot = room.players.some((p: any) => (p.moves ?? []).some(isShot));
    return anyShot ? null : room.players[0]?.playerId?.toString() ?? null;
  }

  /** On join/get_state: keep the existing deadline; only re-arm when none exists (e.g. lost) — never extend it. */
  private async resumeTurnTimer(client: Socket, room: any, player_id: string): Promise<void> {
    if (isPreparing(room)) return; // the start barrier creates the first deadline
    const room_id = String(room._id);
    const deadline = await this.readDeadline(room_id);
    if (deadline && String(deadline.player_id) === player_id) {
      if (!reliableCommands() && !turnTimers.has(client.id)) {
        const ms = Math.max(1000, new Date(deadline.expires_at).getTime() - Date.now());
        this.armLocalTimer(client, room_id, player_id, ms);
      }
      return;
    }
    this.startTimer(client, room_id, remainingTurnSeconds(room));
  }

  @SubscribeMessage('join')
  @ReliableReadAction()
  async handleJoin(@ConnectedSocket() client: Socket, @MessageBody() payload: { room_id: string }) {
    const player_id = client.data.player_id;
    const room_id = payload?.room_id;
    // Phase B: cancel any open disconnect grace via the distributed service.
    await this.grace.cancel('naval-battle', player_id);

    await this.syncPlayerState(client, room_id, player_id, true);
  }

  @SubscribeMessage('get_state')
  @ReliableReadAction()
  async handleGetState(@ConnectedSocket() client: Socket, @MessageBody() payload: { room_id: string }) {
    await this.syncPlayerState(client, payload?.room_id || client.data.room_id, client.data.player_id);
  }

  private async syncPlayerState(client: Socket, room_id: string, player_id: string, announce = false) {
    const lang = this.getLang(client);
    if (!room_id) return durableEmit(client, 'naval-battle', { success: false, messages: [this.i18n.translate('ws.invalidMessageFormat', lang)] });
    
    const room = await this.roomModel.findById(room_id).populate('game_id', 'turn_timer_seconds');
    if (!room) {
      return durableEmit(client, 'naval-battle', { success: false, messages: [this.i18n.translate('ws.games.gameNotFound', lang)] });
    }
    if (room.status === RoomStatus.FINISHED) return durableEmit(client, 'naval-battle', { success: false, messages: [this.i18n.translate('ws.games.roomInactive', lang)] });

    const isMember = room.players.some((p: any) => p.playerId.toString() === player_id);
    const isSpectator = room.spectators?.some((id: any) => id.toString() === player_id);
    if (!isMember && !isSpectator) return durableEmit(client, 'naval-battle', { success: false, messages: [this.i18n.translate('ws.games.notInRoom', lang)] });

    await client.join(room_id);
    client.data.room_id = room_id;
    client.data.isSpectator = !isMember;

    if (client.data.isSpectator) {
      this.logger.log(`[NavalBattle] 👀 Spectator joined | room=${room_id} | player=${player_id}`);
      const p1Id = room.players[0]?.playerId?.toString();
      const p2Id = room.players[1]?.playerId?.toString();
      const player1 = p1Id ? await this.getCachedUsername(p1Id) : 'Unknown';
      const player2 = p2Id ? await this.getCachedUsername(p2Id) : 'Unknown';

      let shotFrom = 'Unknown';
      if (room.status === RoomStatus.STARTED) {
        const shooterId = await this.currentShooterId(room);
        shotFrom = shooterId ? await this.getCachedUsername(shooterId) : player1;
      }

      return durableEmit(client, 'naval-battle', { success: true, data: {
        waitingForOpponent: false, gameStarted: room.status === RoomStatus.STARTED,
        yourTurn: false, turnTimerSeconds: 30,
        isSpectator: true, spectatorsCount: room.spectators.length,
        player1, player2, shotFrom, turnOf: shotFrom,
        history: room.players.flatMap((p, i) => p.moves.filter(isShot).map(m => ({ ...m.data, player: i === 0 ? player1 : player2 })))
      }, messages: [] });
    }

    // Announce an arrival once, before the match: resyncs and reconnects must not repeat "opponent joined".
    const socketsInRoom = announce && !room.game_ready_at ? await this.server.in(room_id).fetchSockets() : [];
    if (socketsInRoom.length > 1) {
      const username = await this.getCachedUsername(player_id);
      durableEmit(client.to(room_id), 'naval-battle', { success: true, data: { opponentJoined: true, opponentName: username }, messages: [this.i18n.translate('ws.games.opponentJoined', lang, { username })] });
    }

    const p1Id = room.players[0]?.playerId?.toString();
    const p2Id = room.players[1]?.playerId?.toString();
    const player1 = p1Id ? await this.getCachedUsername(p1Id) : 'Unknown';
    const player2 = p2Id ? await this.getCachedUsername(p2Id) : 'Unknown';
    const opponent_id = room.players.find((p: any) => p.playerId.toString() !== player_id)?.playerId?.toString();

    const roomObjId = new Types.ObjectId(room_id);
    const playerObjId = new Types.ObjectId(player_id);
    const opponentObjId = opponent_id ? new Types.ObjectId(opponent_id) : null;

    const myPlacement = await this.placementModel.findOne({ room_id: roomObjId, player_id: playerObjId });
    const opponentPlacement = opponentObjId
      ? await this.placementModel.findOne({ room_id: roomObjId, player_id: opponentObjId })
      : null;
    const lastMoveIndexStr = await this.redis.get(`last_move_index:naval-battle:${room_id}:${player_id}`);

    if (myPlacement) {
      const history = room.players.flatMap((p, i) => p.moves.filter(isShot).map(m => ({ ...m.data, player: i === 0 ? player1 : player2 })));
      
      let missedShots = [];
      if (lastMoveIndexStr) {
        const lastIndex = parseInt(lastMoveIndexStr);
        missedShots = history.slice(lastIndex);
        await this.redis.del(`last_move_index:naval-battle:${room_id}:${player_id}`);
      }

      const placementsReady = Boolean(opponentPlacement);
      const started = room.status === RoomStatus.STARTED;
      // Turn ownership is the persisted shooter, never a per-pod in-memory timer.
      const shooterId = placementsReady && started ? await this.currentShooterId(room) : null;
      const isMyTurn = Boolean(shooterId) && shooterId === player_id;
      const turnOf = shooterId ? (shooterId === p1Id ? player1 : shooterId === p2Id ? player2 : await this.getCachedUsername(shooterId)) : player1;

      if (isMyTurn) await this.resumeTurnTimer(client, room, player_id);

      return durableEmit(client, 'naval-battle', { success: true, data: {
        ships: myPlacement.ships,
        shotsFired: myPlacement.shotsFired,
        shotsReceived: opponentPlacement?.shotsFired || [],
        status: myPlacement.status,
        waitingForOpponent: !placementsReady,
        gameStarted: placementsReady && room.status === RoomStatus.STARTED,
        yourTurn: isMyTurn,
        turnTimerSeconds: 30,
        isSpectator: false,
        player1, player2,
        turnOf,
        history,
        missedShots
      }, messages: [this.i18n.translate('ws.games.roomReconnected', lang)] });
    }

    // The caller learns whether the opponent is already seated, so it never depends on having caught the one-off
    // "opponent joined" broadcast to enable fleet confirmation.
    const opponentName = opponent_id ? await this.getCachedUsername(opponent_id) : null;
    durableEmit(client, 'naval-battle', { success: true, data: { waitingForOpponent: true, isSpectator: false,
      ...(opponentName ? { opponentPresent: true, opponentName } : {}) }, messages: [this.i18n.translate('ws.games.waitingOpponent', lang)] });
  }

  @SubscribeMessage('place_ships')
  @ReliableAction()
  async handlePlaceShips(@ConnectedSocket() client: Socket, @MessageBody() payload: { room_id: string; placements: any[] }) {
    const lang = this.getLang(client);
    const room_id = payload.room_id || client.data.room_id;
    let ships = payload.placements || (payload as any).ships;
    try { ships = validateFleet(ships); } catch {
      return durableEmit(client, 'naval-battle', { success: false, messages: [this.i18n.translate('ws.games.invalidMove', lang)] });
    }
    if (!room_id || !ships) {
      this.logger.warn(`[NavalBattle] ❌ Invalid place_ships payload | player=${client.data.player_id} | payload=${JSON.stringify(payload)} | socketRoom=${client.data.room_id}`);
      return durableEmit(client, 'naval-battle', { success: false, messages: [this.i18n.translate('ws.games.invalidMove', lang)] });
    }
    const player_id = client.data.player_id;

    const room = await this.roomModel.findById(room_id);
    if (!room) return durableEmit(client, 'naval-battle', { success: false, messages: [this.i18n.translate('ws.games.gameNotFound', lang)] });

    if (!room.players.some((p: any) => String(p.playerId) === player_id) || !['waiting', 'started'].includes(room.status)) return durableEmit(client, 'naval-battle', { success: false, messages: ['ROOM_NOT_ACCEPTING_PLACEMENTS'] });
    const existing = await this.placementModel.findOne({ room_id, player_id });
    if (existing) return durableEmit(client, 'naval-battle', { success: false, messages: [this.i18n.translate('ws.games.shipsAlreadyPlaced', lang)] });

    const deducted = await gameFinancialUpdate(this.userModel, 'findOneAndUpdate', [{ _id: player_id, balance: { $gte: room.bet_amount } }, { $inc: { balance: -room.bet_amount } }], room_id);
    if (!deducted) return durableEmit(client, 'naval-battle', { success: false, messages: [this.i18n.translate('ws.games.insufficientBalance', lang)] });

    // Phase A hardening: if placement.create throws (validation, duplicate key,
    // network) we must refund the stake we just took. Previously this could silently
    // charge the player without recording a placement.
    try {
      await this.placementModel.create({ room_id, player_id, ships, status: 'placed' });
    } catch (e) {
      this.logger.error(`[NavalBattle] Placement create failed | room=${room_id} player=${player_id}`, e);
      await gameFinancialUpdate(this.userModel, 'updateOne', [{ _id: player_id }, { $inc: { balance: room.bet_amount } }], room_id)
        .catch((refundErr) =>
          this.logger.error(`[NavalBattle] Placement refund failed | player=${player_id}`, refundErr),
        );
      return durableEmit(client, 'naval-battle', {
        success: false,
        messages: [this.i18n.translate('ws.games.matchmakingError', lang)],
      });
    }

    durableEmit(client, 'naval-battle', { success: true, data: { shipsPlaced: true }, messages: [this.i18n.translate('ws.games.waitingOpponent', lang)] });

    const allPlacements = await this.placementModel.find({ room_id: new Types.ObjectId(room_id) });
    if (allPlacements.length === 2) {
      const startedRoom = await this.roomModel.findById(room_id).populate('game_id');
      if (!startedRoom) return;

      // Phase A hardening: atomic waiting→started transition (was an unconditional
      // updateOne, which allowed concurrent place_ships from both players to both
      // think they had moved the room to "started").
      const transitioned = await this.roomModel.findOneAndUpdate(
        { _id: room_id, status: { $in: ['waiting', 'started'] }, game_ready_at: null },
        { $set: { status: 'started', game_ready_at: new Date(), start_protocol: 1, preparation_deadline_at: new Date(Date.now() + MATCH_PREPARATION_MS),
          // Player 1 fires first; only the persisted shooter may fire.
          current_shooter_id: startedRoom.players[0].playerId } },
        { returnDocument: 'after' },
      );
      if (!transitioned) return;
      await this.placementModel.updateMany({ room_id }, { status: 'ready' });
      
      const timerSeconds = (startedRoom.game_id as any)?.turn_timer_seconds ?? 30;
      const p1Player = startedRoom.players[0].playerId.toString();
      const allSockets = await this.server.in(room_id).fetchSockets();
      
      for (const s of allSockets) {
        const pid = (s as any).data.player_id;
        const sIsSpectator = (s as any).data.isSpectator || false;
        const isTurn = pid === p1Player;
        const sLang = this.getLang(s as unknown as Socket);
        durableEmit((s as unknown as Socket), 'naval-battle', { success: true, data: { gameStarted: true, yourTurn: isTurn && !sIsSpectator, turnTimerSeconds: timerSeconds, waitingForOpponent: false, isSpectator: sIsSpectator }, messages: sIsSpectator ? [this.i18n.translate('ws.games.startedRoom', sLang)] : [isTurn ? this.i18n.translate('ws.games.opponentReady', sLang) : this.i18n.translate('ws.games.opponentReadyWait', sLang)] });
        if (isTurn && !sIsSpectator) this.startTimer(s as unknown as Socket, room_id, timerSeconds);
      }
      const gId = (startedRoom.game_id as any)?._id?.toString() || startedRoom.game_id?.toString();
      const populated = await this.roomModel.findById(room_id).populate('game_id', '-created_at').populate('players.playerId', 'username').lean();
      if (gId) this.roomsGateway.broadcastRoomUpdate(gId, 'roomUpdated', populated);
    }
  }

  @SubscribeMessage('fire')
  @ReliableAction()
  async handleFire(@ConnectedSocket() client: Socket, @MessageBody() payload: { room_id: string; target: { row: number, col: number } }) {
    const lang = this.getLang(client);
    const room_id = payload.room_id || client.data.room_id;
    let { target } = payload;
    
    // Support flattened row/col (compatibility)
    if (!target && (payload as any).row !== undefined && (payload as any).col !== undefined) {
      target = { row: Number((payload as any).row), col: Number((payload as any).col) };
    }

    if (!room_id || !target || !Number.isInteger(target.row) || !Number.isInteger(target.col)
      || target.row < 0 || target.row > 9 || target.col < 0 || target.col > 9) {
      this.logger.warn(`[NavalBattle] ❌ Invalid fire payload | player=${client.data.player_id} | payload=${JSON.stringify(payload)} | socketRoom=${client.data.room_id}`);
      return durableEmit(client, 'naval-battle', { success: false, messages: [this.i18n.translate('ws.games.invalidMove', lang)] });
    }
    const { row, col } = target;
    const player_id = client.data.player_id;
    
    if (client.data.isSpectator) return durableEmit(client, 'naval-battle', { success: false, messages: [this.i18n.translate('ws.games.spectatorActionDenied', lang)] });
    this.logger.log(`[NavalBattle] 💥 Fire received | room=${room_id} | player=${player_id} | target=[${row},${col}]`);

    const room = await this.roomModel.findById(room_id).populate('game_id', 'turn_timer_seconds');
    if (!room || room.status !== 'started') return durableEmit(client, 'naval-battle', { success: false, messages: [this.i18n.translate('ws.games.roomInactive', lang)] });

    const notYourTurn = () => durableEmit(client, 'naval-battle', { success: false, messages: [this.i18n.translate('ws.games.notYourTurn', lang)] });
    // Only the persisted shooter may fire (checked again atomically by the claim below).
    const shooterId = await this.currentShooterId(room);
    if (!shooterId || shooterId !== player_id) {
      this.logger.warn(`[NavalBattle] ⛔ Fire out of turn | room=${room_id} | player=${player_id} | shooter=${shooterId}`);
      return notYourTurn();
    }

    const timerSeconds = turnSecondsOf(room);
    const roomObjId = new Types.ObjectId(room_id);
    const playerObjId = new Types.ObjectId(player_id);
    const myPlacement = await this.placementModel.findOne({ room_id: roomObjId, player_id: playerObjId });
    const opponent = room.players.find((p: any) => p.playerId.toString() !== player_id);
    const opponentPlacement = opponent ? await this.placementModel.findOne({ room_id: roomObjId, player_id: new Types.ObjectId(opponent.playerId.toString()) }) : null;

    if (!opponent || !myPlacement || !opponentPlacement) return durableEmit(client, 'naval-battle', { success: false, messages: [this.i18n.translate('ws.games.placementNotFound', lang)] });

    const previousShots: number[][] = (myPlacement.shotsFired ?? []).map((s: any) => [s[0], s[1]]);
    const alreadyFired = previousShots.some(s => s[0] === row && s[1] === col);
    if (alreadyFired) return durableEmit(client, 'naval-battle', { success: false, messages: [this.i18n.translate('ws.games.alreadyFiredCell', lang)] });

    let hit = false, shipType: string | null = null;
    for (const ship of opponentPlacement.ships) {
      if (ship.cells.some(cell => cell[0] === row && cell[1] === col)) {
        hit = true;
        shipType = ship.type;
        break;
      }
    }

    const shots = [...previousShots, [row, col]];
    const isFired = (cell: number[]) => shots.some(s => s[0] === cell[0] && s[1] === cell[1]);
    const allSunk = opponentPlacement.ships.every(ship => ship.cells.every(isFired));
    let outcome = 'miss';
    if (allSunk) outcome = 'win';
    else if (hit) outcome = opponentPlacement.ships.find(s => s.type === shipType)?.cells.every(isFired) ? 'sunk' : 'hit';

    // Only a plain hit keeps the turn; a miss or a sunk ship passes it (product rule: "You sank the X! Opponent's turn").
    const keepTurn = outcome === 'hit' || outcome === 'win';
    const nextShooterId = keepTurn ? player_id : opponent.playerId.toString();
    const turnStart = new Date();

    // Atomic check + claim: succeeds only while this player is still the shooter, so two concurrent fires cannot
    // both pass after a miss hands the turn over.
    const claimed = await this.roomModel.findOneAndUpdate(
      { _id: roomObjId, status: 'started',
        ...(room.current_shooter_id ? { current_shooter_id: playerObjId } : { $or: [{ current_shooter_id: null }, { current_shooter_id: playerObjId }] }) },
      { $set: { current_shooter_id: new Types.ObjectId(nextShooterId), turn_start_time: turnStart } },
      { returnDocument: 'after' },
    );
    if (!claimed) return notYourTurn();

    // The shot only lands if no other shot of this player landed since we read the board (outcome stays exact).
    const recorded = await this.placementModel.findOneAndUpdate(
      { _id: myPlacement._id, shotsFired: { $size: previousShots.length } },
      { $push: { shotsFired: [row, col] } },
      { returnDocument: 'after' },
    );
    if (!recorded) {
      if (!keepTurn) {
        await this.roomModel.updateOne(
          { _id: roomObjId, status: 'started', current_shooter_id: new Types.ObjectId(nextShooterId), turn_start_time: turnStart },
          { $set: { current_shooter_id: playerObjId } },
        );
      }
      return durableEmit(client, 'naval-battle', { success: false, messages: [this.i18n.translate('ws.games.alreadyFiredCell', lang)] });
    }

    await this.roomModel.updateOne({ _id: roomObjId, 'players.playerId': playerObjId }, { $push: { 'players.$.moves': { data: { row, col, outcome, shipType } } } });

    if (allSunk) {
      const finished = await this.roomModel.findOneAndUpdate(
        { _id: roomObjId, status: 'started' },
        { $set: { status: 'finished', winner: playerObjId, winner_reason: 'normal', finished_at: new Date() } },
        { returnDocument: 'after' },
      );
      if (!finished) return;
      clearTimer(client.id);
      await this.turnDeadlines.cancel(NAVAL, room_id);
      await this.tournamentMatchService?.tryCompleteFromFinishedRoom(finished, player_id, 'normal');
      const settlement = calculateWinnerSettlement(finished.bet_amount, finished.house_edge, finished.players.length);
      const displayPrize = settlement.netPrize;
      await gameFinancialUpdate(this.userModel, 'updateOne', [{ _id: player_id }, winnerBalanceUpdate(settlement)], room_id);
      
      const p1Id = room.players[0]?.playerId?.toString();
      const player1 = await this.getCachedUsername(p1Id);
      const player2 = await this.getCachedUsername(room.players[1]?.playerId?.toString());
      const winnerUsername = await this.getCachedUsername(player_id);

      const sockets = await this.server.in(room_id).fetchSockets();
      for (const s of sockets) {
        const sIsSpectator = (s as any).data.isSpectator || false;
        const sLang = this.getLang(s as unknown as Socket);
        const pid = (s as any).data.player_id;
        const isWinner = pid === player_id;
        const sData: any = { outcome: isWinner ? 'win' : 'lose', youWon: isWinner && !sIsSpectator, winner: isWinner ? (sIsSpectator ? winnerUsername : player_id) : (sIsSpectator ? winnerUsername : player_id), reason: 'normal', row, col, shipType, prize: isWinner ? displayPrize : 0, yourTurn: false, gameEnded: true, isSpectator: sIsSpectator, ...(sIsSpectator ? {} : { yourShot: isWinner }) };
        if (sIsSpectator) { sData.player1 = player1; sData.player2 = player2; sData.shotFrom = winnerUsername; sData.turnOf = winnerUsername; sData.winner = winnerUsername; }
        
        let msg = '';
        if (isWinner) msg = this.i18n.translate('ws.games.winSunk', sLang, { shipType: shipType || '' });
        else if (sIsSpectator) msg = this.i18n.translate('ws.games.wins', sLang, { username: winnerUsername });
        else msg = this.i18n.translate('ws.games.loseSunk', sLang, { shipType: shipType || '' });

        durableEmit((s as unknown as Socket), 'naval-battle', { success: true, data: sData, messages: [msg] });
      }
      
      const gameId = (room.game_id as any)?._id?.toString() || room.game_id?.toString();
      if (gameId) this.roomsGateway.broadcastRoomUpdate(gameId, 'roomDeleted', { id: room_id });
      return;
    }

    const shooterUsername = await this.getCachedUsername(player_id);
    const sockets = await this.server.in(room_id).fetchSockets();
    
    clearTimer(client.id);
    // The durable deadline always follows the persisted shooter, even when the next shooter is not connected.
    const nextSocket = keepTurn
      ? client
      : sockets.find(s => (s as any).data.player_id === nextShooterId && !(s as any).data.isSpectator) as unknown as Socket | undefined;
    this.scheduleTurn(room_id, nextShooterId, timerSeconds, nextSocket);

    const p1Id = room.players[0]?.playerId?.toString();
    const player1 = await this.getCachedUsername(p1Id);
    const player2 = await this.getCachedUsername(room.players[1]?.playerId?.toString());

    for (const s of sockets) {
      const sIsSpectator = (s as any).data.isSpectator || false;
      const sLang = this.getLang(s as unknown as Socket);
      const pid = (s as any).data.player_id;
      const isShooter = pid === player_id;
      // yourShot tells each player which board the shot belongs to; a local "I just fired" flag gets lost on resyncs.
      const sData: any = { outcome, row, col, shipType: (outcome === 'sunk' ? shipType : null), yourTurn: (isShooter ? keepTurn : !keepTurn) && !sIsSpectator, turnTimerSeconds: timerSeconds, isSpectator: sIsSpectator, ...(sIsSpectator ? {} : { yourShot: isShooter }) };
      if (sIsSpectator) { sData.player1 = player1; sData.player2 = player2; sData.shotFrom = shooterUsername; sData.turnOf = keepTurn ? shooterUsername : (player_id === p1Id ? player2 : player1); }

      let msg = '';
      if (isShooter) {
        if (outcome === 'miss') msg = this.i18n.translate('ws.games.shotMiss', sLang);
        else if (outcome === 'sunk') msg = this.i18n.translate('ws.games.shotSunk', sLang, { shipType: shipType || '' });
        else msg = this.i18n.translate('ws.games.shotHit', sLang);
      } else {
        if (sIsSpectator) msg = outcome === 'miss' ? this.i18n.translate('ws.games.shotMiss', sLang) : this.i18n.translate('ws.games.shotHit', sLang);
        else {
          if (outcome === 'miss') msg = this.i18n.translate('ws.games.opponentMiss', sLang);
          else if (outcome === 'sunk') msg = this.i18n.translate('ws.games.opponentSunk', sLang, { shipType: shipType || '' });
          else msg = this.i18n.translate('ws.games.opponentHit', sLang);
        }
      }
      durableEmit((s as unknown as Socket), 'naval-battle', { success: true, data: sData, messages: [msg] });
    }
  }

  /** Starts a full (or resumed) turn for the socket's player: durable deadline + legacy local timer. */
  public startTimer(socket: Socket, room_id: string, seconds: number) {
    if (!socket?.id) return;
    const playerId = (socket.data?.player_id as string) || '';
    if (!playerId) return;
    this.scheduleTurn(room_id, playerId, seconds, socket);
  }

  /** The durable deadline is the source of truth; the in-process timer is only a low-latency mirror on the legacy path. */
  private scheduleTurn(room_id: string, playerId: string, seconds: number, socket?: Socket) {
    if (socket?.id) clearTimer(socket.id);
    void this.turnDeadlines.schedule(NAVAL, room_id, playerId, seconds);
    if (socket?.id && !reliableCommands()) this.armLocalTimer(socket, room_id, playerId, seconds * 1000);
  }

  private armLocalTimer(socket: Socket, room_id: string, playerId: string, ms: number) {
    clearTimer(socket.id);
    turnTimers.set(socket.id, setTimeout(() => void this.executeNavalTurnTimeout(room_id, playerId), ms));
  }

  /**
   * `deadlinePlayerId` is the player the expired deadline/timer was armed for. Only the persisted current shooter
   * can lose on time; a deadline for anyone else is stale and is re-armed for the real shooter instead.
   */
  @ReliableInternalAction()
  private async executeNavalTurnTimeout(room_id: string, deadlinePlayerId?: string): Promise<void> {
    const room = await this.roomModel.findById(room_id).populate('game_id', 'turn_timer_seconds');
    if (!room || room.status !== 'started') {
      await this.turnDeadlines.cancel(NAVAL, room_id);
      return;
    }

    const shooterId = await this.currentShooterId(room);
    if (!shooterId || !deadlinePlayerId || shooterId !== deadlinePlayerId) {
      this.logger.warn(`[NavalBattle] Stale turn deadline ignored | room=${room_id} | deadlinePlayer=${deadlinePlayerId} | shooter=${shooterId}`);
      if (shooterId) await this.turnDeadlines.schedule(NAVAL, room_id, shooterId, remainingTurnSeconds(room));
      return;
    }
    // A legacy local timer can outlive its turn (e.g. hit → renewed deadline on another pod): the durable row decides.
    const deadline = await this.readDeadline(room_id);
    if (deadline && String(deadline.player_id) === shooterId
      && new Date(deadline.expires_at).getTime() > Date.now() + EARLY_TIMEOUT_TOLERANCE_MS) return;

    await this.turnDeadlines.cancel(NAVAL, room_id);
    const winnerId = room.players.find((p: any) => p.playerId.toString() !== shooterId)?.playerId;
    if (!winnerId) return;

    const finished = await this.roomModel.findOneAndUpdate(
      { _id: room._id, status: 'started',
        ...(room.current_shooter_id ? { current_shooter_id: new Types.ObjectId(shooterId) } : {}) },
      { $set: { status: 'finished', winner: winnerId, winner_reason: 'timeout', finished_at: new Date() } },
      { returnDocument: 'after' },
    );
    if (!finished) return;

    await this.tournamentMatchService?.tryCompleteFromFinishedRoom(
      finished,
      winnerId.toString(),
      'timeout',
    );
    const settlement = calculateWinnerSettlement(finished.bet_amount, finished.house_edge, finished.players.length);
    const displayPrize = settlement.netPrize;
    await gameFinancialUpdate(this.userModel, 'updateOne', [{ _id: winnerId }, winnerBalanceUpdate(settlement)], room_id);

    const winnerUsername = await this.getCachedUsername(winnerId.toString());
    const sockets = await this.server.in(room_id).fetchSockets();
    for (const s of sockets) {
      const sLang = this.getLang(s as unknown as Socket);
      const socketPlayerId = (s as any).data.player_id;
      const isWinner = socketPlayerId === winnerId.toString();
      const sIsSpectator = (s as any).data.isSpectator || false;
      durableEmit((s as unknown as Socket), 'naval-battle', {
        success: true,
        data: { gameEnded: true, outcome: isWinner ? 'win' : 'timeout_loss', youWon: isWinner && !sIsSpectator, winner: sIsSpectator ? winnerUsername : winnerId, reason: 'timeout', prize: isWinner ? displayPrize : 0, isSpectator: sIsSpectator },
        messages: sIsSpectator ? [this.i18n.translate('ws.games.winsTimeout', sLang, { username: winnerUsername })] : [isWinner ? this.i18n.translate('ws.games.timeoutWin', sLang) : this.i18n.translate('ws.games.timeoutLoss', sLang)]
      });
    }

    const gameId = (room.game_id as any)?._id?.toString() || room.game_id?.toString();
    if (gameId) this.roomsGateway.broadcastRoomUpdate(gameId, 'roomDeleted', { id: room_id });
  }
}
