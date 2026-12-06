/** Build a simple outbound RFC822 message for drafts and SMTP. */

import { randomBytes } from "node:crypto";

export type ComposeParams = {
	from: string;
	to: string[];
	cc?: string[];
	bcc?: string[];
	subject: string;
	text?: string;
	html?: string;
	/** When false, omit Bcc from headers (SMTP DATA). Default true for IMAP drafts. */
	includeBccHeader?: boolean;
	/** Optional caller-supplied Message-ID (with or without angle brackets). */
	messageId?: string;
	/** Optional Date; defaults to now (UTC). */
	date?: Date;
	/** RFC 5322 In-Reply-To (single message-id, with or without brackets). */
	inReplyTo?: string;
	/** RFC 5322 References chain (message-ids, with or without brackets). */
	references?: string[];
};

export type ComposeResult = {
	raw: string;
	messageId: string;
};

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = [
	"Jan",
	"Feb",
	"Mar",
	"Apr",
	"May",
	"Jun",
	"Jul",
	"Aug",
	"Sep",
	"Oct",
	"Nov",
	"Dec",
] as const;

/** RFC 5322 date-time in UTC, e.g. `Sun, 06 Dec 2026 01:43:00 +0000`. */
export function formatRfc5322Date(date: Date = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return (
		`${DAYS[date.getUTCDay()]}, ${pad(date.getUTCDate())} ${MONTHS[date.getUTCMonth()]} ` +
		`${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:` +
		`${pad(date.getUTCSeconds())} +0000`
	);
}

function domainFromAddress(from: string): string {
	const at = from.lastIndexOf("@");
	if (at <= 0 || at === from.length - 1) return "localhost";
	return from.slice(at + 1).replace(/[>\s]/g, "");
}

/** Globally unique Message-ID like `<hex@sender-domain>`. */
export function generateMessageId(from: string): string {
	const id = randomBytes(16).toString("hex");
	return `<${id}@${domainFromAddress(from)}>`;
}

/**
 * Normalize a caller-supplied Message-ID into `<local@domain>` form.
 * Rejects empty / malformed values so we never emit an invalid header.
 */
export function normalizeMessageId(messageId: string, from: string): string {
	const trimmed = messageId.trim();
	if (!trimmed) {
		throw new Error("messageId must not be empty");
	}
	const bare = trimmed.replace(/^<|>$/g, "").trim();
	if (!bare || /[\r\n\u0000\s]/.test(bare)) {
		throw new Error("messageId must be a single-line atom without whitespace");
	}
	const at = bare.indexOf("@");
	if (at <= 0 || at !== bare.lastIndexOf("@") || at === bare.length - 1) {
		throw new Error("messageId must look like local@domain");
	}
	// Keep caller domain; from is unused but documents the fallback path for generateMessageId.
	void from;
	return `<${bare}>`;
}

function isAsciiPrintableSubject(subject: string): boolean {
	// Allow ASCII printable (including space); no DEL or controls.
	return /^[\x20-\x7E]*$/.test(subject);
}

/**
 * RFC 2047 encoded-word (UTF-8, Base64). Encoded-words stay ≤75 chars and never
 * split a multibyte UTF-8 character. Multiple words are folded with CRLF+SPACE
 * so no physical line exceeds the RFC 5322 preferred 78-octet limit for the
 * Subject header field (accounting for `Subject: ` on the first line).
 */
export function encodeSubjectHeader(subject: string): string {
	if (isAsciiPrintableSubject(subject)) {
		return subject;
	}

	// Encoded-word overhead: `=?UTF-8?B?` (10) + `?=` (2) = 12.
	// First physical line is `Subject: ` (9) + encoded-word → first word ≤ 69 chars
	// → base64 ≤ 56 (multiple of 4) → 42 raw bytes.
	// Continuation lines are ` ` (1) + encoded-word ≤ 75 → 45 raw bytes.
	const firstMaxRawBytes = 42;
	const contMaxRawBytes = 45;
	const words: string[] = [];
	let chunk = "";
	let chunkBytes = 0;
	let maxRawBytes = firstMaxRawBytes;

	const flush = () => {
		if (!chunk) return;
		words.push(`=?UTF-8?B?${Buffer.from(chunk, "utf8").toString("base64")}?=`);
		chunk = "";
		chunkBytes = 0;
		maxRawBytes = contMaxRawBytes;
	};

	for (const char of subject) {
		const charBytes = Buffer.byteLength(char, "utf8");
		if (chunk && chunkBytes + charBytes > maxRawBytes) {
			flush();
		}
		chunk += char;
		chunkBytes += charBytes;
	}
	flush();

	return words.join("\r\n ");
}

function plainFallback(params: ComposeParams): string {
	if (params.text != null && params.text !== "") return params.text;
	if (params.html) return params.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
	return "";
}

export function buildOutboundMime(params: ComposeParams): ComposeResult {
	const includeBcc = params.includeBccHeader !== false;
	const messageId = params.messageId
		? normalizeMessageId(params.messageId, params.from)
		: generateMessageId(params.from);
	const date = formatRfc5322Date(params.date ?? new Date());
	const subject = encodeSubjectHeader(params.subject);

	const headers = [
		`From: ${params.from}`,
		`To: ${params.to.join(", ")}`,
	];
	if (params.cc?.length) headers.push(`Cc: ${params.cc.join(", ")}`);
	if (includeBcc && params.bcc?.length) headers.push(`Bcc: ${params.bcc.join(", ")}`);
	headers.push(`Subject: ${subject}`);
	headers.push(`Date: ${date}`);
	headers.push(`Message-ID: ${messageId}`);
	if (params.inReplyTo) {
		headers.push(`In-Reply-To: ${normalizeMessageId(params.inReplyTo, params.from)}`);
	}
	if (params.references?.length) {
		const refs = params.references.map((id) => normalizeMessageId(id, params.from));
		headers.push(`References: ${refs.join(" ")}`);
	}
	headers.push("MIME-Version: 1.0");

	const plain = plainFallback(params);
	const html = params.html?.trim() ? params.html : null;

	if (!html) {
		headers.push("Content-Type: text/plain; charset=utf-8");
		headers.push("Content-Transfer-Encoding: 8bit");
		headers.push("");
		return {
			raw: `${headers.join("\r\n")}\r\n${plain.replace(/\r?\n/g, "\r\n")}`,
			messageId,
		};
	}

	const boundary = `boundary_${Date.now().toString(36)}`;
	headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
	headers.push("");
	const parts = [
		`--${boundary}`,
		"Content-Type: text/plain; charset=utf-8",
		"Content-Transfer-Encoding: 8bit",
		"",
		plain.replace(/\r?\n/g, "\r\n"),
		`--${boundary}`,
		"Content-Type: text/html; charset=utf-8",
		"Content-Transfer-Encoding: 8bit",
		"",
		html.replace(/\r?\n/g, "\r\n"),
		`--${boundary}--`,
		"",
	];
	return {
		raw: `${headers.join("\r\n")}\r\n${parts.join("\r\n")}`,
		messageId,
	};
}
