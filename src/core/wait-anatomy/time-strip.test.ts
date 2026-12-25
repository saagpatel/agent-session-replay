import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { mainFirst, parseTranscript } from "../parse.ts";
import { isHumanPrompt } from "../parsers/claude-code.ts";
import { ATTR, type Step, type Trace, type TurnEvent } from "../types.ts";
import { BLOCKS, buildTimeStrip, fmtShare, fmtSpan, measureSession } from "./time-strip.ts";

const sessionText = readFileSync("fixtures/time-strip-session.jsonl", "utf8");
type Strip = ReturnType<typeof buildTimeStrip>;
const ms = (strip: Strip) => Object.fromEntries(strip.blocks.map((b) => [b.kind, b.ms]));
const ZERO = { working: 0, tools: 0, helpers: 0, waiting_you: 0, tool_or_permission: 0, unexplained: 0 };
const expectBlocks = (strip: Strip, want: Partial<typeof ZERO>, about: string) => {
	assert.equal(strip.measurable, true, `${about}: ${strip.sentence}`);
	assert.deepEqual(ms(strip), { ...ZERO, ...want }, about);
	assert.equal(strip.blocks.reduce((sum, b) => sum + b.ms, 0), strip.wallMs, `${about}: adds up`);
};

// Small made-up sessions. Times are seconds after 10:00; a null time means the line has none.
const T = (s: number) => new Date(Date.UTC(2026, 0, 1, 10) + s * 1000).toISOString();
let seq = 0;
const line = (at: number | null, type: string, extra: Record<string, unknown>) => ({ type, sessionId: "s", uuid: `u${seq++}`, ...(at === null ? {} : { timestamp: T(at) }), ...extra });
const say = (at: number | null, content: unknown = "go", extra: Record<string, unknown> = {}) => line(at, "user", { message: { role: "user", content }, ...extra });
const reply = (at: number | null, stop: string | null, content: unknown = [{ type: "text", text: "ok" }], extra: Record<string, unknown> = {}) => line(at, "assistant", { message: { role: "assistant", id: `m${seq}`, model: "m", stop_reason: stop, content }, ...extra });
const call = (at: number, id: string, name = "Bash", extra: Record<string, unknown> = {}) => reply(at, "tool_use", [{ type: "tool_use", id, name, input: {} }], extra);
const back = (at: number, id: string, extra: Record<string, unknown> = {}) => say(at, [{ type: "tool_result", tool_use_id: id, content: "done" }], extra);
const strip = (...events: object[]) => buildTimeStrip(parseTranscript(events.map((e) => JSON.stringify(e)).join("\n")).trace);
const END = "end_turn";
const side = { isSidechain: true, agentId: "a1" };

test("the synthetic session splits into the hand-counted blocks", () => {
	const { trace } = parseTranscript(sessionText);
	const { strip: s, analysis, path } = measureSession(trace);
	// 60 s Bash under the default mode, 60 s helper, 20 s Bash under bypass, 265 s idle
	// plus a 60 s question, six model turns of 5 s each, and 5 s after the last turn.
	expectBlocks(s, { working: 30_000, tools: 20_000, helpers: 60_000, waiting_you: 325_000, tool_or_permission: 60_000, unexplained: 5_000 }, "fixture");
	assert.equal(s.wallMs, 500_000);
	assert.equal(s.sentence, "Longest block: waiting on you, 5 min");
	assert.deepEqual(mainFirst([say(0, "x", side), say(0), say(1, "x", side), say(1)].map((e, name) => ({ name, text: JSON.stringify(e) }))).map((file) => file.name), [1, 3, 0, 2]);
	const long = { text: `${JSON.stringify(say(0, "x".repeat(200_000), side))}\n${JSON.stringify(say(1, "x", side))}` }, main = { text: JSON.stringify(say(0)) };
	assert.deepEqual(mainFirst([long, main]), [main, long], "however long its first line is");
	assert.match(s.textAlternative, /Where the time went, 8 min in all\..*waiting on you 5 min, 65\.0%/);
	assert.deepEqual([path[0]!.start_ns, path[path.length - 1]!.end_ns], analysis!.window_ns, "the path tiles the window");
	assert.deepEqual(trace.turn_events?.filter((e) => e.kind === "prompt").map((e) => e.at), ["2026-01-01T10:00:00.000Z", "2026-01-01T10:06:40.000Z"]);
	assert.deepEqual(trace.turn_events?.flatMap((e) => (e.kind === "mode" ? [e.mode] : [])), ["default", "bypassPermissions"]);
});

test("blocks sum exactly to wall clock for every jsonl fixture", () => {
	const files: string[] = [];
	const walk = (dir: string) => { for (const name of readdirSync(dir)) { const p = join(dir, name); statSync(p).isDirectory() ? walk(p) : p.endsWith(".jsonl") && files.push(p); } };
	walk("fixtures");
	let measured = 0;
	for (const file of files) {
		const s = buildTimeStrip(parseTranscript(readFileSync(file, "utf8")).trace);
		if (!s.measurable) { assert.equal(s.blocks.length, 0, file); continue; }
		measured++;
		assert.equal(s.blocks.reduce((sum, b) => sum + b.ms, 0), s.wallMs, file);
		assert.equal(s.blocks.length, BLOCKS.length, file);
	}
	assert.ok(files.length >= 10 && measured >= 3);
});

const chunk = (at: number | null, id: string, stop: string | null, type = "text") => line(at, "assistant", { message: { role: "assistant", id, stop_reason: stop, content: [type === "text" ? { type, text: "x" } : { type: "tool_use", id: `${id}-call`, name: "Bash", input: {} }] } });
const bad = (event: Record<string, unknown>) => ({ ...event, timestamp: "not a time" });
const placeholder = (at: number) => line(at, "assistant", { message: { role: "assistant", id: `p${at}`, model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text: "x" }] } });
const MACHINE: Array<[string, (at: number) => object]> = [
	["a placeholder", placeholder], ["an API error message", (at) => reply(at, "stop_sequence", undefined, { isApiErrorMessage: true })], ["a compact summary", (at) => say(at, "x", { isCompactSummary: true })],
	...["stop_hook_summary", "compact_boundary", "api_error", "turn_duration"].map((subtype): [string, (at: number) => object] => [subtype, (at) => line(at, "system", { subtype, durationMs: 300_000 })]),
];
const REMINDER = "<system-reminder>x</system-reminder>\n", human = { origin: { kind: "human" } };
const SHELL = "<bash-input>ls</bash-input><bash-stdout>x</bash-stdout><bash-stderr></bash-stderr>";
const retry = (at: number, retryInMs: unknown) => line(at, "system", { subtype: "api_error", retryInMs });
const oldCaveat = (at: number, extra: Record<string, unknown> = { isMeta: true }) => say(at, "Caveat: The messages below were generated by the user while running local commands.", extra);
const once = reply(10, END), typedOnce = say(0, "go", { permissionMode: "default" });
type Session = [string, object[], Partial<typeof ZERO>];
const SESSIONS: Session[] = [
	["a wait starts at the end of a turn and ends at the next prompt", [say(0), reply(10, END), say(70), reply(75, END)], { working: 15_000, waiting_you: 60_000 }],
	["two prompts in a row are no wait", [say(0), say(60), reply(65, END)], { working: 5_000, unexplained: 60_000 }],
	["a second prompt after a turn end is no second wait", [say(0), reply(10, END), say(70), say(130), reply(135, END)], { working: 15_000, waiting_you: 60_000, unexplained: 60_000 }],
	["a model message after the end, with no input, spoils the wait", [say(0), reply(10, END), reply(50, "tool_use"), say(70), reply(75, END)], { working: 15_000, unexplained: 60_000 }],
	["a helper's activity does not spoil the wait, and keeps its own time", [say(0), reply(10, END), say(20, "x", side), reply(30, END, undefined, side), say(70), reply(75, END)], { working: 15_000, helpers: 10_000, waiting_you: 50_000 }],
	["a message typed in the middle of a turn is no wait", [say(0), reply(2, "tool_use"), say(30), reply(35, END)], { working: 7_000, unexplained: 28_000 }],
	["a tool without a result does not become a wait", [say(0), call(2, "b"), say(50), reply(55, END)], { working: 7_000, unexplained: 48_000 }],
	["an interrupt starts the wait at the interrupt", [say(0, "go", { permissionMode: "default" }), call(2, "b"), back(20, "b"), say(21, "[Request interrupted by user for tool use]"), say(100), reply(105, END)], { working: 7_000, tool_or_permission: 18_000, unexplained: 1_000, waiting_you: 79_000 }],
	["a reply at exactly the prompt's time does not reach back over the wait", [say(0), reply(10, END), say(70), reply(70, END)], { working: 10_000, waiting_you: 60_000 }],
	["a reply without a time of its own makes no working time", [say(0), reply(10, END), say(70), reply(null, END)], { working: 10_000, waiting_you: 60_000 }],
	["a repeated line with the same uuid counts once", (() => { const c = call(2, "b"); return [say(0), c, c, back(12, "b"), reply(13, END)]; })(), { working: 3_000, tool_or_permission: 10_000 }],
	["a model message with no input before it is no work", [say(0), reply(10, END), reply(3600, END)], { working: 10_000, unexplained: 3_590_000 }],
	["a background notice leaves the quiet before it unexplained", [say(0), reply(10, END), say(3600, "<task-notification>x</task-notification>", { origin: { kind: "task-notification" } }), reply(3605, END)], { working: 15_000, unexplained: 3_590_000 }],
	["local commands neither reset nor split a wait", [say(0), reply(10, END), say(70, "<command-name>/model</command-name>"), say(71, "<local-command-stdout>ok</local-command-stdout>"), say(100, "<bash-input>ls</bash-input>"), say(101, "<bash-stdout>x</bash-stdout>"), say(130), reply(135, END)], { working: 15_000, waiting_you: 120_000 }],
	["a local shell line or a reminder is no input that starts work", [say(0), reply(10, END), say(1000, "<bash-input>ls</bash-input>"), say(2000, "<system-reminder>x</system-reminder>", { isMeta: true }), reply(3600, END)], { working: 10_000, unexplained: 3_590_000 }],
	["the turn ends with the last line of a message", [say(0), line(10, "assistant", { message: { role: "assistant", id: "M", content: [{ type: "thinking", thinking: "x" }], stop_reason: END } }), line(12, "assistant", { message: { role: "assistant", id: "M", content: [{ type: "text", text: "ok" }], stop_reason: END } }), say(70), reply(75, END)], { working: 17_000, waiting_you: 58_000 }],
	["a tool with no time of its own is left out", [say(0, "go", { permissionMode: "default" }), reply(10, "tool_use"), call(null as unknown as number, "b"), back(20, "b"), reply(21, END)], { working: 11_000, unexplained: 10_000 }],
	["a standalone permission-mode event sets the mode", [say(0), line(1, "permission-mode", { permissionMode: "bypassPermissions" }), call(2, "b"), back(12, "b"), reply(13, END)], { working: 3_000, tools: 10_000 }],
	["a helper's mode does not leak into the main thread", [say(0, "go", { permissionMode: "default" }), say(1, "x", { ...side, permissionMode: "bypassPermissions" }), call(2, "b"), back(12, "b"), reply(13, END)], { working: 3_000, tool_or_permission: 10_000 }],
	["a helper continued later is not running in between", [say(0, "go", { permissionMode: "bypassPermissions" }), call(2, "ag", "Agent"), say(3, "do it", side), reply(8, END, undefined, side), back(10, "ag", { toolUseResult: { agentId: "a1", status: "completed" } }), reply(11, END), say(510, "more", side), reply(520, END, undefined, side)], { working: 3_000, helpers: 18_000, unexplained: 499_000 }],
	["an unanswered call and a later message: nothing in between is work", [say(0), call(1, "b"), reply(3601, END)], { working: 1_000, unexplained: 3_600_000 }],
	["two outputs with no input at all are no work", [reply(0, null), reply(3600, END)], { unexplained: 3_600_000 }],
	["the lines of one message are one response, also around a call and a result", [say(0, "go", { permissionMode: "dontAsk" }), chunk(2, "M", null), chunk(5, "M", "tool_use", "call"), back(8, "M-call"), chunk(9, "M", null), chunk(10, "M", null), say(60)], { working: 7_000, tools: 3_000, unexplained: 50_000 }],
	["a message that no input started stays no work on its later lines", [say(0), chunk(1, "M", null), chunk(3600, "N", null), chunk(3700, "N", null)], { working: 1_000, unexplained: 3_699_000 }],
	["a prompt without a time is no boundary", [say(0), reply(10, END), say(null), say(70), reply(75, END)], { working: 15_000, waiting_you: 60_000 }],
	["an end without a time starts no wait", [say(0), reply(10, "tool_use"), reply(null, END), say(70)], { working: 10_000, unexplained: 60_000 }],
	["a prompt, reply and end in one millisecond still start a wait", [say(0), reply(1, null), say(2), reply(2, END), say(3602), reply(3603, END)], { working: 2_000, waiting_you: 3_600_000, unexplained: 1_000 }],
	["a prompt in the millisecond of the end before it still starts work", [say(0), reply(10, END), say(10), reply(20, END)], { working: 20_000 }],
	["a sidechain end without an id is not the main thread's end", [say(0), reply(1, "tool_use"), reply(2, END, undefined, { isSidechain: true }), say(3602), reply(3603, END)], { working: 2_000, unexplained: 3_601_000 }],
	["a sidechain call without an id is a helper's", [say(0), say(1, "x", { isSidechain: true }), call(2, "h", "Bash", { isSidechain: true }), back(12, "h", { isSidechain: true })], { helpers: 11_000, unexplained: 1_000 }],
	["a line with an unreadable time does not replace the end of its message", [say(0), chunk(1, "M", END), bad(chunk(1, "M", END)), say(3601), reply(3602, END)], { working: 2_000, waiting_you: 3_600_000 }],
	["a result with an unreadable time does not replace a readable one", [say(0, "go", { permissionMode: "dontAsk" }), call(1, "b"), back(11, "b"), bad(back(11, "b")), reply(12, END)], { working: 2_000, tools: 10_000 }],
	["a mode line after a call does not reach back to it", [say(0, "go", { permissionMode: "default" }), call(1, "b"), line(null, "permission-mode", { permissionMode: "bypassPermissions" }), back(11, "b"), call(12, "c"), back(22, "c")], { working: 2_000, tool_or_permission: 10_000, tools: 10_000 }],
	["a reminder between the end and the prompt is context, not an input", [say(0), reply(10, END), say(11, "<system-reminder>x</system-reminder>"), say(70), reply(75, END)], { working: 15_000, waiting_you: 60_000 }],
	["a notice between the end and the prompt is another input", [say(0), reply(10, END), say(20, "<task-notification>x</task-notification>"), say(70), reply(75, END)], { working: 15_000, unexplained: 60_000 }],
	["a late line of the last message moves the end, a late line after an interrupt is no work", [say(0), chunk(1, "M", END), chunk(3, "M", null), say(10), chunk(11, "N", null), say(12, "[Request interrupted by user]"), chunk(20, "N", null), say(30)], { working: 4_000, waiting_you: 17_000, unexplained: 9_000 }],
	...MACHINE.flatMap(([name, made]): Session[] => [
		[`${name} after the turn end: the wait starts there`, [say(0), reply(10, END), made(310), say(320), reply(325, END)], { working: 15_000, waiting_you: 10_000, unexplained: 300_000 }],
		[`${name} after an input: the time before it is no work`, [say(0), made(3600), reply(3605, END)], { working: 5_000, unexplained: 3_600_000 }],
	]),
	["a killed session, a placeholder on resume and a new prompt", [say(0), placeholder(3600), say(3610), reply(3615, END)], { working: 5_000, unexplained: 3_610_000 }],
	["a failed request that opens a file is no input", [line(0, "system", { subtype: "api_error" }), reply(60, END)], { unexplained: 60_000 }],
	["machine time in the middle of a response is no work", [say(0), chunk(10, "M", null), line(20, "system", { subtype: "api_error" }), chunk(3600, "M", null)], { working: 10_000, unexplained: 3_590_000 }],
	["any other system line leaves the wait alone", [say(0), reply(10, END), line(310, "system", { subtype: "away_summary" }), say(320), reply(325, END)], { working: 15_000, waiting_you: 310_000 }],
	["stop hook feedback is an input that the model answers", [say(0), reply(10, END), say(20, "Stop hook feedback: x", { isMeta: true }), reply(30, END)], { working: 20_000, unexplained: 10_000 }],
	...["<teammate-message teammate_id=\"x\">", "<ci-monitor-event>"].map((text): Session => [`${text} ends the wait and is no prompt`, [say(0), reply(10, END), say(60, text), say(70), reply(75, END)], { working: 15_000, unexplained: 60_000 }]),
	["a line repeated after the next prompt is not a second output", [say(0), once, say(10), once, reply(20, END)], { working: 20_000 }],
	["a repeated line does not bring its mode back", [typedOnce, line(null, "permission-mode", { permissionMode: "bypassPermissions" }), typedOnce, call(1, "b"), back(11, "b")], { working: 1_000, tools: 10_000 }],
	["of two copies of a line the one with a time counts", [say(0), bad(once), once, say(70), reply(75, END)], { working: 15_000, waiting_you: 60_000 }],
	["a person's message behind reminders ends the wait", [say(0), reply(10, END), say(70, [{ type: "text", text: REMINDER }, { type: "text", text: `${REMINDER}go on` }], human), reply(75, END)], { working: 15_000, waiting_you: 60_000 }],
	["a shell line behind a reminder is still a local command", [say(0), reply(10, END), say(30, `${REMINDER}<bash-input>ls</bash-input>`, human), say(70), reply(75, END)], { working: 15_000, waiting_you: 60_000 }],
	["a shell line behind a reminder starts no work", [say(0), reply(10, END), say(1000, `${REMINDER}<bash-input>ls</bash-input>`, human), reply(3600, END)], { working: 10_000, unexplained: 3_590_000 }],
	["a shell line with its output, sent by a person, ends the wait and starts work", [say(0), reply(10, END), say(610, SHELL, human), reply(640, END)], { working: 40_000, waiting_you: 600_000 }],
	["so does one that failed, behind a reminder", [say(0), reply(10, END), say(610, `${REMINDER}<bash-input>ls\nx</bash-input>\n<bash-stderr>no</bash-stderr>`, human), reply(640, END)], { working: 40_000, waiting_you: 600_000 }],
	["the same line as a meta line stays a local command", [say(0), reply(10, END), say(610, SHELL, { ...human, isMeta: true }), say(700), reply(705, END)], { working: 15_000, waiting_you: 690_000 }],
	["the same line without a sender stays a local command", [say(0), reply(10, END), say(610, SHELL), reply(640, END)], { working: 10_000, unexplained: 630_000 }],
	["a meta line behind a reminder is context", [say(0), reply(10, END), say(30, `${REMINDER}go`, { ...human, isMeta: true }), say(70), reply(75, END)], { working: 15_000, waiting_you: 60_000 }],
	["a local command behind a reminder does not end the wait", [say(0), reply(10, END), say(30, `${REMINDER}<command-name>/model</command-name>`, human), say(30, "<local-command-stdout>ok</local-command-stdout>"), say(70), reply(75, END)], { working: 15_000, waiting_you: 60_000 }],
	["after a failed request work starts when the delay is over", [say(0), retry(10, 20_000), reply(35, END)], { working: 5_000, unexplained: 30_000 }],
	["a prompt within the delay is no wait, and work starts when the delay is over", [say(0), reply(10, END), retry(20, 60_000), line(22, "permission-mode", { permissionMode: "plan" }), say(40), reply(85, END)], { working: 15_000, unexplained: 70_000 }],
	["a second prompt within the delay starts no work", [say(0), retry(10, 60_000), say(20), reply(80, END), say(90), reply(95, END)], { working: 15_000, waiting_you: 10_000, unexplained: 70_000 }],
	["an interrupt ends the delay: the next turn works", [say(0), retry(10, 60_000), say(20, "[Request interrupted by user]"), say(30), reply(65, END)], { working: 35_000, waiting_you: 10_000, unexplained: 20_000 }],
	["an interrupt ends the delay: the wait starts at the line after it", [say(0), retry(10, 60_000), say(20, "[Request interrupted by user]"), line(21, "system", { subtype: "turn_duration" }), say(60), reply(65, END)], { working: 5_000, waiting_you: 39_000, unexplained: 21_000 }],
	["of two delays the later end counts", [say(0), retry(10, 60_000), retry(12, 5_000), reply(80, END)], { working: 10_000, unexplained: 70_000 }],
	["an endless delay leaves the later turns alone", [say(0), retry(10, 1e308), reply(20, END), say(30), reply(35, END)], { working: 5_000, waiting_you: 10_000, unexplained: 20_000 }],
	["an output within the delay makes no working time", [say(0), retry(10, 60_000), reply(20, "tool_use"), back(20, "none"), reply(25, END)], { working: 5_000, unexplained: 20_000 }],
	["a wait after a failed request starts when the delay is over", [say(0), reply(10, END), retry(20, 5_000), say(70), reply(75, END)], { working: 15_000, waiting_you: 45_000, unexplained: 15_000 }],
	...[-5_000, "20000", null].map((delay): Session => [`a delay of ${JSON.stringify(delay)} counts as none`, [say(0), retry(10, delay), reply(35, END)], { working: 25_000, unexplained: 10_000 }]),
	...[oldCaveat(20), say(20, "<local-command-caveat>x</local-command-caveat>", { isMeta: true })].map((caveat, tagged): Session => [`${tagged ? "a" : "an older"} caveat line and its local command leave the wait alone`, [say(0), reply(10, END), say(20, "<command-name>/model</command-name>"), caveat, say(20, "<local-command-stdout>ok</local-command-stdout>"), say(70), reply(75, END)], { working: 15_000, waiting_you: 60_000 }]),
	["an older caveat line starts no work", [say(0), reply(10, END), oldCaveat(1000), reply(3600, END)], { working: 10_000, unexplained: 3_590_000 }],
	["a person may open with the same words", [say(0), reply(10, END), oldCaveat(70, {}), reply(75, END)], { working: 15_000, waiting_you: 60_000 }],
	...["timed first", "timed last"].map((order): Session => {
		const copies = [call(2, "b"), { ...call(2, "b"), timestamp: undefined }];
		return [`a copy of a call without a time does not take its result, ${order}`, [say(0, "go", { permissionMode: "dontAsk" }), ...(order === "timed first" ? copies : copies.reverse()), back(12, "b"), reply(13, END)], { working: 3_000, tools: 10_000 }];
	}),
	["a local command that fails is no prompt", [say(0), reply(10, END), say(70, "<command-name>/model</command-name>"), say(71, "<local-command-stderr>x</local-command-stderr>"), say(130), reply(135, END)], { working: 15_000, waiting_you: 120_000 }],
	...["end_turn", "stop_sequence", "max_tokens", "refusal"].map((reason): Session => [`stop reason ${reason} ends the turn`, [say(0), reply(10, reason), say(70), reply(75, END)], { working: 15_000, waiting_you: 60_000 }]),
	...["tool_use", "pause_turn", null].map((reason): Session => [`stop reason ${reason} does not end the turn`, [say(0), reply(10, reason), say(70), reply(75, END)], { working: 15_000, unexplained: 60_000 }]),
];
for (const [name, events, want] of SESSIONS) test(name, () => expectBlocks(strip(...events), want, name));

test("a call that only appears without a time still gets its result", () => {
	const { trace } = parseTranscript([say(0), { ...call(2, "b"), timestamp: undefined }, back(12, "b")].map((e) => JSON.stringify(e)).join("\n"));
	assert.equal(trace.steps.find((step) => step.step_id === "b")?.ended_at, T(12));
});

test("a reply without a time is named in the note, and a tie names both blocks", () => {
	assert.deepEqual(strip(say(0), line(null, "permission-mode", { permissionMode: "plan" }), reply(10, END)).caveats, [], "a mode line never has a time and is not counted");
	assert.match(strip(say(0), reply(10, END), say(70), reply(null, END)).caveats.join(" "), /^1 line without a time of its own is left out/);
	assert.match(strip(say(0), reply(10, "tool_use"), call(null as unknown as number, "b"), back(20, "b"), reply(21, END), say(null)).caveats.join(" "), /2 lines without a time of their own are left out/);
	assert.equal(strip(say(0), reply(10, END), say(20), reply(20, END)).sentence, "Longest blocks, tied: working and waiting on you, 10 s each");
});

// Each row: mode in force, tool, the block its 10 s fall into.
const MODES: Array<[string | undefined, string, keyof typeof ZERO]> = [
	["default", "Bash", "tool_or_permission"], ["plan", "Bash", "tool_or_permission"], ["auto", "Bash", "tool_or_permission"], ["default", "mcp__x__y", "tool_or_permission"],
	["bypassPermissions", "Bash", "tools"], ["dontAsk", "Bash", "tools"], ["default", "ToolSearch", "tools"],
	["acceptEdits", "Edit", "tools"], ["acceptEdits", "Write", "tools"], ["acceptEdits", "MultiEdit", "tools"], ["acceptEdits", "NotebookEdit", "tools"], ["acceptEdits", "Bash", "tool_or_permission"],
	["default", "AskUserQuestion", "waiting_you"], ["default", "ExitPlanMode", "waiting_you"], ["bypassPermissions", "ExitPlanMode", "waiting_you"], ["default", "request_user_input", "waiting_you"],
	[undefined, "Bash", "tool_or_permission"],
];
test("the tool-or-permission rule, by mode and tool", () => {
	for (const [mode, tool, block] of MODES) {
		const s = strip(say(0, "go", mode ? { permissionMode: mode } : {}), call(1, "b", tool), back(11, "b"), reply(12, END));
		expectBlocks(s, { working: 2_000, [block]: 10_000 }, `${mode} ${tool}`);
		assert.equal(s.caveats.some((c) => /does not say which permission mode/.test(c)), mode === undefined && block === "tool_or_permission", `${mode} ${tool} note`);
	}
});

const cx = (at: number | string, type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: typeof at === "number" ? T(at) : at, type, payload });
const shell = (at: number, id: string, name = "shell") => cx(at, "response_item", { type: "function_call", name, call_id: id, arguments: "{}" });
const output = (at: number, id: string) => cx(at, "response_item", { type: "function_call_output", call_id: id, output: "ok" });
const typed = (at: number, text: string) => cx(at, "response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] });
const said = (at: number) => cx(at, "response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] });
const msg = (at: number | string, type: string) => cx(at, "event_msg", { type, message: "go" });
const policy = (at: number, approval_policy: unknown) => cx(at, "turn_context", { model: "m", approval_policy });
const codex = (...lines: string[]) => buildTimeStrip(parseTranscript([cx(0, "session_meta", { id: "c1", cwd: "/x", cli_version: "1" }), ...lines].join("\n")).trace);
const twoTurns = (second: unknown) => [policy(0, "on-request"), msg(1, "user_message"), shell(4, "k1"), output(14, "k1"), said(16), msg(17, "task_complete"), policy(77, second), msg(77, "user_message"), shell(80, "k2"), output(90, "k2"), msg(91, "task_complete")];

test("Codex: every block, model time before a call, and a policy change between turns", () => {
	expectBlocks(codex(...twoTurns("never")), { working: 8_000, tools: 10_000, waiting_you: 60_000, tool_or_permission: 10_000, unexplained: 3_000 }, "never");
	// A policy that is not a word is unknown. It is not the policy before it.
	const unknown = codex(...twoTurns({ granular: {} }));
	expectBlocks(unknown, { working: 8_000, waiting_you: 60_000, tool_or_permission: 20_000, unexplained: 3_000 }, "object policy");
	assert.equal(unknown.caveats.length, 1);
	expectBlocks(codex(msg(1, "user_message"), shell(4, "k", "request_user_input"), output(44, "k"), said(46)), { working: 5_000, waiting_you: 40_000, unexplained: 1_000 }, "asks a person");
	expectBlocks(codex(msg(1, "task_started"), said(5), msg(6, "task_complete")), { working: 4_000, unexplained: 2_000 }, "a turn with no user message still starts from its start");
});

test("Codex: a prompt that is only a user message ends a wait, and added context does not", () => {
	const next = (...lines: string[]) => codex(msg(1, "task_started"), said(5), msg(6, "task_complete"), ...lines, said(70), msg(70, "task_complete"));
	const waited = { working: 8_000, waiting_you: 60_000, unexplained: 2_000 };
	for (const text of ["go on", "<b>bold</b> is wrong here?", "<send_user_message_question_reply>yes"]) expectBlocks(next(msg(66, "task_started"), typed(66, text)), waited, text);
	for (const text of ["<environment_context>\n", "# AGENTS.md instructions", "<turn_aborted>"]) {
		expectBlocks(next(msg(66, "task_started"), typed(66, text)), { working: 8_000, unexplained: 62_000 }, text);
	}
	expectBlocks(next(typed(66, "go on"), msg(66, "user_message")), waited, "both records of one prompt");
	expectBlocks(codex(typed(0, "go"), said(10), typed(100, "<environment_context>\n"), said(105)), { working: 15_000, unexplained: 90_000 }, "added context starts new work");
});

test("Codex: a last line before the final prompt, or with no readable time, keeps the strip; a line without a time is counted", () => {
	assert.match(codex(typed(0, "go"), said(2), untimed(msg(2, "task_complete"))).caveats.join(" "), /1 line without a time of its own is left out/);
	for (const last of [2, "not a time"]) {
		expectBlocks(codex(msg(1, "user_message"), said(5), msg(6, "task_complete"), msg(66, "user_message"), msg(last, "token_count")), { working: 4_000, waiting_you: 60_000, unexplained: 2_000 }, `last line ${last}`);
	}
});

const untimed = (text: string) => JSON.stringify({ ...JSON.parse(text), timestamp: undefined });
const begin = (at: number, turn_attribution?: object) => cx(at, "event_msg", { type: "task_started", turn_attribution });
const first = [typed(0, "go"), said(1), msg(1, "task_complete")];
type Row = [string, string[], Partial<typeof ZERO>];
const CODEX: Row[] = [
	["an aborted turn starts a wait, like a completed one", [msg(1, "user_message"), said(5), msg(6, "turn_aborted"), msg(66, "user_message"), said(70)], { working: 8_000, waiting_you: 60_000, unexplained: 2_000 }],
	["a background turn ends the wait before the person types", [...first, begin(3600), typed(3600, "<subagent_notification>x"), typed(3620, "stop"), said(3621)], { working: 2_000, unexplained: 3_619_000 }],
	["a message from another agent is an input", [...first, begin(3600), cx(3600, "response_item", { type: "agent_message" }), typed(3620, "stop"), said(3621)], { working: 2_000, unexplained: 3_619_000 }],
	["a turn that names its parent was not started by a person", [...first, begin(3600, { parent_turn_id: "p" }), typed(3620, "stop"), said(3621)], { working: 2_000, unexplained: 3_619_000 }],
	...["automation_scheduled", "app_tool_send"].map((turn_trigger): Row => [`a turn started by ${turn_trigger} was not started by a person`, [...first, begin(3600, { turn_trigger }), typed(3620, "stop"), said(3621)], { working: 2_000, unexplained: 3_619_000 }]),
	...["<subagent_notification>", "<user_shell_command>", "<external_codex_apps_x>"].map((text): Row => [`${text} is an input`, [...first, typed(30, text), typed(61, "on"), said(62)], { working: 2_000, unexplained: 60_000 }]),
	...["<environment_context>", "<user_instructions>", "<turn_aborted>", "# AGENTS.md instructions"].map((text): Row => [`${text} is context`, [...first, begin(30), typed(30, text), typed(61, "on"), said(62)], { working: 2_000, waiting_you: 60_000 }]),
	["a turn without output ends, and a later message is no work", [begin(0), msg(1, "task_complete"), said(3600)], { unexplained: 3_600_000 }],
	["a web search is part of its response", [typed(0, "go"), cx(1, "response_item", { type: "web_search_call" }), said(4)], { working: 4_000 }],
	["a line with an earlier time starts the session", [typed(0, "go"), said(1), msg(-5, "token_count")], { working: 1_000, unexplained: 5_000 }],
	["a second turn opening before the prompt: the first was not the prompt's", [...first, begin(3600), typed(3600, "<environment_context>"), policy(3600, "never"), begin(3610), typed(3620, "stop"), said(3621)], { working: 2_000, unexplained: 3_619_000 }],
	["the prompt's own turn opening, with added context, keeps the wait", [...first, begin(3600, { turn_trigger: "composer", parent_turn_id: null }), typed(3600, "<environment_context>x"), typed(3601, "on"), said(3602)], { working: 2_000, waiting_you: 3_600_000 }],
	["a person may start with a tag of their own", [...first, begin(61), typed(61, "<my_component> renders twice. Fix it."), said(62)], { working: 2_000, waiting_you: 60_000 }],
	["a user_message event is a person's, and then a plain message proves nothing", [msg(0, "user_message"), said(1), msg(1, "task_complete"), typed(30, "<some_new_context>"), typed(61, "on"), msg(61, "user_message"), said(62)], { working: 2_000, waiting_you: 60_000 }],
	["an end without a time starts no wait", [typed(0, "go"), said(2), untimed(msg(2, "task_complete")), typed(3602, "on"), said(3603)], { working: 3_000, unexplained: 3_600_000 }],
	["a call without a time is no tool time", [typed(0, "go"), said(1), untimed(shell(1, "k")), output(100, "k"), said(101)], { working: 2_000, unexplained: 99_000 }],
	["a result without a time ends no call", [typed(0, "go"), shell(1, "k"), msg(50, "token_count"), untimed(output(1, "k")), said(100)], { working: 1_000, unexplained: 99_000 }],
	...["function_call", "custom_tool_call", "local_shell_call"].map((type): Row => {
		const made = cx(2, "response_item", { type, name: "shell", id: "i", call_id: "k", arguments: "{}" });
		const result = cx(62, "response_item", { type: `${type}_output`, ...(type === "local_shell_call" ? { id: "i" } : { call_id: "k" }), output: "ok" });
		return [`a copy of a ${type} without a time does not take its result`, [policy(0, "never"), typed(0, "go"), made, untimed(made), result, said(63)], { working: 3_000, tools: 60_000 }];
	}),
	["a compaction after an input: the time before it is no work", [typed(0, "go"), cx(3600, "compacted", {}), said(3605)], { working: 5_000, unexplained: 3_600_000 }],
	["a compaction that only the event names is no work either", [typed(0, "go"), cx(3600, "event_msg", { type: "context_compacted" }), said(3605)], { working: 5_000, unexplained: 3_600_000 }],
	["a compaction after the turn end: the wait starts there", [...first, cx(301, "compacted", {}), typed(311, "on"), said(312)], { working: 2_000, waiting_you: 10_000, unexplained: 300_000 }],
	["a call repeated after its result keeps its time", [policy(0, "never"), typed(0, "go"), shell(2, "k"), output(62, "k"), shell(2, "k"), said(63)], { working: 3_000, tools: 60_000 }],
	["a message and its call are one response; a message after a call, a message or a usage record is another", [typed(0, "go"), said(1), shell(3, "k"), said(50), typed(60, "on"), said(61), said(100), typed(110, "on"), said(111), msg(111, "token_count"), shell(150, "l"), typed(160, "on"), said(161), cx(161, "token_usage_record", {}), shell(200, "m"), typed(210, "on"), shell(211, "p"), shell(240, "q")], { working: 7_000, unexplained: 233_000 }],
	["an unreadable time does not erase a change of policy", [policy(0, "never"), typed(0, "go"), cx("not a time", "turn_context", { approval_policy: "on-request" }), policy(1, "on-request"), shell(2, "k"), output(12, "k")], { working: 2_000, tool_or_permission: 10_000 }],
];
for (const [name, lines, want] of CODEX) test(`Codex: ${name}`, () => expectBlocks(codex(...lines), want, name));

test("a session with no measurable time, or of more than 104 days, says so", () => {
	const none = strip(say(0));
	assert.deepEqual([none.measurable, none.sentence, none.blocks], [false, "No measurable time in this session.", []]);
	const day = 86_400;
	const s = strip(say(0), reply(10, END), say(105 * day), reply(105 * day + 5, END));
	assert.equal(s.measurable, false);
	assert.match(s.sentence, /more than 104 days/);
	assert.doesNotMatch(s.sentence, /integer|precision/);
});

type Mark = { at: string; mode: string | null };
const call10 = (marks: Mark[], second = 5): Trace => ({
	plumbline_version: "1", run: { run_id: "r", harness: { name: "h" }, started_at: T(0), ended_at: T(60) },
	turn_events: [...marks.map((mark): TurnEvent => ({ ...mark, kind: "mode" })), { at: T(second), kind: "output", step: "t" }],
	steps: [{ step_id: "t", kind: "tool_call", started_at: T(second), ended_at: T(second + 10), attributes: { [ATTR.TOOL_NAME]: "Bash" } } as Step],
});
test("a mode mark with an impossible time is ignored and the rest still count", () => {
	const marks: Mark[] = [{ at: T(0), mode: "default" }, { at: "garbage", mode: "plan" }, { at: T(1), mode: "bypassPermissions" }];
	assert.equal(ms(buildTimeStrip(call10(marks))).tools, 10_000);
	assert.equal(ms(buildTimeStrip(call10([marks[2]!, marks[0]!]))).tools, 10_000, "marks given out of order");
	assert.equal(ms(buildTimeStrip(call10([...marks.slice(0, 2), { at: T(1), mode: null }]))).tool_or_permission, 10_000, "mode unknown");
	const outOfOrder = [10, 0, 30, 20].map((s) => ({ at: T(s), mode: s % 20 ? "bypassPermissions" : "default" }));
	for (const [second, tools] of [[5, 0], [15, 10_000], [25, 0], [35, 10_000]] as const) assert.equal(ms(buildTimeStrip(call10(outOfOrder, second))).tools, tools, `second ${second}`);
});

test("moments with an impossible time are ignored; shares and durations read the same everywhere", () => {
	const trace: Trace = { plumbline_version: "1", run: { run_id: "r", harness: { name: "h" }, started_at: T(0), ended_at: T(30) }, steps: [], turn_events: [
		{ at: T(0), kind: "prompt" }, { at: T(5), kind: "end" }, { at: "garbage", kind: "end" }, { at: T(20), kind: "end" }, { at: "garbage", kind: "prompt" }, { at: T(30), kind: "prompt" }] };
	expectBlocks(buildTimeStrip(trace), { waiting_you: 10_000, unexplained: 20_000 }, "garbage times");
	assert.deepEqual([0, 0.0004, 0.5].map(fmtShare), ["0%", "<0.1%", "50.0%"]);
	assert.deepEqual([0, 850, 2_300, 12_400, 59_700, 41 * 60_000, 72 * 60_000].map(fmtSpan), ["0 s", "850 ms", "2.3 s", "12 s", "1 min", "41 min", "1 h 12 min"]);
});

const user = (extra: Record<string, unknown>, content: unknown = "Do the thing.") => ({ type: "user", message: { role: "user", content }, ...extra });
test("only a person's own main-thread messages are human prompts", () => {
	for (const yes of [user({}), user({ origin: { kind: "human" } }), user({}, "<command-name>/review</command-name>"), user({}, "Caveat: my own words"), user(human, `${REMINDER}${REMINDER}go`), user(human, SHELL),
		user({}, [{ type: "text", text: "see this" }, { type: "image", source: {} }]), user({}, [{ type: "image", source: {} }])]) assert.equal(isHumanPrompt(yes), true, JSON.stringify(yes));
	const texts = ["<system-reminder>be brief</system-reminder>", "<local-command-stdout>ok</local-command-stdout>", "<local-command-caveat>x</local-command-caveat>", "<bash-stdout>x</bash-stdout>",
		"<bash-input>ls</bash-input>", "<teammate-message id=\"1\">x", "<ci-monitor-event>x", "<task-notification>done</task-notification>", "<user-prompt-submit-hook>x</user-prompt-submit-hook>", "[Request interrupted by user]"];
	for (const text of texts) assert.equal(isHumanPrompt(user({}, text)), false, text);
	for (const no of [user({}, SHELL), user({ ...human, isMeta: true }, SHELL), user({ ...human, isSidechain: true }, SHELL), user({ origin: { kind: "task-notification" } }, SHELL), user(human, "<bash-input>ls</bash-input>"), user(human, "<bash-stdout>x</bash-stdout>"), user(human, "<bash-input>ls <bash-stdout>"), user({}, [{ type: "tool_result", tool_use_id: "x", content: "ok" }]), user({ isSidechain: true, agentId: "a" }), user({ isMeta: true }), user({ isMeta: true }, "Caveat: x"), user(human, REMINDER), user({}, `${REMINDER}go`), user({ ...human, isMeta: true }, `${REMINDER}go`), user(human, "<system-reminder>go"), user({ origin: { kind: "task-notification" } }, `${REMINDER}go`),
		user({ isCompactSummary: true }), user({ origin: { kind: "task-notification" } }), user({ origin: { kind: "plugin", name: "x" } }), { type: "assistant", message: { content: "hello" } }]) assert.equal(isHumanPrompt(no), false, JSON.stringify(no));
});

test("a long session adds up and stays fast: 150,000 events, no run id", () => {
	const turns = 50_000;
	const at = (n: number) => new Date(Date.UTC(2026, 0, 1) + n).toISOString();
	const steps: Step[] = Array.from({ length: turns }, (_, i) => ({ step_id: `s${i}`, kind: "llm", started_at: at(i * 3000 + 1000), ended_at: at(i * 3000 + 1000), attributes: {} }));
	const events = steps.flatMap((_, i) => [{ at: at(i * 3000), kind: "prompt" as const }, { at: at(i * 3000 + 1000), kind: "output" as const }, { at: at(i * 3000 + 1000), kind: "end" as const }]);
	const trace: Trace = { plumbline_version: "1", run: { run_id: " ", harness: { name: "h" }, started_at: at(0), ended_at: at(turns * 3000) }, steps, turn_events: events };
	const began = process.cpuUsage(); // processor time, so a busy machine does not fail the test
	const s = buildTimeStrip(trace);
	const used = process.cpuUsage(began);
	assert.ok((used.user + used.system) / 1000 < 2000, "under two seconds");
	expectBlocks(s, { working: turns * 1000, waiting_you: (turns - 1) * 2000, unexplained: 2000 }, "long");
});
