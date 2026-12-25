/** Which edits of a saved Claude Code session reached the project? Reads git and changes nothing.
 *
 *   node --experimental-strip-types scripts/landed.ts <session.jsonl> [--repos <folder of checkouts>] [--json]
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseTranscript } from "../src/core/parse.ts";
import { sessionEdits } from "../src/core/landed/edits.ts";
import { judgeEdits, summarize, summaryLine, type EditVerdict, type PlacedEdit, type Project, type RepoSnapshot } from "../src/core/landed/verdict.ts";

/** A partial clone would fetch what it lacks, and settings can name a program to run. Neither may happen here. */
const SAFE = ["--no-lazy-fetch", "--no-pager", "-c", "core.fsmonitor=false", "-c", "log.showRoot=true"];
function run(args: string[], input = "", maxBuffer = 256 * 1024 * 1024) {
	const { status, stdout } = spawnSync("git", args, { input, maxBuffer, timeout: 60_000, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
	return { status, stdout };
}
function git(dir: string, ...args: string[]): string | null {
	const { status, stdout } = run([...SAFE, "-C", dir, ...args]);
	return status === 0 ? stdout.toString() : null;
}
const rows = (text: string | null, end = "\n") => (text ?? "").split(end).filter(Boolean);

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
		texts.set(id, all.toString("utf8", line + 1, end));
		at = end + 1;
	}
	return texts;
}

/** The default branch since the first of these edits: which commit changed which of their files, read once. */
export function gitSnapshot(dir: string, today: string, edits: ReadonlyArray<{ at: string | null; path: string }>): RepoSnapshot {
	const log = rows(git(dir, "rev-list", "--first-parent", "--timestamp", today)).map((row) => row.split(" ") as [string, string]);
	const whole = git(dir, "rev-parse", "--is-shallow-repository")?.trim() === "false";
	const position = new Map(log.map(([, commit], i) => [commit, i]));
	const before = (time: string) => {
		const second = Date.parse(time) / 1000;
		return log.find(([seconds]) => Number(seconds) <= second)?.[1] ?? (whole && log.length ? null : undefined);
	};
	const starts = edits.map(({ at }) => (at === null ? undefined : before(at))).filter((start) => start !== undefined);
	const first = starts.includes(null) ? null : (starts.sort((a, b) => position.get(b!)! - position.get(a!)!)[0] ?? null);

	const paths = [...new Set(edits.map(({ path }) => path))], base = new Map<string, string>(), changes = new Map(paths.map((path) => [path, new Map<number, string>()]));
	const history = starts.length ? git(dir, "log", "-z", "--first-parent", "--diff-merges=first-parent", "--raw", "--no-abbrev", "--no-renames", "--no-show-signature", "--no-ext-diff", "--no-textconv", "-O/dev/null", "--format=%H", first ? `${first}..${today}` : today) : null;
	const parts = rows(history, "\0");
	for (let i = 0, commit = 0; i < parts.length; i++) {
		const part = parts[i]!.trimStart();
		if (part.startsWith(":")) changes.get(parts[++i]!)?.set(commit, part.split(" ")[3]!);
		else commit = position.get(part)!;
	}
	let readable = history !== null;
	for (let i = 0; first && i < paths.length; i += 500) {
		const tree = git(dir, "ls-tree", "-z", "--full-tree", first, "--", ...paths.slice(i, i + 500));
		readable &&= tree !== null;
		for (const row of rows(tree, "\0")) base.set(row.slice(row.indexOf("\t") + 1), row.split(/[ \t]/)[2]!);
	}
	const texts = blobs(dir, [...new Set([...base.values(), ...[...changes.values()].flatMap((ids) => [...ids.values()])])]);
	return {
		before,
		since: (start, path) => (readable ? [...changes.get(path)!.keys()].filter((at) => start === null || at < position.get(start)!).map((at) => log[at]![1]) : undefined),
		read(ref, path) {
			if (!readable) return undefined;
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
	constructor(root: string) {
		this.root = root;
		this.names = existsSync(root) ? readdirSync(root).filter((name) => existsSync(join(root, name, ".git"))).sort((a, b) => b.length - a.length) : [];
	}
	/** The main checkout that owns a folder, following a worktree back to it, and the top of the worktree itself. */
	private top(dir: string): { project: string; here: string } | null {
		if (!this.tops.has(dir)) {
			const project = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir")?.trim().replace(/\/\.git$/, "");
			this.tops.set(dir, project ? { project, here: git(dir, "rev-parse", "--show-toplevel")?.trim() ?? project } : null);
		}
		return this.tops.get(dir)!;
	}
	private locate(file: string): Place {
		const outside: Place = { project: null, path: file }, unknown: Place = { ...outside, doubt: "place-unknown" };
		if (!file.startsWith("/") || file.includes("\0")) return unknown;
		const gone = file.match(WORKTREE);
		if (gone && !existsSync(join(gone[1]!, gone[2]!))) {
			const folder = gone[2]!.toLowerCase(), path = gone[3]!;
			const inside = /\.(claude|codex)\/worktrees$/.test(gone[1]!) ? this.top(gone[1]!.replace(/\/\.(claude|codex)\/worktrees$/, "")) : null;
			if (inside) return { project: inside.project, path };
			const name = this.names.find((candidate) => folder === candidate.toLowerCase() || (folder.startsWith(candidate.toLowerCase()) && /[-_.]/.test(folder[candidate.length]!)));
			const project = name && this.top(join(this.root, name))?.project;
			return !project ? unknown : folder === name.toLowerCase() ? { project, path } : { project, path, doubt: "project-guessed" };
		}
		let dir = dirname(file);
		while (!existsSync(dir)) dir = dirname(dir);
		const top = this.top(dir);
		if (top) {
			const path = relative(top.here, join(realpathSync.native(dir), relative(dir, file)));
			return path.startsWith("..") || path.startsWith(".git/") ? outside : { project: top.project, path };
		}
		// A project that git refuses to open is still a project.
		for (let above = dir; above !== dirname(above); above = dirname(above)) if (existsSync(join(above, ".git"))) return unknown;
		return existsSync(dirname(file)) ? outside : unknown;
	}
	/** A file git ignores and does not track, such as a plan or a log, is not part of the project. */
	placeAll(files: readonly string[]): Place[] {
		const places = files.map((file) => this.locate(file)), ignored = new Map<string, Set<string> | null>();
		for (const dir of new Set(places.flatMap(({ project }) => project ?? []))) {
			const paths = places.filter(({ project }) => project === dir).map(({ path }) => `./${path}`);
			const { status, stdout } = run([...SAFE, "-C", dir, "check-ignore", "-z", "--stdin"], paths.join("\0"));
			ignored.set(dir, status === 0 || status === 1 ? new Set(rows(stdout.toString(), "\0")) : null);
		}
		return places.map((place, i) => {
			const file = files[i]!, found = place.project === null ? undefined : ignored.get(place.project);
			if (place.project === null || (found && !found.has(`./${place.path}`))) return place;
			return found && (existsSync(dirname(file)) || WORKTREE.test(file)) ? { project: null, path: file } : { project: null, path: file, doubt: "place-unknown" };
		});
	}
}

export function readSession(path: string): { main: string; helpers: string[] } {
	const folder = join(path.replace(/\.jsonl$/, ""), "subagents");
	const helpers = existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith(".jsonl")).sort().map((name) => readFileSync(join(folder, name), "utf8")) : [];
	return { main: readFileSync(path, "utf8"), helpers };
}

export function judgeSession(path: string, places: Projects): { verdicts: EditVerdict[]; notes: string[] } {
	const { main, helpers } = readSession(path);
	const { trace } = parseTranscript(main, helpers);
	const edits = sessionEdits(trace), spots = places.placeAll(edits.map((edit) => edit.file));
	const placed = edits.map((edit, i) => ({ edit, ...spots[i]! }));
	const projects = new Map<string, Project>(), notes: string[] = [];
	for (const dir of new Set(placed.flatMap((item) => item.project ?? []))) {
		const { today, note } = defaultBranch(dir);
		if (note) notes.push(note);
		const wanted = today ? placed.filter((item) => item.project === dir).map(({ edit, path }) => ({ at: edit.at, path })) : [];
		projects.set(dir, { snapshot: gitSnapshot(dir, today ?? "HEAD", wanted), today });
	}
	return { verdicts: judgeEdits(placed, projects), notes };
}

/** Names from a session can hold signs that steer a terminal. Show those as codes. */
const visible = (text: string, keep = "") => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (sign) => (sign === keep ? sign : sign.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")));

function main(args = process.argv.slice(2)): void {
	const path = args.find((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--repos");
	const root = args.includes("--repos") ? args[args.indexOf("--repos") + 1] : join(homedir(), "Projects");
	if (!path || !root) throw new Error("Usage: node --experimental-strip-types scripts/landed.ts <session.jsonl> [--repos <folder>] [--json]");
	if (run([...SAFE, "version"]).status !== 0) throw new Error("This needs a git that knows --no-lazy-fetch, so that reading never downloads anything.");
	const { verdicts, notes } = judgeSession(path, new Projects(root));
	const summary = summarize(verdicts);
	if (args.includes("--json")) { console.log(visible(JSON.stringify({ summary, notes, verdicts }, null, 1), "\n")); return; }
	console.log(summaryLine(summary));
	for (const note of notes) console.log(visible(note));
	for (const v of verdicts.filter(({ mark }) => mark !== "kept" && mark !== "outside")) {
		const share = v.share ? `, ${Math.ceil(v.share * 100)}% of its lines` : "";
		console.log(visible(`${v.mark.padEnd(8)}#${v.edit.number} ${v.path} (${v.reason}${v.replacedBy ? ` #${v.replacedBy}` : ""}${share})`));
	}
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
