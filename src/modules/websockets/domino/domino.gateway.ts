import { ReliableDisconnectAction, registerReliableDisconnectHandler } from '../../../common/reliable-commands/reliable-commands';
import { durableEmit, ReliableAction, ReliableInternalAction, ReliableReadAction } from '../../../common/reliable-commands/reliable-commands';
import { gameFinancialUpdate } from '../../payments/game-finance';
import {
  WebSocketGateway, WebSocketServer, SubscribeMessage,
  MessageBody, ConnectedSocket, OnGatewayConnection, OnGatewayDisconnect, OnGatewayInit,
} from '@nestjs/websockets';
import { Inject, Logger, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { GracePeriodService } from '../../../common/grace-period/grace-period.service';
import { TurnDeadlineService } from '../../../common/turn-deadline/turn-deadline.service';
import { ConfigService } from '@nestjs/config';
import { Server, Socket } from 'socket.io';
import { Model, Types } from 'mongoose';
import { buildWebSocketCorsOptions } from '../../../common/cors/origin-policy';
import { applyWsAuth } from '../../../common/guards/ws-auth.middleware';
import { REDIS_CLIENT } from '../../../common/redis/redis.module';
import { RoomsGateway } from '../rooms/rooms.gateway';
import { DominoGame, DominoGameDocument } from './schemas/domino-game.schema';
import { deal, getStartingPlayerIndex, getNextActivePlayerIndex, hasValidMoves, validateMove, getDominoGameResult, normalizeOpenEnds, isValidTilePayload, isValidSide, canPass, canDraw, Tile } from './domino-game.logic';
import { I18nService } from '../../../common/i18n/i18n.service';
import { calculateWinnerSettlement, winnerDisplayedPrize, winnerBalanceUpdate } from '../../../common/utils/game-prize.util';
import {
  buildFinishedRoomSyncData,
  emitDbOpponentJoinedIfPresent,
  initialTurnDeadlineSeconds,
  scheduleWaitingRoomReconcile,
  waitForGameDocument,
} from '../../../common/ws/waiting-room-sync.util';
import {
  acquireGameStartLease,
  publishGameStarted,
  releaseGameStartLease,
} from '../../../common/ws/game-start-coordinator';
import { recordGameAuditAction } from '../../../common/game-audit-evidence.util';

const turnTimers = new Map<string, ReturnType<typeof setTimeout>>();
const clearTimer = (id: string) => { const t = turnTimers.get(id); if (t) { clearTimeout(t); turnTimers.delete(id); } };

@WebSocketGateway({ namespace: '/domino', cors: buildWebSocketCorsOptions() })
export class DominoGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect, OnModuleInit {
  @WebSocketServer() server: Server;
  private readonly logger = new Logger(DominoGateway.name);
  private usernameCache = new Map<string, string>();

  private async getCachedUsername(userId: string): Promise<string> {
    if (this.usernameCache.has(userId)) return this.usernameCache.get(userId)!;
    const user = await this.userModel.findById(userId).select('username').lean();
    const username = user?.username?.trim() || '';
    if (user) this.usernameCache.set(userId, username);
    return username;
  }

  private getLang(client: Socket): string {
    return (client.handshake?.query?.lang as string) || (client.data?.lang as string) || 'en';
  }

  constructor(
    @InjectModel(DominoGame.name) private readonly dominoModel: Model<DominoGameDocument>,
    @InjectModel('Room') private readonly roomModel: Model<any>,
    @InjectModel('User') private readonly userModel: Model<any>,
    private readonly config: ConfigService,
    private readonly roomsGateway: RoomsGateway,
    @Inject(REDIS_CLIENT) private readonly redis: any,
    private readonly i18n: I18nService,
    private readonly grace: GracePeriodService,
    private readonly turnDeadlines: TurnDeadlineService,
  ) {}

  /**
   * Phase B: register the forfeit handler. Domino previously had NO scheduled forfeit
   * on disconnect (Redis grace key only routed reconnects), leaving matches
   * indefinitely stuck. This wires up the distributed sweeper.
   */
  onModuleInit() {
    this.grace.registerHandler('domino', (playerId, roomId) =>
      this.eliminatePlayer(roomId, playerId, 'forfeit'),
    );
    this.turnDeadlines.registerHandler('domino', (playerId, roomId) =>
      this.eliminatePlayer(roomId, playerId, 'timeout'),
    );
  }

  private async runWithRetry<T>(fn: () => Promise<T>, maxRetries = 3): Promise<T> {
    let lastError;
    for (let i = 0; i < maxRetries; i++) {
      try {
        return await fn();
      } catch (error) {
        if (error.name === 'VersionError' || error.message?.includes('version')) {
          this.logger.warn(`[Domino] 🔄 Version collision detected, retrying... (${i + 1}/${maxRetries})`);
          lastError = error;
          await new Promise(resolve => setTimeout(resolve, 50 * (i + 1))); // Incremental backoff
          continue;
        }
        throw error;
      }
    }
    this.logger.error(`[Domino] ❌ Max retries reached for game action`);
    throw lastError;
  }

  afterInit(server: Server) { applyWsAuth(server, this.config, this.redis);
    registerReliableDisconnectHandler((server as any).name, data => this.handleDisconnect({ id: data.id, data: data.data, handshake: { query: {} }, to: (room: string) => (server as any).to(room).except(`player:${data.data.player_id}`) } as unknown as Socket)); }

  handleConnection(client: Socket) { this.logger.log(`[Domino] Connected: ${client.id}`); }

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
      const updated = await this.roomModel.findOneAndUpdate({ _id: roomObjId }, { $pull: { spectators: playerObjId } }, { returnDocument: 'after' });
      durableEmit(client.to(room_id), 'domino', { success: true, data: { spectatorsCount: updated?.spectators?.length || 0 }, messages: [] });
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
        await this.roomModel.findOneAndDelete({ _id: roomObjId, players: { $size: 0 } });
        // Phase D: lobby must learn that this empty waiting room was deleted.
        if (gameIdForLobby) this.roomsGateway.broadcastRoomUpdate(gameIdForLobby, 'roomDeleted', { id: room_id });
      } else {
        const username = (await this.getCachedUsername(player_id)).trim();
        const maxPlayers = room.player_limit || room.game_id?.max_players || 2;
        const lang = this.getLang(client);
        durableEmit(client.to(room_id), 'domino', {
          success: true,
          data: {
            opponentLeft: true,
            waitingForOpponent: true,
            playerLeft: username,
            playersRemaining: updated.players.length,
            playersRequired: maxPlayers,
          },
          messages: [
            username
              ? this.i18n.translate('ws.domino.playerLeftWaiting', lang, { username })
              : this.i18n.translate('ws.domino.playerLeftWaitingGeneric', lang),
          ],
        });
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
      const reason = client.data.eliminationReason || 'forfeit';
      if (reason === 'timeout') {
        // Already a timeout elimination, proceed
        await this.eliminatePlayer(room_id, player_id, reason);
        return;
      }

      // Phase B: accidental disconnect — distributed grace via GracePeriodService.
      // Previously Domino only persisted a Redis grace key but never scheduled the
      // forfeit, so a match could hang indefinitely if the player never came back.
      const game = await this.dominoModel.findOne({ room_id: roomObjId });
      let remainingTurnSecs = 0;
      if (game) {
        const currentPlayerId = game.player_ids[game.current_player_index]?.toString();
        if (currentPlayerId === player_id && game.turn_start_time) {
          const limit = (room.game_id?.turn_timer_seconds || 30) * 1000;
          remainingTurnSecs = Math.ceil((limit - (Date.now() - game.turn_start_time.getTime())) / 1000);
        }
      }
      const hasStartedPlay = room.players.some((player: any) => (player.moves?.length || 0) > 0);
      await this.grace.start('domino', player_id, room_id, hasStartedPlay ? 30 : 60);
    }
  }

  @SubscribeMessage('join')
  @ReliableReadAction()
  async handleJoin(@ConnectedSocket() client: Socket, @MessageBody() payload: { room_id: string }) {
    const lang = this.getLang(client);
    const player_id = client.data.player_id;
    const room_id = payload?.room_id;
    // Phase B: cancel any open disconnect grace via the distributed service.
    await this.grace.cancel('domino', player_id);

    if (!room_id) return durableEmit(client, 'domino', { success: false, messages: [this.i18n.translate('ws.invalidMessageFormat', lang)] });
    
    const room = await this.roomModel.findById(room_id).populate('game_id', 'turn_timer_seconds max_players');
    if (!room) return durableEmit(client, 'domino', { success: false, messages: [this.i18n.translate('ws.games.gameNotFound', lang)] });
    if (room.status === 'finished') {
      return durableEmit(client, 'domino', {
        success: true,
        messages: [this.i18n.translate('ws.games.playerDisconnected', lang)],
        data: buildFinishedRoomSyncData(room, player_id),
      });
    }

    await client.join(room_id);
    client.data.room_id = room_id;

    // Check if player is eliminated in an active game
    const game = await this.dominoModel.findOne({ room_id });
    const isMember = room.players.some((p: any) => p.playerId.toString() === player_id);
    const isEliminated = game?.eliminated_players?.includes(player_id);
    client.data.isSpectator = !isMember || isEliminated;

    if (client.data.isSpectator) {
      this.logger.log(`[Domino] 👀 User joined as SPECTATOR | room=${room_id} | player=${player_id} | isMember=${isMember}`);
      if (game) {
        const currentTurnPlayerId = game.player_ids[game.current_player_index]?.toString();
        const turnUsername = await this.getCachedUsername(currentTurnPlayerId);
        const handCount = Object.fromEntries(Array.from(game.hands.entries()).map(([id, h]) => [id, h.length]));
        
        const playersData: any = {};
        for (let i = 0; i < room.players.length; i++) {
          playersData[`player${i + 1}`] = await this.getCachedUsername(room.players[i].playerId.toString());
        }
        const playerOrder = game.player_ids.map((id: any) => id.toString());
        const usernames = Object.fromEntries(
          playerOrder.map((id: string, index: number) => [
            id,
            playersData[`player${index + 1}`] || '',
          ]),
        );

        durableEmit(client, 'domino', {
          success: true, messages: [], data: {
            board: game.board, hand: [],
            boneyardCount: game.boneyard.length,
            yourTurn: false, turnTimerSeconds: 30,
            currentTurnUsername: turnUsername,
            waitingForOpponent: false, gameStarted: true,
            isSpectator: true, youWon: false,
            spectatorsCount: room.spectators.length,
            handCount,
            playerOrder,
            usernames,
            ...playersData,
            shotFrom: turnUsername,
            turnOf: turnUsername,
            history: room.players.flatMap((p, i) => p.moves.map(m => ({ ...m.data, player: playersData[`player${i + 1}`] })))
          }
        });
        durableEmit(client.to(room_id), 'domino', { success: true, data: { spectatorsCount: room.spectators.length }, messages: [] });
        return;
      } else {
        return durableEmit(client, 'domino', { success: false, messages: [this.i18n.translate('ws.games.gameNotFound', lang)] });
      }
    }

    const playerIndex = room.players.findIndex((p: any) => p.playerId.toString() === player_id);
    client.data.playerNum = playerIndex + 1;

    if (room.status === 'started' && game) {
      const currentTurnPlayerId = game.player_ids[game.current_player_index]?.toString();
      const isMyTurn = currentTurnPlayerId === player_id;
      const turnUsername = await this.getCachedUsername(currentTurnPlayerId);
      const handCount = Object.fromEntries(Array.from(game.hands.entries()).map(([id, h]) => [id, h.length]));

      const playersData: any = {};
      for (let i = 0; i < room.players.length; i++) {
        playersData[`player${i + 1}`] = await this.getCachedUsername(room.players[i].playerId.toString());
      }
      const playerOrder = game.player_ids.map((id: any) => id.toString());
      const usernames = Object.fromEntries(
        playerOrder.map((id: string, index: number) => [
          id,
          playersData[`player${index + 1}`] || '',
        ]),
      );

      // Phase B: compute the actual remaining turn time and arm a fresh server-side
      // timer for the reconnecting player if it's their turn. Previously the client
      // always saw `turnTimerSeconds: 30`, hiding how much real time was left, and
      // the in-process turn timeout died when the original socket dropped.
      const totalTimerSeconds = (room.game_id as any)?.turn_timer_seconds || 30;
      const elapsed = game.turn_start_time
        ? Math.floor((Date.now() - game.turn_start_time.getTime()) / 1000)
        : 0;
      const remaining = Math.max(5, totalTimerSeconds - elapsed);
      if (isMyTurn) {
        this.startTimer(client, room_id, remaining);
      }

      this.logger.log(`[Domino] 🏠 Re-joined STARTED game | room=${room_id} | player=${player_id} | asSpectator=${client.data.isSpectator}`);

      return durableEmit(client, 'domino', {
        success: true, messages: [], data: {
          board: game.board, hand: game.hands.get(player_id) || [],
          boneyardCount: game.boneyard.length,
          yourTurn: isMyTurn, turnTimerSeconds: remaining,
          currentTurnUsername: turnUsername,
          waitingForOpponent: false, gameStarted: true, youWon: false, isSpectator: false,
          handCount,
          playerOrder,
          usernames,
          ...playersData,
          shotFrom: turnUsername,
          turnOf: turnUsername,
          history: room.players.flatMap((p, i) => p.moves.map(m => ({ ...m.data, player: playersData[`player${i + 1}`] })))
        }
      });
    }

    const maxPlayers = room.player_limit || room.game_id?.max_players || 2;

    durableEmit(client, 'domino', {
      success: true,
      data: { waitingForOpponent: true, isPlayerOne: playerIndex === 0, playersJoined: room.players.length, maxPlayers, isSpectator: false },
      messages: [this.i18n.translate('ws.games.waitingOpponent', lang)],
    });

    await emitDbOpponentJoinedIfPresent({
      room,
      joiningPlayerId: player_id,
      getUsername: (id) => this.getCachedUsername(id),
      notifyJoiner: (opponentName) => {
        durableEmit(client, 'domino', {
          success: true,
          data: { opponentJoined: true, opponentName, waitingForOpponent: true, playersJoined: room.players.length, maxPlayers },
          messages: [this.i18n.translate('ws.games.opponentJoined', lang, { username: opponentName })],
        });
      },
      notifyOthers: (joinerName) => {
        durableEmit(client.to(room_id), 'domino', {
          success: true,
          data: { opponentJoined: true, opponentName: joinerName, waitingForOpponent: true, playersJoined: room.players.length, maxPlayers },
          messages: [this.i18n.translate('ws.games.opponentJoined', lang, { username: joinerName })],
        });
      },
    });

    const readyRoom = await this.roomModel.findOneAndUpdate(
      {
        _id: room_id,
        status: { $in: ['waiting', 'started'] },
        'players.playerId': new Types.ObjectId(player_id),
      },
      { $set: { 'players.$.ready': true, 'players.$.ready_at': new Date(), 'players.$.game_socket_joined_at': new Date() } },
      { returnDocument: 'after' },
    ).populate('game_id', 'turn_timer_seconds max_players');
    const authoritativeRoom = readyRoom || room;

    if (
      authoritativeRoom.players.length >= maxPlayers &&
      authoritativeRoom.players.every((player: any) => player.ready) &&
      (authoritativeRoom.status === 'waiting' || authoritativeRoom.status === 'started')
    ) {
      await this.tryStartDominoGame(room_id, lang);
      const durableGame = await waitForGameDocument(this.dominoModel, room_id);
      if (durableGame) return this.handleJoin(client, payload);
    }
    scheduleWaitingRoomReconcile(room_id, () => this.tryStartDominoGame(room_id, lang));
  }

  @SubscribeMessage('get_state')
  @ReliableReadAction()
  async handleGetState(@ConnectedSocket() client: Socket, @MessageBody() payload: { room_id: string }) {
    return this.handleJoin(client, payload);
  }

  @ReliableInternalAction()
  private async tryStartDominoGame(room_id: string, lang: string): Promise<void> {
    const room = await this.roomModel.findById(room_id).populate('game_id', 'turn_timer_seconds max_players');
    if (!room || (room.status !== 'waiting' && room.status !== 'started')) return;

    const maxPlayers = room.player_limit || room.game_id?.max_players || 2;
    if (room.players.length < maxPlayers || !room.players.every((player: any) => player.ready)) return;

    const lease = await acquireGameStartLease(this.roomModel, room_id);
    if (!lease) return;

    const playerIds = room.players.map((p: any) => p.playerId);
    const paid: Types.ObjectId[] = [];
    let createdGameId: Types.ObjectId | null = null;

    const compensate = async (errKey: string, reason: string) => {
      this.logger.error(`event=domino_start_failed room=${room_id} reason=${reason}`);
      for (const pid of paid) {
        await gameFinancialUpdate(this.userModel, 'updateOne', [{ _id: pid }, { $inc: { balance: room.bet_amount } }], room_id)
          .catch((e) => this.logger.error(`[Domino] Refund failed | player=${pid}`, e));
      }
      if (createdGameId) {
        await this.dominoModel
          .deleteOne({ _id: createdGameId })
          .catch((e) => this.logger.error(`[Domino] Game cleanup failed | room=${room_id}`, e));
      }
      await releaseGameStartLease(this.roomModel, room_id, lease.token)
        .catch((e) => this.logger.error(`[Domino] Room status reset failed | room=${room_id}`, e));
      durableEmit(this.server
        .to(room_id), 'domino', { success: false, messages: [this.i18n.translate(errKey, lang)] });
    };

    let allPaid = true;
    for (const pid of playerIds) {
      const deducted = await gameFinancialUpdate(this.userModel, 'findOneAndUpdate', [{ _id: pid, balance: { $gte: room.bet_amount } }, { $inc: { balance: -room.bet_amount } }], room_id);
      if (!deducted) { allPaid = false; break; }
      paid.push(pid);
    }
    if (!allPaid) {
      await compensate('ws.games.insufficientBalance', 'insufficient_balance');
      return;
    }

    let hands: Map<string, any>;
    let boneyard: any[];
    let startIdx: number;
    try {
      const dealt = deal(playerIds.map((p: any) => p.toString()));
      hands = dealt.hands;
      boneyard = dealt.boneyard;
      startIdx = getStartingPlayerIndex(playerIds.map((p: any) => p.toString()), hands);
    } catch (e) {
      this.logger.error(`[Domino] Deal failed | room=${room_id}`, e);
      await compensate('ws.games.matchmakingError', 'deal_failed');
      return;
    }

    const handsRecord: Record<string, any> = {};
    hands.forEach((v, k) => { handsRecord[k] = v; });
    try {
      const created = await this.dominoModel.create({ room_id, player_ids: playerIds, hands: handsRecord, boneyard, current_player_index: startIdx, turn_start_time: new Date() });
      createdGameId = created._id;
    } catch (e) {
      this.logger.error(`[Domino] Game create failed | room=${room_id}`, e);
      await compensate('ws.games.matchmakingError', 'game_create_failed');
      return;
    }

    // Publish `started` only after the private hands and turn are durable. A
    // reconnect that observes started can now always obtain a complete snapshot.
    const started = await publishGameStarted(this.roomModel, room_id, lease.token);
    if (!started) {
      await compensate('ws.games.matchmakingError', 'start_lease_lost');
      return;
    }

    const timerSec = room.game_id?.turn_timer_seconds ?? 30;
    const startingPlayerId = playerIds[startIdx].toString();
    const startingUsername = await this.getCachedUsername(startingPlayerId);
    const playerOrder = playerIds.map((id: any) => id.toString());
    const usernames: Record<string, string> = {};
    for (const id of playerOrder) usernames[id] = await this.getCachedUsername(id);
    const handCount = Object.fromEntries(
      playerOrder.map((id) => [id, (hands.get(id) || []).length]),
    );
    const freshSockets = await this.server.in(room_id).fetchSockets();
    for (const s of freshSockets) {
      const pid = (s as any).data.player_id;
      const sIsSpectator = (s as any).data.isSpectator || false;
      const myHand = sIsSpectator ? [] : (hands.get(pid) || []);
      const isMyTurn = sIsSpectator ? false : startingPlayerId === pid;
      const sLang = this.getLang(s as unknown as Socket);
      durableEmit((s as unknown as Socket), 'domino', { success: true, data: { hand: myHand, board: [], boneyardCount: boneyard.length, yourTurn: isMyTurn, turnTimerSeconds: timerSec, currentTurnUsername: startingUsername, gameStarted: true, waitingForOpponent: false, isSpectator: sIsSpectator, handCount, playerOrder, usernames }, messages: sIsSpectator ? [this.i18n.translate('ws.games.gameStarted', sLang)] : [isMyTurn ? this.i18n.translate('ws.games.yourTurn', sLang) : this.i18n.translate('ws.games.gameStarted', sLang)] });
      if (isMyTurn) {
        this.startTimer(
          s as unknown as Socket,
          room_id,
          initialTurnDeadlineSeconds(timerSec),
        );
      }
    }
    const gId = (room.game_id as any)?._id?.toString() || room.game_id?.toString();
    const populated = await this.roomModel.findById(room_id).populate('game_id', '-created_at').populate('players.playerId', 'username').lean();
    if (gId) this.roomsGateway.broadcastRoomUpdate(gId, 'roomUpdated', populated);
  }

  @SubscribeMessage('move')
  @ReliableAction()
  async handleMove(@ConnectedSocket() client: Socket, @MessageBody() payload: { room_id: string; tile: number[]; side: 'left' | 'right' }) {
    const lang = this.getLang(client);
    if (client.data.isSpectator) return durableEmit(client, 'domino', { success: false, messages: [this.i18n.translate('ws.games.spectatorActionDenied', lang)] });
    const room_id = payload?.room_id || client.data.room_id;
    const { tile, side } = payload || ({} as any);
    const player_id = client.data.player_id;
    if (!room_id || !isValidTilePayload(tile) || !isValidSide(side)) {
      this.logger.warn(`[Domino] ❌ Invalid move payload | player=${player_id} | payload=${JSON.stringify(payload)} | socketRoom=${client.data.room_id}`);
      return durableEmit(client, 'domino', { success: false, messages: [this.i18n.translate('ws.games.invalidMove', lang)] });
    }

    await this.runWithRetry(async () => {
      const game = await this.dominoModel.findOne({ room_id: new Types.ObjectId(room_id) });
      if (!game) throw new Error('Game not found');
      if (game.player_ids[game.current_player_index]?.toString() !== player_id) throw new Error('Not your turn');

      const { valid, flippedTile } = validateMove(tile as [number, number], side, normalizeOpenEnds(game.open_ends));
      if (!valid) {
        this.logger.warn(`[Domino] ❌ Invalid move (validation failed) | player=${player_id} | tile=${JSON.stringify(tile)} | side=${side} | open_ends=${JSON.stringify(game.open_ends)}`);
        durableEmit(client, 'domino', { success: false, messages: [this.i18n.translate('ws.games.invalidMove', lang)] });
        return;
      }

      const hand = game.hands.get(player_id) || [];
      const t0 = Number(tile[0]), t1 = Number(tile[1]);
      const tileIdx = hand.findIndex(([v1, v2]) => (v1 === t0 && v2 === t1) || (v1 === t1 && v2 === t0));

      if (tileIdx === -1) {
        this.logger.warn(`[Domino] ❌ Invalid move (tile not in hand) | player=${player_id} | tile=${JSON.stringify(tile)} | hand=${JSON.stringify(hand)}`);
        durableEmit(client, 'domino', { success: false, messages: [this.i18n.translate('ws.games.invalidMove', lang)] });
        return;
      }

      // Record move in room
      await this.roomModel.updateOne(
        { _id: new Types.ObjectId(room_id), 'players.playerId': new Types.ObjectId(player_id) },
        {
          $inc: { 'players.$.action_count': 1 },
          $set: { 'players.$.last_action_at': new Date() },
          $push: { 'players.$.moves': { data: { tile, side, type: 'move', at: new Date() } } },
        }
      );

      // Immutable state updates
      const newHand = hand.filter((_, i) => i !== tileIdx);
      game.hands.set(player_id, newHand);

      if (side === 'left') {
        game.board = [flippedTile, ...game.board];
        game.open_ends = { left: flippedTile[0], right: game.board.length === 1 ? flippedTile[1] : game.open_ends?.right };
      } else {
        game.board = [...game.board, flippedTile];
        game.open_ends = { right: flippedTile[1], left: game.board.length === 1 ? flippedTile[0] : game.open_ends?.left };
      }

      game.consecutive_passes = 0;
      const playerIdsStr = game.player_ids.map((p: any) => p.toString());
      const eliminated = game.eliminated_players || [];
      game.current_player_index = getNextActivePlayerIndex(game.current_player_index, playerIdsStr, eliminated);
      game.turn_start_time = new Date();

      const handsObj = Object.fromEntries(game.hands);
      const result = getDominoGameResult(new Map(Object.entries(handsObj)) as Map<string, any>, game.consecutive_passes, playerIdsStr, eliminated);

      const room = await this.roomModel.findById(room_id);
      if (result.finished && room) {
        room.status = 'finished'; room.winner_reason = result.reason; room.finished_at = new Date();
        if (result.winner) {
          room.winner = new Types.ObjectId(result.winner);
          const settlement = calculateWinnerSettlement(
            room.bet_amount,
            room.house_edge,
            room.players.length,
          );
          await gameFinancialUpdate(this.userModel, 'updateOne', [{ _id: result.winner }, winnerBalanceUpdate(settlement)], room_id);
        }
        await room.save();
        const gameId = (room.game_id as any)?._id?.toString() || room.game_id?.toString();
        if (gameId) this.roomsGateway.broadcastRoomUpdate(gameId, 'roomDeleted', { id: room_id });
      }

      game.markModified('hands');
      game.markModified('board');
      game.markModified('open_ends');
      await game.save();

      this.logger.log(`[Domino] ✅ Move SUCCESS | player=${player_id} | tile=${JSON.stringify(tile)} | boardLen=${game.board.length} | ends=${JSON.stringify(game.open_ends)} | tilesRemaining=${newHand.length}`);

      const handCount = Object.fromEntries(Array.from(game.hands.entries()).map(([id, h]) => [id, h.length]));
      const sockets = await this.server.in(room_id).fetchSockets();
      const nextPlayerId = game.player_ids[game.current_player_index].toString();
      const nextUsername = await this.getCachedUsername(nextPlayerId);
      const timerSec = 30;

      clearTimer(client.id);
      const nextPlayerSocket = sockets.find(s => (s as any).data.player_id === nextPlayerId);
      if (!result.finished && nextPlayerSocket) this.startTimer(nextPlayerSocket as unknown as Socket, room_id, timerSec);

      const shotFrom = await this.getCachedUsername(player_id);

      for (const s of sockets) {
        const pid = (s as any).data.player_id;
        const sIsSpectator = (s as any).data.isSpectator || false;
        const sLang = this.getLang(s as unknown as Socket);
        const myHand = sIsSpectator ? [] : (game.hands.get(pid) || []);
        const isMyTurn = !sIsSpectator && pid === nextPlayerId;
        const isWinner = !sIsSpectator && result.winner === pid;
        const outcome = isWinner ? 'win' : (result.finished && result.winner ? 'lose' : (result.finished ? 'draw' : ''));
        const prize =
          isWinner && room
            ? winnerDisplayedPrize(room.bet_amount, room.house_edge, room.players.length)
            : 0;

        const sData: any = { board: game.board, hand: myHand, boneyardCount: game.boneyard.length, lastTile: flippedTile, lastSide: side, lastPlayer: player_id, gameEnded: result.finished, outcome, youWon: isWinner, winner: result.winner, reason: result.reason, prize, yourTurn: isMyTurn, turnTimerSeconds: timerSec, currentTurnUsername: nextUsername, handCount, isSpectator: sIsSpectator };
        if (sIsSpectator) { sData.shotFrom = shotFrom; sData.turnOf = nextUsername; if (result.finished && result.winner) sData.winner = result.winner ? await this.getCachedUsername(result.winner) : null; }

        let msg = '';
        if (result.finished) msg = isWinner ? this.i18n.translate('ws.games.youWin', sLang) : this.i18n.translate('ws.games.gameOver', sLang);
        else msg = isMyTurn ? this.i18n.translate('ws.domino.yourTurn', sLang) : this.i18n.translate('ws.domino.waitingForOther', sLang, { username: nextUsername });

        durableEmit((s as unknown as Socket), 'domino', { success: true, data: sData, messages: [msg] });
      }
    });
  }

  @SubscribeMessage('draw')
  @ReliableAction()
  async handleDraw(@ConnectedSocket() client: Socket, @MessageBody() payload: { room_id: string }) {
    const lang = this.getLang(client);
    const room_id = payload.room_id || client.data.room_id;
    if (!room_id) return durableEmit(client, 'domino', { success: false, messages: [this.i18n.translate('ws.games.invalidMove', lang)] });
    const player_id = client.data.player_id;

    await this.runWithRetry(async () => {
      const game = await this.dominoModel.findOne({ room_id: new Types.ObjectId(room_id) });
      if (!game) throw new Error('Game not found');
      if (game.player_ids[game.current_player_index]?.toString() !== player_id) throw new Error('Not your turn');
      // Draw is only legal when the player has no playable tile (same rule the
      // PWA enforces in the UI); otherwise a player could stall/burn the
      // boneyard to steer the game towards a favourable blocked ending.
      const drawCheck = canDraw((game.hands.get(player_id) || []) as Tile[], normalizeOpenEnds(game.open_ends), game.boneyard.length);
      if (!drawCheck.allowed) {
        const key = drawCheck.reason === 'boneyard_empty' ? 'ws.domino.boneyardEmpty' : 'ws.domino.cannotDrawHasMove';
        this.logger.warn(`[Domino] ❌ Draw rejected (${drawCheck.reason}) | player=${player_id} | room=${room_id}`);
        durableEmit(client, 'domino', { success: false, messages: [this.i18n.translate(key, lang)] });
        return;
      }

      const currentBoneyard = [...game.boneyard];
      const drawn = currentBoneyard.pop();
      if (!drawn) throw new Error('Boneyard unexpectedly empty');

      const hand = game.hands.get(player_id) || [];
      const newHand = [...hand, drawn as [number, number]];
      game.hands.set(player_id, newHand);
      game.boneyard = currentBoneyard;

      game.markModified('hands');
      game.markModified('boneyard');
      await game.save();
      await recordGameAuditAction(this.roomModel, room_id, player_id, 'draw');

      this.logger.log(`[Domino] 🁣 Draw SUCCESS | player=${player_id} | drawn=${JSON.stringify(drawn)} | boneyardLeft=${game.boneyard.length} | handSize=${newHand.length}`);

      const handCount = Object.fromEntries(Array.from(game.hands.entries()).map(([id, h]) => [id, h.length]));
      const sockets = await this.server.in(room_id).fetchSockets();
      const timerSec = 30;
      clearTimer(client.id);
      const nextPlayerSocket = sockets.find(s => (s as any).data.player_id === player_id);
      if (nextPlayerSocket) this.startTimer(nextPlayerSocket as unknown as Socket, room_id, timerSec);

      const turnUsername = await this.getCachedUsername(player_id);

      for (const s of sockets) {
        const pid = (s as any).data.player_id;
        const sIsSpectator = (s as any).data.isSpectator || false;
        const sLang = this.getLang(s as unknown as Socket);
        const myHand = sIsSpectator ? [] : (game.hands.get(pid) || []);
        const isDrawingPlayer = !sIsSpectator && pid === player_id;

        const sData: any = { board: game.board, hand: myHand, boneyardCount: game.boneyard.length, lastTile: null, lastSide: null, lastPlayer: player_id, yourTurn: isDrawingPlayer, turnTimerSeconds: timerSec, currentTurnUsername: turnUsername, handCount, isSpectator: sIsSpectator };
        if (sIsSpectator) { sData.shotFrom = turnUsername; sData.turnOf = turnUsername; }

        const msg = isDrawingPlayer ? this.i18n.translate('ws.domino.drewTile', sLang) : this.i18n.translate('ws.domino.opponentDrew', sLang, { username: turnUsername });
        durableEmit((s as unknown as Socket), 'domino', { success: true, data: sData, messages: [msg] });
      }
    });
  }

  @SubscribeMessage('pass')
  @ReliableAction()
  async handlePass(@ConnectedSocket() client: Socket, @MessageBody() payload: { room_id: string }) {
    const lang = this.getLang(client);
    const room_id = payload.room_id || client.data.room_id;
    if (!room_id) return durableEmit(client, 'domino', { success: false, messages: [this.i18n.translate('ws.games.invalidMove', lang)] });
    const player_id = client.data.player_id;

    await this.runWithRetry(async () => {
      const game = await this.dominoModel.findOne({ room_id: new Types.ObjectId(room_id) });
      if (!game) throw new Error('Game not found');
      if (game.player_ids[game.current_player_index]?.toString() !== player_id) throw new Error('Not your turn');

      // A voluntary pass is only legal when the player is genuinely blocked: no
      // playable tile AND an empty boneyard. Without this, colluding players
      // could accumulate consecutive passes and force a "blocked_game" payout.
      // (Turn timeouts do not go through here; they eliminate via eliminatePlayer.)
      const passCheck = canPass((game.hands.get(player_id) || []) as Tile[], normalizeOpenEnds(game.open_ends), game.boneyard.length);
      if (!passCheck.allowed) {
        const key = passCheck.reason === 'has_playable_tile' ? 'ws.domino.cannotPassHasMove' : 'ws.domino.cannotPassBoneyardNotEmpty';
        this.logger.warn(`[Domino] ❌ Pass rejected (${passCheck.reason}) | player=${player_id} | room=${room_id}`);
        durableEmit(client, 'domino', { success: false, messages: [this.i18n.translate(key, lang)] });
        return;
      }

      game.consecutive_passes++;
      const playerIdsStr = game.player_ids.map((p: any) => p.toString());
      const eliminated = game.eliminated_players || [];
      game.current_player_index = getNextActivePlayerIndex(game.current_player_index, playerIdsStr, eliminated);
      game.turn_start_time = new Date();

      const handsObj = Object.fromEntries(game.hands);
      const result = getDominoGameResult(new Map(Object.entries(handsObj)) as Map<string, any>, game.consecutive_passes, playerIdsStr, eliminated);

      const room = await this.roomModel.findById(room_id);
      if (result.finished && room) {
        room.status = 'finished'; room.winner_reason = result.reason; room.finished_at = new Date();
        if (result.winner) {
          room.winner = new Types.ObjectId(result.winner);
          const settlement = calculateWinnerSettlement(
            room.bet_amount,
            room.house_edge,
            room.players.length,
          );
          await gameFinancialUpdate(this.userModel, 'updateOne', [{ _id: result.winner }, winnerBalanceUpdate(settlement)], room_id);
        }
        await room.save();
        const gameId = (room.game_id as any)?._id?.toString() || room.game_id?.toString();
        if (gameId) this.roomsGateway.broadcastRoomUpdate(gameId, 'roomDeleted', { id: room_id });
      }

      game.markModified('consecutive_passes');
      await game.save();
      await recordGameAuditAction(this.roomModel, room_id, player_id, 'pass');

      this.logger.log(`[Domino] ⏩ Pass SUCCESS | player=${player_id} | consecutivePasses=${game.consecutive_passes}`);

      const handCount = Object.fromEntries(Array.from(game.hands.entries()).map(([id, h]) => [id, h.length]));
      const sockets = await this.server.in(room_id).fetchSockets();
      const nextPlayerId = game.player_ids[game.current_player_index].toString();
      const nextUsername = await this.getCachedUsername(nextPlayerId);
      const timerSec = 30;

      clearTimer(client.id);
      const nextPlayerSocket = sockets.find(s => (s as any).data.player_id === nextPlayerId);
      if (!result.finished && nextPlayerSocket) this.startTimer(nextPlayerSocket as unknown as Socket, room_id, timerSec);

      const shotFrom = await this.getCachedUsername(player_id);

      for (const s of sockets) {
        const pid = (s as any).data.player_id;
        const sIsSpectator = (s as any).data.isSpectator || false;
        const sLang = this.getLang(s as unknown as Socket);
        const myHand = sIsSpectator ? [] : (game.hands.get(pid) || []);
        const sIsMyTurn = !sIsSpectator && pid === nextPlayerId;
        const isWinner = !sIsSpectator && result.winner === pid;
        const outcome = isWinner ? 'win' : (result.finished && result.winner ? 'lose' : (result.finished ? 'draw' : ''));
        const prize =
          isWinner && room
            ? winnerDisplayedPrize(room.bet_amount, room.house_edge, room.players.length)
            : 0;

        const sData: any = { board: game.board, hand: myHand, boneyardCount: game.boneyard.length, lastTile: null, lastSide: null, lastPlayer: player_id, passed: true, gameEnded: result.finished, outcome, youWon: isWinner, winner: result.winner, reason: result.reason, prize, yourTurn: sIsMyTurn, turnTimerSeconds: timerSec, currentTurnUsername: nextUsername, handCount, isSpectator: sIsSpectator };
        if (sIsSpectator) { sData.shotFrom = shotFrom; sData.turnOf = nextUsername; if (result.finished && result.winner) sData.winner = result.winner ? await this.getCachedUsername(result.winner) : null; }

        let msg = '';
        if (result.finished) msg = this.i18n.translate('ws.games.gameOver', sLang);
        else msg = sIsMyTurn ? this.i18n.translate('ws.domino.opponentPassed', sLang, { username: shotFrom }) : (pid === player_id ? this.i18n.translate('ws.domino.passed', sLang) : this.i18n.translate('ws.domino.opponentPassed', sLang, { username: shotFrom }));

        durableEmit((s as unknown as Socket), 'domino', { success: true, data: sData, messages: [msg] });
      }
    });
  }

  private startTimer(socket: Socket, room_id: string, seconds: number) {
    const player_id = (socket as any).data?.player_id;
    if (!player_id) return;

    clearTimer(socket.id);
    void this.turnDeadlines.schedule('domino', room_id, player_id, seconds);
    if (process.env.RELIABLE_COMMANDS_ENABLED === 'true') return;
    const t = setTimeout(async () => {
      // Re-verify if player is still in turn via DB to be safe
      const game = await this.dominoModel.findOne({ room_id: new Types.ObjectId(room_id) });
      if (!game || game.status !== 'active') return;
      const currentPlayerId = game.player_ids[game.current_player_index]?.toString();
      if (currentPlayerId !== player_id) return;

      const lang = this.getLang(socket);
      durableEmit(socket, 'domino', { success: true, data: { gameEnded: true, outcome: 'timeout_loss', youWon: false, reason: 'timeout', isSpectator: false }, messages: [this.i18n.translate('ws.domino.timeout', lang)] });
      socket.data.eliminationReason = 'timeout';
      
      // Permanently eliminate
      await this.eliminatePlayer(room_id, player_id, 'timeout');
      
      socket.leave(room_id);
      socket.disconnect(true);
    }, seconds * 1000);
    turnTimers.set(socket.id, t);
  }

  @ReliableInternalAction()
  public async eliminatePlayer(room_id: string, player_id: string, reason: 'forfeit' | 'timeout') {
    await this.runWithRetry(async () => {
      // Clear reconnection session
      await this.redis.del(`grace_period:domino:${player_id}`);
      
      const game = await this.dominoModel.findOne({ room_id: new Types.ObjectId(room_id) });
      if (!game) return;
      const room = await this.roomModel.findById(room_id);
      if (!room || room.status !== 'started') return;

      const playerIdsStr = game.player_ids.map((p: any) => p.toString());
      const eliminated = game.eliminated_players || [];
      if (eliminated.includes(player_id)) return;

      const hand = game.hands.get(player_id) || [];
      if (hand.length > 0) {
        this.logger.log(`[Domino] 🔄 Returning tiles to boneyard | player=${player_id} | tiles=${JSON.stringify(hand)}`);
        game.boneyard = [...game.boneyard, ...hand];
        game.hands.set(player_id, []);
      }
      
      this.logger.log(`[Domino] 🚪 ELIMINATING player | player=${player_id} | reason=${reason} | remainingActive=${playerIdsStr.filter(id => !eliminated.includes(id) && id !== player_id).length}`);
      
      const newEliminated = [...eliminated, player_id];
      game.eliminated_players = newEliminated;

      const currentPlayerId = playerIdsStr[game.current_player_index];
      if (currentPlayerId === player_id) {
        game.current_player_index = getNextActivePlayerIndex(game.current_player_index, playerIdsStr, newEliminated);
        game.turn_start_time = new Date();
      }
      game.consecutive_passes = 0;

      const handsObj = Object.fromEntries(game.hands);
      const result = getDominoGameResult(new Map(Object.entries(handsObj)) as Map<string, any>, game.consecutive_passes, playerIdsStr, newEliminated);

      if (result.finished) {
        room.status = 'finished'; room.winner_reason = result.reason || reason; room.finished_at = new Date();
        if (result.winner) {
          room.winner = new Types.ObjectId(result.winner);
          const settlement = calculateWinnerSettlement(
            room.bet_amount,
            room.house_edge,
            room.players.length,
          );
          await gameFinancialUpdate(this.userModel, 'updateOne', [{ _id: result.winner }, winnerBalanceUpdate(settlement)], room_id);
        }
        await room.save();
        const gameId = (room.game_id as any)?._id?.toString() || room.game_id?.toString();
        if (gameId) this.roomsGateway.broadcastRoomUpdate(gameId, 'roomDeleted', { id: room_id });
      }

      game.markModified("hands");
      game.markModified("boneyard");
      game.markModified("eliminated_players");
      await game.save();

      const sockets = await this.server.in(room_id).fetchSockets();
      const nextPlayerId = playerIdsStr[game.current_player_index];
      const nextUsername = await this.getCachedUsername(nextPlayerId);
      const eliminatedUsername = await this.getCachedUsername(player_id);
      const timerSec = 30;
      const handCount = Object.fromEntries(Array.from(game.hands.entries()).map(([id, h]) => [id, h.length]));

      if (!result.finished) {
        const nextPlayerSocket = sockets.find(s => (s as any).data.player_id === nextPlayerId);
        if (nextPlayerSocket) this.startTimer(nextPlayerSocket as unknown as Socket, room_id, timerSec);
      }

      for (const s of sockets) {
        const pid = (s as any).data.player_id;
        const sIsSpectator = (s as any).data.isSpectator || false;
        const sLang = this.getLang(s as unknown as Socket);
        const myHand = sIsSpectator ? [] : (game.hands.get(pid) || []);
        const sIsMyTurn = !sIsSpectator && pid === nextPlayerId;
        const isWinner = !sIsSpectator && result.winner === pid;
        const outcome = isWinner ? 'win' : (result.finished && result.winner ? 'lose' : (result.finished ? 'draw' : ''));
        const prize =
          isWinner && room
            ? winnerDisplayedPrize(room.bet_amount, room.house_edge, room.players.length)
            : 0;

        const sData: any = { board: game.board, hand: myHand, boneyardCount: game.boneyard.length, yourTurn: !result.finished && sIsMyTurn, turnTimerSeconds: timerSec, currentTurnUsername: nextUsername, playerEliminated: eliminatedUsername, eliminationReason: reason, gameEnded: result.finished, outcome, youWon: isWinner, winner: result.winner, reason: result.reason || reason, prize, handCount, isSpectator: sIsSpectator };
        if (sIsSpectator) { sData.shotFrom = eliminatedUsername; sData.turnOf = nextUsername; if (result.finished && result.winner) sData.winner = result.winner ? await this.getCachedUsername(result.winner) : null; }

        let msg = '';
        if (result.finished) msg = isWinner ? this.i18n.translate('ws.domino.youWinElimination', sLang) : this.i18n.translate('ws.games.gameOver', sLang);
        else msg = this.i18n.translate('ws.domino.playerEliminated', sLang, { username: eliminatedUsername });

        durableEmit((s as unknown as Socket), 'domino', { success: true, data: sData, messages: [msg] });
      }
    });
  }
}
