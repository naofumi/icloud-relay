import { describe, expect, it } from "vitest";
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
	it("returns a preview token instead of sending when confirm is omitted", async () => {
		process.env.MAIL_SEND_ENABLED = "true";
		const result = (await callTool(
			"mail_send",
			{
				to: ["friend@example.com"],
				subject: "hi",
				text: "body",
			},
			{ username: "you@icloud.com", password: "x" },
		)) as { needsConfirmation: boolean; sendToken: string };

		expect(result.needsConfirmation).toBe(true);
		expect(result.sendToken.length).toBeGreaterThan(20);
		delete process.env.MAIL_SEND_ENABLED;
	});

	it("refuses confirm=true without a valid sendToken", async () => {
		process.env.MAIL_SEND_ENABLED = "true";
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
		delete process.env.MAIL_SEND_ENABLED;
	});
});
