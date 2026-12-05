# 项目进度

更新时间：2026-12-05 · 当前版本：[`v1.1.0`](https://github.com/embaobao/kickstorm/releases/tag/v1.1.0) · 仓库：https://github.com/embaobao/kickstorm

## 一、当前状态

| 模块 | 状态 | 验证方式 |
| --- | --- | --- |
| 60Hz 权威物理 + 完整赛制状态机 | ✅ 已完成 | `bun test`（射门进球 / 门柱 / 铲球 / 门将扑救 / 上下半场 / 加时 / 点球） |
| 局域网多人联机（1v1 / 2v2） | ✅ 已完成 | `game.test.ts` 双 WebSocket 建房 / 加入 / 开赛 / 重连；无头浏览器双端实测 |
| 物理网卡优先的局域网地址与 UDP 发现 | ✅ 已完成 | `agent-mcp.test.ts` 过滤断言；本机 `en0` 排在 `bridge0` 前 |
| Streamable HTTP MCP + stdio 桥接 | ✅ 已完成 | `agent-mcp.test.ts` 走完整 `initialize → tools/list → tools/call`；CI |
| Agent Skill 直连文档 `/skill/SKILL.md` | ✅ 已完成 | 同上，断言含 `setup_agent_match` / `ai_action_feedback` |
| 人机同权反外挂规则 | ✅ 已完成 | 单测覆盖限流 / 动作白名单 / 门将保留 / 真人在场禁托管 |
| Agent 实时行为流与遥测 | ✅ 已完成 | 10Hz `agent_telemetry` + 实时 `agent_behavior`；`GET /api/rooms/:id/behavior` |
| 代理人类一键开局 + 分享链接 | ✅ 已完成 | `POST /api/agent-match`、`setup_agent_match`、`GET /api/rooms/:id/invite` |
| 浏览器语音控制（Web Speech API） | ✅ 已完成 | `parseVoiceCommand` 单测；无头浏览器注入 Mock 识别器实测 |
| 明快卡通 3D 渲染 + Web Audio 合成器 | ✅ 已完成 | 截图 `docs/screenshots/`；无头浏览器 0 页面错误 |
| 收敛布局（4 视图 / 3 步向导 / 赛前战术室 / HUD 引导） | ✅ 已完成 | 截图 + 布局几何断言 |
| 开源仓库资产（LICENSE / CONTRIBUTING / SECURITY / CI / 模板） | ✅ 已完成 | GitHub Actions `CI` 首跑通过 |
| Agent 实时反馈协议（由 `GAME_CONFIG` 生成） | ✅ 已完成 | `admin.test.ts`：HTTP 文本、MCP 资源、`join_match`、WS `ai_joined` 四处数值与 `GAME_CONFIG` 一致 |
| 超级管理员（结束比赛 / 移出成员 / 解散房间） | ✅ 已完成 | `admin.test.ts`（令牌拒绝 / 结束 / 移出 / 解散 / MCP）；无头浏览器管理员栏实测，截图 `docs/screenshots/04-admin-bar.png` |

**最近一次全量验证**（本地）：`bun run typecheck` 0 错误 · `bun test` 23/23 通过（4 个文件，含 `server/tests/charge-parity.test.ts` 蓄力反外挂回归与 `server/tests/admin.test.ts`） · `bun run build` 成功。

## 二、里程碑

| 日期 | 内容 |
| --- | --- |
| 2026-12-05 | `v1.1.0` 发布：Agent 实时反馈协议、超级管理员角色、深度文档与蓄力回归测试 |
| 2026-12-04 | Agent 实时反馈协议（由 `GAME_CONFIG` 生成）；超级管理员角色与管理员栏 |
| 2026-12-04 | `v1.0.0` 发布：GitHub 公开仓库、CI、Release |
| 2026-12-04 | 品牌升级 KickStorm；浏览器语音控制引擎 |
| 2026-12-04 | 人机同权反外挂审计与落地（30Hz 感知 / 60Hz 指令 / 朝向出球 / 服务端蓄力 / 门将保留） |
| 2026-12-04 | Agent 竞技场：MCP 服务、Skill 文档、行为遥测、代理开局、分享链接 |
| 2026-12-04 | 局域网联机修复（物理网卡优先、移除 localStorage 旧地址覆盖） |
| 2026-12-04 | 前端收敛布局：4 视图、3 步建房向导、赛前战术室、动态操作引导 |
| 2026-12-04 | 首个可运行版本：物理 / 赛制 / 联机 / 外部 AI / 3D 渲染 |

## 三、深度文档

| 想了解 | 看 |
| --- | --- |
| Agent 怎么接入、能做什么、不能做什么 | [`docs/agent-integration.md`](./agent-integration.md) |
| 房间生命周期、队伍分配、控制权、断线重连 | [`docs/room-management.md`](./room-management.md) |
| 给 Agent 读的协议与交互流程 | [`skills/lan-soccer-agent/SKILL.md`](../skills/lan-soccer-agent/SKILL.md)（运行时 `GET /skill/SKILL.md`） |
| Agent 实时交互与反馈协议、管理员工具 | [`docs/agent-integration.md`](./agent-integration.md) 第 10、11 节（运行时 `GET /feedback-protocol.md`） |
| 超级管理员：令牌、结束比赛、移出成员、解散房间 | [`docs/room-management.md`](./room-management.md) 第 13 节 |
| 贡献流程 / 安全报告 / 变更记录 | [`CONTRIBUTING.md`](../CONTRIBUTING.md) · [`SECURITY.md`](../SECURITY.md) · [`CHANGELOG.md`](../CHANGELOG.md) |

## 四、已知限制

- 语音控制依赖浏览器的 Web Speech API（`SpeechRecognition`），Safari / Firefox 不支持时按钮会提示，不报错；目前识别在云端，尚未接入本地 ASR。
- 服务端无鉴权，定位是局域网可信环境；不应直接暴露到公网。
- 单进程、内存态房间；重启后房间与重连令牌丢失。
- 前端打包为单个 603KB chunk，`build` 有超过 500KB 的提示，未做代码分割。
- `setup_agent_match` 的 `slotRenames` 在 MCP 工具描述里是数组，REST 层也按数组解析。
- 管理员令牌未配置时每次启动随机生成，服务重启后大厅里保存的令牌失效，需要重新粘贴。
- 管理接口只靠 Bearer 令牌，没有账号体系与操作审计日志；定位仍是局域网可信环境。

## 五、下一步

| 优先级 | 事项 |
| --- | --- |
| 高 | 公网部署形态：房间密码、HTTPS / WSS、管理员操作审计 |
| 高 | 代码分割（`three` 单独 chunk），消除构建体积警告 |
| 中 | 语音：接入端端侧 ASR（Whisper）插件接口已预留（`window.__kickstormVoice`） |
| 中 | 房间持久化与跨进程房间（多实例） |
| 中 | 回放系统：基于行为流 + 关键帧录制与导出 |
| 低 | 更多战术风格、Agent 排行榜、训练模式 |
