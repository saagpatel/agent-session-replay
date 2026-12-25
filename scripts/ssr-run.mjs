import { createServer } from "vite";

// An empty or cut-off file loads without an error too, and a file can end this process with exit code 0.
// Only the last line of the checks sets `finished`.
let finished = false;
process.on("exit", (code) => {
	if (finished || code !== 0) return;
	console.error("scripts/render-smoke.tsx did not reach its end, so nothing is proven");
	process.exitCode = 1;
});

const server = await createServer({
	root: process.cwd(),
	logLevel: "error",
	server: { middlewareMode: true },
	optimizeDeps: { noDiscovery: true },
	appType: "custom",
});
try {
	finished = (await server.ssrLoadModule("/scripts/render-smoke.tsx")).finished === true;
} finally {
	await server.close();
}
