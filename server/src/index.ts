import path from 'node:path';
import fs from 'node:fs';
import { GAME_CONFIG } from '@lan-soccer/shared/config';
import type { ClientMessage, RoomConfig } from '@lan-soccer/shared/protocol';
import { RoomManager } from './roomManager';
import { getLocalLanAddresses, startLanDiscovery } from './lanDiscovery';

interface WsData {
  clientId: string;
}

export interface RunningSoccerServer {
  port: number;
  roomManager: RoomManager;
  stop: () => void;
}

function parseClientMessage(raw: string): ClientMessage | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || !('type' in parsed)) return null;
    if (typeof parsed.type !== 'string') return null;
    // 消息结构通过 type 辨识；数值边界校验由各 handler 及 aiBridge 承担
    return parsed as unknown as ClientMessage;
  } catch {
    return null;
  }
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

/**
 * 启动局域网 3D 足球服务端（HTTP + WebSocket + UDP 发现）。
 * 支持通过参数覆盖端口与广播开关，方便集成测试并行启动。
 */
export function startSoccerServer(options?: {
  port?: number;
  enableLanBroadcast?: boolean;
  clientDistDir?: string;
}): RunningSoccerServer {
  const port = options?.port ?? Number(process.env.PORT || GAME_CONFIG.network.defaultServerPort);
  const enableLan = options?.enableLanBroadcast ?? true;
  const distDir =
    options?.clientDistDir ?? path.resolve(import.meta.dir, '../../client/dist');

  const roomManager = new RoomManager();
  roomManager.startLoop();

  let clientCounter = 1;

  const server = Bun.serve<WsData>({
    port,
    hostname: '0.0.0.0',
    fetch(req, srv) {
      const url = new URL(req.url);

      if (req.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      // WebSocket 握手入口：同时兼容 /ws 与根路径升级
      if (url.pathname === '/ws' || req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        const clientId = `C${clientCounter++}_${Math.random().toString(36).slice(2, 6)}`;
        const upgraded = srv.upgrade(req, { data: { clientId } });
        if (upgraded) return undefined;
        return new Response('WebSocket upgrade failed', { status: 400 });
      }

      if (url.pathname === '/api/info') {
        const lanIps = getLocalLanAddresses();
        return Response.json(
          {
            service: 'lan-soccer-3d',
            port: srv.port,
            lanIps,
            wsUrls: lanIps.map((ip) => `ws://${ip}:${srv.port}/ws`),
            roomCount: roomManager.getRoomCount(),
            physicsHz: GAME_CONFIG.network.physicsHz,
            broadcastHz: GAME_CONFIG.network.broadcastHz,
          },
          { headers: CORS_HEADERS },
        );
      }

      if (url.pathname === '/api/rooms' && req.method === 'GET') {
        return Response.json({ rooms: roomManager.listRooms() }, { headers: CORS_HEADERS });
      }

      if (url.pathname === '/api/rooms' && req.method === 'POST') {
        return req
          .json()
          .then((body: unknown) => {
            const payload =
              typeof body === 'object' && body !== null
                ? (body as Record<string, unknown>)
                : {};
            const autoStart = payload.autoStart === true;
            const cfg: Partial<RoomConfig> = {
              name: typeof payload.name === 'string' ? payload.name : undefined,
              mode: payload.mode === '2v2' ? '2v2' : '1v1',
              durationSec: typeof payload.durationSec === 'number' ? payload.durationSec : undefined,
              allowOvertime: typeof payload.allowOvertime === 'boolean' ? payload.allowOvertime : undefined,
              allowPenalty: typeof payload.allowPenalty === 'boolean' ? payload.allowPenalty : undefined,
              isSinglePlayer: false,
            };
            const room = roomManager.createHeadlessRoom(cfg, autoStart);
            if (!room) {
              return Response.json(
                { error: 'ROOM_LIMIT' },
                { status: 429, headers: CORS_HEADERS },
              );
            }
            return Response.json({ room }, { status: 201, headers: CORS_HEADERS });
          })
          .catch(() => Response.json({ error: 'INVALID_JSON' }, { status: 400, headers: CORS_HEADERS }));
      }

      // 生产构建静态资源托管（若已构建 client/dist，局域网设备可直接打开 http://<LAN_IP>:3001）
      if (fs.existsSync(distDir)) {
        const relPath = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
        const fullPath = path.resolve(distDir, relPath);
        const distPrefix = distDir.endsWith(path.sep) ? distDir : `${distDir}${path.sep}`;
        if (
          (fullPath === distDir || fullPath.startsWith(distPrefix)) &&
          fs.existsSync(fullPath) &&
          fs.statSync(fullPath).isFile()
        ) {
          return new Response(Bun.file(fullPath));
        }
        const indexHtml = path.join(distDir, 'index.html');
        if (fs.existsSync(indexHtml)) {
          return new Response(Bun.file(indexHtml));
        }
      }

      return Response.json(
        {
          service: 'lan-soccer-3d',
          status: 'ok',
          wsPath: '/ws',
          hint: 'Run `bun run dev` for Vite dev UI or `bun run build` to serve static client here.',
        },
        { headers: CORS_HEADERS },
      );
    },
    websocket: {
      maxPayloadLength: 16 * 1024,
      open(ws) {
        const clientId = ws.data.clientId;
        roomManager.registerClient({
          id: clientId,
          send(msg) {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify(msg));
            }
          },
        });
      },
      message(ws, raw) {
        const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
        const msg = parseClientMessage(text);
        if (!msg) {
          ws.send(JSON.stringify({ type: 'error', code: 'BAD_JSON', message: '消息必须为合法 JSON 且包含 type 字段' }));
          return;
        }
        roomManager.handleMessage(ws.data.clientId, msg);
      },
      close(ws) {
        roomManager.unregisterClient(ws.data.clientId);
      },
    },
  });

  const discovery = enableLan
    ? startLanDiscovery(server.port ?? port, () => roomManager.getRoomCount())
    : null;

  return {
    port: server.port ?? port,
    roomManager,
    stop() {
      discovery?.stop();
      roomManager.stopLoop();
      server.stop(true);
    },
  };
}

if (import.meta.main) {
  const running = startSoccerServer();
  const ips = getLocalLanAddresses();
  console.log(`\n⚽ LAN Soccer 3D Server 已启动（端口 ${running.port}）`);
  console.log(`   - 本机 WebSocket: ws://127.0.0.1:${running.port}/ws`);
  for (const ip of ips) {
    console.log(`   - 局域网 WebSocket: ws://${ip}:${running.port}/ws`);
    console.log(`   - 局域网访问页面（生产构建）: http://${ip}:${running.port}`);
  }
  console.log(`   - UDP 发现广播端口: ${GAME_CONFIG.network.lanDiscoveryPort}\n`);
}
