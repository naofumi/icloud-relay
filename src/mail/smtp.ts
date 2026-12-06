import { buildOutboundMime } from "./compose";
import type { MailCredentials } from "./credentials";
import { assertEmailAddress, assertEmailList, assertSingleLine } from "./sanitize";
import { ICLOUD_SMTP, type SendParams } from "./types";

export type SmtpSessionOptions = {
	credentials: MailCredentials;
	host?: string;
	port?: number;
	/** For synthetic fixtures that speak cleartext SMTP without STARTTLS. */
	useStartTls?: boolean;
};

export type SmtpDeliverResult =
	| { status: "accepted"; accepted: string[]; messageId: string; raw: string }
	| { status: "unknown"; messageId: string; raw: string };

type ByteConn = {
	read: () => Promise<Uint8Array | null>;
	write: (chunk: Uint8Array) => Promise<void>;
	close: () => Promise<void>;
};

class LineSocket {
	private buffer = "";
	private readonly decoder = new TextDecoder();

	constructor(private readonly conn: ByteConn) {}

	async readReply(): Promise<{ code: number; text: string }> {
		for (;;) {
			while (this.buffer.includes("\r\n")) {
				const lines: string[] = [];
				while (this.buffer.includes("\r\n")) {
					const idx = this.buffer.indexOf("\r\n");
					const line = this.buffer.slice(0, idx);
					this.buffer = this.buffer.slice(idx + 2);
					lines.push(line);
					if (/^\d{3} /.test(line)) {
						const text = lines.join("\n");
						return { code: Number(text.slice(0, 3)), text };
					}
				}
			}
			const value = await this.conn.read();
			if (!value) {
				throw new Error("SMTP connection closed unexpectedly");
			}
			this.buffer += this.decoder.decode(value, { stream: true });
		}
	}

	async writeLine(line: string): Promise<void> {
		await this.conn.write(new TextEncoder().encode(`${line}\r\n`));
	}

	async command(line: string, expected: number): Promise<string> {
		await this.writeLine(line);
		const reply = await this.readReply();
		if (reply.code !== expected) {
			throw new Error(`SMTP expected ${expected}, got: ${reply.text}`);
		}
		return reply.text;
	}

	async close(): Promise<void> {
		await this.conn.close();
	}
}

function encodeBase64(value: string): string {
	return btoa(value);
}

function buildMessage(
	params: SendParams,
	from: string,
): { data: string; raw: string; messageId: string } {
	const safeFrom = assertEmailAddress(from, "from");
	const safeTo = assertEmailList(params.to, "to");
	const safeCc = params.cc?.length ? assertEmailList(params.cc, "cc") : [];
	const safeSubject = assertSingleLine(params.subject, "subject");

	// Bcc is applied via RCPT TO only; do not put it in message headers.
	const { raw, messageId } = buildOutboundMime({
		from: safeFrom,
		to: safeTo,
		cc: safeCc,
		subject: safeSubject,
		text: params.text,
		html: params.html,
		includeBccHeader: false,
		inReplyTo: params.inReplyTo,
		references: params.references,
		messageId: params.messageId,
	});
	// SMTP DATA: dot-stuff lines that begin with "."
	return { data: raw.replace(/^\./gm, ".."), raw, messageId };
}

async function openNodeConn(
	host: string,
	port: number,
	useStartTls: boolean,
): Promise<{ conn: ByteConn; upgrade: () => Promise<ByteConn> }> {
	const net = await import("node:net");
	const tls = await import("node:tls");
	const socket = await new Promise<InstanceType<typeof net.Socket>>((resolve, reject) => {
		const s = net.connect({ host, port }, () => resolve(s));
		s.once("error", reject);
	});

	let active: InstanceType<typeof net.Socket> | InstanceType<typeof tls.TLSSocket> = socket;
	const queue: Uint8Array[] = [];
	let pending: ((chunk: Uint8Array | null) => void) | null = null;
	let ended = false;

	const onData = (buf: Buffer) => {
		const chunk = new Uint8Array(buf);
		if (pending) {
			const resolve = pending;
			pending = null;
			resolve(chunk);
		} else {
			queue.push(chunk);
		}
	};
	const onEnd = () => {
		ended = true;
		if (pending) {
			const resolve = pending;
			pending = null;
			resolve(null);
		}
	};

	active.on("data", onData);
	active.on("end", onEnd);
	active.on("error", () => onEnd());

	const wrap = (): ByteConn => ({
		read: async () => {
			if (queue.length) return queue.shift()!;
			if (ended) return null;
			return new Promise((resolve) => {
				pending = resolve;
			});
		},
		write: async (chunk) => {
			await new Promise<void>((resolve, reject) => {
				active.write(Buffer.from(chunk), (error) => (error ? reject(error) : resolve()));
			});
		},
		close: async () => {
			active.destroy();
		},
	});

	return {
		conn: wrap(),
		upgrade: async () => {
			if (!useStartTls) return wrap();
			active.removeListener("data", onData);
			active.removeListener("end", onEnd);
			const secure = tls.connect({
				socket: active as InstanceType<typeof net.Socket>,
				servername: host,
			});
			await new Promise<void>((resolve, reject) => {
				secure.once("secureConnect", () => resolve());
				secure.once("error", reject);
			});
			active = secure;
			active.on("data", onData);
			active.on("end", onEnd);
			active.on("error", () => onEnd());
			ended = false;
			return wrap();
		},
	};
}

/**
 * Low-level SMTP delivery. Returns status "unknown" when the DATA reply never
 * arrives (connection drop); clear SMTP failures still throw. Prefer
 * sendOutboundMail for the shared send + Sent-save path.
 */
export async function smtpDeliver(
	options: SmtpSessionOptions,
	params: SendParams,
): Promise<SmtpDeliverResult> {
	if (!params.to.length) {
		throw new Error("At least one To recipient is required");
	}

	const useStartTls = options.useStartTls ?? true;
	const host = options.host ?? ICLOUD_SMTP.host;
	const port = options.port ?? ICLOUD_SMTP.port;

	const from = assertEmailAddress(options.credentials.username, "from");
	const { data, raw, messageId } = buildMessage(params, from);
	const recipients = assertEmailList(
		[...params.to, ...(params.cc ?? []), ...(params.bcc ?? [])],
		"recipients",
	);

	const opened = await openNodeConn(host, port, useStartTls);

	let conn = opened.conn;
	let line = new LineSocket(conn);

	try {
		await line.readReply();
		await line.command(`EHLO icloud-relay`, 250);

		if (useStartTls) {
			await line.command("STARTTLS", 220);
			conn = await opened.upgrade();
			line = new LineSocket(conn);
			await line.command(`EHLO icloud-relay`, 250);
		}

		await line.command("AUTH LOGIN", 334);
		await line.command(encodeBase64(options.credentials.username), 334);
		await line.command(encodeBase64(options.credentials.password), 235);

		await line.command(`MAIL FROM:<${from}>`, 250);
		for (const rcpt of recipients) {
			await line.command(`RCPT TO:<${rcpt}>`, 250);
		}
		await line.command("DATA", 354);
		try {
			await line.writeLine(`${data}\r\n.`);
		} catch {
			// Mid-write failure: server may or may not have the message — do not retry or APPEND.
			return { status: "unknown", messageId, raw };
		}

		let dataReply: { code: number; text: string };
		try {
			dataReply = await line.readReply();
		} catch {
			// Connection closed (or read failed) after DATA — do not retry or APPEND.
			return { status: "unknown", messageId, raw };
		}
		if (dataReply.code !== 250) {
			throw new Error(`SMTP DATA failed: ${dataReply.text}`);
		}
		try {
			await line.command("QUIT", 221);
		} catch {
			/* QUIT is best-effort after a confirmed 250 */
		}
		return { status: "accepted", accepted: recipients, messageId, raw };
	} finally {
		await line.close();
	}
}

