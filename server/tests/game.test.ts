import { describe, expect, test } from 'bun:test';
import { GAME_CONFIG } from '@lan-soccer/shared/config';
import type { AiObservation, RoomConfig, ServerMessage } from '@lan-soccer/shared/protocol';
import { stepPlayerKinematics } from '@lan-soccer/shared/physicsMath';
import { computeAiDecision } from '@lan-soccer/shared/aiLogic';
import { FIELD_GEOM, performKick, performTackle, stepPhysicsWorld, type PhysicsWorld } from '../src/physics';
import {
  createMatchState,
  startMatchFlow,
  stepMatch,
  submitPlayerInput,
} from '../src/match';
import { validateExternalAiAction } from '../src/aiBridge';
import { startSoccerServer } from '../src/index';

const BASE_ROOM_CONFIG: RoomConfig = {
  name: 'Test Pitch',
  mode: '1v1',
  durationSec: 120,
  allowOvertime: true,
  allowPenalty: true,
  isSinglePlayer: false,
};

function waitForMessage(
  ws: WebSocket,
  predicate: (msg: ServerMessage) => boolean,
  timeoutMs = 4000,
): Promise<ServerMessage> {
  const { promise, resolve, reject } = Promise.withResolvers<ServerMessage>();
  const signal = AbortSignal.timeout(timeoutMs);
  const onAbort = () => {
    ws.removeEventListener('message', onMsg);
    reject(new Error(`Timed out after ${timeoutMs}ms waiting for WS message`));
  };
  const onMsg = (ev: MessageEvent) => {
    const parsed = JSON.parse(String(ev.data)) as ServerMessage;
    if (predicate(parsed)) {
      signal.removeEventListener('abort', onAbort);
      ws.removeEventListener('message', onMsg);
      resolve(parsed);
    }
  };
  signal.addEventListener('abort', onAbort, { once: true });
  ws.addEventListener('message', onMsg);
  return promise;
}

function waitForClose(ws: WebSocket): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  if (ws.readyState === WebSocket.CLOSED) {
    resolve();
    return promise;
  }
  ws.addEventListener('close', () => resolve(), { once: true });
  return promise;
}

describe('Physics & Kinematics', () => {
  test('stepPlayerKinematics accelerates, sprints with cooldown, and clamps field bounds', () => {
    const p = {
      role: 'striker' as const,
      x: 0,
      z: 0,
      vx: 0,
      vz: 0,
      facing: 0,
      hasBall: false,
      sprintTimer: 0,
      sprintCooldown: 0,
      tackleTimer: 0,
      tackleCooldown: 0,
      stunTimer: 0,
    };

    stepPlayerKinematics(p, { moveX: 1, moveZ: 0, sprint: true }, 1 / 60);
    expect(p.sprintTimer).toBeGreaterThan(0);
    expect(p.sprintCooldown).toBeGreaterThan(0);
    expect(p.vx).toBeGreaterThan(0);

    // 持续向 +X 奔跑应被限制在球场边界缓冲区内
    for (let i = 0; i < 600; i++) {
      stepPlayerKinematics(p, { moveX: 1, moveZ: 0, sprint: false }, 1 / 60);
    }
    const maxX = GAME_CONFIG.field.length * 0.5 + GAME_CONFIG.field.boundaryPadding;
    expect(p.x).toBeLessThanOrEqual(maxX + 1e-6);
    expect(p.x).toBeGreaterThan(maxX - 0.1);
  });

  test('ball shooting into +X goal scores for red and respects goalpost bounce', () => {
    const match = createMatchState(BASE_ROOM_CONFIG);
    startMatchFlow(match);
    match.phase = 'playing';

    // 将红队前锋放在禁区前沿持球瞄准空门中央，把蓝队门将移开
    const redStriker = match.players.find((p) => p.id === 'red_0')!;
    const blueGk = match.players.find((p) => p.id === 'blue_1')!;
    blueGk.z = 10;
    redStriker.x = 14;
    redStriker.z = 0;
    redStriker.facing = 0;
    match.ball.x = 15;
    match.ball.z = 0;
    match.ball.ownerId = redStriker.id;
    redStriker.hasBall = true;

    const scoredTeams: string[] = [];
    const world: PhysicsWorld = {
      ball: match.ball,
      players: match.players,
      kickImmunity: match.kickImmunity,
      callbacks: {
        onGoalScored: (team) => {
          scoredTeams.push(team);
        },
      },
    };

    const kicked = performKick(world, redStriker, 'shoot', 0.9, 1, 0);
    expect(kicked).toBe(true);
    expect(match.ball.ownerId).toBeNull();

    for (let i = 0; i < 60 && scoredTeams.length === 0; i++) {
      stepPhysicsWorld(world, 1 / 60);
    }
    expect(scoredTeams[0]).toBe('red');
  });

  test('super shot consumes full superMeter and activates superShot flag', () => {
    const match = createMatchState(BASE_ROOM_CONFIG);
    const striker = match.players.find((p) => p.id === 'red_0')!;
    match.ball.ownerId = striker.id;
    striker.superMeter = 50;

    const world: PhysicsWorld = {
      ball: match.ball,
      players: match.players,
      kickImmunity: match.kickImmunity,
      callbacks: {},
    };

    expect(performKick(world, striker, 'super_shot', 1)).toBe(false);
    striker.superMeter = GAME_CONFIG.actions.superMax;
    expect(performKick(world, striker, 'super_shot', 1, 1, 0.2)).toBe(true);
    expect(striker.superMeter).toBe(0);
    expect(match.ball.isSuperShot).toBe(true);
    expect(Math.hypot(match.ball.vx, match.ball.vz)).toBeCloseTo(
      GAME_CONFIG.actions.superShotSpeed,
      1,
    );
  });

  test('tackle steals possession and stuns victim', () => {
    const match = createMatchState(BASE_ROOM_CONFIG);
    const red = match.players.find((p) => p.id === 'red_0')!;
    const blue = match.players.find((p) => p.id === 'blue_0')!;
    red.x = 0;
    red.z = 0;
    red.facing = 0;
    blue.x = 1.2;
    blue.z = 0;
    match.ball.ownerId = blue.id;
    blue.hasBall = true;

    let stolen = false;
    const world: PhysicsWorld = {
      ball: match.ball,
      players: match.players,
      kickImmunity: match.kickImmunity,
      callbacks: {
        onTackle: (_a, _v, ok) => {
          stolen = ok;
        },
      },
    };

    expect(performTackle(world, red)).toBe(true);
    expect(stolen).toBe(true);
    expect(match.ball.ownerId).toBe(red.id);
    expect(blue.stunTimer).toBeGreaterThan(0);
  });

  test('goalkeeper blocks fast shot aimed straight at keeper', () => {
    const match = createMatchState(BASE_ROOM_CONFIG);
    const gk = match.players.find((p) => p.id === 'blue_1')!;
    gk.x = FIELD_GEOM.halfLength - 1.5;
    gk.z = 0;
    match.ball.x = gk.x - 1.8;
    match.ball.y = 0.8;
    match.ball.z = 0;
    match.ball.vx = 24;
    match.ball.vy = 0;
    match.ball.vz = 0;

    const savedByList: string[] = [];
    const world: PhysicsWorld = {
      ball: match.ball,
      players: match.players,
      kickImmunity: match.kickImmunity,
      callbacks: {
        onBallTaken: (pid) => {
          savedByList.push(pid);
        },
      },
    };

    for (let i = 0; i < 15 && savedByList.length === 0; i++) {
      stepPhysicsWorld(world, 1 / 60);
    }
    expect(savedByList[0]).toBe(gk.id);
    expect(match.ball.vx).toBeLessThan(0);
  });
});

describe('Match State Machine & AI Validation', () => {
  test('match transitions through countdown, playing, halftime, overtime, and penalty shootout', () => {
    const match = createMatchState({
      ...BASE_ROOM_CONFIG,
      durationSec: 60,
      allowOvertime: true,
      allowPenalty: true,
    });
    startMatchFlow(match);
    expect(match.phase).toBe('countdown');

    // 推进倒计时进入 playing
    for (let i = 0; i < 200; i++) stepMatch(match, 'RM_TEST', 1 / 60);
    expect(match.phase).toBe('playing');

    // 模拟接近半场时间触发中场休息
    match.matchTimeRemaining = 30.05;
    for (let i = 0; i < 10; i++) stepMatch(match, 'RM_TEST', 1 / 60);
    expect(match.phase).toBe('halftime');

    // 推进中场结束回到下半场
    for (let i = 0; i < 300; i++) stepMatch(match, 'RM_TEST', 1 / 60);
    expect(match.half).toBe(2);
    expect(match.phase).toBe('playing');

    // 平局时间耗尽 -> 加时赛
    match.score.red = 1;
    match.score.blue = 1;
    match.matchTimeRemaining = 0.02;
    stepMatch(match, 'RM_TEST', 1 / 60);
    stepMatch(match, 'RM_TEST', 1 / 60);
    expect(match.phase).toBe('overtime');

    // 加时依然平局 -> 点球大战
    match.matchTimeRemaining = 0.02;
    stepMatch(match, 'RM_TEST', 1 / 60);
    stepMatch(match, 'RM_TEST', 1 / 60);
    expect(match.phase).toBe('penalty');
    expect(match.penalty).not.toBeNull();

    // 推进点球大战直到内置 AI 完成全部罚球并结束比赛
    for (let i = 0; i < 3600 && match.phase !== 'finished'; i++) {
      stepMatch(match, 'RM_TEST', 1 / 60);
    }
    expect(match.phase).toBe('finished');
  });

  test('external AI validator enforces rate limit, action whitelist, and axis clamping', () => {
    const ok = validateExternalAiAction(
      { type: 'ai_action', moveX: 5, moveZ: 0, action: 'shoot', charge: 1.5 },
      1000,
      0,
      1,
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.input.moveX).toBeCloseTo(1, 4);
      expect(ok.input.chargeRatio).toBe(1);
    }

    const tooFast = validateExternalAiAction(
      { type: 'ai_action', moveX: 1, moveZ: 0, action: 'none' },
      1005,
      1000,
      2,
    );
    expect(tooFast.ok).toBe(false);
    if (!tooFast.ok) expect(tooFast.code).toBe('RATE_LIMITED');

    const badAction = validateExternalAiAction(
      { type: 'ai_action', moveX: 0, moveZ: 0, action: 'teleport' as unknown as 'none' },
      1100,
      1000,
      3,
    );
    expect(badAction.ok).toBe(false);
    if (!badAction.ok) expect(badAction.code).toBe('INVALID_ACTION');
  });

  test('human input moves controlled player during playing phase', () => {
    const match = createMatchState(BASE_ROOM_CONFIG);
    startMatchFlow(match);
    match.phase = 'playing';
    const red0 = match.players.find((p) => p.id === 'red_0')!;
    red0.controller = 'human';
    const startX = red0.x;

    for (let i = 0; i < 20; i++) {
      submitPlayerInput(match, red0.id, {
        seq: i + 1,
        moveX: 1,
        moveZ: 0,
        sprint: false,
        chargeRatio: 0,
        action: 'none',
      });
      stepMatch(match, 'RM_TEST', 1 / 60);
    }
    expect(red0.x).toBeGreaterThan(startX + 1.0);
  });
});

describe('WebSocket Multiplayer, Reconnect & External AI E2E', () => {
  test('human room + external AI join, action control, reconnect, and AI disconnect fallback', async () => {
    const srv = startSoccerServer({ port: 0, enableLanBroadcast: false });
    const baseHttp = `http://127.0.0.1:${srv.port}`;
    const wsUrl = `ws://127.0.0.1:${srv.port}/ws`;

    try {
      // 1. 验证 HTTP /api/info
      const infoRes = await fetch(`${baseHttp}/api/info`);
      expect(infoRes.status).toBe(200);
      const infoJson = (await infoRes.json()) as { service: string; port: number };
      expect(infoJson.service).toBe('lan-soccer-3d');
      expect(infoJson.port).toBe(srv.port);

      // 2. 人类客户端建房（红队）
      const humanWs = new WebSocket(wsUrl);
      const welcome = await waitForMessage(humanWs, (m) => m.type === 'welcome');
      expect(welcome.type).toBe('welcome');

      humanWs.send(
        JSON.stringify({
          type: 'create_room',
          nickname: 'StrikerA',
          config: { name: 'Pitch Pulse Cup', mode: '1v1', durationSec: 90 },
        }),
      );
      const joined = await waitForMessage(humanWs, (m) => m.type === 'room_joined');
      expect(joined.type).toBe('room_joined');
      if (joined.type !== 'room_joined') throw new Error('expected room_joined');
      const { roomId, reconnectToken } = joined;

      // 3. 外部 AI 接入蓝队 0 号前锋槽位
      const aiWs = new WebSocket(wsUrl);
      await waitForMessage(aiWs, (m) => m.type === 'welcome');
      aiWs.send(
        JSON.stringify({
          type: 'join_as_ai',
          roomId,
          team: 'blue',
          slot: 0,
          name: 'TestBot',
        }),
      );
      const aiJoined = await waitForMessage(aiWs, (m) => m.type === 'ai_joined');
      expect(aiJoined.type).toBe('ai_joined');
      if (aiJoined.type === 'ai_joined') {
        expect(aiJoined.playerId).toBe('blue_0');
      }

      // 4. 房主开球，AI 接收 ai_observation 并回复 ai_action
      humanWs.send(JSON.stringify({ type: 'start_match' }));
      const obsMsg = await waitForMessage(
        aiWs,
        (m) => m.type === 'ai_observation' && m.phase === 'countdown',
      );
      expect(obsMsg.type).toBe('ai_observation');

      const decision = computeAiDecision(obsMsg as AiObservation);
      aiWs.send(JSON.stringify(decision));

      // 5. 人类输入应被服务端确认 ackSeqs
      humanWs.send(
        JSON.stringify({
          type: 'player_input',
          input: {
            seq: 42,
            moveX: 1,
            moveZ: 0,
            sprint: false,
            chargeRatio: 0,
            action: 'none',
          },
        }),
      );
      const stateMsg = await waitForMessage(
        humanWs,
        (m) =>
          (m.type === 'state_snapshot' || m.type === 'state_delta') &&
          Object.values(
            m.type === 'state_snapshot' ? m.snapshot.ackSeqs : m.delta.ackSeqs,
          ).includes(42),
      );
      expect(stateMsg.type === 'state_snapshot' || stateMsg.type === 'state_delta').toBe(true);

      // 6. 人类断线后通过 reconnectToken 重连恢复控制
      const closedPromise = waitForClose(humanWs);
      humanWs.close();
      await closedPromise;

      const reWs = new WebSocket(wsUrl);
      await waitForMessage(reWs, (m) => m.type === 'welcome');
      reWs.send(JSON.stringify({ type: 'reconnect', roomId, reconnectToken }));
      const reJoined = await waitForMessage(reWs, (m) => m.type === 'room_joined');
      expect(reJoined.type).toBe('room_joined');
      if (reJoined.type === 'room_joined') {
        expect(reJoined.roomId).toBe(roomId);
        expect(reJoined.controlledPlayerId).toBe('red_0');
      }

      // 7. 外部 AI 断线后，蓝队 0 号槽位自动回退到内置 AI (bot)
      aiWs.close();
      const fallbackMsg = await waitForMessage(
        reWs,
        (m) =>
          (m.type === 'state_snapshot' &&
            m.snapshot.players.some((p) => p.id === 'blue_0' && p.controller === 'bot')) ||
          (m.type === 'state_delta' &&
            m.delta.players.some((p) => p.id === 'blue_0' && p.controller === 'bot')),
      );
      expect(fallbackMsg.type === 'state_snapshot' || fallbackMsg.type === 'state_delta').toBe(true);

      reWs.close();
    } finally {
      srv.stop();
    }
  });
});
