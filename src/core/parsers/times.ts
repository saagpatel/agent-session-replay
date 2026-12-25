/** Oldest first. Times that cannot be read keep their place in the file. */
export const byTime = (a: string, b: string): number => (Date.parse(a) - Date.parse(b)) || 0;

/** Every sighting of a mode, in the order of time, reduced to the moments it changed. */
export function modeChanges(seen: ReadonlyArray<{ at: string; mode: string | null }>): Array<{ at: string; mode: string | null }> {
	return [...seen].sort((a, b) => byTime(a.at, b.at)).filter((mark, i, all) => i === 0 || mark.mode !== all[i - 1]!.mode);
}
