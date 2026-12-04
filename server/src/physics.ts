import { GAME_CONFIG, type TeamId } from '@lan-soccer/shared/config';
import type { BallState, PlayerState } from '@lan-soccer/shared/protocol';
import { clamp } from '@lan-soccer/shared/physicsMath';

export interface FieldGeom {
  halfLength: number;
  halfWidth: number;
  goalHalfWidth: number;
  goalHeight: number;
  goalDepth: number;
  postRadius: number;
}

export const FIELD_GEOM: FieldGeom = {
  halfLength: GAME_CONFIG.field.length * 0.5,
  halfWidth: GAME_CONFIG.field.width * 0.5,
  goalHalfWidth: GAME_CONFIG.field.goalWidth * 0.5,
  goalHeight: GAME_CONFIG.field.goalHeight,
  goalDepth: GAME_CONFIG.field.goalDepth,
  postRadius: GAME_CONFIG.field.postRadius,
};

const GOAL_POSTS: ReadonlyArray<readonly [number, number]> = [
  [-FIELD_GEOM.halfLength, -FIELD_GEOM.goalHalfWidth],
  [-FIELD_GEOM.halfLength, FIELD_GEOM.goalHalfWidth],
  [FIELD_GEOM.halfLength, -FIELD_GEOM.goalHalfWidth],
  [FIELD_GEOM.halfLength, FIELD_GEOM.goalHalfWidth],
];

export interface PhysicsCallbacks {
  onPostHit?: (x: number, z: number) => void;
  onGoalScored?: (scoringTeam: TeamId) => void;
  onBallTaken?: (playerId: string, team: TeamId) => void;
  onKick?: (playerId: string, team: TeamId, kind: 'pass' | 'shoot' | 'super_shot') => void;
  onTackle?: (attackerId: string, victimId: string, stolen: boolean) => void;
  onOutOfBounds?: (
    kind: 'sideline' | 'endline',
    x: number,
    z: number,
    lastTouchTeam: TeamId | null,
  ) => void;
}

/**
 * 服务端权威物理世界状态引用（原地更新，热路径零堆分配）。
 */
export interface PhysicsWorld {
  ball: BallState;
  players: PlayerState[];
  kickImmunity: Map<string, number>;
  callbacks: PhysicsCallbacks;
}

/**
 * 推进一步物理世界：
 * 1. 动态子步更新球体运动、旋转弧线、地面反弹、门框与球门检测
 * 2. 球员间圆形弹性推挤
 * 3. 带球吸附、门将扑救与铲球抢断
 * 返回本步是否触发了进球或出界（触发后调用方可中断后续普通逻辑）。
 */
export function stepPhysicsWorld(world: PhysicsWorld, dt: number): { scored: boolean; outOfBounds: boolean } {
  const ball = world.ball;
  const ballCfg = GAME_CONFIG.ball;

  if (ball.superTimer > 0) {
    ball.superTimer = Math.max(0, ball.superTimer - dt);
    if (ball.superTimer <= 0) ball.isSuperShot = false;
  }

  // 根据球速动态选择子步数，防止超级射门单帧穿透门柱或球门线
  const speed = Math.hypot(ball.vx, ball.vy, ball.vz);
  const substeps = Math.max(2, Math.min(8, Math.ceil((speed * dt) / (ballCfg.radius * 0.45))));
  const subDt = dt / substeps;

  let scored = false;
  let outOfBounds = false;

  for (let i = 0; i < substeps; i++) {
    const res = subStepBall(world, subDt);
    if (res === 'goal') {
      scored = true;
      break;
    }
    if (res === 'out') {
      outOfBounds = true;
      break;
    }
  }

  resolvePlayerCollisions(world.players);

  if (!scored && !outOfBounds) {
    updateBallOwnership(world, dt);
  }

  return { scored, outOfBounds };
}

function subStepBall(world: PhysicsWorld, dt: number): 'ok' | 'goal' | 'out' {
  const cfg = GAME_CONFIG.ball;
  const ball = world.ball;

  if (ball.ownerId) {
    const owner = findPlayer(world.players, ball.ownerId);
    if (owner && owner.stunTimer <= 0) {
      const targetX = owner.x + Math.cos(owner.facing) * cfg.dribbleDistance;
      const targetZ = owner.z + Math.sin(owner.facing) * cfg.dribbleDistance;
      const lerp = 1 - Math.exp(-18 * dt);
      ball.x += (targetX - ball.x) * lerp;
      ball.z += (targetZ - ball.z) * lerp;
      ball.y = cfg.radius;
      ball.vx = owner.vx;
      ball.vy = 0;
      ball.vz = owner.vz;
      ball.spinY = 0;
      return checkGoalOrOut(world);
    }
    ball.ownerId = null;
  }

  // 香蕉球侧向马格努斯偏移
  if (Math.abs(ball.spinY) > 0.01) {
    const prevVx = ball.vx;
    const prevVz = ball.vz;
    ball.vx += -prevVz * ball.spinY * dt;
    ball.vz += prevVx * ball.spinY * dt;
    ball.spinY *= Math.exp(-1.7 * dt);
    if (Math.abs(ball.spinY) < 0.01) ball.spinY = 0;
  }

  ball.vy -= cfg.gravity * dt;

  // 地面摩擦 vs 空气阻力
  const drag = ball.y <= cfg.radius + 0.03 ? cfg.groundFriction : cfg.airDrag;
  const damp = Math.exp(-drag * dt);
  ball.vx *= damp;
  ball.vz *= damp;

  // 限速防数值爆裂
  const curSpeed = Math.hypot(ball.vx, ball.vy, ball.vz);
  if (curSpeed > cfg.maxSpeed) {
    const s = cfg.maxSpeed / curSpeed;
    ball.vx *= s;
    ball.vy *= s;
    ball.vz *= s;
  }

  ball.x += ball.vx * dt;
  ball.y += ball.vy * dt;
  ball.z += ball.vz * dt;

  // 地面弹性碰撞
  if (ball.y < cfg.radius) {
    ball.y = cfg.radius;
    if (ball.vy < -1.8) {
      ball.vy = -ball.vy * cfg.restitution;
    } else if (ball.vy < 0) {
      ball.vy = 0;
    }
  }

  // 门框立柱与横梁物理碰撞
  resolveGoalFrame(world);

  // 门将飞行球扑救判定
  checkGoalkeeperSave(world);

  return checkGoalOrOut(world);
}

function checkGoalOrOut(world: PhysicsWorld): 'ok' | 'goal' | 'out' {
  const ball = world.ball;
  const r = GAME_CONFIG.ball.radius;
  const inGoalZ = Math.abs(ball.z) < FIELD_GEOM.goalHalfWidth - FIELD_GEOM.postRadius;
  const underCrossbar = ball.y < FIELD_GEOM.goalHeight - FIELD_GEOM.postRadius;

  // 球心越过球门线即判进球（红队门在 -X，蓝队门在 +X）
  if (inGoalZ && underCrossbar) {
    if (ball.x > FIELD_GEOM.halfLength + r * 0.4) {
      // 球进蓝队门，红队得分；同时限制在球网深度内
      ball.x = Math.min(ball.x, FIELD_GEOM.halfLength + FIELD_GEOM.goalDepth - r);
      ball.vx *= GAME_CONFIG.ball.netDamping;
      ball.vz *= GAME_CONFIG.ball.netDamping;
      ball.ownerId = null;
      world.callbacks.onGoalScored?.('red');
      return 'goal';
    }
    if (ball.x < -FIELD_GEOM.halfLength - r * 0.4) {
      ball.x = Math.max(ball.x, -FIELD_GEOM.halfLength - FIELD_GEOM.goalDepth + r);
      ball.vx *= GAME_CONFIG.ball.netDamping;
      ball.vz *= GAME_CONFIG.ball.netDamping;
      ball.ownerId = null;
      world.callbacks.onGoalScored?.('blue');
      return 'goal';
    }
  }

  // 边线出界（Z 方向）
  if (Math.abs(ball.z) > FIELD_GEOM.halfWidth + r) {
    ball.z = clamp(ball.z, -FIELD_GEOM.halfWidth, FIELD_GEOM.halfWidth);
    ball.vx = 0;
    ball.vy = 0;
    ball.vz = 0;
    ball.ownerId = null;
    world.callbacks.onOutOfBounds?.('sideline', ball.x, ball.z, ball.lastTouchTeam);
    return 'out';
  }

  // 底线出界（X 方向，且非球门范围内）
  if (Math.abs(ball.x) > FIELD_GEOM.halfLength + r && !(inGoalZ && underCrossbar)) {
    ball.x = clamp(ball.x, -FIELD_GEOM.halfLength, FIELD_GEOM.halfLength);
    ball.vx = 0;
    ball.vy = 0;
    ball.vz = 0;
    ball.ownerId = null;
    world.callbacks.onOutOfBounds?.('endline', ball.x, ball.z, ball.lastTouchTeam);
    return 'out';
  }

  return 'ok';
}

function resolveGoalFrame(world: PhysicsWorld): void {
  const ball = world.ball;
  const r = GAME_CONFIG.ball.radius;
  const minDist = FIELD_GEOM.postRadius + r;
  const minDistSq = minDist * minDist;

  // 4 根垂直立柱
  if (ball.y <= FIELD_GEOM.goalHeight + r) {
    for (const [px, pz] of GOAL_POSTS) {
      const dx = ball.x - px;
      const dz = ball.z - pz;
      const distSq = dx * dx + dz * dz;
      if (distSq < minDistSq && distSq > 1e-8) {
        const dist = Math.sqrt(distSq);
        const nx = dx / dist;
        const nz = dz / dist;
        ball.x = px + nx * minDist;
        ball.z = pz + nz * minDist;
        const dot = ball.vx * nx + ball.vz * nz;
        if (dot < 0) {
          const rest = GAME_CONFIG.ball.postRestitution;
          ball.vx -= (1 + rest) * dot * nx;
          ball.vz -= (1 + rest) * dot * nz;
          ball.isSuperShot = false;
          world.callbacks.onPostHit?.(px, pz);
        }
      }
    }
  }

  // 2 根水平横梁（沿 Z 轴，位于 ±halfLength, y = goalHeight）
  if (Math.abs(ball.z) <= FIELD_GEOM.goalHalfWidth + FIELD_GEOM.postRadius) {
    for (const gx of [-FIELD_GEOM.halfLength, FIELD_GEOM.halfLength]) {
      const dx = ball.x - gx;
      const dy = ball.y - FIELD_GEOM.goalHeight;
      const distSq = dx * dx + dy * dy;
      if (distSq < minDistSq && distSq > 1e-8) {
        const dist = Math.sqrt(distSq);
        const nx = dx / dist;
        const ny = dy / dist;
        ball.x = gx + nx * minDist;
        ball.y = FIELD_GEOM.goalHeight + ny * minDist;
        const dot = ball.vx * nx + ball.vy * ny;
        if (dot < 0) {
          const rest = GAME_CONFIG.ball.postRestitution;
          ball.vx -= (1 + rest) * dot * nx;
          ball.vy -= (1 + rest) * dot * ny;
          ball.isSuperShot = false;
          world.callbacks.onPostHit?.(gx, ball.z);
        }
      }
    }
  }
}

function checkGoalkeeperSave(world: PhysicsWorld): void {
  const ball = world.ball;
  if (ball.ownerId) return;
  const speed = Math.hypot(ball.vx, ball.vz);
  if (speed < 8) return;

  const saveR = GAME_CONFIG.player.goalkeeperSaveRadius;
  for (const p of world.players) {
    if (p.role !== 'goalkeeper' || p.stunTimer > 0) continue;
    if (world.kickImmunity.has(p.id)) continue;
    if (ball.y > 2.65) continue;

    // 仅在球飞向门将防守方向时触发扑救反弹
    const defendSign = p.team === 'red' ? -1 : 1;
    if (ball.vx * defendSign <= 0) continue;

    const dx = ball.x - p.x;
    const dz = ball.z - p.z;
    if (dx * dx + dz * dz <= saveR * saveR) {
      // 超级射门由门将勉强扑出反弹，普通射门直接弹向远离球门方向
      const bounceDirX = -defendSign;
      const bounceDirZ = dz >= 0 ? 0.55 : -0.55;
      const mag = Math.hypot(bounceDirX, bounceDirZ);
      const outSpeed = ball.isSuperShot ? 13 : 9.5;
      ball.vx = (bounceDirX / mag) * outSpeed;
      ball.vz = (bounceDirZ / mag) * outSpeed;
      ball.vy = 3.2;
      ball.isSuperShot = false;
      ball.superTimer = 0;
      ball.spinY = 0;
      ball.lastTouchTeam = p.team;
      ball.lastTouchPlayerId = p.id;
      world.kickImmunity.set(p.id, 0.22);
      world.callbacks.onBallTaken?.(p.id, p.team);
      return;
    }
  }
}

function resolvePlayerCollisions(players: PlayerState[]): void {
  const minDist = GAME_CONFIG.player.radius * 2;
  const minDistSq = minDist * minDist;

  for (let i = 0; i < players.length; i++) {
    const a = players[i];
    for (let j = i + 1; j < players.length; j++) {
      const b = players[j];
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const distSq = dx * dx + dz * dz;
      if (distSq >= minDistSq || distSq < 1e-8) continue;

      const dist = Math.sqrt(distSq);
      const nx = dx / dist;
      const nz = dz / dist;
      const push = (minDist - dist) * 0.5;
      a.x -= nx * push;
      a.z -= nz * push;
      b.x += nx * push;
      b.z += nz * push;

      const relDot = (b.vx - a.vx) * nx + (b.vz - a.vz) * nz;
      if (relDot < 0) {
        const impulse = relDot * 0.35;
        a.vx += nx * impulse;
        a.vz += nz * impulse;
        b.vx -= nx * impulse;
        b.vz -= nz * impulse;
      }
    }
  }
}

function updateBallOwnership(world: PhysicsWorld, dt: number): void {
  const cfg = GAME_CONFIG.ball;
  const ball = world.ball;

  for (const [pid, remaining] of world.kickImmunity) {
    const next = remaining - dt;
    if (next <= 0) world.kickImmunity.delete(pid);
    else world.kickImmunity.set(pid, next);
  }

  if (ball.ownerId) {
    const owner = findPlayer(world.players, ball.ownerId);
    if (!owner || owner.stunTimer > 0) {
      ball.ownerId = null;
    } else {
      const dist = Math.hypot(ball.x - owner.x, ball.z - owner.z);
      if (dist > cfg.dribbleControlRadius * 1.65) {
        ball.ownerId = null;
      } else {
        // 正在铲球的对手在抢断范围内直接断球
        for (const other of world.players) {
          if (other.team === owner.team || other.tackleTimer <= 0) continue;
          const d = Math.hypot(other.x - owner.x, other.z - owner.z);
          if (d < GAME_CONFIG.player.tackleStealRadius) {
            ball.ownerId = other.id;
            ball.lastTouchTeam = other.team;
            ball.lastTouchPlayerId = other.id;
            owner.stunTimer = GAME_CONFIG.player.stunDurationSec;
            world.callbacks.onTackle?.(other.id, owner.id, true);
            break;
          }
        }
        return;
      }
    }
  }

  // 无主球：由距离最近、高度可触及且未处免疫期的球员停球
  if (ball.y > cfg.dribbleMaxHeight) return;

  const ballSpeed = Math.hypot(ball.vx, ball.vz);
  let best: PlayerState | null = null;
  let bestDist: number = cfg.dribbleControlRadius;

  for (const p of world.players) {
    if (p.stunTimer > 0 || world.kickImmunity.has(p.id)) continue;
    const maxCatch = p.role === 'goalkeeper' ? 24 : 18.5;
    if (ballSpeed > maxCatch) continue;
    const dist = Math.hypot(ball.x - p.x, ball.z - p.z);
    if (dist < bestDist) {
      bestDist = dist;
      best = p;
    }
  }

  if (best) {
    const prevTeam = ball.lastTouchTeam;
    ball.ownerId = best.id;
    ball.vx = best.vx;
    ball.vy = 0;
    ball.vz = best.vz;
    ball.spinY = 0;
    ball.isSuperShot = false;
    ball.superTimer = 0;
    ball.lastTouchTeam = best.team;
    ball.lastTouchPlayerId = best.id;
    if (prevTeam && prevTeam !== best.team) {
      world.callbacks.onBallTaken?.(best.id, best.team);
    }
  }
}

/** 执行踢球动作（传球 / 普通蓄力射门 / 超级射门）。 */
export function performKick(
  world: PhysicsWorld,
  player: PlayerState,
  kind: 'pass' | 'shoot' | 'super_shot',
  charge: number,
  aimX?: number,
  aimZ?: number,
): boolean {
  const ball = world.ball;
  if (ball.ownerId !== player.id) return false;
  const cfg = GAME_CONFIG.actions;

  let dirX = Math.cos(player.facing);
  let dirZ = Math.sin(player.facing);
  if (aimX !== undefined && aimZ !== undefined) {
    const mag = Math.hypot(aimX, aimZ);
    if (mag > 0.05) {
      dirX = aimX / mag;
      dirZ = aimZ / mag;
      player.facing = Math.atan2(dirZ, dirX);
    }
  }

  const c = clamp(charge, 0, 1);
  let speed: number;
  let lift: number;

  if (kind === 'pass') {
    // 传球若未提供显式方向，自动微调吸附至面向方向最顺手的己方非门将队友
    if (aimX === undefined || aimZ === undefined) {
      const targetMate = findBestPassTarget(world.players, player, dirX, dirZ);
      if (targetMate) {
        const dx = targetMate.x - player.x;
        const dz = targetMate.z - player.z;
        const dist = Math.hypot(dx, dz);
        if (dist > 0.2) {
          dirX = dx / dist;
          dirZ = dz / dist;
          player.facing = Math.atan2(dirZ, dirX);
        }
      }
    }
    speed = cfg.passSpeed;
    lift = cfg.passLift;
  } else if (kind === 'super_shot') {
    if (player.superMeter < cfg.superMax) return false;
    speed = cfg.superShotSpeed;
    lift = cfg.superShotLift;
    player.superMeter = 0;
    ball.isSuperShot = true;
    ball.superTimer = 2.4;
    ball.spinY = (dirZ >= 0 ? -1 : 1) * cfg.superShotCurve * 0.12;
  } else {
    speed = cfg.shotMinSpeed + (cfg.shotMaxSpeed - cfg.shotMinSpeed) * c;
    lift = cfg.shotMinLift + (cfg.shotMaxLift - cfg.shotMinLift) * c;
  }

  ball.ownerId = null;
  ball.x = player.x + dirX * (GAME_CONFIG.ball.dribbleDistance + 0.12);
  ball.z = player.z + dirZ * (GAME_CONFIG.ball.dribbleDistance + 0.12);
  ball.vx = dirX * speed;
  ball.vy = lift;
  ball.vz = dirZ * speed;
  ball.lastTouchTeam = player.team;
  ball.lastTouchPlayerId = player.id;
  player.hasBall = false;

  world.kickImmunity.set(player.id, GAME_CONFIG.ball.stealImmunitySec);
  world.callbacks.onKick?.(player.id, player.team, kind);
  return true;
}

/** 执行铲球抢断：向前滑行并判定范围内对手抢断/硬直。 */
export function performTackle(world: PhysicsWorld, player: PlayerState): boolean {
  if (player.tackleCooldown > 0 || player.tackleTimer > 0 || player.stunTimer > 0) return false;
  const cfg = GAME_CONFIG.player;
  player.tackleTimer = cfg.tackleDurationSec;
  player.tackleCooldown = cfg.tackleCooldownSec;
  player.vx = Math.cos(player.facing) * cfg.tackleSpeed;
  player.vz = Math.sin(player.facing) * cfg.tackleSpeed;

  for (const other of world.players) {
    if (other.team === player.team) continue;
    const dist = Math.hypot(other.x - player.x, other.z - player.z);
    if (dist > cfg.tackleStealRadius) continue;

    if (world.ball.ownerId === other.id) {
      world.ball.ownerId = player.id;
      world.ball.lastTouchTeam = player.team;
      world.ball.lastTouchPlayerId = player.id;
      other.hasBall = false;
      other.stunTimer = cfg.stunDurationSec;
      player.hasBall = true;
      world.callbacks.onTackle?.(player.id, other.id, true);
      return true;
    }

    // 干扰附近未持球对手
    other.vx += Math.cos(player.facing) * 3.5;
    other.vz += Math.sin(player.facing) * 3.5;
  }

  world.callbacks.onTackle?.(player.id, '', false);
  return true;
}

function findPlayer(players: PlayerState[], id: string): PlayerState | undefined {
  for (const p of players) {
    if (p.id === id) return p;
  }
  return undefined;
}

function findBestPassTarget(
  players: PlayerState[],
  passer: PlayerState,
  dirX: number,
  dirZ: number,
): PlayerState | null {
  let best: PlayerState | null = null;
  let bestScore = 0.25; // 至少在前方 75 度夹角内
  for (const mate of players) {
    if (mate.team !== passer.team || mate.id === passer.id) continue;
    const dx = mate.x - passer.x;
    const dz = mate.z - passer.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 1.5 || dist > 26) continue;
    const align = (dx * dirX + dz * dirZ) / dist;
    const roleBonus = mate.role === 'goalkeeper' ? -0.25 : 0.1;
    const score = align + roleBonus;
    if (score > bestScore) {
      bestScore = score;
      best = mate;
    }
  }
  return best;
}
