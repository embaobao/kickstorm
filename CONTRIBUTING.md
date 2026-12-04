# Contributing to KickStorm (绿茵风暴 3D)

Thank you for your interest in improving **KickStorm**!

## Development Setup

Requirements: [Bun](https://bun.sh/) `>= 1.2` (optional: Python `>= 3.10` + `websockets` for `ai-example/bot.py`).

```bash
git clone https://github.com/embaobao/kickstorm.git
cd kickstorm
bun install
bun run dev
```

- Frontend dev server: `http://127.0.0.1:5173`
- Authoritative backend / WS / MCP: `http://127.0.0.1:3001`

## Quality Gates

Before opening a Pull Request, ensure all checks pass cleanly:

```bash
bun run typecheck   # Strict TypeScript across shared, server, client, mcp, ai-example
bun test            # Physics, match state machine, MCP, anti-cheat parity, voice parser
bun run build       # Production Vite bundle to client/dist
```

## Guidelines

1. **Preserve Human-Agent Parity**: Changes to movement, shooting, charging, perception rate, or slot permissions must keep humans and external Agents on equal footing.
2. **Keep Changes Focused**: One PR per feature or bug fix; include regression tests in `server/tests/` for physics, state machine, or MCP protocol changes.
3. **Commit Convention**: Use Conventional Commits (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`).
4. **No Trademark Assets**: Keep all branding, characters, and sounds 100% original.
