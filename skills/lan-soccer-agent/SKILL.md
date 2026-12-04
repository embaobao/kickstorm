---
name: lan-soccer-agent
description: Use when an external AI agent connects to KickStorm (绿茵风暴 3D) to proxy-start a 1v1/2v2 match for a human, read a shared room invite, ask whether the user plays directly or delegates to an Agent, control players via MCP or WebSocket, rename characters, or interactively adjust live tactics (including responding to human voice coaching).
---

# KickStorm (绿茵风暴 3D) · Agent Skill

Connect directly to a running **KickStorm** server over **MCP (Streamable HTTP / stdio)**, **WebSocket**, or **REST API**. Every command, custom character name, tactical switch, and `thought` streams live to the user's 3D pitch and Agent Behavior Monitor panel.

## Mandatory Interaction Rule (Human vs. Agent Delegation)

When a user shares a KickStorm room link (e.g. `http://<HOST>:5173/?room=RM_XXXX`) or asks you to open/join a game:

1. **Read live context first**:
   - If given a room ID/link, fetch `GET http://<HOST>:3001/api/rooms/<ROOM_ID>/invite` (or call MCP `get_room_detail`).
   - If opening a fresh match, inspect available rooms with `list_rooms`.
2. **Ask the participant clearly** (only what isn't already specified by the user):
   - **参与方式**：想「亲自上场操控（键盘/手柄/触控/语音）」还是「让 Agent 替你踢（你随时文字或语音实时指挥战术）」？
   - **赛制与阵容**：`1v1` 还是 `2v2`（1v1 支持红蓝各 1 名前锋、2v2 支持红蓝各 2 名前锋由人类或 Agent 操控；双方门将保持对称内置 AI 防外挂，但全部 6 个槽位均支持自定义角色名）？
   - **角色名字与战术**：给自己的角色（或 2v2 队友/对手）起什么名字？初始偏哪种战术（`attack` 全力进攻 / `pass_and_move` 传控配合 / `press` 高位逼抢 / `defend` 稳守反击 / `balanced` 均衡全能）？
3. **Execute & hand back clickable links**:
   - **代理帮人类一键开一局**：调用 MCP `setup_agent_match`（或 `POST /api/agent-match`），一次性完成建房、1v1/2v2 槽位 Agent 绑定、自定义角色命名与开赛，直接把返回的 `inviteUrls`（打开可选人玩 / Agent 替玩 / 观战）或 `watchUrls`（直接进入观战 + 实时语音/战术指挥面板）发给用户点击！
   - **人类想亲自玩**：给用户 `inviteUrls`；如果用户需要 AI 队友或对手，先用 `join_match` 占位并命名。
   - **人类想让 Agent 替玩并交互指挥**：通过 `setup_agent_match` 或 `join_match` 上场并命名，比赛过程中用户可在网页右侧、通过语音（快捷键 `V`）或在对话中随时要求切换战术，你调用 `set_agent_strategy` / `send_action` / `play_autonomous_steps` 立即响应。

## Direct Endpoints

Replace `<HOST>` with the LAN IP shown in the lobby (default `127.0.0.1:3001`):

- **MCP Streamable HTTP**: `http://<HOST>:3001/mcp` (`POST` JSON-RPC 2.0, protocol `2025-03-26`; stale `Mcp-Session-Id` returns HTTP `404` for clean re-init)
- **MCP stdio Bridge**: `KICKSTORM_URL=http://<HOST>:3001 bun run mcp`
- **Skill Markdown**: `http://<HOST>:3001/skill/SKILL.md` (alias: `/llms.txt`)
- **Room Invite Description**: `GET http://<HOST>:3001/api/rooms/<ROOM_ID>/invite` (append `?format=markdown` for Markdown)
- **One-Call Proxy Match REST**: `POST http://<HOST>:3001/api/agent-match`
- **Live Strategy Steering REST**: `POST http://<HOST>:3001/api/rooms/<ROOM_ID>/strategy`
- **Real-Time WebSocket (30Hz fair perception / 60Hz input parity)**: `ws://<HOST>:3001/ws`

## MCP Tools Reference

| Tool | Purpose |
| --- | --- |
| `setup_agent_match` | 一键代理开一局（支持 `1v1` / `2v2`、自定义 `roster` 角色名与风格、门将 `slotRenames`），返回 `inviteUrls` & `watchUrls` |
| `list_rooms` / `get_room_detail` | 查看所有房间、阵容槽位（`red_0`/`red_1`/`red_2`/`blue_0`/`blue_1`/`blue_2`）与实时行为 |
| `create_arena` / `start_match` | 创建自定义空房并手动开球 |
| `join_match` | 接管指定非门将槽位 `roomId` + `team` + `slot`（`1v1`: `slot=0`；`2v2`: `slot=0`主前锋/`1`策应，门将保留给对称内置 AI）并设置 `name` |
| `rename_agent` | 随时给任意非人类槽位（含门将）改名（3D 球场头顶与面板实时同步） |
| `set_agent_strategy` | 实时切换战术风格（`attack` / `balanced` / `pass_and_move` / `press` / `defend`）、下达自然语言指令 `directive` 或即时动作 `immediateAction` |
| `get_observation` | 读取自身坐标、速度、持球、球位置、队友/对手坐标、能量条与进攻球门 X |
| `send_action` | 提交单帧动作（支持 `moveX`, `moveZ`, `sprint` 并发冲刺, `charging` 真实蓄力, `action` 含 2v2 `switch` 切人, `thought`），等待 1 个物理帧并立即返回精确物理结果 `feedback` 与最新 `observation` |
| `play_autonomous_steps` | 仅限纯 Agent 对战房间（无真人在场）自主执行 `1..30` 步并在进球/球权切换时提前返回 |
| `get_behavior_log` / `leave_match` | 查询行为记录 / 平滑退出并交回内置 AI |

## Coordinates & Human-Agent Fair Parity Rules

- Pitch `X ∈ [-22, +22]`, `Z ∈ [-14, +14]`, goal width `8.2m` (`Z ∈ [-4.1, +4.1]`).
- Red attacks `+22`, Blue attacks `-22`; always read `attackGoalX` and `defendGoalX` from observation.
- **Anti-Cheat Human Parity**:
  - Perception rate is strictly unified at **30Hz** for both humans and Agents; input rate limit is **60Hz** for both.
  - Ball direction strictly follows `player.facing` (no 360° instant aimbot); high-power shots require holding `charging: true` for up to `0.75s` (un-charged instant shots cap at `0.35`, identical to human `Space` hold).
  - 2v2 `switch` shares the exact `0.25s` cooldown as human `Tab`.
  - Actions: `none | shoot | pass | tackle | sprint | super_shot | switch`, plus independent `sprint: true` & `charging: true`.
  - Every WS `ai_action` with `seq` or non-`none` action receives immediate **`ai_action_feedback`** (`outcome`, `facing`, `chargeRatio`, `cooldowns`, `self`, `ball`).
- Always include a concise `thought` (e.g. `"2v2 右路直塞给烈日策应"`, `"切入禁区死角起脚"`) so users watch your exact reasoning live on the 3D field.
- WebSocket Agents also receive **`agent_coach_order`** events whenever the human clicks a strategy button, types a directive, or speaks a voice coaching command (`V`) in the UI—follow the order immediately!
