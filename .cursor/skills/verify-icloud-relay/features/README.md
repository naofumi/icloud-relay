# icloud-relay verification map

Maintained source for verifying connector-facing behavior of icloud-relay. Read this index, then the matching feature file.

## Baseline preconditions

- Launch via `node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs launch` (free ports; FakeImap).
- Run `doctor` and require `service: "icloud-relay"` and a `baseUrl` owned by this run.
- Never drive an HTTP server you did not start with `launch`.
- Do not set `MAIL_SEND_ENABLED=true` for these recipes.

## Driving conventions

- Start from a freshly launched instance unless a recipe says otherwise.
- Drive with `verify.mjs drive <feature-id>` (HTTP MCP), not by importing `src/mail/*` directly.
- Treat header names and tool names as literal.
- After mutations (`mail_set_seen`, `mail_create_draft`), prefer a read-only confirmation in the same recipe’s evidence JSON.

## Proof and skip reporting

- Capture the tools/call (or GET) response body, not only a pass/fail bit.
- MCP proof includes `structuredContent` (or error text) written under `artifacts/<runId>/`.
- Report an unreachable path with the unmet precondition; do not claim a different entry point verified it.

## Feature entry contract

Each feature file: H1, one paragraph, then exactly `Sub-features`, `How to get to it (user POV)`, `Driving it with verify.mjs`, `Gotchas`.

## Features

- [Health and status](./health-status.md) — `/health` and `/` status page.
- [List folders](./mcp-list-folders.md) — `mail_list_folders` object envelope.
- [Search and peek-read](./mcp-search-read.md) — paginated search + decoded `mail_read` without marking seen.
- [Draft and seen](./mcp-draft-seen.md) — `mail_set_seen` and HTML `mail_create_draft`.
- [Relay gate errors](./relay-gate.md) — tools/list and missing credential errors without echoing passwords.
