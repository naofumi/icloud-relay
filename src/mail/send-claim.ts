/**
 * In-process single-use claims for send-confirm Message-IDs (token nonces).
 *
 * Cursor Apps deploys this as Vercel-style Node (`api/mcp.js`); the repo has no
 * shared KV, Durable Object, Redis, or DB. This Map makes claim check+insert
 * atomic within one isolate (single-threaded, no await between has and set).
 * Across cold starts / multiple instances, the Sent Message-ID check in
 * sendOutboundMail remains the cross-process guard — see PR / FEATURES notes.
 */

import { SEND_TOKEN_TTL_MS } from "./send-intent";

type Claim = { expiresAt: number };

const claims = new Map<string, Claim>();
let pruneCounter = 0;
const PRUNE_EVERY = 64;

function normalizeClaimKey(messageId: string): string {
	return messageId.trim().toLowerCase().replace(/^<|>$/g, "");
}

function pruneExpired(now: number): void {
	for (const [key, claim] of claims) {
		if (now >= claim.expiresAt) claims.delete(key);
	}
}

function maybePrune(now: number): void {
	pruneCounter += 1;
	if (pruneCounter % PRUNE_EVERY !== 0) return;
	pruneExpired(now);
}

/**
 * Atomically claim a confirm Message-ID for at most one SMTP attempt.
 * Returns true if this caller owns the claim; false if already claimed and unexpired.
 *
 * @param messageId - Deterministic confirm Message-ID (nonce@domain)
 * @param expiresAtMs - Absolute expiry; default now + SEND_TOKEN_TTL_MS (>= token life)
 */
export function tryClaimSendConfirm(messageId: string, expiresAtMs?: number): boolean {
	const key = normalizeClaimKey(messageId);
	if (!key) return false;
	const now = Date.now();
	maybePrune(now);
	const existing = claims.get(key);
	if (existing && existing.expiresAt > now) {
		return false;
	}
	const expiresAt = expiresAtMs ?? now + SEND_TOKEN_TTL_MS;
	claims.set(key, { expiresAt: Math.max(expiresAt, now) });
	return true;
}

/** Test helper: drop all claims between cases. */
export function clearSendClaimsForTests(): void {
	claims.clear();
	pruneCounter = 0;
}
