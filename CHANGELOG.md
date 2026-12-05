# Changelog

All notable changes to **KickStorm (绿茵风暴 3D)** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.1.0] - 2026-12-05

### Added
- **Documentation**: `docs/agent-integration.md` (three integration paths, slot model, `setup_agent_match`, `send_action` outcomes, parity rules, error codes), `docs/room-management.md` (creation paths, team balancing, controller handover, spectators, start conditions, reconnect & recycling, REST quick reference), and `docs/STATUS.md` (module status, milestones, known limits, next steps). README gains a documentation index and links to the new pages.
- **Tests**: `server/tests/charge-parity.test.ts` pins the anti-cheat charge rule: full power only after `shotMaxChargeSec` of held charge (frame 66 at 60Hz), and an uncharged one-frame shot is clamped well below full speed.
- **Agent real-time feedback protocol**: `server/src/agentProtocol.ts` generates the Agent interaction protocol from `GAME_CONFIG` (message timeline, every `ai_action` field, every `ai_action_feedback.outcome` with its meaning and next step, charge/cooldown values, phase gating, server pushes, recommended loops). Served as MCP resource `soccer://feedback-protocol`, `GET /feedback-protocol.md`, and as a `rules` summary plus `protocolUri` on `join_match`, `setup_agent_match` and the WebSocket `ai_joined` reply. `ai_joined` and both MCP tools now return `rules`; MCP `initialize.instructions` points at the resource.
- **Admin role**: token auth (`server/src/adminAuth.ts`, env `KICKSTORM_ADMIN_TOKEN`, random per start when unset) for `GET /api/admin/check`, `POST /api/rooms/:id/end`, `POST /api/rooms/:id/kick`, `DELETE /api/rooms/:id`, MCP tools `admin_end_match` / `admin_kick_member` / `admin_delete_room` (bearer passthrough in the stdio bridge), and a lobby admin bar (`client/src/adminPanel.ts`) to end matches, remove members and dissolve rooms. Screenshot `docs/screenshots/04-admin-bar.png`.
- **Config**: `GAME_CONFIG.actions.instantShotChargeCap` and `minShotCharge` replace hard-coded `0.35` / `0.18` in `match.ts` and `aiBridge.ts`; the Agent input interval lives in `AI_MIN_INPUT_INTERVAL_MS`.
- **Docs**: Skill gains the feedback-protocol and admin sections; `docs/agent-integration.md` §10–11; `docs/room-management.md` §13 and admin rows in the REST table; README navigation, protocol paragraph and admin section; STATUS and AGENTS updated.

### Fixed
- Full-charge time was documented and described to Agents as `0.75s`; the server actually charges over `1.1s` (`GAME_CONFIG.actions.shotMaxChargeSec`, measured at frame 66 @ 60Hz). Corrected in README, Skill, MCP `send_action` tool description, in-game guide, `AGENTS.md`, the new docs, the `1.0.0` entry below, and the `v1.0.0` GitHub Release notes.
- The in-game fair-play guide stated a `0.4s` cooldown for the 2v2 switch; the real value is `0.25s` (`GAME_CONFIG.player.switchCooldownSec`).
- The lobby admin bar kept showing a member chip after that member was removed; it now reloads the expanded room's members after each admin action and on 「刷新」.
- An MCP session that had shown the admin token once kept admin rights for its whole lifetime, and sessions never expire; `admin_*` tools now check the `Authorization` header on every request, so a leaked `Mcp-Session-Id` alone cannot end matches, remove members or dissolve rooms.

## [1.0.0] - 2026-12-04

### Added
- **3D Arcade Soccer Core (`client/` + `server/` + `shared/`)**:
  - Bright cartoon low-poly Three.js stadium, animated players, goal nets, leaping crowd stands, super-shot flame trails, confetti particles, and dynamic broadcast camera.
  - Zero-asset Web Audio arcade synthesizer (kicks, super-shot fanfare, dual-tone referee whistle, metal post hits, slide tackles, crowd cheer).
  - 60Hz server-authoritative physics with dynamic sub-stepping, Magnus curve spin, goalposts/crossbar bounce, goalkeeper saves, dribbling, tackling, and full match state machine (countdown, halves, set pieces, overtime, penalty shootout).
  - Client-side movement prediction with `ackSeq` reconciliation and 30Hz delta compression.
- **LAN Multiplayer & Converged UI**:
  - Physical-NIC-first LAN IP detection (`en0` prioritized over virtual `bridge0`/`utun*`) + UDP 41234 discovery beacon + 30s reconnect token recovery.
  - Viewport-locked cartoon arcade shell: 4-tab top navigation, 3-step Create Room Wizard, Pre-Match Locker Room with 1v1/2v2 full-slot inline naming, one-click Share & Friend Invite landing modal (`?room=RM_XXXX`), and context-aware dynamic HUD control guide.
- **Voice Control Engine (`client/src/voice.ts`)**:
  - Native Web Speech API continuous low-latency recognition (`V` hotkey or HUD mic button) supporting both human direct play (`射门`/`传球`/`铲球`/`冲刺`/`大招`/`往左`/`往右`/`停`) and live Agent voice coaching (`猛攻`/`传控`/`逼抢`/`稳守`/`均衡` + free-form Chinese/English directives).
- **Fair Human-Parity AI Agent Arena, MCP & Skill**:
  - Built-in **Streamable HTTP MCP (`2025-03-26`)** at `POST /mcp` (with stale session HTTP `404` handling) + stdio bridge (`bun run mcp`).
  - Live **Agent Skill** served directly at `GET /skill/SKILL.md` (`/llms.txt`) instructing Agents to confirm human play vs. Agent delegation, roster names, and tactics before calling `setup_agent_match`.
  - Anti-cheat parity guarantees: unified 30Hz perception, 60Hz input cap, facing-aligned ball kicks (zero aimbot), server-authoritative `1.1s` shot charging (`charging: true`), symmetric goalkeeper protection, and instant `ai_action_feedback` + live `agent_coach_order`.
  - Real-time 3D intent arrows, `[MCP]/[WS]/🤖` nameplates (350ms redraw throttled), and slide-over Agent Behavior Monitor & Live Coaching Drawer.
  - TypeScript (`ai-example/bot.ts`) and Python 3 (`ai-example/bot.py`) external Agent reference bots.
