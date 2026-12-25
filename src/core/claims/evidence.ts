import { literalExecCalls } from "../diff/normalize.ts";
import { parseJsonl } from "../jsonl.ts";
import { commitHeader, shellCommand } from "../shell-evidence.ts";
import { hasTestFailures, hasTestPasses } from "../test-signal.ts";
import { ATTR, type ExecResult, type Step, type Trace } from "../types.ts";
import type { Lang } from "./commands.ts";
import { isScratch, oneOf, readCommand, resolvePath, type Stage, type Tool, worktreeOf } from "./shell.ts";
import type { ReasonCode, StepRef } from "./types.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {});
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const textOf = (content: unknown): string => (typeof content === "string" ? content : list(content).map((b) => str(b["text"])).filter(Boolean).join("\n"));

export interface Run extends Tool {
	result: "pass" | "fail" | "unknown";
	why: ReasonCode;
	/** It printed a good result, whether or not its exit status is known. */
	good: boolean;
	/** The numbers of passed tests in the output, one per summary. */
	counts: number[];
}
/** One thing that happened: a stage of a command, an edit, or work this session does not show. */
export interface Act {
	ref: StepRef;
	/** Order inside one step. */
	sub: number;
	/** Milliseconds. Without a time of its own a step may have happened at any time: 0 to Infinity. */
	from: number;
	to: number;
	effect: Stage["effect"];
	/** Null when the session does not say it; undefined for what is not a command. */
	folder?: string | null;
	/** A helper agent did it. */
	helper?: boolean;
	/** The folder of a worktree that it added to the repository of its own folder. */
	worktree?: string;
	/** It may have changed files, but surely made no commit. */
	noCommit?: boolean;
	/** An edited file; `sure` when the session shows that it was written. */
	edit?: { path: string; sure: boolean };
	run?: Run;
	push?: { result: "ok" | "rejected" | "unknown"; why: ReasonCode; refs: Array<{ from: string; to: string; tag: boolean }> };
	/** `branch` is null when git did not print it. */
	commit?: { branch: string | null };
	/** What `git add` took up: files, folders, or "/" for everything. */
	adds?: string[];
	/** An unknown command that failed or that names tests or types: it may have been a run that failed. */
	doubt?: { tests: boolean; types: boolean };
	/** A good result somewhere in the output, whoever printed it. */
	shows: { tests: boolean; types: boolean };
}
export interface Evidence {
	report: string | null;
	acts: Act[];
	/** When the report was written, in milliseconds. */
	at: number;
	/** Where the session began. */
	folder: string | null;
}

interface Raw { cwd: string; text: string; answered: boolean; failed: boolean; background: boolean; files: string[]; over: number }

/** What the trace does not keep: tool output, the folder of each call, the last message, and what others did: files that the harness saw change, and commands a person ran (no path). */
function readRaw(transcript: string): { raw: Map<string, Raw>; report: { text: string; at: number } | null; seen: Array<{ path: string | null; at: number }> } {
	const raw = new Map<string, Raw>();
	const of = (id: string): Raw => { const r = raw.get(id) ?? { cwd: "", text: "", answered: false, failed: false, background: false, files: [], over: Infinity }; raw.set(id, r); return r; };
	const seen: Array<{ path: string | null; at: number }> = [];
	let report: { text: string; at: number; id: string } | null = null;
	for (const line of parseJsonl(transcript)) {
		const ev = obj(line), msg = obj(ev["message"]), main = ev["isSidechain"] !== true, time = Date.parse(str(ev["timestamp"])), at = Number.isFinite(time) ? time : Infinity;
		const say = (text: string, id: string) => { if (text.trim()) report = { text: report?.id === id && id ? `${report.text}\n${text}` : text, at, id }; };
		// A notice says when a background command or helper was over.
		const notice = ev["type"] === "user" ? textOf(msg["content"]) : str(obj(ev["attachment"])["prompt"]);
		if (notice.startsWith("<task-notification>") && /<status>(?:completed|failed|killed|stopped)<\/status>/.test(notice.slice(0, 2_000))) of(/<tool-use-id>([\w-]{1,100})</.exec(notice.slice(0, 2_000))?.[1] ?? "").over = at;
		if (ev["type"] === "assistant" && !ev["isApiErrorMessage"] && msg["model"] !== "<synthetic>") {
			if (main) say(textOf(list(msg["content"]).filter((b) => b["type"] === "text")), str(msg["id"]));
			for (const b of list(msg["content"])) {
				if (b["type"] !== "tool_use") continue;
				of(str(b["id"])).cwd ||= str(ev["cwd"]);
				// Words that more work follows are no final report.
				if (main && /^(?:Bash|Agent|Edit|Write|MultiEdit|NotebookEdit)$/.test(str(b["name"]))) report = null;
			}
		} else if (ev["type"] === "user") {
			const extra = obj(ev["toolUseResult"]);
			if (/^<bash-input>/.test(textOf(msg["content"]))) seen.push({ path: null, at });
			for (const b of list(msg["content"])) {
				if (b["type"] !== "tool_result") continue;
				const text = (textOf(b["content"]) || [str(extra["stdout"]), str(extra["stderr"])].filter(Boolean).join("\n")).slice(-200_000);
				Object.assign(of(str(b["tool_use_id"])), { text, answered: true, failed: b["is_error"] === true, files: list(obj(extra["bashEditDiff"])["files"]).map((f) => str(f["filePath"])).filter(Boolean),
					background: !!extra["backgroundTaskId"] || /^Command (?:is )?running in background\b/.test(text) || /\bwas (?:manually )?(?:moved to the background|backgrounded)\b/.test(text) });
			}
		} else if (ev["type"] === "attachment" && obj(ev["attachment"])["type"] === "edited_text_file") seen.push({ path: str(obj(ev["attachment"])["filename"]), at });
		// Codex
		const p = obj(ev["payload"]), kind = str(p["type"]);
		if (ev["type"] === "event_msg" && kind === "turn_aborted") report = null;
		if (ev["type"] !== "response_item") continue;
		if (kind === "message" && p["role"] === "assistant") { if (p["phase"] !== "commentary") say(textOf(p["content"]), ""); }
		else if (kind.endsWith("_call")) report = null;
		else if (kind.endsWith("_output")) {
			const output = textOf(p["output"]), split = /\nOutput:\n?/.exec(output), exit = /Process exited with code (\d+)/.exec(output.slice(0, split?.index ?? 0))?.[1];
			Object.assign(of(str(p["call_id"]) || str(p["id"])), { text: (split && exit ? output.slice(split.index + split[0].length) : output).slice(-200_000), answered: exit !== undefined });
		}
	}
	return { raw, report, seen };
}

const clean = (text: string): string => text.replace(/\u001b\[[\d;?]*[A-Za-z]/g, "");
/** Summaries the shared reader does not know: quiet pytest, unittest, Swift and Xcode. */
const MORE_PASS = [/^Tests:\s+(?:\d+ (?:skipped|todo), )+\d+ passed, \d+ total/, /^\s*\d+ passed\b.* in [\d.]+s\b/, /^[.sx]+\s*\[100%\]\s*$/, /^OK(?: \(.*\))?$/, /\bTest run with \d+ tests?\b.* passed\b|\bExecuted \d+ tests?, with 0 failures\b/, /^\*\* TEST SUCCEEDED \*\*/];
const MORE_FAIL = [/^\s*[1-9]\d* failed(?:, \d+ (?:passed|skipped)\b.*)?$/, /^\s*[1-9]\d* (?:failed|errors?)\b.* in [\d.]+s\b/, /^FAILED (?:\((?:failures|errors)=|\S+::)/, /\bTest run with .* failed\b|\bExecuted \d+ tests?, with [1-9]\d* failures?\b/, /^\*\* TEST FAILED \*\*/];
/** At least one test passed: "0 passed" is not a passing run. */
const SOME_PASSED = [/\b[1-9]\d* (?:tests? )?pass(?:ed|ing)\b|\bExecuted [1-9]|\bTest run with [1-9]/, /^(?:\s*[ℹ#] pass [1-9]|Ran [1-9]|ok\s+\S+\s+[\d.(]|[.sx]*\.[.sx]*\s*\[100%\]|\*\* TEST SUCCEEDED)/, /^PASS\s*$/];
const TYPE_ERROR = [/\berror TS\d+\b|\bFound [1-9]\d* errors?\b|:\d+(?::\d+)?\s*-?\s*error\b/, /^(?:error(?:\[E\d+\])?:|[1-9]\d* errors?,)/];
/** The lines that only `tsc` or `mypy` write. Next to a linter only these count. */
const OWN_TYPE_ERROR = [/\berror TS\d+:/, /^\S+:\d+(?::\d+)?: error: .*\[[\w-]+\]$/];
const TYPES_CLEAN = /^\s*(?:Found 0 errors\b|0 errors, 0 warnings\b|Success: no issues found\b)/;

/** The number of passed tests in a summary line. The count of test files is another one. */
const PASSED = /^\s*(?:Tests:?\s(?:.{0,200}?\s)?|[ℹ#] pass |=+ (?:.{0,200}?\s)?|test result: ok\. |Ran )?(\d{1,9})(?:(?= passed\b| passing\b| tests? in )|(?=\s*$))/;
/** Every line that one of the patterns can match holds one of these. */
const TELLING = [/pass|fail|error|ok|succe|issues|100%/i, /^Ran /i];
/** Reads an output line by line: what it lists, and which kind of test summary came last. */
export function readOutput(output: string): { pass: boolean; fail: boolean; failLast: boolean; typeErrors: boolean; ownErrors: boolean; typesClean: boolean; counts: number[] } {
	const out = { pass: false, fail: false, failLast: false, typeErrors: false, ownErrors: false, typesClean: false, counts: [] as number[] };
	let some = false, passed = false;
	for (const long of clean(output).split(/\r?\n/)) {
		const line = long.slice(0, 1_000);
		if (!oneOf(TELLING, line)) continue;
		const count = (line.includes("pass") || line.startsWith("Ran ")) ? PASSED.exec(line)?.[1] : undefined;
		if (count !== undefined) out.counts.push(Number(count));
		some ||= oneOf(SOME_PASSED, line);
		if (hasTestFailures(line) || oneOf(MORE_FAIL, line)) out.fail = out.failLast = true;
		else if (hasTestPasses(line) || oneOf(MORE_PASS, line)) { passed = true; out.failLast = false; }
		out.typeErrors ||= oneOf(TYPE_ERROR, line);
		out.ownErrors ||= oneOf(OWN_TYPE_ERROR, line);
		out.typesClean ||= TYPES_CLEAN.test(line);
	}
	return { ...out, pass: some && passed && !out.fail, typesClean: out.typesClean && !out.typeErrors };
}

type Exit = "ok" | "error" | "background" | "none";
/** The result of one test run or type check. A pass needs the whole command and a clean exit; a failure needs a listed failure. */
function runResult(tool: Tool, exit: Exit, whole: boolean, muddled: boolean, besideLint: boolean, out: ReturnType<typeof readOutput>): Omit<Run, keyof Tool | "counts"> {
	const bad = tool.kind === "tests" ? out.fail : besideLint ? out.ownErrors : out.typeErrors, good = tool.kind === "tests" ? out.pass : out.typesClean;
	const unknown = (why: ReasonCode) => ({ result: "unknown" as const, why, good: why === "not-whole" && good && !muddled });
	if (exit === "background") return unknown("background");
	if (exit === "none") return unknown("no-result");
	// A clean exit covers a silent type check, whatever else was printed.
	if (muddled && !(tool.kind === "types" && whole && exit === "ok")) return unknown("not-whole");
	if (exit === "error" && bad) return { result: "fail", why: "failed", good: false };
	if (!whole) return bad && (tool.kind === "types" || out.failLast) ? { result: "fail", why: "failed", good: false } : unknown("not-whole");
	if (exit === "error") return unknown("no-result");
	if (bad) return unknown("conflict");
	return tool.kind === "types" || out.pass ? { result: "pass", why: "passed", good: true } : unknown("no-summary");
}

const REF = /^[ \t]*[+* ]?[ \t]*(?:[0-9a-f]{6,40}\.{2,3}[0-9a-f]{6,40}|\[new (branch|tag|reference)\])[ \t]+(\S+)[ \t]+->[ \t]+(\S+)/;
const REJECTED = /^[ \t]*![ \t]+\[(?:remote )?rejected\]|^error: failed to push some refs/m;
/** A push is proven by git's own line for the updated branch, so a pipe after it does not matter. */
export function pushResult(stage: Stage, exit: Exit, fetches: boolean, output: string): NonNullable<Act["push"]> {
	const at = output.lastIndexOf("\nTo ") + 1;
	const own = at || output.startsWith("To ") ? output.slice(at) : fetches ? "" : output;
	const refs = own.split("\n").flatMap((line) => { const m = REF.exec(line.slice(0, 1_000)); return m ? [{ from: m[2]!, to: m[3]!, tag: m[1] === "tag" }] : []; });
	const named = stage.words.slice(2).filter((w) => !w.startsWith("-"))[1];
	if (exit === "background") return { result: "unknown", why: "background", refs };
	if (REJECTED.test(own || output)) return { result: refs.length ? "unknown" : "rejected", why: refs.length ? "no-proof" : "rejected", refs };
	if (refs.length) return { result: "ok", why: "pushed", refs };
	// Up to date says that the remote already has the branch; which one is known only when the command names it.
	const branch = named?.split(":");
	return exit === "ok" && branch && /^Everything up-to-date[ \t]*$/m.test(own || output) ? { result: "ok", why: "pushed", refs: [{ from: branch[0]!, to: branch.at(-1)!, tag: false }] } : { result: "unknown", why: "no-proof", refs };
}

/** Tools that change nothing here. Of other servers' tools only whole names count: the first word of a name proves nothing. */
const QUIET_TOOL = /^(?:Read|Grep|Glob|LS|Web\w+|Todo\w+|Task\w+|ToolSearch|AskUserQuestion|\w+PlanMode|\w+Worktree|BashOutput|KillShell|Skill|ListAgents|ReadNotifications|ScheduleWakeup|MarkChapter|StructuredOutput|update_plan|web_search|view_image)$/;
const QUIET_SERVER_TOOL = /^(?:read_file|read_multiple_files|get_file_info|list_files|list_directory|search_files|search|find|query_docs|query-docs|resolve-library-id|read_page|get_page_text|navigate|screenshot|resize_window|tabs_context|tabs_close|read_console_messages|read_network_requests|preview_list|preview_logs|preview_stop|update_plan|wrap_up|brief|recent|session|note|attention|remember|note_for_later|leave_heir_letter|ask_later|ask_hands|withdraw|archive_session|list_sessions|get_session)$/;
const isQuiet = (tool: string): boolean => (tool.startsWith("mcp__") ? QUIET_SERVER_TOOL.test(tool.split("__").slice(2).join("__")) : QUIET_TOOL.test(tool));
const EDIT_TOOL = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/;
const COMMIT_LINE = /^(?:\[[^\]\n]+ [0-9a-f]{4,40}\] .*| \d+ files? changed.*| (?:create|delete|rename|mode|rewrite) .*| Author: .*| Date: .*|\s*)$/;
/** What git prints around a push. */
const PUSH_LINE = /^(?: ! \[.*| [+-] .* -> .*|error: failed to push .*|hint: .*|✓ .*|https:\/\/\S+|To \S+|From \S+|remote:.*|Everything up-to-date|branch '.*' set up to track .*|(?:Enumerating|Counting|Compressing|Writing) objects: .*|Delta compression .*|Total \d+ .*)$/;
/** After a commit or a push, more output than the stages explain means that hooks ran, and hooks can test and change files. */
function hooksRan(stages: readonly Stage[], output: string): boolean {
	const said = new Set(stages.filter((s) => s.words[0] === "echo").map((s) => s.words.slice(1).join(" "))), log = stages.some((s) => s.git === "log" && s.words.includes("--oneline")), pushes = stages.some((s) => s.git === "push");
	return output.split(/\r?\n/).some((line) => !COMMIT_LINE.test(line) && !said.has(line) && !(log && /^[0-9a-f]{7,40} /.test(line)) && !(pushes && (PUSH_LINE.test(line) || REF.test(line.slice(0, 1_000)))));
}

/** Its own words say what it may have run, its exit or its output that it failed. */
const doubtOf = (text: string, failed: boolean) => ({ tests: failed || /test|spec|e2e|suite/i.test(text), types: failed || /type|tsc|mypy|pyright/i.test(text) });

/** Everything the session shows up to its final report, in order. */
export function collectEvidence(trace: Trace, transcript: string): Evidence {
	const { raw, report, seen } = readRaw(transcript);
	const acts: Act[] = [], folder = resolvePath(trace.run.workspace?.cwd ?? "", null);
	if (!report) return { report: null, acts, at: 0, folder };
	const loaded = new Set(trace.steps.map((s) => s.subagent_id).filter(Boolean));
	// A resumed session can hold a call twice; the copy with a result counts.
	const calls = new Map<string, Step>();
	for (const step of trace.steps) if ((step.kind === "tool_call" || step.kind === "agent") && !calls.get(step.step_id)?.ended_at) calls.set(step.step_id, step);
	trace.steps.forEach((step, index) => {
		if (calls.get(step.step_id) !== step) return;
		const a = step.attributes, name = str(a[ATTR.TOOL_NAME]), r = raw.get(step.step_id), timed = !a[ATTR.CLAUDE_TIMESTAMP_INFERRED];
		const from = timed ? Date.parse(step.started_at) : 0;
		if (from > report.at) return;
		const cell = name === "exec" ? literalExecCalls(str(obj(a[ATTR.TOOL_ARGS])["input"])) : null, results = (a[ATTR.EXEC_RESULTS] ?? []) as ExecResult[];
		const one = cell?.length === 1 && cell[0]!.name === "exec_command" && results.length === 1 ? cell[0]! : null;
		const args = one ? { cmd: one.command, workdir: one.workdir } : obj(a[ATTR.TOOL_ARGS]);
		const command = one || /^(?:Bash|shell|local_shell(?:_call)?|exec_command|bash)$/.test(name) ? shellCommand(args) : undefined;
		const cwd = str(obj(args)["workdir"]) || r?.cwd || trace.run.workspace?.cwd || null;
		const output = r?.text ?? "", background = r?.background === true || obj(args)["run_in_background"] === true || results.some((x) => x.exit_code === null);
		const over = timed ? r?.over ?? Infinity : Infinity;
		const out = readOutput(one ? output.replace(/\\n/g, "\n") : output);
		const add = (sub: number, act: Partial<Act>, text = command ?? name) => acts.push({ ref: { stepId: step.step_id, index, command: text, outputTail: clean(output).slice(-1_200) }, sub, from, helper: !!step.subagent_id,
			to: background || !step.ended_at ? over : Date.parse(step.ended_at), effect: "quiet", shows: { tests: out.pass, types: out.typesClean }, ...act });
		const edit = (sub: number, path: string, sure: boolean) => add(sub, { edit: { path, sure }, shows: { tests: false, types: false } }, path);
		if (step.kind === "agent") {
			// A helper whose own steps are here speaks for itself. Another one may have done anything while it ran.
			if (!loaded.has(str(a[ATTR.AGENT_SPAWNS]))) add(0, { effect: "other", folder: null, ...(a[ATTR.CLAUDE_AGENT_RESULT_KIND] === "completed" ? {} : { to: over }) }, "helper agent");
		} else if (EDIT_TOOL.test(name)) {
			const path = resolvePath(str(args["file_path"]) || str(args["notebook_path"]), cwd);
			if (step.status !== "error") edit(0, path ?? "?", path !== null && r?.answered === true && !r.failed);
		} else if (command === undefined) {
			add(0, isQuiet(name) ? {} : { effect: "other", doubt: doubtOf(name, step.status === "error" || out.fail || out.typeErrors) });
			if (/^(?:apply_patch|exec)$/.test(name)) for (const m of str(args["input"]).matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.{1,1000})$/gm)) edit(1, resolvePath(m[1]!.trim(), cwd) ?? "?", a[ATTR.PATCH_CONFIRMED] === true);
		}
		else {
			const { stages, plain, background: amp } = readCommand(command, cwd, folder ?? cwd);
			const exit: Exit = background || amp ? "background" : step.status === "interrupted" || !(one || r?.answered) ? "none" : step.status === "error" || r?.failed && !one ? "error" : "ok";
			const sure = plain && exit === "ok";
			stages.forEach((stage, i) => {
				// What else in the command may have printed the summary or the errors.
				const beside = stages.filter((s) => s !== stage && !(s.silent && !s.piped));
				const muddled = beside.some((s) => s.effect === "quiet" || (s.effect === "other" && (exit !== "ok" || stages.indexOf(s) < i)) || (exit !== "ok" && !s.lint && (stage.tool?.kind === "types" || s.tool?.kind === "tests")));
				const header = commitHeader(clean(output)), commits = stage.git === "commit" && !stage.words.includes("--dry-run") && (header || exit === "ok");
				const push = stage.git === "push" && stage.effect !== "other" && !stage.words.some((w) => w.startsWith(":") || /^(?:-n|--dry-run|-d|--delete|--help)$/.test(w));
				const hooks = /^(?:commit|push)$/.test(stage.git ?? "") && hooksRan(stages, clean(output)), effect = hooks ? "other" : stage.effect;
				const adds = stage.git === "add" ? stage.words.slice(2).flatMap((w) => (/^(?:-A|--all)$/.test(w) ? ["/"] : w.startsWith("-") ? [] : resolvePath(w, stage.folder) ?? [])) : [];
				const tree = sure && /^git worktree add /.test(stage.words.join(" ")) ? worktreeOf(stage.words, stage.folder) : null;
				add(i * 10, { effect, folder: stage.folder, noCommit: stage.noCommit, ...(tree ? { worktree: tree } : {}),
					...(stage.tool ? { run: { ...stage.tool, ...runResult(stage.tool, exit, plain && !stage.piped, muddled, beside.length > 0, out), counts: out.counts } } : {}),
					...(effect === "other" && !stage.noCommit && !stage.tool ? {
						// The words of a git command are messages and branches, not runs.
						doubt: doubtOf(stage.git === undefined ? stage.text : "", exit === "error" || out.fail || out.typeErrors) } : {}), ...(adds.length ? { adds } : {}),
					...(commits ? { commit: { branch: header?.branch ?? null } } : {}),
					...(push ? { push: pushResult(stage, exit, stages.some((s) => /^(?:fetch|pull|remote)$/.test(s.git ?? "")), clean(output)) } : {}) });
				for (const path of stage.touches) edit(i * 10 + 1, path, false);
				for (const path of stage.writes) edit(i * 10 + 1, path, sure && path !== "?");
			});
			// Files the harness saw this command change. In a command with a run they come first: a stage after the run that may write counts by itself.
			for (const path of r?.files ?? []) edit(stages.some((s) => s.tool) ? -1 : 9_999, resolvePath(path, cwd) ?? "?", true);
		}
	});
	for (const { path, at } of seen) if (at <= report.at) acts.push({ ref: { stepId: "", index: -1, command: path ?? "a person's command", outputTail: "" }, sub: 0, from: 0, to: at, effect: "quiet", ...(path === null ? { from: at, effect: "other" as const } : { edit: { path: resolvePath(path, null) ?? "?", sure: false } }), shows: { tests: false, types: false } });
	return { report: report.text, acts, at: report.at, folder };
}

/** Certainly after: it began when the other had ended. */
export const isAfter = (a: Act, b: Act): boolean => (a.ref.index === b.ref.index ? a.sub > b.sub : a.from >= b.to);
/** Certainly before. */
export const isBefore = (a: Act, b: Act): boolean => (a.ref.index === b.ref.index ? a.sub < b.sub : a.to <= b.from);

/** In the folder or below it. */
export const isUnder = (path: string, folder: string | null | undefined): boolean => !!folder && `${path}/`.startsWith(folder === "/" ? "/" : `${folder}/`);
/** In the folder, but not in a worktree below it. */
export const isInside = (path: string, folder: string | null | undefined): boolean => isUnder(path, folder) && !/worktrees\//.test(path.slice(folder!.length));
const DOCS = /\.(?:md|markdown|rst|adoc|png|jpe?g|gif|pdf|log)$|(?:^|\/)(?:LICENSE|CHANGELOG)$/i;
const LANG: ReadonlyArray<[Lang, RegExp]> = [["js", /\.(?:[cm]?[jt]sx?|vue|svelte)$/], ["py", /\.pyi?$/], ["rs", /\.rs$/], ["go", /\.go$/], ["swift", /\.swift$/]];
/** How an edited file relates to a run: "code" in its language, a file that "may" matter to it, one "outside" its reach, or "none". */
export function reach(path: string, run: Act): "code" | "may" | "outside" | "none" {
	if (DOCS.test(path)) return "none";
	// The folder of the run itself, or one above it, was moved or removed.
	if (run.folder && `${run.folder}/`.startsWith(`${path}/`)) return "may";
	const inside = isInside(path, run.folder);
	const lang = LANG.find(([, re]) => re.test(path))?.[0];
	// Next to a run that is itself in a scratch folder, only code can be a second project.
	if (!inside) return isScratch(path) && !(lang && isScratch(`${run.folder}/`)) ? "none" : "outside";
	// What a package script runs is not shown, so its language is not known.
	return !lang || run.run!.lang === "any" ? "may" : run.run!.lang === lang ? "code" : "outside";
}
