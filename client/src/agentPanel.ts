import type { TeamId } from '@lan-soccer/shared/config';
import type {
  ActionKind,
  AgentBehaviorEvent,
  AgentSource,
  AgentTacticalStyle,
  AgentTelemetry,
  PlayerState,
  RoomMemberInfo,
} from '@lan-soccer/shared/protocol';

const ACTION_LABELS: Record<string, string> = {
  shoot: '射门',
  super_shot: '超级射门',
  pass: '传球',
  tackle: '铲球',
  sprint: '冲刺',
  switch: '切人',
  none: '移动',
};

const SOURCE_LABELS: Record<AgentSource, string> = {
  mcp: 'MCP',
  ws: 'WS',
  demo: '演示',
  builtin: '内置',
};

const STYLE_OPTIONS: Array<{ value: AgentTacticalStyle; label: string }> = [
  { value: 'attack', label: '全力进攻' },
  { value: 'balanced', label: '攻守均衡' },
  { value: 'pass_and_move', label: '传控配合' },
  { value: 'press', label: '高位逼抢' },
  { value: 'defend', label: '稳守反击' },
];

export interface AgentPanelActions {
  onRenameSlot: (playerId: string, newName: string) => void;
  onSpawnDemoAgent: (team: TeamId, slot: number, name: string, style: AgentTacticalStyle) => void;
  onKickSlotAgent: (playerId: string) => void;
  onNotify: (msg: string) => void;
}

export interface AgentConnectEndpoints {
  httpBase: string;
  mcpUrl: string;
  skillUrl: string;
  feedbackProtocolUrl: string;
  wsUrl: string;
}

export function deriveEndpoints(wsUrl: string): AgentConnectEndpoints {
  const httpBase = wsUrl
    .replace(/^wss:/, 'https:')
    .replace(/^ws:/, 'http:')
    .replace(/\/ws\/?$/, '');
  return {
    httpBase,
    mcpUrl: `${httpBase}/mcp`,
    skillUrl: `${httpBase}/skill/SKILL.md`,
    feedbackProtocolUrl: `${httpBase}/feedback-protocol.md`,
    wsUrl,
  };
}

export async function copyToClipboard(
  text: string,
  label: string,
  onNotify: (m: string) => void,
): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    onNotify(`已复制 ${label}`);
  } catch {
    onNotify(`请手动复制：${text}`);
  }
}

/** 渲染 MCP / Skill / WebSocket 接入卡片，支持一键复制接入配置。 */
export function renderConnectGuide(
  container: HTMLElement,
  endpoints: AgentConnectEndpoints,
  roomId: string | null,
  onNotify: (m: string) => void,
): void {
  const mcpConfigJson = JSON.stringify(
    {
      mcpServers: {
        'pitch-pulse-3d': {
          url: endpoints.mcpUrl,
        },
      },
    },
    null,
    2,
  );
  const roomArg = roomId ? `--room=${roomId} ` : '';
  const tsCmd = `bun run ai:ts -- --url=${endpoints.wsUrl} ${roomArg}--team=blue --slot=0 --name=StarBot`;
  const skillPrompt = roomId
    ? `请先阅读 ${endpoints.skillUrl} 与房间描述 ${endpoints.httpBase}/api/rooms/${roomId}/invite?format=markdown，先询问参与人选择「亲自踢 / Agent替玩 / 观战」与命名，再通过 MCP ${endpoints.mcpUrl} 公平接入房间 ${roomId}。`
    : `请先阅读 ${endpoints.skillUrl}，先询问我要「亲自踢 / Agent替玩 / 观战」、赛制(1v1或2v2)与角色名，然后调用 MCP ${endpoints.mcpUrl} 的 setup_agent_match 帮我开局并发回直达链接。`;
  const protocolPrompt = `接入前请先完整阅读 ${endpoints.feedbackProtocolUrl}（消息时间线、每个 ai_action_feedback outcome 的含义与下一步、蓄力与冷却数值、服务端主动推送），再${roomId ? `加入房间 ${roomId}` : '创建或加入房间'}开始比赛。`;

  container.innerHTML = '';

  const rows: Array<{
    tag: string;
    title: string;
    value: string;
    copyValue: string;
    copyLabel: string;
    btnText: string;
  }> = [
    {
      tag: 'MCP',
      title: 'MCP Streamable HTTP（直连即用，支持代理开局与公平单步操控）',
      value: endpoints.mcpUrl,
      copyValue: mcpConfigJson,
      copyLabel: 'MCP 配置 JSON',
      btnText: '复制 JSON',
    },
    {
      tag: 'SKILL',
      title: 'Agent Skill 直连地址（含询问流程、人机同权规则与坐标系）',
      value: endpoints.skillUrl,
      copyValue: skillPrompt,
      copyLabel: 'Agent 接入提示词',
      btnText: '复制提示词',
    },
    {
      tag: 'PROTO',
      title: 'Agent 实时交互与反馈协议（服务端按物理参数实时生成：每个 outcome 的含义与下一步、蓄力与冷却数值）',
      value: endpoints.feedbackProtocolUrl,
      copyValue: protocolPrompt,
      copyLabel: 'Agent 协议阅读提示词',
      btnText: '复制提示词',
    },
    {
      tag: 'WS',
      title: 'WebSocket 实时直连命令（30Hz 公平观测 / 60Hz 输入 / 即时回执）',
      value: tsCmd,
      copyValue: tsCmd,
      copyLabel: 'TS Agent 启动命令',
      btnText: '复制命令',
    },
  ];

  for (const r of rows) {
    const line = document.createElement('div');
    line.className = 'connect-row';

    const badge = document.createElement('span');
    badge.className = `connect-tag tag-${r.tag.toLowerCase()}`;
    badge.textContent = r.tag;

    const body = document.createElement('div');
    body.className = 'connect-body';

    const ttl = document.createElement('div');
    ttl.className = 'connect-title';
    ttl.textContent = r.title;

    const code = document.createElement('code');
    code.className = 'connect-code';
    code.textContent = r.value;
    body.append(ttl, code);

    const btn = document.createElement('button');
    btn.className = 'btn btn-ghost btn-xs';
    btn.textContent = r.btnText;
    btn.onclick = () => void copyToClipboard(r.copyValue, r.copyLabel, onNotify);

    line.append(badge, body, btn);
    container.appendChild(line);
  }
}

/**
 * 渲染赛前战术室单个队伍的交互式槽位卡片：
 * - 所有槽位（含门将）均支持行内自定义起名
 * - 非门将空位支持选择战术并一键接入 Agent；门将保持双方对称内置 AI（防外挂）
 */
export function renderWaitingSlots(
  listEl: HTMLUListElement,
  players: PlayerState[],
  members: RoomMemberInfo[],
  telemetryMap: ReadonlyMap<string, AgentTelemetry>,
  actions: AgentPanelActions,
): void {
  listEl.innerHTML = '';

  for (const p of players) {
    const li = document.createElement('li');
    li.className = 'slot-card';

    const member = members.find((m) => m.controlledPlayerId === p.id);
    const tele = telemetryMap.get(p.id);
    const roleLabel = p.role === 'goalkeeper' ? '守门员' : `前锋 #${p.slot + 1}`;

    const top = document.createElement('div');
    top.className = 'slot-top';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'slot-name-wrap';

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.maxLength = 18;
    nameInput.className = 'slot-name-input';
    nameInput.value = p.label;
    nameInput.title = '输入自定义名称后回车或点击改名';

    const saveBtn = document.createElement('button');
    saveBtn.className = 'btn btn-ghost btn-xs';
    saveBtn.textContent = '改名';
    const commitRename = () => {
      const next = nameInput.value.trim();
      if (!next) {
        nameInput.value = p.label;
        return;
      }
      if (next !== p.label) {
        actions.onRenameSlot(p.id, next);
      }
    };
    saveBtn.onclick = commitRename;
    nameInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        commitRename();
      }
    });

    titleWrap.append(nameInput, saveBtn);

    const badge = document.createElement('span');
    const sourceBadge = tele ? SOURCE_LABELS[tele.source] : '';
    badge.className = `badge-tag ${
      p.controller === 'human'
        ? 'badge-human'
        : p.controller === 'external_ai'
          ? 'badge-ai'
          : 'badge-bot'
    }`;
    badge.textContent =
      p.controller === 'human'
        ? `玩家${member?.ready ? ' · 已就绪' : ''}`
        : p.controller === 'external_ai'
          ? `Agent · ${sourceBadge || '外部'}`
          : p.role === 'goalkeeper'
            ? '守门 AI'
            : '内置 AI';

    top.append(titleWrap, badge);

    const sub = document.createElement('div');
    sub.className = 'slot-sub';
    const roleMeta = document.createElement('span');
    roleMeta.className = 'slot-role-meta';
    roleMeta.textContent = `${p.id} · ${roleLabel}`;
    sub.appendChild(roleMeta);

    if (p.controller === 'external_ai') {
      const kickBtn = document.createElement('button');
      kickBtn.className = 'btn btn-danger btn-xs';
      kickBtn.textContent = '移出 Agent';
      kickBtn.onclick = () => actions.onKickSlotAgent(p.id);
      sub.appendChild(kickBtn);
    } else if (p.role === 'goalkeeper') {
      const gkNote = document.createElement('span');
      gkNote.className = 'slot-gk-note';
      gkNote.textContent = '对称守门 AI · 支持自定义起名';
      sub.appendChild(gkNote);
    } else if (p.controller === 'bot') {
      const spawnWrap = document.createElement('div');
      spawnWrap.className = 'slot-spawn-row';

      const styleSel = document.createElement('select');
      styleSel.className = 'slot-style-select';
      for (const opt of STYLE_OPTIONS) {
        const el = document.createElement('option');
        el.value = opt.value;
        el.textContent = opt.label;
        styleSel.appendChild(el);
      }
      styleSel.value = p.team === 'red' ? 'attack' : 'press';

      const spawnBtn = document.createElement('button');
      spawnBtn.className = 'btn btn-primary btn-xs';
      spawnBtn.textContent = '+ 接入 Agent';
      spawnBtn.onclick = () => {
        const customName =
          nameInput.value.trim() && nameInput.value.trim() !== p.label
            ? nameInput.value.trim()
            : p.team === 'red'
              ? `烈焰Agent-${p.slot + 1}`
              : `苍蓝Agent-${p.slot + 1}`;
        actions.onSpawnDemoAgent(
          p.team,
          p.slot,
          customName,
          styleSel.value as AgentTacticalStyle,
        );
      };

      spawnWrap.append(styleSel, spawnBtn);
      sub.appendChild(spawnWrap);
    }

    li.append(top, sub);
    listEl.appendChild(li);
  }
}

export interface AgentMonitorOptions {
  drawerEl: HTMLElement;
  cardsEl: HTMLElement;
  feedEl: HTMLElement;
  filterEl: HTMLSelectElement;
  countBadgeEl: HTMLElement;
  coachTargetBadgeEl: HTMLElement;
  coachStyleRowEl: HTMLElement;
  coachInputEl: HTMLInputElement;
  onUpdateStrategy: (
    playerId: string,
    opts: {
      style?: AgentTacticalStyle;
      directive?: string;
      immediateAction?: Exclude<ActionKind, 'none' | 'switch'>;
    },
  ) => void;
  onRenameSlot: (playerId: string, name: string) => void;
}

/**
 * 比赛内实时 Agent 指挥与行为监视抽屉：
 * - 展示所有外部 Agent 的实时频率、动作计数、方向矢量与当前战术思想
 * - 选中任意 Agent（默认自动锁定「我的代理 Agent」）后可一键切换 5 种战术、下发即时动作或发送教练自然语言话术
 * - 实时滚动展示每个 Agent 的具体操作时间线
 */
export class AgentMonitorPanel {
  private readonly opts: AgentMonitorOptions;
  private telemetry: AgentTelemetry[] = [];
  private events: AgentBehaviorEvent[] = [];
  private filterPlayerId = 'all';
  private selectedCoachTargetId: string | null = null;
  private delegatedPlayerId: string | null = null;
  private open = false;
  private autoOpened = false;

  constructor(opts: AgentMonitorOptions) {
    this.opts = opts;

    opts.filterEl.addEventListener('change', () => {
      this.filterPlayerId = opts.filterEl.value || 'all';
      this.renderFeed();
    });

    // 战术风格按钮
    opts.coachStyleRowEl.querySelectorAll<HTMLButtonElement>('[data-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const style = btn.dataset.style as AgentTacticalStyle | undefined;
        const target = this.getActiveCoachTargetId();
        if (!style || !target) return;
        this.opts.onUpdateStrategy(target, { style });
      });
    });

    // 即时动作按钮
    opts.drawerEl.querySelectorAll<HTMLButtonElement>('[data-immediate]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const immediate = btn.dataset.immediate as Exclude<ActionKind, 'none' | 'switch'> | undefined;
        const target = this.getActiveCoachTargetId();
        if (!immediate || !target) return;
        this.opts.onUpdateStrategy(target, { immediateAction: immediate });
      });
    });
  }

  reset(): void {
    this.telemetry = [];
    this.events = [];
    this.filterPlayerId = 'all';
    this.selectedCoachTargetId = null;
    this.autoOpened = false;
    this.opts.filterEl.value = 'all';
    this.renderAll();
  }

  setDelegatedPlayerId(playerId: string | null): void {
    this.delegatedPlayerId = playerId;
    if (playerId) this.selectedCoachTargetId = playerId;
    this.renderCards();
  }

  setOpen(open: boolean): void {
    this.open = open;
    this.opts.drawerEl.classList.toggle('hidden', !open);
  }

  toggle(): void {
    this.setOpen(!this.open);
  }

  isOpen(): boolean {
    return this.open;
  }

  getActiveCoachTargetId(): string | null {
    const extList = this.telemetry.filter((t) => t.controller === 'external_ai');
    if (extList.length === 0) return null;
    if (
      this.selectedCoachTargetId &&
      extList.some((t) => t.playerId === this.selectedCoachTargetId)
    ) {
      return this.selectedCoachTargetId;
    }
    if (this.delegatedPlayerId && extList.some((t) => t.playerId === this.delegatedPlayerId)) {
      this.selectedCoachTargetId = this.delegatedPlayerId;
      return this.delegatedPlayerId;
    }
    this.selectedCoachTargetId = extList[0].playerId;
    return this.selectedCoachTargetId;
  }

  applyTelemetry(list: AgentTelemetry[], preferAutoOpen: boolean): void {
    this.telemetry = list;
    const extCount = list.filter((t) => t.controller === 'external_ai').length;
    this.opts.countBadgeEl.textContent = String(extCount);
    if (preferAutoOpen && extCount > 0 && !this.autoOpened) {
      this.autoOpened = true;
      this.setOpen(true);
    }
    this.syncFilterOptions();
    this.renderCards();
  }

  setBehaviorHistory(history: AgentBehaviorEvent[]): void {
    this.events = history.slice(-120);
    this.renderFeed();
  }

  pushBehaviorEvent(ev: AgentBehaviorEvent): void {
    this.events.push(ev);
    if (this.events.length > 120) {
      this.events.splice(0, this.events.length - 120);
    }
    this.renderFeed();
  }

  sendDirectiveFromInput(): void {
    const text = this.opts.coachInputEl.value.trim();
    const target = this.getActiveCoachTargetId();
    if (!text || !target) return;
    this.opts.onUpdateStrategy(target, { directive: text });
    this.opts.coachInputEl.value = '';
  }

  private syncFilterOptions(): void {
    const current = this.opts.filterEl.value || 'all';
    const existing = new Set<string>(['all']);
    const desired: Array<{ value: string; label: string }> = [{ value: 'all', label: '全部角色' }];
    for (const t of this.telemetry) {
      if (t.controller === 'external_ai') {
        desired.push({ value: t.playerId, label: `${t.name} (${t.playerId})` });
        existing.add(t.playerId);
      }
    }
    if (this.opts.filterEl.options.length !== desired.length) {
      this.opts.filterEl.innerHTML = '';
      for (const opt of desired) {
        const el = document.createElement('option');
        el.value = opt.value;
        el.textContent = opt.label;
        this.opts.filterEl.appendChild(el);
      }
      this.opts.filterEl.value = existing.has(current) ? current : 'all';
      this.filterPlayerId = this.opts.filterEl.value;
    }
  }

  private renderAll(): void {
    this.renderCards();
    this.renderFeed();
  }

  private renderCards(): void {
    const extList = this.telemetry.filter((t) => t.controller === 'external_ai');
    const activeTarget = this.getActiveCoachTargetId();
    const targetTele = extList.find((t) => t.playerId === activeTarget) ?? null;

    this.opts.coachTargetBadgeEl.textContent = targetTele
      ? `${targetTele.name} (${targetTele.playerId})`
      : '暂无外部 Agent';

    // 高亮当前选中 Agent 的风格按钮
    this.opts.coachStyleRowEl.querySelectorAll<HTMLButtonElement>('[data-style]').forEach((btn) => {
      btn.classList.toggle('active', Boolean(targetTele && btn.dataset.style === targetTele.style));
    });

    this.opts.cardsEl.innerHTML = '';
    if (extList.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'drawer-empty';
      empty.textContent = '当前房间暂无外部 Agent，可在等待室接入或通过 MCP / WS 直连。';
      this.opts.cardsEl.appendChild(empty);
      return;
    }

    for (const t of extList) {
      const card = document.createElement('div');
      card.className = `agent-stat-card${t.playerId === activeTarget ? ' selected' : ''}`;
      card.onclick = () => {
        this.selectedCoachTargetId = t.playerId;
        this.renderCards();
      };

      const top = document.createElement('div');
      top.className = 'agent-stat-top';
      const isMine = t.playerId === this.delegatedPlayerId;
      const title = document.createElement('span');
      title.textContent = `${isMine ? '★ ' : ''}${t.name} [${SOURCE_LABELS[t.source]}]`;
      const rate = document.createElement('span');
      rate.style.color = '#6ee7b7';
      rate.textContent = `${t.cmdRateHz}Hz · ${ACTION_LABELS[t.lastAction] ?? t.lastAction}`;
      top.append(title, rate);

      const meta = document.createElement('div');
      meta.className = 'agent-stat-meta';
      meta.textContent = `射${t.shoots} 传${t.passes} 铲${t.tackles} 大招${t.superShots} · 方向(${t.moveX.toFixed(1)},${t.moveZ.toFixed(1)})`;

      card.append(top, meta);
      if (t.lastThought) {
        const thought = document.createElement('div');
        thought.className = 'agent-stat-thought';
        thought.textContent = `“${t.lastThought}”`;
        card.appendChild(thought);
      }
      this.opts.cardsEl.appendChild(card);
    }
  }

  private renderFeed(): void {
    const filtered =
      this.filterPlayerId === 'all'
        ? this.events
        : this.events.filter((e) => e.playerId === this.filterPlayerId);

    this.opts.feedEl.innerHTML = '';
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'drawer-empty';
      empty.textContent = '等待 Agent 产生操作行为...';
      this.opts.feedEl.appendChild(empty);
      return;
    }

    const recent = filtered.slice(-45).reverse();
    for (const ev of recent) {
      const item = document.createElement('div');
      item.className = `feed-item team-${ev.team}${ev.accepted ? '' : ' rejected'}`;

      const top = document.createElement('div');
      top.className = 'feed-top';
      const left = document.createElement('span');
      const actLabel =
        ev.kind === 'join'
          ? '接入球场'
          : ev.kind === 'leave'
            ? '离开槽位'
            : ev.kind === 'rename'
              ? '策略/改名'
              : ACTION_LABELS[ev.action] ?? ev.action;
      left.textContent = `${ev.agentName} · ${actLabel}`;

      const time = document.createElement('span');
      time.style.color = '#64748b';
      time.style.fontFamily = 'var(--font-mono)';
      time.textContent = `T${ev.tick}`;
      top.append(left, time);

      const detail = document.createElement('div');
      detail.className = 'feed-detail';
      if (!ev.accepted && ev.rejectReason) {
        detail.textContent = `被拒绝：${ev.rejectReason}`;
      } else if (ev.thought) {
        detail.textContent = ev.thought;
      } else {
        detail.textContent = `移动 (${ev.moveX.toFixed(1)}, ${ev.moveZ.toFixed(1)})`;
      }

      item.append(top, detail);
      this.opts.feedEl.appendChild(item);
    }
  }
}
