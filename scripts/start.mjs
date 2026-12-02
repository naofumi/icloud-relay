import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = process.env.PORT || process.env.CURSOR_APP_PORT || "3847";
const host = process.env.HOST || "0.0.0.0";

process.env.PORT = String(port);
process.env.HOST = host;

const child = spawn(
	process.execPath,
	["--import", "tsx", path.join(root, "src/node-server.ts")],
	{
		cwd: root,
		env: process.env,
		stdio: "inherit",
	},
);

child.on("exit", (code, signal) => {
	if (signal) {
		process.kill(process.pid, signal);
		return;
	}
	process.exit(code ?? 1);
});
