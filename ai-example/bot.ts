/**
 * 外部 AI 示例客户端（TypeScript / Bun 版）
 *
 * 用法示例：
 *   bun run ai:ts -- --url=ws://127.0.0.1:3001/ws --room=RM_XXXX --team=blue --slot=0 --name=StarBot
 *
 * 若省略 --room，脚本会自动请求 /api/rooms 并接入第一个可用房间（若无房间则自动创建并开赛）。
 */
import type { TeamId } from '@lan-soccer/shared/config';
import type { AiObservation, ServerMessage } from '@lan-soccer/shared/protocol';
import { computeAiDecision } from '@lan-soccer/shared/aiLogic';

interface CliArgs {
  url: string;
  room: string;
  team: TeamId;
  slot: number;
  name: string;
  autoCreate: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const map: Record<string, string> = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq === -1) {
      map[arg.slice(2)] = 'true';
    } else {
      map[arg.slice(2, eq)] = arg.slice(eq + 1);
    }
  }
  const team: TeamId = map.team === 'red' ? 'red' : 'blue';
  const slot = Number.isFinite(Number(map.slot)) ? Number(map.slot) : 0;
  return {
    url: map.url || 'ws://127.0.0.1:3001/ws',
    room: map.room || '',
    team,
    slot,
    name: map.name || `TS-Bot-${team.toUpperCase()}${slot}`,
    autoCreate: map['auto-create'] === 'true',
  };
}

function wsToHttpBase(wsUrl: string): string {
  return wsUrl
    .replace(/^wss:/, 'https:')
    .replace(/^ws:/, 'http:')
    .replace(/\/ws\/?$/, '');
}

async function resolveTargetRoom(args: CliArgs): Promise<string> {
  if (args.room) return args.room;
  const base = wsToHttpBase(args.url);
  const res = await fetch(`${base}/api/rooms`);
  if (res.ok) {
    const data = (await res.json()) as { rooms: Array<{ roomId: string; isSinglePlayer: boolean }> };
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

  console.log(`[AI] 正在连接 ${args.url} -> 房间 ${roomId} (${args.team} #${args.slot})...`);
  const ws = new WebSocket(args.url);
  let lastLogTick = -100;
  let lastActionMs = 0;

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
    // 遵守服务端 30Hz 上限，留足网络抖动余量（25Hz）
    if (now - lastActionMs < 40) return;
    lastActionMs = now;

    const action = computeAiDecision(obs);
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(action));
    }

    if (obs.tick - lastLogTick >= 180) {
      lastLogTick = obs.tick;
      console.log(
        `[AI ${args.name}] phase=${obs.phase} time=${obs.matchTimeRemaining.toFixed(1)}s score=${obs.score.red}:${obs.score.blue} pos=(${obs.self.x.toFixed(1)},${obs.self.z.toFixed(1)}) ball=(${obs.ball.x.toFixed(1)},${obs.ball.z.toFixed(1)}) act=${action.action}`,
      );
    }
  }
}

void main();
