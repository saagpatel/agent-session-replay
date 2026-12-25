import { relative, resolve } from "node:path";

/** GitHub reads one line and decodes these three. */
const inNotice = (text) => text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

/**
 * Reporter for `node --test`, next to the normal one. Node calls a run green when no file matched, when a
 * file holds no test, when all its tests were skipped, or when it ended early with exit code 0. This one
 * makes such a run fail, and names every skipped test with its reason, so nothing is left out without a word.
 */
export default async function* testsRan(events) {
	const ran = new Map();
	const started = new Set();
	const ended = new Set();
	const skipped = [];
	let summaries = 0;
	for await (const { type, data } of events) {
		if (type === "test:summary") {
			// Node sends one for each file that ran to its end, and one for the whole run.
			summaries += 1;
			if (data.file) ended.add(data.file);
		}
		// Tests in a file that a test file imports carry the imported file's name, so only this event says which files Node started.
		if (type === "test:enqueue" && data.file && resolve(data.name) === data.file) started.add(data.file);
		if ((type !== "test:pass" && type !== "test:fail") || !data.file) continue;
		// For a file without tests Node reports one passing test that is named after the file. A suite is no test.
		const own = resolve(data.name) !== data.file && data.details?.type !== "suite" && data.skip === undefined && data.todo === undefined;
		ran.set(data.file, (ran.get(data.file) ?? 0) + (own ? 1 : 0));
		if (data.skip !== undefined) skipped.push(`${data.name} (${typeof data.skip === "string" && data.skip ? data.skip : "no reason given"})`);
	}
	const name = (file) => relative(process.cwd(), file);
	const idle = [...ran].filter(([, count]) => count === 0).map(([file]) => file);
	// Early Node 22 sends no summaries at all. There this one case stays unseen.
	const cut = summaries === 0 ? [] : [...started].filter((file) => !ended.has(file) && !idle.includes(file));
	if (skipped.length > 0) {
		yield `\nNot run, ${skipped.length} skipped:\n${skipped.map((line) => `- ${line}\n`).join("")}`;
		if (process.env.GITHUB_ACTIONS) yield `::notice title=Tests not run::${inNotice(skipped.join("; "))}\n`;
	}
	if (ran.size === 0) yield "\nNo test file was found, so nothing was checked.\n";
	for (const file of idle) yield `\nNo test ran in ${name(file)}, so it checked nothing.\n`;
	for (const file of cut) yield `\n${name(file)} ended before all its tests had run.\n`;
	if (ran.size === 0 || idle.length > 0 || cut.length > 0) process.exitCode = 1;
}
