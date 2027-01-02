/**
 * Small strict descriptions of transcript records: what a record may hold, and of what type.
 *
 * A parser still reads what it can from any line. These decide something else: whether the line was
 * understood. A field that is not described, a described field of another type, or a required field
 * that is missing means it was not, and the line is counted as skipped. So a shape nobody has seen
 * yet cannot slip through for being unknown.
 */

import type { Note } from "../types.ts";

export type Shape = (value: unknown) => boolean;

export const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export const text: Shape = (value) => typeof value === "string";
export const filled: Shape = (value) => typeof value === "string" && value !== "";
export const time: Shape = (value) => typeof value === "string" && Number.isFinite(Date.parse(value));
export const num: Shape = (value) => typeof value === "number" && Number.isFinite(value);
export const flag: Shape = (value) => typeof value === "boolean";
export const nothing: Shape = (value) => value === null;
export const object: Shape = isObject;
export const list: Shape = Array.isArray;
/** Held by the format and read by nobody here, so any value will do. */
export const unread: Shape = () => true;

export const oneOf = (...values: readonly unknown[]): Shape => (value) => values.includes(value);
export const either = (...shapes: readonly Shape[]): Shape => (value) => shapes.some((shape) => shape(value));
export const every = (item: Shape, atLeast = 0): Shape => (value) =>
	Array.isArray(value) && value.length >= atLeast && value.every(item);

/** Words in a field's name that can tell of something failed, cut off, refused or unfinished. */
const TELLING = new Set(("error errors abort aborted cut truncated refusal refused refusing denial denied incomplete fail failed failure " +
	"status exit interrupted cancel cancelled timed violations unanswered success").split(" "));
const tells = (name: string): boolean => name.split(/(?=[A-Z])|_/).some((word) => TELLING.has(word.toLowerCase()));

/** The only values such a field may hold and still be passed over: they say nothing went wrong. */
export const harmless: Shape = (value) => value === null || value === false || value === "completed" || (Array.isArray(value) && value.length === 0);

const told = (name: string, value: unknown): boolean => {
	if (!tells(name)) return true;
	// For a field that tells of success, `false` is the failure.
	if (/success/i.test(name)) return value === true || value === null;
	return harmless(value) || (/exit/i.test(name) && value === 0);
};

type Fields = Record<string, Shape>;

/** An object with these fields and no others. A name ending in `?` may be left out. */
/** What the line being looked at reports, each kind at its largest on that line. */
let heard: Map<Note, number> | undefined;
export const note = (kind: Note, count = 1): void => {
	heard?.set(kind, Math.max(heard.get(kind) ?? 0, count));
};

/** A field the viewer understands and repeats on the screen, so the line is not skipped for it. The
 * one declaration accepts the value and counts it, so nothing can be accepted and left unsaid. */
export function says(kind: Note, shape: Shape = unread): Shape {
	return aside((value) => {
		if (!shape(value)) return false;
		if (!harmless(value)) note(kind, Array.isArray(value) ? value.length : 1);
		return true;
	});
}

/** Whether a record fits, with what it reports added to `into`. A record that does not fit is counted as
 * skipped instead, so nothing of it is repeated. */
export function hear(check: () => boolean, into: Partial<Record<Note, number>>): boolean {
	heard = new Map();
	const fit = check();
	if (fit) for (const [kind, count] of heard) into[kind] = (into[kind] ?? 0) + count;
	heard = undefined;
	return fit;
}

/** For the tests: told, for each object a description looks at, which names it may pass over. */
export const watch: { at?: (value: object, names: string[]) => void } = {};
const asides = new WeakSet<Shape>();
const aside = (shape: Shape): Shape => (asides.add(shape), shape);

export function fields(spec: Fields, others?: Shape): Shape {
	const over = Object.entries(spec).filter(([, shape]) => asides.has(shape)).map(([name]) => name.slice(0, -1));
	const known = new Map(Object.entries(spec).map(([name, shape]) =>
		name.endsWith("?") ? [name.slice(0, -1), { shape, optional: true }] : [name, { shape, optional: false }]));
	return (value) => {
		if (!isObject(value)) return false;
		watch.at?.(value, over);
		for (const [name, { shape, optional }] of known) {
			if (!Object.hasOwn(value, name)) {
				if (!optional) return false;
			} else if (!shape(value[name])) return false;
		}
		// An object that may hold more still may not hold news of a failure.
		return Object.keys(value).every((name) => known.has(name) || (others !== undefined && told(name, value[name]) && others(value[name])));
	};
}

/** Names nothing reads. One whose own words tell of a failure may hold only a harmless value. */
export const passed = (names: string): Fields => Object.fromEntries(names.split(" ").filter(Boolean)
	.map((name) => [`${name}?`, aside((value) => told(name, value))]));

/** Names whose words suggest a failure and that cannot report one. Each use says why. */
export const cannotTell = (names: string): Fields =>
	Object.fromEntries(names.split(" ").filter(Boolean).map((name) => [`${name}?`, aside(() => true)]));

/** Names that can tell of one without saying so: harmless values only. */
export const quiet = (names: string): Fields =>
	Object.fromEntries(names.split(" ").filter(Boolean).map((name) => [`${name}?`, aside((value) => harmless(value))]));

/** An object whose `type` picks its description. A type with no description does not fit. */
export const byType = (kinds: Record<string, Shape>): Shape => (value) => {
	if (!isObject(value) || typeof value["type"] !== "string" || !Object.hasOwn(kinds, value["type"])) return false;
	return kinds[value["type"]]!(value);
};
