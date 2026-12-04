# AGENTS.md — KickStorm (绿茵风暴 3D)

Repository guide for AI coding agents and human contributors working on **KickStorm**.

## Architecture at a Glance

- `shared/` (`@lan-soccer/shared`): Single source of truth for field/physics constants (`config.ts`), WS/MCP/Telemetry message contracts (`protocol.ts`), shared player kinematics (`physicsMath.ts`), and tactical AI (`aiLogic.ts`).
- `server/` (`@lan-soccer/server`): Bun 60Hz authoritative physics engine (`physics.ts`), match state machine (`match.ts`), room lifecycle + fair human/Agent input gating (`roomManager.ts`), telemetry ring buffer (`agentTelemetry.ts`), Streamable HTTP MCP 2025-03-26 server (`mcpHandler.ts`), and physical-NIC-first LAN discovery (`lanDiscovery.ts`).
- `client/` (`@lan-soccer/client`): Vite + Three.js bright cartoon 3D stadium (`scene.ts`), zero-asset Web Audio synth (`audio.ts`), cross-device input (`input.ts`), Web Speech voice engine (`voice.ts`), client-side prediction + reconciliation (`game.ts`), WebSocket reconnect client (`network.ts`), and Agent telemetry/coaching UI (`agentPanel.ts`, `main.ts`).
- `mcp/`: Stdio MCP bridge (`mcp/server.ts`) forwarding JSON-RPC 2.0 lines to `POST /mcp`.
- `skills/lan-soccer-agent/SKILL.md`: Live Agent Skill served directly at `GET /skill/SKILL.md` and `/llms.txt`.
- `ai-example/`: Reference 30Hz/60Hz external WebSocket Agents (`bot.ts` for Bun, `bot.py` for Python 3 + `websockets`).

## Non-Negotiable Invariants

1. **Human-Agent Anti-Cheat Parity**:
   - Both humans and external Agents perceive world state at `30Hz` (`GAME_CONFIG.network.broadcastHz`) and submit inputs up to `60Hz` (`GAME_CONFIG.network.physicsHz` / `aiMaxCmdHz`).
   - Ball launch direction ALWAYS follows `player.facing` (no 360° aimbot override); shot power uses server-tracked `chargeHeldSec` (`1.1s` = `GAME_CONFIG.actions.shotMaxChargeSec` full charge, `0.35` cap for uncharged shots).
   - Both goalkeepers stay on symmetric built-in AI (customizable names allowed, external Agent takeover rejected with `GOALKEEPER_RESERVED`).
   - `play_autonomous_steps` MUST reject rooms with human players (`HUMAN_IN_MATCH`).
2. **Type Safety & Clean Code**:
   - Strict TypeScript (`bun run typecheck` must exit 0 with zero `any`).
   - Keep `client/src/style.css` aligned with the bright tactile cartoon arcade visual skin (`#FFFDF5` cream panels, `#1B2541` ink borders, chunky pressable shadows).
   - Never introduce third-party trademark names.
3. **Verification Before Commit**:
   ```bash
   bun run typecheck && bun test && bun run build
   ```
   All 3 commands must pass locally before pushing or releasing.
