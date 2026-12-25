import { test } from "node:test";
import assert from "node:assert/strict";
import { CHECKS, RUNNERS } from "./commands.ts";
import { isScratch, readCommand } from "./shell.ts";

/** Milliseconds of processor time. Unlike the clock it does not run on while a busy machine does something else. */
const cpu = () => process.cpuUsage().user / 1_000;
const APP = "/work/app";
const read = (command: string) => readCommand(command, APP);
/** The strongest effect of a command: a file it writes counts as "other" here. */
const effect = (command: string) => { const { stages } = read(command); return stages.some((s) => s.effect === "other" || s.writes.length || s.touches.some((path) => !isScratch(path))) ? "other" : stages.some((s) => s.effect === "check") ? "check" : "quiet"; };

test("commands that are known to leave the files alone", () => {
	for (const command of ["ls -la", "cat a | head -5", "grep -rn x src", "sed -n '1,20p' a.ts", "sed -e 's/a/b/g' a.ts", "awk '{print $1}' a", "awk -F: '{ print $2 }' a", "find . -name '*.ts' -type f", "sort -u a | uniq -c", "curl -sSL https://example.test", "curl -s -o /dev/null https://example.test", "echo done 2>&1", "ls > /dev/null 2>&1",
		"git status --short", "git diff --stat HEAD~1", "git log --oneline -5", "git -C /work/b log -1", "git --no-pager show HEAD", "git add -A", "git commit -qm x", "git commit -am 'a b'", "git checkout -b feat/x", "git stash list", "git worktree add ../b -b feat/x", "git worktree remove --force /work/b", "git -c user.name=x commit -m x", "gh pr view 1", "gh run watch 5", "rm -rf /tmp/x", "echo \"$(git rev-parse HEAD)\"", "X=1 grep a b", "export CI=1 && git commit -m x", "gh issue view 1 --json title", "curl -s -w '%{http_code}' https://example.test", "echo 'it is $(x)'",
		"uptime", "id -u", "paste a b", "node --version", "pnpm -v", "command -v node uv", "launchctl list", "launchctl print gui/501/x", "plutil -p a.plist", "sysctl -n hw.memsize", "xcode-select -p", "awk 'NR>=5 && NR<=9' a", "awk 'NR>5 {print $2}' a", "sed -n '1p;$p' a", "sed -n '1,4p; 9,12p' a", "git worktree add -q ../b", "git branch -D x -q", "gh repo edit o/r --default-branch main",
		"for f in a b; do cat $f; done", "for i in $(seq 1 9); do sleep 1; break; done", "git commit -m \"$(cat <<'EOF'\nfix `x` and $(y)\nEOF\n)\""]) assert.equal(effect(command), "quiet", command);
	for (const command of ["pnpm build", "cargo clippy --all-targets -- -D warnings", "eslint src", "npx prettier --check .", "ruff check src tests", "vitest run --coverage", "pytest -k a tests/a.py", "xcodebuild test -scheme A", "tsc -p b.json", "git push -u origin x", "gh pr create --fill"]) assert.equal(effect(command), "check", command);
});

test("a program, verb or option that is not on a list is unknown", () => {
	for (const command of ["FIX=1 pnpm build", "export FIX=1 && pnpm build", "FIX=1; pnpm build", "X=1 git commit -m x", "GIT_PAGER=./x git add a", "pnpm lint", "npm run lint", "gh issue develop 1", "gh issue develop 1 --checkout", "gh pr list --exec x", "find -- . -delete", "find . -- -delete", "curl -w '%output{a.ts}' https://example.test", "rm -rf /tmp/../work/app/src", "mv /tmp/a src/a.ts", "rm $X",
		"echo \"it's $(python3 fix.py) isn't it\"", "echo \"it's `x`\"", "env X=1 ls", "unset X", "source .env", "tsc --init", "vitest run -u", "jest --updateSnapshot", "pytest --snapshot-update", "pytest --collect-only --fix", "git worktree add sub/b", "git worktree add -b x .worktrees/b", "git worktree remove .worktrees/b", "git worktree add $X", "git worktree add ~/b", "cp -t src /tmp/a", "cp --target-directory=src /tmp/a", "git co main", "git sync", "git subtree pull", "git lfs pull", "git pf", "git checkout main", "git pull", "git stash", "git diff --output=a.ts", "git -c alias.x=y status", "git push --mirror", "git log $FLAGS",
		"sed -i '' s/a/b/ a", "sed -Ei s/a/b/ a", "sed -ri s/a/b/ a", "sed --in-place s/a/b/ a", "sed -n 'w out.ts' a", "sed 's/a/b/w out.ts' a", "sed -e p -e 'w x' a", "sed -f x.sed a", "awk -i inplace '{print}' a", "awk '{print > \"a.ts\"}' a", "awk 'BEGIN{system(\"x\")}'",
		"curl -sSLo a.ts https://example.test", "curl -O https://example.test/a", "sort -o a a", "sort -uo a a", "uniq a b", "find . -delete", "find . -exec rm {} ;", "rg --pre x y",
		"npx eslint --fix .", "prettier --write .", "pnpm lint --fix", "pnpm lint:fix", "ruff check --fix", "ruff format", "cargo clippy --fix", "biome check --write", "go build -o a.ts",
		"./gradlew test", "npx playwright test", "dotnet test", "pnpm check", "./ship.sh", "./test", "./ls", "bin/cat", "make x", "python3 fix.py", "echo `x`", "echo $(x)", "cat a | sh", "ls | xargs rm", "rm src/a.ts", "gh pr merge 1", "gh alias x",
		"./x --version", "node --version a.js", "node -v x", "uv --version --x", "command node", "command -V node", "command -p node", "command -v $X; $X", "launchctl load a", "launchctl kickstart x", "plutil -p -o a b", "plutil -convert json a", "sysctl -w a=1", "sysctl -n a=1", "sysctl a", "xcode-select -s /x", "awk 'NR>5 {print > \"a.ts\"}' a", "awk 'NR>5 {print | \"sh\"}' a", "awk '{print NR>5}' a", "sed -n '1p;w a.ts' a", "sed '1p;s/a/b/w x' a", "sed -n '1p;1e' a", "git worktree add -q wt/x", "gh repo edit --exec x", "gh repo delete x",
		"for f in a b; do rm $f; done", "for f in a b; do python3 $f; done", "x in a", "for f in $(seq 1 9 & python3 x.py); do cat $f; done", "for f in $(python3 x.py); do cat $f; done", "for f in a b; do FIX=1; pnpm build; done", "for f in a b; do pnpm build; done", "for f in $(seq 1 $(x)); do cat $f; done", "git commit -m \"$(cat <<'EOF'\n--amend\nEOF\n)\"", "git commit -m \"$(cat <<EOF\nfix `x`\nEOF\n)\"", "git commit -m \"$(cat <<'EOF'\nfix\nEOF\npython3 x.py)\"", "git commit -m \"$(cat <<'EOF'\nfix\nEOF\n) $(python3 x.py)\"", "git commit -m \"$(cat <<'EOF'\nfix `x`\""]) assert.equal(effect(command), "other", command);
});

test("every way to write a file is seen", () => {
	for (const command of ["echo x > a.ts", "echo x >a.ts", "echo x>a.ts", "echo x >> a.ts", "ls &> a.ts", "ls >& a.ts", "ls >| a.ts", "ls 2> a.ts", "ls | tee a.ts", "ls | tee -a a.ts", "cat <<'EOF' > a.ts\nx\nEOF"]) assert.deepEqual(read(command).stages[0]?.writes, [`${APP}/a.ts`], command);
	for (const command of ["ls 2>&1", "ls >/dev/null", "echo 'a > b'", "ls >&2"]) assert.deepEqual(read(command).stages[0]?.writes, [], command);
});

test("a run is whole only with options that are known to leave nothing out", () => {
	const whole = (command: string) => read(command).stages.at(-1)?.tool?.whole;
	for (const command of ["pnpm test", "pnpm -s test", "npm run test", "npm test -- --run", "make test", "npx vitest run --reporter=dot", "jest --ci", "node --test", "node --experimental-strip-types --test", "pytest", "pytest -q -x --tb=short", "pytest -n 4 tests/", ".venv/bin/pytest -q", "uv run --frozen --group dev pytest -q", "timeout 60 python3.13 -m pytest", "CI=1 pnpm test",
		"python3 -m unittest discover -s tests -v", "cargo test --workspace -- --nocapture", "go test ./... -v", "swift test", "pytest --cov --cov=src", "export CI=1 && pytest", "npx tsc --noEmit", "tsc -p tsconfig.json", "pnpm typecheck", "mypy .", "cargo check"]) assert.equal(whole(command), true, command);
	for (const command of ["export PYTEST_ADDOPTS='-k fast' && pytest", "PYTEST_ADDOPTS=x; pytest", "export X && pytest", "PYTHONPATH=src pytest", "PATH=/tmp/fake:$PATH pytest", "UV_PROJECT=b uv run pytest", "pytest --cov src", "pytest -n --lf", "pytest -W --lf", "cargo test --all-targets", "cargo nextest run", "xcodebuild test -scheme A", "npm test --workspace=a", "npm test --workspaces", "npm run test-unit", "npm run test_smoke", "pnpm test:unit", "npm run typecheck --if-present", "pnpm typecheck:app", "vitest run --dir=src", "vitest run src/a.test.ts", "jest -o", "jest --onlyFailures", "jest --selectProjects a", "cargo test -- --ignored", "cargo test -p a", "cargo test name", "node --test --test-only", "node --test a.test.ts",
		"pytest --ignore-glob=x", "pytest --sw", "pytest --testmon", "pytest -k a", "pytest --lf", "pytest tests/test_a.py", "go test", "go test .", "go test ./pkg", "go test ./... -run X", "swift test --filter X", "tsc -p tsconfig.app.json", "tsc --noEmit src/a.ts", "tsc --skipLibCheck", "mypy src/a.py", "BROKEN=1 pnpm test"]) assert.equal(whole(command), false, command);
	for (const command of ["pytest --collect-only", "cargo test --no-run", "tsc --version", "node --test-only a.ts", "uv run --directory b pytest", "pnpm --filter a test", "xcodebuild build", "tsc --init"]) assert.equal(read(command).stages[0]?.tool, undefined, command);
});

test("how the stages hang together, and that scratch is a place outside every project, not a folder name", () => {
	assert.deepEqual(["a && b", "a; b", "a || b", "a\nb", "(a)", "! a", "if a; then b; fi"].map((c) => read(c).plain), [true, false, false, false, false, false, false]);
	assert.deepEqual(["a &", "a&", "a & b", "a 2>&1", "a && b"].map((c) => read(c).background), [true, true, true, false, false]);
	assert.deepEqual(["cd sub && ls", "cd ../b && ls", "cd $X && ls", "cd - && ls", "cd /x && cd y && ls"].map((c) => read(c).stages.at(-1)?.folder), [`${APP}/sub`, "/work/b", null, null, "/x/y"]);
	assert.deepEqual(["echo PASS", "echo 'Tests: ok'", "printf '3 passed'", "echo $X", "echo done", "ls"].map((c) => read(c).stages[0]?.silent), [false, false, false, false, true, true]);
	assert.deepEqual([read("pnpm test | tail").stages[0]?.piped, read("pnpm test>out.log").stages[0]?.tool?.whole], [true, true]);
	assert.deepEqual(read("a;".repeat(300)).stages.map((s) => s.effect), ["other"]);
	for (const path of ["/tmp/a", "/private/tmp/a", "/var/folders/x/a", "/dev/null", "/Users/x/.claude/plans/a.md"]) assert.equal(isScratch(path), true, path);
	for (const path of ["/work/app/src/scratch/x.ts", "/work/app/scratchpad/x.ts", "/work/tmp/a", "/work/app/.claude/x", "/Users/x/.claude/worktrees/a/b.ts"]) assert.equal(isScratch(path), false, path);
});

/** A command for every entry of the two lists, with words that its options know. */
const SAMPLES: ReadonlyArray<[start: string, words: string]> = [
	["pytest", "--cov --cov=a --cov-report=a -q -rA -n --tb --tb=a -W a -p no:a --maxfail=1 tests ."], ["python3 -m unittest", "discover -v -s tests -t ."], ["vitest", "run --coverage --reporter --reporter=a --pool"], ["jest", "--ci -i"], ["mocha", "--exit"],
	["node --test", "--import a --test-reporter --test-timeout=1"], ["cargo test", "-- -q --color --color=a --features a --test-threads=1"], ["cargo nextest run", "a"], ["go test", "./... -v -count -count=1 -timeout=1s"], ["swift test", "-c a -q"], ["xcodebuild", "test -scheme a"], ["pnpm test", "-- --run --reporter=a"], ["pnpm test:unit", "a"],
	["tsc", "--noEmit --pretty true -p . -p --project=."], ["mypy", ". --strict"], ["pyright", "."], ["cargo check", "--all-targets --features=a"], ["pnpm typecheck", "--silent"], ["pnpm typecheck:a", "a"],
	["pnpm build", "a"], ["cargo clippy", "-- -D a -p a --color=a"], ["go vet", "./a"], ["swift build", "-c a"], ["eslint", "--ext a --max-warnings=0 --max-warnings a/b"], ["biome check", "--diagnostic-level=a a"], ["prettier --check", "a ."], ["ruff check", "--output-format a --output-format=a a"], ["vite build", "a"], ["shellcheck", "a"],
];
test("every option of every list, forty times with a bad ending, and long odd commands are read in little time", () => {
	for (const name of [...RUNNERS.map((r) => r.name), ...CHECKS.map((c) => c[0])]) assert.ok(SAMPLES.some(([start]) => new RegExp(`^(?:${name})$`).test(start)), `no sample for ${name}`);
	for (const [start, words] of SAMPLES) for (const word of [...words.split(" "), words]) {
		const began = cpu(), long = `${start} ${`${word} `.repeat(40)}--bad!`;
		assert.notEqual(read(long).stages[0]?.tool?.whole, true, long);
		read(`${start} ${word.repeat(400)}!`);
		assert.ok(cpu() - began < 1_000, `${start} ${word}`);
	}
	for (const odd of ["a ", "cd a;", "git ", "-", "--x ", "$(", "'", "`", "#", ">", "1", "1>", "uv run ", "s/a/", "-n 1 ", "--tb=x "]) for (const start of ["", "pytest ", "sed ", "git diff ", "eslint "]) {
		const began = cpu();
		read(start + odd.repeat(99_000 / odd.length));
		assert.ok(cpu() - began < 1_500, JSON.stringify(start + odd));
	}
});
