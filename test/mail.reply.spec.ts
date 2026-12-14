import { simpleParser } from "mailparser";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeSubjectHeader } from "../src/mail/compose";
import {
	bareEmail,
	buildReferences,
	buildReplyMime,
	decodeRfc2047Fragment,
	formatQuoteBlock,
	hasReplyPrefix,
	replyRecipients,
	replySubject,
} from "../src/mail/reply";
import { createReplyDraft, ensureSavedToSent, readMessage } from "../src/mail/imap";
import { sendOutboundMail } from "../src/mail/send";
import type { MessageBody } from "../src/mail/types";
import { FakeImapServer } from "./fixtures/fake-imap-server";
import { FakeSmtpServer } from "./fixtures/fake-smtp-server";

function baseOriginal(overrides: Partial<MessageBody> = {}): MessageBody {
	return {
		folder: "INBOX",
		uidValidity: 1,
		uid: 1,
		flags: [],
		internalDate: "2026-12-01T15:30:00.000Z",
		subject: "Project update",
		from: ["Alice <alice@example.com>"],
		to: ["you@icloud.com"],
		cc: ["carol@example.com"],
		replyTo: [],
		messageId: "<orig-1@example.com>",
		inReplyTo: null,
		references: [],
		listUnsubscribe: null,
		listId: null,
		precedence: null,
		snippet: "Hello there",
		hasAttachments: false,
		size: 100,
		text: "Hello there\nSecond line",
		html: null,
		truncated: false,
		tooLarge: false,
		attachments: [],
		...overrides,
	};
}

describe("reply subject / references helpers", () => {
	it("adds a single Re: and does not double it for Re:/RE:/re: variants", () => {
		expect(replySubject("Hello")).toBe("Re: Hello");
		expect(replySubject("Re: Hello")).toBe("Re: Hello");
		expect(replySubject("RE: Hello")).toBe("RE: Hello");
		expect(replySubject("re: Hello")).toBe("re: Hello");
		expect(replySubject("Re: Re: Hello")).toBe("Re: Re: Hello");
		expect(hasReplyPrefix("Re: x")).toBe(true);
		expect(hasReplyPrefix("Aw: x")).toBe(false);
	});

	it("detects Re: on an RFC 2047-encoded subject and round-trips Japanese", async () => {
		const jp = "会議の件";
		const encoded = encodeSubjectHeader(jp);
		expect(encoded).toMatch(/^=\?UTF-8\?B\?/);
		expect(decodeRfc2047Fragment(encoded)).toBe(jp);
		expect(replySubject(encoded)).toBe(`Re: ${jp}`);

		const already = encodeSubjectHeader(`Re: ${jp}`);
		expect(hasReplyPrefix(already)).toBe(true);
		expect(replySubject(already)).toBe(`Re: ${jp}`);

		const built = buildReplyMime(
			baseOriginal({ subject: jp, messageId: "<jp-1@example.com>" }),
			"you@icloud.com",
			{ text: "了解しました。" },
		);
		expect(built.subject).toBe(`Re: ${jp}`);
		const parsed = await simpleParser(built.raw);
		expect(parsed.subject).toBe(`Re: ${jp}`);
	});

	it("builds References as prior chain + original Message-ID", () => {
		expect(buildReferences("<c@example.com>", ["<a@example.com>", "<b@example.com>"])).toEqual([
			"<a@example.com>",
			"<b@example.com>",
			"<c@example.com>",
		]);
		expect(buildReferences("c@example.com", ["<a@example.com>", "<c@example.com>"])).toEqual([
			"<a@example.com>",
			"<c@example.com>",
		]);
		expect(buildReferences("<solo@example.com>", [])).toEqual(["<solo@example.com>"]);
	});
});

describe("reply recipients", () => {
	it("defaults To to Reply-To else From", () => {
		expect(
			replyRecipients(
				baseOriginal({ replyTo: ["reply@example.com"], from: ["Alice <alice@example.com>"] }),
				"you@icloud.com",
				false,
			),
		).toEqual({ to: ["reply@example.com"], cc: [] });

		expect(
			replyRecipients(
				baseOriginal({ replyTo: [], from: ["Alice <alice@example.com>"] }),
				"you@icloud.com",
				false,
			),
		).toEqual({ to: ["alice@example.com"], cc: [] });
	});

	it("reply-all excludes self and puts others on Cc", () => {
		const result = replyRecipients(
			baseOriginal({
				from: ["Alice <alice@example.com>"],
				replyTo: [],
				to: ["you@icloud.com", "bob@example.com"],
				cc: ["carol@example.com", "You@iCloud.com"],
			}),
			"you@icloud.com",
			true,
		);
		expect(result.to).toEqual(["alice@example.com"]);
		expect(result.cc.sort()).toEqual(["bob@example.com", "carol@example.com"]);
		expect(result.cc).not.toContain("you@icloud.com");
	});

	it("reply-all with Reply-To still includes From on Cc", () => {
		const result = replyRecipients(
			baseOriginal({
				from: ["Alice <alice@example.com>"],
				replyTo: ["replyto@example.com"],
				to: ["you@icloud.com", "bob@example.com"],
				cc: ["carol@example.com"],
			}),
			"you@icloud.com",
			true,
		);
		expect(result.to).toEqual(["replyto@example.com"]);
		expect(result.cc.sort()).toEqual(["alice@example.com", "bob@example.com", "carol@example.com"]);
	});

	it("bareEmail extracts angle-addr", () => {
		expect(bareEmail("Alice <Alice@Example.com>")).toBe("alice@example.com");
		expect(bareEmail("bob@example.com")).toBe("bob@example.com");
	});

	it("normal external sender still replies to From", () => {
		expect(
			replyRecipients(
				baseOriginal({
					from: ["Alice <alice@example.com>"],
					to: ["you@icloud.com"],
					replyTo: [],
				}),
				"you@icloud.com",
				false,
			),
		).toEqual({ to: ["alice@example.com"], cc: [] });
	});

	it("from self to another person replies to that person", () => {
		expect(
			replyRecipients(
				baseOriginal({
					from: ["You <you@icloud.com>"],
					to: ["bob@example.com"],
					cc: [],
					replyTo: [],
				}),
				"you@icloud.com",
				false,
			),
		).toEqual({ to: ["bob@example.com"], cc: [] });
	});

	it("self-to-self replies to self", () => {
		expect(
			replyRecipients(
				baseOriginal({
					from: ["You <you@icloud.com>"],
					to: ["you@icloud.com"],
					cc: [],
					replyTo: [],
				}),
				"you@icloud.com",
				false,
			),
		).toEqual({ to: ["you@icloud.com"], cc: [] });
	});

	it("explicit to equal to self is honored and not filtered", () => {
		const built = buildReplyMime(
			baseOriginal({
				from: ["You <you@icloud.com>"],
				to: ["you@icloud.com"],
				cc: [],
				replyTo: [],
				messageId: "<self-loop@example.com>",
			}),
			"you@icloud.com",
			{ text: "Note to self.", to: ["you@icloud.com"] },
		);
		expect(built.to).toEqual(["you@icloud.com"]);
		expect(built.cc).toEqual([]);
	});
});

describe("buildReplyMime headers and quote", () => {
	it("emits In-Reply-To, References (with prior chain), single Re:, and a quote block", async () => {
		const original = baseOriginal({
			subject: "Hello",
			messageId: "<child@example.com>",
			references: ["<root@example.com>", "<parent@example.com>"],
			from: ["Bob <bob@example.com>"],
			text: "Original body line",
		});
		const built = buildReplyMime(original, "you@icloud.com", {
			text: "Thanks for the update.",
		});

		expect(built.subject).toBe("Re: Hello");
		expect(built.inReplyTo).toBe("<child@example.com>");
		expect(built.references).toEqual([
			"<root@example.com>",
			"<parent@example.com>",
			"<child@example.com>",
		]);
		expect(built.raw).toContain("In-Reply-To: <child@example.com>");
		expect(built.raw).toContain(
			"References: <root@example.com> <parent@example.com> <child@example.com>",
		);
		expect(built.raw).toMatch(/^Subject: Re: Hello\r\n/m);
		expect(built.text).toContain("Thanks for the update.");
		expect(built.text).toContain("On ");
		expect(built.text).toContain("Bob <bob@example.com> wrote:");
		expect(built.text).toContain("> Original body line");

		const parsed = await simpleParser(built.raw);
		expect(parsed.inReplyTo).toMatch(/child@example\.com/);
		const refs = (
			Array.isArray(parsed.references)
				? parsed.references
				: String(parsed.references ?? "").split(/\s+/)
		).map((r) => String(r).replace(/^<|>$/g, ""));
		expect(refs).toEqual(["root@example.com", "parent@example.com", "child@example.com"]);
		expect(parsed.text).toContain("> Original body line");
	});

	it("formatQuoteBlock uses RFC 5322 date attribution", () => {
		const block = formatQuoteBlock(
			baseOriginal({
				internalDate: "2026-12-01T15:30:00.000Z",
				from: ["alice@example.com"],
				text: "Hi",
			}),
		);
		expect(block).toMatch(/^On Tue, 01 Dec 2026 15:30:00 \+0000, alice@example.com wrote:\n> Hi$/);
	});
});

describe("createReplyDraft against FakeImap", () => {
	let server: FakeImapServer;
	let host: string;
	let port: number;

	beforeEach(async () => {
		const jpSubject = "日本語の件名";
		const encodedSubject = encodeSubjectHeader(jpSubject);
		const raw = [
			"From: Alice <alice@example.com>",
			"To: you@icloud.com, bob@example.com",
			"Cc: carol@example.com",
			"Reply-To: replyto@example.com",
			"Message-ID: <thread-root@example.com>",
			"References: <earlier@example.com>",
			`Subject: ${encodedSubject}`,
			"MIME-Version: 1.0",
			"Content-Type: text/plain; charset=utf-8",
			"",
			"元の本文です。",
		].join("\r\n");

		server = new FakeImapServer([
			{
				path: "INBOX",
				uidValidity: 9001,
				uidNext: 2,
				messages: [
					{
						uid: 1,
						flags: new Set(["\\Seen"]),
						internalDate: new Date("2026-12-01T15:30:00Z"),
						raw,
						subject: jpSubject,
						from: "alice@example.com",
						to: "you@icloud.com, bob@example.com",
						cc: "carol@example.com",
						replyTo: "replyto@example.com",
						messageId: "<thread-root@example.com>",
						references: "<earlier@example.com>",
					},
				],
			},
			{
				path: "Drafts",
				uidValidity: 9002,
				uidNext: 1,
				messages: [],
			},
		]);
		const addr = await server.listen();
		host = addr.host;
		port = addr.port;
	});

	afterEach(async () => {
		await server.close();
	});

	function options() {
		return {
			credentials: { username: "you@icloud.com", password: "app-pass" },
			host,
			port,
			secure: false,
			logger: false as const,
		};
	}

	it("APPENDs a draft with correct threading, Japanese Re: subject, quote, and reply-all recipients", async () => {
		const draft = await createReplyDraft(options(), {
			folder: "INBOX",
			uidValidity: 9001,
			uid: 1,
			text: "返信します。",
			replyAll: true,
		});

		expect(draft.folder).toBe("Drafts");
		expect(draft.uid).toBeGreaterThan(0);
		expect(draft.to).toEqual(["replyto@example.com"]);
		expect(draft.cc.sort()).toEqual(["alice@example.com", "bob@example.com", "carol@example.com"]);
		expect(draft.to).not.toContain("you@icloud.com");
		expect(draft.cc).not.toContain("you@icloud.com");
		expect(draft.inReplyTo).toBe("<thread-root@example.com>");
		expect(draft.references).toEqual(["<earlier@example.com>", "<thread-root@example.com>"]);
		expect(draft.subject).toBe("Re: 日本語の件名");

		const stored = server.mailboxes.get("Drafts")!.messages.find((m) => m.uid === draft.uid);
		expect(stored).toBeTruthy();
		expect([...stored!.flags].sort()).toEqual(["\\Draft", "\\Seen"].sort());
		const raw = stored!.raw;

		// Example headers for PR write-up
		expect(raw).toContain("In-Reply-To: <thread-root@example.com>");
		expect(raw).toContain("References: <earlier@example.com> <thread-root@example.com>");
		expect(raw).toMatch(/^Date: /m);
		expect(raw).toMatch(/^Message-ID: </m);
		expect(raw).toMatch(/^Subject: =\?UTF-8\?B\?/m);
		expect(raw).toContain("On ");
		expect(raw).toContain("> 元の本文です。");

		const parsed = await simpleParser(raw);
		expect(parsed.subject).toBe("Re: 日本語の件名");
		expect(parsed.inReplyTo?.replace(/^<|>$/g, "")).toBe("thread-root@example.com");
		const refs = Array.isArray(parsed.references)
			? parsed.references.map((r) => String(r).replace(/^<|>$/g, ""))
			: String(parsed.references ?? "")
					.split(/\s+/)
					.map((r) => r.replace(/^<|>$/g, ""))
					.filter(Boolean);
		expect(refs).toEqual(["earlier@example.com", "thread-root@example.com"]);
		expect(parsed.text).toContain("返信します。");
		expect(parsed.text).toContain("> 元の本文です。");

		// Only one Re: in the decoded subject
		expect(parsed.subject?.match(/\bre\s*:/gi)?.length ?? 0).toBe(1);

		// Peek original still readable
		const original = await readMessage(options(), {
			folder: "INBOX",
			uidValidity: 9001,
			uid: 1,
		});
		expect(original.messageId).toContain("thread-root@example.com");
	});

	it("does not add \\Draft when reply draftFolder is not Drafts", async () => {
		const draft = await createReplyDraft(options(), {
			folder: "INBOX",
			uidValidity: 9001,
			uid: 1,
			text: "parked reply",
			draftFolder: "INBOX",
		});
		expect(draft.folder).toBe("INBOX");
		const stored = server.mailboxes.get("INBOX")!.messages.find((m) => m.uid === draft.uid);
		expect(stored).toBeTruthy();
		expect(stored!.flags.has("\\Draft")).toBe(false);
		expect(stored!.flags.size).toBe(0);
	});

	it("adds \\Draft on non-Drafts reply draft only when flags request it", async () => {
		const draft = await createReplyDraft(options(), {
			folder: "INBOX",
			uidValidity: 9001,
			uid: 1,
			text: "explicit draft flag",
			draftFolder: "INBOX",
			flags: ["\\Draft", "\\Seen"],
		});
		const stored = server.mailboxes.get("INBOX")!.messages.find((m) => m.uid === draft.uid);
		expect([...stored!.flags].sort()).toEqual(["\\Draft", "\\Seen"].sort());
	});
});

describe("createReplyDraft quotes original with a large attachment", () => {
	let server: FakeImapServer;
	let host: string;
	let port: number;

	beforeEach(async () => {
		const bigPdfB64 = Buffer.alloc(3_000_000, 0x41).toString("base64");
		const raw = [
			"From: Alice <alice@example.com>",
			"To: you@icloud.com",
			"Message-ID: <big-attach-root@example.com>",
			"Subject: Report",
			"MIME-Version: 1.0",
			'Content-Type: multipart/mixed; boundary="RPLY1"',
			"",
			"--RPLY1",
			"Content-Type: text/plain; charset=utf-8",
			"",
			"Please see the attached PDF.",
			"--RPLY1",
			'Content-Type: application/pdf; name="huge.pdf"',
			'Content-Disposition: attachment; filename="huge.pdf"',
			"Content-Transfer-Encoding: base64",
			"",
			bigPdfB64,
			"--RPLY1--",
			"",
		].join("\r\n");

		server = new FakeImapServer([
			{
				path: "INBOX",
				uidValidity: 9101,
				uidNext: 2,
				messages: [
					{
						uid: 1,
						flags: new Set(["\\Seen"]),
						internalDate: new Date("2026-12-01T15:30:00Z"),
						raw,
						subject: "Report",
						from: "alice@example.com",
						to: "you@icloud.com",
						messageId: "<big-attach-root@example.com>",
						bodyStructure: `(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 28 1 NIL NIL NIL NIL)("APPLICATION" "PDF" ("NAME" "huge.pdf") NIL NIL "BASE64" ${bigPdfB64.length} NIL ("ATTACHMENT" ("FILENAME" "huge.pdf")) NIL NIL) "MIXED" ("BOUNDARY" "RPLY1") NIL NIL NIL)`,
					},
				],
			},
			{
				path: "Drafts",
				uidValidity: 9102,
				uidNext: 1,
				messages: [],
			},
		]);
		const addr = await server.listen();
		host = addr.host;
		port = addr.port;
	});

	afterEach(async () => {
		await server.close();
	});

	it("quotes the text body without needing the attachment bytes", async () => {
		server.clearBodyFetches();
		const draft = await createReplyDraft(
			{
				credentials: { username: "you@icloud.com", password: "app-pass" },
				host,
				port,
				secure: false,
				logger: false,
			},
			{
				folder: "INBOX",
				uidValidity: 9101,
				uid: 1,
				text: "Thanks.",
			},
		);
		const stored = server.mailboxes.get("Drafts")!.messages.find((m) => m.uid === draft.uid);
		expect(stored!.raw).toContain("Thanks.");
		expect(stored!.raw).toContain("> Please see the attached PDF.");
		expect(server.bodyFetches.some((f) => f.section === "2" || f.section === "2.mime")).toBe(
			false,
		);
	});
});

describe("reply send via shared sendOutboundMail", () => {
	let smtp: FakeSmtpServer;
	let imap: FakeImapServer;
	let imapHost = "127.0.0.1";
	let imapPort = 0;

	const credentials = { username: "sender@icloud.com", password: "app-specific" };

	beforeEach(async () => {
		smtp = new FakeSmtpServer();
		await smtp.start();
		imap = new FakeImapServer();
		({ host: imapHost, port: imapPort } = await imap.listen());
	});

	afterEach(async () => {
		await smtp.stop();
		await imap.close();
	});

	it("sends threaded reply once and saves exact bytes to Sent with \\Seen", async () => {
		const built = buildReplyMime(
			baseOriginal({
				messageId: "<send-orig@example.com>",
				references: ["<older@example.com>"],
				subject: "Ship it",
			}),
			"sender@icloud.com",
			{ text: "Will do." },
		);

		const result = await sendOutboundMail(
			{
				credentials,
				host: "127.0.0.1",
				port: smtp.port,
				useStartTls: false,
				imap: { host: imapHost, port: imapPort, secure: false, logger: false as const },
			},
			{
				to: built.to,
				cc: built.cc.length ? built.cc : undefined,
				subject: built.subject,
				text: built.text,
				inReplyTo: built.inReplyTo,
				references: built.references,
			},
		);

		expect(result.smtpStatus).toBe("accepted");
		expect(result.savedToSent).toBe(true);
		expect(result.sentFolder).toBe("Sent Messages");
		expect(result.messageId).toMatch(/^<[0-9a-f]{32}@icloud\.com>$/);
		expect(smtp.messages).toHaveLength(1);

		const raw = smtp.messages[0]!.data;
		expect(raw).toContain("In-Reply-To: <send-orig@example.com>");
		expect(raw).toContain("References: <older@example.com> <send-orig@example.com>");
		expect(raw).toContain("> Hello there");
		const parsed = await simpleParser(raw);
		expect(parsed.subject).toBe("Re: Ship it");

		const sent = imap.mailboxes.get("Sent Messages")!;
		expect(sent.messages).toHaveLength(1);
		const stored = sent.messages[0]!;
		expect(stored.messageId).toBe(result.messageId);
		expect(stored.raw).toBe(raw);
		expect(stored.flags.has("\\Seen")).toBe(true);

		const again = await ensureSavedToSent(
			{
				credentials,
				host: imapHost,
				port: imapPort,
				secure: false,
				logger: false,
			},
			{ raw, messageId: result.messageId },
		);
		expect(again.savedToSent).toBe(true);
		expect(again.alreadyPresent).toBe(true);
		expect(imap.mailboxes.get("Sent Messages")!.messages).toHaveLength(1);
	});
});
