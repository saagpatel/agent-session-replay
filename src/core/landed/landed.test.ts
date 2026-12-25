import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTranscript } from "../parse.ts";
import { sessionEdits, type SessionEdit } from "./edits.ts";
import { judgeEdits, summarize, summaryLine, type Project, type PullRequest } from "./verdict.ts";

const edit = (number: number, after: string, before = "", file = "/work/app/src/a.ts"): SessionEdit => {
	const lines = (from: string, not: string) => from.split("\n").map((l) => l.replace(/\s+/g, "")).filter((l) => l.length >= 8 && !not.replace(/\s+/g, "").includes(l));
	return { stepId: `s${number}`, number, file, added: lines(after, before), removed: lines(before, after), whole: null };
};
/** Commits as plain objects: ref, then path, then text. */
function project(commits: Record<string, Record<string, string>>, pullRequests: PullRequest[] = []): Project {
	return { snapshot: { read: (ref, path) => commits[ref]?.[path] ?? null }, before: "before", today: "today", pullRequests };
}
const pr = (number: number, state: PullRequest["state"], files = ["src/a.ts"]): PullRequest => ({ number, state, merge: state === "merged" ? `merge${number}` : null, files });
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

test("the summary counts each mark and names edits outside every project", () => {
	const p = project({ before: { "src/a.ts": OLD }, today: { "src/a.ts": NEW } });
	const placed = [{ edit: edit(1, "const second = 22222;"), project: "app", path: "src/a.ts" }, { edit: edit(2, "a note to myself", "", "/tmp/n.md"), project: null, path: "/tmp/n.md" }];
	const summary = summarize(judgeEdits(placed, new Map([["app", p]])));
	assert.equal(summaryLine(summary), "1 kept, 0 dropped, 0 unknown. Still in the project today: 1. 1 more was outside every project.");
});

test("a session without edits in the project says so in words", () => {
	assert.equal(summaryLine({ kept: 0, dropped: 0, unknown: 0, outside: 2, stillThere: 0 }, "this project"), "No edits to judge. 2 were outside this project.");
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
	assert.deepEqual(sessionEdits(trace).map((e) => [e.number, e.file, e.added, e.removed]), [
		[1, "/work/a.ts", ["andthisnewone"], []],
		[2, "/work/c.ts", ["awholenewfile"], []],
		[3, "/work/d.ts", ["onenewline"], ["oneoldline"]],
	]);
});
