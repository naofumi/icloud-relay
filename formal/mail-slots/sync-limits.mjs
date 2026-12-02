#!/usr/bin/env node
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LIMITS } from "../../src/limits.ts";

const dir = path.dirname(fileURLToPath(import.meta.url));
const cfg = readFileSync(path.join(dir, "MailSlots.cfg"), "utf8");
const need = [
	["MaxPerMailbox", LIMITS.MAX_IN_FLIGHT_PER_MAILBOX],
	["MaxPerIp", LIMITS.MAX_IN_FLIGHT_PER_IP],
	["MaxTotal", LIMITS.MAX_IN_FLIGHT_TOTAL],
];
for (const [name, val] of need) {
	const re = new RegExp(`${name}\\s*=\\s*${val}\\b`);
	if (!re.test(cfg)) {
		console.error(
			`MailSlots.cfg out of sync with src/limits.ts: ${name} should be ${val}`,
		);
		process.exit(1);
	}
}
console.log(
	JSON.stringify({
		ok: true,
		MaxPerMailbox: LIMITS.MAX_IN_FLIGHT_PER_MAILBOX,
		MaxPerIp: LIMITS.MAX_IN_FLIGHT_PER_IP,
		MaxTotal: LIMITS.MAX_IN_FLIGHT_TOTAL,
	}),
);
