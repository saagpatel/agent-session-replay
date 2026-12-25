import { maybeWrapped, reworked, version, wrapped, type Version } from "./compare.ts";
import type { SessionEdit } from "./edits.ts";

/** Read-only view of one repository. Undefined always means: could not be read, so it proves nothing. */
export interface RepoSnapshot {
	/** A file at a commit that before or since gave. Null when it is absent there. */
	read(ref: string, path: string): string | null | undefined;
	/** The default branch just before this time. Null when it had no commit yet. */
	before(time: string): string | null | undefined;
	/** The commits after that one that changed a file on the default branch, newest first. */
	since(before: string | null, path: string): readonly string[] | undefined;
}

export interface Project {
	snapshot: RepoSnapshot;
	/** The default branch now. Null when git does not say which one that is. */
	today: string | null;
}

/** An edit with the project and the path inside it, or null for a file outside every project. */
export interface PlacedEdit {
	edit: SessionEdit;
	project: string | null;
	path: string;
	/** The project was guessed from the start of a removed folder's name, or is not known at all. */
	doubt?: "project-guessed" | "place-unknown";
}

export type Mark = "kept" | "undone" | "absent" | "unknown" | "outside";
export type Reason =
	| "landed" | "taken-out-later" | "not-on-default-branch" | "outside-every-project"
	| "place-unknown" | "no-default-branch" | "before-unknown" | "already-there" | "too-small"
	| "landed-in-part" | "reworked" | "not-readable" | "deletion-unclear" | "project-guessed";

export interface EditVerdict extends PlacedEdit {
	mark: Mark;
	reason: Reason;
	/** Share of the edit's own lines in the version on the default branch that decided. */
	share: number;
	/** Whether a kept edit is still in the project today. Null when that cannot be told. */
	stillThere: boolean | null;
	/** The later edit in the same session that took the last of these lines out again. */
	replacedBy: number | null;
}

const HALF = 0.5;
const NEARLY_ALL = 0.9;

/** The later edit after which nearly all of these lines were gone from the same file, neither put back nor reworked anywhere. */
function undoneBy(item: PlacedEdit, lines: readonly string[], placed: readonly PlacedEdit[], old: Version): number | null {
	const later = placed.filter(({ edit }) => edit.number > item.edit.number), taken = new Map<string, number>();
	for (const { edit } of later) for (const line of lines) {
		const same = edit.file === item.edit.file;
		if (edit.added.includes(line)) taken.delete(line);
		else if (same && (edit.whole !== null || edit.removed.includes(line)) && !taken.has(line)) taken.set(line, edit.number);
	}
	const enough = () => taken.size > 0 && taken.size >= lines.length * NEARLY_ALL;
	if (!enough()) return null;
	const added = [version(later.flatMap(({ edit }) => edit.added).join("\n"))];
	for (const line of taken.keys()) if (reworked(line, added, old)) taken.delete(line);
	return enough() ? Math.max(...taken.values()) : null;
}

/** All that is known about one edit, collected before anything is decided. */
interface Evidence {
	/** Share of its lines in the newest version with at least half of them, or else the largest share. */
	share: number;
	undoneBy: number | null;
	reworked: boolean;
	unreadable: boolean;
	/** For an edit that only removed lines: the whole file is gone, or the session itself had put a line there. */
	deletionUnclear: boolean;
	guessed: boolean;
	stillThere: boolean | null;
}

/** The versions of one file, each compared with the one before it. */
function fileHistory({ snapshot }: Project, path: string) {
	const bases = new Map<string, Version>(), known = new Map<string, Version | null | undefined>();
	return {
		base(ref: string | null): Version | undefined {
			const raw = ref === null ? null : snapshot.read(ref, path);
			if (raw === undefined) return undefined;
			if (!bases.has(raw ?? "")) bases.set(raw ?? "", version(raw ?? ""));
			return bases.get(raw ?? "");
		},
		since(ref: string | null, base: Version): ReadonlyArray<Version | null | undefined> | undefined {
			const refs = snapshot.since(ref, path);
			for (let i = (refs?.length ?? 0) - 1, older = base; i >= 0; i--) {
				if (!known.has(refs![i]!)) {
					const raw = snapshot.read(refs![i]!, path);
					known.set(refs![i]!, typeof raw === "string" ? version(raw, older) : raw);
				}
				older = known.get(refs![i]!) ?? older;
			}
			return refs?.map((commit) => known.get(commit));
		},
	};
}

/** Collects the evidence, or says why the edit cannot be judged. */
function collect(item: PlacedEdit, project: Project, placed: readonly PlacedEdit[], history: ReturnType<typeof fileHistory>): Evidence | Reason {
	const { edit, path } = item;
	if (project.today === null) return "no-default-branch";
	const start = edit.at === null ? undefined : project.snapshot.before(edit.at);
	const before = start === undefined ? undefined : history.base(start);
	if (start === undefined || before === undefined) return "before-unknown";
	const old = edit.removed.length ? version([...before.order, ...edit.removed].join("\n")) : before;
	const brought = edit.added.filter((line) => !wrapped(old, line)), took = edit.removed.filter((line) => before.lines.has(line));
	const own = brought.length ? brought : took;
	if (!own.length) return edit.added.length + edit.removed.length ? "already-there" : "too-small";

	const since = history.since(start, before), versions = (since ?? []).filter((v) => v !== null && v !== undefined);
	const unsure = new Set(own.filter((line) => reworked(line, versions, old)));
	const long = new Set(brought.filter((line) => maybeWrapped(line, versions)));
	const arrived = (v: Version | null | undefined) => {
		if (!v) return 0;
		if (brought.length) return brought.filter((line) => v.lines.has(line) || (long.has(line) && wrapped(v, line))).length / own.length;
		return took.filter((line) => (v.lines.get(line) ?? 0) < before.lines.get(line)! && !unsure.has(line)).length / own.length;
	};
	let share = 0;
	for (const v of since ?? []) if (share < HALF) share = Math.max(share, arrived(v));
	const now = since?.[0];
	return {
		share, undoneBy: undoneBy(item, brought, placed, old), reworked: unsure.size > 0,
		unreadable: !since || since.includes(undefined), guessed: item.doubt === "project-guessed",
		deletionUnclear: !brought.length && (since?.includes(null) ||
			placed.some((other) => other.edit.number < edit.number && other.path === path && took.some((line) => other.edit.added.includes(line)))),
		stillThere: now === undefined || (now === null && !brought.length) ? null : arrived(now) >= HALF,
	};
}

/** The decision table. The first line that fits decides. README.md has it in words. */
function decide(e: Evidence): [Mark, Reason] {
	if (e.share >= HALF) return ["kept", "landed"];
	if (e.undoneBy !== null) return ["undone", "taken-out-later"];
	if (e.share > 0) return ["unknown", "landed-in-part"];
	if (e.reworked) return ["unknown", "reworked"];
	if (e.unreadable) return ["unknown", "not-readable"];
	if (e.deletionUnclear) return ["unknown", "deletion-unclear"];
	if (e.guessed) return ["unknown", "project-guessed"];
	return ["absent", "not-on-default-branch"];
}

/** Mark every edit by looking for its own lines in the versions of its file on the default branch. */
export function judgeEdits(placed: readonly PlacedEdit[], projects: ReadonlyMap<string, Project>): EditVerdict[] {
	const verdicts: EditVerdict[] = [], files = new Map<string, number[]>();
	for (const [i, { project, path }] of placed.entries()) {
		const key = JSON.stringify([project, path]);
		files.set(key, [...(files.get(key) ?? []), i]);
	}
	// File by file, so that only one file's versions are held at a time.
	for (const members of files.values()) {
		const { project: name, path } = placed[members[0]!]!, project = name === null ? undefined : projects.get(name);
		const history = project && fileHistory(project, path);
		for (const i of members) {
			const item = placed[i]!, plain = { ...item, share: 0, stillThere: null, replacedBy: null };
			if (!project || !history) { verdicts[i] = item.doubt || name !== null ? { ...plain, mark: "unknown", reason: "place-unknown" } : { ...plain, mark: "outside", reason: "outside-every-project" }; continue; }
			const evidence = collect(item, project, placed, history);
			if (typeof evidence === "string") { verdicts[i] = { ...plain, mark: "unknown", reason: evidence }; continue; }
			const [mark, reason] = decide(evidence);
			verdicts[i] = { ...plain, mark, reason, share: evidence.share, stillThere: mark === "kept" ? evidence.stillThere : null, replacedBy: mark === "undone" ? evidence.undoneBy : null };
		}
	}
	return verdicts;
}

export type EditSummary = Record<Mark | "stillThere", number>;

export function summarize(verdicts: readonly EditVerdict[]): EditSummary {
	const count = (mark: Mark) => verdicts.filter((verdict) => verdict.mark === mark).length;
	return { kept: count("kept"), undone: count("undone"), absent: count("absent"), unknown: count("unknown"), outside: count("outside"), stillThere: verdicts.filter((verdict) => verdict.stillThere).length };
}

export function summaryLine(s: EditSummary): string {
	const outside = s.outside ? ` ${s.outside} more ${s.outside === 1 ? "was" : "were"} outside every project.` : "";
	return `${s.kept} kept, ${s.undone} undone by the session itself, ${s.absent} not on the default branch, ${s.unknown} unknown. Still there today: ${s.stillThere}.${outside}`;
}
