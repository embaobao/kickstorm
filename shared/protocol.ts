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
  slot: number; // 0=striker, 1=support(2v2) or goalkeeper(1v1), 2=goalkeeper(2v2)
  name?: string;
}

/** 外部 AI 接入协议：操作指令 */
export interface AiActionMessage {
  type: 'ai_action';
  moveX: number; // [-1, 1]
  moveZ: number; // [-1, 1]
  action?: Exclude<ActionKind, 'switch'>;
  charge?: number; // [0, 1]，用于 shoot
  targetX?: number; // 可选目标方向 X
  targetZ?: number; // 可选目标方向 Z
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
  availableActions: Array<'move' | 'sprint' | 'shoot' | 'pass' | 'tackle' | 'super_shot'>;
}

/** 客户端 -> 服务端消息 */
export type ClientMessage =
  | { type: 'list_rooms' }
  | {
      type: 'create_room';
      nickname: string;
      config: Partial<RoomConfig>;
    }
  | {
      type: 'join_room';
      roomId: string;
      nickname: string;
      team?: TeamId;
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
  | AiJoinMessage
  | AiActionMessage;

/** 服务端 -> 客户端消息 */
export type ServerMessage =
  | { type: 'welcome'; clientId: string; serverTime: number; rooms: RoomSummary[] }
  | { type: 'room_list'; rooms: RoomSummary[] }
  | {
      type: 'room_joined';
      roomId: string;
      reconnectToken: string;
      team: TeamId;
      controlledPlayerId: string;
      config: RoomConfig;
      members: RoomMemberInfo[];
      snapshot: WorldSnapshot;
    }
  | {
      type: 'room_updated';
      roomId: string;
      config: RoomConfig;
      members: RoomMemberInfo[];
    }
  | { type: 'room_left'; reason?: string }
  | { type: 'state_snapshot'; snapshot: WorldSnapshot }
  | { type: 'state_delta'; delta: WorldDelta }
  | { type: 'pong'; clientTime: number; serverTime: number }
  | {
      type: 'ai_joined';
      roomId: string;
      playerId: string;
      team: TeamId;
      slot: number;
      role: PlayerRole;
      tickRateHz: number;
    }
  | AiObservation
  | { type: 'error'; code: string; message: string };
