import net from "node:net";

export type CapturedSmtpMessage = {
	mailFrom: string;
	rcptTo: string[];
	data: string;
};

export type FakeSmtpServerOptions = {
	/**
	 * After accepting DATA bytes, close without a 250 so the client sees an
	 * unconfirmed SMTP outcome (no APPEND, no retry).
	 */
	dropAfterData?: boolean;
	/**
	 * After accepting DATA bytes, defer the 250 until releaseHeldResponses().
	 * Lets concurrent confirm tests race past the Sent check while SMTP is in flight.
	 */
	holdDataResponse?: boolean;
};

/**
 * Minimal cleartext SMTP server for unit tests (no AUTH challenge beyond LOGIN,
 * no STARTTLS). Captures the DATA payload for assertions.
 */
export class FakeSmtpServer {
	private server: net.Server | null = null;
	readonly messages: CapturedSmtpMessage[] = [];
	port = 0;
	dropAfterData: boolean;
	holdDataResponse: boolean;
	private heldReleases: Array<() => void> = [];

	constructor(options: FakeSmtpServerOptions = {}) {
		this.dropAfterData = options.dropAfterData ?? false;
		this.holdDataResponse = options.holdDataResponse ?? false;
	}

	/** Unblock any DATA responses waiting under holdDataResponse. */
	releaseHeldResponses(): void {
		const pending = this.heldReleases.splice(0);
		for (const release of pending) release();
	}

	async start(): Promise<void> {
		this.server = net.createServer((socket) => this.handle(socket));
		await new Promise<void>((resolve, reject) => {
			this.server!.once("error", reject);
			this.server!.listen(0, "127.0.0.1", () => {
				const addr = this.server!.address();
				if (addr && typeof addr === "object") this.port = addr.port;
				resolve();
			});
		});
	}

	async stop(): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			if (!this.server) {
				resolve();
				return;
			}
			this.server.close((err) => (err ? reject(err) : resolve()));
		});
		this.server = null;
	}

	private handle(socket: net.Socket): void {
		let buffer = "";
		let mailFrom = "";
		let rcptTo: string[] = [];
		let inData = false;
		let dataBuf = "";
		/** 0=none, 1=expect username, 2=expect password */
		let authStep = 0;

		const write = (line: string) => {
			socket.write(`${line}\r\n`);
		};

		write("220 fake.smtp ESMTP");

		const tryFinishData = () => {
			const end = dataBuf.indexOf("\r\n.\r\n");
			if (end < 0) return false;
			const raw = dataBuf.slice(0, end);
			buffer = dataBuf.slice(end + 5); // keep anything after the terminator
			dataBuf = "";
			inData = false;
			// Undo SMTP dot-stuffing for the captured message.
			const data = raw.replace(/^\.\./gm, ".");
			this.messages.push({ mailFrom, rcptTo: [...rcptTo], data });
			if (this.dropAfterData) {
				socket.destroy();
				return true;
			}
			if (this.holdDataResponse) {
				this.heldReleases.push(() => {
					if (!socket.destroyed) write("250 OK");
				});
				return true;
			}
			write("250 OK");
			return true;
		};

		socket.on("data", (chunk) => {
			buffer += chunk.toString("utf8");

			for (;;) {
				if (inData) {
					dataBuf += buffer;
					buffer = "";
					if (!tryFinishData()) return;
					continue;
				}

				if (!buffer.includes("\r\n")) return;

				const idx = buffer.indexOf("\r\n");
				const line = buffer.slice(0, idx);
				buffer = buffer.slice(idx + 2);
				const upper = line.toUpperCase();

				if (authStep === 1) {
					authStep = 2;
					write("334 UGFzc3dvcmQ6");
					continue;
				}
				if (authStep === 2) {
					authStep = 0;
					write("235 Authentication successful");
					continue;
				}

				if (upper.startsWith("EHLO ") || upper.startsWith("HELO ")) {
					write("250-fake.smtp");
					write("250 AUTH LOGIN");
				} else if (upper === "AUTH LOGIN") {
					authStep = 1;
					write("334 VXNlcm5hbWU6");
				} else if (upper.startsWith("MAIL FROM:")) {
					mailFrom = line.slice(line.indexOf(":") + 1).trim();
					write("250 OK");
				} else if (upper.startsWith("RCPT TO:")) {
					rcptTo.push(line.slice(line.indexOf(":") + 1).trim());
					write("250 OK");
				} else if (upper === "DATA") {
					inData = true;
					dataBuf = "";
					write("354 End data with <CR><LF>.<CR><LF>");
					// Remaining buffer (if any) is message bytes, not commands.
				} else if (upper === "QUIT") {
					write("221 Bye");
					socket.end();
				} else if (upper === "RSET") {
					mailFrom = "";
					rcptTo = [];
					write("250 OK");
				} else {
					write("250 OK");
				}
			}
		});
	}
}
