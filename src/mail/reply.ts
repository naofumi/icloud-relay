/**
 * Server-side reply composition: subject threading, In-Reply-To / References,
 * recipients, and inline quoting of the original.
 */

import { buildOutboundMime, formatRfc5322Date, type ComposeResult } from "./compose";
import type { MessageBody, ReplyParams } from "./types";

/** Strip display name / angle brackets → bare addr for comparisons and headers. */
export function bareEmail(value: string): string {
	const trimmed = value.trim();
	const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(trimmed);
	if (angle?.[1]) return angle[1].toLowerCase();
	return trimmed.toLowerCase();
}

function uniqueEmails(values: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const value of values) {
		const bare = bareEmail(value);
		if (!bare || !bare.includes("@") || seen.has(bare)) continue;
		seen.add(bare);
		out.push(bare);
	}
	return out;
}

/**
 * Decode a single RFC 2047 encoded-word or return the string unchanged.
 * Used so Re: detection works on encoded subjects before we re-encode outbound.
 */
export function decodeRfc2047Fragment(value: string): string {
	const trimmed = value.trim();
	if (!/=\?/.test(trimmed)) return trimmed;

	return trimmed
		.replace(/\r?\n[\t ]+/g, " ")
		.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_full, charset: string, enc: string, data: string) => {
			const cs = charset.toLowerCase();
			if (enc.toUpperCase() === "B") {
				const buf = Buffer.from(data.replace(/\s+/g, ""), "base64");
				if (cs === "utf-8" || cs === "utf8") return buf.toString("utf8");
				return buf.toString("latin1");
			}
			// Quoted-printable encoded-word
			const bytes: number[] = [];
			for (let i = 0; i < data.length; i++) {
				const ch = data[i]!;
				if (ch === "_") {
					bytes.push(0x20);
				} else if (ch === "=" && i + 2 < data.length) {
					bytes.push(Number.parseInt(data.slice(i + 1, i + 3), 16));
					i += 2;
				} else {
					bytes.push(ch.charCodeAt(0));
				}
			}
			const buf = Buffer.from(bytes);
			if (cs === "utf-8" || cs === "utf8") return buf.toString("utf8");
			return buf.toString("latin1");
		})
		.trim();
}

/** True when subject already starts with a reply prefix (Re: / RE: / re: …). */
export function hasReplyPrefix(subject: string): boolean {
	const decoded = decodeRfc2047Fragment(subject);
	return /^re\s*:/i.test(decoded.trim());
}

/** Add a single `Re: ` prefix unless one is already present. */
export function replySubject(originalSubject: string | null | undefined): string {
	const raw = (originalSubject ?? "").trim();
	if (!raw) return "Re: ";
	const decoded = decodeRfc2047Fragment(raw);
	if (hasReplyPrefix(decoded)) return decoded;
	return `Re: ${decoded}`;
}

/** Normalize a message-id to `<local@domain>` or null if unusable. */
export function normalizeMsgId(value: string | null | undefined): string | null {
	if (value == null) return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	const bare = trimmed.replace(/^<|>$/g, "").trim();
	if (!bare || !bare.includes("@") || /[\r\n\u0000\s]/.test(bare)) return null;
	return `<${bare}>`;
}

/**
 * Build References per RFC 5322 §3.6.4: prior References (if any) + original Message-ID.
 * Dedupes while preserving order.
 */
export function buildReferences(
	originalMessageId: string,
	originalReferences: string[] | null | undefined,
): string[] {
	const self = normalizeMsgId(originalMessageId);
	if (!self) {
		throw new Error("Cannot build References without a valid original Message-ID");
	}
	const out: string[] = [];
	const seen = new Set<string>();
	for (const entry of originalReferences ?? []) {
		const id = normalizeMsgId(entry);
		if (!id || seen.has(id)) continue;
		seen.add(id);
		out.push(id);
	}
	if (!seen.has(self)) {
		out.push(self);
	}
	return out;
}

export type ReplyRecipients = { to: string[]; cc: string[] };

/**
 * Default reply To: Reply-To else From, excluding the mailbox user.
 * When that is empty (mailbox user sent the original), fall back to the original
 * To recipients excluding self — same as Apple Mail / Gmail on a sent message.
 * If the original is self-to-self only, reply to self.
 * Reply-all: that To, plus original From/To/Cc excluding self and addresses already in To.
 */
export function replyRecipients(
	original: Pick<MessageBody, "from" | "to" | "cc" | "replyTo">,
	selfAddress: string,
	replyAll = false,
): ReplyRecipients {
	const self = bareEmail(selfAddress);
	const primarySource = original.replyTo.length ? original.replyTo : original.from;
	let to = uniqueEmails(primarySource).filter((addr) => addr !== self);

	if (!to.length) {
		// Own sent (or self-addressed) message: reply to original To, else self.
		to = uniqueEmails(original.to).filter((addr) => addr !== self);
		if (!to.length) {
			if (!self || !self.includes("@")) {
				throw new Error(
					"Cannot determine reply To: original has no Reply-To/From/To address and mailbox user is unset",
				);
			}
			to = [self];
		}
	}

	if (!replyAll) {
		return { to, cc: [] };
	}

	const toSet = new Set(to);
	// Include From even when Reply-To is set (common MUA reply-all), plus original To/Cc.
	const cc = uniqueEmails([...original.from, ...original.to, ...original.cc]).filter(
		(addr) => addr !== self && !toSet.has(addr),
	);
	return { to, cc };
}

function stripHtml(html: string): string {
	return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function quoteLines(body: string): string {
	const normalized = body.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	const lines = normalized.length ? normalized.split("\n") : [""];
	return lines.map((line) => `> ${line}`).join("\n");
}

/** Attribution + `> `-quoted body for the original message. */
export function formatQuoteBlock(original: MessageBody): string {
	const when = original.internalDate
		? formatRfc5322Date(new Date(original.internalDate))
		: "an unknown date";
	const sender = original.from[0] ?? "someone";
	const bodyText =
		original.text?.trim() ||
		(original.html ? stripHtml(original.html) : "") ||
		"";
	return `On ${when}, ${sender} wrote:\n${quoteLines(bodyText)}`;
}

/** Append the quote under the user's reply text (blank line between). */
export function appendQuote(userText: string | undefined, quote: string): string {
	const user = userText ?? "";
	if (!user.trim()) return quote;
	const trimmedEnd = user.replace(/\s+$/u, "");
	return `${trimmedEnd}\n\n${quote}`;
}

export type BuiltReply = ComposeResult & {
	to: string[];
	cc: string[];
	bcc: string[];
	subject: string;
	inReplyTo: string;
	references: string[];
	text: string;
	html?: string;
};

/**
 * Compose a threaded reply MIME from an already-fetched original message.
 */
export function buildReplyMime(
	original: MessageBody,
	selfAddress: string,
	params: Pick<
		ReplyParams,
		"text" | "html" | "replyAll" | "to" | "cc" | "bcc" | "subject"
	>,
	opts?: { date?: Date; messageId?: string; includeBccHeader?: boolean },
): BuiltReply {
	const originalId = normalizeMsgId(original.messageId);
	if (!originalId) {
		throw new Error(
			"Cannot reply: original message has no Message-ID (required for In-Reply-To / References)",
		);
	}

	// Caller-supplied to/cc/bcc are used as given (uniqueEmails only); never strip self.
	const hasExplicitTo = Boolean(params.to?.length);
	const computed =
		hasExplicitTo && params.cc !== undefined
			? { to: [] as string[], cc: [] as string[] }
			: replyRecipients(original, selfAddress, Boolean(params.replyAll));
	const to = hasExplicitTo ? uniqueEmails(params.to!) : computed.to;
	const cc = params.cc !== undefined ? uniqueEmails(params.cc) : computed.cc;
	const bcc = params.bcc?.length ? uniqueEmails(params.bcc) : [];
	if (!to.length) {
		throw new Error("Reply requires at least one To recipient");
	}

	const subject = params.subject != null ? params.subject : replySubject(original.subject);
	const references = buildReferences(originalId, original.references);
	const quote = formatQuoteBlock(original);
	const userText =
		params.text ?? (params.html?.trim() ? stripHtml(params.html) : undefined);
	const text = appendQuote(userText, quote);
	const html = params.html?.trim()
		? `${params.html.replace(/\s+$/u, "")}<br><br><pre>${escapeHtml(quote)}</pre>`
		: undefined;

	const composed = buildOutboundMime({
		from: bareEmail(selfAddress),
		to,
		cc: cc.length ? cc : undefined,
		bcc: bcc.length ? bcc : undefined,
		subject,
		text,
		html,
		includeBccHeader: opts?.includeBccHeader,
		date: opts?.date,
		messageId: opts?.messageId,
		inReplyTo: originalId,
		references,
	});

	return {
		...composed,
		to,
		cc,
		bcc,
		subject,
		inReplyTo: originalId,
		references,
		text,
		html,
	};
}
