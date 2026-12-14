import net from "node:net";

export type FakeMessage = {
	uid: number;
	flags: Set<string>;
	internalDate: Date;
	raw: string;
	subject: string;
	from: string;
	to: string;
	cc?: string;
	replyTo?: string;
	messageId?: string;
	inReplyTo?: string;
	references?: string;
	listUnsubscribe?: string;
	listId?: string;
	precedence?: string;
	/** Optional BODYSTRUCTURE override (IMAP s-expression string). */
	bodyStructure?: string;
};

export type FakeMailbox = {
	path: string;
	uidValidity: number;
	uidNext: number;
	messages: FakeMessage[];
	/** RFC 6154 special-use flag, e.g. "\\Sent". */
	specialUse?: string;
};

export type FakeImapServerOptions = {
	mailboxes?: FakeMailbox[];
	/** When true, APPEND commands receive NO (for Sent-save failure tests). */
	rejectAppend?: boolean;
};

function quote(path: string): string {
	return `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Decode IMAP mailbox modified UTF-7 (RFC 3501) to Unicode. */
export function decodeModifiedUtf7(input: string): string {
	return input.replace(/&([^-]*)-/g, (_full, encoded: string) => {
		if (encoded === "") return "&";
		const b64 = encoded.replace(/,/g, "/");
		const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
		const buf = Buffer.from(padded, "base64");
		return buf.swap16().toString("utf16le");
	});
}

function resolveMailboxPath(
	mailboxes: Map<string, FakeMailbox>,
	requested: string,
): FakeMailbox | null {
	const decoded = decodeModifiedUtf7(requested);
	const candidates = [requested, decoded, decoded.normalize("NFC"), decoded.normalize("NFD")];
	for (const candidate of candidates) {
		const hit = mailboxes.get(candidate);
		if (hit) return hit;
	}
	return (
		[...mailboxes.values()].find(
			(box) =>
				box.path === decoded ||
				box.path.normalize("NFC") === decoded.normalize("NFC") ||
				box.path.normalize("NFD") === decoded.normalize("NFD"),
		) ?? null
	);
}

/** Log of BODY section fetches (for asserting attachments were not downloaded). */
export type FakeBodyFetch = {
	uid: number;
	section: string;
	/** Partial origin when the client asked for a byte window. */
	origin?: number;
};

export class FakeImapServer {
	private server: net.Server | null = null;
	readonly mailboxes: Map<string, FakeMailbox>;
	rejectAppend: boolean;
	/** Every BODY / BODY.PEEK section served (lowercase section key, e.g. `1`, `2`, `text`). */
	readonly bodyFetches: FakeBodyFetch[] = [];
	/** Numeric part body fetches only (shared with bodyFetches for attachment tests). */
	readonly partBodyFetches: Array<{ uid: number; section: string }> = [];

	constructor(mailboxesOrOptions?: FakeMailbox[] | FakeImapServerOptions) {
		const options: FakeImapServerOptions = Array.isArray(mailboxesOrOptions)
			? { mailboxes: mailboxesOrOptions }
			: (mailboxesOrOptions ?? {});
		this.mailboxes = new Map(
			(options.mailboxes ?? defaultMailboxes()).map((box) => [box.path, box]),
		);
		this.rejectAppend = options.rejectAppend ?? false;
	}

	clearBodyFetches(): void {
		this.bodyFetches.length = 0;
		this.partBodyFetches.length = 0;
	}

	async listen(host = "127.0.0.1", port = 0): Promise<{ host: string; port: number }> {
		this.server = net.createServer((socket) => this.handleConnection(socket));
		await new Promise<void>((resolve, reject) => {
			this.server!.once("error", reject);
			this.server!.listen(port, host, () => resolve());
		});
		const address = this.server.address();
		if (!address || typeof address === "string") {
			throw new Error("Failed to bind fake IMAP server");
		}
		return { host, port: address.port };
	}

	async close(): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			if (!this.server) {
				resolve();
				return;
			}
			this.server.close((error) => (error ? reject(error) : resolve()));
		});
		this.server = null;
	}

	private handleConnection(socket: net.Socket): void {
		let buffer = Buffer.alloc(0);
		let selected: FakeMailbox | null = null;
		let authenticated = false;
		let awaitingAuthTag: string | null = null;
		/** Remaining APPEND/literal bytes (IMAP `{n}` is octet count, not JS string length). */
		let literalLeft = 0;
		let literalCallback: ((data: string) => void) | null = null;
		const literalChunks: Buffer[] = [];

		const write = (line: string) => {
			socket.write(`${line}\r\n`);
		};

		write("* OK Fake IMAP ready");

		const handleLine = (line: string) => {
			if (awaitingAuthTag) {
				const tag = awaitingAuthTag;
				awaitingAuthTag = null;
				if (line.trim() === "*") {
					write(`${tag} NO AUTHENTICATE cancelled`);
					return;
				}
				authenticated = true;
				write(`${tag} OK AUTHENTICATE completed`);
				return;
			}

			const match = /^(\S+)\s+(.+)$/.exec(line);
			if (!match) {
				write("* BAD malformed");
				return;
			}
			const [, tag, rest] = match;
			const upper = rest.toUpperCase();

			if (upper.startsWith("CAPABILITY")) {
				write("* CAPABILITY IMAP4rev1 AUTH=PLAIN AUTH=LOGIN UIDPLUS SPECIAL-USE");
				write(`${tag} OK CAPABILITY completed`);
				return;
			}

			if (upper.startsWith("LOGIN ")) {
				authenticated = true;
				write(`${tag} OK LOGIN completed`);
				return;
			}

			if (upper.startsWith("AUTHENTICATE PLAIN")) {
				const inline = rest.slice("AUTHENTICATE PLAIN".length).trim();
				if (inline) {
					authenticated = true;
					write(`${tag} OK AUTHENTICATE completed`);
					return;
				}
				awaitingAuthTag = tag;
				write("+");
				return;
			}

			if (upper.startsWith("AUTHENTICATE ")) {
				write(`${tag} NO AUTHENTICATE not implemented`);
				return;
			}

			if (upper === "LOGOUT") {
				write("* BYE Logging out");
				write(`${tag} OK LOGOUT completed`);
				socket.end();
				return;
			}

			if (upper === "NOOP") {
				write(`${tag} OK NOOP completed`);
				return;
			}

			if (!authenticated) {
				write(`${tag} NO authenticate first`);
				return;
			}

			if (upper.startsWith("LIST ") || upper.startsWith("LSUB ")) {
				const kind = upper.startsWith("LIST") ? "LIST" : "LSUB";
				const args = parseListArgs(rest);
				if (args.reference === "" && (args.mailbox === "" || args.mailbox === '""')) {
					write(`* ${kind} (\\Noselect) "/" ""`);
					write(`${tag} OK ${kind} completed`);
					return;
				}
				const matched = matchMailboxes([...this.mailboxes.keys()], args.reference, args.mailbox);
				for (const path of matched) {
					const box = this.mailboxes.get(path);
					const flags = ["\\HasNoChildren"];
					if (box?.specialUse) flags.push(box.specialUse);
					write(`* ${kind} (${flags.join(" ")}) "/" ${quote(path)}`);
				}
				write(`${tag} OK ${kind} completed`);
				return;
			}

			if (upper.startsWith("NAMESPACE")) {
				write(`* NAMESPACE (("" "/")) NIL NIL`);
				write(`${tag} OK NAMESPACE completed`);
				return;
			}

			if (upper.startsWith("SELECT ") || upper.startsWith("EXAMINE ")) {
				const pathMatch = /"(.*?)"\s*$/.exec(rest) ?? /\s(\S+)\s*$/.exec(rest);
				const requested = pathMatch?.[1]?.replace(/\\"/g, '"') ?? "INBOX";
				selected = resolveMailboxPath(this.mailboxes, requested);
				if (!selected) {
					write(`${tag} NO mailbox not found`);
					return;
				}
				write(`* ${selected.messages.length} EXISTS`);
				write(`* OK [UIDVALIDITY ${selected.uidValidity}] UIDs valid`);
				write(`* OK [UIDNEXT ${selected.uidNext}] Predicted next UID`);
				write(`* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)`);
				write(
					`* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft \\*)] Flags permitted`,
				);
				write(`${tag} OK [READ-WRITE] SELECT completed`);
				return;
			}

			if (upper.startsWith("UID SEARCH") || upper.startsWith("SEARCH")) {
				if (!selected) {
					write(`${tag} NO no mailbox selected`);
					return;
				}
				const criteria = parseSearchCriteria(rest);
				const uids = selected.messages
					.filter((msg) => messageMatchesSearch(msg, criteria))
					.map((msg) => msg.uid);
				write(`* SEARCH ${uids.join(" ")}`.trimEnd());
				write(`${tag} OK SEARCH completed`);
				return;
			}

			if (upper.startsWith("UID FETCH") || upper.startsWith("FETCH")) {
				if (!selected) {
					write(`${tag} NO no mailbox selected`);
					return;
				}
				const uidMode = upper.startsWith("UID ");
				const seqMatch = /FETCH\s+(\S+)/i.exec(rest);
				const sequence = seqMatch?.[1] ?? "";
				const uids = expandSequence(sequence, selected.messages.map((m) => m.uid));
				const headerFields = parseHeaderFields(rest);
				const bodySections = parseBodySections(rest);
				const wantsMeta =
					/FLAGS|ENVELOPE|INTERNALDATE|RFC822\.SIZE|BODYSTRUCTURE|UID\b/i.test(rest) ||
					headerFields.length > 0 ||
					bodySections.length === 0;
				for (const id of uids) {
					const msg = uidMode
						? selected.messages.find((m) => m.uid === id)
						: selected.messages[id - 1];
					if (!msg) continue;
					const seq = selected.messages.indexOf(msg) + 1;
					const flags = [...msg.flags].join(" ");
					const envelope = buildEnvelope(msg);
					const structure =
						msg.bodyStructure ??
						`("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" ${Buffer.byteLength(msg.raw)} ${msg.raw.split("\n").length} NIL NIL NIL NIL)`;

					const atoms: string[] = [];
					if (/\bUID\b/i.test(rest) || uidMode) atoms.push(`UID ${msg.uid}`);
					if (/FLAGS/i.test(rest)) atoms.push(`FLAGS (${flags})`);
					if (/INTERNALDATE/i.test(rest)) {
						atoms.push(`INTERNALDATE "${formatImapDate(msg.internalDate)}"`);
					}
					if (/RFC822\.SIZE/i.test(rest)) {
						atoms.push(`RFC822.SIZE ${Buffer.byteLength(msg.raw)}`);
					}
					if (/ENVELOPE/i.test(rest)) atoms.push(`ENVELOPE ${envelope}`);
					if (/BODYSTRUCTURE/i.test(rest)) atoms.push(`BODYSTRUCTURE ${structure}`);

					const literals: Array<{ atom: string; data: Buffer }> = [];

					if (headerFields.length) {
						const headerBlock = extractHeaderFields(msg, headerFields);
						literals.push({
							atom: `BODY[HEADER.FIELDS (${headerFields.join(" ")})]`,
							data: Buffer.from(headerBlock),
						});
					}

					const indexed = indexMimeParts(msg.raw);
					for (const section of bodySections) {
						const payload = resolveBodySection(indexed, section);
						if (!payload) continue;
						this.bodyFetches.push({
							uid: msg.uid,
							section: section.name.toLowerCase(),
							origin: section.origin,
						});
						const sectionName = section.name.trim();
						if (/^\d+(?:\.\d+)*$/i.test(sectionName)) {
							this.partBodyFetches.push({ uid: msg.uid, section: sectionName });
						}
						const label =
							section.origin != null
								? `BODY[${section.name}]<${section.origin}>`
								: `BODY[${section.name}]`;
						literals.push({ atom: label, data: payload });
					}

					if (!atoms.length && !literals.length && wantsMeta) {
						atoms.push(
							`UID ${msg.uid}`,
							`FLAGS (${flags})`,
							`INTERNALDATE "${formatImapDate(msg.internalDate)}"`,
							`RFC822.SIZE ${Buffer.byteLength(msg.raw)}`,
							`ENVELOPE ${envelope}`,
							`BODYSTRUCTURE ${structure}`,
						);
					}

					if (!literals.length) {
						write(`* ${seq} FETCH (${atoms.join(" ")})`);
						continue;
					}

					const head = atoms.length ? `${atoms.join(" ")} ` : "";
					const first = literals[0]!;
					socket.write(
						`* ${seq} FETCH (${head}${first.atom} {${first.data.byteLength}}\r\n`,
					);
					socket.write(first.data);
					for (let i = 1; i < literals.length; i += 1) {
						const lit = literals[i]!;
						socket.write(` ${lit.atom} {${lit.data.byteLength}}\r\n`);
						socket.write(lit.data);
					}
					socket.write(")\r\n");
				}
				write(`${tag} OK FETCH completed`);
				return;
			}

			if (upper.startsWith("UID STORE") || upper.startsWith("STORE")) {
				if (!selected) {
					write(`${tag} NO no mailbox selected`);
					return;
				}
				const storeMatch =
					/STORE\s+(\d+)\s+([+-]?)FLAGS(?:\.SILENT)?\s+\((.+)\)/i.exec(rest);
				if (!storeMatch) {
					write(`${tag} BAD STORE`);
					return;
				}
				const uid = Number(storeMatch[1]);
				const mode = storeMatch[2];
				const flagList = storeMatch[3].split(/\s+/).filter(Boolean);
				const msg = selected.messages.find((m) => m.uid === uid);
				if (!msg) {
					write(`${tag} NO message not found`);
					return;
				}
				if (mode === "+") {
					for (const flag of flagList) msg.flags.add(flag);
				} else if (mode === "-") {
					for (const flag of flagList) msg.flags.delete(flag);
				} else {
					msg.flags = new Set(flagList);
				}
				const seq = selected.messages.indexOf(msg) + 1;
				write(`* ${seq} FETCH (UID ${msg.uid} FLAGS (${[...msg.flags].join(" ")}))`);
				write(`${tag} OK STORE completed`);
				return;
			}

			if (upper.startsWith("APPEND ")) {
				const appendMatch =
					/APPEND\s+(".*?"|\S+)\s*(?:\((.*?)\))?\s*(?:"[^"]*")?\s*\{(\d+)\}/i.exec(rest);
				if (!appendMatch) {
					write(`${tag} BAD APPEND`);
					return;
				}
				const path = appendMatch[1].replace(/^"|"$/g, "");
				const flags = new Set((appendMatch[2] ?? "").split(/\s+/).filter(Boolean));
				const size = Number(appendMatch[3]);
				const box = resolveMailboxPath(this.mailboxes, path);
				if (!box) {
					write(`${tag} NO mailbox not found`);
					return;
				}
				if (this.rejectAppend) {
					write(`${tag} NO [ALERT] APPEND rejected by fixture`);
					return;
				}
				write("+ Ready for literal data");
				literalLeft = size;
				literalChunks.length = 0;
				literalCallback = (raw) => {
					const uid = box.uidNext++;
					const messageId = /Message-ID:\s*(\S+)/i.exec(raw)?.[1]?.trim();
					box.messages.push({
						uid,
						flags,
						internalDate: new Date(),
						raw,
						subject: /Subject:\s*(.*)/i.exec(raw)?.[1]?.trim() ?? "",
						from: /From:\s*(.*)/i.exec(raw)?.[1]?.trim() ?? "",
						to: /To:\s*(.*)/i.exec(raw)?.[1]?.trim() ?? "",
						messageId,
					});
					write(`${tag} OK [APPENDUID ${box.uidValidity} ${uid}] APPEND completed`);
				};
				return;
			}

			if (upper.startsWith("ID ") || upper === "ID") {
				write(`${tag} OK ID completed`);
				return;
			}

			if (upper.startsWith("ENABLE ") || upper.startsWith("STATUS ")) {
				write(`${tag} OK completed`);
				return;
			}

			write(`${tag} BAD command not implemented`);
		};

		socket.on("data", (chunk) => {
			buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);

			for (;;) {
				if (literalLeft > 0) {
					if (buffer.length === 0) return;
					const take = buffer.subarray(0, Math.min(literalLeft, buffer.length));
					literalChunks.push(Buffer.from(take));
					literalLeft -= take.length;
					buffer = buffer.subarray(take.length);
					if (literalLeft > 0) return;
					if (literalCallback) {
						const cb = literalCallback;
						literalCallback = null;
						const payload = Buffer.concat(literalChunks).toString("utf8");
						literalChunks.length = 0;
						cb(payload);
					}
					continue;
				}

				const idx = buffer.indexOf("\r\n");
				if (idx < 0) return;
				const line = buffer.subarray(0, idx).toString("utf8");
				buffer = buffer.subarray(idx + 2);
				if (!line && !awaitingAuthTag) continue;
				handleLine(line);
			}
		});
	}
}

/** NFD form of ブロック (フ + combining dakuten). */
export const NFD_BLOCK = "フ\u3099ロック";
export const NFC_BLOCK = "ブロック";
export const JAPANESE_FOLDER_NFD = `マンション/大作自治会 14${NFD_BLOCK}`;
export const JAPANESE_FOLDER_NFC = `マンション/大作自治会 14${NFC_BLOCK}`;

function defaultMailboxes(): FakeMailbox[] {
	const raw1 = [
		"From: alice@example.com",
		"To: you@example.com",
		"Cc: cc@example.com",
		"Reply-To: reply@example.com",
		"Message-ID: <msg-1@example.com>",
		"Subject: Hello from fixture",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"First fixture body.",
	].join("\r\n");
	const raw2 = [
		"From: bob@example.com",
		"To: you@example.com",
		"Message-ID: <msg-2@example.com>",
		"In-Reply-To: <msg-1@example.com>",
		"References: <msg-1@example.com>",
		"Subject: Unseen note",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Second fixture body.",
	].join("\r\n");

	const boundary = "BOUND123";
	const newsletter = [
		"Return-path: <bounce@findy.example>",
		"Received: from mx.example",
		"DKIM-Signature: v=1; a=rsa-sha256; d=findy.example; s=s;",
		"Authentication-Results: mx; dkim=pass",
		"From: Findy <news@findy.example>",
		"To: you@example.com",
		"List-Id: <findy.list.example>",
		"List-Unsubscribe: <mailto:unsub@findy.example>",
		"Precedence: bulk",
		"Message-ID: <findy-1@example.com>",
		"Subject: Findy newsletter",
		"MIME-Version: 1.0",
		`Content-Type: multipart/alternative; boundary="${boundary}"`,
		"",
		`--${boundary}`,
		"Content-Type: text/plain; charset=utf-8",
		"",
		`Plain newsletter body for Findy. ${"word ".repeat(80)}`,
		`--${boundary}`,
		"Content-Type: text/html; charset=utf-8",
		"",
		`<p>HTML newsletter body for Findy.</p><p>${"word ".repeat(80)}</p>`,
		`--${boundary}--`,
		"",
	].join("\r\n");

	const withAttachment = [
		"From: files@example.com",
		"To: you@example.com",
		"Message-ID: <attach-1@example.com>",
		"Subject: Report with attachment",
		"MIME-Version: 1.0",
		'Content-Type: multipart/mixed; boundary="MIX1"',
		"",
		"--MIX1",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"See attached report.",
		"--MIX1",
		"Content-Type: application/pdf; name=\"report.pdf\"",
		'Content-Disposition: attachment; filename="report.pdf"',
		"Content-Transfer-Encoding: base64",
		"",
		"JVBERi0xLjQK",
		"--MIX1--",
		"",
	].join("\r\n");

	const friendsOlder = [
		"From: friend@example.com",
		"To: you@example.com",
		"Message-ID: <friends-1176@example.com>",
		"Subject: Older by UID newer by date? no — older date",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"UID 1176 dated March.",
	].join("\r\n");
	const friendsMiddle = [
		"From: friend@example.com",
		"To: you@example.com",
		"Message-ID: <friends-1175@example.com>",
		"Subject: Middle UID June date",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"UID 1175 dated June.",
	].join("\r\n");
	const friendsNewestUid = [
		"From: friend@example.com",
		"To: you@example.com",
		"Message-ID: <friends-1174@example.com>",
		"Subject: Lowest UID April date",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"UID 1174 dated April.",
	].join("\r\n");

	const altStructure =
		'(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 32 1 NIL NIL NIL NIL)("TEXT" "HTML" ("CHARSET" "UTF-8") NIL NIL "7BIT" 40 1 NIL NIL NIL NIL) "ALTERNATIVE" ("BOUNDARY" "BOUND123") NIL NIL NIL)';
	const mixedStructure =
		'(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 20 1 NIL NIL NIL NIL)("APPLICATION" "PDF" ("NAME" "report.pdf") NIL NIL "BASE64" 12 NIL ("ATTACHMENT" ("FILENAME" "report.pdf")) NIL NIL) "MIXED" ("BOUNDARY" "MIX1") NIL NIL NIL)';

	// Large header block (like iCloud) must not prevent body decode; maxChars applies to body.
	const headerPad = `X-Pad: ${"x".repeat(8500)}\r\n`;
	const newsletterPadded = newsletter.replace(
		"Subject: Findy newsletter\r\n",
		`Subject: Findy newsletter\r\n${headerPad}`,
	);

	return [
		{
			path: "INBOX",
			uidValidity: 1001,
			uidNext: 5,
			messages: [
				{
					uid: 1,
					flags: new Set(["\\Seen"]),
					internalDate: new Date("2026-01-02T10:00:00Z"),
					raw: raw1,
					subject: "Hello from fixture",
					from: "alice@example.com",
					to: "you@example.com",
					cc: "cc@example.com",
					replyTo: "reply@example.com",
					messageId: "<msg-1@example.com>",
				},
				{
					uid: 2,
					flags: new Set(),
					internalDate: new Date("2026-01-03T11:00:00Z"),
					raw: raw2,
					subject: "Unseen note",
					from: "bob@example.com",
					to: "you@example.com",
					messageId: "<msg-2@example.com>",
					inReplyTo: "<msg-1@example.com>",
					references: "<msg-1@example.com>",
				},
				{
					uid: 3,
					flags: new Set(),
					internalDate: new Date("2026-01-04T12:00:00Z"),
					raw: newsletterPadded,
					subject: "Findy newsletter",
					from: "news@findy.example",
					to: "you@example.com",
					messageId: "<findy-1@example.com>",
					listId: "<findy.list.example>",
					listUnsubscribe: "<mailto:unsub@findy.example>",
					precedence: "bulk",
					bodyStructure: altStructure,
				},
				{
					uid: 4,
					flags: new Set(["\\Seen"]),
					internalDate: new Date("2026-01-05T13:00:00Z"),
					raw: withAttachment,
					subject: "Report with attachment",
					from: "files@example.com",
					to: "you@example.com",
					messageId: "<attach-1@example.com>",
					bodyStructure: mixedStructure,
				},
			],
		},
		{
			path: "Drafts",
			uidValidity: 2002,
			uidNext: 1,
			messages: [],
			specialUse: "\\Drafts",
		},
		{
			path: "Sent Messages",
			uidValidity: 2003,
			uidNext: 1,
			messages: [],
			specialUse: "\\Sent",
		},
		{
			path: JAPANESE_FOLDER_NFD,
			uidValidity: 3003,
			uidNext: 2,
			messages: [
				{
					uid: 1,
					flags: new Set(["\\Seen"]),
					internalDate: new Date("2026-02-01T09:00:00Z"),
					raw: [
						"From: neighbor@example.com",
						"To: you@example.com",
						"Subject: 自治会連絡",
						"MIME-Version: 1.0",
						"Content-Type: text/plain; charset=utf-8",
						"",
						"日本語フォルダのテスト。",
					].join("\r\n"),
					subject: "自治会連絡",
					from: "neighbor@example.com",
					to: "you@example.com",
				},
			],
		},
		{
			path: "Friends/保育園",
			uidValidity: 4004,
			uidNext: 1177,
			messages: [
				{
					uid: 1176,
					flags: new Set(["\\Seen"]),
					internalDate: new Date("2009-03-31T00:00:00Z"),
					raw: friendsOlder,
					subject: "Older by UID newer by date? no — older date",
					from: "friend@example.com",
					to: "you@example.com",
					messageId: "<friends-1176@example.com>",
				},
				{
					uid: 1175,
					flags: new Set(["\\Seen"]),
					internalDate: new Date("2009-06-20T00:00:00Z"),
					raw: friendsMiddle,
					subject: "Middle UID June date",
					from: "friend@example.com",
					to: "you@example.com",
					messageId: "<friends-1175@example.com>",
				},
				{
					uid: 1174,
					flags: new Set(["\\Seen"]),
					internalDate: new Date("2009-04-15T00:00:00Z"),
					raw: friendsNewestUid,
					subject: "Lowest UID April date",
					from: "friend@example.com",
					to: "you@example.com",
					messageId: "<friends-1174@example.com>",
				},
			],
		},
	];
}

type SearchCriteria = {
	unseenOnly: boolean;
	since?: Date;
	before?: Date;
	from?: string;
	to?: string;
	subject?: string;
	body?: string;
	header?: { name: string; value: string };
};

function parseSearchCriteria(rest: string): SearchCriteria {
	const upper = rest.toUpperCase();
	const criteria: SearchCriteria = {
		unseenOnly: upper.includes(" UNSEEN") || upper.endsWith("UNSEEN"),
	};
	const since = /SINCE\s+"?([^"\s]+)"?/i.exec(rest);
	if (since) criteria.since = new Date(since[1]);
	const before = /BEFORE\s+"?([^"\s]+)"?/i.exec(rest);
	if (before) criteria.before = new Date(before[1]);
	const from = /FROM\s+"([^"]+)"/i.exec(rest) ?? /FROM\s+(\S+)/i.exec(rest);
	if (from) criteria.from = from[1];
	const to = /TO\s+"([^"]+)"/i.exec(rest) ?? /TO\s+(\S+)/i.exec(rest);
	if (to) criteria.to = to[1];
	const subject = /SUBJECT\s+"([^"]+)"/i.exec(rest) ?? /SUBJECT\s+(\S+)/i.exec(rest);
	if (subject) criteria.subject = subject[1];
	const body = /BODY\s+"([^"]+)"/i.exec(rest) ?? /BODY\s+(\S+)/i.exec(rest) ?? /TEXT\s+"([^"]+)"/i.exec(rest);
	if (body) criteria.body = body[1];
	const header =
		/HEADER\s+(\S+)\s+"([^"]*)"/i.exec(rest) ?? /HEADER\s+(\S+)\s+(\S+)/i.exec(rest);
	if (header) criteria.header = { name: header[1], value: header[2] };
	return criteria;
}

function messageMatchesSearch(msg: FakeMessage, criteria: SearchCriteria): boolean {
	if (criteria.unseenOnly && msg.flags.has("\\Seen")) return false;
	if (criteria.since && msg.internalDate < startOfDay(criteria.since)) return false;
	if (criteria.before && msg.internalDate >= startOfDay(criteria.before)) return false;
	if (criteria.from && !msg.from.toLowerCase().includes(criteria.from.toLowerCase())) return false;
	if (criteria.to && !msg.to.toLowerCase().includes(criteria.to.toLowerCase())) return false;
	if (criteria.subject && !msg.subject.toLowerCase().includes(criteria.subject.toLowerCase())) {
		return false;
	}
	if (criteria.body && !msg.raw.toLowerCase().includes(criteria.body.toLowerCase())) return false;
	if (criteria.header) {
		const name = criteria.header.name.toLowerCase();
		const needle = criteria.header.value.toLowerCase();
		const headerEnd = msg.raw.search(/\r\n\r\n/);
		const headerBlock = headerEnd >= 0 ? msg.raw.slice(0, headerEnd) : msg.raw;
		const fromRaw =
			new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:\\s*(.*)$`, "im")
				.exec(headerBlock)?.[1]
				?.trim() ?? "";
		let haystack = fromRaw;
		if (name === "message-id" && msg.messageId) {
			haystack = msg.messageId;
		}
		const bare = (s: string) => s.replace(/^<|>$/g, "").toLowerCase();
		const hay = haystack.toLowerCase();
		if (!hay.includes(needle) && !bare(hay).includes(bare(needle))) {
			return false;
		}
	}
	return true;
}

function startOfDay(date: Date): Date {
	return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function buildEnvelope(msg: FakeMessage): string {
	const fromList = addressList(msg.from);
	const toList = addressList(msg.to);
	const cc = msg.cc ? addressList(msg.cc) : "NIL";
	const replyTo = msg.replyTo ? addressList(msg.replyTo) : fromList;
	const inReplyTo = msg.inReplyTo ? `"${escapeAtom(msg.inReplyTo)}"` : "NIL";
	const messageId = msg.messageId ? `"${escapeAtom(msg.messageId)}"` : "NIL";
	return `("${formatImapDate(msg.internalDate)}" "${escapeAtom(msg.subject)}" ${fromList} ${fromList} ${replyTo} ${toList} ${cc} NIL ${inReplyTo} ${messageId})`;
}

/** Split a comma-separated address header into an IMAP ENVELOPE address list. */
function addressList(value: string): string {
	const parts = value
		.split(",")
		.map((part) => part.trim())
		.filter(Boolean)
		.map(addressAtom);
	return parts.length ? `((${parts.join(")(")}))` : "NIL";
}

function addressAtom(email: string): string {
	const match = /(?:(.+?)\s*)?<([^>]+)>/.exec(email);
	const name = match?.[1]?.trim() ?? "";
	const addr = match?.[2] ?? email;
	const [local, domain] = addr.split("@");
	return `"${escapeAtom(name)}" NIL "${escapeAtom(local)}" "${escapeAtom(domain || "example.com")}"`;
}

function parseHeaderFields(rest: string): string[] {
	const match = /HEADER\.FIELDS\s*\(([^)]+)\)/i.exec(rest);
	if (!match) return [];
	return match[1].split(/\s+/).filter(Boolean);
}

type BodySectionRequest = {
	name: string;
	origin?: number;
	length?: number;
};

/** Parse BODY.PEEK[section]<origin.length> / BODY[section] items from a FETCH command. */
function parseBodySections(rest: string): BodySectionRequest[] {
	const out: BodySectionRequest[] = [];
	const re = /BODY(?:\.PEEK)?\[([^\]]*)\](?:<(\d+)(?:\.(\d+))?>)?/gi;
	let match: RegExpExecArray | null;
	while ((match = re.exec(rest))) {
		const name = (match[1] ?? "").trim();
		// HEADER.FIELDS is handled separately via parseHeaderFields.
		if (/^HEADER\.FIELDS\b/i.test(name)) continue;
		const origin = match[2] != null ? Number(match[2]) : undefined;
		const length = match[3] != null ? Number(match[3]) : undefined;
		out.push({ name, origin, length });
	}
	return out;
}

type IndexedMime = {
	/** Full RFC822 source. */
	raw: Buffer;
	/** Message headers including trailing CRLFCRLF. */
	header: Buffer;
	/** Message body after headers (TEXT for single-part). */
	text: Buffer;
	/** Part number → MIME headers (no blank line required) and body bytes. */
	parts: Map<string, { mime: Buffer; body: Buffer }>;
};

function splitHeaderBody(raw: string | Buffer): { header: string; body: string } {
	// FakeMessage.raw is a JS string: Unicode for UTF-8 mail, or ASCII for 7-bit bodies
	// (ISO-2022-JP escape sequences stay in the ASCII range).
	const text = typeof raw === "string" ? raw : raw.toString("utf8");
	const idx = text.search(/\r\n\r\n/);
	if (idx < 0) return { header: text, body: "" };
	return { header: text.slice(0, idx), body: text.slice(idx + 4) };
}

function headerValue(headerBlock: string, name: string): string | null {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(
		`^${escaped}:\\s*([^\\r\\n]*(?:\\r\\n[ \\t][^\\r\\n]*)*)`,
		"im",
	);
	const hit = re.exec(headerBlock);
	return hit ? hit[1].replace(/\r\n[ \t]/g, " ").trim() : null;
}

function contentTypeInfo(headerBlock: string): {
	type: string;
	boundary: string | null;
} {
	const raw = headerValue(headerBlock, "Content-Type") ?? "text/plain";
	const type = raw.split(";")[0]!.trim().toLowerCase();
	const boundaryMatch = /;\s*boundary\s*=\s*"?([^";]+)"?/i.exec(raw);
	return { type, boundary: boundaryMatch?.[1] ?? null };
}

function indexMimeParts(raw: string): IndexedMime {
	const rawBuf = Buffer.from(raw, "utf8");
	const { header, body } = splitHeaderBody(raw);
	const headerBuf = Buffer.from(`${header}\r\n\r\n`, "utf8");
	const textBuf = Buffer.from(body, "utf8");
	const parts = new Map<string, { mime: Buffer; body: Buffer }>();

	const walk = (headerBlock: string, bodyText: string, prefix: string | null) => {
		const { type, boundary } = contentTypeInfo(headerBlock);
		if (type.startsWith("multipart/") && boundary) {
			const escaped = boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const splitter = new RegExp(`\\r\\n--${escaped}(?:--)?(?=\\r\\n|$)`);
			// First segment is preamble (may be empty after leading boundary).
			const normalized = bodyText.startsWith(`--${boundary}`)
				? `\r\n${bodyText}`
				: bodyText;
			const segments = normalized.split(splitter).slice(1);
			let index = 0;
			for (const segment of segments) {
				if (!segment || segment === "--") continue;
				index += 1;
				const partPath = prefix ? `${prefix}.${index}` : String(index);
				const cleaned = segment.replace(/^\r\n/, "");
				const nested = splitHeaderBody(cleaned);
				const mimeBuf = Buffer.from(`${nested.header}\r\n\r\n`, "utf8");
				const nestedBody = nested.body;
				const nestedType = contentTypeInfo(nested.header);
				if (nestedType.type.startsWith("multipart/") && nestedType.boundary) {
					parts.set(partPath, {
						mime: mimeBuf,
						body: Buffer.from(nestedBody, "utf8"),
					});
					walk(nested.header, nestedBody, partPath);
				} else if (nestedType.type === "message/rfc822") {
					parts.set(partPath, {
						mime: mimeBuf,
						body: Buffer.from(nestedBody, "utf8"),
					});
					const inner = splitHeaderBody(nestedBody);
					walk(inner.header, inner.body, partPath);
				} else {
					parts.set(partPath, {
						mime: mimeBuf,
						body: Buffer.from(nestedBody, "utf8"),
					});
				}
			}
			return;
		}

		if (type === "message/rfc822") {
			const partPath = prefix ?? "1";
			const mimeBuf = Buffer.from(`${headerBlock}\r\n\r\n`, "utf8");
			parts.set(partPath, { mime: mimeBuf, body: Buffer.from(bodyText, "utf8") });
			const inner = splitHeaderBody(bodyText);
			walk(inner.header, inner.body, partPath);
			return;
		}

		// Single leaf: addressable as TEXT at message root, or as the part path.
		const partPath = prefix ?? "1";
		parts.set(partPath, {
			mime: Buffer.from(`${headerBlock}\r\n\r\n`, "utf8"),
			body: Buffer.from(bodyText, "utf8"),
		});
	};

	walk(header, body, null);
	return { raw: rawBuf, header: headerBuf, text: textBuf, parts };
}

function resolveBodySection(
	indexed: IndexedMime,
	section: BodySectionRequest,
): Buffer | null {
	const name = section.name.trim();
	const upper = name.toUpperCase();
	let data: Buffer | null = null;

	if (name === "" || upper === "RFC822") {
		data = indexed.raw;
	} else if (upper === "HEADER") {
		data = indexed.header;
	} else if (upper === "TEXT") {
		data = indexed.text;
	} else if (/\.MIME$/i.test(name)) {
		const partId = name.replace(/\.MIME$/i, "");
		data = indexed.parts.get(partId)?.mime ?? null;
	} else {
		data = indexed.parts.get(name)?.body ?? null;
	}

	if (!data) return null;
	if (section.origin != null) {
		const start = section.origin;
		const end =
			section.length != null ? start + section.length : undefined;
		return data.subarray(start, end);
	}
	return data;
}

function extractHeaderFields(msg: FakeMessage, fields: string[]): string {
	const lines: string[] = [];
	const headerEnd = msg.raw.search(/\r\n\r\n/);
	const headerBlock = headerEnd >= 0 ? msg.raw.slice(0, headerEnd) : msg.raw;
	for (const field of fields) {
		const re = new RegExp(`^${field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:\\s*(.*)$`, "im");
		const hit = re.exec(headerBlock);
		if (hit) {
			lines.push(`${field}: ${hit[1].trim()}`);
		} else if (field.toLowerCase() === "message-id" && msg.messageId) {
			lines.push(`Message-ID: ${msg.messageId}`);
		} else if (field.toLowerCase() === "in-reply-to" && msg.inReplyTo) {
			lines.push(`In-Reply-To: ${msg.inReplyTo}`);
		} else if (field.toLowerCase() === "references" && msg.references) {
			lines.push(`References: ${msg.references}`);
		} else if (field.toLowerCase() === "list-unsubscribe" && msg.listUnsubscribe) {
			lines.push(`List-Unsubscribe: ${msg.listUnsubscribe}`);
		} else if (field.toLowerCase() === "list-id" && msg.listId) {
			lines.push(`List-Id: ${msg.listId}`);
		} else if (field.toLowerCase() === "precedence" && msg.precedence) {
			lines.push(`Precedence: ${msg.precedence}`);
		}
	}
	return `${lines.join("\r\n")}\r\n\r\n`;
}

function parseListArgs(rest: string): { reference: string; mailbox: string } {
	const matches = [...rest.matchAll(/"([^"]*)"|(\S+)/g)].slice(1); // skip LIST/LSUB
	const reference = (matches[0]?.[1] ?? matches[0]?.[2] ?? "").replace(/^"|"$/g, "");
	const mailbox = (matches[1]?.[1] ?? matches[1]?.[2] ?? "*").replace(/^"|"$/g, "");
	return { reference, mailbox };
}

function matchMailboxes(paths: string[], reference: string, mailbox: string): string[] {
	const prefix = reference;
	const pattern = mailbox || "*";
	if (pattern === "" && prefix === "") {
		return [];
	}
	const full =
		prefix && !pattern.startsWith(prefix) && pattern !== "*" && pattern !== "%"
			? `${prefix}${pattern}`
			: pattern === "*" || pattern === "%"
				? `${prefix}*`
				: `${prefix}${pattern}`;

	if (full.endsWith("*") || full.endsWith("%")) {
		const base = full.slice(0, -1);
		return paths.filter((path) => {
			if (!path.startsWith(base)) return false;
			if (full.endsWith("%")) {
				const rest = path.slice(base.length);
				return rest.length > 0 && !rest.includes("/");
			}
			return path.length >= base.length;
		});
	}
	return paths.filter((path) => path === full || path === pattern);
}

function expandSequence(sequence: string, allUids: number[]): number[] {
	if (sequence === "1:*" || sequence === "*") {
		return allUids;
	}
	const out: number[] = [];
	for (const part of sequence.split(",")) {
		if (part.includes(":")) {
			const [a, b] = part.split(":").map(Number);
			const lo = Math.min(a, b);
			const hi = Math.max(a, b);
			for (let i = lo; i <= hi; i += 1) out.push(i);
		} else if (part) {
			out.push(Number(part));
		}
	}
	return out;
}

function escapeAtom(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formatImapDate(date: Date): string {
	const months = [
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
	];
	const dd = String(date.getUTCDate()).padStart(2, "0");
	const mon = months[date.getUTCMonth()];
	const yyyy = date.getUTCFullYear();
	const hh = String(date.getUTCHours()).padStart(2, "0");
	const mm = String(date.getUTCMinutes()).padStart(2, "0");
	const ss = String(date.getUTCSeconds()).padStart(2, "0");
	return `${dd}-${mon}-${yyyy} ${hh}:${mm}:${ss} +0000`;
}
