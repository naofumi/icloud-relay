import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	PLATFORM_CLIENT_IP_HEADER,
	resolveClientIp,
	trustProxyEnabled,
} from "./limits";
import { handleMcpRequest } from "./mcp/server";

const port = Number(process.env.PORT || process.env.CURSOR_APP_PORT || 3847);
const host = process.env.HOST || "127.0.0.1";
const MAX_BODY_BYTES = 256_000;
const here = path.dirname(fileURLToPath(import.meta.url));
const publicIndex = path.resolve(here, "../public/index.html");

let cachedHomeHtml: string | null = null;

async function homeHtml(): Promise<string> {
	if (cachedHomeHtml) return cachedHomeHtml;
	cachedHomeHtml = await readFile(publicIndex, "utf8");
	return cachedHomeHtml;
}

async function handleHttpRequest(request: Request): Promise<Response> {
	const url = new URL(request.url);

	if (url.pathname === "/health") {
		return Response.json({
			ok: true,
			service: "icloud-relay",
			mcp: "/mcp",
			runtime: "node",
		});
	}

	if (url.pathname === "/mcp") {
		return handleMcpRequest(request);
	}

	if (url.pathname === "/" || url.pathname === "/index.html") {
		const html = await homeHtml();
		return new Response(html, {
			headers: {
				"content-type": "text/html; charset=utf-8",
				"cache-control": "no-store",
			},
		});
	}

	return new Response("Not Found", { status: 404 });
}

/**
 * Build a Fetch Request for the local Node adapter.
 * Overwrites the platform client-IP header from the socket (or trusted
 * proxy hop when TRUST_PROXY=1) so clients cannot spoof rate-limit keys.
 */
export function toWebRequest(
	req: http.IncomingMessage,
	body: Buffer,
	options: { port?: number } = {},
): Request {
	const listenPort = options.port ?? port;
	const proto = (req.headers["x-forwarded-proto"] as string) || "http";
	const hostHeader = req.headers.host || `127.0.0.1:${listenPort}`;
	const url = `${proto}://${hostHeader}${req.url || "/"}`;
	const headers = new Headers();
	for (const [key, value] of Object.entries(req.headers)) {
		if (value === undefined) continue;
		if (Array.isArray(value)) {
			for (const entry of value) headers.append(key, entry);
		} else {
			headers.set(key, value);
		}
	}

	const clientIp = resolveClientIp({
		headers,
		socketRemoteAddress: req.socket.remoteAddress ?? null,
		trustProxy: trustProxyEnabled(),
	});
	headers.set(PLATFORM_CLIENT_IP_HEADER, clientIp);

	const method = req.method || "GET";
	return new Request(url, {
		method,
		headers,
		body: method === "GET" || method === "HEAD" ? undefined : new Uint8Array(body),
	});
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.byteLength;
		if (total > MAX_BODY_BYTES) {
			throw new BodyTooLargeError();
		}
		chunks.push(buf);
	}
	return Buffer.concat(chunks);
}

class BodyTooLargeError extends Error {
	constructor() {
		super("Request body too large");
		this.name = "BodyTooLargeError";
	}
}

export function createLocalServer(): http.Server {
	return http.createServer(async (req, res) => {
		try {
			const body = await readBody(req);
			const response = await handleHttpRequest(toWebRequest(req, body));
			res.statusCode = response.status;
			response.headers.forEach((value, key) => {
				res.setHeader(key, value);
			});
			res.end(Buffer.from(await response.arrayBuffer()));
		} catch (error) {
			if (error instanceof BodyTooLargeError) {
				res.statusCode = 413;
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ error: "Request body too large" }));
				return;
			}
			res.statusCode = 500;
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify({ error: "internal_error" }));
			console.error("request failed", error);
		}
	});
}

function isMainModule(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return import.meta.url === pathToFileURL(path.resolve(entry)).href;
	} catch {
		return false;
	}
}

if (isMainModule()) {
	const server = createLocalServer();
	server.listen(port, host, () => {
		console.log(`icloud-relay listening on http://${host}:${port}`);
	});
}
