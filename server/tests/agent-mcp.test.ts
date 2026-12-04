import { describe, expect, test } from 'bun:test';
import type { ServerMessage } from '@lan-soccer/shared/protocol';
import { getLocalLanAddresses } from '../src/lanDiscovery';
import { startSoccerServer } from '../src/index';
import { parseVoiceCommand } from '../../client/src/voice';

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

async function mcpCall(
  baseHttp: string,
  method: string,
  params?: Record<string, unknown>,
  id = 1,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${baseHttp}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

describe('LAN Discovery, MCP Server, Skill & Anti-Cheat Human-Agent Parity', () => {
  test('getLocalLanAddresses filters link-local 169.254.* and returns non-empty list', () => {
    const ips = getLocalLanAddresses();
    expect(ips.length).toBeGreaterThan(0);
    for (const ip of ips) {
      expect(ip.startsWith('169.254.')).toBe(false);
    }
  });

  test('parseVoiceCommand parses Chinese/English actions, movement directions, and coach tactics', () => {
    const shootCmd = parseVoiceCommand('快冲刺往右射门', 1);
    expect(shootCmd?.action).toBe('shoot');
    expect(shootCmd?.sprint).toBe(true);
    expect(shootCmd?.moveX).toBe(1);

    const coachCmd = parseVoiceCommand('全军压上，准备放超级射门', 1);
    expect(coachCmd?.style).toBe('attack');
    expect(coachCmd?.action).toBe('super_shot');

    const forwardBlue = parseVoiceCommand('往前推进', -1);
    expect(forwardBlue?.moveX).toBe(-1);

    expect(parseVoiceCommand('今天天气不错', 1)).toBeNull();
  });

  test('MCP Streamable HTTP: setup_agent_match 2v2 full-slot naming, GK symmetry guard, send_action feedback & strategy', async () => {
    const srv = startSoccerServer({ port: 0, enableLanBroadcast: false });
    const baseHttp = `http://127.0.0.1:${srv.port}`;

    try {
      // 1. 验证 /skill/SKILL.md 直连可读且包含人机同权反外挂规则
      const skillRes = await fetch(`${baseHttp}/skill/SKILL.md`);
      expect(skillRes.status).toBe(200);
      const skillText = await skillRes.text();
      expect(skillText).toContain('setup_agent_match');
      expect(skillText).toContain('ai_action_feedback');
      expect(skillText).toContain('Anti-Cheat Human Parity');

      // 2. MCP initialize & tools/list
      const initRes = await mcpCall(baseHttp, 'initialize', {});
      expect((initRes.result as { protocolVersion: string }).protocolVersion).toBe('2025-03-26');

      // 验证未知/过期 Mcp-Session-Id 返回 404（MCP 2025-03-26 Streamable HTTP 规范）
      const staleRes = await fetch(`${baseHttp}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'mcp_expired_999' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list', params: {} }),
      });
      expect(staleRes.status).toBe(404);

      const toolsRes = await mcpCall(baseHttp, 'tools/list', {}, 2);
      const toolNames = (
        (toolsRes.result as { tools: Array<{ name: string }> }).tools ?? []
      ).map((t) => t.name);
      expect(toolNames).toContain('setup_agent_match');
      expect(toolNames).toContain('set_agent_strategy');
      expect(toolNames).toContain('send_action');
      expect(toolNames).toContain('rename_agent');

      // 3. 一键代理开 2v2 全员命名赛（4 名前锋 Agent + 2 名门将自定义名称）
      const setupRes = await mcpCall(
        baseHttp,
        'tools/call',
        {
          name: 'setup_agent_match',
          arguments: {
            roomName: 'MCP 2v2 公平巅峰赛',
            mode: '2v2',
            durationSec: 120,
            autoStart: true,
            roster: [
              { team: 'red', slot: 0, name: '烈焰7号', style: 'attack' },
              { team: 'red', slot: 1, name: '魔笛10号', style: 'pass_and_move' },
              { team: 'blue', slot: 0, name: '冰霜9号', style: 'press' },
              { team: 'blue', slot: 1, name: '铁闸4号', style: 'defend' },
            ],
            slotRenames: {
              red_2: '红狮门神',
              blue_2: '蓝鲸圣手',
            },
          },
        },
        3,
      );
      const setupStructured = (
        setupRes.result as {
          structuredContent: {
            roomId: string;
            inviteUrls: string[];
            watchUrls: string[];
            agents: Array<{ playerId: string; name: string; agentId: string }>;
          };
        }
      ).structuredContent;

      expect(setupStructured.roomId).toMatch(/^RM_/);
      expect(setupStructured.inviteUrls.length).toBeGreaterThan(0);
      expect(setupStructured.watchUrls[0]).toContain('spectate=1');
      expect(setupStructured.agents.length).toBe(4);

      // 校验 2v2 全部 6 个槽位名称均已生效且门将仍为对称内置 AI
      const detailRes = await fetch(`${baseHttp}/api/rooms/${setupStructured.roomId}`);
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as {
        slots: Array<{ playerId: string; name: string; source: string }>;
      };
      const playerMap = new Map(detail.slots.map((p) => [p.playerId, p]));
      expect(playerMap.get('red_0')?.name).toBe('烈焰7号');
      expect(playerMap.get('red_1')?.name).toBe('魔笛10号');
      expect(playerMap.get('red_2')?.name).toBe('红狮门神');
      expect(playerMap.get('red_2')?.source).toBe('builtin');
      expect(playerMap.get('blue_0')?.name).toBe('冰霜9号');
      expect(playerMap.get('blue_1')?.name).toBe('铁闸4号');
      expect(playerMap.get('blue_2')?.name).toBe('蓝鲸圣手');
      expect(playerMap.get('blue_2')?.source).toBe('builtin');

      // 4. 反外挂：外部 Agent 尝试接管门将槽位必须被拒绝（GOALKEEPER_RESERVED）
      const gkReject = await mcpCall(
        baseHttp,
        'tools/call',
        {
          name: 'join_match',
          arguments: {
            roomId: setupStructured.roomId,
            team: 'red',
            slot: 2,
            name: '违规门将Agent',
          },
        },
        4,
      );
      const gkRejectData = (
        gkReject.result as { structuredContent: { ok: boolean; code: string } }
      ).structuredContent;
      expect(gkRejectData.ok).toBe(false);
      expect(gkRejectData.code).toBe('GOALKEEPER_RESERVED');

      // 5. MCP send_action（对合法前锋 Agent 下发并发冲刺 + 蓄力 + waitTick 返回精确反馈与新观测）
      const red0AgentId = setupStructured.agents.find((a) => a.playerId === 'red_0')!.agentId;
      const actRes = await mcpCall(
        baseHttp,
        'tools/call',
        {
          name: 'send_action',
          arguments: {
            agentId: red0AgentId,
            moveX: 1,
            moveZ: 0.2,
            sprint: true,
            charging: true,
            action: 'none',
            thought: '右路冲刺并提前蓄力',
            waitTick: true,
          },
        },
        5,
      );
      const actData = (
        actRes.result as {
          structuredContent: {
            ok: boolean;
            feedback: {
              accepted: boolean;
              outcome: string;
              self: { facing: number; chargeRatio: number };
            };
            observation: { self: { id: string } };
          };
        }
      ).structuredContent;
      expect(actData.ok).toBe(true);
      expect(actData.feedback.accepted).toBe(true);
      expect(typeof actData.feedback.self.facing).toBe('number');
      expect(typeof actData.feedback.self.chargeRatio).toBe('number');
      expect(actData.observation.self.id).toBe('red_0');

      // 6. 验证 set_agent_strategy & 行为流记录 & 邀请文档接口
      const stratRes = await mcpCall(
        baseHttp,
        'tools/call',
        {
          name: 'set_agent_strategy',
          arguments: {
            roomId: setupStructured.roomId,
            playerId: 'red_0',
            style: 'pass_and_move',
            directive: '多和魔笛10号二过一配合',
          },
        },
        6,
      );
      expect((stratRes.result as { structuredContent: { ok: boolean } }).structuredContent.ok).toBe(true);

      const invMdRes = await fetch(
        `${baseHttp}/api/rooms/${setupStructured.roomId}/invite?format=markdown`,
      );
      expect(invMdRes.status).toBe(200);
      expect(await invMdRes.text()).toContain('MCP 2v2 公平巅峰赛');

      const logRes = await fetch(`${baseHttp}/api/rooms/${setupStructured.roomId}/behavior`);
      expect(logRes.status).toBe(200);
      const logJson = (await logRes.json()) as { events: Array<{ thought?: string }> };
      expect(logJson.events.some((e) => e.thought?.includes('二过一配合'))).toBe(true);
    } finally {
      srv.stop();
    }
  });

  test('Human-Agent fair parity: unified 30Hz obs, 2v2 switch cooldown, HUMAN_IN_MATCH guard, coach orders & 2-human multiplayer', async () => {
    const srv = startSoccerServer({ port: 0, enableLanBroadcast: false });
    const baseHttp = `http://127.0.0.1:${srv.port}`;
    const wsUrl = `ws://127.0.0.1:${srv.port}/ws`;

    try {
      // 1. 人类房主创建 2v2 房间并派代理 Agent 踢 red_0
      const p1 = new WebSocket(wsUrl);
      await waitForMessage(p1, (m) => m.type === 'welcome');
      p1.send(
        JSON.stringify({
          type: 'create_room',
          nickname: '房主A',
          config: { name: '2v2 公平联机验证', mode: '2v2', durationSec: 120 },
          delegateAgent: { name: '房主的闪电AI', style: 'attack' },
        }),
      );
      const p1Joined = await waitForMessage(p1, (m) => m.type === 'room_joined');
      if (p1Joined.type !== 'room_joined') throw new Error('expected room_joined');
      expect(p1Joined.delegatedPlayerId).toBe('red_0');
      const { roomId } = p1Joined;

      // 2. 第二位人类加入红队空位（确认不会误顶掉 red_0 的代理 Agent）
      const p2 = new WebSocket(wsUrl);
      await waitForMessage(p2, (m) => m.type === 'welcome');
      p2.send(
        JSON.stringify({
          type: 'join_room',
          roomId,
          nickname: '好友B',
          team: 'red',
        }),
      );
      const p2Joined = await waitForMessage(p2, (m) => m.type === 'room_joined');
      if (p2Joined.type !== 'room_joined') throw new Error('expected room_joined');
      expect(p2Joined.controlledPlayerId).toBe('red_1');

      // 3. 反外挂：MCP 不能改人类槽位名，且有真人在场时禁止 play_autonomous_steps
      const renameHumanRes = await mcpCall(
        baseHttp,
        'tools/call',
        {
          name: 'rename_agent',
          arguments: { roomId, playerId: 'red_1', name: '恶意改名' },
        },
        10,
      );
      expect((renameHumanRes.result as { structuredContent: { ok: boolean } }).structuredContent.ok).toBe(false);

      const mcpJoinBlue = await mcpCall(
        baseHttp,
        'tools/call',
        {
          name: 'join_match',
          arguments: { roomId, team: 'blue', slot: 1, name: 'MCP策应' },
        },
        11,
      );
      const blue1AgentId = (
        mcpJoinBlue.result as { structuredContent: { agentId: string } }
      ).structuredContent.agentId;

      const autoDenied = await mcpCall(
        baseHttp,
        'tools/call',
        {
          name: 'play_autonomous_steps',
          arguments: { agentId: blue1AgentId, steps: 5 },
        },
        12,
      );
      const autoDeniedData = (
        autoDenied.result as { structuredContent: { ok: boolean; code: string } }
      ).structuredContent;
      expect(autoDeniedData.ok).toBe(false);
      expect(autoDeniedData.code).toBe('HUMAN_IN_MATCH');

      // 4. 外部 WS Agent 接入蓝队 blue_0：即使不传/乱传频率，观测频率严格与人类统一为 30Hz
      const extWs = new WebSocket(wsUrl);
      await waitForMessage(extWs, (m) => m.type === 'welcome');
      extWs.send(
        JSON.stringify({
          type: 'join_as_ai',
          roomId,
          team: 'blue',
          slot: 0,
          name: '公平蓝星',
        }),
      );
      const aiJoined = await waitForMessage(extWs, (m) => m.type === 'ai_joined');
      if (aiJoined.type !== 'ai_joined') throw new Error('expected ai_joined');
      expect(aiJoined.tickRateHz).toBe(30);
      expect(aiJoined.playerId).toBe('blue_0');

      // 5. 开赛后，外部 Agent 发送带 seq + sprint 的动作，立刻收到 ai_action_feedback
      p1.send(JSON.stringify({ type: 'start_match' }));
      await waitForMessage(extWs, (m) => m.type === 'ai_observation');

      extWs.send(
        JSON.stringify({
          type: 'ai_action',
          seq: 7,
          moveX: -1,
          moveZ: 0.2,
          sprint: true,
          action: 'none',
          thought: '公平 60Hz 并发冲刺',
        }),
      );
      const fb1 = await waitForMessage(
        extWs,
        (m) => m.type === 'ai_action_feedback' && m.seq === 7,
      );
      if (fb1.type !== 'ai_action_feedback') throw new Error('expected feedback');
      expect(fb1.accepted).toBe(true);
      expect(fb1.playerId).toBe('blue_0');

      // 释放 blue_1 后验证 2v2 switch 切人与 400ms 冷却一致
      await mcpCall(baseHttp, 'tools/call', { name: 'leave_match', arguments: { agentId: blue1AgentId } }, 13);
      await Bun.sleep(25);
      extWs.send(
        JSON.stringify({
          type: 'ai_action',
          seq: 8,
          moveX: 0,
          moveZ: 0,
          action: 'switch',
          thought: '2v2 切人协防',
        }),
      );
      const fbSwitch = await waitForMessage(
        extWs,
        (m) => m.type === 'ai_action_feedback' && m.seq === 8,
      );
      if (fbSwitch.type !== 'ai_action_feedback') throw new Error('expected switch feedback');
      expect(fbSwitch.outcome).toBe('switched');
      expect(fbSwitch.playerId).toBe('blue_1');

      // 立即再次切人应命中与人类相同的 400ms 冷却
      await Bun.sleep(25);
      extWs.send(
        JSON.stringify({
          type: 'ai_action',
          seq: 9,
          moveX: 0,
          moveZ: 0,
          action: 'switch',
        }),
      );
      const fbSwitchCd = await waitForMessage(
        extWs,
        (m) => m.type === 'ai_action_feedback' && m.seq === 9,
      );
      if (fbSwitchCd.type !== 'ai_action_feedback') throw new Error('expected cooldown feedback');
      expect(fbSwitchCd.outcome).toBe('on_cooldown');

      // 6. 人类通过界面下发实时策略指令 -> 外部 WS Agent 收到 agent_coach_order
      p1.send(
        JSON.stringify({
          type: 'update_agent_strategy',
          playerId: 'blue_1',
          style: 'press',
          directive: '全场高位紧逼！',
        }),
      );
      const coachOrder = await waitForMessage(extWs, (m) => m.type === 'agent_coach_order');
      if (coachOrder.type !== 'agent_coach_order') throw new Error('expected coach order');
      expect(coachOrder.style).toBe('press');
      expect(coachOrder.directive).toContain('高位紧逼');

      p1.close();
      p2.close();
      extWs.close();
    } finally {
      srv.stop();
    }
  });

  test('stdio MCP bridge (mcp/server.ts) responds to JSON-RPC initialize & tools/list', async () => {
    const srv = startSoccerServer({ port: 0, enableLanBroadcast: false });
    const mcpUrl = `http://127.0.0.1:${srv.port}/mcp`;

    try {
      const proc = Bun.spawn(['bun', 'run', 'mcp/server.ts'], {
        cwd: `${import.meta.dir}/../..`,
        env: { ...process.env, LAN_SOCCER_MCP_URL: mcpUrl },
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });

      const reqs =
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) +
        '\n' +
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) +
        '\n';
      proc.stdin.write(reqs);
      proc.stdin.end();

      const stdout = await new Response(proc.stdout).text();
      await proc.exited;
      const lines = stdout
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { id: number; result?: Record<string, unknown> });

      expect(lines.length).toBe(2);
      expect(lines[0].id).toBe(1);
      expect((lines[0].result as { protocolVersion: string }).protocolVersion).toBe('2025-03-26');
      expect(lines[1].id).toBe(2);
      const tools = (lines[1].result as { tools: Array<{ name: string }> }).tools;
      expect(tools.some((t) => t.name === 'setup_agent_match')).toBe(true);
    } finally {
      srv.stop();
    }
  });
});
