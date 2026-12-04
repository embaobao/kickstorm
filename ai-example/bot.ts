/**
 * 外部 AI 示例客户端（TypeScript / Bun 版）
 * 支持与人类同等的 60Hz 极速观测/控制、并发冲刺、实时动作反馈 (ai_action_feedback)
 * 以及响应界面教练实时下发的战术指令 (agent_coach_order)。
 *
 * 用法示例：
 *   bun run ai:ts -- --url=ws://127.0.0.1:3001/ws --room=RM_XXXX --team=blue --slot=0 --name=StarBot --hz=60
 */
import type { TeamId } from '@lan-soccer/shared/config';
import type {
  AgentTacticalStyle,
  AiActionMessage,
  AiObservation,
  ServerMessage,
} from '@lan-soccer/shared/protocol';
import { computeAiDecision } from '@lan-soccer/shared/aiLogic';

interface CliArgs {
  url: string;
  room: string;
  team: TeamId;
  slot: number;
  name: string;
  hz: 30 | 60;
  style: AgentTacticalStyle;
  autoCreate: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const map: Record<string, string> = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq === -1) map[arg.slice(2)] = 'true';
    else map[arg.slice(2, eq)] = arg.slice(eq + 1);
  }
  const team: TeamId = map.team === 'red' ? 'red' : 'blue';
  const slot = Number.isFinite(Number(map.slot)) ? Number(map.slot) : 0;
  const hz: 30 | 60 = map.hz === '30' ? 30 : 60;
  const validStyles = new Set<AgentTacticalStyle>([
    'balanced',
    'attack',
    'defend',
    'press',
    'pass_and_move',
  ]);
  const style: AgentTacticalStyle =
    map.style && validStyles.has(map.style as AgentTacticalStyle)
      ? (map.style as AgentTacticalStyle)
      : 'balanced';
  return {
    url: map.url || 'ws://127.0.0.1:3001/ws',
    room: map.room || '',
    team,
    slot,
    name: map.name || `TS-Bot-${team.toUpperCase()}${slot}`,
    hz,
    style,
    autoCreate: map['auto-create'] === 'true',
  };
}

function wsToHttpBase(wsUrl: string): string {
  return wsUrl.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:').replace(/\/ws\/?$/, '');
}

async function resolveTargetRoom(args: CliArgs): Promise<string> {
  if (args.room) return args.room;
  const base = wsToHttpBase(args.url);
  const res = await fetch(`${base}/api/rooms`);
  if (res.ok) {
    const data = (await res.json()) as {
      rooms: Array<{ roomId: string; isSinglePlayer: boolean }>;
    };
    const candidate = data.rooms.find((r) => !r.isSinglePlayer) ?? data.rooms[0];
    if (candidate) {
      console.log(`[AI] 自动发现房间: ${candidate.roomId}`);
      return candidate.roomId;
    }
  }

  if (args.autoCreate) {
    const createRes = await fetch(`${base}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'AI 竞技场', mode: '1v1', durationSec: 120, autoStart: true }),
    });
    if (createRes.ok) {
      const created = (await createRes.json()) as { room: { roomId: string } };
      console.log(`[AI] 未找到已有房间，已自动创建并开赛: ${created.room.roomId}`);
      return created.room.roomId;
    }
  }

  throw new Error('未指定 --room 且服务端当前没有可加入的房间（可先在浏览器建房或传 --auto-create）');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const roomId = await resolveTargetRoom(args);

  console.log(
    `[AI] 正在连接 ${args.url} -> 房间 ${roomId} (${args.team} #${args.slot}, 与人类同权 30Hz 公平观测)...`,
  );
  const ws = new WebSocket(args.url);
  let activeStyle: AgentTacticalStyle = args.style;
  let pendingImmediate: AiActionMessage['action'] | null = null;
  let pendingCoachNote = '';
  let lastLogTick = -180;
  let lastActionMs = 0;
  let seq = 0;
  const minIntervalMs = 20;

  ws.onopen = () => {
    ws.send(
      JSON.stringify({
        type: 'join_as_ai',
        roomId,
        team: args.team,
        slot: args.slot,
        name: args.name,
      }),
    );
  };

  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data)) as ServerMessage;
    if (msg.type === 'ai_joined') {
      console.log(
        `[AI] 成功接管 ${msg.playerId} (${msg.role}) @ 房间 ${msg.roomId}，观测频率 ${msg.tickRateHz}Hz`,
      );
      return;
    }
    if (msg.type === 'agent_coach_order') {
      if (msg.style) activeStyle = msg.style;
      if (msg.immediateAction) pendingImmediate = msg.immediateAction;
      pendingCoachNote = `[执行${msg.from}指令] ${msg.directive}`;
      console.log(`[AI] 收到实时教练策略: style=${activeStyle} immediate=${msg.immediateAction ?? '-'} (${msg.directive})`);
      return;
    }
    if (msg.type === 'ai_action_feedback') {
      if (msg.outcome !== 'moved' && msg.outcome !== 'executed') {
        console.log(
          `[AI 反馈 #${msg.seq ?? '-'}] outcome=${msg.outcome} ${msg.detail ?? ''} ball=(${msg.ball.x.toFixed(1)},${msg.ball.z.toFixed(1)})`,
        );
      }
      return;
    }
    if (msg.type === 'error') {
      console.error(`[AI] 服务端错误 [${msg.code}]: ${msg.message}`);
      return;
    }
    if (msg.type === 'room_left') {
      console.log(`[AI] 已离开房间: ${msg.reason ?? ''}`);
      ws.close();
      return;
    }
    if (msg.type === 'ai_observation') {
      handleObservation(ws, msg);
    }
  };

  ws.onclose = () => {
    console.log('[AI] WebSocket 连接已关闭');
  };

  ws.onerror = (err) => {
    console.error('[AI] 连接出错:', err);
  };

  function handleObservation(socket: WebSocket, obs: AiObservation): void {
    const now = Date.now();
    if (now - lastActionMs < minIntervalMs) return;
    lastActionMs = now;

    const decision = computeAiDecision(obs, activeStyle);
    const payload: AiActionMessage = {
      ...decision,
      seq: ++seq,
      sprint: decision.action === 'sprint' || (obs.self.sprintReady && Math.hypot(obs.ball.x - obs.self.x, obs.ball.z - obs.self.z) > 6.5),
    };

    if (pendingImmediate) {
      payload.action = pendingImmediate;
      payload.thought = pendingCoachNote || `执行教练指令 ${pendingImmediate}`;
      if (pendingImmediate === 'shoot' || pendingImmediate === 'super_shot') {
        payload.charge = 0.85;
        payload.targetX = obs.attackGoalX - obs.self.x;
        payload.targetZ = -obs.self.z * 0.4;
      }
      pendingImmediate = null;
      pendingCoachNote = '';
    } else if (pendingCoachNote) {
      payload.thought = pendingCoachNote;
      pendingCoachNote = '';
    }

    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload));
    }

    if (obs.tick - lastLogTick >= 180) {
      lastLogTick = obs.tick;
      console.log(
        `[AI ${args.name}] style=${activeStyle} phase=${obs.phase} time=${obs.matchTimeRemaining.toFixed(1)}s score=${obs.score.red}:${obs.score.blue} pos=(${obs.self.x.toFixed(1)},${obs.self.z.toFixed(1)}) act=${payload.action}`,
      );
    }
  }
}

void main();
