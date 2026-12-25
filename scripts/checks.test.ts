import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
const check = readFileSync("scripts/check.mjs", "utf8");
const ci = readFileSync(".github/workflows/ci.yml", "utf8");

function folder(t: TestContext, files: Record<string, string>): string {
	const dir = mkdtempSync(join(tmpdir(), "asr-checks-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(join(dir, name, ".."), { recursive: true });
		writeFileSync(join(dir, name), text, { mode: 0o755 });
	}
	return dir;
}

test("CI runs the whole check, and the check runs every script that holds tests", () => {
	assert.match(ci, /run: pnpm install --frozen-lockfile && pnpm check$/m);
	const steps = /for \(const script of \[(.*)\]\)/.exec(check)![1]!;
	for (const script of ["typecheck", "test", "test:scripts", "test:ui", "render:smoke"]) assert.ok(steps.includes(`"${script}"`), script);
	assert.match(pkg.scripts["test:ui"]!, /ssr-ui-run\.mjs$/);
	// Every test file has a name and a place that one of the two patterns finds.
	assert.ok(pkg.scripts.test!.endsWith(' "src/**/*.test.ts"'));
	assert.ok(pkg.scripts["test:scripts"]!.endsWith(' "scripts/**/*.test.ts"'));
	const files = ["src", "scripts"].flatMap((root) => readdirSync(root, { recursive: true, encoding: "utf8" }).map((name) => join(root, name)));
	assert.deepEqual(files.filter((name) => /[.-](test|spec)\.[cm]?[jt]sx?$/.test(name) && !name.endsWith(".test.ts")), []);
	for (const script of ["test", "test:scripts", "test:video"]) assert.match(pkg.scripts[script]!, /--test-reporter=\.\/scripts\/tests-ran\.mjs/, script);
});

test("CI runs the Swift tests on a Mac, read only, with a time limit and nothing to sign with", () => {
	assert.match(ci, /^permissions:\n {2}contents: read\n/m);
	const job = /^ {2}quicklook:\n([\s\S]*?)(?=^ {2}\S|(?![\s\S]))/m.exec(ci)![1]!;
	assert.match(job, /runs-on: macos-/);
	assert.match(job, /timeout-minutes: \d+/);
	assert.match(job, /run: quicklook\/scripts\/test\.sh$/m);
	assert.doesNotMatch(job, /secrets\.|permissions:|continue-on-error|codesign|^ +if:/m);
	const pin = /uses: (actions\/checkout@[0-9a-f]{40}) /;
	assert.equal(pin.exec(job)![1], pin.exec(ci)![1]);
});

function nodeTest(dir: string, pattern: string, env: Record<string, string> = {}) {
	const clean = { ...process.env, ...env };
	delete clean.NODE_TEST_CONTEXT;
	if (!env.GITHUB_ACTIONS) delete clean.GITHUB_ACTIONS;
	return spawnSync(process.execPath, ["--test", "--experimental-strip-types", `--test-reporter=${resolve("scripts/tests-ran.mjs")}`, pattern], { cwd: dir, encoding: "utf8", env: clean });
}

test("a test run that looked at nothing fails, and a skipped test is named", (t) => {
	const head = 'import { test } from "node:test";\n';
	const dir = folder(t, {
		"good.test.ts": `${head}test("works", () => {});`,
		"some.test.ts": `${head}test("works", () => {}); test("film", { skip: "no browser" }, () => {});`,
		"bad.test.ts": `${head}test("breaks", () => { throw new Error("no"); });`,
		"empty.test.ts": "export {};",
		"suites.test.ts": 'import { describe, it, test } from "node:test";\ntest("outer", async (t) => { await t.test("inner", () => {}); await t.test("left out", { skip: "a\\nb 5%" }, () => {}); });\ndescribe("some", () => { it("works", () => {}); it.skip("off"); it.todo("idea"); });\ndescribe("none", () => {});',
		"bare.test.ts": 'import { describe, it } from "node:test";\ndescribe("none", () => {}); describe("off", () => { it.skip("later"); });',
		"early.test.ts": `${head}import { setTimeout } from "node:timers/promises";\ntest("works", () => {}); await setTimeout(500); process.exit(0); test("never", () => {});`,
		"shared.ts": `${head}test("shared", () => {});`,
		"uses.test.ts": 'import "./shared.ts";',
		"both.test.ts": `import "./shared.ts";\n${head}test("own", () => {});`,
		"usesearly.test.ts": 'import "./shared.ts";\nimport { setTimeout } from "node:timers/promises";\nawait setTimeout(500); process.exit(0);',
		"skipped.test.ts": `${head}test("later", { skip: true }, () => {}); test("idea", { todo: true }, () => {});`,
	});
	const good = nodeTest(dir, "good.test.ts");
	assert.deepEqual([good.status, good.stdout], [0, ""]);
	const some = nodeTest(dir, "some.test.ts");
	assert.equal(some.status, 0);
	assert.match(some.stdout, /1 skipped:\n- film \(no browser\)/);
	assert.doesNotMatch(some.stdout, /::notice/);
	assert.match(nodeTest(dir, "some.test.ts", { GITHUB_ACTIONS: "true" }).stdout, /^::notice title=Tests not run::film \(no browser\)$/m);
	assert.equal(nodeTest(dir, "bad.test.ts").status, 1);
	const none = nodeTest(dir, "gone/*.test.ts");
	assert.equal(none.status, 1);
	assert.match(none.stdout, /No test file was found/);
	const suites = nodeTest(dir, "suites.test.ts", { GITHUB_ACTIONS: "true" });
	assert.equal(suites.status, 0, suites.stdout);
	assert.match(suites.stdout, /- off \(no reason given\)/);
	assert.match(suites.stdout, /^::notice title=Tests not run::left out \(a%0Ab 5%25\); off \(no reason given\)$/m);
	const early = nodeTest(dir, "{good,early}.test.ts");
	assert.equal(early.status, 1);
	assert.match(early.stdout, /early\.test\.ts ended before all its tests had run/);
	assert.doesNotMatch(early.stdout, /good/);
	const shared = nodeTest(dir, "{uses,both}.test.ts");
	assert.deepEqual([shared.status, shared.stdout], [0, ""], "tests may sit in an imported file");
	const sharedEarly = nodeTest(dir, "{uses,usesearly}.test.ts");
	assert.equal(sharedEarly.status, 1);
	assert.match(sharedEarly.stdout, /^usesearly\.test\.ts ended before all its tests had run/m);
	for (const name of ["empty", "skipped", "bare"]) {
		const idle = nodeTest(dir, `{good,${name}}.test.ts`);
		assert.equal(idle.status, 1, name);
		assert.match(idle.stdout, new RegExp(`No test ran in ${name}\\.test\\.ts`));
	}
});

test("a screen check that does not reach its end fails", (t) => {
	for (const [runner, checks] of [["ssr-ui-run.mjs", "test-ui.tsx"], ["ssr-run.mjs", "render-smoke.tsx"]] as const) {
		for (const [text, status] of [["", 1], ["process.exit(0); export const finished = true;", 1], ["export const finished = true;", 0]] as const) {
			const dir = folder(t, { [`scripts/${checks}`]: text });
			copyFileSync(join("scripts", runner), join(dir, "scripts", runner));
			symlinkSync(resolve("node_modules"), join(dir, "node_modules"));
			const run = spawnSync(process.execPath, [`scripts/${runner}`], { cwd: dir, encoding: "utf8" });
			assert.equal(run.status, status, run.stderr);
			if (status) assert.match(run.stderr, /did not reach its end/);
		}
	}
});

test("the Swift check fails when Swift fails, when no test ran, or when a test file took no part", (t) => {
	const suite = (name: string, count: number) => `Test Suite '${name}' passed at 2027-01-01 10:00:00.000.\n\t Executed ${count} test${count === 1 ? "" : "s"}, with 0 failures (0 unexpected) in 0.1 (0.2) seconds\n`;
	const run = (output: string, status = 0, tests = ["Core/ATests", "UI/BTests"]) => {
		const dir = folder(t, {
			"bin/swift": `#!/bin/sh\necho "$*" > "$ARGS"\ncat <<'END'\n${output}\nEND\nexit ${status}\n`,
			"quicklook/scripts/test.sh": readFileSync("quicklook/scripts/test.sh", "utf8"),
			...Object.fromEntries(tests.map((name) => [`quicklook/Tests/${name}.swift`, ""])),
		});
		const result = spawnSync(join(dir, "quicklook/scripts/test.sh"), [], { encoding: "utf8", env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, ARGS: join(dir, "args") } });
		return { ...result, args: readFileSync(join(dir, "args"), "utf8").trim() };
	};
	const both = suite("ATests", 1) + suite("BTests", 12);
	const good = run(both);
	assert.equal(good.status, 0, good.stderr);
	assert.equal(good.args, "test");
	assert.match(good.stdout, /All 2 Swift test files ran\./);
	assert.equal(run(both, 1).status, 1);
	assert.match(run(suite("All tests", 0)).stderr, /No test of Tests\/Core\/ATests\.swift ran/);
	assert.match(run(suite("ATests", 1) + suite("BTests", 0)).stderr, /No test of Tests\/UI\/BTests\.swift ran/);
	const skipped = (name: string, of: number) => suite(name, of).replace("with 0", "with 2 tests skipped and 0");
	assert.match(run(suite("ATests", 1) + skipped("BTests", 2)).stderr, /No test of Tests\/UI\/BTests\.swift ran/);
	assert.equal(run(suite("ATests", 1) + skipped("BTests", 3)).status, 0);
	assert.match(run(both, 0, []).stderr, /No Swift test file was found/);
});
