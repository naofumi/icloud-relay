import { ImapFlow } from "imapflow";
import { buildOutboundMime } from "./compose";
import type { MailCredentials } from "./credentials";
import {
	attachmentsFromStructure,
	decodeMimeFilename,
	findStructurePart,
	isFetchableAttachmentPart,
	parseRawMessage,
	snippetFromText,
	structureContentType,
	structureHasRealAttachment,
	textBodyPartsFromStructure,
	textPartsEncodedSize,
	type StructureNode,
} from "./mime";
import {
	DEFAULT_BODY_CHARS,
	DEFAULT_SEARCH_LIMIT,
	ICLOUD_IMAP,
	MAX_ATTACHMENT_BYTES,
	MAX_BODY_CHARS,
	MAX_DOWNLOAD_BYTES,
	MAX_SEARCH_LIMIT,
	MAX_SEARCH_SCAN_UIDS,
	SNIPPET_CHARS,
	ALLOWED_APPEND_FLAGS,
	ICLOUD_DRAFTS_FOLDER,
	ICLOUD_SENT_FOLDER,
	type AttachmentBytes,
	type DraftParams,
	type DraftResult,
	type FlagParams,
	type FolderInfo,
	type GetAttachmentParams,
	type MessageBody,
	type MessageSummary,
	type ReadParams,
	type SearchParams,
	type SearchResult,
} from "./types";

export type SentSaveResult = {
	savedToSent: boolean;
	sentFolder?: string;
	sentSaveReason?: string;
	/** True when a matching Message-ID was already in Sent (no APPEND). */
	alreadyPresent?: boolean;
};

export type MailSessionOptions = {
	credentials: MailCredentials;
	host?: string;
	port?: number;
	secure?: boolean;
	logger?: false;
};

type AddressLike = {
	name?: string | null;
	address?: string | null;
};

type SearchCursor = {
	before: string;
	beforeUid: number;
};

function mailboxUidValidity(client: ImapFlow): number {
	if (!client.mailbox) {
		throw new Error("No mailbox selected");
	}
	return Number(client.mailbox.uidValidity ?? 0);
}

function normalizeReferences(value: unknown): string[] {
	if (value == null) return [];
	if (Array.isArray(value)) return value.map(String).filter(Boolean);
	if (typeof value === "string") return value.split(/\s+/).filter(Boolean);
	return [String(value)].filter(Boolean);
}

function normalizeFetchHeaders(
	headers: Map<string, string | string[]> | Buffer | Record<string, unknown> | null | undefined,
): Map<string, string | string[]> {
	const out = new Map<string, string | string[]>();
	if (!headers) return out;
	if (Buffer.isBuffer(headers)) {
		const text = headers.toString("utf8");
		for (const line of text.split(/\r?\n/)) {
			const idx = line.indexOf(":");
			if (idx <= 0) continue;
			const key = line.slice(0, idx).trim().toLowerCase();
			const value = line.slice(idx + 1).trim();
			if (!key) continue;
			const prev = out.get(key);
			if (prev == null) out.set(key, value);
			else if (Array.isArray(prev)) prev.push(value);
			else out.set(key, [prev, value]);
		}
		return out;
	}
	if (headers instanceof Map) {
		for (const [key, value] of headers.entries()) {
			out.set(String(key).toLowerCase(), value);
		}
		return out;
	}
	if (typeof headers === "object") {
		for (const [key, value] of Object.entries(headers)) {
			if (value == null) continue;
			out.set(key.toLowerCase(), Array.isArray(value) ? value.map(String) : String(value));
		}
	}
	return out;
}

function formatAddresses(list: AddressLike[] | undefined): string[] {
	if (!list?.length) return [];
	return list
		.map((entry) => {
			const address = entry.address?.trim();
			if (!address) return null;
			const name = entry.name?.trim();
			return name ? `${name} <${address}>` : address;
		})
		.filter((value): value is string => Boolean(value));
}

function clampBodyChars(maxChars: number | undefined): number {
	const value = maxChars ?? DEFAULT_BODY_CHARS;
	return Math.min(MAX_BODY_CHARS, Math.max(200, Math.floor(value)));
}

function truncateText(value: string | null | undefined, maxChars: number): {
	text: string | null;
	truncated: boolean;
} {
	if (value == null) return { text: null, truncated: false };
	if (value.length <= maxChars) return { text: value, truncated: false };
	return { text: `${value.slice(0, maxChars)}\n…[truncated]`, truncated: true };
}

function parseSearchDate(value: string, field: string): Date {
	const trimmed = value.trim();
	if (!trimmed) {
		throw new Error(`Invalid ${field} date: empty. Use ISO-8601 (e.g. 2026-11-01 or 2026-11-01T00:00:00Z).`);
	}
	if (/^(yesterday|today|tomorrow)$/i.test(trimmed)) {
		throw new Error(
			`Invalid ${field} date: "${value}". Relative words are not supported; use ISO-8601 (e.g. 2026-11-01).`,
		);
	}
	const parsed = new Date(trimmed);
	if (Number.isNaN(parsed.getTime())) {
		throw new Error(
			`Invalid ${field} date: "${value}". Use ISO-8601 (e.g. 2026-11-01 or 2026-11-01T00:00:00Z).`,
		);
	}
	return parsed;
}

function parseLimit(limit: number | undefined): number {
	if (limit === undefined) return DEFAULT_SEARCH_LIMIT;
	if (!Number.isFinite(limit) || limit < 1 || !Number.isInteger(limit)) {
		throw new Error(`Invalid limit: ${limit}. Use an integer from 1 to ${MAX_SEARCH_LIMIT}.`);
	}
	if (limit > MAX_SEARCH_LIMIT) {
		throw new Error(`limit ${limit} exceeds max ${MAX_SEARCH_LIMIT}.`);
	}
	return limit;
}

function encodeCursor(cursor: SearchCursor): string {
	return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor(raw: string): SearchCursor {
	try {
		const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as SearchCursor;
		if (typeof parsed.before !== "string" || typeof parsed.beforeUid !== "number") {
			throw new Error("bad shape");
		}
		parseSearchDate(parsed.before, "cursor.before");
		return parsed;
	} catch {
		throw new Error(`Invalid search cursor. Re-run search without cursor.`);
	}
}

function mapImapError(error: unknown, folder: string): Error {
	const err = error as {
		message?: string;
		mailboxMissing?: boolean;
		responseText?: string;
		response?: string;
	};
	const message = err?.message ?? String(error);
	const detail = [err?.responseText, err?.response, message].filter(Boolean).join(" ");
	if (
		err?.mailboxMissing ||
		/mailbox not found|nonexistent|doesn't exist|unknown mailbox|NO \[?TRYCREATE\]?/i.test(detail)
	) {
		return new Error(`Folder not found: "${folder}". Use mail_list_folders and the exact listed path.`);
	}
	if (/Command failed/i.test(message)) {
		return new Error(
			`IMAP command failed for folder "${folder}". ${detail}. If this is a Japanese path, use the exact path from mail_list_folders (Unicode normalization is applied automatically).`,
		);
	}
	return error instanceof Error ? error : new Error(message);
}

async function resolveFolderPath(client: ImapFlow, requested: string): Promise<string> {
	const wantedNfc = requested.normalize("NFC");
	try {
		const boxes = await client.list();
		const exact = boxes.find((box) => box.path === requested);
		if (exact) return exact.path;
		const byNfc = boxes.find((box) => box.path.normalize("NFC") === wantedNfc);
		if (byNfc) return byNfc.path;
		const byNfd = boxes.find((box) => box.path.normalize("NFD") === requested.normalize("NFD"));
		if (byNfd) return byNfd.path;
	} catch {
		/* fall through and try the requested path */
	}
	return requested;
}

function buildMimeDraft(params: DraftParams, from: string): { raw: string; messageId: string } {
	return buildOutboundMime({
		from,
		to: params.to,
		cc: params.cc,
		bcc: params.bcc,
		subject: params.subject,
		text: params.text,
		html: params.html,
		includeBccHeader: true,
		inReplyTo: params.inReplyTo,
		references: params.references,
	});
}

function sameMailboxPath(a: string, b: string): boolean {
	return (
		a === b ||
		a.normalize("NFC") === b.normalize("NFC") ||
		a.normalize("NFD") === b.normalize("NFD")
	);
}

/**
 * Resolve the Drafts mailbox: prefer IMAP \Drafts special-use, else iCloud's
 * "Drafts" name (NFC/NFD aware via resolveFolderPath).
 */
export async function resolveDraftsFolder(client: ImapFlow): Promise<string> {
	try {
		const boxes = await client.list();
		const bySpecial = boxes.find((box) => box.specialUse === "\\Drafts");
		if (bySpecial?.path) return bySpecial.path;
		const wanted = ICLOUD_DRAFTS_FOLDER.normalize("NFC");
		const byName = boxes.find(
			(box) =>
				box.path === ICLOUD_DRAFTS_FOLDER ||
				box.path.normalize("NFC") === wanted ||
				box.name?.normalize("NFC") === wanted,
		);
		if (byName?.path) return byName.path;
	} catch {
		/* fall through */
	}
	return resolveFolderPath(client, ICLOUD_DRAFTS_FOLDER);
}

/** True when `folder` is the account's Drafts mailbox (special-use or default name). */
export async function isDraftsMailbox(client: ImapFlow, folder: string): Promise<boolean> {
	try {
		const boxes = await client.list();
		const bySpecial = boxes.find((box) => box.specialUse === "\\Drafts");
		if (bySpecial?.path && sameMailboxPath(bySpecial.path, folder)) return true;
		const wanted = ICLOUD_DRAFTS_FOLDER.normalize("NFC");
		if (
			sameMailboxPath(folder, ICLOUD_DRAFTS_FOLDER) ||
			folder.normalize("NFC") === wanted
		) {
			return true;
		}
		const drafts = await resolveDraftsFolder(client);
		return sameMailboxPath(drafts, folder);
	} catch {
		return sameMailboxPath(folder, ICLOUD_DRAFTS_FOLDER);
	}
}

/**
 * Validate caller-supplied APPEND flags against the system-flag allowlist.
 * Accepts with or without a leading backslash; returns canonical `\Flag` form.
 */
export function normalizeAppendFlags(flags: string[] | undefined): string[] {
	if (flags === undefined) return [];
	if (!Array.isArray(flags)) {
		throw new Error("flags must be an array of strings");
	}
	const allowed = new Map(
		ALLOWED_APPEND_FLAGS.map((flag) => [flag.toLowerCase(), flag] as const),
	);
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of flags) {
		if (typeof raw !== "string") {
			throw new Error("flags must be an array of strings");
		}
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const canonicalKey = (trimmed.startsWith("\\") ? trimmed : `\\${trimmed}`).toLowerCase();
		const allowedFlag = allowed.get(canonicalKey);
		if (!allowedFlag) {
			throw new Error(
				`Unsupported IMAP flag "${trimmed}". Allowed: ${ALLOWED_APPEND_FLAGS.join(", ")}`,
			);
		}
		if (seen.has(allowedFlag)) continue;
		seen.add(allowedFlag);
		out.push(allowedFlag);
	}
	return out;
}

/**
 * Flags for IMAP APPEND:
 * - Drafts mailbox → always `\Draft` + `\Seen`, merged with any caller flags.
 * - Any other folder → only caller flags (no automatic `\Draft`).
 */
export function appendFlagsForTarget(
	isDrafts: boolean,
	requestedFlags?: string[],
): string[] {
	const requested = normalizeAppendFlags(requestedFlags);
	if (!isDrafts) return requested;
	const merged = new Set<string>(["\\Draft", "\\Seen"]);
	for (const flag of requested) merged.add(flag);
	return [...merged];
}

async function withClient<T>(
	options: MailSessionOptions,
	fn: (client: ImapFlow) => Promise<T>,
): Promise<T> {
	const client = new ImapFlow({
		host: options.host ?? ICLOUD_IMAP.host,
		port: options.port ?? ICLOUD_IMAP.port,
		secure: options.secure ?? true,
		auth: {
			user: options.credentials.username,
			pass: options.credentials.password,
		},
		logger: options.logger ?? false,
	});

	try {
		await client.connect();
		return await fn(client);
	} finally {
		try {
			if (client.usable) {
				await client.logout();
			}
		} catch {
			client.close();
		}
	}
}

async function assertUidValidity(
	client: ImapFlow,
	folder: string,
	uidValidity: number,
): Promise<void> {
	const lock = await client.getMailboxLock(folder);
	try {
		const current = mailboxUidValidity(client);
		if (current !== uidValidity) {
			throw new Error(
				`UIDVALIDITY mismatch for ${folder}: expected ${uidValidity}, got ${current}. Re-run search.`,
			);
		}
	} finally {
		lock.release();
	}
}

function summaryFromFetch(
	folder: string,
	uidValidity: number,
	msg: {
		uid?: number;
		flags?: Set<string> | string[] | null;
		internalDate?: Date | string | null;
		envelope?: {
			subject?: string | null;
			from?: AddressLike[];
			to?: AddressLike[];
			cc?: AddressLike[];
			replyTo?: AddressLike[];
			messageId?: string | null;
			inReplyTo?: string | null;
		} | null;
		headers?: Map<string, string | string[]> | Buffer | Record<string, unknown> | null;
		bodyStructure?: unknown;
		size?: number | null;
	},
	snippet: string | null,
): MessageSummary {
	const headerMap = normalizeFetchHeaders(msg.headers);
	const referencesRaw = headerMap.get("references");
	const references =
		typeof referencesRaw === "string"
			? referencesRaw.split(/\s+/).filter(Boolean)
			: Array.isArray(referencesRaw)
				? referencesRaw.map(String)
				: [];
	const headerValue = (name: string): string | null => {
		const value = headerMap.get(name.toLowerCase());
		if (value == null) return null;
		return Array.isArray(value) ? value.join(", ") : String(value);
	};

	return {
		folder,
		uidValidity,
		uid: Number(msg.uid),
		flags: [...(msg.flags ?? [])],
		internalDate: msg.internalDate ? new Date(msg.internalDate).toISOString() : null,
		subject: msg.envelope?.subject ?? null,
		from: formatAddresses(msg.envelope?.from),
		to: formatAddresses(msg.envelope?.to),
		cc: formatAddresses(msg.envelope?.cc),
		replyTo: formatAddresses(msg.envelope?.replyTo),
		messageId: msg.envelope?.messageId ?? headerValue("message-id"),
		inReplyTo: msg.envelope?.inReplyTo ?? headerValue("in-reply-to"),
		references,
		listUnsubscribe: headerValue("list-unsubscribe"),
		listId: headerValue("list-id"),
		precedence: headerValue("precedence"),
		snippet,
		hasAttachments: structureHasRealAttachment(
			msg.bodyStructure as Parameters<typeof structureHasRealAttachment>[0],
		),
		size: typeof msg.size === "number" ? msg.size : null,
	};
}

async function peekSnippet(client: ImapFlow, uid: number): Promise<string | null> {
	try {
		const downloaded = await client.download(String(uid), undefined, { uid: true });
		if (!downloaded?.content) return null;
		const raw = await streamToString(downloaded.content, 64_000);
		const parsed = await parseRawMessage(raw);
		const text =
			typeof parsed.text === "string"
				? parsed.text
				: typeof parsed.html === "string"
					? parsed.html.replace(/<[^>]+>/g, " ")
					: null;
		return snippetFromText(text, SNIPPET_CHARS);
	} catch {
		return null;
	}
}

export async function listFolders(options: MailSessionOptions): Promise<FolderInfo[]> {
	return withClient(options, async (client) => {
		const boxes = await client.list();
		return boxes.map((box) => ({
			path: box.path,
			name: box.name,
			delimiter: box.delimiter ?? null,
			flags: [...(box.flags ?? [])],
			specialUse: box.specialUse ?? null,
			listed: Boolean(box.listed),
			subscribed: Boolean(box.subscribed),
		}));
	});
}

export async function searchMessages(
	options: MailSessionOptions,
	params: SearchParams,
): Promise<SearchResult> {
	const limit = parseLimit(params.limit);
	const since = params.since ? parseSearchDate(params.since, "since") : undefined;
	const before = params.before ? parseSearchDate(params.before, "before") : undefined;
	const cursor = params.cursor ? decodeCursor(params.cursor) : null;

	return withClient(options, async (client) => {
		const folder = await resolveFolderPath(client, params.folder);
		try {
			const lock = await client.getMailboxLock(folder);
			try {
				const uidValidity = mailboxUidValidity(client);
				const uids =
					(await client.search(
						{
							...(params.query ? { body: params.query } : {}),
							...(params.from ? { from: params.from } : {}),
							...(params.to ? { to: params.to } : {}),
							...(params.subject ? { subject: params.subject } : {}),
							...(since ? { since } : {}),
							...(before ? { before } : {}),
							...(params.unseen ? { seen: false } : {}),
						},
						{ uid: true },
					)) || [];

				const total = uids.length;
				const scanLimited = uids.length > MAX_SEARCH_SCAN_UIDS;
				const scanUids = scanLimited ? uids.slice(-MAX_SEARCH_SCAN_UIDS) : uids;

				const fetched: MessageSummary[] = [];
				if (scanUids.length) {
					for await (const msg of client.fetch(
						scanUids,
						{
							uid: true,
							flags: true,
							envelope: true,
							internalDate: true,
							size: true,
							bodyStructure: true,
							headers: [
								"list-unsubscribe",
								"list-id",
								"precedence",
								"message-id",
								"in-reply-to",
								"references",
							],
						},
						{ uid: true },
					)) {
						fetched.push(summaryFromFetch(folder, uidValidity, msg, null));
					}
				}

				fetched.sort((a, b) => {
					const at = a.internalDate ? Date.parse(a.internalDate) : 0;
					const bt = b.internalDate ? Date.parse(b.internalDate) : 0;
					if (bt !== at) return bt - at;
					return b.uid - a.uid;
				});

				let filtered = fetched;
				if (cursor) {
					const cursorTime = Date.parse(cursor.before);
					filtered = fetched.filter((msg) => {
						const t = msg.internalDate ? Date.parse(msg.internalDate) : 0;
						if (t < cursorTime) return true;
						if (t > cursorTime) return false;
						return msg.uid < cursor.beforeUid;
					});
				}

				const page = filtered.slice(0, limit);
				for (const msg of page) {
					// Skip snippet peeks on large messages to bound IMAP bandwidth.
					if (msg.size != null && msg.size > 64_000) {
						msg.snippet = null;
						continue;
					}
					msg.snippet = await peekSnippet(client, msg.uid);
				}

				const hasMore = filtered.length > limit || scanLimited;
				const last = page[page.length - 1];
				const nextCursor =
					hasMore && last?.internalDate
						? encodeCursor({ before: last.internalDate, beforeUid: last.uid })
						: null;

				return {
					folder,
					uidValidity,
					messages: page,
					total,
					hasMore,
					nextCursor,
					...(scanLimited ? { scanLimited: true } : {}),
				};
			} finally {
				lock.release();
			}
		} catch (error) {
			throw mapImapError(error, folder);
		}
	});
}

export async function readMessage(
	options: MailSessionOptions,
	params: ReadParams,
): Promise<MessageBody> {
	const maxChars = clampBodyChars(params.maxChars);
	return withClient(options, async (client) => {
		const folder = await resolveFolderPath(client, params.folder);
		try {
			await assertUidValidity(client, folder, params.uidValidity);
			const lock = await client.getMailboxLock(folder);
			try {
				const msg = await client.fetchOne(
					String(params.uid),
					{
						uid: true,
						flags: true,
						envelope: true,
						internalDate: true,
						size: true,
						bodyStructure: true,
						headers: [
							"list-unsubscribe",
							"list-id",
							"precedence",
							"message-id",
							"in-reply-to",
							"references",
						],
					},
					{ uid: true },
				);

				if (!msg || !msg.uid) {
					throw new Error(`Message UID ${params.uid} not found in ${folder}`);
				}

				const structure = msg.bodyStructure as StructureNode | null | undefined;
				const structureAttachments = attachmentsFromStructure(structure);
				const base = summaryFromFetch(folder, params.uidValidity, msg, null);
				const textParts = textBodyPartsFromStructure(structure);
				const encodedTextBytes = textPartsEncodedSize(textParts);

				if (encodedTextBytes !== null && encodedTextBytes > MAX_DOWNLOAD_BYTES) {
					return {
						...base,
						snippet: null,
						text: null,
						html: null,
						truncated: true,
						tooLarge: true,
						attachments: structureAttachments,
					};
				}

				if (!textParts.length) {
					return {
						...base,
						text: null,
						html: null,
						truncated: false,
						tooLarge: false,
						attachments: structureAttachments,
					};
				}

				const plainChunks: string[] = [];
				const htmlChunks: string[] = [];
				let remaining = MAX_DOWNLOAD_BYTES;
				let tooLarge = false;

				for (const part of textParts) {
					if (remaining <= 0) {
						tooLarge = true;
						break;
					}
					const downloaded = await client.download(String(params.uid), part.part, {
						uid: true,
						maxBytes: remaining,
					});
					if (!downloaded?.content) continue;
					let decoded: string;
					try {
						decoded = await streamToString(downloaded.content, remaining);
					} catch {
						tooLarge = true;
						break;
					}
					const used = Buffer.byteLength(decoded, "utf8");
					if (used > remaining) {
						tooLarge = true;
						break;
					}
					remaining -= used;
					if (part.kind === "html") htmlChunks.push(decoded);
					else plainChunks.push(decoded);
				}

				if (tooLarge) {
					return {
						...base,
						snippet: null,
						text: null,
						html: null,
						truncated: true,
						tooLarge: true,
						attachments: structureAttachments,
					};
				}

				const textRaw = plainChunks.length ? plainChunks.join("\n\n") : null;
				const htmlRaw = htmlChunks.length ? htmlChunks.join("\n") : null;
				const textPart = truncateText(textRaw, maxChars);
				const htmlPart = truncateText(htmlRaw, maxChars);
				const snippet = snippetFromText(
					textRaw ?? htmlRaw?.replace(/<[^>]+>/g, " "),
					SNIPPET_CHARS,
				);

				return {
					...base,
					snippet,
					hasAttachments: structureAttachments.length > 0 || base.hasAttachments,
					text: textPart.text,
					html: htmlPart.text,
					truncated: textPart.truncated || htmlPart.truncated,
					tooLarge: false,
					attachments: structureAttachments,
				};
			} finally {
				lock.release();
			}
		} catch (error) {
			throw mapImapError(error, folder);
		}
	});
}

/**
 * Peek-download one attachment/inline file by IMAP part id.
 * Never sets \\Seen. Refuses non-attachment parts and over-cap sizes.
 */
export async function getAttachment(
	options: MailSessionOptions,
	params: GetAttachmentParams,
): Promise<AttachmentBytes> {
	const partId = String(params.part ?? "").trim();
	if (!partId) {
		throw new Error("part is required (IMAP bodystructure part number from mail_read)");
	}
	if (!/^\d+(?:\.\d+)*$/i.test(partId)) {
		throw new Error(`Invalid part id: ${partId}. Use a numeric IMAP part like "2" or "1.2".`);
	}
	const maxBytes =
		typeof params.maxBytes === "number" && Number.isFinite(params.maxBytes) && params.maxBytes > 0
			? Math.floor(params.maxBytes)
			: MAX_ATTACHMENT_BYTES;

	return withClient(options, async (client) => {
		const folder = await resolveFolderPath(client, params.folder);
		try {
			await assertUidValidity(client, folder, params.uidValidity);
			const lock = await client.getMailboxLock(folder);
			try {
				const msg = await client.fetchOne(
					String(params.uid),
					{ uid: true, bodyStructure: true, size: true },
					{ uid: true },
				);
				if (!msg || !msg.uid) {
					throw new Error(`Message UID ${params.uid} not found in ${folder}`);
				}

				const structure = msg.bodyStructure as StructureNode | undefined;
				const node = findStructurePart(structure, partId);
				if (!node) {
					throw new Error(`Part ${partId} not found in bodystructure for UID ${params.uid}`);
				}
				if (!isFetchableAttachmentPart(node)) {
					throw new Error(
						`Part ${partId} is not an attachment or inline file (refusing body/text parts)`,
					);
				}
				const declaredSize = typeof node.size === "number" ? node.size : null;
				if (declaredSize !== null && declaredSize > maxBytes) {
					throw new Error(
						`Attachment part ${partId} declared size ${declaredSize} exceeds cap of ${maxBytes} bytes`,
					);
				}

				const downloaded = await client.download(String(params.uid), partId, {
					uid: true,
					// Stop the IMAP pipeline shortly after our hard cap; we still enforce exactly.
					maxBytes: maxBytes + 1,
					decodeText: false,
				});
				if (!downloaded?.content) {
					throw new Error(`Attachment part ${partId} could not be downloaded`);
				}

				const bytes = await streamToBuffer(downloaded.content, maxBytes);
				const metaFilename =
					typeof downloaded.meta?.filename === "string" ? downloaded.meta.filename : null;
				const structureFilename =
					node.dispositionParameters?.filename ||
					node.dispositionParameters?.Filename ||
					node.parameters?.name ||
					node.parameters?.Name ||
					null;
				const filename =
					decodeMimeFilename(metaFilename) ??
					decodeMimeFilename(structureFilename) ??
					null;
				const contentType =
					(typeof downloaded.meta?.contentType === "string"
						? downloaded.meta.contentType.toLowerCase()
						: null) ?? structureContentType(node);

				return {
					folder,
					uidValidity: params.uidValidity,
					uid: params.uid,
					part: partId,
					filename,
					contentType,
					size: bytes.byteLength,
					bytes,
				};
			} finally {
				lock.release();
			}
		} catch (error) {
			throw mapImapError(error, folder);
		}
	});
}

export async function setSeenFlag(
	options: MailSessionOptions,
	params: FlagParams,
): Promise<{ folder: string; uidValidity: number; uid: number; flags: string[] }> {
	return withClient(options, async (client) => {
		const folder = await resolveFolderPath(client, params.folder);
		try {
			await assertUidValidity(client, folder, params.uidValidity);
			const lock = await client.getMailboxLock(folder);
			try {
				if (params.seen) {
					await client.messageFlagsAdd(String(params.uid), ["\\Seen"], { uid: true });
				} else {
					await client.messageFlagsRemove(String(params.uid), ["\\Seen"], { uid: true });
				}
				const msg = await client.fetchOne(
					String(params.uid),
					{ uid: true, flags: true },
					{ uid: true },
				);
				const flags = msg === false || !msg ? [] : [...(msg.flags ?? [])];
				return {
					folder,
					uidValidity: params.uidValidity,
					uid: params.uid,
					flags,
				};
			} finally {
				lock.release();
			}
		} catch (error) {
			throw mapImapError(error, folder);
		}
	});
}

export async function createDraft(
	options: MailSessionOptions,
	params: DraftParams,
): Promise<DraftResult & { messageId: string }> {
	return withClient(options, async (client) => {
		const folderRequested =
			params.folder?.trim() || (await resolveDraftsFolder(client));
		const folder = await resolveFolderPath(client, folderRequested);
		try {
			const { raw, messageId } = buildMimeDraft(params, options.credentials.username);
			const drafts = await isDraftsMailbox(client, folder);
			const flags = appendFlagsForTarget(drafts, params.flags);
			const result = await client.append(folder, raw, flags);
			if (!result) {
				throw new Error(`Failed to append draft to ${folder}`);
			}
			return {
				folder: result.destination || folder,
				uidValidity: Number(result.uidValidity ?? 0),
				uid: Number(result.uid ?? 0),
				messageId,
			};
		} catch (error) {
			throw mapImapError(error, folder);
		}
	});
}

/**
 * Fetch an original by folder+uid, build a threaded reply, and APPEND it as a draft.
 * Prefer this over send for agent-driven replies.
 */
export async function createReplyDraft(
	options: MailSessionOptions,
	params: import("./types").ReplyParams,
): Promise<
	DraftResult & {
		messageId: string;
		subject: string;
		to: string[];
		cc: string[];
		inReplyTo: string;
		references: string[];
	}
> {
	const original = await readMessage(options, {
		folder: params.folder,
		uidValidity: params.uidValidity,
		uid: params.uid,
	});
	const { buildReplyMime } = await import("./reply");
	const built = buildReplyMime(original, options.credentials.username, params, {
		includeBccHeader: true,
	});
	return withClient(options, async (client) => {
		const folderRequested =
			params.draftFolder?.trim() || (await resolveDraftsFolder(client));
		const folder = await resolveFolderPath(client, folderRequested);
		try {
			const drafts = await isDraftsMailbox(client, folder);
			const flags = appendFlagsForTarget(drafts, params.flags);
			const result = await client.append(folder, built.raw, flags);
			if (!result) {
				throw new Error(`Failed to append reply draft to ${folder}`);
			}
			return {
				folder: result.destination || folder,
				uidValidity: Number(result.uidValidity ?? 0),
				uid: Number(result.uid ?? 0),
				messageId: built.messageId,
				subject: built.subject,
				to: built.to,
				cc: built.cc,
				inReplyTo: built.inReplyTo,
				references: built.references,
			};
		} catch (error) {
			throw mapImapError(error, folder);
		}
	});
}

/**
 * Resolve the Sent mailbox: prefer IMAP \Sent special-use, else iCloud's
 * "Sent Messages" name (NFC/NFD aware via resolveFolderPath).
 */
export async function resolveSentFolder(client: ImapFlow): Promise<string> {
	try {
		const boxes = await client.list();
		const bySpecial = boxes.find((box) => box.specialUse === "\\Sent");
		if (bySpecial?.path) return bySpecial.path;
		const wanted = ICLOUD_SENT_FOLDER.normalize("NFC");
		const byName = boxes.find(
			(box) =>
				box.path === ICLOUD_SENT_FOLDER ||
				box.path.normalize("NFC") === wanted ||
				box.name?.normalize("NFC") === wanted,
		);
		if (byName?.path) return byName.path;
	} catch {
		/* fall through */
	}
	return resolveFolderPath(client, ICLOUD_SENT_FOLDER);
}

function messageIdSearchForms(messageId: string): string[] {
	const trimmed = messageId.trim();
	const bare = trimmed.replace(/^<|>$/g, "");
	const angled = bare ? `<${bare}>` : trimmed;
	return [...new Set([trimmed, angled, bare].filter(Boolean))];
}

export type SentLookupResult =
	| { found: true; sentFolder: string }
	| { found: false; sentFolder?: string; reason?: string };

/**
 * Look up Message-ID in the Sent mailbox (\\Sent / Sent Messages).
 * Used for confirm-token single-use checks before SMTP and by ensureSavedToSent.
 */
export async function findSentByMessageId(
	options: MailSessionOptions,
	messageId: string,
): Promise<SentLookupResult> {
	try {
		return await withClient(options, async (client) => {
			let folder: string;
			try {
				folder = await resolveSentFolder(client);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { found: false, reason: `sent_folder_unavailable: ${message}` };
			}

			try {
				const lock = await client.getMailboxLock(folder);
				try {
					for (const form of messageIdSearchForms(messageId)) {
						const uids =
							(await client.search({ header: { "message-id": form } }, { uid: true })) || [];
						if (uids.length > 0) {
							return { found: true, sentFolder: folder };
						}
					}
					return { found: false, sentFolder: folder };
				} finally {
					lock.release();
				}
			} catch (error) {
				const mapped = mapImapError(error, folder);
				return { found: false, sentFolder: folder, reason: mapped.message };
			}
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { found: false, reason: message };
	}
}

/**
 * After a confirmed SMTP send: if Sent lacks this Message-ID, APPEND the exact
 * RFC822 bytes with \Seen. Never duplicates. Failures are returned, not thrown.
 */
export async function ensureSavedToSent(
	options: MailSessionOptions,
	params: { raw: string; messageId: string },
): Promise<SentSaveResult> {
	try {
		return await withClient(options, async (client) => {
			let folder: string;
			try {
				folder = await resolveSentFolder(client);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return { savedToSent: false, sentSaveReason: `sent_folder_unavailable: ${message}` };
			}

			try {
				const lock = await client.getMailboxLock(folder);
				try {
					for (const form of messageIdSearchForms(params.messageId)) {
						const uids =
							(await client.search({ header: { "message-id": form } }, { uid: true })) || [];
						if (uids.length > 0) {
							return {
								savedToSent: true,
								sentFolder: folder,
								alreadyPresent: true,
							};
						}
					}

					const result = await client.append(folder, params.raw, ["\\Seen"]);
					if (!result) {
						return {
							savedToSent: false,
							sentFolder: folder,
							sentSaveReason: "append_failed",
						};
					}
					return {
						savedToSent: true,
						sentFolder: result.destination || folder,
					};
				} finally {
					lock.release();
				}
			} catch (error) {
				const mapped = mapImapError(error, folder);
				return {
					savedToSent: false,
					sentFolder: folder,
					sentSaveReason: mapped.message,
				};
			}
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { savedToSent: false, sentSaveReason: message };
	}
}

async function streamToBuffer(
	stream: ReadableStream | NodeJS.ReadableStream | null | undefined,
	maxBytes: number,
): Promise<Buffer> {
	if (!stream) return Buffer.alloc(0);
	if (typeof (stream as ReadableStream).getReader === "function") {
		const reader = (stream as ReadableStream).getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value) {
				total += value.byteLength;
				if (total > maxBytes) {
					try {
						await reader.cancel();
					} catch {
						/* ignore */
					}
					throw new Error(`Attachment exceeds ${maxBytes} bytes while streaming`);
				}
				chunks.push(value);
			}
		}
		return Buffer.concat(chunks.map((c) => Buffer.from(c)));
	}

	const nodeStream = stream as NodeJS.ReadableStream;
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of nodeStream) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.byteLength;
		if (total > maxBytes) {
			const destroyable = nodeStream as NodeJS.ReadableStream & {
				destroy?: (err?: Error) => void;
			};
			if (typeof destroyable.destroy === "function") {
				destroyable.destroy();
			}
			throw new Error(`Attachment exceeds ${maxBytes} bytes while streaming`);
		}
		chunks.push(buf);
	}
	return Buffer.concat(chunks);
}

async function streamToString(
	stream: ReadableStream | NodeJS.ReadableStream | null | undefined,
	maxBytes: number,
): Promise<string> {
	const buf = await streamToBuffer(stream, maxBytes).catch((error: unknown) => {
		if (error instanceof Error && /Attachment exceeds/.test(error.message)) {
			throw new Error(`Message body exceeds ${maxBytes} bytes`);
		}
		throw error;
	});
	return buf.toString("utf8");
}
