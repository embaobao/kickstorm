import type {
  ActionKind,
  AgentTacticalStyle,
  ClientMessage,
  DelegateAgentOption,
  PlayerInputPayload,
  RoomConfig,
  ServerMessage,
} from '@lan-soccer/shared/protocol';
import type { TeamId } from '@lan-soccer/shared/config';

export type ConnectionState = 'connecting' | 'connected' | 'disconnected';

export interface NetworkHandlers {
  onConnectionChange: (state: ConnectionState, url: string) => void;
  onMessage: (msg: ServerMessage) => void;
  onPingUpdate: (rttMs: number) => void;
}

export interface ServerInfoResponse {
  service: string;
  port: number;
  lanIps: string[];
  wsUrls: string[];
  mcpUrls?: string[];
  skillUrls?: string[];
  roomCount: number;
}

/** 根据当前页面地址推导默认 WebSocket 服务地址。 */
export function resolveDefaultWsUrl(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  // 开发期 Vite 代理 /ws -> 3001；生产期服务端同端口提供静态页与 /ws
  return `${proto}//${window.location.host}/ws`;
}

/** 读取服务端 /api/info 获取本机局域网共享 IP。 */
export async function fetchServerInfo(wsUrl: string): Promise<ServerInfoResponse | null> {
  try {
    const httpBase = wsUrl
      .replace(/^wss:/, 'https:')
      .replace(/^ws:/, 'http:')
      .replace(/\/ws\/?$/, '');
    const res = await fetch(`${httpBase}/api/info`);
    if (!res.ok) return null;
    return (await res.json()) as ServerInfoResponse;
  } catch {
    return null;
  }
}

/**
 * 浏览器端 WebSocket 网络层：
 * - 自动断线重连（含比赛中断线 30s 内的凭证自动恢复）
 * - 每 2 秒 RTT Ping 检测
 */
export class NetworkClient {
  private ws: WebSocket | null = null;
  private url: string;
  private readonly handlers: NetworkHandlers;

  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private reconnectAttempt = 0;
  private manualClose = false;

  private activeSession: { roomId: string; reconnectToken: string } | null = null;

  constructor(initialUrl: string, handlers: NetworkHandlers) {
    this.url = initialUrl;
    this.handlers = handlers;
  }

  getUrl(): string {
    return this.url;
  }

  setSessionForReconnect(session: { roomId: string; reconnectToken: string } | null): void {
    this.activeSession = session;
  }

  connect(newUrl?: string): void {
    if (newUrl && newUrl.trim()) {
      this.url = newUrl.trim();
    }
    this.manualClose = false;
    this.clearTimers();
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }

    this.handlers.onConnectionChange('connecting', this.url);
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url);
    } catch {
      this.handlers.onConnectionChange('disconnected', this.url);
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;

    socket.onopen = () => {
      this.reconnectAttempt = 0;
      this.handlers.onConnectionChange('connected', this.url);
      this.startPingLoop();

      // 若此前在比赛中意外断线，自动提交重连凭证恢复球员控制
      if (this.activeSession) {
        this.send({
          type: 'reconnect',
          roomId: this.activeSession.roomId,
          reconnectToken: this.activeSession.reconnectToken,
        });
      }
    };

    socket.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as ServerMessage;
        if (msg.type === 'pong') {
          this.handlers.onPingUpdate(Math.max(0, Math.round(performance.now() - msg.clientTime)));
          return;
        }
        this.handlers.onMessage(msg);
      } catch {
        // 忽略非法帧
      }
    };

    socket.onerror = () => {
      // close 回调会负责状态更新与重连
    };

    socket.onclose = () => {
      this.clearTimers();
      this.handlers.onConnectionChange('disconnected', this.url);
      if (!this.manualClose) {
        this.scheduleReconnect();
      }
    };
  }

  disconnect(): void {
    this.manualClose = true;
    this.clearTimers();
    this.ws?.close();
    this.ws = null;
  }

  send(msg: ClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  requestRoomList(): void {
    this.send({ type: 'list_rooms' });
  }

  createRoom(
    nickname: string,
    config: Partial<RoomConfig>,
    spectator = false,
    delegateAgent?: DelegateAgentOption,
  ): void {
    this.send({ type: 'create_room', nickname, config, spectator, delegateAgent });
  }

  joinRoom(
    roomId: string,
    nickname: string,
    team?: TeamId,
    spectator = false,
    delegateAgent?: DelegateAgentOption,
  ): void {
    this.send({ type: 'join_room', roomId, nickname, team, spectator, delegateAgent });
  }

  renameSlot(playerId: string, name: string): void {
    this.send({ type: 'rename_slot', playerId, name });
  }

  setSpectator(spectator: boolean, team?: TeamId): void {
    this.send({ type: 'set_spectator', spectator, team });
  }

  spawnDemoAgent(team: TeamId, slot: number, name: string, style: AgentTacticalStyle): void {
    this.send({ type: 'spawn_demo_agent', team, slot, name, style });
  }

  fillDemoAgents(): void {
    this.send({ type: 'fill_demo_agents' });
  }

  updateAgentStrategy(
    playerId: string,
    opts: {
      style?: AgentTacticalStyle;
      directive?: string;
      immediateAction?: Exclude<ActionKind, 'none' | 'switch'>;
    },
  ): void {
    this.send({
      type: 'update_agent_strategy',
      playerId,
      style: opts.style,
      directive: opts.directive,
      immediateAction: opts.immediateAction,
    });
  }

  kickSlotAgent(playerId: string): void {
    this.send({ type: 'kick_slot_agent', playerId });
  }

  leaveRoom(): void {
    this.activeSession = null;
    this.send({ type: 'leave_room' });
  }

  setReady(ready: boolean): void {
    this.send({ type: 'set_ready', ready });
  }

  startMatch(): void {
    this.send({ type: 'start_match' });
  }

  rematch(): void {
    this.send({ type: 'rematch' });
  }

  pauseSingle(paused: boolean): void {
    this.send({ type: 'pause_single', paused });
  }

  sendInput(input: PlayerInputPayload): void {
    this.send({ type: 'player_input', input });
  }

  private startPingLoop(): void {
    this.pingTimer = window.setInterval(() => {
      this.send({ type: 'ping', clientTime: performance.now() });
    }, 2000);
    this.send({ type: 'ping', clientTime: performance.now() });
  }

  private scheduleReconnect(): void {
    const delayMs = Math.min(6000, 900 * Math.pow(1.45, this.reconnectAttempt++));
    this.reconnectTimer = window.setTimeout(() => this.connect(), delayMs);
  }

  private clearTimers(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
