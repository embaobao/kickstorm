# 房间管理说明

本文回答：**一个房间从创建到回收经历了什么，人类、观战者、Agent 是怎么被分配和控制权的，断线后会发生什么。**

核心实现在 `server/src/roomManager.ts`（`RoomManager` 类）；协议类型在 `shared/protocol.ts`。所有规则均为服务端权威，客户端只做展示与预测。

## 1. 总览

```
index.ts (Bun.serve)
  ├─ WS /ws ───────────► roomManager.registerClient / handleMessage / unregisterClient
  ├─ POST /mcp ────────► SoccerMcpHandler ──► roomManager.* (无 WebSocket 的虚拟 Agent)
  ├─ /api/rooms… ──────► roomManager.* (REST)
  └─ 60Hz setInterval ─► roomManager.tickAll()
                            ├─ 空房回收
                            ├─ stepDemoAgents (20Hz，demo 类型 Agent 自动踢)
                            ├─ stepMatch (权威物理 + 状态机)
                            ├─ broadcastRoomState + pushExternalAiObservations (30Hz)
                            └─ broadcastTelemetryToRoom (10Hz)
```

一个房间（`Room`）包含：

| 字段 | 内容 |
| --- | --- |
| `roomId` | `RM_` + 6 位随机大写 |
| `config` | `name / mode / durationSec / allowOvertime / allowPenalty / isSinglePlayer` |
| `match` | 权威比赛状态（球员、球、比分、阶段），由 `server/src/match.ts` 驱动 |
| `humans` | `Map<clientId, HumanMember>`，含观战者 |
| `externalAis` | `Map<agentClientId, ExternalAiBinding>`，含 `ws` / `mcp` / `demo` 三种来源 |
| `telemetry` | 行为流环形缓存与统计 |
| `emptySinceMs` | 房间变空的时刻，用于 90 秒回收 |

## 2. 房间配置

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `mode` | `1v1` / `2v2` | 每队前锋数 1 或 2；门将固定 1 名 |
| `durationSec` | 60 ~ 600，默认 120 | `sanitizeRoomConfig` 会钳位 |
| `allowOvertime` / `allowPenalty` | 默认 `true` | 平局时进入加时 / 点球 |
| `isSinglePlayer` | 默认 `false` | 单人房禁止其他人加入，建房即开赛，允许暂停 |
| `name` | 最长 24 字 | 空则自动生成「球场 NNN」 |

房间总数上限 `GAME_CONFIG.network.maxRooms = 8`，超出返回 `ROOM_LIMIT`（REST 为 HTTP 429）。

## 3. 创建房间的四条路径

| 路径 | 入口 | 行为 |
| --- | --- | --- |
| 界面建房 | WS `create_room` | 创建者自动以 `red` 队前锋身份加入；`isSinglePlayer` 时立即开赛 |
| 界面建房 + 代理 | WS `create_room` + `delegateAgent` | 创建者以观战者身份进入，同时在其槽位挂一个 `demo` Agent（`room_joined.delegatedPlayerId` 指向该槽位） |
| 纯 API 建房 | `POST /api/rooms`、MCP `create_arena` | `createHeadlessRoom`，无人类房主，`autoStart` 可选 |
| 代理一键开局 | `POST /api/agent-match`、MCP `setup_agent_match` | 建房 + 按 `roster` 挂 Agent + 起名 + 开赛，返回分享 / 观战链接 |

## 4. 人类加入与队伍分配

`assignHumanToRoom` → `findOpenHumanSlot`，按顺序决定：

1. 优先满足 `preferredTeam`（该队未满）。
2. 否则分配到人少的一队（`redHumans <= blueHumans` 时优先红队）。
3. 两队都满则返回 `null` → `ROOM_FULL`。
4. 候选槽位排除：门将、已被人类占用的槽位、以及**断线重连保护期内**的槽位（`reservedIds`）。
5. 候选里优先 `controller === 'bot'` 的空位，避免 2v2 人机混编时误顶掉已接入的 Agent；只有没有空位时才会顶掉外部 Agent（对方收到 `room_left: 该位置已由人类玩家接管`）。

`maxHumans`：`1v1` 为 2，`2v2` 为 4，单人房为 1。`RoomSummary.humanCount` 只统计在线且非观战者。

## 5. 槽位控制权

| `controller` | 含义 | 谁在出指令 | 名牌 |
| --- | --- | --- | --- |
| `human` | 真人 | `player_input`（60Hz） | 玩家昵称 |
| `bot` | 内置 AI | 服务端 | 默认名（`红1` / `蓝门将`…） |
| `external_ai` + `source: ws` | WebSocket Agent | Agent | Agent 名 |
| `external_ai` + `source: mcp` | MCP 外控 Agent | Agent（`send_action`） | Agent 名 |
| `external_ai` + `source: demo` | 服务端自动踢的演示 Agent | `computeAiDecision` 按 `demoStyle` | Agent 名 |

控制权切换的全部入口：

| 触发 | 切换 |
| --- | --- |
| 人类加入 | `bot` 或 `external_ai` → `human` |
| 人类离房 / 主动转观战 | `human` → `bot`（恢复默认名） |
| 人类比赛中断线 | `human` → `bot`，名牌变为「昵称(托管)」，30 秒内可用 `reconnectToken` 恢复 |
| Agent 接入 | `bot` → `external_ai` |
| Agent 断开 / `leave_match` / 被顶掉 / 被房主移出 | `external_ai` → `bot` |
| 人类 2v2 `switch` | 原槽位 → `bot`，新槽位 → `human`（冷却 `GAME_CONFIG.player.switchCooldownSec`） |

门将槽位永远是 `bot`。

## 6. 观战者与「Agent 替我玩」

- `create_room` / `join_room` 带 `spectator: true`，或进入房间后发 `set_spectator`，即成为观战者（`isSpectator = true`，`controlledPlayerId = null`，`ready = true`）。观战者不占槽位、不计入 `humanCount`。
- 观战者仍能收 `state_snapshot / state_delta / agent_telemetry / agent_behavior`，可以下战术指令（`update_agent_strategy`）。
- `delegateAgent: { name, style }`：建房或加入时直接把本该属于自己的槽位交给一个 `demo` Agent，自己以观战者身份进入。界面入口是「派 Agent 替我玩」。
- 观战者发 `set_spectator: false` 可回到场上，按第 4 节规则分配槽位；没有空位返回 `NO_FREE_SLOT`。

## 7. 开赛条件

| 方式 | 条件 |
| --- | --- |
| 房主点「开始」 | WS `start_match`，`phase` 为 `lobby` 或 `finished` |
| 全员准备 | `set_ready` 后，房间在 `lobby`、所有非观战者都 `ready`、且**非观战人数 ≥ maxHumans** 时自动开赛 |
| 单人房 | 建房即开赛 |
| API | `POST /api/rooms/:id/start`、MCP `start_match`、`setup_agent_match(autoStart)` |
| 重开 | WS `rematch` 或再次 `start_match`（`finished` 阶段） |

人类不足但 Agent 已填满时，需要房主手动开始（`set_ready` 不会自动触发）。

## 8. 比赛阶段与同步频率

```
lobby → countdown → playing ⇄ goal_celebration / set_piece → halftime → playing → overtime → penalty → finished
```

| 频率 | 内容 |
| --- | --- |
| 60Hz | 权威物理 `stepMatch`；人类与 Agent 的指令上限 |
| 30Hz | 向房间内人类广播 `state_delta`，每 30 个广播周期发一次 `state_snapshot` 关键帧；向 Agent 推送 `ai_observation` |
| 20Hz | `demo` Agent 决策 |
| 10Hz | `agent_telemetry` 统计广播 |

`agent_behavior` 与 `agent_coach_order` 是事件驱动，立即推送。

## 9. 断线、重连与回收

```
人类断线
  ├─ 大厅 / 已结束 / 观战者 ──► 立即移出房间
  └─ 比赛中 ──► 槽位交内置 AI 托管，记 disconnectDeadlineMs = now + 30s
        ├─ 30s 内 reconnect(roomId, reconnectToken) ──► 恢复控制权，clientId 迁移到新连接
        └─ 超时 ──► tickAll 中移除该成员

Agent 断开 ──► 立即 detachExternalAi，槽位交回内置 AI

房间变空（无人类且无 Agent）──► 记 emptySinceMs，90s 后 tickAll 回收
人数归零的离房 ──► removeHumanFromRoom 直接删除房间
```

`reconnectToken` 在 `room_joined` 时下发，一人一个，重连后保持不变。重连保护期内该槽位不会被新加入的人类占用。

## 10. 在线管理操作

| 操作 | WS 消息 | REST / MCP |
| --- | --- | --- |
| 改槽位名（含门将） | `rename_slot { playerId, name }` | `POST /api/rooms/:id/rename`；MCP `rename_agent` |
| 改自己 Agent 名 | `rename_ai { name }` | MCP `rename_agent(agentId)` |
| 接入演示 Agent | `spawn_demo_agent { team, slot, name, style }` | `setup_agent_match(control: autonomous)` |
| 一键填满空位 | `fill_demo_agents` | — |
| 移出 Agent | `kick_slot_agent { playerId }` | `leave_match`（Agent 自己退出） |
| 改战术 / 下指令 | `update_agent_strategy { playerId, style?, directive?, immediateAction? }` | `POST /api/rooms/:id/strategy`；MCP `set_agent_strategy` |
| 查房间 | `list_rooms` | `GET /api/rooms`、`GET /api/rooms/:id`、`GET /api/rooms/:id/invite`、`GET /api/rooms/:id/behavior` |

名字最长 18 字；改名实时同步到界面、3D 头顶名牌与行为流（`kind: 'rename'`）。

## 11. REST 速查

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/info` | 端口、局域网 IP、WS / MCP / Skill 入口、房间数 |
| GET | `/api/rooms` | 房间列表 |
| POST | `/api/rooms` | 建无主房间 `{ name, mode, durationSec, allowOvertime, allowPenalty, autoStart }` |
| POST | `/api/agent-match` | 代理一键开局，参数同 MCP `setup_agent_match` |
| GET | `/api/rooms/:id` | `summary / config / members / slots / recentBehavior` |
| GET | `/api/rooms/:id/invite` | JSON；`?format=markdown` 返回给 Agent 看的邀请描述 |
| GET | `/api/rooms/:id/behavior` | `?playerId=red_0&limit=60` |
| POST | `/api/rooms/:id/start` | 开赛 |
| POST | `/api/rooms/:id/rename` | `{ playerId, name }` |
| POST | `/api/rooms/:id/strategy` | `{ playerId, style?, directive?, immediateAction? }` |
| GET | `/api/admin/check` | 校验管理员令牌，请求头 `Authorization: Bearer <token>` |
| POST | `/api/rooms/:id/end` | 管理员：`{ reason }` 强制结束进行中的比赛 |
| POST | `/api/rooms/:id/kick` | 管理员：`{ clientId?, playerId?, reason }` 移出一名成员 |
| DELETE | `/api/rooms/:id` | 管理员：解散房间 |

## 12. 局域网入口与分享链接

- `getLocalLanAddresses()` 过滤回环与 `169.254.*`，优先物理网卡（`en0` 等），把 `bridge*` / `utun*` / `docker*` / `veth*` 等虚拟网卡排到最后。
- UDP `41234` 每 2 秒广播服务信标，收到 `DISCOVER_LAN_SOCCER` 时单播回复；端口被占用时静默降级。
- 分享链接格式：`http://<IP>:5173/?room=RM_xxx`（可选 `&spectate=1` 直接观战）。前端读到 `?room=` 后弹出「亲自操控 / 派 Agent 替玩 / 观战」选择，再发 `join_room`。

## 13. 超级管理员（令牌鉴权）

超级管理员负责整个服务端的房间秩序：结束僵持的比赛、移出捣乱成员、解散废弃房间。实现见 `server/src/adminAuth.ts`（鉴权）、`server/src/roomManager.ts` 的 `endRoomMatch` / `kickRoomMember` / `deleteRoom`，前端是大厅「局域网大厅」顶部的管理员栏（`client/src/adminPanel.ts`）。

**令牌从哪来**

- 设置环境变量 `KICKSTORM_ADMIN_TOKEN` 后令牌固定。
- 未设置时每次启动随机生成一个，打印在服务端启动日志里（`超级管理员令牌（本次启动随机生成…）`）。

**怎么用**

| 入口 | 做法 |
| --- | --- |
| REST | 每个管理请求带请求头 `Authorization: Bearer <token>` |
| MCP（Streamable HTTP） | 调用 `admin_*` 工具的每个 `POST /mcp` 请求都带同样的请求头；只在 `initialize` 时出示一次不够，会话本身不保存管理员身份 |
| MCP（stdio 桥接） | 启动前设置环境变量 `KICKSTORM_ADMIN_TOKEN`，桥接会自动加上请求头 |
| 网页大厅 | 管理员栏粘贴令牌 → 「开启」；令牌只存在当前标签页的 `sessionStorage` |

**能做什么**

| 操作 | 条件 | 效果 |
| --- | --- | --- |
| 结束比赛 | 房间处于进行中阶段 | 保留当前比分，全场收到 `match_end`，房间保留，可重开或解散 |
| 移出成员 | 人类按 `clientId`，外部 Agent 按 `playerId` 或 `clientId` | 被移出者收到 `room_left` 与原因；人类槽位交回内置 AI，Agent 槽位同样交回内置 AI；房间里只剩零人且无 Agent 时房间随即回收 |
| 解散房间 | 房间存在 | 所有人类、观战者、Agent 收到 `room_left` 并请离，重连令牌失效，房间立即删除 |

**返回码**

| 状态 | 含义 |
| --- | --- |
| `200` | 成功，返回 `{ ok: true, message }` |
| `403` `ADMIN_REQUIRED` | 缺少或错误的令牌 |
| `404` `ROOM_NOT_FOUND` / `MEMBER_NOT_FOUND` | 房间或成员不存在 |
| `409` `NO_RUNNING_MATCH` | 比赛不在进行中，无法结束 |
