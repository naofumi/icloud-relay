import { RELAY_TOKEN_HEADER, assertRelayAccess } from "../mail/access";
import {
	missingCredentialsMessage,
	readMailCredentials,
	sanitizeForLog,
} from "../mail/credentials";
import {
	LIMITS,
	clampBatch,
	enforceRateLimit,
	enforceToolCallRateLimit,
	platformClientIp,
	withMailSlot,
} from "../limits";
import { TOOLS, callTool, isBinaryToolResult } from "./tools";

const SERVER_INFO = {
	name: "icloud-relay",
	version: "0.1.0",
} as const;

const PROTOCOL_VERSION = "2025-03-26";

type JsonRpcId = string | number | null;

type JsonRpcRequest = {
	jsonrpc?: string;
	id?: JsonRpcId;
	method?: string;
	params?: Record<string, unknown>;
};

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"content-type": "application/json",
			"cache-control": "no-store",
		},
	});
}

function rpcResult(id: JsonRpcId, result: unknown) {
	return { jsonrpc: "2.0", id, result };
}

function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown) {
	return {
		jsonrpc: "2.0",
		id,
		error: {
			code,
			message,
			...(data !== undefined ? { data: sanitizeForLog(data) } : {}),
		},
	};
}

type McpContentBlock =
	| { type: "text"; text: string }
	| { type: "resource"; resource: { uri: string; mimeType: string; blob: string } }
	| { type: "image"; data: string; mimeType: string };

function toolResult(data: unknown, isError = false) {
	if (!isError && isBinaryToolResult(data)) {
		const mime = data.structured.contentType || "application/octet-stream";
		const filename = data.structured.filename || `part-${data.structured.part}`;
		const blob = data.bytes.toString("base64");
		const content: McpContentBlock[] = [
			{ type: "text", text: JSON.stringify(data.structured, null, 2) },
			{
				type: "resource",
				resource: {
					uri: `attachment://${encodeURIComponent(filename)}`,
					mimeType: mime,
					blob,
				},
			},
		];
		if (mime.toLowerCase().startsWith("image/")) {
			content.push({ type: "image", data: blob, mimeType: mime });
		}
		return {
			content,
			structuredContent: data.structured,
			isError: false,
		};
	}

	const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
	return {
		content: [{ type: "text", text }],
		structuredContent: typeof data === "string" ? { message: data } : data,
		isError,
	};
}

async function handleRpc(
	message: JsonRpcRequest,
	request: Request,
): Promise<unknown | null> {
	const id = message.id ?? null;
	const method = message.method ?? "";

	if (id === null || id === undefined) {
		if (method === "notifications/initialized") {
			return null;
		}
		return null;
	}

	switch (method) {
		case "initialize":
			return rpcResult(id, {
				protocolVersion: PROTOCOL_VERSION,
				capabilities: {
					tools: {},
				},
				serverInfo: SERVER_INFO,
			});

		case "ping":
			return rpcResult(id, {});

		case "tools/list":
			return rpcResult(id, {
				tools: TOOLS.map((tool) => ({
					name: tool.name,
					description: tool.description,
					inputSchema: tool.inputSchema,
					...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
					annotations: tool.annotations,
				})),
			});

		case "tools/call": {
			const params = message.params ?? {};
			const name = typeof params.name === "string" ? params.name : "";
			const args =
				params.arguments && typeof params.arguments === "object"
					? (params.arguments as Record<string, unknown>)
					: {};

			if (!name) {
				return rpcError(id, -32602, "tools/call requires params.name");
			}

			try {
				assertRelayAccess(request);
			} catch (error) {
				const messageText =
					error instanceof Error ? error.message : "Relay access denied";
				return rpcResult(id, toolResult(sanitizeForLog(messageText), true));
			}

			const toolLimited = enforceToolCallRateLimit(request);
			if (toolLimited) {
				return rpcResult(
					id,
					toolResult("Rate limited for mail tools. Retry shortly.", true),
				);
			}

			const credentials = readMailCredentials(request);
			if (!credentials) {
				return rpcResult(id, toolResult(missingCredentialsMessage(), true));
			}

			try {
				const result = await withMailSlot(
					credentials.username,
					() => callTool(name, args, credentials),
					platformClientIp(request),
				);
				return rpcResult(id, toolResult(result));
			} catch (error) {
				const messageText =
					error instanceof Error ? error.message : "Mail tool failed";
				return rpcResult(id, toolResult(sanitizeForLog(messageText), true));
			}
		}

		default:
			return rpcError(id, -32601, `Method not found: ${method}`);
	}
}

/**
 * Stateless Streamable HTTP MCP endpoint.
 * Each POST is independent: no Mcp-Session-Id, no SSE stream, no Worker state.
 */
export async function handleMcpRequest(request: Request): Promise<Response> {
	const url = new URL(request.url);

	const limited = enforceRateLimit(request);
	if (limited) return limited;

	if (request.method === "GET" || request.method === "DELETE") {
		return new Response("Method Not Allowed", {
			status: 405,
			headers: { allow: "POST, OPTIONS" },
		});
	}

	if (request.method === "OPTIONS") {
		return new Response(null, {
			status: 204,
			headers: {
				allow: "POST, OPTIONS",
				"access-control-allow-methods": "POST, OPTIONS",
				"access-control-allow-headers":
					`content-type, accept, x-icloud-mail-user, x-icloud-mail-password, ${RELAY_TOKEN_HEADER}`,
			},
		});
	}

	if (request.method !== "POST") {
		return new Response("Method Not Allowed", { status: 405 });
	}

	if (url.pathname !== "/mcp") {
		return new Response("Not Found", { status: 404 });
	}

	const contentLength = Number(request.headers.get("content-length") || "0");
	const MAX_BODY_BYTES = 256_000;
	if (contentLength > MAX_BODY_BYTES) {
		return jsonResponse(rpcError(null, -32600, "Request body too large"), 413);
	}

	let payload: unknown;
	try {
		const raw = await request.arrayBuffer();
		if (raw.byteLength > MAX_BODY_BYTES) {
			return jsonResponse(rpcError(null, -32600, "Request body too large"), 413);
		}
		payload = JSON.parse(new TextDecoder().decode(raw));
	} catch {
		return jsonResponse(rpcError(null, -32700, "Parse error"), 400);
	}

	const rawMessages = Array.isArray(payload) ? payload : [payload];
	const { messages, truncated } = clampBatch(rawMessages);
	const responses: unknown[] = [];

	if (truncated) {
		responses.push(
			rpcError(
				null,
				-32600,
				`Batch too large; max ${LIMITS.MAX_BATCH_SIZE} messages per request`,
			),
		);
	}

	for (const message of messages) {
		if (!message || typeof message !== "object") {
			responses.push(rpcError(null, -32600, "Invalid Request"));
			continue;
		}
		const response = await handleRpc(message as JsonRpcRequest, request);
		if (response !== null) {
			responses.push(response);
		}
	}

	if (responses.length === 0) {
		return new Response(null, { status: 202 });
	}

	if (!Array.isArray(payload) && responses.length === 1) {
		return jsonResponse(responses[0]);
	}

	return jsonResponse(responses);
}
