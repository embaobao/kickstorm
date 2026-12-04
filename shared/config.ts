/**
 * 前后端与外部 AI 共享的全局可调配置。
 * 统一右手坐标系：
 * - X 轴：球场长度方向（红队防守 -X 球门并进攻 +X 球门，蓝队反之）
 * - Y 轴：高度方向（地面为 0）
 * - Z 轴：球场宽度方向
 */
export const GAME_CONFIG = {
  network: {
    defaultServerPort: 3001,
    defaultClientPort: 5173,
    lanDiscoveryPort: 41234,
    physicsHz: 60,
    broadcastHz: 30,
    keyframeIntervalTicks: 30,
    reconnectGraceMs: 30_000,
    maxRooms: 8,
    pingIntervalMs: 2_000,
    aiMaxCmdHz: 60, // 与人类 60Hz 权威物理同频，支持毫秒级快速操作与反馈
    deltaPosThreshold: 0.015,
    deltaVelThreshold: 0.04,
  },

  field: {
    length: 44, // X: [-22, +22]
    width: 28, // Z: [-14, +14]
    goalWidth: 8.2, // Z: [-4.1, +4.1]
    goalHeight: 3.4,
    goalDepth: 2.6,
    postRadius: 0.16,
    penaltyAreaLength: 7.2,
    penaltyAreaWidth: 14.4,
    centerCircleRadius: 4.2,
    boundaryPadding: 2.2, // 球员可略微跑出边线的缓冲距离
  },

  ball: {
    radius: 0.48,
    gravity: 24,
    groundFriction: 1.55, // 地面滚动指数阻尼
    airDrag: 0.18,
    restitution: 0.64, // 地面弹性
    postRestitution: 0.78,
    netDamping: 0.25,
    maxSpeed: 38,
    dribbleDistance: 1.05, // 带球时球相对球员前方的目标距离
    dribbleControlRadius: 1.48, // 吸球判定半径
    dribbleMaxHeight: 1.4,
    stealImmunitySec: 0.28, // 踢球后短时间不立即被同一人吸回
  },

  player: {
    radius: 0.72,
    height: 1.85,
    baseSpeed: 9.2,
    dribbleSpeedFactor: 0.88,
    sprintSpeedMultiplier: 1.48,
    sprintDurationSec: 1.15,
    sprintCooldownSec: 3.4,
    acceleration: 48,
    turnRate: 15,
    tackleSpeed: 16.5,
    tackleDurationSec: 0.28,
    tackleCooldownSec: 1.8,
    tackleStealRadius: 1.9,
    stunDurationSec: 0.55,
    goalkeeperSpeed: 8.4,
    goalkeeperSaveRadius: 1.75,
    switchCooldownSec: 0.25,
  },

  actions: {
    passSpeed: 17.5,
    passLift: 1.6,
    shotMinSpeed: 18,
    shotMaxSpeed: 30,
    shotMinLift: 3.2,
    shotMaxLift: 8.2,
    shotMaxChargeSec: 1.1,
    instantShotChargeCap: 0.35, // 未蓄力直接射门的力度上限（人类与 Agent 共用，防 0ms 满力瞬发）
    minShotCharge: 0.18,
    superShotSpeed: 36.5,
    superShotLift: 6.4,
    superShotCurve: 9.5,
    superGainOnTouch: 8,
    superGainOnPass: 14,
    superGainOnTackle: 22,
    superGainPassivePerSec: 3.2,
    superMax: 100,
  },

  match: {
    defaultDurationSec: 120,
    minDurationSec: 60,
    maxDurationSec: 600,
    countdownSec: 3,
    goalCelebrationSec: 2.6,
    setPiecePauseSec: 1.1,
    halftimePauseSec: 2.2,
    overtimeDurationSec: 45,
    penaltyRounds: 3,
    penaltyShotTimeoutSec: 5.5,
  },

  ai: {
    decisionIntervalTicks: 2, // 60Hz 物理下 30Hz 决策
    shootRange: 16.5,
    passRange: 13.5,
    tackleRange: 2.35,
    gkLineOffset: 1.6, // 门将站位距球门线的距离
    gkMaxRoamX: 5.8,
  },

  camera: {
    followHeight: 16.5,
    followBackZ: 18.5,
    topDownHeight: 33,
    topDownBackZ: 5.5,
    smoothFactor: 6.5,
    interpolationDelayMs: 65,
  },
} as const;

export type TeamId = 'red' | 'blue';
export type MatchMode = '1v1' | '2v2';
export type PlayerRole = 'striker' | 'support' | 'goalkeeper';

/** 根据比赛模式返回每队角色列表（顺序即槽位 index） */
export function getRolesForMode(mode: MatchMode): PlayerRole[] {
  return mode === '1v1' ? ['striker', 'goalkeeper'] : ['striker', 'support', 'goalkeeper'];
}

/** 获取指定队伍开球时的标准阵型坐标 */
export function getFormationPosition(
  team: TeamId,
  role: PlayerRole,
  kickoffTeam: TeamId,
): { x: number; z: number } {
  const side = team === 'red' ? -1 : 1; // 红队在 -X 半场，蓝队在 +X 半场
  if (role === 'goalkeeper') {
    return { x: side * (GAME_CONFIG.field.length * 0.5 - 2.0), z: 0 };
  }
  if (role === 'striker') {
    const xDist = team === kickoffTeam ? 2.4 : 6.2;
    return { x: side * xDist, z: 0 };
  }
  // support 队友站位在斜后方
  return { x: side * 9.5, z: side * 5.2 };
}
