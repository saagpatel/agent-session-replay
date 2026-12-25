import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseTranscript } from "../parse.ts";
import { isHumanPrompt } from "../parsers/claude-code.ts";
import { modeChanges } from "../parsers/times.ts";
import { ATTR, type Step, type Trace } from "../types.ts";
import { BLOCKS, buildTimeStrip, fmtSpan, mayHavePrompted, measureSession } from "./time-strip.ts";

const sessionText = readFileSync("fixtures/time-strip-session.jsonl", "utf8");
const ms = (strip: ReturnType<typeof buildTimeStrip>) => Object.fromEntries(strip.blocks.map((b) => [b.kind, b.ms]));

test("the synthetic session splits into the hand-counted blocks", () => {
	const strip = buildTimeStrip(parseTranscript(sessionText).trace);
	assert.equal(strip.measurable, true);
	assert.equal(strip.wallMs, 500_000);
	// 60 s Bash under the default mode, 60 s helper, 20 s Bash under bypass, 265 s idle
	// plus a 60 s question, six model turns of 5 s each, and 5 s after the last turn.
	assert.deepEqual(ms(strip), { working: 30_000, tools: 20_000, helpers: 60_000, waiting_you: 325_000, tool_or_permission: 60_000, unexplained: 5_000 });
	assert.equal(strip.sentence, "Longest block: waiting on you, 5 min");
	assert.match(strip.textAlternative, /Where the time went, 8 min in all\..*waiting on you 5 min/);
});

test("blocks sum exactly to wall clock for every jsonl fixture", () => {
	const files: string[] = [];
	const walk = (dir: string) => { for (const name of readdirSync(dir)) { const p = join(dir, name); statSync(p).isDirectory() ? walk(p) : p.endsWith(".jsonl") && files.push(p); } };
	walk("fixtures");
	assert.ok(files.length >= 10);
	let measured = 0;
	for (const file of files) {
		const strip = buildTimeStrip(parseTranscript(readFileSync(file, "utf8")).trace);
		if (!strip.measurable) { assert.equal(strip.blocks.length, 0, file); continue; }
		measured++;
		assert.equal(strip.blocks.reduce((sum, b) => sum + b.ms, 0), strip.wallMs, file);
		assert.equal(strip.blocks.length, BLOCKS.length, file);
	}
	assert.ok(measured >= 3);
});

test("a session with no measurable time says so", () => {
	const one = JSON.stringify({ type: "user", sessionId: "s", uuid: "u", timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: "hi" } });
	const strip = buildTimeStrip(parseTranscript(one).trace);
	assert.equal(strip.measurable, false);
	assert.equal(strip.sentence, "No measurable time in this session.");
	assert.deepEqual(strip.blocks, []);
});

const user = (extra: Record<string, unknown>, content: unknown = "Do the thing.") => ({ type: "user", message: { role: "user", content }, ...extra });

test("only a person's own main-thread messages are human prompts", () => {
	assert.equal(isHumanPrompt(user({})), true);
	assert.equal(isHumanPrompt(user({ origin: { kind: "human" } })), true);
	assert.equal(isHumanPrompt(user({}, "<command-name>/review</command-name>")), true, "a slash command the person ran");
	assert.equal(isHumanPrompt(user({}, [{ type: "text", text: "see this" }, { type: "image", source: {} }])), true);
	assert.equal(isHumanPrompt(user({}, [{ type: "image", source: {} }])), true);
	assert.equal(isHumanPrompt(user({}, [{ type: "tool_result", tool_use_id: "x", content: "ok" }])), false, "tool result");
	assert.equal(isHumanPrompt(user({}, "<system-reminder>be brief</system-reminder>")), false, "injected reminder");
	assert.equal(isHumanPrompt(user({}, "<local-command-stdout>ok</local-command-stdout>")), false, "slash command output");
	assert.equal(isHumanPrompt(user({}, "<local-command-caveat>x</local-command-caveat>")), false);
	assert.equal(isHumanPrompt(user({}, "[Request interrupted by user]")), false);
	assert.equal(isHumanPrompt(user({ isSidechain: true, agentId: "a" })), false, "sidechain");
	assert.equal(isHumanPrompt(user({ isMeta: true })), false);
	assert.equal(isHumanPrompt(user({ isCompactSummary: true })), false);
	assert.equal(isHumanPrompt(user({ origin: { kind: "task-notification" } })), false);
	assert.equal(isHumanPrompt(user({ origin: { kind: "plugin", name: "x" } })), false);
	assert.equal(isHumanPrompt({ type: "assistant", message: { content: "hello" } }), false);
});

test("the synthetic session keeps exactly its two prompt times and mode changes", () => {
	const { trace } = parseTranscript(sessionText);
	assert.deepEqual(trace.human_prompt_times, ["2026-01-01T10:00:00.000Z", "2026-01-01T10:06:40.000Z"]);
	assert.deepEqual(trace.permission_marks?.map((m) => m.mode), ["default", "bypassPermissions"]);
});

test("Codex user messages are prompts and the approval policy is the mode", () => {
	const line = (timestamp: string, type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp, type, payload });
	const text = [
		line("2026-01-01T10:00:00.000Z", "session_meta", { id: "c1", cwd: "/x", cli_version: "1" }),
		line("2026-01-01T10:00:00.500Z", "turn_context", { model: "m", approval_policy: "on-request", sandbox_policy: { type: "workspace-write" } }),
		line("2026-01-01T10:00:01.000Z", "event_msg", { type: "user_message", message: "go" }),
		line("2026-01-01T10:00:01.000Z", "response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>x</environment_context>" }] }),
		line("2026-01-01T10:00:02.000Z", "response_item", { type: "function_call", name: "shell", call_id: "k", arguments: "{}" }),
		line("2026-01-01T10:00:12.000Z", "response_item", { type: "function_call_output", call_id: "k", output: "ok" }),
		line("2026-01-01T10:00:14.000Z", "response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }),
		line("2026-01-01T10:05:00.000Z", "event_msg", { type: "user_message", message: "again" }),
	].join("\n");
	const { trace } = parseTranscript(text);
	assert.deepEqual(trace.human_prompt_times, ["2026-01-01T10:00:01.000Z", "2026-01-01T10:05:00.000Z"]);
	const strip = buildTimeStrip(trace);
	assert.equal(strip.blocks.reduce((sum, b) => sum + b.ms, 0), strip.wallMs);
	assert.equal(ms(strip).waiting_you, 286_000);
	assert.equal(ms(strip).tool_or_permission, 10_000, "on-request may ask");
});

const toolStep = (name: string): Step => ({ step_id: "t", kind: "tool_call", started_at: "2026-01-01T10:00:10.000Z", ended_at: "2026-01-01T10:00:20.000Z", attributes: { [ATTR.TOOL_NAME]: name } });
const withModes = (...modes: string[]): Trace => ({ plumbline_version: "1", run: { run_id: "r", harness: { name: "h" }, started_at: "2026-01-01T10:00:00.000Z" }, steps: [], permission_marks: modes.map((mode, i) => ({ at: `2026-01-01T10:00:0${i}.000Z`, mode })) });

test("the tool-or-permission rule", () => {
	assert.equal(mayHavePrompted(withModes("default"), toolStep("Bash")), true);
	assert.equal(mayHavePrompted(withModes("default"), toolStep("mcp__x__y")), true);
	assert.equal(mayHavePrompted(withModes("bypassPermissions"), toolStep("Bash")), false);
	assert.equal(mayHavePrompted(withModes("plan"), toolStep("Bash")), false);
	assert.equal(mayHavePrompted(withModes("never"), toolStep("shell")), false);
	assert.equal(mayHavePrompted(withModes("acceptEdits"), toolStep("Edit")), false);
	assert.equal(mayHavePrompted(withModes("acceptEdits"), toolStep("Bash")), true);
	assert.equal(mayHavePrompted(withModes("auto"), toolStep("Bash")), true);
	assert.equal(mayHavePrompted(withModes("default"), toolStep("ToolSearch")), false, "never asks in any mode");
	assert.equal(mayHavePrompted(withModes(), toolStep("Bash")), true, "mode unknown: never guessed");
	assert.equal(mayHavePrompted(withModes("default", "bypassPermissions"), toolStep("Bash")), false, "the latest mode before the call");
});

test("a tool still running when the person types keeps its time; nothing is called waiting", () => {
	const t = (s: number) => new Date(Date.UTC(2026, 0, 1, 10, 0, s)).toISOString();
	const events = [
		{ type: "user", sessionId: "s", uuid: "u1", timestamp: t(0), permissionMode: "bypassPermissions", message: { role: "user", content: "start" } },
		{ type: "assistant", sessionId: "s", uuid: "a1", timestamp: t(2), message: { role: "assistant", model: "m", content: [{ type: "tool_use", id: "b", name: "Bash", input: {} }] } },
		{ type: "user", sessionId: "s", uuid: "u2", timestamp: t(30), permissionMode: "bypassPermissions", message: { role: "user", content: "also this" } },
		{ type: "user", sessionId: "s", uuid: "r1", timestamp: t(60), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: "ok" }] } },
	].map((e) => JSON.stringify(e)).join("\n");
	const strip = buildTimeStrip(parseTranscript(events).trace);
	assert.deepEqual(ms(strip), { working: 2_000, tools: 58_000, helpers: 0, waiting_you: 0, tool_or_permission: 0, unexplained: 0 });
});

test("mode changes count by their time, also when the file is out of order", () => {
	assert.deepEqual(modeChanges([
		{ at: "2026-01-01T10:00:05.000Z", mode: "plan" }, { at: "2026-01-01T10:00:01.000Z", mode: "default" },
		{ at: "2026-01-01T10:00:02.000Z", mode: "default" }, { at: "2026-01-01T10:00:07.000Z", mode: "plan" },
	]), [{ at: "2026-01-01T10:00:01.000Z", mode: "default" }, { at: "2026-01-01T10:00:05.000Z", mode: "plan" }]);
	const marks = withModes("default", "bypassPermissions", "default", "plan");
	for (const [second, asks] of [[0, true], [1, false], [2, true], [3, false], [9, false]] as const) {
		assert.equal(mayHavePrompted(marks, { ...toolStep("Bash"), started_at: `2026-01-01T10:00:0${second}.000Z` }), asks, `second ${second}`);
	}
});

test("a long session with a prompt before every turn adds up, also without a run id", () => {
	const turns = 6000;
	const at = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();
	const steps: Step[] = Array.from({ length: turns }, (_, i) => ({ step_id: `s${i}`, kind: "llm", started_at: at(i * 3000 + 1000), ended_at: at(i * 3000 + 1000), attributes: {} }));
	const trace: Trace = {
		plumbline_version: "1", run: { run_id: " ", harness: { name: "h" }, started_at: at(0), ended_at: at(turns * 3000) }, steps,
		human_prompt_times: steps.map((_, i) => at(i * 3000)),
	};
	assert.deepEqual(ms(buildTimeStrip(trace)), { working: turns * 1000, tools: 0, helpers: 0, waiting_you: (turns - 1) * 2000, tool_or_permission: 0, unexplained: 2000 });
});

test("plain duration words", () => {
	assert.deepEqual([850, 2_300, 12_400, 59_700, 41 * 60_000, 72 * 60_000].map(fmtSpan), ["850 ms", "2.3 s", "12 s", "1 min", "41 min", "1 h 12 min"]);
});

test("measureSession exposes a path that tiles the window", () => {
	const { analysis, path } = measureSession(parseTranscript(sessionText).trace);
	assert.ok(analysis);
	assert.equal(path[0]!.start_ns, analysis.window_ns[0]);
	assert.equal(path[path.length - 1]!.end_ns, analysis.window_ns[1]);
});
