import { GAME_CONFIG, type MatchMode } from '@lan-soccer/shared/config';
import type {
  RoomConfig,
  RoomMemberInfo,
  RoomSummary,
  ServerMessage,
  WorldSnapshot,
} from '@lan-soccer/shared/protocol';
import { ArcadeAudio } from './audio';
import { GameClientState, type HudBannerEvent } from './game';
import { InputController } from './input';
import {
  fetchServerInfo,
  NetworkClient,
  resolveDefaultWsUrl,
} from './network';
import { SoccerScene } from './scene';

function requireEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing DOM element #${id}`);
  return el as T;
}

const canvas = requireEl<HTMLCanvasElement>('game-canvas');
const minimapCanvas = requireEl<HTMLCanvasElement>('minimap-canvas');
const menuOverlay = requireEl<HTMLDivElement>('menu-overlay');
const lobbyHome = requireEl<HTMLDivElement>('lobby-home');
const waitingRoom = requireEl<HTMLElement>('waiting-room');
const hudOverlay = requireEl<HTMLDivElement>('hud-overlay');
const resultModal = requireEl<HTMLDivElement>('result-modal');
const pauseModal = requireEl<HTMLDivElement>('pause-modal');
const toastContainer = requireEl<HTMLDivElement>('toast-container');

const connDot = requireEl<HTMLSpanElement>('conn-dot');
const connText = requireEl<HTMLSpanElement>('conn-text');
const lanShareBadge = requireEl<HTMLSpanElement>('lan-share-badge');
const inputNickname = requireEl<HTMLInputElement>('input-nickname');
const inputWsUrl = requireEl<HTMLInputElement>('input-ws-url');
const inputRoomName = requireEl<HTMLInputElement>('input-room-name');
const selectMode = requireEl<HTMLSelectElement>('select-mode');
const selectDuration = requireEl<HTMLSelectElement>('select-duration');
const checkOvertime = requireEl<HTMLInputElement>('check-overtime');
const checkPenalty = requireEl<HTMLInputElement>('check-penalty');
const roomListEl = requireEl<HTMLDivElement>('room-list');

const waitRoomTitle = requireEl<HTMLHeadingElement>('wait-room-title');
const waitRoomMeta = requireEl<HTMLParagraphElement>('wait-room-meta');
const waitRoomCode = requireEl<HTMLElement>('wait-room-code');
const waitRedList = requireEl<HTMLUListElement>('wait-red-list');
const waitBlueList = requireEl<HTMLUListElement>('wait-blue-list');
const waitAiCmd = requireEl<HTMLElement>('wait-ai-cmd');
const btnToggleReady = requireEl<HTMLButtonElement>('btn-toggle-ready');

const hudScoreRed = requireEl<HTMLSpanElement>('hud-score-red');
const hudScoreBlue = requireEl<HTMLSpanElement>('hud-score-blue');
const hudPhaseLabel = requireEl<HTMLDivElement>('hud-phase-label');
const hudClock = requireEl<HTMLDivElement>('hud-clock');
const hudPing = requireEl<HTMLSpanElement>('hud-ping');
const hudRoomChip = requireEl<HTMLSpanElement>('hud-room-chip');
const btnHudPause = requireEl<HTMLButtonElement>('btn-hud-pause');
const eventBanner = requireEl<HTMLDivElement>('event-banner');
const eventBannerTitle = requireEl<HTMLDivElement>('event-banner-title');
const eventBannerSub = requireEl<HTMLDivElement>('event-banner-sub');
const penaltyBar = requireEl<HTMLDivElement>('penalty-bar');
const penaltyText = requireEl<HTMLSpanElement>('penalty-text');
const chargeWrap = requireEl<HTMLDivElement>('charge-wrap');
const chargeFill = requireEl<HTMLDivElement>('charge-fill');
const hudPlayerName = requireEl<HTMLSpanElement>('hud-player-name');
const hudPlayerRole = requireEl<HTMLSpanElement>('hud-player-role');
const hudSprintFill = requireEl<HTMLDivElement>('hud-sprint-fill');
const hudSuperFill = requireEl<HTMLDivElement>('hud-super-fill');

const resultHeadline = requireEl<HTMLHeadingElement>('result-headline');
const resultRed = requireEl<HTMLSpanElement>('result-red');
const resultBlue = requireEl<HTMLSpanElement>('result-blue');
const resultDetail = requireEl<HTMLParagraphElement>('result-detail');

const btnMuteMenu = requireEl<HTMLButtonElement>('btn-mute-menu');
const btnHudMute = requireEl<HTMLButtonElement>('btn-hud-mute');

// ==================== 核心模块初始化 ====================
const audio = new ArcadeAudio();
const scene = new SoccerScene(canvas);

let myClientId: string | null = null;
let currentRoomId: string | null = null;
let currentRoomConfig: RoomConfig | null = null;
let currentMembers: RoomMemberInfo[] = [];
let myReady = false;
let isSinglePaused = false;
let bannerTimer: number | null = null;

function showToast(text: string): void {
  const node = document.createElement('div');
  node.className = 'toast';
  node.textContent = text;
  toastContainer.appendChild(node);
  window.setTimeout(() => node.remove(), 3200);
}

function showBanner(banner: HudBannerEvent): void {
  eventBannerTitle.textContent = banner.title;
  eventBannerSub.textContent = banner.subtitle;
  eventBanner.className = `event-banner ${banner.tone === 'gold' ? '' : banner.tone}`;
  eventBanner.classList.remove('hidden');
  if (bannerTimer !== null) window.clearTimeout(bannerTimer);
  bannerTimer = window.setTimeout(() => {
    eventBanner.classList.add('hidden');
  }, banner.durationSec * 1000);
}

const gameState = new GameClientState(scene, audio, showBanner);

const input = new InputController({
  onInteract: () => audio.unlock(),
  onPause: () => {
    if (currentRoomConfig?.isSinglePlayer && currentRoomId) {
      isSinglePaused = !isSinglePaused;
      net.pauseSingle(isSinglePaused);
      pauseModal.classList.toggle('hidden', !isSinglePaused);
    }
  },
});

const defaultWsUrl = localStorage.getItem('lan_soccer_ws') || resolveDefaultWsUrl();
inputWsUrl.value = defaultWsUrl;
inputNickname.value = localStorage.getItem('lan_soccer_nick') || '红帽前锋';

const net = new NetworkClient(defaultWsUrl, {
  onConnectionChange: (state, url) => {
    connDot.className = `status-dot ${state === 'connected' ? 'online' : 'offline'}`;
    connText.textContent =
      state === 'connected'
        ? `已连接 ${url}`
        : state === 'connecting'
          ? `正在连接 ${url} ...`
          : `连接断开，正在尝试自动重连...`;
    if (state === 'connected') {
      void refreshLanInfo(url);
    }
  },
  onPingUpdate: (rtt) => {
    hudPing.textContent = `PING ${rtt}ms`;
  },
  onMessage: (msg) => handleServerMessage(msg),
});

async function refreshLanInfo(wsUrl: string): Promise<void> {
  const info = await fetchServerInfo(wsUrl);
  if (!info || info.lanIps.length === 0) return;
  const pagePort = window.location.port || String(info.port);
  lanShareBadge.textContent = `局域网联机地址: http://${info.lanIps[0]}:${pagePort}`;
  lanShareBadge.classList.remove('hidden');
}

function handleServerMessage(msg: ServerMessage): void {
  switch (msg.type) {
    case 'welcome':
      myClientId = msg.clientId;
      gameState.setIdentity(myClientId, gameState.getControlledPlayerId());
      renderRoomList(msg.rooms);
      break;

    case 'room_list':
      renderRoomList(msg.rooms);
      break;

    case 'room_joined':
      currentRoomId = msg.roomId;
      currentRoomConfig = msg.config;
      currentMembers = msg.members;
      myReady = Boolean(msg.members.find((m) => m.clientId === myClientId)?.ready);
      isSinglePaused = false;
      pauseModal.classList.add('hidden');
      net.setSessionForReconnect({ roomId: msg.roomId, reconnectToken: msg.reconnectToken });
      gameState.setIdentity(myClientId, msg.controlledPlayerId);
      gameState.applySnapshot(msg.snapshot);
      hudRoomChip.textContent = msg.roomId;
      btnHudPause.classList.toggle('hidden', !msg.config.isSinglePlayer);
      syncScreenMode();
      renderWaitingRoom();
      break;

    case 'room_updated':
      if (msg.roomId !== currentRoomId) return;
      currentRoomConfig = msg.config;
      currentMembers = msg.members;
      const me = msg.members.find((m) => m.clientId === myClientId);
      if (me) {
        myReady = me.ready;
        if (me.controlledPlayerId !== gameState.getControlledPlayerId()) {
          gameState.setControlledPlayerId(me.controlledPlayerId);
        }
      }
      renderWaitingRoom();
      break;

    case 'room_left':
      if (msg.reason) showToast(msg.reason);
      clearRoomUiState();
      net.requestRoomList();
      break;

    case 'state_snapshot':
      gameState.applySnapshot(msg.snapshot);
      syncScreenMode();
      if (msg.snapshot.phase === 'lobby') renderWaitingRoom();
      break;

    case 'state_delta':
      gameState.applyDelta(msg.delta);
      syncScreenMode();
      break;

    case 'error':
      showToast(`⚠️ ${msg.message}`);
      break;
  }
}

function clearRoomUiState(): void {
  currentRoomId = null;
  currentRoomConfig = null;
  currentMembers = [];
  myReady = false;
  isSinglePaused = false;
  net.setSessionForReconnect(null);
  gameState.reset();
  gameState.setIdentity(myClientId, null);
  resultModal.classList.add('hidden');
  pauseModal.classList.add('hidden');
  hudOverlay.classList.add('hidden');
  menuOverlay.classList.remove('hidden');
  lobbyHome.classList.remove('hidden');
  waitingRoom.classList.add('hidden');
}

function syncScreenMode(): void {
  const snap = gameState.getSnapshot();
  if (!currentRoomId || !snap) {
    menuOverlay.classList.remove('hidden');
    lobbyHome.classList.remove('hidden');
    waitingRoom.classList.add('hidden');
    hudOverlay.classList.add('hidden');
    resultModal.classList.add('hidden');
    return;
  }

  if (snap.phase === 'lobby') {
    menuOverlay.classList.remove('hidden');
    lobbyHome.classList.add('hidden');
    waitingRoom.classList.remove('hidden');
    hudOverlay.classList.add('hidden');
    resultModal.classList.add('hidden');
    return;
  }

  menuOverlay.classList.add('hidden');
  hudOverlay.classList.remove('hidden');

  if (snap.phase === 'finished') {
    showResultModal(snap);
  } else {
    resultModal.classList.add('hidden');
  }
}

function showResultModal(snap: WorldSnapshot): void {
  resultRed.textContent = String(snap.score.red);
  resultBlue.textContent = String(snap.score.blue);
  if (snap.score.red > snap.score.blue) {
    resultHeadline.textContent = '🏆 红队获胜！';
  } else if (snap.score.blue > snap.score.red) {
    resultHeadline.textContent = '🏆 蓝队获胜！';
  } else {
    resultHeadline.textContent = '🤝 势均力敌 · 平局！';
  }
  resultDetail.textContent = snap.penalty
    ? `含点球大战比分（红 ${snap.penalty.redHits} : ${snap.penalty.blueHits} 蓝）`
    : '点击「再来一局」立即重开中圈开球';
  resultModal.classList.remove('hidden');
}

function renderRoomList(rooms: RoomSummary[]): void {
  roomListEl.innerHTML = '';
  const visible = rooms.filter((r) => !r.isSinglePlayer);
  if (visible.length === 0) {
    roomListEl.innerHTML = '<div class="empty-hint">暂无局域网房间，点击左侧创建或单人立即开赛！</div>';
    return;
  }

  for (const r of visible) {
    const row = document.createElement('div');
    row.className = 'room-item';

    const info = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'room-item-title';
    title.textContent = `${r.name} (${r.roomId})`;

    const meta = document.createElement('div');
    meta.className = 'room-item-meta';
    const phaseLabel = r.phase === 'lobby' ? '等待开赛' : `比赛中 ${r.score.red}:${r.score.blue}`;
    meta.textContent = `${r.mode.toUpperCase()} · ${Math.round(r.durationSec / 60)}分钟 · 玩家 ${r.humanCount}/${r.maxHumans} · 外部AI ${r.externalAiCount} · ${phaseLabel}`;

    info.append(title, meta);

    const joinBtn = document.createElement('button');
    joinBtn.className = 'btn btn-blue btn-sm';
    joinBtn.textContent = r.humanCount >= r.maxHumans ? '已满' : '加入';
    joinBtn.disabled = r.humanCount >= r.maxHumans;
    joinBtn.onclick = () => {
      audio.unlock();
      saveProfile();
      net.joinRoom(r.roomId, readNickname());
    };

    row.append(info, joinBtn);
    roomListEl.appendChild(row);
  }
}

function renderWaitingRoom(): void {
  if (!currentRoomId || !currentRoomConfig) return;
  const snap = gameState.getSnapshot();
  waitRoomTitle.textContent = currentRoomConfig.name;
  waitRoomCode.textContent = currentRoomId;
  waitRoomMeta.textContent = `${currentRoomConfig.mode.toUpperCase()} · ${Math.round(currentRoomConfig.durationSec / 60)} 分钟 · ${currentRoomConfig.allowOvertime ? '支持加时' : '无加时'} · ${currentRoomConfig.allowPenalty ? '支持点球' : '无点球'}`;
  waitAiCmd.textContent = `bun run ai:ts -- --url=${net.getUrl()} --room=${currentRoomId} --team=blue --slot=0`;
  btnToggleReady.textContent = myReady ? '取消准备' : '准备就绪';

  waitRedList.innerHTML = '';
  waitBlueList.innerHTML = '';

  const players = snap?.players ?? [];
  for (const p of players) {
    const li = document.createElement('li');
    li.className = 'slot-row';
    const roleLabel = p.role === 'goalkeeper' ? '门将' : `前锋 #${p.slot + 1}`;
    const member = currentMembers.find((m) => m.controlledPlayerId === p.id);
    const readySuffix = member?.ready ? ' ✅' : '';

    const left = document.createElement('span');
    left.textContent = `${p.label} (${roleLabel})${readySuffix}`;

    const badge = document.createElement('span');
    badge.className = `badge-tag ${
      p.controller === 'human'
        ? 'badge-human'
        : p.controller === 'external_ai'
          ? 'badge-ai'
          : 'badge-bot'
    }`;
    badge.textContent =
      p.controller === 'human'
        ? '玩家'
        : p.controller === 'external_ai'
          ? '外部 AI'
          : '内置 AI';

    li.append(left, badge);
    if (p.team === 'red') waitRedList.appendChild(li);
    else waitBlueList.appendChild(li);
  }
}

function readNickname(): string {
  return inputNickname.value.trim().slice(0, 16) || '红帽前锋';
}

function saveProfile(): void {
  localStorage.setItem('lan_soccer_nick', readNickname());
  localStorage.setItem('lan_soccer_ws', inputWsUrl.value.trim());
}

function collectRoomConfig(isSinglePlayer: boolean): Partial<RoomConfig> {
  return {
    name: inputRoomName.value.trim() || (isSinglePlayer ? '单人挑战赛' : '蘑菇杯球场'),
    mode: (selectMode.value === '2v2' ? '2v2' : '1v1') as MatchMode,
    durationSec: Number(selectDuration.value) || 180,
    allowOvertime: checkOvertime.checked,
    allowPenalty: checkPenalty.checked,
    isSinglePlayer,
  };
}

function syncMuteIcons(): void {
  const icon = audio.isMuted() ? '🔇' : '🔊';
  btnMuteMenu.textContent = icon;
  btnHudMute.textContent = icon;
}

// ==================== 按钮事件绑定 ====================
requireEl('btn-reconnect-ws').addEventListener('click', () => {
  audio.unlock();
  saveProfile();
  net.connect(inputWsUrl.value.trim());
});

btnMuteMenu.addEventListener('click', () => {
  audio.toggleMute();
  syncMuteIcons();
});
btnHudMute.addEventListener('click', () => {
  audio.toggleMute();
  syncMuteIcons();
});

requireEl('btn-single-play').addEventListener('click', () => {
  audio.unlock();
  saveProfile();
  net.createRoom(readNickname(), collectRoomConfig(true));
});

requireEl('btn-create-room').addEventListener('click', () => {
  audio.unlock();
  saveProfile();
  net.createRoom(readNickname(), collectRoomConfig(false));
});

requireEl('btn-refresh-rooms').addEventListener('click', () => net.requestRoomList());
requireEl('btn-leave-room').addEventListener('click', () => {
  net.leaveRoom();
  clearRoomUiState();
});
btnToggleReady.addEventListener('click', () => {
  myReady = !myReady;
  net.setReady(myReady);
  btnToggleReady.textContent = myReady ? '取消准备' : '准备就绪';
});
requireEl('btn-start-match').addEventListener('click', () => {
  audio.unlock();
  net.startMatch();
});

requireEl('btn-hud-leave').addEventListener('click', () => {
  net.leaveRoom();
  clearRoomUiState();
});
btnHudPause.addEventListener('click', () => {
  if (!currentRoomConfig?.isSinglePlayer) return;
  isSinglePaused = true;
  net.pauseSingle(true);
  pauseModal.classList.remove('hidden');
});
requireEl('btn-resume-single').addEventListener('click', () => {
  isSinglePaused = false;
  net.pauseSingle(false);
  pauseModal.classList.add('hidden');
});
requireEl('btn-pause-leave').addEventListener('click', () => {
  net.leaveRoom();
  clearRoomUiState();
});
requireEl('btn-result-lobby').addEventListener('click', () => {
  net.leaveRoom();
  clearRoomUiState();
});
requireEl('btn-result-rematch').addEventListener('click', () => {
  resultModal.classList.add('hidden');
  net.rematch();
});

// ==================== HUD 更新与 60FPS 主渲染循环 ====================
function formatClock(sec: number): string {
  const clamped = Math.max(0, Math.ceil(sec));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function updateHud(snap: WorldSnapshot, charging: boolean, chargeRatio: number): void {
  hudScoreRed.textContent = String(snap.score.red);
  hudScoreBlue.textContent = String(snap.score.blue);
  hudClock.textContent = formatClock(snap.matchTimeRemaining);

  const phaseMap: Record<WorldSnapshot['phase'], string> = {
    lobby: '大厅',
    countdown: '开球倒计时',
    playing: snap.half === 1 ? '上半场' : '下半场',
    goal_celebration: '进球庆祝',
    set_piece: '定位球',
    halftime: '中场休息',
    overtime: '加时赛',
    penalty: '点球大战',
    finished: '比赛结束',
  };
  hudPhaseLabel.textContent = phaseMap[snap.phase];

  if (snap.phase === 'penalty' && snap.penalty) {
    penaltyBar.classList.remove('hidden');
    penaltyText.textContent = `点球大战 · 第 ${snap.penalty.round} 轮 · 红 ${snap.penalty.redHits} : ${snap.penalty.blueHits} 蓝（${snap.penalty.kickerTeam === 'red' ? '红队主罚' : '蓝队主罚'}）`;
  } else {
    penaltyBar.classList.add('hidden');
  }

  chargeWrap.classList.toggle('hidden', !charging);
  if (charging) {
    chargeFill.style.width = `${Math.round(chargeRatio * 100)}%`;
  }

  const me = snap.players.find((p) => p.id === gameState.getControlledPlayerId());
  if (me) {
    hudPlayerName.textContent = me.label;
    hudPlayerRole.textContent = me.role === 'goalkeeper' ? '门将' : '前锋';
    const sprintReadyRatio = Math.max(
      0,
      Math.min(1, 1 - me.sprintCooldown / GAME_CONFIG.player.sprintCooldownSec),
    );
    hudSprintFill.style.width = `${Math.round(sprintReadyRatio * 100)}%`;

    const superPct = Math.round((me.superMeter / GAME_CONFIG.actions.superMax) * 100);
    hudSuperFill.style.width = `${superPct}%`;
    hudSuperFill.classList.toggle('ready', superPct >= 100);
  }

  gameState.drawMinimap(minimapCanvas);
}

let lastFrameTs = performance.now();

function frameLoop(nowTs: number): void {
  const dt = Math.min(0.05, Math.max(0.001, (nowTs - lastFrameTs) / 1000));
  lastFrameTs = nowTs;

  const snap = gameState.getSnapshot();
  if (!currentRoomId || !snap || snap.phase === 'lobby') {
    scene.renderMenuBackground(dt);
  } else {
    const sampled = input.sample(dt);
    const outbound = gameState.stepFrame(dt, sampled);
    if (outbound) {
      net.sendInput(outbound);
    }
    const renderSnap = gameState.getSnapshot();
    if (renderSnap) {
      scene.renderMatch(renderSnap, gameState.getControlledPlayerId(), dt);
      updateHud(renderSnap, sampled.charging, sampled.chargeRatio);
    }
  }

  window.requestAnimationFrame(frameLoop);
}

net.connect();
window.requestAnimationFrame(frameLoop);
