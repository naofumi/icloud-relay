#!/usr/bin/env node
/**
 * Verification harness for icloud-relay.
 * Drives the real local HTTP server + FakeImap the way an MCP client would.
 *
 *   node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs launch
 *   node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs doctor
 *   node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs drive <feature-id>
 *   node --import tsx .cursor/skills/verify-icloud-relay/bin/verify.mjs cleanup
 *
 * State:    .cursor/skills/verify-icloud-relay/.run/state.json
 * Evidence: .cursor/skills/verify-icloud-relay/artifacts/<runId>/  (survives cleanup)
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const skillRoot = path.resolve(path.dirname(__filename), "..");
const repoRoot = path.resolve(skillRoot, "../../..");
const runDir = path.join(skillRoot, ".run");
const statePath = path.join(runDir, "state.json");
const artifactsRoot = path.join(skillRoot, "artifacts");

const MAIL_USER_HEADER = "x-icloud-mail-user";
const MAIL_PASSWORD_HEADER = "x-icloud-mail-password";
const RELAY_TOKEN_HEADER = "x-icloud-relay-token";

function die(msg, code = 1) {
	console.error(msg);
	process.exit(code);
}

async function freePort() {
	return await new Promise((resolve, reject) => {
		const s = createServer();
		s.listen(0, "127.0.0.1", () => {
			const addr = s.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			s.close((err) => (err ? reject(err) : resolve(port)));
		});
		s.on("error", reject);
	});
}

async function loadState() {
	try {
		return JSON.parse(await readFile(statePath, "utf8"));
	} catch {
		return null;
	}
}

async function saveState(state) {
	await mkdir(runDir, { recursive: true });
	await writeFile(statePath, JSON.stringify(state, null, 2));
}

async function waitHealth(baseUrl, timeoutMs = 15_000) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		try {
			const res = await fetch(`${baseUrl}/health`);
			if (res.ok) {
				const body = await res.json();
				if (body.ok === true && body.service === "icloud-relay") return body;
			}
		} catch {
			/* retry */
		}
		await new Promise((r) => setTimeout(r, 150));
	}
	throw new Error(`health not ready at ${baseUrl}/health within ${timeoutMs}ms`);
}

function mailHeaders(extra = {}) {
	return {
		[MAIL_USER_HEADER]: "fixture@example.com",
		[MAIL_PASSWORD_HEADER]: "app-specific-password",
		[RELAY_TOKEN_HEADER]: "unused-when-insecure",
		...extra,
	};
}

async function writeEvidence(state, name, data) {
	await mkdir(state.artifactDir, { recursive: true });
	const file = path.join(state.artifactDir, name);
	const payload = typeof data === "string" ? data : JSON.stringify(data, null, 2);
	await writeFile(file, payload.endsWith("\n") ? payload : `${payload}\n`);
	return file;
}

async function mcpCall(state, { method, params, headers = {}, id = 1 }) {
	const res = await fetch(`${state.baseUrl}/mcp`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"x-vercel-forwarded-for": "203.0.113.77",
			...headers,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
	});
	const text = await res.text();
	let body;
	try {
		body = JSON.parse(text);
	} catch {
		body = { parseError: true, text };
	}
	return { status: res.status, body, text };
}

/** Owns FakeImap + HTTP child until SIGTERM from cleanup. */
async function cmdSupervise() {
	const runId = `run-${Date.now().toString(36)}`;
	const artifactDir = path.join(artifactsRoot, runId);
	await mkdir(artifactDir, { recursive: true });
	await mkdir(runDir, { recursive: true });

	const { FakeImapServer } = await import(
		path.join(repoRoot, "test/fixtures/fake-imap-server.ts")
	);
	const imap = new FakeImapServer();
	const { host: imapHost, port: imapPort } = await imap.listen();
	const httpPort = await freePort();
	const baseUrl = `http://127.0.0.1:${httpPort}`;

	const httpChild = spawn(
		process.execPath,
		["--import", "tsx", path.join(repoRoot, "src/node-server.ts")],
		{
			cwd: repoRoot,
			env: {
				...process.env,
				HOST: "127.0.0.1",
				PORT: String(httpPort),
				RELAY_ALLOW_INSECURE: "1",
				IMAP_HOST: imapHost,
				IMAP_PORT: String(imapPort),
				IMAP_SECURE: "0",
				MAIL_SEND_ENABLED: "false",
			},
			stdio: ["ignore", "pipe", "pipe"],
		},
	);

	const logChunks = [];
	httpChild.stdout.on("data", (b) => logChunks.push(String(b)));
	httpChild.stderr.on("data", (b) => logChunks.push(String(b)));

	try {
		await waitHealth(baseUrl);
	} catch (err) {
		await writeFile(path.join(artifactDir, "server.log"), logChunks.join(""));
		httpChild.kill("SIGTERM");
		await imap.close();
		die(`launch failed: ${err.message}`);
	}

	const state = {
		runId,
		baseUrl,
		httpPort,
		httpPid: httpChild.pid,
		supervisorPid: process.pid,
		imapHost,
		imapPort,
		artifactDir,
		startedAt: new Date().toISOString(),
	};
	await saveState(state);

	const ready = {
		ok: true,
		runId,
		baseUrl,
		artifactDir,
		httpPid: httpChild.pid,
		imapPort,
		supervisorPid: process.pid,
	};
	await writeFile(path.join(runDir, "ready.json"), `${JSON.stringify(ready)}\n`);
	console.log(JSON.stringify(ready));

	const shutdown = async () => {
		try {
			httpChild.kill("SIGTERM");
		} catch {
			/* ignore */
		}
		try {
			await imap.close();
		} catch {
			/* ignore */
		}
		await writeFile(path.join(artifactDir, "server.log"), logChunks.join(""));
		await rm(statePath, { force: true });
		await rm(path.join(runDir, "ready.json"), { force: true });
		process.exit(0);
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
	await new Promise(() => {});
}

async function cmdLaunch() {
	const existing = await loadState();
	if (existing?.supervisorPid) {
		try {
			process.kill(existing.supervisorPid, 0);
			die(
				`Verification already running (supervisor pid ${existing.supervisorPid}, ${existing.baseUrl}). Run cleanup first.`,
			);
		} catch {
			/* stale state */
		}
	}

	await rm(path.join(runDir, "ready.json"), { force: true });
	await mkdir(runDir, { recursive: true });

	const child = spawn(
		process.execPath,
		["--import", "tsx", __filename, "supervise"],
		{
			cwd: repoRoot,
			detached: true,
			stdio: "ignore",
			env: process.env,
		},
	);
	child.unref();

	const readyPath = path.join(runDir, "ready.json");
	const deadline = Date.now() + 25_000;
	while (Date.now() < deadline) {
		try {
			const ready = JSON.parse(await readFile(readyPath, "utf8"));
			if (ready.ok) {
				console.log(JSON.stringify(ready));
				return;
			}
		} catch {
			/* not ready yet */
		}
		try {
			process.kill(child.pid, 0);
		} catch {
			die("supervisor exited before becoming ready");
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	try {
		process.kill(child.pid, "SIGTERM");
	} catch {
		/* ignore */
	}
	die("launch timed out waiting for ready.json");
}

async function cmdDoctor() {
	const state = await loadState();
	if (!state?.baseUrl) die("No verification instance. Run launch first.");
	try {
		process.kill(state.httpPid, 0);
	} catch {
		die(`HTTP pid ${state.httpPid} is not running. Run cleanup then launch.`);
	}
	try {
		process.kill(state.supervisorPid, 0);
	} catch {
		die(`Supervisor pid ${state.supervisorPid} is not running. Run cleanup then launch.`);
	}
	const health = await waitHealth(state.baseUrl, 3_000);
	const out = {
		ok: true,
		baseUrl: state.baseUrl,
		runId: state.runId,
		service: health.service,
		mcp: health.mcp,
		httpPid: state.httpPid,
		imapPort: state.imapPort,
		artifactDir: state.artifactDir,
	};
	console.log(JSON.stringify(out, null, 2));
	return out;
}

async function driveHealthStatus(state) {
	const healthRes = await fetch(`${state.baseUrl}/health`);
	const health = await healthRes.json();
	const homeRes = await fetch(`${state.baseUrl}/`);
	const homeHtml = await homeRes.text();
	const healthPath = await writeEvidence(state, "health-status.health.json", {
		status: healthRes.status,
		body: health,
	});
	const homePath = await writeEvidence(state, "health-status.home.html", homeHtml);
	if (healthRes.status !== 200 || health.ok !== true) {
		die("health-status failed: /health not ok");
	}
	if (homeRes.status !== 200 || !/icloud/i.test(homeHtml)) {
		die("health-status failed: / did not look like the status page");
	}
	return { evidence: [healthPath, homePath] };
}

async function driveListFolders(state) {
	const { status, body } = await mcpCall(state, {
		method: "tools/call",
		params: { name: "mail_list_folders", arguments: {} },
		headers: mailHeaders(),
	});
	const pathOut = await writeEvidence(state, "mcp-list-folders.json", { status, body });
	const folders = body?.result?.structuredContent?.folders;
	if (body?.result?.isError) die(`mail_list_folders error: ${body.result.content?.[0]?.text}`);
	if (!Array.isArray(folders) || !folders.some((f) => f.path === "INBOX")) {
		die("mail_list_folders did not return INBOX in { folders }");
	}
	return { evidence: [pathOut], folderCount: folders.length };
}

async function driveSearchRead(state) {
	const search = await mcpCall(state, {
		method: "tools/call",
		params: { name: "mail_search", arguments: { folder: "INBOX", limit: 2 } },
		headers: mailHeaders(),
	});
	const searchPath = await writeEvidence(state, "mcp-search-read.search.json", search);
	const page = search.body?.result?.structuredContent;
	if (search.body?.result?.isError) {
		die(`mail_search error: ${search.body.result.content?.[0]?.text}`);
	}
	if (!page?.messages?.length || page.hasMore !== true) {
		die("mail_search expected hasMore page with messages");
	}
	const hit = page.messages[0];
	const read = await mcpCall(state, {
		method: "tools/call",
		params: {
			name: "mail_read",
			arguments: {
				folder: page.folder ?? "INBOX",
				uidValidity: page.uidValidity,
				uid: hit.uid,
			},
		},
		headers: mailHeaders(),
	});
	const readPath = await writeEvidence(state, "mcp-search-read.read.json", read);
	const msg = read.body?.result?.structuredContent;
	if (read.body?.result?.isError) die(`mail_read error: ${read.body.result.content?.[0]?.text}`);
	if (!msg || (msg.text == null && msg.html == null && !msg.tooLarge)) {
		die("mail_read returned no body fields");
	}
	return { evidence: [searchPath, readPath], uid: hit.uid };
}

async function driveDraftSeen(state) {
	const seen = await mcpCall(state, {
		method: "tools/call",
		params: {
			name: "mail_set_seen",
			arguments: { folder: "INBOX", uidValidity: 1001, uid: 2, seen: true },
		},
		headers: mailHeaders(),
	});
	const seenPath = await writeEvidence(state, "mcp-draft-seen.set-seen.json", seen);
	if (seen.body?.result?.isError) {
		die(`mail_set_seen error: ${seen.body.result.content?.[0]?.text}`);
	}
	if (!seen.body?.result?.structuredContent?.flags?.includes("\\Seen")) {
		die("mail_set_seen did not report \\Seen");
	}
	const draft = await mcpCall(state, {
		method: "tools/call",
		params: {
			name: "mail_create_draft",
			arguments: {
				to: ["verify@example.com"],
				subject: "verify-icloud-relay draft",
				text: "plain",
				html: "<p>verify</p>",
			},
		},
		headers: mailHeaders(),
	});
	const draftPath = await writeEvidence(state, "mcp-draft-seen.draft.json", draft);
	const d = draft.body?.result?.structuredContent;
	if (draft.body?.result?.isError) {
		die(`mail_create_draft error: ${draft.body.result.content?.[0]?.text}`);
	}
	if (!d?.uid || !String(d.folder).toLowerCase().includes("draft")) {
		die("mail_create_draft missing Drafts uid");
	}
	return { evidence: [seenPath, draftPath], draftUid: d.uid };
}

async function driveRelayGate(state) {
	const listed = await mcpCall(state, {
		method: "tools/list",
		params: {},
		headers: {},
	});
	const listPath = await writeEvidence(state, "relay-gate.tools-list.json", listed);
	const tools = listed.body?.result?.tools;
	if (!Array.isArray(tools) || tools.length < 4) {
		die("tools/list did not return tool definitions");
	}
	const missingCreds = await mcpCall(state, {
		method: "tools/call",
		params: { name: "mail_list_folders", arguments: {} },
		headers: { [RELAY_TOKEN_HEADER]: "unused-when-insecure" },
	});
	const missPath = await writeEvidence(state, "relay-gate.missing-creds.json", missingCreds);
	if (!missingCreds.body?.result?.isError) {
		die("expected tool error when mail credentials headers are missing");
	}
	const msg = missingCreds.body.result.content?.[0]?.text ?? "";
	if (!/credentials/i.test(msg)) die(`unexpected missing-creds message: ${msg}`);
	if (/password\s*[:=]\s*\S+/i.test(msg)) die("password echoed in error");
	return { evidence: [listPath, missPath] };
}

async function cmdDrive(featureId) {
	const state = await loadState();
	if (!state?.baseUrl) die("No verification instance. Run launch first.");
	await cmdDoctor();

	const drivers = {
		"health-status": driveHealthStatus,
		"mcp-list-folders": driveListFolders,
		"mcp-search-read": driveSearchRead,
		"mcp-draft-seen": driveDraftSeen,
		"relay-gate": driveRelayGate,
	};
	const fn = drivers[featureId];
	if (!fn) {
		die(
			`Unknown feature-id "${featureId}". Known: ${Object.keys(drivers).join(", ")}`,
		);
	}
	const result = await fn(state);
	console.log(JSON.stringify({ ok: true, featureId, ...result }, null, 2));
}

async function cmdCleanup() {
	const state = await loadState();
	if (!state) {
		console.log(JSON.stringify({ ok: true, cleaned: false, reason: "no state" }));
		return;
	}
	if (state.supervisorPid) {
		try {
			process.kill(state.supervisorPid, "SIGTERM");
		} catch {
			/* already gone */
		}
		for (let i = 0; i < 50; i++) {
			await new Promise((r) => setTimeout(r, 100));
			try {
				process.kill(state.supervisorPid, 0);
			} catch {
				break;
			}
		}
		try {
			process.kill(state.supervisorPid, "SIGKILL");
		} catch {
			/* ignore */
		}
	}
	if (state.httpPid) {
		try {
			process.kill(state.httpPid, "SIGKILL");
		} catch {
			/* ignore */
		}
	}
	await rm(statePath, { force: true });
	await rm(path.join(runDir, "ready.json"), { force: true });
	console.log(
		JSON.stringify({
			ok: true,
			cleaned: true,
			artifactDir: state.artifactDir,
			note: "artifacts retained",
		}),
	);
}

const cmd = process.argv[2];
const arg = process.argv[3];

if (cmd === "supervise") await cmdSupervise();
else if (cmd === "launch") await cmdLaunch();
else if (cmd === "doctor") await cmdDoctor();
else if (cmd === "drive") {
	if (!arg) die("usage: drive <feature-id>");
	await cmdDrive(arg);
} else if (cmd === "cleanup") await cmdCleanup();
else die(`usage: verify.mjs <launch|doctor|drive|cleanup>\nunknown: ${cmd ?? ""}`);
