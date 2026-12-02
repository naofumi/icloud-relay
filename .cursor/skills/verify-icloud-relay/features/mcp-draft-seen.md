# Draft and seen

A connector marks a message seen and appends an HTML draft to Drafts.

## Sub-features

- `set-seen` reports `\Seen` in returned flags for INBOX uid 2.
- `create-draft` returns a Drafts folder uid for a multipart HTML draft.

## How to get to it (user POV)

- MCP `mail_set_seen` with `seen: true`.
- MCP `mail_create_draft` with `to`, `subject`, `text`, `html`.

## Driving it with verify.mjs

Preconditions:

- Healthy verification instance; FakeImap INBOX uid 2 exists; Drafts mailbox exists.

- **Mutate.** Run `node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs drive mcp-draft-seen`.
- **Proof.** `mcp-draft-seen.set-seen.json` includes `\\Seen`; `mcp-draft-seen.draft.json` includes a draft `uid` and Drafts folder.

## Gotchas

- uidValidity for the fixture INBOX is `1001`; a mismatch errors.
- Do not enable or call `mail_send` here.
