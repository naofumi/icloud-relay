"use strict";

function buildRequestUrl(req) {
	const protoHeader = req.headers["x-forwarded-proto"];
	const proto = (Array.isArray(protoHeader) ? protoHeader[0] : protoHeader) || "https";
	const hostHeader = req.headers["x-forwarded-host"] || req.headers.host || "localhost";
	const host = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
	return `${proto}://${host}/mcp`;
}

function toWebRequest(req) {
	const headers = new Headers();
	for (const [key, value] of Object.entries(req.headers || {})) {
		if (value === undefined) continue;
		if (Array.isArray(value)) {
			for (const entry of value) headers.append(key, entry);
		} else {
			headers.set(key, String(value));
		}
	}

	const method = (req.method || "GET").toUpperCase();
	const init = { method, headers };
	if (method === "POST" || method === "PUT" || method === "PATCH") {
		if (typeof req.body === "string") {
			init.body = req.body;
		} else if (Buffer.isBuffer(req.body)) {
			init.body = new Uint8Array(req.body);
		} else if (req.body == null) {
			init.body = "{}";
		} else {
			init.body = JSON.stringify(req.body);
		}
	}
	return new Request(buildRequestUrl(req), init);
}

async function writeWebResponse(res, response) {
	res.status(response.status);
	response.headers.forEach((value, key) => {
		const lower = key.toLowerCase();
		if (lower === "transfer-encoding" || lower === "content-encoding") return;
		res.setHeader(key, value);
	});
	const buf = Buffer.from(await response.arrayBuffer());
	if (buf.length === 0) {
		res.end();
		return;
	}
	res.send(buf);
}

module.exports = async function handler(req, res) {
	try {
		const { handleMcpRequest } = require("./_mcp-bundle.cjs");
		const response = await handleMcpRequest(toWebRequest(req));
		await writeWebResponse(res, response);
	} catch (error) {
		console.error("mcp handler failed", error);
		res.status(500).json({ error: "internal_error" });
	}
};
