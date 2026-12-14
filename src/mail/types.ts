export type FolderInfo = {
	path: string;
	name: string;
	delimiter: string | null;
	flags: string[];
	specialUse: string | null;
	listed: boolean;
	subscribed: boolean;
};

export type AttachmentInfo = {
	/** IMAP body part id (e.g. "2" or "1.2"); pass to mail_get_attachment. */
	part?: string | null;
	filename: string | null;
	contentType: string | null;
	size: number | null;
};

export type MessageSummary = {
	folder: string;
	uidValidity: number;
	uid: number;
	flags: string[];
	internalDate: string | null;
	subject: string | null;
	from: string[];
	to: string[];
	cc: string[];
	replyTo: string[];
	messageId: string | null;
	inReplyTo: string | null;
	references: string[];
	listUnsubscribe: string | null;
	listId: string | null;
	precedence: string | null;
	snippet: string | null;
	hasAttachments: boolean;
	size: number | null;
};

export type MessageBody = MessageSummary & {
	text: string | null;
	html: string | null;
	truncated: boolean;
	tooLarge: boolean;
	attachments: AttachmentInfo[];
};

export type SearchResult = {
	folder: string;
	uidValidity: number;
	messages: MessageSummary[];
	total: number;
	hasMore: boolean;
	nextCursor: string | null;
	/** True when only the newest UID window was scanned for date ordering. */
	scanLimited?: boolean;
};

export type DraftResult = {
	folder: string;
	uidValidity: number;
	uid: number;
};

export type SearchParams = {
	folder: string;
	query?: string;
	from?: string;
	to?: string;
	subject?: string;
	since?: string;
	before?: string;
	unseen?: boolean;
	limit?: number;
	cursor?: string;
};

export type ReadParams = {
	folder: string;
	uidValidity: number;
	uid: number;
	maxChars?: number;
};

export type GetAttachmentParams = {
	folder: string;
	uidValidity: number;
	uid: number;
	/** IMAP bodystructure part number (from mail_read attachment metadata). */
	part: string;
	/**
	 * Optional byte cap override (tests). Defaults to MAX_ATTACHMENT_BYTES.
	 * Not exposed on the MCP tool schema.
	 */
	maxBytes?: number;
};

/** Decoded attachment payload (bytes stay out of structured MCP JSON). */
export type AttachmentBytes = {
	folder: string;
	uidValidity: number;
	uid: number;
	part: string;
	filename: string | null;
	contentType: string | null;
	size: number;
	bytes: Buffer;
};

export type FlagParams = {
	folder: string;
	uidValidity: number;
	uid: number;
	seen: boolean;
};

/** IMAP system flags allowed on draft/append `flags` input. */
export const ALLOWED_APPEND_FLAGS = [
	"\\Seen",
	"\\Answered",
	"\\Flagged",
	"\\Draft",
] as const;

export type AllowedAppendFlag = (typeof ALLOWED_APPEND_FLAGS)[number];

export type DraftParams = {
	folder?: string;
	to: string[];
	cc?: string[];
	bcc?: string[];
	subject: string;
	text?: string;
	html?: string;
	inReplyTo?: string;
	references?: string[];
	/**
	 * Optional IMAP system flags for APPEND.
	 * When the target is the Drafts mailbox, `\Draft` and `\Seen` are always applied
	 * (caller flags are merged). For any other folder, only these flags are used —
	 * `\Draft` is not added unless listed here.
	 */
	flags?: string[];
};

export type SendParams = {
	to: string[];
	cc?: string[];
	bcc?: string[];
	subject: string;
	text?: string;
	html?: string;
	inReplyTo?: string;
	references?: string[];
	/**
	 * When set (confirm path), used as the outbound Message-ID so a replay
	 * can be refused by an in-process claim before SMTP and by checking Sent.
	 */
	messageId?: string;
};

/** Identify an existing message the way mail_read / mail_search return it. */
export type ReplyTarget = {
	folder: string;
	uidValidity: number;
	uid: number;
};

export type ReplyParams = ReplyTarget & {
	/** Reply body before the quoted original. */
	text?: string;
	html?: string;
	/** Include original To/Cc (minus self). Default false. */
	replyAll?: boolean;
	/** Override computed To. */
	to?: string[];
	/** Override computed Cc. */
	cc?: string[];
	bcc?: string[];
	/** Override computed subject (Re: …). */
	subject?: string;
	/** Destination folder when mode is draft. Default Drafts. */
	draftFolder?: string;
	/**
	 * Optional APPEND flags for mode=draft (same rules as mail_create_draft).
	 * Drafts mailbox → always `\Draft`+`\Seen` (merged with these). Other folders → only these.
	 */
	flags?: string[];
	/** draft (default, safe) or send (SMTP, requires MAIL_SEND_ENABLED + confirm). */
	mode?: "draft" | "send";
};

/** Result of the shared outbound send path (SMTP + optional Sent APPEND). */
export type SendResult = {
	accepted: string[];
	messageId: string;
	/** SMTP DATA outcome: accepted (250) or unknown (no confirmed reply). */
	smtpStatus: "accepted" | "unknown";
	/**
	 * true when the message is present in Sent (found or appended).
	 * false when we skipped/failed Sent save (including smtpStatus unknown).
	 */
	savedToSent: boolean;
	/** Resolved Sent mailbox path when known. */
	sentFolder?: string;
	/** Why savedToSent is false (append error, missing folder, smtp_unconfirmed, …). */
	sentSaveReason?: string;
};

/** iCloud's default Sent mailbox name when \Sent special-use is absent. */
export const ICLOUD_SENT_FOLDER = "Sent Messages";

/** iCloud's default Drafts mailbox name when \Drafts special-use is absent. */
export const ICLOUD_DRAFTS_FOLDER = "Drafts";

export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 200;
export const MAX_SEARCH_SCAN_UIDS = 1000;
export const DEFAULT_BODY_CHARS = 8_000;
export const MAX_BODY_CHARS = 50_000;
export const MAX_DOWNLOAD_BYTES = 1_500_000;
/** Cap for a single mail_get_attachment download (declared size and stream). */
export const MAX_ATTACHMENT_BYTES = 10_000_000;
export const SNIPPET_CHARS = 280;

export const ICLOUD_IMAP = {
	host: "imap.mail.me.com",
	port: 993,
} as const;

export const ICLOUD_SMTP = {
	host: "smtp.mail.me.com",
	port: 587,
} as const;
