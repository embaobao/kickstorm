import fs from 'node:fs';
import path from 'node:path';
import type { TeamId } from '@lan-soccer/shared/config';
import type { ActionKind, AgentTacticalStyle, AiActionMessage } from '@lan-soccer/shared/protocol';
import type { RoomManager, SetupAgentRosterItem } from './roomManager';
import type { AdminAuth } from './adminAuth';
import { getLocalLanAddresses } from './lanDiscovery';
import { buildFeedbackProtocolMarkdown, describeFairRules, FEEDBACK_PROTOCOL_URI } from './agentProtocol';

const PROTOCOL_VERSION = '2025-03-26';
const SKILL_PATH = path.resolve(import.meta.dir, '../../skills/lan-soccer-agent/SKILL.md');

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface McpSession {
  id: string;
  createdAtMs: number;
  agentIds: Set<string>;
  /** 该会话是否在某个请求里出示过超级管理员令牌；admin_* 工具据此放行 */
  isAdmin: boolean;
}

const MCP_TOOLS = [
  {
    name: 'setup_agent_match',
    description:
      '代理帮人类一键开一局 1v1 或 2v2 足球赛：自动建房、按名单编排全部非门将前锋 Agent（1v1 共 2 名 / 2v2 共 4 名）、给含门将在内的全员自定义起名、立即开赛，并返回人类可直接打开的浏览器分享链接（inviteUrls / watchUrls）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '房间名称，如「2v2 星际杯」' },
        mode: { type: 'string', enum: ['1v1', '2v2'], default: '2v2' },
        durationSec: { type: 'integer', minimum: 60, maximum: 600, default: 120 },
        autoStart: {
          type: 'boolean',
          default: true,
          description: '是否建好即开球（若想让人类先选亲自玩/Agent替玩再开球可设 false）',
        },
        roster: {
          type: 'array',
          description:
            '可选自定义阵容；省略时自动填满当前模式全部前锋位（1v1=2人，2v2=4人）。支持 slot 0/1/2（含门将）。',
          items: {
            type: 'object',
            properties: {
              team: { type: 'string', enum: ['red', 'blue'] },
              slot: { type: 'integer', minimum: 0, maximum: 2 },
              name: { type: 'string', description: '自定义角色名字（实时显示在 3D 头顶与行为面板）' },
              style: {
                type: 'string',
                enum: ['balanced', 'attack', 'defend', 'press', 'pass_and_move'],
                default: 'balanced',
              },
              control: {
                type: 'string',
                enum: ['autonomous', 'external'],
                default: 'autonomous',
                description: 'autonomous=服务端按战术自动踢球且支持人类实时改战术；external=返回 agentId 由你操控',
              },
            },
            required: ['team', 'slot'],
          },
        },
        slotRenames: {
          type: 'array',
          description: '可选给任意槽位（如门将 red_2 / blue_2）额外起名',
          items: {
            type: 'object',
            properties: {
              playerId: { type: 'string' },
              name: { type: 'string' },
            },
            required: ['playerId', 'name'],
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_rooms',
    description: '列出当前 LAN Soccer 3D 服务端的所有房间、阶段、比分与外部 Agent 数量。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'create_arena',
    description: '创建一个新的足球对战房间（可用于 Agent vs Agent 对战），返回 roomId 与初始槽位信息。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '房间名称' },
        mode: { type: 'string', enum: ['1v1', '2v2'], default: '1v1' },
        durationSec: { type: 'number', minimum: 60, maximum: 600, default: 120 },
        autoStart: { type: 'boolean', default: false, description: '是否创建后立即开赛' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_room_detail',
    description: '查询指定房间的全部球员槽位状态、已接入 Agent 名称、遥测统计与近期操作日志。',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: '房间 ID（如 RM_XXXXXX）' },
      },
      required: ['roomId'],
      additionalProperties: false,
    },
  },
  {
    name: 'join_match',
    description: '作为外部 Agent 加入指定房间的指定队伍与槽位并自定义命名，返回 agentId 与首帧球场观测。',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', description: '目标房间 ID' },
        team: { type: 'string', enum: ['red', 'blue'], description: '红队攻 +X，蓝队攻 -X' },
        slot: {
          type: 'integer',
          minimum: 0,
          maximum: 2,
          default: 0,
          description: '1v1: 0=前锋,1=门将；2v2: 0=主前锋,1=副前锋,2=门将',
        },
        name: { type: 'string', description: 'Agent 自定义名称（显示在球场名牌和行为监视面板）' },
      },
      required: ['roomId', 'team'],
      additionalProperties: false,
    },
  },
  {
    name: 'rename_agent',
    description: '修改已接入 Agent 或指定房间槽位的显示名称，实时同步到界面与 3D 球场头顶名牌。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'join_match 返回的 agentId（与 roomId+playerId 二选一）' },
        roomId: { type: 'string', description: '房间 ID（当按槽位改名时提供）' },
        playerId: { type: 'string', description: '槽位 ID，如 red_0、blue_0' },
        name: { type: 'string', description: '新名称（最多 18 字符）' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'set_agent_strategy',
    description:
      '实时调整房间内指定 Agent 的战术风格（attack/balanced/pass_and_move/press/defend）或下达临场自然语言指令与即时动作（射门/传球/铲球/大招/冲刺）。',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string' },
        playerId: { type: 'string', description: '目标球员槽位，如 red_0 / red_1 / blue_0 / blue_1' },
        style: {
          type: 'string',
          enum: ['balanced', 'attack', 'defend', 'press', 'pass_and_move'],
        },
        directive: { type: 'string', description: '自然语言战术指令，会实时显示在球员头顶与行为监视器' },
        immediateAction: {
          type: 'string',
          enum: ['shoot', 'pass', 'tackle', 'sprint', 'super_shot'],
        },
      },
      required: ['roomId', 'playerId'],
      additionalProperties: false,
    },
  },
  {
    name: 'start_match',
    description: '启动（或重新开始）指定房间的足球比赛。',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string' },
      },
      required: ['roomId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_observation',
    description: '获取当前 Agent 视角的最新实时球场观测（自己、球、队友、对手坐标与速度、比分、剩余时间）。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'join_match 返回的 agentId' },
      },
      required: ['agentId'],
      additionalProperties: false,
    },
  },
  {
    name: 'send_action',
    description:
      '向球场发送单步公平操控指令（与人类完全同权：同一 60Hz 输入上限、30Hz 感知频率、真实朝向出球、按住 charging 1.1s 蓄力满力、sprint 并发冲刺、2v2 switch 切人与战术 thought），默认等待 1 物理帧后返回精确 feedback 与最新 observation。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string' },
        moveX: { type: 'number', description: 'X 方向移动分量 [-1, 1]' },
        moveZ: { type: 'number', description: 'Z 方向移动分量 [-1, 1]' },
        sprint: { type: 'boolean', description: '是否同时冲刺加速（可与射门/传球/铲球并发）' },
        charging: { type: 'boolean', description: '是否按住蓄力射门（持续 1.1s 可达满力，与人类按住 Space 完全一致）' },
        action: {
          type: 'string',
          enum: ['none', 'shoot', 'pass', 'tackle', 'sprint', 'super_shot', 'switch'],
          default: 'none',
        },
        charge: { type: 'number', minimum: 0, maximum: 1, description: '期望射门蓄力比例（服务端按真实蓄力时长裁剪，未蓄力瞬射上限 0.35）' },
        thought: { type: 'string', description: '本步战术思考摘要（会实时展示在用户观战面板与球场气泡）' },
        waitTick: {
          type: 'boolean',
          default: true,
          description: '是否等待 1 个 60Hz 物理帧（~18ms）后回传落地后的球/人状态与反馈',
        },
      },
      required: ['agentId', 'moveX', 'moveZ'],
      additionalProperties: false,
    },
  },
  {
    name: 'play_autonomous_steps',
    description: '为大模型 Agent 按 20Hz 连续执行 N 步战术决策（1~30 步），遇到进球或球权变化立即返回总结与最新观测，同时直播每步行为与 thought。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string' },
        steps: { type: 'integer', minimum: 1, maximum: 30, default: 12 },
        style: {
          type: 'string',
          enum: ['balanced', 'attack', 'defend', 'press', 'pass_and_move'],
          default: 'balanced',
        },
        thought: { type: 'string', description: '本轮战术指令说明（实时显示在用户监视器中）' },
      },
      required: ['agentId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_behavior_log',
    description: '读取指定房间内 Agent 的实时遥测统计与近期具体操作行为记录。',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string' },
        playerId: { type: 'string', description: '可选过滤槽位，如 red_0' },
        limit: { type: 'integer', minimum: 1, maximum: 120, default: 40 },
      },
      required: ['roomId'],
      additionalProperties: false,
    },
  },
  {
    name: 'leave_match',
    description: '退出比赛并将该球员槽位平滑交回内置 AI 托管。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string' },
      },
      required: ['agentId'],
      additionalProperties: false,
    },
  },
  {
    name: 'admin_end_match',
    description:
      '【超级管理员，需请求头 Authorization: Bearer <KICKSTORM_ADMIN_TOKEN>】强制结束房间里进行中的比赛：保留当前比分、全场收到 match_end，房间留着可重开或解散。',
    inputSchema: {
      type: 'object',
      properties: { roomId: { type: 'string' } },
      required: ['roomId'],
      additionalProperties: false,
    },
  },
  {
    name: 'admin_kick_member',
    description:
      '【超级管理员，需 Authorization: Bearer 令牌】把一名成员移出房间：人类按 clientId、外部 Agent 按 playerId（如 blue_0）或其 clientId 定位；被移出者收到 room_left 与原因，Agent 槽位交回内置 AI。',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string' },
        clientId: { type: 'string', description: '人类成员的连接 ID（见 get_room_detail 的 members[].clientId）' },
        playerId: { type: 'string', description: '球员槽位 ID，如 red_0 / blue_1' },
        reason: { type: 'string', description: '移出原因，原样发给被移出者（最多 60 字）' },
      },
      required: ['roomId'],
      additionalProperties: false,
    },
  },
  {
    name: 'admin_delete_room',
    description:
      '【超级管理员，需 Authorization: Bearer 令牌】解散房间：所有人类、观战者与 Agent 收到 room_left 并请离，重连令牌随即失效。',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string' },
        reason: { type: 'string', description: '解散原因，原样发给全部成员（最多 60 字）' },
      },
      required: ['roomId'],
      additionalProperties: false,
    },
  },
];

export function readAgentSkillMarkdown(serverOrigin?: string): string {
  let content: string;
  try {
    content = fs.readFileSync(SKILL_PATH, 'utf-8');
  } catch {
    content = '# lan-soccer-agent\nSkill file not found.\n';
  }
  if (!serverOrigin) return content;
  const wsOrigin = serverOrigin.replace(/^http/, 'ws');
  return `${content}\n\n---\n\n## Live Server Endpoints (Auto-Detected)\n- MCP Streamable HTTP: \`${serverOrigin}/mcp\`\n- WebSocket: \`${wsOrigin}/ws\`\n- Rooms API: \`${serverOrigin}/api/rooms\`\n- Skill URL: \`${serverOrigin}/skill/SKILL.md\`\n`;
}

/**
 * 内置 Streamable HTTP MCP 处理器（挂载在主服务 `/mcp`）：
 * - 零额外端口、零额外进程，外部 Agent 客户端直连 `http://<IP>:3001/mcp` 即可开踢
 * - 同时作为 `mcp/server.ts` stdio 桥接的唯一后端工具实现源
 */
export class SoccerMcpHandler {
  private readonly sessions = new Map<string, McpSession>();

  constructor(
    private readonly roomManager: RoomManager,
    private readonly admin: AdminAuth,
  ) {}

  async handleHttpRequest(req: Request, corsHeaders: Record<string, string>): Promise<Response> {
    const headers: Record<string, string> = {
      ...corsHeaders,
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Mcp-Session-Id, Accept',
      'Access-Control-Expose-Headers': 'Mcp-Session-Id',
    };

    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }

    if (req.method === 'DELETE') {
      const sid = req.headers.get('mcp-session-id');
      if (sid) this.closeSession(sid);
      return new Response(null, { status: 204, headers });
    }

    if (req.method === 'GET') {
      const accept = req.headers.get('accept') ?? '';
      if (accept.includes('text/event-stream')) {
        return new Response('SSE stream not opened by server; use POST /mcp for JSON-RPC requests.', {
          status: 405,
          headers: { ...headers, Allow: 'POST, DELETE, OPTIONS' },
        });
      }
      const origin = new URL(req.url).origin;
      return Response.json(
        {
          name: 'kickstorm-mcp',
          protocolVersion: PROTOCOL_VERSION,
          transport: 'streamable-http',
          endpoint: `${origin}/mcp`,
          skillUrl: `${origin}/skill/SKILL.md`,
          wsUrl: `${origin.replace(/^http/, 'ws')}/ws`,
          tools: MCP_TOOLS.map((t) => t.name),
          usage: 'Send JSON-RPC 2.0 POST requests (initialize -> tools/list -> tools/call) to this URL.',
        },
        { headers },
      );
    }

    if (req.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405, headers });
    }

    let payload: unknown;
    try {
      payload = await req.json();
    } catch {
      return Response.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } },
        { status: 400, headers },
      );
    }

    let sessionId = req.headers.get('mcp-session-id') ?? '';
    const origin = new URL(req.url).origin;
    const isBatch = Array.isArray(payload);
    const items: JsonRpcRequest[] = isBatch
      ? (payload as JsonRpcRequest[])
      : [payload as JsonRpcRequest];

    // MCP 2025-03-26 Streamable HTTP 规范：未知/已过期 Mcp-Session-Id（非 initialize）返回 404，提示客户端重新初始化
    const hasInitialize = items.some((it) => it.method === 'initialize');
    if (sessionId && !this.sessions.has(sessionId)) {
      if (!hasInitialize) {
        return Response.json(
          {
            jsonrpc: '2.0',
            id: items[0]?.id ?? null,
            error: { code: -32001, message: 'Session expired or unknown; please re-initialize.' },
          },
          { status: 404, headers },
        );
      }
      sessionId = '';
    }

    // 管理员身份按请求头判定；会话里记一笔，之后没带令牌的请求也沿用（令牌只在建立会话时出示一次即可）
    const isAdmin =
      this.admin.isAdminRequest(req) ||
      (sessionId ? (this.sessions.get(sessionId)?.isAdmin ?? false) : false);

    const responses: JsonRpcResponse[] = [];
    for (const item of items) {
      if (item.method === 'initialize' && !sessionId) {
        sessionId = `mcp_${Math.random().toString(36).slice(2, 12)}`;
        this.sessions.set(sessionId, {
          id: sessionId,
          createdAtMs: Date.now(),
          agentIds: new Set(),
          isAdmin,
        });
      }
      const res = await this.dispatchRpc(item, sessionId || null, origin, isAdmin);
      if (res) responses.push(res);
    }

    if (sessionId) headers['Mcp-Session-Id'] = sessionId;

    // 仅包含 notification 时按规范返回 202 Accepted
    if (responses.length === 0) {
      return new Response(null, { status: 202, headers });
    }

    return Response.json(isBatch ? responses : responses[0], { status: 200, headers });
  }

  closeSession(sessionId: string): void {
    const sess = this.sessions.get(sessionId);
    if (!sess) return;
    for (const aid of sess.agentIds) {
      this.roomManager.removeVirtualAgent(aid);
    }
    this.sessions.delete(sessionId);
  }

  private async dispatchRpc(
    req: JsonRpcRequest,
    sessionId: string | null,
    origin: string,
    isAdmin: boolean,
  ): Promise<JsonRpcResponse | null> {
    const hasId = req.id !== undefined;
    const id = req.id ?? null;

    if (!req || typeof req !== 'object' || typeof req.method !== 'string') {
      return hasId
        ? { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } }
        : null;
    }

    // Notifications（无 id）不返回响应对象
    if (!hasId || req.method.startsWith('notifications/')) {
      return null;
    }

    switch (req.method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {
              tools: { listChanged: false },
              resources: { listChanged: false },
            },
            serverInfo: {
              name: 'kickstorm',
              version: '1.0.0',
            },
            instructions:
              'KickStorm (绿茵风暴 3D) MCP Server: call setup_agent_match to proxy-start a match, or list_rooms/create_arena -> join_match (outfield slots only, fair 30Hz perception) -> send_action/set_agent_strategy (always include a brief thought so spectators see your live actions). Before your first send_action, read resource soccer://feedback-protocol: the real-time loop, every ai_action_feedback outcome and what to do next, charge and cooldown numbers.',
          },
        };

      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };

      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };

      case 'resources/list':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            resources: [
              {
                uri: 'soccer://skill',
                name: 'LAN Soccer 3D Agent Skill',
                description: '外部 Agent 接入协议、坐标规则与推荐战术循环指南 (SKILL.md)',
                mimeType: 'text/markdown',
              },
              {
                uri: 'soccer://rooms',
                name: 'Live Rooms',
                description: '当前服务端实时房间列表',
                mimeType: 'application/json',
              },
              {
                uri: FEEDBACK_PROTOCOL_URI,
                name: 'Real-Time Feedback Protocol',
                description:
                  'Agent 实时交互与反馈协议：消息时间线、ai_action 字段、每个 ai_action_feedback outcome 的含义与下一步、蓄力与冷却数值、服务端主动推送',
                mimeType: 'text/markdown',
              },
            ],
          },
        };

      case 'resources/read': {
        const uri = typeof req.params?.uri === 'string' ? req.params.uri : '';
        if (uri === 'soccer://skill') {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'text/markdown',
                  text: readAgentSkillMarkdown(origin),
                },
              ],
            },
          };
        }
        if (uri === 'soccer://rooms') {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'application/json',
                  text: JSON.stringify({ rooms: this.roomManager.listRooms() }, null, 2),
                },
              ],
            },
          };
        }
        if (uri === FEEDBACK_PROTOCOL_URI) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'text/markdown',
                  text: buildFeedbackProtocolMarkdown(describeFairRules()),
                },
              ],
            },
          };
        }
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown resource uri: ${uri}` },
        };
      }

      case 'tools/call': {
        const toolName = typeof req.params?.name === 'string' ? req.params.name : '';
        const args =
          req.params?.arguments && typeof req.params.arguments === 'object'
            ? (req.params.arguments as Record<string, unknown>)
            : {};
        const result = await this.executeTool(toolName, args, sessionId, origin, isAdmin);
        return { jsonrpc: '2.0', id, result };
      }

      default:
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        };
    }
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
    sessionId: string | null,
    origin?: string,
    isAdmin = false,
  ): Promise<{
    content: Array<{ type: 'text'; text: string }>;
    structuredContent?: unknown;
    isError?: boolean;
  }> {
    const ok = (data: unknown) => ({
      content: [{ type: 'text' as const, text: JSON.stringify(data) }],
      structuredContent: data,
    });
    const fail = (message: string, code = 'TOOL_ERROR') => ({
      isError: true,
      content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, code, message }) }],
      structuredContent: { ok: false, code, message },
    });

    const buildMatchLinks = (roomId: string) => {
      const lanIp = getLocalLanAddresses()[0] ?? '127.0.0.1';
      const backendPort = origin ? new URL(origin).port || '3001' : '3001';
      const encoded = encodeURIComponent(roomId);
      return {
        inviteUrls: [`http://${lanIp}:5173/?room=${encoded}`, `http://${lanIp}:${backendPort}/?room=${encoded}`],
        watchUrls: [
          `http://${lanIp}:5173/?room=${encoded}&spectate=1`,
          `http://${lanIp}:${backendPort}/?room=${encoded}&spectate=1`,
        ],
        inviteApiUrl: `http://${lanIp}:${backendPort}/api/rooms/${encoded}/invite`,
        skillUrl: `http://${lanIp}:${backendPort}/skill/SKILL.md`,
      };
    };

    // 超级管理员工具统一在这里拦：没有令牌的会话连工具参数都不解析
    if (name.startsWith('admin_') && !isAdmin) {
      return fail('需要超级管理员令牌：请求头 Authorization: Bearer <KICKSTORM_ADMIN_TOKEN>', 'ADMIN_REQUIRED');
    }

    switch (name) {
      case 'setup_agent_match': {
        const validStyles = new Set<AgentTacticalStyle>([
          'balanced',
          'attack',
          'defend',
          'press',
          'pass_and_move',
        ]);
        const rawRoster = Array.isArray(args.roster) ? args.roster : undefined;
        const roster: SetupAgentRosterItem[] | undefined = rawRoster
          ? rawRoster
              .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null)
              .map((r) => ({
                team: r.team === 'blue' ? 'blue' : 'red',
                slot: typeof r.slot === 'number' ? Math.trunc(r.slot) : 0,
                name: typeof r.name === 'string' ? r.name : undefined,
                style:
                  typeof r.style === 'string' && validStyles.has(r.style as AgentTacticalStyle)
                    ? (r.style as AgentTacticalStyle)
                    : 'balanced',
                control: r.control === 'external' ? 'external' : 'autonomous',
              }))
          : undefined;
        let slotRenames: Array<{ playerId: string; name: string }> | undefined;
        if (Array.isArray(args.slotRenames)) {
          slotRenames = args.slotRenames
            .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null)
            .map((r) => ({
              playerId: typeof r.playerId === 'string' ? r.playerId : '',
              name: typeof r.name === 'string' ? r.name : '',
            }))
            .filter((r) => r.playerId && r.name);
        } else if (args.slotRenames && typeof args.slotRenames === 'object') {
          slotRenames = Object.entries(args.slotRenames as Record<string, unknown>)
            .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim().length > 0)
            .map(([playerId, label]) => ({ playerId, name: label }));
        }
        const roomName =
          typeof args.name === 'string'
            ? args.name
            : typeof args.roomName === 'string'
              ? args.roomName
              : undefined;

        const res = this.roomManager.setupAgentMatch({
          name: roomName,
          mode: args.mode === '1v1' ? '1v1' : '2v2',
          durationSec: typeof args.durationSec === 'number' ? args.durationSec : 120,
          autoStart: args.autoStart !== false,
          roster,
          slotRenames,
        });
        if (!res.ok) return fail(res.message, res.code);
        if (sessionId) {
          const sess = this.sessions.get(sessionId);
          for (const a of res.agents) {
            if (a.control === 'external') sess?.agentIds.add(a.agentId);
          }
        }
        return ok({
          ...res,
          roomId: res.room.roomId,
          ...buildMatchLinks(res.room.roomId),
          rules: describeFairRules(),
          protocolUri: FEEDBACK_PROTOCOL_URI,
        });
      }

      case 'list_rooms':
        return ok({ rooms: this.roomManager.listRooms() });

      case 'create_arena': {
        const room = this.roomManager.createHeadlessRoom(
          {
            name: typeof args.name === 'string' ? args.name : 'Agent 竞技场',
            mode: args.mode === '2v2' ? '2v2' : '1v1',
            durationSec: typeof args.durationSec === 'number' ? args.durationSec : 120,
          },
          args.autoStart === true,
        );
        if (!room) return fail('已达到最大房间数上限', 'ROOM_LIMIT');
        return ok({
          room,
          ...buildMatchLinks(room.roomId),
          detail: this.roomManager.getRoomDetail(room.roomId),
        });
      }

      case 'get_room_detail': {
        const roomId = typeof args.roomId === 'string' ? args.roomId : '';
        const detail = this.roomManager.getRoomDetail(roomId);
        if (!detail) return fail(`房间 ${roomId} 不存在`, 'ROOM_NOT_FOUND');
        return ok(detail);
      }

      case 'join_match': {
        const roomId = typeof args.roomId === 'string' ? args.roomId : '';
        const team: TeamId = args.team === 'red' ? 'red' : 'blue';
        const slot = typeof args.slot === 'number' && Number.isInteger(args.slot) ? args.slot : 0;
        const agentName = typeof args.name === 'string' ? args.name : undefined;

        const res = this.roomManager.registerVirtualAgent({
          roomId,
          team,
          slot,
          name: agentName,
          source: 'mcp',
        });
        if (!res.ok) return fail(res.message, res.code);
        if (sessionId) {
          this.sessions.get(sessionId)?.agentIds.add(res.agentId);
        }
        return ok({ ...res, rules: describeFairRules(), protocolUri: FEEDBACK_PROTOCOL_URI });
      }

      case 'rename_agent': {
        const newName = typeof args.name === 'string' ? args.name : '';
        if (!newName.trim()) return fail('name 不能为空', 'INVALID_NAME');

        if (typeof args.agentId === 'string' && args.agentId) {
          const res = this.roomManager.renameAgentByClient(args.agentId, newName);
          return res.ok ? ok(res) : fail(res.message ?? '改名失败');
        }
        if (typeof args.roomId === 'string' && typeof args.playerId === 'string') {
          const res = this.roomManager.renameSlot(args.roomId, args.playerId, newName, 'mcp', true);
          return res.ok ? ok(res) : fail(res.message ?? '改名失败');
        }
        return fail('请提供 agentId，或同时提供 roomId 与 playerId', 'MISSING_TARGET');
      }

      case 'set_agent_strategy': {
        const roomId = typeof args.roomId === 'string' ? args.roomId : '';
        const playerId = typeof args.playerId === 'string' ? args.playerId : '';
        const validStyles = new Set<AgentTacticalStyle>([
          'balanced',
          'attack',
          'defend',
          'press',
          'pass_and_move',
        ]);
        const validImmediate = new Set<Exclude<ActionKind, 'none' | 'switch'>>([
          'shoot',
          'pass',
          'tackle',
          'sprint',
          'super_shot',
        ]);
        const style =
          typeof args.style === 'string' && validStyles.has(args.style as AgentTacticalStyle)
            ? (args.style as AgentTacticalStyle)
            : undefined;
        const immediateAction =
          typeof args.immediateAction === 'string' &&
          validImmediate.has(args.immediateAction as Exclude<ActionKind, 'none' | 'switch'>)
            ? (args.immediateAction as Exclude<ActionKind, 'none' | 'switch'>)
            : undefined;
        const res = this.roomManager.updateAgentStrategy(
          roomId,
          playerId,
          {
            style,
            directive: typeof args.directive === 'string' ? args.directive : undefined,
            immediateAction,
          },
          'MCP Agent',
        );
        if (!res.ok) return fail(res.message ?? '战术设置失败', 'STRATEGY_FAILED');
        return ok(res);
      }

      case 'start_match': {
        const roomId = typeof args.roomId === 'string' ? args.roomId : '';
        const res = this.roomManager.startRoomMatch(roomId);
        return res.ok ? ok(res) : fail(res.message);
      }

      case 'get_observation': {
        const agentId = typeof args.agentId === 'string' ? args.agentId : '';
        const obs = this.roomManager.getAgentObservation(agentId);
        if (!obs) return fail(`找不到 Agent ${agentId} 的观测数据`, 'AGENT_NOT_FOUND');
        return ok(obs);
      }

      case 'send_action': {
        const agentId = typeof args.agentId === 'string' ? args.agentId : '';
        const actionMsg: AiActionMessage = {
          type: 'ai_action',
          moveX: typeof args.moveX === 'number' ? args.moveX : 0,
          moveZ: typeof args.moveZ === 'number' ? args.moveZ : 0,
          sprint: args.sprint === true,
          charging: args.charging === true,
          action: typeof args.action === 'string' ? (args.action as AiActionMessage['action']) : 'none',
          charge: typeof args.charge === 'number' ? args.charge : undefined,
          thought: typeof args.thought === 'string' ? args.thought : undefined,
        };
        const res = this.roomManager.submitVirtualAgentAction(agentId, actionMsg);
        if (!res.ok) return fail(res.message, res.code);
        if (args.waitTick !== false) {
          await Bun.sleep(18);
          const postObs = this.roomManager.getAgentObservation(agentId);
          return ok({ ...res, observation: postObs ?? res.observation });
        }
        return ok(res);
      }

      case 'play_autonomous_steps': {
        const agentId = typeof args.agentId === 'string' ? args.agentId : '';
        const steps = typeof args.steps === 'number' ? args.steps : 12;
        const style: AgentTacticalStyle =
          args.style === 'attack' ||
          args.style === 'defend' ||
          args.style === 'press' ||
          args.style === 'pass_and_move'
            ? args.style
            : 'balanced';
        const thought = typeof args.thought === 'string' ? args.thought : undefined;
        const res = await this.roomManager.runAutonomousSteps(agentId, steps, style, thought);
        return res.ok
          ? ok(res)
          : fail(res.message ?? '执行失败', res.stopReason === 'human_in_match' ? 'HUMAN_IN_MATCH' : undefined);
      }

      case 'get_behavior_log': {
        const roomId = typeof args.roomId === 'string' ? args.roomId : '';
        const playerId = typeof args.playerId === 'string' ? args.playerId : undefined;
        const limit = typeof args.limit === 'number' ? args.limit : 40;
        const log = this.roomManager.getRoomBehaviorLog(roomId, playerId, limit);
        if (!log) return fail(`房间 ${roomId} 不存在`, 'ROOM_NOT_FOUND');
        return ok(log);
      }

      case 'leave_match': {
        const agentId = typeof args.agentId === 'string' ? args.agentId : '';
        const res = this.roomManager.removeVirtualAgent(agentId);
        if (sessionId) this.sessions.get(sessionId)?.agentIds.delete(agentId);
        return res.ok ? ok(res) : fail(res.message);
      }

      case 'admin_end_match': {
        const roomId = typeof args.roomId === 'string' ? args.roomId : '';
        const res = this.roomManager.endRoomMatch(roomId, '管理员终止比赛');
        return res.ok ? ok(res) : fail(res.message, res.code);
      }

      case 'admin_kick_member': {
        const roomId = typeof args.roomId === 'string' ? args.roomId : '';
        const res = this.roomManager.kickRoomMember(
          roomId,
          {
            clientId: typeof args.clientId === 'string' ? args.clientId : undefined,
            playerId: typeof args.playerId === 'string' ? args.playerId : undefined,
          },
          typeof args.reason === 'string' && args.reason.trim()
            ? args.reason.trim().slice(0, 60)
            : '被管理员移出房间',
        );
        return res.ok ? ok(res) : fail(res.message, res.code);
      }

      case 'admin_delete_room': {
        const roomId = typeof args.roomId === 'string' ? args.roomId : '';
        const reason =
          typeof args.reason === 'string' && args.reason.trim()
            ? args.reason.trim().slice(0, 60)
            : '房间已被管理员解散';
        const res = this.roomManager.deleteRoom(roomId, reason);
        return res.ok ? ok(res) : fail(res.message, res.code);
      }

      default:
        return fail(`未知工具: ${name}`, 'UNKNOWN_TOOL');
    }
  }
}
