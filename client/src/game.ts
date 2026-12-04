import { GAME_CONFIG } from '@lan-soccer/shared/config';
import type {
  BallState,
  GameEvent,
  PlayerInputPayload,
  PlayerState,
  WorldDelta,
  WorldSnapshot,
} from '@lan-soccer/shared/protocol';
import { lerpAngle, stepPlayerKinematics } from '@lan-soccer/shared/physicsMath';
import type { ArcadeAudio } from './audio';
import type { SampledInput } from './input';
import type { SoccerScene } from './scene';

interface PendingCommand {
  seq: number;
  moveX: number;
  moveZ: number;
  sprint: boolean;
  dt: number;
}

export interface HudBannerEvent {
  title: string;
  subtitle: string;
  tone: 'gold' | 'red' | 'blue';
  durationSec: number;
}

/**
 * 前端核心状态同步器：
 * - 接收服务端 30Hz 关键帧与增量更新，还原完整权威世界状态
 * - 对本机主控球员执行本地 60Hz 移动预测 + 服务端 ack 历史重放校正（平滑收敛无瞬移）
 * - 对足球与远端球员执行 60fps 平滑插值，消除 30Hz 网络更新抖动
 * - 统一驱动事件音效、3D 粒子特效与 2D 小地图绘制
 */
export class GameClientState {
  private serverSnapshot: WorldSnapshot | null = null;
  private renderSnapshot: WorldSnapshot | null = null;
  private readonly pendingInputs: PendingCommand[] = [];

  private clientId: string | null = null;
  private controlledPlayerId: string | null = null;
  private inputSeq = 0;
  private sendAccumulator = 0;
  private lastCountdownSec = -1;
  private readonly seenEventIds = new Set<number>();

  private readonly onBanner: (banner: HudBannerEvent) => void;
  private readonly scene: SoccerScene;
  private readonly audio: ArcadeAudio;

  constructor(
    scene: SoccerScene,
    audio: ArcadeAudio,
    onBanner: (banner: HudBannerEvent) => void,
  ) {
    this.scene = scene;
    this.audio = audio;
    this.onBanner = onBanner;
  }

  setIdentity(clientId: string | null, controlledPlayerId: string | null): void {
    this.clientId = clientId;
    this.controlledPlayerId = controlledPlayerId;
  }

  setControlledPlayerId(playerId: string | null): void {
    this.controlledPlayerId = playerId;
    this.pendingInputs.length = 0;
  }

  getControlledPlayerId(): string | null {
    return this.controlledPlayerId;
  }

  getSnapshot(): WorldSnapshot | null {
    return this.renderSnapshot ?? this.serverSnapshot;
  }

  reset(): void {
    this.serverSnapshot = null;
    this.renderSnapshot = null;
    this.pendingInputs.length = 0;
    this.seenEventIds.clear();
    this.lastCountdownSec = -1;
  }

  applySnapshot(snapshot: WorldSnapshot): void {
    this.serverSnapshot = cloneSnapshot(snapshot);
    if (!this.renderSnapshot) {
      this.renderSnapshot = cloneSnapshot(snapshot);
    } else {
      this.syncRenderMetaFromServer();
    }
    this.reconcileLocalPlayer(snapshot.ackSeqs);
    this.processEvents(snapshot.events);
  }

  applyDelta(delta: WorldDelta): void {
    if (!this.serverSnapshot) return;

    this.serverSnapshot.tick = delta.tick;
    this.serverSnapshot.phase = delta.phase;
    this.serverSnapshot.phaseTimer = delta.phaseTimer;
    this.serverSnapshot.matchTimeRemaining = delta.matchTimeRemaining;
    this.serverSnapshot.half = delta.half;
    this.serverSnapshot.score = { ...delta.score };
    this.serverSnapshot.penalty = delta.penalty ? { ...delta.penalty } : null;
    this.serverSnapshot.ackSeqs = { ...delta.ackSeqs };
    this.serverSnapshot.events = delta.events;
    if (delta.ball) {
      Object.assign(this.serverSnapshot.ball, delta.ball);
    }

    for (const patch of delta.players) {
      const target = this.serverSnapshot.players.find((p) => p.id === patch.id);
      if (target) {
        Object.assign(target, patch);
      }
    }

    this.reconcileLocalPlayer(delta.ackSeqs);
    this.syncRenderMetaFromServer();
    this.processEvents(delta.events);
  }

  /** 立即同步非插值的权威比赛元数据与角色归属/名称，避免状态切换或等待室改名滞后一帧。 */
  private syncRenderMetaFromServer(): void {
    const srv = this.serverSnapshot;
    const ren = this.renderSnapshot;
    if (!srv || !ren) return;
    ren.tick = srv.tick;
    ren.serverTime = srv.serverTime;
    ren.phase = srv.phase;
    ren.phaseTimer = srv.phaseTimer;
    ren.matchTimeRemaining = srv.matchTimeRemaining;
    ren.half = srv.half;
    ren.score = { ...srv.score };
    ren.kickoffTeam = srv.kickoffTeam;
    ren.penalty = srv.penalty ? { ...srv.penalty } : null;
    if (ren.players.length !== srv.players.length) {
      ren.players = srv.players.map((p) => ({ ...p }));
    } else {
      for (let i = 0; i < srv.players.length; i++) {
        const sp = srv.players[i];
        const rp = ren.players[i];
        rp.label = sp.label;
        rp.controller = sp.controller;
        rp.ownerId = sp.ownerId;
        rp.role = sp.role;
        rp.team = sp.team;
        rp.slot = sp.slot;
      }
    }
  }

  /**
   * 每帧执行一次：
   * 1. 若处于可操控阶段且本机有控制角色，记录预测输入并在达到发送频率或有动作时返回待发包
   * 2. 平滑插值所有渲染实体（足球、远端球员、本地预测球员）
   */
  stepFrame(dt: number, sampled: SampledInput): PlayerInputPayload | null {
    if (!this.serverSnapshot || !this.renderSnapshot) return null;

    const phase = this.serverSnapshot.phase;

    // 倒计时 3-2-1 声音提示
    if (phase === 'countdown') {
      const sec = Math.ceil(this.serverSnapshot.phaseTimer);
      if (sec !== this.lastCountdownSec && sec > 0 && sec <= 3) {
        this.lastCountdownSec = sec;
        this.audio.playCountdownBeep(false);
        this.onBanner({ title: `${sec}`, subtitle: '准备开球！', tone: 'gold', durationSec: 0.85 });
      }
    } else {
      this.lastCountdownSec = -1;
    }

    // 同步全局状态字段到渲染快照
    this.renderSnapshot.tick = this.serverSnapshot.tick;
    this.renderSnapshot.phase = phase;
    this.renderSnapshot.phaseTimer = this.serverSnapshot.phaseTimer;
    this.renderSnapshot.matchTimeRemaining = this.serverSnapshot.matchTimeRemaining;
    this.renderSnapshot.half = this.serverSnapshot.half;
    this.renderSnapshot.score = { ...this.serverSnapshot.score };
    this.renderSnapshot.penalty = this.serverSnapshot.penalty
      ? { ...this.serverSnapshot.penalty }
      : null;

    // 构造要发往服务端的输入包（30Hz 常规移动 + 瞬时动作立即发送）
    let outbound: PlayerInputPayload | null = null;
    this.sendAccumulator += dt;
    const sendInterval = 1 / 30;
    const hasImmediateAction = sampled.action !== 'none';

    if (
      this.controlledPlayerId &&
      (phase === 'playing' || phase === 'overtime' || phase === 'penalty' || phase === 'countdown')
    ) {
      // 客户端本地即时预测步进（仅在可移动比赛阶段执行）
      const localRender = this.renderSnapshot.players.find(
        (p) => p.id === this.controlledPlayerId,
      );
      if (localRender && (phase === 'playing' || phase === 'overtime')) {
        stepPlayerKinematics(
          localRender,
          { moveX: sampled.moveX, moveZ: sampled.moveZ, sprint: sampled.sprint },
          dt,
        );
      }

      if (hasImmediateAction || this.sendAccumulator >= sendInterval) {
        this.sendAccumulator = 0;
        const seq = ++this.inputSeq;
        outbound = {
          seq,
          moveX: sampled.moveX,
          moveZ: sampled.moveZ,
          sprint: sampled.sprint,
          chargeRatio: sampled.chargeRatio,
          action: sampled.action,
        };
        if (phase === 'playing' || phase === 'overtime') {
          this.pendingInputs.push({
            seq,
            moveX: sampled.moveX,
            moveZ: sampled.moveZ,
            sprint: sampled.sprint,
            dt: sendInterval,
          });
          if (this.pendingInputs.length > 45) {
            this.pendingInputs.splice(0, this.pendingInputs.length - 45);
          }
        }
      }
    }

    // 球体平滑插值（若发生重置瞬移 > 5m 则直接跳转避免穿屏拉丝）
    this.interpolateBall(this.renderSnapshot.ball, this.serverSnapshot.ball, dt);

    // 同步/插值全部球员
    if (this.renderSnapshot.players.length !== this.serverSnapshot.players.length) {
      this.renderSnapshot.players = this.serverSnapshot.players.map((p) => ({ ...p }));
    } else {
      for (const srvP of this.serverSnapshot.players) {
        const renP = this.renderSnapshot.players.find((p) => p.id === srvP.id);
        if (!renP) continue;
        const isLocalActive =
          srvP.id === this.controlledPlayerId &&
          (phase === 'playing' || phase === 'overtime');

        if (isLocalActive) {
          // 权威非位置状态同步 + 位置平滑向预测校正目标收敛
          renP.hasBall = srvP.hasBall;
          renP.superMeter = srvP.superMeter;
          renP.sprintCooldown = srvP.sprintCooldown;
          renP.tackleCooldown = srvP.tackleCooldown;
          renP.stunTimer = srvP.stunTimer;
          renP.anim = srvP.anim;
          renP.label = srvP.label;
          renP.controller = srvP.controller;

          const err = Math.hypot(srvP.x - renP.x, srvP.z - renP.z);
          if (err > 3.5) {
            renP.x = srvP.x;
            renP.z = srvP.z;
          } else {
            const blend = 1 - Math.exp(-12 * dt);
            renP.x += (srvP.x - renP.x) * blend;
            renP.z += (srvP.z - renP.z) * blend;
          }
        } else {
          const dist = Math.hypot(srvP.x - renP.x, srvP.z - renP.z);
          if (dist > 6) {
            Object.assign(renP, srvP);
          } else {
            const alpha = 1 - Math.exp(-18 * dt);
            renP.x += (srvP.x - renP.x) * alpha;
            renP.z += (srvP.z - renP.z) * alpha;
            renP.vx = srvP.vx;
            renP.vz = srvP.vz;
            renP.facing = lerpAngle(renP.facing, srvP.facing, alpha);
            renP.hasBall = srvP.hasBall;
            renP.superMeter = srvP.superMeter;
            renP.sprintTimer = srvP.sprintTimer;
            renP.sprintCooldown = srvP.sprintCooldown;
            renP.tackleTimer = srvP.tackleTimer;
            renP.tackleCooldown = srvP.tackleCooldown;
            renP.stunTimer = srvP.stunTimer;
            renP.anim = srvP.anim;
            renP.label = srvP.label;
            renP.controller = srvP.controller;
          }
        }
      }
    }

    return outbound;
  }

  /** 在右下角 2D Canvas 上绘制战术小地图。 */
  drawMinimap(canvas: HTMLCanvasElement): void {
    const snap = this.renderSnapshot;
    if (!snap) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    const halfL = GAME_CONFIG.field.length * 0.5;
    const halfW = GAME_CONFIG.field.width * 0.5;

    ctx.fillStyle = '#2FB84A';
    ctx.fillRect(0, 0, w, h);

    // 场地中线与中圈
    ctx.strokeStyle = 'rgba(255,255,255,0.75)';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(4, 4, w - 8, h - 8);
    ctx.beginPath();
    ctx.moveTo(w / 2, 4);
    ctx.lineTo(w / 2, h - 4);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(w / 2, h / 2, 16, 0, Math.PI * 2);
    ctx.stroke();

    const mapX = (x: number) => 6 + ((x + halfL) / (halfL * 2)) * (w - 12);
    const mapY = (z: number) => 6 + ((z + halfW) / (halfW * 2)) * (h - 12);

    for (const p of snap.players) {
      const px = mapX(p.x);
      const py = mapY(p.z);
      ctx.beginPath();
      ctx.arc(px, py, p.id === this.controlledPlayerId ? 5.2 : 4, 0, Math.PI * 2);
      ctx.fillStyle = p.team === 'red' ? '#FF3B30' : '#007AFF';
      ctx.fill();
      ctx.lineWidth = p.id === this.controlledPlayerId ? 2 : 1;
      ctx.strokeStyle = p.id === this.controlledPlayerId ? '#FFD60A' : '#1B2541';
      ctx.stroke();
    }

    // 足球白点
    ctx.beginPath();
    ctx.arc(mapX(snap.ball.x), mapY(snap.ball.z), 3.4, 0, Math.PI * 2);
    ctx.fillStyle = snap.ball.isSuperShot ? '#FFD60A' : '#FFFFFF';
    ctx.fill();
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = '#1B2541';
    ctx.stroke();
  }

  private reconcileLocalPlayer(ackSeqs: Record<string, number>): void {
    if (!this.clientId || !this.controlledPlayerId || !this.serverSnapshot) return;
    const ackSeq = ackSeqs[this.clientId] ?? 0;
    while (this.pendingInputs.length > 0 && this.pendingInputs[0].seq <= ackSeq) {
      this.pendingInputs.shift();
    }

    const srvPlayer = this.serverSnapshot.players.find(
      (p) => p.id === this.controlledPlayerId,
    );
    if (!srvPlayer) return;

    // 在服务端权威状态副本上重放未确认的预测指令，将重放结果作为权威平滑锚点
    const predicted: PlayerState = { ...srvPlayer };
    for (const cmd of this.pendingInputs) {
      stepPlayerKinematics(
        predicted,
        { moveX: cmd.moveX, moveZ: cmd.moveZ, sprint: cmd.sprint },
        cmd.dt,
      );
    }
    srvPlayer.x = predicted.x;
    srvPlayer.z = predicted.z;
    srvPlayer.vx = predicted.vx;
    srvPlayer.vz = predicted.vz;
  }

  private interpolateBall(ren: BallState, srv: BallState, dt: number): void {
    const dist = Math.hypot(srv.x - ren.x, srv.y - ren.y, srv.z - ren.z);
    if (dist > 6.5) {
      Object.assign(ren, srv);
      return;
    }
    const alpha = 1 - Math.exp(-24 * dt);
    ren.x += (srv.x - ren.x) * alpha;
    ren.y += (srv.y - ren.y) * alpha;
    ren.z += (srv.z - ren.z) * alpha;
    ren.vx = srv.vx;
    ren.vy = srv.vy;
    ren.vz = srv.vz;
    ren.spinY = srv.spinY;
    ren.ownerId = srv.ownerId;
    ren.isSuperShot = srv.isSuperShot;
  }

  private processEvents(events: GameEvent[]): void {
    for (const ev of events) {
      if (this.seenEventIds.has(ev.id)) continue;
      this.seenEventIds.add(ev.id);
      if (this.seenEventIds.size > 120) {
        const first = this.seenEventIds.values().next().value;
        if (first !== undefined) this.seenEventIds.delete(first);
      }

      const msg = ev.message ?? '';
      switch (ev.type) {
        case 'goal':
          this.audio.playGoalFanfare();
          this.scene.triggerGoalCelebration(
            ev.x ?? (ev.team === 'red' ? 21 : -21),
            ev.z ?? 0,
            ev.team ?? 'red',
          );
          this.onBanner({
            title: 'GOAL!!',
            subtitle: msg || '精彩破门！',
            tone: ev.team === 'blue' ? 'blue' : 'red',
            durationSec: 2.5,
          });
          break;
        case 'super_shot':
          this.audio.playSuperShot();
          this.scene.triggerKickBurst(ev.x ?? 0, 0.8, ev.z ?? 0, true);
          this.onBanner({
            title: '🔥 超级射门！',
            subtitle: msg || '必杀火焰轰门！',
            tone: 'gold',
            durationSec: 1.5,
          });
          break;
        case 'kick':
        case 'pass':
          this.audio.playKick(ev.type === 'pass' ? 0.55 : 0.78);
          this.scene.triggerKickBurst(ev.x ?? 0, 0.5, ev.z ?? 0, false);
          break;
        case 'tackle':
        case 'steal':
          this.audio.playTackle();
          this.scene.triggerTackleDust(ev.x ?? 0, ev.z ?? 0);
          break;
        case 'post_hit':
          this.audio.playPostHit();
          this.scene.triggerShake(0.32, 0.2);
          break;
        case 'whistle':
          this.audio.playWhistle();
          if (msg.includes('开球')) {
            this.audio.playCountdownBeep(true);
            this.onBanner({ title: 'GO!', subtitle: msg, tone: 'gold', durationSec: 1.1 });
          }
          break;
        case 'halftime':
        case 'overtime':
        case 'penalty_start':
        case 'penalty_result':
        case 'corner':
        case 'goal_kick':
        case 'out_of_bounds':
          this.audio.playWhistle();
          this.onBanner({
            title:
              ev.type === 'halftime'
                ? '中场休息'
                : ev.type === 'overtime'
                  ? '加时赛！'
                  : ev.type === 'penalty_start'
                    ? '点球大战！'
                    : ev.type === 'penalty_result'
                      ? msg || '点球结果'
                      : ev.type === 'corner'
                        ? '角球'
                        : ev.type === 'goal_kick'
                          ? '球门球'
                          : '界外球',
            subtitle: msg,
            tone: ev.team === 'red' ? 'red' : ev.team === 'blue' ? 'blue' : 'gold',
            durationSec: 1.8,
          });
          break;
        case 'match_end':
          this.audio.playWhistle();
          break;
      }
    }
  }
}

function cloneSnapshot(s: WorldSnapshot): WorldSnapshot {
  return {
    ...s,
    score: { ...s.score },
    penalty: s.penalty ? { ...s.penalty } : null,
    ball: { ...s.ball },
    players: s.players.map((p) => ({ ...p })),
    events: s.events.map((e) => ({ ...e })),
    ackSeqs: { ...s.ackSeqs },
  };
}
