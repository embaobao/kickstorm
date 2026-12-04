#!/usr/bin/env bun
/**
 * LAN Soccer 3D Stdio MCP 桥接入口：
 * - 将标准 stdio JSON-RPC 2.0 报文透传至运行中的主服务器 `POST <LAN_SOCCER_URL>/mcp`
 * - 与 Streamable HTTP MCP 共用唯一工具实现，适配所有仅支持 stdio 的 MCP 客户端
 *
 * 用法：
 *   LAN_SOCCER_URL=http://127.0.0.1:3001 bun run mcp
 */

const baseUrl = (process.env.LAN_SOCCER_URL || 'http://127.0.0.1:3001').replace(/\/+$/, '');
const mcpEndpoint = `${baseUrl}/mcp`;
let sessionId = '';

async function forwardLine(line: string): Promise<void> {
  const trimmed = line.trim();
  if (!trimmed) return;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;

  try {
    const res = await fetch(mcpEndpoint, {
      method: 'POST',
      headers,
      body: trimmed,
    });
    const newSid = res.headers.get('mcp-session-id');
    if (newSid) sessionId = newSid;

    if (res.status === 202 || res.status === 204) return;
    const body = await res.text();
    if (body.trim()) {
      process.stdout.write(`${body.trim()}\n`);
    }
  } catch (err) {
    let id: unknown = null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && 'id' in parsed) {
        id = parsed.id ?? null;
      }
    } catch {
      id = null;
    }
    if (id !== null) {
      const errorResp = {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32000,
          message: `无法连接 LAN Soccer 3D 服务 (${mcpEndpoint}): ${err instanceof Error ? err.message : String(err)}`,
        },
      };
      process.stdout.write(`${JSON.stringify(errorResp)}\n`);
    }
  }
}

const decoder = new TextDecoder();

async function main(): Promise<void> {
  let buffer = '';
  const reader = Bun.stdin.stream().getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newlineIdx = buffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      await forwardLine(line);
      newlineIdx = buffer.indexOf('\n');
    }
  }
  if (buffer.trim()) {
    await forwardLine(buffer);
  }
  if (sessionId) {
    await fetch(mcpEndpoint, {
      method: 'DELETE',
      headers: { 'Mcp-Session-Id': sessionId },
    }).catch(() => {});
  }
}

void main();
