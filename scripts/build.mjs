import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicIndex = path.join(root, "public", "index.html");
const rootIndex = path.join(root, "index.html");

mkdirSync(path.join(root, "public"), { recursive: true });
copyFileSync(publicIndex, rootIndex);
console.log("built: index.html (from public/index.html)");

const esbuild = require("esbuild");
await esbuild.build({
	entryPoints: [path.join(root, "src/mcp/server.ts")],
	bundle: true,
	platform: "node",
	format: "cjs",
	outfile: path.join(root, "api/_mcp-bundle.cjs"),
	packages: "external",
	logLevel: "info",
});
console.log("built: api/_mcp-bundle.cjs");
