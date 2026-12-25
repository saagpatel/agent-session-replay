import { squash, type SessionEdit } from "./edits.ts";

/** Read-only view of one repository. Undefined always means: could not be read, so it proves nothing. */
export interface RepoSnapshot {
	/** A file at a commit. Null when it is absent there. */
	read(ref: string, path: string): string | null | undefined;
	/** The default branch just before this time. Null when it had no commit yet. */
	before(time: string): string | null | undefined;
	/** The commits after that one that changed a file on the default branch. */
	since(before: string | null, path: string): readonly string[] | undefined;
}

/** A pull request the session opened, with what became of it. */
export interface PullRequest {
	number: number;
	/** Unreadable: GitHub gave no answer. */
	state: "merged" | "open" | "closed" | "unreadable";
	/** When it was merged or closed. It says nothing about later edits. */
	endedAt: string | null;
	/** The commit that reached the target branch, squashed or not. Null when git does not have it. */
	merge: string | null;
	/** Whether that commit is on the default branch. */
	onDefault: boolean;
	/** Null when the full list is not known. */
	files: readonly string[] | null;
}

export interface Project {
	snapshot: RepoSnapshot;
	/** The default branch now. Null when git does not say which one that is. */
	today: string | null;
	pullRequests: readonly PullRequest[];
}

/** An edit with the project and the path inside it, or null for a file outside every project. */
export interface PlacedEdit {
	edit: SessionEdit;
	project: string | null;
	path: string;
	/** The folder is gone: its project was guessed from the start of its name, or is not known at all. */
	doubt?: "project-guessed" | "place-unknown";
}

export type Mark = "kept" | "dropped" | "unknown" | "outside";
export type Reason =
	| "landed" | "replaced-later" | "not-in-merge" | "pull-request-closed" | "outside-every-project"
	| "landed-in-part" | "merged-elsewhere" | "not-readable" | "moved" | "deletion-unclear" | "project-guessed" | "place-unknown"
	| "pull-request-open" | "no-landing-found" | "already-there" | "too-small" | "no-default-branch" | "before-unknown";

export interface EditVerdict extends PlacedEdit {
	mark: Mark;
	reason: Reason;
	/** The pull request the reason is about. */
	pullRequest: number | null;
	/** Share of the edit's own lines in the version on the default branch that decided. */
	share: number;
	/** Whether a kept edit is still in the project today. Null when that cannot be told. */
	stillThere: boolean | null;
	/** The later edit in the same session that took the last of these lines out again. */
	replacedBy: number | null;
}

const HALF = 0.5;
const NEARLY_ALL = 0.9;
/** Character comparisons spent on one reworked line, so that a file of one repeated sign cannot stall. */
const MAX_STEPS = 1_000_000;

/** An edit's own lines: those it brought and those it took away, compared with the file just before it. */
interface Own { brought: string[]; took: string[]; before: string; old: string }

function ownLines(edit: SessionEdit, before: string): Own {
	const old = [before, ...edit.removed].join("\n");
	return { brought: edit.added.filter((line) => !old.includes(line)), took: edit.removed.filter((line) => before.includes(line)), before, old };
}

/** Most of a line in one piece, when the rest was reworked on its way in. Text that was there before proves nothing. */
function survives(line: string, body: string, old: string): boolean {
	if (body.includes(line)) return true;
	const size = Math.max(16, Math.ceil(line.length * 0.6));
	if (size >= line.length) return false;
	// A piece that long always covers the middle, so look only there and grow to both sides.
	const from = line.length - size, middle = line.slice(from, size);
	let steps = 0;
	for (let at = body.indexOf(middle); at >= 0 && steps < MAX_STEPS; at = body.indexOf(middle, at + 1)) {
		let left = 0, right = 0;
		while (left < from && body[at - left - 1] === line[from - left - 1]) left++;
		while (size + right < line.length && body[at + middle.length + right] === line[size + right]) right++;
		if (left + middle.length + right >= size && !old.includes(line.slice(from - left, size + right))) return true;
		steps += left + right + 1;
	}
	return false;
}

const count = (body: string, line: string) => body.split(line).length - 1;

/** How much of the edit is in this version of the file. New lines are the proof. Without any, removed lines must be there less often. */
function arrived({ brought, took, before, old }: Own, body: string | null): number {
	if (body === null) return 0;
	if (brought.length) return brought.filter((line) => survives(line, body, old)).length / brought.length;
	return took.filter((line) => count(body, line) < count(before, line)).length / took.length;
}

/** The later edit after which nearly all of these lines were gone from the same file, and put back nowhere. */
function replacedBy(item: PlacedEdit, lines: readonly string[], placed: readonly PlacedEdit[]): number | null {
	const taken = new Map<string, number>();
	for (const { edit } of placed) {
		if (edit.number <= item.edit.number) continue;
		for (const line of lines) {
			if (edit.added.includes(line)) taken.delete(line);
			else if (edit.file !== item.edit.file) continue;
			else if (edit.whole === null ? edit.removed.includes(line) : !edit.whole.includes(line)) taken.set(line, taken.get(line) ?? edit.number);
			else if (edit.whole !== null) taken.delete(line);
		}
	}
	return taken.size > 0 && taken.size >= lines.length * NEARLY_ALL ? Math.max(...taken.values()) : null;
}

/** All that is known about one edit, collected before anything is decided. Numbers are pull requests. */
interface Evidence {
	/** A version on the default branch with at least half of the edit, or else the one with most of it. */
	best: { share: number; pullRequest: number | null };
	mergedElsewhere: number | null;
	unreadable: boolean;
	moved: number | null;
	/** For an edit that only removed lines: the whole file is gone, or the session itself had put a line there. */
	deletionUnclear: boolean;
	guessed: boolean;
	replacedBy: number | null;
	open: number | null;
	/** Ended after the edit and touched its file. */
	merged: number | null;
	closed: number | null;
	stillThere: boolean | null;
}

type Text = (ref: string | null, path: string) => string | null | undefined;

/** Collects the evidence, or says why there can be none. */
function collect(item: PlacedEdit, project: Project, placed: readonly PlacedEdit[], text: Text): Evidence | Reason {
	const { edit, path } = item, { snapshot, today } = project;
	if (today === null) return "no-default-branch";
	const start = edit.at === null ? undefined : snapshot.before(edit.at);
	const before = start === undefined ? undefined : text(start, path);
	if (edit.at === null || start === undefined || before === undefined) return "before-unknown";
	const own = ownLines(edit, before ?? "");
	if (!own.brought.length && !own.took.length) return edit.added.length + edit.removed.length ? "already-there" : "too-small";

	const made = Date.parse(edit.at);
	const couldHold = project.pullRequests.filter((pr) => pr.endedAt === null || Date.parse(pr.endedAt) > made);
	const ended = couldHold.filter((pr) => pr.state === "merged" || pr.state === "closed");
	const since = snapshot.since(start, path);
	const landings: Array<{ body: string | null | undefined; share: number; pullRequest: number | null; onDefault: boolean }> = [];
	for (const { commit, pullRequest, onDefault } of [
		...ended.filter((pr) => pr.merge && (pr.files?.includes(path) ?? true)).map((pr) => ({ commit: pr.merge, pullRequest: pr.number, onDefault: pr.onDefault })),
		...(since ?? []).map((commit) => ({ commit, pullRequest: null, onDefault: true })),
	]) {
		const body = text(commit, path), share = arrived(own, body ?? null);
		landings.push({ body, share, pullRequest, onDefault });
		if (onDefault && share >= HALF) break; // proven, so the other versions need no reading
	}
	let unreadable = !since || landings.some(({ body }) => body === undefined) || couldHold.some((pr) => pr.state !== "open" && (pr.files === null || (pr.state === "merged" && !pr.merge)));
	const best = landings.filter((landing) => landing.onDefault).reduce((a, b) => (b.share > a.share ? b : a), { share: 0, pullRequest: null as number | null });

	let moved: number | null = null;
	if (best.share === 0 && own.brought.length) for (const pr of ended) for (const file of pr.files ?? []) {
		if (moved !== null || file === path) continue;
		const there = text(start, file), body = text(pr.merge ?? today, file);
		if (there === undefined || body === undefined) { unreadable = true; continue; }
		const elsewhere = ownLines({ ...edit, added: own.brought }, there ?? "");
		if (elsewhere.brought.length && arrived(elsewhere, body) > 0) moved = pr.number;
	}
	const touching = (state: PullRequest["state"]) => ended.find((pr) => pr.state === state && pr.files?.includes(path))?.number ?? null;
	const now = text(today, path);
	return {
		best, unreadable, moved,
		stillThere: now === undefined || (now === null && !own.brought.length) ? null : arrived(own, now) >= HALF,
		mergedElsewhere: landings.find((landing) => !landing.onDefault && landing.share > 0)?.pullRequest ?? null,
		deletionUnclear: !own.brought.length && (landings.some(({ body }) => body === null) ||
			placed.some((other) => other.edit.number < edit.number && other.path === path && own.took.some((line) => other.edit.added.includes(line)))),
		guessed: item.doubt === "project-guessed",
		replacedBy: replacedBy(item, own.brought, placed),
		open: couldHold.find((pr) => pr.state === "open")?.number ?? null,
		merged: touching("merged"), closed: touching("closed"),
	};
}

/** The decision table. The first line that fits decides. README.md has it in words. */
function decide(e: Evidence): [Mark, Reason, number | null] {
	if (e.best.share >= HALF) return ["kept", "landed", e.best.pullRequest];
	if (e.best.share > 0) return ["unknown", "landed-in-part", e.best.pullRequest];
	if (e.mergedElsewhere !== null) return ["unknown", "merged-elsewhere", e.mergedElsewhere];
	if (e.moved !== null) return ["unknown", "moved", e.moved];
	if (e.unreadable) return ["unknown", "not-readable", null];
	if (e.deletionUnclear) return ["unknown", "deletion-unclear", null];
	if (e.guessed) return ["unknown", "project-guessed", null];
	if (e.replacedBy !== null) return ["dropped", "replaced-later", null];
	if (e.open !== null) return ["unknown", "pull-request-open", e.open];
	if (e.merged !== null) return ["dropped", "not-in-merge", e.merged];
	if (e.closed !== null) return ["dropped", "pull-request-closed", e.closed];
	return ["unknown", "no-landing-found", null];
}

/** Mark every edit by looking for its own lines in the commits that reached its project. */
export function judgeEdits(placed: readonly PlacedEdit[], projects: ReadonlyMap<string, Project>): EditVerdict[] {
	const texts = new Map<Project, Map<string, string | null | undefined>>();
	const reader = (project: Project): Text => {
		const known = texts.get(project) ?? new Map<string, string | null | undefined>();
		texts.set(project, known);
		return (ref, path) => {
			if (ref === null) return null;
			const key = `${ref}:${path}`;
			if (!known.has(key)) {
				const body = project.snapshot.read(ref, path);
				known.set(key, typeof body === "string" ? squash(body) : body);
			}
			return known.get(key);
		};
	};
	return placed.map((item): EditVerdict => {
		const project = item.project === null ? undefined : projects.get(item.project);
		const plain = { ...item, pullRequest: null, share: 0, stillThere: null, replacedBy: null };
		if (!project) return item.doubt || item.project !== null ? { ...plain, mark: "unknown", reason: "place-unknown" } : { ...plain, mark: "outside", reason: "outside-every-project" };
		const evidence = collect(item, project, placed, reader(project));
		if (typeof evidence === "string") return { ...plain, mark: "unknown", reason: evidence };
		const [mark, reason, pullRequest] = decide(evidence);
		return {
			...plain, mark, reason, pullRequest, share: evidence.best.share,
			stillThere: mark === "kept" ? evidence.stillThere : null,
			replacedBy: reason === "replaced-later" ? evidence.replacedBy : null,
		};
	});
}

export interface EditSummary { kept: number; dropped: number; unknown: number; outside: number; stillThere: number }

export function summarize(verdicts: readonly EditVerdict[]): EditSummary {
	const count = (mark: Mark) => verdicts.filter((verdict) => verdict.mark === mark).length;
	return { kept: count("kept"), dropped: count("dropped"), unknown: count("unknown"), outside: count("outside"), stillThere: verdicts.filter((verdict) => verdict.stillThere).length };
}

export function summaryLine(s: EditSummary): string {
	const outside = s.outside ? ` ${s.outside} more ${s.outside === 1 ? "was" : "were"} outside every project.` : "";
	return `${s.kept} kept, ${s.dropped} dropped, ${s.unknown} unknown. Still in the project today: ${s.stillThere}.${outside}`;
}
