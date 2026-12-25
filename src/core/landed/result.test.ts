import { test } from "node:test";
import assert from "node:assert/strict";
import { resultKind } from "../results.ts";
import { openResult, readResult, writeResult } from "./result.ts";
import type { EditVerdict } from "./verdict.ts";

const HOME = "/Users/someone", COMMIT = "a".repeat(40), MADE = new Date("2026-06-20T12:00:00.000Z");
const verdict = (number: number, more: Partial<EditVerdict> = {}): EditVerdict => ({
	edit: { stepId: `toolu_${number}`, number, at: null, file: `${HOME}/app/src/a.ts`, added: ["secretadded"], removed: ["secretremoved"], copies: [["secretcopy", 1]], whole: "secretwhole", answered: true },
	project: `${HOME}/app`, path: "src/a.ts", mark: "absent", reason: "not-on-default-branch", share: 0, stillThere: null, replacedBy: null, ...more,
});
const COMPARED = new Map([[`${HOME}/app`, { today: COMMIT, note: null }]]);
const write = (verdicts: EditVerdict[], compared: Parameters<typeof writeResult>[3] = COMPARED, session = "s") => writeResult(session, MADE, verdicts, compared, [HOME]);
const VERDICTS = [
	verdict(1, { mark: "undone", reason: "taken-out-later", replacedBy: 3 }), verdict(2),
	verdict(3, { mark: "kept", reason: "landed", share: 1, stillThere: false }),
	verdict(4, { mark: "outside", reason: "outside-every-project", project: null, path: `${HOME}/notes.md` }),
	verdict(5, { mark: "unknown", reason: "place-unknown", project: null, path: `${HOME}/gone/a.ts`, doubt: "place-unknown" }),
	verdict(6, { mark: "unknown", reason: "call-without-result" }),
];
const GOOD = write(VERDICTS), RUN = { run_id: "s", ended_at: "2026-06-20T11:00:00.000Z" };
const files = (...numbers: number[]) => new Map(numbers.map((n) => [`toolu_${n}`, `${HOME}/app/file${n}.ts`]));

test("a result keeps the verdicts, and neither the text of an edit nor a home folder", () => {
	const { session, made, projects, edits } = readResult(GOOD);
	assert.deepEqual([session, made, projects], ["s", MADE.toISOString(), [{ name: "app", branch: "remote", commit: COMMIT }]]);
	assert.deepEqual(edits[0], { number: 1, step: "toolu_1", project: "app", path: "src/a.ts", mark: "undone", reason: "taken-out-later", share: 0, replacedBy: 3, stillThere: null });
	assert.deepEqual(edits.map((e) => e.path), ["src/a.ts", "src/a.ts", "src/a.ts", null, null, "src/a.ts"]);
	assert.equal(edits[5]!.reason, "call-without-result");
	assert.doesNotMatch(GOOD, /secret|someone|Users/);
});

test("a home folder inside a path or a project's name is left out, and names stay apart", () => {
	const dirs = [HOME, `${HOME}/x/app`, `${HOME}/y/app`, "/work/-Users-someone-app"];
	const text = write(dirs.map((project, i) => verdict(i + 1, { project, path: i ? "src/a.ts" : ".claude/projects/-Users-someone-app/note.md" })),
		new Map(dirs.map((dir, i) => [dir, i === 1 ? { today: null, note: "none" } : { today: COMMIT, note: i === 2 ? `${dir} has no remote.` : null }])));
	assert.doesNotMatch(text, /someone/i);
	assert.deepEqual(readResult(text).projects.map((p) => [p.name, p.branch]), [["project", "remote"], ["app", null], ["app (2)", "checked-out"], ["project (2)", "remote"]]);
	assert.deepEqual(readResult(text).edits.map((e) => [e.project, e.path]), [["project", null], ["app", "src/a.ts"], ["app (2)", "src/a.ts"], ["project (2)", "src/a.ts"]]);
	assert.equal(readResult(write([verdict(1, { path: "src/users/someone-else.ts" })])).edits[0]!.path, null, "rather one path too few");
	assert.equal(readResult(write([verdict(1, { path: "src/someone.ts" })])).edits[0]!.path, "src/someone.ts");
	assert.equal(readResult(write([verdict(1, { project: "/" })], new Map([["/", { today: COMMIT, note: null }]]))).projects[0]!.name, "project");
	assert.equal(readResult(writeResult("s", MADE, [verdict(1)], COMPARED, ["/"])).edits[0]!.path, "src/a.ts");
	const linked = readResult(writeResult("s", MADE, [verdict(1, { project: HOME, path: `x${HOME}/a.ts` })], new Map([[HOME, { today: COMMIT, note: null }]]), ["/link/to/home", HOME]));
	assert.deepEqual([linked.projects[0]!.name, linked.edits[0]!.path], ["project", null], "a home folder that is a link");
});

test("signs that steer a terminal are written as codes and read back", () => {
	const path = "src/\u001b[31m\u009b\u202e\n.ts", text = write([verdict(1, { path })]);
	assert.doesNotMatch(text.trimEnd(), /[\u001b\u009b\u202e\n]/);
	assert.equal(readResult(text).edits[0]!.path, path);
});

test("a file of another kind or version is refused, and says which", () => {
	for (const text of ["", "[]", "null", "{}", '{"format":1}', '{"format":"sank/1"}', '{"type":"user"}']) assert.throws(() => readResult(text), /^Error: This is not a result of/, text);
	for (const other of ["landed/1", "landed/3"]) assert.throws(() => readResult(GOOD.replace("landed/2", other)), /another version/, "the first version did not know calls without a result");
	assert.throws(() => readResult(GOOD.slice(0, -20)), /damaged/);
	assert.throws(() => readResult(`${GOOD}${" ".repeat(8_000_000)}`), /too large/);
	assert.throws(() => readResult(`"${"\u20ac".repeat(3_000_000)}"`), /too large/, "bytes count, not signs");
	assert.throws(() => write([verdict(1)], COMPARED, "unknown"), /has no id/);
	assert.throws(() => write(Array.from({ length: 10_001 }, (_, i) => verdict(i + 1))), /too large/);
	assert.equal(readResult(write(Array.from({ length: 10_000 }, (_, i) => verdict(i + 1)))).edits.length, 10_000);
});

test("the first signs of a file say what kind it is", () => {
	assert.equal(resultKind(GOOD), "agent-session-replay-landed");
	assert.equal(resultKind(`{\n  "made": "x",\n  "format": "agent-session-replay-landed/9"`), "agent-session-replay-landed");
	for (const text of ["", '{"format":"other/1"}', '{"type":"user","message":{"format":"agent-session-replay-landed/1"}}', `[${GOOD}]`, '{"format":"agent-session-replay-landed"}']) assert.equal(resultKind(text), null, text.slice(0, 60));
});

test("a result with anything off in it is refused as a whole", () => {
	type Raw = { session: unknown; made: unknown; projects: any[]; edits: any[] };
	const wrong: Array<[string, (raw: Raw) => void]> = [
		["no session", (r) => { r.session = 5; }], ["empty session", (r) => { r.session = ""; }],
		["no time", (r) => { r.made = null; }], ["a time in other words", (r) => { r.made = "June 20, 2026"; }], ["an impossible time", (r) => { r.made = "2026-13-45T00:00:00.000Z"; }],
		["projects no list", (r) => { r.projects = {} as never; }], ["edits no list", (r) => { r.edits = { length: 0 } as never; }],
		["a project that is none", (r) => { r.projects.push(null); }], ["a project without a name", (r) => { r.projects.push({ branch: null, commit: null }); }],
		["two projects with one name", (r) => { r.projects.push(r.projects[0]); }], ["a commit that is none", (r) => { r.projects[0].commit = "main"; }],
		["a branch without a commit", (r) => { r.projects[0].commit = null; }], ["a commit without a branch", (r) => { r.projects[0].branch = null; }],
		["an unknown branch", (r) => { r.projects[0].branch = "other"; }],
		["an edit that is none", (r) => { r.edits[0] = "x"; }], ["a number out of order", (r) => { r.edits[1].number = 1; }], ["no step", (r) => { delete r.edits[0].step; }],
		["one step twice", (r) => { r.edits[1].step = r.edits[0].step; }], ["a step too long", (r) => { r.edits[0].step = "x".repeat(4_097); }],
		["an unknown reason", (r) => { r.edits[1].reason = "toString"; }], ["a mark of another reason", (r) => { r.edits[1].mark = "kept"; }],
		["an unknown project", (r) => { r.edits[1].project = "other"; }], ["no project", (r) => { r.edits[1].project = null; }], ["a project for an edit outside", (r) => { r.edits[3].project = "app"; }],
		["a path outside every project", (r) => { r.edits[3].path = "/x"; }], ["a path that is no text", (r) => { r.edits[1].path = {}; }],
		["a share above one", (r) => { r.edits[1].share = 1.1; }], ["a share below zero", (r) => { r.edits[1].share = -1; }], ["a share as text", (r) => { r.edits[1].share = "0"; }],
		["still there but absent", (r) => { r.edits[1].stillThere = true; }], ["still there as text", (r) => { r.edits[2].stillThere = "yes"; }],
		["undone by nothing", (r) => { r.edits[0].replacedBy = null; }], ["undone by an earlier edit", (r) => { r.edits[0].replacedBy = 1; }],
		["undone by an edit that is not there", (r) => { r.edits[0].replacedBy = 7; }], ["undone by half an edit", (r) => { r.edits[0].replacedBy = 2.5; }], ["absent but replaced", (r) => { r.edits[1].replacedBy = 3; }],
	];
	for (const [name, change] of wrong) {
		const raw = JSON.parse(GOOD) as Raw;
		change(raw);
		assert.throws(() => readResult(JSON.stringify(raw)), /damaged/, name);
	}
	const many = JSON.parse(GOOD) as Raw;
	many.projects = Array.from({ length: 501 }, (_, i) => ({ name: `p${i}`, branch: null, commit: null }));
	assert.throws(() => readResult(JSON.stringify(many)), /too large/);
});

test("a result opens only beside its own session, and only steps of that session get a verdict", () => {
	assert.throws(() => openResult(GOOD, { ...RUN, run_id: "other" }, files(1, 2, 3, 4, 5)), /belongs to another session/);
	const view = openResult(GOOD, RUN, files(1, 2, 4, 5, 6, 9));
	assert.deepEqual(view.edits.map((e) => e.step), ["toolu_1", "toolu_2", null, "toolu_4", "toolu_5", "toolu_6"]);
	assert.deepEqual(view.edits.map((e) => e.path), ["src/a.ts", "src/a.ts", "src/a.ts", `${HOME}/app/file4.ts`, `${HOME}/app/file5.ts`, "src/a.ts"], "a path left out comes from the open session");
	assert.equal(view.missing, 1);
	const counted = verdict(1);
	counted.edit.stepId = "ev12_tu0";
	assert.equal(openResult(write([counted]), RUN, new Map([["ev12_tu0", "/work/b.ts"]])).edits[0]!.step, null, "a counted id can be another step here");
});

test("a result from before the session's last line is old", () => {
	const old = (ended_at: string | null) => openResult(GOOD, { ...RUN, ended_at }, files()).old;
	assert.deepEqual([old("2026-06-20T12:00:00.001Z"), old("2026-06-20T14:00:00+02:00"), old(null)], [true, false, false]);
});
