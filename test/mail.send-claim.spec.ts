import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	clearSendClaimsForTests,
	tryClaimSendConfirm,
} from "../src/mail/send-claim";
import { SEND_TOKEN_TTL_MS } from "../src/mail/send-intent";
import { sendOutboundMail } from "../src/mail/send";
import { FakeImapServer } from "./fixtures/fake-imap-server";
import { FakeSmtpServer } from "./fixtures/fake-smtp-server";

describe("tryClaimSendConfirm", () => {
	afterEach(() => {
		clearSendClaimsForTests();
	});

	it("allows the first claim and refuses a second for the same Message-ID", () => {
		const id = "<aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@icloud.com>";
		expect(tryClaimSendConfirm(id)).toBe(true);
		expect(tryClaimSendConfirm(id)).toBe(false);
		expect(tryClaimSendConfirm(id.toUpperCase())).toBe(false);
	});

	it("treats angle brackets as optional for the same key", () => {
		expect(tryClaimSendConfirm("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb@icloud.com")).toBe(true);
		expect(tryClaimSendConfirm("<bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb@icloud.com>")).toBe(false);
	});

	it("reclaims after expiry", () => {
		const id = "<cccccccccccccccccccccccccccccccc@icloud.com>";
		expect(tryClaimSendConfirm(id, Date.now() - 1)).toBe(true);
		expect(tryClaimSendConfirm(id)).toBe(true);
	});

	it("uses SEND_TOKEN_TTL_MS as the default claim lifetime floor", () => {
		const id = "<dddddddddddddddddddddddddddddddd@icloud.com>";
		const before = Date.now();
		expect(tryClaimSendConfirm(id)).toBe(true);
		expect(tryClaimSendConfirm(id, before + SEND_TOKEN_TTL_MS - 1)).toBe(false);
	});
});

describe("sendOutboundMail confirm claim (single-use before SMTP)", () => {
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
		smtp.releaseHeldResponses();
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

	it("allows only one of two concurrent confirms with the same token Message-ID to SMTP", async () => {
		await smtp.stop();
		smtp = new FakeSmtpServer({ holdDataResponse: true });
		await smtp.start();

		const messageId = "<eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee@icloud.com>";
		const params = {
			to: ["friend@example.com"],
			subject: "Concurrent confirm",
			text: "once",
			messageId,
		};

		const settledPromise = Promise.allSettled([
			sendOutboundMail(sendOpts(), params),
			sendOutboundMail(sendOpts(), params),
		]);

		const deadline = Date.now() + 5_000;
		while (smtp.messages.length < 1 && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 10));
		}
		expect(smtp.messages).toHaveLength(1);

		smtp.releaseHeldResponses();
		const settled = await settledPromise;
		const fulfilled = settled.filter((s) => s.status === "fulfilled");
		const rejected = settled.filter((s) => s.status === "rejected");
		expect(fulfilled).toHaveLength(1);
		expect(rejected).toHaveLength(1);
		expect((rejected[0] as PromiseRejectedResult).reason.message).toMatch(
			/send token already used/i,
		);
		expect(smtp.messages).toHaveLength(1);
		expect((fulfilled[0] as PromiseFulfilledResult<{ messageId: string }>).value.messageId).toBe(
			messageId,
		);
	});

	it("refuses replay after a successful confirm via claim (and Sent)", async () => {
		const messageId = "<ffffffffffffffffffffffffffffffff@icloud.com>";
		const params = {
			to: ["friend@example.com"],
			subject: "Replay after success",
			text: "body",
			messageId,
		};

		const first = await sendOutboundMail(sendOpts(), params);
		expect(first.smtpStatus).toBe("accepted");
		expect(smtp.messages).toHaveLength(1);

		await expect(sendOutboundMail(sendOpts(), params)).rejects.toThrow(/already sent/i);
		expect(smtp.messages).toHaveLength(1);
	});

	it("refuses replay after an unknown SMTP outcome (claim stays consumed)", async () => {
		await smtp.stop();
		smtp = new FakeSmtpServer({ dropAfterData: true });
		await smtp.start();

		const messageId = "<11111111111111111111111111111111@icloud.com>";
		const params = {
			to: ["friend@example.com"],
			subject: "Unknown then replay",
			text: "maybe",
			messageId,
		};

		const first = await sendOutboundMail(sendOpts(), params);
		expect(first.smtpStatus).toBe("unknown");
		expect(first.savedToSent).toBe(false);
		expect(smtp.messages).toHaveLength(1);
		expect(imap.mailboxes.get("Sent Messages")!.messages).toHaveLength(0);

		await expect(sendOutboundMail(sendOpts(), params)).rejects.toThrow(
			/send token already used/i,
		);
		expect(smtp.messages).toHaveLength(1);
	});
});
