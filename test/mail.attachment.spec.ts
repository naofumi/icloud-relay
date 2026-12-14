import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAttachment, readMessage } from "../src/mail/imap";
import { decodeMimeFilename } from "../src/mail/mime";
import { MAX_ATTACHMENT_BYTES } from "../src/mail/types";
import { FakeImapServer } from "./fixtures/fake-imap-server";

const PDF_BYTES = Buffer.from("%PDF-1.4\nfixture-report");
const PDF_B64 = PDF_BYTES.toString("base64");

function multipartWithPdf(opts: {
	filenameHeader: string;
	filenameStructure: string;
	declaredSize?: number;
	bodyB64?: string;
	flags?: Set<string>;
}): {
	raw: string;
	structure: string;
	flags: Set<string>;
} {
	const bodyB64 = opts.bodyB64 ?? PDF_B64;
	const declared = opts.declaredSize ?? Buffer.from(bodyB64, "base64").byteLength;
	const raw = [
		"From: files@example.com",
		"To: you@example.com",
		"Message-ID: <attach-test@example.com>",
		"Subject: Attachment fixture",
		"MIME-Version: 1.0",
		'Content-Type: multipart/mixed; boundary="MIXATT"',
		"",
		"--MIXATT",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"See attached.",
		"--MIXATT",
		'Content-Type: application/pdf; name="report.pdf"',
		`Content-Disposition: attachment; ${opts.filenameHeader}`,
		"Content-Transfer-Encoding: base64",
		"",
		bodyB64,
		"--MIXATT--",
		"",
	].join("\r\n");
	const structure =
		`(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 12 1 NIL NIL NIL NIL)` +
		`("APPLICATION" "PDF" ("NAME" "report.pdf") NIL NIL "BASE64" ${declared} NIL ("ATTACHMENT" (${opts.filenameStructure})) NIL NIL) ` +
		`"MIXED" ("BOUNDARY" "MIXATT") NIL NIL NIL)`;
	return { raw, structure, flags: opts.flags ?? new Set() };
}

describe("decodeMimeFilename", () => {
	it("decodes RFC 2047 Japanese filenames", () => {
		expect(decodeMimeFilename("=?UTF-8?B?5a6J5YWo6YCJ6YCjLnBkZg==?=")).toBe("安全选連.pdf");
	});

	it("passes through plain names", () => {
		expect(decodeMimeFilename("report.pdf")).toBe("report.pdf");
	});
});

describe("mail_get_attachment against FakeImap", () => {
	const jpHeader = "filename*=UTF-8''%E5%A0%B1%E5%91%8A.pdf";
	const jpStructure = '"FILENAME*" "UTF-8\'\'%E5%A0%B1%E5%91%8A.pdf"';
	const jp = multipartWithPdf({
		filenameHeader: jpHeader,
		filenameStructure: jpStructure,
		flags: new Set(),
	});

	const overDeclared = multipartWithPdf({
		filenameHeader: 'filename="huge.pdf"',
		filenameStructure: '"FILENAME" "huge.pdf"',
		declaredSize: MAX_ATTACHMENT_BYTES + 1,
		bodyB64: PDF_B64,
		flags: new Set(),
	});

	const lyingSize = multipartWithPdf({
		filenameHeader: 'filename="lie.pdf"',
		filenameStructure: '"FILENAME" "lie.pdf"',
		declaredSize: 50,
		bodyB64: Buffer.alloc(8_000, 0x41).toString("base64"),
		flags: new Set(["\\Seen"]),
	});

	const server = new FakeImapServer([
		{
			path: "INBOX",
			uidValidity: 9001,
			uidNext: 5,
			messages: [
				{
					uid: 1,
					flags: new Set(),
					internalDate: new Date("2026-03-01T00:00:00Z"),
					raw: jp.raw,
					subject: "Attachment fixture",
					from: "files@example.com",
					to: "you@example.com",
					messageId: "<attach-jp@example.com>",
					bodyStructure: jp.structure,
				},
				{
					uid: 2,
					flags: new Set(),
					internalDate: new Date("2026-03-02T00:00:00Z"),
					raw: overDeclared.raw,
					subject: "Over declared",
					from: "files@example.com",
					to: "you@example.com",
					messageId: "<attach-over@example.com>",
					bodyStructure: overDeclared.structure,
				},
				{
					uid: 3,
					flags: new Set(["\\Seen"]),
					internalDate: new Date("2026-03-03T00:00:00Z"),
					raw: lyingSize.raw,
					subject: "Lying size",
					from: "files@example.com",
					to: "you@example.com",
					messageId: "<attach-lie@example.com>",
					bodyStructure: lyingSize.structure,
				},
				{
					uid: 4,
					flags: new Set(),
					internalDate: new Date("2026-03-04T00:00:00Z"),
					raw: [
						"From: plain@example.com",
						"To: you@example.com",
						"Subject: No attach",
						"MIME-Version: 1.0",
						"Content-Type: text/plain; charset=utf-8",
						"",
						"Just text.",
					].join("\r\n"),
					subject: "No attach",
					from: "plain@example.com",
					to: "you@example.com",
					messageId: "<plain@example.com>",
					bodyStructure:
						'("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 10 1 NIL NIL NIL NIL)',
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

	const options = () => ({
		credentials: { username: "fixture@example.com", password: "secret" },
		host,
		port,
		secure: false,
		logger: false as const,
	});

	it("exposes part ids on mail_read attachment metadata", async () => {
		const body = await readMessage(options(), {
			folder: "INBOX",
			uidValidity: 9001,
			uid: 1,
		});
		expect(body.attachments).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					part: "2",
					contentType: "application/pdf",
				}),
			]),
		);
	});

	it("fetches a PDF attachment with identical decoded bytes", async () => {
		const beforeFetches = server.partBodyFetches.length;
		const att = await getAttachment(options(), {
			folder: "INBOX",
			uidValidity: 9001,
			uid: 1,
			part: "2",
		});
		expect(att.bytes.equals(PDF_BYTES)).toBe(true);
		expect(att.contentType).toBe("application/pdf");
		expect(att.size).toBe(PDF_BYTES.byteLength);
		expect(server.partBodyFetches.length).toBeGreaterThan(beforeFetches);
	});

	it("decodes Japanese RFC 2231 filenames from the part", async () => {
		const att = await getAttachment(options(), {
			folder: "INBOX",
			uidValidity: 9001,
			uid: 1,
			part: "2",
		});
		expect(att.filename).toBe("報告.pdf");
	});

	it("refuses over-cap declared size without downloading the part body", async () => {
		server.partBodyFetches.length = 0;
		await expect(
			getAttachment(options(), {
				folder: "INBOX",
				uidValidity: 9001,
				uid: 2,
				part: "2",
			}),
		).rejects.toThrow(/declared size .* exceeds cap/);
		expect(server.partBodyFetches.filter((f) => f.uid === 2)).toEqual([]);
	});

	it("cuts off when streamed bytes exceed the cap despite a small declared size", async () => {
		await expect(
			getAttachment(options(), {
				folder: "INBOX",
				uidValidity: 9001,
				uid: 3,
				part: "2",
				maxBytes: 1_000,
			}),
		).rejects.toThrow(/exceeds .* bytes while streaming/);
	});

	it("errors on wrong uidValidity", async () => {
		await expect(
			getAttachment(options(), {
				folder: "INBOX",
				uidValidity: 1,
				uid: 1,
				part: "2",
			}),
		).rejects.toThrow(/UIDVALIDITY mismatch/);
	});

	it("refuses a non-attachment body part", async () => {
		await expect(
			getAttachment(options(), {
				folder: "INBOX",
				uidValidity: 9001,
				uid: 1,
				part: "1",
			}),
		).rejects.toThrow(/not an attachment or inline file/);

		await expect(
			getAttachment(options(), {
				folder: "INBOX",
				uidValidity: 9001,
				uid: 4,
				part: "1",
			}),
		).rejects.toThrow(/not an attachment or inline file/);
	});

	it("does not set \\Seen when fetching an attachment", async () => {
		const msg = server.mailboxes.get("INBOX")!.messages.find((m) => m.uid === 1)!;
		expect(msg.flags.has("\\Seen")).toBe(false);
		await getAttachment(options(), {
			folder: "INBOX",
			uidValidity: 9001,
			uid: 1,
			part: "2",
		});
		expect(msg.flags.has("\\Seen")).toBe(false);
	});
});
