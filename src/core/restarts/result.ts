import { COUNTED_ID, isObject, isText } from "../landed/result.ts";
import { MAX_RESULT_BYTES, resultKind, type ResultKind } from "../results.ts";
import { ATTR, type Trace } from "../types.ts";

/** The file sank writes after it restarted a failed run from several saved states, a few times each. */
const KIND: ResultKind = "sank";
const MAX_LAMPS = 100, MAX_TRIES = 100;
/** The tools whose calls get a saved state. An empty name is a state saved when the session was opened. */
const TOOLS: readonly unknown[] = ["", "Bash", "Edit", "MultiEdit", "Write", "NotebookEdit"];

export interface Lamp {
	/** Counts the saved states of the files, from 0. It is not a step number of this app. */
	step: number;
	tool: string;
	passes: number;
	tries: number;
	/** Restarts that broke off and did not pass. They say little about the files. */
	stopped: number;
	/** The tool call this state was saved after. Null when the file does not say. */
	call: string | null;
}

export interface RestartResult { session: string; made: string; lamps: Lamp[] }

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isAmount = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const isTime = (value: unknown): value is string => isText(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value.replace("Z", ".000Z");
const isTry = (raw: unknown): raw is { passed: boolean; trouble: string | null } => isObject(raw) && typeof raw.passed === "boolean" && isAmount(raw.seconds)
	&& (raw.turns === null || isCount(raw.turns)) && (raw.cost_usd === null || isAmount(raw.cost_usd))
	&& (raw.trouble === null || typeof raw.trouble === "string") && (raw.kept === null || (raw.passed && isText(raw.kept)));

function readLamp(raw: unknown): Lamp | null {
	if (!isObject(raw) || !isCount(raw.step) || !TOOLS.includes(raw.tool) || !Array.isArray(raw.tries) || !raw.tries.every(isTry)) return null;
	const { step, tries, tool_use_id: call = "" } = raw, passes = tries.filter(({ passed }) => passed).length;
	if (raw.passes !== passes || raw.green !== passes * 2 > tries.length || !(call === "" || isText(call))) return null;
	return { step, tool: raw.tool as string, passes, tries: tries.length, stopped: tries.filter(({ passed, trouble }) => !passed && trouble !== null).length, call: call || null };
}

/** Reads a file that anyone may have written. Throws a sentence for the screen when anything about it is off. */
export function readRestarts(text: string): RestartResult {
	const large = () => new Error("This restart result is too large."), damaged = () => new Error("This restart result is damaged or was changed.");
	if (text.length > MAX_RESULT_BYTES || new TextEncoder().encode(text).length > MAX_RESULT_BYTES) throw large();
	let raw: unknown;
	try { raw = JSON.parse(text); } catch { if (resultKind(text) === KIND) throw damaged(); }
	if (!isObject(raw) || typeof raw.format !== "string" || !raw.format.startsWith(`${KIND}/`)) throw new Error("This is not a restart result.");
	if (raw.format !== `${KIND}/1`) throw new Error("This restart result has another version than this app can read.");
	const { session, made_at: made } = raw;
	if (!isText(session) || !isTime(made) || !isText(raw.project) || !isText(raw.verdict) || !(raw.model === null || isText(raw.model)) || !Array.isArray(raw.lamps) || !raw.lamps.length) throw damaged();
	if (raw.lamps.length > MAX_LAMPS || raw.lamps.some((lamp) => isObject(lamp) && Array.isArray(lamp.tries) && lamp.tries.length > MAX_TRIES)) throw large();
	const lamps = raw.lamps.map(readLamp).filter((lamp) => lamp !== null), calls = lamps.flatMap(({ call }) => call ?? []);
	if (lamps.length !== raw.lamps.length || lamps.some(({ step }, i) => i > 0 && step <= lamps[i - 1]!.step) || new Set(calls).size !== calls.length) throw damaged();
	return { session, made, lamps };
}

/** Fewer tries than this from one step can come out alike by luck. */
const ENOUGH = 3;

/** What the lamps say together, in one sentence that is never surer than the tries. */
export function outcome(lamps: readonly Lamp[]): string {
	if (lamps.some(({ tries, stopped }) => tries - stopped < ENOUGH)) return `Not clear yet: at least one step has fewer than ${ENOUGH} usable tries, so luck could explain the lamps.`;
	if (lamps.some(({ passes, tries, stopped }) => passes > 0 && passes < tries - stopped)) return "Not clear: restarts from the same step both passed and failed.";
	const greens = lamps.filter(({ passes }) => passes > 0).length, good = lamps[greens - 1], bad = lamps[greens];
	if (!bad) return `The files were probably fine up to step ${good!.step}, and only the conversation was stuck.`;
	if (!good) return `Every restart failed: the task may be too hard, the tests may not work in a restored folder, or the damage ${bad.step === 0 ? "was there from the start" : `came earlier, by step ${bad.step}`}.`;
	if (lamps.slice(0, greens).some(({ passes }) => !passes)) return "Not clear: restarts from a later step passed although those from an earlier one failed.";
	return `Green turns red between step ${good.step} and step ${bad.step}: ${bad.step === good.step + 1 ? `step ${bad.step}` : `one of the steps ${good.step + 1} to ${bad.step}`} probably sank the run.`;
}

export interface RestartView extends RestartResult {
	/** The session has lines from after the result was made. */
	old: boolean;
	/** Lamps whose tool call is not in the open files. Their `call` is null here. */
	lost: number;
	/** Lamps of a tool call that the file does not name. */
	unnamed: number;
}

/** Puts a restart result beside its session. A lamp gets a step only by the id of its tool call, never by counting. */
export function openRestarts(text: string, { run, steps }: Pick<Trace, "run" | "steps">): RestartView {
	const { session, made, lamps } = readRestarts(text);
	if (session === "unknown" || session !== run.run_id) throw new Error("This restart result belongs to another session.");
	const tools = new Map(steps.filter(({ kind }) => kind === "tool_call").map(({ step_id, attributes }) => [step_id, attributes[ATTR.TOOL_NAME]]));
	const placed = lamps.map((lamp) => {
		if (lamp.call === null || COUNTED_ID.test(lamp.call) || !tools.has(lamp.call)) return { ...lamp, call: null };
		if (tools.get(lamp.call) !== lamp.tool) throw new Error("This restart result does not fit the steps of this session.");
		return lamp;
	});
	return {
		session, made, lamps: placed,
		old: Date.parse(run.ended_at ?? "") >= Date.parse(made) + 1000, // The file's time has no fractions of a second.
		lost: lamps.filter(({ call }, i) => call !== null && placed[i]!.call === null).length,
		unnamed: lamps.filter(({ call, tool }) => call === null && tool !== "").length,
	};
}
