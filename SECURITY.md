# Security Policy

## Scope & Threat Model

**KickStorm** is designed primarily for **trusted Local Area Networks (LAN)** and local development play. It binds to `0.0.0.0` so devices on the same Wi-Fi network can join without extra proxy configuration.

Built-in hardening already active on the server:
- Strict payload size cap (`16 KiB`) on WebSocket messages.
- Input schema validation, axis normalization, and `60Hz` rate limiting for both human and external Agent connections.
- Static asset directory boundary check (`path.resolve` prefix guard) preventing path traversal on `client/dist`.
- Server-authoritative physics, shot charge timing, and anti-cheat slot gating (`GOALKEEPER_RESERVED`, `HUMAN_IN_MATCH`, `HUMAN_SLOT_PROTECTED`).

> **Note**: Do **not** expose an unauthenticated KickStorm instance directly to the public internet without placing an authenticating reverse proxy (TLS + auth) in front of `/ws`, `/mcp`, and `/api/*`.

## Reporting a Vulnerability

If you discover a security vulnerability (e.g., path traversal, remote DoS, crash via malformed WS/MCP payload, or anti-cheat bypass):

1. Please **do not** open a public GitHub issue with exploit details.
2. Use GitHub's private vulnerability reporting on [embaobao/kickstorm/security](https://github.com/embaobao/kickstorm/security) or contact the repository maintainer directly.
3. Include reproduction steps, affected files, and expected vs. observed behavior.
