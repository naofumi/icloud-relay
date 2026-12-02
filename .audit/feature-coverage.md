# Feature coverage audit (follow-up)

## Verdict

Sans push/IDLE, the connector slice is covered for list/search/peek-read/seen/draft/opt-in send.

## Closed this pass

- Draft/SMTP HTML was stripped to plain; now `multipart/alternative` via `src/mail/compose.ts`.

## Documented intentional gaps

- `scanLimited` after 1000 UIDs
- Attachment bytes / move / delete / folder admin / push — out of scope
- Flag helpers only cover `\Seen`

## Evidence

- `docs/FEATURES.md`
- `test/e2e.mcp-imap.spec.ts`, `test/mail.compose.spec.ts`
