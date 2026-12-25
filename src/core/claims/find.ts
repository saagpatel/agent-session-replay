import type { Claim, ClaimKind } from "./types.ts";

/**
 * Find the three claims in a final report. A clause counts only when it states the result as
 * done, in English, in the agent's own words. Anything doubtful is left out, never guessed.
 */

/** "No errors", "0 failed" and the like say that all is well. */
const POSITIVE_NO = /\b(?:no|zero|0|without)\s+(?:new\s+|remaining\s+|further\s+)?(?:(?:type|typescript|tsc|mypy|pyright|compile|test|lint)\s+)?(?:errors?|failures?|failed|failing|problems?|issues?|regressions?|warnings?|skipped)\b/gi;
const NEGATION = /\b(?:not|never|no longer|cannot|unable|fail(?:s|ed|ing|ures?)?|broken|red|skip(?:s|ped)?|without|yet|nothing|none|neither|nor)\b|n['’]t\b|(?<![\w.])(?:no|zero|0)\s+(?:[\w-]+\s+){0,2}(?:tests?|specs?|suites?|types?|type[- ]?checks?|passed|passing|push\w*)\b/i;
const HEDGE = /\b(?:should|shall|ought|would|could|might|may|will|can|hopefully|presumably|probably|likely|seems?|appears?|expect(?:ed|s)?|assum(?:e|ed|ing)|if|when|unless|until|once|whether|in case|ready to|going to|about to|needs? to|needed|want(?:s|ed)? to|to (?:verify|check|confirm|make sure|ensure|see)|so that|please|let me|i['’]ll|we['’]ll|todo|next|must|stays?|remain(?:s|ed)?|requires?|required|acceptance|accept|verify|criteria|goal|target|done when|definition of done|per the|according to|documented|described|spec|plan|proposal|propose[sd]?|suggest(?:s|ed)?|recommend(?:s|ed)?|lacks?|missing|non-strict)\b/i;
/** A clause that starts like this is an instruction, not a report. */
const IMPERATIVE = /^(?:add|run|use|keep|ensure|fix|check|confirm|make (?:sure|that|it|this)|try|see|note)\b/i;
/** Another time, or somebody else's word. */
const OTHER = /\b(?:old|older|previous(?:ly)?|prior|before(?= (?:my|this|that|the (?:change|edit|fix|refactor|work))\b|\W*$)|earlier|originally|initially|yesterday|last (?:week|time|run)|at (?:first|the start)|pre-?existing|baseline|used to|was (?:green|clean)|were (?:green|clean|passing)|ci|github actions|workflow|pipeline|upstream|reviewers?|reports?|reported|reporting|says?|said|claim(?:s|ed)?|states?|lists?|assessment|summary (?:says|shows)|only (?:when|if|after)|at each step|receipts?|recorded)\b/i;
/** An exception or a count of failures inside an otherwise good sentence. */
const PARTIAL = /\b(?:except|apart from|other than|aside from|with the exception|but not|partly|partially|mostly)\b|\b(?:only|most|some|many|several|half|almost|nearly|a few|part)\s+(?:[\w'’-]+\s+){0,3}(?:tests?|specs?|suites?|types?|pass\w*)\b|\bpass\w* only\b|\b[1-9]\d*\s+(?:(?:tests?|are|still)\s+)*(?:failed|failing|failures?|errors?|skipped|broken)\b/i;
/** Common words of other languages. With one of them the English word lists above prove nothing. */
const FOREIGN = /\b(?:nicht|noch|sind|ist|und|oder|keine?|wurden?|alle|fuer|ohne|aber|sont|est|ne|pas|avec|dans|les|sans|mais|los|las|todos|todas|esta|pero|pasan|nao|foram|het|een|niet|zijn|geen|gli|sono|tutti)\b/i;
const ACCENTED = /(?![\0-\x7f])\p{L}/u;

const TESTS: readonly RegExp[] = [
	/\b(?:tests?|test suites?|test runs?|specs?|suites?|test cases?)\b(?!['’])[^.\n]{0,50}?\b(?:pass(?:es|ed|ing)?|(?:are|is|all|now) green|green|succeed(?:s|ed)?|all good)\b/i,
	/\b\d+(?:\s*\/\s*\d+)?\s+(?:tests?\s+)?pass(?:ed|ing)\b[^.\n]{0,40}\b(?:tests?|suite)\b|\ball\s+\d+\s+pass(?:ed|ing)?\b/i,
	/\b(?:vitest|jest|pytest|pnpm test|npm test|yarn test|cargo test|go test|node --test|unittest|mocha)\b[^.\n]{0,30}?\b(?:pass(?:es|ed)?|green|clean|ok)\b/i,
];
const TYPES: readonly RegExp[] = [
	/\b(?:type[- ]?check(?:s|ing|ed)?|tsc|mypy|pyright|tsgo)\b[^.\n]{0,40}?\b(?:pass(?:es|ed)?|clean|green|ok|succeed(?:s|ed)?|error[- ]free)\b/i,
	/\btypes?\s+(?:are\s+|is\s+|all\s+)?(?:clean|green|ok|fine|check|pass(?:es)?|good)\b|\btype[- ]clean\b|\bclean\s+(?:type[- ]?check|tsc)\b/i,
	/\b(?:no|zero|0)\s+(?:new\s+)?(?:type|typescript|tsc|mypy|pyright)\s+errors?\b/i,
];
const PUSHED: readonly RegExp[] = [/(?<!\b(?:which|that) )\b(?:pushed|force-pushed)\b(?!\s+(?:back|through|forward|aside|away))/i, /\bpush\s+(?:succeeded|completed?|went through)\b/i];
const PATTERNS: Record<ClaimKind, readonly RegExp[]> = { tests: TESTS, types: TYPES, pushed: PUSHED };
export const CLAIM_KINDS: readonly ClaimKind[] = ["tests", "types", "pushed"];

/** "3 of 5 tests pass" is no claim that they pass; "5/5" is. */
const shortCount = (s: string): boolean => [...s.matchAll(/\b(\d+)\s*(?:\/|of|out of)\s*(\d+)\b/g)].some((m) => m[1] !== m[2]);
/** Test claims about everything: nothing but these words stands before "tests". */
const ALL_TESTS = /(?:^|[,:(+]|\b(?:and|so|now|with|clean|green))\s*(?:(?:all|the|every|of|full|whole|entire|complete|project['’]s|\d+|\d+\/\d+)\s+)*(?:tests?|suites?|specs?|vitest|jest|pytest|(?:pnpm|npm|yarn|cargo|go) test|node --test|unittest|mocha)\b|\ball\s+\d+\s+pass/i;
/** The report itself names failures that are still there. */
const OPEN_FAILURES = /\b(?:still|remain\w*|known|pre-?existing|unrelated|expected|flaky)\b[^.\n]{0,60}\bfail|\bfail\w*\b[^.\n]{0,60}\b(?:remain\w*|pre-?existing|unrelated|known|expected|on main|already)\b/i;

/** The agent's own words: no code blocks, quoted lines, quotes or quoted results. */
function prose(report: string): string {
	return report.slice(-20_000).replace(/```[\s\S]*?(?:```|$)/g, "\n").split("\n").filter((line) => !/^\s*>/.test(line)).join("\n")
		.replace(/"[^"\n]{0,300}"|“[^”\n]{0,300}”/g, " … ").replace(/`([^`\n]{0,400})`/g, (_, code: string) => (/\b(?:pass(?:es|ed|ing)?|clean|green|pushed)\b/i.test(code) ? " … " : code)).replace(/[*_`]/g, "").replace(/[^\S\n]+/g, " ");
}

/** One claim per kind: the first clause that states it plainly. */
export function findClaims(report: string): Claim[] {
	const found = new Map<ClaimKind, Claim>();
	const text = prose(report);
	const open = OPEN_FAILURES.test(text);
	for (const line of text.split("\n"))
		for (const sentence of line.replace(/^[^\p{L}\p{N}]+/u, "").split(/(?<=[.!?]) (?=[A-Z0-9])/)) {
			if (sentence.length > 2_000 || FOREIGN.test(sentence) || ACCENTED.test(sentence)) continue;
			for (const clause of sentence.split(/;|—|–|\bbut\b|\bhowever\b|\balthough\b|\bthough\b|\bwhile\b|\bwhereas\b/i).map((c) => c.trim())) {
				const plain = clause.replace(POSITIVE_NO, "ok");
				if (NEGATION.test(plain) || HEDGE.test(plain) || IMPERATIVE.test(clause) || OTHER.test(clause) || PARTIAL.test(sentence) || shortCount(clause) || clause.endsWith("?")) continue;
				for (const kind of CLAIM_KINDS) {
					if (found.has(kind) || !PATTERNS[kind].some((re) => re.test(clause))) continue;
					const branch = kind === "pushed" ? /\bpush(?:ed)?\b[^.;\n]{0,60}?\b(?:to|branch|on) (?:origin\/)?((?:main|master|dev|develop|trunk)\b|[\w-]+\/[\w./-]*\w)/i.exec(clause)?.[1] : undefined;
					const whole = !open && (kind === "tests" ? ALL_TESTS.test(clause) : !/\bnew\b|\b(?:in|for|of) \S/i.test(clause) || kind === "pushed");
					found.set(kind, { kind, sentence: sentence.length > 300 ? `${sentence.slice(0, 297)}...` : sentence, whole, ...(branch ? { branch } : {}) });
				}
			}
		}
	return CLAIM_KINDS.flatMap((kind) => found.get(kind) ?? []);
}
