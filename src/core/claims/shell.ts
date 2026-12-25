import { CONTROL_RE, joinPath, pipeline, RUNNER_PREFIX, splitWithSeps, tokens } from "../diff/normalize.ts";
import { BIN, CHECKS, GH_QUIET, GIT_BEFORE, GIT_QUIET, KNOWN_ENV, type Lang, LOOK, LOOK_WITH, LINTS, NO_COMMIT, NO_RUN, PLAIN_AWK, PLAIN_SED, RUNNERS, SILENT, UV_OPTIONS, UV_VALUES } from "./commands.ts";

/**
 * What one shell command can have done to a claim. "quiet" only looks, moves around or talks to git.
 * "check" builds, lints or tests without changing code. Everything else, and everything this checker
 * does not know, is "other": it may have changed files, and it may have run the tests.
 */
export type Effect = "quiet" | "check" | "other";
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
	/** It prints nothing that can look like a test result. */
	silent: boolean;
	lint: boolean;
	/** It may have changed files, but it surely made no commit. */
	noCommit: boolean;
}
export interface Command { stages: Stage[]; plain: boolean; background: boolean }

type Token = ReturnType<typeof tokens>[number];
/** Every option is on the list: single letters first, then whole words. A cluster ends where its value starts. */
function known(words: readonly string[], list: string): boolean {
	const [letters = "", ...whole] = list.split(" ");
	const end = words.indexOf("--");
	return (end < 0 ? words : words.slice(0, end)).every((w) => !/^[-$]/.test(w) || /^-\d*$/.test(w) || whole.includes(w.split("=")[0]!) || (/^-[A-Za-z]/.test(w) && [.../^-([A-Za-z]*)/.exec(w)![1]!].every((c) => letters.includes(c))));
}

const READY = RUNNERS.map((r) => ({ ...r, start: new RegExp(`^${r.name}(?= |$)`), rest: r.harmless === undefined ? null : new RegExp(`^(?:(?:${r.harmless})(?: |$))*$`) }));

function toolOf(words: readonly string[], env: readonly string[]): Tool | "listing" | undefined {
	const line = words.map((w) => w.replace(/\s/g, "_")).join(" ");
	if (line.length > 4_000) return undefined;
	for (const { kind, lang, start, rest: harmless, needs } of READY) {
		const hit = start.exec(line)?.[0];
		if (!hit) continue;
		const rest = line.slice(hit.length + 1);
		if (lang === "swift" && needs && !needs.test(rest)) return undefined;
		if (rest.split(" ").some((w) => NO_RUN.test(w))) return "listing";
		const whole = harmless !== null && harmless.test(rest) && (!needs || needs.test(rest)) && env.every((e) => KNOWN_ENV.test(e));
		return { kind, name: hit.replace(" run ", " "), lang, whole };
	}
	return undefined;
}

const MOVES = /^(?:cp|ln|mv|rm|rmdir|touch|chmod)$/;
/** Files outside any project. A run inside such a folder still owns the files next to it. */
export const isScratch = (path: string): boolean => /^(?:\/private)?\/(?:tmp|var\/folders|dev)\/|\/\.claude\/(?!worktrees\/)|\/scratch(?:pad)?\//.test(path);

function effectOf(words: readonly string[], text: string): Effect {
	const [head = "", verb = "", third = ""] = words, line = words.join(" ");
	// Something runs inside the words. Only a text from a heredoc and a few questions to git are known.
	if (/\$\((?!cat <<|git (?:rev-parse|branch --show-current|log|merge-base)\b[^()]*\)|date\b[^()]*\)|pwd\))|`|<\(/.test(text.replace(/'[^']*'/g, ""))) return "other";
	if (head === "" || LOOK.has(head) || head === "tee") return "quiet";
	if (MOVES.test(head)) {
		const paths = words.slice(1).filter((w) => !w.startsWith("-"));
		return (/^(?:cp|ln)$/.test(head) ? paths.slice(-1) : paths).every(isScratch) ? "quiet" : "other";
	}
	if (head === "git") {
		const list = GIT_QUIET[`${verb} ${third}`] ?? GIT_QUIET[verb];
		if (/^git (?:checkout -b|switch -c) \S+$/.test(line)) return "quiet";
		return list === undefined || !known(words.slice(2), list) ? "other" : verb === "push" ? "check" : "quiet";
	}
	if (head === "gh") return !GH_QUIET.test(line) ? "other" : /^gh pr create/.test(line) ? "check" : "quiet";
	if (head === "curl" && / -\w*o \/dev\/null(?= |$)/.test(line)) return effectOf(line.replace(/( -\w*)o \/dev\/null(?= |$)/, "$1").split(" "), "");
	const list = LOOK_WITH[head];
	if (list !== undefined) {
		if (!known(words, list)) return "other";
		const free = words.slice(1).filter((w, i, all) => !w.startsWith("-") && !(head === "awk" && /^-[Fv]$/.test(all[i - 1] ?? "")));
		const scripts = head !== "sed" ? free.slice(0, 1) : words.some((w) => /^-\w*e$/.test(w)) ? words.filter((_, i) => /^-\w*e$/.test(words[i - 1] ?? "")) : free.slice(0, 1);
		if (head === "sed") return scripts.length && scripts.every((s) => PLAIN_SED.test(s)) ? "quiet" : "other";
		if (head === "awk") return scripts.every((s) => PLAIN_AWK.test(s)) ? "quiet" : "other";
		return head === "uniq" && free.length > 1 ? "other" : "quiet";
	}
	return line.length < 4_000 && CHECKS.some((re) => re.test(line)) ? "check" : "other";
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
	if (!full || /[$`*?~]|^-$/.test(full)) return null;
	const abs = full.startsWith("/") ? joinPath("/", full) : folder ? joinPath(folder, full) : null;
	return abs?.replace(/^\/private(?=\/tmp\/|\/var\/)/, "") ?? null;
}

/** Read a command stage by stage. `plain`: joined by `&&` alone, so a clean exit covers every stage. */
export function readCommand(command: string, cwd: string | null): Command {
	// Nobody writes a longer one by hand, and reading it would take long.
	const split = command.length > 40_000 ? null : splitWithSeps(command), { stages: texts, seps } = split && split.stages.length <= 200 ? split : { stages: ["?"], seps: [] };
	let folder = cwd && resolvePath(cwd, null);
	let background = false;
	let control = false;
	const stages = texts.map((raw): Stage => {
		const text = raw.replace(CONTROL_RE, "");
		control ||= text !== raw || /^\(|\)$/.test(raw.replace(/\$\([^()]*\)/g, ""));
		const parts = pipeline(text.replace(/^\(+/, "").replace(/>\|/g, ">")).map((part) => {
			const toks = tokens(part), { rest, files } = redirects(toks);
			background ||= toks.some((t) => !t.quoted && /^&$|[^&>]&$/.test(t.text));
			return { part, files, ...programWords(rest) };
		});
		const { words, env } = parts[0]!, head = words[0] ?? "";
		if (head === "cd") folder = words[1] ? resolvePath(words[1], folder) : null;
		const at = head === "git" && words[1] === "-C" ? resolvePath(words.splice(1, 2)[1] ?? "", folder) : folder;
		const tool = toolOf(words, env), line = words.join(" ");
		const effects = parts.map((p, i) => (i === 0 && tool ? "check" : effectOf(p.words, p.part)));
		const writes = parts.flatMap((p) => [...p.files, ...(p.words[0] === "tee" ? p.words.slice(1).filter((w) => !w.startsWith("-") && !w.startsWith("/dev/")) : [])]).map((w) => resolvePath(w, at) ?? "?");
		return {
			words, folder: at, piped: parts.length > 1, writes, lint: LINTS.test(line), noCommit: NO_COMMIT.test(line),
			silent: SILENT.has(head) || head === "" || (head === "echo" && !/\d/.test(line)) || (head === "git" && /^(?:add|commit|push|branch|checkout|switch|status|rev-parse)$/.test(words[1] ?? "")),
			effect: effects.includes("other") ? "other" : effects.includes("check") ? "check" : "quiet",
			...(tool && tool !== "listing" ? { tool } : {}),
			...(head === "git" ? { git: words[1] ?? "" } : /^gh repo create /.test(line) && words.includes("--push") ? { git: "push" } : {}),
		};
	});
	return { stages, background, plain: !control && !background && seps.every((sep) => sep === "&&") };
}
