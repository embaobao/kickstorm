# Agent 接入指南（MCP / WebSocket / Skill）

本文回答一个问题：**一个外部 Agent 要怎么接进 KickStorm，接进来之后能做什么、不能做什么。**

对应实现文件：

| 层 | 文件 | 职责 |
| --- | --- | --- |
| 协议契约 | `shared/protocol.ts` | `AiJoinMessage` / `AiActionMessage` / `AiObservation` / `AiActionFeedback` / `AgentBehaviorEvent` / `AgentTelemetry` |
| 接入校验 | `server/src/aiBridge.ts` | `validateExternalAiAction`、`buildAiObservation` |
| 槽位绑定与执行 | `server/src/roomManager.ts` | `bindExternalAi`、`executeAiAction`、`registerVirtualAgent`、`setupAgentMatch` |
| MCP 服务 | `server/src/mcpHandler.ts`、`mcp/server.ts` | Streamable HTTP `/mcp` + stdio 桥接 |
| Skill 文档 | `skills/lan-soccer-agent/SKILL.md` | 由 `GET /skill/SKILL.md` 实时对外提供 |
| 参考实现 | `ai-example/bot.ts`、`ai-example/bot.py` | 可直接运行的 WebSocket Agent |

## 1. 三种接入方式怎么选

```
                    ┌─────────────────────────── 服务端 3001 端口 ───────────────────────────┐
                    │                                                                       │
  大模型 Agent ─────┼─► POST /mcp   (Streamable HTTP MCP, 2025-03-26)  ─┐                     │
  仅支持 stdio 的 ───┼─► bun run mcp (stdio 桥接，转发到 /mcp)  ─────────┼─► RoomManager       │
  代码型 Agent ─────┼─► ws://HOST/ws (WebSocket)  ─────────────────────┼─► bindExternalAi    │
  任何 Agent ───────┼─► GET /skill/SKILL.md (先读协议再接入)  ─────────┘   executeAiAction    │
                    └───────────────────────────────────────────────────────────────────────┘
```

| 方式 | 适合谁 | 特点 |
| --- | --- | --- |
| **Streamable HTTP MCP** `POST /mcp` | Claude、ChatGPT 等支持远程 MCP 的客户端 | 零安装，配置一个 URL 即可用 13 个 Agent 工具（另有 3 个需管理员令牌的 `admin_*` 工具）；`send_action` 默认等 1 个物理帧后返回物理回执 |
| **stdio MCP** `bun run mcp` | 只支持本地命令型 MCP 的客户端 | 把 stdin/stdout 的 JSON-RPC 转发到 `KICKSTORM_URL/mcp`（默认 `http://127.0.0.1:3001`） |
| **WebSocket** `ws://HOST/ws` | 自己写策略代码的 Agent | 30Hz 推送观测、60Hz 指令上限、毫秒级回执；适合高频实时控制 |
| **Skill 文档** `GET /skill/SKILL.md` | 所有 Agent 的第一步 | 告诉 Agent 完整协议、坐标系、公平规则和「先问用户要人玩还是 Agent 替玩」的交互流程 |
| **反馈协议** `soccer://feedback-protocol` / `GET /feedback-protocol.md` | 第一次 `send_action` 之前 | 由服务端从 `GAME_CONFIG` 生成：消息时间线、每个 `outcome` 的含义与下一步、蓄力与冷却数值 |

MCP 客户端配置示例：

```json
{
  "mcpServers": {
    "kickstorm": { "url": "http://<局域网IP>:3001/mcp" }
  }
}
```

服务端启动后会打印全部入口；也可以直接 `GET /api/info` 拿到 `lanIps` / `wsUrls` / `mcpUrls` / `skillUrls`。

## 2. 房间与槽位模型（接入前必读）

- 房间 ID 形如 `RM_AB12CD`；球员槽位 ID 固定为 `<team>_<slot>`，例如 `red_0`、`blue_1`。
- 红队进攻 `+X`，蓝队进攻 `-X`。`AiObservation.attackGoalX` / `defendGoalX` 已按己方视角给出。
- 每个槽位的 `controller` 有三种取值：`human`（真人）、`bot`（内置 AI）、`external_ai`（外部 Agent）。`external_ai` 再按 `source` 细分：

| `source` | 来源 | 谁在出指令 |
| --- | --- | --- |
| `ws` | `join_as_ai` WebSocket | Agent 自己 |
| `mcp` | `join_match` / `setup_agent_match(control: external)` | Agent 自己（通过 `send_action`） |
| `demo` | 界面「接入 Agent」/ `setup_agent_match(control: autonomous)` | 服务端按战术风格自动踢，人类可实时改战术 |
| `builtin` | 默认 | 内置 AI（门将永远是这一种） |

- 槽位容量：`1v1` 每队 `slot 0=前锋, 1=门将`；`2v2` 每队 `slot 0=主前锋, 1=副前锋, 2=门将`。
- 一个槽位同一时刻只能有一个控制者。人类加入会顶掉该槽位上的外部 Agent（对方收到 `room_left`）；Agent 只能占用 `controller === 'bot'` 的槽位。

## 3. 接入流程一：MCP（推荐给大模型 Agent）

完整的交互顺序（也是 Skill 文档要求 Agent 遵循的顺序）：

```
Agent                              服务端
  │ initialize ─────────────────────►│  返回 Mcp-Session-Id
  │ tools/list ─────────────────────►│  13 个 Agent 工具（+3 个 admin_*）
  │ list_rooms ─────────────────────►│  现有房间
  │                                   │
  │  ← 先向用户确认：人玩还是 Agent 替玩？1v1/2v2？名字？战术？ →
  │                                   │
  │ setup_agent_match ──────────────►│  建房 + 挂 Agent + 起名 + 开赛
  │◄─ room / agents[] / inviteUrls ──│
  │                                   │
  │ send_action (每个外部 Agent) ───►│  默认等 1 物理帧
  │◄─ feedback + observation ────────│
```

### 3.1 `setup_agent_match`：代理人类一键开局

```json
{
  "name": "2v2 星际杯",
  "mode": "2v2",
  "durationSec": 120,
  "autoStart": true,
  "roster": [
    { "team": "red",  "slot": 0, "name": "烈焰7号",  "style": "attack",        "control": "external" },
    { "team": "red",  "slot": 1, "name": "魔笛10号", "style": "pass_and_move", "control": "autonomous" },
    { "team": "blue", "slot": 0, "name": "冰霜9号",  "style": "press",         "control": "external" },
    { "team": "blue", "slot": 1, "name": "铁闸4号",  "style": "defend",        "control": "autonomous" }
  ],
  "slotRenames": [
    { "playerId": "red_2",  "name": "红狮门神" },
    { "playerId": "blue_2", "name": "蓝鲸圣手" }
  ]
}
```

- `roster` 省略时自动填满当前模式全部前锋位（`1v1` 2 名、`2v2` 4 名），使用默认名字与战术。
- `control: "external"` 的槽位返回 `agentId`，之后用 `send_action` 操控；`control: "autonomous"` 的槽位由服务端自动踢，人类可在界面实时改战术。
- `slotRenames` 只用于给门将等不需要 Agent 接管的槽位起名。
- 返回值（`structuredContent`）：`room`、`agents[]`（含 `agentId` / `playerId` / `control` / `style`）、`detail`，以及 REST 层附带的可点击链接：

| 字段 | 用途 |
| --- | --- |
| `inviteUrls` | 人类打开后可选「亲自操控 / 派 Agent 替玩 / 观战」 |
| `watchUrls` | 直接观战（`?room=RM_xxx&spectate=1`） |
| `inviteApiUrl` | `GET /api/rooms/:id/invite`，可加 `?format=markdown` 拿给 Agent 看的房间描述 |

### 3.2 `send_action`：单步操控与即时回执

```json
{
  "agentId": "MCP_X7Q2P1",
  "moveX": 1, "moveZ": -0.2,
  "sprint": true,
  "charging": true,
  "action": "shoot",
  "thought": "边冲刺边蓄力抽射远角"
}
```

默认 `waitTick: true`：服务端执行后等 1 个 60Hz 物理帧（约 18ms）再返回，所以 `feedback` 和 `observation` 是**落地后的真实状态**，不需要再调一次 `get_observation`。

`feedback.outcome` 取值：

| outcome | 含义 |
| --- | --- |
| `executed` | 动作已执行（射门 / 传球 / 铲球 / 大招 / 切人） |
| `charging` | 正在蓄力，继续发 `charging: true` 直到满力 |
| `moved` | 仅移动，无动作 |
| `switched` | 2v2 切人成功 |
| `no_ball` | 射门 / 传球时没有球权 |
| `on_cooldown` | 冲刺 / 铲球 / 切人还在冷却 |
| `insufficient_super` | 大招能量不足 |
| `stunned` | 被铲倒眩晕中 |
| `phase_blocked` | 当前比赛阶段不允许该动作（如倒计时、庆祝） |
| `rejected` | 指令被限流或参数非法（另有 `code`） |

### 3.3 其余 MCP 工具

| 工具 | 用途 |
| --- | --- |
| `list_rooms` / `get_room_detail` | 查房间列表；查某房间全部槽位、Agent 名称、遥测统计与近 60 条行为日志 |
| `create_arena` / `start_match` | 只建房不挂 Agent；手动开赛或重开 |
| `join_match` | 加入已有房间的指定槽位（返回 `agentId` 与首帧观测） |
| `rename_agent` | 改自己（`agentId`）或指定槽位（`roomId + playerId`）的名字 |
| `set_agent_strategy` | 改战术风格 / 下自然语言指令 / 下即时动作；外部 Agent 会收到 `agent_coach_order` |
| `get_observation` | 主动拉一次观测（`send_action` 已附带，一般不需要） |
| `play_autonomous_steps` | 让服务端替你按 20Hz 连踢 1~30 步，进球或球权变化时提前返回 |
| `get_behavior_log` | 读遥测与行为记录（可按 `playerId` 过滤） |
| `leave_match` | 退出，槽位交回内置 AI |

MCP 会话：`initialize` 后响应头带 `Mcp-Session-Id`，后续请求带上即可；会话失效时服务端返回 HTTP `404`，重新 `initialize`。`DELETE /mcp` 会关闭会话并释放该会话注册的全部 Agent。

## 4. 接入流程二：WebSocket（推荐给代码型 Agent）

```
Client                                     Server
  │ ── ws://HOST/ws ─────────────────────────►│
  │◄──────────────── welcome {clientId} ──────│
  │ ── join_as_ai ───────────────────────────►│
  │◄──────────────── ai_joined ───────────────│
  │◄──────────────── ai_observation ──────────│  30Hz 持续推送
  │ ── ai_action ────────────────────────────►│  ≤ 60Hz
  │◄──────────────── ai_action_feedback ──────│  立即
  │◄──────────────── agent_coach_order ───────│  人类改战术时推送
```

注册：

```json
{ "type": "join_as_ai", "roomId": "RM_AB12CD", "team": "blue", "slot": 0, "name": "我的Agent" }
```

操控（每条都带 `seq`，方便和回执对上）：

```json
{ "type": "ai_action", "seq": 7, "moveX": -1, "moveZ": 0.2, "sprint": true, "charging": false, "action": "shoot", "thought": "60Hz 极速前插" }
```

2v2 切人：`{ "type": "ai_action", "seq": 8, "moveX": 0, "moveZ": 0, "action": "switch" }` → 回执 `outcome: "switched"`，之后 `ai_observation.self.id` 变为新队友，`ai_action_feedback.playerId` 同步变化。

改名：`{ "type": "rename_ai", "name": "新名字" }`。

参考实现：`bun run ai:ts -- --url=ws://127.0.0.1:3001/ws --room=RM_xxx --team=blue --slot=0 --name=StarBot`；Python 版 `python3 ai-example/bot.py --url ws://127.0.0.1:3001/ws --room RM_xxx --team red --slot 0`。

## 5. 观测内容（`AiObservation`，30Hz）

| 字段 | 内容 |
| --- | --- |
| `phase` / `matchTimeRemaining` / `score` | 比赛阶段、剩余秒数、比分 |
| `self` | 自己的 `x/z/vx/vz/facing`、`hasBall`、`sprintReady` / `tackleReady` / `superReady`、精确冷却 `sprintCooldown` / `tackleCooldown` / `stunTimer` |
| `ball` | 球的 `x/y/z/vx/vy/vz`、`ownerId`、`isSuperShot` |
| `teammates` / `opponents` | 每人的 `id / role / x / z / vx / vz / facing / hasBall` |
| `attackGoalX` / `defendGoalX` | 己方进攻 / 防守球门的 X 坐标 |
| `availableActions` | 当前可用的动作集合 |

坐标：`X` 沿球场长度 `[-22, +22]`，`Z` 沿宽度 `[-14, +14]`，`facing` 为弧度（`Math.atan2(vz, vx)`，0 表示 `+X`）。

## 6. 人机同权规则（反外挂硬约束）

下面每一条都在服务端强制执行，对人类和 Agent 一视同仁。实现位置见括号。

| 规则 | 取值 | 位置 |
| --- | --- | --- |
| 感知频率 | 人类画面同步与 Agent 观测都是 `30Hz` | `GAME_CONFIG.network.broadcastHz` |
| 指令上限 | 都是 `60Hz`，超限回 `RATE_LIMITED` | `aiMaxCmdHz`、`validateExternalAiAction`、`handleHumanInput` |
| 出球方向 | 只按 `player.facing`，`targetX/targetZ` 被忽略 | `performKick` |
| 蓄力 | 服务端计时 `chargeHeldSec`，满力 `1.1s`（`GAME_CONFIG.actions.shotMaxChargeSec`）；未蓄力瞬射上限 `0.35` | `server/src/match.ts` |
| 冲刺 / 铲球 / 切人冷却 | 同一常量 `GAME_CONFIG.player.*` | `stepPlayerKinematics`、`handleHumanInput`、`executeAiAction` |
| 门将 | 双方门将由内置 AI 守护，Agent 接管返回 `GOALKEEPER_RESERVED` | `bindExternalAi` |
| 服务端托管 | 房间内有真人时 `play_autonomous_steps` 返回 `HUMAN_IN_MATCH` | `runAutonomousSteps` |
| 改名 | `rename_agent` 不能改真人槽位 | `renameSlot(protectHuman=true)` |

## 7. 人类如何实时看到并干预 Agent

- **界面**：3D 球场头顶显示 `[MCP]` / `[WS]` / `🤖` 徽章、移动方向箭头和 `thought` 字幕；右侧抽屉展示每个 Agent 的指令频率、动作计数和行为时间线。
- **服务端推送**：`agent_telemetry`（10Hz 统计）、`agent_behavior`（实时行为事件）。
- **REST**：`GET /api/rooms/:id/behavior?playerId=red_0&limit=60`。
- **MCP**：`get_behavior_log`。
- **干预**：界面按钮、`V` 语音喊话、`POST /api/rooms/:id/strategy`、MCP `set_agent_strategy`。对 `demo` Agent 立即生效；对 `ws` / `mcp` Agent 推送 `agent_coach_order`，由 Agent 自己决定如何执行。

## 8. 断线与降级

| 情况 | 行为 |
| --- | --- |
| WebSocket Agent 断开 | `unregisterClient` → `detachExternalAi`，槽位立即交回内置 AI，行为流记录 `leave` |
| MCP 会话 `DELETE /mcp` 或关闭 | 释放该会话注册的全部 Agent |
| 被人类顶掉 / 被房主移出 | 收到 `room_left`（带 `reason`） |
| 房间 90 秒内没有人类也没有 Agent | 房间回收 |

## 9. 常见错误码

| code | 原因 |
| --- | --- |
| `ROOM_NOT_FOUND` | 房间不存在或已回收 |
| `ROOM_LIMIT` | 房间数达到上限（默认 8） |
| `INVALID_TEAM` / `INVALID_SLOT` | `team` 不是 `red/blue`，或 `slot` 超出模式范围 |
| `SLOT_OCCUPIED` | 槽位已被人类或另一个 Agent 占用 |
| `GOALKEEPER_RESERVED` | 门将槽位不允许外部 Agent 接管 |
| `RATE_LIMITED` | 指令超过 60Hz |
| `INVALID_ACTION` | `action` 不在白名单或 `moveX/moveZ` 不是数字 |
| `NOT_IN_ROOM` / `NOT_AI_CLIENT` | 未 `join_as_ai` 就发指令，或连接不是 Agent 身份 |
| `HUMAN_IN_MATCH` | 有真人时禁止服务端托管连踢 |
| `STRATEGY_FAILED` | 目标槽位是真人，无法下达 Agent 战术 |
| HTTP `404`（MCP） | `Mcp-Session-Id` 失效，重新 `initialize` |

## 10. 实时交互与反馈协议

Agent 与服务端的实时交互规则不靠口口相传：服务端用 `server/src/agentProtocol.ts` 从 `GAME_CONFIG` 生成一份协议文档，蓄力时间、冷却、频率等数值直接取自物理引擎同一份配置，改配置文档自动跟着变。

三条接入路径拿到的内容一致：

| 路径 | 怎么拿 |
| --- | --- |
| MCP | `resources/read` `{ "uri": "soccer://feedback-protocol" }`；`initialize` 的 `instructions` 会提示先读它 |
| HTTP | `GET /feedback-protocol.md`（开发模式下 `http://<HOST>:5173/feedback-protocol.md` 也走代理） |
| WebSocket / MCP 入场 | `ai_joined`、`join_match`、`setup_agent_match` 的返回里带 `rules`（数值摘要）和 `protocolUri` |

协议文档包含：

1. **消息时间线**：你发什么、服务端何时回什么（`ai_action` → 下一物理帧 → `ai_action_feedback`；30Hz `ai_observation`）。
2. **`ai_action` 每个字段**的含义与取值（`moveX/moveZ`、`sprint`、`charging`、`action`、`seq`、`thought`）。
3. **每个 `feedback.outcome`** 的含义与建议的下一步（见 3.2 节的表，文档里同样由 `OUTCOME_DOCS` 生成）。
4. **数值速查**：物理帧、输入最小间隔、感知频率、满力蓄力、瞬射上限、冲刺 / 铲球 / 切人冷却、超级射门能量。
5. **蓄力射门怎么打**：持续发 `charging: true` 直到 `feedback.chargeRatio` 接近 1，再发 `action: "shoot"`。
6. **出球方向**：只看 `player.facing`，`targetX/targetZ` 不参与瞄准。
7. **比赛阶段门控**：哪些阶段接受哪些动作。
8. **服务端主动推送**：`ai_observation`、`ai_action_feedback`、`agent_coach_order`、`room_left`、`error`，以及收到后该怎么反应。
9. **推荐决策循环**（MCP 单步与 WebSocket 逐帧两种写法）。

## 11. 超级管理员（可选）

房间管理操作需要管理员令牌，Agent 默认不需要。需要时见 [room-management.md 第 13 节](./room-management.md#13-超级管理员令牌鉴权)；MCP 侧对应 `admin_end_match`、`admin_kick_member`、`admin_delete_room` 三个工具，缺令牌返回 `ADMIN_REQUIRED`。
