#!/usr/bin/env node
/**
 * Exhaustive small-scope check against the real withMailSlot implementation.
 * Fails if a third same-mailbox or same-IP acquire is allowed while two are held.
 */
import { LIMITS, withMailSlot } from "../../src/limits.ts";

function assert(cond, msg) {
	if (!cond) {
		console.error(msg);
		process.exit(1);
	}
}

async function holdSlots(n, mailbox, ip) {
	let release;
	const gate = new Promise((r) => {
		release = r;
	});
	const started = [];
	for (let i = 0; i < n; i++) {
		started.push(withMailSlot(mailbox, () => gate, ip));
	}
	// Let microtasks run so acquires register.
	await Promise.resolve();
	return {
		release: () => release(),
		pending: Promise.all(started),
	};
}

async function main() {
	assert(LIMITS.MAX_IN_FLIGHT_PER_MAILBOX === 2, "unexpected mailbox limit");
	assert(LIMITS.MAX_IN_FLIGHT_PER_IP === 2, "unexpected ip limit");

	{
		const { release, pending } = await holdSlots(2, "box-a@example.com", "10.0.0.1");
		let threw = false;
		try {
			await withMailSlot("box-a@example.com", async () => "no", "10.0.0.9");
		} catch (err) {
			threw = /mailbox/i.test(String(err.message));
		}
		release();
		await pending;
		assert(threw, "expected 3rd same-mailbox acquire to throw");
	}

	{
		const { release, pending } = await holdSlots(2, "box-x@example.com", "198.51.100.7");
		// second hold different mailbox, same IP — already 2 on IP from first block? 
		// holdSlots(2) already took 2 IP slots on 198.51.100.7
		let threw = false;
		try {
			await withMailSlot("box-y@example.com", async () => "no", "198.51.100.7");
		} catch (err) {
			threw = /client/i.test(String(err.message));
		}
		release();
		await pending;
		assert(threw, "expected 3rd same-IP acquire to throw");
	}

	console.log(JSON.stringify({ ok: true, checked: "withMailSlot mailbox+ip caps" }));
}

await main();
