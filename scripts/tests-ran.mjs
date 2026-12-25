import { relative, resolve } from "node:path";

/**
 * Reporter for `node --test`, next to the normal one. Node calls a run green when no file matched, when a
 * file holds no test, or when all its tests were skipped. This one makes such a run fail, and names every
 * skipped test with its reason, so nothing is left out without a word.
 */
export default async function* testsRan(events) {
	const ran = new Map();
	const skipped = [];
	for await (const { type, data } of events) {
		if ((type !== "test:pass" && type !== "test:fail") || !data.file) continue;
		// For a file without tests Node reports one passing test that is named after the file.
		const own = resolve(data.name) !== data.file && data.skip === undefined && data.todo === undefined;
		ran.set(data.file, (ran.get(data.file) ?? 0) + (own ? 1 : 0));
		if (data.skip !== undefined) skipped.push(`${data.name} (${data.skip || "no reason given"})`);
	}
	const idle = [...ran].filter(([, count]) => count === 0).map(([file]) => relative(process.cwd(), file));
	if (skipped.length > 0) {
		yield `\nNot run, ${skipped.length} skipped:\n${skipped.map((line) => `- ${line}\n`).join("")}`;
		if (process.env.GITHUB_ACTIONS) yield `::notice title=Tests not run::${skipped.join("; ")}\n`;
	}
	if (ran.size === 0) yield "\nNo test file was found, so nothing was checked.\n";
	for (const file of idle) yield `\nNo test ran in ${file}, so it checked nothing.\n`;
	if (ran.size === 0 || idle.length > 0) process.exitCode = 1;
}
