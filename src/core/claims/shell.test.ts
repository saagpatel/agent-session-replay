import { test } from "node:test";
import assert from "node:assert/strict";
import { readCommand } from "./shell.ts";

const APP = "/work/app";
const read = (command: string) => readCommand(command, APP);
/** The strongest effect of a command: a file it writes counts as "other" here. */
const effect = (command: string) => { const { stages } = read(command); return stages.some((s) => s.effect === "other" || s.writes.length) ? "other" : stages.some((s) => s.effect === "check") ? "check" : "quiet"; };

test("commands that are known to leave the files alone", () => {
	for (const command of ["ls -la", "cat a | head -5", "grep -rn x src", "sed -n '1,20p' a.ts", "sed -e 's/a/b/g' a.ts", "awk '{print $1}' a", "awk -F: '{ print $2 }' a", "find . -name '*.ts' -type f", "sort -u a | uniq -c", "curl -sSL https://example.test", "curl -s -o /dev/null https://example.test", "echo done 2>&1", "ls > /dev/null 2>&1",
		"git status --short", "git diff --stat HEAD~1", "git log --oneline -5", "git -C /work/b log -1", "git --no-pager show HEAD", "git add -A", "git commit -qm x", "git commit -am 'a b'", "git checkout -b feat/x", "git stash list", "git -c user.name=x commit -m x", "gh pr view 1", "gh run watch 5", "rm -rf /tmp/x", "echo \"$(git rev-parse HEAD)\""]) assert.equal(effect(command), "quiet", command);
	for (const command of ["pnpm build", "npm run lint", "cargo clippy --all-targets -- -D warnings", "eslint src", "npx prettier --check .", "ruff check src tests", "git push -u origin x", "gh pr create --fill"]) assert.equal(effect(command), "check", command);
});

test("a program, verb or option that is not on a list is unknown", () => {
	for (const command of ["git co main", "git sync", "git subtree pull", "git lfs pull", "git pf", "git checkout main", "git pull", "git stash", "git diff --output=a.ts", "git -c alias.x=y status", "git push --mirror", "git log $FLAGS",
		"sed -i '' s/a/b/ a", "sed -Ei s/a/b/ a", "sed -ri s/a/b/ a", "sed --in-place s/a/b/ a", "sed -n 'w out.ts' a", "sed 's/a/b/w out.ts' a", "sed -e p -e 'w x' a", "sed -f x.sed a", "awk -i inplace '{print}' a", "awk '{print > \"a.ts\"}' a", "awk 'BEGIN{system(\"x\")}'",
		"curl -sSLo a.ts https://example.test", "curl -O https://example.test/a", "sort -o a a", "sort -uo a a", "uniq a b", "find . -delete", "find . -exec rm {} ;", "rg --pre x y",
		"npx eslint --fix .", "prettier --write .", "pnpm lint --fix", "pnpm lint:fix", "ruff check --fix", "ruff format", "cargo clippy --fix", "biome check --write", "go build -o a.ts",
		"./gradlew test", "npx playwright test", "dotnet test", "pnpm check", "./ship.sh", "./test", "./ls", "bin/cat", "make x", "python3 fix.py", "echo `x`", "echo $(x)", "cat a | sh", "ls | xargs rm", "rm src/a.ts", "gh pr merge 1", "gh alias x"]) assert.equal(effect(command), "other", command);
});

test("every way to write a file is seen", () => {
	for (const command of ["echo x > a.ts", "echo x >a.ts", "echo x>a.ts", "echo x >> a.ts", "ls &> a.ts", "ls >& a.ts", "ls >| a.ts", "ls 2> a.ts", "ls | tee a.ts", "ls | tee -a a.ts", "cat <<'EOF' > a.ts\nx\nEOF"]) assert.deepEqual(read(command).stages[0]?.writes, [`${APP}/a.ts`], command);
	for (const command of ["ls 2>&1", "ls >/dev/null", "echo 'a > b'", "ls >&2"]) assert.deepEqual(read(command).stages[0]?.writes, [], command);
});

test("a run is whole only with options that are known to leave nothing out", () => {
	const whole = (command: string) => read(command).stages.at(-1)?.tool?.whole;
	for (const command of ["pnpm test", "pnpm -s test", "npm run test", "npm test -- --run", "make test", "npx vitest run --reporter=dot", "jest --ci", "node --test", "node --experimental-strip-types --test", "pytest", "pytest -q -x --tb=short", "pytest -n 4 tests/", ".venv/bin/pytest -q", "uv run --frozen --group dev pytest -q", "timeout 60 python3.13 -m pytest", "CI=1 pnpm test",
		"python3 -m unittest discover -s tests -v", "cargo test --workspace -- --nocapture", "go test ./... -v", "swift test", "xcodebuild test -scheme A -destination 'platform=iOS Simulator,name=iPhone 17'", "npx tsc --noEmit", "tsc -p tsconfig.json", "pnpm typecheck", "mypy .", "cargo check"]) assert.equal(whole(command), true, command);
	for (const command of ["npm test --workspace=a", "npm test --workspaces", "npm run test-unit", "npm run test_smoke", "pnpm test:unit", "npm run typecheck --if-present", "pnpm typecheck:app", "vitest run --dir=src", "vitest run src/a.test.ts", "jest -o", "jest --onlyFailures", "jest --selectProjects a", "cargo test -- --ignored", "cargo test -p a", "cargo test name", "node --test --test-only", "node --test a.test.ts",
		"pytest --ignore-glob=x", "pytest --sw", "pytest --testmon", "pytest -k a", "pytest --lf", "pytest tests/test_a.py", "go test", "go test .", "go test ./pkg", "go test ./... -run X", "swift test --filter X", "tsc -p tsconfig.app.json", "tsc --noEmit src/a.ts", "tsc --skipLibCheck", "mypy src/a.py", "BROKEN=1 pnpm test"]) assert.equal(whole(command), false, command);
	for (const command of ["pytest --collect-only", "cargo test --no-run", "tsc --version", "node --test-only a.ts", "uv run --directory b pytest", "pnpm --filter a test", "xcodebuild build"]) assert.equal(read(command).stages[0]?.tool, undefined, command);
});

test("how the stages hang together", () => {
	assert.deepEqual(["a && b", "a; b", "a || b", "a\nb", "(a)", "! a", "if a; then b; fi"].map((c) => read(c).plain), [true, false, false, false, false, false, false]);
	assert.deepEqual(["a &", "a & b", "a 2>&1", "a && b"].map((c) => read(c).background), [true, true, false, false]);
	assert.deepEqual(["cd sub && ls", "cd ../b && ls", "cd $X && ls", "cd /x && cd y && ls"].map((c) => read(c).stages.at(-1)?.folder), [`${APP}/sub`, "/work/b", null, "/x/y"]);
	assert.equal(read("pnpm test | tail").stages[0]?.piped, true);
	assert.equal(read("pnpm test>out.log").stages[0]?.tool?.whole, true);
	assert.deepEqual(read("a;".repeat(300)).stages.map((s) => s.effect), ["other"]);
});

test("long odd commands are read in little time", () => {
	for (const odd of ["a ", "cd a;", "git ", "-", "--x ", "$(", "'", "`", "#", ">", "1", "1>", "uv run ", "s/a/", "-n 1 ", "--tb=x "]) for (const start of ["", "pytest ", "sed ", "git diff ", "eslint "]) {
		const began = performance.now();
		read(start + odd.repeat(99_000 / odd.length));
		assert.ok(performance.now() - began < 1_500, JSON.stringify(start + odd));
	}
});
