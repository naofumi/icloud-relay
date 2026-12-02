/** Build a simple outbound RFC822 message for drafts and SMTP. */

export type ComposeParams = {
	from: string;
	to: string[];
	cc?: string[];
	bcc?: string[];
	subject: string;
	text?: string;
	html?: string;
	/** When false, omit Bcc from headers (SMTP DATA). Default true for IMAP drafts. */
	includeBccHeader?: boolean;
};

function plainFallback(params: ComposeParams): string {
	if (params.text != null && params.text !== "") return params.text;
	if (params.html) return params.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
	return "";
}

export function buildOutboundMime(params: ComposeParams): string {
	const includeBcc = params.includeBccHeader !== false;
	const headers = [`From: ${params.from}`, `To: ${params.to.join(", ")}`];
	if (params.cc?.length) headers.push(`Cc: ${params.cc.join(", ")}`);
	if (includeBcc && params.bcc?.length) headers.push(`Bcc: ${params.bcc.join(", ")}`);
	headers.push(`Subject: ${params.subject}`);
	headers.push("MIME-Version: 1.0");

	const plain = plainFallback(params);
	const html = params.html?.trim() ? params.html : null;

	if (!html) {
		headers.push("Content-Type: text/plain; charset=utf-8");
		headers.push("Content-Transfer-Encoding: 8bit");
		headers.push("");
		return `${headers.join("\r\n")}\r\n${plain.replace(/\r?\n/g, "\r\n")}`;
	}

	const boundary = `boundary_${Date.now().toString(36)}`;
	headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
	headers.push("");
	const parts = [
		`--${boundary}`,
		"Content-Type: text/plain; charset=utf-8",
		"Content-Transfer-Encoding: 8bit",
		"",
		plain.replace(/\r?\n/g, "\r\n"),
		`--${boundary}`,
		"Content-Type: text/html; charset=utf-8",
		"Content-Transfer-Encoding: 8bit",
		"",
		html.replace(/\r?\n/g, "\r\n"),
		`--${boundary}--`,
		"",
	];
	return `${headers.join("\r\n")}\r\n${parts.join("\r\n")}`;
}
