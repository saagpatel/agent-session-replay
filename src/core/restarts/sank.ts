/** One restart from a saved step: it ran the project's tests, and they passed or not. */
export interface RestartTry { passed: boolean; seconds: number; turns: number | null; cost_usd: number | null; trouble: string | null; kept: string | null }
export interface Lamp { step: number; tool: string; tries: RestartTry[]; passes: number; green: boolean }
/** The result file sank writes after restarting a failed run from several of its steps. */
export interface RestartReport { session: string; project: string; model: string | null; made_at: string; verdict: string; lamps: Lamp[] }

type Json = Record<string, unknown>;
const object = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

/** Whether a dropped file claims to be a sank result, before anything else tries to read it as a session. */
export function isRestartReport(text: string): boolean {
	if (!/^\s*\{[\s\S]{0,200}"format"\s*:\s*"sank\//.test(text)) return false;
	try { return object(JSON.parse(text)); } catch { return false; }
}

export function parseRestartReport(text: string): RestartReport {
	const bad = (what: string): never => { throw new Error(`This restart report is damaged: ${what}.`); };
	const root: unknown = JSON.parse(text);
	if (!object(root)) return bad("it holds no report");
	if (root.format !== "sank/1") throw new Error("This restart report was written by a newer version of sank.");
	const string = (value: unknown, name: string) => typeof value === "string" ? value : bad(`${name} is missing`);
	const optional = <T extends "string" | "number">(value: unknown, type: T) => (typeof value === type ? value : null) as (T extends "string" ? string : number) | null;
	if (!Array.isArray(root.lamps) || root.lamps.length === 0) return bad("it has no lamps");
	const lamps = root.lamps.map((lamp: unknown): Lamp => {
		if (!object(lamp) || !Number.isSafeInteger(lamp.step) || (lamp.step as number) < 0 || !Array.isArray(lamp.tries) || lamp.tries.length === 0) return bad("a lamp has no step or no restarts");
		const tries = lamp.tries.map((item: unknown): RestartTry => {
			if (!object(item) || typeof item.passed !== "boolean") return bad("a restart does not say whether it passed");
			return { passed: item.passed, seconds: optional(item.seconds, "number") ?? 0, turns: optional(item.turns, "number"), cost_usd: optional(item.cost_usd, "number"), trouble: optional(item.trouble, "string"), kept: optional(item.kept, "string") };
		});
		// Counted here again, so the picture can never disagree with the restarts under it.
		const passes = tries.filter((item) => item.passed).length;
		return { step: lamp.step as number, tool: string(lamp.tool, "a lamp's tool"), tries, passes, green: passes * 2 > tries.length };
	});
	if (new Set(lamps.map((lamp) => lamp.step)).size !== lamps.length) return bad("two lamps share a step");
	return {
		session: string(root.session, "the session"), project: string(root.project, "the project"), model: optional(root.model, "string"),
		made_at: string(root.made_at, "the date"), verdict: string(root.verdict, "the verdict"), lamps: lamps.sort((a, b) => a.step - b.step),
	};
}

/** The step between the last green and the first red, when there is exactly one such place. */
export function sankAt(lamps: readonly Lamp[]): number | null {
	const greens = lamps.filter((lamp) => lamp.green).length;
	return greens > 0 && greens < lamps.length && lamps.slice(0, greens).every((lamp) => lamp.green) ? greens : null;
}
