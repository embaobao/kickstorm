import type { AgentTelemetry, RoomMemberInfo, RoomSummary } from '@lan-soccer/shared/protocol';
import { hydrateIcons } from './icons';

/** 管理员令牌只存在本标签页会话里：关掉标签页即失效，不落盘 */
const TOKEN_KEY = 'kickstorm.admin_token';

/** 这些阶段算"比赛进行中"，可以被结束 */
const RUNNING_PHASES: ReadonlySet<RoomSummary['phase']> = new Set([
  'countdown',
  'playing',
  'goal_celebration',
  'set_piece',
  'halftime',
  'overtime',
  'penalty',
]);

const PHASE_LABEL: Record<RoomSummary['phase'], string> = {
  lobby: '等待开赛',
  countdown: '倒计时',
  playing: '比赛中',
  goal_celebration: '进球庆祝',
  set_piece: '定位球',
  halftime: '中场休息',
  overtime: '加时赛',
  penalty: '点球大战',
  finished: '已结束',
};

/** GET /api/rooms/:id 里面板用到的部分（服务端 RoomDetail 的子集） */
interface RoomDetailLike {
  members: RoomMemberInfo[];
  slots: AgentTelemetry[];
}

interface ApiBody {
  ok?: boolean;
  error?: string;
  message?: string;
  members?: RoomMemberInfo[];
  slots?: AgentTelemetry[];
}

export interface AdminPanelOptions {
  /** 当前服务端的 HTTP 根地址（开发期经 Vite 代理，生产期同端口） */
  httpBase: () => string;
  onNotify: (msg: string) => void;
  /** 令牌验证通过或管理员操作完成后，拉一次最新房间列表 */
  onRequestRooms: () => void;
  currentRoomId: () => string | null;
}

/**
 * 局域网大厅里的超级管理员栏：
 * - 未开启时只有一行令牌输入；令牌来自服务端启动日志（或 KICKSTORM_ADMIN_TOKEN）
 * - 开启后列出全部房间，可结束比赛、移出成员（玩家 / 观战者 / Agent）、解散房间
 * - 所有操作走 REST + Bearer 令牌，与服务端 MCP 的 admin_* 工具同一套鉴权
 */
export class AdminPanel {
  private token = '';
  private verified = false;
  private rooms: RoomSummary[] = [];
  /** 正在展开成员列表的房间 */
  private expandedRoomId: string | null = null;
  private readonly memberCache = new Map<string, RoomDetailLike>();

  constructor(
    private readonly root: HTMLElement,
    private readonly opts: AdminPanelOptions,
  ) {}

  async init(): Promise<void> {
    this.token = sessionStorage.getItem(TOKEN_KEY) ?? '';
    if (this.token) await this.verify();
    this.render();
  }

  async unlock(token: string): Promise<void> {
    this.token = token.trim();
    await this.verify();
    this.render();
  }

  lock(): void {
    this.token = '';
    this.verified = false;
    sessionStorage.removeItem(TOKEN_KEY);
    this.expandedRoomId = null;
    this.memberCache.clear();
    this.render();
    this.opts.onNotify('已退出超级管理员');
  }

  setRooms(rooms: RoomSummary[]): void {
    this.rooms = rooms;
    if (this.expandedRoomId && !rooms.some((r) => r.roomId === this.expandedRoomId)) {
      this.expandedRoomId = null;
    }
    this.render();
  }

  private async verify(): Promise<void> {
    if (!this.token) return;
    const { ok, body } = await this.call('/api/admin/check');
    this.verified = ok;
    if (ok) {
      sessionStorage.setItem(TOKEN_KEY, this.token);
      this.opts.onRequestRooms();
      return;
    }
    sessionStorage.removeItem(TOKEN_KEY);
    this.opts.onNotify(body.error === 'ADMIN_REQUIRED' ? '管理员令牌无效' : '无法连接服务端');
  }

  private async call(path: string, init: RequestInit = {}): Promise<{ ok: boolean; body: ApiBody }> {
    try {
      const res = await fetch(`${this.opts.httpBase()}${path}`, {
        ...init,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` },
      });
      const body = (await res.json().catch(() => ({}))) as ApiBody;
      return { ok: res.ok, body };
    } catch {
      return { ok: false, body: { message: '无法连接服务端' } };
    }
  }

  private async act(
    path: string,
    init: RequestInit,
    confirmText?: string,
    affectedRoomId?: string,
  ): Promise<void> {
    if (confirmText && !window.confirm(confirmText)) return;
    const { ok, body } = await this.call(path, init);
    this.opts.onNotify(ok ? (body.message ?? '操作成功') : (body.message ?? body.error ?? '操作失败'));
    if (!ok) return;
    // 成员列表不随 room_list 变化，移出成员后必须主动重读，否则已移出的人仍留在芯片里
    if (affectedRoomId && this.expandedRoomId === affectedRoomId) {
      await this.loadMembers(affectedRoomId);
    }
    this.opts.onRequestRooms();
    this.render();
  }

  private async loadMembers(roomId: string): Promise<boolean> {
    const { ok, body } = await this.call(`/api/rooms/${encodeURIComponent(roomId)}`);
    if (!ok || !body.members || !body.slots) return false;
    this.memberCache.set(roomId, { members: body.members, slots: body.slots });
    return true;
  }

  /** 「刷新」：房间列表走 room_list，已展开的成员列表在这里同步重读 */
  private async refreshAll(): Promise<void> {
    if (this.expandedRoomId) await this.loadMembers(this.expandedRoomId);
    this.opts.onRequestRooms();
    this.render();
  }

  private async toggleMembers(roomId: string): Promise<void> {
    if (this.expandedRoomId === roomId) {
      this.expandedRoomId = null;
      this.render();
      return;
    }
    if (!(await this.loadMembers(roomId))) {
      this.opts.onNotify('读取房间成员失败');
      return;
    }
    this.expandedRoomId = roomId;
    this.render();
  }

  private render(): void {
    const root = this.root;
    root.innerHTML = '';
    root.className = `admin-bar${this.verified ? ' admin-bar-on' : ''}`;

    const brand = document.createElement('span');
    brand.className = 'admin-brand';
    const icon = document.createElement('span');
    icon.dataset.icon = 'shield';
    icon.dataset.size = '14';
    brand.append(icon, makeText('超级管理员', 'admin-brand-name'));

    if (!this.verified) {
      const input = document.createElement('input');
      input.type = 'password';
      input.placeholder = '粘贴管理员令牌（见服务端启动日志）';
      input.autocomplete = 'off';
      const submit = () => void this.unlock(input.value);
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') submit();
      });
      const unlockBtn = makeButton('开启', 'btn btn-ghost btn-xs', submit);
      root.append(brand, makeText('未开启', 'admin-state admin-state-off'), input, unlockBtn);
      hydrateIcons(root);
      return;
    }

    const mine = this.opts.currentRoomId();
    root.append(
      brand,
      makeText('已验证', 'admin-state admin-state-on'),
      makeText(`房间 ${this.rooms.length}`, 'admin-count'),
      makeButton('刷新', 'btn btn-ghost btn-xs', () => void this.refreshAll()),
      makeButton('退出', 'btn btn-ghost btn-xs', () => this.lock()),
    );

    if (this.rooms.length === 0) {
      root.appendChild(makeText('当前没有房间', 'admin-empty'));
    } else {
      const list = document.createElement('div');
      list.className = 'admin-rooms';
      for (const r of this.rooms) {
        list.appendChild(this.renderRoomRow(r, r.roomId === mine));
        if (this.expandedRoomId === r.roomId) list.appendChild(this.renderMembers(r.roomId));
      }
      root.appendChild(list);
    }
    hydrateIcons(root);
  }

  private renderRoomRow(r: RoomSummary, mine: boolean): HTMLElement {
    const row = document.createElement('div');
    row.className = 'admin-room-row';

    const info = document.createElement('div');
    info.className = 'admin-room-info';
    const score = r.phase === 'lobby' ? '' : ` · 比分 ${r.score.red}:${r.score.blue}`;
    info.append(
      makeText(`${r.name}${mine ? ' · 你在这里' : ''}`, 'admin-room-name'),
      makeText(
        `${r.roomId} · ${r.mode.toUpperCase()} · ${PHASE_LABEL[r.phase]}${score} · 玩家 ${r.humanCount}/${r.maxHumans} · Agent ${r.externalAiCount}`,
        'admin-room-meta',
      ),
    );

    const actions = document.createElement('div');
    actions.className = 'admin-room-actions';
    const base = `/api/rooms/${encodeURIComponent(r.roomId)}`;

    const membersBtn = makeButton(this.expandedRoomId === r.roomId ? '收起成员' : '成员', 'btn btn-ghost btn-xs', () =>
      void this.toggleMembers(r.roomId),
    );

    const endBtn = makeButton('结束比赛', 'btn btn-gold btn-xs', () =>
      void this.act(`${base}/end`, { method: 'POST', body: JSON.stringify({ reason: '超级管理员结束了比赛' }) }),
    );
    endBtn.disabled = !RUNNING_PHASES.has(r.phase);

    const deleteBtn = makeButton('解散', 'btn btn-danger btn-xs', () =>
      void this.act(base, { method: 'DELETE' }, `解散房间「${r.name}」？所有成员会被请离，重连令牌随之失效。`),
    );

    actions.append(membersBtn, endBtn, deleteBtn);
    row.append(info, actions);
    return row;
  }

  private renderMembers(roomId: string): HTMLElement {
    const box = document.createElement('div');
    box.className = 'admin-members';
    const detail = this.memberCache.get(roomId);
    if (!detail) {
      box.textContent = '读取中…';
      return box;
    }

    const humans: RoomMemberInfo[] = detail.members;
    const agents: AgentTelemetry[] = detail.slots.filter((s) => s.controller === 'external_ai');
    if (humans.length === 0 && agents.length === 0) {
      box.textContent = '房间里还没有人';
      return box;
    }

    for (const m of humans) {
      const who = `${m.nickname}${m.isSpectator ? '（观战）' : ''}`;
      box.appendChild(
        this.renderMemberChip(
          `${who} · 玩家`,
          roomId,
          { clientId: m.clientId, reason: '超级管理员将你移出了房间' },
          `移出玩家「${who}」？`,
        ),
      );
    }
    for (const a of agents) {
      box.appendChild(
        this.renderMemberChip(
          `${a.name} · ${a.playerId} · Agent`,
          roomId,
          { playerId: a.playerId, reason: '超级管理员将你移出了房间' },
          `移出 Agent「${a.name}」？该槽位交回内置 AI。`,
        ),
      );
    }
    return box;
  }

  private renderMemberChip(
    label: string,
    roomId: string,
    payload: { clientId?: string; playerId?: string; reason: string },
    confirmText: string,
  ): HTMLElement {
    const chip = document.createElement('span');
    chip.className = 'admin-chip';
    const kickPath = `/api/rooms/${encodeURIComponent(roomId)}/kick`;
    chip.append(
      makeText(label, 'admin-chip-name'),
      makeButton('移出', 'btn btn-ghost btn-xs', () =>
        void this.act(kickPath, { method: 'POST', body: JSON.stringify(payload) }, confirmText, roomId),
      ),
    );
    return chip;
  }
}

function makeText(text: string, className: string): HTMLElement {
  const el = document.createElement('span');
  el.className = className;
  el.textContent = text;
  return el;
}

function makeButton(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.textContent = label;
  btn.onclick = onClick;
  return btn;
}
