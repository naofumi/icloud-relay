import { afterEach, describe, expect, it } from "vitest";
import {
	LIMITS,
	enforceRateLimit,
	platformClientIp,
	withMailSlot,
} from "../src/limits";

describe("platformClientIp", () => {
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

