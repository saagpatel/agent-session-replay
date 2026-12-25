import { MAX_RESULT_BYTES, resultKind, type ResultKind } from "../results.ts";
import type { Run } from "../types.ts";
import type { EditVerdict, Mark, Reason } from "./verdict.ts";

/** The file scripts/landed.ts writes and the app opens beside a session. It never holds the text of an edit or a home folder. */
const KIND: ResultKind = "agent-session-replay-landed";
/** Version 2 can say that a call has no result. Version 1 took such an edit for a successful one. */
const FORMAT = `${KIND}/2`;
const MAX_EDITS = 10_000, MAX_PROJECTS = 500, MAX_TEXT = 4_096;

export interface ResultProject {
	name: string;
	/** What its edits were compared with: the remote's default branch, or the checked-out one of a project without a remote. */
	branch: "remote" | "checked-out" | null;
	commit: string | null;
}

export interface ResultEdit extends Pick<EditVerdict, "mark" | "reason" | "share" | "stillThere" | "replacedBy"> {
	number: number;
	step: string;
	/** The project's name, and the path inside it. Null when it has none, or when the path would name a home folder. */
	project: string | null;
	path: string | null;
}

export interface LandedResult { session: string; made: string; projects: ResultProject[]; edits: ResultEdit[] }

/** Every reason belongs to one mark. */
const MARK_OF: Record<Reason, Mark> = {
	"landed": "kept", "taken-out-later": "undone", "not-on-default-branch": "absent", "outside-every-project": "outside",
	"place-unknown": "unknown", "no-default-branch": "unknown", "before-unknown": "unknown", "already-there": "unknown", "too-small": "unknown", "call-without-result": "unknown",
	"landed-in-part": "unknown", "reworked": "unknown", "not-readable": "unknown", "deletion-unclear": "unknown", "project-guessed": "unknown",
};

/** Names from a session can hold signs that steer a terminal or turn text around. Show those as codes. */
export const visible = (text: string, keep = "") => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (sign) => (sign === keep ? sign : sign.split("").map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")));

/** Also finds a home folder inside a name, as in `-Users-me-app`. A home folder that is a link has two paths. */
function namesHome(text: string, homes: readonly string[]): boolean {
	const flat = (from: string) => `-${from}-`.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-");
	return homes.some((home) => flat(home) !== "-" && flat(text).includes(flat(home)));
}

export function writeResult(session: string, made: Date, verdicts: readonly EditVerdict[], compared: ReadonlyMap<string, { today: string | null; note: string | null }>, homes: readonly string[]): string {
	const names = new Map<string, string>(), taken = new Set<string>();
	for (const dir of compared.keys()) {
		const own = dir.slice(dir.lastIndexOf("/") + 1), plain = !own || homes.includes(dir) || namesHome(own, homes) ? "project" : own;
		let name = plain;
		for (let i = 2; taken.has(name); i++) name = `${plain} (${i})`;
		names.set(dir, name);
		taken.add(name);
	}
	const projects = [...compared].map(([dir, { today, note }]): ResultProject => ({ name: names.get(dir)!, branch: today === null ? null : note ? "checked-out" : "remote", commit: today }));
	const edits = verdicts.map((v): ResultEdit => ({
		number: v.edit.number, step: v.edit.stepId, project: v.project === null ? null : names.get(v.project)!,
		path: v.project === null || namesHome(v.path, homes) ? null : v.path,
		mark: v.mark, reason: v.reason, share: v.share, replacedBy: v.replacedBy, stillThere: v.stillThere,
	}));
	const text = `${visible(JSON.stringify({ format: FORMAT, session, made: made.toISOString(), projects, edits }))}\n`;
	readResult(text); // What the app would refuse is never written.
	return text;
}

type Fields = Record<string, unknown>;
export const isObject = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
export const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= MAX_TEXT;
const isReason = (value: unknown): value is Reason => typeof value === "string" && Object.hasOwn(MARK_OF, value);
const isTime = (value: unknown): value is string => isText(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;

function readProject(raw: unknown): ResultProject | null {
	if (!isObject(raw) || !isText(raw.name)) return null;
	const { name, branch, commit } = raw;
	if (branch === null && commit === null) return { name, branch, commit };
	return (branch === "remote" || branch === "checked-out") && isText(commit) && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) ? { name, branch, commit } : null;
}

function readEdit(raw: unknown, number: number, last: number, projects: ReadonlySet<string>): ResultEdit | null {
	if (!isObject(raw) || raw.number !== number) return null;
	const { step, project, path, reason, share, replacedBy, stillThere } = raw;
	if (!isText(step) || !isReason(reason) || raw.mark !== MARK_OF[reason]) return null;
	const mark = MARK_OF[reason], placed = reason !== "outside-every-project" && reason !== "place-unknown";
	if (placed ? !isText(project) || !projects.has(project) : project !== null) return null;
	if (path !== null && !(placed && isText(path))) return null;
	if (typeof share !== "number" || !(share >= 0 && share <= 1)) return null;
	if (stillThere !== null && !(mark === "kept" && typeof stillThere === "boolean")) return null;
	if (replacedBy !== null && !(typeof replacedBy === "number" && Number.isInteger(replacedBy) && replacedBy > number && replacedBy <= last)) return null;
	if ((mark === "undone") !== (replacedBy !== null)) return null;
	return { number, step, project: placed ? (project as string) : null, path, mark, reason, share, replacedBy, stillThere };
}

/** Reads a file that anyone may have written. Throws a sentence for the screen when anything about it is off. */
export function readResult(text: string): LandedResult {
	if (text.length > MAX_RESULT_BYTES || new TextEncoder().encode(text).length > MAX_RESULT_BYTES) throw new Error("This result is too large.");
	const damaged = () => new Error("This result is damaged or was changed. Make it again with scripts/landed.ts.");
	let raw: unknown;
	try { raw = JSON.parse(text); } catch { if (resultKind(text) === KIND) throw damaged(); }
	if (!isObject(raw) || typeof raw.format !== "string" || !raw.format.startsWith(`${KIND}/`)) throw new Error("This is not a result of scripts/landed.ts.");
	if (raw.format !== FORMAT) throw new Error("This result was made by another version of scripts/landed.ts. Make it again with the version that belongs to this app.");
	const { session, made } = raw;
	if (session === "unknown") throw new Error("This session has no id, so no result can be matched to it.");
	if (!isText(session) || !isTime(made) || !Array.isArray(raw.projects) || !Array.isArray(raw.edits)) throw damaged();
	if (raw.projects.length > MAX_PROJECTS || raw.edits.length > MAX_EDITS) throw new Error("This result is too large.");
	const last = raw.edits.length, projects = raw.projects.map(readProject).filter((project) => project !== null), names = new Set(projects.map(({ name }) => name));
	const edits = raw.edits.map((edit, i) => readEdit(edit, i + 1, last, names)).filter((edit) => edit !== null);
	if (names.size !== raw.projects.length || new Set(edits.map(({ step }) => step)).size !== last) throw damaged();
	return { session, made, projects, edits };
}

export interface LandedView extends Omit<LandedResult, "edits" | "session"> {
	/** The step is null when it is not in the files that are open. The path then comes from the result alone. */
	edits: Array<Omit<ResultEdit, "step"> & { step: string | null }>;
	/** The session has lines from after the result was made. */
	old: boolean;
	/** Edits of the open session that the result does not name. */
	missing: number;
}

/** The parser counts out such an id when a call has none. The count depends on which files are open, so it proves nothing. */
export const COUNTED_ID = /^ev\d+_tu\d+$/;

/** Puts a result beside the session it was made from. `files` gives the file of every edit in that session, by its step. */
export function openResult(text: string, run: Pick<Run, "run_id" | "ended_at">, files: ReadonlyMap<string, string>): LandedView {
	const { session, made, projects, edits } = readResult(text);
	if (session !== run.run_id) throw new Error("This result belongs to another session.");
	const steps = new Set(edits.map(({ step }) => step));
	return {
		made, projects,
		edits: edits.map((edit) => {
			const file = COUNTED_ID.test(edit.step) ? undefined : files.get(edit.step);
			return { ...edit, step: file === undefined ? null : edit.step, path: edit.path ?? file ?? null };
		}),
		old: Date.parse(run.ended_at ?? "") > Date.parse(made),
		missing: [...files.keys()].filter((step) => !steps.has(step)).length,
	};
}
