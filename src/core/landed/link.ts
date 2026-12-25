import type { Trace } from "../types.ts";
import { sessionEdits } from "./edits.ts";
import { judgeEdits, type EditVerdict, type PlacedEdit, type PullRequest } from "./verdict.ts";

/** The project a person picked, as the desktop shell describes it. */
export interface ChosenProject { name: string; root: string; github: string | null }

/** The only two questions the desktop shell answers. Both read one git project and change nothing. */
export type Question =
	| { ask: "history"; since: number; pull_requests: number[] }
	| { ask: "files"; commit: string; paths: string[] };
export type Answer =
	| { answer: "history"; before: string | null; today: string; merges: Record<string, { commit: string; files: string[] }> }
	| { answer: "files"; files: Record<string, { text: string | null; ignored: boolean }> };
export type Ask = (question: Question) => Promise<Answer>;

const WORKTREE = /\/(?:_[\w-]*worktrees|\.claude\/worktrees|\.codex\/worktrees)\/([^/]+)\/(.+)$/;

/** Where a tool's absolute path lies in the project, also for a worktree named after it that is gone. */
export function pathInProject(file: string, project: ChosenProject): string | null {
	const worktree = file.match(WORKTREE);
	const own = file.startsWith(`${project.root}/`);
	if (worktree && (own || worktree[1]!.toLowerCase().startsWith(project.name.toLowerCase()))) return worktree[2]!;
	const path = own ? file.slice(project.root.length + 1) : null;
	return path && path.split("/").every((part) => part && part !== "." && part !== "..") ? path : null;
}

/** Ask the project what it needs to know, then judge the session's edits. */
export async function checkEdits(trace: Trace, project: ChosenProject, ask: Ask): Promise<EditVerdict[]> {
	const edits = sessionEdits(trace);
	const paths = new Map(edits.map((edit) => [edit.file, pathInProject(edit.file, project)]));
	const wanted = [...new Set([...paths.values()].filter((path) => path !== null))];
	const numbers = (trace.pull_requests ?? []).filter((link) => link.repo === project.github).map((link) => link.number);
	const history = await ask({ ask: "history", since: Math.floor(Date.parse(trace.run.started_at) / 1000), pull_requests: numbers });
	if (history.answer !== "history") throw new Error("The project gave an unexpected answer.");
	const pullRequests = Object.entries(history.merges).map(([number, merge]): PullRequest => ({ number: Number(number), state: "merged", merge: merge.commit, files: merge.files }));
	const texts = new Map<string, string | null>(), ignored = new Set<string>();
	for (const commit of new Set([history.today, ...(history.before ? [history.before] : []), ...pullRequests.map((pr) => pr.merge!)])) {
		const reply = wanted.length ? await ask({ ask: "files", commit, paths: wanted }) : null;
		if (reply && reply.answer !== "files") throw new Error("The project gave an unexpected answer.");
		for (const [path, file] of Object.entries(reply?.files ?? {})) {
			texts.set(`${commit}:${path}`, file.text);
			if (file.ignored) ignored.add(path);
		}
	}
	const placed = edits.map((edit): PlacedEdit => {
		const path = paths.get(edit.file) ?? null;
		return path === null || ignored.has(path) ? { edit, project: null, path: edit.file } : { edit, project: project.root, path };
	});
	const snapshot = { read: (ref: string, path: string) => texts.get(`${ref}:${path}`) ?? null };
	return judgeEdits(placed, new Map([[project.root, { snapshot, before: history.before, today: history.today, pullRequests }]]), trace.final_report);
}
