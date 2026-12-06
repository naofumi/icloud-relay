import { simpleParser } from "mailparser";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { smtpDeliver } from "../src/mail/smtp";
import { FakeSmtpServer } from "./fixtures/fake-smtp-server";

describe("smtpDeliver message headers", () => {
	let server: FakeSmtpServer;

	beforeEach(async () => {
		server = new FakeSmtpServer();
		await server.start();
	});

	afterEach(async () => {
		await server.stop();
	});

	it("puts Date and unique Message-IDs on two sends and returns messageId", async () => {
		const credentials = { username: "sender@icloud.com", password: "app-specific" };
		const opts = {
			credentials,
			host: "127.0.0.1",
			port: server.port,
			useStartTls: false,
		};

		const first = await smtpDeliver(opts, {
			to: ["a@example.com"],
			subject: "First",
			text: "one",
		});
		const second = await smtpDeliver(opts, {
			to: ["b@example.com"],
			subject: "Second",
			text: "two",
		});

		expect(first.status).toBe("accepted");
		expect(second.status).toBe("accepted");
		expect(server.messages).toHaveLength(2);
		expect(first.messageId).toMatch(/^<[0-9a-f]{32}@icloud\.com>$/);
		expect(second.messageId).toMatch(/^<[0-9a-f]{32}@icloud\.com>$/);
		expect(first.messageId).not.toBe(second.messageId);

		for (const [i, msg] of server.messages.entries()) {
			const parsed = await simpleParser(msg.data);
			expect(parsed.date).toBeInstanceOf(Date);
			expect(Number.isNaN(parsed.date!.getTime())).toBe(false);
			const expectedId = i === 0 ? first.messageId : second.messageId;
			expect(parsed.messageId?.replace(/^<|>$/g, "")).toBe(expectedId.replace(/^<|>$/g, ""));
			expect(msg.data).toContain(`Message-ID: ${expectedId}`);
		}
	});

	it("round-trips a Japanese subject through SMTP DATA bytes", async () => {
		const subject = "会議室の予約について";
		const result = await smtpDeliver(
			{
				credentials: { username: "sender@icloud.com", password: "x" },
				host: "127.0.0.1",
				port: server.port,
				useStartTls: false,
			},
			{
				to: ["friend@example.com"],
				subject,
				text: "よろしくお願いします。",
			},
		);

		expect(result.status).toBe("accepted");
		expect(result.messageId).toBeTruthy();
		const raw = server.messages[0]!.data;
		expect(raw).toMatch(/^Subject: =\?UTF-8\?B\?/m);
		const parsed = await simpleParser(raw);
		expect(parsed.subject).toBe(subject);

		// Example headers for the PR write-up / human inspection:
		const headerEnd = raw.indexOf("\r\n\r\n");
		const headers = raw.slice(0, headerEnd);
		expect(headers).toContain("Date:");
		expect(headers).toContain("Message-ID:");
		expect(headers).toContain("Subject:");
	});
});
