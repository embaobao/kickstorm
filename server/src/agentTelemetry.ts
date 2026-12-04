import type {
  ActionKind,
  AgentBehaviorEvent,
  AgentSource,
  AgentTacticalStyle,
  AgentTelemetry,
  PlayerState,
} from '@lan-soccer/shared/protocol';
import type { MatchState } from './match';

interface SlotTelemetryState {
  source: AgentSource;
  style?: AgentTacticalStyle;
  moveX: number;
  moveZ: number;
  lastAction: ActionKind;
  lastCharge: number;
  targetX?: number;
  targetZ?: number;
  lastThought: string;
  recentCmdTimestamps: number[];
  totalCommands: number;
  rejectedCommands: number;
  shoots: number;
  passes: number;
  tackles: number;
  superShots: number;
  sprints: number;
  lastActiveMs: number;
  lastMoveLogMs: number;
}

const MAX_LOG_SIZE = 120;
const MOVE_LOG_INTERVAL_MS = 550;

/**
 * 房间级 Agent 遥测与操作行为日志记录器：
 * - 实时维护每个球员槽位的操控向量、动作计数、指令频率与最近战术思考
 * - 对高频纯移动事件做节流，对关键动作/思考变化/生命周期事件实时入队推送
 */
export class RoomTelemetryStore {
  private readonly slots = new Map<string, SlotTelemetryState>();
  private readonly events: AgentBehaviorEvent[] = [];
  private nextEventId = 1;

  initSlots(players: PlayerState[]): void {
    this.slots.clear();
    for (const p of players) {
      this.slots.set(p.id, this.createEmptySlot('builtin'));
    }
  }

  private createEmptySlot(source: AgentSource): SlotTelemetryState {
    return {
      source,
      moveX: 0,
      moveZ: 0,
      lastAction: 'none',
      lastCharge: 0,
      lastThought: '',
      recentCmdTimestamps: [],
      totalCommands: 0,
      rejectedCommands: 0,
      shoots: 0,
      passes: 0,
      tackles: 0,
      superShots: 0,
      sprints: 0,
      lastActiveMs: 0,
      lastMoveLogMs: 0,
    };
  }

  private ensureSlot(playerId: string, source: AgentSource): SlotTelemetryState {
    let st = this.slots.get(playerId);
    if (!st) {
      st = this.createEmptySlot(source);
      this.slots.set(playerId, st);
    }
    return st;
  }

  setSlotSource(playerId: string, source: AgentSource): void {
    const st = this.ensureSlot(playerId, source);
    st.source = source;
    if (source === 'builtin') {
      st.style = undefined;
      st.lastThought = '';
      st.moveX = 0;
      st.moveZ = 0;
      st.lastAction = 'none';
    }
  }

  setSlotStyle(playerId: string, style: AgentTacticalStyle | undefined): void {
    const st = this.ensureSlot(playerId, 'demo');
    st.style = style;
  }

  recordLifecycle(
    match: MatchState,
    playerId: string,
    kind: 'join' | 'leave' | 'rename',
    source: AgentSource,
    thought?: string,
    nowMs = Date.now(),
  ): AgentBehaviorEvent | null {
    const p = match.players.find((pl) => pl.id === playerId);
    if (!p) return null;
    const st = this.ensureSlot(playerId, source);
    st.source = source;
    st.lastActiveMs = nowMs;
    if (thought) st.lastThought = thought;

    const ev: AgentBehaviorEvent = {
      id: this.nextEventId++,
      tick: match.tick,
      timestamp: nowMs,
      playerId: p.id,
      agentName: p.label,
      team: p.team,
      controller: p.controller,
      source,
      kind,
      moveX: 0,
      moveZ: 0,
      action: 'none',
      thought,
      accepted: true,
    };
    this.pushEvent(ev);
    return ev;
  }

  recordAction(params: {
    match: MatchState;
    playerId: string;
    source: AgentSource;
    moveX: number;
    moveZ: number;
    action: ActionKind;
    charge?: number;
    targetX?: number;
    targetZ?: number;
    thought?: string;
    accepted: boolean;
    rejectReason?: string;
    nowMs?: number;
  }): AgentBehaviorEvent | null {
    const nowMs = params.nowMs ?? Date.now();
    const p = params.match.players.find((pl) => pl.id === params.playerId);
    if (!p) return null;

    const st = this.ensureSlot(params.playerId, params.source);
    st.source = params.source;
    st.lastActiveMs = nowMs;
    st.recentCmdTimestamps.push(nowMs);
    this.pruneTimestamps(st, nowMs);

    const prevThought = st.lastThought;

    if (!params.accepted) {
      st.rejectedCommands++;
      const ev: AgentBehaviorEvent = {
        id: this.nextEventId++,
        tick: params.match.tick,
        timestamp: nowMs,
        playerId: p.id,
        agentName: p.label,
        team: p.team,
        controller: p.controller,
        source: params.source,
        kind: 'rejected',
        moveX: Number(params.moveX.toFixed(2)),
        moveZ: Number(params.moveZ.toFixed(2)),
        action: params.action,
        thought: params.thought,
        accepted: false,
        rejectReason: params.rejectReason,
      };
      this.pushEvent(ev);
      return ev;
    }

    st.totalCommands++;
    st.moveX = params.moveX;
    st.moveZ = params.moveZ;
    st.lastAction = params.action;
    st.lastCharge = params.charge ?? 0;
    st.targetX = params.targetX;
    st.targetZ = params.targetZ;
    if (params.thought) st.lastThought = params.thought;

    switch (params.action) {
      case 'shoot':
        st.shoots++;
        break;
      case 'pass':
        st.passes++;
        break;
      case 'tackle':
        st.tackles++;
        break;
      case 'super_shot':
        st.superShots++;
        break;
      case 'sprint':
        st.sprints++;
        break;
    }

    const isNotableAction = params.action !== 'none';
    const thoughtChanged = Boolean(params.thought && params.thought !== prevThought);
    const moveMagnitude = Math.hypot(params.moveX, params.moveZ);
    const shouldLogMove =
      moveMagnitude > 0.15 && nowMs - st.lastMoveLogMs >= MOVE_LOG_INTERVAL_MS;

    if (!isNotableAction && !thoughtChanged && !shouldLogMove) {
      return null;
    }
    if (!isNotableAction) {
      st.lastMoveLogMs = nowMs;
    }

    const ev: AgentBehaviorEvent = {
      id: this.nextEventId++,
      tick: params.match.tick,
      timestamp: nowMs,
      playerId: p.id,
      agentName: p.label,
      team: p.team,
      controller: p.controller,
      source: params.source,
      kind: 'action',
      moveX: Number(params.moveX.toFixed(2)),
      moveZ: Number(params.moveZ.toFixed(2)),
      action: params.action,
      charge: params.charge !== undefined ? Number(params.charge.toFixed(2)) : undefined,
      targetX: params.targetX !== undefined ? Number(params.targetX.toFixed(2)) : undefined,
      targetZ: params.targetZ !== undefined ? Number(params.targetZ.toFixed(2)) : undefined,
      thought: params.thought,
      accepted: true,
    };
    this.pushEvent(ev);
    return ev;
  }

  snapshot(players: PlayerState[], nowMs = Date.now()): AgentTelemetry[] {
    return players.map((p) => {
      const st = this.ensureSlot(p.id, p.controller === 'external_ai' ? 'ws' : 'builtin');
      this.pruneTimestamps(st, nowMs);
      return {
        playerId: p.id,
        team: p.team,
        slot: p.slot,
        role: p.role,
        name: p.label,
        controller: p.controller,
        source: p.controller === 'external_ai' ? st.source : 'builtin',
        style: p.controller === 'external_ai' ? st.style : undefined,
        moveX: Number(st.moveX.toFixed(2)),
        moveZ: Number(st.moveZ.toFixed(2)),
        lastAction: st.lastAction,
        lastCharge: Number(st.lastCharge.toFixed(2)),
        targetX: st.targetX !== undefined ? Number(st.targetX.toFixed(2)) : undefined,
        targetZ: st.targetZ !== undefined ? Number(st.targetZ.toFixed(2)) : undefined,
        lastThought: st.lastThought,
        cmdRateHz: st.recentCmdTimestamps.length,
        totalCommands: st.totalCommands,
        rejectedCommands: st.rejectedCommands,
        shoots: st.shoots,
        passes: st.passes,
        tackles: st.tackles,
        superShots: st.superShots,
        sprints: st.sprints,
        lastActiveMs: st.lastActiveMs,
      };
    });
  }

  getRecentEvents(playerId?: string, limit = 50): AgentBehaviorEvent[] {
    const filtered = playerId
      ? this.events.filter((e) => e.playerId === playerId)
      : this.events;
    const clamped = Math.max(1, Math.min(MAX_LOG_SIZE, limit));
    return filtered.slice(-clamped);
  }

  private pushEvent(ev: AgentBehaviorEvent): void {
    this.events.push(ev);
    if (this.events.length > MAX_LOG_SIZE) {
      this.events.splice(0, this.events.length - MAX_LOG_SIZE);
    }
  }

  private pruneTimestamps(st: SlotTelemetryState, nowMs: number): void {
    const cutoff = nowMs - 1000;
    while (st.recentCmdTimestamps.length > 0 && st.recentCmdTimestamps[0] < cutoff) {
      st.recentCmdTimestamps.shift();
    }
  }
}
