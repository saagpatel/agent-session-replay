import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { readResult } from "./result.ts";
import { defaultBranch, gitSnapshot, judgeSession, Projects } from "../../../scripts/landed.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "landed-")));
after(() => rmSync(root, { recursive: true, force: true }));
Object.assign(process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", PATH: `${join(root, "bin")}${delimiter}${process.env.PATH}` });

const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
/** Nothing here may ask GitHub, or run a program that a repository's settings name. */
const ran = join(root, "ran");
for (const name of ["gh", "loud"]) { put(join(root, "bin", name), `#!/bin/sh\ntouch "${ran}"\nexit 1\n`); chmodSync(join(root, "bin", name), 0o755); }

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
/** A session that adds one line to each file, at minute 10. */
function session(files: string[], time: string | undefined = at(10)): string {
	const rows = files.flatMap((file_path, i) => [
		{ type: "assistant", uuid: `a${i}`, sessionId: "s", timestamp: time, message: { content: [{ type: "tool_use", id: `t${i}`, name: "Edit", input: { file_path, old_string: "", new_string: LINE } }] } },
		{ type: "user", uuid: `r${i}`, sessionId: "s", timestamp: time, message: { content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "done" }] } },
	]);
	const path = join(mkdtempSync(join(root, "session-")), "s.jsonl");
	writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n"));
	return path;
}
function judge(path: string, checkouts = root) {
	const { verdicts, notes } = judgeSession(path, new Projects(checkouts));
	return { reasons: verdicts.map((v) => v.reason), marks: verdicts.map((v) => v.mark), notes: notes.join("\n") };
}
const script = (args: string[], file = "scripts/landed.ts", env = {}) => spawnSync(process.execPath, ["--experimental-strip-types", file, ...args], { encoding: "utf8", env: { ...process.env, ...env } });

test("a session is judged by the versions on the default branch since the edit", () => {
	const dir = repo("whole/app"), file = join(dir, "src/a.ts");
	commit(dir, 3, { "src/a.ts": OLD + LINE });
	commit(dir, 4, { "src/a.ts": OLD });
	commit(dir, 20, { "src/a.ts": `${OLD}// other work\n` });
	fetched(dir);
	assert.deepEqual(judge(session([file])).marks, ["absent"], "what was there before the edit is no proof");
	git(dir, ["checkout", "-qb", "side"]);
	commit(dir, 21, { "src/a.ts": OLD + LINE });
	commit(dir, 22, { "src/a.ts": `${OLD}// other work\n` });
	git(dir, ["checkout", "-q", "main"]);
	git(dir, ["merge", "-q", "--no-ff", "-m", "merge", "side"], 23);
	fetched(dir);
	assert.deepEqual(judge(session([file])).marks, ["absent"], "a branch that had it for a while is not the default branch");
	assert.deepEqual(judge(session([file], at(21))).marks, ["absent"], "nor is it what was there before");
	assert.deepEqual(judge(session([file], "2026-06-19T00:00:00Z")).marks, ["kept"], "before the first commit nothing was");
	commit(dir, 25, { "src/a.ts": OLD + LINE });
	assert.deepEqual(judge(session([file])).marks, ["absent"], "not fetched yet");
	fetched(dir);
	assert.deepEqual(judge(session([file, file])).marks, ["kept", "kept"]);
	assert.deepEqual(judge(session([file], at(40))).reasons, ["already-there"]);
	const untimed = session([file]);
	writeFileSync(untimed, readFileSync(untimed, "utf8").replaceAll(/"timestamp":"[^"]*",/g, ""));
	assert.deepEqual(judge(untimed).reasons, ["before-unknown"], "a session without times");
	assert.equal(existsSync(ran), false, "gh was called");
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

test("a snapshot reads files at every commit it names, and tells absent from unreadable", () => {
	const dir = repo("snapshot/app"), odd = "src/:(x)*\n\u00e9.ts", paths = ["src/a.ts", odd, "none.ts"];
	const [one, two, three] = [commit(dir, 10, { [odd]: "one" }), commit(dir, 20, { "src/a.ts": "two" }), commit(dir, 30, { [odd]: "" })];
	git(dir, ["config", "log.showRoot", "false"]);
	git(dir, ["mv", "src/a.ts", "src/moved.ts"]);
	git(dir, ["commit", "-qm", "gone"], 40);
	const today = git(dir, ["rev-parse", "HEAD"]), snapshot = gitSnapshot(dir, today, [25, 15].flatMap((minute) => paths.map((path) => ({ at: at(minute), path }))));
	assert.deepEqual([snapshot.before(at(15)), snapshot.before("2026-06-19T00:00:00Z"), snapshot.before(at(20))], [one, null, two]);
	assert.deepEqual([snapshot.since(one!, "src/a.ts"), snapshot.since(two!, "src/a.ts"), snapshot.since(one!, odd)], [[today, two], [today], [three]]);
	assert.deepEqual([one, two, today].map((ref) => snapshot.read(ref!, "src/a.ts")), [OLD, "two", null]);
	assert.deepEqual([snapshot.read(two!, odd), snapshot.read(three!, odd), snapshot.read(one!, "none.ts")], ["one", "", null]);
	const early = gitSnapshot(dir, today, [at(15), "2026-06-19T00:00:00Z"].map((time) => ({ at: time, path: "src/a.ts" })));
	assert.equal(early.since(null, "src/a.ts")!.length, 3, "a project without a commit yet: all of them");
	assert.equal(gitSnapshot(dir, "1".repeat(40), [{ at: at(15), path: "src/a.ts" }]).before(at(15)), undefined);
});

test("what is not plain text, a link, or known only by another spelling cannot be read", () => {
	const dir = repo("bytes/app"), names = ["utf16.ts", "latin.ts", "lfs.ts", "filtered.dat", "link.ts", "CASE.ts", "cafe\u0301.ts", "src/a.ts", "Both.ts", "both.ts"];
	put(join(dir, ".gitattributes"), "*.dat filter=secret\n");
	for (const [name, bytes] of [["utf16.ts", Buffer.from(OLD, "utf16le")], ["latin.ts", Buffer.from("caf\u00e9 = 1;", "latin1")], ["lfs.ts", "version https://git-lfs.github.com/spec/v1\noid sha256:1\nsize 1\n"], ["filtered.dat", OLD], ["case.ts", OLD], ["caf\u00e9.ts", OLD]] as const) writeFileSync(join(dir, name), bytes);
	symlinkSync("src/a.ts", join(dir, "link.ts"));
	git(dir, ["add", "."]);
	const id = git(dir, ["rev-parse", "HEAD:src/a.ts"]);
	for (const both of ["Both.ts", "both.ts"]) git(dir, ["-c", "core.ignoreCase=false", "update-index", "--add", "--cacheinfo", `100644,${id},${both}`]);
	git(dir, ["commit", "-qm", "bytes"], 5);
	const today = git(dir, ["rev-parse", "HEAD"]);
	for (const minute of [1, 10]) {
		const snapshot = gitSnapshot(dir, today, names.map((path) => ({ at: at(minute), path })));
		assert.deepEqual(names.map((path) => snapshot.read(today, path)), [...Array(7).fill(undefined), OLD, OLD, OLD], `from minute ${minute}`);
	}
	const empty = commit(dir, 12, { ".gitattributes": "utf16.ts filter=\nsrc/a.ts filter=secret\n" });
	assert.equal(gitSnapshot(dir, empty, names.map((path) => ({ at: at(13), path }))).read(empty, "src/a.ts"), undefined, "an empty filter name shifts no answer");
	const gone = commit(dir, 14, { ".gitattributes": "" });
	assert.equal(gitSnapshot(dir, gone, [{ at: at(13), path: "src/a.ts" }]).read(gone, "src/a.ts"), undefined, "a filter that was there before the first edit");
	assert.equal(gitSnapshot(dir, gone, [{ at: at(15), path: "src/a.ts" }]).read(gone, "src/a.ts"), OLD);
	fetched(dir);
	commit(dir, 20, { "src/a.ts": OLD + LINE });
	fetched(dir);
	assert.deepEqual(judge(session([join(dir, "link.ts")])).marks, ["kept"], "an edit through a link changes the file it points to");
	if (existsSync(join(dir, "SRC/A.ts"))) assert.deepEqual(judge(session([join(dir, "SRC/A.ts")])).marks, ["kept"], "a disk that ignores case");
});

test("a worktree of a bare repository is judged like any other", () => {
	const bare = join(root, "bare/.bare"), desk = join(root, "bare/desk");
	git(root, ["clone", "-q", "--bare", repo("bare/source"), bare]);
	git(bare, ["worktree", "add", "-q", desk, "main"]);
	commit(desk, 5, { ".gitignore": "*.log\n" });
	commit(desk, 20, { "src/a.ts": OLD + LINE });
	git(bare, ["update-ref", "refs/remotes/origin/main", "main"]);
	put(join(root, "bare/.git"), "gitdir: ./.bare\n");
	const files = [join(desk, "src/a.ts"), join(desk, "x.log"), join(desk, "src/b.ts")];
	assert.deepEqual(judge(session(files)).marks, ["kept", "outside", "absent"]);
	assert.equal(judge(session([join(root, "bare/notes.md"), ...files])).marks[1], "kept", "after an edit beside the worktree");
});

test("dates that lie and replaced commits do not change what was there before", () => {
	const dir = repo("dates/app"), early = commit(dir, 30, { "src/a.ts": "future" }), today = commit(dir, 20, { "src/a.ts": "past" });
	const times = [at(10), at(25), at(35)], snapshot = gitSnapshot(dir, today, times.map((time) => ({ at: time, path: "src/a.ts" })));
	assert.deepEqual(times.map((time) => snapshot.before(time)), [git(dir, ["rev-parse", "HEAD~2"]), undefined, today]);
	git(dir, ["replace", today, early]);
	put(join(dir, ".git/info/grafts"), `${today}\n`);
	const real = gitSnapshot(dir, today, [{ at: at(10), path: "src/a.ts" }]);
	assert.deepEqual([real.read(today, "src/a.ts"), real.since(real.before(at(10))!, "src/a.ts")!.length], ["past", 2]);
});

test("what a partial or shallow clone lacks is unknown, and nothing is fetched or run", () => {
	const source = repo("source/app", false), loud = join(root, "bin", "loud");
	for (const minute of [5, 20]) commit(source, minute, { "src/a.ts": `${OLD}// ${minute}\n`, ".gitattributes": "*.ts diff=loud\n" });
	const signed = git(source, ["cat-file", "commit", "HEAD"]).replace("\n\n", "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n -----END PGP SIGNATURE-----\n\n");
	put(join(root, "signed"), `${signed}\n`);
	git(source, ["reset", "-q", "--soft", git(source, ["hash-object", "-t", "commit", "-w", join(root, "signed")])]);
	git(source, ["config", "uploadpack.allowFilter", "true"]);
	const partial = join(root, "partial/app"), shallow = join(root, "shallow/app");
	git(root, ["clone", "-q", "--no-checkout", "--filter=blob:none", `file://${source}`, partial]);
	git(partial, ["config", "remote.origin.uploadpack", loud]);
	put(join(partial, "src/a.ts"), OLD);
	assert.deepEqual(judge(session([join(partial, "src/a.ts")])).reasons, ["before-unknown"]);
	for (const [key, value] of [["diff.loud.textconv", loud], ["diff.external", loud], ["core.fsmonitor", loud], ["gpg.program", loud], ["log.showSignature", "true"], ["log.showRoot", "false"], ["diff.orderFile", "none"]]) git(source, ["config", key!, value!]);
	assert.deepEqual(judge(session([join(source, "src/a.ts")])).marks, ["absent"]);
	assert.equal(existsSync(ran), false, "a program from the settings ran");
	git(root, ["clone", "-q", "--depth=1", `file://${source}`, shallow]);
	assert.deepEqual(judge(session([join(shallow, "src/a.ts")])).reasons, ["before-unknown"]);
});

test("many edits and many commits are read in one go", () => {
	const dir = join(root, "large/app"), start = Date.parse(at(0)) / 1000;
	mkdirSync(dir, { recursive: true });
	git(dir, ["init", "-qb", "main"]);
	const steps = Array.from({ length: 5_000 }, (_, i) => `commit refs/heads/main\ncommitter T <t@example.com> ${start + i} +0000\ndata 1\nx\nM 100644 inline src/f${i % 300}.ts\ndata <<END\nversion ${i}\nEND\n`);
	assert.equal(spawnSync("git", ["-C", dir, "fast-import", "--quiet"], { input: steps.join("\n") }).status, 0);
	const path = session(Array.from({ length: 300 }, (_, i) => join(dir, `src/f${i}.ts`)), new Date((start + 400) * 1000).toISOString()), began = performance.now();
	assert.equal(judge(path).marks.filter((mark) => mark === "absent").length, 300);
	assert.ok(performance.now() - began < 20_000, `${performance.now() - began} ms`);
});

test("a git that cannot promise to stay offline is refused", () => {
	const old = join(root, "old");
	put(join(old, "git"), "#!/bin/sh\necho 'unknown option' >&2\nexit 129\n");
	chmodSync(join(old, "git"), 0o755);
	const run = script([session([])], undefined, { PATH: `${old}${delimiter}${process.env.PATH}` });
	assert.notEqual(run.status, 0);
	assert.match(run.stderr, /knows --no-lazy-fetch/);
});

test("Projects.placeAll: a removed worktree by its name, tracked files, and folders that are gone", () => {
	const dir = repo("places/app"), places = new Projects(join(root, "places")), trees = join(root, "places/_worktrees");
	const place = (file: string) => { const { project, path, doubt } = places.placeAll([file])[0]!; return [project, path, doubt]; };
	assert.deepEqual(place(`${trees}/app/src/a.ts`), [dir, "src/a.ts", undefined]);
	for (const name of ["app-fix", "app_fix", "app.fix"]) assert.deepEqual(place(`${trees}/${name}/src/a.ts`), [dir, "src/a.ts", "project-guessed"]);
	assert.deepEqual(place(`${trees}/application-docs/src/a.ts`), [null, `${trees}/application-docs/src/a.ts`, "place-unknown"]);
	assert.deepEqual(place(`${dir}/.claude/worktrees/any/src/a.ts`), [dir, "src/a.ts", undefined]);
	assert.deepEqual(place(`${trees}/app/src//x/.././a.ts`), [dir, "src/a.ts", undefined]);
	assert.deepEqual(place(`${trees}/app/../../a.ts`), [null, `${trees}/app/../../a.ts`, "place-unknown"]);
	const other = repo("places/other");
	symlinkSync(join(other, "src/a.ts"), join(dir, "other.ts"));
	assert.deepEqual(place(`${dir}/other.ts`), [other, "src/a.ts", undefined], "a link into another project");
	symlinkSync("src", join(dir, "folder"));
	assert.deepEqual(places.placeAll([`${trees}/app/folder/a.ts`, `${trees}/app/src/a.ts`]).map(({ project }) => project), [null, dir], "one path that git refuses spoils no other");
	const broken = `${trees}/broken/src/a.ts`;
	put(join(trees, "broken/.git"), "gitdir: /nowhere\n");
	mkdirSync(join(trees, "broken/src"));
	assert.deepEqual(place(broken), [null, broken, "place-unknown"], "git refuses, but it is a project");
	for (const file of ["any/src/a.ts", "any/node_modules/x.js", "old/.DS_Store"]) put(join(dir, ".claude/worktrees", file), "left behind");
	assert.deepEqual(place(`${dir}/.claude/worktrees/any/src/a.ts`), [dir, "src/a.ts", undefined], "a removed worktree that left its folder behind");
	for (const name of ["app", "app-left"]) {
		put(join(trees, name, "src/a.ts"), "left behind");
		assert.deepEqual(place(`${trees}/${name}/src/a.ts`), [dir, "src/a.ts", "project-guessed"]);
	}
	put(join(trees, "many/one/.git"), "gitdir: /nowhere\n");
	put(join(trees, "many/two/src/a.ts"), "left behind");
	assert.deepEqual(place(`${trees}/many/two/src/a.ts`), [null, `${trees}/many/two/src/a.ts`, "place-unknown"], "one of several in a folder");
	git(dir, ["worktree", "add", "-q", join(trees, "group/live"), "-b", "group"]);
	assert.deepEqual(place(`${trees}/group/live/src/a.ts`), [dir, "src/a.ts", undefined], "a live one, two folders down");
	assert.deepEqual(place(`${dir}/.git/hooks/x`), [null, `${dir}/.git/hooks/x`, undefined]);
	git(dir, ["worktree", "add", "-q", join(trees, "live"), "-b", "live"]);
	assert.deepEqual(place(`${trees}/live/src/new/b.ts`), [dir, "src/new/b.ts", undefined]);
	put(join(dir, ".gitignore"), "logs/\n");
	commit(dir, 5, { "logs/kept.md": "tracked" });
	assert.deepEqual(place(`${dir}/logs/kept.md`), [dir, "logs/kept.md", undefined]);
	assert.deepEqual(place(`${dir}/logs/run.md`), [null, `${dir}/logs/run.md`, undefined]);
	assert.deepEqual(place(`${dir}/logs/gone/run.md`), [null, `${dir}/logs/gone/run.md`, "place-unknown"]);
	assert.deepEqual(place(`${trees}/app/logs/run.md`), [null, `${trees}/app/logs/run.md`, undefined]);
	assert.deepEqual(place(`${root}/notes.md`), [null, `${root}/notes.md`, undefined]);
	for (const file of [`${root}/gone/notes.md`, `${dir}/src/a\0.ts`, "src/a.ts"]) assert.deepEqual(place(file), [null, file, "place-unknown"]);
	assert.deepEqual(judge(session([`${root}/gone/notes.md`, `${root}/notes.md`, `${dir}/src/a\0.ts`])).marks, ["unknown", "outside", "unknown"]);
});

test("a landed edit counts as kept when its removed worktree left a folder behind", () => {
	const dir = repo("left/app"), files = [join(dir, ".claude/worktrees/x/src/a.ts"), join(root, "left/_worktrees/app-x/src/a.ts")];
	for (const file of files) put(join(dirname(dirname(file)), "node_modules/x.js"), "");
	commit(dir, 20, { "src/a.ts": OLD + LINE });
	fetched(dir);
	assert.deepEqual(judge(session(files), join(root, "left")).marks, ["kept", "kept"]);
});

test("a folder of several worktrees is none itself, and a file in the place of one is no folder", () => {
	const dir = repo("several/app"), trees = join(root, "several/_worktrees"), places = new Projects(join(root, "several"));
	put(join(trees, "app/one/.git"), "gitdir: /nowhere\n");
	put(join(trees, "app-file"), "a file");
	const left = join(trees, "app/two/src/a.ts"), under = join(trees, "app-file/a.ts");
	assert.deepEqual(places.placeAll([left, under]), [{ project: null, path: left, doubt: "place-unknown" }, { project: dir, path: "a.ts", doubt: "project-guessed" }]);
});

test("a repository named by the surroundings, as in a git hook, is not the one that is asked", () => {
	const dir = repo("hook/app"), other = join(repo("hook/other"), ".git"), path = session([join(dir, "src/a.ts")]);
	commit(dir, 20, { "src/a.ts": OLD + LINE });
	fetched(dir);
	const marks = (env: object) => JSON.parse(script([path, "--json"], undefined, env).stdout).verdicts.map((v: { mark: string }) => v.mark);
	for (const env of [{ GIT_DIR: other }, { GIT_DIR: other, GIT_WORK_TREE: join(root, "hook/other") }, { GIT_COMMON_DIR: other }, { GIT_OBJECT_DIRECTORY: join(other, "objects") }, { GIT_INDEX_FILE: join(other, "index") }, { GIT_NAMESPACE: "x" }, { GIT_CEILING_DIRECTORIES: dir }, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.bare", GIT_CONFIG_VALUE_0: "true" }]) assert.deepEqual(marks(env), ["kept"], Object.keys(env).join());
	const ignore = join(root, "hook/ignore"), settings = join(root, "hook/settings"), fresh = session([join(dir, "src/new.ts")]);
	put(ignore, "*.ts\n");
	put(settings, `[core]\n\texcludesFile = ${ignore}\n`);
	const mark = (env: object) => JSON.parse(script([fresh, "--json"], undefined, env).stdout).verdicts[0].mark;
	assert.equal(mark({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.excludesFile", GIT_CONFIG_VALUE_0: ignore }), "absent", "a setting handed on with a command is not passed on");
	assert.equal(mark({ GIT_CONFIG_GLOBAL: settings }), "outside", "the choice of settings files is");
	assert.equal(mark({ GIT_CONFIG_NOSYSTEM: "0", GIT_CONFIG_SYSTEM: settings }), "outside");
	assert.equal(mark({ GIT_CONFIG_SYSTEM: settings }), "absent", "GIT_CONFIG_NOSYSTEM is kept");
});

test("edits of workflow helpers are judged too", () => {
	const dir = repo("flow/app"), path = session([join(dir, "src/a.ts")]), helper = readFileSync(session([join(dir, "src/b.ts")]), "utf8");
	put(join(dirname(path), "s/subagents/workflows/wf_1/agent-a1.jsonl"), helper.replaceAll('"t0"', '"h0"').replaceAll('"type":"assistant"', '"type":"assistant","isSidechain":true,"agentId":"a1"'));
	assert.deepEqual(judgeSession(path, new Projects(root)).verdicts.map((v) => v.path).sort(), ["src/a.ts", "src/b.ts"]);
});

test("the script runs through a link, and control signs never reach the terminal", () => {
	const dir = repo("signs/app"), link = join(root, "landed-link.ts"), path = session([`${dir}/src/\u001b[31m\u009b\u202e.ts`]);
	symlinkSync(realpathSync("scripts/landed.ts"), link);
	const text = script([path], link), json = script([path, "--json"], link);
	assert.match(text.stdout, /^0 kept, 0 undone by the session itself, 1 not on the default branch, 0 unknown\./);
	assert.match(text.stdout, /\\u001b\[31m\\u009b\\u202e\.ts \(not-on-default-branch\)/);
	for (const run of [text, json]) assert.doesNotMatch(run.stdout, /[\u001b\u009b\u202e]/);
	assert.match(JSON.parse(json.stdout).verdicts[0].path, /\u001b\[31m\u009b\u202e/);
});

test("--out writes the result for the app into a new file, whole or not at all", () => {
	const dir = repo("out/app"), folder = join(root, "out/results"), out = join(folder, "result.json");
	mkdirSync(folder);
	const path = session([`${dir}/src/a.ts`, `${root}/notes.md`, `${repo("out/local", false)}/src/a.ts`]), first = script([path, "--out", out]);
	assert.match(first.stdout, /^0 kept, .* 2 not on the default branch[^]*\nWrote .*result\.json/);
	const text = readFileSync(out, "utf8"), result = readResult(text);
	assert.deepEqual([result.session, result.projects[0]!.commit, result.edits.map((e) => e.mark)], ["s", git(dir, ["rev-parse", "HEAD"]), ["absent", "outside", "absent"]]);
	assert.deepEqual(result.projects.map((p) => [p.name, p.branch]), [["app", "remote"], ["local", "checked-out"]]);
	for (const secret of [root, LINE.replace(/\s/g, ""), LINE]) assert.ok(!text.includes(secret));
	const again = script([path, "--out", out]);
	assert.notEqual(again.status, 0);
	assert.match(again.stderr, /Nothing was written to .*EEXIST/);
	assert.equal(readFileSync(out, "utf8"), text);
	for (const args of [["--out"], ["--out", "--json"], ["--out", join(folder, "result.txt")]]) assert.match(script([path, ...args]).stderr, /ends in \.json/);
	assert.match(script([path, `--out=${join(folder, "third.json")}`]).stderr, /with a space between them/);
	assert.ok(!existsSync(join(folder, "third.json")));
	const json = script(["--out", join(folder, "second.json"), path, "--json"]);
	assert.equal(JSON.parse(json.stdout).verdicts.length, 3, "--json prints nothing else");
	assert.deepEqual(readdirSync(folder).sort(), ["result.json", "second.json"]);
	assert.equal(statSync(out).mode & 0o777, 0o600);
});
