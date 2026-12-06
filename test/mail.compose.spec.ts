import { simpleParser } from "mailparser";
import { describe, expect, it } from "vitest";
import {
	buildOutboundMime,
	encodeSubjectHeader,
	formatRfc5322Date,
	generateMessageId,
	normalizeMessageId,
} from "../src/mail/compose";

describe("buildOutboundMime", () => {
	it("builds text/plain when only text is provided", () => {
		const { raw } = buildOutboundMime({
			from: "a@example.com",
			to: ["b@example.com"],
			subject: "Hello",
			text: "Plain body",
		});
		expect(raw).toContain("Content-Type: text/plain");
		expect(raw).toContain("Plain body");
		expect(raw).not.toContain("multipart/alternative");
	});

	it("keeps HTML in multipart/alternative", () => {
		const { raw } = buildOutboundMime({
			from: "a@example.com",
			to: ["b@example.com"],
			subject: "Hello",
			text: "Plain",
			html: "<p>Rich</p>",
		});
		expect(raw).toContain("multipart/alternative");
		expect(raw).toContain("Content-Type: text/html");
		expect(raw).toContain("<p>Rich</p>");
		expect(raw).toContain("Plain");
	});

	it("derives plain text from HTML when text is omitted", () => {
		const { raw } = buildOutboundMime({
			from: "a@example.com",
			to: ["b@example.com"],
			subject: "Hello",
			html: "<b>Only html</b>",
		});
		expect(raw).toContain("multipart/alternative");
		expect(raw).toMatch(/Only html/);
		expect(raw).toContain("<b>Only html</b>");
	});

	it("omits Bcc from headers when includeBccHeader is false", () => {
		const { raw } = buildOutboundMime({
			from: "a@example.com",
			to: ["b@example.com"],
			bcc: ["secret@example.com"],
			subject: "Hello",
			text: "x",
			includeBccHeader: false,
		});
		expect(raw).not.toMatch(/^Bcc:/m);
	});

	it("emits a parseable Date and a Message-ID scoped to the sender domain", async () => {
		const fixed = new Date("2026-12-06T01:43:00.000Z");
		const { raw, messageId } = buildOutboundMime({
			from: "user@icloud.com",
			to: ["friend@example.com"],
			subject: "Hello",
			text: "body",
			date: fixed,
		});

		expect(messageId).toMatch(/^<[0-9a-f]{32}@icloud\.com>$/);
		expect(raw).toContain(`Date: ${formatRfc5322Date(fixed)}`);
		expect(raw).toContain(`Message-ID: ${messageId}`);

		const parsed = await simpleParser(raw);
		expect(parsed.date?.toISOString()).toBe(fixed.toISOString());
		// mailparser may keep angle brackets on messageId depending on version.
		expect(parsed.messageId?.replace(/^<|>$/g, "")).toBe(messageId.replace(/^<|>$/g, ""));
	});

	it("keeps a caller-supplied Message-ID and normalizes angle brackets", async () => {
		const { raw, messageId } = buildOutboundMime({
			from: "user@icloud.com",
			to: ["friend@example.com"],
			subject: "Hello",
			text: "body",
			messageId: "custom-id@example.org",
		});
		expect(messageId).toBe("<custom-id@example.org>");
		expect(raw).toContain("Message-ID: <custom-id@example.org>");
		const parsed = await simpleParser(raw);
		expect(parsed.messageId?.replace(/^<|>$/g, "")).toBe("custom-id@example.org");
	});

	it("generates unique Message-IDs across two builds (send-equivalent)", () => {
		const a = buildOutboundMime({
			from: "a@example.com",
			to: ["b@example.com"],
			subject: "One",
			text: "x",
		});
		const b = buildOutboundMime({
			from: "a@example.com",
			to: ["b@example.com"],
			subject: "Two",
			text: "y",
		});
		expect(a.messageId).not.toBe(b.messageId);
		expect(a.messageId).toMatch(/^<[0-9a-f]{32}@example\.com>$/);
		expect(b.messageId).toMatch(/^<[0-9a-f]{32}@example\.com>$/);
	});

	it("leaves ASCII subjects unencoded", () => {
		const { raw } = buildOutboundMime({
			from: "a@example.com",
			to: ["b@example.com"],
			subject: "Hello world",
			text: "x",
		});
		expect(raw).toMatch(/^Subject: Hello world\r\n/m);
		expect(raw).not.toContain("=?UTF-8?");
	});

	it("RFC 2047-encodes a Japanese subject so mailparser round-trips it", async () => {
		const subject = "こんにちは世界";
		const { raw } = buildOutboundMime({
			from: "a@example.com",
			to: ["b@example.com"],
			subject,
			text: "本文",
		});

		expect(raw).toMatch(/^Subject: =\?UTF-8\?B\?/m);
		expect(raw).not.toMatch(/^Subject: こんにちは/m);

		const parsed = await simpleParser(raw);
		expect(parsed.subject).toBe(subject);
	});

	it("folds a long Japanese subject without splitting multibyte characters", async () => {
		// 40 Japanese chars ≈ 120 UTF-8 bytes → multiple encoded-words (45-byte chunks).
		const subject = "日本語の件名で折り返しが必要になるほど長いテスト文字列を用意します追加分です";
		expect(Buffer.byteLength(subject, "utf8")).toBeGreaterThan(45);

		const encoded = encodeSubjectHeader(subject);
		expect(encoded).toContain("\r\n ");
		const words = encoded.split("\r\n ");
		expect(words.length).toBeGreaterThan(1);
		expect(words[0]!.length).toBeLessThanOrEqual(69); // room for `Subject: `
		for (const word of words) {
			expect(word.length).toBeLessThanOrEqual(75);
			expect(word).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
		}

		const { raw } = buildOutboundMime({
			from: "a@example.com",
			to: ["b@example.com"],
			subject,
			text: "body",
		});

		let inHeaders = true;
		let inSubject = false;
		for (const line of raw.split("\r\n")) {
			if (!inHeaders) break;
			if (line === "") {
				inHeaders = false;
				break;
			}
			expect(line.length).toBeLessThanOrEqual(998);
			if (line.startsWith("Subject:")) {
				inSubject = true;
				expect(line.length).toBeLessThanOrEqual(78);
			} else if (inSubject && /^\s/.test(line)) {
				expect(line.length).toBeLessThanOrEqual(78);
			} else {
				inSubject = false;
			}
		}

		const parsed = await simpleParser(raw);
		expect(parsed.subject).toBe(subject);
	});
});

describe("message-id helpers", () => {
	it("generateMessageId uses the from domain", () => {
		expect(generateMessageId("me@mail.me.com")).toMatch(/^<[0-9a-f]{32}@mail\.me\.com>$/);
	});

	it("normalizeMessageId accepts bracketed or bare forms", () => {
		expect(normalizeMessageId("<x@y.z>", "a@b.c")).toBe("<x@y.z>");
		expect(normalizeMessageId("x@y.z", "a@b.c")).toBe("<x@y.z>");
	});

	it("normalizeMessageId rejects malformed ids", () => {
		expect(() => normalizeMessageId("not-an-id", "a@b.c")).toThrow(/local@domain/);
		expect(() => normalizeMessageId("a@b@c", "a@b.c")).toThrow(/local@domain/);
		expect(() => normalizeMessageId("bad\nid@x.com", "a@b.c")).toThrow(/single-line/);
	});
});
