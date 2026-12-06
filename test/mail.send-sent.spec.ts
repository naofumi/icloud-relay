import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureSavedToSent } from "../src/mail/imap";
import { clearSendClaimsForTests } from "../src/mail/send-claim";
import { sendOutboundMail } from "../src/mail/send";
import { FakeImapServer } from "./fixtures/fake-imap-server";
import { FakeSmtpServer } from "./fixtures/fake-smtp-server";

describe("sendOutboundMail saves to Sent after confirmed SMTP", () => {
	let smtp: FakeSmtpServer;
	let imap: FakeImapServer;
	let imapHost = "127.0.0.1";
	let imapPort = 0;

	const credentials = { username: "sender@icloud.com", password: "app-specific" };

	beforeEach(async () => {
		clearSendClaimsForTests();
		smtp = new FakeSmtpServer();
		await smtp.start();
		imap = new FakeImapServer();
		({ host: imapHost, port: imapPort } = await imap.listen());
	});

	afterEach(async () => {
		await smtp.stop();
		await imap.close();
		clearSendClaimsForTests();
	});

	const sendOpts = () => ({
		credentials,
		host: "127.0.0.1",
		port: smtp.port,
		useStartTls: false,
		imap: { host: imapHost, port: imapPort, secure: false, logger: false as const },
	});

	it("appends exact SMTP bytes to Sent with \\Seen and does not duplicate on re-check", async () => {
		const result = await sendOutboundMail(sendOpts(), {
			to: ["friend@example.com"],
			subject: "Hello Sent",
			text: "body line",
		});

		expect(result.smtpStatus).toBe("accepted");
		expect(result.savedToSent).toBe(true);
		expect(result.sentFolder).toBe("Sent Messages");
		expect(result.messageId).toMatch(/^<[0-9a-f]{32}@icloud\.com>$/);
		expect(smtp.messages).toHaveLength(1);

		const sent = imap.mailboxes.get("Sent Messages")!;
		expect(sent.messages).toHaveLength(1);
		const stored = sent.messages[0]!;
		expect(stored.messageId).toBe(result.messageId);
		expect(stored.raw).toBe(smtp.messages[0]!.data);
		expect(stored.flags.has("\\Seen")).toBe(true);

		const again = await ensureSavedToSent(
			{
				credentials,
				host: imapHost,
				port: imapPort,
				secure: false,
				logger: false,
			},
			{ raw: stored.raw, messageId: result.messageId },
		);
		expect(again.savedToSent).toBe(true);
		expect(again.alreadyPresent).toBe(true);
		expect(imap.mailboxes.get("Sent Messages")!.messages).toHaveLength(1);
	});

	it("reports append failure without resending", async () => {
		await imap.close();
		imap = new FakeImapServer({ rejectAppend: true });
		({ host: imapHost, port: imapPort } = await imap.listen());

		const result = await sendOutboundMail(sendOpts(), {
			to: ["friend@example.com"],
			subject: "Will fail Sent",
			text: "still sent over SMTP",
		});

		expect(result.smtpStatus).toBe("accepted");
		expect(result.accepted).toEqual(["friend@example.com"]);
		expect(result.savedToSent).toBe(false);
		expect(result.sentSaveReason).toMatch(/APPEND|append|rejected|NO/i);
		expect(smtp.messages).toHaveLength(1);
		expect(imap.mailboxes.get("Sent Messages")!.messages).toHaveLength(0);
	});

	it("does not append when SMTP outcome is unconfirmed", async () => {
		await smtp.stop();
		smtp = new FakeSmtpServer({ dropAfterData: true });
		await smtp.start();

		const result = await sendOutboundMail(sendOpts(), {
			to: ["friend@example.com"],
			subject: "Unconfirmed",
			text: "maybe delivered",
		});

		expect(result.smtpStatus).toBe("unknown");
		expect(result.accepted).toEqual([]);
		expect(result.savedToSent).toBe(false);
		expect(result.sentSaveReason).toBe("smtp_unconfirmed");
		expect(smtp.messages).toHaveLength(1);
		expect(imap.mailboxes.get("Sent Messages")!.messages).toHaveLength(0);
	});

	it("resolves Sent via \\Sent even when path is not the iCloud default name", async () => {
		await imap.close();
		imap = new FakeImapServer([
			{
				path: "INBOX",
				uidValidity: 1,
				uidNext: 1,
				messages: [],
			},
			{
				path: "Gesendet",
				uidValidity: 9,
				uidNext: 1,
				messages: [],
				specialUse: "\\Sent",
			},
		]);
		({ host: imapHost, port: imapPort } = await imap.listen());

		const result = await sendOutboundMail(sendOpts(), {
			to: ["a@example.com"],
			subject: "Special-use Sent",
			text: "x",
		});

		expect(result.savedToSent).toBe(true);
		expect(result.sentFolder).toBe("Gesendet");
		expect(imap.mailboxes.get("Gesendet")!.messages).toHaveLength(1);
	});

	it("falls back to Sent Messages when \\Sent is absent", async () => {
		await imap.close();
		imap = new FakeImapServer([
			{
				path: "INBOX",
				uidValidity: 1,
				uidNext: 1,
				messages: [],
			},
			{
				path: "Sent Messages",
				uidValidity: 9,
				uidNext: 1,
				messages: [],
				// no specialUse — name fallback
			},
		]);
		({ host: imapHost, port: imapPort } = await imap.listen());

		const result = await sendOutboundMail(sendOpts(), {
			to: ["a@example.com"],
			subject: "Name fallback",
			text: "x",
		});

		expect(result.savedToSent).toBe(true);
		expect(result.sentFolder).toBe("Sent Messages");
	});

	it("refuses a replayed confirm Message-ID already in Sent (single-use)", async () => {
		const messageId = "<aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@icloud.com>";
		const params = {
			to: ["friend@example.com"],
			subject: "Once only",
			text: "body",
			messageId,
		};

		const first = await sendOutboundMail(sendOpts(), params);
		expect(first.smtpStatus).toBe("accepted");
		expect(first.messageId).toBe(messageId);
		expect(smtp.messages).toHaveLength(1);

		await expect(sendOutboundMail(sendOpts(), params)).rejects.toThrow(/already sent/i);
		expect(smtp.messages).toHaveLength(1);
		expect(imap.mailboxes.get("Sent Messages")!.messages).toHaveLength(1);
	});

	it("uses the provided Message-ID on the normal confirm path", async () => {
		const messageId = "<bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb@icloud.com>";
		const result = await sendOutboundMail(sendOpts(), {
			to: ["friend@example.com"],
			subject: "Deterministic id",
			text: "ok",
			messageId,
		});
		expect(result.smtpStatus).toBe("accepted");
		expect(result.messageId).toBe(messageId);
		expect(smtp.messages[0]!.data).toContain(`Message-ID: ${messageId}`);
		expect(imap.mailboxes.get("Sent Messages")!.messages[0]!.messageId).toBe(messageId);
	});
});
