import { createServer } from "vite";

const server = await createServer({
	root: process.cwd(),
	logLevel: "error",
	server: { middlewareMode: true },
	optimizeDeps: { noDiscovery: true },
	appType: "custom",
});
try {
	const checks = await server.ssrLoadModule("/scripts/test-ui.tsx");
	// An empty or cut-off file loads without an error too. Only the last line of the checks sets this.
	if (checks.finished !== true) throw new Error("scripts/test-ui.tsx did not reach its end, so nothing is proven");
} finally {
	await server.close();
}
