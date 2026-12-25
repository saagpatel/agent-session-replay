import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTranscript } from "../parse.ts";
import { traces, version, wrapped } from "./compare.ts";
import { sessionEdits, type SessionEdit } from "./edits.ts";
import { judgeEdits, summarize, summaryLine, type PlacedEdit, type Project } from "./verdict.ts";

const edit = (number: number, after: string, before = "", file = "/work/app/src/a.ts"): SessionEdit => {
	const lines = (from: string, not: string) => from.split("\n").map((l) => l.replace(/\s+/g, "")).filter((l) => l.length >= 8 && !not.replace(/\s+/g, "").split("\n").includes(l));
	const copies = [...lines(after, before).map((l) => [l, 1] as [string, number]), ...lines(before, after).map((l) => [l, -1] as [string, number])];
	return { stepId: `s${number}`, number, at: `2026-06-20T10:0${number}:00.000Z`, file, added: lines(after, before), removed: lines(before, after), copies, whole: null, answered: true };
};
const write = (number: number, content: string): SessionEdit => ({ ...edit(number, content), whole: content.replace(/\s+/g, "") });
type Content = string | null | undefined;
/** One file on the default branch: before the session, then each later version, oldest first. Undefined could not be read. */
function project(before: Content, ...later: Content[]): Project {
	const refs = later.map((_, i) => `v${i}`).reverse();
	return { snapshot: { read: (ref) => (ref === "before" ? before : later[Number(ref.slice(1))]), before: () => "before", since: () => refs }, today: "v" };
}
const judge = (edits: SessionEdit[], p: Project, more: Partial<PlacedEdit> = {}) => judgeEdits(edits.map((e) => ({ edit: e, project: "app", path: "src/a.ts", ...more })), new Map([["app", p]]));
const reason = (edits: SessionEdit[], p: Project, more: Partial<PlacedEdit> = {}) => judge(edits, p, more)[0]!.reason;

const OLD = "const first = 1;\nconst second = 2;\n";
const LINE = "sendReport(second);", NEW = `${OLD}${LINE}\n`;
const ADD = [edit(1, LINE)];
const TWENTY = Array.from({ length: 20 }, (_, i) => `${String.fromCharCode(97 + i).repeat(12)}();`);

test("an edit is kept when a version on the default branch has its lines, also when they left again", () => {
	const [there] = judge(ADD, project(OLD, NEW)), [left] = judge(ADD, project(OLD, NEW, OLD));
	assert.deepEqual([there!.mark, there!.reason, there!.share, there!.stillThere], ["kept", "landed", 1, true]);
	assert.deepEqual([left!.mark, left!.stillThere], ["kept", false]);
	assert.equal(judge(ADD, project(OLD, NEW, undefined))[0]!.stillThere, null);
	assert.equal(reason(ADD, project(null, NEW)), "landed", "the file was new");
	assert.equal(reason([edit(1, "  sendReport( second );")], project(OLD, NEW)), "landed", "spaces never count");
});

test("an edit is absent when every version can be read and none has any of its lines", () => {
	const [verdict] = judge(ADD, project(OLD, `${OLD}// other\n`));
	assert.deepEqual([verdict!.mark, verdict!.reason, verdict!.share, verdict!.stillThere], ["absent", "not-on-default-branch", 0, null]);
	assert.equal(judge(ADD, project(OLD))[0]!.mark, "absent", "the file never changed");
	assert.equal(judge(ADD, project(OLD, null))[0]!.mark, "absent", "the file went away without them");
	assert.equal(reason(ADD, project(OLD, `${OLD}// other\n`, undefined)), "not-readable");
	const p = project(OLD);
	assert.equal(reason(ADD, { ...p, snapshot: { ...p.snapshot, since: () => undefined } }), "not-readable");
});

test("less than half of an edit is not kept, and says how much arrived", () => {
	const part = (count: number) => judge([edit(1, TWENTY.join("\n"))], project(OLD, TWENTY.slice(0, count).join("\n")))[0]!;
	assert.deepEqual([part(1).mark, part(1).reason, part(1).share], ["unknown", "landed-in-part", 0.05]);
	assert.deepEqual([part(9).mark, part(10).mark], ["unknown", "kept"]);
	const halves = project(OLD, TWENTY.slice(0, 9).join("\n"), TWENTY.slice(9, 18).join("\n"));
	assert.equal(reason([edit(1, TWENTY.join("\n"))], halves), "landed-in-part", "two versions do not add up");
});

test("an edit that later edits took out is undone, and names the last one", () => {
	const verdicts = judge([edit(1, LINE), edit(2, "", LINE), edit(3, "closeAllDoors();")], project(OLD, `${OLD}closeAllDoors();`));
	assert.deepEqual(verdicts.map((v) => [v.mark, v.replacedBy]), [["undone", 2], ["unknown", null], ["kept", null]]);
	assert.equal(judge([edit(1, LINE), edit(2, "", LINE)], project(OLD, NEW))[0]!.mark, "kept", "it had landed in between");
	assert.equal(judge([edit(1, LINE), write(2, OLD)], project(OLD))[0]!.mark, "undone", "a rewrite without it");
	assert.equal(judge([edit(1, LINE), write(2, NEW)], project(OLD))[0]!.mark, "absent", "a rewrite that has it");
});

test("only later edits that take nearly all lines out of the same file undo an edit", () => {
	const all = TWENTY.join("\n"), out = (count: number) => edit(2, "", TWENTY.slice(0, count).join("\n"));
	const mark = (...later: SessionEdit[]) => judge([edit(1, all), ...later], project(OLD))[0]!.mark;
	assert.deepEqual([mark(out(1)), mark(out(17)), mark(out(18)), mark(out(20))], ["absent", "absent", "undone", "undone"]);
	assert.equal(mark(out(20), edit(3, all, "", "/work/app/src/b.ts")), "absent", "put back in another file");
	assert.equal(mark(edit(2, "", all, "/work/copy/src/a.ts")), "absent", "another copy of the project");
	assert.equal(judge([edit(2, all), { ...out(20), number: 1 }], project(OLD))[0]!.mark, "absent", "an earlier edit undoes nothing");
});

test("a line that the session put in twice is undone only when no copy is left", () => {
	const twice = (number: number, change: number): SessionEdit => ({ ...edit(number, LINE), added: [], copies: [[LINE.replace(/\s/g, ""), change]] });
	const marks = (...edits: SessionEdit[]) => judge(edits, project(OLD)).map((v) => v.mark);
	assert.deepEqual(marks(edit(1, LINE), edit(2, LINE), edit(3, "", LINE)).slice(0, 2), ["absent", "absent"]);
	assert.deepEqual(marks(edit(1, LINE), edit(2, LINE), edit(3, "", LINE), edit(4, "", LINE)).slice(0, 2), ["undone", "undone"]);
	assert.equal(marks({ ...edit(1, LINE), copies: twice(1, 2).copies }, edit(2, "", LINE))[0], "absent", "two copies in one edit");
	assert.equal(marks({ ...edit(1, LINE), copies: twice(1, 2).copies }, twice(2, -2))[0], "undone");
	assert.equal(marks(edit(1, LINE), edit(2, LINE), write(3, OLD))[0], "undone", "a rewrite leaves only its own copies");
	assert.equal(marks(edit(1, LINE), edit(2, "", LINE), edit(3, "", LINE), edit(4, LINE))[0], "absent", "put back after it was gone");
	assert.equal(marks(edit(1, LINE), edit(2, LINE, "", "/work/app/src/b.ts"), edit(3, "", LINE))[0], "absent", "moved to another file first");
	assert.equal(judge([edit(1, LINE, "", "/work/app/src/b.ts"), edit(2, LINE), edit(3, "", LINE)], project(OLD))[1]!.mark, "undone", "an earlier copy elsewhere is another line");
});

test("a line that a later edit only reworked is not undone", () => {
	for (const [line, next] of [["saveDocument(x);", "await saveDocument(x);"], ["const total = sum(a);", "const total = sum(a, b);"]] as const) {
		assert.equal(reason([edit(1, line), edit(2, next, line)], project(OLD, `${OLD}${next}`)), "reworked");
		assert.equal(judge([edit(1, line), edit(2, next, line)], project(OLD))[0]!.mark, "absent", "and no version has it");
	}
	assert.equal(judge([edit(1, "const second = 33333;", "const second = 2;"), edit(2, "const second = 2;", "const second = 33333;")], project(OLD))[0]!.mark, "undone", "the old line is no rework");
});

test("a reworked line is never proof, only doubt", () => {
	assert.equal(reason([edit(1, "version = 1.3.0;", "version = 1.2.3;")], project("version = 1.2.3;", "version = 1.3.1;")), "reworked");
	assert.equal(reason([edit(1, "retries = 3;")], project(OLD, "const x_retries = 3;")), "reworked", "found inside another line");
	assert.equal(reason([edit(1, "retries = 3;")], project("const x_retries = 3;", "const x_retries = 3;\n// other")), "not-on-default-branch", "that other line was there before");
	assert.equal(reason([edit(1, "wait = 900; // as the service asks", "wait = 100; // as the service asks")], project(null, "wait = 100; // as the service asks")), "not-on-default-branch", "the line the edit took out is no trace of it");
	assert.equal(reason([edit(1, "call(firstPart, second);")], project(OLD, "x\ncall(\n\tfirstPart,\n\tsecond,\n);")), "reworked", "wrapped, with a comma more");
	assert.equal(reason([edit(1, "call(firstPart, second);")], project(OLD, "call(\n\tfirstPart,\n\tsecond);")), "reworked", "too short to be recognized when wrapped");
	assert.equal(reason([edit(1, "first.part(x, second.part);")], project(OLD, "first.part(y, second.part);")), "reworked", "changed in the middle");
	assert.equal(reason([edit(1, "pick('one', 'two')")], project(OLD, 'pick("one", "two");')), "reworked", "other quote signs and a semicolon");
	assert.equal(reason([edit(1, "list: [first, second, third]", "list: [first, second]")], project("list: [first, second]", "list: [\nfirst,\nsecond,\nother,\nthird\n]")), "reworked", "only a comma shows that the piece is new");
	assert.equal(reason([edit(1, "pick(`one`, 'two', 3);")], project(OLD, 'pick(\n\t"one",\n\t"two",\n\t3,\n)')), "reworked");
	assert.equal(reason([edit(1, ",;,;,;,;,;")], project(OLD, `${OLD}// other`)), "reworked", "nothing is left to compare");
	assert.equal(reason([edit(1, "pick('one', 'two')")], project('pick("one", "two");', 'pick("one", "two");\n// other')), "not-on-default-branch", "it stood there before");
	for (const [line, before, after] of [["openTheDoor(first, b, c);", "openTheDoor(\nfirst,\nc);", "openTheDoor(\nfirst,\nb,\nc);"], ["go(b, secondPart, third);", "go(\nsecondPart,\nthird);", "go(\nb,\nsecondPart,\nthird);"]] as const) {
		assert.equal(reason([edit(1, line)], project(before, after)), "reworked", "most of the wrapped line was there before");
	}
});

test("a long line counts when a formatter wrapped it, and only as a whole", () => {
	const long = "const answer = await askTheService(firstArgument, secondArgument);";
	const wrap = "const answer = await askTheService(\n\tfirstArgument,\n\tsecondArgument);";
	assert.equal(reason([edit(1, long)], project(OLD, `${OLD}${wrap}\n`)), "landed");
	assert.equal(reason([edit(1, long)], project(OLD, `${OLD}no${wrap}\n`)), "reworked");
	assert.equal(reason([edit(1, long)], project(OLD, `${OLD}${wrap}.then(next)\n`)), "reworked");
	assert.equal(reason([edit(1, long)], project(wrap, `${wrap}\n// other`)), "already-there");
});

test("a removed line must be there less often, not just look different", () => {
	const cut = edit(2, "", "const second = 2;"), gone = "const first = 1;\n";
	assert.equal(reason([cut], project(OLD, gone)), "landed");
	assert.equal(reason([cut], project(OLD + OLD, OLD)), "landed", "the same line can stand elsewhere");
	assert.equal(judge([cut], project(OLD + OLD, `${OLD}${OLD}// other`))[0]!.mark, "absent");
	assert.equal(reason([cut], project(gone, gone)), "already-there", "the project never had it");
	assert.equal(reason([cut], project(OLD, `${gone}const second =\n2;`)), "reworked", "a formatter wrapped it");
	assert.equal(reason([cut], project(OLD, `${gone}const second = 25;`)), "reworked");
	assert.equal(reason([cut], project(OLD, null)), "deletion-unclear", "the whole file is gone");
	assert.equal(judge([cut], project(OLD, gone, null))[0]!.stillThere, null);
	assert.equal(judge([edit(1, "const second = 2;"), cut], project(OLD, `${OLD}// other`))[1]!.reason, "deletion-unclear", "it may be the session's own copy");
	assert.equal(judge([cut, edit(3, "const second = 2;")], project(OLD, `${OLD}// other`))[0]!.mark, "absent", "putting it back later is no doubt");
});

test("without a start, a time or a default branch, and without lines of its own, an edit cannot be judged", () => {
	const p = project(OLD, NEW);
	assert.equal(reason(ADD, { ...p, snapshot: { ...p.snapshot, before: () => undefined } }), "before-unknown");
	assert.equal(reason([{ ...ADD[0]!, at: null }], p), "before-unknown");
	assert.equal(reason(ADD, project(undefined, NEW)), "before-unknown");
	assert.equal(reason(ADD, { ...p, today: null }), "no-default-branch");
	assert.equal(reason(ADD, { ...p, snapshot: { ...p.snapshot, before: () => null } }), "landed", "a project without a commit yet had nothing before");
	assert.deepEqual([reason([edit(1, "const second = 2;")], p), reason([edit(1, "}")], p)], ["already-there", "too-small"]);
});

test("a guessed project can show that an edit landed, never that it is absent", () => {
	assert.equal(reason(ADD, project(OLD), { doubt: "project-guessed" }), "project-guessed");
	assert.equal(reason(ADD, project(OLD, NEW), { doubt: "project-guessed" }), "landed");
	assert.equal(reason(ADD, project(OLD), { project: null, doubt: "place-unknown" }), "place-unknown");
});

test("very long lines take a moment, and a search that gets too long is no answer", () => {
	const long = Array.from({ length: 40_000 }, (_, i) => (i * 7919) % 10_007).join(","), start = process.cpuUsage();
	assert.equal(reason([edit(1, `${long};first`)], project(null, `${long};other`)), "reworked");
	assert.equal(reason([edit(1, `y${"x".repeat(50_000)}`)], project(null, `${"x".repeat(25_000)}z`.repeat(20))), "reworked");
	const names = Array.from({ length: 3_000 }, (_, i) => `const value${i} = compute${i * 7}(argument${i * 3});`), versions = [names.join("\n")];
	for (let i = 0; i < 300; i++) { names[(i * 37) % 3_000] = `const changed${i} = other${i}(thing);`; versions.push(names.join("\n")); }
	const small = Array.from({ length: 100 }, (_, i) => edit(i + 1, `session.never${i}(landed${i});`)), all = Array.from({ length: 3_000 }, (_, i) => `session.never${i}x(landed${i});`).join("\n");
	assert.ok(judge([...small, write(101, all)], project(...(versions as [string, ...string[]]))).every((v) => v.mark === "absent"));
	assert.equal(reason([edit(1, "session.never(landed);")], project(OLD, `${"a".repeat(9_000_000)}`)), "reworked", "too much new text");
	assert.equal(reason([edit(1, "session.never(landed);")], project(OLD, Array.from({ length: 1_000_001 }, (_, i) => i.toString(36)).join("\n"))), "reworked", "too many new lines");
	const run = `y${"x".repeat(1_000)}`, part = (i: number) => `${"x".repeat(500)}${i}\n`.repeat(3);
	assert.equal(reason([edit(1, run)], project(OLD, part(1))), "not-on-default-branch");
	assert.equal(reason([edit(1, run)], project(OLD, ...Array.from({ length: 200 }, (_, i) => part(i)))), "reworked", "one limit for all versions of a line");
	const { user, system } = process.cpuUsage(start);
	assert.ok(user + system < 20_000_000, `${(user + system) / 1_000} ms of work`);
});

test("one limit holds for a whole edit", () => {
	const lines = (count: number, name: string) => Array.from({ length: count }, (_, i) => `const ${name}${i} = compute${i * 7}(${name}, ${i * 3});`).join("\n");
	const began = process.cpuUsage(), [verdict] = judge([edit(1, lines(2_000, "mine"))], project(OLD, ...Array.from({ length: 20 }, (_, i) => lines(2_000, `v${i}_`))));
	assert.deepEqual([verdict!.mark, verdict!.reason, verdict!.stillThere], ["unknown", "reworked", null]);
	const { user, system } = process.cpuUsage(began);
	assert.ok(user + system < 20_000_000, `${(user + system) / 1_000} ms of work`);
});

test("wherever the limit cuts the search off, the answer is the full one or none", () => {
	const long = "const answer = await askTheService(firstArgument, secondArgument);", wrap = "const answer = await askTheService(\n\tfirstArgument,\n\tsecondArgument);";
	const all = TWENTY.join("\n"), cut = edit(2, "", "const second = 2;"), gone = "const first = 1;\n";
	const cases: Array<[string, SessionEdit[], Project]> = [
		["already-there", [edit(1, long)], project(wrap, long)],
		["landed", [edit(1, long)], project(`no${wrap}`, wrap)],
		["landed", [edit(1, long)], project(`no${wrap}`, OLD, wrap, OLD)],
		["reworked", [edit(1, "retries = 3;")], project(OLD, "const x_retries = 3;")],
		["reworked", [cut], project(OLD, `${gone}let const second = 2; // two`)],
		["landed", [cut], project(OLD, gone)],
		["not-on-default-branch", ADD, project(OLD, `${OLD}// other work`)],
		["not-on-default-branch", ADD, project(OLD, gone)],
		["taken-out-later", [edit(1, all), edit(2, "saveTheDocument(first);", all)], project(OLD, `${OLD}// other work`)],
	];
	for (const [full, edits, p] of cases) {
		const at = (steps?: number) => judgeEdits(edits.map((e) => ({ edit: e, project: "app", path: "src/a.ts" })), new Map([["app", p]]), steps)[0]!, whole = at();
		assert.equal(whole.reason, full);
		let cuts = 0;
		for (let steps = 0; steps < 2_000; steps++) {
			const now = at(steps);
			if (now.reason === full) { assert.ok(now.stillThere === whole.stillThere || now.stillThere === null, `${full}, ${steps} steps`); continue; }
			cuts++;
			assert.deepEqual([now.mark, now.reason], ["unknown", "reworked"], `${full}, ${steps} steps`);
		}
		assert.ok(cuts < 2_000, `${full} is found within the steps`);
		assert.ok(cuts > 0 || full === "reworked", `${full} is not given with no steps at all`);
	}
});

test("each kind of search is paid for, and stops when nothing is left", () => {
	const old = version(OLD), fresh = version(Array.from({ length: 10_000 }, (_, i) => `${i}#`).join("\n"), old), own = ["sendReport(second);"];
	const spent = (left: number, run: (budget: { left: number }) => unknown) => { const budget = { left }; run(budget); return left - budget.left; };
	assert.ok(spent(1e9, (b) => traces(own, [fresh], old, b)) >= 20_000, "each new line, in both forms");
	assert.ok(spent(100, (b) => traces(own, [fresh], old, b)) < 5_000, "no more lines are compared");
	assert.ok(spent(1e9, (b) => traces(own, [version("y".repeat(160_000), old)], old, b)) >= 20_000, "each search through the new text");
	assert.ok(spent(1e9, (b) => traces(["x".repeat(50)], [version("y".repeat(160_000), old)], old, b)) >= 30_000, "and the one for a wrapped line");
	assert.ok(spent(1e9, (b) => traces(["abcdefghijklmnop"], [version("ghij#".repeat(5_000), old)], old, b)) >= 10_000, "each place where a piece is found");
	const huge = version(`a_${own[0]}b\n${"y".repeat(160_000)}`);
	assert.ok(spent(1e9, (b) => traces(own, [version(`c_${own[0]}d`, huge)], huge, b)) >= 20_000, "each look at what was there before");
	assert.ok(spent(1e9, (b) => wrapped(huge, "missing", b)) >= 10_000);
	for (const [text, after] of [[own[0]!, "const first = 1;"], ["pick(`one`,'two',3);", 'pick(\n"one",\n"two",\n3,\n)']] as const) for (let left = 0; left < (after.includes("\n") ? 200 : 1); left++) {
		assert.ok(traces([text], [version(after, old)], old, { left }).reworked.has(text), `nobody can tell with ${left} steps`);
	}
	const run = version(`${"x".repeat(10_000)}y`), line = "x".repeat(50);
	assert.ok(spent(1e9, (b) => wrapped(run, line, b)) >= 9_000, "each place where a line is found");
	assert.ok(spent(700, (b) => wrapped(run, line, b)) < 800);
});

test("a call without a result is unknown, and proves nothing about other edits", () => {
	const lost = (e: SessionEdit): SessionEdit => ({ ...e, answered: false });
	for (const p of [project(OLD), project(OLD, NEW)]) assert.deepEqual(judge([lost(edit(1, LINE))], p).map((v) => [v.mark, v.reason, v.stillThere]), [["unknown", "call-without-result", null]]);
	assert.equal(judge([lost(edit(1, LINE))], project(OLD), { project: null })[0]!.mark, "outside", "that is true either way");
	const marks = (...edits: SessionEdit[]) => judge(edits, project(OLD))[0]!.mark;
	assert.equal(marks(edit(1, LINE), lost(edit(2, "", LINE))), "absent", "it may not have taken the line out");
	assert.equal(marks(edit(1, LINE), lost(write(2, OLD))), "absent");
	assert.equal(marks(edit(1, LINE), edit(2, "", LINE), lost(edit(3, LINE))), "absent", "it may have put the line back");
	assert.equal(marks(edit(1, LINE), lost(edit(2, "", LINE)), edit(3, "", LINE)), "undone");
});

test("the summary counts each mark and names edits outside every project", () => {
	const placed = [edit(1, LINE), edit(2, "closeAllDoors();"), edit(3, "}"), edit(4, "openAllWindows();"), edit(5, "", "openAllWindows();")].map((e) => ({ edit: e, project: "app" as string | null, path: "src/a.ts" }));
	const verdicts = judgeEdits([...placed, { edit: edit(6, "a note to myself", "", "/tmp/n.md"), project: null, path: "/tmp/n.md" }], new Map([["app", project(OLD, NEW)]]));
	assert.deepEqual(verdicts.map((v) => v.edit.number), [1, 2, 3, 4, 5, 6]);
	assert.equal(summaryLine(summarize(verdicts)), "1 kept, 1 undone by the session itself, 1 not on the default branch, 2 unknown. Still there today: 1. 1 more was outside every project.");
});

test("edits come from calls that did not fail, in order, with whitespace ignored", () => {
	const call = (n: number, name: string, input: object) => ({ type: "assistant", uuid: `a${n}`, sessionId: "s", timestamp: `2026-06-20T10:0${n}:00.000Z`, message: { content: [{ type: "tool_use", id: `t${n}`, name, input }] } });
	const result = (n: number, is_error = false) => ({ type: "user", uuid: `r${n}`, sessionId: "s", timestamp: `2026-06-20T10:0${n}:01.000Z`, message: { content: [{ type: "tool_result", tool_use_id: `t${n}`, content: "done", is_error }] } });
	const events = [
		call(1, "Edit", { file_path: "/work/a.ts", old_string: "}\nkeep this line", new_string: "}\nkeep  this line\nand  this new one" }), result(1),
		call(2, "Edit", { file_path: "/work/b.ts", old_string: "x", new_string: "a line that never arrived" }), result(2, true),
		call(3, "Write", { file_path: "/work/c.ts", content: "a whole new file" }), result(3),
		call(4, "MultiEdit", { file_path: "/work/d.ts", edits: [{ old_string: "one old line", new_string: "" }, { old_string: "", new_string: "one new line" }] }), result(4),
	];
	const { trace } = parseTranscript(events.map((event) => JSON.stringify(event)).join("\n"));
	assert.equal(sessionEdits(trace)[0]!.at, "2026-06-20T10:01:00.000Z");
	assert.deepEqual(sessionEdits(trace).map((e) => [e.number, e.file, e.added, e.removed]), [
		[1, "/work/a.ts", ["andthisnewone"], []],
		[2, "/work/c.ts", ["awholenewfile"], []],
		[3, "/work/d.ts", ["onenewline"], ["oneoldline"]],
	]);
	const copies = (name: string, input: object) => sessionEdits(parseTranscript([call(1, name, { file_path: "/work/a.ts", ...input }), result(1)].map((event) => JSON.stringify(event)).join("\n")).trace)[0]!.copies;
	assert.deepEqual(copies("Edit", { old_string: "return null;\nold line one", new_string: "return null;\nreturn null;\nreturn null;\n}" }), [["returnnull;", 2], ["oldlineone", -1]]);
	assert.deepEqual(copies("Edit", { old_string: "old line one", new_string: "return null;", replace_all: true }), [["returnnull;", 1e9], ["oldlineone", -1e9]]);
	assert.deepEqual(copies("MultiEdit", { edits: [{ old_string: "", new_string: "return null;" }, { old_string: "old line one", new_string: "return null;", replace_all: true }] }), [["returnnull;", 1e9 + 1], ["oldlineone", -1e9]]);
	assert.equal(sessionEdits({ ...trace, steps: [...trace.steps, ...trace.steps] }).length, 3, "a call recorded twice is one edit");
	const answers = (...rows: object[]) => sessionEdits(parseTranscript(rows.map((row) => JSON.stringify(row)).join("\n")).trace).map((e) => e.answered);
	const input = { file_path: "/work/a.ts", old_string: "", new_string: "one new line" }, one = call(1, "Edit", input);
	assert.deepEqual(answers(one, result(1), call(2, "Edit", input)), [true, false], "the session stops at the last call");
	assert.deepEqual(answers(one, { ...result(1), uuid: undefined, timestamp: undefined }), [true], "a result without a time is one");
	const copy = { ...one, uuid: "b1", timestamp: "2026-06-20T10:01:00.500Z" };
	assert.deepEqual([answers(one, copy, result(1)), answers(one, copy, result(1, true))], [[true], []], "one result for both copies of a call");
});
