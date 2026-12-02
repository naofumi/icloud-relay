# Dead weight audit (follow-up)

## Removed / trimmed

- Cloudflare leftovers from `.gitignore` (`.wrangler`, `.dev.vars`)
- Moved `esbuild` / `tsx` to `devDependencies` (build/local only)

## Kept on purpose

- Generated root `index.html` copy from `public/` — Cursor Apps static entry
- Hand-rolled SMTP + FakeImapServer — needed for opt-in send and offline tests
- Vercel-style `api/` + `vercel.json` — Cursor Apps hosting shape

## Not chasing

- Collapsing one-caller wrappers for “clever” density — clarity over micro-inline
