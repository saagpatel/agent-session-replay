import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { defaultBranch, gitSnapshot, judgeSession, Projects, pullRequest, sessionPullRequests } from "../../../scripts/landed.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "landed-")));
after(() => rmSync(root, { recursive: true, force: true }));
Object.assign(process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GH_ANSWERS: join(root, "answers"), PATH: `${join(root, "bin")}${delimiter}${process.env.PATH}` });

const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
/** A stand-in for gh: "pr view 7" prints answers/7 and fails without one. */
put(join(root, "bin", "gh"), '#!/bin/sh\ncat "$GH_ANSWERS/$3"\n');
chmodSync(join(root, "bin", "gh"), 0o755);
const answer = (number: number, view: object) => put(join(root, "answers", String(number)), JSON.stringify({ state: "MERGED", mergedAt: at(30), closedAt: at(30), mergeCommit: null, files: [{ path: "src/a.ts" }], changedFiles: 1, ...view }));

const at = (minute: number) => `2026-06-20T10:${String(minute).padStart(2, "0")}:00Z`;
function git(dir: string, args: string[], minute = 0): string {
	const env = { ...process.env, GIT_AUTHOR_DATE: at(minute), GIT_COMMITTER_DATE: at(minute) };
	const result = spawnSync("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8", env });
	assert.equal(result.status, 0, result.stderr);
	return result.stdout.trim();
}
function commit(dir: string, minute: number, files: Record<string, string>): string {
	for (const [path, text] of Object.entries(files)) put(join(dir, path), text);
	git(dir, ["add", "-f", ...Object.keys(files)]);
	git(dir, ["commit", "-qm", "change"], minute);
	return git(dir, ["rev-parse", "HEAD"]);
}
/** A project with one commit at minute 0. With a remote, main is also what the remote has. */
function repo(path: string, remote = true): string {
	const dir = join(root, path);
	mkdirSync(dir, { recursive: true });
	git(dir, ["init", "-qb", "main"]);
	commit(dir, 0, { "src/a.ts": OLD });
	if (remote) { git(dir, ["remote", "add", "origin", "https://github.com/someone/app.git"]); fetched(dir); }
	return dir;
}
const fetched = (dir: string, branch = "main") => git(dir, ["update-ref", `refs/remotes/origin/${branch}`, "HEAD"]);

const OLD = "const first = 1;\n", LINE = "const second = 22222;";
/** A session that adds one line to each file, at minute 10, and links pull requests of someone/app. */
function session(files: string[], links: number[] = [], time: string | undefined = at(10)): string {
	const rows: object[] = files.flatMap((file_path, i) => [
		{ type: "assistant", uuid: `a${i}`, sessionId: "s", timestamp: time, message: { content: [{ type: "tool_use", id: `t${i}`, name: "Edit", input: { file_path, old_string: "", new_string: LINE } }] } },
		{ type: "user", uuid: `r${i}`, sessionId: "s", timestamp: time, message: { content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "done" }] } },
	]);
	const path = join(mkdtempSync(join(root, "session-")), "s.jsonl");
	writeFileSync(path, [...rows, ...links.map((prNumber) => ({ type: "pr-link", prNumber, prRepository: "Someone/App" }))].map((row) => JSON.stringify(row)).join("\n"));
	return path;
}
function judge(path: string, checkouts = root) {
	const { verdicts, notes } = judgeSession(path, new Projects(checkouts));
	return { reasons: verdicts.map((v) => v.reason), marks: verdicts.map((v) => v.mark), notes: notes.join("\n") };
}
const script = (args: string[], file = "scripts/landed.ts", env = {}) => spawnSync(process.execPath, ["--experimental-strip-types", file, ...args], { encoding: "utf8", env: { ...process.env, ...env } });

test("a session is judged from git and GitHub: landed, left out, and merged after the edit only", () => {
	const dir = repo("whole/app"), file = join(dir, "src/a.ts");
	commit(dir, 3, { "src/a.ts": OLD + LINE });
	commit(dir, 4, { "src/a.ts": OLD });
	const without = commit(dir, 20, { "src/a.ts": `${OLD}// other work\n` });
	fetched(dir);
	answer(1, { mergeCommit: { oid: without } });
	assert.deepEqual(judge(session([file], [1])).reasons, ["not-in-merge"]);
	answer(1, { mergeCommit: { oid: without }, mergedAt: at(5) });
	assert.deepEqual(judge(session([file], [1])).reasons, ["no-landing-found"]);
	answer(2, { state: "CLOSED" });
	assert.deepEqual(judge(session([file], [2])).reasons, ["pull-request-closed"]);
	commit(dir, 25, { "src/a.ts": OLD + LINE });
	fetched(dir);
	assert.deepEqual(judge(session([file], [1])).marks, ["kept"]);
	assert.deepEqual(judge(session([file], [], at(40))).reasons, ["already-there"], "the lines were there before the edit");
	assert.deepEqual(judge(session([file], [], undefined)).marks, ["kept"]);
	const untimed = session([file]);
	writeFileSync(untimed, spawnSync("sed", ["s/\"timestamp\":\"[^\"]*\",//g", untimed], { encoding: "utf8" }).stdout);
	assert.deepEqual(judge(untimed).reasons, ["before-unknown"], "a session without times");
});

test("a pull request that gh or git cannot read is noted, and proves nothing", () => {
	const dir = repo("unread/app"), file = join(dir, "src/a.ts");
	const without = commit(dir, 20, { "src/a.ts": `${OLD}// other work\n` });
	fetched(dir);
	answer(3, { mergeCommit: { oid: without } });
	answer(5, { mergeCommit: { oid: "1".repeat(40) } });
	const failed = judge(session([file], [3, 4])), missing = judge(session([file], [3, 5]));
	assert.deepEqual([failed.reasons, missing.reasons], [["not-readable"], ["not-readable"]]);
	assert.match(failed.notes, /app 4: gh could not read/);
	assert.match(missing.notes, /app 5: git here does not have the merge commit/);
});

test("pull requests: when they ended, where they went, and whether every file is listed", () => {
	const dir = repo("requests/app"), main = git(dir, ["rev-parse", "HEAD"]);
	git(dir, ["checkout", "-qb", "side"]);
	const side = commit(dir, 5, { "src/b.ts": LINE });
	const read = (view: object) => { answer(6, view); return pullRequest("someone/app", 6, dir, main); };
	assert.deepEqual(read({ mergeCommit: { oid: main } }), { number: 6, endedAt: at(30), merge: main, state: "merged", onDefault: true, files: ["src/a.ts"] });
	assert.equal(read({ mergeCommit: { oid: side } }).onDefault, false);
	assert.equal(read({ changedFiles: 101 }).files, null);
	assert.deepEqual([read({ state: "OPEN" }).state, read({ state: "OPEN" }).endedAt], ["open", null]);
	assert.equal(read({ mergedAt: null }).state, "unreadable");
});

test("links come from whole records with a real number", () => {
	const link = (prNumber: unknown, prRepository: unknown = "Someone/App") => JSON.stringify({ type: "pr-link", prNumber, prRepository });
	assert.deepEqual(sessionPullRequests([link(7), link(7), link(8), link(-1), link("9"), link(9, null), link(10).slice(0, -3)].join("\n")), new Map([["someone/app", new Set([7, 8])]]));
});

test("the default branch is the remote's, never just what is checked out", () => {
	const dir = repo("branches/app"), main = git(dir, ["rev-parse", "HEAD"]);
	git(dir, ["checkout", "-qb", "work"]);
	const work = commit(dir, 20, { "src/a.ts": OLD + LINE });
	assert.equal(defaultBranch(dir).today, main);
	git(dir, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
	git(dir, ["update-ref", "-d", "refs/remotes/origin/main"]);
	assert.equal(defaultBranch(dir).today, work);
	git(dir, ["update-ref", "-d", "refs/remotes/origin/master"]);
	const lost = judge(session([join(dir, "src/a.ts")]));
	assert.deepEqual(lost.reasons, ["no-default-branch"]);
	assert.match(lost.notes, /does not say which branch/);
	git(dir, ["remote", "remove", "origin"]);
	const local = judge(session([join(dir, "src/a.ts")]));
	assert.deepEqual(local.reasons, ["landed"]);
	assert.match(local.notes, /no remote.*the branch work\./);
});

test("a file is absent only when git can read the commit", () => {
	const dir = repo("absent/app"), main = git(dir, ["rev-parse", "HEAD"]), snapshot = gitSnapshot(dir, main);
	assert.deepEqual([snapshot.read(main, "src/a.ts"), snapshot.read(main, "none.ts"), snapshot.read("1".repeat(40), "src/a.ts"), snapshot.read(main, "src")], [OLD, null, undefined, undefined]);
	assert.deepEqual([snapshot.before(at(1)), snapshot.before("2026-06-19T00:00:00Z")], [main, null]);
});

test("what a partial or shallow clone lacks is unknown, and nothing is fetched or run", () => {
	const source = repo("source/app", false), marker = join(root, "ran");
	for (const minute of [5, 20]) commit(source, minute, { "src/a.ts": `${OLD}// ${minute}\n`, ".gitattributes": "*.ts diff=loud\n" });
	git(source, ["config", "uploadpack.allowFilter", "true"]);
	const partial = join(root, "partial/app"), shallow = join(root, "shallow/app");
	git(root, ["clone", "-q", "--no-checkout", "--filter=blob:none", `file://${source}`, partial]);
	put(join(root, "bin", "loud"), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`);
	chmodSync(join(root, "bin", "loud"), 0o755);
	git(partial, ["config", "remote.origin.uploadpack", join(root, "bin", "loud")]);
	put(join(partial, "src/a.ts"), OLD);
	assert.deepEqual(judge(session([join(partial, "src/a.ts")])).reasons, ["before-unknown"]);
	for (const key of ["diff.loud.textconv", "core.fsmonitor"]) git(source, ["config", key, join(root, "bin", "loud")]);
	assert.deepEqual(judge(session([join(source, "src/a.ts")])).reasons, ["no-landing-found"]);
	assert.equal(existsSync(marker), false, "a program from the settings ran");
	git(root, ["clone", "-q", "--depth=1", `file://${source}`, shallow]);
	assert.deepEqual(judge(session([join(shallow, "src/a.ts")])).reasons, ["before-unknown"]);
});

test("a git that cannot promise to stay offline is refused", () => {
	const old = join(root, "old");
	put(join(old, "git"), "#!/bin/sh\necho 'unknown option' >&2\nexit 129\n");
	chmodSync(join(old, "git"), 0o755);
	const run = script([session([])], undefined, { PATH: `${old}${delimiter}${process.env.PATH}` });
	assert.notEqual(run.status, 0);
	assert.match(run.stderr, /knows --no-lazy-fetch/);
});

test("Projects.place: a removed worktree by its name, tracked files, and folders that are gone", () => {
	const dir = repo("places/app"), places = new Projects(join(root, "places")), trees = join(root, "places/_worktrees");
	const place = (file: string) => { const { project, path, doubt } = places.place(file); return [project, path, doubt]; };
	assert.deepEqual(place(`${trees}/app/src/a.ts`), [dir, "src/a.ts", undefined]);
	for (const name of ["app-fix", "app_fix", "app.fix"]) assert.deepEqual(place(`${trees}/${name}/src/a.ts`), [dir, "src/a.ts", "project-guessed"]);
	assert.deepEqual(place(`${trees}/application-docs/src/a.ts`), [null, `${trees}/application-docs/src/a.ts`, "place-unknown"]);
	assert.deepEqual(place(`${dir}/.claude/worktrees/any/src/a.ts`), [dir, "src/a.ts", undefined]);
	git(dir, ["worktree", "add", "-q", join(trees, "live"), "-b", "live"]);
	assert.deepEqual(place(`${trees}/live/src/new/b.ts`), [dir, "src/new/b.ts", undefined]);
	put(join(dir, ".gitignore"), "logs/\n");
	commit(dir, 5, { "logs/kept.md": "tracked" });
	assert.deepEqual(place(`${dir}/logs/kept.md`), [dir, "logs/kept.md", undefined]);
	assert.deepEqual(place(`${dir}/logs/run.md`), [null, `${dir}/logs/run.md`, undefined]);
	assert.deepEqual(place(`${root}/notes.md`), [null, `${root}/notes.md`, undefined]);
	for (const file of [`${root}/gone/notes.md`, `${dir}/src/a\0.ts`, "src/a.ts"]) assert.deepEqual(place(file), [null, file, "place-unknown"]);
	assert.deepEqual(judge(session([`${root}/gone/notes.md`, `${root}/notes.md`, `${dir}/src/a\0.ts`])).marks, ["unknown", "outside", "unknown"]);
});

test("the script runs through a link, and control signs never reach the terminal", () => {
	const dir = repo("signs/app"), link = join(root, "landed-link.ts"), path = session([`${dir}/src/\u001b[31m\u009b\u202e.ts`]);
	symlinkSync(realpathSync("scripts/landed.ts"), link);
	const text = script([path], link), json = script([path, "--json"], link);
	assert.match(text.stdout, /^0 kept, 0 dropped, 1 unknown/);
	assert.match(text.stdout, /\\u001b\[31m\\u009b\\u202e\.ts \(no-landing-found\)/);
	for (const run of [text, json]) assert.doesNotMatch(run.stdout, /[\u001b\u009b\u202e]/);
	assert.match(JSON.parse(json.stdout).verdicts[0].path, /\u001b\[31m\u009b\u202e/);
});
