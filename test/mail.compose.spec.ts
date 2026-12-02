import { describe, expect, it } from "vitest";
import { buildOutboundMime } from "../src/mail/compose";

describe("buildOutboundMime", () => {
	it("builds text/plain when only text is provided", () => {
		const raw = buildOutboundMime({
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
		const raw = buildOutboundMime({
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
		const raw = buildOutboundMime({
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
		const raw = buildOutboundMime({
			from: "a@example.com",
			to: ["b@example.com"],
			bcc: ["secret@example.com"],
			subject: "Hello",
			text: "x",
			includeBccHeader: false,
		});
		expect(raw).not.toMatch(/^Bcc:/m);
	});
});
