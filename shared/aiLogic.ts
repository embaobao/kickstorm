import { GAME_CONFIG } from './config';
import type { AgentTacticalStyle, AiActionMessage, AiObservation } from './protocol';

/**
 * 通用足球 AI 决策器：
 * - 后端内置 AI（单人对手、队友、门将）与外部 JS/TS AI 示例共用本函数，保证行为一致性。
 * - 纯函数、无状态副作用，输入 AiObservation，输出 AiActionMessage（不含 type 亦可）。
 */
export function computeAiDecision(
  obs: AiObservation,
  style: AgentTacticalStyle = 'balanced',
): AiActionMessage {
  const { self, ball, teammates, opponents, attackGoalX, defendGoalX, phase } = obs;

  if (phase !== 'playing' && phase !== 'overtime' && phase !== 'penalty') {
    return { type: 'ai_action', moveX: 0, moveZ: 0, action: 'none' };
  }

  if (self.stunned) {
    return { type: 'ai_action', moveX: 0, moveZ: 0, action: 'none' };
  }

  // 点球模式专项逻辑
  if (phase === 'penalty') {
    return decidePenalty(obs);
  }

  if (self.role === 'goalkeeper') {
    return decideGoalkeeper(obs);
  }

  const distToBall = Math.hypot(ball.x - self.x, ball.z - self.z);
  const attackDir = attackGoalX > 0 ? 1 : -1;

  // 1. 己方持球：判断射门、超级射门、传球或向球门推进
  if (self.hasBall) {
    const distToGoal = Math.hypot(attackGoalX - self.x, -self.z);
    const shootRange =
      style === 'attack'
        ? GAME_CONFIG.ai.shootRange * 1.25
        : style === 'defend'
          ? GAME_CONFIG.ai.shootRange * 0.9
          : GAME_CONFIG.ai.shootRange;
    // 计算瞄准角（偏向门将较远的一侧门角）
    const oppGk = opponents.find((o) => o.role === 'goalkeeper');
    const aimZ = oppGk && oppGk.z > 0 ? -GAME_CONFIG.field.goalWidth * 0.3 : GAME_CONFIG.field.goalWidth * 0.3;
    const goalDirX = attackGoalX - self.x;
    const goalDirZ = aimZ - self.z;

    // 超级射门：能量满且进入半场射程
    if (self.superReady && distToGoal < shootRange * 1.35) {
      return {
        type: 'ai_action',
        moveX: goalDirX,
        moveZ: goalDirZ,
        action: 'super_shot',
        targetX: goalDirX,
        targetZ: goalDirZ,
        thought: `能量满格，瞄准${aimZ > 0 ? '右侧' : '左侧'}门角发动超级射门`,
      };
    }

    // 普通射门：进入有效射程
    if (distToGoal < shootRange) {
      const charge = Math.min(1, Math.max(0.45, distToGoal / shootRange));
      return {
        type: 'ai_action',
        moveX: goalDirX,
        moveZ: goalDirZ,
        action: 'shoot',
        charge,
        targetX: goalDirX,
        targetZ: goalDirZ,
        thought: `距球门 ${distToGoal.toFixed(1)}m，蓄力 ${Math.round(charge * 100)}% 射门`,
      };
    }

    // 检查前方是否被对手紧逼，若是则优先寻找位置更优的非门将队友传球
    const nearestThreat = findNearest(self.x, self.z, opponents);
    const passTriggerDist = style === 'pass_and_move' ? 6.5 : 3.4;
    if (nearestThreat && nearestThreat.dist < passTriggerDist) {
      const openMate = teammates
        .filter((m) => m.role !== 'goalkeeper')
        .find((m) => (m.x - self.x) * attackDir > 1.5 && Math.hypot(m.x - self.x, m.z - self.z) < GAME_CONFIG.ai.passRange);

      if (openMate) {
        return {
          type: 'ai_action',
          moveX: openMate.x - self.x,
          moveZ: openMate.z - self.z,
          action: 'pass',
          targetX: openMate.x - self.x,
          targetZ: openMate.z - self.z,
          thought: '发现前插空档队友，果断短传配合',
        };
      }
    }

    // 绕开正面逼抢者向球门带球推进
    let moveX = goalDirX;
    let moveZ = goalDirZ;
    if (nearestThreat && nearestThreat.dist < 4.2) {
      const dodgeSign = self.z >= nearestThreat.entity.z ? 1 : -1;
      moveZ += dodgeSign * 5.0;
    }

    return {
      type: 'ai_action',
      moveX,
      moveZ,
      action: self.sprintReady && distToGoal > 11 ? 'sprint' : 'none',
      thought: nearestThreat && nearestThreat.dist < 4.2 ? '横向变向晃过逼抢，继续突进' : '带球直插禁区寻找射门角度',
    };
  }

  // 2. 队友持球：无球前插拉开接应空间
  const ballOwnerMate = teammates.find((m) => m.hasBall);
  if (ballOwnerMate) {
    const laneZ = ballOwnerMate.z > 0 ? -6.5 : 6.5;
    const targetX = clampFieldX(ballOwnerMate.x + attackDir * 7.5);
    return {
      type: 'ai_action',
      moveX: targetX - self.x,
      moveZ: laneZ - self.z,
      action: 'none',
    };
  }

  // 3. 球权在对手脚下或无主球：判断是否由自己上抢，避免双人扎堆追球
  const closestNonGkMate = teammates
    .filter((m) => m.role !== 'goalkeeper')
    .reduce<{ dist: number; id: string } | null>((best, m) => {
      const d = Math.hypot(ball.x - m.x, ball.z - m.z);
      if (!best || d < best.dist) return { dist: d, id: m.id };
      return best;
    }, null);

  const shouldPressBall =
    self.role === 'striker' || !closestNonGkMate || distToBall <= closestNonGkMate.dist + 1.2;

  if (shouldPressBall) {
    // 预判球 0.22s 后的位置进行拦截
    const predX = clampFieldX(ball.x + ball.vx * 0.22);
    const predZ = clampFieldZ(ball.z + ball.vz * 0.22);
    const dx = predX - self.x;
    const dz = predZ - self.z;

    // 若对手持球且在铲球有效范围内，发起铲球抢断
    const oppHasBall = opponents.some((o) => o.hasBall);
    const tackleRange = style === 'press' ? GAME_CONFIG.ai.tackleRange * 1.15 : GAME_CONFIG.ai.tackleRange;
    if (oppHasBall && self.tackleReady && distToBall < tackleRange) {
      return {
        type: 'ai_action',
        moveX: ball.x - self.x,
        moveZ: ball.z - self.z,
        action: 'tackle',
        targetX: ball.x - self.x,
        targetZ: ball.z - self.z,
        thought: `逼近持球对手 (${distToBall.toFixed(1)}m)，果断滑铲断球`,
      };
    }

    // 防守型风格：球深入对手半场时主动回收中场卡线
    if (style === 'defend' && Math.sign(ball.x) === Math.sign(attackGoalX) && Math.abs(ball.x) > 9) {
      const guardX = defendGoalX * 0.42;
      const guardZ = ball.z * 0.55;
      return {
        type: 'ai_action',
        moveX: guardX - self.x,
        moveZ: guardZ - self.z,
        action: 'none',
        thought: '回收中后场防线，封锁对手反击通道',
      };
    }

    return {
      type: 'ai_action',
      moveX: dx,
      moveZ: dz,
      action: self.sprintReady && distToBall > 7.5 ? 'sprint' : 'none',
      thought: oppHasBall ? '贴身压迫持球对手，封堵出球路线' : '预判落点冲刺争抢球权',
    };
  }

  // 协防站位：落在球与己方球门的连线之间
  const guardX = defendGoalX * 0.45 + ball.x * 0.55;
  const guardZ = ball.z * 0.55 + (self.z >= 0 ? 2.5 : -2.5);
  return {
    type: 'ai_action',
    moveX: guardX - self.x,
    moveZ: guardZ - self.z,
    action: 'none',
  };
}

function decideGoalkeeper(obs: AiObservation): AiActionMessage {
  const { self, ball, teammates, attackGoalX, defendGoalX } = obs;
  const defendSign = defendGoalX < 0 ? -1 : 1; // -1 表示左门，+1 表示右门
  const homeX = defendGoalX - defendSign * GAME_CONFIG.ai.gkLineOffset;

  // 门将拿球后立刻大脚/传球给前场队友
  if (self.hasBall) {
    const forwardMate = teammates.find((m) => m.role === 'striker') ?? teammates[0];
    const tx = forwardMate ? forwardMate.x - self.x : attackGoalX - self.x;
    const tz = forwardMate ? forwardMate.z - self.z : -self.z;
    return {
      type: 'ai_action',
      moveX: tx,
      moveZ: tz,
      action: 'pass',
      targetX: tx,
      targetZ: tz,
    };
  }

  const distBallToGoal = Math.abs(ball.x - defendGoalX);
  const halfGoalW = GAME_CONFIG.field.goalWidth * 0.5 - 0.55;

  // 若球滚入小禁区且无主，出击解围
  if (!ball.ownerId && distBallToGoal < GAME_CONFIG.ai.gkMaxRoamX && Math.abs(ball.z) < halfGoalW + 2.5) {
    const dx = ball.x - self.x;
    const dz = ball.z - self.z;
    const dist = Math.hypot(dx, dz);
    return {
      type: 'ai_action',
      moveX: dx,
      moveZ: dz,
      action: dist < 2.1 && self.tackleReady ? 'tackle' : self.sprintReady && dist > 3 ? 'sprint' : 'none',
      targetX: dx,
      targetZ: dz,
    };
  }

  // 根据球速预测球到达门线时的 Z 位置进行横向扑救移动
  let targetZ = ball.z;
  const movingTowardGoal = (ball.vx * defendSign) > 1.0;
  if (movingTowardGoal) {
    const tToGoal = Math.min(1.2, Math.abs((homeX - ball.x) / ball.vx));
    targetZ = ball.z + ball.vz * tToGoal;
  }
  targetZ = Math.max(-halfGoalW, Math.min(halfGoalW, targetZ));

  // 球越近，门将稍微前移封堵射门角度
  const advance = distBallToGoal < 14 ? 1.4 : 0;
  const targetX = homeX - defendSign * advance;
  const dx = targetX - self.x;
  const dz = targetZ - self.z;
  const moveMag = Math.hypot(dx, dz);

  return {
    type: 'ai_action',
    moveX: moveMag > 0.2 ? dx : 0,
    moveZ: moveMag > 0.2 ? dz : 0,
    action: movingTowardGoal && Math.abs(dz) > 1.4 && self.sprintReady ? 'sprint' : 'none',
  };
}

function decidePenalty(obs: AiObservation): AiActionMessage {
  const { self, ball, attackGoalX, defendGoalX } = obs;
  if (self.role === 'goalkeeper') {
    const defendSign = defendGoalX < 0 ? -1 : 1;
    const homeX = defendGoalX - defendSign * 0.9;
    const halfW = GAME_CONFIG.field.goalWidth * 0.44;
    // 扑点前先做心理预判选边，球飞出一段距离后再做反应扑救（更真实且避免 100% 必扑）
    const guessSeed = Math.sin(obs.tick * 0.031 + (self.team === 'red' ? 1.7 : 4.3));
    let targetZ = (guessSeed >= 0 ? 1 : -1) * 1.85;
    const ballMovedFromSpot = Math.abs(ball.x - (defendGoalX - defendSign * 7.2)) > 1.8;
    if (Math.abs(ball.vx) > 3 && ballMovedFromSpot) {
      const t = Math.min(0.8, Math.abs((homeX - ball.x) / ball.vx));
      targetZ = Math.max(-halfW, Math.min(halfW, ball.z + ball.vz * t));
    }
    return {
      type: 'ai_action',
      moveX: homeX - self.x,
      moveZ: targetZ - self.z,
      action: ballMovedFromSpot && Math.abs(ball.vx) > 3 && self.sprintReady ? 'sprint' : 'none',
    };
  }

  if (self.hasBall || Math.hypot(ball.x - self.x, ball.z - self.z) < 2.2) {
    // 基于 tick、队伍与比分组合选角，确保双方不会完全镜像锁死
    const mix = Math.sin(
      obs.tick * 0.73 + (self.team === 'red' ? 0.9 : 2.6) + obs.score.red * 1.3 + obs.score.blue * 2.1,
    );
    const corner = mix >= 0 ? 1 : -1;
    const aimZ = corner * (GAME_CONFIG.field.goalWidth * 0.41);
    return {
      type: 'ai_action',
      moveX: attackGoalX - self.x,
      moveZ: aimZ - self.z,
      action: 'shoot',
      charge: 0.88,
      targetX: attackGoalX - self.x,
      targetZ: aimZ - self.z,
    };
  }

  return {
    type: 'ai_action',
    moveX: ball.x - self.x,
    moveZ: ball.z - self.z,
    action: 'none',
  };
}

function findNearest<T extends { x: number; z: number }>(
  x: number,
  z: number,
  list: T[],
): { entity: T; dist: number } | null {
  let best: { entity: T; dist: number } | null = null;
  for (const entity of list) {
    const dist = Math.hypot(entity.x - x, entity.z - z);
    if (!best || dist < best.dist) best = { entity, dist };
  }
  return best;
}

function clampFieldX(x: number): number {
  const half = GAME_CONFIG.field.length * 0.5 - 1;
  return Math.max(-half, Math.min(half, x));
}

function clampFieldZ(z: number): number {
  const half = GAME_CONFIG.field.width * 0.5 - 1;
  return Math.max(-half, Math.min(half, z));
}
