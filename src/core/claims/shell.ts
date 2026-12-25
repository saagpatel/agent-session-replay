import { CONTROL_RE, commandWords, joinPath, pipeline, RUNNER_PREFIX, splitWithSeps, TEST_RE, tokens, withoutLeadingEnv } from "../diff/normalize.ts";

/**
 * What one shell command can have done to a claim. "quiet" only looks, moves around or talks to git.
 * "check" builds, lints or tests without changing code. Everything else is "other": it may have
 * changed files, and it may have run the tests.
 */
export type Effect = "quiet" | "check" | "other";
export type Lang = "js" | "py" | "rs" | "go" | "swift" | "any";
export interface Tool { kind: "tests" | "types"; name: string; lang: Lang; whole: boolean }
export interface Stage {
	words: string[];
	/** Where it ran; null when the command does not say it plainly. */
	folder: string | null;
	effect: Effect;
	/** It feeds a pipe, so its exit status is lost. */
	piped: boolean;
	tool?: Tool;
	/** The git verb, `push` also for `gh repo create --push`. */
	git?: string;
	/** Files it surely writes when it runs. */
	writes: string[];
	/** It prints files or logs, so a summary in the output may be an old one. */
	prints: boolean;
}
export interface Command { stages: Stage[]; plain: boolean; background: boolean }

const TYPE_RE = /^(?:(?:(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?)?(?:tsc|vue-tsc|tsgo)|python3 -m mypy|mypy|(?:based)?pyright|(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:typecheck|type-check|check-types|types)(?::[:\w-]+)?|cargo\s+check)(?=\s|$)/;
const SCRIPT = /^(?:pnpm|npm|yarn|bun|make)\s/;
/** Lists, helps or watches; no result. */
const NO_RUN = /^(?:--collect-only|--co|--list|--listTests|--list-tests|--version|-V|--help|-h|--watch|--init|--showConfig|--no-run)$/;
/** These choose a part of the tests, whatever their value is. */
const SELECTS = /^(?:-k|-t|-m|-g|-p|-P|-run|-short|--grep|--testNamePattern|--testPathPatterns?|--test-name-pattern|--filter|--lf|--last-failed|--deselect|--ignore|--shard|--changed|--related|--onlyChanged|--package|--project|--config|--lib|--bins?|--doc|--test|--exclude|--skip|--manifest-path|--prefix|-only-testing.*|-skip-testing.*|-testPlan)(?:=|$)/;
/** Options whose value is the next word and chooses nothing. */
const TAKES_VALUE = /^(?:-n|-r|-j|-o|-W|-c|-count|-timeout|--tb|--timeout|--reporter|--test-reporter|--import|--loader|--require|--features|--target|--durations|--maxfail|--workers|--jobs|--test-concurrency|--pretty|-scheme|-destination|-configuration|-workspace|-derivedDataPath)$/;
const EVERYTHING = /^(?:\.|(?:\.\/)?\.{3}|(?:\.\/)?(?:tests?|src|lib|app|packages)\/?|run|test|discover|--)$/;

function toolOf(words: string[]): Tool | "listing" | undefined {
	const line = words.join(" ");
	const kind = TEST_RE.test(line) ? "tests" : TYPE_RE.test(line) ? "types" : undefined;
	if (!kind) return undefined;
	const name = (kind === "tests" ? TEST_RE : TYPE_RE).exec(line)![0].replace(/^(\w+) run /, "$1 ");
	const rest = words.slice(line.startsWith("xcodebuild") ? 1 : (kind === "tests" ? TEST_RE : TYPE_RE).exec(line)![0].split(" ").length);
	if (rest.some((w) => NO_RUN.test(w))) return "listing";
	const lang: Lang = SCRIPT.test(name) && !/\b(?:tsc|tsgo)$/.test(name) ? "any" : /py(?:test|right)|python|mypy/.test(name) ? "py" : /^cargo/.test(name) ? "rs" : /^go/.test(name) ? "go" : /^(?:swift|xcode)/.test(name) ? "swift" : "js";
	let whole = !SCRIPT.test(name) || !name.includes(":");
	for (let i = 0; i < rest.length; i++) {
		const word = rest[i]!;
		if (TAKES_VALUE.test(word)) i++;
		else if (/^(?:-p|--project)$/.test(word) && lang === "js" && kind === "types") whole &&= /^(?:\.|(?:\.\/)?tsconfig\.json)$/.test(rest[++i] ?? "");
		else if (word === "-p" && lang === "py") i++;
		else if (SELECTS.test(word) || (!word.startsWith("-") && !EVERYTHING.test(word))) whole = false;
	}
	return { kind, name, lang, whole };
}

const QUIET = new Set(["", "[", "awk", "basename", "cat", "cd", "cmp", "curl", "cut", "date", "df", "diff", "dirname", "du", "echo", "exit", "export", "false", "file", "find", "gh", "git", "grep", "head", "jq", "less", "ls", "lsof", "mkdir", "nl", "open", "pgrep", "printf", "ps", "pwd", "readlink", "rg", "sed", "set", "shasum", "sleep", "sort", "stat", "tail", "tee", "test", "tr", "true", "uniq", "unset", "wait", "wc", "which"]);
const PRINTS = /^(?:awk|cat|curl|gh|grep|head|jq|less|nl|rg|sed|tail)$/;
const MOVES = /^(?:cp|ln|mv|rm|rmdir|touch|chmod)$/;
const GIT_OTHER = /^(?:checkout|switch|merge|pull|rebase|reset|restore|stash|cherry-pick|revert|am|apply|clean|rm|mv|read-tree|bisect|submodule|clone|-.*)$/;
/** Programs and package scripts that by name only build, lint or serve. */
const CHECK = /^(?:(?:(?:pnpm|npm|yarn|bun) (?:run )?)?(?:build|lint|dev|start|preview|serve)(?:[:\w-]*)(?= |$)|cargo (?:build|check|clippy)|go (?:build|vet)|swift build|xcodebuild|vite build|next build|(?:pnpm |npx )?(?:eslint|biome (?:check|lint|ci)|prettier (?:--check|-c)|ruff check|ruff format --check)|shellcheck|actionlint)(?= |$)/;
const FIXES = /(?:^|[ :])(?:--fix(?:-\w+)*|--write|--unsafe|-w|fix|format)(?= |=|$)/;

/** Files outside any project. A run inside such a folder still owns the files next to it. */
export const isScratch = (path: string): boolean => /^(?:\/private)?\/(?:tmp|var\/folders|dev)\/|\/\.claude\/(?!worktrees\/)|\/scratch(?:pad)?\//.test(path);

function effectOf(words: string[], text: string): Effect {
	const [head = "", verb = ""] = words;
	const line = words.join(" ");
	if (/\$\((?!cat <<|git (?:rev-parse|branch --show-current|log|merge-base)\b|date\b|pwd\))|`|<\(/.test(text.replace(/'[^']*'/g, ""))) return "other";
	if (MOVES.test(head)) {
		const paths = words.slice(1).filter((w) => !w.startsWith("-"));
		return (/^(?:cp|ln)$/.test(head) ? paths.slice(-1) : paths).every(isScratch) ? "quiet" : "other";
	}
	if (head === "git") return GIT_OTHER.test(verb) && !/^git (?:stash (?:list|show)\b|(?:checkout -b|switch -c) \S+$)/.test(line) ? "other" : verb === "push" ? "check" : "quiet";
	if (head === "gh") return /^gh (?:co|pr (?:checkout|merge)|repo (?:clone|sync))\b/.test(line) ? "other" : "quiet";
	if (head === "sed" || head === "find" || head === "curl") return /^(?:-i|-I|--in-place|-exec|-execdir|-delete|-o|-O|--output)/.test(words.slice(1).find((w) => /^-(?:i|I|-in|exec|delete|o|O|-out)/.test(w)) ?? "") ? "other" : "quiet";
	return QUIET.has(head) ? "quiet" : CHECK.test(line) && !FIXES.test(line) ? "check" : "other";
}

/** The words of one pipeline part, without variables, wrappers (`npx`, `uv run`) and the program's folder. */
function programWords(part: string): string[] {
	let words = commandWords(withoutLeadingEnv(tokens(part)));
	if (words.length === 1 && /^[A-Za-z_]\w*=/.test(words[0]!)) return [];
	const wrapped = RUNNER_PREFIX.exec(words.join(" "))?.[0];
	if (wrapped) words = words.slice(wrapped.trim().split(/\s+/).length);
	while (wrapped?.includes("uv") && words[0]?.startsWith("-")) words = words.slice(/^--(?:group|extra|with|python|project|directory|env-file|only-group)$/.test(words[0]) ? 2 : 1);
	if (/^(?:pnpm|npm|yarn|bun)$/.test(words[0] ?? "")) while (/^(?:-s|--silent)$/.test(words[1] ?? "")) words.splice(1, 1);
	if (words[0] === "git") while (/^(?:-c|--no-pager|-P)$/.test(words[1] ?? "")) words.splice(1, words[1] === "-c" ? 2 : 1);
	return words.map((word, i) => (i ? word : word.replace(/^.*\//, "").replace(/^python3?(?:\.\d+)?$/, "python3")));
}

/** Where a path leads from a folder; null when the shell would have to work it out. */
export function resolvePath(path: string, folder: string | null): string | null {
	const home = /^\/(?:Users|home)\/[^/]+/.exec(folder ?? "")?.[0];
	const full = home ? path.replace(/^~(?=\/|$)/, home) : path;
	if (!full || /[$`*?~]|^-$/.test(full)) return null;
	const abs = full.startsWith("/") ? joinPath("/", full) : folder ? joinPath(folder, full) : null;
	return abs?.replace(/^\/private(?=\/tmp\/|\/var\/)/, "") ?? null;
}

/** Read a command stage by stage. `plain`: joined by `&&` alone, so a clean exit covers every stage. */
export function readCommand(command: string, cwd: string | null): Command {
	// Nobody writes a longer one by hand, and reading it would take long.
	const split = command.length > 100_000 ? null : splitWithSeps(command), { stages: texts, seps } = split && split.stages.length <= 200 ? split : { stages: ["?"], seps: [] };
	let folder = cwd && resolvePath(cwd, null);
	let background = false;
	let control = false;
	const stages = texts.map((raw): Stage => {
		const text = raw.replace(CONTROL_RE, "");
		control ||= text !== raw || /^\(|\)$/.test(raw.replace(/\$\([^()]*\)/g, ""));
		const parts = pipeline(text.replace(/^\(+/, ""));
		const toks = tokens(parts[0] ?? "");
		background ||= toks.some((t) => !t.quoted && /^&$|[^&>]&$/.test(t.text));
		const words = programWords(parts[0] ?? "");
		if (words[0] === "cd" || words[0] === "pushd") folder = words[1] ? resolvePath(words[1], folder) : null;
		const at = words[0] === "git" && words[1] === "-C" ? resolvePath(words.splice(1, 2)[1] ?? "", folder) : folder;
		const tool = toolOf(words);
		const rest = parts.slice(1).map((p) => effectOf(programWords(p), p));
		const effects = [tool ? "check" : effectOf(words, parts[0] ?? ""), ...rest];
		const writes = parts.flatMap((part) => {
			const ts = tokens(part).filter((t, i, all) => !t.quoted || /^\d*>>?$/.test(all[i - 1]?.text ?? ""));
			const tee = programWords(part)[0] === "tee" ? programWords(part).slice(1).filter((w) => !w.startsWith("-")) : [];
			return [...tee, ...ts.flatMap((t, i) => (/^[12]?>>?$/.test(t.text) ? [ts[i + 1]?.text ?? ""] : /^[12]?>>?([^&>].*)$/.exec(t.text)?.[1] ?? []))];
		}).filter((w) => w && !w.startsWith("/dev/")).map((w) => resolvePath(w, at) ?? "?");
		return {
			words, folder: at, piped: parts.length > 1, writes, prints: PRINTS.test(words[0] ?? "") || (words[0] === "git" && /^(?:show|log|diff)$/.test(words[1] ?? "")),
			effect: effects.includes("other") ? "other" : effects.includes("check") ? "check" : "quiet",
			...(tool && tool !== "listing" ? { tool } : {}),
			...(words[0] === "git" ? { git: words[1] ?? "" } : /^gh repo create /.test(words.join(" ")) && words.includes("--push") ? { git: "push" } : {}),
		};
	});
	return { stages, background, plain: !control && !background && seps.every((sep) => sep === "&&") };
}
