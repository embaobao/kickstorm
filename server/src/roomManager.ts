import { GAME_CONFIG, getRolesForMode, type MatchMode, type TeamId } from '@lan-soccer/shared/config';
import type {
  AiActionMessage,
  AiJoinMessage,
  ClientMessage,
  PlayerInputPayload,
  RoomConfig,
  RoomMemberInfo,
  RoomSummary,
  ServerMessage,
} from '@lan-soccer/shared/protocol';
import { clamp } from '@lan-soccer/shared/physicsMath';
import {
  buildDelta,
  buildSnapshot,
  captureLastSent,
  createMatchState,
  drainMatchEvents,
  pickSwitchTarget,
  setPlayerController,
  startMatchFlow,
  stepMatch,
  submitPlayerInput,
  type LastSentState,
  type MatchState,
} from './match';
import { buildAiObservation, validateExternalAiAction } from './aiBridge';

export interface ClientSink {
  id: string;
  send: (msg: ServerMessage) => void;
}

interface HumanMember {
  clientId: string;
  nickname: string;
  team: TeamId;
  ready: boolean;
  connected: boolean;
  reconnectToken: string;
  controlledPlayerId: string;
  lastAckSeq: number;
  lastSwitchMs: number;
  disconnectDeadlineMs: number | null;
}

interface ExternalAiBinding {
  clientId: string;
  name: string;
  team: TeamId;
  slot: number;
  playerId: string;
  lastCmdMs: number;
  cmdSeq: number;
}

interface Room {
  roomId: string;
  config: RoomConfig;
  match: MatchState;
  humans: Map<string, HumanMember>;
  externalAis: Map<string, ExternalAiBinding>;
  lastSent: LastSentState | null;
  ticksSinceBroadcast: number;
  ticksSinceKeyframe: number;
  createdAtMs: number;
  emptySinceMs: number | null;
}

const FIXED_DT = 1 / GAME_CONFIG.network.physicsHz;
const BROADCAST_EVERY = Math.max(
  1,
  Math.round(GAME_CONFIG.network.physicsHz / GAME_CONFIG.network.broadcastHz),
);

function generateId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
}

function sanitizeRoomConfig(partial: Partial<RoomConfig> | undefined): RoomConfig {
  const mode: MatchMode = partial?.mode === '2v2' ? '2v2' : '1v1';
  const durationSec = clamp(
    Math.round(typeof partial?.durationSec === 'number' ? partial.durationSec : GAME_CONFIG.match.defaultDurationSec),
    GAME_CONFIG.match.minDurationSec,
    GAME_CONFIG.match.maxDurationSec,
  );
  const rawName = typeof partial?.name === 'string' ? partial.name.trim() : '';
  return {
    name: rawName.slice(0, 24) || `球场 ${Math.floor(100 + Math.random() * 900)}`,
    mode,
    durationSec,
    allowOvertime: partial?.allowOvertime ?? true,
    allowPenalty: partial?.allowPenalty ?? true,
    isSinglePlayer: partial?.isSinglePlayer ?? false,
  };
}

/**
 * 房间与连接生命周期管理器：
 * - 统一管理人类玩家与外部 AI 连接
 * - 驱动 60Hz 权威物理仿真 + 30Hz 增量广播 + 定期关键帧
 * - 支持断线 30s 内重连恢复控制权、外部 AI 断线自动降级为内置 AI
 */
export class RoomManager {
  private readonly clients = new Map<string, ClientSink>();
  private readonly clientRoom = new Map<string, string>();
  private readonly rooms = new Map<string, Room>();
  private loopTimer: Timer | null = null;

  startLoop(): void {
    if (this.loopTimer) return;
    const intervalMs = Math.round(1000 / GAME_CONFIG.network.physicsHz);
    this.loopTimer = setInterval(() => this.tickAll(FIXED_DT, Date.now()), intervalMs);
  }

  stopLoop(): void {
    if (this.loopTimer) {
      clearInterval(this.loopTimer);
      this.loopTimer = null;
    }
  }

  registerClient(sink: ClientSink): void {
    this.clients.set(sink.id, sink);
    sink.send({
      type: 'welcome',
      clientId: sink.id,
      serverTime: Date.now(),
      rooms: this.listRooms(),
    });
  }

  unregisterClient(clientId: string): void {
    const roomId = this.clientRoom.get(clientId);
    this.clients.delete(clientId);
    if (!roomId) return;

    const room = this.rooms.get(roomId);
    if (!room) {
      this.clientRoom.delete(clientId);
      return;
    }

    // 外部 AI 断开：立即释放槽位并回退到内置 AI
    const extAi = room.externalAis.get(clientId);
    if (extAi) {
      room.externalAis.delete(clientId);
      this.clientRoom.delete(clientId);
      setPlayerController(
        room.match,
        extAi.playerId,
        'bot',
        null,
        this.defaultSlotLabel(extAi.team, extAi.slot, room.config.mode),
      );
      this.broadcastRoomList();
      this.broadcastRoomUpdate(room);
      this.updateRoomEmptyMarker(room, Date.now());
      return;
    }

    // 人类玩家断开：大厅直接离房；比赛中保留 30s 重连窗口且暂时交由内置 AI 托管
    const human = room.humans.get(clientId);
    if (human) {
      if (room.match.phase === 'lobby' || room.match.phase === 'finished') {
        this.removeHumanFromRoom(room, clientId);
      } else {
        human.connected = false;
        human.disconnectDeadlineMs = Date.now() + GAME_CONFIG.network.reconnectGraceMs;
        setPlayerController(
          room.match,
          human.controlledPlayerId,
          'bot',
          null,
          `${human.nickname}(托管)`,
        );
        this.broadcastRoomUpdate(room);
        this.updateRoomEmptyMarker(room, Date.now());
      }
    }
  }

  getRoomCount(): number {
    return this.rooms.size;
  }

  listRooms(): RoomSummary[] {
    const list: RoomSummary[] = [];
    for (const room of this.rooms.values()) {
      const maxHumans = room.config.isSinglePlayer ? 1 : room.config.mode === '2v2' ? 4 : 2;
      let connectedHumans = 0;
      for (const h of room.humans.values()) {
        if (h.connected) connectedHumans++;
      }
      list.push({
        roomId: room.roomId,
        name: room.config.name,
        mode: room.config.mode,
        durationSec: room.config.durationSec,
        phase: room.match.phase,
        humanCount: connectedHumans,
        maxHumans,
        externalAiCount: room.externalAis.size,
        isSinglePlayer: room.config.isSinglePlayer,
        score: { ...room.match.score },
      });
    }
    return list;
  }

  /** 通过 HTTP/测试快速创建一个空房（支持外部 AI 纯自动对战）。 */
  createHeadlessRoom(partial?: Partial<RoomConfig>, autoStart = false): RoomSummary | null {
    if (this.rooms.size >= GAME_CONFIG.network.maxRooms) return null;
    const config = sanitizeRoomConfig(partial);
    const roomId = generateId('RM');
    const room: Room = {
      roomId,
      config,
      match: createMatchState(config),
      humans: new Map(),
      externalAis: new Map(),
      lastSent: null,
      ticksSinceBroadcast: 0,
      ticksSinceKeyframe: 0,
      createdAtMs: Date.now(),
      emptySinceMs: null,
    };
    if (autoStart) startMatchFlow(room.match);
    this.rooms.set(roomId, room);
    this.broadcastRoomList();
    return this.listRooms().find((r) => r.roomId === roomId) ?? null;
  }

  handleMessage(clientId: string, msg: ClientMessage): void {
    const sink = this.clients.get(clientId);
    if (!sink) return;

    switch (msg.type) {
      case 'ping':
        sink.send({ type: 'pong', clientTime: msg.clientTime, serverTime: Date.now() });
        return;

      case 'list_rooms':
        sink.send({ type: 'room_list', rooms: this.listRooms() });
        return;

      case 'create_room':
        this.handleCreateRoom(sink, msg.nickname, msg.config);
        return;

      case 'join_room':
        this.handleJoinRoom(sink, msg.roomId, msg.nickname, msg.team);
        return;

      case 'reconnect':
        this.handleReconnect(sink, msg.roomId, msg.reconnectToken);
        return;

      case 'leave_room':
        this.handleLeaveRoom(clientId);
        return;

      case 'set_ready':
        this.handleSetReady(clientId, msg.ready);
        return;

      case 'start_match':
        this.handleStartMatch(clientId);
        return;

      case 'rematch':
        this.handleRematch(clientId);
        return;

      case 'pause_single':
        this.handlePauseSingle(clientId, msg.paused);
        return;

      case 'player_input':
        this.handleHumanInput(clientId, msg.input);
        return;

      case 'join_as_ai':
        this.handleAiJoin(sink, msg);
        return;

      case 'ai_action':
        this.handleAiAction(sink, msg);
        return;
    }
  }

  /** 手动推进所有房间 1 步（供单元测试确定性调用，也由 60Hz 循环调用）。 */
  tickAll(dt: number, nowMs: number): void {
    for (const room of [...this.rooms.values()]) {
      // 清理超过 30s 仍未重连的离线人类槽位
      for (const [cid, h] of [...room.humans.entries()]) {
        if (!h.connected && h.disconnectDeadlineMs !== null && nowMs >= h.disconnectDeadlineMs) {
          this.removeHumanFromRoom(room, cid);
        }
      }

      // 超过 90s 无任何人类和外部 AI 的房间自动回收
      if (
        room.emptySinceMs !== null &&
        room.humans.size === 0 &&
        room.externalAis.size === 0 &&
        nowMs - room.emptySinceMs > 90_000
      ) {
        this.rooms.delete(room.roomId);
        this.broadcastRoomList();
        continue;
      }

      stepMatch(room.match, room.roomId, dt);

      room.ticksSinceBroadcast++;
      room.ticksSinceKeyframe++;

      if (room.ticksSinceBroadcast >= BROADCAST_EVERY) {
        room.ticksSinceBroadcast = 0;
        this.broadcastRoomState(room);
        this.pushExternalAiObservations(room);
      }
    }
  }

  private handleCreateRoom(sink: ClientSink, nickname: string, partial: Partial<RoomConfig>): void {
    if (this.rooms.size >= GAME_CONFIG.network.maxRooms) {
      sink.send({ type: 'error', code: 'ROOM_LIMIT', message: '已达到最大房间数上限' });
      return;
    }
    this.handleLeaveRoom(sink.id);

    const config = sanitizeRoomConfig(partial);
    const roomId = generateId('RM');
    const room: Room = {
      roomId,
      config,
      match: createMatchState(config),
      humans: new Map(),
      externalAis: new Map(),
      lastSent: null,
      ticksSinceBroadcast: 0,
      ticksSinceKeyframe: 0,
      createdAtMs: Date.now(),
      emptySinceMs: null,
    };
    this.rooms.set(roomId, room);

    const joined = this.assignHumanToRoom(room, sink, nickname, 'red');
    if (!joined) {
      this.rooms.delete(roomId);
      sink.send({ type: 'error', code: 'JOIN_FAILED', message: '创建房间分配席位失败' });
      return;
    }

    // 单人模式建房后立即开赛
    if (config.isSinglePlayer) {
      joined.ready = true;
      startMatchFlow(room.match);
    }

    this.sendRoomJoined(room, sink, joined);
    this.broadcastRoomList();
  }

  private handleJoinRoom(sink: ClientSink, roomId: string, nickname: string, preferredTeam?: TeamId): void {
    const room = this.rooms.get(roomId);
    if (!room) {
      sink.send({ type: 'error', code: 'ROOM_NOT_FOUND', message: `房间 ${roomId} 不存在` });
      return;
    }
    if (room.config.isSinglePlayer) {
      sink.send({ type: 'error', code: 'SINGLE_PLAYER_ROOM', message: '单人房间不允许其他玩家加入' });
      return;
    }

    this.handleLeaveRoom(sink.id);
    const member = this.assignHumanToRoom(room, sink, nickname, preferredTeam);
    if (!member) {
      sink.send({ type: 'error', code: 'ROOM_FULL', message: '房间人满，无可用非门将席位' });
      return;
    }

    this.sendRoomJoined(room, sink, member);
    this.broadcastRoomUpdate(room);
    this.broadcastRoomList();
  }

  private handleReconnect(sink: ClientSink, roomId: string, reconnectToken: string): void {
    const room = this.rooms.get(roomId);
    if (!room) {
      sink.send({ type: 'error', code: 'ROOM_NOT_FOUND', message: '重连失败：房间已结束' });
      return;
    }

    let foundOldId: string | null = null;
    let member: HumanMember | null = null;
    for (const [cid, h] of room.humans.entries()) {
      if (h.reconnectToken === reconnectToken) {
        foundOldId = cid;
        member = h;
        break;
      }
    }
    if (!member || !foundOldId) {
      sink.send({ type: 'error', code: 'INVALID_TOKEN', message: '重连凭证无效或已超时' });
      return;
    }

    // 迁移 member 到新 clientId
    room.humans.delete(foundOldId);
    this.clientRoom.delete(foundOldId);
    member.clientId = sink.id;
    member.connected = true;
    member.disconnectDeadlineMs = null;
    room.humans.set(sink.id, member);
    this.clientRoom.set(sink.id, room.roomId);
    room.emptySinceMs = null;

    setPlayerController(room.match, member.controlledPlayerId, 'human', sink.id, member.nickname);
    this.sendRoomJoined(room, sink, member);
    this.broadcastRoomUpdate(room);
  }

  private handleLeaveRoom(clientId: string): void {
    const roomId = this.clientRoom.get(clientId);
    if (!roomId) return;
    const room = this.rooms.get(roomId);
    if (!room) {
      this.clientRoom.delete(clientId);
      return;
    }

    if (room.externalAis.has(clientId)) {
      this.unregisterClient(clientId);
      return;
    }
    this.removeHumanFromRoom(room, clientId);
    this.clients.get(clientId)?.send({ type: 'room_left' });
  }

  private handleSetReady(clientId: string, ready: boolean): void {
    const room = this.getRoomForClient(clientId);
    if (!room) return;
    const human = room.humans.get(clientId);
    if (!human) return;
    human.ready = ready;
    this.broadcastRoomUpdate(room);

    // 若所有人已准备且至少有 1 位玩家（或双人模式 >= 2），允许自动准备提示但不强制跳过房主开赛；
    // 若满员且全员就绪则直接自动开球
    const maxHumans = room.config.mode === '2v2' ? 4 : 2;
    const allReady = room.humans.size > 0 && [...room.humans.values()].every((h) => h.ready);
    if (room.match.phase === 'lobby' && allReady && room.humans.size >= maxHumans) {
      startMatchFlow(room.match);
      this.broadcastSnapshotToRoom(room);
      this.broadcastRoomList();
    }
  }

  private handleStartMatch(clientId: string): void {
    const room = this.getRoomForClient(clientId);
    if (!room) return;
    if (room.match.phase !== 'lobby' && room.match.phase !== 'finished') return;
    startMatchFlow(room.match);
    this.broadcastSnapshotToRoom(room);
    this.broadcastRoomList();
  }

  private handleRematch(clientId: string): void {
    const room = this.getRoomForClient(clientId);
    if (!room) return;
    startMatchFlow(room.match);
    this.broadcastSnapshotToRoom(room);
    this.broadcastRoomList();
  }

  private handlePauseSingle(clientId: string, paused: boolean): void {
    const room = this.getRoomForClient(clientId);
    if (!room || !room.config.isSinglePlayer) return;
    room.match.paused = paused;
    this.broadcastSnapshotToRoom(room);
  }

  private handleHumanInput(clientId: string, input: PlayerInputPayload): void {
    if (!input || typeof input !== 'object') return;
    const room = this.getRoomForClient(clientId);
    if (!room) return;
    const human = room.humans.get(clientId);
    if (!human) return;

    const seq = typeof input.seq === 'number' && Number.isFinite(input.seq) ? input.seq : 0;
    const safeInput: PlayerInputPayload = {
      seq,
      moveX: typeof input.moveX === 'number' && Number.isFinite(input.moveX) ? input.moveX : 0,
      moveZ: typeof input.moveZ === 'number' && Number.isFinite(input.moveZ) ? input.moveZ : 0,
      sprint: input.sprint === true,
      chargeRatio:
        typeof input.chargeRatio === 'number' && Number.isFinite(input.chargeRatio)
          ? Math.max(0, Math.min(1, input.chargeRatio))
          : 0,
      action:
        input.action === 'shoot' ||
        input.action === 'pass' ||
        input.action === 'tackle' ||
        input.action === 'sprint' ||
        input.action === 'super_shot' ||
        input.action === 'switch'
          ? input.action
          : 'none',
      aimX: typeof input.aimX === 'number' && Number.isFinite(input.aimX) ? input.aimX : undefined,
      aimZ: typeof input.aimZ === 'number' && Number.isFinite(input.aimZ) ? input.aimZ : undefined,
    };

    human.lastAckSeq = Math.max(human.lastAckSeq, safeInput.seq);

    // 切换控制队友（2v2 且本队有未被人占用的队友时）
    if (safeInput.action === 'switch') {
      const now = Date.now();
      if (now - human.lastSwitchMs >= GAME_CONFIG.player.switchCooldownSec * 1000) {
        const nextTarget = pickSwitchTarget(
          room.match,
          human.team,
          human.controlledPlayerId,
          clientId,
        );
        if (nextTarget) {
          human.lastSwitchMs = now;
          const oldId = human.controlledPlayerId;
          const oldSlot = Number(oldId.split('_')[1] ?? 0);
          setPlayerController(
            room.match,
            oldId,
            'bot',
            null,
            this.defaultSlotLabel(human.team, oldSlot, room.config.mode),
          );
          human.controlledPlayerId = nextTarget.id;
          setPlayerController(room.match, nextTarget.id, 'human', clientId, human.nickname);
          this.broadcastRoomUpdate(room);
        }
      }
      return;
    }

    submitPlayerInput(room.match, human.controlledPlayerId, safeInput);
  }

  private handleAiJoin(sink: ClientSink, msg: AiJoinMessage): void {
    const room = this.rooms.get(msg.roomId);
    if (!room) {
      sink.send({ type: 'error', code: 'ROOM_NOT_FOUND', message: `房间 ${msg.roomId} 不存在` });
      return;
    }

    const roles = getRolesForMode(room.config.mode);
    if (msg.team !== 'red' && msg.team !== 'blue') {
      sink.send({ type: 'error', code: 'INVALID_TEAM', message: 'team 必须为 red 或 blue' });
      return;
    }
    if (!Number.isInteger(msg.slot) || msg.slot < 0 || msg.slot >= roles.length) {
      sink.send({
        type: 'error',
        code: 'INVALID_SLOT',
        message: `slot 必须在 0..${roles.length - 1} 之间`,
      });
      return;
    }

    const playerId = `${msg.team}_${msg.slot}`;
    const targetPlayer = room.match.players.find((p) => p.id === playerId);
    if (!targetPlayer) {
      sink.send({ type: 'error', code: 'SLOT_NOT_FOUND', message: `找不到槽位 ${playerId}` });
      return;
    }
    if (targetPlayer.controller === 'human') {
      sink.send({ type: 'error', code: 'SLOT_OCCUPIED_BY_HUMAN', message: `槽位 ${playerId} 已被人类玩家占用` });
      return;
    }
    if ([...room.humans.values()].some((h) => h.controlledPlayerId === playerId)) {
      sink.send({
        type: 'error',
        code: 'SLOT_RESERVED_BY_HUMAN',
        message: `槽位 ${playerId} 正处于断线重连保护期`,
      });
      return;
    }
    if (targetPlayer.controller === 'external_ai' && targetPlayer.ownerId !== sink.id) {
      sink.send({ type: 'error', code: 'SLOT_OCCUPIED_BY_AI', message: `槽位 ${playerId} 已被其他外部 AI 占用` });
      return;
    }

    // 清理该连接此前绑定的房间
    const prevRoomId = this.clientRoom.get(sink.id);
    if (prevRoomId && prevRoomId !== room.roomId) {
      this.unregisterClient(sink.id);
      this.clients.set(sink.id, sink);
    }

    const rawAiName = typeof msg.name === 'string' ? msg.name.trim() : '';
    const aiName = (rawAiName || `AI-${msg.team.toUpperCase()}${msg.slot}`).slice(0, 18);
    room.externalAis.set(sink.id, {
      clientId: sink.id,
      name: aiName,
      team: msg.team,
      slot: msg.slot,
      playerId,
      lastCmdMs: 0,
      cmdSeq: 0,
    });
    this.clientRoom.set(sink.id, room.roomId);
    room.emptySinceMs = null;

    setPlayerController(room.match, playerId, 'external_ai', sink.id, aiName);

    sink.send({
      type: 'ai_joined',
      roomId: room.roomId,
      playerId,
      team: msg.team,
      slot: msg.slot,
      role: targetPlayer.role,
      tickRateHz: GAME_CONFIG.network.broadcastHz,
    });

    const firstObs = buildAiObservation(room.match, room.roomId, playerId);
    if (firstObs) sink.send(firstObs);

    this.broadcastRoomUpdate(room);
    this.broadcastRoomList();
  }

  private handleAiAction(sink: ClientSink, msg: AiActionMessage): void {
    const room = this.getRoomForClient(sink.id);
    if (!room) {
      sink.send({ type: 'error', code: 'NOT_IN_ROOM', message: '请先发送 join_as_ai 加入房间' });
      return;
    }
    const binding = room.externalAis.get(sink.id);
    if (!binding) {
      sink.send({ type: 'error', code: 'NOT_AI_CLIENT', message: '当前连接未以外部 AI 身份注册' });
      return;
    }

    const nowMs = Date.now();
    const res = validateExternalAiAction(msg, nowMs, binding.lastCmdMs, ++binding.cmdSeq);
    if (!res.ok) {
      // 限流仅返回轻量提示，不中断连接
      sink.send({ type: 'error', code: res.code, message: res.message });
      return;
    }

    binding.lastCmdMs = nowMs;
    submitPlayerInput(room.match, binding.playerId, res.input);
  }

  private assignHumanToRoom(
    room: Room,
    sink: ClientSink,
    nickname: string,
    preferredTeam?: TeamId,
  ): HumanMember | null {
    const cleanName =
      (typeof nickname === 'string' ? nickname.trim() : '').slice(0, 16) ||
      `玩家${room.humans.size + 1}`;
    const redCount = [...room.humans.values()].filter((h) => h.team === 'red').length;
    const blueCount = [...room.humans.values()].filter((h) => h.team === 'blue').length;

    let chosenTeam: TeamId;
    if (preferredTeam === 'red' || preferredTeam === 'blue') {
      chosenTeam = preferredTeam;
    } else {
      chosenTeam = redCount <= blueCount ? 'red' : 'blue';
    }

    const reservedIds = new Set([...room.humans.values()].map((h) => h.controlledPlayerId));
    const findOpenSlot = (team: TeamId) =>
      room.match.players.find(
        (p) =>
          p.team === team &&
          p.role !== 'goalkeeper' &&
          p.controller !== 'human' &&
          !reservedIds.has(p.id),
      );

    let slotPlayer = findOpenSlot(chosenTeam);
    if (!slotPlayer) {
      const otherTeam: TeamId = chosenTeam === 'red' ? 'blue' : 'red';
      slotPlayer = findOpenSlot(otherTeam);
      if (slotPlayer) chosenTeam = otherTeam;
    }
    if (!slotPlayer) return null;

    // 若该槽位原由外部 AI 占用，通知并释放
    if (slotPlayer.controller === 'external_ai' && slotPlayer.ownerId) {
      room.externalAis.delete(slotPlayer.ownerId);
      this.clientRoom.delete(slotPlayer.ownerId);
      this.clients.get(slotPlayer.ownerId)?.send({
        type: 'room_left',
        reason: '该位置已由人类玩家接管',
      });
    }

    const member: HumanMember = {
      clientId: sink.id,
      nickname: cleanName,
      team: chosenTeam,
      ready: false,
      connected: true,
      reconnectToken: generateId('TOK'),
      controlledPlayerId: slotPlayer.id,
      lastAckSeq: 0,
      lastSwitchMs: 0,
      disconnectDeadlineMs: null,
    };
    room.humans.set(sink.id, member);
    this.clientRoom.set(sink.id, room.roomId);
    room.emptySinceMs = null;

    setPlayerController(room.match, slotPlayer.id, 'human', sink.id, cleanName);
    return member;
  }

  private removeHumanFromRoom(room: Room, clientId: string): void {
    const human = room.humans.get(clientId);
    if (!human) return;
    room.humans.delete(clientId);
    this.clientRoom.delete(clientId);

    const slot = Number(human.controlledPlayerId.split('_')[1] ?? 0);
    setPlayerController(
      room.match,
      human.controlledPlayerId,
      'bot',
      null,
      this.defaultSlotLabel(human.team, slot, room.config.mode),
    );

    if (room.humans.size === 0 && room.externalAis.size === 0) {
      this.rooms.delete(room.roomId);
    } else {
      this.broadcastRoomUpdate(room);
    }
    this.broadcastRoomList();
  }

  private broadcastRoomState(room: Room): void {
    if (room.humans.size === 0) {
      drainMatchEvents(room.match);
      return;
    }

    const ackSeqs = this.collectAckSeqs(room);
    const events = drainMatchEvents(room.match);
    const sendKeyframe =
      room.lastSent === null ||
      room.ticksSinceKeyframe >= GAME_CONFIG.network.keyframeIntervalTicks;

    const msg: ServerMessage = sendKeyframe
      ? { type: 'state_snapshot', snapshot: buildSnapshot(room.match, ackSeqs, events) }
      : { type: 'state_delta', delta: buildDelta(room.match, room.lastSent, ackSeqs, events) };

    if (sendKeyframe) room.ticksSinceKeyframe = 0;
    room.lastSent = captureLastSent(room.match);

    for (const h of room.humans.values()) {
      if (!h.connected) continue;
      this.clients.get(h.clientId)?.send(msg);
    }
  }

  private broadcastSnapshotToRoom(room: Room): void {
    const ackSeqs = this.collectAckSeqs(room);
    const events = drainMatchEvents(room.match);
    const snapshot = buildSnapshot(room.match, ackSeqs, events);
    room.lastSent = captureLastSent(room.match);
    room.ticksSinceKeyframe = 0;
    for (const h of room.humans.values()) {
      if (!h.connected) continue;
      this.clients.get(h.clientId)?.send({ type: 'state_snapshot', snapshot });
    }
  }

  private pushExternalAiObservations(room: Room): void {
    if (room.externalAis.size === 0) return;
    for (const ai of room.externalAis.values()) {
      const sink = this.clients.get(ai.clientId);
      if (!sink) continue;
      const obs = buildAiObservation(room.match, room.roomId, ai.playerId);
      if (obs) sink.send(obs);
    }
  }

  private sendRoomJoined(room: Room, sink: ClientSink, member: HumanMember): void {
    const ackSeqs = this.collectAckSeqs(room);
    sink.send({
      type: 'room_joined',
      roomId: room.roomId,
      reconnectToken: member.reconnectToken,
      team: member.team,
      controlledPlayerId: member.controlledPlayerId,
      config: room.config,
      members: this.serializeMembers(room),
      snapshot: buildSnapshot(room.match, ackSeqs, []),
    });
  }

  private broadcastRoomUpdate(room: Room): void {
    const msg: ServerMessage = {
      type: 'room_updated',
      roomId: room.roomId,
      config: room.config,
      members: this.serializeMembers(room),
    };
    for (const h of room.humans.values()) {
      if (!h.connected) continue;
      this.clients.get(h.clientId)?.send(msg);
    }
  }

  private broadcastRoomList(): void {
    const msg: ServerMessage = { type: 'room_list', rooms: this.listRooms() };
    for (const [cid, sink] of this.clients.entries()) {
      // 仅向大厅闲置客户端推送房间列表更新
      if (!this.clientRoom.has(cid)) {
        sink.send(msg);
      }
    }
  }

  private serializeMembers(room: Room): RoomMemberInfo[] {
    return [...room.humans.values()].map((h) => ({
      clientId: h.clientId,
      nickname: h.nickname,
      team: h.team,
      ready: h.ready,
      connected: h.connected,
      controlledPlayerId: h.controlledPlayerId,
    }));
  }

  private collectAckSeqs(room: Room): Record<string, number> {
    const out: Record<string, number> = {};
    for (const h of room.humans.values()) {
      out[h.clientId] = h.lastAckSeq;
    }
    return out;
  }

  private getRoomForClient(clientId: string): Room | null {
    const roomId = this.clientRoom.get(clientId);
    return roomId ? (this.rooms.get(roomId) ?? null) : null;
  }

  private updateRoomEmptyMarker(room: Room, nowMs: number): void {
    const anyOnlineHuman = [...room.humans.values()].some((h) => h.connected);
    if (!anyOnlineHuman && room.externalAis.size === 0) {
      room.emptySinceMs = nowMs;
    }
  }

  private defaultSlotLabel(team: TeamId, slot: number, mode: MatchMode): string {
    const roles = getRolesForMode(mode);
    const prefix = team === 'red' ? '红' : '蓝';
    return roles[slot] === 'goalkeeper' ? `${prefix}门将` : `${prefix}${slot + 1}`;
  }
}
