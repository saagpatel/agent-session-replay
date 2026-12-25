import { createServer } from "vite";

const server = await createServer({
	root: process.cwd(),
	logLevel: "error",
	server: { middlewareMode: true },
	optimizeDeps: { noDiscovery: true },
	appType: "custom",
});
try {
	const checks = await server.ssrLoadModule("/scripts/render-smoke.tsx");
	// An empty or cut-off file loads without an error too. Only the last line of the checks sets this.
	if (checks.finished !== true) throw new Error("scripts/render-smoke.tsx did not reach its end, so nothing is proven");
} finally {
	await server.close();
}
