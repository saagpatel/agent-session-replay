import { squash, type SessionEdit } from "./edits.ts";

/** Read-only view of one repository. A null file is absent at that commit. */
export interface RepoSnapshot {
	read(ref: string, path: string): string | null;
}

/** A pull request the session opened, with what became of it. */
export interface PullRequest {
	number: number;
	state: "merged" | "open" | "closed";
	/** The commit that reached the target branch, squashed or not. Null when git does not have it. */
	merge: string | null;
	files: readonly string[];
}

export interface Project {
	snapshot: RepoSnapshot;
	/** The default branch just before the session began. Null when the project had no commit yet. */
	before: string | null;
	/** The default branch now. */
	today: string;
	pullRequests: readonly PullRequest[];
}

/** An edit with the project and the path inside it, or null for a file outside every project. */
export interface PlacedEdit { edit: SessionEdit; project: string | null; path: string }

export type Mark = "kept" | "dropped" | "unknown" | "outside";
export type Reason =
	| "landed" | "landed-in-part" | "replaced-later" | "not-in-merge" | "pull-request-closed"
	| "pull-request-open" | "no-landing-found" | "already-there" | "too-small" | "outside-every-project";

export interface EditVerdict extends PlacedEdit {
	mark: Mark;
	reason: Reason;
	/** The pull request that carried it in, or that proves it was left out. */
	pullRequest: number | null;
	/** Share of the edit's own lines that arrived. */
	share: number;
	/** Whether a kept edit is still in the project today. */
	stillThere: boolean | null;
	/** The later edit in the same session that took these lines out again. */
	replacedBy: number | null;
	/** A dropped edit whose file the final report still names, with nothing kept in that file. */
	claimed: boolean;
}

type Finding = Pick<EditVerdict, "mark" | "reason" | "share"> & { pullRequest: number | null; at: string | null };

/** What an edit changed, compared with the project before the session: lines it brought and lines it took away. */
function evidence(edit: SessionEdit, before: string): { brought: string[]; took: string[] } {
	return { brought: edit.added.filter((line) => !before.includes(line)), took: edit.removed.filter((line) => before.includes(line)) };
}

/** Most of a line in one piece, when the rest was reworked on its way in. Text the file already had proves nothing. */
function survives(line: string, body: string, before: string): boolean {
	if (body.includes(line)) return true;
	const size = Math.max(16, Math.ceil(line.length * 0.6));
	for (let i = 0; i + size <= line.length; i++) {
		const piece = line.slice(i, i + size);
		if (body.includes(piece) && !before.includes(piece)) return true;
	}
	return false;
}

/** How much of the edit is in this version of the file. New lines are the proof. Without any, removed lines must be gone. */
function arrived({ brought, took }: { brought: string[]; took: string[] }, body: string, before: string): number {
	if (brought.length) return brought.filter((line) => survives(line, body, before)).length / brought.length;
	return took.filter((line) => !body.includes(line)).length / took.length;
}

function judge({ edit, path }: PlacedEdit, project: Project): Finding {
	const text = (ref: string | null) => (ref === null ? "" : squash(project.snapshot.read(ref, path) ?? ""));
	const before = text(project.before);
	const own = evidence(edit, before);
	if (!own.brought.length && !own.took.length) {
		return { mark: "unknown", reason: edit.added.length + edit.removed.length ? "already-there" : "too-small", share: 0, pullRequest: null, at: null };
	}
	const landings = [
		...project.pullRequests.filter((pr) => pr.state === "merged" && pr.merge).map((pr) => ({ at: pr.merge!, pullRequest: pr.number, touched: pr.files.includes(path) })),
		{ at: project.today, pullRequest: null, touched: false },
	].map((landing) => ({ ...landing, share: arrived(own, text(landing.at), before) }));
	const best = landings.reduce((a, b) => (b.share > a.share ? b : a));
	if (best.share > 0) return { mark: "kept", reason: best.share < 0.5 ? "landed-in-part" : "landed", share: best.share, pullRequest: best.pullRequest, at: best.at };
	// Only a pull request that touched this file can prove that an edit to it was left out.
	const merged = landings.filter((landing) => landing.touched).at(-1);
	if (project.pullRequests.some((pr) => pr.state === "open" && pr.files.includes(path))) return { mark: "unknown", reason: "pull-request-open", share: 0, pullRequest: null, at: null };
	if (merged) return { mark: "dropped", reason: "not-in-merge", share: 0, pullRequest: merged.pullRequest, at: null };
	const closed = project.pullRequests.find((pr) => pr.state === "closed" && pr.files.includes(path));
	if (closed) return { mark: "dropped", reason: "pull-request-closed", share: 0, pullRequest: closed.number, at: null };
	return { mark: "unknown", reason: "no-landing-found", share: 0, pullRequest: null, at: null };
}

/** Mark every edit by looking for its own lines in the commits that reached its project. */
export function judgeEdits(placed: readonly PlacedEdit[], projects: ReadonlyMap<string, Project>, finalReport = ""): EditVerdict[] {
	const verdicts = placed.map((item): EditVerdict => {
		const project = item.project === null ? undefined : projects.get(item.project);
		if (!project) return { ...item, mark: "outside", reason: "outside-every-project", pullRequest: null, share: 0, stillThere: null, replacedBy: null, claimed: false };
		const { at: _at, ...finding } = judge(item, project);
		const verdict: EditVerdict = { ...item, ...finding, stillThere: null, replacedBy: null, claimed: false };
		if (verdict.mark === "kept") {
			const body = squash(project.snapshot.read(project.today, item.path) ?? "");
			const before = project.before === null ? "" : squash(project.snapshot.read(project.before, item.path) ?? "");
			verdict.stillThere = arrived(evidence(item.edit, before), body, before) >= 0.5;
		} else {
			const later = placed.find((next) => next.edit.number > item.edit.number && next.project === item.project && next.path === item.path &&
				(next.edit.whole === null ? next.edit.removed.some((line) => item.edit.added.includes(line)) : !item.edit.added.some((line) => next.edit.whole!.includes(line))));
			// Whatever became of the file, this edit was undone before anything could land.
			if (later && item.edit.added.length && verdict.reason !== "already-there") Object.assign(verdict, { mark: "dropped", reason: "replaced-later", replacedBy: later.edit.number });
		}
		return verdict;
	});
	const file = (v: EditVerdict) => JSON.stringify([v.project, v.path]);
	const kept = new Set(verdicts.filter((v) => v.mark === "kept").map(file));
	for (const v of verdicts) v.claimed = v.mark === "dropped" && !kept.has(file(v)) && names(finalReport, v.path);
	return verdicts;
}

/** Whether a report names a file: its path, or its name as a whole word. */
function names(report: string, path: string): boolean {
	const name = path.split("/").at(-1)!;
	const at = report.indexOf(name);
	return at >= 0 && !/[\w-]/.test(report[at - 1] ?? "") && !/[\w-]/.test(report[at + name.length] ?? "");
}

export interface EditSummary { kept: number; dropped: number; unknown: number; outside: number; stillThere: number }

export function summarize(verdicts: readonly EditVerdict[]): EditSummary {
	const count = (mark: Mark) => verdicts.filter((verdict) => verdict.mark === mark).length;
	return { kept: count("kept"), dropped: count("dropped"), unknown: count("unknown"), outside: count("outside"), stillThere: verdicts.filter((verdict) => verdict.stillThere).length };
}

export function summaryLine(s: EditSummary, where = "every project"): string {
	const outside = s.outside ? ` ${s.outside} more ${s.outside === 1 ? "was" : "were"} outside ${where}.` : "";
	if (s.kept + s.dropped + s.unknown === 0) return `No edits to judge.${outside.replace(" more", "")}`;
	return `${s.kept} kept, ${s.dropped} dropped, ${s.unknown} unknown. Still in the project today: ${s.stillThere}.${outside}`;
}
