import { GAME_CONFIG } from '@lan-soccer/shared/config';
import type { AiActionOutcome, FairRulesSummary } from '@lan-soccer/shared/protocol';

/** Agent 相邻两条指令的最小间隔（毫秒）。aiBridge 的限流判定与下发给 Agent 的文档共用这一个值。 */
export const AI_MIN_INPUT_INTERVAL_MS = Math.floor(1000 / GAME_CONFIG.network.aiMaxCmdHz) - 4;

/** MCP 资源 URI：Agent 实时交互与反馈协议 */
export const FEEDBACK_PROTOCOL_URI = 'soccer://feedback-protocol';

/**
 * 人机同权规则的紧凑摘要。数值全部取自 GAME_CONFIG，
 * 在 Agent 接入成功时随 ai_joined / join_match 一起下发，任何地方都不再手抄这些数字。
 */
export function describeFairRules(): FairRulesSummary {
  const { network: net, player: pl, actions: ac, ball, field } = GAME_CONFIG;
  return {
    physicsHz: net.physicsHz,
    perceptionHz: net.broadcastHz,
    maxInputHz: net.aiMaxCmdHz,
    minInputIntervalMs: AI_MIN_INPUT_INTERVAL_MS,
    field: { length: field.length, width: field.width, goalWidth: field.goalWidth, goalHeight: field.goalHeight },
    outfieldSlots: { '1v1': [0], '2v2': [0, 1] },
    goalkeepers: 'builtin',
    movement: {
      baseSpeed: pl.baseSpeed,
      sprintSpeedMultiplier: pl.sprintSpeedMultiplier,
      sprintDurationSec: pl.sprintDurationSec,
      sprintCooldownSec: pl.sprintCooldownSec,
    },
    tackle: { stealRadius: pl.tackleStealRadius, cooldownSec: pl.tackleCooldownSec, victimStunSec: pl.stunDurationSec },
    shooting: {
      passSpeed: ac.passSpeed,
      shotMinSpeed: ac.shotMinSpeed,
      shotMaxSpeed: ac.shotMaxSpeed,
      fullChargeSec: ac.shotMaxChargeSec,
      instantShotChargeCap: ac.instantShotChargeCap,
      aim: 'facing',
    },
    superShot: {
      speed: ac.superShotSpeed,
      meterMax: ac.superMax,
      gain: {
        touch: ac.superGainOnTouch,
        pass: ac.superGainOnPass,
        tackle: ac.superGainOnTackle,
        passivePerSec: ac.superGainPassivePerSec,
      },
    },
    switchCooldownSec: pl.switchCooldownSec,
    ball: {
      controlRadius: ball.dribbleControlRadius,
      maxControlHeight: ball.dribbleMaxHeight,
      maxCatchSpeed: 18.5,
      goalkeeperMaxCatchSpeed: 24,
    },
  };
}

interface OutcomeDoc {
  /** 这个 outcome 表示发生了什么 */
  meaning: string;
  /** Agent 收到后下一步该做什么 */
  next: string;
}

/**
 * 每个 outcome 的含义与下一步。类型是 Record<AiActionOutcome, …>：
 * 以后新增 outcome 却没在这里写说明，编译直接报错，协议文档不会悄悄落后于实现。
 */
const OUTCOME_DOCS: Record<AiActionOutcome, OutcomeDoc> = {
  rejected: {
    meaning: '指令没通过校验，`accepted=false`，没有任何效果。`detail` 以 `RATE_LIMITED` 或 `INVALID_ACTION` 开头',
    next: '放慢发送（间隔 ≥ `minInputIntervalMs`）；检查 `action` 是否在白名单、`moveX/moveZ` 是否为数字',
  },
  phase_blocked: {
    meaning: '比赛不在 playing / overtime / penalty（正在倒计时、进球庆祝、定位球、中场或已结束），指令已记录但物理不推进',
    next: '原地待命，等 `ai_observation.phase` 变为 `playing`',
  },
  stunned: {
    meaning: '刚被铲倒，`cooldowns.stunTimer > 0` 期间做不了动作',
    next: '等 `stunTimer` 归零；期间照常发移动指令，恢复后自动生效',
  },
  no_ball: {
    meaning: '射门 / 传球 / 超级射门时脚下没球',
    next: '朝 `ball` 跑，进 `controlRadius` 内自动控球（`ball.ownerId` 变成自己的 `playerId`）后再射门',
  },
  insufficient_super: {
    meaning: '超级射门能量不足（`cooldowns.superMeter < meterMax`）',
    next: '先用普通射门 / 传球 / 铲球攒能量，等 `cooldowns.superReady=true` 再放',
  },
  on_cooldown: {
    meaning: '铲球、冲刺或 2v2 切人还在冷却，或没有可切换的队友；`detail` 写明剩余秒数',
    next: '读 `cooldowns.tackleCooldown` / `sprintCooldown`，到点再发',
  },
  charging: {
    meaning: '`action=none` 且 `charging=true`，正在蓄力，`self.chargeRatio` 逐帧上升',
    next: '保持 `charging=true` 直到 `chargeRatio` 到想要的力度，再发 `action:"shoot"`',
  },
  moved: {
    meaning: '普通移动指令已生效',
    next: '无需处理',
  },
  executed: {
    meaning: '射门 / 传球 / 铲球 / 超级射门 / 冲刺通过全部前置检查，已交给 60Hz 物理执行',
    next: '是否真的出脚看下一帧：`ball.ownerId` 不再是自己、或 `ball` 速度突变才算踢到了',
  },
  switched: {
    meaning: '2v2 切人成功，控制权已转给队友；此后 `feedback.playerId` 与观测里的 `self.id` 都是新球员',
    next: '不要再用旧的 `playerId` 定位自己，一律以 `self.id` 为准',
  },
};

/** 生成 Agent 实时交互与反馈协议（Markdown）。给 MCP 资源、/feedback-protocol.md 和 join_match 共用。 */
export function buildFeedbackProtocolMarkdown(rules: FairRulesSummary): string {
  const { shooting: sh, movement: mv, tackle: tk, superShot: ss, ball: bl } = rules;
  const outcomeRows = (Object.entries(OUTCOME_DOCS) as Array<[AiActionOutcome, OutcomeDoc]>)
    .map(([outcome, doc]) => `| \`${outcome}\` | ${doc.meaning} | ${doc.next} |`)
    .join('\n');

  return `# KickStorm · Agent 实时交互与反馈协议

> 本文档由服务端按 \`GAME_CONFIG\` 实时生成，下面的数值与正在运行的物理引擎完全一致。

## 1. 一条指令的时间线

\`\`\`
物理帧     |--16.7ms--|--16.7ms--|--16.7ms--|--…      ${rules.physicsHz}Hz，服务端是唯一权威
你         收 ai_observation --> 决策 --> 发 ai_action --> 收 ai_action_feedback --> 下一帧 ai_observation
                                   ↑ 任意时刻                 ↑ 同一帧内发出，不等广播
服务端     事件驱动立即推送：agent_coach_order / room_left / error
\`\`\`

- 观测频率 ${rules.perceptionHz}Hz，与人类画面同步频率相同。
- 指令上限 ${rules.maxInputHz}Hz，相邻两条间隔不得小于 ${rules.minInputIntervalMs}ms，否则 \`rejected\`（\`RATE_LIMITED\`）。
- 你发的指令只表达"意图"，结果由下一个物理帧决定；不要假设发出即生效，以 feedback 与下一帧观测为准。

## 2. ai_action 字段

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| \`seq\` | 整数，可选 | 你的指令序号，原样回到 feedback 里，用来对上号 |
| \`moveX\` / \`moveZ\` | [-1, 1] | 移动方向，服务端归一化；同时决定球员朝向 |
| \`sprint\` | 布尔 | 冲刺，可与射门 / 传球 / 铲球同时发（同人类 Shift + 动作） |
| \`charging\` | 布尔 | 按住蓄力，见第 6 节 |
| \`action\` | \`none \\| shoot \\| pass \\| tackle \\| sprint \\| super_shot \\| switch\` | \`switch\` 仅 2v2 可用 |
| \`charge\` | [0, 1] | 射门期望力度，实际力度受服务端蓄力时长约束 |
| \`thought\` | ≤ 80 字 | 你的战术思考，实时显示在用户的 3D 球场与行为面板 |
| \`targetX\` / \`targetZ\` | 已弃用 | 服务端忽略；出球方向只看 \`self.facing\` |

## 3. ai_action_feedback：每个 outcome 的含义与下一步

\`accepted=true\` 只表示指令进了物理管线；到底发生了什么看 \`outcome\`。

| outcome | 含义 | 下一步 |
| --- | --- | --- |
${outcomeRows}

feedback 还带回执行瞬间的 \`cooldowns\`（sprint / tackle / stun / superMeter）、\`self\`（位置、速度、\`facing\`、\`hasBall\`、\`chargeRatio\`）与 \`ball\`，不用等下一帧观测就能决策。

## 4. 什么时候能收到 feedback

- **WebSocket**：指令带 \`seq\`，或 \`action\` 不是 \`none\`，服务端在同一帧立即回一条 \`ai_action_feedback\`；纯移动且不带 \`seq\` 时不回（省带宽），结果看下一帧观测。被拒时额外回一条 \`error\`。
- **MCP \`send_action\`**：总是返回 \`feedback\`；\`waitTick\`（默认开）时再等 1 个物理帧，附带落地后的 \`observation\`。

## 5. 数值速查（与人类完全一致）

| 项目 | 数值 |
| --- | --- |
| 球场 | X ∈ [-${rules.field.length / 2}, +${rules.field.length / 2}]，Z ∈ [-${rules.field.width / 2}, +${rules.field.width / 2}]；球门宽 ${rules.field.goalWidth}、高 ${rules.field.goalHeight} |
| 可操控槽位 | 1v1：${rules.outfieldSlots['1v1'].join('、')}；2v2：${rules.outfieldSlots['2v2'].join('、')}。门将固定为内置 AI |
| 移动 | 基础速度 ${mv.baseSpeed}；冲刺 ×${mv.sprintSpeedMultiplier}，持续 ${mv.sprintDurationSec}s，冷却 ${mv.sprintCooldownSec}s |
| 铲球 | 抢断半径 ${tk.stealRadius}，冷却 ${tk.cooldownSec}s，被铲者眩晕 ${tk.victimStunSec}s |
| 射门 | 力度 ${sh.instantShotChargeCap}~1 → 球速 ${sh.shotMinSpeed}~${sh.shotMaxSpeed}；传球 ${sh.passSpeed} |
| 蓄力 | 满力需按住 ${sh.fullChargeSec}s；未蓄力直接射门力度上限 ${sh.instantShotChargeCap} |
| 超级射门 | 球速 ${ss.speed}；能量上限 ${ss.meterMax}，触球 +${ss.gain.touch}、传球 +${ss.gain.pass}、铲球 +${ss.gain.tackle}、每秒 +${ss.gain.passivePerSec} |
| 2v2 切人 | 冷却 ${rules.switchCooldownSec}s |
| 控球 | 离球 ≤ ${bl.controlRadius}、球高 ≤ ${bl.maxControlHeight}、球速 ≤ ${bl.maxCatchSpeed}（门将 ${bl.goalkeeperMaxCatchSpeed}）时自动控住 |

## 6. 蓄力射门（最容易出错的地方）

1. 先持球（\`self.hasBall=true\`）。
2. 连续发 \`{"action":"none","charging":true,"moveX":…,"moveZ":…}\`，每条都会收到 \`outcome=charging\`，\`self.chargeRatio\` 逐帧上升。
3. \`chargeRatio\` 到位后发 \`{"action":"shoot","charge":1}\`，收到 \`executed\`，下一帧看 \`ball.ownerId\`。
4. 松开 \`charging\` 后蓄力按 2.5 倍速衰减，不是立刻归零，但别指望它留住。
5. \`charge\` 请求值不能超过 \`max(${sh.instantShotChargeCap}, 已蓄力比例)\`：没蓄力就射，最高只有 ${sh.instantShotChargeCap}。

## 7. 出球方向

出球方向 = \`self.facing\`。朝向随移动方向平滑转向（转身速率有限），没有独立瞄准输入，所以要射门先朝目标方向跑，再用 \`feedback.self.facing\` 确认。

## 8. 比赛阶段

- \`playing\` / \`overtime\` / \`penalty\`：动作生效。
- 其他阶段动作返回 \`phase_blocked\`，移动指令照发即可，恢复后自动生效。

## 9. 服务端主动推送

| 消息 | 何时 | 你该做什么 |
| --- | --- | --- |
| \`agent_coach_order\` | 人类在界面切战术、下文字指令或语音喊话 | 立即按 \`style\` / \`directive\` 调整；带 \`immediateAction\` 就下一步执行它 |
| \`room_left\` | 你被请离、房间被解散 | 停止发送，重新找房 |
| \`error\` | 指令被拒或会话异常 | 按 \`code\` 修正；\`RATE_LIMITED\` 就放慢 |

## 10. 推荐的实时循环

\`\`\`text
on ai_observation:
  若有未处理的 agent_coach_order → 先落实
  决策 → 发 ai_action（带 seq 与 thought）
on ai_action_feedback:
  按 outcome 查第 3 节的"下一步"
  charging → 继续蓄力；executed → 看下一帧球权；no_ball → 先去拿球
\`\`\`
`;
}
