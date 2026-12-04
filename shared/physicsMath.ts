import { GAME_CONFIG, type PlayerRole } from './config';

/**
 * 球员运动学最小状态接口，前后端共享，结构直接与 PlayerState 对齐，避免类型强转与临时分配。
 */
export interface KinematicPlayer {
  role: PlayerRole;
  x: number;
  z: number;
  vx: number;
  vz: number;
  facing: number;
  hasBall: boolean;
  sprintTimer: number;
  sprintCooldown: number;
  tackleTimer: number;
  tackleCooldown: number;
  stunTimer: number;
}

export interface MoveCommand {
  moveX: number;
  moveZ: number;
  sprint: boolean;
}

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** 将输入向量归一化（长度不超过 1，过滤 NaN/Infinity）。 */
export function sanitizeAxisPair(x: number, z: number): { x: number; z: number; mag: number } {
  const safeX = Number.isFinite(x) ? x : 0;
  const safeZ = Number.isFinite(z) ? z : 0;
  const mag = Math.hypot(safeX, safeZ);
  if (mag < 1e-4) return { x: 0, z: 0, mag: 0 };
  if (mag > 1) return { x: safeX / mag, z: safeZ / mag, mag: 1 };
  return { x: safeX, z: safeZ, mag };
}

/** 角度差最短路径插值（弧度）。 */
export function lerpAngle(current: number, target: number, factor: number): number {
  let diff = target - current;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return current + diff * clamp(factor, 0, 1);
}

/** 单步推进球员运动学状态（原地更新，零堆分配）。 */
export function stepPlayerKinematics(player: KinematicPlayer, cmd: MoveCommand, dt: number): void {
  const cfg = GAME_CONFIG.player;
  const field = GAME_CONFIG.field;

  if (player.sprintTimer > 0) player.sprintTimer = Math.max(0, player.sprintTimer - dt);
  if (player.sprintCooldown > 0) player.sprintCooldown = Math.max(0, player.sprintCooldown - dt);
  if (player.tackleTimer > 0) player.tackleTimer = Math.max(0, player.tackleTimer - dt);
  if (player.tackleCooldown > 0) player.tackleCooldown = Math.max(0, player.tackleCooldown - dt);
  if (player.stunTimer > 0) player.stunTimer = Math.max(0, player.stunTimer - dt);

  const axis = sanitizeAxisPair(cmd.moveX, cmd.moveZ);

  if (
    cmd.sprint &&
    axis.mag > 0.1 &&
    player.sprintTimer <= 0 &&
    player.sprintCooldown <= 0 &&
    player.tackleTimer <= 0 &&
    player.stunTimer <= 0
  ) {
    player.sprintTimer = cfg.sprintDurationSec;
    player.sprintCooldown = cfg.sprintCooldownSec;
  }

  if (player.stunTimer > 0) {
    const damp = Math.exp(-10 * dt);
    player.vx *= damp;
    player.vz *= damp;
  } else if (player.tackleTimer > 0) {
    const damp = Math.exp(-3.2 * dt);
    player.vx *= damp;
    player.vz *= damp;
  } else {
    let maxSpeed = player.role === 'goalkeeper' ? cfg.goalkeeperSpeed : cfg.baseSpeed;
    if (player.hasBall) maxSpeed *= cfg.dribbleSpeedFactor;
    if (player.sprintTimer > 0) maxSpeed *= cfg.sprintSpeedMultiplier;

    const targetVx = axis.x * maxSpeed;
    const targetVz = axis.z * maxSpeed;
    const blend = 1 - Math.exp(-cfg.acceleration * 0.28 * dt);
    player.vx += (targetVx - player.vx) * blend;
    player.vz += (targetVz - player.vz) * blend;

    if (axis.mag > 0.08) {
      const targetFacing = Math.atan2(axis.z, axis.x);
      player.facing = lerpAngle(player.facing, targetFacing, 1 - Math.exp(-cfg.turnRate * dt));
    }
  }

  player.x += player.vx * dt;
  player.z += player.vz * dt;

  const maxX = field.length * 0.5 + field.boundaryPadding;
  const maxZ = field.width * 0.5 + field.boundaryPadding;
  player.x = clamp(player.x, -maxX, maxX);
  player.z = clamp(player.z, -maxZ, maxZ);
}
