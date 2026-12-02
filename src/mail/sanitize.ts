const CONTROL_CHARS = /[\r\n\u0000]/;

/** Reject values that would break SMTP/IMAP header or command lines. */
export function assertSingleLine(value: string, field: string): string {
	const trimmed = value.trim();
	if (!trimmed) {
		throw new Error(`${field} must not be empty`);
	}
	if (CONTROL_CHARS.test(trimmed)) {
		throw new Error(`${field} must not contain CR, LF, or null bytes`);
	}
	return trimmed;
}

export function assertEmailAddress(value: string, field: string): string {
	const address = assertSingleLine(value, field);
	// Reject whitespace first so the shape check cannot backtrack on long dotted strings.
	if (/\s/.test(address)) {
		throw new Error(`${field} must look like an email address`);
	}
	const at = address.indexOf("@");
	if (at <= 0 || at !== address.lastIndexOf("@")) {
		throw new Error(`${field} must look like an email address`);
	}
	const local = address.slice(0, at);
	const domain = address.slice(at + 1);
	if (!local || !domain.includes(".") || domain.startsWith(".") || domain.endsWith(".")) {
		throw new Error(`${field} must look like an email address`);
	}
	if (/[<>]/.test(address)) {
		throw new Error(`${field} must look like an email address`);
	}
	return address;
}

export function assertEmailList(values: string[], field: string): string[] {
	return values.map((value, index) => assertEmailAddress(value, `${field}[${index}]`));
}
