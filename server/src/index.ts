import path from 'node:path';
import fs from 'node:fs';
import { GAME_CONFIG } from '@lan-soccer/shared/config';
import type { ActionKind, AgentTacticalStyle, ClientMessage, RoomConfig } from '@lan-soccer/shared/protocol';
import { RoomManager } from './roomManager';
import { getLocalLanAddresses, startLanDiscovery } from './lanDiscovery';
import { readAgentSkillMarkdown, SoccerMcpHandler } from './mcpHandler';
import { loadAdminAuth } from './adminAuth';
import { buildFeedbackProtocolMarkdown, describeFairRules } from './agentProtocol';

interface WsData {
  clientId: string;
}

export interface RunningSoccerServer {
  port: number;
  roomManager: RoomManager;
  adminToken: string;
  /** true 表示令牌来自 KICKSTORM_ADMIN_TOKEN，false 表示本次启动随机生成 */
  adminConfigured: boolean;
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
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

/**
 * 启动局域网 3D 足球服务端（HTTP + WebSocket + UDP 发现）。
 * 支持通过参数覆盖端口与广播开关，方便集成测试并行启动。
 */
export function startSoccerServer(options?: {
  port?: number;
  enableLanBroadcast?: boolean;
  clientDistDir?: string;
  /** 固定超级管理员令牌（测试用）；默认读 KICKSTORM_ADMIN_TOKEN，未配置则每次启动随机生成 */
  adminToken?: string;
}): RunningSoccerServer {
  const port = options?.port ?? Number(process.env.PORT || GAME_CONFIG.network.defaultServerPort);
  const enableLan = options?.enableLanBroadcast ?? true;
  const distDir =
    options?.clientDistDir ?? path.resolve(import.meta.dir, '../../client/dist');

  const roomManager = new RoomManager();
  roomManager.startLoop();
  const admin = loadAdminAuth(options?.adminToken);
  const mcpHandler = new SoccerMcpHandler(roomManager, admin);

  let clientCounter = 1;

  const server = Bun.serve<WsData>({
    port,
    hostname: '0.0.0.0',
    fetch(req, srv) {
      const url = new URL(req.url);

      if (req.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      // 内置 Streamable HTTP MCP 服务入口（外部 Agent 直连 http://<HOST>:3001/mcp 即可接入）
      if (url.pathname === '/mcp') {
        return mcpHandler.handleHttpRequest(req, CORS_HEADERS);
      }

      // 对外 Agent Skill 文档直连入口（SKILL.md / llms.txt）
      if (
        (url.pathname === '/skill/SKILL.md' ||
          url.pathname === '/SKILL.md' ||
          url.pathname === '/llms.txt') &&
        req.method === 'GET'
      ) {
        return new Response(readAgentSkillMarkdown(url.origin), {
          headers: { ...CORS_HEADERS, 'Content-Type': 'text/markdown; charset=utf-8' },
        });
      }

      // WebSocket 握手入口：同时兼容 /ws 与根路径升级
      if (url.pathname === '/ws' || req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        const clientId = `C${clientCounter++}_${Math.random().toString(36).slice(2, 6)}`;
        const upgraded = srv.upgrade(req, { data: { clientId } });
        if (upgraded) return undefined;
        return new Response('WebSocket upgrade failed', { status: 400 });
      }

      // Agent 实时交互与反馈协议：按 GAME_CONFIG 实时生成，文档数值不会与物理引擎脱节
      if (url.pathname === '/feedback-protocol.md' && req.method === 'GET') {
        return new Response(buildFeedbackProtocolMarkdown(describeFairRules()), {
          headers: { ...CORS_HEADERS, 'Content-Type': 'text/markdown; charset=utf-8' },
        });
      }

      if (url.pathname === '/api/info') {
        const lanIps = getLocalLanAddresses();
        return Response.json(
          {
            service: 'lan-soccer-3d',
            port: srv.port,
            lanIps,
            wsUrls: lanIps.map((ip) => `ws://${ip}:${srv.port}/ws`),
            mcpUrls: lanIps.map((ip) => `http://${ip}:${srv.port}/mcp`),
            skillUrls: lanIps.map((ip) => `http://${ip}:${srv.port}/skill/SKILL.md`),
            feedbackProtocolUrls: lanIps.map((ip) => `http://${ip}:${srv.port}/feedback-protocol.md`),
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

      // 代理一键开局 REST 接口（支持 1v1/2v2 全槽位 Agent 编排与命名，直接返回分享/观战 URL）
      if (url.pathname === '/api/agent-match' && req.method === 'POST') {
        return req
          .json()
          .then((body: unknown) => {
            const p =
              typeof body === 'object' && body !== null
                ? (body as Record<string, unknown>)
                : {};
            const res = roomManager.setupAgentMatch({
              name: typeof p.name === 'string' ? p.name : undefined,
              mode: p.mode === '2v2' ? '2v2' : '1v1',
              durationSec: typeof p.durationSec === 'number' ? p.durationSec : 120,
              autoStart: p.autoStart !== false,
              roster: Array.isArray(p.roster) ? p.roster : undefined,
              slotRenames: Array.isArray(p.slotRenames) ? p.slotRenames : undefined,
            });
            if (!res.ok) {
              return Response.json(res, { status: 400, headers: CORS_HEADERS });
            }
            const lanIp = getLocalLanAddresses()[0] ?? '127.0.0.1';
            const encoded = encodeURIComponent(res.room.roomId);
            return Response.json(
              {
                ...res,
                inviteUrls: [
                  `http://${lanIp}:5173/?room=${encoded}`,
                  `http://${lanIp}:${srv.port}/?room=${encoded}`,
                ],
                watchUrls: [
                  `http://${lanIp}:5173/?room=${encoded}&spectate=1`,
                  `http://${lanIp}:${srv.port}/?room=${encoded}&spectate=1`,
                ],
                inviteApiUrl: `http://${lanIp}:${srv.port}/api/rooms/${encoded}/invite`,
                skillUrl: `http://${lanIp}:${srv.port}/skill/SKILL.md`,
              },
              { status: 201, headers: CORS_HEADERS },
            );
          })
          .catch(() => Response.json({ error: 'INVALID_JSON' }, { status: 400, headers: CORS_HEADERS }));
      }

      // 超级管理员令牌校验入口（大厅管理员面板验证令牌用）
      if (url.pathname === '/api/admin/check' && req.method === 'GET') {
        return admin.requireAdmin(req) ?? Response.json({ ok: true }, { headers: CORS_HEADERS });
      }

      // 单房间详情、邀请描述、策略交互、实时行为流、改名与开赛 REST 接口
      const roomMatch = /^\/api\/rooms\/([^/]+)(?:\/(behavior|rename|start|invite|strategy|end|kick))?$/.exec(
        url.pathname,
      );
      if (roomMatch) {
        const roomId = decodeURIComponent(roomMatch[1]);
        const sub = roomMatch[2];

        // 超级管理员操作：解散房间（DELETE）、结束比赛（end）、移出成员（kick），统一 Bearer 令牌校验
        const needsAdmin = req.method === 'DELETE' || sub === 'end' || sub === 'kick';
        if (needsAdmin) {
          const denied = admin.requireAdmin(req);
          if (denied) return denied;
        }
        const adminStatus = (res: { ok: boolean; code?: string }): number =>
          res.ok ? 200 : res.code === 'NO_RUNNING_MATCH' ? 409 : 404;

        if (req.method === 'DELETE') {
          if (sub) return new Response(null, { status: 405, headers: CORS_HEADERS });
          const res = roomManager.deleteRoom(roomId, '房间已被管理员解散');
          return Response.json(res, { status: adminStatus(res), headers: CORS_HEADERS });
        }

        if (!sub && req.method === 'GET') {
          const detail = roomManager.getRoomDetail(roomId);
          if (!detail) {
            return Response.json({ error: 'ROOM_NOT_FOUND' }, { status: 404, headers: CORS_HEADERS });
          }
          return Response.json(detail, { headers: CORS_HEADERS });
        }

        if (sub === 'invite' && req.method === 'GET') {
          const detail = roomManager.getRoomDetail(roomId);
          if (!detail) {
            return Response.json({ error: 'ROOM_NOT_FOUND' }, { status: 404, headers: CORS_HEADERS });
          }
          const lanIp = getLocalLanAddresses()[0] ?? '127.0.0.1';
          const encoded = encodeURIComponent(roomId);
          const inviteUrl = `http://${lanIp}:5173/?room=${encoded}`;
          const watchUrl = `http://${lanIp}:5173/?room=${encoded}&spectate=1`;
          const prodInviteUrl = `http://${lanIp}:${srv.port}/?room=${encoded}`;
          const mcpUrl = `http://${lanIp}:${srv.port}/mcp`;
          const skillUrl = `http://${lanIp}:${srv.port}/skill/SKILL.md`;
          const wsUrl = `ws://${lanIp}:${srv.port}/ws`;

          if (
            url.searchParams.get('format') === 'markdown' ||
            (req.headers.get('accept') ?? '').includes('text/markdown')
          ) {
            const slotLines = detail.slots
              .map(
                (s) =>
                  `- ${s.playerId} (${s.team === 'red' ? '红队' : '蓝队'} ${s.role}): **${s.name}** [${s.controller}]`,
              )
              .join('\n');
            const md = [
              `# ⚽ LAN Soccer 3D 房间邀请：${detail.summary.name} (${roomId})`,
              `- 模式：${detail.config.mode.toUpperCase()}（支持 1v1 / 2v2 全槽位 Agent 接管与起名）`,
              `- 状态：${detail.summary.phase} | 比分 红 ${detail.summary.score.red} : ${detail.summary.score.blue} 蓝`,
              `- 浏览器加入链接（可选亲自玩 / Agent 替我玩 / 观战）：${inviteUrl}`,
              `- 直接观战链接：${watchUrl}`,
              `- 生产单端口链接：${prodInviteUrl}`,
              `- 对外 MCP 服务：${mcpUrl}`,
              `- 接入 Skill 指南：${skillUrl}`,
              `- 实时 WebSocket：${wsUrl}`,
              '',
              '## 当前阵容',
              slotLines,
              '',
              '## 给 AI Agent 的下一步',
              '1. 先阅读上面的 Skill 文档，并向用户确认：本局是「人类亲自操控」还是「由你（Agent）替他踢」？需要 1v1 还是 2v2？角色起什么名字？偏好哪种战术？',
              '2. 若用户要亲自玩：直接把「浏览器加入链接」发给用户打开即可。',
              '3. 若用户要 Agent 替玩：通过 MCP `join_match` 或 `setup_agent_match` 接管空余槽位并命名，再把「直接观战链接」发给用户实时看操作与交互指挥战术。',
            ].join('\n');
            return new Response(md, {
              headers: { ...CORS_HEADERS, 'Content-Type': 'text/markdown; charset=utf-8' },
            });
          }

          return Response.json(
            {
              roomId,
              room: detail.summary,
              config: detail.config,
              slots: detail.slots,
              inviteUrl,
              watchUrl,
              prodInviteUrl,
              mcpUrl,
              skillUrl,
              wsUrl,
              agentPromptHint:
                '先询问用户想「亲自操控」还是「让 Agent 替玩」（以及角色名字、战术偏好），然后通过 MCP join_match/setup_agent_match 接入或引导用户打开 inviteUrl。',
            },
            { headers: CORS_HEADERS },
          );
        }

        if (sub === 'strategy' && req.method === 'POST') {
          return req
            .json()
            .then((body: unknown) => {
              const p =
                typeof body === 'object' && body !== null
                  ? (body as Record<string, unknown>)
                  : {};
              const playerId = typeof p.playerId === 'string' ? p.playerId : '';
              const styleVal: AgentTacticalStyle | undefined =
                p.style === 'balanced' ||
                p.style === 'attack' ||
                p.style === 'defend' ||
                p.style === 'press' ||
                p.style === 'pass_and_move'
                  ? p.style
                  : undefined;
              const immediateVal: Exclude<ActionKind, 'none' | 'switch'> | undefined =
                p.immediateAction === 'shoot' ||
                p.immediateAction === 'pass' ||
                p.immediateAction === 'tackle' ||
                p.immediateAction === 'sprint' ||
                p.immediateAction === 'super_shot'
                  ? p.immediateAction
                  : undefined;
              const res = roomManager.updateAgentStrategy(
                roomId,
                playerId,
                {
                  style: styleVal,
                  directive: typeof p.directive === 'string' ? p.directive : undefined,
                  immediateAction: immediateVal,
                },
                typeof p.coach === 'string' ? p.coach : 'API 教练',
              );
              return Response.json(res, { status: res.ok ? 200 : 400, headers: CORS_HEADERS });
            })
            .catch(() => Response.json({ error: 'INVALID_JSON' }, { status: 400, headers: CORS_HEADERS }));
        }
        if (sub === 'behavior' && req.method === 'GET') {
          const playerId = url.searchParams.get('playerId') || undefined;
          const limit = Number(url.searchParams.get('limit') || 60);
          const log = roomManager.getRoomBehaviorLog(
            roomId,
            playerId,
            Number.isFinite(limit) ? limit : 60,
          );
          if (!log) {
            return Response.json({ error: 'ROOM_NOT_FOUND' }, { status: 404, headers: CORS_HEADERS });
          }
          return Response.json(log, { headers: CORS_HEADERS });
        }

        if (sub === 'start' && req.method === 'POST') {
          const res = roomManager.startRoomMatch(roomId);
          return Response.json(res, { status: res.ok ? 200 : 404, headers: CORS_HEADERS });
        }

        if (sub === 'end' && req.method === 'POST') {
          const res = roomManager.endRoomMatch(roomId, '管理员终止比赛');
          return Response.json(res, { status: adminStatus(res), headers: CORS_HEADERS });
        }

        if (sub === 'kick' && req.method === 'POST') {
          return req
            .json()
            .then((body: unknown) => {
              const p =
                typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
              const res = roomManager.kickRoomMember(
                roomId,
                {
                  clientId: typeof p.clientId === 'string' ? p.clientId : undefined,
                  playerId: typeof p.playerId === 'string' ? p.playerId : undefined,
                },
                typeof p.reason === 'string' && p.reason.trim()
                  ? p.reason.trim().slice(0, 60)
                  : '被管理员移出房间',
              );
              return Response.json(res, { status: adminStatus(res), headers: CORS_HEADERS });
            })
            .catch(() => Response.json({ error: 'INVALID_JSON' }, { status: 400, headers: CORS_HEADERS }));
        }

        if (sub === 'rename' && req.method === 'POST') {
          return req
            .json()
            .then((body: unknown) => {
              const payload =
                typeof body === 'object' && body !== null
                  ? (body as Record<string, unknown>)
                  : {};
              const playerId = typeof payload.playerId === 'string' ? payload.playerId : '';
              const name = typeof payload.name === 'string' ? payload.name : '';
              const res = roomManager.renameSlot(roomId, playerId, name);
              return Response.json(res, { status: res.ok ? 200 : 400, headers: CORS_HEADERS });
            })
            .catch(() => Response.json({ error: 'INVALID_JSON' }, { status: 400, headers: CORS_HEADERS }));
        }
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
    adminToken: admin.token,
    adminConfigured: admin.configured,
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
  console.log(`\n⚽ KickStorm · 绿茵风暴 3D Server 已启动（端口 ${running.port}）`);
  console.log(`   - 本机 WebSocket: ws://127.0.0.1:${running.port}/ws`);
  console.log(`   - 本机 MCP 服务: http://127.0.0.1:${running.port}/mcp`);
  console.log(`   - Agent Skill 文档: http://127.0.0.1:${running.port}/skill/SKILL.md`);
  for (const ip of ips) {
    console.log(`   - 局域网 WebSocket: ws://${ip}:${running.port}/ws`);
    console.log(`   - 局域网 MCP 服务: http://${ip}:${running.port}/mcp`);
    console.log(`   - 局域网访问页面（生产构建）: http://${ip}:${running.port}`);
  }
  console.log(`   - UDP 发现广播端口: ${GAME_CONFIG.network.lanDiscoveryPort}\n`);
  if (!running.adminConfigured) {
    console.log(
      `   - 超级管理员令牌（本次启动随机生成，设置 KICKSTORM_ADMIN_TOKEN 可固定）: ${running.adminToken}\n`,
    );
  }
}
