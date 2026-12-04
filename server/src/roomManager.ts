import { GAME_CONFIG, getRolesForMode, type MatchMode, type PlayerRole, type TeamId } from '@lan-soccer/shared/config';
import type {
  ActionKind,
  AgentBehaviorEvent,
  AgentSource,
  AgentTacticalStyle,
  AgentTelemetry,
  AiActionFeedback,
  AiActionMessage,
  AiActionOutcome,
  AiJoinMessage,
  AiObservation,
  ClientMessage,
  DelegateAgentOption,
  PlayerInputPayload,
  RoomConfig,
  RoomMemberInfo,
  RoomSummary,
  ServerMessage,
} from '@lan-soccer/shared/protocol';
import { clamp } from '@lan-soccer/shared/physicsMath';
import { computeAiDecision } from '@lan-soccer/shared/aiLogic';
import {
  buildDelta,
  buildSnapshot,
  captureLastSent,
  createMatchState,
  drainMatchEvents,
  forceFinishMatch,
  pickSwitchTarget,
  setPlayerController,
  startMatchFlow,
  stepMatch,
  submitPlayerInput,
  type LastSentState,
  type MatchState,
} from './match';
import { buildAiObservation, validateExternalAiAction } from './aiBridge';
import { RoomTelemetryStore } from './agentTelemetry';
import { describeFairRules } from './agentProtocol';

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
  controlledPlayerId: string | null;
  isSpectator: boolean;
  lastAckSeq: number;
  lastInputMs: number;
  lastSwitchMs: number;
  disconnectDeadlineMs: number | null;
}

interface ExternalAiBinding {
  clientId: string;
  name: string;
  team: TeamId;
  slot: number;
  playerId: string;
  source: AgentSource;
  demoStyle?: AgentTacticalStyle;
  lastCmdMs: number;
  lastSwitchMs: number;
  cmdSeq: number;
}

interface Room {
  roomId: string;
  config: RoomConfig;
  match: MatchState;
  humans: Map<string, HumanMember>;
  externalAis: Map<string, ExternalAiBinding>;
  telemetry: RoomTelemetryStore;
  lastSent: LastSentState | null;
  ticksSinceBroadcast: number;
  ticksSinceKeyframe: number;
  ticksSinceTelemetry: number;
  ticksSinceDemoAi: number;
  createdAtMs: number;
  emptySinceMs: number | null;
}

export interface RoomDetail {
  summary: RoomSummary;
  config: RoomConfig;
  members: RoomMemberInfo[];
  slots: AgentTelemetry[];
  recentBehavior: AgentBehaviorEvent[];
}

export interface SetupAgentRosterItem {
  team: TeamId;
  slot: number;
  name?: string;
  style?: AgentTacticalStyle;
  control?: 'autonomous' | 'external';
}

export interface SetupAgentMatchOptions {
  name?: string;
  mode?: MatchMode;
  durationSec?: number;
  allowOvertime?: boolean;
  allowPenalty?: boolean;
  autoStart?: boolean;
  roster?: SetupAgentRosterItem[];
  slotRenames?: Array<{ playerId: string; name: string }>;
}

export interface SetupAgentMatchResult {
  ok: true;
  room: RoomSummary;
  agents: Array<{
    agentId: string;
    playerId: string;
    team: TeamId;
    slot: number;
    role: PlayerRole;
    name: string;
    control: 'autonomous' | 'external';
    style?: AgentTacticalStyle;
  }>;
  detail: RoomDetail | null;
}

const STYLE_LABELS: Record<AgentTacticalStyle, string> = {
  balanced: '均衡全能',
  attack: '全力进攻',
  defend: '稳守反击',
  press: '高位逼抢',
  pass_and_move: '传控配合',
};

function parseCoachDirective(directive: string): {
  style?: AgentTacticalStyle;
  immediateAction?: Exclude<ActionKind, 'none' | 'switch'>;
} {
  const text = directive.trim().toLowerCase();
  if (!text) return {};
  let style: AgentTacticalStyle | undefined;
  let immediateAction: Exclude<ActionKind, 'none' | 'switch'> | undefined;

  if (/大招|超级|必杀|super/.test(text)) immediateAction = 'super_shot';
  else if (/射门|打门|起脚|shoot/.test(text)) immediateAction = 'shoot';
  else if (/传球|横传|直塞|给队友|pass/.test(text)) immediateAction = 'pass';
  else if (/铲球|滑铲|断球|抢断|tackle/.test(text)) immediateAction = 'tackle';
  else if (/冲刺|加速|快跑|sprint/.test(text)) immediateAction = 'sprint';

  if (/传控|配合|短传|pass_and_move/.test(text)) style = 'pass_and_move';
  else if (/逼抢|压迫|疯抢|press/.test(text)) style = 'press';
  else if (/防守|回防|稳守|死守|defend/.test(text)) style = 'defend';
  else if (/进攻|猛攻|前压|强攻|attack/.test(text)) style = 'attack';
  else if (/均衡|平衡|常规|balanced/.test(text)) style = 'balanced';

  return { style, immediateAction };
}

export type VirtualAgentJoinResult =
  | {
      ok: true;
      agentId: string;
      roomId: string;
      playerId: string;
      team: TeamId;
      slot: number;
      role: PlayerRole;
      name: string;
      tickRateHz: number;
      observation: AiObservation | null;
    }
  | { ok: false; code: string; message: string };

export type VirtualAgentActionResult =
  | {
      ok: true;
      playerId: string;
      event: AgentBehaviorEvent | null;
      feedback: AiActionFeedback;
      observation: AiObservation | null;
    }
  | { ok: false; code: string; message: string; feedback?: AiActionFeedback };

export interface AdminActionResult {
  ok: boolean;
  code?: 'ROOM_NOT_FOUND' | 'NO_RUNNING_MATCH' | 'MEMBER_NOT_FOUND';
  message: string;
  phase?: string;
}

const FIXED_DT = 1 / GAME_CONFIG.network.physicsHz;
const BROADCAST_EVERY = Math.max(
  1,
  Math.round(GAME_CONFIG.network.physicsHz / GAME_CONFIG.network.broadcastHz),
);
const TELEMETRY_EVERY = Math.max(1, Math.round(GAME_CONFIG.network.physicsHz / 10)); // 10Hz 遥测
const DEMO_AI_EVERY = Math.max(1, Math.round(GAME_CONFIG.network.physicsHz / 20)); // 20Hz 演示 Agent

function generateId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
}

function sanitizeLabel(raw: unknown, fallback: string, maxLen = 18): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return (s || fallback).slice(0, maxLen);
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
 * - 统一管理人类玩家、观战者与外部 AI（WS / MCP / 演示 Agent）连接
 * - 驱动 60Hz 权威物理仿真 + 30Hz 增量广播 + 10Hz Agent 遥测 + 实时行为日志
 * - 支持断线 30s 内重连恢复控制权、在线改名、Agent vs Agent 观战与外部 AI 断线降级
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
      this.detachExternalAi(room, extAi, '外部 Agent 断开连接，已平滑降级为内置 AI 托管');
      this.broadcastRoomList();
      this.broadcastRoomUpdate(room);
      this.broadcastSnapshotToRoom(room);
      this.updateRoomEmptyMarker(room, Date.now());
      return;
    }

    // 人类玩家断开：大厅或观战者直接离房；比赛中保留 30s 重连窗口且暂时交由内置 AI 托管
    const human = room.humans.get(clientId);
    if (human) {
      if (human.isSpectator || room.match.phase === 'lobby' || room.match.phase === 'finished') {
        this.removeHumanFromRoom(room, clientId);
      } else {
        human.connected = false;
        human.disconnectDeadlineMs = Date.now() + GAME_CONFIG.network.reconnectGraceMs;
        if (human.controlledPlayerId) {
          setPlayerController(
            room.match,
            human.controlledPlayerId,
            'bot',
            null,
            `${human.nickname}(托管)`,
          );
        }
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
      list.push(this.summarizeRoom(room));
    }
    return list;
  }

  getRoomDetail(roomId: string): RoomDetail | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    return {
      summary: this.summarizeRoom(room),
      config: room.config,
      members: this.serializeMembers(room),
      slots: room.telemetry.snapshot(room.match.players),
      recentBehavior: room.telemetry.getRecentEvents(undefined, 60),
    };
  }

  /** 通过 HTTP/MCP/测试快速创建一个空房（支持外部 AI 纯自动对战）。 */
  createHeadlessRoom(partial?: Partial<RoomConfig>, autoStart = false): RoomSummary | null {
    if (this.rooms.size >= GAME_CONFIG.network.maxRooms) return null;
    const config = sanitizeRoomConfig(partial);
    const room = this.createRoomObject(config);
    if (autoStart) startMatchFlow(room.match);
    this.rooms.set(room.roomId, room);
    this.broadcastRoomList();
    return this.summarizeRoom(room);
  }

  /**
   * 代理帮人类一键开一局：创建 1v1/2v2 房间、按名单挂载全部 Agent（支持自主对战或 MCP 外控）与自定义角色名。
   * 若未显式传 roster，自动为当前模式的所有前锋/策应位置分配带名字和战术风格的自主 Agent（1v1=2个，2v2=4个）。
   */
  setupAgentMatch(
    opts: SetupAgentMatchOptions,
  ): SetupAgentMatchResult | { ok: false; code: string; message: string } {
    const mode: MatchMode = opts.mode === '2v2' ? '2v2' : '1v1';
    const created = this.createHeadlessRoom(
      {
        name: opts.name || (mode === '2v2' ? '2v2 Agent 联赛' : 'Agent 明星对决'),
        mode,
        durationSec: opts.durationSec ?? 120,
        allowOvertime: opts.allowOvertime ?? true,
        allowPenalty: opts.allowPenalty ?? true,
        isSinglePlayer: false,
      },
      false,
    );
    if (!created) {
      return { ok: false, code: 'ROOM_LIMIT', message: '已达到最大房间数上限' };
    }

    const defaultRoster: SetupAgentRosterItem[] =
      mode === '2v2'
        ? [
            { team: 'red', slot: 0, name: '火焰前锋', style: 'attack', control: 'autonomous' },
            { team: 'red', slot: 1, name: '烈日策应', style: 'pass_and_move', control: 'autonomous' },
            { team: 'blue', slot: 0, name: '蓝电射手', style: 'attack', control: 'autonomous' },
            { team: 'blue', slot: 1, name: '铁壁拦截', style: 'press', control: 'autonomous' },
          ]
        : [
            { team: 'red', slot: 0, name: '红焰核心', style: 'attack', control: 'autonomous' },
            { team: 'blue', slot: 0, name: '蓝影铁卫', style: 'balanced', control: 'autonomous' },
          ];

    const roster = opts.roster && opts.roster.length > 0 ? opts.roster : defaultRoster;
    const agents: SetupAgentMatchResult['agents'] = [];

    for (const item of roster) {
      const control = item.control === 'external' ? 'external' : 'autonomous';
      const style: AgentTacticalStyle = item.style ?? 'balanced';
      const joined = this.registerVirtualAgent({
        roomId: created.roomId,
        team: item.team === 'blue' ? 'blue' : 'red',
        slot: item.slot,
        name: item.name,
        source: control === 'external' ? 'mcp' : 'demo',
        demoStyle: control === 'autonomous' ? style : undefined,
      });
      if (joined.ok) {
        agents.push({
          agentId: joined.agentId,
          playerId: joined.playerId,
          team: joined.team,
          slot: joined.slot,
          role: joined.role,
          name: joined.name,
          control,
          style: control === 'autonomous' ? style : undefined,
        });
      }
    }

    if (opts.slotRenames) {
      for (const rn of opts.slotRenames) {
        if (rn.playerId && rn.name) {
          this.renameSlot(created.roomId, rn.playerId, rn.name);
        }
      }
    }

    if (opts.autoStart !== false) {
      this.startRoomMatch(created.roomId);
    }

    const detail = this.getRoomDetail(created.roomId);
    return {
      ok: true,
      room: detail?.summary ?? created,
      agents,
      detail,
    };
  }

  /**
   * 人类玩家/教练实时交互调整 Agent 战术策略，或下达临场即时指令（立刻射门/传球/铲球/大招/冲刺）。
   * 若目标槽位是服务端自主 Agent（demo），立即切换战术风格并执行动作；
   * 若目标槽位是外部 WS Agent，立即推送 `agent_coach_order` 并在行为面板显示教练指令。
   */
  updateAgentStrategy(
    roomId: string,
    playerId: string,
    opts: {
      style?: AgentTacticalStyle;
      directive?: string;
      immediateAction?: Exclude<ActionKind, 'none' | 'switch'>;
    },
    coachName = '教练',
  ): { ok: boolean; style?: AgentTacticalStyle; immediateAction?: string; message?: string } {
    const room = this.rooms.get(roomId);
    if (!room) return { ok: false, message: `房间 ${roomId} 不存在` };
    const player = room.match.players.find((p) => p.id === playerId);
    if (!player) return { ok: false, message: `槽位 ${playerId} 不存在` };

    const parsed = parseCoachDirective(opts.directive ?? '');
    const nextStyle = opts.style ?? parsed.style;
    const nextImmediate = opts.immediateAction ?? parsed.immediateAction;
    const cleanDirective = typeof opts.directive === 'string' ? opts.directive.trim().slice(0, 80) : '';

    let binding: ExternalAiBinding | undefined = player.ownerId
      ? room.externalAis.get(player.ownerId)
      : undefined;
    if (!binding && player.controller === 'bot') {
      const spawned = this.registerVirtualAgent({
        roomId,
        team: player.team,
        slot: player.slot,
        name: player.label,
        source: 'demo',
        demoStyle: nextStyle ?? 'balanced',
      });
      if (spawned.ok) {
        binding = room.externalAis.get(spawned.agentId);
      }
    }
    if (!binding) {
      return { ok: false, message: `槽位 ${playerId} 当前由人类玩家操控，无法下达 Agent 战术` };
    }

    if (nextStyle) {
      if (binding.source === 'demo') {
        binding.demoStyle = nextStyle;
      }
      room.telemetry.setSlotStyle(playerId, nextStyle);
    }

    const summaryParts: string[] = [];
    if (cleanDirective) summaryParts.push(`「${cleanDirective}」`);
    if (nextStyle) summaryParts.push(`战术→${STYLE_LABELS[nextStyle]}`);
    if (nextImmediate) summaryParts.push(`执行 ${nextImmediate}`);
    const thought = `${coachName}指令: ${summaryParts.join(' · ') || '战术更新'}`;

    if (nextImmediate && binding.source === 'demo') {
      const obs = buildAiObservation(room.match, room.roomId, playerId);
      if (obs) {
        const base = computeAiDecision(obs, binding.demoStyle ?? 'balanced');
        const aimX = obs.attackGoalX - obs.self.x;
        const aimZ = -obs.self.z * 0.4;
        const override: AiActionMessage = {
          type: 'ai_action',
          moveX: base.moveX,
          moveZ: base.moveZ,
          action: nextImmediate,
          charge: nextImmediate === 'shoot' ? 0.85 : undefined,
          targetX: nextImmediate === 'shoot' || nextImmediate === 'super_shot' ? aimX : base.targetX,
          targetZ: nextImmediate === 'shoot' || nextImmediate === 'super_shot' ? aimZ : base.targetZ,
          thought,
        };
        binding.lastCmdMs = 0;
        this.submitVirtualAgentAction(binding.clientId, override);
      }
    } else {
      const ev = room.telemetry.recordLifecycle(room.match, playerId, 'rename', binding.source, thought);
      if (ev) this.broadcastBehaviorEvent(room, ev);
    }

    const wsSink = this.clients.get(binding.clientId);
    if (wsSink) {
      wsSink.send({
        type: 'agent_coach_order',
        roomId,
        playerId,
        style: nextStyle,
        directive: cleanDirective || thought,
        immediateAction: nextImmediate,
        from: coachName,
      });
    }

    this.broadcastTelemetryToRoom(room);
    return { ok: true, style: binding.demoStyle ?? nextStyle, immediateAction: nextImmediate };
  }

  /** 启动或重开指定房间的比赛（供 HTTP/MCP 使用）。 */
  startRoomMatch(roomId: string): { ok: boolean; message: string; phase?: string } {
    const room = this.rooms.get(roomId);
    if (!room) return { ok: false, message: `房间 ${roomId} 不存在` };
    startMatchFlow(room.match);
    this.broadcastSnapshotToRoom(room);
    this.broadcastTelemetryToRoom(room);
    this.broadcastRoomList();
    return { ok: true, message: '比赛已开始', phase: room.match.phase };
  }

  /** 通过 MCP / HTTP 注册一个虚拟外部 Agent（无需独立 WebSocket）。 */
  registerVirtualAgent(opts: {
    roomId: string;
    team: TeamId;
    slot: number;
    name?: string;
    source?: AgentSource;
    demoStyle?: AgentTacticalStyle;
  }): VirtualAgentJoinResult {
    const room = this.rooms.get(opts.roomId);
    if (!room) return { ok: false, code: 'ROOM_NOT_FOUND', message: `房间 ${opts.roomId} 不存在` };

    const agentId = generateId(opts.source === 'mcp' ? 'MCP' : opts.source === 'demo' ? 'DEMO' : 'AI');
    const check = this.bindExternalAi(room, agentId, {
      type: 'join_as_ai',
      roomId: opts.roomId,
      team: opts.team,
      slot: opts.slot,
      name: opts.name,
      source: opts.source ?? 'mcp',
    }, opts.demoStyle);

    if (!check.ok) return check;
    const obs = buildAiObservation(room.match, room.roomId, check.playerId);
    return {
      ok: true,
      agentId,
      roomId: room.roomId,
      playerId: check.playerId,
      team: check.team,
      slot: check.slot,
      role: check.role,
      name: check.name,
      tickRateHz: GAME_CONFIG.network.broadcastHz,
      observation: obs,
    };
  }

  /** 通过 MCP / HTTP 为已注册的虚拟 Agent 提交一步操作指令。 */
  submitVirtualAgentAction(agentId: string, msg: AiActionMessage): VirtualAgentActionResult {
    const room = this.getRoomForClient(agentId);
    if (!room) return { ok: false, code: 'NOT_IN_ROOM', message: `Agent 会话 ${agentId} 不在任何房间中` };
    const binding = room.externalAis.get(agentId);
    if (!binding) return { ok: false, code: 'NOT_AI_CLIENT', message: `未找到外部 Agent ${agentId}` };

    const nowMs = Date.now();
    const res = this.executeAiAction(room, binding, msg, nowMs);
    if (!res.ok) {
      return { ok: false, code: res.code, message: res.message, feedback: res.feedback };
    }
    this.broadcastTelemetryToRoom(room, nowMs);

    return {
      ok: true,
      playerId: binding.playerId,
      event: res.event,
      feedback: res.feedback,
      observation: buildAiObservation(room.match, room.roomId, binding.playerId),
    };
  }

  /** 为 MCP 大模型 Agent 连续执行若干战术微步（20Hz），在进球/球权切换/结束时提前返回。 */
  async runAutonomousSteps(
    agentId: string,
    steps: number,
    style: AgentTacticalStyle,
    customThought?: string,
  ): Promise<{
    ok: boolean;
    message?: string;
    executedSteps: number;
    stopReason: string;
    actionsSummary: Record<string, number>;
    observation: AiObservation | null;
  }> {
    const clampedSteps = clamp(Math.round(steps), 1, 30);
    const summary: Record<string, number> = {};
    let executed = 0;
    let stopReason = 'completed';

    const room = this.getRoomForClient(agentId);
    if (!room) {
      return {
        ok: false,
        message: `Agent 会话 ${agentId} 不存在`,
        executedSteps: 0,
        stopReason: 'not_found',
        actionsSummary: summary,
        observation: null,
      };
    }
    const binding = room.externalAis.get(agentId);
    if (!binding) {
      return {
        ok: false,
        message: `Agent ${agentId} 未绑定槽位`,
        executedSteps: 0,
        stopReason: 'not_bound',
        actionsSummary: summary,
        observation: null,
      };
    }
    const hasActiveHuman = [...room.humans.values()].some((h) => !h.isSpectator && h.connected);
    if (hasActiveHuman) {
      return {
        ok: false,
        message:
          '对局中有真人参赛，禁止使用服务端批量托管连招（防外挂）；请使用 get_observation + send_action 与人类同频公平操作',
        executedSteps: 0,
        stopReason: 'human_in_match',
        actionsSummary: summary,
        observation: buildAiObservation(room.match, room.roomId, binding.playerId),
      };
    }

    const initialScoreRed = room.match.score.red;
    const initialScoreBlue = room.match.score.blue;
    const initialHasBall =
      room.match.players.find((p) => p.id === binding.playerId)?.hasBall ?? false;

    for (let i = 0; i < clampedSteps; i++) {
      // 如果房间或绑定在等待期间被移除则立刻退出
      if (!this.rooms.has(room.roomId) || !room.externalAis.has(agentId)) {
        stopReason = 'disconnected';
        break;
      }
      const obs = buildAiObservation(room.match, room.roomId, binding.playerId);
      if (!obs) {
        stopReason = 'no_observation';
        break;
      }
      const decision = computeAiDecision(obs, style);
      if (customThought) {
        decision.thought = i === 0 ? customThought : `${customThought} · ${decision.thought ?? ''}`.slice(0, 80);
      }

      const res = this.submitVirtualAgentAction(agentId, decision);
      if (res.ok) {
        executed++;
        const actKey = decision.action ?? 'none';
        summary[actKey] = (summary[actKey] ?? 0) + 1;
      }

      await Bun.sleep(50);

      if (
        room.match.score.red !== initialScoreRed ||
        room.match.score.blue !== initialScoreBlue
      ) {
        stopReason = 'goal_scored';
        break;
      }
      if (room.match.phase === 'finished') {
        stopReason = 'match_finished';
        break;
      }
      const curHasBall =
        room.match.players.find((p) => p.id === binding.playerId)?.hasBall ?? false;
      if (i >= 2 && curHasBall !== initialHasBall) {
        stopReason = curHasBall ? 'gained_possession' : 'lost_possession';
        break;
      }
    }

    return {
      ok: true,
      executedSteps: executed,
      stopReason,
      actionsSummary: summary,
      observation: buildAiObservation(room.match, room.roomId, binding.playerId),
    };
  }

  getAgentObservation(agentId: string): AiObservation | null {
    const room = this.getRoomForClient(agentId);
    if (!room) return null;
    const binding = room.externalAis.get(agentId);
    if (!binding) return null;
    return buildAiObservation(room.match, room.roomId, binding.playerId);
  }

  renameAgentByClient(clientId: string, rawName: string): { ok: boolean; name?: string; message?: string } {
    const room = this.getRoomForClient(clientId);
    if (!room) return { ok: false, message: '当前不在任何房间中' };
    const binding = room.externalAis.get(clientId);
    if (!binding) return { ok: false, message: '未绑定外部 Agent 槽位' };
    return this.renameSlot(room.roomId, binding.playerId, rawName, binding.source);
  }

  renameSlot(
    roomId: string,
    playerId: string,
    rawName: string,
    sourceOverride?: AgentSource,
    protectHuman = false,
  ): { ok: boolean; name?: string; message?: string } {
    const room = this.rooms.get(roomId);
    if (!room) return { ok: false, message: `房间 ${roomId} 不存在` };
    const player = room.match.players.find((p) => p.id === playerId);
    if (!player) return { ok: false, message: `槽位 ${playerId} 不存在` };
    if (protectHuman && player.controller === 'human') {
      return { ok: false, message: `槽位 ${playerId} 正由人类玩家操控，外部 Agent 无权改名` };
    }

    const clean = sanitizeLabel(rawName, player.label, 18);
    const oldName = player.label;
    player.label = clean;

    let source: AgentSource = sourceOverride ?? 'builtin';
    if (player.ownerId) {
      const ext = room.externalAis.get(player.ownerId);
      if (ext) {
        ext.name = clean;
        source = ext.source;
      }
      const hum = room.humans.get(player.ownerId);
      if (hum) hum.nickname = clean;
    }

    const ev = room.telemetry.recordLifecycle(
      room.match,
      playerId,
      'rename',
      source,
      `名称已从「${oldName}」修改为「${clean}」`,
    );
    if (ev) this.broadcastBehaviorEvent(room, ev);
    this.broadcastRoomUpdate(room);
    this.broadcastSnapshotToRoom(room);
    this.broadcastTelemetryToRoom(room);
    return { ok: true, name: clean };
  }

  getRoomBehaviorLog(
    roomId: string,
    playerId?: string,
    limit = 50,
  ): { telemetry: AgentTelemetry[]; events: AgentBehaviorEvent[] } | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    return {
      telemetry: room.telemetry.snapshot(room.match.players),
      events: room.telemetry.getRecentEvents(playerId, limit),
    };
  }

  removeVirtualAgent(agentId: string): { ok: boolean; message: string } {
    const room = this.getRoomForClient(agentId);
    if (!room) return { ok: false, message: `Agent ${agentId} 不存在` };
    const binding = room.externalAis.get(agentId);
    if (!binding) return { ok: false, message: `Agent ${agentId} 未绑定槽位` };

    this.detachExternalAi(room, binding, '外部 Agent 主动退出，已交回内置 AI 托管');
    this.broadcastRoomUpdate(room);
    this.broadcastSnapshotToRoom(room);
    this.broadcastTelemetryToRoom(room);
    this.broadcastRoomList();
    this.updateRoomEmptyMarker(room, Date.now());
    return { ok: true, message: `已断开 ${binding.playerId} (${binding.name})` };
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
        this.handleCreateRoom(
          sink,
          msg.nickname,
          msg.config,
          msg.spectator === true,
          msg.delegateAgent,
        );
        return;

      case 'join_room':
        this.handleJoinRoom(
          sink,
          msg.roomId,
          msg.nickname,
          msg.team,
          msg.spectator === true,
          msg.delegateAgent,
        );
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

      case 'rename_slot':
        this.handleRenameSlotMessage(sink, msg.playerId, msg.name);
        return;

      case 'rename_ai':
        this.handleRenameAiMessage(sink, msg.name);
        return;

      case 'set_spectator':
        this.handleSetSpectator(sink, msg.spectator === true, msg.team);
        return;

      case 'spawn_demo_agent':
        this.handleSpawnDemoAgent(sink, msg.team, msg.slot, msg.name, msg.style);
        return;

      case 'fill_demo_agents':
        this.handleFillDemoAgents(sink);
        return;

      case 'kick_slot_agent':
        this.handleKickSlotAgent(sink, msg.playerId);
        return;

      case 'update_agent_strategy':
        this.handleUpdateAgentStrategy(sink, msg.playerId, msg.style, msg.directive, msg.immediateAction);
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

      // 驱动演示外部 Agent（按 20Hz 执行策略并产出实时行为流）
      room.ticksSinceDemoAi++;
      if (room.ticksSinceDemoAi >= DEMO_AI_EVERY) {
        room.ticksSinceDemoAi = 0;
        this.stepDemoAgents(room, nowMs);
      }

      stepMatch(room.match, room.roomId, dt);

      room.ticksSinceBroadcast++;
      room.ticksSinceKeyframe++;
      room.ticksSinceTelemetry++;

      if (room.ticksSinceBroadcast >= BROADCAST_EVERY) {
        room.ticksSinceBroadcast = 0;
        this.broadcastRoomState(room);
        this.pushExternalAiObservations(room);
      }

      if (room.ticksSinceTelemetry >= TELEMETRY_EVERY) {
        room.ticksSinceTelemetry = 0;
        this.broadcastTelemetryToRoom(room, nowMs);
      }
    }
  }

  private stepDemoAgents(room: Room, nowMs: number): void {
    if (
      room.match.phase !== 'playing' &&
      room.match.phase !== 'overtime' &&
      room.match.phase !== 'penalty'
    ) {
      return;
    }
    for (const binding of room.externalAis.values()) {
      if (binding.source !== 'demo') continue;
      const obs = buildAiObservation(room.match, room.roomId, binding.playerId);
      if (!obs) continue;
      const decision = computeAiDecision(obs, binding.demoStyle ?? 'balanced');
      const res = validateExternalAiAction(decision, nowMs, binding.lastCmdMs, ++binding.cmdSeq);
      if (!res.ok) continue;
      binding.lastCmdMs = nowMs;
      submitPlayerInput(room.match, binding.playerId, res.input);
      const ev = room.telemetry.recordAction({
        match: room.match,
        playerId: binding.playerId,
        source: 'demo',
        moveX: res.input.moveX,
        moveZ: res.input.moveZ,
        action: res.input.action,
        charge: res.input.action === 'shoot' ? res.input.chargeRatio : undefined,
        targetX: res.input.aimX,
        targetZ: res.input.aimZ,
        thought: res.thought,
        accepted: true,
        nowMs,
      });
      if (ev) this.broadcastBehaviorEvent(room, ev);
    }
  }

  /** 超级管理员：强制结束进行中的比赛。比分保留，房间留着给房主重开或管理员解散。 */
  endRoomMatch(roomId: string, reason: string): AdminActionResult {
    const room = this.rooms.get(roomId);
    if (!room) return { ok: false, code: 'ROOM_NOT_FOUND', message: `房间 ${roomId} 不存在` };
    if (room.match.phase === 'lobby' || room.match.phase === 'finished') {
      return { ok: false, code: 'NO_RUNNING_MATCH', message: '房间没有进行中的比赛' };
    }
    forceFinishMatch(room.match, reason);
    this.broadcastSnapshotToRoom(room);
    this.broadcastRoomList();
    return { ok: true, message: '比赛已结束', phase: room.match.phase };
  }

  /**
   * 超级管理员：把一名成员移出房间。人类按 clientId 找，外部 Agent 按 clientId 或 playerId 找。
   * 被移出者收到 room_left 与原因；Agent 槽位交回内置 AI。
   */
  kickRoomMember(
    roomId: string,
    target: { clientId?: string; playerId?: string },
    reason: string,
  ): AdminActionResult {
    const room = this.rooms.get(roomId);
    if (!room) return { ok: false, code: 'ROOM_NOT_FOUND', message: `房间 ${roomId} 不存在` };

    const { clientId, playerId } = target;
    const aiEntry = [...room.externalAis.entries()].find(
      ([cid, ai]) => cid === clientId || ai.playerId === playerId,
    );
    if (aiEntry) {
      const [aiClientId, ai] = aiEntry;
      this.detachExternalAi(room, ai, `被管理员移出：${reason}`);
      this.clients.get(aiClientId)?.send({ type: 'room_left', reason });
      this.broadcastRoomUpdate(room);
      this.broadcastSnapshotToRoom(room);
      this.broadcastTelemetryToRoom(room);
      this.broadcastRoomList();
      this.updateRoomEmptyMarker(room, Date.now());
      return { ok: true, message: `已移出 Agent ${ai.name} (${ai.playerId})` };
    }

    // 人类：优先按 clientId 精确找；只给 playerId 时再按所控槽位找
    const human =
      (clientId ? room.humans.get(clientId) : undefined) ??
      (clientId ? undefined : [...room.humans.values()].find((h) => h.controlledPlayerId === playerId));
    if (!human) return { ok: false, code: 'MEMBER_NOT_FOUND', message: '房间内没有这个成员' };
    const humanClientId = human.clientId;
    this.removeHumanFromRoom(room, humanClientId);
    this.clients.get(humanClientId)?.send({ type: 'room_left', reason });
    return { ok: true, message: `已移出玩家 ${human.nickname}` };
  }

  /** 超级管理员：解散房间。所有成员收到 room_left 与原因，重连令牌随房间一起失效。 */
  deleteRoom(roomId: string, reason: string): AdminActionResult {
    const room = this.rooms.get(roomId);
    if (!room) return { ok: false, code: 'ROOM_NOT_FOUND', message: `房间 ${roomId} 不存在` };
    const memberIds = [...room.humans.keys(), ...room.externalAis.keys()];
    for (const cid of memberIds) this.clientRoom.delete(cid);
    for (const cid of memberIds) this.clients.get(cid)?.send({ type: 'room_left', reason });
    this.rooms.delete(roomId);
    this.broadcastRoomList();
    return { ok: true, message: `房间 ${roomId} 已解散，${memberIds.length} 名成员已请离` };
  }

  private createRoomObject(config: RoomConfig): Room {
    const match = createMatchState(config);
    const telemetry = new RoomTelemetryStore();
    telemetry.initSlots(match.players);
    return {
      roomId: generateId('RM'),
      config,
      match,
      humans: new Map(),
      externalAis: new Map(),
      telemetry,
      lastSent: null,
      ticksSinceBroadcast: 0,
      ticksSinceKeyframe: 0,
      ticksSinceTelemetry: 0,
      ticksSinceDemoAi: 0,
      createdAtMs: Date.now(),
      emptySinceMs: null,
    };
  }

  private handleCreateRoom(
    sink: ClientSink,
    nickname: string,
    partial: Partial<RoomConfig>,
    spectator = false,
    delegateAgent?: DelegateAgentOption,
  ): void {
    if (this.rooms.size >= GAME_CONFIG.network.maxRooms) {
      sink.send({ type: 'error', code: 'ROOM_LIMIT', message: '已达到最大房间数上限' });
      return;
    }
    this.handleLeaveRoom(sink.id);

    const config = sanitizeRoomConfig(partial);
    const room = this.createRoomObject(config);
    this.rooms.set(room.roomId, room);

    const wantsSpectator = (spectator || Boolean(delegateAgent)) && !config.isSinglePlayer;
    const joined = wantsSpectator
      ? this.assignSpectatorToRoom(room, sink, nickname)
      : this.assignHumanToRoom(room, sink, nickname, 'red');

    if (!joined) {
      this.rooms.delete(room.roomId);
      sink.send({ type: 'error', code: 'JOIN_FAILED', message: '创建房间分配席位失败' });
      return;
    }

    // 若用户选择「让 Agent 替我玩」，立刻替他绑定一个可实时策略交互的代理 Agent
    let delegatedPlayerId: string | null = null;
    if (delegateAgent && !config.isSinglePlayer) {
      const team: TeamId = delegateAgent.team === 'blue' ? 'blue' : 'red';
      const slot = this.findOpenAgentSlot(room, team, delegateAgent.slot);
      if (slot !== null) {
        const spawned = this.registerVirtualAgent({
          roomId: room.roomId,
          team,
          slot,
          name: delegateAgent.name || `${sanitizeLabel(nickname, '玩家', 10)}的Agent`,
          source: 'demo',
          demoStyle: delegateAgent.style ?? 'attack',
        });
        if (spawned.ok) delegatedPlayerId = spawned.playerId;
      }
    }

    // 单人模式建房后立即开赛
    if (config.isSinglePlayer) {
      joined.ready = true;
      startMatchFlow(room.match);
    }

    this.sendRoomJoined(room, sink, joined, delegatedPlayerId);
    this.broadcastRoomList();
  }

  private handleJoinRoom(
    sink: ClientSink,
    roomId: string,
    nickname: string,
    preferredTeam?: TeamId,
    spectator = false,
    delegateAgent?: DelegateAgentOption,
  ): void {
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
    const wantsSpectator = spectator || Boolean(delegateAgent);
    const member = wantsSpectator
      ? this.assignSpectatorToRoom(room, sink, nickname)
      : this.assignHumanToRoom(room, sink, nickname, preferredTeam) ??
        this.assignSpectatorToRoom(room, sink, nickname);

    if (!member) {
      sink.send({ type: 'error', code: 'ROOM_FULL', message: '房间人满，无法加入' });
      return;
    }

    let delegatedPlayerId: string | null = null;
    if (delegateAgent) {
      const team: TeamId =
        delegateAgent.team === 'red' || delegateAgent.team === 'blue'
          ? delegateAgent.team
          : preferredTeam ?? this.pickBalancedAgentTeam(room);
      const slot = this.findOpenAgentSlot(room, team, delegateAgent.slot);
      if (slot !== null) {
        const spawned = this.registerVirtualAgent({
          roomId: room.roomId,
          team,
          slot,
          name: delegateAgent.name || `${sanitizeLabel(nickname, '玩家', 10)}的Agent`,
          source: 'demo',
          demoStyle: delegateAgent.style ?? 'balanced',
        });
        if (spawned.ok) delegatedPlayerId = spawned.playerId;
      }
    }

    this.sendRoomJoined(room, sink, member, delegatedPlayerId);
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

    room.humans.delete(foundOldId);
    this.clientRoom.delete(foundOldId);
    member.clientId = sink.id;
    member.connected = true;
    member.disconnectDeadlineMs = null;
    room.humans.set(sink.id, member);
    this.clientRoom.set(sink.id, room.roomId);
    room.emptySinceMs = null;

    if (member.controlledPlayerId && !member.isSpectator) {
      setPlayerController(room.match, member.controlledPlayerId, 'human', sink.id, member.nickname);
    }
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

    const activeHumans = [...room.humans.values()].filter((h) => !h.isSpectator);
    const maxHumans = room.config.mode === '2v2' ? 4 : 2;
    const allReady = activeHumans.length > 0 && activeHumans.every((h) => h.ready);
    if (room.match.phase === 'lobby' && allReady && activeHumans.length >= maxHumans) {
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
    this.broadcastTelemetryToRoom(room);
    this.broadcastRoomList();
  }

  private handleRematch(clientId: string): void {
    const room = this.getRoomForClient(clientId);
    if (!room) return;
    startMatchFlow(room.match);
    this.broadcastSnapshotToRoom(room);
    this.broadcastTelemetryToRoom(room);
    this.broadcastRoomList();
  }

  private handlePauseSingle(clientId: string, paused: boolean): void {
    const room = this.getRoomForClient(clientId);
    if (!room || !room.config.isSinglePlayer) return;
    room.match.paused = paused;
    this.broadcastSnapshotToRoom(room);
  }

  private handleRenameSlotMessage(sink: ClientSink, playerId: string, name: string): void {
    const room = this.getRoomForClient(sink.id);
    if (!room) return;
    const res = this.renameSlot(room.roomId, playerId, name);
    if (!res.ok) {
      sink.send({ type: 'error', code: 'RENAME_FAILED', message: res.message ?? '改名失败' });
    }
  }

  private handleRenameAiMessage(sink: ClientSink, name: string): void {
    const res = this.renameAgentByClient(sink.id, name);
    if (!res.ok) {
      sink.send({ type: 'error', code: 'RENAME_FAILED', message: res.message ?? '改名失败' });
    }
  }

  private handleSetSpectator(sink: ClientSink, spectator: boolean, preferredTeam?: TeamId): void {
    const room = this.getRoomForClient(sink.id);
    if (!room || room.config.isSinglePlayer) return;
    const human = room.humans.get(sink.id);
    if (!human) return;

    if (spectator) {
      if (human.isSpectator) return;
      if (human.controlledPlayerId) {
        const slot = Number(human.controlledPlayerId.split('_')[1] ?? 0);
        setPlayerController(
          room.match,
          human.controlledPlayerId,
          'bot',
          null,
          this.defaultSlotLabel(human.team, slot, room.config.mode),
        );
      }
      human.controlledPlayerId = null;
      human.isSpectator = true;
      human.ready = true;
    } else {
      if (!human.isSpectator) return;
      const slotPlayer = this.findOpenHumanSlot(room, preferredTeam);
      if (!slotPlayer) {
        sink.send({ type: 'error', code: 'NO_FREE_SLOT', message: '没有空闲的非门将球员槽位' });
        return;
      }
      if (slotPlayer.controller === 'external_ai' && slotPlayer.ownerId) {
        const ext = room.externalAis.get(slotPlayer.ownerId);
        if (ext) {
          this.detachExternalAi(room, ext, '人类玩家接管了该槽位');
          this.clients.get(ext.clientId)?.send({ type: 'room_left', reason: '该位置已由人类玩家接管' });
        }
      }
      human.isSpectator = false;
      human.team = slotPlayer.team;
      human.controlledPlayerId = slotPlayer.id;
      setPlayerController(room.match, slotPlayer.id, 'human', sink.id, human.nickname);
    }

    this.sendRoomJoined(room, sink, human);
    this.broadcastRoomUpdate(room);
    this.broadcastSnapshotToRoom(room);
    this.broadcastTelemetryToRoom(room);
  }

  private handleSpawnDemoAgent(
    sink: ClientSink,
    team: TeamId,
    slot: number,
    name?: string,
    style?: AgentTacticalStyle,
  ): void {
    const room = this.getRoomForClient(sink.id);
    if (!room) return;
    const res = this.registerVirtualAgent({
      roomId: room.roomId,
      team,
      slot,
      name: name || (team === 'red' ? `红翼Agent-${slot + 1}` : `蓝雷Agent-${slot + 1}`),
      source: 'demo',
      demoStyle: style ?? (team === 'red' ? 'attack' : 'balanced'),
    });
    if (!res.ok) {
      sink.send({ type: 'error', code: res.code, message: res.message });
    }
  }

  private handleFillDemoAgents(sink: ClientSink): void {
    const room = this.getRoomForClient(sink.id);
    if (!room) return;
    const presets: Array<{ team: TeamId; slot: number; name: string; style: AgentTacticalStyle }> =
      room.config.mode === '2v2'
        ? [
            { team: 'red', slot: 0, name: '火焰前锋', style: 'attack' },
            { team: 'red', slot: 1, name: '烈日策应', style: 'pass_and_move' },
            { team: 'blue', slot: 0, name: '蓝电射手', style: 'attack' },
            { team: 'blue', slot: 1, name: '铁壁拦截', style: 'press' },
          ]
        : [
            { team: 'red', slot: 0, name: '红焰核心', style: 'attack' },
            { team: 'blue', slot: 0, name: '蓝影铁卫', style: 'balanced' },
          ];

    for (const p of presets) {
      const target = room.match.players.find((pl) => pl.id === `${p.team}_${p.slot}`);
      if (target && target.controller === 'bot') {
        this.registerVirtualAgent({
          roomId: room.roomId,
          team: p.team,
          slot: p.slot,
          name: p.name,
          source: 'demo',
          demoStyle: p.style,
        });
      }
    }
  }

  private handleUpdateAgentStrategy(
    sink: ClientSink,
    playerId: string,
    style?: AgentTacticalStyle,
    directive?: string,
    immediateAction?: Exclude<ActionKind, 'none' | 'switch'>,
  ): void {
    const room = this.getRoomForClient(sink.id);
    if (!room) return;
    const coach = room.humans.get(sink.id)?.nickname ?? '教练';
    const res = this.updateAgentStrategy(
      room.roomId,
      playerId,
      { style, directive, immediateAction },
      coach,
    );
    if (!res.ok) {
      sink.send({ type: 'error', code: 'STRATEGY_FAILED', message: res.message ?? '战术下达失败' });
    }
  }

  private handleKickSlotAgent(sink: ClientSink, playerId: string): void {
    const room = this.getRoomForClient(sink.id);
    if (!room) return;
    const player = room.match.players.find((p) => p.id === playerId);
    if (!player || player.controller !== 'external_ai' || !player.ownerId) return;
    const ext = room.externalAis.get(player.ownerId);
    if (!ext) return;

    this.detachExternalAi(room, ext, '已被房主移出槽位，恢复为内置 AI');
    this.clients.get(ext.clientId)?.send({ type: 'room_left', reason: '已被房主移出槽位' });
    this.broadcastRoomUpdate(room);
    this.broadcastSnapshotToRoom(room);
    this.broadcastTelemetryToRoom(room);
    this.broadcastRoomList();
  }

  private handleHumanInput(clientId: string, input: PlayerInputPayload): void {
    if (!input || typeof input !== 'object') return;
    const room = this.getRoomForClient(clientId);
    if (!room) return;
    const human = room.humans.get(clientId);
    if (!human || human.isSpectator || !human.controlledPlayerId) return;

    // 与外部 Agent 共用 60Hz 指令频率上限与禁 aimX/aimZ 瞬狙规则，保证双端权限完全对称
    const nowMs = Date.now();
    const minIntervalMs = Math.floor(1000 / GAME_CONFIG.network.aiMaxCmdHz) - 4;
    if (human.lastInputMs > 0 && nowMs - human.lastInputMs < minIntervalMs && input.action === 'none') {
      return;
    }
    human.lastInputMs = nowMs;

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
    };

    human.lastAckSeq = Math.max(human.lastAckSeq, safeInput.seq);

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

    const prevRoomId = this.clientRoom.get(sink.id);
    if (prevRoomId && prevRoomId !== room.roomId) {
      this.unregisterClient(sink.id);
      this.clients.set(sink.id, sink);
    }

    const res = this.bindExternalAi(room, sink.id, {
      ...msg,
      source: msg.source ?? 'ws',
    });
    if (!res.ok) {
      sink.send({ type: 'error', code: res.code, message: res.message });
      return;
    }

    sink.send({
      type: 'ai_joined',
      roomId: room.roomId,
      playerId: res.playerId,
      team: res.team,
      slot: res.slot,
      role: res.role,
      tickRateHz: GAME_CONFIG.network.broadcastHz,
      rules: describeFairRules(),
    });

    const firstObs = buildAiObservation(room.match, room.roomId, res.playerId);
    if (firstObs) sink.send(firstObs);
  }

  private bindExternalAi(
    room: Room,
    clientId: string,
    msg: AiJoinMessage,
    demoStyle?: AgentTacticalStyle,
  ):
    | { ok: true; playerId: string; team: TeamId; slot: number; role: PlayerRole; name: string }
    | { ok: false; code: string; message: string } {
    const roles = getRolesForMode(room.config.mode);
    if (msg.team !== 'red' && msg.team !== 'blue') {
      return { ok: false, code: 'INVALID_TEAM', message: 'team 必须为 red 或 blue' };
    }
    if (!Number.isInteger(msg.slot) || msg.slot < 0 || msg.slot >= roles.length) {
      return { ok: false, code: 'INVALID_SLOT', message: `slot 必须在 0..${roles.length - 1} 之间` };
    }

    const playerId = `${msg.team}_${msg.slot}`;
    const targetPlayer = room.match.players.find((p) => p.id === playerId);
    if (!targetPlayer) {
      return { ok: false, code: 'SLOT_NOT_FOUND', message: `找不到槽位 ${playerId}` };
    }
    if (targetPlayer.role === 'goalkeeper') {
      return {
        ok: false,
        code: 'GOALKEEPER_RESERVED',
        message: `槽位 ${playerId} 为门将，双方门将由对称内置 AI 公平守护，人类与外部 Agent 均仅可操控非门将位置`,
      };
    }
    if (targetPlayer.controller === 'human') {
      return { ok: false, code: 'SLOT_OCCUPIED_BY_HUMAN', message: `槽位 ${playerId} 已被人类玩家占用` };
    }
    if ([...room.humans.values()].some((h) => h.controlledPlayerId === playerId)) {
      return {
        ok: false,
        code: 'SLOT_RESERVED_BY_HUMAN',
        message: `槽位 ${playerId} 正处于断线重连保护期`,
      };
    }
    if (targetPlayer.controller === 'external_ai' && targetPlayer.ownerId !== clientId) {
      return { ok: false, code: 'SLOT_OCCUPIED_BY_AI', message: `槽位 ${playerId} 已被其他外部 AI 占用` };
    }

    const source: AgentSource = msg.source ?? 'ws';
    const aiName = sanitizeLabel(msg.name, `AI-${msg.team.toUpperCase()}${msg.slot}`, 18);

    room.externalAis.set(clientId, {
      clientId,
      name: aiName,
      team: msg.team,
      slot: msg.slot,
      playerId,
      source,
      demoStyle,
      lastCmdMs: 0,
      lastSwitchMs: 0,
      cmdSeq: 0,
    });
    this.clientRoom.set(clientId, room.roomId);
    room.emptySinceMs = null;

    setPlayerController(room.match, playerId, 'external_ai', clientId, aiName);
    room.telemetry.setSlotStyle(playerId, demoStyle);
    const ev = room.telemetry.recordLifecycle(
      room.match,
      playerId,
      'join',
      source,
      `通过 ${source.toUpperCase()} 接入 ${msg.team === 'red' ? '红队' : '蓝队'} #${msg.slot} (${targetPlayer.role})`,
    );
    if (ev) this.broadcastBehaviorEvent(room, ev);

    this.broadcastRoomUpdate(room);
    this.broadcastSnapshotToRoom(room);
    this.broadcastTelemetryToRoom(room);
    this.broadcastRoomList();

    return {
      ok: true,
      playerId,
      team: msg.team,
      slot: msg.slot,
      role: targetPlayer.role,
      name: aiName,
    };
  }

  private detachExternalAi(room: Room, extAi: ExternalAiBinding, reason: string): void {
    room.externalAis.delete(extAi.clientId);
    this.clientRoom.delete(extAi.clientId);
    const ev = room.telemetry.recordLifecycle(
      room.match,
      extAi.playerId,
      'leave',
      extAi.source,
      reason,
    );
    if (ev) this.broadcastBehaviorEvent(room, ev);
    setPlayerController(
      room.match,
      extAi.playerId,
      'bot',
      null,
      this.defaultSlotLabel(extAi.team, extAi.slot, room.config.mode),
    );
    room.telemetry.setSlotSource(extAi.playerId, 'builtin');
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
    const res = this.executeAiAction(room, binding, msg, nowMs);
    if (!res.ok) {
      sink.send(res.feedback);
      sink.send({ type: 'error', code: res.code, message: res.message });
      return;
    }

    // 当 Agent 携带 seq 或执行关键战术动作时，零延迟回传物理反馈（无需等下一帧广播）
    if (msg.seq !== undefined || (msg.action && msg.action !== 'none')) {
      sink.send(res.feedback);
    }
  }

  private buildAiFeedback(
    room: Room,
    playerId: string,
    seq: number | undefined,
    accepted: boolean,
    outcome: AiActionOutcome,
    detail: string | undefined,
    nowMs: number,
  ): AiActionFeedback {
    const p = room.match.players.find((pl) => pl.id === playerId);
    const b = room.match.ball;
    return {
      type: 'ai_action_feedback',
      roomId: room.roomId,
      playerId,
      seq,
      accepted,
      outcome,
      detail,
      tick: room.match.tick,
      serverTime: nowMs,
      cooldowns: {
        sprintCooldown: Number((p?.sprintCooldown ?? 0).toFixed(2)),
        tackleCooldown: Number((p?.tackleCooldown ?? 0).toFixed(2)),
        stunTimer: Number((p?.stunTimer ?? 0).toFixed(2)),
        superMeter: Math.round(p?.superMeter ?? 0),
        superReady: (p?.superMeter ?? 0) >= GAME_CONFIG.actions.superMax,
      },
      self: {
        x: Number((p?.x ?? 0).toFixed(3)),
        z: Number((p?.z ?? 0).toFixed(3)),
        vx: Number((p?.vx ?? 0).toFixed(3)),
        vz: Number((p?.vz ?? 0).toFixed(3)),
        facing: Number((p?.facing ?? 0).toFixed(3)),
        hasBall: b.ownerId === playerId,
        chargeRatio: Number((p?.chargeRatio ?? 0).toFixed(2)),
      },
      ball: {
        x: Number(b.x.toFixed(3)),
        y: Number(b.y.toFixed(3)),
        z: Number(b.z.toFixed(3)),
        vx: Number(b.vx.toFixed(3)),
        vy: Number(b.vy.toFixed(3)),
        vz: Number(b.vz.toFixed(3)),
        ownerId: b.ownerId,
      },
    };
  }

  private executeAiAction(
    room: Room,
    binding: ExternalAiBinding,
    msg: AiActionMessage,
    nowMs: number,
  ):
    | { ok: true; event: AgentBehaviorEvent | null; feedback: AiActionFeedback }
    | { ok: false; code: string; message: string; feedback: AiActionFeedback } {
    const seq = typeof msg.seq === 'number' && Number.isFinite(msg.seq) ? msg.seq : undefined;
    const res = validateExternalAiAction(msg, nowMs, binding.lastCmdMs, ++binding.cmdSeq);
    if (!res.ok) {
      const ev = room.telemetry.recordAction({
        match: room.match,
        playerId: binding.playerId,
        source: binding.source,
        moveX: typeof msg.moveX === 'number' ? msg.moveX : 0,
        moveZ: typeof msg.moveZ === 'number' ? msg.moveZ : 0,
        action: msg.action ?? 'none',
        thought: typeof msg.thought === 'string' ? msg.thought : undefined,
        accepted: false,
        rejectReason: `${res.code}: ${res.message}`,
        nowMs,
      });
      if (ev) this.broadcastBehaviorEvent(room, ev);
      const feedback = this.buildAiFeedback(
        room,
        binding.playerId,
        seq,
        false,
        'rejected',
        `${res.code}: ${res.message}`,
        nowMs,
      );
      return { ok: false, code: res.code, message: res.message, feedback };
    }

    binding.lastCmdMs = nowMs;

    // 2v2 切人能力：与人类按 Tab 切人完全一致，支持 Agent 在己方非门将空位之间快速切换
    if (res.input.action === 'switch') {
      let outcome: AiActionOutcome = 'on_cooldown';
      let detail = '切人冷却中或没有可切换队友';
      if (nowMs - binding.lastSwitchMs >= GAME_CONFIG.player.switchCooldownSec * 1000) {
        const next = pickSwitchTarget(room.match, binding.team, binding.playerId, binding.clientId);
        if (next && next.controller === 'bot') {
          const oldId = binding.playerId;
          const oldSlot = binding.slot;
          setPlayerController(
            room.match,
            oldId,
            'bot',
            null,
            this.defaultSlotLabel(binding.team, oldSlot, room.config.mode),
          );
          room.telemetry.setSlotSource(oldId, 'builtin');

          binding.playerId = next.id;
          binding.slot = next.slot;
          binding.lastSwitchMs = nowMs;
          setPlayerController(room.match, next.id, 'external_ai', binding.clientId, binding.name);
          room.telemetry.setSlotSource(next.id, binding.source);
          room.telemetry.setSlotStyle(next.id, binding.demoStyle);
          this.broadcastSnapshotToRoom(room);
          outcome = 'switched';
          detail = `已从 ${oldId} 切换控制至 ${next.id}`;
        }
      }
      const ev = room.telemetry.recordAction({
        match: room.match,
        playerId: binding.playerId,
        source: binding.source,
        moveX: res.input.moveX,
        moveZ: res.input.moveZ,
        action: 'switch',
        thought: res.thought ?? detail,
        accepted: outcome === 'switched',
        rejectReason: outcome === 'switched' ? undefined : detail,
        nowMs,
      });
      if (ev) this.broadcastBehaviorEvent(room, ev);
      const feedback = this.buildAiFeedback(
        room,
        binding.playerId,
        seq,
        true,
        outcome,
        detail,
        nowMs,
      );
      return { ok: true, event: ev, feedback };
    }

    // 评估当前物理前提条件，给外部 Agent 毫秒级明确反馈（不用猜为什么没踢出去）
    const player = room.match.players.find((pl) => pl.id === binding.playerId);
    const activePhase =
      room.match.phase === 'playing' ||
      room.match.phase === 'overtime' ||
      room.match.phase === 'penalty';
    let outcome: AiActionOutcome =
      res.input.action === 'none'
        ? res.input.chargeRatio > 0.05
          ? 'charging'
          : 'moved'
        : 'executed';
    let detail: string | undefined;
    if (!activePhase) {
      outcome = 'phase_blocked';
      detail = `当前处于 ${room.match.phase} 阶段，等待开球或恢复比赛`;
    } else if (player) {
      const hasBall = room.match.ball.ownerId === player.id;
      if (player.stunTimer > 0) {
        outcome = 'stunned';
        detail = `被铲球眩晕中，剩余 ${player.stunTimer.toFixed(2)}s`;
      } else if ((res.input.action === 'shoot' || res.input.action === 'pass') && !hasBall) {
        outcome = 'no_ball';
        detail = '当前未持球，靠近足球自动吸球后再射门/传球';
      } else if (res.input.action === 'super_shot') {
        if (!hasBall) {
          outcome = 'no_ball';
          detail = '超级射门需持球触发';
        } else if (player.superMeter < GAME_CONFIG.actions.superMax) {
          outcome = 'insufficient_super';
          detail = `超级能量不足 (${Math.round(player.superMeter)}/100)`;
        }
      } else if (res.input.action === 'tackle' && player.tackleCooldown > 0) {
        outcome = 'on_cooldown';
        detail = `铲球冷却中，剩余 ${player.tackleCooldown.toFixed(2)}s`;
      } else if (res.input.sprint && player.sprintCooldown > 0 && player.sprintTimer <= 0) {
        if (res.input.action === 'sprint') {
          outcome = 'on_cooldown';
          detail = `冲刺冷却中，剩余 ${player.sprintCooldown.toFixed(2)}s`;
        }
      }
    }

    submitPlayerInput(room.match, binding.playerId, res.input);
    const ev = room.telemetry.recordAction({
      match: room.match,
      playerId: binding.playerId,
      source: binding.source,
      moveX: res.input.moveX,
      moveZ: res.input.moveZ,
      action: res.input.action,
      charge: res.input.action === 'shoot' ? res.input.chargeRatio : undefined,
      targetX: res.input.aimX,
      targetZ: res.input.aimZ,
      thought: res.thought,
      accepted: true,
      nowMs,
    });
    if (ev) this.broadcastBehaviorEvent(room, ev);
    const feedback = this.buildAiFeedback(
      room,
      binding.playerId,
      seq,
      true,
      outcome,
      detail,
      nowMs,
    );
    return { ok: true, event: ev, feedback };
  }

  private assignSpectatorToRoom(room: Room, sink: ClientSink, nickname: string): HumanMember {
    const cleanName = sanitizeLabel(nickname, `观战_${sink.id.slice(-3)}`, 16);
    const member: HumanMember = {
      clientId: sink.id,
      nickname: cleanName,
      team: 'red',
      ready: true,
      connected: true,
      reconnectToken: generateId('TOK'),
      controlledPlayerId: null,
      isSpectator: true,
      lastAckSeq: 0,
      lastInputMs: 0,
      lastSwitchMs: 0,
      disconnectDeadlineMs: null,
    };
    room.humans.set(sink.id, member);
    this.clientRoom.set(sink.id, room.roomId);
    room.emptySinceMs = null;
    return member;
  }

  private findOpenHumanSlot(room: Room, preferredTeam?: TeamId) {
    const reservedIds = new Set<string>();
    for (const h of room.humans.values()) {
      if (h.controlledPlayerId) reservedIds.add(h.controlledPlayerId);
    }

    const redHumans = [...room.humans.values()].filter((h) => !h.isSpectator && h.team === 'red').length;
    const blueHumans = [...room.humans.values()].filter((h) => !h.isSpectator && h.team === 'blue').length;
    const perTeamMax = room.config.mode === '2v2' ? 2 : 1;

    let chosenTeam: TeamId;
    if (preferredTeam === 'red' && redHumans < perTeamMax) {
      chosenTeam = 'red';
    } else if (preferredTeam === 'blue' && blueHumans < perTeamMax) {
      chosenTeam = 'blue';
    } else if (redHumans <= blueHumans && redHumans < perTeamMax) {
      chosenTeam = 'red';
    } else if (blueHumans < perTeamMax) {
      chosenTeam = 'blue';
    } else {
      return null;
    }

    // 优先分配内置 bot 空位，避免 2v2 人机混编时误顶掉已接入的 Agent
    const candidates = room.match.players.filter(
      (p) =>
        p.team === chosenTeam &&
        p.role !== 'goalkeeper' &&
        p.controller !== 'human' &&
        !reservedIds.has(p.id),
    );
    return candidates.find((p) => p.controller === 'bot') ?? candidates[0] ?? null;
  }

  private pickBalancedAgentTeam(room: Room): TeamId {
    const activeCount = (team: TeamId) =>
      room.match.players.filter(
        (p) => p.team === team && p.role !== 'goalkeeper' && p.controller !== 'bot',
      ).length;
    return activeCount('red') <= activeCount('blue') ? 'red' : 'blue';
  }

  private findOpenAgentSlot(room: Room, team: TeamId, preferredSlot?: number): number | null {
    const roles = getRolesForMode(room.config.mode);
    if (
      preferredSlot !== undefined &&
      Number.isInteger(preferredSlot) &&
      preferredSlot >= 0 &&
      preferredSlot < roles.length
    ) {
      const exact = room.match.players.find((p) => p.id === `${team}_${preferredSlot}`);
      if (exact && exact.controller === 'bot') return preferredSlot;
    }
    const openField = room.match.players.find(
      (p) => p.team === team && p.role !== 'goalkeeper' && p.controller === 'bot',
    );
    if (openField) return openField.slot;
    const openAny = room.match.players.find((p) => p.team === team && p.controller === 'bot');
    return openAny ? openAny.slot : null;
  }

  private assignHumanToRoom(
    room: Room,
    sink: ClientSink,
    nickname: string,
    preferredTeam?: TeamId,
  ): HumanMember | null {
    const cleanName = sanitizeLabel(nickname, `玩家_${sink.id.slice(-3)}`, 16);
    const slotPlayer = this.findOpenHumanSlot(room, preferredTeam);
    if (!slotPlayer) return null;

    if (slotPlayer.controller === 'external_ai' && slotPlayer.ownerId) {
      const ext = room.externalAis.get(slotPlayer.ownerId);
      if (ext) {
        this.detachExternalAi(room, ext, '该位置已由人类玩家接管');
        this.clients.get(ext.clientId)?.send({
          type: 'room_left',
          reason: '该位置已由人类玩家接管',
        });
      }
    }

    const member: HumanMember = {
      clientId: sink.id,
      nickname: cleanName,
      team: slotPlayer.team,
      ready: false,
      connected: true,
      reconnectToken: generateId('TOK'),
      controlledPlayerId: slotPlayer.id,
      isSpectator: false,
      lastAckSeq: 0,
      lastInputMs: 0,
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

    if (human.controlledPlayerId) {
      const slot = Number(human.controlledPlayerId.split('_')[1] ?? 0);
      setPlayerController(
        room.match,
        human.controlledPlayerId,
        'bot',
        null,
        this.defaultSlotLabel(human.team, slot, room.config.mode),
      );
    }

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
    if (room.humans.size === 0) return;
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

  private broadcastTelemetryToRoom(room: Room, nowMs = Date.now()): void {
    if (room.humans.size === 0) return;
    const msg: ServerMessage = {
      type: 'agent_telemetry',
      roomId: room.roomId,
      telemetry: room.telemetry.snapshot(room.match.players, nowMs),
    };
    for (const h of room.humans.values()) {
      if (!h.connected) continue;
      this.clients.get(h.clientId)?.send(msg);
    }
  }

  private broadcastBehaviorEvent(room: Room, event: AgentBehaviorEvent): void {
    if (room.humans.size === 0) return;
    const msg: ServerMessage = { type: 'agent_behavior', roomId: room.roomId, event };
    for (const h of room.humans.values()) {
      if (!h.connected) continue;
      this.clients.get(h.clientId)?.send(msg);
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

  private sendRoomJoined(
    room: Room,
    sink: ClientSink,
    member: HumanMember,
    delegatedPlayerId: string | null = null,
  ): void {
    const ackSeqs = this.collectAckSeqs(room);
    sink.send({
      type: 'room_joined',
      roomId: room.roomId,
      reconnectToken: member.reconnectToken,
      team: member.team,
      controlledPlayerId: member.controlledPlayerId,
      isSpectator: member.isSpectator,
      delegatedPlayerId,
      config: room.config,
      members: this.serializeMembers(room),
      snapshot: buildSnapshot(room.match, ackSeqs, []),
      agentTelemetry: room.telemetry.snapshot(room.match.players),
      behaviorLog: room.telemetry.getRecentEvents(undefined, 60),
    });
  }

  private broadcastRoomUpdate(room: Room): void {
    const msg: ServerMessage = {
      type: 'room_updated',
      roomId: room.roomId,
      config: room.config,
      members: this.serializeMembers(room),
      agentTelemetry: room.telemetry.snapshot(room.match.players),
    };
    for (const h of room.humans.values()) {
      if (!h.connected) continue;
      this.clients.get(h.clientId)?.send(msg);
    }
  }

  private broadcastRoomList(): void {
    const msg: ServerMessage = { type: 'room_list', rooms: this.listRooms() };
    for (const [cid, sink] of this.clients.entries()) {
      if (!this.clientRoom.has(cid)) {
        sink.send(msg);
      }
    }
  }

  private summarizeRoom(room: Room): RoomSummary {
    const maxHumans = room.config.isSinglePlayer ? 1 : room.config.mode === '2v2' ? 4 : 2;
    let connectedHumans = 0;
    for (const h of room.humans.values()) {
      if (h.connected && !h.isSpectator) connectedHumans++;
    }
    return {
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
    };
  }

  private serializeMembers(room: Room): RoomMemberInfo[] {
    return [...room.humans.values()].map((h) => ({
      clientId: h.clientId,
      nickname: h.nickname,
      team: h.team,
      ready: h.ready,
      connected: h.connected,
      controlledPlayerId: h.controlledPlayerId,
      isSpectator: h.isSpectator,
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
