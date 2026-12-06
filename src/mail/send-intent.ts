import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { MailCredentials } from "./credentials";
import type { SendParams } from "./types";

const TOKEN_TTL_MS = 5 * 60_000;
/** Minimum wait between preview and confirm so a single automated turn cannot send immediately. */
export const SEND_CONFIRM_DELAY_MS = 15_000;

type TokenPayload = {
	iat: number;
	exp: number;
	digest: string;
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

function signToken(
	credentials: MailCredentials,
	iat: number,
	exp: number,
	digest: string,
): string {
	return createHmac("sha256", credentials.password)
		.update(`${credentials.username.toLowerCase()}|${iat}|${exp}|${digest}`)
		.digest("hex");
}

export function issueSendToken(
	credentials: MailCredentials,
	params: SendParams,
): { sendToken: string; expiresAt: string; confirmAfter: string } {
	const iat = Date.now();
	const exp = iat + TOKEN_TTL_MS;
	const digest = payloadDigest(params);
	const sig = signToken(credentials, iat, exp, digest);
	const sendToken = Buffer.from(
		JSON.stringify({ iat, exp, digest, sig } satisfies TokenPayload),
	).toString("base64url");
	return {
		sendToken,
		expiresAt: new Date(exp).toISOString(),
		confirmAfter: new Date(iat + SEND_CONFIRM_DELAY_MS).toISOString(),
	};
}

export type SendTokenVerifyResult =
	| { ok: true }
	| { ok: false; reason: "invalid" | "expired" | "too_soon" | "mismatch" };

export function verifySendTokenDetailed(
	credentials: MailCredentials,
	params: SendParams,
	sendToken: string,
	now = Date.now(),
): SendTokenVerifyResult {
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
		typeof parsed.sig !== "string"
	) {
		return { ok: false, reason: "invalid" };
	}
	if (now > parsed.exp) return { ok: false, reason: "expired" };
	if (now < parsed.iat + SEND_CONFIRM_DELAY_MS) return { ok: false, reason: "too_soon" };
	const digest = payloadDigest(params);
	if (digest !== parsed.digest) return { ok: false, reason: "mismatch" };
	const expected = signToken(credentials, parsed.iat, parsed.exp, digest);
	try {
		const a = Buffer.from(expected, "hex");
		const b = Buffer.from(parsed.sig, "hex");
		if (a.length !== b.length) return { ok: false, reason: "invalid" };
		return timingSafeEqual(a, b) ? { ok: true } : { ok: false, reason: "invalid" };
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
