import { GAME_CONFIG } from '@lan-soccer/shared/config';
import type { PlayerInputPayload } from '@lan-soccer/shared/protocol';
import { sanitizeAxisPair } from '@lan-soccer/shared/physicsMath';

type PlayerAction = PlayerInputPayload['action'];

export interface SampledInput {
  moveX: number;
  moveZ: number;
  sprint: boolean;
  charging: boolean;
  chargeRatio: number;
  action: PlayerAction;
}

/**
 * 统一跨端输入控制器：整合键盘（WASD / 方向键）、手柄（Gamepad API）与移动端触控摇杆。
 * 负责蓄力射门计时并在松手瞬间吐出一次性动作指令。
 */
export class InputController {
  private readonly keysDown = new Set<string>();
  private pendingAction: PlayerAction = 'none';
  private pendingCharge = 0;

  private shootHeldKey = false;
  private shootHeldTouch = false;
  private shootHeldPad = false;
  private chargeElapsed = 0;

  private touchMoveX = 0;
  private touchMoveZ = 0;
  private touchSprint = false;
  private prevPadButtons: boolean[] = [];

  // 语音控制注入状态（与键盘/触控走同一 60Hz 权威物理通路，自动衰减防卡键）
  private voiceMoveX = 0;
  private voiceMoveZ = 0;
  private voiceMoveTimer = 0;
  private voiceSprintTimer = 0;
  private voiceChargeTimer = 0;
  private voicePendingShoot = false;

  private onPauseCallback: (() => void) | null = null;
  private onAnyInteract: (() => void) | null = null;

  constructor(options?: { onPause?: () => void; onInteract?: () => void }) {
    this.onPauseCallback = options?.onPause ?? null;
    this.onAnyInteract = options?.onInteract ?? null;
    this.bindKeyboard();
    this.bindTouch();
  }

  setEnabled(_enabled: boolean): void {
    // 始终保持监听，在菜单打字时通过 activeElement 自动过滤
  }

  /** 注入语音动作或持续方向移动（走与人类键盘完全一致的蓄力与物理通道）。 */
  injectVoiceCommand(opts: {
    moveX?: number;
    moveZ?: number;
    holdSec?: number;
    stopMove?: boolean;
    sprint?: boolean;
    action?: PlayerAction;
  }): void {
    this.onAnyInteract?.();
    if (opts.stopMove) {
      this.voiceMoveX = 0;
      this.voiceMoveZ = 0;
      this.voiceMoveTimer = 0;
    } else if (opts.moveX !== undefined || opts.moveZ !== undefined) {
      this.voiceMoveX = opts.moveX ?? 0;
      this.voiceMoveZ = opts.moveZ ?? 0;
      this.voiceMoveTimer = Math.max(0.4, opts.holdSec ?? 1.4);
    }
    if (opts.sprint) {
      this.voiceSprintTimer = 0.85;
    }
    if (opts.action && opts.action !== 'none') {
      if (opts.action === 'shoot') {
        // 模拟真实按住 0.32s 蓄力后松手射门，既灵敏又严格遵守服务端蓄力校验
        this.voiceChargeTimer = 0.32;
        this.voicePendingShoot = true;
        this.chargeElapsed = 0;
      } else {
        this.pendingAction = opts.action;
      }
    }
  }

  sample(dt: number): SampledInput {
    this.pollGamepad();

    // 更新语音脉冲计时器
    if (this.voiceMoveTimer > 0) {
      this.voiceMoveTimer = Math.max(0, this.voiceMoveTimer - dt);
      if (this.voiceMoveTimer === 0) {
        this.voiceMoveX = 0;
        this.voiceMoveZ = 0;
      }
    }
    if (this.voiceSprintTimer > 0) {
      this.voiceSprintTimer = Math.max(0, this.voiceSprintTimer - dt);
    }
    let voiceCharging = false;
    if (this.voiceChargeTimer > 0) {
      voiceCharging = true;
      this.voiceChargeTimer = Math.max(0, this.voiceChargeTimer - dt);
      if (this.voiceChargeTimer === 0 && this.voicePendingShoot) {
        this.voicePendingShoot = false;
        this.releaseShoot();
      }
    }

    // 1. 合并键盘 + 触控 + 手柄方向输入
    let rawX = this.touchMoveX + this.voiceMoveX;
    let rawZ = this.touchMoveZ + this.voiceMoveZ;
    if (this.keysDown.has('KeyA') || this.keysDown.has('ArrowLeft')) rawX -= 1;
    if (this.keysDown.has('KeyD') || this.keysDown.has('ArrowRight')) rawX += 1;
    if (this.keysDown.has('KeyW') || this.keysDown.has('ArrowUp')) rawZ -= 1;
    if (this.keysDown.has('KeyS') || this.keysDown.has('ArrowDown')) rawZ += 1;

    const pad = this.readPrimaryGamepad();
    if (pad) {
      const lx = Math.abs(pad.axes[0] ?? 0) > 0.18 ? (pad.axes[0] ?? 0) : 0;
      const lz = Math.abs(pad.axes[1] ?? 0) > 0.18 ? (pad.axes[1] ?? 0) : 0;
      rawX += lx;
      rawZ += lz;
    }

    const { x: moveX, z: moveZ } = sanitizeAxisPair(rawX, rawZ);
    const sprint =
      this.keysDown.has('ShiftLeft') ||
      this.keysDown.has('ShiftRight') ||
      this.touchSprint ||
      this.voiceSprintTimer > 0 ||
      Boolean(pad?.buttons[7]?.pressed || pad?.buttons[5]?.pressed);

    // 2. 射门蓄力更新
    const isCharging =
      this.shootHeldKey || this.shootHeldTouch || this.shootHeldPad || voiceCharging;
    if (isCharging) {
      this.chargeElapsed = Math.min(
        GAME_CONFIG.actions.shotMaxChargeSec,
        this.chargeElapsed + dt,
      );
    }
    const chargeRatio = isCharging
      ? Math.min(1, this.chargeElapsed / GAME_CONFIG.actions.shotMaxChargeSec)
      : this.pendingCharge;

    // 3. 取出一次性动作（松开射门 / 传球 / 铲球 / 超级射门 / 切人）
    const action = this.pendingAction;
    const outCharge = action === 'shoot' ? this.pendingCharge : chargeRatio;
    this.pendingAction = 'none';
    this.pendingCharge = 0;

    return {
      moveX,
      moveZ,
      sprint,
      charging: isCharging,
      chargeRatio: outCharge,
      action,
    };
  }

  private isTypingInField(): boolean {
    const el = document.activeElement;
    return (
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      el instanceof HTMLSelectElement
    );
  }

  private bindKeyboard(): void {
    window.addEventListener('keydown', (e) => {
      this.onAnyInteract?.();
      if (this.isTypingInField()) return;

      if (
        ['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab'].includes(e.code)
      ) {
        e.preventDefault();
      }
      if (e.repeat) return;

      this.keysDown.add(e.code);

      if (e.code === 'Space' || e.code === 'KeyJ') {
        this.shootHeldKey = true;
        this.chargeElapsed = 0;
      } else if (e.code === 'KeyK' || e.code === 'KeyE') {
        this.pendingAction = 'pass';
      } else if (e.code === 'KeyL' || e.code === 'KeyF') {
        this.pendingAction = 'tackle';
      } else if (e.code === 'KeyQ' || e.code === 'KeyU') {
        this.pendingAction = 'super_shot';
      } else if (e.code === 'Tab' || e.code === 'KeyC') {
        this.pendingAction = 'switch';
      } else if (e.code === 'Escape' || e.code === 'KeyP') {
        this.onPauseCallback?.();
      }
    });

    window.addEventListener('keyup', (e) => {
      this.keysDown.delete(e.code);
      if ((e.code === 'Space' || e.code === 'KeyJ') && this.shootHeldKey) {
        this.shootHeldKey = false;
        this.releaseShoot();
      }
    });

    window.addEventListener('blur', () => {
      this.keysDown.clear();
      this.shootHeldKey = false;
      this.chargeElapsed = 0;
    });
  }

  private bindTouch(): void {
    const isCoarse = window.matchMedia?.('(pointer: coarse)').matches;
    const container = document.getElementById('touch-controls');
    if (isCoarse && container) {
      container.classList.remove('hidden');
    }

    const base = document.getElementById('touch-joystick-base');
    const knob = document.getElementById('touch-joystick-knob');
    if (base && knob) {
      let activeTouchId: number | null = null;
      const maxDist = 42;

      const updateStick = (clientX: number, clientY: number) => {
        const rect = base.getBoundingClientRect();
        const cx = rect.left + rect.width * 0.5;
        const cy = rect.top + rect.height * 0.5;
        let dx = clientX - cx;
        let dy = clientY - cy;
        const dist = Math.hypot(dx, dy);
        if (dist > maxDist) {
          dx = (dx / dist) * maxDist;
          dy = (dy / dist) * maxDist;
        }
        knob.style.transform = `translate(${dx}px, ${dy}px)`;
        this.touchMoveX = dx / maxDist;
        this.touchMoveZ = dy / maxDist;
      };

      base.addEventListener('pointerdown', (e) => {
        this.onAnyInteract?.();
        activeTouchId = e.pointerId;
        base.setPointerCapture(e.pointerId);
        updateStick(e.clientX, e.clientY);
      });
      base.addEventListener('pointermove', (e) => {
        if (e.pointerId !== activeTouchId) return;
        updateStick(e.clientX, e.clientY);
      });
      const resetStick = (e: PointerEvent) => {
        if (e.pointerId !== activeTouchId) return;
        activeTouchId = null;
        knob.style.transform = 'translate(0px, 0px)';
        this.touchMoveX = 0;
        this.touchMoveZ = 0;
      };
      base.addEventListener('pointerup', resetStick);
      base.addEventListener('pointercancel', resetStick);
    }

    const buttons = document.querySelectorAll<HTMLButtonElement>('#touch-controls [data-action]');
    buttons.forEach((btn) => {
      const act = btn.dataset.action;
      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        this.onAnyInteract?.();
        if (act === 'shoot') {
          this.shootHeldTouch = true;
          this.chargeElapsed = 0;
        } else if (act === 'sprint') {
          this.touchSprint = true;
        } else if (act === 'pass' || act === 'tackle' || act === 'super_shot') {
          this.pendingAction = act;
        }
      });
      const onUp = () => {
        if (act === 'shoot' && this.shootHeldTouch) {
          this.shootHeldTouch = false;
          this.releaseShoot();
        } else if (act === 'sprint') {
          this.touchSprint = false;
        }
      };
      btn.addEventListener('pointerup', onUp);
      btn.addEventListener('pointercancel', onUp);
    });
  }

  private releaseShoot(): void {
    this.pendingCharge = Math.max(
      0.18,
      Math.min(1, this.chargeElapsed / GAME_CONFIG.actions.shotMaxChargeSec),
    );
    this.pendingAction = 'shoot';
    this.chargeElapsed = 0;
  }

  private readPrimaryGamepad(): Gamepad | null {
    const pads = navigator.getGamepads?.();
    if (!pads) return null;
    for (const p of pads) {
      if (p && p.connected) return p;
    }
    return null;
  }

  private pollGamepad(): void {
    const pad = this.readPrimaryGamepad();
    if (!pad) return;
    const pressed = pad.buttons.map((b) => b.pressed);
    const justPressed = (idx: number) => Boolean(pressed[idx] && !this.prevPadButtons[idx]);
    const justReleased = (idx: number) => Boolean(!pressed[idx] && this.prevPadButtons[idx]);

    // A(0)=传球, B(1)=蓄力射门, X(2)=铲球, Y(3)=超级射门, LB(4)=切人
    if (justPressed(0)) this.pendingAction = 'pass';
    if (justPressed(1)) {
      this.shootHeldPad = true;
      this.chargeElapsed = 0;
    }
    if (justReleased(1) && this.shootHeldPad) {
      this.shootHeldPad = false;
      this.releaseShoot();
    }
    if (justPressed(2)) this.pendingAction = 'tackle';
    if (justPressed(3)) this.pendingAction = 'super_shot';
    if (justPressed(4)) this.pendingAction = 'switch';

    this.prevPadButtons = pressed;
  }
}
