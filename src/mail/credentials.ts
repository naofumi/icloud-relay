export type MailCredentials = {
	username: string;
	password: string;
};

export const MAIL_USER_HEADER = "x-icloud-mail-user";
export const MAIL_PASSWORD_HEADER = "x-icloud-mail-password";

/**
 * Read mailbox credentials from request headers only.
 * Never accept credentials from tool arguments, query strings, or JSON bodies.
 */
export function readMailCredentials(request: Request): MailCredentials | null {
	const username = request.headers.get(MAIL_USER_HEADER)?.trim() ?? "";
	const password = request.headers.get(MAIL_PASSWORD_HEADER)?.trim() ?? "";
	if (!username || !password) {
		return null;
	}
	return { username, password };
}

export function missingCredentialsMessage(): string {
	return (
		`Missing iCloud Mail credentials. Configure custom connector headers ` +
		`${MAIL_USER_HEADER} and ${MAIL_PASSWORD_HEADER} with your Apple ID ` +
		`email and an app-specific password.`
	);
}

/** Redact secrets before any log or error serialization. */
export function sanitizeForLog(value: unknown): unknown {
	if (typeof value === "string") {
		return value
			.replace(/x-icloud-mail-password:\s*\S+/gi, "x-icloud-mail-password: [redacted]")
			.replace(/password["']?\s*[:=]\s*["']?[^"',\s}]+/gi, "password:[redacted]");
	}
	if (Array.isArray(value)) {
		return value.map(sanitizeForLog);
	}
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			if (/pass(word)?|secret|token|authorization/i.test(key)) {
				out[key] = "[redacted]";
			} else {
				out[key] = sanitizeForLog(entry);
			}
		}
		return out;
	}
	return value;
}
