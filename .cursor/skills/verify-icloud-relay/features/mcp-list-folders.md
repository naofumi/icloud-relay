# List folders

A connector lists mailbox folders as an object `{ folders: [...] }` including `INBOX`.

## Sub-features

- `list-inbox` returns INBOX among folder paths.
- `list-envelope` uses the object envelope (not a bare array).

## How to get to it (user POV)

- MCP `tools/call` with name `mail_list_folders` and mail credential headers.

## Driving it with verify.mjs

Preconditions:

- Healthy verification instance (`doctor` ok).
- Headers supplied by the harness: `X-iCloud-Mail-User`, `X-iCloud-Mail-Password`.

- **List.** Run `node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs drive mcp-list-folders`.
- **Proof.** `artifacts/<runId>/mcp-list-folders.json` shows `structuredContent.folders` containing a path `INBOX`.

## Gotchas

- Missing mail headers yield a tool error (see relay-gate), not an empty folder list.
- Live iCloud is not used; FakeImap seeds INBOX and Drafts.
