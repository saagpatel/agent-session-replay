import { oneOf, readCommand } from "./shell.ts";
import type { Claim, ClaimKind } from "./types.ts";

/** Find the three claims in a final report. A clause counts only when it states the result as done, in English, in the agent's own words. These are safe lists: every word before the claim must be a known one, so a sentence about somebody else, or of a form not foreseen, gives none. */

/** "No errors", "0 failed" and the like say that all is well. */
const POSITIVE_NO = /\b(?:no|zero|0|without)\s+(?:new\s+|remaining\s+|further\s+)?(?:(?:type|typescript|tsc|mypy|pyright|compile|test|lint)\s+)?(?:errors?|failures?|failed|failing|problems?|issues?|regressions?|warnings?|skipped)\b/gi;
const NEGATION = /\b(?:not|never|no longer|cannot|unable|fail(?:s|ed|ing|ures?)?|broken|red|skip(?:s|ped)?|without|yet|nothing|none|neither|nor)\b|n['’]t\b|[❌✗✘]|(?<![\w.])(?:no|zero|0)\s+(?:[\w-]+\s+){0,2}(?:tests?|specs?|suites?|types?|type[- ]?checks?|passed|passing|push\w*)\b/i;
const HEDGE = /\b(?:should|shall|ought|would|could|might|may|will|can|hopefully|presumably|probably|likely|seems?|appears?|expect(?:ed|s)?|assum(?:e|ed|ing)|if|when|unless|until|once|whether|in case|ready to|going to|about to|needs? to|needed|want(?:s|ed)? to|to (?:verify|check|confirm|make sure|ensure|see)|so that|please|let me|i['’]ll|we['’]ll|todo|next|must|stays?|remain(?:s|ed)?|requires?|required|acceptance|accept|verify|criteria|goal|target|done when|definition of done|per the|according to|documented|described|spec|plan|proposal|propose[sd]?|suggest(?:s|ed)?|recommend(?:s|ed)?|lacks?|missing|non-strict|working (?:on|towards?))\b/i;
/** A clause that starts like this is an instruction, not a report. */
const IMPERATIVE = /^(?:add|run|use|keep|ensure|fix|check|confirm|make (?:sure|that|it|this)|try|see|note)\b/i;
/** Another time, or somebody else's word. */
const OTHER = /\b(?:old|older|previous(?:ly)?|prior|before(?= (?:my|this|that|the (?:change|edit|fix|refactor|work))\b)|before(?=\W*$)|earlier|originally|initially|yesterday|last (?:week|time|run)|at (?:first|the start)|pre-?existing|baseline|used to|was (?:green|clean)|were (?:green|clean|passing)|ci|github actions|workflow|pipeline|upstream|reviewers?|reports?|reported|reporting|says?|said|claim(?:s|ed)?|states?|lists?|assessment|summary (?:says|shows)|only (?:when|if|after)|at each step|receipts?|recorded)\b/i;
/** An exception or a count of failures inside an otherwise good sentence. */
const PARTIAL = /\b(?:except|all but|every\w* but|apart from|other than|aside from|with the exception|but not|partly|partially|mostly)\b|\b(?:only|most|some|many|several|half|almost|nearly|a few|part)\s+(?:[\w'’-]+\s+){0,3}(?:tests?|specs?|suites?|types?|pass\w*)\b|\bpass\w* only\b|\b[1-9]\d*\s+(?:(?:tests?|are|still)\s+)*(?:failed|failing|failures?|errors?|skipped|broken)\b/i;
/** Common words of other languages. With one of them the English word lists above prove nothing. */
const FOREIGN = /\b(?:nicht|noch|sind|ist|und|oder|keine?|wurden?|alle|fuer|ohne|aber|sont|est|ne|pas|avec|dans|les|sans|mais|los|las|todos|todas|esta|pero|pasan|nao|foram|het|een|niet|zijn|geen|gli|sono|tutti)\b/i;
const ACCENTED = /(?![\0-\x7f])\p{L}/u;

/** Words that may stand before a claim: small words, results, tools, and what an agent says it did. */
const WORDS = new Set(`a an the all both every each of and or & + = with plus also now still just then so already final full whole entire complete existing current my our its it these this here there are is was were been has have had do did as at on after in
	pass passes passed passing green clean cleanly ok okay done good fine success successful successfully succeeds succeeded works working ready exact exactly identical same no zero new errors error warnings warning failures failed findings issues exit code exits
	ruff lint linting linter linters lints format formatting formatted formatter clippy biome eslint prettier shellcheck mypy pyright tsc typescript strict type types typecheck type-check typechecks checks check checked checking build builds built
	test tests testing suite suites spec specs unit integration e2e end-to-end regression smoke golden release production pytest vitest jest cargo go npm pnpm yarn node swift xcodebuild unittest unittests uv python rust javascript gate gates local locally files lines cases seconds total count lib module modules full-suite cov coverage deselected warn audit tree remote origin github public private live checkout uncommitted fully including untouched base it's it’s re-run myself fast slow package
	i i've i’ve i'd we we've we’ve ran run runs reran re-ran rerun verified verify verification confirmed fixed added updated changed committed merged pushed tagged created opened rebased wrote removed finished completed implemented made cleaned bumped addressed deleted renamed moved landed
	repo repository tree working main branch branches commit commits change changes everything work code fix fixes file pr tag tags version docs readme head tip status result results summary state verdict tests: done: yes`.split(/\s+/));
/** Of these, what makes "the … tests" a part of the tests. */
const NARROW = /\b(?:new|unit|integration|e2e|end-to-end|regression|smoke|golden|existing|its|these|this|my|both|python|rust|javascript|node|release|production|file|files|fix|fixes)\b/i;
/** Languages, suites, tools and places. Next to a claim, one of them makes it a claim about that one. */
const LANGUAGES = /\b(?:python|rust|java|javascript|typescript|js|ts|go|golang|swift|ruby)\b/i;
const SUITES = /\b(?:unit|integration|e2e|end-to-end|regression|smoke|golden|ui|api|cli|backend|frontend)\b/i;
const PLACES = /\b(?:main|master|develop|dev|trunk|branch(?:es)?|checkout|worktree|live|release|production|staging|remote|origin|upstream|github|head|base|tree|public|private|repo(?:sitory)?|modules?|packages?|cargo|npm|pnpm|yarn|node|fast|slow|windows|linux|macos|ios|android)\b/i;
/** A path, a file or a commit. */
const PATHLIKE = [/[a-z]\S*\/|\/\S*[a-z]|\w_\w|\w\.[a-z]/i, /^\W*[0-9a-f]{7,40}\W*$/];
/** Runners that a report names in plain words. */
const RUNNER = /\b(?:(?:pnpm|npm|yarn|bun|make|cargo|go|swift) (?:run )?(?:tests?|typecheck|type-check|check-types|check|nextest)(?![\w-])(?::[\w:.-]+)?|node --test|(?:python3? -m )?(?:pytest|mypy|unittest)|vitest|jest|mocha|xcodebuild|playwright|cypress|tox|nox|ctest|rspec|phpunit|bats|karma|cargo-nextest|(?:dotnet|deno) test|(?:vue-)?tsc|tsgo|(?:based)?pyright)\b/gi;
const KNOWN_FORM = [/^\u2060/, /^--?\w/, /[\w)]\/[\w.]|\w_\w/, /\w\.[a-z]\w*$/, /^[0-9a-f]{7,40}$/];
const isKnown = (word: string): boolean => {
	const w = word.replace(/^[^\w#~@\u2060-]+/, "").replace(/[^\w%]+$/, "").toLowerCase();
	return w === "" || WORDS.has(w) || /^[#v~]?\d[\w.,:%/×-]*$/.test(w) || oneOf(KNOWN_FORM, w);
};
/** The runners of this kind in one command: their names, "?" for a run of a part or elsewhere, and null for a command this checker does not know. */
function runnersIn(kind: ClaimKind, command: string): string[] | null {
	const { stages } = readCommand(command.replace(/^unittest$/, "python3 -m unittest"), "/"), tools = stages.filter((s) => s.tool);
	return tools.length || stages.every((s) => s.effect !== "other") ? tools.flatMap(({ tool, folder }) => (tool!.kind !== kind ? [] : tool!.whole && folder === "/" ? tool!.name : "?")) : null;
}
const union = <T>(a: readonly T[] = [], b: readonly T[] = []): T[] => [...new Set([...a, ...b])];
const CODE = /\u2060[^ ]+/g, plainOf = (text: string): string => text.replace(CODE, " ").replace(RUNNER, " ");
const codesOf = (text: string): string[] => union(text.match(CODE) ?? []).map((c) => c.slice(1).replace(/\u00a0/g, " ").replace(/(?:[),:;]|(?<![./])\.)+$/, ""));
/** The runners that a text names, in code or in plain words. A command that this checker does not know counts as one when it looks like one. */
function runnersOf(kind: ClaimKind, text: string): string[] {
	const like = (command: string) => (kind === "tests" ? / (?:\S*[:/])?tests?\b|e2e/i.test(command) || (command.search(RUNNER) >= 0 && !/^\S*\w\.[a-z]\S*$/i.test(command)) : / \S*type-?check|\b(?:tsc|mypy|pyright|svelte-check)\b(?!\.)/i.test(command));
	const words = union(text.replace(CODE, " ").match(RUNNER) ?? []);
	return union([...codesOf(text).flatMap((c) => runnersIn(kind, c) ?? (like(c) ? "?" : [])), ...words.flatMap((w) => runnersIn(kind, w.toLowerCase()) ?? (kind === "tests" ? "?" : []))]);
}
/** What the whole report names, whatever it says about it: every runner, and "?" for a language or a suite. Words with a dot inside are files. */
function reportNames(kind: ClaimKind, report: string): string[] {
	const text = uncoded(report.slice(-20_000)).replace(/`([^`\n]{0,400})`/g, (_, code: string) => `\u2060${code.replace(/ /g, "\u00a0")} `).replace(/[^\S\u00a0]+|(?<!\w)_|_(?!\w)/g, " ");
	const words = plainOf(text).split(" ").filter((w) => !/\w\.[a-z]/i.test(w)).join(" ");
	return union(runnersOf(kind, text), oneOf(kind === "tests" ? [LANGUAGES, SUITES] : [LANGUAGES], words) ? ["?"] : []);
}
/** Between "tests" and the result, and right after the result, only these keep the claim about everything. */
const BETWEEN = /^(?:[\s,:()=\d./→]|\b(?:are|is|all|now|still|also|again|both|and|run|runs|suite|tests|collected|count|total|exit|code|status|result|remain)\b|—)*$/i;
const PLACE = /^[\s,]*(?:in|for|of|under|from|within|inside|at|on|that|covering|around|against)\b/i;
/** A place, a commit or a condition makes a claim one about a part: "on main", "at commit 1234abc", "with my change reverted". */
const PLACED = /\b(?:on|in|at|with|without|within|inside|under|from|for|of|after|before|against|using|across|through|during|via|that|which|excluding)\b/i;
/** What follows the result: nothing, a small word, an aside or a next statement, and none of them with a place. */
function endsPlainly(after: string): boolean {
	const rest = after.replace(/\bin \d[\w.]*/gi, " ").replace(/^(?:\s+(?:locally|again|now|cleanly|too|as well))+\b/i, "").trim();
	return rest === "" || (/^(?:[^\w\s]|and\b)/i.test(rest) && !PLACED.test(rest.split(/(?<=\w)\s*[,;]|\band (?=(?:i|we|pushed|committed)\b)/i)[0]!));
}

const TESTS: readonly RegExp[] = [
	/\b(?:tests?|test suites?|test runs?|specs?|suites?|test cases?)\b(?!['’])(?<between>[^.\n]{0,50}?)\b(?:pass(?:es|ed|ing)?|green|succeed(?:s|ed)?|all good)\b/i,
	/\b\d+(?:\s*\/\s*\d+)?\s+(?:tests?\s+)?pass(?:ed|ing)\b(?=[^.\n]{0,40}\b(?:tests?|suite)\b)|\ball\s+\d+\s+pass(?:ed|ing)?\b/i,
	/\b(?:vitest|jest|pytest|pnpm\stest|npm\stest|yarn\stest|cargo\stest|go\stest|node\s--test|unittest|mocha)\b(?<between>[^.\n]{0,30}?)\b(?:pass(?:es|ed)?|green|clean|ok)\b/i,
	/\btest count: \d+ pass(?:ed|ing)\b/i,
	/(?<!\w )\b\d[\d,]{0,9} tests?, (?:0|no|zero) (?:failures|failed|errors)\b/i,
];
const TYPES: readonly RegExp[] = [
	/\b(?:type[- ]?check(?:s|ing|ed)?|tsc|mypy|pyright|tsgo)\b(?<between>[^.\n]{0,40}?)\b(?:pass(?:es|ed)?|clean|green|ok|succeed(?:s|ed)?|error[- ]free)\b/i,
	/\btypes?\s+(?:are\s+|is\s+|all\s+)?(?:clean|green|ok|fine|check|pass(?:es)?|good)\b|\btype[- ]clean\b|\bclean\s+(?:type[- ]?check|tsc)\b/i,
	/\b(?:no|zero|0)\s+(?:new\s+)?(?:type|typescript|tsc|mypy|pyright)\s+errors?\b/i,
];
const PUSHED: readonly RegExp[] = [/\b(?:pushed|force-pushed)\b(?!\s+(?:back|through|forward|aside|away))/i, /\bpush\s+(?:succeeded|completed?|went through)\b/i];
const PATTERNS: Record<ClaimKind, readonly RegExp[]> = { tests: TESTS, types: TYPES, pushed: PUSHED };
export const CLAIM_KINDS: readonly ClaimKind[] = ["tests", "types", "pushed"];

/** "3 of 5 tests pass" is no claim that they pass; "5/5" is. */
const shortCount = (s: string): boolean => [...s.matchAll(/\b(\d+)\s*(?:\/|of|out of)\s*(\d+)\b/g)].some((m) => m[1] !== m[2]);
/** Words that may qualify a claim, wherever in the report they stand. Broad on purpose: with one of them the session cannot make the report untrue, and a claim that the session proves stays true. */
const RESERVATION = /\b(?:fail\w*|red|break\w*|broke\w*|errors?|skip\w*|flak[ey]\w*|known|remain\w*|still|yet|not|cannot|never|except\w*|but|however|(?:al)?though|local\w*|only|later|then|after\w*|before|since|re-?r[ua]n\w*|un(?:pushed|committed|verified|tested|finished)|to-?do|to do|needs?|needed|missing|pending|until|unless|without|partial\w*|pre-?existing|revert\w*)\b|n['’]t\b|[❌✗✘]/i;
const NONE = /\b(?:no|zero|0|without(?: any)?)\s+(?:[\w-]+\s+){0,2}?(?:errors?|failures?|failed|failing|skipped)\b/gi;
const uncoded = (report: string): string => report.replace(/```[\s\S]*?(?:```|$)/g, "\n");
/** Anywhere outside code blocks: in lists, tables and quotes as well. */
const reserves = (report: string): boolean => RESERVATION.test(uncoded(report).replace(NONE, " "));

/** Branch-like names: main and the like, a slash that is no path or address, and what stands next to "branch". */
const isPath = (word: string): boolean => /^(?:src|tests?|lib|docs?|scripts?|packages|apps?|node_modules|dist|bin)\//i.test(word) || /\.[a-z]{1,5}$/i.test(word);
function namesIn(text: string): string[] {
	const names = new Set<string>(), plain = text.replace(/\u2060|\b(?:[\w-]{1,60}\.){1,6}[a-z]{2,}\/\S*/g, " ");
	for (const raw of plain.split(/[\s\u00a0,;:()]+/)) {
		const word = raw.replace(/^[^\w/.~]+/, "").replace(/\W+$/, "").replace(/^(?:origin|upstream)\//, "");
		if (/^(?:main|master|develop|dev|trunk)$/.test(word) || (/^\w[\w.-]*(?:\/[\w.-]+)+$/.test(word) && !/^[\d/]+$/.test(word) && !isPath(word))) names.add(word);
	}
	for (const m of plain.matchAll(/\bbranch(?:es)?[\s:(]{1,3}(?:named |called )?([\w][\w./-]*)/gi)) { const word = m[1]!.replace(/\W+$/, "").replace(/^origin\//, ""); if (!/^(?:is|are|was|were|has|have|and|or|to|on|in|at|with|for|from|by|that|which|so|now|also|already|pushed|merged|committed|created|tip|head|name|protection|exists?|commits?|changes?|it|i|we|the|a)$/i.test(word)) names.add(word); }
	for (const m of plain.matchAll(/(?<![\w./-])([\w.-]{0,80}[\d-][\w.-]{0,80}) branch\b/g)) if (!/^\d+$/.test(m[1]!)) names.add(m[1]!);
	return [...names];
}
/** "142 tests", "142/142", "142 passed": every number of tests in the clause. */
const countsIn = (clause: string): number[] => [...clause.matchAll(/\b(\d[\d,]{0,9})(?:\s*(?:\/|of)\s*\d[\d,]*)?\s+(?:(?:[a-z-]+\s+){0,2}tests?\b|pass(?:ed|ing)?\b)|\btests?:?\s+(\d[\d,]{0,9})\s+pass/gi)].map((m) => Number((m[1] ?? m[2]!).replaceAll(",", "")));

const NAME = String.raw`(?:origin/)?([\w][\w./-]*)`, SMALL = "(?:(?:the|my|our|this|that|these|those|all|both|every|new|latest|final|last|\\d+)\\s+)*";
/** What can be pushed without being a branch: "the fix for the parser". */
const THING = [/^(?:(?:everything|all|it|them|both|(?:pr )?#\d+))?$/i, new RegExp(`^${SMALL}(?:branch|branches|commits?|changes?|fix(?:es)?|work|code|updates?|edits?|repo|repository|result)(?!\\S|\\s+branch)`, "i")];
const TRUNK = /^(?:main|master|dev|develop|trunk)$/i;
/** "Pushed.", "I pushed the branch to main.", "Everything is committed and pushed." */
const BARE = /^(?:(?:I|we)(?:['’]ve| have)? )?(?:(?:everything|the branch|all changes|it) (?:is |are |has been )?)?(?:committed and )?(?:force-)?pushed(?: (?:everything|the branch|it))?(?: to \S+(?: \S+)?)?\W*$/i;
const COMMITS = /\bcommit|\b(?=[a-f]*\d)[0-9a-f]{7,40}\b/gi;
/** The branch that the words next to "pushed" name, undefined when they name none. "?" stands for one that cannot be read, and `null` for something that is not pushed with git at all. */
function branchOf(before: string, after: string): string | undefined | null {
	const target = targetOf(after);
	if (target !== undefined) return target;
	const object = after.replace(/\u2060/g, "").split(/[,;:()]|\.(?:\s|$)|\s(?:and|with|as|at|in|via|after|so|to|onto|on)\s/)[0]!.trim();
	const named = new RegExp(`^(?:the\\s+)?(?:branch\\s+)?${NAME}(?:\\s+branch)?$`, "i").exec(object);
	if (!oneOf(THING, object)) return named ? (/[/\d-]/.test(named[1]!) || TRUNK.test(named[1]!) || /\bbranch\b/i.test(object) ? named[1] : "?") : /^\s/.test(after) && object.includes(" ") ? null : "?";
	if (object !== "") return undefined;
	// "Branch feat/y is pushed": the subject names it, unless the subject is the agent.
	const subject = before.split(/[,:;()]/).at(-1)!.replace(/\s+(?:(?:is|are|was|were|has|have|been|now|also|already|all|both|just)\s*)+$/i, "").trim();
	if (subject === before.split(/[,:;()]/).at(-1)!.trim()) return undefined;
	const names = subject.split(/\s+/).filter((w) => (w.startsWith("\u2060") || /\w\/\w/.test(w) || TRUNK.test(w))).map((w) => w.replace(/^\u2060?(?:origin\/)?/, ""));
	return names.length > 1 ? "?" : names[0] ?? (oneOf(THING, subject.replace(/^(?:committed|merged|tagged)\s+/i, "")) || /\b(?:committed|merged|tagged)$/i.test(subject) ? undefined : "?");
}
function targetOf(after: string): string | undefined {
	const words = after.replace(/\u2060/g, "").split(/[,;()]|\.(?:\s|$)|:\s|\s(?:and|with|as|at|in|via|for|after|so)\s/)[0]!.trim();
	const target = /(?:^|\s)(?:onto|to|on)\s+(.+)$/i.exec(words)?.[1];
	if (target === undefined) return undefined;
	if (/^[^,;()]*\band (?:origin\/)?(?:main|master|[\w-]+\/[\w-]+)\b/.test(after.replace(/\u2060/g, ""))) return "?";
	if (/^(?:https?:\/\/|git(?:hub|lab)\b)/i.test(target) || /^(?:(?:the |its |my )?(?:remote|origin|upstream)|(?:the )?(?:(?:same|feature|existing|open|pr|current) )?(?:branch|pr)|(?:the )?(?:pr |pull request )?#\d+)$/i.test(target)) return undefined;
	return /^(?:the\s+)?(?:branch\s+)?(?:(?:origin|upstream)[\s/])?(?:branch\s+)?([\w][\w./-]*?)(?:\s+branch)?$/i.exec(target)?.[1] ?? "?";
}

/** Options that a report names and that leave nothing out. */
const PLAIN_FLAG = /^(?:-[qvs]+|--noEmit|--run|--silent|--test)$/;
/** What the agent did first: "I refactored the parser and all tests pass". What follows must still be a claim on its own. */
const DID_FIRST = /^(?:I|We|I['’]ve|We['’]ve) (?:also |then |now )?(?:added|changed|cleaned|committed|completed|extracted|finished|fixed|implemented|merged|moved|rebased|refactored|removed|renamed|replaced|rewrote|simplified|split|updated|wrote) (?!(?:[^ ]+ ){0,7}(?:that|which|who|so|because|when|where|to|until|if|for)\b)(?:[\w\u2060\u00a0./'-]+ ){1,8}?and (?=\S)/;
/** The same with a thing as the subject: "The gap is closed, and all tests pass". Not when the first part names a person, a program or a place, or would itself be no plain report. */
const THING_FIRST = /^(?:The|This|That|These|Both|All|Every|Everything)(?: [^ ,:()]+){0,14}? (?:is|are|was|were|has been|have been)(?: [^ ,:()]+){1,14}, and (?=\S)/;
const SOMEBODY = /\b(?:by|confirm\w*|found|finds|told|tells|asked|wrote|writes|thinks?|believes?|agents?|helpers?|bots?|sessions?|runner|author|maintainer|user|team|you|your|they|their|he|she|others?|another|that|which|who|so|because|to|ago)\b/i;
function afterFirst(said: string): string {
	const first = THING_FIRST.exec(said)?.[0];
	if (first === undefined) return said.replace(DID_FIRST, "");
	return / [A-Z]/.test(first) || oneOf([NEGATION, HEDGE, OTHER, SOMEBODY, PLACED, PLACES, LANGUAGES, SUITES], first.slice(first.indexOf(" "))) ? said : said.slice(first.length);
}
/** Other ways to say that a type check is clean, or that a run passed. */
const SAME = (clause: string): string => apart(clause.replace(/(\b(?:tsc|mypy|pyright|type-?check)\b[^,.;:]{0,40}?) (?:(?:reports|shows|finds|found|reported) (?:no|0|zero) (?:type )?errors|exit(?:s|ed) (?:with )?(?:code )?0)\b/i, "$1 is clean").replace(/\b(tsc|mypy|pyright) (?:no|0|zero) (?:type )?errors\b/i, "$1 is clean")
	// "The suite gives 142 passed", and a linter's folders: "`ruff check src tests` clean".
	.replace(/(\b(?:suite|tests) )(?:gives|gave|shows|showed) (?=(?:all )?\d[\d,]{0,9} (?:tests )?passed\b)/i, "$1")
	.replace(LINT_CODE, (code) => code.replace(/\u00a0(?:tests?|specs?)\/?(?![\w./-])/g, "")));
const LINT_CODE = /\u2060(?:uv\u00a0run\u00a0)?(?:[\w./-]{1,80}\/)?(?:ruff|eslint|biome|prettier)(?:\u00a0[^\s&|;]{1,80}){1,8}/g;
/** "The tests, the lint and the build pass": each of them passes. The verb must be one for several things, and nothing may stand before the list, so "I ran the tests and the build passes" is no such list. */
const TOLD = String.raw`(?:(?:the|all|its|both|full|whole|entire|\d[\d,]{0,9}) ){0,4}`, SIDE = String.raw`(?:the )?(?:production )?(?:build|lint|linter|linting|formatting|ruff|biome|eslint|clippy|prettier|settings check|\u2060(?:uv\u00a0run\u00a0)?(?:ruff|eslint|biome|prettier)[^\s&|;]{0,20}(?:\u00a0[^\s&|;]{1,80}){0,8})`;
const PART = `(?:${TOLD}(?:tests|test suite|(?:pytest |vitest )?suite|types|type[- ]?checks?|typecheck|mypy|pyright|tsc)(?: \\(\\d[\\d,]{0,9} tests\\))?|${SIDE})`;
const LIST = new RegExp(`^((?:[^,:;()]{1,40}: |On \\S{1,80} )?)(${PART}(?:, ${PART}){0,6},? (?:and|plus|\\+) ${PART})((?: (?:both|all|now|also|are)){0,3} (?:pass|passed|green|clean|ok))(?![\\w-])`, "i");
const ONLY_SIDE = new RegExp(`^${SIDE}$`, "i");
const apart = (clause: string): string => {
	const [all, start, list, result] = LIST.exec(clause) ?? [];
	if (all === undefined) return clause;
	const kept = list!.split(/,? (?:and|plus|\+) |, /).filter((p) => !ONLY_SIDE.test(p)), rest = clause.slice(all.length);
	// "… pass in packages/a" is said of each of them.
	return kept.length ? `${start}${kept.map((p) => p + result).join(`${rest.split(/[,;]| and /)[0]!}, `)}${rest}` : clause;
};
/** "`make check` passes: 142 tests, strict mypy": a gate of the project that names what it holds. What it ran is not shown, so this claim is about a part. */
const GATE = /^((?:[^,:;()]{1,40}: |On (?:the (?:final|last) commit|\S{1,80}),? )?)(?:\u2060(?:(?:make|pnpm|yarn|npm)\u00a0(?:run\u00a0)?(?:check|verify|gate)|(?:\.\/)?scripts\/(?:check|verify|gate)\.sh)|(?:the |all )?(?:full |final )?(?:checks?|gates?))(?: \([^()]{1,200}\))?(?:(?:,|,? and) \u2060[^\s,]{1,80}(?:\u00a0[^\s,]{1,80}){0,8}){0,5}(?: (?:now|all|also)){0,2} (?:pass(?:es|ed)?|(?:is|are) (?:green|clean)|exits? 0)\b/i;
const HOLDS = { tests: /[\s(](?:\d{1,9}\/)?\d[\d,]{0,9} (?:(?:unit|python|rust|swift|vitest|web|pytest) )?tests(?:[,.)]| and | on )/i, types: /[\s(](?:mypy|pyright|tsc|type[- ]?check(?:ing)?)(?:[,.)]| and | clean)/i };
function readGate(kind: ClaimKind, clause: string): Omit<Claim, "sentence" | "reserved"> | undefined {
	const m = kind === "pushed" ? null : GATE.exec(clause);
	if (!m || kind === "pushed" || !m[1]!.split(" ").every(isKnown)) return undefined;
	const rest = clause.slice(m[0].length), inside = /\(([^()]*)\)/.exec(m[0])?.[1], told = inside ?? /^(?: locally)?(?: on \u2060?[\w./-]+)?(?:: | with | \()(.*)$/.exec(rest)?.[1];
	if (told === undefined || !HOLDS[kind].test(` ${told}.`)) return undefined;
	const counts = kind === "tests" ? countsIn(told) : [];
	return { kind, ...(counts.length ? { counts: counts.map((n): [number] => [n]) } : {}), about: ["?"], whole: false };
}

/** Further words of a heading that promises results. */
const HEADING = /^(?:what|where|things?|stands?|i|outcome|proof|proven|shipped|recap|evidence|accomplished|statuses|tested|overall|output)\W*$/i;
/** "How I checked it:" */
const HOW = /^how (?:i|we) (?:checked|verified|tested) (?:it|this)$/i;

/** The report line by line, without code blocks. `own` are the agent's own results: no quotes, tables, open boxes, or lists under a heading that does not promise results. */
function prose(report: string): Array<{ text: string; item: number; head: string; own: boolean }> {
	const lines: ReturnType<typeof prose> = [];
	let results = true, later = false, at = 0, head = "";
	for (const raw of uncoded(report.slice(-20_000)).split("\n")) {
		const line = raw.replace(/[^\S\n]+/g, " ").trim(), item = /^(?:[-*•+]|\d+[.)]) /.test(line);
		// Wrapped lines belong to one item.
		if (!line || item || line.startsWith("#")) at++;
		if (!line) continue;
		let own = !/^[>|]/.test(line) && !/^(?:[-*•+]|\d+[.)]) \[ \]/.test(line);
		if (own && (/^#{1,6} /.test(line) || /^(?:\*\*[^*]+\*\*:?|[^.]{1,120}:)$/.test(line))) {
			head = line.replace(/`/g, "");
			later = /\b(?:next|to[- ]?do|definition|requirements?|remaining|left|open|pending|later|follow-?ups?|acceptance|criteria|plan(?:ned)?|blocked|needs?|before)\b/i.test(line);
			const title = line.replace(/^#+ /, "").replace(/[*:]/g, "");
			results = !later && (HOW.test(title) || title.split(" ").every((w) => isKnown(w) || HEADING.test(w))) && /\b(?:done|verified|verification|results?|status|state|checks?|checked|summary|tests?|testing|gates?|shipped|landed|chang(?:es|ed)|fixed|proof|outcome|built|passed|completed?|recap|evidence|proven|merged|clean|works?|stands?|finished|accomplished|commits?)\b/i.test(line);
			own = !/:$/.test(line) && !line.startsWith("#");
		}
		lines.push({ own: own && !later && (!item || results), item: at, head, text: line.replace(/^(\S+ )\[x\] /i, "$1").replace(/\[([^\]\n]{1,200})\]\([^)\n]{1,500}\)/g, "$1").replace(/"[^"]{0,300}"|“[^”]{0,300}”/g, " … ")
			// Code keeps together as one known word, unless it is itself a quoted result.
			.replace(/`([^`]{0,400})`/g, (_, code: string) => (/\b(?:pass(?:es|ed|ing)?|clean|green|pushed)\b/i.test(code) ? " … " : `\u2060${code.replace(/ /g, "\u00a0")}`)).replace(/[*_`]/g, "")
			// "`pnpm test` — 142 passed": the command is the subject of the count.
			.replace(/^((?:[-•+]|\d+[.)]) )?(\u2060(?:(?:npx|pnpm|uv\u00a0run)\u00a0)?(?:(?:pnpm|npm|yarn|cargo|go)\u00a0test|pytest|vitest|jest|tsc|mypy|pyright)[\w\u00a0=-]*) ?(?:—|–|-|→|->|=>|:) (?=\d+ passed\b|(?:\d+\/\d+ )?(?:pass|passed|clean|green)(?!\W{0,3}\w))/i, "$1$2: ") });
	}
	return lines;
}

function read(kind: ClaimKind, clause: string, beside: boolean, head: string): Omit<Claim, "sentence" | "reserved"> | undefined {
	for (const pattern of PATTERNS[kind]) {
		const m = pattern.exec(clause);
		if (!m) continue;
		const before = clause.slice(0, m.index).replace(/\([^()]*\)/g, " "), after = clause.slice(m.index + m[0].length), words = before.split(" ").filter(Boolean);
		// "It pushed" and "pushed by …" are about somebody or something else.
		if (/\bby (?!me\b|hand\b)/i.test(after) || (kind === "pushed" && /\b(?:it|this|these) (?:also |then |just )?$/i.test(before))) return undefined;
		if (kind === "pushed") {
			// "The release-2 branch is pushed": the name itself need not be a known word.
			const rest = before.replace(/(?:^|(?<=[,:;] ))(?:the )?(?:branch )?[\w./-]+(?: branch)? (?=(?:is|was|has been) (?:now |also |already )?$)/i, ""), branch = branchOf(before, after);
			if (branch === null || !rest.split(" ").every(isKnown)) return undefined;
			return { kind, bare: BARE.test(clause), whole: /\beverything\b/i.test(before) || /\ball\s+(?:\w+\s+){0,2}$/i.test(before) || /^\s+(?:everything|all)\b/i.test(after), ...(branch === undefined ? {} : { branch }) };
		}
		const phrase = before.split(/[,:;()+]|\band\b/).at(-1)!;
		// "ruff check src tests passes" speaks of a linter and names a folder.
		if (kind === "tests" && /\b(?:ruff|lint\w*|eslint|biome|clippy|prettier|format\w*|checks?|mypy|pyright|tsc|builds?)\b/i.test(phrase)) return undefined;
		// One unknown word may say which tests: "the parser tests pass".
		const odd = kind === "tests" && words.length > 0 && !isKnown(words.at(-1)!) && /^[A-Za-z][\w-]*$/.test(words.at(-1)!);
		if (!(odd ? words.slice(0, -1) : words).every(isKnown)) return undefined;
		let flags = false;
		const between = (m.groups?.["between"] ?? "").replace(/\([^()]*\)/g, " ").replace(/\u2060\S*/g, "").replace(/[ \u00a0]--?\w[\w=-]*/g, (flag) => (flags ||= !PLAIN_FLAG.test(flag.slice(1)), "")), placed = PLACE.test(between);
		if (!placed && !BETWEEN.test(between)) return undefined;
		const counts = kind === "tests" ? countsIn(clause) : [];
		// Up to the next statement of the agent, every word after the claim must be known as well.
		const next = after.split(/\b(?=(?:I|we|pushed|committed|merged)\b)/i)[0]!;
		const named = beside || odd || placed || flags || PLACED.test(before) || !endsPlainly(after) || (kind === "tests" && NARROW.test(phrase.replace(/\u2060[^ ]*/g, " "))) || PLACES.test(head)
			|| words.some((w) => !w.startsWith("\u2060") && oneOf(PATHLIKE, w)) || !next.split(" ").every(isKnown);
		const near = before + m[0] + next, runs = runnersOf(kind, near), about = named || codesOf(near).some((c) => runnersIn(kind, c) === null) || oneOf([LANGUAGES, SUITES, PLACES], plainOf(near)) ? union(runs, ["?"]) : runs;
		return { kind, ...(counts.length ? { counts: counts.map((n): [number, string?] => (runs.length === 1 ? [n, runs[0]] : [n])) } : {}), ...(about.length ? { about } : {}), whole: !about.includes("?") && !(kind === "types" && /\bnew\b/i.test(clause)) };
	}
	return undefined;
}

const APART = /;|—|–|\bbut\b|\bhowever\b|\balthough\b|\bthough\b|\bwhile\b|\bwhereas\b/i;

/** What each claim is about, and a number of failures. */
const SUBJECT: Record<ClaimKind, RegExp> = { tests: /\b(?:tests?|specs?|suites?|[1-9]\d* (?:failed|failing|failures?))\b/i, types: /\b(?:types?|type[- ]?check\w*)\b/i, pushed: /\bpush(?:ed)?\b/i };
/** A sentence that is no plain claim may still say less than one: that something else passes, or that something fails or is left out. */
function saysLess(kind: ClaimKind, words: string): boolean {
	const text = words.replace(/\u2060/g, "").replace(/\u00a0/g, " ");
	if (oneOf(PATTERNS[kind], text) || (kind === "pushed" && /\bunpushed\b/i.test(text))) return true;
	return (oneOf([NEGATION, PARTIAL], text.replace(POSITIVE_NO, "ok")) || shortCount(text)) && SUBJECT[kind].test(text);
}

/** One claim per kind: the first clause that states it plainly, with what every other one adds or takes back. */
export function findClaims(report: string): Claim[] {
	const found = new Map<ClaimKind, Claim>(), lines = prose(report), reserved = reserves(report), commits = uncoded(report).match(COMMITS)?.length ?? 0;
	const less = new Set<ClaimKind>(), items = new Map<number, string>(); let seen = 0;
	for (const { item, text, own } of lines) if (own) items.set(item, `${items.get(item) ?? ""} ${text}`);
	// "`feat/y` is up as well": a branch at the start of a sentence is one that the report speaks of.
	const starts = lines.flatMap((l) => l.text.split(/[.!?] |\|/)).map((s) => s.split(/ (?:is|are|was|were|has|have|went|now) /)[0]!.split(" ").slice(0, 8).join(" ")).join("\n");
	for (const { text: line, item, head, own } of lines) {
		const whole = items.get(item) ?? "";
		for (const sentence of line.replace(/^[^\p{L}\p{N}\u2060]+/u, "").split(/(?<=[.!?]) (?=[A-Z0-9\u2060])/)) {
			const note = (words: string) => { for (const kind of CLAIM_KINDS) if (!less.has(kind) && saysLess(kind, words)) less.add(kind); };
			if (!own || sentence.length > 2_000 || FOREIGN.test(sentence) || ACCENTED.test(sentence)) { note(sentence); continue; }
			// "All tests pass — on main": a place in the clause next to it counts as well.
			const parts = sentence.split(APART), beside = (at: number) => [parts[at - 1] ?? "", parts[at + 1] ?? ""].some((p) => PLACED.exec(p.trim())?.index === 0 || (PLACES.test(p) && !/push|commit|merge/i.test(p)));
			for (const [at, said] of parts.map((c) => c.trim()).entries()) {
				// Skipped tests beside passed ones: a claim, but not one about everything.
				const all = SAME(afterFirst(said)), clause = all.replace(/(?<=\b\d+ (?:tests? )?passed)(?:,| \/| and| with) \d+ skipped\b/i, ""), skipped = clause !== all;
				const plain = clause.replace(POSITIVE_NO, "ok");
				if (NEGATION.test(plain) || HEDGE.test(plain) || IMPERATIVE.test(clause) || OTHER.test(clause) || PARTIAL.test(skipped ? clause : sentence) || shortCount(clause) || clause.endsWith("?")) { note(clause); continue; }
				for (const kind of CLAIM_KINDS) {
					const first = found.get(kind), claim = less.has(kind) && first ? undefined : readGate(kind, clause) ?? read(kind, clause, beside(at), head);
					if (!claim) { if (!less.has(kind) && saysLess(kind, clause)) less.add(kind); continue; }
					const push = kind === "pushed", names = union(first?.names, push ? [...namesIn(whole), ...(first ? [] : namesIn(starts)), ...(claim.branch ? [claim.branch] : [])] : []), about = union(first?.about, claim.about), counts = [...(first?.counts ?? []), ...(claim.counts ?? [])];
					const text = sentence.replace(/\u2060/g, "").replace(/\u00a0/g, " ");
					const bare = claim.bare === true && commits <= (clause.match(COMMITS)?.length ?? 0) && first?.bare !== false, everything = push ? claim.whole || first?.whole === true : claim.whole && !(skipped && kind === "tests") && first?.whole !== false;
					found.set(kind, { sentence: text.length > 300 ? `${text.slice(0, 297)}...` : text, ...claim, ...first, whole: everything, reserved, ...(push ? { bare } : {}), ...(names.length ? { names } : {}), ...(about.length ? { about } : {}), ...(counts.length ? { counts } : {}) });
					if (++seen > 60) less.add(kind); // Nobody writes more, and reading each one takes time.
				}
			}
		}
	}
	return CLAIM_KINDS.flatMap((kind): Claim[] => {
		const claim = found.get(kind), open = less.has(kind) ? ["?"] : [];
		if (!claim || kind === "pushed") return !claim ? [] : [open.length ? { ...claim, names: union(claim.names, open) } : claim];
		// A runner that the report only mentions beside those of its claims can keep them from being true, but never makes them untrue.
		const own = claim.about ?? [], about = union(union(reportNames(kind, report), own), open);
		return [{ ...claim, ...(about.length ? { about } : {}), whole: claim.whole && !about.includes("?") && (!own.length || own.length === about.length) }];
	});
}
