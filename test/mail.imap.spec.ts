import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	appendFlagsForTarget,
	createDraft,
	listFolders,
	normalizeAppendFlags,
	readMessage,
	searchMessages,
	setSeenFlag,
} from "../src/mail/imap";
import { MAX_SEARCH_LIMIT } from "../src/mail/types";
import {
	FakeImapServer,
	JAPANESE_FOLDER_NFC,
	JAPANESE_FOLDER_NFD,
} from "./fixtures/fake-imap-server";

describe("IMAP mail operations against synthetic fixture server", () => {
	const server = new FakeImapServer();
	let host = "127.0.0.1";
	let port = 0;

	beforeAll(async () => {
		({ host, port } = await server.listen());
	});

	afterAll(async () => {
		await server.close();
	});

	const credentials = {
		username: "fixture@example.com",
		password: "app-specific-password",
	};

	const options = () => ({
		credentials,
		host,
		port,
		secure: false,
		logger: false as const,
	});

	it("lists folders including NFD Japanese path", async () => {
		const folders = await listFolders(options());
		const paths = folders.map((f) => f.path).sort();
		expect(paths).toContain("INBOX");
		expect(paths).toContain("Drafts");
		expect(paths).toContain("Sent Messages");
		expect(paths).toContain(JAPANESE_FOLDER_NFD);
		expect(paths).toContain("Friends/保育園");
		expect(folders.find((f) => f.path === "Sent Messages")?.specialUse).toBe("\\Sent");
	});

	it("searches with total/hasMore/nextCursor and rejects over-max limit", async () => {
		const page = await searchMessages(options(), { folder: "INBOX", limit: 2 });
		expect(page.uidValidity).toBe(1001);
		expect(page.total).toBe(4);
		expect(page.messages).toHaveLength(2);
		expect(page.hasMore).toBe(true);
		expect(page.nextCursor).toBeTruthy();
		// Newest-first by internalDate
		expect(page.messages[0].uid).toBe(4);
		expect(page.messages[1].uid).toBe(3);

		const page2 = await searchMessages(options(), {
			folder: "INBOX",
			limit: 2,
			cursor: page.nextCursor!,
		});
		expect(page2.messages.map((m) => m.uid)).toEqual([2, 1]);
		expect(page2.hasMore).toBe(false);

		await expect(
			searchMessages(options(), { folder: "INBOX", limit: MAX_SEARCH_LIMIT + 1 }),
		).rejects.toThrow(/exceeds max/);

		await expect(
			searchMessages(options(), { folder: "INBOX", cursor: "%%%" }),
		).rejects.toThrow(/Invalid search cursor/);
	});

	it("returns richer search hits with snippet and list headers", async () => {
		const result = await searchMessages(options(), {
			folder: "INBOX",
			subject: "Findy",
			limit: 5,
		});
		expect(result.messages).toHaveLength(1);
		const hit = result.messages[0];
		expect(hit.hasAttachments).toBe(false);
		expect(hit.listId).toContain("findy.list.example");
		expect(hit.listUnsubscribe).toContain("unsub@findy.example");
		expect(hit.precedence).toBe("bulk");
		expect(hit.messageId).toContain("findy-1@example.com");
		expect(hit.snippet).toMatch(/Plain newsletter body/i);
	});

	it("flags real attachments only", async () => {
		const result = await searchMessages(options(), { folder: "INBOX", limit: 10 });
		const byUid = Object.fromEntries(result.messages.map((m) => [m.uid, m]));
		expect(byUid[3].hasAttachments).toBe(false);
		expect(byUid[4].hasAttachments).toBe(true);
	});

	it("sorts by internalDate descending when UIDs disagree", async () => {
		const result = await searchMessages(options(), {
			folder: "Friends/保育園",
			limit: 10,
		});
		expect(result.messages.map((m) => m.uid)).toEqual([1175, 1174, 1176]);
		expect(result.messages.map((m) => m.internalDate?.slice(0, 10))).toEqual([
			"2009-06-20",
			"2009-04-15",
			"2009-03-31",
		]);
	});

	it("accepts NFC Japanese folder path for NFD LIST path", async () => {
		const nfd = await searchMessages(options(), {
			folder: JAPANESE_FOLDER_NFD,
			limit: 5,
		});
		expect(nfd.messages).toHaveLength(1);

		const nfc = await searchMessages(options(), {
			folder: JAPANESE_FOLDER_NFC,
			limit: 5,
		});
		expect(nfc.folder).toBe(JAPANESE_FOLDER_NFD);
		expect(nfc.messages).toHaveLength(1);
		expect(nfc.messages[0].subject).toContain("自治会");
	});

	it("returns clear errors for missing folder and bad dates", async () => {
		await expect(
			searchMessages(options(), { folder: "DoesNotExistXYZ", limit: 5 }),
		).rejects.toThrow(/Folder not found/);

		await expect(
			searchMessages(options(), { folder: "INBOX", since: "yesterday" }),
		).rejects.toThrow(/Invalid since date/);

		await expect(
			searchMessages(options(), { folder: "INBOX", before: "not-a-date" }),
		).rejects.toThrow(/Invalid before date/);
	});

	it("reads decoded bodies with maxChars on body and attachment metadata", async () => {
		const inbox = server.mailboxes.get("INBOX");
		const findy = inbox!.messages.find((m) => m.uid === 3)!;
		expect(findy.flags.has("\\Seen")).toBe(false);

		const body = await readMessage(options(), {
			folder: "INBOX",
			uidValidity: 1001,
			uid: 3,
			maxChars: 8000,
		});

		expect(body.text).toContain("Plain newsletter body");
		expect(body.text).not.toMatch(/^Return-path:/);
		expect(body.html).toContain("HTML newsletter body");
		expect(body.messageId).toContain("findy-1@example.com");
		expect(body.listUnsubscribe).toContain("unsub@findy.example");
		expect(body.hasAttachments).toBe(false);
		expect(body.attachments).toEqual([]);
		expect(body.truncated).toBe(false);
		expect(findy.flags.has("\\Seen")).toBe(false);

		const attached = await readMessage(options(), {
			folder: "INBOX",
			uidValidity: 1001,
			uid: 4,
		});
		expect(attached.hasAttachments).toBe(true);
		expect(
			attached.attachments.some((a) => a.filename === "report.pdf" && a.part === "2"),
		).toBe(true);
		expect(attached.text).toContain("See attached report");
	});

	it("truncates body by maxChars without returning raw headers as text", async () => {
		const body = await readMessage(options(), {
			folder: "INBOX",
			uidValidity: 1001,
			uid: 3,
			maxChars: 200,
		});
		expect(body.truncated).toBe(true);
		expect(body.text?.length ?? 0).toBeLessThan(260);
		expect(body.text).toContain("Plain newsletter body");
		expect(body.text).not.toContain("Return-path");
		expect(body.text).not.toContain("X-Pad");
	});

	it("reads a message without marking it seen", async () => {
		const inbox = server.mailboxes.get("INBOX");
		const unseen = inbox!.messages.find((m) => !m.flags.has("\\Seen") && m.uid === 2);
		expect(unseen).toBeTruthy();

		const body = await readMessage(options(), {
			folder: "INBOX",
			uidValidity: 1001,
			uid: unseen!.uid,
		});

		expect(body.subject).toContain("Unseen");
		expect(body.text ?? "").toContain("Second fixture body");
		expect(body.inReplyTo).toContain("msg-1@example.com");
		expect(body.references).toContain("<msg-1@example.com>");
		expect(inbox!.messages.find((m) => m.uid === unseen!.uid)?.flags.has("\\Seen")).toBe(
			false,
		);
	});

	it("marks messages read and unread", async () => {
		const updated = await setSeenFlag(options(), {
			folder: "INBOX",
			uidValidity: 1001,
			uid: 2,
			seen: true,
		});
		expect(updated.flags).toContain("\\Seen");

		const cleared = await setSeenFlag(options(), {
			folder: "INBOX",
			uidValidity: 1001,
			uid: 2,
			seen: false,
		});
		expect(cleared.flags).not.toContain("\\Seen");
	});

	it("creates a draft with APPENDUID handles and RFC5322 headers", async () => {
		const draft = await createDraft(options(), {
			to: ["friend@example.com"],
			subject: "下書きの件名",
			text: "Hello draft",
		});
		expect(draft.folder).toBe("Drafts");
		expect(draft.uidValidity).toBe(2002);
		expect(draft.uid).toBeGreaterThan(0);
		const stored = server.mailboxes.get("Drafts")!.messages.find((m) => m.uid === draft.uid);
		expect(stored).toBeTruthy();
		expect([...stored!.flags].sort()).toEqual(["\\Draft", "\\Seen"].sort());
		expect(stored!.raw).toMatch(/^Date: /m);
		expect(stored!.raw).toMatch(/^Message-ID: <[0-9a-f]+@/m);
		expect(stored!.raw).toMatch(/^Subject: =\?UTF-8\?B\?/m);
	});

	it("APPENDs to Drafts with \\Draft+\\Seen even when flags omit them", async () => {
		const draft = await createDraft(options(), {
			folder: "Drafts",
			to: ["friend@example.com"],
			subject: "Drafts still draft",
			text: "body",
			flags: ["\\Flagged"],
		});
		const stored = server.mailboxes.get("Drafts")!.messages.find((m) => m.uid === draft.uid);
		expect(stored!.flags.has("\\Draft")).toBe(true);
		expect(stored!.flags.has("\\Seen")).toBe(true);
		expect(stored!.flags.has("\\Flagged")).toBe(true);
	});

	it("does not add \\Draft when APPENDing to a non-Drafts folder", async () => {
		const draft = await createDraft(options(), {
			folder: "INBOX",
			to: ["friend@example.com"],
			subject: "Not a draft mailbox",
			text: "body",
		});
		expect(draft.folder).toBe("INBOX");
		const stored = server.mailboxes.get("INBOX")!.messages.find((m) => m.uid === draft.uid);
		expect(stored).toBeTruthy();
		expect(stored!.flags.has("\\Draft")).toBe(false);
		expect(stored!.flags.size).toBe(0);
	});

	it("honors optional flags on a non-Drafts folder", async () => {
		const withDraft = await createDraft(options(), {
			folder: "INBOX",
			to: ["friend@example.com"],
			subject: "Explicit draft flag",
			text: "body",
			flags: ["\\Draft", "\\Seen"],
		});
		const drafted = server.mailboxes.get("INBOX")!.messages.find((m) => m.uid === withDraft.uid);
		expect([...drafted!.flags].sort()).toEqual(["\\Draft", "\\Seen"].sort());

		const flagged = await createDraft(options(), {
			folder: "INBOX",
			to: ["friend@example.com"],
			subject: "Flagged only",
			text: "body",
			flags: ["Flagged"],
		});
		const stored = server.mailboxes.get("INBOX")!.messages.find((m) => m.uid === flagged.uid);
		expect([...stored!.flags]).toEqual(["\\Flagged"]);
		expect(stored!.flags.has("\\Draft")).toBe(false);
	});

	it("rejects unsupported APPEND flags", async () => {
		await expect(
			createDraft(options(), {
				folder: "INBOX",
				to: ["friend@example.com"],
				subject: "bad flags",
				text: "body",
				flags: ["\\Deleted"],
			}),
		).rejects.toThrow(/Unsupported IMAP flag/);
	});

	it("rejects UIDVALIDITY mismatches", async () => {
		await expect(
			readMessage(options(), {
				folder: "INBOX",
				uidValidity: 999,
				uid: 1,
			}),
		).rejects.toThrow(/UIDVALIDITY mismatch/);
	});
});

describe("append flag helpers", () => {
	it("normalizes allowlisted flags and rejects others", () => {
		expect(normalizeAppendFlags(["Seen", "\\Flagged", "\\Seen"])).toEqual([
			"\\Seen",
			"\\Flagged",
		]);
		expect(normalizeAppendFlags(undefined)).toEqual([]);
		expect(() => normalizeAppendFlags(["\\Deleted"])).toThrow(/Unsupported IMAP flag/);
	});

	it("forces \\Draft+\\Seen for Drafts targets and leaves others alone", () => {
		expect(appendFlagsForTarget(true).sort()).toEqual(["\\Draft", "\\Seen"].sort());
		expect(appendFlagsForTarget(true, ["\\Flagged"]).sort()).toEqual(
			["\\Draft", "\\Flagged", "\\Seen"].sort(),
		);
		expect(appendFlagsForTarget(false)).toEqual([]);
		expect(appendFlagsForTarget(false, ["\\Draft"])).toEqual(["\\Draft"]);
	});
});

describe("IMAP text-part download vs attachments", () => {
	const bigPdfB64 = Buffer.alloc(3_000_000, 0x41).toString("base64");
	const smallTextWithHugeAttachment = [
		"From: files@example.com",
		"To: you@example.com",
		"Message-ID: <huge-attach@example.com>",
		"Subject: Tiny text huge PDF",
		"MIME-Version: 1.0",
		'Content-Type: multipart/mixed; boundary="HUGE1"',
		"",
		"--HUGE1",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Readable body next to a huge attachment.",
		"--HUGE1",
		'Content-Type: application/pdf; name="huge.pdf"',
		'Content-Disposition: attachment; filename="huge.pdf"',
		"Content-Transfer-Encoding: base64",
		"",
		bigPdfB64,
		"--HUGE1--",
		"",
	].join("\r\n");

	const hugeTextRaw = [
		"From: big@example.com",
		"To: you@example.com",
		"Message-ID: <huge-text@example.com>",
		"Subject: Huge text body",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"x".repeat(1_500_001),
	].join("\r\n");

	// ISO-2022-JP for 「日本語テスト」 (ESC $ B … ESC ( B); all bytes ASCII-range
	const iso2022jpBody = Buffer.from([
		0x1b, 0x24, 0x42, 0x46, 0x7c, 0x4b, 0x5c, 0x38, 0x6c, 0x25, 0x46, 0x25, 0x39, 0x25, 0x48,
		0x1b, 0x28, 0x42,
	]).toString("binary");
	const japaneseRaw = [
		"From: jp@example.com",
		"To: you@example.com",
		"Message-ID: <jp-body@example.com>",
		"Subject: charset test",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=ISO-2022-JP",
		"Content-Transfer-Encoding: 7bit",
		"",
		iso2022jpBody,
	].join("\r\n");

	const hugeAttachStructure =
		`(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 40 1 NIL NIL NIL NIL)("APPLICATION" "PDF" ("NAME" "huge.pdf") NIL NIL "BASE64" ${bigPdfB64.length} NIL ("ATTACHMENT" ("FILENAME" "huge.pdf")) NIL NIL) "MIXED" ("BOUNDARY" "HUGE1") NIL NIL NIL)`;

	const server = new FakeImapServer([
		{
			path: "INBOX",
			uidValidity: 5005,
			uidNext: 4,
			messages: [
				{
					uid: 1,
					flags: new Set(),
					internalDate: new Date("2026-01-01T00:00:00Z"),
					raw: smallTextWithHugeAttachment,
					subject: "Tiny text huge PDF",
					from: "files@example.com",
					to: "you@example.com",
					messageId: "<huge-attach@example.com>",
					bodyStructure: hugeAttachStructure,
				},
				{
					uid: 2,
					flags: new Set(),
					internalDate: new Date("2026-01-02T00:00:00Z"),
					raw: hugeTextRaw,
					subject: "Huge text body",
					from: "big@example.com",
					to: "you@example.com",
					messageId: "<huge-text@example.com>",
					bodyStructure:
						'("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 1500001 1 NIL NIL NIL NIL)',
				},
				{
					uid: 3,
					flags: new Set(),
					internalDate: new Date("2026-01-03T00:00:00Z"),
					raw: japaneseRaw,
					subject: "charset test",
					from: "jp@example.com",
					to: "you@example.com",
					messageId: "<jp-body@example.com>",
					bodyStructure:
						'("TEXT" "PLAIN" ("CHARSET" "ISO-2022-JP") NIL NIL "7BIT" 18 1 NIL NIL NIL NIL)',
				},
			],
		},
	]);

	let host = "127.0.0.1";
	let port = 0;

	beforeAll(async () => {
		({ host, port } = await server.listen());
	});

	afterAll(async () => {
		await server.close();
	});

	function options() {
		return {
			credentials: { username: "fixture@example.com", password: "secret" },
			host,
			port,
			secure: false,
			logger: false as const,
		};
	}

	it("reads small text beside a 3MB attachment without fetching the attachment part", async () => {
		server.clearBodyFetches();
		const body = await readMessage(options(), {
			folder: "INBOX",
			uidValidity: 5005,
			uid: 1,
		});
		expect(body.tooLarge).toBe(false);
		expect(body.text).toContain("Readable body next to a huge attachment.");
		expect(body.attachments.some((a) => a.filename === "huge.pdf")).toBe(true);
		expect(body.hasAttachments).toBe(true);
		const sections = server.bodyFetches.map((f) => f.section);
		expect(sections.some((s) => s === "1" || s === "1.mime")).toBe(true);
		expect(sections.some((s) => s === "2" || s === "2.mime")).toBe(false);
	});

	it("returns tooLarge when text parts themselves exceed the download cap", async () => {
		server.clearBodyFetches();
		const body = await readMessage(options(), {
			folder: "INBOX",
			uidValidity: 5005,
			uid: 2,
		});
		expect(body.tooLarge).toBe(true);
		expect(body.truncated).toBe(true);
		expect(body.text).toBeNull();
		expect(body.html).toBeNull();
		// Cap decided from BODYSTRUCTURE sizes — no TEXT/part download required.
		expect(server.bodyFetches.filter((f) => f.section === "text" || f.section === "1")).toEqual(
			[],
		);
	});

	it("decodes ISO-2022-JP text parts to Unicode", async () => {
		const body = await readMessage(options(), {
			folder: "INBOX",
			uidValidity: 5005,
			uid: 3,
		});
		expect(body.tooLarge).toBe(false);
		expect(body.text).toContain("日本語テスト");
	});
});
