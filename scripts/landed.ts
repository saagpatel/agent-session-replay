/** Which edits of a saved Claude Code session reached the project? Reads git and changes nothing there.
 *
 *   node --experimental-strip-types scripts/landed.ts <session.jsonl> [--repos <folder of checkouts>] [--json] [--out <new file.json>]
 */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, linkSync, openSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { readWhole } from "../src/core/integrity.ts";
import { parseTranscript } from "../src/core/parse.ts";
import { sessionEdits } from "../src/core/landed/edits.ts";
import { visible, writeResult } from "../src/core/landed/result.ts";
import { judgeEdits, summarize, summaryLine, type PlacedEdit, type Project, type RepoSnapshot } from "../src/core/landed/verdict.ts";
import { readSession } from "./session-files.ts";

/** A partial clone would fetch what it lacks, and settings can name a program to run. Neither may happen here. */
const SAFE = ["--no-lazy-fetch", "--no-pager", "-c", "core.fsmonitor=false", "-c", "log.showRoot=true"];
/** A git hook or `git rebase --exec` hands on variables that name its own repository, and those beat `-C`. Only the choice of settings files stays. */
const surroundings = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name) || /^GIT_CONFIG_(GLOBAL|SYSTEM|NOSYSTEM)$/.test(name)));
function run(args: string[], input = "", maxBuffer = 256 * 1024 * 1024) {
	const { status, stdout } = spawnSync("git", args, { input, maxBuffer, timeout: 60_000, env: { ...surroundings(), GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null" } });
	return { status, stdout };
}
function git(dir: string, ...args: string[]): string | null {
	const { status, stdout } = run([...SAFE, "-C", dir, ...args]);
	return status === 0 ? stdout.toString() : null;
}
const rows = (text: string | null, end = "\n") => (text ?? "").split(end).filter(Boolean);

/** Asks git about many paths at once. When it refuses, half of them at a time, so that one odd path spoils no other. */
function ask(dir: string, args: readonly string[], paths: readonly string[], refused: Set<string>): string[] {
	if (!paths.length) return [];
	const { status, stdout } = run([...SAFE, "-C", dir, ...args], paths.map((path) => `${path}\0`).join(""));
	if (status === 0 || status === 1) return stdout.toString().split("\0").slice(0, -1); // an empty answer is one, too
	if (paths.length === 1) { refused.add(paths[0]!); return []; }
	const half = paths.length >> 1;
	return [...ask(dir, args, paths.slice(0, half), refused), ...ask(dir, args, paths.slice(half), refused)];
}

/** Text as git keeps it. Undefined for anything else, such as a picture, UTF-16 or a pointer to a file kept in another place. */
function textOf(bytes: Buffer): string | undefined {
	if (bytes.includes(0) || bytes.toString("latin1", 0, 42) === "version https://git-lfs.github.com/spec/v1") return undefined;
	try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return undefined; }
}

/** File contents held at once. What does not fit counts as unreadable. */
const MAX_BYTES = 256 * 1024 * 1024;

/** Reads files by their ids, all in one go. An id that is missing from the result could not be read. */
function blobs(dir: string, ids: readonly string[]): Map<string, string> {
	const batch = (kind: string, wanted: readonly string[]) => run([...SAFE, "-C", dir, "cat-file", kind], wanted.map((id) => `${id}\n`).join(""), 2 * MAX_BYTES).stdout;
	const fits: string[] = [], texts = new Map<string, string>();
	let bytes = 0;
	for (const row of rows(batch("--batch-check", ids).toString())) {
		const [id, type, size] = row.split(" ") as [string, string, string];
		if (type === "blob" && bytes + Number(size) <= MAX_BYTES) { fits.push(id); bytes += Number(size); }
	}
	const all = batch("--batch", fits);
	for (let at = 0; at < all.length;) {
		const line = all.indexOf(10, at), [id, , size] = all.toString("latin1", at, line).split(" ") as [string, string, string];
		const end = line + 1 + Number(size);
		if (line < 0 || !(end < all.length)) break;
		const text = textOf(all.subarray(line + 1, end));
		if (text !== undefined) texts.set(id, text);
		at = end + 1;
	}
	return texts;
}

/** Stands for the content of a symbolic link: the lines are in the file it points to. */
const LINK = "link";

/** The default branch since the first of these edits: which commit changed which of their files, read once. */
export function gitSnapshot(dir: string, today: string, edits: ReadonlyArray<{ at: string | null; path: string }>): RepoSnapshot {
	const log = rows(git(dir, "rev-list", "--first-parent", "--timestamp", today)).map((row) => row.split(" ") as [string, string]);
	const whole = git(dir, "rev-parse", "--is-shallow-repository")?.trim() === "false";
	const position = new Map(log.map(([, commit], i) => [commit, i]));
	// A clock that was wrong makes the order of dates and commits differ. Then nobody can tell what was there at a time in between.
	const latest = log.map(([seconds]) => Number(seconds));
	for (let i = latest.length - 2; i >= 0; i--) latest[i] = Math.max(latest[i]!, latest[i + 1]!);
	const before = (time: string) => {
		const second = Date.parse(time) / 1000, at = log.findIndex(([seconds]) => Number(seconds) <= second);
		if (at < 0) return whole && log.length ? null : undefined;
		return latest[at]! <= second ? log[at]![1] : undefined;
	};
	const starts = edits.map(({ at }) => (at === null ? undefined : before(at))).filter((start) => start !== undefined);
	const first = starts.includes(null) ? null : (starts.sort((a, b) => position.get(b!)! - position.get(a!)!)[0] ?? null);

	const paths = [...new Set(edits.map(({ path }) => path))], base = new Map<string, string>(), changes = new Map(paths.map((path) => [path, new Map<number, string>()]));
	// Paths that prove nothing: git knows them only in another case or accent form, or runs them through a filter.
	const odd = new Set<string>(), seen = new Set<string>(), fold = (path: string) => path.normalize("NFC").toLowerCase(), folded = new Map<string, string[]>();
	for (const path of paths) folded.set(fold(path), [...(folded.get(fold(path)) ?? []), path]);
	const note = (path: string) => { seen.add(path); for (const other of folded.get(fold(path)) ?? []) if (other !== path) odd.add(other); };
	const idOf = (mode: string, id: string) => (mode === "120000" ? LINK : id);

	const history = starts.length ? git(dir, "log", "-z", "--first-parent", "--diff-merges=first-parent", "--raw", "--no-abbrev", "--no-renames", "--no-show-signature", "--no-ext-diff", "--no-textconv", "-O/dev/null", "--format=%H", first ? `${first}..${today}` : today) : null;
	const parts = rows(history, "\0");
	for (let i = 0, commit = 0; i < parts.length; i++) {
		const part = parts[i]!.trimStart();
		if (!part.startsWith(":")) { commit = position.get(part)!; continue; }
		const path = parts[++i]!, [, mode, , id] = part.split(" ") as [string, string, string, string];
		note(path);
		changes.get(path)?.set(commit, idOf(mode, id));
	}
	const tree = first ? git(dir, "ls-tree", "-r", "-z", "--full-tree", first) : "", readable = history !== null && tree !== null;
	for (const row of rows(tree, "\0")) {
		const path = row.slice(row.indexOf("\t") + 1), [mode, , id] = row.split(/[ \t]/, 3) as [string, string, string];
		note(path);
		if (changes.has(path)) base.set(path, idOf(mode, id));
	}
	for (const path of seen) odd.delete(path);
	for (const source of readable ? [today, ...(first ? [first] : [])] : []) {
		const filters = ask(dir, ["check-attr", "-z", "--stdin", `--source=${source}`, "filter"], paths, odd);
		for (let i = 0; i < filters.length; i += 3) if (!/^(unspecified|unset)$/.test(filters[i + 2]!)) odd.add(filters[i]!);
	}
	const texts = blobs(dir, [...new Set([...base.values(), ...[...changes.values()].flatMap((ids) => [...ids.values()])])]);
	return {
		before,
		since: (start, path) => (readable ? [...changes.get(path)!.keys()].filter((at) => start === null || at < position.get(start)!).map((at) => log[at]![1]) : undefined),
		read(ref, path) {
			if (!readable || odd.has(path)) return undefined;
			const at = position.get(ref)!, ids = changes.get(path)!;
			const id = ids.get(at) ?? [...ids].find(([changed]) => changed >= at)?.[1] ?? base.get(path);
			return id === undefined || /^0+$/.test(id) ? null : texts.get(id);
		},
	};
}

/** The default branch as this clone last saw it. Without a remote, the branch that is checked out. */
export function defaultBranch(dir: string): { today: string | null; note: string | null } {
	const commit = (ref: string) => git(dir, "rev-parse", "--verify", "-q", `${ref}^{commit}`)?.trim();
	const remotes = git(dir, "remote");
	if (remotes === "") {
		const branch = git(dir, "symbolic-ref", "-q", "--short", "HEAD")?.trim();
		const today = branch ? commit(`refs/heads/${branch}`) : undefined;
		return today ? { today, note: `${dir} has no remote. Its edits are compared with the branch ${branch}.` } : { today: null, note: `${dir} has no remote and no branch with a commit. Its edits are unknown.` };
	}
	const today = ["HEAD", "main", "master"].map((name) => commit(`refs/remotes/origin/${name}`)).find(Boolean) ?? null;
	return { today, note: today ? null : `git does not say which branch of ${dir} is the default one. Its edits are unknown.` };
}

type Place = Omit<PlacedEdit, "edit">;
const WORKTREE = /^(.*\/(?:_[\w-]*worktrees|\.claude\/worktrees|\.codex\/worktrees))\/([^/]+)\/(.+)$/;

/** Finds the project a file belongs to, also when the worktree it was edited in is long gone. */
export class Projects {
	private readonly tops = new Map<string, { project: string; here: string } | null>();
	private readonly names: string[];
	private readonly root: string;
	/** A folder with files for each project. A bare repository has none of its own. */
	private readonly desks = new Map<string, string>();
	constructor(root: string) {
		this.root = root;
		this.names = existsSync(root) ? readdirSync(root).filter((name) => existsSync(join(root, name, ".git"))).sort((a, b) => b.length - a.length) : [];
	}
	/** The main checkout that owns a folder, following a worktree back to it, and the top of the worktree itself. */
	private top(dir: string): { project: string; here: string } | null {
		if (!this.tops.has(dir)) {
			const project = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir")?.trim().replace(/\/\.git$/, "");
			const here = project && (git(dir, "rev-parse", "--show-toplevel")?.trim() ?? project);
			this.tops.set(dir, project && here ? { project, here } : null);
			const desk = project && here && !this.desks.has(project) && [project, here].find((folder) => git(folder, "rev-parse", "--is-inside-work-tree")?.trim() === "true");
			if (desk) this.desks.set(project, desk);
		}
		return this.tops.get(dir)!;
	}
	private locate(file: string): Place {
		const outside: Place = { project: null, path: file }, unknown: Place = { ...outside, doubt: "place-unknown" };
		if (!file.startsWith("/") || file.includes("\0")) return unknown;
		const gone = file.match(WORKTREE), hasGit = (folder: string) => existsSync(join(folder, ".git"));
		let dir = dirname(file);
		while (gone && dir.length > gone[1]!.length && !hasGit(dir)) dir = dirname(dir);
		// A removed worktree can leave files behind. Its .git is what makes it one.
		if (gone && dir.length <= gone[1]!.length) {
			const left = join(gone[1]!, gone[2]!), isLeft = existsSync(left);
			// A folder of several worktrees, not a worktree itself.
			if (isLeft && statSync(left).isDirectory() && readdirSync(left).some((name) => hasGit(join(left, name)))) return unknown;
			const folder = gone[2]!.toLowerCase(), path = normalize(gone[3]!);
			const inside = /\.(claude|codex)\/worktrees$/.test(gone[1]!) ? this.top(gone[1]!.replace(/\/\.(claude|codex)\/worktrees$/, "")) : null;
			if (inside) return { project: inside.project, path };
			const name = this.names.find((candidate) => folder === candidate.toLowerCase() || (folder.startsWith(candidate.toLowerCase()) && /[-_.]/.test(folder[candidate.length]!)));
			const project = name && this.top(join(this.root, name))?.project;
			return !project ? unknown : folder === name.toLowerCase() && !isLeft ? { project, path } : { project, path, doubt: "project-guessed" };
		}
		dir = dirname(file);
		while (!existsSync(dir)) dir = dirname(dir);
		// The file itself can be a link, or have another case or accent form on the disk.
		const real = existsSync(file) ? realpathSync.native(file) : join(realpathSync.native(dir), relative(dir, file)), top = this.top(existsSync(file) ? dirname(real) : dir);
		if (top) {
			const path = relative(top.here, real);
			return path.startsWith("..") || path.startsWith(".git/") ? outside : { project: top.project, path };
		}
		// A project that git refuses to open is still a project.
		for (let above = dir; above !== dirname(above); above = dirname(above)) if (existsSync(join(above, ".git"))) return unknown;
		return existsSync(dirname(file)) ? outside : unknown;
	}
	/** A file git ignores and does not track, such as a plan or a log, is not part of the project. */
	placeAll(files: readonly string[]): Place[] {
		const places = files.map((file) => this.locate(file)), ignored = new Set<string>(), refused = new Set<string>();
		const key = (dir: string, path: string) => `${dir}\0${path}`;
		for (const dir of new Set(places.flatMap(({ project }) => project ?? []))) {
			const paths = [...new Set(places.filter(({ project }) => project === dir).map(({ path }) => `./${path}`))], not = new Set<string>();
			for (const path of ask(this.desks.get(dir) ?? dir, ["check-ignore", "-z", "--stdin"], paths, not)) ignored.add(key(dir, path));
			for (const path of not) refused.add(key(dir, path));
		}
		return places.map((place, i) => {
			const file = files[i]!, spot = key(place.project ?? "", `./${place.path}`), outside: Place = { project: null, path: file };
			if (refused.has(spot)) return { ...outside, doubt: "place-unknown" };
			if (!ignored.has(spot)) return place;
			return existsSync(dirname(file)) || WORKTREE.test(file) ? outside : { ...outside, doubt: "place-unknown" };
		});
	}
}

export function judgeSession(path: string, places: Projects) {
	const { main, helpers } = readSession(path);
	const { trace } = parseTranscript(main, helpers);
	const edits = sessionEdits(trace), spots = places.placeAll(edits.map((edit) => edit.file));
	const placed = edits.map((edit, i) => ({ edit, ...spots[i]! }));
	const projects = new Map<string, Project>(), compared = new Map<string, ReturnType<typeof defaultBranch>>(), notes: string[] = [];
	for (const dir of new Set(placed.flatMap((item) => item.project ?? []))) {
		const { today, note } = defaultBranch(dir);
		compared.set(dir, { today, note });
		if (note) notes.push(note);
		const wanted = today ? placed.filter((item) => item.project === dir).map(({ edit, path }) => ({ at: edit.at, path })) : [];
		projects.set(dir, { snapshot: gitSnapshot(dir, today ?? "HEAD", wanted), today });
	}
	if (!readWhole(trace)) notes.push("Lines of this session were skipped, so it may hold edits that were not judged.");
	return { session: trace.run.run_id, verdicts: judgeEdits(placed, projects), notes, compared };
}

/** A new file, whole or not at all: it gets its name only once everything is in it, and never takes the place of another. */
function writeNew(path: string, text: string): void {
	const draft = `${path}.${process.pid}.part`;
	try {
		const handle = openSync(draft, "wx", 0o600);
		try { writeFileSync(handle, text); linkSync(draft, path); } finally { closeSync(handle); rmSync(draft); }
	} catch (error) {
		throw new Error(visible(`Nothing was written to ${path}. ${error instanceof Error ? error.message : String(error)}`));
	}
}

function main(args = process.argv.slice(2)): void {
	const made = new Date(), path = args.find((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--repos" && args[i - 1] !== "--out");
	const root = args.includes("--repos") ? args[args.indexOf("--repos") + 1] : join(homedir(), "Projects");
	const out = args.includes("--out") ? (args[args.indexOf("--out") + 1] ?? "") : null;
	if (!path || !root) throw new Error("Usage: node --experimental-strip-types scripts/landed.ts <session.jsonl> [--repos <folder>] [--json] [--out <new file.json>]");
	if (args.some((arg) => arg.startsWith("--out="))) throw new Error("Write --out and the file name with a space between them.");
	if (out !== null && !/[^/]\.json$/i.test(out)) throw new Error("--out needs the name of a new file that ends in .json.");
	if (run([...SAFE, "version"]).status !== 0) throw new Error("This needs a git that knows --no-lazy-fetch, so that reading never downloads anything.");
	const { session, verdicts, notes, compared } = judgeSession(path, new Projects(root));
	const homes = [homedir(), ...(existsSync(homedir()) ? [realpathSync(homedir())] : [])];
	if (out !== null) writeNew(out, writeResult(session, made, verdicts, compared, homes));
	const summary = summarize(verdicts);
	if (args.includes("--json")) { console.log(visible(JSON.stringify({ summary, notes, verdicts }, null, 1), "\n")); return; }
	console.log(summaryLine(summary));
	if (out !== null) console.log(visible(`Wrote ${out}. Open it in the app together with the session.`));
	for (const note of notes) console.log(visible(note));
	for (const v of verdicts.filter(({ mark }) => mark !== "kept" && mark !== "outside")) {
		const share = v.share ? `, ${Math.ceil(v.share * 100)}% of its lines` : "";
		console.log(visible(`${v.mark.padEnd(8)}#${v.edit.number} ${v.path} (${v.reason}${v.replacedBy ? ` #${v.replacedBy}` : ""}${share})`));
	}
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
