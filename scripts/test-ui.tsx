import assert from "node:assert/strict";
import { linesSkipped } from "../src/core/integrity.ts";
import { renderToStaticMarkup } from "react-dom/server";

import { combine, DropZone, readEntry, type DroppedFile } from "../src/ui/components/DropZone.tsx";

function dropped(path: string, name: string, text: string): DroppedFile {
	const file = new File([text], name);
	return { file, name, path, size: file.size, text: async () => text };
}

const unreadable = {
	isFile: true,
	isDirectory: false,
	fullPath: "/fixture/unreadable.jsonl",
	file: (_success: (file: File) => void, failure: (error: DOMException) => void) =>
		failure(new DOMException("permission denied", "NotReadableError")),
} as unknown as FileSystemEntry;
await assert.rejects(readEntry(unreadable, []), /Could not read dropped file/);

// The start screen offers transcripts only.
const start = renderToStaticMarkup(<DropZone onLoad={() => {}} onError={() => {}} onCompare={() => {}} />);
assert.match(start, /Drop a session folder \/ \.jsonl files/);
assert.match(start, /Compare two runs of the same task/);
assert.match(start, /Add the result of <code>scripts\/landed\.ts<\/code>/);
assert.doesNotMatch(start, /archive|flight deck|control-plane|afr/i);

// ---- Which edits landed ---------------------------------------------------

{
	const { readFileSync } = await import("node:fs");
	const { sortFiles } = await import("../src/ui/components/DropZone.tsx");
	const { takeRunFiles } = await import("../src/ui/components/RunDiffLoader.tsx");
	const { LandedPanel } = await import("../src/ui/components/LandedPanel.tsx");
	const { openResults } = await import("../src/ui/App.tsx");
	const { parseTranscript } = await import("../src/core/parse.ts");
	const { sessionEdits } = await import("../src/core/landed/edits.ts");
	const { MAX_RESULT_BYTES } = await import("../src/core/results.ts");

	const text = [1, 2, 3, 4, 5].map((n) => JSON.stringify({ type: "assistant", sessionId: "landed", uuid: `u${n}`, timestamp: `2026-06-20T10:0${n}:00.000Z`, message: { id: `m${n}`, model: "made-up", stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, content: [{ type: "tool_use", id: `toolu_${n}`, name: "Write", input: { file_path: `/work/app/src/file-${n}.ts`, content: "a line of text" } }] } })).join("\n");
	const { trace } = parseTranscript(text);
	const edits = new Map(sessionEdits(trace).map((edit) => [edit.stepId, edit.file])), steps = [...edits.keys()];
	assert.equal(steps.length, 5);
	const edit = (n: number, more: object) => ({ number: n, step: steps[n - 1] ?? `gone${n}`, project: "app", path: `src/file-${n}.ts`, mark: "absent", reason: "not-on-default-branch", share: 0, replacedBy: null, stillThere: null, ...more });
	const kept = { mark: "kept", reason: "landed", share: 1, stillThere: true };
	const result = (list: object[], more: object = {}) => JSON.stringify({ format: "agent-session-replay-landed/2", session: trace.run.run_id, made: "2030-01-01T00:00:00.000Z", projects: [{ name: "app", branch: "remote", commit: "b".repeat(40) }], edits: list, ...more });
	const kind = "agent-session-replay-landed" as const;
	const open = (...texts: string[]) => openResults(texts.map((one) => ({ kind, text: one })), { trace, edits }).landed;
	const draw = (landed: ReturnType<typeof open>, selected: string | null = null) => renderToStaticMarkup(<LandedPanel landed={landed} trace={trace} onResults={() => {}} onSelect={() => {}} selectedStepId={selected} />);

	const html = draw(open(result([
		edit(1, kept), edit(2, { mark: "undone", reason: "taken-out-later", replacedBy: 3 }), edit(3, { path: "src/<b>\u202e.ts" }),
		edit(4, { mark: "unknown", reason: "landed-in-part", share: 0.201 }), edit(5, { mark: "unknown", reason: "place-unknown", project: null, path: null }), edit(6, {}),
	])), steps[1]);
	assert.match(html, /role="status"><strong>1 kept, 1 undone by the session itself, 2 not on the default branch, 2 unknown\. Still there today: 1\.</);
	const order = ["Not on the default branch (2)", "Undone by the session itself (1)", "Unknown (2)", "What this means"].map((title) => html.indexOf(`<summary>${title}`));
	assert.ok(order.every((at, i) => at > (order[i - 1] ?? 0)), "absent, undone, unknown");
	assert.doesNotMatch(html, /file-1|<b>/, "kept edits are counted, not listed, and names are only text");
	assert.match(html, /src\/&lt;b&gt;\\u202e\.ts/);
	assert.match(html, /Edit 3 took its lines out again\./);
	assert.match(html, /At most 21% of what the edit changed came to the default branch\./);
	assert.match(html, /<code>\/work\/app\/src\/file-5\.ts<\/code>/, "a path left out comes from the session");
	assert.match(html, /says nothing about other branches/);
	assert.match(html, /<span class="landed__number">Edit 6<\/span>/, "an edit without a step here has no button");
	assert.match(html, /1 edit has no step in the open files\./);
	assert.equal(html.match(/aria-current="true"/g)?.length, 1);
	assert.match(html, /aria-label="Edit 2, src\/file-2\.ts" aria-current="true"/);
	assert.doesNotMatch(html, /before the session ended|not in the result|no remote|could follow/);

	const all = steps.map((_, i) => edit(i + 1, kept)), good = draw(open(result(all)));
	assert.match(good, /All 5 edits this viewer could follow inside a project came to the default branch\./);
	// A skipped line may hold an edit, so the same result no longer says that every one landed.
	const cut = renderToStaticMarkup(<LandedPanel landed={open(result(all))} trace={{ ...trace, unknown_lines: 1 }} onResults={() => {}} onSelect={() => {}} selectedStepId={null} />);
	assert.doesNotMatch(cut, /could follow/);
	assert.match(cut, /Can&#x27;t tell whether every edit landed/);
	assert.doesNotMatch(good, /says nothing about other branches|landed__list"/);
	assert.doesNotMatch(draw(open(result([edit(1, { mark: "outside", reason: "outside-every-project", project: null, path: null })]))), /could follow/);
	const partial = draw(open(result([all[0]!], { made: "2001-01-01T00:00:00.000Z", projects: [{ name: "app", branch: "checked-out", commit: "b".repeat(40) }, { name: "lib", branch: null, commit: null }] })));
	for (const note of [/made before the session ended/, /4 edits of this session are not in the result/, /app has no remote/, /lib has no known default branch/]) assert.match(partial, note);
	for (const page of [partial, draw(open(result([all[0]!]))), draw(open(result(all, { made: "2001-01-01T00:00:00.000Z" })))]) assert.doesNotMatch(page, /could follow/, "an old result, or one that lacks edits, does not speak for all of them");
	assert.match(draw(open(result([], { projects: [] }))), /The result has no edits\. Only Edit, MultiEdit and Write calls are judged\./);
	assert.match(draw(open(result([edit(1, {}), edit(2, {})], { projects: [{ name: "app", branch: null, commit: null }, { name: "lib", branch: null, commit: null }] }))), /<code>app: src\/file-1/);
	assert.match(draw(open(result([edit(1, { mark: "unknown", reason: "call-without-result" })]))), /The session has no result for this call, so nobody knows whether the file was changed\./);
	const long = (count: number) => draw(open(result(Array.from({ length: count }, (_, i) => edit(i + 1, {})))));
	assert.match(long(12), /<details open="">/);
	assert.doesNotMatch(long(13), /<details open="">/);

	assert.equal(open(), undefined);
	assert.match(draw(undefined), /Open the result of scripts\/landed\.ts/);
	assert.match(draw(open(result([], { session: "other" }))), /landed__problem">This result belongs to another session\./);
	assert.equal(open(result(all), result(all)), "Two results at once. Open one of them.");

	// A result is told apart by its format, whatever its name, and never read as part of a transcript.
	const files = [dropped("s.jsonl", "s.jsonl", text), dropped("x.json", "x.json", result(all)), dropped("meta.json", "meta.json", "{}"), dropped("r.jsonl", "r.jsonl", result(all))];
	const sorted = await sortFiles(files);
	assert.deepEqual(sorted.results, [{ kind, text: result(all) }]);
	assert.deepEqual(sorted.rest.map((f) => f.name), ["s.jsonl", "meta.json", "r.jsonl"]);
	const huge = (await sortFiles([dropped("x.json", "x.json", result([]) + " ".repeat(MAX_RESULT_BYTES + 50))])).results[0]!;
	assert.equal(huge.text.length, MAX_RESULT_BYTES + 1, "no more is read than it takes to refuse it");
	assert.equal(open(huge.text), "This result is too large.");
	let lines = -1;
	await takeRunFiles(files.slice(0, 2), { onRun: (run) => { lines = run.trace.malformed_lines ?? 0; assert.equal(run.fileName, "s.jsonl"); }, onError: assert.fail, onClearError: () => {} });
	assert.equal(lines, 0);
	const appSource = readFileSync("src/ui/App.tsx", "utf8");
	assert.match(appSource, /now\.trace === trace\s*\? /, "a file read late never lands on another session");
	assert.match(appSource, /beside: openResults\(payload\.results, \{ trace, edits \}\)/);
}

// ---- Restarts ---------------------------------------------------------------

{
	const { readFileSync } = await import("node:fs");
	const { sortFiles } = await import("../src/ui/components/DropZone.tsx");
	const { RestartLamps } = await import("../src/ui/components/RestartLamps.tsx");
	const { openResults } = await import("../src/ui/App.tsx");
	const { parseTranscript } = await import("../src/core/parse.ts");

	const { trace } = parseTranscript(["Write", "Bash"].map((name, i) => JSON.stringify({ type: "assistant", sessionId: "lamps", uuid: `u${i}`, timestamp: `2026-06-20T10:0${i}:00.000Z`, message: { content: [{ type: "tool_use", id: `toolu_${i + 1}`, name, input: {} }] } })).join("\n"));
	const lamp = (step: number, tool: string, colors: string, id?: string) => {
		const passes = colors.split("G").length - 1;
		return { step, tool, tries: [...colors].map((c) => ({ passed: c === "G", seconds: 1, turns: 1, cost_usd: 0, trouble: c === "S" ? "<b>secret</b>" : null, kept: null })), passes, green: passes * 2 > colors.length, tool_use_id: id };
	};
	const file = (lamps: object[], more: object = {}) => JSON.stringify({ format: "sank/1", session: "lamps", project: "app", model: null, made_at: "2030-01-01T00:00:00Z", verdict: "<b>sure</b>", lamps, ...more }, null, 1);
	const [found] = (await sortFiles([dropped("lamps.sank.json", "lamps.sank.json", file([lamp(0, "", "GGG")]))])).results;
	assert.equal(found?.kind, "sank");
	const open = (...texts: string[]) => openResults(texts.map((text) => ({ kind: "sank" as const, text })), { trace, edits: new Map() });
	const draw = (restarts: ReturnType<typeof open>["restarts"], selected: string | null = null) => renderToStaticMarkup(<RestartLamps restarts={restarts!} onSelect={() => {}} selectedStepId={selected} />);

	const html = draw(open(file([lamp(0, "", "GGG"), lamp(1, "Write", "GGG", "toolu_1"), lamp(2, "Bash", "RRR", "toolu_2")])).restarts, "toolu_2");
	assert.match(html, /role="status"><strong>Green turns red between step 1 and step 2: step 2 probably sank the run\.</);
	assert.match(html, /<div class="lamp"><span class="lamp__light lamp__light--green" aria-hidden="true">✓<\/span><strong>Step 0<\/strong> <span>start<\/span> <span>3 of 3 passed</);
	assert.match(html, /<button type="button" class="lamp"><span class="lamp__light lamp__light--green" aria-hidden="true">✓<\/span><strong>Step 1</);
	assert.match(html, /<button type="button" class="lamp" aria-current="true"><span class="lamp__light lamp__light--red" aria-hidden="true">✗<\/span><strong>Step 2<\/strong> <span>Bash<\/span> <span>0 of 3 passed</);
	assert.doesNotMatch(html, /sure|landed__note/, "the sentence is the app's own");
	const off = draw(open(file([lamp(0, "", "SSS"), lamp(1, "Write", "GGGS"), lamp(2, "Bash", "RRRS"), lamp(3, "Bash", "GRS")])).restarts);
	for (const words of [/--none" aria-hidden="true">\?<\/span><strong>Step 0<\/strong> <span>start<\/span> <span>3 broke off</, /--green" aria-hidden="true">✓<\/span><strong>Step 1<\/strong> <span>Write<\/span> <span>3 of 3 passed, 1 broke off</, /--red" aria-hidden="true">✗<\/span><strong>Step 2<\/strong> <span>Bash<\/span> <span>0 of 3 passed, 1 broke off</, /--mixed" aria-hidden="true">~<\/span><strong>Step 3<\/strong> <span>Bash<\/span> <span>1 of 2 passed, 1 broke off</]) assert.match(off, words);
	const poor = draw(open(file([lamp(0, "", ""), lamp(1, "Write", "GS"), lamp(2, "Bash", "RS", "gone"), lamp(3, "", "R")], { made_at: "2001-01-01T00:00:00Z" })).restarts);
	for (const words of [/Not clear yet/, /\?<\/span><strong>Step 0<\/strong> <span>start<\/span> <span>not tried/, /no tool call/, /made before the session ended/, /2 restarts broke off without passing/, /does not name the tool call of 1 lamp, so it selects nothing/, /1 lamp has no step in the open files/]) assert.match(poor, words);
	assert.doesNotMatch(poor, /<button|secret/);

	assert.match(draw(open(file([], { format: "sank/2" })).restarts), /landed__problem">This restart result has another version/);
	const good = file([lamp(1, "Write", "G")]);
	assert.equal(open(good, good).restarts, "Two results at once. Open one of them.");
	const both = openResults([{ kind: "agent-session-replay-landed", text: "{}" }, { kind: "sank", text: good }], { trace, edits: new Map() });
	assert.deepEqual([typeof both.landed, typeof both.restarts], ["string", "object"], "one of each kind fits");
	assert.match(readFileSync("src/ui/App.tsx", "utf8"), /<RestartLamps restarts=\{loaded\.beside\.restarts\} onSelect=\{selectStep\}/);
}

// ---- Run Diff -------------------------------------------------------------

{
	const { takeRunFiles } = await import("../src/ui/components/RunDiffLoader.tsx");
	const { RunDiffView } = await import("../src/ui/components/RunDiffView.tsx");
	const { diffRuns } = await import("../src/core/diff/run-diff.ts");
	const { ccEvents, codexEvents, toJsonl } = await import("../src/core/diff/fixtures.ts");
	const { parseTranscript } = await import("../src/core/parse.ts");

	const firstSession = JSON.stringify({ type: "user", sessionId: "session-a", uuid: "u1", message: { content: "Synthetic task A" } });
	const otherSession = JSON.stringify({ type: "user", sessionId: "session-b", uuid: "u2", message: { content: "Synthetic task B" } });
	const singleFile = [dropped("mixed.jsonl", "mixed.jsonl", [firstSession, otherSession].join("\n"))];
	let singleError = "";
	let singleLoaded = false;
	await takeRunFiles(singleFile, {
		onRun: () => { singleLoaded = true; },
		onError: (message) => { singleError = message; },
		onClearError: () => {},
	});
	assert.match(singleError, /these files belong to different sessions/i);
	assert.equal(singleLoaded, false);
	const mixedSessionFiles = [
		dropped("session-a.jsonl", "session-a.jsonl", `${firstSession}\n`),
		dropped("session-b.jsonl", "session-b.jsonl", `${otherSession}\n`),
	];
	let mixedSessionError = "";
	let mixedSessionLoaded = false;
	await takeRunFiles(mixedSessionFiles, {
		onRun: () => { mixedSessionLoaded = true; },
		onError: (message) => { mixedSessionError = message; },
		onClearError: () => {},
	});
	assert.match(mixedSessionError, /these files belong to different sessions/i);
	assert.equal(mixedSessionLoaded, false);
	const rollouts = ["a", "b"].map((id) => dropped(id, id + ".jsonl",
		JSON.stringify({ type: "session_meta", payload: { id } })));
	await assert.rejects(combine(rollouts), /these files belong to different sessions/i);
	await assert.rejects(
		combine([dropped("s.jsonl", "s.jsonl", `${firstSession}\n`), dropped("trace.afr.jsonl", "trace.afr.jsonl", "{}")]),
		/recorder archives no longer open/i,
	);
	const sidechainTraces: import("../src/core/types.ts").Trace[] = [];
	const sidechainMain = JSON.stringify({ type: "assistant", sessionId: "session-a", uuid: "a1", timestamp: "2026-06-20T10:00:00.000Z", message: { content: [{ type: "text", text: "Synthetic main session" }] } });
	const sidechain = JSON.stringify({ type: "assistant", isSidechain: true, agentId: "agent-synthetic", uuid: "sa1", timestamp: "2026-06-20T10:00:01.000Z", message: { content: [{ type: "tool_use", id: "tool-synthetic", name: "Grep", input: { pattern: "synthetic" } }] } });
	for (const folder of ["subagents", "subagents/workflows/wf_1"]) await takeRunFiles([
		dropped("session-a.jsonl", "session-a.jsonl", `${sidechainMain}\n`),
		dropped(`session-a/${folder}/agent-x.jsonl`, "agent-x.jsonl", `${sidechain}\n`),
	], {
		onRun: (run) => { sidechainTraces.push(run.trace); },
		onError: (message) => { throw new Error(message); },
		onClearError: () => {},
	});
	assert.ok(sidechainTraces[0]?.steps.some((step) => step.step_id === "a1"), "the main assistant step survives the import");
	for (const at of [0, 1]) assert.ok(sidechainTraces[at]?.steps.some((step) => step.subagent_id === "agent-synthetic"), "a main session and its sidechain should load together");

	// A clean load clears a banner an earlier bad file left behind.
	const log: string[] = [];
	const handlers = {
		onRun: () => log.push("run"),
		onError: (m: string) => log.push(`error:${m.slice(0, 10)}`),
		onClearError: () => log.push("clear"),
	};
	await takeRunFiles([dropped("notes.txt", "notes.txt", "hello")], handlers);
	const cc = toJsonl(ccEvents("fix it", [{ name: "Edit", file: "src/a.ts" }, { name: "Bash", command: "npm test" }]));
	await takeRunFiles([dropped("cc.jsonl", "cc.jsonl", cc)], handlers);
	assert.deepEqual(log, ["error:No .jsonl ", "run", "clear"]);

	// The view renders both lanes, the flagged fork and its explanation.
	const left = parseTranscript(cc).trace;
	const partialText = `${cc}\n{"type":"user"`;
	const partialTrace = parseTranscript(partialText).trace;
	assert.equal(partialTrace.malformed_lines, 1);
	const unsupportedTrace = { ...left, unsupported_records: 2 };
	const rightWarning = renderToStaticMarkup(
		<RunDiffView diff={diffRuns(left, unsupportedTrace)} leftFile="left.jsonl" rightFile="right.jsonl" leftTrace={left} rightTrace={unsupportedTrace} />,
	);
	assert.match(rightWarning, /Right input may be incomplete: 2 unsupported records/);
	assert.doesNotMatch(rightWarning, /Left input may be incomplete/);
	const partialHtml = renderToStaticMarkup(
		<RunDiffView diff={diffRuns(partialTrace, left)} leftFile="partial.jsonl" rightFile="cc.jsonl" leftTrace={partialTrace} rightTrace={left} />,
	);
	assert.match(partialHtml, /Left input may be incomplete: 1 unparsed transcript line/);
	const right = parseTranscript(
		toJsonl(codexEvents("fix it", [{ kind: "patch", file: "src/b.ts" }, { kind: "exec-cell", command: "npm test", exit: 1 }])),
	).trace;
	const diff = diffRuns(left, right);
	const html = renderToStaticMarkup(<RunDiffView diff={diff} leftFile="cc.jsonl" rightFile="codex.jsonl" />);
	assert.match(html, /Divergence that mattered/);
	assert.match(html, /rd-row--pivot/);
	assert.match(html, /Claude Code/);
	assert.match(html, /tests failed/);
	assert.ok(html.includes("<code>src/a.ts</code>"), "explanation renders code spans");

	// "load another" reopens the loader with the last pair still loaded.
	const { RunDiffLoader } = await import("../src/ui/components/RunDiffLoader.tsx");
	const noop = () => {};
	const loader = renderToStaticMarkup(
		<RunDiffLoader
			initial={{
				left: { fileName: "cc.jsonl", harness: "claude-code", trace: left },
				right: { fileName: "codex.jsonl", harness: "codex", trace: right },
			}}
			onCompare={noop}
			onBack={noop}
			onError={noop}
			onClearError={noop}
		/>,
	);
	assert.match(loader, /cc\.jsonl/);
	const partialLoader = renderToStaticMarkup(
		<RunDiffLoader
			initial={{
				left: { fileName: "partial.jsonl", harness: "claude-code", trace: partialTrace },
				right: { fileName: "other.jsonl", harness: "claude-code", trace: unsupportedTrace },
			}}
			onCompare={noop}
			onBack={noop}
			onError={noop}
			onClearError={noop}
		/>,
	);
	assert.ok(partialLoader.includes('aria-label="Left run:'));
	assert.ok(partialLoader.includes('aria-label="Right run:'));
	const leftSlot = partialLoader.split('aria-label="Left run:')[1]!.split("</div>")[0]!;
	const rightSlot = partialLoader.split('aria-label="Right run:')[1]!.split("</div>")[0]!;
	assert.match(leftSlot, /Input may be incomplete\. 1 unparsed/);
	assert.doesNotMatch(leftSlot, /2 unsupported records/);
	assert.match(rightSlot, /Input may be incomplete\. 2 unsupported records/);
	assert.doesNotMatch(rightSlot, /1 unparsed/);
	assert.doesNotMatch(loader, /Input may be incomplete/);
	// Run Diff is labelled experimental, with its known limits, on both screens.
	assert.match(loader, /rd-experimental/);
	assert.match(html, /rd-experimental/);
	assert.match(html, /known limits/);

	// Steps without a recorded result say so, reads included.
	const unknownRead = diffRuns(
		parseTranscript(toJsonl(ccEvents("look", [{ name: "Read", file: "src/a.ts" }]).filter((e) => e["uuid"] !== "r0"))).trace,
		right,
	);
	const unknownHtml = renderToStaticMarkup(<RunDiffView diff={unknownRead} leftFile="a" rightFile="b" />);
	assert.match(unknownHtml, /rd-cell__unknown/);
	assert.match(loader, /codex\.jsonl/);

	// Without raw traces the new modes stay unavailable.
	assert.match(html, /Work Equivalence/);
	assert.match(html, /Branch Preservation/);
	assert.match(html, /Load both transcripts to use this mode/);

	// Work Equivalence shows a merged search, its rule, and the original steps.
	const bulkSearch = parseTranscript(
		toJsonl(
			ccEvents("look", [
				{ name: "Grep", pattern: "token" },
				{ name: "Read", file: "src/b.ts" },
				{ name: "Grep", pattern: "token" },
			]),
		),
	).trace;
	const oneSearch = parseTranscript(
		toJsonl(
			ccEvents("look", [
				{ name: "Grep", pattern: "token" },
				{ name: "Read", file: "src/b.ts" },
			]),
		),
	).trace;
	const equivHtml = renderToStaticMarkup(
		<RunDiffView
			diff={diffRuns(bulkSearch, oneSearch)}
			leftFile="bulk.jsonl"
			rightFile="one.jsonl"
			leftTrace={bulkSearch}
			rightTrace={oneSearch}
			mode="equivalence"
		/>,
	);
	assert.match(equivHtml, /rd-verdict-banner--equivalent/);
	assert.match(equivHtml, />Same in what was read</);
	assert.match(equivHtml, /Same work in what could be read on both sides \(\d+ and \d+ records\)\./);
	assert.match(equivHtml, /class="rd-rule">search-dedupe/);
	assert.match(equivHtml, /rd-rule__count">2/);
	assert.match(equivHtml, /rd-eq-original__label">search \(grep\)/);
	assert.match(equivHtml, /rd-eq-original__id">toolu_0/);
	assert.match(equivHtml, /rd-eq-original__id">toolu_2/);
	assert.match(equivHtml, /rd-eq-original__status">ok/);
	assert.match(equivHtml, /read-coalesce/);
	assert.match(equivHtml, /edit-batch/);

	// Unsupported patches retain their identifying labels and source details on both sides.
	const patchA = parseTranscript(toJsonl(codexEvents("fix it", [{ kind: "patch", file: "src/a.ts" }]))).trace;
	const patchB = parseTranscript(toJsonl(codexEvents("fix it", [{ kind: "patch", file: "src/b.ts" }]))).trace;
	const patchHtml = renderToStaticMarkup(
		<RunDiffView diff={diffRuns(patchA, patchB)} leftFile="a" rightFile="b" leftTrace={patchA} rightTrace={patchB} mode="equivalence" />,
	);
	const patchRow = patchHtml.match(/<div class="rd-row rd-row--changed">[\s\S]*?(?=<\/div><\/div><\/section>)/)?.[0];
	assert.ok(patchRow, "patches should appear in a changed row");
	assert.match(patchRow, /src\/a\.ts/);
	assert.match(patchRow, /src\/b\.ts/);
	assert.equal((patchRow.match(/<details class="rd-eq-originals">/g) ?? []).length, 2);
	assert.equal((patchRow.match(/>unsupported<\/span>/g) ?? []).length, 2);
	assert.equal((patchRow.match(/rd-eq-original__id/g) ?? []).length, 2);
	assert.equal((patchRow.match(/rd-eq-original__status/g) ?? []).length, 2);

	// Distinct canonical evidence is visible and marked on both sides.
	const { ATTR } = await import("../src/core/types.ts");
	const evidenceTrace = (name: "Grep" | "Read" | "Write", args: Record<string, unknown>) => {
		const tool = name === "Grep" ? { name, pattern: "placeholder" } as const : { name, file: "src/a.ts" } as const;
		const trace = parseTranscript(toJsonl(ccEvents("look", [tool]))).trace;
		const source = trace.steps.find((step) => step.attributes[ATTR.TOOL_NAME] === name);
		assert.ok(source);
		source.attributes[ATTR.TOOL_ARGS] = args;
		return trace;
	};
	const renderEvidence = (a: typeof left, b: typeof left) => renderToStaticMarkup(
		<RunDiffView diff={diffRuns(a, b)} leftFile="a" rightFile="b" leftTrace={a} rightTrace={b} mode="equivalence" />,
	);
	const searchEvidence = renderEvidence(
		evidenceTrace("Grep", { pattern: "alpha", path: "/work/a/fixture-repo/src" }),
		evidenceTrace("Grep", { pattern: "beta", path: "/work/a/fixture-repo/src" }),
	);
	assert.match(searchEvidence, /pattern &quot;alpha&quot;/);
	assert.match(searchEvidence, /pattern &quot;beta&quot;/);
	assert.equal((searchEvidence.match(/rd-eq-evidence--changed/g) ?? []).length, 2);
	const readEvidence = renderEvidence(
		evidenceTrace("Read", { file_path: "/work/a/fixture-repo/src/a.ts", offset: 1, limit: 10 }),
		evidenceTrace("Read", { file_path: "/work/a/fixture-repo/src/a.ts", offset: 20, limit: 10 }),
	);
	assert.match(readEvidence, /lines 1–10/);
	assert.match(readEvidence, /lines 20–29/);
	assert.equal((readEvidence.match(/rd-eq-evidence--changed/g) ?? []).length, 2);
	const writeEvidence = renderEvidence(
		evidenceTrace("Write", { file_path: "/work/a/fixture-repo/src/a.ts", content: "alpha\nsecond\nthird\nfourth" }),
		evidenceTrace("Write", { file_path: "/work/a/fixture-repo/src/a.ts", content: "beta\nsecond\nthird\nfourth" }),
	);
	assert.match(writeEvidence, /rd-verdict-banner--divergent/);
	const fingerprints = [...writeEvidence.matchAll(/content fingerprint ([0-9a-f]{8})/g)].map((match) => match[1]);
	assert.equal(fingerprints.length, 2);
	assert.notEqual(fingerprints[0], fingerprints[1]);
	assert.match(writeEvidence, /<pre>alpha\nsecond\nthird\n…<\/pre>/);
	assert.match(writeEvidence, /<pre>beta\nsecond\nthird\n…<\/pre>/);
	assert.equal((writeEvidence.match(/rd-eq-evidence rd-eq-evidence--changed/g) ?? []).length, 2);

	// Incomplete evidence is named in plain words, and divergent rows use the linear highlight.
	const incompleteHtml = renderToStaticMarkup(
		<RunDiffView
			diff={diff}
			leftFile="cc.jsonl"
			rightFile="codex.jsonl"
			leftTrace={left}
			rightTrace={right}
			mode="equivalence"
		/>,
	);
	assert.match(incompleteHtml, /rd-verdict-banner--incomplete/);
	assert.match(incompleteHtml, />Incomplete</);
	assert.match(incompleteHtml, /A Codex exec cell may hide steps, so coverage is not proven/);
	assert.match(incompleteHtml, /rd-row--(?:changed|left-only|right-only)/);

	// Branch Preservation lists the retained path and the dropped retry.
	const retry = parseTranscript(
		toJsonl(
			ccEvents("retry the tests", [
				{ name: "Bash", command: "npm test", error: "fixture failure" },
				{ name: "Bash", command: "npm test" },
			]),
		),
	).trace;
	const branchHtml = renderToStaticMarkup(
		<RunDiffView
			diff={diffRuns(retry, oneSearch)}
			leftFile="retry.jsonl"
			rightFile="one.jsonl"
			leftTrace={retry}
			rightTrace={oneSearch}
			mode="preservation"
		/>,
	);
	assert.match(branchHtml, /Commit link not checked: no repository snapshot loaded/);
	assert.match(branchHtml, />Retained</);
	assert.match(branchHtml, />Attempted and dropped</);
	assert.match(branchHtml, /rd-branch-drop__kind">retry/);
	assert.match(branchHtml, /rd-branch-drop__file">npm test/);
	assert.match(branchHtml, /rd-branch-drop__count">1 step/);
	assert.match(branchHtml, /Repeated signature after failed or unknown attempt/);
	assert.match(branchHtml, /<details class="rd-branch-drop" open="">/);
	const controls = {
		...retry,
		steps: [
			{ ...retry.steps[0]!, step_id: "control-llm", kind: "llm" as const },
			{ ...retry.steps[0]!, step_id: "control-decision", kind: "decision" as const },
			...retry.steps.filter((step) => step.kind === "tool_call"),
		],
	};
	const controlHtml = renderToStaticMarkup(
		<RunDiffView diff={diffRuns(controls, controls)} leftFile="a" rightFile="b" leftTrace={controls} rightTrace={controls} mode="preservation" />,
	);
	for (const controlLane of controlHtml.split('<section class="rd-branch__lane"').slice(1)) {
		assert.match(controlLane, /<details><summary>Control steps: 2 \(llm turns, decisions, …\), not work<\/summary><ol><li>#1 other<\/li><li>#2 other<\/li><\/ol><\/details>/);
	}
	assert.equal(controlHtml.split('<section class="rd-branch__lane"').length - 1, 2);

	const shellWrite = parseTranscript(toJsonl(ccEvents("write", [{ name: "Bash", command: "echo hello > src/a.ts" }]))).trace;
	const shellWriteHtml = renderToStaticMarkup(
		<RunDiffView diff={diffRuns(shellWrite, shellWrite)} leftFile="a" rightFile="b" leftTrace={shellWrite} rightTrace={shellWrite} mode="preservation" />,
	);
	const lane = shellWriteHtml.split('<section class="rd-branch__lane"')[1]!;
	const retained = lane.split("<h3>Retained</h3>")[1]!.split("<h3>Attempted and dropped</h3>")[0]!;
	const unknown = lane.split("<h3>Unknown</h3>")[1]!;
	assert.doesNotMatch(retained, /src\/a\.ts/);
	assert.match(unknown, /src\/a\.ts/);
	assert.match(unknown, /end state is incomplete|lineage was proven/);

	// More than six dropped branches stay collapsed so the lane can still be scanned.
	const crowded = parseTranscript(
		toJsonl(
			ccEvents(
				"several retries",
				["npm test", "npm run build", "npm run lint", "node build.js", "node lint.js", "node check.js", "make check"].flatMap(
					(command) => [
						{ name: "Bash" as const, command, error: "fixture failure" },
						{ name: "Bash" as const, command },
					],
				),
			),
		),
	).trace;
	const crowdedHtml = renderToStaticMarkup(
		<RunDiffView
			diff={diffRuns(crowded, crowded)}
			leftFile="crowded.jsonl"
			rightFile="crowded.jsonl"
			leftTrace={crowded}
			rightTrace={crowded}
			mode="preservation"
		/>,
	);
	const droppedGroups = crowdedHtml.match(/<details class="rd-branch-drop"/g) ?? [];
	assert.ok(droppedGroups.length > 6, `expected collapsed groups, saw ${droppedGroups.length}`);
	assert.equal(crowdedHtml.includes('<details class="rd-branch-drop" open="">'), false);
}

{
	// Long diffs must never squeeze the mode switch out of view (it lives in a height-limited column).
	const { readFileSync } = await import("node:fs");
	const css = readFileSync(new URL("../src/ui/styles.css", import.meta.url), "utf8");
	const rule = css.match(/\.rd-modes\s*\{([^}]*)\}/)?.[1] ?? "";
	assert.match(rule, /flex-shrink:\s*0/);
}

// ---- Time strip -------------------------------------------------------------

{
	const { readFileSync } = await import("node:fs");
	const { parseTranscript } = await import("../src/core/parse.ts");
	const { buildTimeStrip } = await import("../src/core/wait-anatomy/time-strip.ts");
	const { TimeStripView } = await import("../src/ui/components/TimeStrip.tsx");
	const strip = buildTimeStrip(parseTranscript(readFileSync("fixtures/time-strip-session.jsonl", "utf8")).trace);
	const html = renderToStaticMarkup(<TimeStripView strip={strip} />);
	assert.match(html, /Longest block: waiting on you, 5 min/);
	assert.match(html, /role="img" aria-label="Where the time went, 8 min in all\./);
	for (const label of ["working", "tools", "helper agents", "waiting on you", "tool or permission", "unexplained"]) {
		assert.match(html, new RegExp(`time-strip__name">${label}<`), `legend lists ${label}`);
	}
	// A block under 12 percent has no name in the bar but keeps its legend row and time.
	assert.match(html, /time-strip__name">unexplained<\/span><span class="time-strip__time">5\.0 s</);
	assert.doesNotMatch(html, /seg-text">unexplained</);
	assert.doesNotMatch(html, /seg-text">working</, "6 percent is under the 12 percent that gets a name");
	assert.match(html, /seg-text">waiting on you</);
	// Step ids are for the command line. The screen says it in words, or not at all.
	const events = readFileSync("fixtures/time-strip-session.jsonl", "utf8").trim().split("\n").map((line) => JSON.parse(line));
	const orphan = events.find((event) => event.type === "assistant");
	orphan.parentUuid = "11111111-2222-4333-8444-555555555555";
	const messy = [...events, { ...orphan, uuid: "99999999-2222-4333-8444-555555555555", timestamp: undefined }].map((event) => JSON.stringify(event)).join("\n");
	const messyStrip = buildTimeStrip(parseTranscript(messy).trace);
	const messyHtml = renderToStaticMarkup(<TimeStripView strip={messyStrip} />);
	assert.ok(messyStrip.notes.length > 0, "the command line still gets the details");
	assert.match(messyHtml, /1 line without a time of its own is left out\./);
	assert.doesNotMatch(messyHtml, /[0-9a-f]{8}-[0-9a-f]{4}|top level|Examples/);
	// The legend and the screen reader text round alike; a block of zero keeps a row that says so.
	const legend = [...html.matchAll(/time-strip__pct">([^<]*)</g)].map((m) => m[1]);
	assert.deepEqual([...html.match(/role="img" aria-label="[^"]*"/)![0].matchAll(/, ([<\d.]+%)/g)].map((m) => m[1]), legend);
	const turn = (s: number, type: string, message: object) => JSON.stringify({ type, sessionId: "z", uuid: `z${s}`, timestamp: new Date(Date.UTC(2026, 0, 1, 10, 0, s)).toISOString(), message });
	const small = renderToStaticMarkup(<TimeStripView strip={buildTimeStrip(parseTranscript([turn(0, "user", { role: "user", content: "go" }), turn(10, "assistant", { role: "assistant", id: "m", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }), turn(70, "user", { role: "user", content: "again" }), turn(75, "assistant", { role: "assistant", id: "n", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" })].join("\n")).trace)} />);
	assert.equal(small.match(/<li class="is-zero">/g)?.length, 4);
	assert.equal(small.match(/time-strip__time">0 s<\/span><span class="time-strip__pct">0%</g)?.length, 4);
	assert.match(small, /of 1 min in all/);
	// App builds the strip for every opened session and draws it under the run header.
	const appSource = readFileSync("src/ui/App.tsx", "utf8");
	assert.match(appSource, /strip: buildTimeStrip\(trace\)/);
	assert.match(appSource, /<RunHeader[\s\S]*?\/>\s*<TimeStripView strip=\{loaded\.strip\} \/>/);
	// The app puts the main transcript first, however large the helper file is.
	const mainRow = JSON.stringify({ type: "assistant", sessionId: "q", uuid: "m1", timestamp: "2026-01-01T10:00:00.000Z", message: { content: [{ type: "text", text: "main" }] } });
	const helperRow = JSON.stringify({ type: "assistant", isSidechain: true, agentId: "h", sessionId: "q", uuid: "h1", timestamp: "2026-01-01T10:00:01.000Z", message: { content: [{ type: "text", text: "x".repeat(2000) }] } });
	const both = await combine([dropped("h.jsonl", "h.jsonl", helperRow), dropped("m.jsonl", "m.jsonl", mainRow)]);
	assert.equal(both?.name, "m.jsonl +1");
	assert.ok(both?.text.startsWith(mainRow));
	const empty = buildTimeStrip(parseTranscript(JSON.stringify({ type: "user", sessionId: "s", uuid: "u", timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "hi" } })).trace);
	assert.match(renderToStaticMarkup(<TimeStripView strip={empty} />), /label">Where the time went<\/span><span>No measurable time in this session\.</);
	assert.match(readFileSync("src/ui/styles.css", "utf8"), /\.time-strip__seg,\s*\.time-strip__swatch \{\s*forced-color-adjust: none;/, "high contrast keeps the bar");
}

console.log("UI SSR replay checks passed");
// ---- Report claims ----------------------------------------------------------

{
	const { readFileSync } = await import("node:fs");
	const { claimFindings } = await import("../src/core/claims/finding.ts");
	const { FindingsPanel } = await import("../src/ui/components/FindingsPanel.tsx");
	const { parseTranscript } = await import("../src/core/parse.ts");
	const row = (n: number, type: string, content: object[]) => JSON.stringify({ type, sessionId: "s", cwd: "/work/app", uuid: `u${n}`, timestamp: `2025-01-01T00:00:0${n}Z`, message: { content } });
	const text = [
		row(1, "assistant", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "node --test" } }]),
		row(2, "user", [{ type: "tool_result", tool_use_id: "t1", content: "ℹ pass 2\nℹ fail 1\n", is_error: true }]),
		row(3, "assistant", [{ type: "text", text: "All tests pass." }]),
	].join("\n");
	const html = renderToStaticMarkup(<FindingsPanel findings={claimFindings(parseTranscript(text).trace, text)} trace={parseTranscript(text).trace} activeId={null} onSelect={() => {}} />);
	assert.match(html, /warning<\/span><span class="finding__title">The session contradicts the report: “tests pass”<[\s\S]*1 step cited/);
	// App ranks this finding with those of the detectors.
	assert.match(readFileSync("src/ui/App.tsx", "utf8"), /rankFindings\(\[\.\.\.detect\(trace\), \.\.\.claimFindings\(trace, payload\.session\.text\)\]\)/);
}

// ---- A file whose lines are all of unknown kinds ----------------------------

{
	const { readFileSync } = await import("node:fs");
	const { noStepsMessage } = await import("../src/ui/format.ts");
	const { parseTranscript } = await import("../src/core/parse.ts");
	const { detect, rankFindings } = await import("../src/core/detect/engine.ts");
	const { FindingsPanel } = await import("../src/ui/components/FindingsPanel.tsx");
	const { RunHeader } = await import("../src/ui/components/RunHeader.tsx");
	const { buildTimeline } = await import("../src/core/view/timeline.ts");
	const { SESSIONS, changes } = await import("../src/core/parsers/mutate.ts");
	const at = "2027-01-01T00:00:00Z";
	const codex = [
		JSON.stringify({ timestamp: at, type: "session_meta", payload: { id: "s" } }),
		JSON.stringify({ timestamp: at, type: "response_item", payload: { type: "new_call" } }),
	].join("\n");
	const claude = [1, 2].map((n) => JSON.stringify({ type: "brand-new-kind", sessionId: "s", uuid: `u${n}`, timestamp: at })).join("\n");

	assert.match(noStepsMessage(parseTranscript(codex).trace, "new.jsonl"), /^No steps parsed from new\.jsonl\. Input may be incomplete: 1 line of an unknown kind\./);
	assert.match(noStepsMessage(parseTranscript(claude).trace), /^No steps parsed\. Input may be incomplete: 2 lines of an unknown kind\./);
	// Loading a run to compare says the same as opening a session.
	const { takeRunFiles } = await import("../src/ui/components/RunDiffLoader.tsx");
	let refused = "";
	await takeRunFiles([dropped("new.jsonl", "new.jsonl", codex)], { onRun: () => assert.fail("a file with no steps is not a run"), onError: (message: string) => { refused = message; }, onClearError: () => {} });
	assert.match(refused, /^No steps parsed from new\.jsonl\. Input may be incomplete: 1 line of an unknown kind\./);
	// With nothing skipped the message stays as it was.
	assert.equal(noStepsMessage(parseTranscript("").trace), "No steps parsed. Is this a Claude Code or Codex transcript?");
	const appSource = readFileSync("src/ui/App.tsx", "utf8");
	assert.match(appSource, /setError\(noStepsMessage\(trace\)\)/);
	assert.doesNotMatch(appSource, /were not read/, "an unknown line can still shape the time span and a turn");
	assert.match(appSource, /<FindingsPanel[\s\S]{0,80}findings=\{loaded\.findings\}\s*trace=\{loaded\.trace\}/);
	assert.match(appSource, /\{loaded\.trace\.unsupported_records\} unsupported/, "the header says why");

	// What the session screen states for a transcript: the findings list and the header.
	const screen = (text: string) => {
		const { trace } = parseTranscript(text);
		const findings = rankFindings(detect(trace));
		return {
			trace,
			panel: renderToStaticMarkup(<FindingsPanel findings={findings} trace={trace} activeId={null} onSelect={() => {}} />),
			header: renderToStaticMarkup(<RunHeader trace={trace} findings={findings} timeline={buildTimeline(trace, findings)} />),
		};
	};
	const firm = /No failure found|stat--ok|stat__value">completed</;

	// Read whole, a session may be called clean and completed.
	for (const [tool, lines] of Object.entries(SESSIONS)) {
		const whole = screen(lines.map((line) => JSON.stringify(line)).join("\n"));
		assert.match(whole.header, /stat--ok/, tool);
		assert.match(whole.header, /stat__value">completed</, tool);
		assert.doesNotMatch(whole.header, /in what was read|can&#x27;t tell/, tool);
		// A line that is skipped, and still read for all it holds, takes every firm word away again.
		let checked = 0;
		for (const change of changes(lines)) {
			const shown = screen(change.text);
			if (linesSkipped(shown.trace) === 0) continue;
			assert.doesNotMatch(shown.panel + shown.header, firm, `${tool}: ${change.name}`);
			checked++;
		}
		assert.ok(checked > 100, `${tool}: ${checked} skipped changes`);
	}
	// What is read and does not decide the outcome stands beside the word clean.
	const denied = screen([SESSIONS.codex[0], { timestamp: at, type: "event_msg", payload: { type: "turn_aborted" } }, SESSIONS.codex.at(-1)].map((line) => JSON.stringify(line)).join("\n"));
	assert.match(denied.panel, /findings__reports">This session also reports: 1 turn aborted\.<\/p>.*No failure found in the \d+ records read\./);
	assert.doesNotMatch(screen([SESSIONS.codex[0], SESSIONS.codex.at(-1)].map((line) => JSON.stringify(line)).join("\n")).panel, /also reports/);
	const ending = screen([...SESSIONS.codex, { timestamp: at, type: "event_msg", payload: { type: "task_complete", last_agent_message: "All done.", error: { message: "made up" } } }].map((line) => JSON.stringify(line)).join("\n"));
	assert.equal(ending.trace.run.outcome?.status, "completed", "the line is still read");
	assert.match(ending.header, /stat__value">can&#x27;t tell<\/span><span class="stat__sub">completed in what was read</);
	// With nothing to report either, the list does not call it clean.
	const quiet = screen([SESSIONS.codex[0], SESSIONS.codex.at(-1), { timestamp: at, type: "response_item", payload: { type: "new_call" } }].map((line) => JSON.stringify(line)).join("\n"));
	assert.match(quiet.panel, /findings__empty--partial">No findings in what was read\./);
}

export const finished = true;
