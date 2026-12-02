# Search and peek-read

A connector searches INBOX with pagination metadata, then peek-reads a hit’s decoded body without implying the harness checked `\Seen` flips on read.

## Sub-features

- `search-page` returns messages, `hasMore`, and related pagination fields for `limit: 2`.
- `read-body` returns decoded text/html (or tooLarge) for a hit uid.

## How to get to it (user POV)

- MCP `mail_search` then `mail_read` with folder + uidValidity + uid from the hit.

## Driving it with verify.mjs

Preconditions:

- Healthy verification instance with FakeImap fixture mail in INBOX.

- **Search + read.** Run `node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs drive mcp-search-read`.
- **Proof.** `mcp-search-read.search.json` shows `hasMore: true` and messages; `mcp-search-read.read.json` shows body fields on `structuredContent`.

## Gotchas

- `limit` above server max errors; this recipe uses `2`.
- Peek invariant is covered in unit/E2E tests; this drive proves the MCP path returns a body.
