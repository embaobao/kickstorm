import type { ActionKind, AgentTacticalStyle } from '@lan-soccer/shared/protocol';

export interface ParsedVoiceCommand {
  raw: string;
  /** 匹配到的即时动作 */
  action?: Exclude<ActionKind, 'none'>;
  /** 匹配到的持续方向向量（归一化前） */
  moveX?: number;
  moveZ?: number;
  /** 停止语音移动 */
  stopMove?: boolean;
  /** 匹配到的冲刺脉冲 */
  sprint?: boolean;
  /** 匹配到的 Agent 战术风格 */
  style?: AgentTacticalStyle;
  /** 用于 UI 字幕展示的简短摘要 */
  summary: string;
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  error: string;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  start: () => void;
  stop: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

/**
 * 纯函数语音指令解析器（同时服务浏览器 Web Speech API 与未来本地 Whisper/端侧 ASR）：
 * - 支持中英文动作词（射门/传球/铲球/冲刺/超级射门/换人）
 * - 支持方向移动指令（往左/往右/往上/往下/停）
 * - 支持教练战术口令（猛攻/传控/逼抢/防守/均衡）
 */
export function parseVoiceCommand(rawText: string, attackDir: 1 | -1 = 1): ParsedVoiceCommand | null {
  const raw = rawText.trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();

  let action: Exclude<ActionKind, 'none'> | undefined;
  let style: AgentTacticalStyle | undefined;
  let moveX: number | undefined;
  let moveZ: number | undefined;
  let stopMove = false;
  let sprint = false;

  // 1. 动作关键词（优先级：大招 > 射门 > 传球 > 铲球 > 换人）
  if (/超级射门|大招|必杀|火焰|super/.test(lower)) {
    action = 'super_shot';
  } else if (/射门|打门|起脚|抽射|爆射|shoot|kick/.test(lower)) {
    action = 'shoot';
  } else if (/传球|传中|给队友|直塞|二过一|pass/.test(lower)) {
    action = 'pass';
  } else if (/铲球|抢断|断球|放铲|上抢|tackle/.test(lower)) {
    action = 'tackle';
  } else if (/换人|切人|切换|switch/.test(lower)) {
    action = 'switch';
  }

  if (/冲刺|加速|快跑|冲啊|sprint|dash/.test(lower)) {
    sprint = true;
  }

  // 2. 战术口令（供 Agent 替玩/观战模式实时切换风格）
  if (/猛攻|全力进攻|压上|全军压上|进攻为主|attack/.test(lower)) {
    style = 'attack';
  } else if (/传控|短传配合|多传球|tiki|pass_and_move/.test(lower)) {
    style = 'pass_and_move';
  } else if (/逼抢|紧逼|高位|压迫|press/.test(lower)) {
    style = 'press';
  } else if (/稳守|防守|退防|回防|大巴|守住|defend/.test(lower)) {
    style = 'defend';
  } else if (/均衡|平衡|正常踢|balanced/.test(lower)) {
    style = 'balanced';
  }

  // 3. 方向移动口令（支持绝对方向与面向球门的前后方向）
  if (/停下|站住|别动|stop/.test(lower)) {
    stopMove = true;
  } else {
    let mx = 0;
    let mz = 0;
    if (/向左|往左|左边|左移|left/.test(lower)) mx -= 1;
    if (/向右|往右|右边|右移|right/.test(lower)) mx += 1;
    if (/向上|往上|上边|上移|up/.test(lower)) mz -= 1;
    if (/向下|往下|下边|下移|down/.test(lower)) mz += 1;
    if (/往前|前插|向前|推进|forward/.test(lower) && mx === 0) mx = attackDir;
    if (/往后|后撤|向后|退后|back/.test(lower) && mx === 0) mx = -attackDir;
    if (mx !== 0 || mz !== 0) {
      moveX = mx;
      moveZ = mz;
    }
  }

  if (!action && !style && !sprint && !stopMove && moveX === undefined && moveZ === undefined) {
    return null;
  }

  const tags: string[] = [];
  if (action === 'super_shot') tags.push('超级射门');
  else if (action === 'shoot') tags.push('射门');
  else if (action === 'pass') tags.push('传球');
  else if (action === 'tackle') tags.push('铲球');
  else if (action === 'switch') tags.push('换人');
  if (sprint) tags.push('冲刺');
  if (stopMove) tags.push('停步');
  if (moveX !== undefined || moveZ !== undefined) tags.push('移动');
  if (style) {
    const styleNames: Record<AgentTacticalStyle, string> = {
      attack: '战术:猛攻',
      balanced: '战术:均衡',
      pass_and_move: '战术:传控',
      press: '战术:逼抢',
      defend: '战术:稳守',
    };
    tags.push(styleNames[style]);
  }

  return {
    raw,
    action,
    moveX,
    moveZ,
    stopMove,
    sprint,
    style,
    summary: tags.join(' + '),
  };
}

export interface VoiceEngineCallbacks {
  getAttackDir: () => 1 | -1;
  onCommand: (cmd: ParsedVoiceCommand) => void;
  onRawDirective: (text: string) => void;
  onStateChange: (listening: boolean, statusText: string) => void;
}

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/**
 * 浏览器原生连续语音控制引擎（零外部依赖，支持低延迟 interim 触发）：
 * - 基于 Web Speech API (zh-CN)，支持后续平滑替换本地 Whisper / 端侧 ASR 源
 * - 内置 650ms 指令去重防连发，且断流自动续连
 */
export class VoiceCommandEngine {
  private recognition: SpeechRecognitionLike | null = null;
  private listening = false;
  private wantListening = false;
  private lastSig = '';
  private lastSigAt = 0;

  constructor(private readonly cb: VoiceEngineCallbacks) {}

  isSupported(): boolean {
    return getSpeechRecognitionCtor() !== null;
  }

  isListening(): boolean {
    return this.listening;
  }

  toggle(): boolean {
    if (this.wantListening) {
      this.stop();
      return false;
    }
    return this.start();
  }

  start(): boolean {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      this.cb.onStateChange(false, '当前浏览器不支持 Web Speech 语音识别（建议 Chrome / Edge / Safari）');
      return false;
    }
    if (this.wantListening) return true;
    this.wantListening = true;

    const rec = new Ctor();
    rec.lang = 'zh-CN';
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onstart = () => {
      this.listening = true;
      this.cb.onStateChange(true, '语音监听中：直接喊「射门 / 传球 / 铲球 / 冲刺 / 猛攻 / 传控」');
    };

    rec.onerror = (ev) => {
      if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
        this.wantListening = false;
        this.listening = false;
        this.cb.onStateChange(false, '麦克风权限被拒绝，请在浏览器地址栏允许麦克风访问');
        return;
      }
      if (ev.error !== 'no-speech' && ev.error !== 'aborted') {
        this.cb.onStateChange(this.listening, `语音识别波动 (${ev.error})，正在保持监听...`);
      }
    };

    rec.onend = () => {
      this.listening = false;
      if (this.wantListening) {
        // 浏览器单段超时自动续连，保持整场比赛免手动重启
        window.setTimeout(() => {
          if (this.wantListening) {
            try {
              rec.start();
            } catch {
              this.wantListening = false;
              this.cb.onStateChange(false, '语音监听已停止');
            }
          }
        }, 180);
      } else {
        this.cb.onStateChange(false, '语音控制已关闭');
      }
    };

    rec.onresult = (ev) => {
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i];
        const transcript = res?.[0]?.transcript?.trim() ?? '';
        if (!transcript) continue;
        this.handleTranscript(transcript, res.isFinal);
      }
    };

    this.recognition = rec;
    try {
      rec.start();
      return true;
    } catch {
      this.wantListening = false;
      this.cb.onStateChange(false, '无法启动麦克风语音识别');
      return false;
    }
  }

  stop(): void {
    this.wantListening = false;
    this.listening = false;
    if (this.recognition) {
      try {
        this.recognition.stop();
      } catch {
        // ignore
      }
      this.recognition = null;
    }
    this.cb.onStateChange(false, '语音控制已关闭');
  }

  /** 供自动化测试或未来外部 ASR（如本地 Whisper）直接注入识别文本。 */
  simulateTranscript(text: string, isFinal = true): void {
    this.handleTranscript(text, isFinal);
  }

  private handleTranscript(transcript: string, isFinal: boolean): void {
    const parsed = parseVoiceCommand(transcript, this.cb.getAttackDir());
    const now = performance.now();

    if (parsed) {
      const sig = `${parsed.action ?? ''}|${parsed.style ?? ''}|${parsed.moveX ?? ''}|${parsed.moveZ ?? ''}|${parsed.sprint ? 1 : 0}|${parsed.stopMove ? 1 : 0}`;
      // 650ms 内去重，既保证 interim 低延迟触发又防止同一句话重复触发两次
      if (sig === this.lastSig && now - this.lastSigAt < 650) return;
      this.lastSig = sig;
      this.lastSigAt = now;
      this.cb.onCommand(parsed);
      return;
    }

    if (isFinal && transcript.length >= 2) {
      this.cb.onRawDirective(transcript);
    }
  }
}
