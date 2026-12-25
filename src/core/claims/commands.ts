/** The commands this checker knows, as data. These are safe lists: a program, a verb or an option that is not here counts as unknown, and an unknown command may have changed files and may have run the tests. */
export type Lang = "js" | "py" | "rs" | "go" | "swift" | "any";

/** Programs that write nothing whatever their options are. */
export const LOOK = new Set(": [ basename break cat cd cmp continue cut date df diff dirname du echo exit export false file grep head id jq ls lsof mkdir nl paste pgrep printf ps pwd readlink set shasum sleep stat tail test tr true uptime wait wc which".split(" "));
/** Of these, what prints nothing that can look like a test result. */
export const SILENT = new Set(": break cd continue date exit export false ls mkdir pwd set sleep test true wait which [".split(" "));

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
/** Whole commands that only print, by their documentation. The same programs can do more with other words. */
export const LOOK_LINES = [/^(?:cargo|claude|codex|node|npm|pnpm|python3|rustc|swift|uv) --version$/, /^(?:node|npm|pnpm) -v$/, /^command -v(?: [\w.+-]+)+$/, /^launchctl (?:list|print)(?: [\w./-]+)?$/, /^plutil -p [^-]\S*$/, /^sysctl -n(?: [\w.]+)+$/, /^xcode-select -p$/];
/** The scripts of sed and awk can write by themselves, so only plain ones are known. */
export const PLAIN_SED = [/^[\d$,~+]*[pdq=](?:; ?[\d$,~+]*[pdq=])+$/, /^(?:[\d$,~+]*|\/[^/]*\/(?:,\/[^/]*\/)?)!?[pdq=]$|^s([/|#,])(?:(?!\1).)*\1(?:(?!\1).)*\1[gpI\d]*$/];
/** Outside braces ">" only compares, so a range of lines is plain as well. */
export const PLAIN_AWK = [/^NR ?[<>=]=? ?\d+(?: ?&& ?NR ?[<>=]=? ?\d+)?(?: ?\{ ?print(?: ?\$\d+)? ?\})?$/, /^(?![\s\S]*system)[\w\s${},"'.:;+\-*/()[\]=!~%^&<\\]*$/];

/** Options of git's reading verbs, letters first. */
const GIT_LOOK = "abcCdeghilLMnpPqrsStuUvwxz --oneline --stat --name-only --name-status --porcelain --short --cached --staged --graph --decorate --all --format --pretty --abbrev-ref --show-toplevel --show-current --numstat --shortstat --no-color --color --author --since --until --after --before --grep --follow --diff-filter --exit-code --quiet --verify --is-ancestor --max-count --merged --no-merged --contains --heads --tags --others --exclude-standard --branch --date --reverse --first-parent --count --left-right --merges --no-merges --remotes --list --check --word-diff --ignored --untracked-files --summary --patch --no-patch --unified --git-dir --git-common-dir --is-inside-work-tree --sort --points-at --abbrev --cherry-pick --no-renames --minimal --ignore-all-space --get --no-ext-diff --dirty --always --abbrev-commit";
/** Git verbs that only look. */
export const GIT_READS = "status log diff show rev-parse blame ls-files ls-tree ls-remote grep describe rev-list merge-base cat-file shortlog cherry check-ignore for-each-ref diff-tree".split(" ");
/** Git verbs that leave the files in the folder alone. */
export const GIT_QUIET: Record<string, string> = {
	...Object.fromEntries(GIT_READS.map((verb) => [verb, GIT_LOOK])),
	add: "AuNpfv --all --update --intent-to-add", branch: "aAdDmMqrvu --list --all --show-current --merged --no-merged --contains --delete --set-upstream-to --format --sort", tag: "aldmfnv --list --delete --sort --points-at",
	fetch: "apqtv --all --prune --tags --quiet --depth --unshallow --no-tags", remote: "v",
	commit: "aFmqsSv --amend --no-edit --allow-empty --signoff --no-verify --no-gpg-sign --author --date --trailer --quiet --message --dry-run",
	push: "ufqndov --set-upstream --force --force-with-lease --tags --follow-tags --no-verify --quiet --porcelain --atomic --delete --dry-run",
	"stash list": GIT_LOOK, "stash show": GIT_LOOK, "worktree list": " --porcelain", "worktree prune": "v", "remote get-url": "", "config --get": "", "config --list": "",
};
/** Options that stand before git's verb and change nothing but names and colours. */
export const GIT_BEFORE = /^(?:user\.\w+|core\.pager|color\.\w+|commit\.gpgsign|advice\.\w+)=/;
/** Verbs that change files but never make a commit of their own. */
export const NO_COMMIT = /^(?:git (?:checkout|switch|restore|stash|clean|worktree)|gh pr (?:merge|checkout))(?= |$)/;
export const GH_QUIET = /^gh (?:pr (?:view|list|checks|create|diff|comment|edit|review|ready|status)|run (?:view|list|watch)|repo (?:view|list|create|edit)|issue (?:view|list|create|comment|edit|close|reopen|status)|api|auth status|release (?:view|list)|search \w+|workflow (?:view|list|run)|label (?:list|create|edit))(?= |$)/;
export const GH_OPTIONS = "RLqXfFHtbBdlaswr --repo --json --jq --state --limit --title --body --body-file --base --head --draft --fill --label --search --author --watch --interval --fail-fast --log --log-failed --method --paginate --slurp --template --public --private --source --push --remote --description --comments --name-only --required --exit-status --ref --web --assignee --reviewer --milestone --comment --approve --request-changes --field --raw-field --header --input --silent --add-label --remove-label --add-reviewer --workflow --branch --event --job --attempt --verbose --reason --undo --color --default-branch";

/** Words after a command, one pattern per word, so no word can be read in two ways. `--x=PATTERN` is an option with a value, as the next word or after an equals sign; without a pattern any value fits that is no option. `\x3d` is an equals sign inside a word. */
const PATHS = String.raw`[\w./*][^\x3d]*`;
const CARGO = "--workspace --all --all-features --locked --offline --release --quiet --verbose --no-fail-fast -[qv]+ --color= --features= --message-format=";
/** Commands that by name only build, check or serve, with the words they may have. */
export const CHECKS: ReadonlyArray<[name: string, words: string]> = [
	["(?:pnpm|npm|yarn|bun)(?: run)? (?:build|dev|start|preview|serve)", ""],
	["cargo (?:build|check|clippy)", `${CARGO} --all-targets -p= -- -[DWA]=[\\w:-]+`],
	["go (?:build|vet)", String.raw`\./\S*`],
	["swift build", "-c= -q --quiet"],
	["(?:pnpm )?eslint", `--quiet --max-warnings=\\d+ --ext= ${PATHS}`],
	["(?:pnpm )?biome (?:check|lint|ci)", `--error-on-warnings --diagnostic-level=\\w+ ${PATHS}`],
	["(?:pnpm )?prettier (?:--check|-c)", PATHS],
	["ruff (?:check|format --check|format --diff)", `-q --quiet --no-cache --output-format=\\w+ ${PATHS}`],
	["(?:pnpm )?(?:vite|next) build", ""], ["(?:shellcheck|actionlint)", PATHS],
];
/** A linter's own lines never look like a type checker's, see `runResult`. */
export const LINTS = /^(?:pnpm )?(?:eslint|biome|prettier|ruff|shellcheck|actionlint) /;

/** Lists, helps or prints a version: no run at all, and nothing is written. */
export const NO_RUN = /^(?:--collect-only|--co|--list|--listTests|--version|-V|--help|-h|--showConfig|--no-run)$/;
/** Options that choose a part and write nothing. A runner with an option that is neither here nor harmless, such as a snapshot update or `tsc --init`, may have written files. */
export const CHOOSES = `-k= -m= -t= -g= --grep= --testNamePattern= --testPathPatterns?= --test-name-pattern= --test-only --filter= --lf --last-failed --ff --sw --deselect= --ignore= --ignore-glob= --shard= --changed --related --onlyChanged --onlyFailures -o --selectProjects= --project= --dir= --package= -p= --lib --bins? --doc --test= --exclude= --skip= --ignored --all-targets --workspaces? --workspace= --if-present -run= -short -count= -scheme= -workspace= -project= -destination= -configuration= -derivedDataPath= -quiet -(?:only|skip)-testing\\S* -testPlan= --skipLibCheck --strict --testmon [^-][^]*`;
/** Test runners and type checkers. `harmless` are the only words after the name that leave a run whole; a run with any other word covers a part. Without `harmless` it always does. `needs` is a word it must have. */
export interface Known { kind: "tests" | "types"; lang: Lang; name: string; harmless?: string; needs?: string }
const PACK = "(?:pnpm|npm|yarn|bun) (?:run )?";
export const RUNNERS: readonly Known[] = [
	{ kind: "tests", lang: "py", name: "(?:python3 -m )?pytest", harmless: String.raw`-[qvxsl]+ -r\w+ -n=\w+ -W= -p=no:\S+ --tb=\w+ --cov --cov\x3d\S+ --cov-report= --color=\w+ --durations=\d+ --maxfail=\d+ --timeout=\d+ --basetemp= --no-cov --no-header --strict-markers --disable-warnings (?:\./)?tests?/? \.` },
	{ kind: "tests", lang: "py", name: "python3 -m unittest", harmless: String.raw`-[qvbf]+ discover -s=(?:\./)?tests?/? -t=\.` },
	{ kind: "tests", lang: "js", name: "(?:pnpm )?vitest", harmless: "run --run --coverage --reporter= --pool= --testTimeout= --silent --no-color --no-file-parallelism" },
	{ kind: "tests", lang: "js", name: "(?:pnpm )?jest", harmless: "--ci --coverage --runInBand -i --silent --verbose --no-cache --colors" },
	{ kind: "tests", lang: "js", name: "(?:pnpm )?mocha", harmless: "--recursive --exit" },
	{ kind: "tests", lang: "js", name: "node --test", harmless: String.raw`--experimental-strip-types --enable-source-maps --no-warnings --test-reporter= --import= --test-(?:concurrency|timeout)\x3d\d+` },
	{ kind: "tests", lang: "rs", name: "cargo test", harmless: `${CARGO} -- --nocapture --show-output --test-threads=\\d+` },
	{ kind: "tests", lang: "rs", name: "cargo nextest run" },
	{ kind: "tests", lang: "go", name: "go test", harmless: String.raw`\./\.\.\. -v -race -cover -count=\d+ -timeout=\w+`, needs: "./..." },
	{ kind: "tests", lang: "swift", name: "swift test", harmless: "--parallel --quiet -q -v -c=" },
	{ kind: "tests", lang: "swift", name: "xcodebuild", needs: "test" },
	{ kind: "tests", lang: "any", name: `(?:${PACK}|make )test`, harmless: String.raw`-- --run --silent --coverage --reporter\x3d\S+` },
	{ kind: "tests", lang: "any", name: `${PACK}test[\\w:.-]+` },
	{ kind: "types", lang: "js", name: "(?:pnpm |yarn |bun )?(?:tsc|vue-tsc|tsgo)", harmless: String.raw`--noEmit --pretty true false -p=(?:\.|(?:\./)?tsconfig\.json) --project=(?:\.|(?:\./)?tsconfig\.json) -b --build --incremental --force` },
	{ kind: "types", lang: "py", name: "(?:python3 -m )?mypy", harmless: String.raw`\. --strict --pretty --show-error-codes --no-incremental` },
	{ kind: "types", lang: "py", name: "(?:based)?pyright", harmless: String.raw`\.` },
	{ kind: "types", lang: "rs", name: "cargo check", harmless: `${CARGO} --all-targets` },
	{ kind: "types", lang: "any", name: `${PACK}(?:typecheck|type-check|check-types)`, harmless: "--silent" },
	{ kind: "types", lang: "any", name: `${PACK}(?:typecheck|type-check|check-types)[\\w:.-]+` },
];
/** Variables that choose nothing. Any other, set or exported before a command, makes that command unknown. */
export const KNOWN_ENV = [/^(?:CI|TMPDIR|FORCE_COLOR|NO_COLOR|CLICOLOR|RUST_BACKTRACE|RUST_LOG|CARGO_TERM_COLOR|PYTHONDONTWRITEBYTECODE|PYTHONUNBUFFERED|TZ|LANG|LC_ALL)(?:=|$)/, /^(?:GIT_)?PAGER=(?:cat)?$/];
/** What `uv run` may be told without changing what runs or where. */
export const UV_OPTIONS = /^(?:--(?:frozen|locked|no-sync|dev|all-extras|all-groups|quiet|offline)|-q|--(?:group|extra|with|python)=\S+)$/;
export const UV_VALUES = /^--(?:group|extra|with|python)$/;
/** Folders whose programs are the known ones. A script of the project, such as ./test, is not. */
export const BIN = /^(?:(?:\S*\/)?(?:\.?venv\/bin|node_modules\/\.bin)|\/\S*\/\.cargo\/bin|\/(?:usr\/|usr\/local\/|opt\/homebrew\/)?bin)\/(?=[\w.+-]+$)/;
