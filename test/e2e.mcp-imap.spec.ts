/**
 * End-to-end path: MCP HTTP handler → tools → real ImapFlow client → FakeImapServer.
 * No live iCloud credentials. Does not send mail.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAIL_PASSWORD_HEADER, MAIL_USER_HEADER } from "../src/mail/credentials";
import { RELAY_TOKEN_HEADER } from "../src/mail/access";
import { handleMcpRequest } from "../src/mcp/server";
import {
	FakeImapServer,
	JAPANESE_FOLDER_NFC,
	JAPANESE_FOLDER_NFD,
} from "./fixtures/fake-imap-server";

describe("E2E MCP against fake IMAP", () => {
	const server = new FakeImapServer();
	let host = "127.0.0.1";
	let port = 0;
	const prevHost = process.env.IMAP_HOST;
	const prevPort = process.env.IMAP_PORT;
	const prevSecure = process.env.IMAP_SECURE;
	const prevRelay = process.env.RELAY_ALLOW_INSECURE;

	beforeAll(async () => {
		({ host, port } = await server.listen());
		process.env.IMAP_HOST = host;
		process.env.IMAP_PORT = String(port);
		process.env.IMAP_SECURE = "0";
		process.env.RELAY_ALLOW_INSECURE = "1";
	});

	afterAll(async () => {
		await server.close();
		restoreEnv("IMAP_HOST", prevHost);
		restoreEnv("IMAP_PORT", prevPort);
		restoreEnv("IMAP_SECURE", prevSecure);
		restoreEnv("RELAY_ALLOW_INSECURE", prevRelay);
	});

	async function call(name: string, args: Record<string, unknown> = {}) {
		const response = await handleMcpRequest(
			new Request("http://example.com/mcp", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					"x-vercel-forwarded-for": "203.0.113.50",
					[MAIL_USER_HEADER]: "fixture@example.com",
					[MAIL_PASSWORD_HEADER]: "app-specific-password",
					[RELAY_TOKEN_HEADER]: "unused-when-insecure",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name, arguments: args },
				}),
			}),
		);
		const body = (await response.json()) as {
			result: {
				isError?: boolean;
				structuredContent?: unknown;
				content: Array<{ text: string }>;
			};
		};
		if (body.result.isError) {
			throw new Error(body.result.content[0]?.text ?? "tool error");
		}
		return body.result.structuredContent ?? JSON.parse(body.result.content[0].text);
	}

	it("lists folders through MCP", async () => {
		const result = (await call("mail_list_folders")) as {
			folders: Array<{ path: string }>;
		};
		expect(result.folders.some((f) => f.path === "INBOX")).toBe(true);
		expect(result.folders.some((f) => f.path === JAPANESE_FOLDER_NFD)).toBe(true);
	});

	it("searches with pagination metadata", async () => {
		const page = (await call("mail_search", { folder: "INBOX", limit: 2 })) as {
			messages: unknown[];
			total: number;
			hasMore: boolean;
			nextCursor: string | null;
		};
		expect(page.messages).toHaveLength(2);
		expect(page.total).toBeGreaterThanOrEqual(2);
		expect(page.hasMore).toBe(true);
		expect(page.nextCursor).toBeTruthy();
	});

	it("reads decoded body without marking seen", async () => {
		const before = server.mailboxes.get("INBOX")!.messages.find((m) => m.uid === 2)!;
		expect(before.flags.has("\\Seen")).toBe(false);
		const body = (await call("mail_read", {
			folder: "INBOX",
			uidValidity: 1001,
			uid: 2,
		})) as { text: string | null; subject: string | null };
		expect(body.subject).toContain("Unseen");
		expect(body.text ?? "").toContain("Second fixture body");
		expect(before.flags.has("\\Seen")).toBe(false);
	});

	it("accepts NFC Japanese folder via MCP", async () => {
		const result = (await call("mail_search", {
			folder: JAPANESE_FOLDER_NFC,
			limit: 5,
		})) as { folder: string; messages: unknown[] };
		expect(result.folder).toBe(JAPANESE_FOLDER_NFD);
		expect(result.messages.length).toBeGreaterThan(0);
	});

	it("returns structured errors for bad dates", async () => {
		await expect(call("mail_search", { folder: "INBOX", since: "yesterday" })).rejects.toThrow(
			/Invalid since date/,
		);
	});

	it("rejects an invalid search cursor", async () => {
		await expect(
			call("mail_search", { folder: "INBOX", cursor: "not-a-cursor" }),
		).rejects.toThrow(/Invalid search cursor/);
	});

	it("marks seen through MCP without reading", async () => {
		const msg = server.mailboxes.get("INBOX")!.messages.find((m) => m.uid === 2)!;
		expect(msg.flags.has("\\Seen")).toBe(false);
		const result = (await call("mail_set_seen", {
			folder: "INBOX",
			uidValidity: 1001,
			uid: 2,
			seen: true,
		})) as { flags: string[] };
		expect(result.flags).toContain("\\Seen");
		expect(msg.flags.has("\\Seen")).toBe(true);
	});

	it("creates an HTML draft through MCP", async () => {
		const draft = (await call("mail_create_draft", {
			to: ["draft@example.com"],
			subject: "E2E draft",
			text: "Plain draft",
			html: "<p>HTML draft</p>",
		})) as { folder: string; uid: number };
		expect(draft.folder.toLowerCase()).toContain("draft");
		expect(draft.uid).toBeGreaterThan(0);
		const box = server.mailboxes.get("Drafts");
		const stored = box?.messages.find((m) => m.uid === draft.uid);
		expect(stored?.raw).toContain("multipart/alternative");
		expect(stored?.raw).toContain("<p>HTML draft</p>");
	});
});


function restoreEnv(key: string, value: string | undefined) {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}
