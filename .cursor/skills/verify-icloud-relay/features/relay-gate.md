# Relay gate errors

Clients can list tools without mailbox passwords; calling a mail tool without credential headers fails with a safe error (no password echo).

## Sub-features

- `tools-list` returns the tool catalog.
- `missing-creds` returns `isError` mentioning credentials without echoing a password value.

## How to get to it (user POV)

- MCP `tools/list`.
- MCP `tools/call` `mail_list_folders` without `X-iCloud-Mail-User` / `X-iCloud-Mail-Password`.

## Driving it with verify.mjs

Preconditions:

- Instance launched with `RELAY_ALLOW_INSECURE=1` (this skill’s default). Token fail-closed production behavior is unit-tested separately.

- **Gate.** Run `node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs drive relay-gate`.
- **Proof.** `relay-gate.tools-list.json` has tools; `relay-gate.missing-creds.json` is an error about credentials.

## Gotchas

- With insecure allow, absence of `RELAY_ACCESS_TOKEN` is intentional for local verify.
- Production deploys must not set `RELAY_ALLOW_INSECURE=1`; that is outside this offline recipe.
