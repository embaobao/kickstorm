# ⚽ LAN Soccer 3D · 局域网 3D 卡通足球对战

一款任天堂明快卡通低多边形风格的局域网 3D 足球对战游戏（Web 前端 + 权威物理后端），支持**单人对战 AI**、**局域网多人联机（1v1 / 2v2）**以及**外部 AI Agent 通过 WebSocket 接入对战**。

## 特性亮点

- **任天堂明快低多边形 3D 渲染（Three.js）**：高饱和条纹绿茵草坪、完整球场白线、双色球门网、跳动卡通观众看台、Q 版大头球员（动态跑动/铲球/眩晕/进球庆祝）、地面金环指引、超级射门火焰尾迹与礼花粒子、平滑 3/4 广播跟拍镜头。
- **60Hz 服务端权威物理与防作弊**：动态子步连续碰撞检测（防高速穿门）、重力/反弹/草地阻尼/马格努斯香蕉球、门柱横梁真实弹开、带球吸附与铲球抢断、门将扑救；30Hz 增量快照同步 + 客户端本地移动预测与平滑校正。
- **完整足球赛制**：3-2-1 开球倒计时、上下半场换边、进球慢放庆祝、界外球/角球/球门球、可配置时长（2/3/5 分钟）、平局加时赛与点球大战。
- **零资产依赖 Web Audio 街机音效**：内置实时合成踢球声、超级射门号角、双频裁判哨、门柱金属撞击、草地铲球与全场欢呼。
- **局域网发现与断线重连**：启动自动探测局域网 IPv4 并开启 UDP 41234 广播，支持 30 秒内断线自动恢复球员控制权。
- **开放外部 AI WebSocket 接口**：任何语言都可接入指定房间/队伍/槽位参与「人类 vs 外部 AI」或「AI vs AI」对抗，内置 TypeScript 与 Python 3（`websockets`）示例，外部 AI 断线时自动降级为内置 AI 托管。

## 环境要求

- [Bun](https://bun.sh/) `>= 1.2`（开发、测试、构建与服务端运行）
- 可选：Python `>= 3.10` + `websockets`（用于运行 `ai-example/bot.py`）

## 快速启动

```bash
cd lan-soccer-3d
bun install
```

### 方式一：开发模式（推荐，前后端热重载）

```bash
bun run dev
```

启动后终端会打印本机及局域网地址：
- 前端大厅：`http://<你的局域网IP>:5173`（本机 `http://127.0.0.1:5173`）
- 后端 WebSocket：`ws://<你的局域网IP>:3001/ws`

### 方式二：生产构建单端口运行（最适合局域网直接分享）

```bash
bun run build
bun run start
```

构建后后端自动托管前端静态文件，局域网内所有手机/电脑浏览器直接打开 `http://<你的局域网IP>:3001` 即可联机，无需额外代理。

## 操作说明

| 动作 | 键盘 | 手柄（标准布局） | 移动端触控 |
| --- | --- | --- | --- |
| 8 向移动 | `W A S D` 或 `方向键` | 左摇杆 | 左侧虚拟摇杆 |
| 蓄力射门 | 按住 `Space` / `J`，松开发射 | 按住 `B` / `○`，松开发射 | 按住右下「射门」松开 |
| 短传 | `K` / `E` | `A` / `×` | 点击「传球」 |
| 铲球抢断 | `L` / `F` | `X` / `□` | 点击「铲球」 |
| 冲刺加速 | 按住 `Shift` | `RT` / `RB` | 按住「冲刺」 |
| 超级射门（满能） | `Q` / `U` | `Y` / `△` | 点击「大招」 |
| 切换队友（2v2） | `Tab` / `C` | `LB` | — |
| 暂停（单人模式） | `Esc` / `P` | — | 点击右上「暂停」 |

## 外部 AI 接入指南（WebSocket 协议）

服务端 WebSocket 入口为 `ws://<HOST>:3001/ws`，同时提供轻量 REST 接口方便 AI 自动发现房间：
- `GET /api/info`：获取服务端端口、本机局域网 IP 列表与帧率配置
- `GET /api/rooms`：列出当前全部房间 ID 与状态
- `POST /api/rooms`：创建无人类房主的竞技房间（如 `{ "name": "AI Cup", "mode": "1v1", "durationSec": 120, "autoStart": true }`）

### 1. 注册接管槽位（Client → Server）

```json
{
  "type": "join_as_ai",
  "roomId": "RM_AB12CD",
  "team": "blue",
  "slot": 0,
  "name": "MyBot"
}
```

- `team`：`"red"` 或 `"blue"`
- `slot`：`1v1` 模式下 `0=前锋, 1=门将`；`2v2` 模式下 `0=主前锋, 1=副前锋, 2=门将`
- 成功后服务端返回 `{"type":"ai_joined","roomId":"...","playerId":"blue_0","team":"blue","slot":0,"role":"striker","tickRateHz":30}`。

### 2. 接收环境观测（Server → Client，30Hz）

```json
{
  "type": "ai_observation",
  "roomId": "RM_AB12CD",
  "tick": 1240,
  "phase": "playing",
  "matchTimeRemaining": 152.4,
  "score": { "red": 1, "blue": 0 },
  "attackGoalX": -22,
  "defendGoalX": 22,
  "self": {
    "id": "blue_0", "team": "blue", "slot": 0, "role": "striker",
    "x": 6.2, "z": -1.4, "vx": -3.1, "vz": 0.5, "facing": 3.0,
    "hasBall": false, "superMeter": 64, "superReady": false,
    "sprintReady": true, "tackleReady": true, "stunned": false
  },
  "ball": { "x": 1.2, "y": 0.36, "z": -0.5, "vx": 4.2, "vy": 0, "vz": -1.1, "ownerId": null, "isSuperShot": false },
  "teammates": [],
  "opponents": [],
  "availableActions": ["move", "sprint", "shoot", "pass", "tackle"]
}
```

### 3. 发送控制动作（Client → Server，≤ 30Hz）

```json
{
  "type": "ai_action",
  "moveX": -0.8,
  "moveZ": 0.2,
  "action": "shoot",
  "charge": 0.85,
  "targetX": -1.0,
  "targetZ": 0.15
}
```

- `action` 白名单：`"none" | "shoot" | "pass" | "tackle" | "sprint" | "super_shot"`
- 服务端自动对 `moveX/moveZ` 单位向量归一化、对 `charge` 钳位至 `[0, 1]`、限制指令频率 ≤ 30Hz；任何非法字段均会返回 `{"type":"error","code":"...","message":"..."}`。
- 若外部 AI 断开连接，服务端立即将该球员平滑交回内置 AI 接管，保证比赛不中断。

### 4. 运行内置 AI 示例

```bash
# TypeScript 示例（自动寻找已有房间，或传 --auto-create 自动建房开赛）
bun run ai:ts -- --url=ws://127.0.0.1:3001/ws --room=<ROOM_ID> --team=blue --slot=0

# Python 3 示例（需安装 websockets：pip install websockets）
python3 ai-example/bot.py --url ws://127.0.0.1:3001/ws --room <ROOM_ID> --team red --slot 0
```

## 测试与检查命令

```bash
bun run typecheck   # 全仓库严格 TypeScript 检查（shared + server + client + ai-example）
bun test            # 服务端物理、赛制状态机与 WebSocket 多人/AI 集成测试
bun run build       # 构建生产版前端静态资源到 client/dist
```

## 项目目录结构

```text
lan-soccer-3d/
├── shared/          # 前后端共享配置、通信协议、运动学公式、通用 AI 决策逻辑
├── server/          # Bun WebSocket 权威物理服务端、多房间管理、外部 AI 桥接、局域网 UDP 发现
├── client/          # Vite + Three.js 任天堂卡通 3D 渲染、Web Audio 合成器、跨端输入与 HUD 大厅
├── ai-example/      # 外部 AI 接入示例（TypeScript 版 + Python 3 版）
└── scripts/         # 一键联调启动脚本
```
