import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import {
	SEND_CONFIRM_DELAY_MS,
	issueSendToken,
	messageIdForSendNonce,
	payloadDigest,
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

/** Mint a token the way the pre-HKDF code did (HMAC with app password). */
function issueLegacyPasswordSendToken(
	creds: { username: string; password: string },
	sendParams: { to: string[]; subject: string; text: string },
): string {
	const iat = Date.now();
	const exp = iat + 5 * 60_000;
	const digest = payloadDigest(sendParams);
	const sig = createHmac("sha256", creds.password)
		.update(`${creds.username.toLowerCase()}|${iat}|${exp}|${digest}`)
		.digest("hex");
	return Buffer.from(JSON.stringify({ iat, exp, digest, sig })).toString("base64url");
}

const RELAY_SECRET = "test-relay-access-token-for-send-intent";

describe("send intent tokens", () => {
	const prevRelay = process.env.RELAY_ACCESS_TOKEN;

	beforeEach(() => {
		process.env.RELAY_ACCESS_TOKEN = RELAY_SECRET;
	});

	afterEach(() => {
		if (prevRelay === undefined) delete process.env.RELAY_ACCESS_TOKEN;
		else process.env.RELAY_ACCESS_TOKEN = prevRelay;
	});

	it("issues a token that verifies after the confirm delay and binds the payload digest", () => {
		const { sendToken, confirmAfter, nonce } = issueSendToken(credentials, params);
		expect(confirmAfter).toBeTruthy();
		expect(nonce).toMatch(/^[0-9a-f]{32}$/);
		expect(messageIdForSendNonce(credentials.username, nonce)).toBe(
			`<${nonce}@icloud.com>`,
		);
		expect(verifySendToken(credentials, params, sendToken)).toBe(false);
		const later = Date.now() + SEND_CONFIRM_DELAY_MS + 1_000;
		const check = verifySendTokenDetailed(credentials, params, sendToken, later);
		expect(check).toEqual({ ok: true, nonce });
		const parsed = JSON.parse(
			Buffer.from(sendToken, "base64url").toString("utf8"),
		) as { digest: string };
		expect(parsed.digest).toBe(payloadDigest(params));
	});

	it("rejects confirm before confirmAfter", () => {
		const { sendToken } = issueSendToken(credentials, params);
		const result = verifySendTokenDetailed(credentials, params, sendToken);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("too_soon");
	});

	it("rejects a token when the payload changes (digest binding)", () => {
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

	it("rejects an expired token", () => {
		const { sendToken } = issueSendToken(credentials, params);
		const afterExpiry = Date.now() + 6 * 60_000;
		const result = verifySendTokenDetailed(credentials, params, sendToken, afterExpiry);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("expired");
	});

	it("rejects a tampered token signature", () => {
		const { sendToken } = issueSendToken(credentials, params);
		const parsed = JSON.parse(
			Buffer.from(sendToken, "base64url").toString("utf8"),
		) as Record<string, unknown>;
		parsed.sig = "ab".repeat(32);
		const tampered = Buffer.from(JSON.stringify(parsed)).toString("base64url");
		const later = Date.now() + SEND_CONFIRM_DELAY_MS + 1_000;
		const result = verifySendTokenDetailed(credentials, params, tampered, later);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("invalid");
	});

	it("rejects a token when RELAY_ACCESS_TOKEN differs (not the mailbox password)", () => {
		const { sendToken } = issueSendToken(credentials, params);
		process.env.RELAY_ACCESS_TOKEN = "a-different-relay-secret";
		const later = Date.now() + SEND_CONFIRM_DELAY_MS + 1_000;
		expect(verifySendTokenDetailed(credentials, params, sendToken, later).ok).toBe(false);
		// Same mailbox password must not restore validity under a different relay secret.
		expect(
			verifySendTokenDetailed(
				{ ...credentials, password: credentials.password },
				params,
				sendToken,
				later,
			).ok,
		).toBe(false);
	});

	it("rejects a token minted with the legacy app-password HMAC key", () => {
		const legacy = issueLegacyPasswordSendToken(credentials, params);
		const later = Date.now() + SEND_CONFIRM_DELAY_MS + 1_000;
		const result = verifySendTokenDetailed(credentials, params, legacy, later);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toBe("invalid");
	});

	it("does not use the mailbox app password as the HMAC key", () => {
		const { sendToken, nonce } = issueSendToken(credentials, params);
		const parsed = JSON.parse(
			Buffer.from(sendToken, "base64url").toString("utf8"),
		) as { iat: number; exp: number; digest: string; nonce: string; sig: string };
		const passwordSig = createHmac("sha256", credentials.password)
			.update(
				`${credentials.username.toLowerCase()}|${parsed.iat}|${parsed.exp}|${parsed.digest}|${nonce}`,
			)
			.digest("hex");
		expect(parsed.sig).not.toBe(passwordSig);
	});

	it("fails closed when RELAY_ACCESS_TOKEN is missing", () => {
		delete process.env.RELAY_ACCESS_TOKEN;
		expect(() => issueSendToken(credentials, params)).toThrow(/RELAY_ACCESS_TOKEN/);
	});
});
