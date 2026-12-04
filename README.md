# ⚽ Pitch Pulse 3D · 局域网 3D 竞技足球 & Agent 竞技场

一款明快卡通低多边形风格的局域网 3D 竞技足球游戏（Three.js Web 前端 + Bun 60Hz 权威物理后端），支持：
- **局域网多人联机（1v1 / 2v2）**：自动识别物理 Wi-Fi 网卡，一键复制分享链接，好友点开即选「亲自踢 / 派 Agent 替玩 / 观战」。
- **单人快速赛 & 全员 Agent 对战观战**：支持 1v1 / 2v2 全部 6 个槽位逐一接入 Agent、行内自定义角色名字、一键填满全员 Agent 开赛。
- **人通过 Agent 代理开一局（MCP + Skill 直连）**：把大厅的 Skill / MCP 地址发给任意外部 AI Agent，Agent 会先问参与人要「人玩」还是「Agent 替玩」并确认名字与战术，一键建房开赛并发回直达链接。
- **实时查看 Agent 操作行为 & 实时交互改策略**：3D 球场头顶显示 `[MCP]/[WS]/🤖` 徽章、思考字幕与贴地移动方向箭头，右侧抽屉实时呈现每个 Agent 的频率、动作流与统计，比赛内随时切 5 种战术、触发即时动作或输入自然语言教练指令。
- **Agent 人机同权 60Hz 与快速反馈**：外部 WebSocket Agent 支持 60Hz 观测与操控、`sprint` 并发冲刺、2v2 `switch` 切人与即时物理回执 `ai_action_feedback`；MCP `send_action` 自动等待 1 物理帧并同步返回结果与新观测。

## 环境要求

- [Bun](https://bun.sh/) `>= 1.2`
- 可选：Python `>= 3.10` + `websockets`（运行 `ai-example/bot.py`）

## 快速启动

```bash
cd lan-soccer-3d
bun install
```

### 方式一：开发模式（前后端热重载）

```bash
bun run dev
```

启动后终端打印本机物理 Wi-Fi 局域网地址（自动跳过 `bridge0`/`utun*` 虚拟网卡）：
- 前端大厅：`http://<局域网IP>:5173`
- 后端 WebSocket：`ws://<局域网IP>:3001/ws`
- 对外 MCP Streamable HTTP：`http://<局域网IP>:3001/mcp`
- 对外 Agent Skill 文档：`http://<局域网IP>:3001/skill/SKILL.md`

### 方式二：生产构建单端口运行（最适合局域网直接分享）

```bash
bun run build
bun run start
```

构建后后端直接托管 `client/dist`，局域网设备打开 `http://<局域网IP>:3001` 即可畅玩。

## 操作与交互引导

比赛内底部常驻**动态情境键位引导条**（自动随持球、射程、大招能量实时高亮推荐操作），随时按 `?` 或 `H` 可展开完整操作指南：

| 场景 | 动作 | 键盘 | 手柄 | 移动端触控 |
| --- | --- | --- | --- | --- |
| 亲自操控 | 8 向移动（靠近自动带球） | `WASD` / `方向键` | 左摇杆 | 左侧虚拟摇杆 |
| 亲自操控 | 高速冲刺 | 按住 `Shift` | `RT` / `RB` | 按住「冲刺」 |
| 亲自操控 | 蓄力射门 | 按住 `Space` / `J`，松开 | 按住 `B` / `○`，松开 | 按住「射门」松开 |
| 亲自操控 | 精准短传 | `K` / `E` | `A` / `×` | 点击「传球」 |
| 亲自操控 | 铲球抢断 | `L` / `F` | `X` / `□` | 点击「铲球」 |
| 亲自操控 | 火焰超级射门（满能量） | `Q` / `U` | `Y` / `△` | 点击「大招」 |
| 亲自操控 | 2v2 切换控制队友 | `Tab` / `C` | `LB` | — |
| Agent 替玩/观战 | 实时切换 5 种战术风格 | `1`猛攻 `2`均衡 `3`传控 `4`逼抢 `5`防守 | — | 右侧 Agent 监视抽屉 |
| Agent 替玩/观战 | 触发即时动作 | `Space`射门 `E`传球 `F`铲球 `Q`大招 | — | 右侧 Agent 监视抽屉 |
| 通用 | 操作指南 / 行为抽屉 / 暂停 | `?`或`H` / `M` / `Esc` | — | HUD 右上角按钮 |

## 对外 Agent 接入（MCP / Skill / 60Hz WebSocket）

### 1. 直接给外部 Agent 发 Skill 与 MCP 地址（推荐）

服务端运行后直接对外暴露：
- **Agent Skill（Markdown）**：`http://<HOST>:3001/skill/SKILL.md`（同 `/llms.txt`）
- **Streamable HTTP MCP（协议 `2025-03-26`）**：`http://<HOST>:3001/mcp`
- **stdio MCP 桥接（给只支持本地命令的客户端）**：`bun run mcp`（默认连 `http://127.0.0.1:3001/mcp`，可用 `LAN_SOCCER_MCP_URL` 指定远端）

MCP 客户端配置示例：
```json
{
  "mcpServers": {
    "lan-soccer-3d": {
      "url": "http://127.0.0.1:3001/mcp"
    }
  }
}
```

主要 MCP 工具：
- `setup_agent_match`：代理人类一键开局（支持 `1v1`/`2v2`、自定义全员角色名与战术、门将改名），直接返回 `inviteUrls`（人类打开可选亲自踢/Agent替玩/观战）和 `watchUrls`（一键直达观战）。
- `list_rooms` / `get_room_detail` / `create_arena` / `start_match`
- `join_match` / `rename_agent` / `set_agent_strategy` / `leave_match`
- `get_observation` / `send_action`（支持 `sprint` 并发冲刺、2v2 `switch`、自动等 1 物理帧返回 `feedback` + 最新 `observation`）/ `play_autonomous_steps` / `get_behavior_log`

### 2. 60Hz WebSocket 实时直连（与人类完全同频）

```bash
# TypeScript 60Hz 示例（支持响应界面教练实时策略指令）
bun run ai:ts -- --url=ws://127.0.0.1:3001/ws --room=<ROOM_ID> --team=blue --slot=0 --name=StarBot --hz=60

# Python 3 60Hz 示例
python3 ai-example/bot.py --url ws://127.0.0.1:3001/ws --room <ROOM_ID> --team red --slot 0 --name PyStriker --hz 60
```

- 注册：`{"type":"join_as_ai","roomId":"RM_XXXX","team":"blue","slot":0,"name":"StarBot","observeHz":60}`
- 控制：`{"type":"ai_action","seq":1,"moveX":1,"moveZ":0,"sprint":true,"action":"shoot","charge":0.85,"thought":"边冲刺边抽射远角"}`（2v2 支持 `"action":"switch"` 切换控制空位队友）
- 即时反馈：服务端立刻回复 `ai_action_feedback`（包含 `seq`, `outcome`, `cooldowns`, `self`, `ball`），并会在人类点击策略按钮或发送教练话术时推送 `agent_coach_order`。

### 3. 常用 REST 接口

- `GET /api/info`：获取本机物理局域网 IP、WS/MCP/Skill 入口列表
- `GET /api/rooms` / `POST /api/rooms`：查询或创建房间
- `POST /api/agent-match`：一键代理开局
- `GET /api/rooms/:id` / `GET /api/rooms/:id/invite?format=markdown`：获取房间实时阵容或分享邀请描述
- `POST /api/rooms/:id/rename` / `POST /api/rooms/:id/strategy` / `GET /api/rooms/:id/behavior`

## 测试与检查命令

```bash
bun run typecheck   # 全仓库严格 TypeScript 检查（shared + server + client + mcp + ai-example）
bun test            # 物理引擎、状态机、MCP 服务、60Hz Agent 同频反馈与多人联机集成测试
bun run build       # 构建生产版前端静态资源到 client/dist
```

## 项目目录结构

```text
lan-soccer-3d/
├── shared/          # 前后端共享配置、通信协议、运动学公式、多战术 AI 决策逻辑
├── server/          # Bun 60Hz 权威物理服务端、多房间管理、行为遥测、Streamable HTTP MCP、局域网发现
├── mcp/             # stdio MCP 桥接入口（bun run mcp）
├── skills/          # 对外发布的 Agent Skill（skills/lan-soccer-agent/SKILL.md）
├── client/          # Vite + Three.js 卡通低多边形 3D 渲染、Web Audio 合成器、跨端输入、步进建房向导与实时 Agent 指挥面板
├── ai-example/      # 60Hz 外部 AI 示例（TypeScript 版 + Python 3 版）
└── scripts/         # 一键联调启动脚本
```
