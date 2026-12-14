# Agent notes for icloud-relay

## What this is

Stateless Streamable HTTP MCP server that bridges Grok Bot (or any MCP client) to iCloud Mail over IMAP/SMTP. Hosted as a Cursor App. Credentials never live in the repo.

## Layout

| Path | Role |
| --- | --- |
| `src/mcp/server.ts` | JSON-RPC Streamable HTTP (`/mcp`) |
| `src/mcp/tools.ts` | `callTool` dispatch |
| `src/mcp/schemas.ts` | Tool JSON schemas |
| `src/mail/compose.ts` | Shared outbound MIME (draft + SMTP) |
| `src/mail/*` | IMAP, SMTP, MIME, auth gates, sanitize |
| `src/limits.ts` | Rate limits and concurrency slots |
| `src/node-server.ts` | Local HTTP server for `npm start` |
| `api/mcp.js` + `api/health.js` | Cursor Apps / Vercel function entry |
| `scripts/build.mjs` | Bundles `api/_mcp-bundle.cjs`, copies status HTML |
| `test/fixtures/fake-imap-server.ts` | Synthetic IMAP for unit/E2E |
| `test/e2e.mcp-imap.spec.ts` | MCP → fake IMAP path (no live mail) |
| `docs/FEATURES.md` | Capability matrix vs connector needs |
| `.cursor/skills/verify-icloud-relay/` | Drive real MCP HTTP + FakeImap for proof |
| `.cursor/skills/verify-mail-slots/` | Formal check of `withMailSlot` caps (TLA+/TLC) |
| `formal/mail-slots/` | TLA model + `run.sh` / `check-code.mjs` |

## Invariants

- Credentials only from headers `X-iCloud-Mail-User` / `X-iCloud-Mail-Password`.
- Relay gate: `RELAY_ACCESS_TOKEN` matched by `X-iCloud-Relay-Token`, unless `RELAY_ALLOW_INSECURE=1` (local only).
- Rate limits key on `x-vercel-forwarded-for` (edge-set). Missing that header is **403** unless `RELAY_ALLOW_INSECURE=1` (tight anonymous bucket). Local Node uses the socket remote address by default; set `TRUST_PROXY=1` only behind a trusted reverse proxy (then platform header or rightmost `X-Forwarded-For` hop).
- `mail_read` and `mail_get_attachment` are peek. Never set `\Seen` on read/attachment fetch.
- Do not log or echo mailbox passwords.
- `mail_send` is off unless `MAIL_SEND_ENABLED=true`. Prefer drafts. Do not send mail in tests or while implementing.
- After confirmed SMTP, `sendOutboundMail` ensures Sent (`\Sent` / `Sent Messages`) has the Message-ID (APPEND `\Seen` if absent). Append failure is reported; never resend. Unconfirmed SMTP skips APPEND.
- Send token: HMAC key via HKDF-SHA256 from `RELAY_ACCESS_TOKEN` (info `icloud-relay/mail-send-token`); mint/verify fail closed if that secret is unset. Nonce → deterministic Message-ID; confirm refused if already in Sent. In-process insert-if-absent claim before SMTP (consumed even on unknown outcome; no auto-retry). No shared KV on Cursor Apps — claim is per isolate; cross-instance races fall back to the Sent check.
- Tool results are objects (`{ folders }`, search result object), never bare arrays.
- IMAP message body download cap stays 1.5MB (`MAX_DOWNLOAD_BYTES`); single attachment fetch cap is 10MB (`MAX_ATTACHMENT_BYTES`).
- Do not add Cloudflare Workers / Wrangler infra; this app targets Cursor Apps (Vercel-style `api/`).

## Commands

```bash
npm test
npm run typecheck
npm run build
npm start   # http://127.0.0.1:3847
```

E2E without live mail: included in `npm test` via `test/e2e.mcp-imap.spec.ts` (sets `IMAP_HOST`/`IMAP_PORT`/`IMAP_SECURE=0`).

## Live connector

MCP URL: `https://icloud-relay.apps.grok.bot/mcp`

Connector headers: mail user, mail app-password, relay token.

## Out of scope

Push/IDLE, move/delete, folder admin.

## Git

Develop on `main`. Do not force-push shared `main` without an explicit human OK.
