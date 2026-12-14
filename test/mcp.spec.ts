import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	MAIL_PASSWORD_HEADER,
	MAIL_USER_HEADER,
	readMailCredentials,
	sanitizeForLog,
} from "../src/mail/credentials";
import { handleMcpRequest } from "../src/mcp/server";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function mcpCall(body: unknown, headers: Record<string, string> = {}) {
	return handleMcpRequest(
		new Request("http://example.com/mcp", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				"x-vercel-forwarded-for": "203.0.113.10",
				...headers,
			},
			body: JSON.stringify(body),
		}),
	);
}

describe("credentials helpers", () => {
	it("reads credentials only from headers", () => {
		const request = new Request("http://example.com/mcp", {
			headers: {
				[MAIL_USER_HEADER]: "me@icloud.com",
				[MAIL_PASSWORD_HEADER]: "abcd-efgh-ijkl-mnop",
			},
		});
		expect(readMailCredentials(request)).toEqual({
			username: "me@icloud.com",
			password: "abcd-efgh-ijkl-mnop",
		});
	});

	it("redacts secrets in sanitizeForLog", () => {
		const cleaned = sanitizeForLog({
			password: "super-secret",
			nested: { token: "abc", ok: true },
		});
		expect(cleaned).toEqual({
			password: "[redacted]",
			nested: { token: "[redacted]", ok: true },
		});
	});
});

describe("MCP Streamable HTTP", () => {
	it("status page mentions the MCP path", async () => {
		const html = await readFile(path.join(root, "public/index.html"), "utf8");
		expect(html).toContain("icloud-relay");
		expect(html).toContain("/mcp");
	});

	it("handles initialize and tools/list without credentials", async () => {
		const init = await mcpCall({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "test", version: "0.0.0" },
			},
		});
		expect(init.status).toBe(200);
		const initBody = (await init.json()) as {
			result: { serverInfo: { name: string } };
		};
		expect(initBody.result.serverInfo.name).toBe("icloud-relay");

		const listed = await mcpCall({
			jsonrpc: "2.0",
			id: 2,
			method: "tools/list",
		});
		const listBody = (await listed.json()) as {
			result: {
				tools: Array<{
					name: string;
					outputSchema?: Record<string, unknown>;
					annotations?: { destructiveHint?: boolean; readOnlyHint?: boolean };
					inputSchema?: { properties?: Record<string, { maximum?: number }> };
				}>;
			};
		};
		const byName = Object.fromEntries(listBody.result.tools.map((tool) => [tool.name, tool]));
		expect(Object.keys(byName).sort()).toEqual([
			"mail_create_draft",
			"mail_get_attachment",
			"mail_list_folders",
			"mail_read",
			"mail_reply",
			"mail_search",
			"mail_send",
			"mail_set_seen",
		]);
		expect(byName.mail_reply.annotations?.destructiveHint).toBe(true);
		expect(byName.mail_list_folders.outputSchema).toMatchObject({
			type: "object",
			required: ["folders"],
		});
		expect(byName.mail_search.inputSchema?.properties?.limit?.maximum).toBe(200);
		expect(byName.mail_search.annotations?.readOnlyHint).toBe(true);
		expect(byName.mail_get_attachment.annotations?.readOnlyHint).toBe(true);
		expect(byName.mail_get_attachment.inputSchema?.properties).toMatchObject({
			part: expect.any(Object),
		});
		expect(byName.mail_set_seen.annotations?.destructiveHint).toBe(true);
		expect(byName.mail_create_draft.annotations?.destructiveHint).toBe(true);
		expect(byName.mail_send.annotations?.destructiveHint).toBe(true);
	});

	it("returns a tool error when credentials headers are missing", async () => {
		const response = await mcpCall({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: {
				name: "mail_list_folders",
				arguments: {},
			},
		});
		const body = (await response.json()) as {
			result: { isError: boolean; content: Array<{ text: string }> };
		};
		expect(body.result.isError).toBe(true);
		expect(body.result.content[0].text).toMatch(/Missing iCloud Mail credentials/);
		expect(body.result.content[0].text).not.toMatch(/password\s*[:=]\s*\S+/i);
	});

	it("rejects GET on /mcp", async () => {
		const response = await handleMcpRequest(new Request("http://example.com/mcp"));
		expect(response.status).toBe(405);
	});

	it("answers OPTIONS for CORS preflight", async () => {
		const response = await handleMcpRequest(
			new Request("http://example.com/mcp", { method: "OPTIONS" }),
		);
		expect(response.status).toBe(204);
		expect(response.headers.get("allow")).toMatch(/POST/);
	});

	it("answers ping", async () => {
		const response = await mcpCall({
			jsonrpc: "2.0",
			id: 9,
			method: "ping",
		});
		const body = (await response.json()) as { result: Record<string, unknown> };
		expect(body.result).toEqual({});
	});

	it("rejects oversized bodies with 413", async () => {
		const response = await handleMcpRequest(
			new Request("http://example.com/mcp", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"content-length": "300000",
				},
				body: "{}",
			}),
		);
		expect(response.status).toBe(413);
	});

	it("truncates oversized batches", async () => {
		const batch = Array.from({ length: 12 }, (_, i) => ({
			jsonrpc: "2.0",
			id: i + 1,
			method: "ping",
		}));
		const response = await mcpCall(batch);
		const body = (await response.json()) as Array<{
			result?: unknown;
			error?: { message: string };
		}>;
		expect(Array.isArray(body)).toBe(true);
		expect(body.some((r) => r.error?.message.includes("Batch too large"))).toBe(true);
		expect(body.filter((r) => r.result).length).toBeLessThanOrEqual(8);
	});
});

