/**
 * Small strict descriptions of transcript records: what a record may hold, and of what type.
 *
 * A parser still reads what it can from any line. These decide something else: whether the line was
 * understood. A field that is not described, a described field of another type, or a required field
 * that is missing means it was not, and the line is counted as skipped. So a shape nobody has seen
 * yet cannot slip through for being unknown.
 */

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

type Fields = Record<string, Shape>;

/** An object with these fields and no others. A name ending in `?` may be left out. */
export function fields(spec: Fields, others?: Shape): Shape {
	const known = new Map(Object.entries(spec).map(([name, shape]) =>
		name.endsWith("?") ? [name.slice(0, -1), { shape, optional: true }] : [name, { shape, optional: false }]));
	return (value) => {
		if (!isObject(value)) return false;
		for (const [name, { shape, optional }] of known) {
			if (!Object.hasOwn(value, name)) {
				if (!optional) return false;
			} else if (!shape(value[name])) return false;
		}
		return Object.keys(value).every((name) => known.has(name) || (others?.(value[name]) ?? false));
	};
}

/** Names that may be there with any value: nothing reads them. */
export const passed = (names: string): Fields =>
	Object.fromEntries(names.split(" ").filter(Boolean).map((name) => [`${name}?`, unread]));

/** An object whose `type` picks its description. A type with no description does not fit. */
export const byType = (kinds: Record<string, Shape>): Shape => (value) => {
	if (!isObject(value) || typeof value["type"] !== "string" || !Object.hasOwn(kinds, value["type"])) return false;
	return kinds[value["type"]]!(value);
};
