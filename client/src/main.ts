import { GAME_CONFIG, type MatchMode, type TeamId } from '@lan-soccer/shared/config';
import type {
  ActionKind,
  AgentTacticalStyle,
  AgentTelemetry,
  DelegateAgentOption,
  RoomConfig,
  RoomMemberInfo,
  RoomSummary,
  ServerMessage,
  WorldSnapshot,
} from '@lan-soccer/shared/protocol';
import { ArcadeAudio } from './audio';
import { GameClientState } from './game';
import { InputController } from './input';
import {
  fetchServerInfo,
  NetworkClient,
  resolveDefaultWsUrl,
  type ServerInfoResponse,
} from './network';
import { SoccerScene } from './scene';
import {
  AgentMonitorPanel,
  copyToClipboard,
  deriveEndpoints,
  renderConnectGuide,
  renderWaitingSlots,
} from './agentPanel';
import { hydrateIcons } from './icons';
import { VoiceCommandEngine, type ParsedVoiceCommand } from './voice';
import { AdminPanel } from './adminPanel';

type LobbyTab = 'home' | 'rooms' | 'agent' | 'guide';
type RoleChoice = 'human' | 'delegate' | 'spectator';

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing DOM element #${id}`);
  return el as T;
}

function formatClock(sec: number): string {
  const s = Math.max(0, Math.ceil(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function phaseLabel(phase: WorldSnapshot['phase'], half: 1 | 2): string {
  switch (phase) {
    case 'lobby':
      return '赛前准备';
    case 'countdown':
      return '开球倒计时';
    case 'playing':
      return half === 1 ? '上半场' : '下半场';
    case 'halftime':
      return '中场休息';
    case 'goal_celebration':
      return '精彩进球';
    case 'set_piece':
      return '定位球';
    case 'overtime':
      return '加时赛';
    case 'penalty':
      return '点球大战';
    case 'finished':
      return '比赛结束';
  }
}

const STYLE_NAMES: Record<AgentTacticalStyle, string> = {
  attack: '全力进攻',
  balanced: '攻守均衡',
  pass_and_move: '传控配合',
  press: '高位逼抢',
  defend: '稳守反击',
};

function bootstrap(): void {
  // 首次渲染所有矢量 Lucide 图标
  hydrateIcons(document);

  const canvas = byId<HTMLCanvasElement>('game-canvas');
  const scene = new SoccerScene(canvas);
  const audio = new ArcadeAudio();
  const input = new InputController({
    onInteract: () => audio.unlock(),
  });
  const isTouchCapable = () => 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  const centerBanner = byId<HTMLDivElement>('center-banner');
  let bannerTimeout: number | null = null;
  const showBanner = (text: string, durationMs = 1500) => {
    centerBanner.textContent = text;
    centerBanner.classList.remove('hidden');
    if (bannerTimeout !== null) window.clearTimeout(bannerTimeout);
    bannerTimeout = window.setTimeout(() => {
      centerBanner.classList.add('hidden');
      bannerTimeout = null;
    }, durationMs);
  };
  const gameState = new GameClientState(scene, audio, (banner) => {
    showBanner(
      banner.subtitle ? `${banner.title} · ${banner.subtitle}` : banner.title,
      banner.durationSec * 1000,
    );
  });

  // ==================== DOM 引用 ====================
  const lobbyOverlay = byId<HTMLDivElement>('lobby-overlay');
  const waitingOverlay = byId<HTMLDivElement>('waiting-overlay');
  const hudOverlay = byId<HTMLDivElement>('hud-overlay');
  const createWizardModal = byId<HTMLDivElement>('create-room-modal');
  const inviteModal = byId<HTMLDivElement>('invite-join-modal');
  const shareModal = byId<HTMLDivElement>('share-modal');
  const guideModal = byId<HTMLDivElement>('guide-modal');
  const pauseModal = byId<HTMLDivElement>('pause-modal');
  const resultModal = byId<HTMLDivElement>('result-modal');
  const touchControls = byId<HTMLDivElement>('touch-controls');
  const toastContainer = byId<HTMLDivElement>('toast-container');

  // 顶部导航与状态
  const navTabs = Array.from(document.querySelectorAll<HTMLButtonElement>('.nav-tab[data-nav]'));
  const navRoomCount = byId<HTMLSpanElement>('nav-room-count');
  const homeRoomBadge = byId<HTMLSpanElement>('home-room-badge');
  const inputNickname = byId<HTMLInputElement>('input-nickname');
  const connDot = byId<HTMLSpanElement>('conn-dot');
  const connText = byId<HTMLSpanElement>('conn-text');
  const lanIpText = byId<HTMLElement>('lan-ip-text');

  // 4 个聚焦视图
  const viewEls: Record<LobbyTab, HTMLElement> = {
    home: byId<HTMLElement>('view-home'),
    rooms: byId<HTMLElement>('view-rooms'),
    agent: byId<HTMLElement>('view-agent'),
    guide: byId<HTMLElement>('view-guide'),
  };

  // 大厅房间 & 高级连接
  const roomListEl = byId<HTMLDivElement>('room-list');
  const inputQuickRoomCode = byId<HTMLInputElement>('input-quick-room-code');
  const inputServerUrl = byId<HTMLInputElement>('input-server-url');
  const lobbyAgentConnect = byId<HTMLDivElement>('lobby-agent-connect');

  // 3 步创建房间向导
  const wizardSteps = [
    byId<HTMLDivElement>('wizard-step-1'),
    byId<HTMLDivElement>('wizard-step-2'),
    byId<HTMLDivElement>('wizard-step-3'),
  ];
  const wizardStepperItems = Array.from(
    document.querySelectorAll<HTMLElement>('#wizard-stepper .step-item'),
  );
  const inputRoomName = byId<HTMLInputElement>('input-room-name');
  const chkOvertime = byId<HTMLInputElement>('chk-overtime');
  const chkPenalty = byId<HTMLInputElement>('chk-penalty');
  const inputWizardHumanName = byId<HTMLInputElement>('input-wizard-human-name');
  const wizardHumanBox = byId<HTMLDivElement>('wizard-human-box');
  const wizardDelegateBox = byId<HTMLDivElement>('wizard-delegate-box');
  const inputDelegateName = byId<HTMLInputElement>('input-delegate-name');
  const selectDelegateStyle = byId<HTMLSelectElement>('select-delegate-style');
  const wizardSummary = byId<HTMLDivElement>('wizard-summary');
  const chkWizardFillAgents = byId<HTMLInputElement>('chk-wizard-fill-agents');
  const btnWizardPrev = byId<HTMLButtonElement>('btn-wizard-prev');
  const btnWizardNext = byId<HTMLButtonElement>('btn-wizard-next');
  const btnWizardSubmit = byId<HTMLButtonElement>('btn-wizard-submit');

  // 好友受邀落地弹窗
  const inviteRoomTitle = byId<HTMLHeadingElement>('invite-room-title');
  const inviteRoomMeta = byId<HTMLParagraphElement>('invite-room-meta');
  const inviteNickname = byId<HTMLInputElement>('invite-nickname');
  const inviteTeam = byId<HTMLSelectElement>('invite-team');
  const inviteDelegateBox = byId<HTMLDivElement>('invite-delegate-box');
  const inviteAgentName = byId<HTMLInputElement>('invite-agent-name');
  const inviteAgentStyle = byId<HTMLSelectElement>('invite-agent-style');

  // 赛前战术室（等待室）
  const waitRoomTitle = byId<HTMLHeadingElement>('wait-room-title');
  const waitRoomId = byId<HTMLSpanElement>('wait-room-id');
  const waitRoomMeta = byId<HTMLSpanElement>('wait-room-meta');
  const waitRedList = byId<HTMLUListElement>('wait-red-list');
  const waitBlueList = byId<HTMLUListElement>('wait-blue-list');
  const waitAgentConnect = byId<HTMLDivElement>('wait-agent-connect');
  const btnToggleSpectator = byId<HTMLButtonElement>('btn-toggle-spectator');
  const btnReady = byId<HTMLButtonElement>('btn-ready');
  const shareModalBody = byId<HTMLDivElement>('share-modal-body');

  // 比赛内 HUD
  const scoreRed = byId<HTMLSpanElement>('score-red');
  const scoreBlue = byId<HTMLSpanElement>('score-blue');
  const matchPhaseTag = byId<HTMLDivElement>('match-phase-tag');
  const matchClock = byId<HTMLDivElement>('match-clock');
  const hudPing = byId<HTMLSpanElement>('hud-ping');
  const penaltyBar = byId<HTMLDivElement>('penalty-bar');
  const hudVitals = byId<HTMLDivElement>('hud-vitals');
  const hudRolePill = byId<HTMLSpanElement>('hud-role-pill');
  const hudSuperHint = byId<HTMLSpanElement>('hud-super-hint');
  const superFill = byId<HTMLDivElement>('super-fill');
  const chargeMeterRow = byId<HTMLDivElement>('charge-meter-row');
  const chargeFill = byId<HTMLDivElement>('charge-fill');
  const hudContextTip = byId<HTMLDivElement>('hud-context-tip');
  const hudKeyStrip = byId<HTMLDivElement>('hud-key-strip');
  const minimapCanvas = byId<HTMLCanvasElement>('minimap-canvas');
  const resultTitle = byId<HTMLHeadingElement>('result-title');
  const resultScore = byId<HTMLDivElement>('result-score');
  const resultSubtitle = byId<HTMLParagraphElement>('result-subtitle');

  // ==================== 客户端状态 ====================
  const savedNick = localStorage.getItem('pitch_pulse_nick') || `球星${Math.floor(10 + Math.random() * 89)}`;
  inputNickname.value = savedNick;
  inputWizardHumanName.value = savedNick;
  inviteNickname.value = savedNick;
  inputDelegateName.value = `${savedNick}的Agent`;
  inviteAgentName.value = `${savedNick}的Agent`;

  // 始终默认跟随当前访问的 window.location.host，彻底杜绝旧 localStorage 跨设备毒化
  const autoWsUrl = resolveDefaultWsUrl();
  inputServerUrl.value = autoWsUrl;
  let activeWsUrl = autoWsUrl;

  let wizardStep = 1;
  let wizardMode: MatchMode = '2v2';
  let wizardDurationSec = 180;
  let wizardRole: RoleChoice = 'human';
  let inviteRole: RoleChoice = 'human';
  let pendingAutoFillOnJoin = false;
  let pendingInviteRoomId: string | null = null;
  let pendingAutoSpectate = false;

  let localClientId: string | null = null;
  let currentRoomId: string | null = null;
  let currentRoomConfig: RoomConfig | null = null;
  let currentMembers: RoomMemberInfo[] = [];
  let isSpectator = false;
  let delegatedPlayerId: string | null = null;
  let localReady = false;
  let isPaused = false;
  let latestTelemetryMap = new Map<string, AgentTelemetry>();
  let serverInfo: ServerInfoResponse | null = null;
  let lastHudGuideKey = '';

  const showToast = (msg: string) => {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    toastContainer.appendChild(el);
    window.setTimeout(() => el.remove(), 2600);
  };

  // 超级管理员栏：令牌只存本标签页会话；network 在下方创建，这里只在令牌验证通过后才回调它
  const adminPanel = new AdminPanel(byId<HTMLDivElement>('admin-bar'), {
    httpBase: () => deriveEndpoints(activeWsUrl).httpBase,
    onNotify: showToast,
    onRequestRooms: () => network.requestRoomList(),
    currentRoomId: () => currentRoomId,
  });

  const getCleanNickname = () => inputNickname.value.trim().slice(0, 16) || '匿名球星';

  inputNickname.addEventListener('change', () => {
    const nick = getCleanNickname();
    localStorage.setItem('pitch_pulse_nick', nick);
    inputWizardHumanName.value = nick;
    inviteNickname.value = nick;
  });

  // ==================== 顶部导航切换 ====================
  const switchLobbyTab = (tab: LobbyTab) => {
    for (const btn of navTabs) {
      btn.classList.toggle('active', btn.dataset.nav === tab);
    }
    (Object.keys(viewEls) as LobbyTab[]).forEach((k) => {
      viewEls[k].classList.toggle('hidden', k !== tab);
    });
    if (tab === 'rooms') network.requestRoomList();
  };

  for (const btn of navTabs) {
    btn.addEventListener('click', () => {
      const target = btn.dataset.nav as LobbyTab | undefined;
      if (target) switchLobbyTab(target);
    });
  }

  // ==================== 实时 Agent 指挥与行为监视器 ====================
  const agentMonitor = new AgentMonitorPanel({
    drawerEl: byId<HTMLElement>('agent-drawer'),
    cardsEl: byId<HTMLDivElement>('agent-monitor-cards'),
    feedEl: byId<HTMLDivElement>('agent-behavior-feed'),
    filterEl: byId<HTMLSelectElement>('agent-filter-select'),
    countBadgeEl: byId<HTMLSpanElement>('hud-agent-count'),
    coachTargetBadgeEl: byId<HTMLSpanElement>('coach-target-badge'),
    coachStyleRowEl: byId<HTMLDivElement>('coach-style-row'),
    coachInputEl: byId<HTMLInputElement>('coach-directive-input'),
    onUpdateStrategy: (playerId, opts) => {
      network.updateAgentStrategy(playerId, opts);
      if (opts.style) showToast(`已切换战术：${STYLE_NAMES[opts.style]}`);
      else if (opts.immediateAction) showToast(`已下发即时动作：${opts.immediateAction}`);
      else if (opts.directive) showToast(`已发送指令给 Agent`);
    },
    onRenameSlot: (playerId, name) => network.renameSlot(playerId, name),
  });

  // ==================== 局域网地址与接入端点计算 ====================
  const getPrimaryLanPageBase = (): string => {
    const loc = window.location;
    if (
      serverInfo &&
      serverInfo.lanIps.length > 0 &&
      (loc.hostname === '127.0.0.1' || loc.hostname === 'localhost')
    ) {
      const portPart = loc.port ? `:${loc.port}` : '';
      return `${loc.protocol}//${serverInfo.lanIps[0]}${portPart}`;
    }
    return loc.origin;
  };

  const getPrimaryBackendBase = (): string => {
    if (serverInfo && serverInfo.lanIps.length > 0) {
      return `http://${serverInfo.lanIps[0]}:${serverInfo.port}`;
    }
    return deriveEndpoints(activeWsUrl).httpBase;
  };

  const refreshConnectGuides = () => {
    const backendBase = getPrimaryBackendBase();
    const endpoints = {
      httpBase: backendBase,
      mcpUrl: `${backendBase}/mcp`,
      skillUrl: `${backendBase}/skill/SKILL.md`,
      feedbackProtocolUrl: `${backendBase}/feedback-protocol.md`,
      wsUrl: backendBase.replace(/^http/, 'ws') + '/ws',
    };
    renderConnectGuide(lobbyAgentConnect, endpoints, null, showToast);
    if (currentRoomId) {
      renderConnectGuide(waitAgentConnect, endpoints, currentRoomId, showToast);
    }
  };

  const openShareModal = () => {
    if (!currentRoomId) return;
    const pageBase = getPrimaryLanPageBase();
    const backendBase = getPrimaryBackendBase();
    const encoded = encodeURIComponent(currentRoomId);
    const playUrl = `${pageBase}/?room=${encoded}`;
    const watchUrl = `${pageBase}/?room=${encoded}&spectate=1`;
    const skillUrl = `${backendBase}/skill/SKILL.md`;
    const mcpUrl = `${backendBase}/mcp`;
    const inviteMdUrl = `${backendBase}/api/rooms/${encoded}/invite?format=markdown`;
    const agentPrompt = [
      `请先阅读游戏 Skill：${skillUrl}`,
      `再阅读本房间说明：${inviteMdUrl}`,
      `请先问参与人要「亲自操控」还是「派 Agent 替玩」以及自定义角色名与战术，再通过 MCP（${mcpUrl}）加入房间 ${currentRoomId} 公平对战。`,
    ].join('\n');

    shareModalBody.innerHTML = '';
    const blocks = [
      {
        title: '好友联机直达链接（对方点开可选亲自踢 / Agent替玩 / 观战）',
        text: playUrl,
        btn: '复制好友链接',
      },
      {
        title: '一键观战链接（直接看比赛与 Agent 实时行为流）',
        text: watchUrl,
        btn: '复制观战链接',
      },
      {
        title: '发给外部 AI Agent 的完整邀请（自动询问参与人后再接入）',
        text: agentPrompt,
        btn: '复制 Agent 邀请',
      },
    ];

    for (const b of blocks) {
      const box = document.createElement('div');
      box.className = 'share-block';
      const head = document.createElement('div');
      head.className = 'share-block-head';
      const title = document.createElement('span');
      title.textContent = b.title;
      const btn = document.createElement('button');
      btn.className = 'btn btn-primary btn-xs';
      btn.textContent = b.btn;
      btn.onclick = () => void copyToClipboard(b.text, b.title, showToast);
      head.append(title, btn);

      const pre = document.createElement('pre');
      pre.className = 'share-pre';
      pre.textContent = b.text;

      box.append(head, pre);
      shareModalBody.appendChild(box);
    }

    shareModal.classList.remove('hidden');
  };

  // ==================== 3 步创建房间向导控制 ====================
  const syncWizardUi = () => {
    wizardSteps.forEach((pane, idx) => pane.classList.toggle('hidden', idx + 1 !== wizardStep));
    wizardStepperItems.forEach((el) => {
      const s = Number(el.dataset.step);
      el.classList.toggle('active', s === wizardStep);
      el.classList.toggle('done', s < wizardStep);
    });
    btnWizardPrev.classList.toggle('hidden', wizardStep === 1);
    btnWizardNext.classList.toggle('hidden', wizardStep === 3);
    btnWizardSubmit.classList.toggle('hidden', wizardStep !== 3);

    wizardHumanBox.classList.toggle('hidden', wizardRole !== 'human');
    wizardDelegateBox.classList.toggle('hidden', wizardRole !== 'delegate');

    if (wizardStep === 3) {
      const rName = inputRoomName.value.trim() || `${getCleanNickname()} 的球场`;
      const roleDesc =
        wizardRole === 'human'
          ? `亲自操控（${inputWizardHumanName.value.trim() || getCleanNickname()}）`
          : wizardRole === 'delegate'
            ? `派 Agent 替玩（${inputDelegateName.value.trim() || '我的Agent'} · ${STYLE_NAMES[selectDelegateStyle.value as AgentTacticalStyle]}）`
            : '纯观战导演（看全员行为流）';
      const extras = [
        chkOvertime.checked ? '加时赛' : null,
        chkPenalty.checked ? '点球大战' : null,
      ]
        .filter(Boolean)
        .join(' + ');
      wizardSummary.innerHTML = `
        <div class="summary-kv"><span class="summary-k">球场名称</span><span class="summary-v">${rName}</span></div>
        <div class="summary-kv"><span class="summary-k">赛制与时长</span><span class="summary-v">${wizardMode.toUpperCase()} · ${wizardDurationSec / 60} 分钟</span></div>
        <div class="summary-kv"><span class="summary-k">你的参战方式</span><span class="summary-v">${roleDesc}</span></div>
        <div class="summary-kv"><span class="summary-k">平局规则</span><span class="summary-v">${extras || '平局结束'}</span></div>
      `;
    }
  };

  const openCreateWizard = (defaultRole: RoleChoice = 'human') => {
    wizardStep = 1;
    wizardRole = defaultRole;
    inputWizardHumanName.value = getCleanNickname();
    if (!inputDelegateName.value.trim()) {
      inputDelegateName.value = `${getCleanNickname()}的Agent`;
    }
    document.querySelectorAll<HTMLButtonElement>('#wizard-role-cards .choice-card').forEach((c) => {
      c.classList.toggle('selected', c.dataset.role === wizardRole);
    });
    syncWizardUi();
    createWizardModal.classList.remove('hidden');
  };

  document.querySelectorAll<HTMLButtonElement>('#wizard-mode-cards .choice-card').forEach((card) => {
    card.addEventListener('click', () => {
      const m = card.dataset.mode;
      if (m === '1v1' || m === '2v2') {
        wizardMode = m;
        document
          .querySelectorAll<HTMLButtonElement>('#wizard-mode-cards .choice-card')
          .forEach((c) => c.classList.toggle('selected', c.dataset.mode === wizardMode));
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>('#wizard-duration-pills .pill-choice').forEach((pill) => {
    pill.addEventListener('click', () => {
      const sec = Number(pill.dataset.duration);
      if (Number.isFinite(sec)) {
        wizardDurationSec = sec;
        document
          .querySelectorAll<HTMLButtonElement>('#wizard-duration-pills .pill-choice')
          .forEach((p) => p.classList.toggle('selected', Number(p.dataset.duration) === wizardDurationSec));
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>('#wizard-role-cards .choice-card').forEach((card) => {
    card.addEventListener('click', () => {
      const r = card.dataset.role as RoleChoice | undefined;
      if (!r) return;
      wizardRole = r;
      document
        .querySelectorAll<HTMLButtonElement>('#wizard-role-cards .choice-card')
        .forEach((c) => c.classList.toggle('selected', c.dataset.role === wizardRole));
      syncWizardUi();
    });
  });

  btnWizardPrev.onclick = () => {
    wizardStep = Math.max(1, wizardStep - 1);
    syncWizardUi();
  };
  btnWizardNext.onclick = () => {
    wizardStep = Math.min(3, wizardStep + 1);
    syncWizardUi();
  };
  byId<HTMLButtonElement>('btn-close-wizard').onclick = () => {
    createWizardModal.classList.add('hidden');
  };
  btnWizardSubmit.onclick = () => {
    const nick =
      wizardRole === 'human'
        ? inputWizardHumanName.value.trim().slice(0, 16) || getCleanNickname()
        : getCleanNickname();
    inputNickname.value = nick;
    localStorage.setItem('pitch_pulse_nick', nick);

    const delegateOpt: DelegateAgentOption | undefined =
      wizardRole === 'delegate'
        ? {
            name: inputDelegateName.value.trim().slice(0, 18) || `${nick}的Agent`,
            style: selectDelegateStyle.value as AgentTacticalStyle,
          }
        : undefined;

    pendingAutoFillOnJoin = chkWizardFillAgents.checked;
    createWizardModal.classList.add('hidden');
    network.createRoom(
      nick,
      {
        name: inputRoomName.value.trim() || `${nick} 的球场`,
        mode: wizardMode,
        durationSec: wizardDurationSec,
        allowOvertime: chkOvertime.checked,
        allowPenalty: chkPenalty.checked,
        isSinglePlayer: false,
      },
      wizardRole === 'spectator',
      delegateOpt,
    );
  };

  // ==================== 好友受邀落地弹窗 ====================
  document.querySelectorAll<HTMLButtonElement>('#invite-role-cards .choice-card').forEach((card) => {
    card.addEventListener('click', () => {
      const r = card.dataset.role as RoleChoice | undefined;
      if (!r) return;
      inviteRole = r;
      document
        .querySelectorAll<HTMLButtonElement>('#invite-role-cards .choice-card')
        .forEach((c) => c.classList.toggle('selected', c.dataset.role === inviteRole));
      inviteDelegateBox.classList.toggle('hidden', inviteRole !== 'delegate');
    });
  });

  const openInviteModal = async (roomId: string) => {
    pendingInviteRoomId = roomId;
    inviteRoomTitle.textContent = `受邀加入房间 ${roomId}`;
    inviteRoomMeta.textContent = '正在读取房间阵容...';
    inviteModal.classList.remove('hidden');

    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/invite`);
      if (res.ok) {
        const data = (await res.json()) as {
          roomName: string;
          mode: string;
          phase: string;
          openOutfieldSlots: string[];
        };
        inviteRoomTitle.textContent = `受邀加入：${data.roomName}`;
        inviteRoomMeta.textContent = `房号 ${roomId} · ${data.mode.toUpperCase()} · 空余前锋槽位：${data.openOutfieldSlots.length} 个`;
      } else {
        inviteRoomMeta.textContent = `未找到房间 ${roomId}（可能已结束，可返回大厅新建）`;
      }
    } catch {
      inviteRoomMeta.textContent = `房号 ${roomId} · 请选择你的参战方式`;
    }
  };

  const closeInviteModal = () => {
    inviteModal.classList.add('hidden');
    pendingInviteRoomId = null;
    if (window.location.search.includes('room=')) {
      window.history.replaceState({}, '', window.location.pathname);
    }
  };

  byId<HTMLButtonElement>('btn-invite-cancel').onclick = closeInviteModal;
  byId<HTMLButtonElement>('btn-invite-back').onclick = closeInviteModal;
  byId<HTMLButtonElement>('btn-invite-confirm').onclick = () => {
    if (!pendingInviteRoomId) return;
    const nick = inviteNickname.value.trim().slice(0, 16) || getCleanNickname();
    inputNickname.value = nick;
    localStorage.setItem('pitch_pulse_nick', nick);
    const teamChoice = inviteTeam.value === 'red' || inviteTeam.value === 'blue' ? inviteTeam.value : undefined;
    const delegateOpt: DelegateAgentOption | undefined =
      inviteRole === 'delegate'
        ? {
            name: inviteAgentName.value.trim().slice(0, 18) || `${nick}的Agent`,
            style: inviteAgentStyle.value as AgentTacticalStyle,
          }
        : undefined;
    const targetId = pendingInviteRoomId;
    closeInviteModal();
    network.joinRoom(targetId, nick, teamChoice, inviteRole === 'spectator', delegateOpt);
  };

  // ==================== 房间列表与赛前战术室渲染 ====================
  const renderRoomList = (rooms: RoomSummary[]) => {
    const publicRooms = rooms.filter((r) => !r.isSinglePlayer);
    adminPanel.setRooms(publicRooms);
    navRoomCount.textContent = String(publicRooms.length);
    homeRoomBadge.textContent = `${publicRooms.length} 房间`;

    roomListEl.innerHTML = '';
    if (publicRooms.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'room-empty-state';
      empty.innerHTML = '<div>当前局域网内暂无公开房间</div><div style="font-size:12px">点击右上角「创建房间」立即开一局，或复制局域网链接发给好友</div>';
      roomListEl.appendChild(empty);
      return;
    }

    for (const r of publicRooms) {
      const card = document.createElement('div');
      card.className = 'room-card';

      const top = document.createElement('div');
      top.className = 'room-card-top';
      const titleBox = document.createElement('div');
      const title = document.createElement('div');
      title.className = 'room-card-title';
      title.textContent = r.name;
      const rid = document.createElement('div');
      rid.className = 'room-card-id';
      rid.textContent = r.roomId;
      titleBox.append(title, rid);

      const status = document.createElement('span');
      status.className = `badge-tag ${r.phase === 'lobby' ? 'badge-human' : 'badge-ai'}`;
      status.textContent = r.phase === 'lobby' ? '等待中' : `${r.score.red}:${r.score.blue} 进行中`;
      top.append(titleBox, status);

      const meta = document.createElement('div');
      meta.className = 'room-card-meta';
      meta.innerHTML = `
        <span class="room-meta-chip">${r.mode.toUpperCase()}</span>
        <span class="room-meta-chip">${Math.round(r.durationSec / 60)} 分钟</span>
        <span class="room-meta-chip">玩家 ${r.humanCount}/${r.maxHumans}</span>
        <span class="room-meta-chip">Agent ${r.externalAiCount}</span>
      `;

      const actions = document.createElement('div');
      actions.className = 'room-card-actions';

      const joinBtn = document.createElement('button');
      joinBtn.className = 'btn btn-emerald btn-xs';
      joinBtn.textContent = r.humanCount >= r.maxHumans ? '席位已满' : '亲自加入';
      joinBtn.disabled = r.humanCount >= r.maxHumans;
      joinBtn.onclick = () => network.joinRoom(r.roomId, getCleanNickname(), undefined, false);

      const delegateBtn = document.createElement('button');
      delegateBtn.className = 'btn btn-purple btn-xs';
      delegateBtn.textContent = 'Agent 替玩';
      delegateBtn.onclick = () => void openInviteModal(r.roomId);

      const watchBtn = document.createElement('button');
      watchBtn.className = 'btn btn-ghost btn-xs';
      watchBtn.textContent = '观战';
      watchBtn.onclick = () => network.joinRoom(r.roomId, getCleanNickname(), undefined, true);

      actions.append(joinBtn, delegateBtn, watchBtn);
      card.append(top, meta, actions);
      roomListEl.appendChild(card);
    }
  };

  const renderWaitingRoom = () => {
    const snap = gameState.getSnapshot();
    if (!currentRoomId || !currentRoomConfig || !snap) return;

    waitRoomTitle.textContent = currentRoomConfig.name;
    waitRoomId.textContent = currentRoomId;
    waitRoomMeta.textContent = `${currentRoomConfig.mode.toUpperCase()} · ${formatClock(currentRoomConfig.durationSec)}`;

    btnToggleSpectator.textContent = isSpectator ? '切换为亲自下场操控' : '切换为观战模式';
    btnReady.classList.toggle('hidden', isSpectator);
    btnReady.textContent = localReady ? '取消准备' : '准备就绪';

    const panelActions = {
      onRenameSlot: (pid: string, name: string) => {
        network.renameSlot(pid, name);
        showToast(`已将 ${pid} 命名为「${name}」`);
      },
      onSpawnDemoAgent: (team: TeamId, slot: number, name: string, style: AgentTacticalStyle) => {
        network.spawnDemoAgent(team, slot, name, style);
        showToast(`已接入 Agent「${name}」`);
      },
      onKickSlotAgent: (pid: string) => {
        network.kickSlotAgent(pid);
        showToast(`已移出槽位 ${pid} 的外部 Agent`);
      },
      onNotify: showToast,
    };

    const redPlayers = snap.players.filter((p) => p.team === 'red');
    const bluePlayers = snap.players.filter((p) => p.team === 'blue');
    renderWaitingSlots(waitRedList, redPlayers, currentMembers, latestTelemetryMap, panelActions);
    renderWaitingSlots(waitBlueList, bluePlayers, currentMembers, latestTelemetryMap, panelActions);
    refreshConnectGuides();
  };

  // ==================== 屏幕状态同步 ====================
  const syncScreenMode = () => {
    const snap = gameState.getSnapshot();
    const inRoom = currentRoomId !== null && snap !== null;
    const inLobbyWait = inRoom && snap.phase === 'lobby';
    const inMatch = inRoom && snap.phase !== 'lobby';

    lobbyOverlay.classList.toggle('hidden', inRoom);
    waitingOverlay.classList.toggle('hidden', !inLobbyWait);
    hudOverlay.classList.toggle('hidden', !inMatch);
    hudVitals.classList.toggle('hidden', !inMatch || isSpectator);

    const showTouch = inMatch && !isSpectator && isTouchCapable();
    touchControls.classList.toggle('hidden', !showTouch);

    if (inLobbyWait) renderWaitingRoom();

    if (inMatch && snap.phase === 'finished') {
      const winner =
        snap.score.red > snap.score.blue
          ? '红队获胜！'
          : snap.score.blue > snap.score.red
            ? '蓝队获胜！'
            : '握手言和！';
      resultTitle.textContent = winner;
      resultScore.textContent = `${snap.score.red} : ${snap.score.blue}`;
      resultSubtitle.textContent = snap.penalty
        ? `点球大战 ${snap.penalty.redHits} : ${snap.penalty.blueHits}`
        : '精彩对决，点击「再来一局」立即开球！';
      resultModal.classList.remove('hidden');
    } else {
      resultModal.classList.add('hidden');
    }
  };

  // ==================== 动态情境 HUD 键位引导条 ====================
  const updateDynamicControlGuide = (snap: WorldSnapshot) => {
    const isCoachMode = isSpectator || delegatedPlayerId !== null;
    if (isCoachMode) {
      const targetId = agentMonitor.getActiveCoachTargetId();
      const targetName = targetId ? latestTelemetryMap.get(targetId)?.name ?? targetId : 'Agent';
      const key = `coach:${targetId ?? 'none'}`;
      if (key === lastHudGuideKey) return;
      lastHudGuideKey = key;
      hudContextTip.textContent = targetId
        ? `正在指挥 ${targetName}：按 1~5 切换战术，Space/E/F/Q 下发即时动作`
        : '观战模式：按 M 打开右侧 Agent 实时行为监视器';
      hudKeyStrip.innerHTML = `
        <span class="guide-chip"><kbd>1</kbd>猛攻</span>
        <span class="guide-chip"><kbd>2</kbd>均衡</span>
        <span class="guide-chip"><kbd>3</kbd>传控</span>
        <span class="guide-chip"><kbd>4</kbd>逼抢</span>
        <span class="guide-chip"><kbd>5</kbd>防守</span>
        <span class="guide-chip active"><kbd>Space</kbd>射门</span>
        <span class="guide-chip"><kbd>E</kbd>传球</span>
        <span class="guide-chip"><kbd>F</kbd>铲球</span>
        <span class="guide-chip"><kbd>Q</kbd>大招</span>
        <span class="guide-chip"><kbd>M</kbd>行为流</span>
      `;
      return;
    }

    const me = snap.players.find((p) => p.id === gameState.getControlledPlayerId());
    if (!me) return;
    const hasBall = snap.ball.ownerId === me.id;
    const superReady = me.superMeter >= GAME_CONFIG.actions.superMax;
    const is2v2 = currentRoomConfig?.mode === '2v2';

    const stateKey = `human:${hasBall ? 1 : 0}:${superReady ? 1 : 0}:${is2v2 ? 1 : 0}:${snap.phase}`;
    if (stateKey === lastHudGuideKey) return;
    lastHudGuideKey = stateKey;

    if (snap.phase === 'countdown') {
      hudContextTip.textContent = '准备开球！用 WASD / 方向键冲向足球自动带球';
    } else if (hasBall && superReady) {
      hudContextTip.textContent = '大招就绪！按 Q / U 释放火焰超级射门，或长按 Space 蓄力抽射';
    } else if (hasBall) {
      hudContextTip.textContent = '你已持球！长按 Space / J 蓄力射门，或按 K / E 传给队友';
    } else {
      hudContextTip.textContent = '无球防守中！按住 Shift 加速追球，靠近对手按 L / F 滑铲抢断';
    }

    hudKeyStrip.innerHTML = `
      <span class="guide-chip"><kbd>WASD</kbd>移动</span>
      <span class="guide-chip ${!hasBall ? 'active' : ''}"><kbd>Shift</kbd>冲刺</span>
      <span class="guide-chip ${hasBall ? 'active' : ''}"><kbd>Space</kbd>蓄力射门</span>
      <span class="guide-chip ${hasBall ? 'active' : ''}"><kbd>K</kbd>/<kbd>E</kbd>传球</span>
      <span class="guide-chip ${!hasBall ? 'active' : ''}"><kbd>L</kbd>/<kbd>F</kbd>铲球</span>
      <span class="guide-chip ${superReady ? 'active' : ''}"><kbd>Q</kbd>超级射门</span>
      ${is2v2 ? '<span class="guide-chip"><kbd>Tab</kbd>切人</span>' : ''}
      <span class="guide-chip"><kbd>?</kbd>指南</span>
    `;
  };

  // ==================== 网络客户端与消息分发 ====================
  const network = new NetworkClient(activeWsUrl, {
    onConnectionChange: (status) => {
      if (status === 'connected') {
        connDot.className = 'status-dot ok';
        connText.textContent = '已连接';
        // 若通过邀请 URL 打开，自动处理落地弹窗或直达观战
        if (pendingInviteRoomId && !currentRoomId) {
          if (pendingAutoSpectate) {
            const rid = pendingInviteRoomId;
            pendingInviteRoomId = null;
            pendingAutoSpectate = false;
            network.joinRoom(rid, getCleanNickname(), undefined, true);
          } else {
            void openInviteModal(pendingInviteRoomId);
          }
        }
      } else if (status === 'connecting') {
        connDot.className = 'status-dot';
        connText.textContent = '连接中';
      } else {
        connDot.className = 'status-dot err';
        connText.textContent = '重连中';
      }
    },
    onPingUpdate: (rttMs) => {
      hudPing.textContent = `${rttMs} ms`;
    },
    onMessage: (msg: ServerMessage) => {
      switch (msg.type) {
        case 'welcome':
          localClientId = msg.clientId;
          gameState.setIdentity(msg.clientId, null);
          renderRoomList(msg.rooms);
          return;

        case 'room_list':
          renderRoomList(msg.rooms);
          return;

        case 'room_joined': {
          currentRoomId = msg.roomId;
          currentRoomConfig = msg.config;
          currentMembers = msg.members;
          isSpectator = Boolean(msg.isSpectator);
          delegatedPlayerId = msg.delegatedPlayerId ?? null;
          localReady = false;
          isPaused = false;
          lastHudGuideKey = '';
          pauseModal.classList.add('hidden');
          inviteModal.classList.add('hidden');

          network.setSessionForReconnect({
            roomId: msg.roomId,
            reconnectToken: msg.reconnectToken,
          });
          gameState.setIdentity(localClientId, msg.controlledPlayerId);
          gameState.applySnapshot(msg.snapshot);

          const teleList = msg.agentTelemetry ?? [];
          const logList = msg.behaviorLog ?? [];
          latestTelemetryMap = new Map(teleList.map((t) => [t.playerId, t]));
          agentMonitor.reset();
          agentMonitor.setDelegatedPlayerId(delegatedPlayerId);
          agentMonitor.applyTelemetry(teleList, isSpectator || delegatedPlayerId !== null);
          agentMonitor.setBehaviorHistory(logList);

          if (pendingAutoFillOnJoin) {
            pendingAutoFillOnJoin = false;
            network.fillDemoAgents();
          }
          syncScreenMode();
          return;
        }

        case 'room_updated': {
          if (msg.roomId !== currentRoomId) return;
          currentRoomConfig = msg.config;
          currentMembers = msg.members;
          const me = msg.members.find((m) => m.clientId === localClientId);
          if (me) {
            isSpectator = Boolean(me.isSpectator);
            localReady = me.ready;
            gameState.setIdentity(me.clientId, me.controlledPlayerId);
          }
          const teleList = msg.agentTelemetry ?? [];
          latestTelemetryMap = new Map(teleList.map((t) => [t.playerId, t]));
          agentMonitor.applyTelemetry(teleList, false);
          syncScreenMode();
          return;
        }

        case 'room_left':
          currentRoomId = null;
          currentRoomConfig = null;
          currentMembers = [];
          isSpectator = false;
          delegatedPlayerId = null;
          isPaused = false;
          network.setSessionForReconnect(null);
          gameState.reset();
          agentMonitor.reset();
          agentMonitor.setOpen(false);
          if (voiceEngine.isListening()) voiceEngine.stop();
          pauseModal.classList.add('hidden');
          shareModal.classList.add('hidden');
          if (msg.reason) showToast(msg.reason);
          syncScreenMode();
          network.requestRoomList();
          return;

        case 'state_snapshot': {
          const prevPhase = gameState.getSnapshot()?.phase;
          gameState.applySnapshot(msg.snapshot);
          if (prevPhase !== msg.snapshot.phase) syncScreenMode();
          return;
        }

        case 'state_delta': {
          const prevPhase = gameState.getSnapshot()?.phase;
          gameState.applyDelta(msg.delta);
          if (prevPhase !== msg.delta.phase) syncScreenMode();
          return;
        }

        case 'agent_telemetry':
          if (msg.roomId !== currentRoomId) return;
          latestTelemetryMap = new Map(msg.telemetry.map((t) => [t.playerId, t]));
          agentMonitor.applyTelemetry(msg.telemetry, isSpectator || delegatedPlayerId !== null);
          if (gameState.getSnapshot()?.phase === 'lobby') {
            renderWaitingRoom();
          }
          return;

        case 'agent_behavior':
          if (msg.roomId !== currentRoomId) return;
          agentMonitor.pushBehaviorEvent(msg.event);
          return;

        case 'error':
          showToast(msg.message);
          return;
      }
    },
  });

  // ==================== 按钮与快捷键绑定 ====================
  byId<HTMLButtonElement>('btn-single-1v1').onclick = () => {
    audio.unlock();
    network.createRoom(getCleanNickname(), {
      name: `${getCleanNickname()} 快速 1v1`,
      mode: '1v1',
      durationSec: 180,
      isSinglePlayer: true,
    });
  };

  byId<HTMLButtonElement>('btn-single-2v2').onclick = () => {
    audio.unlock();
    network.createRoom(getCleanNickname(), {
      name: `${getCleanNickname()} 快速 2v2`,
      mode: '2v2',
      durationSec: 180,
      isSinglePlayer: true,
    });
  };

  byId<HTMLButtonElement>('btn-open-create-wizard').onclick = () => openCreateWizard('human');
  byId<HTMLButtonElement>('btn-rooms-create').onclick = () => openCreateWizard('human');
  byId<HTMLButtonElement>('btn-goto-rooms').onclick = () => switchLobbyTab('rooms');
  byId<HTMLButtonElement>('btn-goto-agent-hub').onclick = () => switchLobbyTab('agent');
  byId<HTMLButtonElement>('btn-guide-quick-play').onclick = () => {
    audio.unlock();
    network.createRoom(getCleanNickname(), {
      name: `${getCleanNickname()} 练手赛`,
      mode: '1v1',
      durationSec: 180,
      isSinglePlayer: true,
    });
  };

  const launchDemoAgentArena = () => {
    audio.unlock();
    pendingAutoFillOnJoin = true;
    network.createRoom(
      getCleanNickname(),
      {
        name: '2v2 Agent 竞技场',
        mode: '2v2',
        durationSec: 180,
        allowOvertime: true,
        allowPenalty: true,
        isSinglePlayer: false,
      },
      true,
    );
  };
  byId<HTMLButtonElement>('btn-agent-arena').onclick = launchDemoAgentArena;
  byId<HTMLButtonElement>('btn-hub-demo-arena').onclick = launchDemoAgentArena;

  byId<HTMLButtonElement>('btn-copy-lan').onclick = () => {
    void copyToClipboard(getPrimaryLanPageBase(), '局域网访问链接', showToast);
  };

  byId<HTMLButtonElement>('btn-refresh-rooms').onclick = () => {
    network.requestRoomList();
    showToast('已刷新局域网房间列表');
  };

  byId<HTMLButtonElement>('btn-quick-room-join').onclick = () => {
    const code = inputQuickRoomCode.value.trim().toUpperCase();
    if (!code) {
      showToast('请先输入房间号（如 RM_XXXX）');
      return;
    }
    void openInviteModal(code);
  };

  byId<HTMLButtonElement>('btn-reconnect-ws').onclick = () => {
    const next = inputServerUrl.value.trim();
    if (!next) return;
    activeWsUrl = next;
    network.connect(next);
    refreshConnectGuides();
    showToast(`正在连接 ${next}`);
  };

  byId<HTMLButtonElement>('btn-reset-ws').onclick = () => {
    activeWsUrl = resolveDefaultWsUrl();
    inputServerUrl.value = activeWsUrl;
    network.connect(activeWsUrl);
    refreshConnectGuides();
    showToast('已恢复自动跟随当前地址');
  };

  // 等待室动作
  byId<HTMLButtonElement>('btn-share-room').onclick = openShareModal;
  byId<HTMLButtonElement>('btn-hud-share').onclick = openShareModal;
  byId<HTMLButtonElement>('btn-pause-share').onclick = () => {
    pauseModal.classList.add('hidden');
    openShareModal();
  };
  byId<HTMLButtonElement>('btn-close-share').onclick = () => shareModal.classList.add('hidden');
  byId<HTMLButtonElement>('btn-close-share-foot').onclick = () => shareModal.classList.add('hidden');

  byId<HTMLButtonElement>('btn-leave-waiting').onclick = () => network.leaveRoom();
  byId<HTMLButtonElement>('btn-toggle-spectator').onclick = () => {
    network.setSpectator(!isSpectator);
  };
  byId<HTMLButtonElement>('btn-fill-demo-agents').onclick = () => {
    network.fillDemoAgents();
    showToast('已自动为全部空位接入命名 Agent');
  };
  btnReady.onclick = () => {
    localReady = !localReady;
    network.setReady(localReady);
    btnReady.textContent = localReady ? '取消准备' : '准备就绪';
  };
  byId<HTMLButtonElement>('btn-start-match').onclick = () => {
    audio.unlock();
    network.startMatch();
  };

  // 静音同步
  const toggleMute = () => {
    const muted = !audio.isMuted();
    audio.setMuted(muted);
    const iconName = muted ? 'volume-x' : 'volume';
    for (const btnId of ['btn-lobby-mute', 'btn-mute']) {
      const span = byId<HTMLButtonElement>(btnId).querySelector<HTMLElement>('[data-icon]');
      if (span) {
        span.dataset.icon = iconName;
        hydrateIcons(byId<HTMLButtonElement>(btnId));
      }
    }
    showToast(muted ? '音效已静音' : '音效已开启');
  };
  byId<HTMLButtonElement>('btn-lobby-mute').onclick = toggleMute;
  byId<HTMLButtonElement>('btn-mute').onclick = toggleMute;

  // 语音操控与主教练喊话引擎（浏览器原生 Web Speech API，快捷键 V）
  const btnVoice = byId<HTMLButtonElement>('btn-voice');
  const btnVoiceLabel = byId<HTMLSpanElement>('btn-voice-label');
  const voicePill = byId<HTMLDivElement>('voice-pill');
  let voicePillTimer: number | null = null;

  const showVoicePill = (text: string, durationMs = 2600) => {
    voicePill.textContent = text;
    voicePill.classList.remove('hidden');
    if (voicePillTimer !== null) window.clearTimeout(voicePillTimer);
    voicePillTimer = window.setTimeout(() => {
      voicePill.classList.add('hidden');
      voicePillTimer = null;
    }, durationMs);
  };

  const voiceEngine = new VoiceCommandEngine({
    getAttackDir: () => {
      const snap = gameState.getSnapshot();
      const me = snap?.players.find((p) => p.id === gameState.getControlledPlayerId());
      return me?.team === 'blue' ? -1 : 1;
    },
    onStateChange: (listening, statusText) => {
      btnVoice.classList.toggle('hud-btn-voice-on', listening);
      btnVoiceLabel.textContent = listening ? '监听中' : '语音';
      const iconSpan = btnVoice.querySelector<HTMLElement>('[data-icon]');
      if (iconSpan) {
        iconSpan.dataset.icon = listening ? 'mic' : 'mic-off';
        hydrateIcons(btnVoice);
      }
      showVoicePill(listening ? `🎙 ${statusText}` : statusText, listening ? 3200 : 2200);
    },
    onCommand: (cmd: ParsedVoiceCommand) => {
      const snap = gameState.getSnapshot();
      const inMatch = Boolean(currentRoomId && snap && snap.phase !== 'lobby');
      if (!inMatch) return;
      const humanControlling = Boolean(gameState.getControlledPlayerId()) && !isSpectator;

      if (humanControlling) {
        input.injectVoiceCommand({
          moveX: cmd.moveX,
          moveZ: cmd.moveZ,
          stopMove: cmd.stopMove,
          sprint: cmd.sprint,
          action: cmd.action,
        });
        showVoicePill(`🎙 「${cmd.raw}」→ ${cmd.summary}`);
      } else {
        const targetId = agentMonitor.getActiveCoachTargetId();
        if (!targetId) {
          showVoicePill(`🎙 「${cmd.raw}」：当前无可指挥的 Agent`);
          return;
        }
        const imm =
          cmd.action && cmd.action !== 'switch'
            ? (cmd.action as Exclude<ActionKind, 'none' | 'switch'>)
            : undefined;
        network.updateAgentStrategy(targetId, {
          style: cmd.style,
          immediateAction: imm,
          directive: `语音教练：${cmd.raw}`,
        });
        showVoicePill(`🎙 主教练指挥 ${targetId}：「${cmd.raw}」(${cmd.summary})`);
      }
    },
    onRawDirective: (text: string) => {
      const targetId = agentMonitor.getActiveCoachTargetId();
      if (targetId && (isSpectator || delegatedPlayerId)) {
        network.updateAgentStrategy(targetId, { directive: `语音教练：${text}` });
        showVoicePill(`🎙 语音喊话 ${targetId}：「${text}」`);
      }
    },
  });

  btnVoice.onclick = () => {
    audio.unlock();
    voiceEngine.toggle();
  };

  // 暴露调试/自动化注入钩子（便于测试与未来插件接入本地 ASR）
  (window as unknown as { __kickstormVoice?: VoiceCommandEngine }).__kickstormVoice = voiceEngine;

  // HUD 抽屉、指南与暂停
  byId<HTMLButtonElement>('btn-toggle-monitor').onclick = () => agentMonitor.toggle();
  byId<HTMLButtonElement>('btn-close-drawer').onclick = () => agentMonitor.setOpen(false);
  byId<HTMLButtonElement>('btn-send-coach').onclick = () => agentMonitor.sendDirectiveFromInput();
  byId<HTMLInputElement>('coach-directive-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      agentMonitor.sendDirectiveFromInput();
    }
  });

  const openGuideModal = () => guideModal.classList.remove('hidden');
  const closeGuideModal = () => guideModal.classList.add('hidden');
  byId<HTMLButtonElement>('btn-hud-guide').onclick = openGuideModal;
  byId<HTMLButtonElement>('btn-close-guide').onclick = closeGuideModal;
  byId<HTMLButtonElement>('btn-close-guide-foot').onclick = closeGuideModal;
  byId<HTMLButtonElement>('btn-pause-guide').onclick = () => {
    pauseModal.classList.add('hidden');
    openGuideModal();
  };

  const setPauseState = (paused: boolean) => {
    isPaused = paused;
    pauseModal.classList.toggle('hidden', !paused);
    if (currentRoomConfig?.isSinglePlayer) {
      network.pauseSingle(paused);
    }
  };
  byId<HTMLButtonElement>('btn-pause').onclick = () => setPauseState(!isPaused);
  byId<HTMLButtonElement>('btn-resume').onclick = () => setPauseState(false);
  byId<HTMLButtonElement>('btn-resume-x').onclick = () => setPauseState(false);
  byId<HTMLButtonElement>('btn-pause-leave').onclick = () => {
    setPauseState(false);
    network.leaveRoom();
  };
  byId<HTMLButtonElement>('btn-rematch').onclick = () => {
    resultModal.classList.add('hidden');
    network.rematch();
  };
  byId<HTMLButtonElement>('btn-result-lobby').onclick = () => {
    resultModal.classList.add('hidden');
    network.leaveRoom();
  };

  // 全局键盘快捷键（Esc / ? / H / M + 观战/代理模式 1~5 & Space/E/F/Q 实时指挥）
  window.addEventListener('keydown', (ev) => {
    const tag = (ev.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    const snap = gameState.getSnapshot();
    const inMatch = Boolean(currentRoomId && snap && snap.phase !== 'lobby');

    if (ev.key === 'Escape') {
      if (!createWizardModal.classList.contains('hidden')) {
        createWizardModal.classList.add('hidden');
        return;
      }
      if (!shareModal.classList.contains('hidden')) {
        shareModal.classList.add('hidden');
        return;
      }
      if (!guideModal.classList.contains('hidden')) {
        closeGuideModal();
        return;
      }
      if (inMatch && snap?.phase !== 'finished') {
        setPauseState(!isPaused);
      }
      return;
    }

    if (!inMatch) return;

    if (ev.key === 'v' || ev.key === 'V') {
      ev.preventDefault();
      audio.unlock();
      voiceEngine.toggle();
      return;
    }

    if (ev.key === '?' || ev.key === 'h' || ev.key === 'H') {
      ev.preventDefault();
      guideModal.classList.toggle('hidden');
      return;
    }
    if (ev.key === 'm' || ev.key === 'M') {
      ev.preventDefault();
      agentMonitor.toggle();
      return;
    }

    // 代理/观战模式下支持键盘快捷指挥 Agent
    if (isSpectator || delegatedPlayerId !== null) {
      const targetId = agentMonitor.getActiveCoachTargetId();
      if (!targetId) return;
      const styleKeys: Record<string, AgentTacticalStyle> = {
        '1': 'attack',
        '2': 'balanced',
        '3': 'pass_and_move',
        '4': 'press',
        '5': 'defend',
      };
      if (styleKeys[ev.key]) {
        ev.preventDefault();
        network.updateAgentStrategy(targetId, { style: styleKeys[ev.key] });
        showToast(`战术已切换：${STYLE_NAMES[styleKeys[ev.key]]}`);
        return;
      }
      const actKeys: Record<string, Exclude<ActionKind, 'none' | 'switch'>> = {
        ' ': 'shoot',
        e: 'pass',
        E: 'pass',
        f: 'tackle',
        F: 'tackle',
        q: 'super_shot',
        Q: 'super_shot',
      };
      if (actKeys[ev.key]) {
        ev.preventDefault();
        network.updateAgentStrategy(targetId, { immediateAction: actKeys[ev.key] });
        showToast(`已催促 Agent 执行：${actKeys[ev.key]}`);
      }
    }
  });

  // ==================== 探测局域网 IP + 解析 URL 邀请参数 + 建连 ====================
  const urlParams = new URLSearchParams(window.location.search);
  const urlRoom = urlParams.get('room');
  if (urlRoom) {
    pendingInviteRoomId = urlRoom.trim();
    pendingAutoSpectate = urlParams.get('spectate') === '1';
  }

  void fetchServerInfo(activeWsUrl).then((info) => {
    serverInfo = info;
    lanIpText.textContent = getPrimaryLanPageBase();
    refreshConnectGuides();
  });
  refreshConnectGuides();
  network.connect(activeWsUrl);

  // ==================== 60FPS 主渲染与同步循环 ====================
  let lastTime = performance.now();

  const frame = (now: number) => {
    const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
    lastTime = now;

    const snap = gameState.getSnapshot();
    if (!snap || snap.phase === 'lobby') {
      scene.renderMenuBackground(dt);
      requestAnimationFrame(frame);
      return;
    }

    const canSendInput =
      !isPaused &&
      !isSpectator &&
      Boolean(gameState.getControlledPlayerId()) &&
      (snap.phase === 'playing' || snap.phase === 'overtime' || snap.phase === 'penalty');

    const sampled = canSendInput
      ? input.sample(dt)
      : { moveX: 0, moveZ: 0, sprint: false, charging: false, chargeRatio: 0, action: 'none' as const };

    const outbound = gameState.stepFrame(dt, sampled);
    if (canSendInput && outbound) {
      network.sendInput(outbound);
    }

    // 更新 HUD 比分、时钟、能量与动态键位提示
    scoreRed.textContent = String(snap.score.red);
    scoreBlue.textContent = String(snap.score.blue);
    matchPhaseTag.textContent = phaseLabel(snap.phase, snap.half);
    matchClock.textContent = formatClock(snap.matchTimeRemaining);

    if (snap.phase === 'countdown' && snap.phaseTimer > 0) {
      centerBanner.textContent = String(Math.ceil(snap.phaseTimer));
      centerBanner.classList.remove('hidden');
    }

    if (snap.penalty) {
      penaltyBar.textContent = `点球第 ${snap.penalty.round} 轮 · 红 ${snap.penalty.redHits} : ${snap.penalty.blueHits} 蓝`;
      penaltyBar.classList.remove('hidden');
    } else {
      penaltyBar.classList.add('hidden');
    }

    const me = snap.players.find((p) => p.id === gameState.getControlledPlayerId());
    if (me && !isSpectator) {
      hudRolePill.textContent = `${me.team === 'red' ? '红队' : '蓝队'} · ${me.label}`;
      const superPct = Math.round((me.superMeter / GAME_CONFIG.actions.superMax) * 100);
      superFill.style.width = `${superPct}%`;
      hudSuperHint.textContent = superPct >= 100 ? '大招就绪 [Q]' : `能量 ${superPct}%`;

      const chargePct = Math.round(Math.max(sampled.chargeRatio, me.chargeRatio) * 100);
      chargeMeterRow.classList.toggle('hidden', chargePct <= 2);
      chargeFill.style.width = `${chargePct}%`;
    }

    updateDynamicControlGuide(snap);
    gameState.drawMinimap(minimapCanvas);
    scene.renderMatch(snap, gameState.getControlledPlayerId(), dt, latestTelemetryMap);
    requestAnimationFrame(frame);
  };

  requestAnimationFrame(frame);
}

bootstrap();
