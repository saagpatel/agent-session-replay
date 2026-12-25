/** Which edits of a saved Claude Code session reached the project? Reads git and GitHub, changes neither.
 *
 *   node --experimental-strip-types scripts/landed.ts <session.jsonl> [--repos <folder of checkouts>] [--json]
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { parseTranscript } from "../src/core/parse.ts";
import { sessionEdits } from "../src/core/landed/edits.ts";
import { judgeEdits, summarize, summaryLine, type EditVerdict, type Project, type PullRequest, type RepoSnapshot } from "../src/core/landed/verdict.ts";

function run(command: string, args: string[]): string | null {
	const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
	return result.status === 0 ? result.stdout : null;
}
const git = (dir: string, ...args: string[]) => run("git", ["-C", dir, ...args]);

/** Reads files out of commits with git show. Never checks anything out. */
export function gitSnapshot(dir: string): RepoSnapshot {
	const files = new Map<string, string | null>();
	return {
		read(ref, path) {
			const key = `${ref}:${path}`;
			if (!files.has(key)) files.set(key, git(dir, "show", key));
			return files.get(key)!;
		},
	};
}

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
	place(file: string): { project: string | null; path: string } {
		const outside = { project: null, path: file };
		if (!file.startsWith("/")) return outside;
		const gone = file.match(WORKTREE);
		if (gone && !existsSync(join(gone[1]!, gone[2]!))) {
			const name = this.names.find((candidate) => gone[2]!.toLowerCase().startsWith(candidate.toLowerCase()));
			const inside = /\.(claude|codex)\/worktrees$/.test(gone[1]!) ? this.top(gone[1]!.replace(/\/\.(claude|codex)\/worktrees$/, "")) : null;
			const project = inside ?? (name ? this.top(join(this.root, name)) : null);
			return project ? this.tracked(project, gone[3]!, file) : outside;
		}
		let dir = dirname(file);
		while (!existsSync(dir) && dir !== dirname(dir)) dir = dirname(dir);
		const project = this.top(dir);
		if (!project) return outside;
		const here = git(dir, "rev-parse", "--show-toplevel")?.trim() ?? project;
		let real = dir;
		try { real = realpathSync(dir); } catch { /* keep the given spelling */ }
		return this.tracked(project, relative(here, join(real, relative(dir, file))), file);
	}
	/** A file git ignores, such as a plan or a log, is not part of the project. */
	private tracked(project: string, path: string, file: string): { project: string | null; path: string } {
		const ignored = !path.startsWith("..") && git(project, "check-ignore", "-q", "--no-index", "--", path) !== null;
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
			if (entry.type !== "pr-link" || typeof entry.prRepository !== "string" || !Number.isSafeInteger(entry.prNumber)) continue;
			const repo = entry.prRepository.toLowerCase();
			byRepo.set(repo, (byRepo.get(repo) ?? new Set()).add(entry.prNumber));
		} catch { /* a cut-off line holds no link */ }
	}
	return byRepo;
}

function pullRequest(repo: string, number: number, dir: string): PullRequest | null {
	const view = run("gh", ["pr", "view", String(number), "--repo", repo, "--json", "state,mergeCommit,files"]);
	if (!view) return null;
	const { state, mergeCommit, files } = JSON.parse(view);
	const merge: string | null = mergeCommit?.oid ?? null;
	const known = merge !== null && git(dir, "cat-file", "-e", `${merge}^{commit}`) !== null;
	return { number, state: state === "MERGED" ? "merged" : state === "OPEN" ? "open" : "closed", merge: known ? merge : null, files: files.map((file: { path: string }) => file.path) };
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
		const today = (git(dir, "rev-parse", "--verify", "-q", "origin/HEAD") ?? git(dir, "rev-parse", "--verify", "-q", "HEAD"))?.trim();
		if (!today) continue;
		const repo = github(dir);
		const pullRequests = repo ? [...(linked.get(repo) ?? [])].flatMap((number) => pullRequest(repo, number, dir) ?? []) : [];
		for (const { number, state, merge } of pullRequests) if (state === "merged" && !merge) notes.push(`${repo} ${number}: git here does not have the merge commit. Run git fetch in ${dir}.`);
		const before = git(dir, "rev-list", "-1", "--first-parent", `--before=${trace.run.started_at}`, today)?.trim() || null;
		projects.set(dir, { snapshot: gitSnapshot(dir), before, today, pullRequests });
	}
	return { verdicts: judgeEdits(placed, projects), notes };
}

function main(args = process.argv.slice(2)): void {
	const path = args.find((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--repos");
	const root = args.includes("--repos") ? args[args.indexOf("--repos") + 1] : join(homedir(), "Projects");
	if (!path || !root) throw new Error("Usage: node --experimental-strip-types scripts/landed.ts <session.jsonl> [--repos <folder>] [--json]");
	const { verdicts, notes } = judgeSession(path, new Projects(root));
	const summary = summarize(verdicts);
	if (args.includes("--json")) { console.log(JSON.stringify({ summary, notes, verdicts }, null, 1)); return; }
	console.log(summaryLine(summary));
	for (const note of notes) console.log(note);
	for (const v of verdicts.filter((verdict) => verdict.mark === "dropped" || verdict.mark === "unknown")) {
		console.log(`${v.mark.padEnd(8)}#${v.edit.number} ${v.path} (${v.reason}${v.replacedBy ? ` #${v.replacedBy}` : ""}${v.pullRequest ? `, pull request ${v.pullRequest}` : ""})`);
	}
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
