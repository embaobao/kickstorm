import type { MatchMode, PlayerRole, TeamId } from './config';

export type MatchPhase =
  | 'lobby'
  | 'countdown'
  | 'playing'
  | 'goal_celebration'
  | 'set_piece'
  | 'halftime'
  | 'overtime'
  | 'penalty'
  | 'finished';

export type PlayerAnimState =
  | 'idle'
  | 'run'
  | 'sprint'
  | 'kick'
  | 'tackle'
  | 'stunned'
  | 'celebrate';

export type ControllerKind = 'human' | 'bot' | 'external_ai';

export type AgentSource = 'ws' | 'mcp' | 'demo' | 'builtin';

export type AgentTacticalStyle = 'balanced' | 'attack' | 'defend' | 'press' | 'pass_and_move';

export type ActionKind = 'none' | 'shoot' | 'pass' | 'tackle' | 'sprint' | 'super_shot' | 'switch';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface RoomConfig {
  name: string;
  mode: MatchMode;
  durationSec: number;
  allowOvertime: boolean;
  allowPenalty: boolean;
  isSinglePlayer: boolean;
}

export interface RoomMemberInfo {
  clientId: string;
  nickname: string;
  team: TeamId;
  ready: boolean;
  connected: boolean;
  controlledPlayerId: string | null;
  isSpectator?: boolean;
}

export interface RoomSummary {
  roomId: string;
  name: string;
  mode: MatchMode;
  durationSec: number;
  phase: MatchPhase;
  humanCount: number;
  maxHumans: number;
  externalAiCount: number;
  isSinglePlayer: boolean;
  score: { red: number; blue: number };
}

export interface PlayerState {
  id: string;
  team: TeamId;
  slot: number;
  role: PlayerRole;
  controller: ControllerKind;
  ownerId: string | null; // human clientId 或 external AI clientId
  label: string;
  x: number;
  y: number;
  z: number;
  vx: number;
  vz: number;
  facing: number; // 弧度，0 表示 +X 方向，Math.atan2(vz, vx)
  anim: PlayerAnimState;
  hasBall: boolean;
  sprintTimer: number;
  sprintCooldown: number;
  tackleTimer: number;
  tackleCooldown: number;
  stunTimer: number;
  chargeRatio: number; // 0~1 当前射门蓄力
  superMeter: number; // 0~100 超级射门能量槽
}

export interface BallState {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  spinY: number; // 绕 Y 轴香蕉球旋转
  ownerId: string | null;
  lastTouchTeam: TeamId | null;
  lastTouchPlayerId: string | null;
  isSuperShot: boolean;
  superTimer: number;
}

export interface GameEvent {
  id: number;
  type:
    | 'goal'
    | 'kick'
    | 'pass'
    | 'super_shot'
    | 'tackle'
    | 'steal'
    | 'post_hit'
    | 'whistle'
    | 'out_of_bounds'
    | 'corner'
    | 'goal_kick'
    | 'halftime'
    | 'overtime'
    | 'penalty_start'
    | 'penalty_result'
    | 'match_end';
  team?: TeamId;
  playerId?: string;
  x?: number;
  y?: number;
  z?: number;
  message?: string;
}

export interface PenaltyState {
  round: number;
  maxRounds: number;
  kickerTeam: TeamId;
  redHits: number;
  blueHits: number;
  redAttempts: number;
  blueAttempts: number;
}

export interface WorldSnapshot {
  tick: number;
  serverTime: number;
  phase: MatchPhase;
  phaseTimer: number;
  matchTimeRemaining: number;
  half: 1 | 2;
  score: { red: number; blue: number };
  kickoffTeam: TeamId;
  ball: BallState;
  players: PlayerState[];
  penalty: PenaltyState | null;
  ackSeqs: Record<string, number>; // clientId -> 最后已处理的 input seq
  events: GameEvent[];
}

export interface PlayerDelta {
  id: string;
  x?: number;
  z?: number;
  vx?: number;
  vz?: number;
  facing?: number;
  anim?: PlayerAnimState;
  hasBall?: boolean;
  sprintTimer?: number;
  sprintCooldown?: number;
  tackleTimer?: number;
  tackleCooldown?: number;
  stunTimer?: number;
  chargeRatio?: number;
  superMeter?: number;
  controller?: ControllerKind;
  ownerId?: string | null;
  label?: string;
}

export interface WorldDelta {
  tick: number;
  serverTime: number;
  phase: MatchPhase;
  phaseTimer: number;
  matchTimeRemaining: number;
  half: 1 | 2;
  score: { red: number; blue: number };
  ball?: Partial<BallState>;
  players: PlayerDelta[];
  penalty: PenaltyState | null;
  ackSeqs: Record<string, number>;
  events: GameEvent[];
}

/** 人类客户端发送的实时操作输入 */
export interface PlayerInputPayload {
  seq: number;
  moveX: number; // [-1, 1]
  moveZ: number; // [-1, 1]
  sprint: boolean;
  chargeRatio: number; // [0, 1]
  action: ActionKind;
  aimX?: number;
  aimZ?: number;
}

/** 外部 AI 接入协议：握手消息 */
export interface AiJoinMessage {
  type: 'join_as_ai';
  roomId: string;
  team: TeamId;
  slot: number; // 非门将槽位：1v1 仅 slot=0；2v2 为 slot=0(主前锋) 或 slot=1(副前锋)
  name?: string;
  source?: AgentSource;
}

/** 外部 AI 接入协议：操作指令 */
export interface AiActionMessage {
  type: 'ai_action';
  seq?: number; // 可选指令序号，携带时服务端立即回传 ai_action_feedback
  moveX: number; // [-1, 1]
  moveZ: number; // [-1, 1]
  sprint?: boolean; // 与 action 独立，可边冲刺边射门/传球/铲球（同人类 Shift+动作）
  charging?: boolean; // 按住蓄力状态（与人类按住 Space 完全同规则；满力时长见 ai_joined.rules.shooting.fullChargeSec）
  action?: ActionKind;
  charge?: number; // [0, 1]，射门上限受服务端真实蓄力时长约束（防 0ms 瞬发满力外挂）
  targetX?: number; // 已弃用：为防瞬狙外挂，服务端忽略此字段，统一按球员真实朝向出球
  targetZ?: number; // 已弃用：为防瞬狙外挂，服务端忽略此字段，统一按球员真实朝向出球
  thought?: string; // 可选战术意图/思考摘要（供界面实时可视化）
}

export type AiActionOutcome =
  | 'executed'
  | 'charging'
  | 'moved'
  | 'switched'
  | 'no_ball'
  | 'on_cooldown'
  | 'insufficient_super'
  | 'stunned'
  | 'phase_blocked'
  | 'rejected';

/** 外部 AI 极速动作回执：服务端收到指令后立即反馈可执行状态、冷却与最新球/人状态 */
export interface AiActionFeedback {
  type: 'ai_action_feedback';
  roomId: string;
  playerId: string;
  seq?: number;
  accepted: boolean;
  outcome: AiActionOutcome;
  detail?: string;
  tick: number;
  serverTime: number;
  cooldowns: {
    sprintCooldown: number;
    tackleCooldown: number;
    stunTimer: number;
    superMeter: number;
    superReady: boolean;
  };
  self: { x: number; z: number; vx: number; vz: number; facing: number; hasBall: boolean; chargeRatio: number };
  ball: { x: number; y: number; z: number; vx: number; vy: number; vz: number; ownerId: string | null };
}

/** 单个 Agent 操作行为事件（实时推送给观战/玩家界面） */
export interface AgentBehaviorEvent {
  id: number;
  tick: number;
  timestamp: number;
  playerId: string;
  agentName: string;
  team: TeamId;
  controller: ControllerKind;
  source: AgentSource;
  kind: 'action' | 'join' | 'leave' | 'rename' | 'rejected';
  moveX: number;
  moveZ: number;
  action: ActionKind;
  charge?: number;
  targetX?: number;
  targetZ?: number;
  thought?: string;
  accepted: boolean;
  rejectReason?: string;
}

/** 每个球员槽位的 Agent 实时遥测与统计 */
export interface AgentTelemetry {
  playerId: string;
  team: TeamId;
  slot: number;
  role: PlayerRole;
  name: string;
  controller: ControllerKind;
  source: AgentSource;
  style?: AgentTacticalStyle;
  moveX: number;
  moveZ: number;
  lastAction: ActionKind;
  lastCharge: number;
  targetX?: number;
  targetZ?: number;
  lastThought: string;
  cmdRateHz: number;
  totalCommands: number;
  rejectedCommands: number;
  shoots: number;
  passes: number;
  tackles: number;
  superShots: number;
  sprints: number;
  lastActiveMs: number;
}

/** 外部 AI 接入协议：服务端推送的感知状态 */
export interface AiObservation {
  type: 'ai_observation';
  tick: number;
  roomId: string;
  phase: MatchPhase;
  matchTimeRemaining: number;
  score: { red: number; blue: number };
  self: {
    id: string;
    team: TeamId;
    slot: number;
    role: PlayerRole;
    x: number;
    z: number;
    vx: number;
    vz: number;
    facing: number;
    hasBall: boolean;
    sprintReady: boolean;
    tackleReady: boolean;
    superReady: boolean;
    superMeter: number;
    stunned: boolean;
    sprintCooldown?: number;
    tackleCooldown?: number;
    stunTimer?: number;
  };
  ball: {
    x: number;
    y: number;
    z: number;
    vx: number;
    vy: number;
    vz: number;
    ownerId: string | null;
    isSuperShot: boolean;
  };
  teammates: Array<{
    id: string;
    role: PlayerRole;
    x: number;
    z: number;
    vx: number;
    vz: number;
    facing: number;
    hasBall: boolean;
  }>;
  opponents: Array<{
    id: string;
    role: PlayerRole;
    x: number;
    z: number;
    vx: number;
    vz: number;
    facing: number;
    hasBall: boolean;
  }>;
  attackGoalX: number; // 己方进攻目标球门 X 坐标
  defendGoalX: number; // 己方防守球门 X 坐标
  availableActions: Array<'move' | 'sprint' | 'shoot' | 'pass' | 'tackle' | 'super_shot' | 'switch'>;
}

export interface DelegateAgentOption {
  name?: string;
  style?: AgentTacticalStyle;
  team?: TeamId;
  slot?: number;
}

/** 客户端 -> 服务端消息 */
export type ClientMessage =
  | { type: 'list_rooms' }
  | {
      type: 'create_room';
      nickname: string;
      config: Partial<RoomConfig>;
      spectator?: boolean;
      delegateAgent?: DelegateAgentOption;
    }
  | {
      type: 'join_room';
      roomId: string;
      nickname: string;
      team?: TeamId;
      spectator?: boolean;
      delegateAgent?: DelegateAgentOption;
    }
  | {
      type: 'reconnect';
      roomId: string;
      reconnectToken: string;
    }
  | { type: 'leave_room' }
  | { type: 'set_ready'; ready: boolean }
  | { type: 'start_match' }
  | { type: 'rematch' }
  | { type: 'pause_single'; paused: boolean }
  | { type: 'player_input'; input: PlayerInputPayload }
  | { type: 'ping'; clientTime: number }
  | { type: 'rename_slot'; playerId: string; name: string }
  | { type: 'rename_ai'; name: string }
  | { type: 'set_spectator'; spectator: boolean; team?: TeamId }
  | {
      type: 'spawn_demo_agent';
      team: TeamId;
      slot: number;
      name?: string;
      style?: AgentTacticalStyle;
    }
  | { type: 'fill_demo_agents' }
  | { type: 'kick_slot_agent'; playerId: string }
  | {
      type: 'update_agent_strategy';
      playerId: string;
      style?: AgentTacticalStyle;
      directive?: string;
      immediateAction?: Exclude<ActionKind, 'none' | 'switch'>;
    }
  | AiJoinMessage
  | AiActionMessage;

/** 服务端 -> 客户端消息 */
/** Agent 接入成功时随 ai_joined / join_match 下发的人机同权规则摘要（数值来自 GAME_CONFIG，不手抄） */
export interface FairRulesSummary {
  physicsHz: number;
  perceptionHz: number;
  maxInputHz: number;
  minInputIntervalMs: number;
  field: { length: number; width: number; goalWidth: number; goalHeight: number };
  /** 人类与 Agent 可操控的槽位号；门将槽位固定由内置 AI 控制 */
  outfieldSlots: { '1v1': number[]; '2v2': number[] };
  goalkeepers: 'builtin';
  movement: {
    baseSpeed: number;
    sprintSpeedMultiplier: number;
    sprintDurationSec: number;
    sprintCooldownSec: number;
  };
  tackle: { stealRadius: number; cooldownSec: number; victimStunSec: number };
  shooting: {
    passSpeed: number;
    shotMinSpeed: number;
    shotMaxSpeed: number;
    /** 按住 charging 到满力所需秒数 */
    fullChargeSec: number;
    /** 未蓄力直接射门时的力度上限 */
    instantShotChargeCap: number;
    aim: 'facing';
  };
  superShot: {
    speed: number;
    meterMax: number;
    gain: { touch: number; pass: number; tackle: number; passivePerSec: number };
  };
  switchCooldownSec: number;
  ball: { controlRadius: number; maxControlHeight: number; maxCatchSpeed: number; goalkeeperMaxCatchSpeed: number };
}

export type ServerMessage =
  | { type: 'welcome'; clientId: string; serverTime: number; rooms: RoomSummary[] }
  | { type: 'room_list'; rooms: RoomSummary[] }
  | {
      type: 'room_joined';
      roomId: string;
      reconnectToken: string;
      team: TeamId;
      controlledPlayerId: string | null;
      isSpectator?: boolean;
      delegatedPlayerId?: string | null;
      config: RoomConfig;
      members: RoomMemberInfo[];
      snapshot: WorldSnapshot;
      agentTelemetry?: AgentTelemetry[];
      behaviorLog?: AgentBehaviorEvent[];
    }
  | {
      type: 'room_updated';
      roomId: string;
      config: RoomConfig;
      members: RoomMemberInfo[];
      agentTelemetry?: AgentTelemetry[];
    }
  | { type: 'room_left'; reason?: string }
  | { type: 'state_snapshot'; snapshot: WorldSnapshot }
  | { type: 'state_delta'; delta: WorldDelta }
  | { type: 'agent_telemetry'; roomId: string; telemetry: AgentTelemetry[] }
  | { type: 'agent_behavior'; roomId: string; event: AgentBehaviorEvent }
  | {
      type: 'agent_coach_order';
      roomId: string;
      playerId: string;
      style?: AgentTacticalStyle;
      directive: string;
      immediateAction?: Exclude<ActionKind, 'none' | 'switch'>;
      from: string;
    }
  | { type: 'pong'; clientTime: number; serverTime: number }
  | {
      type: 'ai_joined';
      roomId: string;
      playerId: string;
      team: TeamId;
      slot: number;
      role: PlayerRole;
      tickRateHz: number;
      /** 人机同权规则摘要；完整协议见 MCP 资源 soccer://feedback-protocol 或 GET /feedback-protocol.md */
      rules?: FairRulesSummary;
    }
  | AiObservation
  | AiActionFeedback
  | { type: 'error'; code: string; message: string };
