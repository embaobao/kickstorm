import { describe, expect, test } from 'bun:test';
import { GAME_CONFIG } from '@lan-soccer/shared/config';
import type { ActionKind, PlayerState } from '@lan-soccer/shared/protocol';
import {
  createMatchState,
  startMatchFlow,
  stepMatch,
  submitPlayerInput,
  type MatchState,
} from '../src/match';

const DT = 1 / GAME_CONFIG.network.physicsHz;
const ROOM_ID = 'RM_CHARGE';
const CONFIG = {
  name: 'Charge Parity',
  mode: '1v1',
  durationSec: 60,
  allowOvertime: false,
  allowPenalty: false,
  isSinglePlayer: false,
} as const;

/**
 * 红队前锋独自持球。其余球员必须设为 human 并挪远：
 * 留为默认 bot 时内置 AI 每隔 decisionIntervalTicks 会改写持球者输入，蓄力被打断。
 */
function soloStrikerWithBall(): { match: MatchState; striker: PlayerState } {
  const match = createMatchState(CONFIG);
  startMatchFlow(match);
  match.phase = 'playing';
  const striker = match.players.find((p) => p.id === 'red_0')!;
  striker.controller = 'human';
  for (const other of match.players) {
    if (other.id === striker.id) continue;
    other.controller = 'human';
    other.ownerId = null;
    other.x = other.team === 'blue' ? 20 : -20;
    other.z = 12;
  }
  striker.x = 0;
  striker.z = 0;
  striker.facing = 0;
  match.ball.x = 0.5;
  match.ball.z = 0;
  match.ball.ownerId = striker.id;
  striker.hasBall = true;
  return { match, striker };
}

function submit(
  match: MatchState,
  striker: PlayerState,
  seq: number,
  action: ActionKind,
): void {
  submitPlayerInput(match, striker.id, {
    seq,
    moveX: 0,
    moveZ: 0,
    sprint: false,
    chargeRatio: 1,
    action,
  });
}

describe('Server-authoritative shot charge (human / Agent parity)', () => {
  const { shotMinSpeed, shotMaxSpeed, shotMaxChargeSec } = GAME_CONFIG.actions;
  const fullChargeFrames = Math.round(shotMaxChargeSec * GAME_CONFIG.network.physicsHz);

  test('full power needs shotMaxChargeSec of held charge, then launches at full speed', () => {
    const { match, striker } = soloStrikerWithBall();
    let fullAtFrame = -1;
    for (let frame = 1; frame <= fullChargeFrames + 10 && fullAtFrame < 0; frame++) {
      submit(match, striker, frame, 'none');
      stepMatch(match, ROOM_ID, DT);
      if (striker.chargeRatio >= 1) fullAtFrame = frame;
    }
    expect(fullAtFrame).toBe(fullChargeFrames);

    submit(match, striker, 999, 'shoot');
    stepMatch(match, ROOM_ID, DT);
    expect(Math.hypot(match.ball.vx, match.ball.vz)).toBeGreaterThan(shotMaxSpeed * 0.95);
  });

  test('an uncharged shot is clamped, so a one-frame full-power request cannot launch at full speed', () => {
    const { match, striker } = soloStrikerWithBall();
    submit(match, striker, 1, 'shoot');
    stepMatch(match, ROOM_ID, DT);
    const speed = Math.hypot(match.ball.vx, match.ball.vz);
    expect(match.ball.ownerId).toBeNull();
    // 钳到 0.35 蓄力后出球，经一帧草地阻尼仍高于下限、远低于满力
    expect(speed).toBeGreaterThan(shotMinSpeed);
    expect(speed).toBeLessThan(shotMinSpeed + 0.4 * (shotMaxSpeed - shotMinSpeed));
  });
});
