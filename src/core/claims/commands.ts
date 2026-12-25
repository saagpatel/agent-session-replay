/**
 * The commands this checker knows, as data. These are safe lists: a program, a verb or an option that
 * is not here counts as unknown, and an unknown command may have changed files and may have run the tests.
 */
export type Lang = "js" | "py" | "rs" | "go" | "swift" | "any";

/** Programs that write nothing whatever their options are. */
export const LOOK = new Set("[ basename cat cd cmp cut date df diff dirname du echo exit export false file grep head jq ls lsof mkdir nl pgrep printf ps pwd readlink set shasum sleep stat tail test tr true unset wait wc which".split(" "));
/** Of these and of git, what prints nothing that can look like a test result. */
export const SILENT = new Set("cd date exit export false ls mkdir pwd set sleep test true unset wait which [".split(" "));

/** Programs that write only with certain options: single letters, then whole options, that do not. */
export const LOOK_WITH: Record<string, string> = {
	sed: "nErsue --quiet --silent --regexp-extended",
	awk: "Fv",
	sort: "bcdfghiknrstuVz --unique --reverse --numeric-sort --version-sort",
	uniq: "cdiu --count",
	curl: "fgHIkLmSsvwX --silent --show-error --fail --location --head --max-time --header --retry --connect-timeout",
	rg: "ABCFLNPTcceghilnoqtuvwx --files --files-with-matches --glob --hidden --no-heading --no-ignore --line-number --type --count --only-matching --max-count --color --sort --json --multiline",
	find: " -name -iname -path -not -type -maxdepth -mindepth -newer -mtime -mmin -size -print -print0 -prune -empty -o -a -L -regex -E",
};
/** The scripts of sed and awk can write by themselves, so only plain ones are known. */
export const PLAIN_SED = /^(?:[\d$,~+]*|\/[^/]*\/(?:,\/[^/]*\/)?)!?[pdq=]$|^s([/|#,])(?:(?!\1).)*\1(?:(?!\1).)*\1[gpI\d]*$/;
export const PLAIN_AWK = /^(?![\s\S]*system)[\w\s${},"'.:;+\-*/()[\]=!~%^&<\\]*$/;

/** Options of git's reading verbs, letters first. */
const GIT_LOOK = "abcCdeghilLMnpPqrsStuUvwxz --oneline --stat --name-only --name-status --porcelain --short --cached --staged --graph --decorate --all --format --pretty --abbrev-ref --show-toplevel --show-current --numstat --shortstat --no-color --color --author --since --until --after --before --grep --follow --diff-filter --exit-code --quiet --verify --is-ancestor --max-count --merged --no-merged --contains --heads --tags --others --exclude-standard --branch --date --reverse --first-parent --count --left-right --merges --no-merges --remotes --list --check --word-diff --ignored --untracked-files --summary --patch --no-patch --unified --git-dir --git-common-dir --is-inside-work-tree --sort --points-at --abbrev --cherry-pick --no-renames --minimal --ignore-all-space --get --no-ext-diff --dirty --always --abbrev-commit";
/** Git verbs that leave the files in the folder alone. */
export const GIT_QUIET: Record<string, string> = {
	...Object.fromEntries("status log diff show rev-parse blame ls-files ls-tree ls-remote grep describe rev-list merge-base cat-file shortlog cherry check-ignore for-each-ref diff-tree".split(" ").map((verb) => [verb, GIT_LOOK])),
	add: "AuNpfv --all --update --intent-to-add", branch: "aAdDmMrvu --list --all --show-current --merged --no-merged --contains --delete --set-upstream-to --format --sort", tag: "aldmfnv --list --delete --sort --points-at",
	fetch: "apqtv --all --prune --tags --quiet --depth --unshallow --no-tags", remote: "v",
	commit: "aFmqsSv --amend --no-edit --allow-empty --signoff --no-verify --no-gpg-sign --author --date --trailer --quiet --message --dry-run",
	push: "ufqndov --set-upstream --force --force-with-lease --tags --follow-tags --no-verify --quiet --porcelain --atomic --delete --dry-run",
	"stash list": GIT_LOOK, "stash show": GIT_LOOK, "worktree list": " --porcelain", "worktree add": "bB --detach", "worktree remove": "f --force", "worktree prune": "v", "remote get-url": "", "config --get": "", "config --list": "",
};
/** Options that stand before git's verb and change nothing but names and colours. */
export const GIT_BEFORE = /^(?:user\.\w+|core\.pager|color\.\w+|commit\.gpgsign|advice\.\w+)=/;
/** Verbs that change files but never make a commit of their own. */
export const NO_COMMIT = /^(?:git (?:checkout|switch|restore|stash|clean|worktree)|gh pr (?:merge|checkout)|rm|cp|mv|ln|touch|chmod|rmdir)(?= |$)/;
export const GH_QUIET = /^gh (?:pr (?:view|list|checks|create|diff|comment|edit|review|ready|status)|run (?:view|list|watch)|repo (?:view|list|create|edit)|issue \w+|api|auth status|release (?:view|list)|search \w+|workflow (?:view|list|run)|label \w+)(?= |$)/;

/** Commands that by name only build, lint or serve. The whole command must fit. */
const cargo = String.raw`--(?:workspace|all|all-targets|all-features|locked|offline|release|quiet|verbose|no-fail-fast)|-[qv]+|--(?:color|features|message-format)[= ]\S+`;
export const CHECKS: readonly RegExp[] = [
	String.raw`(?:pnpm|npm|yarn|bun)(?: run)? (?:build|lint|dev|start|preview|serve)`,
	String.raw`cargo (?:build|check|clippy)(?: (?:${cargo}|-p \S+|--|-[DWA] [\w:-]+))*`,
	String.raw`go (?:build|vet)(?: \./\S*)*`,
	String.raw`swift build(?: (?:-c \w+|-q|--quiet))*`,
	String.raw`(?:pnpm )?eslint(?: (?:--quiet|--max-warnings[= ]\d+|--ext \S+|[\w./*]\S*))*`,
	String.raw`(?:pnpm )?biome (?:check|lint|ci)(?: (?:--error-on-warnings|--diagnostic-level=\w+|[\w./*]\S*))*`,
	String.raw`(?:pnpm )?prettier (?:--check|-c)(?: [\w./*]\S*)*`,
	String.raw`ruff (?:check|format --check|format --diff)(?: (?:-q|--quiet|--no-cache|--output-format[= ]\w+|[\w./*]\S*))*`,
	String.raw`(?:pnpm )?(?:vite|next) build`, String.raw`(?:shellcheck|actionlint)(?: [\w./*]\S*)*`,
].map((source) => new RegExp(`^(?:${source})$`));
/** A linter's own lines never look like a type checker's, see `runResult`. */
export const LINTS = /^(?:pnpm )?(?:eslint|biome|prettier|ruff|shellcheck|actionlint) /;

/** Lists, helps or prints a version: no run at all. */
export const NO_RUN = /^(?:--collect-only|--co|--list|--listTests|--version|-V|--help|-h|--init|--showConfig|--no-run)$/;
/**
 * Test runners and type checkers. `harmless` are the only words after the name that leave a run whole;
 * a run with any other word covers a part. Without `harmless` it always does.
 */
export interface Known { kind: "tests" | "types"; lang: Lang; name: string; harmless?: string; needs?: RegExp }
const pytest = String.raw`-[qvxsl]+|-r\w+|-n \S+|-W \S+|-p no:\S+|-?-tb[= ]\w+|--(?:cov|cov-report|color|durations|maxfail|timeout|basetemp)[= ]\S+|--cov|--no-cov|--no-header|--strict-markers|--disable-warnings|(?:\./)?tests?/?|\.`;
const pack = "(?:pnpm|npm|yarn|bun) (?:run )?", tsc = String.raw`--noEmit|--pretty(?: (?:true|false))?|(?:-p|--project) (?:\.|(?:\./)?tsconfig\.json)|-b|--build|--incremental|--force`;
export const RUNNERS: readonly Known[] = [
	{ kind: "tests", lang: "py", name: "(?:python3 -m )?pytest", harmless: pytest },
	{ kind: "tests", lang: "py", name: "python3 -m unittest", harmless: String.raw`-[qvbf]+|discover|-s (?:\./)?tests?/?|-t \.` },
	{ kind: "tests", lang: "js", name: "(?:pnpm )?vitest", harmless: String.raw`run|--run|--coverage|--(?:reporter|pool|testTimeout)[= ]\S+|--silent|--no-color|--no-file-parallelism` },
	{ kind: "tests", lang: "js", name: "(?:pnpm )?jest", harmless: "--ci|--coverage|--runInBand|-i|--silent|--verbose|--no-cache|--colors" },
	{ kind: "tests", lang: "js", name: "(?:pnpm )?mocha", harmless: "--recursive|--exit" },
	{ kind: "tests", lang: "js", name: "node --test", harmless: String.raw`--experimental-strip-types|--enable-source-maps|--no-warnings|--(?:test-reporter|import)[= ]\S+|--test-(?:concurrency|timeout)=\d+` },
	{ kind: "tests", lang: "rs", name: "cargo (?:test|nextest run)", harmless: String.raw`${cargo}|--|--nocapture|--show-output|--test-threads[= ]\d+` },
	{ kind: "tests", lang: "go", name: "go test", harmless: String.raw`\./\.\.\.|-v|-race|-cover|-count[= ]\d+|-timeout[= ]\w+`, needs: /\.\/\.\.\./ },
	{ kind: "tests", lang: "swift", name: "swift test", harmless: String.raw`--parallel|--quiet|-q|-v|-c \w+` },
	{ kind: "tests", lang: "swift", name: "xcodebuild", harmless: String.raw`test|-quiet|-(?:scheme|project|workspace|destination|configuration|derivedDataPath) \S+|[A-Z_]+=\S*`, needs: /(?:^| )test(?= |$)/ },
	{ kind: "tests", lang: "any", name: `(?:${pack}|make )test`, harmless: "--|--run|--silent|--coverage|--reporter=\\S+" },
	{ kind: "tests", lang: "any", name: `${pack}test[\\w:.-]+` },
	{ kind: "types", lang: "js", name: "(?:pnpm |yarn |bun )?(?:tsc|vue-tsc|tsgo)", harmless: tsc },
	{ kind: "types", lang: "py", name: "(?:python3 -m )?mypy", harmless: String.raw`\.|--strict|--pretty|--show-error-codes|--no-incremental` },
	{ kind: "types", lang: "py", name: "(?:based)?pyright", harmless: String.raw`\.` },
	{ kind: "types", lang: "rs", name: "cargo check", harmless: cargo },
	{ kind: "types", lang: "any", name: `${pack}(?:typecheck|type-check|check-types)`, harmless: "--silent" },
	{ kind: "types", lang: "any", name: `${pack}(?:typecheck|type-check|check-types)[\\w:.-]+` },
];
/** Variables before a command that choose nothing. */
export const KNOWN_ENV = /^(?:CI|NODE_ENV|PYTHON(?:PATH|DONTWRITEBYTECODE|UNBUFFERED)|PATH|TMPDIR|(?:FORCE|NO)_COLOR|CLICOLOR|RUST_(?:BACKTRACE|LOG)|CARGO_(?:TERM_COLOR|TARGET_DIR|INCREMENTAL)|(?:GIT_)?PAGER|TZ|LANG|LC_ALL|UV_\w+|DEVELOPER_DIR)=/;
/** What `uv run` may be told without changing what runs or where. */
export const UV_OPTIONS = /^(?:--(?:frozen|locked|no-sync|dev|all-extras|all-groups|quiet|offline)|-q|--(?:group|extra|with|python)=\S+)$/;
export const UV_VALUES = /^--(?:group|extra|with|python)$/;
/** Folders whose programs are the known ones. A script of the project, such as ./test, is not. */
export const BIN = /^(?:(?:\S*\/)?(?:\.?venv\/bin|node_modules\/\.bin)|\/\S*\/\.cargo\/bin|\/(?:usr\/|usr\/local\/|opt\/homebrew\/)?bin)\/(?=[\w.+-]+$)/;
