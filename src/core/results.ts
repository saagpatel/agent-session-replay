/** Result files of this project's tools that open beside a session. Each one says in `format` what it is: "<kind>/<version>". */
export type ResultKind = "agent-session-replay-landed";
const KINDS: readonly string[] = ["agent-session-replay-landed"] satisfies ResultKind[];

export interface ResultFile { kind: ResultKind; text: string }

/** Bytes a result file can have. Readers look at one byte more, so a longer file is seen as too large. */
export const MAX_RESULT_BYTES = 8_000_000;

/** What a file says it is, from its first signs. Null for a transcript and everything else. */
export function resultKind(text: string): ResultKind | null {
	const kind = /^\s{0,50}\{[^{}]{0,200}?"format"\s{0,9}:\s{0,9}"([\w-]{1,60})\//.exec(text.slice(0, 400))?.[1];
	return kind !== undefined && KINDS.includes(kind) ? (kind as ResultKind) : null;
}
