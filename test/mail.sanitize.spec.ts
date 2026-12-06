import { afterEach, describe, expect, it } from "vitest";
import { assertEmailAddress, assertSingleLine } from "../src/mail/sanitize";
import { callTool } from "../src/mcp/tools";

describe("header sanitizers", () => {
	it("rejects CR/LF in header values", () => {
		expect(() => assertSingleLine("hello\r\nBcc: evil@x.com", "subject")).toThrow(/CR/);
		expect(() => assertEmailAddress("a@b.com\nevil@x.com", "to")).toThrow(/CR/);
	});

	it("accepts normal addresses and subjects", () => {
		expect(assertEmailAddress("you@icloud.com", "to")).toBe("you@icloud.com");
		expect(assertSingleLine("Hello there", "subject")).toBe("Hello there");
	});
});

describe("mail_send confirmation", () => {
	const prevRelay = process.env.RELAY_ACCESS_TOKEN;
	const prevSend = process.env.MAIL_SEND_ENABLED;

	afterEach(() => {
		if (prevRelay === undefined) delete process.env.RELAY_ACCESS_TOKEN;
		else process.env.RELAY_ACCESS_TOKEN = prevRelay;
		if (prevSend === undefined) delete process.env.MAIL_SEND_ENABLED;
		else process.env.MAIL_SEND_ENABLED = prevSend;
	});

	it("returns a preview token instead of sending when confirm is omitted", async () => {
		process.env.MAIL_SEND_ENABLED = "true";
		process.env.RELAY_ACCESS_TOKEN = "sanitize-spec-relay-token";
		const result = (await callTool(
			"mail_send",
			{
				to: ["friend@example.com"],
				subject: "hi",
				text: "body",
			},
			{ username: "you@icloud.com", password: "x" },
		)) as { needsConfirmation: boolean; sendToken: string; message: string };

		expect(result.needsConfirmation).toBe(true);
		expect(result.sendToken.length).toBeGreaterThan(20);
		expect(result.message).toMatch(/human must review/i);
	});

	it("refuses confirm=true without a valid sendToken", async () => {
		process.env.MAIL_SEND_ENABLED = "true";
		process.env.RELAY_ACCESS_TOKEN = "sanitize-spec-relay-token";
		await expect(
			callTool(
				"mail_send",
				{
					to: ["friend@example.com"],
					subject: "hi",
					text: "body",
					confirm: true,
				},
				{ username: "you@icloud.com", password: "x" },
			),
		).rejects.toThrow(/sendToken/);
	});
});
