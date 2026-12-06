---
name: verify-mail-slots
description: "Formally check icloud-relay mail concurrency caps (withMailSlot per-mailbox, per-IP, and total). Use when changing src/limits.ts concurrency, rate-slot coupling, or anything that can let one mailbox monopolize IMAP work."
---

# Formal verification: mail concurrency slots

## Property (plain words)

**No more than two in-flight mail operations per mailbox, two per client IP, and eight process-wide** — matching `withMailSlot` in `src/limits.ts`.

**Harm if broken:** one free iCloud account or one forged-anonymous client can stall everyone else’s IMAP/SMTP work on the shared relay.

## Tool and why

**TLA+ / TLC** (tla2tools **v1.7.4**) over a small finite model of acquire/reject/release. Ordering and interleaving of concurrent clients is the question; a model checker fits better than a unit test that only samples a few schedules.

Also run **`formal/mail-slots/check-code.mjs`**, which calls the **real** `withMailSlot` and asserts the third same-mailbox / same-IP acquire throws. That catches a code change that removes a guard even if someone “fixed” the model by hand.

When TLC reports an invariant violation, read the result with pstack **`/statechart`** (shortest path in plain words). When the check passes, `/statechart` can chart the state space. Do not copy statechart CLI flags here; they change by release.

## Coverage record

| Artifact | Covers |
| --- | --- |
| `formal/mail-slots/MailSlots.tla` | Algorithm of `withMailSlot` (+ sync acquire/release) |
| `formal/mail-slots/MailSlots.cfg` | Caps = `LIMITS.MAX_IN_FLIGHT_PER_*` / `MAX_IN_FLIGHT_TOTAL` |
| `formal/mail-slots/check-code.mjs` | Executable guards in `src/limits.ts` |

**Sync commit:** update the line below only after you confirm the model and check-code still describe `withMailSlot` at that commit.

`sync-commit: clean-main tip (reconfirm after pull with git rev-parse HEAD)`

## How to run

From repo root:

```bash
bash formal/mail-slots/run.sh
node --import tsx formal/mail-slots/check-code.mjs
```

`run.sh` downloads `formal/bin/tla2tools.jar` (v1.7.4) if missing, verifies a pinned SHA-256 (deletes the file and exits nonzero on mismatch), refuses to run if `.cfg` caps disagree with `LIMITS`, then runs TLC.

Expect: TLC `Model checking completed. No error has been found.` and check-code `{ "ok": true, ... }`.

## Bounds and assumptions

- Finite clients `{c1..c5}` with a fixed mailbox/IP topology in `MailSlots.cfg`.
- Acquire is one atomic check-then-increment (true for the synchronous preamble in Node before `await fn()`).
- Does **not** model rate-limit buckets, IMAP I/O, or `platformClientIp` header forgery.
- Does **not** prove fairness or eventual progress under reject loops.

## Distinguishing a real bug from a modeling error

- If **check-code** fails after a `limits.ts` edit → real code regression; fix the code (or intentionally change caps and update `.cfg` + tests together).
- If **check-code** passes but **TLC** fails → model/config drift; compare `CanAcquire` to the three `if` guards in `withMailSlot`.
- If **run.sh** exits on sync → update `MailSlots.cfg` Max* to match `LIMITS` (or revert an accidental LIMITS change).

## Broken-variant proof (for maintainers)

Removing the per-mailbox `if (current >= MAX_IN_FLIGHT_PER_MAILBOX)` throw in `withMailSlot` must make `check-code.mjs` fail. Removing the mailbox conjunct from `CanAcquire` in the TLA must make TLC report `InvMailbox` violated. Restore both after the demo.

## Out of scope

Rate-limit windows, relay token auth, send-token delay, IMAP correctness.
