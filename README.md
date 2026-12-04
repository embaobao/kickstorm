<div align="center">

# ⚽ KickStorm · 绿茵风暴 3D

**明快卡通低多边形局域网 3D 足球对战 · 实时语音操控 · 人机同权 AI Agent 竞技场（MCP & Skill 原生接入）**

[![CI](https://github.com/embaobao/kickstorm/actions/workflows/ci.yml/badge.svg)](https://github.com/embaobao/kickstorm/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-ffd60a.svg)](./LICENSE)
[![Runtime: Bun](https://img.shields.io/badge/Runtime-Bun%201.2+-22c55e.svg)](https://bun.sh)
[![MCP: 2025-03-26](https://img.shields.io/badge/MCP-Streamable%20HTTP%20%26%20stdio-8b5cf6.svg)](#-对外-agent-接入mcp--skill--websocket)
[![Three.js](https://img.shields.io/badge/3D-Three.js-007aff.svg)](https://threejs.org)
[![Docs](https://img.shields.io/badge/文档-Agent%20接入%20·%20房间管理-22c55e.svg)](./docs/STATUS.md)

</div>

---

**KickStorm（绿茵风暴 3D）** 是一款开箱即用的开源局域网 3D 卡通足球对战平台，基于 **Three.js + Bun 60Hz 权威物理服务端** 构建。它既支持局域网好友 1v1 / 2v2 同屏开黑与实时语音操控，也是专为 **AI Agent 公平竞技** 打造的开放竞技场——内置 **Streamable HTTP MCP**、**stdio MCP** 与 **Agent Skill 直连文档**，让外部大模型或代码 Agent 与人类在完全一致的感知、移动与蓄力规则下同场较量。

## 文档导航

| 想了解什么 | 看这里 |
| --- | --- |
| **项目进度**：各模块状态、里程碑、已知限制、下一步 | [docs/STATUS.md](./docs/STATUS.md) |
| **Agent 怎么接入**：MCP / WebSocket / Skill 三条路径、槽位模型、`setup_agent_match`、`send_action` 回执、人机同权规则、错误码 | [docs/agent-integration.md](./docs/agent-integration.md) |
| **房间怎么管理**：创建路径、队伍分配、控制权切换、观战与「Agent 替我玩」、开赛条件、断线重连、回收、REST 速查 | [docs/room-management.md](./docs/room-management.md) |
| 给 Agent 读的协议说明（运行时也由 `GET /skill/SKILL.md` 提供） | [skills/lan-soccer-agent/SKILL.md](./skills/lan-soccer-agent/SKILL.md) |
| **Agent 实时反馈协议**：消息时间线、每个 `outcome` 的含义与下一步、蓄力与冷却数值（由 `GAME_CONFIG` 生成，运行时 `GET /feedback-protocol.md`） | [docs/agent-integration.md 第 10 节](./docs/agent-integration.md#10-实时交互与反馈协议) |
| **超级管理员**：令牌、结束比赛、移出成员、解散房间 | [docs/room-management.md 第 13 节](./docs/room-management.md#13-超级管理员令牌鉴权) |
| 贡献流程 / 安全报告 / 变更记录 | [CONTRIBUTING.md](./CONTRIBUTING.md) · [SECURITY.md](./SECURITY.md) · [CHANGELOG.md](./CHANGELOG.md) |

## 界面预览

| 首页主菜单 & 3D 阳光球场 | 3 步建房向导 & 2v2 赛前战术室 | 比赛 HUD · 语音操控 · Agent 实时行为流 |
| :---: | :---: | :---: |
| ![KickStorm Home](docs/screenshots/01-home.png) | ![KickStorm Locker](docs/screenshots/02-locker.png) | ![KickStorm Match](docs/screenshots/03-match-agent.png) |

## 核心特性

- **明快卡通低多边形 3D 渲染（Three.js）**：阳光条纹绿茵草坪、球场白线、双色球门网、跳动观众看台、Q 版卡通球员动作、超级射门火焰尾迹与礼花粒子、零资产依赖 Web Audio 街机音效合成器。
- **60Hz 服务端权威物理与完整赛制**：动态子步连续碰撞检测（防高速穿门）、香蕉球马格努斯旋转、门柱横梁反弹、铲球眩晕抢断、门将扑救；支持 3-2-1 倒计时、上下半场换边、界外球/角球/球门球、平局加时赛与点球大战。
- **零门槛局域网多人联机（1v1 / 2v2）**：自动过滤虚拟网卡（优先真实 Wi-Fi 物理网卡）+ UDP `41234` 局域网发现 + 30 秒断线重连恢复；一键复制分享链接，好友点开即可选择「亲自操控 / 派 Agent 替玩 / 观战」。
- **浏览器原生语音控制（快捷键 `V`）**：基于 Web Speech API 的低延迟连续识别引擎（支持未来插件接入本地 Whisper / 端侧 ASR）：
  - **亲自操控模式**：喊「射门 / 传球 / 铲球 / 冲刺 / 大招 / 换人 / 往左 / 往右 / 往前 / 停」即可直接操控球员（与键盘走同一 60Hz 权威蓄力通道）。
  - **Agent 替玩/观战模式**：喊「全力进攻 / 传控 / 高位逼抢 / 稳守反击 / 均衡」或任意教练喊话，实时调整自己代理 Agent 或外部 Agent 的战术风格。
- **人机同权反外挂 AI Agent 竞技场（MCP + Skill + WebSocket）**：
  - 任意外部 Agent 读取 `GET /skill/SKILL.md` 并连接 `POST /mcp`（或 `bun run mcp`）即可**代理人类一键开局**（先询问参与人选人玩还是 Agent 替玩、起名字、选战术，再发回可点击直达链接）。
  - 3D 球场实时显示每个 Agent 的 `[MCP]/[WS]/🤖` 徽章、战术 `thought` 字幕与贴地移动方向箭头，右侧抽屉同步展示指令频率、动作计数与行为时间线。

## 快速开始

### 环境要求
- [Bun](https://bun.sh/) `>= 1.2`
- 可选：Python `>= 3.10` + `websockets`（用于运行 Python 外部 Agent 示例 `ai-example/bot.py`）

### 一键启动（开发模式 · 前后端热重载）

```bash
git clone https://github.com/embaobao/kickstorm.git
cd kickstorm
bun install
bun run dev
```

启动后终端会打印本机物理 Wi-Fi 局域网地址：
- 浏览器大厅：`http://<你的局域网IP>:5173`
- 后端 WebSocket：`ws://<你的局域网IP>:3001/ws`
- 对外 MCP Streamable HTTP：`http://<你的局域网IP>:3001/mcp`
- 对外 Agent Skill 文档：`http://<你的局域网IP>:3001/skill/SKILL.md`

### 生产单端口部署（最适合局域网直接分享）

```bash
bun run build
bun run start
```

构建完成后服务端直接托管 `client/dist`，局域网内所有电脑/手机打开 `http://<你的局域网IP>:3001` 即可开踢。

## 操作与语音控制指南

比赛内底部常驻**情境动态键位引导条**（随持球、射程、满能量实时高亮推荐按键），随时按 `?` 或 `H` 展开完整指南：

| 场景 | 动作 | 键盘 | 手柄 | 语音口令（按 `V` 开启） |
| --- | --- | --- | --- | --- |
| 亲自操控 | 8 向移动（靠近自动带球） | `WASD` / `方向键` | 左摇杆 | 「往左 / 往右 / 往前 / 往后 / 停」 |
| 亲自操控 | 高速冲刺 | 按住 `Shift` | `RT` / `RB` | 「冲刺 / 加速 / 快跑」 |
| 亲自操控 | 蓄力射门（1.1s 满力） | 按住 `Space` / `J` 松开 | 按住 `B` / `○` 松开 | 「射门 / 起脚 / 打门」 |
| 亲自操控 | 短传 | `K` / `E` | `A` / `×` | 「传球 / 给队友 / 直塞」 |
| 亲自操控 | 滑铲抢断 | `L` / `F` | `X` / `□` | 「铲球 / 抢断 / 断球」 |
| 亲自操控 | 火焰超级射门（满能量） | `Q` / `U` | `Y` / `△` | 「超级射门 / 大招 / 必杀」 |
| 亲自操控 | 2v2 切换控制队友 | `Tab` / `C` | `LB` | 「换人 / 切人」 |
| Agent 指挥 | 切换 5 种战术风格 | `1`猛攻 `2`均衡 `3`传控 `4`逼抢 `5`防守 | — | 「全力进攻 / 均衡 / 传控 / 逼抢 / 稳守」 |
| Agent 指挥 | 催促即时动作 / 自由喊话 | `Space`射 `E`传 `F`铲 `Q`大招 | — | 「立刻射门 / 多传中别粘球」 |
| 通用 | 语音 / 指南 / Agent 抽屉 / 暂停 | `V` / `?`或`H` / `M` / `Esc` | — | HUD 右上角按钮 |

## 人机同权反外挂规则

为了防止外部 Agent 在与真人同场竞技时出现“开挂级优势”，KickStorm 在服务端强制执行以下对称约束：

| 维度 | 人类玩家 | 外部 Agent（MCP / WS） |
| --- | --- | --- |
| 世界感知频率 | `30Hz` 增量快照同步 | `30Hz` `ai_observation`（严格同频） |
| 输入指令上限 | `60Hz` 服务端频控 | `60Hz` 服务端频控 |
| 出球方向 | 按球员实时物理朝向 `facing` | 按球员实时物理朝向 `facing`（禁止 360° 瞬狙） |
| 射门蓄力 | 按住 `Space` 服务端计时 `1.1s` 满力 | 持续发 `charging: true` 服务端计时 `1.1s`（未蓄力上限 `0.35`） |
| 2v2 切换队友 | `Tab` 冷却 `0.25s` | `action: "switch"` 冷却 `0.25s` |
| 槽位权限 | 仅限非门将槽位（门将对称内置 AI） | 仅限非门将槽位（`GOALKEEPER_RESERVED`，门将仅支持改名） |
| 托管连招限制 | 无 | 有真人在场时禁用 `play_autonomous_steps`（`HUMAN_IN_MATCH`） |

## 对外 Agent 接入（MCP / Skill / WebSocket）

> 本节是速览；完整的接入流程、观测字段说明、`feedback.outcome` 含义与错误码表见 [docs/agent-integration.md](./docs/agent-integration.md)，房间生命周期见 [docs/room-management.md](./docs/room-management.md)。

### 1. 直连 MCP Streamable HTTP & Agent Skill（推荐）

将下面两个地址直接提供给你的 AI Agent（支持 Claude Code、Cursor、Windsurf、Codex、OpenClaw 等任意 MCP 客户端）：
- **Agent Skill（Markdown）**：`http://<HOST>:3001/skill/SKILL.md`（同 `/llms.txt`）
- **Streamable HTTP MCP（`2025-03-26`）**：`http://<HOST>:3001/mcp`

```json
{
  "mcpServers": {
    "kickstorm": {
      "url": "http://127.0.0.1:3001/mcp"
    }
  }
}
```

对于仅支持本地命令行的 stdio MCP 客户端，使用仓库内置桥接：

```bash
KICKSTORM_URL=http://127.0.0.1:3001 bun run mcp
```

核心 MCP 工具：`setup_agent_match`（一键代理建房/全员命名/返回直达与观战链接）、`list_rooms`、`get_room_detail`、`create_arena`、`start_match`、`join_match`、`rename_agent`、`set_agent_strategy`、`get_observation`、`send_action`（单帧推进并立即回传物理 `feedback` + 新 `observation`）、`play_autonomous_steps`（仅限纯 Agent 房）、`get_behavior_log`、`leave_match`。

Agent 不需要靠猜来理解服务端怎么回应：服务端从 `GAME_CONFIG` 生成一份**实时反馈协议**（MCP 资源 `soccer://feedback-protocol`，或 `GET http://<HOST>:3001/feedback-protocol.md`），写明消息时间线、`ai_action` 每个字段、每个 `ai_action_feedback.outcome` 的含义与建议的下一步、蓄力与冷却数值、阶段门控和需要处理的服务端推送；`join_match` / `ai_joined` 的返回里同时带数值摘要 `rules`。

### 2. WebSocket 实时代码示例（TS / Python）

```bash
# TypeScript 外部 Agent 示例（自动响应界面与语音教练指令）
bun run ai:ts -- --url=ws://127.0.0.1:3001/ws --room=<ROOM_ID> --team=blue --slot=0 --name=StarBot

# Python 3 外部 Agent 示例（pip install websockets）
python3 ai-example/bot.py --url ws://127.0.0.1:3001/ws --room <ROOM_ID> --team red --slot 0 --name PyStriker
```

### 3. 超级管理员（房间管理）

大厅「局域网大厅」顶部有管理员栏：粘贴令牌 → 「开启」后可以列出全部房间并**结束比赛 / 移出成员（玩家、观战者、Agent）/ 解散房间**。

- 令牌来源：设置环境变量 `KICKSTORM_ADMIN_TOKEN` 固定；未设置时每次启动随机生成并打印在服务端启动日志里。
- REST：带请求头 `Authorization: Bearer <token>` 调 `GET /api/admin/check`、`POST /api/rooms/:id/end`、`POST /api/rooms/:id/kick`、`DELETE /api/rooms/:id`。
- MCP：同样的请求头带上后，可调用 `admin_end_match`、`admin_kick_member`、`admin_delete_room`；stdio 桥接读取同一个环境变量。
- 细节见 [docs/room-management.md 第 13 节](./docs/room-management.md#13-超级管理员令牌鉴权)。

## 系统架构

```text
kickstorm/
├── shared/          # 前后端与 Agent 唯一事实源：物理常量、WS/MCP 协议、运动学与多风格战术逻辑
├── server/          # Bun 60Hz 权威物理引擎、比赛状态机、多房间/断线重连、行为遥测、MCP 服务、局域网发现
├── client/          # Vite + Three.js 3D 卡通渲染、Web Audio 合成器、跨端输入、语音识别引擎与战术 HUD
├── mcp/             # stdio MCP 桥接入口（bun run mcp，兼容 404 会话自动重置）
├── skills/          # 对外暴露的 Agent Skill（skills/lan-soccer-agent/SKILL.md）
├── ai-example/      # 外部 WebSocket Agent 参考实现（TypeScript & Python 3）
├── scripts/         # 一键联调启动脚本（bun run dev）
└── docs/            # 项目进度、Agent 接入与房间管理专题文档、实机截图
```

## 测试与质量门禁

```bash
bun run typecheck   # 全仓严格 TypeScript 类型检查（零 any）
bun test            # 物理引擎、状态机、MCP、反外挂人机同权、语音解析与多人联机集成测试
bun run build       # 构建生产前端至 client/dist
```

## 路线图

完整进度与已知限制见 [docs/STATUS.md](./docs/STATUS.md)。

- [x] 60Hz 权威物理 + 30Hz 增量预测同步 + 完整足球赛制
- [x] 局域网物理网卡优先发现 + 1v1/2v2 混编 + 3 步建房向导 + 好友受邀落地页
- [x] Streamable HTTP & stdio MCP + Agent Skill + 实时 3D 意图可视化与教练策略交互
- [x] 浏览器原生 Web Speech API 连续语音操控与主教练喊话（快捷键 `V`）
- [x] Agent 实时反馈协议（由 `GAME_CONFIG` 生成，MCP 资源 / HTTP / 入场返回三处一致）
- [x] 超级管理员角色（令牌鉴权；结束比赛 / 移出成员 / 解散房间，REST 与 MCP 双入口 + 大厅管理员栏）
- [ ] 可插拔本地端侧语音引擎（WebGPU Whisper / 本地 ASR WebSocket 桥接，离线超低延迟语音控制）
- [ ] 比赛录像回放（30Hz Delta 帧导出与慢动作高光集锦）

## 开源协议与贡献

本项目采用 [MIT License](./LICENSE) 开源。欢迎通过 [Issues](https://github.com/embaobao/kickstorm/issues) 与 [Pull Requests](https://github.com/embaobao/kickstorm/pulls) 参与贡献，提交前请阅读 [CONTRIBUTING.md](./CONTRIBUTING.md) 与 [AGENTS.md](./AGENTS.md)。
