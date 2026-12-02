import { describe, expect, it } from "vitest";
import {
	SEND_CONFIRM_DELAY_MS,
	issueSendToken,
	verifySendToken,
	verifySendTokenDetailed,
} from "../src/mail/send-intent";

const credentials = {
	username: "me@icloud.com",
	password: "abcd-efgh-ijkl-mnop",
};

const params = {
	to: ["you@example.com"],
	subject: "Hello",
	text: "Hi there",
};

describe("send intent tokens", () => {
	it("issues a token that verifies after the confirm delay", () => {
		const { sendToken, confirmAfter } = issueSendToken(credentials, params);
		expect(confirmAfter).toBeTruthy();
		expect(verifySendToken(credentials, params, sendToken)).toBe(false);
		const later = Date.now() + SEND_CONFIRM_DELAY_MS + 1_000;
		expect(verifySendTokenDetailed(credentials, params, sendToken, later)).toEqual({ ok: true });
	});

	it("rejects confirm before confirmAfter", () => {
		const { sendToken } = issueSendToken(credentials, params);
		const result = verifySendTokenDetailed(credentials, params, sendToken);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("too_soon");
	});

	it("rejects a token when the payload changes", () => {
		const { sendToken } = issueSendToken(credentials, params);
		const later = Date.now() + SEND_CONFIRM_DELAY_MS + 1_000;
		expect(
			verifySendTokenDetailed(
				credentials,
				{ ...params, subject: "Changed" },
				sendToken,
				later,
			).ok,
		).toBe(false);
	});

	it("rejects a token for a different mailbox password", () => {
		const { sendToken } = issueSendToken(credentials, params);
		const later = Date.now() + SEND_CONFIRM_DELAY_MS + 1_000;
		expect(
			verifySendTokenDetailed(
				{ ...credentials, password: "other-password-xxxx" },
				params,
				sendToken,
				later,
			).ok,
		).toBe(false);
	});
});
