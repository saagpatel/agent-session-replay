import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTranscript } from "../parse.ts";
import { sessionEdits, type SessionEdit } from "./edits.ts";
import { judgeEdits, summarize, summaryLine, type Project, type PullRequest } from "./verdict.ts";

const edit = (number: number, after: string, before = "", file = "/work/app/src/a.ts"): SessionEdit => {
	const lines = (from: string, not: string) => from.split("\n").map((l) => l.replace(/\s+/g, "")).filter((l) => l.length >= 8 && !not.replace(/\s+/g, "").includes(l));
	return { stepId: `s${number}`, number, at: `2026-06-20T10:0${number}:00.000Z`, file, added: lines(after, before), removed: lines(before, after), whole: null };
};
/** Commits as plain objects: ref, then path, then text. "gone" is a file that could not be read. */
function project(commits: Record<string, Record<string, string>>, pullRequests: PullRequest[] = [], since: string[] | undefined = ["today"]): Project {
	const read = (ref: string, path: string) => (commits[ref]?.[path] === "gone" ? undefined : commits[ref]?.[path] ?? null);
	return { snapshot: { read, before: () => "before", since: () => since }, today: "today", pullRequests };
}
const pr = (number: number, state: PullRequest["state"], files: string[] | null = ["src/a.ts"], more: Partial<PullRequest> = {}): PullRequest =>
	({ number, state, endedAt: state === "merged" || state === "closed" ? "2026-06-20T11:00:00Z" : null, merge: state === "merged" ? `merge${number}` : null, onDefault: state === "merged", files, ...more });
const judge = (edits: SessionEdit[], p: Project) => judgeEdits(edits.map((e) => ({ edit: e, project: "app", path: "src/a.ts" })), new Map([["app", p]]));
const marks = (edits: SessionEdit[], p: Project) => judge(edits, p).map((v) => [v.mark, v.reason]);

const OLD = "const first = 1;\nconst second = 2;\n";
const NEW = "const first = 1;\nconst second = 22222;\n";

test("an edit is kept when its new lines are in the squashed commit, and still there today", () => {
	const [verdict] = judge([edit(1, "const second = 22222;", "const second = 2;")], project({ before: { "src/a.ts": OLD }, merge7: { "src/a.ts": NEW }, today: { "src/a.ts": NEW } }, [pr(7, "merged")]));
	assert.deepEqual([verdict!.mark, verdict!.reason, verdict!.pullRequest, verdict!.stillThere], ["kept", "landed", 7, true]);
});

test("a kept edit that someone removed later is kept, but no longer there", () => {
	const [verdict] = judge([edit(1, "const second = 22222;", "const second = 2;")], project({ before: { "src/a.ts": OLD }, merge7: { "src/a.ts": NEW }, today: { "src/a.ts": OLD } }, [pr(7, "merged")]));
	assert.deepEqual([verdict!.mark, verdict!.stillThere], ["kept", false]);
});

test("a formatter that re-indents and re-wraps does not hide a line", () => {
	const wrapped = "call(\n\t\tfirstArgument,\n\t\tsecondArgument,\n);\n";
	assert.deepEqual(marks([edit(1, "call(firstArgument, secondArgument")], project({ before: {}, merge7: { "src/a.ts": wrapped }, today: { "src/a.ts": wrapped } }, [pr(7, "merged")])), [["kept", "landed"]]);
});

test("a file the pull request touched, without the edit's lines, proves the edit was dropped", () => {
	const commits = { before: { "src/a.ts": OLD }, merge7: { "src/a.ts": OLD }, today: { "src/a.ts": OLD } };
	assert.deepEqual(marks([edit(1, "const second = 22222;")], project(commits, [pr(7, "merged")])), [["dropped", "not-in-merge"]]);
	assert.deepEqual(marks([edit(1, "const second = 22222;")], project(commits, [pr(7, "merged", ["src/b.ts"])])), [["unknown", "no-landing-found"]], "a pull request about other files proves nothing");
	assert.deepEqual(marks([edit(1, "const second = 22222;")], project(commits, [pr(7, "closed")])), [["dropped", "pull-request-closed"]]);
	assert.deepEqual(marks([edit(1, "const second = 22222;")], project(commits, [pr(7, "open")])), [["unknown", "pull-request-open"]]);
});

test("an edit that a later edit undid is dropped, and names the later one", () => {
	const edits = [edit(1, "const second = 33333;", "const second = 2;"), edit(2, "const second = 22222;", "const second = 33333;")];
	const verdicts = judge(edits, project({ before: { "src/a.ts": OLD }, merge7: { "src/a.ts": NEW }, today: { "src/a.ts": NEW } }, [pr(7, "merged")]));
	assert.deepEqual(verdicts.map((v) => [v.mark, v.reason, v.replacedBy]), [["dropped", "replaced-later", 2], ["kept", "landed", null]]);
});

test("a later rewrite of the whole file replaces an edit it does not carry over", () => {
	const rewrite = (content: string): SessionEdit => ({ ...edit(2, content), whole: content.replace(/\s+/g, "") });
	const p = project({ before: {}, merge7: { "src/a.ts": NEW }, today: { "src/a.ts": NEW } }, [pr(7, "merged")]);
	assert.deepEqual(marks([edit(1, "const third = 33333;"), rewrite(NEW)], p), [["dropped", "replaced-later"], ["kept", "landed"]]);
	assert.deepEqual(marks([edit(1, "const second = 22222;"), rewrite(NEW)], p), [["kept", "landed"], ["kept", "landed"]]);
});

test("a line that landed in a slightly different form is kept, but old text is no proof", () => {
	const line = 'lines.push("- order changed: a list can return other entries");';
	const landed = 'const out = [\n"- order changed: a list can return other entries",\n];';
	assert.deepEqual(marks([edit(1, line)], project({ before: {}, merge7: { "src/a.ts": landed }, today: { "src/a.ts": landed } }, [pr(7, "merged")])), [["kept", "landed"]]);
	const old = "retryAfterMilliseconds = 100; // as the service asks";
	const changed = edit(1, old.replace("100", "900"), old);
	assert.deepEqual(marks([changed], project({ before: { "src/a.ts": old }, merge7: { "src/a.ts": old }, today: { "src/a.ts": old } }, [pr(7, "merged")])), [["dropped", "not-in-merge"]]);
});

test("a deletion is judged by the lines that had to go", () => {
	const gone = "const first = 1;\n";
	const cut = edit(1, "", "const second = 2;");
	assert.deepEqual(marks([cut], project({ before: { "src/a.ts": OLD }, today: { "src/a.ts": gone } })), [["kept", "landed"]]);
	assert.deepEqual(marks([cut], project({ before: { "src/a.ts": OLD }, merge7: { "src/a.ts": OLD }, today: { "src/a.ts": OLD } }, [pr(7, "merged")])), [["dropped", "not-in-merge"]]);
});

test("lines that were there before the session, or too short to tell, prove nothing", () => {
	const p = project({ before: { "src/a.ts": OLD }, today: { "src/a.ts": OLD } });
	assert.deepEqual(marks([edit(1, "const second = 2;"), edit(2, "}")], p), [["unknown", "already-there"], ["unknown", "too-small"]]);
});

test("without a pull request, work that reached the default branch still counts", () => {
	assert.deepEqual(marks([edit(1, "const second = 22222;")], project({ before: { "src/a.ts": OLD }, today: { "src/a.ts": NEW } })), [["kept", "landed"]]);
});

const SECOND = [edit(1, "const second = 22222;")];
const same = { before: { "src/a.ts": OLD }, merge7: { "src/a.ts": OLD }, merge8: { "src/a.ts": OLD }, today: { "src/a.ts": OLD } };
const reason = (edits: SessionEdit[], p: Project) => judge(edits, p)[0]!.reason;

test("a pull request that ended before the edit was made proves nothing about it", () => {
	const early = { endedAt: "2026-06-20T10:00:30Z" };
	assert.equal(reason(SECOND, project(same, [pr(7, "merged", ["src/a.ts"], early)])), "no-landing-found");
	assert.equal(reason(SECOND, project(same, [pr(7, "closed", ["src/a.ts"], early)])), "no-landing-found");
	assert.equal(reason(SECOND, project({ ...same, merge7: { "src/a.ts": NEW } }, [pr(7, "merged", ["src/a.ts"], early)])), "no-landing-found", "lines that landed earlier came from someone else");
	assert.equal(reason(SECOND, project(same, [pr(7, "merged", ["src/a.ts"], early), pr(8, "merged")])), "not-in-merge");
});

test("a landing that could not be read keeps every other one from proving a drop", () => {
	for (const unread of [pr(8, "unreadable", null), pr(8, "merged", ["src/a.ts"], { merge: null }), pr(8, "merged", null), pr(8, "closed", null)]) {
		assert.equal(reason(SECOND, project(same, [pr(7, "merged"), unread])), "not-readable");
	}
	assert.equal(reason(SECOND, project({ ...same, merge7: { "src/a.ts": "gone" } }, [pr(7, "merged")])), "not-readable");
	assert.equal(reason(SECOND, { ...project(same, [pr(7, "merged")]), snapshot: { ...project(same).snapshot, since: () => undefined } }), "not-readable");
	assert.equal(reason(SECOND, project({ ...same, merge7: { "src/a.ts": NEW } }, [pr(7, "merged"), pr(8, "unreadable", null)])), "landed", "but what is found is found");
});

test("lines that were on the default branch for a while are kept, even when no pull request says so", () => {
	const [verdict] = judge(SECOND, project({ ...same, between: { "src/a.ts": NEW } }, [pr(7, "merged")], ["today", "between"]));
	assert.deepEqual([verdict!.mark, verdict!.stillThere], ["kept", false]);
});

test("changing one of twenty lines later does not replace the whole edit", () => {
	const lines = Array.from({ length: 20 }, (_, i) => `const value${i + 10} = ${i};`);
	const later = (count: number) => edit(2, "", lines.slice(0, count).join("\n"));
	assert.equal(reason([edit(1, lines.join("\n")), later(1)], project(same)), "no-landing-found");
	assert.equal(reason([edit(1, lines.join("\n")), later(17)], project(same)), "no-landing-found");
	assert.equal(reason([edit(1, lines.join("\n")), later(19)], project(same)), "replaced-later");
	assert.equal(reason([edit(1, lines.join("\n")), later(20), edit(3, lines.join("\n"), "", "/work/app/src/b.ts")], project(same)), "no-landing-found", "lines a later edit put elsewhere are not gone");
	assert.equal(reason([edit(1, lines.join("\n")), edit(2, "", lines.join("\n"), "/work/copy/src/a.ts")], project(same)), "no-landing-found", "an edit in another copy of the project replaces nothing");
});

test("a piece of a line that the edit itself took out proves nothing", () => {
	const line = "wait = 100; // as long as the service asks for in its answer";
	// The old line was the session's own, so the project never had it before.
	assert.equal(reason([edit(1, line.replace("100", "900"), line)], project({ before: {}, merge7: { "src/a.ts": line }, today: { "src/a.ts": line } }, [pr(7, "merged")])), "not-in-merge");
	assert.equal(reason([edit(1, line.replace("100", "900"))], project({ before: { "src/a.ts": line }, today: { "src/a.ts": line } }, [pr(7, "merged")])), "not-in-merge", "nor does one the project had");
});

test("a deletion in a file that is gone or cannot be read is unknown", () => {
	const cut = [edit(1, "", "const second = 2;")], before = { "src/a.ts": OLD };
	assert.equal(reason(cut, project({ before, merge7: {}, today: {} }, [pr(7, "merged")])), "deletion-unclear");
	assert.equal(reason(cut, project({ before, merge7: { "src/a.ts": "gone" }, today: { "src/a.ts": "gone" } }, [pr(7, "merged")])), "not-readable");
	assert.equal(reason(cut, project({ before: { "src/a.ts": "gone" }, today: {} })), "before-unknown");
	assert.equal(judge(cut, project({ before, merge7: { "src/a.ts": "" }, today: {} }, [pr(7, "merged")]))[0]!.stillThere, null);
});

test("a removed line is counted, because the same line can stand elsewhere in the file", () => {
	const cut = edit(2, "", "const second = 2;"), twice = { "src/a.ts": OLD + OLD }, once = { "src/a.ts": OLD };
	assert.equal(reason([cut], project({ before: twice, merge7: once, today: once }, [pr(7, "merged")])), "landed");
	assert.equal(reason([cut], project({ before: twice, merge7: twice, today: twice }, [pr(7, "merged")])), "not-in-merge");
	assert.equal(reason([cut], project({ before: {}, merge7: once, today: once }, [pr(7, "merged")])), "already-there", "the project never had it");
	const both = judge([edit(1, "const second = 2;"), cut], project({ before: once, merge7: once, today: once }, [pr(7, "merged")]));
	assert.equal(both[1]!.reason, "deletion-unclear", "the session may have removed its own copy");
	assert.equal(reason([cut, edit(3, "const second = 2;")], project({ before: once, merge7: once, today: once }, [pr(7, "merged")])), "not-in-merge", "putting it back later is no doubt");
});

test("lines that landed in another file of the same pull request are moved, not dropped", () => {
	const both = ["src/a.ts", "src/b.ts"], moved = { ...same, merge7: { "src/a.ts": OLD, "src/b.ts": NEW } };
	const [verdict] = judge(SECOND, project(moved, [pr(7, "merged", both)]));
	assert.deepEqual([verdict!.mark, verdict!.reason, verdict!.pullRequest], ["unknown", "moved", 7]);
	assert.equal(reason(SECOND, project({ ...moved, before: { "src/a.ts": OLD, "src/b.ts": NEW } }, [pr(7, "merged", both)])), "not-in-merge", "the other file had them before");
	assert.equal(reason(SECOND, project({ ...same, merge7: { "src/a.ts": OLD, "src/b.ts": "gone" } }, [pr(7, "merged", both)])), "not-readable");
	assert.equal(reason(SECOND, project({ ...same, today: { "src/a.ts": OLD, "src/b.ts": NEW } }, [pr(7, "closed", both)])), "moved", "work of a closed pull request can land another way");
});

test("less than half of an edit is not kept, and says how much arrived", () => {
	const lines = ["return result;", ...Array.from({ length: 19 }, (_, i) => `const value${i + 10} = ${i};`)];
	const part = (count: number) => judge([edit(1, lines.join("\n"))], project({ ...same, merge7: { "src/a.ts": lines.slice(0, count).join("\n") } }, [pr(7, "merged")]))[0]!;
	assert.deepEqual([part(1).mark, part(1).reason, part(1).share], ["unknown", "landed-in-part", 0.05]);
	assert.deepEqual([part(9).mark, part(10).mark], ["unknown", "kept"]);
});

test("a very long line is compared in a moment", () => {
	const long = Array.from({ length: 40_000 }, (_, i) => (i * 7919) % 10_007).join(","), start = performance.now();
	assert.equal(reason([edit(1, `${long};first`)], project({ before: {}, today: { "src/a.ts": `${long};other` } })), "landed", "most of it arrived in one piece");
	assert.equal(reason([edit(1, `y${"x".repeat(50_000)}`)], project({ before: {}, today: { "src/a.ts": `${"x".repeat(25_000)}z`.repeat(20) } })), "no-landing-found");
	assert.ok(performance.now() - start < 3_000, `${performance.now() - start} ms`);
});

test("without a start, a time or a default branch, everything is unknown", () => {
	const p = project({ ...same, today: { "src/a.ts": NEW } });
	assert.equal(reason(SECOND, { ...p, snapshot: { ...p.snapshot, before: () => undefined } }), "before-unknown");
	assert.equal(reason([{ ...SECOND[0]!, at: null }], p), "before-unknown");
	assert.equal(reason(SECOND, { ...p, today: null }), "no-default-branch");
	assert.equal(reason(SECOND, { ...p, snapshot: { ...p.snapshot, before: () => null } }), "landed", "a project without a commit yet had nothing before");
});

test("the pull request that touched the file gets the credit", () => {
	const both = { ...same, merge7: { "src/a.ts": NEW }, merge8: { "src/a.ts": NEW } };
	assert.equal(judge(SECOND, project(both, [pr(8, "merged", ["src/b.ts"]), pr(7, "merged")]))[0]!.pullRequest, 7);
});

test("a pull request merged into another branch is not a landing", () => {
	const aside = pr(7, "merged", ["src/a.ts"], { onDefault: false });
	const [verdict] = judge(SECOND, project({ ...same, merge7: { "src/a.ts": NEW } }, [aside]));
	assert.deepEqual([verdict!.mark, verdict!.reason, verdict!.pullRequest], ["unknown", "merged-elsewhere", 7]);
});

test("a project guessed from a folder name can show that an edit landed, never that it was dropped", () => {
	const guess = (p: Project) => judgeEdits([{ edit: SECOND[0]!, project: "app", path: "src/a.ts", doubt: "project-guessed" }], new Map([["app", p]]))[0]!.reason;
	assert.equal(guess(project(same, [pr(7, "merged")])), "project-guessed");
	assert.equal(guess(project({ ...same, today: { "src/a.ts": NEW } })), "landed");
});

test("the summary counts each mark and names edits outside every project", () => {
	const p = project({ before: { "src/a.ts": OLD }, today: { "src/a.ts": NEW } });
	const placed = [{ edit: edit(1, "const second = 22222;"), project: "app", path: "src/a.ts" }, { edit: edit(2, "a note to myself", "", "/tmp/n.md"), project: null, path: "/tmp/n.md" }];
	const summary = summarize(judgeEdits(placed, new Map([["app", p]])));
	assert.equal(summaryLine(summary), "1 kept, 0 dropped, 0 unknown. Still in the project today: 1. 1 more was outside every project.");
});

test("edits come from successful calls only, in order, with whitespace ignored", () => {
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
	assert.equal(sessionEdits({ ...trace, steps: [...trace.steps, ...trace.steps] }).length, 3, "a call recorded twice is one edit");
});
