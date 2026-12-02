# Test coverage audit (follow-up)

## Have

- Unit: sanitize, access, send-intent, mime, compose, IMAP against FakeImapServer
- Limits: platform IP key + withMailSlot mailbox/IP concurrency
- MCP: tools/list, missing creds, OPTIONS, ping, 413, batch truncate
- E2E: MCP → ImapFlow → FakeImap (folders, search page, peek read, NFC folder, bad date, invalid cursor, set_seen, HTML draft)

## Intentionally light

- Live SMTP wire to iCloud (do not send mail in CI)
- Full rate-limit window soak (60 req) — cheap unit for keys/slots instead

## How to extend E2E

Keep using FakeImapServer + `IMAP_*` env overrides. No live credentials required.
