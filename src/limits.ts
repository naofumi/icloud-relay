const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 60;
/** Stricter cap for authenticated mail tool calls (IMAP/SMTP work). */
const MAX_TOOL_CALLS_PER_WINDOW = 20;
/** Shared bucket when platform IP is missing and local insecure mode is on. */
const MAX_ANONYMOUS_REQUESTS_PER_WINDOW = 10;
const MAX_ANONYMOUS_TOOL_CALLS_PER_WINDOW = 5;
const MAX_BATCH_SIZE = 8;
const MAX_IN_FLIGHT_PER_MAILBOX = 2;
const MAX_IN_FLIGHT_PER_IP = 2;
const MAX_IN_FLIGHT_TOTAL = 8;
const BUCKET_PRUNE_EVERY = 64;

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();
const toolBuckets = new Map<string, Bucket>();
const mailboxInFlight = new Map<string, number>();
const ipInFlight = new Map<string, number>();
let totalInFlightMail = 0;
let bumpCounter = 0;

/** Platform-assigned client IP header (Cursor Apps / Vercel edge). */
export const PLATFORM_CLIENT_IP_HEADER = "x-vercel-forwarded-for";

type HeaderReader = { get(name: string): string | null | undefined };

function firstHop(value: string | null | undefined): string | null {
	const hop = value?.split(",")[0]?.trim();
	return hop || null;
}

function lastHop(value: string | null | undefined): string | null {
	if (!value) return null;
	const parts = value.split(",").map((p) => p.trim()).filter(Boolean);
	return parts.length > 0 ? parts[parts.length - 1]! : null;
}

/** Strip IPv6-mapped IPv4 prefix from Node socket addresses. */
export function normalizeRemoteAddress(addr: string | null | undefined): string | null {
	if (!addr) return null;
	const trimmed = addr.trim();
	if (!trimmed) return null;
	if (trimmed.startsWith("::ffff:")) return trimmed.slice("::ffff:".length);
	return trimmed;
}

/** Local Node only: honor forwarded client IP when TRUST_PROXY=1 (off by default). */
export function trustProxyEnabled(): boolean {
	return process.env.TRUST_PROXY === "1";
}

/**
 * Single helper for client IP used by rate limits and mail slots.
 *
 * - Edge / Request-only (no socket): trust PLATFORM_CLIENT_IP_HEADER only
 *   (platform-set). Never fall back to X-Forwarded-For / x-real-ip /
 *   cf-connecting-ip.
 * - Local Node (socketRemoteAddress passed): use the socket address by
 *   default. When trustProxy is true, prefer PLATFORM_CLIENT_IP_HEADER,
 *   else the rightmost X-Forwarded-For hop (one trusted proxy), else socket.
 */
export function resolveClientIp(options: {
	headers?: HeaderReader | null;
	socketRemoteAddress?: string | null;
	trustProxy?: boolean;
}): string {
	const headers = options.headers ?? null;
	const trustProxy = options.trustProxy === true;
	const localAdapter = options.socketRemoteAddress !== undefined;

	if (localAdapter) {
		if (trustProxy && headers) {
			const trusted =
				firstHop(headers.get(PLATFORM_CLIENT_IP_HEADER)) ||
				lastHop(headers.get("x-forwarded-for"));
			if (trusted) return trusted;
		}
		return normalizeRemoteAddress(options.socketRemoteAddress) ?? "anonymous";
	}

	const vercel = firstHop(headers?.get(PLATFORM_CLIENT_IP_HEADER));
	if (vercel) return vercel;
	return "anonymous";
}

/**
 * Rate-limit key from the Request (edge / already-normalized local Request).
 * Local Node must overwrite PLATFORM_CLIENT_IP_HEADER via resolveClientIp
 * before building this Request so spoofed values cannot win.
 */
export function platformClientIp(request: Request): string {
	return resolveClientIp({ headers: request.headers });
}

function pruneExpired(map: Map<string, Bucket>, now: number): void {
	for (const [key, bucket] of map) {
		if (now >= bucket.resetAt) map.delete(key);
	}
}

function maybePrune(now: number): void {
	bumpCounter += 1;
	if (bumpCounter % BUCKET_PRUNE_EVERY !== 0) return;
	pruneExpired(buckets, now);
	pruneExpired(toolBuckets, now);
}

function bumpBucket(
	map: Map<string, Bucket>,
	key: string,
	max: number,
): { limited: true; retryAfter: number } | { limited: false } {
	const now = Date.now();
	maybePrune(now);
	const bucket = map.get(key);
	if (!bucket || now >= bucket.resetAt) {
		map.set(key, { count: 1, resetAt: now + WINDOW_MS });
		return { limited: false };
	}
	bucket.count += 1;
	if (bucket.count > max) {
		return {
			limited: true,
			retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
		};
	}
	return { limited: false };
}

function rateLimitResponse(retryAfter: number): Response {
	return new Response(JSON.stringify({ error: "rate_limited", retryAfterSeconds: retryAfter }), {
		status: 429,
		headers: {
			"content-type": "application/json",
			"retry-after": String(retryAfter),
			"cache-control": "no-store",
		},
	});
}

function missingClientIpResponse(): Response {
	return new Response(
		JSON.stringify({
			error: "missing_client_ip",
			message:
				"Platform client IP header (x-vercel-forwarded-for) is required outside local insecure mode.",
		}),
		{
			status: 403,
			headers: {
				"content-type": "application/json",
				"cache-control": "no-store",
			},
		},
	);
}

function allowAnonymousFallback(): boolean {
	return process.env.RELAY_ALLOW_INSECURE === "1";
}

/**
 * When the edge IP header is absent, refuse in production so all clients
 * cannot share one "anonymous" rate/concurrency key. Local insecure mode
 * keeps a tight shared anonymous bucket for fixtures.
 */
function resolveRateKey(request: Request): { key: string } | { reject: Response } {
	const ip = platformClientIp(request);
	if (ip !== "anonymous") return { key: ip };
	if (!allowAnonymousFallback()) return { reject: missingClientIpResponse() };
	return { key: "anonymous" };
}

export function enforceRateLimit(request: Request): Response | null {
	const resolved = resolveRateKey(request);
	if ("reject" in resolved) return resolved.reject;
	const max =
		resolved.key === "anonymous"
			? MAX_ANONYMOUS_REQUESTS_PER_WINDOW
			: MAX_REQUESTS_PER_WINDOW;
	const result = bumpBucket(buckets, resolved.key, max);
	if (result.limited) return rateLimitResponse(result.retryAfter);
	return null;
}

/** Extra throttle for tools/call after relay + mailbox credentials pass. */
export function enforceToolCallRateLimit(request: Request): Response | null {
	const resolved = resolveRateKey(request);
	if ("reject" in resolved) return resolved.reject;
	const ip = platformClientIp(request);
	const max =
		ip === "anonymous" ? MAX_ANONYMOUS_TOOL_CALLS_PER_WINDOW : MAX_TOOL_CALLS_PER_WINDOW;
	const result = bumpBucket(toolBuckets, `tools:${resolved.key}`, max);
	if (result.limited) return rateLimitResponse(result.retryAfter);
	return null;
}

export function clampBatch<T>(messages: T[]): { messages: T[]; truncated: boolean } {
	if (messages.length <= MAX_BATCH_SIZE) {
		return { messages, truncated: false };
	}
	return { messages: messages.slice(0, MAX_BATCH_SIZE), truncated: true };
}

/**
 * Cap concurrent IMAP/SMTP work per mailbox, per client IP, and process-wide
 * so one free iCloud account cannot monopolize the shared total slot pool.
 */
export async function withMailSlot<T>(
	mailboxKey: string,
	fn: () => Promise<T>,
	clientIp = "anonymous",
): Promise<T> {
	const key = mailboxKey.trim().toLowerCase() || "anonymous";
	const ip = clientIp.trim() || "anonymous";
	const current = mailboxInFlight.get(key) ?? 0;
	const ipCurrent = ipInFlight.get(ip) ?? 0;
	if (current >= MAX_IN_FLIGHT_PER_MAILBOX) {
		throw new Error("Too many concurrent mail operations for this mailbox. Retry shortly.");
	}
	if (ipCurrent >= MAX_IN_FLIGHT_PER_IP) {
		throw new Error("Too many concurrent mail operations from this client. Retry shortly.");
	}
	if (totalInFlightMail >= MAX_IN_FLIGHT_TOTAL) {
		throw new Error("Too many concurrent mail operations on this server. Retry shortly.");
	}
	mailboxInFlight.set(key, current + 1);
	ipInFlight.set(ip, ipCurrent + 1);
	totalInFlightMail += 1;
	try {
		return await fn();
	} finally {
		totalInFlightMail -= 1;
		const next = (mailboxInFlight.get(key) ?? 1) - 1;
		if (next <= 0) mailboxInFlight.delete(key);
		else mailboxInFlight.set(key, next);
		const ipNext = (ipInFlight.get(ip) ?? 1) - 1;
		if (ipNext <= 0) ipInFlight.delete(ip);
		else ipInFlight.set(ip, ipNext);
	}
}

export const LIMITS = {
	WINDOW_MS,
	MAX_REQUESTS_PER_WINDOW,
	MAX_TOOL_CALLS_PER_WINDOW,
	MAX_ANONYMOUS_REQUESTS_PER_WINDOW,
	MAX_ANONYMOUS_TOOL_CALLS_PER_WINDOW,
	MAX_BATCH_SIZE,
	MAX_IN_FLIGHT_PER_MAILBOX,
	MAX_IN_FLIGHT_PER_IP,
	MAX_IN_FLIGHT_TOTAL,
} as const;
