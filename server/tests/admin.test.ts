import { describe, expect, test } from 'bun:test';
import { GAME_CONFIG } from '@lan-soccer/shared/config';
import type { ServerMessage } from '@lan-soccer/shared/protocol';
import { startSoccerServer, type RunningSoccerServer } from '../src/index';

const ADMIN_TOKEN = 'unit-test-admin-token';
const JSON_HEADERS = { 'Content-Type': 'application/json' };
const adminHeaders = (): Record<string, string> => ({
  ...JSON_HEADERS,
  Authorization: `Bearer ${ADMIN_TOKEN}`,
});

interface ToolResult {
  isError?: boolean;
  structuredContent?: unknown;
}

function waitForMessage(
  ws: WebSocket,
  predicate: (msg: ServerMessage) => boolean,
  timeoutMs = 5000,
): Promise<ServerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener('message', onMsg);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for WS message`));
    }, timeoutMs);
    const onMsg = (ev: MessageEvent) => {
      const parsed = JSON.parse(String(ev.data)) as ServerMessage;
      if (predicate(parsed)) {
        clearTimeout(timer);
        ws.removeEventListener('message', onMsg);
        resolve(parsed);
      }
    };
    ws.addEventListener('message', onMsg);
  });
}

function startTestServer(): RunningSoccerServer {
  return startSoccerServer({ port: 0, enableLanBroadcast: false, adminToken: ADMIN_TOKEN });
}

async function createRoom(base: string, name: string, autoStart = false): Promise<{ roomId: string }> {
  const res = await fetch(`${base}/api/rooms`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ name, autoStart }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { room: { roomId: string } }).room;
}

async function listRoomIds(base: string): Promise<string[]> {
  const data = (await (await fetch(`${base}/api/rooms`)).json()) as { rooms: Array<{ roomId: string }> };
  return data.rooms.map((r) => r.roomId);
}

async function rpc(
  base: string,
  sessionId: string,
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ headers: Headers; body: Record<string, unknown> }> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      ...JSON_HEADERS,
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
  });
  expect(res.status).toBe(200);
  return { headers: res.headers, body: (await res.json()) as Record<string, unknown> };
}

async function openMcpSession(base: string): Promise<string> {
  const { headers } = await rpc(base, '', 'initialize', {});
  const sessionId = headers.get('mcp-session-id') ?? '';
  expect(sessionId).not.toBe('');
  return sessionId;
}

async function toolCall(
  base: string,
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<ToolResult> {
  const { body } = await rpc(base, sessionId, 'tools/call', { name, arguments: args }, headers);
  return (body.result ?? body) as ToolResult;
}

async function createRoomByHuman(
  wsUrl: string,
  nickname: string,
  roomName: string,
): Promise<{ ws: WebSocket; clientId: string; roomId: string; reconnectToken: string }> {
  const ws = new WebSocket(wsUrl);
  const welcome = await waitForMessage(ws, (m) => m.type === 'welcome');
  if (welcome.type !== 'welcome') throw new Error('expected welcome');
  ws.send(
    JSON.stringify({
      type: 'create_room',
      nickname,
      config: { name: roomName, mode: '1v1', durationSec: 120 },
    }),
  );
  const joined = await waitForMessage(ws, (m) => m.type === 'room_joined');
  if (joined.type !== 'room_joined') throw new Error('expected room_joined');
  return { ws, clientId: welcome.clientId, roomId: joined.roomId, reconnectToken: joined.reconnectToken };
}

describe('Super admin room management', () => {
  test('admin endpoints reject a missing or wrong token without touching the room', async () => {
    const srv = startTestServer();
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      expect(srv.adminToken).toBe(ADMIN_TOKEN);
      expect(srv.adminConfigured).toBe(true);

      const { roomId } = await createRoom(base, 'Admin Gate', true);

      expect((await fetch(`${base}/api/admin/check`)).status).toBe(403);
      expect(
        (await fetch(`${base}/api/admin/check`, { headers: { Authorization: 'Bearer wrong' } })).status,
      ).toBe(403);
      expect((await fetch(`${base}/api/rooms/${roomId}/end`, { method: 'POST' })).status).toBe(403);
      expect(
        (await fetch(`${base}/api/rooms/${roomId}/kick`, { method: 'POST', body: '{}' })).status,
      ).toBe(403);
      expect((await fetch(`${base}/api/rooms/${roomId}`, { method: 'DELETE' })).status).toBe(403);

      const detail = (await (await fetch(`${base}/api/rooms/${roomId}`)).json()) as {
        summary: { phase: string };
      };
      expect(detail.summary.phase).not.toBe('finished');

      expect((await fetch(`${base}/api/admin/check`, { headers: adminHeaders() })).status).toBe(200);
    } finally {
      srv.stop();
    }
  });

  test('admin ends a running match; the room stays and a second end is rejected', async () => {
    const srv = startTestServer();
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      const { roomId } = await createRoom(base, 'Admin End', true);

      const endRes = await fetch(`${base}/api/rooms/${roomId}/end`, {
        method: 'POST',
        headers: adminHeaders(),
      });
      expect(endRes.status).toBe(200);
      const endJson = (await endRes.json()) as { ok: boolean; phase: string };
      expect(endJson.ok).toBe(true);
      expect(endJson.phase).toBe('finished');

      const detail = (await (await fetch(`${base}/api/rooms/${roomId}`)).json()) as {
        summary: { phase: string };
      };
      expect(detail.summary.phase).toBe('finished');

      const again = await fetch(`${base}/api/rooms/${roomId}/end`, {
        method: 'POST',
        headers: adminHeaders(),
      });
      expect(again.status).toBe(409);

      const missing = await fetch(`${base}/api/rooms/RM_NOPE/end`, {
        method: 'POST',
        headers: adminHeaders(),
      });
      expect(missing.status).toBe(404);
    } finally {
      srv.stop();
    }
  });

  test('admin kicks a human and dissolves a room; reconnect tokens die with the room', async () => {
    const srv = startTestServer();
    const base = `http://127.0.0.1:${srv.port}`;
    const wsUrl = `ws://127.0.0.1:${srv.port}/ws`;
    try {
      const host = await createRoomByHuman(wsUrl, 'Host', 'Admin Kick');

      // 先挂监听再发请求：服务端同步处理，room_left 可能比 fetch 的响应先到
      const leftPromise = waitForMessage(host.ws, (m) => m.type === 'room_left');
      const kickRes = await fetch(`${base}/api/rooms/${host.roomId}/kick`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({ clientId: host.clientId, reason: '测试移出' }),
      });
      expect(kickRes.status).toBe(200);
      const left = await leftPromise;
      expect(left.type === 'room_left' && left.reason).toBe('测试移出');
      expect(await listRoomIds(base)).not.toContain(host.roomId);

      // 房间已消失，旧重连令牌必须失效
      const reWs = new WebSocket(wsUrl);
      await waitForMessage(reWs, (m) => m.type === 'welcome');
      reWs.send(
        JSON.stringify({ type: 'reconnect', roomId: host.roomId, reconnectToken: host.reconnectToken }),
      );
      const err = await waitForMessage(reWs, (m) => m.type === 'error');
      expect(err.type === 'error' && err.code).toBe('ROOM_NOT_FOUND');
      reWs.close();

      const second = await createRoomByHuman(wsUrl, 'Host2', 'Admin Delete');
      const left2Promise = waitForMessage(second.ws, (m) => m.type === 'room_left');
      const delRes = await fetch(`${base}/api/rooms/${second.roomId}`, {
        method: 'DELETE',
        headers: adminHeaders(),
      });
      expect(delRes.status).toBe(200);
      const left2 = await left2Promise;
      expect(left2.type === 'room_left' && left2.reason).toContain('解散');
      expect(await listRoomIds(base)).not.toContain(second.roomId);

      const delAgain = await fetch(`${base}/api/rooms/${second.roomId}`, {
        method: 'DELETE',
        headers: adminHeaders(),
      });
      expect(delAgain.status).toBe(404);

      second.ws.close();
      host.ws.close();
    } finally {
      srv.stop();
    }
  });

  test('admin kicks an external Agent by playerId and the slot falls back to built-in AI', async () => {
    const srv = startTestServer();
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      const sessionId = await openMcpSession(base);
      const { roomId } = await createRoom(base, 'Admin Kick Agent');
      const joined = await toolCall(
        base,
        sessionId,
        'join_match',
        { roomId, team: 'blue', slot: 0, name: 'KickMe' },
      );
      const joinedData = joined.structuredContent as { ok: boolean; playerId: string };
      expect(joinedData.ok).toBe(true);
      expect(joinedData.playerId).toBe('blue_0');

      const kickRes = await fetch(`${base}/api/rooms/${roomId}/kick`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({ playerId: joinedData.playerId, reason: '测试移出 Agent' }),
      });
      expect(kickRes.status).toBe(200);

      const detail = await toolCall(base, sessionId, 'get_room_detail', { roomId });
      const slots = (detail.structuredContent as { slots: Array<{ playerId: string; controller: string }> })
        .slots;
      expect(slots.find((s) => s.playerId === 'blue_0')?.controller).toBe('bot');

      const missing = await fetch(`${base}/api/rooms/${roomId}/kick`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({ clientId: 'nope' }),
      });
      expect(missing.status).toBe(404);
    } finally {
      srv.stop();
    }
  });

  test('with no token configured the server mints a random one and admin routes stay closed', async () => {
    // 公开仓库 + 0.0.0.0：未配置令牌时绝不能变成「无鉴权即管理员」
    const saved = process.env['KICKSTORM_ADMIN_TOKEN'];
    delete process.env['KICKSTORM_ADMIN_TOKEN'];
    const srv = startSoccerServer({ port: 0, enableLanBroadcast: false });
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      expect(srv.adminConfigured).toBe(false);
      expect(srv.adminToken).toMatch(/^[0-9a-f]{32}$/);
      const { roomId } = await createRoom(base, 'Unconfigured Admin', false);
      expect((await fetch(`${base}/api/admin/check`)).status).toBe(403);
      expect((await fetch(`${base}/api/rooms/${roomId}`, { method: 'DELETE' })).status).toBe(403);
      expect(
        (await fetch(`${base}/api/rooms/${roomId}/end`, { method: 'POST' })).status,
      ).toBe(403);
      // 随机令牌只在启动日志里；带上它才放行
      const check = await fetch(`${base}/api/admin/check`, {
        headers: { Authorization: `Bearer ${srv.adminToken}` },
      });
      expect(check.status).toBe(200);
      expect(await listRoomIds(base)).toContain(roomId);
    } finally {
      srv.stop();
      if (saved === undefined) delete process.env['KICKSTORM_ADMIN_TOKEN'];
      else process.env['KICKSTORM_ADMIN_TOKEN'] = saved;
    }
  });

  test('MCP admin tools require the admin bearer token and then work', async () => {
    const srv = startTestServer();
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      const sessionId = await openMcpSession(base);
      const list = await rpc(base, sessionId, 'tools/list', {});
      const tools = ((list.body.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
      expect(tools).toEqual(
        expect.arrayContaining(['admin_end_match', 'admin_kick_member', 'admin_delete_room']),
      );

      const { roomId } = await createRoom(base, 'MCP Admin', true);

      const denied = await toolCall(base, sessionId, 'admin_delete_room', { roomId });
      expect(denied.isError).toBe(true);
      expect((denied.structuredContent as { code: string }).code).toBe('ADMIN_REQUIRED');
      expect(await listRoomIds(base)).toContain(roomId);

      // 同一会话里出示过一次令牌，并不会让会话本身获得管理员身份：后续请求仍需带令牌
      const probe = await toolCall(base, sessionId, 'admin_end_match', { roomId: 'RM_NONE' }, adminHeaders());
      expect(probe.structuredContent).not.toHaveProperty('code', 'ADMIN_REQUIRED');
      const sticky = await toolCall(base, sessionId, 'admin_end_match', { roomId });
      expect((sticky.structuredContent as { code: string }).code).toBe('ADMIN_REQUIRED');

      const ended = await toolCall(
        base,
        sessionId,
        'admin_end_match',
        { roomId },
        adminHeaders(),
      );
      expect(ended.isError).toBeUndefined();
      expect((ended.structuredContent as { ok: boolean }).ok).toBe(true);

      const removed = await toolCall(
        base,
        sessionId,
        'admin_delete_room',
        { roomId, reason: '清理测试房间' },
        adminHeaders(),
      );
      expect(removed.isError).toBeUndefined();
      expect(await listRoomIds(base)).not.toContain(roomId);
    } finally {
      srv.stop();
    }
  });

  test('Agent 拿到的反馈协议与规则摘要来自同一份 GAME_CONFIG，三条接入路径一致', async () => {
    const srv = startTestServer();
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      // REST：数值取自 GAME_CONFIG，且 10 个 outcome 全部有说明
      const md = await (await fetch(`${base}/feedback-protocol.md`)).text();
      expect(md).toContain(`满力需按住 ${GAME_CONFIG.actions.shotMaxChargeSec}s`);
      expect(md).toContain(`未蓄力直接射门力度上限 ${GAME_CONFIG.actions.instantShotChargeCap}`);
      for (const outcome of [
        'rejected',
        'phase_blocked',
        'stunned',
        'no_ball',
        'insufficient_super',
        'on_cooldown',
        'charging',
        'moved',
        'executed',
        'switched',
      ]) {
        expect(md).toContain(`| \`${outcome}\` |`);
      }
      const info = (await (await fetch(`${base}/api/info`)).json()) as { feedbackProtocolUrls: string[] };
      expect(info.feedbackProtocolUrls.every((u) => u.endsWith('/feedback-protocol.md'))).toBe(true);
      expect(info.feedbackProtocolUrls.length).toBeGreaterThan(0);

      // MCP：initialize 引导读协议，资源可读，join_match 返回规则摘要
      const init = await rpc(base, '', 'initialize', {});
      expect((init.body.result as { instructions: string }).instructions).toContain(
        'soccer://feedback-protocol',
      );
      const sessionId = init.headers.get('mcp-session-id') ?? '';
      const listed = await rpc(base, sessionId, 'resources/list', {});
      const uris = (listed.body.result as { resources: Array<{ uri: string }> }).resources.map((r) => r.uri);
      expect(uris).toContain('soccer://feedback-protocol');
      const read = await rpc(base, sessionId, 'resources/read', { uri: 'soccer://feedback-protocol' });
      expect((read.body.result as { contents: Array<{ text: string }> }).contents[0].text).toContain(
        'ai_action_feedback',
      );

      const { roomId } = await createRoom(base, '协议验证');
      const joined = await toolCall(base, sessionId, 'join_match', {
        roomId,
        team: 'blue',
        slot: 0,
        name: 'ProtocolBot',
      });
      const mcpJoin = joined.structuredContent as {
        protocolUri: string;
        rules: {
          shooting: { fullChargeSec: number };
          maxInputHz: number;
          perceptionHz: number;
          outfieldSlots: Record<string, number[]>;
        };
      };
      expect(mcpJoin.protocolUri).toBe('soccer://feedback-protocol');
      expect(mcpJoin.rules.shooting.fullChargeSec).toBe(GAME_CONFIG.actions.shotMaxChargeSec);
      expect(mcpJoin.rules.maxInputHz).toBe(GAME_CONFIG.network.aiMaxCmdHz);
      expect(mcpJoin.rules.perceptionHz).toBe(GAME_CONFIG.network.broadcastHz);
      expect(mcpJoin.rules.outfieldSlots['2v2']).toEqual([0, 1]);

      // WebSocket：ai_joined 带同一份规则摘要
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
      await waitForMessage(ws, (m) => m.type === 'welcome');
      ws.send(
        JSON.stringify({ type: 'join_as_ai', roomId, team: 'red', slot: 0, name: 'WsProtoBot' }),
      );
      const aiJoined = await waitForMessage(ws, (m) => m.type === 'ai_joined');
      if (aiJoined.type !== 'ai_joined') throw new Error('expected ai_joined');
      expect(aiJoined.rules?.shooting.fullChargeSec).toBe(GAME_CONFIG.actions.shotMaxChargeSec);
      ws.close();
    } finally {
      srv.stop();
    }
  });
});
