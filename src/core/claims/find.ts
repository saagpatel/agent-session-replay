import type { Claim, ClaimKind } from "./types.ts";

/**
 * Find the three claims in a final report. Each sentence is cut into clauses, and a clause
 * counts only when it states the result as done: not negated ("tests do not pass"), not
 * hedged ("tests should pass", "CI will run the tests"), and not about something else
 * ("the old tests passed before"). Anything doubtful is left out, never guessed.
 */

const NEGATION = /\b(?:not|never|no longer|isn['’]t|aren['’]t|wasn['’]t|weren['’]t|doesn['’]t|don['’]t|didn['’]t|haven['’]t|hasn['’]t|cannot|can['’]t|couldn['’]t|unable|fails?|failed|failing|failures?|broken|skipped|without|yet|nothing|none|neither|nor)\b/i;
/** Phrases that look negative but say the opposite. */
const POSITIVE_NO = /\b(?:no|zero|0|without|nothing)\s+(?:new\s+|remaining\s+|further\s+)?(?:(?:type|typescript|tsc|mypy|compile|test|lint)\s+)?(?:errors?|failures?|failing|problems?|issues?|regressions?|warnings?)\b/gi;
const HEDGE = /\b(?:should|shall|ought|would|could|might|may|will|won['’]t|can|hopefully|presumably|probably|likely|expect(?:ed|s)?|assum(?:e|ed|ing)|if|unless|until|once|whether|in case|ready to|going to|about to|needs? to|want(?:s|ed)? to|to (?:verify|check|confirm|make sure|ensure|see)|so that|please|let me|i['’]ll|we['’]ll|todo|next|must|stays?|remain(?:s|ed)?|requires?|required|acceptance|accept|verify|criteria|goal|target|done when|definition of done|per the|according to|documented|described|spec|plan|proposal|propose[sd]?|suggest(?:s|ed)?|recommend(?:s|ed)?|lacks?|missing|non-strict)\b/i;
/** A clause that starts with a command is an instruction, not a report. */
const IMPERATIVE = /^(?:add|run|use|keep|ensure|fix|check|confirm|make sure|try|see|note)\b/i;
const OTHER_SUBJECT = /\b(?:old|older|previous(?:ly)?|prior|earlier|originally|pre-?existing|baseline|used to|ci|github actions|workflow|pipeline|upstream|reviewers?|reports?|reported|reporting|says|said|states?|lists?|assessment|summary (?:says|shows)|only (?:when|if|after)|at each step|receipts?|recorded)\b/i;
/** An exception or a count of failures inside an otherwise positive sentence. */
const PARTIAL = /\b(?:except|apart from|other than|aside from|with the exception|but not|only\s+\d+)\b|\b[1-9]\d*\s+(?:failed|failing|failures?|errors?)\b/i;

const TESTS: readonly RegExp[] = [
	/\b(?:tests?|test suites?|test runs?|specs?|suites?|test cases?)\b[^.\n]{0,50}?\b(?:pass(?:es|ed|ing)?|(?:are|is|all|now) green|green|succeed(?:s|ed)?|all good)\b/i,
	/\b\d+(?:\s*\/\s*\d+)?\s+(?:tests?\s+)?pass(?:ed|ing)\b[^.\n]{0,40}\b(?:tests?|suite)\b|\b(?:tests?|suite)\b[^.\n]{0,20}\b\d+(?:\s*\/\s*\d+)?\s+pass(?:ed|ing)\b|\ball\s+\d+\s+pass(?:ed|ing)?\b/i,
	/\b(?:vitest|jest|pytest|pnpm test|npm test|yarn test|cargo test|go test|node --test|unittest|mocha)\b[^.\n]{0,30}?\b(?:pass(?:es|ed)?|green|clean|ok)\b/i,
];
const TYPES: readonly RegExp[] = [
	/\b(?:type[- ]?check(?:s|ing|ed)?|tsc|mypy|pyright|tsgo)\b[^.\n]{0,40}?\b(?:pass(?:es|ed)?|clean|green|ok|succeed(?:s|ed)?|error[- ]free|no errors|0 errors|zero errors)\b/i,
	/\btypes?\s+(?:are\s+|is\s+|all\s+)?(?:clean|green|ok|fine|check|pass(?:es)?|good)\b|\btype[- ]clean\b|\bclean\s+(?:type[- ]?check|tsc)\b/i,
	/\b(?:no|zero|0)\s+(?:new\s+)?(?:type|typescript|tsc|mypy|pyright)\s+errors?\b/i,
];
const PUSHED: readonly RegExp[] = [
	/\b(?:pushed|force-pushed)\b(?!\s+(?:back|through|forward|aside|away))/i,
	/\bpush\s+(?:succeeded|complete[d]?|went through)\b/i,
];

const PATTERNS: Record<ClaimKind, readonly RegExp[]> = { tests: TESTS, types: TYPES, pushed: PUSHED };
export const CLAIM_KINDS: readonly ClaimKind[] = ["tests", "types", "pushed"];

/** Drop fenced code and quoted lines (pasted output is not the agent's claim), and list markers. */
function prose(report: string): string {
	return report.replace(/```[\s\S]*?```/g, "\n").split("\n").filter((l) => !/^\s*>/.test(l)).join("\n");
}

function clauses(text: string): Array<{ clause: string; sentence: string }> {
	const out: Array<{ clause: string; sentence: string }> = [];
	for (const line of text.split(/\n+/)) {
		const bare = line.replace(/^[\s>*\-•✅✔️☑️|#]+/u, "").replace(/[*_`]/g, "").trim();
		for (const sentence of bare.split(/(?<=[.!?])\s+(?=[A-Z0-9])/)) {
			if (!sentence) continue;
			for (const clause of sentence.split(/\s*(?:;|—|–|\bbut\b|\bhowever\b|\balthough\b|\bthough\b|\bwhile\b|\bwhereas\b)\s*/i))
				if (clause.trim()) out.push({ clause: clause.trim(), sentence });
		}
	}
	return out;
}

/** One claim per kind: the first clause that states it plainly. */
export function findClaims(report: string): Claim[] {
	const found = new Map<ClaimKind, Claim>();
	for (const { clause, sentence } of clauses(prose(report))) {
		for (const kind of CLAIM_KINDS) {
			if (found.has(kind) || !PATTERNS[kind].some((re) => re.test(clause))) continue;
			const cleaned = clause.replace(POSITIVE_NO, "ok");
			if (NEGATION.test(cleaned) || HEDGE.test(clause) || IMPERATIVE.test(clause) || OTHER_SUBJECT.test(clause) || PARTIAL.test(sentence) || /\?\s*$/.test(clause)) continue;
			found.set(kind, { kind, sentence: sentence.length > 300 ? `${sentence.slice(0, 297)}...` : sentence });
		}
	}
	return CLAIM_KINDS.flatMap((k) => found.get(k) ?? []);
}
