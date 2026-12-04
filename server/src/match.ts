import {
  GAME_CONFIG,
  getFormationPosition,
  getRolesForMode,
  type TeamId,
} from '@lan-soccer/shared/config';
import type {
  BallState,
  ControllerKind,
  GameEvent,
  MatchPhase,
  PenaltyState,
  PlayerAnimState,
  PlayerDelta,
  PlayerInputPayload,
  PlayerState,
  RoomConfig,
  WorldDelta,
  WorldSnapshot,
} from '@lan-soccer/shared/protocol';
import { clamp, stepPlayerKinematics } from '@lan-soccer/shared/physicsMath';
import {
  FIELD_GEOM,
  performKick,
  performTackle,
  stepPhysicsWorld,
  type PhysicsWorld,
} from './physics';
import { runBuiltinAi } from './aiBridge';

export interface MatchSlotBinding {
  playerId: string;
  controller: ControllerKind;
  ownerId: string | null;
  label?: string;
}

export interface MatchState {
  tick: number;
  config: RoomConfig;
  phase: MatchPhase;
  phaseTimer: number;
  matchTimeRemaining: number;
  half: 1 | 2;
  halftimeDone: boolean;
  score: { red: number; blue: number };
  kickoffTeam: TeamId;
  players: PlayerState[];
  ball: BallState;
  penalty: PenaltyState | null;
  events: GameEvent[];
  nextEventId: number;
  kickImmunity: Map<string, number>;
  /** 每个球员当前生效的持续移动输入 + 单次触发动作 */
  latestInputs: Map<string, PlayerInputPayload>;
  pendingActions: Map<string, PlayerInputPayload>;
  /** 服务端权威射门蓄力时长（秒）：人类与外部 Agent 共用，防止 0ms 瞬发满力射门 */
  chargeHeldSec: Map<string, number>;
  paused: boolean;
}

export interface LastSentState {
  ball: BallState;
  players: Map<string, PlayerState>;
}

const IDLE_INPUT: PlayerInputPayload = {
  seq: 0,
  moveX: 0,
  moveZ: 0,
  sprint: false,
  chargeRatio: 0,
  action: 'none',
};

/** 创建比赛初始状态（默认处于 lobby，调用 startMatchFlow 进入 countdown）。 */
export function createMatchState(config: RoomConfig): MatchState {
  const roles = getRolesForMode(config.mode);
  const players: PlayerState[] = [];

  for (const team of ['red', 'blue'] as const) {
    roles.forEach((role, slot) => {
      const pos = getFormationPosition(team, role, 'red');
      players.push({
        id: `${team}_${slot}`,
        team,
        slot,
        role,
        controller: 'bot',
        ownerId: null,
        label: role === 'goalkeeper' ? `${team === 'red' ? '红' : '蓝'}门将` : `${team === 'red' ? '红' : '蓝'}${slot + 1}`,
        x: pos.x,
        y: 0,
        z: pos.z,
        vx: 0,
        vz: 0,
        facing: team === 'red' ? 0 : Math.PI,
        anim: 'idle',
        hasBall: false,
        sprintTimer: 0,
        sprintCooldown: 0,
        tackleTimer: 0,
        tackleCooldown: 0,
        stunTimer: 0,
        chargeRatio: 0,
        superMeter: GAME_CONFIG.actions.superMax * 0.25,
      });
    });
  }

  return {
    tick: 0,
    config,
    phase: 'lobby',
    phaseTimer: 0,
    matchTimeRemaining: config.durationSec,
    half: 1,
    halftimeDone: false,
    score: { red: 0, blue: 0 },
    kickoffTeam: 'red',
    players,
    ball: {
      x: 0,
      y: GAME_CONFIG.ball.radius,
      z: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      spinY: 0,
      ownerId: null,
      lastTouchTeam: null,
      lastTouchPlayerId: null,
      isSuperShot: false,
      superTimer: 0,
    },
    penalty: null,
    events: [],
    nextEventId: 1,
    kickImmunity: new Map(),
    latestInputs: new Map(),
    pendingActions: new Map(),
    chargeHeldSec: new Map(),
    paused: false,
  };
}

/** 正式开球：重置比分与计时器并进入倒计时。 */
export function startMatchFlow(match: MatchState): void {
  match.score.red = 0;
  match.score.blue = 0;
  match.matchTimeRemaining = match.config.durationSec;
  match.half = 1;
  match.halftimeDone = false;
  match.penalty = null;
  match.paused = false;
  match.latestInputs.clear();
  match.pendingActions.clear();
  match.chargeHeldSec.clear();
  for (const p of match.players) {
    p.superMeter = GAME_CONFIG.actions.superMax * 0.25;
    p.chargeRatio = 0;
  }
  resetPositionsForKickoff(match, 'red');
  match.phase = 'countdown';
  match.phaseTimer = GAME_CONFIG.match.countdownSec;
  pushEvent(match, { type: 'whistle', message: '准备开球' });
}

/** 更新某槽位的控制者（人类 / 内置 AI / 外部 AI）。 */
export function setPlayerController(
  match: MatchState,
  playerId: string,
  controller: ControllerKind,
  ownerId: string | null,
  label?: string,
): PlayerState | null {
  const player = match.players.find((p) => p.id === playerId);
  if (!player) return null;
  player.controller = controller;
  player.ownerId = ownerId;
  if (label) player.label = label;
  return player;
}

/** 记录来自人类或外部 AI 的输入：移动态持续生效，瞬时动作入队列在下一 tick 消费。 */
export function submitPlayerInput(match: MatchState, playerId: string, input: PlayerInputPayload): void {
  match.latestInputs.set(playerId, input);
  if (input.action !== 'none' && input.action !== 'switch') {
    match.pendingActions.set(playerId, input);
  }
}

/** 切换到队内离球最近的非门将球员（且未被其他人类占用）。 */
export function pickSwitchTarget(
  match: MatchState,
  team: TeamId,
  currentPlayerId: string,
  requesterClientId: string,
): PlayerState | null {
  const candidates = match.players.filter(
    (p) =>
      p.team === team &&
      p.role !== 'goalkeeper' &&
      p.id !== currentPlayerId &&
      (p.controller === 'bot' || p.ownerId === requesterClientId),
  );
  if (candidates.length === 0) return null;

  candidates.sort(
    (a, b) =>
      Math.hypot(a.x - match.ball.x, a.z - match.ball.z) -
      Math.hypot(b.x - match.ball.x, b.z - match.ball.z),
  );
  return candidates[0];
}

export function pushEvent(match: MatchState, ev: Omit<GameEvent, 'id'>): void {
  match.events.push({ id: match.nextEventId++, ...ev });
  if (match.events.length > 32) {
    match.events.splice(0, match.events.length - 32);
  }
}

/** 清空本轮已广播的事件队列。 */
export function drainMatchEvents(match: MatchState): GameEvent[] {
  if (match.events.length === 0) return [];
  const drained = match.events;
  match.events = [];
  return drained;
}

/** 推进比赛 1 物理步（60Hz，dt = 1/60）。 */
export function stepMatch(match: MatchState, roomId: string, dt: number): void {
  if (match.paused) return;
  match.tick++;

  switch (match.phase) {
    case 'lobby':
    case 'finished':
      return;

    case 'countdown':
      match.phaseTimer = Math.max(0, match.phaseTimer - dt);
      if (match.phaseTimer <= 0) {
        match.phase = match.half === 2 && match.matchTimeRemaining <= GAME_CONFIG.match.overtimeDurationSec && match.score.red === match.score.blue && match.halftimeDone && match.matchTimeRemaining === GAME_CONFIG.match.overtimeDurationSec
          ? 'overtime'
          : 'playing';
        pushEvent(match, { type: 'whistle', message: '开球！' });
      }
      return;

    case 'goal_celebration':
      match.phaseTimer = Math.max(0, match.phaseTimer - dt);
      for (const p of match.players) {
        p.vx *= Math.exp(-6 * dt);
        p.vz *= Math.exp(-6 * dt);
        p.anim = p.team === (match.kickoffTeam === 'red' ? 'blue' : 'red') ? 'celebrate' : 'idle';
      }
      if (match.phaseTimer <= 0) {
        // 加时赛若配置了金球制则仍继续踢完加时，这里回到中圈开球
        resetPositionsForKickoff(match, match.kickoffTeam);
        match.phase = 'countdown';
        match.phaseTimer = 1.6;
      }
      return;

    case 'set_piece':
      match.phaseTimer = Math.max(0, match.phaseTimer - dt);
      if (match.phaseTimer <= 0) {
        match.phase = match.half === 2 && match.matchTimeRemaining <= GAME_CONFIG.match.overtimeDurationSec && match.halftimeDone && match.penalty === null && match.score.red === match.score.blue && match.config.allowOvertime && match.matchTimeRemaining < GAME_CONFIG.match.overtimeDurationSec
          ? 'playing'
          : 'playing';
        pushEvent(match, { type: 'whistle', message: '恢复比赛' });
      }
      return;

    case 'halftime':
      match.phaseTimer = Math.max(0, match.phaseTimer - dt);
      if (match.phaseTimer <= 0) {
        match.half = 2;
        resetPositionsForKickoff(match, 'blue');
        match.phase = 'countdown';
        match.phaseTimer = 1.8;
        pushEvent(match, { type: 'whistle', message: '下半场开始' });
      }
      return;

    case 'penalty':
      stepPenalty(match, roomId, dt);
      return;

    case 'playing':
    case 'overtime':
      stepActivePlay(match, roomId, dt);
      return;
  }
}

function stepActivePlay(match: MatchState, roomId: string, dt: number): void {
  const isOvertime = match.phase === 'overtime';
  const world = createWorldView(match, isOvertime);

  // 1. 内置 AI 决策（30Hz 节流）
  if (match.tick % GAME_CONFIG.ai.decisionIntervalTicks === 0) {
    for (const p of match.players) {
      if (p.controller !== 'bot') continue;
      const aiInput = runBuiltinAi(match, roomId, p.id);
      match.latestInputs.set(p.id, aiInput);
      if (aiInput.action !== 'none' && aiInput.action !== 'switch') {
        match.pendingActions.set(p.id, aiInput);
      }
    }
  }

  // 2. 消费单次动作（射门 / 传球 / 超级射门 / 铲球）
  for (const p of match.players) {
    const actInput = match.pendingActions.get(p.id);
    const moveInput = match.latestInputs.get(p.id) ?? IDLE_INPUT;
    const maxChargeSec = GAME_CONFIG.actions.shotMaxChargeSec;
    const prevHeld = match.chargeHeldSec.get(p.id) ?? 0;
    let nextHeld = prevHeld;
    const isChargingNow =
      p.stunTimer <= 0 &&
      moveInput.chargeRatio > 0.05 &&
      (!actInput || actInput.action !== 'shoot');
    if (isChargingNow) {
      nextHeld = Math.min(maxChargeSec, prevHeld + dt);
    } else if (!actInput || actInput.action !== 'shoot') {
      // 释放后提供短暂衰减窗口，兼顾网络抖动且防零蓄力瞬发满力
      nextHeld = Math.max(0, prevHeld - dt * 2.5);
    }
    match.chargeHeldSec.set(p.id, nextHeld);
    p.chargeRatio = clamp(nextHeld / maxChargeSec, 0, 1);

    if (actInput && p.stunTimer <= 0) {
      if (actInput.action === 'tackle') {
        performTackle(world, p);
      } else if (
        actInput.action === 'shoot' ||
        actInput.action === 'pass' ||
        actInput.action === 'super_shot'
      ) {
        // 人类与 Agent 统一受服务端蓄力上限与真实朝向约束（禁止 aimX/aimZ 瞬狙与 0ms 满蓄力）
        const serverCharged = clamp(nextHeld / maxChargeSec, 0, 1);
        const fairCharge =
          actInput.action === 'shoot'
            ? clamp(
                Math.min(
                  actInput.chargeRatio || GAME_CONFIG.actions.instantShotChargeCap,
                  Math.max(GAME_CONFIG.actions.instantShotChargeCap, serverCharged),
                ),
                GAME_CONFIG.actions.minShotCharge,
                1,
              )
            : actInput.chargeRatio;
        performKick(world, p, actInput.action, fairCharge);
        if (actInput.action === 'shoot') {
          match.chargeHeldSec.set(p.id, 0);
          p.chargeRatio = 0;
        }
      }
    }
  }
  match.pendingActions.clear();

  // 3. 运动学更新（前后端共用 stepPlayerKinematics）
  for (const p of match.players) {
    const input = match.latestInputs.get(p.id) ?? IDLE_INPUT;
    stepPlayerKinematics(
      p,
      { moveX: input.moveX, moveZ: input.moveZ, sprint: input.sprint },
      dt,
    );
  }

  // 4. 物理步进（球、碰撞、门将扑救、进球、出界）
  const { scored, outOfBounds } = stepPhysicsWorld(world, dt);

  // 5. 能量槽自然增长与动画状态刷新
  const superCfg = GAME_CONFIG.actions;
  for (const p of match.players) {
    p.hasBall = match.ball.ownerId === p.id;
    if (p.superMeter < superCfg.superMax) {
      p.superMeter = Math.min(superCfg.superMax, p.superMeter + superCfg.superGainPassivePerSec * dt);
    }
    const speed = Math.hypot(p.vx, p.vz);
    let anim: PlayerAnimState = 'idle';
    if (p.stunTimer > 0) anim = 'stunned';
    else if (p.tackleTimer > 0) anim = 'tackle';
    else if (p.sprintTimer > 0 && speed > 2) anim = 'sprint';
    else if (speed > 0.7) anim = 'run';
    p.anim = anim;
  }

  if (scored || outOfBounds) return;

  // 6. 计时器与中场/终场判定
  match.matchTimeRemaining = Math.max(0, match.matchTimeRemaining - dt);

  if (
    !isOvertime &&
    !match.halftimeDone &&
    match.half === 1 &&
    match.matchTimeRemaining <= match.config.durationSec * 0.5
  ) {
    match.halftimeDone = true;
    match.phase = 'halftime';
    match.phaseTimer = GAME_CONFIG.match.halftimePauseSec;
    pushEvent(match, { type: 'halftime', message: '中场休息' });
    return;
  }

  if (match.matchTimeRemaining <= 0) {
    handleTimeExpired(match, isOvertime);
  }
}

function createWorldView(match: MatchState, isOvertime: boolean): PhysicsWorld {
  return {
    ball: match.ball,
    players: match.players,
    kickImmunity: match.kickImmunity,
    callbacks: {
      onGoalScored: (scoringTeam) => {
        match.score[scoringTeam] += 1;
        match.kickoffTeam = scoringTeam === 'red' ? 'blue' : 'red';
        match.phase = 'goal_celebration';
        match.phaseTimer = GAME_CONFIG.match.goalCelebrationSec;
        pushEvent(match, {
          type: 'goal',
          team: scoringTeam,
          playerId: match.ball.lastTouchPlayerId ?? undefined,
          x: match.ball.x,
          y: match.ball.y,
          z: match.ball.z,
          message: `${scoringTeam === 'red' ? '红队' : '蓝队'}进球！${match.score.red} : ${match.score.blue}`,
        });
      },
      onPostHit: (x, z) => {
        pushEvent(match, { type: 'post_hit', x, z, message: '击中门框！' });
      },
      onBallTaken: (playerId, team) => {
        const p = match.players.find((pl) => pl.id === playerId);
        if (p) p.superMeter = Math.min(GAME_CONFIG.actions.superMax, p.superMeter + GAME_CONFIG.actions.superGainOnTouch);
        pushEvent(match, { type: 'steal', team, playerId });
      },
      onKick: (playerId, team, kind) => {
        const p = match.players.find((pl) => pl.id === playerId);
        if (p) {
          const gain =
            kind === 'pass'
              ? GAME_CONFIG.actions.superGainOnPass
              : kind === 'shoot'
                ? GAME_CONFIG.actions.superGainOnTouch
                : 0;
          p.superMeter = Math.min(GAME_CONFIG.actions.superMax, p.superMeter + gain);
        }
        pushEvent(match, {
          type: kind === 'super_shot' ? 'super_shot' : kind === 'pass' ? 'pass' : 'kick',
          team,
          playerId,
          x: match.ball.x,
          y: match.ball.y,
          z: match.ball.z,
          message: kind === 'super_shot' ? '超级爆射！' : undefined,
        });
      },
      onTackle: (attackerId, _victimId, stolen) => {
        const p = match.players.find((pl) => pl.id === attackerId);
        if (p && stolen) {
          p.superMeter = Math.min(GAME_CONFIG.actions.superMax, p.superMeter + GAME_CONFIG.actions.superGainOnTackle);
        }
        pushEvent(match, {
          type: 'tackle',
          team: p?.team,
          playerId: attackerId,
          x: p?.x,
          z: p?.z,
          message: stolen ? '精彩铲断！' : undefined,
        });
      },
      onOutOfBounds: (kind, x, z, lastTouchTeam) => {
        handleSetPiece(match, kind, x, z, lastTouchTeam, isOvertime);
      },
    },
  };
}

/** 简化出界/角球/球门球规则：球放回发球点，发球队离球最近非门将/门将就位。 */
function handleSetPiece(
  match: MatchState,
  kind: 'sideline' | 'endline',
  x: number,
  z: number,
  lastTouchTeam: TeamId | null,
  _isOvertime: boolean,
): void {
  const awardTeam: TeamId = lastTouchTeam === 'red' ? 'blue' : 'red';
  let spotX = clamp(x, -FIELD_GEOM.halfLength + 1.8, FIELD_GEOM.halfLength - 1.8);
  let spotZ = clamp(z, -FIELD_GEOM.halfWidth + 1.4, FIELD_GEOM.halfWidth - 1.4);
  let eventType: 'out_of_bounds' | 'corner' | 'goal_kick' = 'out_of_bounds';
  let message = `${awardTeam === 'red' ? '红队' : '蓝队'}界外球`;

  if (kind === 'endline') {
    const defendingTeam: TeamId = x < 0 ? 'red' : 'blue';
    if (lastTouchTeam === defendingTeam) {
      // 防守方碰出本方底线 -> 进攻方角球
      eventType = 'corner';
      spotX = x < 0 ? -FIELD_GEOM.halfLength + 1.5 : FIELD_GEOM.halfLength - 1.5;
      spotZ = z >= 0 ? FIELD_GEOM.halfWidth - 1.5 : -FIELD_GEOM.halfWidth + 1.5;
      message = `${awardTeam === 'red' ? '红队' : '蓝队'}角球`;
    } else {
      // 进攻方踢出对方底线 -> 防守方球门球
      eventType = 'goal_kick';
      spotX = defendingTeam === 'red' ? -FIELD_GEOM.halfLength + 4.8 : FIELD_GEOM.halfLength - 4.8;
      spotZ = 0;
      message = `${defendingTeam === 'red' ? '红队' : '蓝队'}球门球`;
    }
  }

  match.ball.x = spotX;
  match.ball.y = GAME_CONFIG.ball.radius;
  match.ball.z = spotZ;
  match.ball.vx = 0;
  match.ball.vy = 0;
  match.ball.vz = 0;
  match.ball.spinY = 0;
  match.ball.isSuperShot = false;
  match.ball.ownerId = null;

  // 把获球方主发球员移至发球点，确保对手退开至少 4m
  const taker =
    eventType === 'goal_kick'
      ? match.players.find((p) => p.team === awardTeam && p.role === 'goalkeeper')
      : match.players.find((p) => p.team === awardTeam && p.role === 'striker');

  if (taker) {
    const dirToCenter = Math.atan2(-spotZ, -spotX);
    taker.x = spotX - Math.cos(dirToCenter) * 1.1;
    taker.z = spotZ - Math.sin(dirToCenter) * 1.1;
    taker.vx = 0;
    taker.vz = 0;
    taker.facing = dirToCenter;
    match.ball.ownerId = taker.id;
    taker.hasBall = true;
  }

  for (const p of match.players) {
    if (p.id === taker?.id) continue;
    p.hasBall = false;
    p.vx = 0;
    p.vz = 0;
    if (p.team !== awardTeam) {
      const dx = p.x - spotX;
      const dz = p.z - spotZ;
      const d = Math.hypot(dx, dz);
      if (d < 4.8) {
        const pushAngle = d > 0.01 ? Math.atan2(dz, dx) : Math.atan2(-spotZ, -spotX);
        p.x = clamp(spotX + Math.cos(pushAngle) * 5.0, -FIELD_GEOM.halfLength + 1, FIELD_GEOM.halfLength - 1);
        p.z = clamp(spotZ + Math.sin(pushAngle) * 5.0, -FIELD_GEOM.halfWidth + 1, FIELD_GEOM.halfWidth - 1);
      }
    }
  }

  match.phase = 'set_piece';
  match.phaseTimer = GAME_CONFIG.match.setPiecePauseSec;
  pushEvent(match, { type: eventType, team: awardTeam, x: spotX, z: spotZ, message });
}

function handleTimeExpired(match: MatchState, wasOvertime: boolean): void {
  const tied = match.score.red === match.score.blue;
  if (!wasOvertime && tied && match.config.allowOvertime) {
    match.phase = 'overtime';
    match.matchTimeRemaining = GAME_CONFIG.match.overtimeDurationSec;
    resetPositionsForKickoff(match, 'red');
    pushEvent(match, { type: 'overtime', message: '平局！进入加时赛' });
    return;
  }

  if (tied && match.config.allowPenalty) {
    startPenaltyShootout(match);
    return;
  }

  match.phase = 'finished';
  pushEvent(match, {
    type: 'match_end',
    message: `全场比赛结束 ${match.score.red} : ${match.score.blue}`,
  });
}

/** 超级管理员强制结束：保留当前比分并发出 match_end，房间留给重开或解散。 */
export function forceFinishMatch(match: MatchState, reason: string): void {
  match.phase = 'finished';
  match.pendingActions.clear();
  pushEvent(match, {
    type: 'match_end',
    message: `${reason} ${match.score.red} : ${match.score.blue}`,
  });
}

function startPenaltyShootout(match: MatchState): void {
  match.phase = 'penalty';
  match.penalty = {
    round: 1,
    maxRounds: GAME_CONFIG.match.penaltyRounds,
    kickerTeam: 'red',
    redHits: 0,
    blueHits: 0,
    redAttempts: 0,
    blueAttempts: 0,
  };
  pushEvent(match, { type: 'penalty_start', message: '进入点球大战！' });
  setupNextPenaltyKick(match);
}

function setupNextPenaltyKick(match: MatchState): void {
  const pen = match.penalty!;
  const kickerTeam = pen.kickerTeam;
  const defendTeam: TeamId = kickerTeam === 'red' ? 'blue' : 'red';
  const goalX = kickerTeam === 'red' ? FIELD_GEOM.halfLength : -FIELD_GEOM.halfLength;
  const sign = Math.sign(goalX);
  const spotX = goalX - sign * 7.2;

  const kicker = match.players.find((p) => p.team === kickerTeam && p.role === 'striker')!;
  const keeper = match.players.find((p) => p.team === defendTeam && p.role === 'goalkeeper')!;

  for (const p of match.players) {
    p.vx = 0;
    p.vz = 0;
    p.stunTimer = 0;
    p.tackleTimer = 0;
    p.sprintTimer = 0;
    p.hasBall = false;
    p.anim = 'idle';
    if (p.id === kicker.id) {
      p.x = spotX - sign * 1.05;
      p.z = 0;
      p.facing = sign > 0 ? 0 : Math.PI;
      p.hasBall = true;
    } else if (p.id === keeper.id) {
      p.x = goalX - sign * 0.9;
      p.z = 0;
      p.facing = sign > 0 ? Math.PI : 0;
    } else {
      p.x = -sign * 11;
      p.z = p.team === 'red' ? -8 : 8;
    }
  }

  match.ball.x = spotX;
  match.ball.y = GAME_CONFIG.ball.radius;
  match.ball.z = 0;
  match.ball.vx = 0;
  match.ball.vy = 0;
  match.ball.vz = 0;
  match.ball.spinY = 0;
  match.ball.isSuperShot = false;
  match.ball.ownerId = kicker.id;
  match.ball.lastTouchTeam = kickerTeam;
  match.ball.lastTouchPlayerId = kicker.id;
  match.phaseTimer = GAME_CONFIG.match.penaltyShotTimeoutSec;
  match.pendingActions.clear();
}

function stepPenalty(match: MatchState, roomId: string, dt: number): void {
  const pen = match.penalty!;
  const kickerTeam = pen.kickerTeam;
  const defendTeam: TeamId = kickerTeam === 'red' ? 'blue' : 'red';
  const kicker = match.players.find((p) => p.team === kickerTeam && p.role === 'striker')!;
  const keeper = match.players.find((p) => p.team === defendTeam && p.role === 'goalkeeper')!;

  // 内置 AI 控制点球双方未由人类/外部 AI 接管的球员
  if (match.tick % GAME_CONFIG.ai.decisionIntervalTicks === 0) {
    for (const active of [kicker, keeper]) {
      if (active.controller !== 'bot') continue;
      const aiInput = runBuiltinAi(match, roomId, active.id);
      match.latestInputs.set(active.id, aiInput);
      if (aiInput.action !== 'none' && aiInput.action !== 'switch') {
        match.pendingActions.set(active.id, aiInput);
      }
    }
  }

  let resolved = false;
  const finishKick = (scored: boolean, msg: string) => {
    if (resolved) return;
    resolved = true;
    if (scored) {
      if (kickerTeam === 'red') pen.redHits++;
      else pen.blueHits++;
    }
    if (kickerTeam === 'red') pen.redAttempts++;
    else pen.blueAttempts++;

    pushEvent(match, { type: 'penalty_result', team: scored ? kickerTeam : defendTeam, message: msg });

    const remRed = Math.max(0, pen.maxRounds - pen.redAttempts);
    const remBlue = Math.max(0, pen.maxRounds - pen.blueAttempts);
    const decidedEarly =
      pen.redHits > pen.blueHits + remBlue || pen.blueHits > pen.redHits + remRed;
    const bothDone = pen.redAttempts >= pen.maxRounds && pen.blueAttempts >= pen.maxRounds;
    const sameCount = pen.redAttempts === pen.blueAttempts;

    if (decidedEarly || (bothDone && sameCount && pen.redHits !== pen.blueHits)) {
      match.score.red += pen.redHits;
      match.score.blue += pen.blueHits;
      match.phase = 'finished';
      pushEvent(match, {
        type: 'match_end',
        message: `点球大战结束！点球 ${pen.redHits}:${pen.blueHits}`,
      });
      return;
    }

    if (sameCount && pen.redAttempts >= pen.maxRounds) {
      pen.round++;
    }
    pen.kickerTeam = kickerTeam === 'red' ? 'blue' : 'red';
    setupNextPenaltyKick(match);
  };

  const world: PhysicsWorld = {
    ball: match.ball,
    players: match.players,
    kickImmunity: match.kickImmunity,
    callbacks: {
      onGoalScored: (scoringTeam) => {
        finishKick(scoringTeam === kickerTeam, '点球命中！');
      },
      onBallTaken: (pid) => {
        if (pid === keeper.id) finishKick(false, '门将神扑！');
      },
      onOutOfBounds: () => {
        finishKick(false, '点球偏出！');
      },
    },
  };

  // 罚球手射击动作
  const kickerAct = match.pendingActions.get(kicker.id);
  if (
    match.ball.ownerId === kicker.id &&
    kickerAct &&
    (kickerAct.action === 'shoot' || kickerAct.action === 'super_shot' || kickerAct.action === 'pass')
  ) {
    performKick(world, kicker, 'shoot', kickerAct.chargeRatio || 0.78, kickerAct.aimX, kickerAct.aimZ);
  }
  match.pendingActions.clear();

  // 守门员沿门线移动
  const keeperMove = match.latestInputs.get(keeper.id) ?? IDLE_INPUT;
  stepPlayerKinematics(keeper, { moveX: 0, moveZ: keeperMove.moveZ, sprint: keeperMove.sprint }, dt);

  stepPhysicsWorld(world, dt);
  if (resolved) return;

  // 若已射出但球停下未入网
  const speed = Math.hypot(match.ball.vx, match.ball.vz);
  if (!match.ball.ownerId && speed < 0.8 && match.ball.y <= GAME_CONFIG.ball.radius + 0.05) {
    finishKick(false, '点球未进');
    return;
  }

  match.phaseTimer = Math.max(0, match.phaseTimer - dt);
  if (match.phaseTimer <= 0) {
    finishKick(false, '罚球超时');
  }
}

export function resetPositionsForKickoff(match: MatchState, kickoffTeam: TeamId): void {
  const roles = getRolesForMode(match.config.mode);
  match.kickoffTeam = kickoffTeam;
  for (const team of ['red', 'blue'] as const) {
    roles.forEach((role, slot) => {
      const p = match.players.find((pl) => pl.team === team && pl.slot === slot);
      if (!p) return;
      const pos = getFormationPosition(team, role, kickoffTeam);
      p.x = pos.x;
      p.z = pos.z;
      p.vx = 0;
      p.vz = 0;
      p.facing = team === 'red' ? 0 : Math.PI;
      p.anim = 'idle';
      p.hasBall = false;
      p.sprintTimer = 0;
      p.sprintCooldown = 0;
      p.tackleTimer = 0;
      p.tackleCooldown = 0;
      p.stunTimer = 0;
      p.chargeRatio = 0;
    });
  }

  match.ball.x = 0;
  match.ball.y = GAME_CONFIG.ball.radius;
  match.ball.z = 0;
  match.ball.vx = 0;
  match.ball.vy = 0;
  match.ball.vz = 0;
  match.ball.spinY = 0;
  match.ball.ownerId = null;
  match.ball.lastTouchTeam = null;
  match.ball.lastTouchPlayerId = null;
  match.ball.isSuperShot = false;
  match.ball.superTimer = 0;
  match.kickImmunity.clear();
  match.pendingActions.clear();
}

/** 构造完整状态快照（加入、重连、定期关键帧发送）。 */
export function buildSnapshot(
  match: MatchState,
  ackSeqs: Record<string, number>,
  events: GameEvent[],
): WorldSnapshot {
  return {
    tick: match.tick,
    serverTime: Date.now(),
    phase: match.phase,
    phaseTimer: Number(match.phaseTimer.toFixed(2)),
    matchTimeRemaining: Number(match.matchTimeRemaining.toFixed(2)),
    half: match.half,
    score: { red: match.score.red, blue: match.score.blue },
    kickoffTeam: match.kickoffTeam,
    ball: { ...match.ball },
    players: match.players.map((p) => ({ ...p })),
    penalty: match.penalty ? { ...match.penalty } : null,
    ackSeqs: { ...ackSeqs },
    events,
  };
}

/** 构造增量状态更新（仅包含超过阈值变化的字段，降低局域网广播带宽）。 */
export function buildDelta(
  match: MatchState,
  lastSent: LastSentState | null,
  ackSeqs: Record<string, number>,
  events: GameEvent[],
): WorldDelta {
  const posEps = GAME_CONFIG.network.deltaPosThreshold;
  const velEps = GAME_CONFIG.network.deltaVelThreshold;

  let ballDelta: Partial<BallState> | undefined;
  const b = match.ball;
  if (!lastSent) {
    ballDelta = { ...b };
  } else {
    const lb = lastSent.ball;
    const d: Partial<BallState> = {};
    let dirty = false;
    if (Math.abs(b.x - lb.x) > posEps) { d.x = b.x; dirty = true; }
    if (Math.abs(b.y - lb.y) > posEps) { d.y = b.y; dirty = true; }
    if (Math.abs(b.z - lb.z) > posEps) { d.z = b.z; dirty = true; }
    if (Math.abs(b.vx - lb.vx) > velEps) { d.vx = b.vx; dirty = true; }
    if (Math.abs(b.vy - lb.vy) > velEps) { d.vy = b.vy; dirty = true; }
    if (Math.abs(b.vz - lb.vz) > velEps) { d.vz = b.vz; dirty = true; }
    if (Math.abs(b.spinY - lb.spinY) > 0.05) { d.spinY = b.spinY; dirty = true; }
    if (b.ownerId !== lb.ownerId) { d.ownerId = b.ownerId; dirty = true; }
    if (b.isSuperShot !== lb.isSuperShot) { d.isSuperShot = b.isSuperShot; dirty = true; }
    if (b.lastTouchTeam !== lb.lastTouchTeam) { d.lastTouchTeam = b.lastTouchTeam; dirty = true; }
    if (dirty) ballDelta = d;
  }

  const players: PlayerDelta[] = [];
  for (const p of match.players) {
    const lp = lastSent?.players.get(p.id);
    if (!lp) {
      players.push({
        id: p.id,
        x: p.x,
        z: p.z,
        vx: p.vx,
        vz: p.vz,
        facing: p.facing,
        anim: p.anim,
        hasBall: p.hasBall,
        sprintTimer: p.sprintTimer,
        sprintCooldown: p.sprintCooldown,
        tackleTimer: p.tackleTimer,
        tackleCooldown: p.tackleCooldown,
        stunTimer: p.stunTimer,
        chargeRatio: p.chargeRatio,
        superMeter: p.superMeter,
        controller: p.controller,
        ownerId: p.ownerId,
        label: p.label,
      });
      continue;
    }

    const d: PlayerDelta = { id: p.id };
    let dirty = false;
    if (Math.abs(p.x - lp.x) > posEps) { d.x = p.x; dirty = true; }
    if (Math.abs(p.z - lp.z) > posEps) { d.z = p.z; dirty = true; }
    if (Math.abs(p.vx - lp.vx) > velEps) { d.vx = p.vx; dirty = true; }
    if (Math.abs(p.vz - lp.vz) > velEps) { d.vz = p.vz; dirty = true; }
    if (Math.abs(p.facing - lp.facing) > 0.03) { d.facing = p.facing; dirty = true; }
    if (p.anim !== lp.anim) { d.anim = p.anim; dirty = true; }
    if (p.hasBall !== lp.hasBall) { d.hasBall = p.hasBall; dirty = true; }
    if (Math.abs(p.sprintTimer - lp.sprintTimer) > 0.03) { d.sprintTimer = p.sprintTimer; dirty = true; }
    if (Math.abs(p.sprintCooldown - lp.sprintCooldown) > 0.05) { d.sprintCooldown = p.sprintCooldown; dirty = true; }
    if (Math.abs(p.tackleTimer - lp.tackleTimer) > 0.03) { d.tackleTimer = p.tackleTimer; dirty = true; }
    if (Math.abs(p.tackleCooldown - lp.tackleCooldown) > 0.05) { d.tackleCooldown = p.tackleCooldown; dirty = true; }
    if (Math.abs(p.stunTimer - lp.stunTimer) > 0.03) { d.stunTimer = p.stunTimer; dirty = true; }
    if (Math.abs(p.chargeRatio - lp.chargeRatio) > 0.02) { d.chargeRatio = p.chargeRatio; dirty = true; }
    if (Math.abs(p.superMeter - lp.superMeter) > 0.8) { d.superMeter = p.superMeter; dirty = true; }
    if (p.controller !== lp.controller) { d.controller = p.controller; dirty = true; }
    if (p.ownerId !== lp.ownerId) { d.ownerId = p.ownerId; dirty = true; }
    if (p.label !== lp.label) { d.label = p.label; dirty = true; }
    if (dirty) players.push(d);
  }

  return {
    tick: match.tick,
    serverTime: Date.now(),
    phase: match.phase,
    phaseTimer: Number(match.phaseTimer.toFixed(2)),
    matchTimeRemaining: Number(match.matchTimeRemaining.toFixed(2)),
    half: match.half,
    score: { red: match.score.red, blue: match.score.blue },
    ball: ballDelta,
    players,
    penalty: match.penalty ? { ...match.penalty } : null,
    ackSeqs: { ...ackSeqs },
    events,
  };
}

export function captureLastSent(match: MatchState): LastSentState {
  const players = new Map<string, PlayerState>();
  for (const p of match.players) {
    players.set(p.id, { ...p });
  }
  return {
    ball: { ...match.ball },
    players,
  };
}
