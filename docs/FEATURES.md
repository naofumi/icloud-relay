# Feature coverage

Connector capabilities for iCloud Mail **without push/IDLE**. Status as of polish.

| Capability | Status | Notes |
| --- | --- | --- |
| List folders | have | Object envelope `{ folders }` |
| Unicode NFC/NFD folders | have | SELECT tries both forms |
| Search + filters | have | subject, from, to, since, before, unseen |
| Search pagination | have | `total`, `hasMore`, `nextCursor`; limit ≤ 200 |
| Search date order | have | Newest `internalDate` first |
| Large mailbox scan | have / capped | Scans at most last 1000 UIDs; sets `scanLimited` |
| Peek read | have | Never sets `\Seen` on `mail_read` |
| Decoded bodies | have | text + html via BODYSTRUCTURE part download; truncation flags |
| Large message bodies | have | Text parts only; 1.5MB cap applies to combined text, not whole RFC822 |
| Attachment metadata | have | filename, size, contentType, IMAP `part` id |
| Attachment byte download | have | `mail_get_attachment` peek-fetch by part; cap `MAX_ATTACHMENT_BYTES` (10MB) |
| Mark `\Seen` / unseen | have | Only the Seen flag (no Flagged/Answered helpers) |
| Create draft | have | APPEND via shared outbound MIME; Drafts mailbox gets `\Draft`+`\Seen`; other folders only optional allowlisted `flags` |
| Reply (threaded) | have | `mail_reply`: fetch by folder+uid, `Re:` / In-Reply-To / References, quote; default mode=draft; mode=send uses shared `sendOutboundMail` (Sent save + unknown-outcome rules) |
| SMTP send | have (opt-in) | Off unless `MAIL_SEND_ENABLED=true`; preview returns `sendToken` + `confirmAfter` + `expiresAt`; HMAC via HKDF-SHA256 from `RELAY_ACCESS_TOKEN` (info `icloud-relay/mail-send-token`, fail closed if unset); nonce → Message-ID; in-process insert-if-absent claim before SMTP (consumed on unknown outcome; per isolate, no shared KV — cross-instance races fall back to Sent) |
| Sent copy after send | have | After confirmed SMTP, APPEND to `\Sent` / `Sent Messages` if Message-ID absent; append failure reported, never resends; Sent Message-ID check remains a second replay guard |
| Push / IDLE | out of scope | Client polls via search/read |
| Move / delete / folder admin | not implemented | Not required for read/draft connector slice |

## Intentional limits

- Search UID window: `MAX_SEARCH_SCAN_UIDS = 1000` (prevents unbounded FETCH).
- Text-body download: `MAX_DOWNLOAD_BYTES = 1.5MB` on combined text/plain + text/html parts (attachments are never downloaded by `mail_read`).
- Attachment download: `MAX_ATTACHMENT_BYTES = 10MB` (declared size + stream).
- `mail_send` stays disabled in production unless you opt in; prefer drafts.

Details and evidence paths during agent runs: `.audit/feature-coverage.md`.
