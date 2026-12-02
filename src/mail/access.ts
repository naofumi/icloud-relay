import { timingSafeEqual } from "node:crypto";

export const RELAY_TOKEN_HEADER = "x-icloud-relay-token";

function timingSafeEqualString(a: string, b: string): boolean {
	const left = Buffer.from(a);
	const right = Buffer.from(b);
	if (left.length !== right.length) return false;
	try {
		return timingSafeEqual(left, right);
	} catch {
		return false;
	}
}

/**
 * Gate mail tool calls behind a shared relay token.
 * Fails closed unless RELAY_ACCESS_TOKEN is set, or RELAY_ALLOW_INSECURE=1
 * (local/dev escape hatch only — never set that on a public deploy).
 */
export function assertRelayAccess(request: Request): void {
	const expected = process.env.RELAY_ACCESS_TOKEN?.trim() ?? "";
	const allowInsecure = process.env.RELAY_ALLOW_INSECURE === "1";

	if (!expected) {
		if (allowInsecure) return;
		throw new Error(
			`Relay locked: configure the RELAY_ACCESS_TOKEN secret and send it as ${RELAY_TOKEN_HEADER}. ` +
				`Or set RELAY_ALLOW_INSECURE=1 only for local development.`,
		);
	}

	const provided = request.headers.get(RELAY_TOKEN_HEADER)?.trim() ?? "";
	if (!provided || !timingSafeEqualString(provided, expected)) {
		throw new Error(
			`Invalid or missing ${RELAY_TOKEN_HEADER}. Set the same value as RELAY_ACCESS_TOKEN in your connector headers.`,
		);
	}
}

/** SMTP send is off unless MAIL_SEND_ENABLED=true (explicit opt-in). */
export function assertMailSendEnabled(): void {
	if (process.env.MAIL_SEND_ENABLED !== "true") {
		throw new Error(
			"mail_send is disabled on this relay. Use mail_create_draft instead, " +
				"or set MAIL_SEND_ENABLED=true only if you intentionally allow SMTP send.",
		);
	}
}

export function mailSendEnabled(): boolean {
	return process.env.MAIL_SEND_ENABLED === "true";
}
