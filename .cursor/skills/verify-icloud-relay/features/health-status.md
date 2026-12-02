# Health and status

Operators and agents confirm the relay process is up via `/health` and the public status HTML at `/`.

## Sub-features

- `health-json` returns ok service metadata.
- `status-html` serves the product status page mentioning iCloud.

## How to get to it (user POV)

- GET `/health` on the relay base URL.
- Open `/` in a browser or GET `/` as HTML.

## Driving it with verify.mjs

Preconditions:

- Instance launched; `doctor` reports this run’s `baseUrl`.

- **Health.** Run `node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs drive health-status`. Expect HTTP 200 and JSON `ok: true`, `service: "icloud-relay"`.
- **Status page.** The same drive GETs `/` and requires HTML that mentions iCloud.
- **Proof.** Evidence files `health-status.health.json` and `health-status.home.html` under `artifacts/<runId>/`.

## Gotchas

- A foreign process on 3847 is not this instance — always use the `baseUrl` from `doctor`.
- `/health` can be up while FakeImap is down only if you bypassed `launch`; use this skill’s supervisor.
