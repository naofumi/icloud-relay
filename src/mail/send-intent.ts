import {
	createHash,
	createHmac,
	hkdfSync,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";
import type { MailCredentials } from "./credentials";
import type { SendParams } from "./types";

/** Send-token lifetime from mint; confirm claims use a TTL at least this long. */
export const SEND_TOKEN_TTL_MS = 5 * 60_000;
/** Minimum wait between preview and confirm so a single automated turn cannot send immediately. */
export const SEND_CONFIRM_DELAY_MS = 15_000;

/** HKDF salt (fixed) — not a secret; pairs with info for domain separation. */
const SEND_TOKEN_HKDF_SALT = "icloud-relay.send-token.v1";
/** HKDF info / domain-separation label for send-token HMAC keys. */
export const SEND_TOKEN_HKDF_INFO = "icloud-relay/mail-send-token";

type TokenPayload = {
	iat: number;
	exp: number;
	digest: string;
	/** Random nonce; also the Message-ID local-part for idempotent confirm. */
	nonce: string;
	sig: string;
};

function canonicalSendPayload(params: SendParams): string {
	return JSON.stringify({
		to: params.to,
		cc: params.cc ?? [],
		bcc: params.bcc ?? [],
		subject: params.subject,
		text: params.text ?? "",
		html: params.html ?? "",
		inReplyTo: params.inReplyTo ?? "",
		references: params.references ?? [],
	});
}

export function payloadDigest(params: SendParams): string {
	return createHash("sha256").update(canonicalSendPayload(params)).digest("hex");
}

/**
 * Derive a dedicated send-token HMAC key from RELAY_ACCESS_TOKEN via HKDF.
 * Never uses the mailbox app password. Fails closed when the relay secret is missing.
 */
export function getSendTokenSigningKey(): Buffer {
	const secret = process.env.RELAY_ACCESS_TOKEN?.trim() ?? "";
	if (!secret) {
		throw new Error(
			"Cannot mint or verify send tokens: RELAY_ACCESS_TOKEN is not configured. " +
				"Set the existing relay secret (no new secret required).",
		);
	}
	return Buffer.from(
		hkdfSync("sha256", secret, SEND_TOKEN_HKDF_SALT, SEND_TOKEN_HKDF_INFO, 32),
	);
}

function domainFromUsername(username: string): string {
	const at = username.lastIndexOf("@");
	if (at <= 0 || at === username.length - 1) return "localhost";
	return username.slice(at + 1).replace(/[>\s]/g, "");
}

/** Deterministic Message-ID from the token nonce + mailbox domain. */
export function messageIdForSendNonce(username: string, nonce: string): string {
	const bare = nonce.trim().replace(/^<|>$/g, "");
	if (!/^[0-9a-f]{32}$/i.test(bare)) {
		throw new Error("Invalid send-token nonce for Message-ID");
	}
	return `<${bare.toLowerCase()}@${domainFromUsername(username)}>`;
}

function signToken(
	key: Buffer,
	username: string,
	iat: number,
	exp: number,
	digest: string,
	nonce: string,
): string {
	return createHmac("sha256", key)
		.update(`${username.toLowerCase()}|${iat}|${exp}|${digest}|${nonce}`)
		.digest("hex");
}

export function issueSendToken(
	credentials: MailCredentials,
	params: SendParams,
): { sendToken: string; expiresAt: string; confirmAfter: string; nonce: string } {
	const key = getSendTokenSigningKey();
	const iat = Date.now();
	const exp = iat + SEND_TOKEN_TTL_MS;
	const digest = payloadDigest(params);
	const nonce = randomBytes(16).toString("hex");
	const sig = signToken(key, credentials.username, iat, exp, digest, nonce);
	const sendToken = Buffer.from(
		JSON.stringify({ iat, exp, digest, nonce, sig } satisfies TokenPayload),
	).toString("base64url");
	return {
		sendToken,
		expiresAt: new Date(exp).toISOString(),
		confirmAfter: new Date(iat + SEND_CONFIRM_DELAY_MS).toISOString(),
		nonce,
	};
}

export type SendTokenVerifyResult =
	| { ok: true; nonce: string }
	| { ok: false; reason: "invalid" | "expired" | "too_soon" | "mismatch" };

export function verifySendTokenDetailed(
	credentials: MailCredentials,
	params: SendParams,
	sendToken: string,
	now = Date.now(),
): SendTokenVerifyResult {
	let key: Buffer;
	try {
		key = getSendTokenSigningKey();
	} catch {
		return { ok: false, reason: "invalid" };
	}

	let parsed: TokenPayload;
	try {
		parsed = JSON.parse(Buffer.from(sendToken, "base64url").toString("utf8")) as TokenPayload;
	} catch {
		return { ok: false, reason: "invalid" };
	}
	if (
		typeof parsed.iat !== "number" ||
		typeof parsed.exp !== "number" ||
		typeof parsed.digest !== "string" ||
		typeof parsed.nonce !== "string" ||
		typeof parsed.sig !== "string"
	) {
		return { ok: false, reason: "invalid" };
	}
	if (!/^[0-9a-f]{32}$/i.test(parsed.nonce)) {
		return { ok: false, reason: "invalid" };
	}
	if (now > parsed.exp) return { ok: false, reason: "expired" };
	if (now < parsed.iat + SEND_CONFIRM_DELAY_MS) return { ok: false, reason: "too_soon" };
	const digest = payloadDigest(params);
	if (digest !== parsed.digest) return { ok: false, reason: "mismatch" };
	const expected = signToken(
		key,
		credentials.username,
		parsed.iat,
		parsed.exp,
		digest,
		parsed.nonce,
	);
	try {
		const a = Buffer.from(expected, "hex");
		const b = Buffer.from(parsed.sig, "hex");
		if (a.length !== b.length) return { ok: false, reason: "invalid" };
		return timingSafeEqual(a, b)
			? { ok: true, nonce: parsed.nonce.toLowerCase() }
			: { ok: false, reason: "invalid" };
	} catch {
		return { ok: false, reason: "invalid" };
	}
}

export function verifySendToken(
	credentials: MailCredentials,
	params: SendParams,
	sendToken: string,
): boolean {
	return verifySendTokenDetailed(credentials, params, sendToken).ok;
}
