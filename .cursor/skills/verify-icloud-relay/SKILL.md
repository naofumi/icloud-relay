---
name: verify-icloud-relay
description: "Drive the icloud-relay MCP HTTP service the way a connector client does — local Node server + FakeImap, no live iCloud. Use when proving health, tools/list, search/read, draft/seen, or relay credential errors after a change."
---

# Verify icloud-relay

Primary surface: **Streamable HTTP MCP** at `/mcp` (plus `/health` and `/` status HTML). Not a browser app. Do not send real mail; this harness uses FakeImap and keeps `MAIL_SEND_ENABLED=false`.

Never drive a shared `npm start` on port 3847 that you did not launch. This skill always picks free ports and refuses a second concurrent launch while `.run/state.json` is live.

## Launch

From the repo root:

```bash
node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs launch
```

Ready when stdout prints one JSON line with `"ok": true` and a `baseUrl` (e.g. `http://127.0.0.1:<port>`), and `doctor` succeeds. The supervisor holds FakeImap + `src/node-server.ts` with `RELAY_ALLOW_INSECURE=1`, `IMAP_*` pointed at FakeImap, `MAIL_SEND_ENABLED=false`.

Teardown:

```bash
node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs cleanup
```

Cleanup kills only the supervisor/HTTP pids recorded in `.run/state.json`. It does **not** delete evidence under `artifacts/`.

## Doctor

```bash
node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs doctor
```

Requires: live supervisor + HTTP pids, `/health` returning `{ ok: true, service: "icloud-relay" }`. Run this first whenever anything looks off.

## Drive

Feature recipes live in `features/`. Invoke by feature id:

```bash
node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs drive health-status
node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs drive mcp-list-folders
node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs drive mcp-search-read
node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs drive mcp-draft-seen
node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs drive relay-gate
```

Harness: plain `fetch` to `baseUrl` (HTTP JSON-RPC), same headers a connector would send (`X-iCloud-Mail-User`, `X-iCloud-Mail-Password`, `X-iCloud-Relay-Token`). Prefer tool names and JSON field names from the map over scraping HTML.

## Evidence

Proof files go to:

`.cursor/skills/verify-icloud-relay/artifacts/<runId>/`

Standards:

- Exercise the real `/mcp` tools/call path (not internal IMAP helpers).
- Capture request outcome JSON (status + body) for the action **and** the resulting structured content.
- Side effects: FakeImap-backed folder list, search hits, draft uid, `\Seen` flags — visible in tool results.
- Do not call `mail_send` in this harness.
- Mocks only at the IMAP boundary (FakeImap), which is the production isolation for offline proof.

## Cleanup

```bash
node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs cleanup
```

Artifacts under `artifacts/<runId>/` remain after cleanup. State under `.run/` is removed.

## Helpers

| Command | Role |
| --- | --- |
| `bin/verify.mjs launch` | Start isolated FakeImap + HTTP |
| `bin/verify.mjs doctor` | Read-only health of this instance |
| `bin/verify.mjs drive <id>` | Run one feature recipe |
| `bin/verify.mjs cleanup` | Stop this instance; keep artifacts |

Always prefix with `node --import tsx` so the FakeImap TypeScript fixture loads.
