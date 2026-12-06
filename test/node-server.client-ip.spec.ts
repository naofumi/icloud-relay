/**
 * Local Node adapter client-IP behavior: spoofed platform headers must not
 * win unless TRUST_PROXY=1. Exercises toWebRequest + createLocalServer.
 */
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
	PLATFORM_CLIENT_IP_HEADER,
	platformClientIp,
} from "../src/limits";
import { createLocalServer, toWebRequest } from "../src/node-server";

async function listen(server: http.Server): Promise<{ host: string; port: number }> {
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	const addr = server.address();
	if (!addr || typeof addr === "string") {
		throw new Error("expected TCP listen address");
	}
	return { host: "127.0.0.1", port: addr.port };
}

function mcpInitializeBody(): string {
	return JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: {
			protocolVersion: "2025-03-26",
			capabilities: {},
			clientInfo: { name: "client-ip-test", version: "0.0.0" },
		},
	});
}

function fakeIncoming(
	headers: Record<string, string>,
	remoteAddress: string,
): http.IncomingMessage {
	return {
		method: "POST",
		url: "/mcp",
		headers: {
			host: "127.0.0.1:3847",
			...headers,
		},
		socket: { remoteAddress },
	} as unknown as http.IncomingMessage;
}

describe("local Node server client IP", () => {
	const prevTrust = process.env.TRUST_PROXY;
	const prevInsecure = process.env.RELAY_ALLOW_INSECURE;
	let server: http.Server | null = null;

	afterEach(async () => {
		if (prevTrust === undefined) delete process.env.TRUST_PROXY;
		else process.env.TRUST_PROXY = prevTrust;
		if (prevInsecure === undefined) delete process.env.RELAY_ALLOW_INSECURE;
		else process.env.RELAY_ALLOW_INSECURE = prevInsecure;
		if (server) {
			await new Promise<void>((resolve, reject) => {
				server!.close((err) => (err ? reject(err) : resolve()));
			});
			server = null;
		}
	});

	it("ignores a spoofed x-vercel-forwarded-for by default (uses socket)", () => {
		delete process.env.TRUST_PROXY;
		const webReq = toWebRequest(
			fakeIncoming(
				{
					[PLATFORM_CLIENT_IP_HEADER]: "198.51.100.99",
					"x-forwarded-for": "198.51.100.98",
				},
				"127.0.0.1",
			),
			Buffer.from("{}"),
			{ port: 3847 },
		);
		expect(platformClientIp(webReq)).toBe("127.0.0.1");
		expect(webReq.headers.get(PLATFORM_CLIENT_IP_HEADER)).toBe("127.0.0.1");
	});

	it("honors platform forwarded IP when TRUST_PROXY=1", () => {
		process.env.TRUST_PROXY = "1";
		const webReq = toWebRequest(
			fakeIncoming(
				{
					[PLATFORM_CLIENT_IP_HEADER]: "203.0.113.55",
					"x-forwarded-for": "198.51.100.1, 203.0.113.55",
				},
				"10.0.0.1",
			),
			Buffer.from("{}"),
			{ port: 3847 },
		);
		expect(platformClientIp(webReq)).toBe("203.0.113.55");
	});

	it("with TRUST_PROXY=1 and only X-Forwarded-For, uses the rightmost hop", () => {
		process.env.TRUST_PROXY = "1";
		const webReq = toWebRequest(
			fakeIncoming(
				{
					"x-forwarded-for": "198.51.100.1, 203.0.113.77",
				},
				"10.0.0.1",
			),
			Buffer.from("{}"),
			{ port: 3847 },
		);
		expect(platformClientIp(webReq)).toBe("203.0.113.77");
	});

	it("createLocalServer serves MCP while ignoring spoofed client IP by default", async () => {
		delete process.env.TRUST_PROXY;
		process.env.RELAY_ALLOW_INSECURE = "1";
		server = createLocalServer();
		const { host, port } = await listen(server);

		const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
			const body = mcpInitializeBody();
			const req = http.request(
				{
					host,
					port,
					path: "/mcp",
					method: "POST",
					headers: {
						"content-type": "application/json",
						accept: "application/json",
						[PLATFORM_CLIENT_IP_HEADER]: "198.51.100.99",
						"x-forwarded-for": "198.51.100.98",
						"content-length": Buffer.byteLength(body),
					},
				},
				(res) => {
					const chunks: Buffer[] = [];
					res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
					res.on("end", () =>
						resolve({
							status: res.statusCode ?? 0,
							body: Buffer.concat(chunks).toString("utf8"),
						}),
					);
				},
			);
			req.on("error", reject);
			req.write(body);
			req.end();
		});

		expect(result.status).toBe(200);
		const json = JSON.parse(result.body) as {
			result: { serverInfo: { name: string } };
		};
		expect(json.result.serverInfo.name).toBe("icloud-relay");
	});
});
