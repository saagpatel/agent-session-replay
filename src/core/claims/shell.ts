import { CONTROL_RE, joinPath, pipeline, RUNNER_PREFIX, splitWithSeps, tokens } from "../diff/normalize.ts";
import { BIN, CHECKS, CHOOSES, GH_OPTIONS, GH_QUIET, GIT_BEFORE, GIT_QUIET, GIT_READS, KNOWN_ENV, type Lang, LOOK, LOOK_LINES, LOOK_WITH, LINTS, NO_COMMIT, NO_RUN, PLAIN_AWK, PLAIN_SED, RUNNERS, SILENT, UV_OPTIONS, UV_VALUES } from "./commands.ts";

/** What one shell command can have done to a claim. "quiet" only looks, moves around or talks to git. "check" builds, lints or tests without changing code. Everything else, and everything this checker does not know, is "other": it may have changed files, and it may have run the tests. */
export type Effect = "quiet" | "check" | "other";
export interface Tool { kind: "tests" | "types"; name: string; lang: Lang; whole: boolean; /** Every option is one that writes nothing. */ safe: boolean }
export interface Stage {
	/** The stage as written. */
	text: string;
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
	/** Files or folders that it may change: what `rm`, `mv` and the like name. */
	touches: string[];
	/** It prints nothing that can look like a test result. */
	silent: boolean;
	lint: boolean;
	/** It may have changed files, but it surely made no commit. */
	noCommit: boolean;
}
export interface Command { stages: Stage[]; plain: boolean; background: boolean }

/** Patterns that are anchored in different ways stay apart, so each can be read alone. */
export const oneOf = (patterns: readonly RegExp[], text: string): boolean => patterns.some((p) => p.test(text));

type Token = ReturnType<typeof tokens>[number];
const PLAIN_TEXT = /^\$\(cat <<'\w{1,20}'\n/;
/** Where "$(cat <<'EOF' …" ends: at the bracket right after the line that is its end mark. */
function closing(text: string, from: number): number {
	const mark = text.slice(text.indexOf("'", from) + 1, text.indexOf("'\n", from)), end = text.indexOf(`\n${mark}\n`, from), at = end + mark.length + 2;
	return end >= 0 && text.slice(at, at + 40).trimStart().startsWith(")") ? text.indexOf(")", at) : -1;
}
/** Nothing but such a text, and one that cannot be read as an option. */
const isText = (word: string): boolean => PLAIN_TEXT.test(word) && closing(word, 0) === word.length - 1 && !/^[^\n]*\n\s*-/.test(word);
/** Every option is on the list: single letters first, then whole words. A cluster ends where its value starts. */
function known(words: readonly string[], list: string): boolean {
	const [letters = "", ...whole] = list.split(" ");
	return words.every((w) => !/^[-$]/.test(w) || isText(w) || /^-(?:-|\d*)$/.test(w) || whole.includes(w.split("=")[0]!) || (/^-[A-Za-z]/.test(w) && [.../^-([A-Za-z]*)/.exec(w)![1]!].every((c) => letters.includes(c))));
}

/** Whether every word fits the list, read once from left to right. */
function fitting(list: string): (words: readonly string[]) => boolean {
	const items = list.split(" ").filter(Boolean).map((item) => { const [name = "", value] = item.split("="); return { name: new RegExp(`^(?:${name})$`), value: value === undefined ? null : new RegExp(`^(?:${value || "[^-][^]*"})$`) }; });
	return (words) => {
		for (let i = 0; i < words.length; i++) {
			const word = words[i]!, at = word.startsWith("-") ? word.indexOf("=") : -1;
			if (items.some((x) => x.value === null && x.name.test(word))) continue;
			const name = at < 0 ? word : word.slice(0, at), value = at < 0 ? words[++i] ?? "-" : word.slice(at + 1);
			if (!items.some((x) => x.value?.test(value) && x.name.test(name))) return false;
		}
		return true;
	};
}
const starting = (name: string) => new RegExp(`^(?:${name})(?= |$)`);
const READY = RUNNERS.map((r) => ({ ...r, start: starting(r.name), fits: r.harmless === undefined ? () => false : fitting(r.harmless), safe: fitting(`${r.harmless ?? ""} ${CHOOSES}`) }));
const READY_CHECKS = CHECKS.map(([name, words]) => ({ start: starting(name), fits: fitting(words) }));
/** The words after a name that is made of several. */
const restOf = (words: readonly string[], hit: string) => words.slice(hit.split(" ").length);

function toolOf(words: readonly string[], envKnown: boolean): Tool | "listing" | undefined {
	const line = words.slice(0, 5).join(" ");
	for (const { kind, lang, start, fits, safe, needs } of READY) {
		const hit = start.exec(line)?.[0];
		if (!hit) continue;
		const rest = restOf(words, hit);
		if (lang === "swift" && needs && !rest.includes(needs)) return undefined;
		if (rest.includes("--init")) return undefined;
		if (rest.some((w) => NO_RUN.test(w))) return safe(rest.filter((w) => !NO_RUN.test(w))) ? "listing" : undefined;
		return { kind, name: hit.replace(" run ", " ").replace(/^python3 -m (?=pytest|mypy)/, "").replace(/^(?:pnpm|yarn|bun) (?=vitest|jest|mocha|tsc|vue-tsc|tsgo)/, ""), lang, whole: envKnown && fits(rest) && (!needs || rest.includes(needs)), safe: safe(rest) };
	}
	return undefined;
}

/** Programs that change just the paths they name. */
const MOVES = /^(?:cp|ln|mv|rm|rmdir|touch|chmod)$/;
const MOVE_OPTIONS = "RrfvidpPaLHns --recursive --force --verbose --parents";
/** Folders for throwaway files, outside any project. Whoever asks must first rule out that the path lies in the project. */
export function isScratch(path: string): boolean {
	if (/^\/(?:private\/)?(?:tmp|var\/folders)\//.test(path) || path.startsWith("/dev/")) return true;
	return /^\/(?:Users|home)\/[^/]+\/\.claude\//.test(path) && !path.includes("/.claude/worktrees/");
}

/** Something runs inside the words. Only a text from a heredoc and a few questions to git are known. */
function runsInside(text: string): boolean {
	let quote = "";
	for (let i = 0; i < text.length; i++) {
		const c = text[i]!;
		if (quote === "'") { if (c === "'") quote = ""; continue; }
		if (c === "\\") { i++; continue; }
		if (c === '"') quote = quote ? "" : c;
		else if (c === "'" && !quote) quote = c;
		// A text whose end mark is quoted is taken as written, so nothing in it runs.
		else if (c === "$" && PLAIN_TEXT.test(text.slice(i, i + 40))) { const end = closing(text, i); if (end < 0) return true; i = end; }
		else if (c === "`" || (text[i + 1] === "(" && (c === "<" || c === ">"))) return true;
		else if (c === "$" && text[i + 1] === "(" && !/^\$\((?:cat <<|git (?:rev-parse|branch --show-current|log|merge-base)\b[^()`$]*\)|date\b[^()`$]*\)|pwd\)|seq [\d ]+\))/.test(text.slice(i, i + 300))) return true;
	}
	return false;
}

/** A command that only looks cannot be turned into another one by a variable that is on no list. */
const looks = (words: readonly string[]): boolean => LOOK.has(words[0] ?? "") || LOOK_WITH[words[0] ?? ""] !== undefined || (words[0] === "git" && GIT_READS.includes(words[1] ?? ""));

function effectOf(words: readonly string[], text: string): Effect {
	const [head = "", verb = "", third = ""] = words, line = words.join(" ");
	if (runsInside(text)) return "other";
	if (head === "" || LOOK.has(head) || head === "tee" || oneOf(LOOK_LINES, line)) return "quiet";
	if (MOVES.test(head)) return known(words, MOVE_OPTIONS) ? "quiet" : "other";
	if (head === "git") {
		const list = GIT_QUIET[`${verb} ${third}`] ?? GIT_QUIET[verb], end = words.indexOf("--");
		if (/^git (?:checkout -b|switch -c) \S+$/.test(line)) return "quiet";
		return list === undefined || !known(words.slice(2, end < 0 ? undefined : end), list) ? "other" : verb === "push" ? "check" : "quiet";
	}
	if (head === "gh") return !GH_QUIET.test(line) || !known(words.slice(1), GH_OPTIONS) ? "other" : /^gh pr create/.test(line) ? "check" : "quiet";
	if (head === "curl") {
		// A format may write a file by itself, except for plain %{names}.
		if (words.some((w) => !/^(?:[^%]|%\{[\w.]+\})*$/.test(w))) return "other";
		if (/ -\w*o \/dev\/null(?= |$)/.test(line)) return effectOf(line.replace(/( -\w*)o \/dev\/null(?= |$)/, "$1").split(" "), "");
	}
	const list = LOOK_WITH[head];
	if (list !== undefined) {
		if (!known(words, list)) return "other";
		const free = words.slice(1).filter((w, i, all) => !w.startsWith("-") && !(head === "awk" && /^-[Fv]$/.test(all[i - 1] ?? "")));
		const scripts = head !== "sed" ? free.slice(0, 1) : words.some((w) => /^-\w*e$/.test(w)) ? words.filter((_, i) => /^-\w*e$/.test(words[i - 1] ?? "")) : free.slice(0, 1);
		if (head === "sed") return scripts.length && scripts.every((s) => oneOf(PLAIN_SED, s)) ? "quiet" : "other";
		if (head === "awk") return scripts.every((s) => oneOf(PLAIN_AWK, s)) ? "quiet" : "other";
		return head === "uniq" && free.length > 1 ? "other" : "quiet";
	}
	const start = words.slice(0, 5).join(" ");
	return READY_CHECKS.some((c) => { const hit = c.start.exec(start)?.[0]; return hit !== undefined && c.fits(restOf(words, hit)); }) ? "check" : "other";
}

/** `>`, `>>`, `2>`, `&>` and `>&` wherever they stand, with the file they write. Copies of a stream (`2>&1`) write none. */
function redirects(toks: readonly Token[]): { rest: Token[]; files: string[] } {
	const rest: Token[] = [], files: string[] = [];
	for (let i = 0; i < toks.length; i++) {
		const t = toks[i]!, m = t.quoted || !/[<>]/.test(t.text) ? null : /^([^<>]*?)(\d*|&)(>>|>&|<>|>|<<<|<<-?|<)(.*)$/.exec(t.text);
		if (!m) { rest.push(t); continue; }
		if (m[1]) rest.push({ text: m[1], quoted: false });
		const target = m[4] || toks[++i]?.text || "";
		if (m[3]!.includes(">") && !/^\/dev\//.test(target) && !(m[3] === ">&" && /^[\d-]/.test(target))) files.push(target || "?");
	}
	return { rest, files };
}

/** The words of one pipeline part, without variables, wrappers (`npx`, `uv run`) and the folder of a known program. */
function programWords(toks: readonly Token[]): { words: string[]; env: string[] } {
	const first = toks.findIndex((t) => t.quoted || !/^[A-Za-z_]\w*=/.test(t.text)), at = first < 0 ? toks.length : first;
	const env = toks.slice(0, at).map((t) => t.text);
	let words = toks.slice(at).map((t) => t.text);
	const wrapped = RUNNER_PREFIX.exec(words.join(" "))?.[0];
	if (wrapped) words = words.slice(wrapped.trim().split(/\s+/).length);
	if (wrapped && /\buv\s+run\s*$/.test(wrapped)) while (words[0]?.startsWith("-") && (UV_OPTIONS.test(words[0]) || UV_VALUES.test(words[0]))) words = words.slice(UV_VALUES.test(words[0]) ? 2 : 1);
	if (/^(?:pnpm|npm|yarn|bun)$/.test(words[0] ?? "")) while (/^(?:-s|--silent)$/.test(words[1] ?? "")) words.splice(1, 1);
	if (words[0] === "git") while (/^(?:--no-pager|-P)$/.test(words[1] ?? "") || (words[1] === "-c" && GIT_BEFORE.test(words[2] ?? ""))) words.splice(1, words[1] === "-c" ? 2 : 1);
	const test = words[0] === "node" ? words.indexOf("--test") : -1;
	if (test > 1 && words.slice(1, test).every((w) => w.startsWith("-"))) words.splice(1, 0, ...words.splice(test, 1));
	if (words[0]) words[0] = words[0].replace(BIN, "").replace(/^python3?(?:\.\d+)?$/, "python3");
	return { words, env };
}

/** Where a path leads from a folder; null when the shell would have to work it out. */
export function resolvePath(path: string, folder: string | null): string | null {
	const home = /^\/(?:Users|home)\/[^/]+/.exec(folder ?? "")?.[0];
	const full = home ? path.replace(/^~(?=\/|$)/, home) : path;
	if (!full || full === "-" || /[$`*?~]/.test(full)) return null;
	const abs = full.startsWith("/") ? joinPath("/", full) : folder ? joinPath(folder, full) : null;
	return abs?.replace(/^\/private(?=\/tmp\/|\/var\/)/, "") ?? null;
}

/** The folder that `git worktree add` or `remove` names. */
export const worktreeOf = (words: readonly string[], at: string | null): string | null => resolvePath(words.slice(3).find((w, i, all) => !w.startsWith("-") && !/^-[bB]$/.test(all[i - 1] ?? "")) ?? "", at);

const PIPEFAIL = /^set -(?:o|eo|euo) pipefail$/, TAIL = /^tail (?:-n ?\d+|-\d+)$/;
/** Read a command stage by stage. `plain`: joined by `&&` alone, so a clean exit covers every stage. */
export function readCommand(command: string, cwd: string | null, began: string | null = cwd): Command {
	// Nobody writes a longer one by hand, and reading it would take long.
	const split = command.length > 40_000 ? null : splitWithSeps(command), { stages: texts, seps } = split && split.stages.length <= 200 ? split : { stages: ["?"], seps: [] };
	let folder = cwd && resolvePath(cwd, null);
	const worktree = (words: readonly string[], at: string | null): boolean => {
		const target = worktreeOf(words, at);
		return target !== null && at !== null && ![at, cwd, began].some((folder) => folder && `${target}/`.startsWith(`${folder}/`));
	};
	let background = false;
	let control = false;
	// A variable set or exported in one stage reaches the later ones.
	let envKnown = true;
	const stages = texts.map((raw): Stage => {
		const text = raw.replace(CONTROL_RE, ""), loop = /(?:^|\s)for\s+$/.test(raw.slice(0, raw.length - text.length)) && /^[A-Za-z_]\w* in\s/.test(text);
		const bare = raw.replace(/\$\([^()]*\)/g, "");
		control ||= text !== raw || bare.startsWith("(") || bare.endsWith(")");
		const parts = pipeline(text.replace(/^\(+/, "").replace(/>\|/g, ">")).map((part) => {
			const toks = tokens(part), { rest, files } = redirects(toks);
			background ||= toks.some((t) => !t.quoted && (t.text === "&" || /[^&>]&$/.test(t.text)));
			// The head of a loop runs nothing. It sets a variable, like "f=a".
			return { part, files, ...(loop ? { words: [], env: ["loop"] } : programWords(rest)) };
		});
		const { words, env } = parts[0]!, head = words[0] ?? "";
		if (head === "cd") folder = words[1] ? resolvePath(words[1], folder) : null;
		const at = head === "git" && words[1] === "-C" ? resolvePath(words.splice(1, 2)[1] ?? "", folder) : folder;
		if (head === "" || head === "export") envKnown &&= [...env, ...words.slice(1).filter((w) => !w.startsWith("-"))].every((e) => oneOf(KNOWN_ENV, e));
		const allKnown = envKnown && env.every((e) => oneOf(KNOWN_ENV, e));
		const tool = toolOf(words, allKnown), line = words.join(" ");
		const effects = parts.map((p, i): Effect => {
			if (head !== "" && head !== "export" && !(envKnown && p.env.every((e) => oneOf(KNOWN_ENV, e))) && !looks(p.words)) return "other";
			// A worktree inside the project is a change to it. One elsewhere is not.
			if (/^git worktree (?:add|remove) /.test(p.words.join(" "))) return known(p.words, "bBfdq --detach --force --quiet") && worktree(p.words, at) ? "quiet" : "other";
			return i === 0 && tool && !runsInside(p.part) ? (tool === "listing" || tool.safe ? "check" : "other") : effectOf(p.words, p.part);
		});
		// The last path of a copy, every path of the others. One that the shell must work out may be any file.
		const touches = parts.flatMap((p) => { const paths = p.words.slice(1).filter((w) => !w.startsWith("-")); return !MOVES.test(p.words[0] ?? "") ? [] : /^(?:cp|ln)$/.test(p.words[0]!) ? paths.slice(-1) : paths; }).map((w) => resolvePath(w, at) ?? "?");
		const writes = parts.flatMap((p) => [...p.files, ...(p.words[0] === "tee" ? p.words.slice(1).filter((w) => !w.startsWith("-") && !w.startsWith("/dev/")) : [])]).map((w) => resolvePath(w, at) ?? "?");
		return {
			text, words, folder: at, piped: parts.length > 1, writes, touches, lint: LINTS.test(line), noCommit: NO_COMMIT.test(line),
			silent: SILENT.has(head) || head === "" || (/^(?:echo|printf)$/.test(head) && !/\d|\$|pass|fail|\bok\b|succe|clean|error/i.test(line)) || (head === "git" && /^(?:add|commit|push|branch|checkout|switch|status|rev-parse)$/.test(words[1] ?? "")),
			effect: effects.includes("other") ? "other" : effects.includes("check") ? "check" : "quiet",
			...(tool && tool !== "listing" ? { tool } : {}),
			...(head === "git" ? { git: words[1] ?? "" } : /^gh repo create /.test(line) && words.includes("--push") ? { git: "push" } : {}),
		};
	});
	const plain = !control && !background && seps.every((sep) => sep === "&&");
	// With pipefail the exit status of a run survives, and `tail` with a number of lines keeps the end of its output.
	const set = plain ? stages.findIndex((s) => PIPEFAIL.test(s.text)) : -1;
	if (set >= 0 && stages.filter((s) => s.words[0] === "set").length === 1) for (const s of stages.slice(set + 1)) if (pipeline(s.text).slice(1).every((part) => TAIL.test(part))) s.piped = false;
	return { stages, background, plain };
}
