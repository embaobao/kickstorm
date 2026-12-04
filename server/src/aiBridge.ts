import { GAME_CONFIG } from '@lan-soccer/shared/config';
import type { AiActionMessage, AiObservation, PlayerInputPayload } from '@lan-soccer/shared/protocol';
import { clamp, sanitizeAxisPair } from '@lan-soccer/shared/physicsMath';
import { computeAiDecision } from '@lan-soccer/shared/aiLogic';
import type { MatchState } from './match';
import { AI_MIN_INPUT_INTERVAL_MS } from './agentProtocol';

const ALLOWED_AI_ACTIONS: Record<string, true> = {
  none: true,
  shoot: true,
  pass: true,
  tackle: true,
  sprint: true,
  super_shot: true,
  switch: true,
};

export interface AiValidationResult {
  ok: true;
  input: PlayerInputPayload;
  thought?: string;
}

export interface AiValidationError {
  ok: false;
  code: 'RATE_LIMITED' | 'INVALID_ACTION';
  message: string;
}

/**
 * 校验并标准化外部 AI 发送的操作指令：
 * - 频率限流（默认 30Hz）
 * - 字段类型检查与数值范围 clamp
 * - 过滤非法动作类型
 */
export function validateExternalAiAction(
  raw: AiActionMessage,
  nowMs: number,
  lastCmdMs: number,
  seq: number,
): AiValidationResult | AiValidationError {
  const minIntervalMs = AI_MIN_INPUT_INTERVAL_MS;
  if (lastCmdMs > 0 && nowMs - lastCmdMs < minIntervalMs) {
    return {
      ok: false,
      code: 'RATE_LIMITED',
      message: `AI action rate exceeds ${GAME_CONFIG.network.aiMaxCmdHz}Hz`,
    };
  }

  if (typeof raw.moveX !== 'number' || typeof raw.moveZ !== 'number') {
    return {
      ok: false,
      code: 'INVALID_ACTION',
      message: 'moveX and moveZ must be numbers',
    };
  }

  const action = raw.action ?? 'none';
  if (typeof action !== 'string' || !ALLOWED_AI_ACTIONS[action]) {
    return {
      ok: false,
      code: 'INVALID_ACTION',
      message: `Unsupported AI action: ${String(action)}`,
    };
  }

  const axis = sanitizeAxisPair(raw.moveX, raw.moveZ);
  const charge = typeof raw.charge === 'number' && Number.isFinite(raw.charge)
    ? clamp(raw.charge, 0, 1)
    : GAME_CONFIG.actions.instantShotChargeCap;

  const thought =
    typeof raw.thought === 'string' && raw.thought.trim().length > 0
      ? raw.thought.trim().slice(0, 80)
      : undefined;
  const isCharging = raw.charging === true && action !== 'shoot';

  return {
    ok: true,
    input: {
      seq,
      moveX: axis.x,
      moveZ: axis.z,
      sprint: raw.sprint === true || action === 'sprint',
      chargeRatio: action === 'shoot' ? charge : isCharging ? 1 : 0,
      action: action as PlayerInputPayload['action'],
    },
    thought,
  };
}

/** 构建指定球员视角的标准 AI 感知观测数据。 */
export function buildAiObservation(match: MatchState, roomId: string, playerId: string): AiObservation | null {
  const self = match.players.find((p) => p.id === playerId);
  if (!self) return null;

  const attackGoalX = self.team === 'red' ? GAME_CONFIG.field.length * 0.5 : -GAME_CONFIG.field.length * 0.5;
  const defendGoalX = -attackGoalX;
  const hasBall = match.ball.ownerId === self.id;
  const superReady = self.superMeter >= GAME_CONFIG.actions.superMax;
  const sprintReady = self.sprintCooldown <= 0 && self.sprintTimer <= 0 && self.stunTimer <= 0;
  const tackleReady = self.tackleCooldown <= 0 && self.tackleTimer <= 0 && self.stunTimer <= 0;

  const availableActions: AiObservation['availableActions'] = ['move'];
  if (sprintReady) availableActions.push('sprint');
  if (hasBall) {
    availableActions.push('shoot', 'pass');
    if (superReady) availableActions.push('super_shot');
  } else if (tackleReady) {
    availableActions.push('tackle');
  }
  const canSwitch = match.players.some(
    (p) => p.team === self.team && p.id !== self.id && p.role !== 'goalkeeper' && p.controller === 'bot',
  );
  if (canSwitch) availableActions.push('switch');

  const teammates: AiObservation['teammates'] = [];
  const opponents: AiObservation['opponents'] = [];
  for (const p of match.players) {
    if (p.id === self.id) continue;
    const summary = {
      id: p.id,
      role: p.role,
      x: Number(p.x.toFixed(3)),
      z: Number(p.z.toFixed(3)),
      vx: Number(p.vx.toFixed(3)),
      vz: Number(p.vz.toFixed(3)),
      facing: Number(p.facing.toFixed(3)),
      hasBall: match.ball.ownerId === p.id,
    };
    if (p.team === self.team) teammates.push(summary);
    else opponents.push(summary);
  }

  return {
    type: 'ai_observation',
    tick: match.tick,
    roomId,
    phase: match.phase,
    matchTimeRemaining: Number(match.matchTimeRemaining.toFixed(2)),
    score: { red: match.score.red, blue: match.score.blue },
    self: {
      id: self.id,
      team: self.team,
      slot: self.slot,
      role: self.role,
      x: Number(self.x.toFixed(3)),
      z: Number(self.z.toFixed(3)),
      vx: Number(self.vx.toFixed(3)),
      vz: Number(self.vz.toFixed(3)),
      facing: Number(self.facing.toFixed(3)),
      hasBall,
      sprintReady,
      tackleReady,
      superReady,
      superMeter: Math.round(self.superMeter),
      stunned: self.stunTimer > 0,
      sprintCooldown: Number(self.sprintCooldown.toFixed(2)),
      tackleCooldown: Number(self.tackleCooldown.toFixed(2)),
      stunTimer: Number(self.stunTimer.toFixed(2)),
    },
    ball: {
      x: Number(match.ball.x.toFixed(3)),
      y: Number(match.ball.y.toFixed(3)),
      z: Number(match.ball.z.toFixed(3)),
      vx: Number(match.ball.vx.toFixed(3)),
      vy: Number(match.ball.vy.toFixed(3)),
      vz: Number(match.ball.vz.toFixed(3)),
      ownerId: match.ball.ownerId,
      isSuperShot: match.ball.isSuperShot,
    },
    teammates,
    opponents,
    attackGoalX,
    defendGoalX,
    availableActions,
  };
}

/** 运行内置 AI（复用 shared/aiLogic.ts，保证内外一致）。 */
export function runBuiltinAi(match: MatchState, roomId: string, playerId: string): PlayerInputPayload {
  const obs = buildAiObservation(match, roomId, playerId);
  if (!obs) {
    return { seq: match.tick, moveX: 0, moveZ: 0, sprint: false, chargeRatio: 0, action: 'none' };
  }
  const decision = computeAiDecision(obs);
  const axis = sanitizeAxisPair(decision.moveX, decision.moveZ);
  const action = decision.action ?? 'none';
  return {
    seq: match.tick,
    moveX: axis.x,
    moveZ: axis.z,
    sprint: decision.sprint === true || action === 'sprint',
    chargeRatio: action === 'shoot' ? clamp(decision.charge ?? 0.65, 0, 1) : 0,
    action,
    aimX: decision.targetX,
    aimZ: decision.targetZ,
  };
}
