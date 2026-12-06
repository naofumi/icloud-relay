import { afterEach, describe, expect, it } from "vitest";
import {
	RELAY_TOKEN_HEADER,
	assertMailSendEnabled,
	assertRelayAccess,
	mailSendEnabled,
} from "../src/mail/access";
import { callTool } from "../src/mcp/tools";
import { handleMcpRequest } from "../src/mcp/server";
import { MAIL_PASSWORD_HEADER, MAIL_USER_HEADER } from "../src/mail/credentials";

const original = { ...process.env };

afterEach(() => {
	for (const key of Object.keys(process.env)) {
		if (!(key in original)) delete process.env[key];
	}
	Object.assign(process.env, original);
});

describe("relay access gate", () => {
	it("fails closed when RELAY_ACCESS_TOKEN is unset", () => {
		delete process.env.RELAY_ACCESS_TOKEN;
		delete process.env.RELAY_ALLOW_INSECURE;
		expect(() => assertRelayAccess(new Request("http://example.com/mcp"))).toThrow(/Relay locked/);
	});

	it("allows local insecure escape hatch", () => {
		delete process.env.RELAY_ACCESS_TOKEN;
		process.env.RELAY_ALLOW_INSECURE = "1";
		expect(() => assertRelayAccess(new Request("http://example.com/mcp"))).not.toThrow();
	});

	it("accepts a matching relay token header", () => {
		delete process.env.RELAY_ALLOW_INSECURE;
		process.env.RELAY_ACCESS_TOKEN = "relay-secret-value";
		const request = new Request("http://example.com/mcp", {
			headers: { [RELAY_TOKEN_HEADER]: "relay-secret-value" },
		});
		expect(() => assertRelayAccess(request)).not.toThrow();
	});

	it("rejects a wrong relay token", () => {
		delete process.env.RELAY_ALLOW_INSECURE;
		process.env.RELAY_ACCESS_TOKEN = "relay-secret-value";
		const request = new Request("http://example.com/mcp", {
			headers: { [RELAY_TOKEN_HEADER]: "nope" },
		});
		expect(() => assertRelayAccess(request)).toThrow(/Invalid or missing/);
	});
});

describe("mail_send enablement", () => {
	it("is disabled by default", () => {
		delete process.env.MAIL_SEND_ENABLED;
		expect(mailSendEnabled()).toBe(false);
		expect(() => assertMailSendEnabled()).toThrow(/disabled/);
	});

	it("allows preview only when MAIL_SEND_ENABLED=true", async () => {
		delete process.env.MAIL_SEND_ENABLED;
		await expect(
			callTool(
				"mail_send",
				{ to: ["friend@example.com"], subject: "hi", text: "body" },
				{ username: "you@icloud.com", password: "x" },
			),
		).rejects.toThrow(/disabled/);

		process.env.MAIL_SEND_ENABLED = "true";
		process.env.RELAY_ACCESS_TOKEN = "access-spec-relay-token";
		const result = (await callTool(
			"mail_send",
			{ to: ["friend@example.com"], subject: "hi", text: "body" },
			{ username: "you@icloud.com", password: "x" },
		)) as { needsConfirmation: boolean; confirmAfter: string; message: string };
		expect(result.needsConfirmation).toBe(true);
		expect(result.confirmAfter).toBeTruthy();
		expect(result.message).toMatch(/human must review/i);
	});
});

describe("MCP tools/call relay enforcement", () => {
	it("refuses tools/call without RELAY_ACCESS_TOKEN", async () => {
		delete process.env.RELAY_ACCESS_TOKEN;
		delete process.env.RELAY_ALLOW_INSECURE;

		const response = await handleMcpRequest(
			new Request("http://example.com/mcp", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					"x-vercel-forwarded-for": "203.0.113.11",
					[MAIL_USER_HEADER]: "me@icloud.com",
					[MAIL_PASSWORD_HEADER]: "app-pass",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 9,
					method: "tools/call",
					params: { name: "mail_list_folders", arguments: {} },
				}),
			}),
		);
		const body = (await response.json()) as {
			result: { isError: boolean; content: Array<{ text: string }> };
		};
		expect(body.result.isError).toBe(true);
		expect(body.result.content[0].text).toMatch(/Relay locked/);
	});
});
