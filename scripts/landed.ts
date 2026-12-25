/** Which edits of a saved Claude Code session reached the project? Reads git and GitHub, changes neither.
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
import { judgeEdits, summarize, summaryLine, type EditVerdict, type PlacedEdit, type Project, type PullRequest, type RepoSnapshot } from "../src/core/landed/verdict.ts";

function run(command: string, args: string[]): string | null {
	const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 60_000, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
	return result.status === 0 ? result.stdout : null;
}
/** A partial clone would fetch what it lacks, and settings can name a program to run. Neither may happen here. */
const SAFE = ["--no-lazy-fetch", "--no-pager", "-c", "core.fsmonitor=false"];
const git = (dir: string, ...args: string[]) => run("git", [...SAFE, "-C", dir, ...args]);
const rows = (text: string) => text.split("\n").filter(Boolean);

/** Reads files and dates out of commits. Never checks anything out, and runs no filter on a file. */
export function gitSnapshot(dir: string, today: string): RepoSnapshot {
	const log = rows(git(dir, "rev-list", "--first-parent", "--timestamp", today) ?? "").map((row) => row.split(" ") as [string, string]);
	const whole = git(dir, "rev-parse", "--is-shallow-repository")?.trim() === "false";
	const changes = new Map<string, string[] | undefined>();
	return {
		read(ref, path) {
			const text = git(dir, "cat-file", "blob", `${ref}:${path}`);
			if (text !== null) return text;
			return git(dir, "--literal-pathspecs", "ls-tree", "--full-tree", ref, "--", path) === "" ? null : undefined;
		},
		before(time) {
			const found = log.find(([seconds]) => Number(seconds) * 1000 <= Date.parse(time))?.[1];
			return found ?? (whole && log.length ? null : undefined);
		},
		since(before, path) {
			const key = `${before}:${path}`;
			if (!changes.has(key)) {
				const found = git(dir, "--literal-pathspecs", "rev-list", "--first-parent", before ? `${before}..${today}` : today, "--", path);
				changes.set(key, found === null ? undefined : rows(found));
			}
			return changes.get(key);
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
	private readonly tops = new Map<string, string | null>();
	private readonly names: string[];
	private readonly root: string;
	constructor(root: string) {
		this.root = root;
		this.names = existsSync(root) ? readdirSync(root).filter((name) => existsSync(join(root, name, ".git"))).sort((a, b) => b.length - a.length) : [];
	}
	/** The main checkout that owns a folder, following a worktree back to it. */
	private top(dir: string): string | null {
		if (!this.tops.has(dir)) {
			const common = git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir")?.trim();
			this.tops.set(dir, common ? common.replace(/\/\.git$/, "") : null);
		}
		return this.tops.get(dir)!;
	}
	place(file: string): Place {
		const unknown: Place = { project: null, path: file, doubt: "place-unknown" };
		if (!file.startsWith("/") || file.includes("\0")) return unknown;
		const gone = file.match(WORKTREE);
		if (gone && !existsSync(join(gone[1]!, gone[2]!))) {
			const folder = gone[2]!.toLowerCase();
			const inside = /\.(claude|codex)\/worktrees$/.test(gone[1]!) ? this.top(gone[1]!.replace(/\/\.(claude|codex)\/worktrees$/, "")) : null;
			const name = this.names.find((candidate) => folder === candidate.toLowerCase() || (folder.startsWith(candidate.toLowerCase()) && /[-_.]/.test(folder[candidate.length]!)));
			const project = inside ?? (name ? this.top(join(this.root, name)) : null);
			if (!project) return unknown;
			const place = this.tracked(project, gone[3]!, file);
			return inside || folder === name!.toLowerCase() || !place.project ? place : { ...place, doubt: "project-guessed" };
		}
		let dir = dirname(file);
		while (!existsSync(dir) && dir !== dirname(dir)) dir = dirname(dir);
		const project = this.top(dir);
		const here = project && (git(dir, "rev-parse", "--show-toplevel")?.trim() ?? project);
		let real = dir;
		try { real = realpathSync(dir); } catch { /* keep the given spelling */ }
		const place: Place = project && here ? this.tracked(project, relative(here, join(real, relative(dir, file))), file) : { project: null, path: file };
		return place.project || existsSync(dirname(file)) ? place : unknown;
	}
	/** A file git ignores and does not track, such as a plan or a log, is not part of the project. */
	private tracked(project: string, path: string, file: string): Place {
		const ignored = !path.startsWith("..") && git(project, "check-ignore", "-q", "--", `./${path}`) !== null;
		return ignored || path.startsWith("..") ? { project: null, path: file } : { project, path };
	}
}

/** Pull requests the session itself opened: Claude Code's own link records. */
export function sessionPullRequests(text: string): Map<string, Set<number>> {
	const byRepo = new Map<string, Set<number>>();
	for (const line of text.split("\n")) {
		if (!line.includes('"pr-link"')) continue;
		try {
			const entry = JSON.parse(line);
			if (entry.type !== "pr-link" || typeof entry.prRepository !== "string" || !Number.isSafeInteger(entry.prNumber) || entry.prNumber < 1) continue;
			const repo = entry.prRepository.toLowerCase();
			byRepo.set(repo, (byRepo.get(repo) ?? new Set()).add(entry.prNumber));
		} catch { /* a cut-off line holds no link */ }
	}
	return byRepo;
}

/** What GitHub says of a pull request. Any answer that is not complete makes it unreadable, never absent. */
export function pullRequest(repo: string, number: number, dir: string, today: string): PullRequest {
	const view = run("gh", ["pr", "view", String(number), "--repo", repo, "--json", "state,mergedAt,closedAt,mergeCommit,files,changedFiles"]);
	try {
		const { state, mergedAt, closedAt, mergeCommit, files, changedFiles } = JSON.parse(view ?? "");
		const endedAt: string | null = state === "MERGED" ? mergedAt : state === "CLOSED" ? closedAt : null;
		if (state !== "OPEN" && Number.isNaN(Date.parse(endedAt ?? ""))) throw new Error("no end");
		const oid: string | null = state === "MERGED" ? (mergeCommit?.oid ?? null) : null;
		const merge = oid !== null && git(dir, "cat-file", "-e", `${oid}^{commit}`) !== null ? oid : null;
		return {
			number, endedAt, merge,
			state: state === "MERGED" ? "merged" : state === "OPEN" ? "open" : "closed",
			onDefault: merge !== null && git(dir, "merge-base", "--is-ancestor", merge, today) !== null,
			// GitHub lists at most the first hundred files.
			files: files.length === changedFiles ? files.map((file: { path: string }) => file.path) : null,
		};
	} catch {
		return { number, state: "unreadable", endedAt: null, merge: null, onDefault: false, files: null };
	}
}

const github = (dir: string) => git(dir, "remote", "get-url", "origin")?.trim().match(/github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/)?.[1]?.toLowerCase();

export function readSession(path: string): { main: string; helpers: string[] } {
	const folder = join(path.replace(/\.jsonl$/, ""), "subagents");
	const helpers = existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith(".jsonl")).sort().map((name) => readFileSync(join(folder, name), "utf8")) : [];
	return { main: readFileSync(path, "utf8"), helpers };
}

export function judgeSession(path: string, places: Projects): { verdicts: EditVerdict[]; notes: string[] } {
	const { main, helpers } = readSession(path);
	const { trace } = parseTranscript(main, helpers);
	const placed = sessionEdits(trace).map((edit) => ({ edit, ...places.place(edit.file) }));
	const linked = sessionPullRequests(main);
	const projects = new Map<string, Project>(), notes: string[] = [];
	for (const dir of new Set(placed.flatMap((item) => item.project ?? []))) {
		const { today, note } = defaultBranch(dir);
		if (note) notes.push(note);
		const repo = github(dir);
		const pullRequests = repo && today ? [...(linked.get(repo) ?? [])].map((number) => pullRequest(repo, number, dir, today)) : [];
		for (const { number, state, merge } of pullRequests) {
			if (state === "unreadable") notes.push(`${repo} ${number}: gh could not read this pull request. Is gh installed and signed in?`);
			if (state === "merged" && !merge) notes.push(`${repo} ${number}: git here does not have the merge commit. Run git fetch in ${dir}.`);
		}
		projects.set(dir, { snapshot: gitSnapshot(dir, today ?? "HEAD"), today, pullRequests });
	}
	return { verdicts: judgeEdits(placed, projects), notes };
}

/** Names from a session can hold signs that steer a terminal. Show those as codes. */
const visible = (text: string, keep = "") => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (sign) => (sign === keep ? sign : sign.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")));

function main(args = process.argv.slice(2)): void {
	const path = args.find((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--repos");
	const root = args.includes("--repos") ? args[args.indexOf("--repos") + 1] : join(homedir(), "Projects");
	if (!path || !root) throw new Error("Usage: node --experimental-strip-types scripts/landed.ts <session.jsonl> [--repos <folder>] [--json]");
	if (run("git", [...SAFE, "version"]) === null) throw new Error("This needs a git that knows --no-lazy-fetch, so that reading never downloads anything.");
	const { verdicts, notes } = judgeSession(path, new Projects(root));
	const summary = summarize(verdicts);
	if (args.includes("--json")) { console.log(visible(JSON.stringify({ summary, notes, verdicts }, null, 1), "\n")); return; }
	console.log(summaryLine(summary));
	for (const note of notes) console.log(visible(note));
	for (const v of verdicts.filter((verdict) => verdict.mark === "dropped" || verdict.mark === "unknown")) {
		const more = [v.share ? `${Math.ceil(v.share * 100)}% of its lines` : "", v.pullRequest ? `pull request ${v.pullRequest}` : ""].filter(Boolean).map((text) => `, ${text}`).join("");
		console.log(visible(`${v.mark.padEnd(8)}#${v.edit.number} ${v.path} (${v.reason}${v.replacedBy ? ` #${v.replacedBy}` : ""}${more})`));
	}
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
