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

/**
 * Rate-limit key from platform-assigned client IP only.
 * Trust x-vercel-forwarded-for (edge-set). Do not fall back to
 * client-supplied X-Forwarded-For / x-real-ip / cf-connecting-ip.
 */
export function platformClientIp(request: Request): string {
	const vercel = request.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim();
	if (vercel) return vercel;
	return "anonymous";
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
