import { afterEach, describe, expect, it } from "vitest";
import {
	LIMITS,
	PLATFORM_CLIENT_IP_HEADER,
	enforceRateLimit,
	normalizeRemoteAddress,
	platformClientIp,
	resolveClientIp,
	trustProxyEnabled,
	withMailSlot,
} from "../src/limits";

describe("platformClientIp (edge / Request-only path)", () => {
	it("uses x-vercel-forwarded-for when present", () => {
		const request = new Request("http://example.com/mcp", {
			headers: {
				"x-vercel-forwarded-for": "203.0.113.9",
				"x-forwarded-for": "198.51.100.1, 203.0.113.9",
			},
		});
		expect(platformClientIp(request)).toBe("203.0.113.9");
	});

	it("ignores client-supplied X-Forwarded-For when vercel header is absent", () => {
		const request = new Request("http://example.com/mcp", {
			headers: {
				"x-forwarded-for": "198.51.100.1",
				"x-real-ip": "198.51.100.2",
			},
		});
		expect(platformClientIp(request)).toBe("anonymous");
	});
});

describe("resolveClientIp", () => {
	it("edge path unchanged: platform header only", () => {
		const headers = new Headers({
			[PLATFORM_CLIENT_IP_HEADER]: "203.0.113.9",
			"x-forwarded-for": "198.51.100.1",
		});
		expect(resolveClientIp({ headers })).toBe("203.0.113.9");
		expect(
			resolveClientIp({
				headers: new Headers({ "x-forwarded-for": "198.51.100.1" }),
			}),
		).toBe("anonymous");
	});

	it("local adapter ignores spoofed forwarded headers by default", () => {
		const headers = new Headers({
			[PLATFORM_CLIENT_IP_HEADER]: "198.51.100.1",
			"x-forwarded-for": "198.51.100.2",
		});
		expect(
			resolveClientIp({
				headers,
				socketRemoteAddress: "127.0.0.1",
				trustProxy: false,
			}),
		).toBe("127.0.0.1");
	});

	it("local adapter honors platform header when trustProxy is on", () => {
		const headers = new Headers({
			[PLATFORM_CLIENT_IP_HEADER]: "203.0.113.40",
			"x-forwarded-for": "198.51.100.1, 203.0.113.40",
		});
		expect(
			resolveClientIp({
				headers,
				socketRemoteAddress: "10.0.0.1",
				trustProxy: true,
			}),
		).toBe("203.0.113.40");
	});

	it("local adapter with trustProxy takes rightmost X-Forwarded-For hop", () => {
		const headers = new Headers({
			"x-forwarded-for": "198.51.100.1, 203.0.113.77",
		});
		expect(
			resolveClientIp({
				headers,
				socketRemoteAddress: "10.0.0.1",
				trustProxy: true,
			}),
		).toBe("203.0.113.77");
	});

	it("local adapter with trustProxy falls back to socket when no forwarded IP", () => {
		expect(
			resolveClientIp({
				headers: new Headers(),
				socketRemoteAddress: "::ffff:192.0.2.10",
				trustProxy: true,
			}),
		).toBe("192.0.2.10");
	});

	it("normalizes IPv6-mapped IPv4 socket addresses", () => {
		expect(normalizeRemoteAddress("::ffff:127.0.0.1")).toBe("127.0.0.1");
		expect(normalizeRemoteAddress("2001:db8::1")).toBe("2001:db8::1");
	});
});

describe("trustProxyEnabled", () => {
	const prev = process.env.TRUST_PROXY;
	afterEach(() => {
		if (prev === undefined) delete process.env.TRUST_PROXY;
		else process.env.TRUST_PROXY = prev;
	});

	it("is off by default", () => {
		delete process.env.TRUST_PROXY;
		expect(trustProxyEnabled()).toBe(false);
	});

	it("is on only for TRUST_PROXY=1", () => {
		process.env.TRUST_PROXY = "1";
		expect(trustProxyEnabled()).toBe(true);
		process.env.TRUST_PROXY = "true";
		expect(trustProxyEnabled()).toBe(false);
	});
});

describe("enforceRateLimit anonymous fallback", () => {
	const prev = process.env.RELAY_ALLOW_INSECURE;
	afterEach(() => {
		if (prev === undefined) delete process.env.RELAY_ALLOW_INSECURE;
		else process.env.RELAY_ALLOW_INSECURE = prev;
	});

	it("rejects missing platform IP outside insecure mode", () => {
		delete process.env.RELAY_ALLOW_INSECURE;
		const response = enforceRateLimit(new Request("http://example.com/mcp"));
		expect(response?.status).toBe(403);
	});

	it("allows anonymous under RELAY_ALLOW_INSECURE=1", () => {
		process.env.RELAY_ALLOW_INSECURE = "1";
		const response = enforceRateLimit(new Request("http://example.com/mcp"));
		expect(response).toBeNull();
		expect(LIMITS.MAX_ANONYMOUS_REQUESTS_PER_WINDOW).toBeLessThan(
			LIMITS.MAX_REQUESTS_PER_WINDOW,
		);
	});
});

describe("withMailSlot", () => {
	it("rejects a third concurrent call for the same mailbox", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const hold = () =>
			withMailSlot("slot-box@example.com", () => gate, "10.0.0.1");

		const first = hold();
		const second = hold();
		await expect(
			withMailSlot("slot-box@example.com", async () => "nope", "10.0.0.2"),
		).rejects.toThrow(/Too many concurrent mail operations for this mailbox/);
		release();
		await Promise.all([first, second]);
	});

	it("rejects a third concurrent call from the same client IP", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const hold = (box: string) =>
			withMailSlot(box, () => gate, "198.51.100.50");

		const first = hold("a@example.com");
		const second = hold("b@example.com");
		await expect(
			withMailSlot("c@example.com", async () => "nope", "198.51.100.50"),
		).rejects.toThrow(/Too many concurrent mail operations from this client/);
		release();
		await Promise.all([first, second]);
		expect(LIMITS.MAX_IN_FLIGHT_PER_IP).toBe(2);
	});
});
