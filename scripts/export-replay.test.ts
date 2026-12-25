import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { generateReplayFixtures } from "../src/core/export/fixtures/generate.ts";
import { validateExport } from "../src/core/export/index.ts";
import { MAX_CAPTION_LETTERS, MAX_CARD_MS, letterCount, readingMs } from "../src/core/export/reading-time.ts";
import { traceDigest } from "../src/core/export/manifest.ts";
import { buildSidecar } from "../src/core/export/sidecar.ts";
import { clip, main, planScenePages, promoteBundle, promotionFs } from "./export-replay.ts";

function crowdedScene() {
	const { trace, faithful } = generateReplayFixtures().sessions[0]!;
	const scene = buildSidecar(faithful, trace, validateExport(faithful, trace)).scenes[0]!;
	return {
		...scene, durationMs: 3500,
		steps: Array.from({ length: 20 }, (_, i) => ({ ...scene.steps[0]!, id: `step-${i}` })),
		captions: Array.from({ length: 7 }, (_, i) => ({
			...scene.captions[0]!, id: `caption-${i}`, text: i === 0 ? LONG_CAPTION : `Caption ${i}`,
		})),
	};
}
/** 120 letters, 6.5 s to read. */
const LONG_CAPTION = "Long caption. ".repeat(10).trim();
const FADE_MS = 400;

test("a very long lane name does not stall pagination", () => {
	const scene = crowdedScene();
	const pages = planScenePages({ ...scene, steps: scene.steps.map((step) => ({ ...step, lane: "x".repeat(300) })) });
	assert.ok(pages.length < 20);
	assert.equal(pages.flatMap((page) => page.steps).length, scene.steps.length);
});

/** Counted apart from the planner: every letter a viewer reads on the page. */
function lettersOn(page: ReturnType<typeof planScenePages>[number], heading: string): number {
	return letterCount([page.heading ? clip(heading, 64) : "", ...page.steps.flatMap((step) => [clip(step.label, 60), clip(step.status, 24), clip(step.lane ?? "", 24).replaceAll("-", " ")]), ...page.captions.map((caption) => `✓ ${caption.text}`)].join("\n"));
}

/** The words on a rendered card that a viewer has to read, taken from the HTML itself. Whatever is only there to look up is removed. */
function readableText(html: string): string {
	const body = /<main>([\s\S]*)<\/main>/.exec(html)![1]!;
	return body
		.replace(/<footer>[\s\S]*?<\/footer>|<span class="num">[^<]*<\/span>|<div class="caption-ref">[^<]*<\/div>|<div class="eyebrow">Scene [^<]*<\/div>/g, "")
		.replace(/<[^>]+>/g, "\n").replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

test("crowded scenes keep every row and caption, and every page lasts as long as its text needs", () => {
	const scene = crowdedScene();
	const pages = planScenePages(scene);
	assert.deepEqual(pages.flatMap((page) => page.steps), scene.steps);
	assert.deepEqual(pages.flatMap((page) => page.captions), scene.captions);
	pages.forEach((page, i) => {
		assert.deepEqual([page.page, page.pageCount], [i + 1, pages.length]);
		assert.ok(page.steps.length <= 8 && page.captions.length <= 3);
		assert.equal(page.neededMs, readingMs(lettersOn(page, scene.id)));
		assert.ok(page.neededMs <= MAX_CARD_MS);
		assert.ok(page.durationMs >= page.neededMs + FADE_MS);
	});
	const slow = planScenePages({ ...scene, durationMs: 200_000 });
	assert.ok(slow.every((page) => page.durationMs >= 200_000 / slow.length && page.durationMs < 200_000 / slow.length + 40), "a longer hold in the manifest still wins");
	const short = planScenePages({ ...scene, durationMs: 1, steps: scene.steps.slice(0, 1), captions: [] });
	assert.deepEqual(short.map((page) => page.durationMs >= 2000), [true]);
});

test("eight long step lines are split over pages instead of rushed", () => {
	const scene = crowdedScene();
	const steps = scene.steps.slice(0, 8).map((step) => ({ ...step, label: "word ".repeat(40) }));
	const pages = planScenePages({ ...scene, steps, captions: [] });
	assert.deepEqual(pages.map((page) => page.steps.length), [5, 3]);
	assert.ok(pages.every((page) => page.neededMs <= MAX_CARD_MS));
});

test("a long label is cut on the card and says so", () => {
	assert.equal(clip("npm  test\n", 60), "npm test");
	const cut = clip("command ".repeat(20), 60);
	assert.ok(cut.endsWith("…") && Array.from(cut).length <= 60);
	assert.equal(clip("ab cd", 4), "ab…");
	assert.equal(clip("👍".repeat(70), 60), `${"👍".repeat(59)}…`);
});

const shape = (pages: ReturnType<typeof planScenePages>) => pages.map((page) => [page.heading, page.steps.length, page.captions.length]);
const withinLimits = (pages: ReturnType<typeof planScenePages>, heading: string) => {
	for (const page of pages) {
		assert.equal(page.neededMs, readingMs(lettersOn(page, heading)));
		assert.ok(page.neededMs <= MAX_CARD_MS, `page ${page.page} needs ${page.neededMs} ms`);
		assert.ok(page.durationMs >= page.neededMs + FADE_MS);
	}
};

test("the longest caption beside the longest heading stays inside the card limit", () => {
	const scene = { ...crowdedScene(), id: "h".repeat(60) };
	const caption = { ...scene.captions[0]!, text: "x".repeat(MAX_CAPTION_LETTERS) };
	const alone = planScenePages({ ...scene, steps: [], captions: [caption] });
	assert.deepEqual(shape(alone), [[true, 0, 0], [false, 0, 1]]);
	const mixed = planScenePages({ ...scene, steps: scene.steps.slice(0, 2), captions: [caption] });
	assert.deepEqual(shape(mixed), [[true, 2, 0], [false, 0, 1]]);
	const early = planScenePages({ ...scene, captions: [caption, { ...caption, id: "short", text: "short" }] });
	assert.deepEqual(shape(early).slice(0, 2), [[true, early[0]!.steps.length, 0], [false, 0, 1]], "a long caption does not wait behind all the steps");
	assert.equal(early[2]!.captions[0]!.id, "short");
	const several = planScenePages({ ...scene, steps: scene.steps.slice(0, 9), captions: [caption, { ...caption, id: "second" }] });
	assert.deepEqual(several.flatMap((page) => page.captions.map(({ id }) => id)), [caption.id, "second"]);
	for (const pages of [alone, mixed, several]) withinLimits(pages, scene.id);
});

test("a heading counts on every page that shows it", () => {
	const scene = { ...crowdedScene(), id: "h".repeat(60) };
	const pages = planScenePages({ ...scene, captions: [] });
	assert.ok(pages.length > 1 && pages.every((page) => page.heading));
	withinLimits(pages, scene.id);
});

test("letters are counted the same when a card is planned and when it is filled", () => {
	// The heading ends in a sign that would join the first letter after it, so counting both as one text finds one fewer.
	const scene = { ...crowdedScene(), id: "a\u0600", steps: [] };
	const captions = ["first", "second"].map((id) => ({ ...scene.captions[0]!, id, text: "x".repeat(MAX_CAPTION_LETTERS - 1) }));
	assert.equal(letterCount(scene.id + "x"), letterCount(scene.id));
	const pages = planScenePages({ ...scene, captions });
	assert.deepEqual(pages.flatMap((page) => page.captions.map(({ id }) => id)), ["first", "second"]);
	withinLimits(pages, scene.id);
});

test("letters that would join across the parts of a step line are counted apart, as the card shows them", () => {
	const scene = crowdedScene();
	const steps = scene.steps.map((step) => ({ ...step, label: "Read \u0600", status: "\u0301ok", lane: "\u0301worker" }));
	const [page] = planScenePages({ ...scene, id: "s", steps: steps.slice(0, 1), captions: [] });
	assert.equal(page!.neededMs, readingMs(1 + 5 + 3 + 7));
	withinLimits(planScenePages({ ...scene, steps }), scene.id);
});

test("a valid scene without steps or captions still gets its heading card", () => {
	const scene = crowdedScene();
	const pages = planScenePages({ ...scene, durationMs: 1, steps: [], captions: [] });
	assert.deepEqual(shape(pages), [[true, 0, 0]]);
	assert.equal(pages[0]!.durationMs, 2000);
	assert.deepEqual(shape(planScenePages({ ...scene, steps: [], captions: scene.captions.slice(1, 4) })), [[true, 0, 3]], "short captions share a card");
});

test("no mix of headings, steps and captions breaks the limit, loses an item or stalls", () => {
	const scene = crowdedScene();
	let seed = 7;
	const random = (below: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed % below; };
	for (let round = 0; round < 400; round++) {
		const id = "h".repeat(1 + random(90));
		const steps = Array.from({ length: random(14) }, (_, i) => ({ ...scene.steps[0]!, id: `s${i}`, label: "l".repeat(1 + random(99)), lane: random(2) ? "n".repeat(1 + random(24)) : "" }));
		const captions = Array.from({ length: random(6) }, (_, i) => ({ ...scene.captions[0]!, id: `c${i}`, text: "x".repeat(1 + random(MAX_CAPTION_LETTERS)) }));
		const pages = planScenePages({ ...scene, id, steps, captions });
		withinLimits(pages, id);
		assert.deepEqual(pages.flatMap((page) => page.steps), steps);
		assert.deepEqual(pages.flatMap((page) => page.captions), captions);
		assert.ok(pages[0]!.heading && pages.every((page) => Number.isInteger(page.durationMs / 40)));
		assert.ok(pages.slice(1).every((page) => page.steps.length + page.captions.length > 0), "only the first card may hold a heading alone");
	}
});

test("a card with three 400-letter captions is refused by name", () => {
	const scene = crowdedScene();
	const captions = scene.captions.slice(0, 3).map((caption) => ({ ...caption, text: "x".repeat(400) }));
	assert.throws(() => planScenePages({ ...scene, captions }), (error: unknown) => {
		assert.ok(error instanceof Error);
		for (const { id } of captions) assert.ok(error.message.includes(`Caption ${id} needs 20.55 s to read`), error.message);
		assert.match(error.message, /15\.00 s at most\. Shorten it to 289 letters/);
		return true;
	});
});

test("a caption is limited by its letters, not by how many characters write them", () => {
	const scene = { ...crowdedScene(), steps: [] };
	const plan = (text: string) => planScenePages({ ...scene, captions: [{ ...scene.captions[0]!, text }] });
	assert.throws(() => plan("x".repeat(401)), /Caption caption-0 needs 20\.60 s to read, and a card lasts 15\.00 s at most\. Shorten it to 289 letters\./);
	assert.throws(() => plan("x".repeat(MAX_CAPTION_LETTERS + 1)), /Shorten it to 289 letters/);
	const families = "👨‍👩‍👧‍👦".repeat(60);
	assert.ok(Array.from(families).length > 400);
	withinLimits(plan(families), scene.id);
});

const bundleFiles = ["evidence.json", "evidence.md", "replay.mp4"];
for (const input of ["trace", "manifest"] as const) {
	for (const alias of ["direct", "input symlink", "output symlink"] as const) {
		test(`preflight refuses ${input} collision via ${alias} without creating files`, () => {
			const dir = mkdtempSync(resolve(tmpdir(), "asr-preflight-test-"));
			try {
				const { trace, faithful } = generateReplayFixtures().sessions[0]!;
				const tracePath = resolve(dir, input === "trace" ? "evidence.json" : "trace.json");
				const manifestPath = resolve(dir, input === "manifest" ? "evidence.md" : "manifest.json");
				writeFileSync(tracePath, JSON.stringify(trace));
				writeFileSync(manifestPath, JSON.stringify(faithful));
				let inputs = [tracePath, manifestPath]; let out = dir;
				if (alias !== "direct") {
					const link = resolve(dir, "alias");
					symlinkSync(alias === "input symlink" ? (input === "trace" ? tracePath : manifestPath) : dir, link);
					if (alias === "input symlink") inputs = input === "trace" ? [link, manifestPath] : [tracePath, link];
					else out = link;
				}
				const entries = readdirSync(dir);
				const before = [readFileSync(tracePath), readFileSync(manifestPath)];
				assert.throws(() => main([...inputs, "--out", out, "--allow-invalid"]), /collides with input/);
				assert.deepEqual([readFileSync(tracePath), readFileSync(manifestPath)], before);
				assert.deepEqual(readdirSync(dir), entries);
			} finally { rmSync(dir, { recursive: true, force: true }); }
		});
	}
}

test("preflight refuses an output directory equal to or nested inside either input file", () => {
	const dir = mkdtempSync(resolve(tmpdir(), "asr-preflight-test-"));
	try {
		const inputs = [resolve(dir, "trace.json"), resolve(dir, "manifest.json")];
		inputs.forEach((path) => writeFileSync(path, "synthetic input"));
		const alias = resolve(dir, "alias"); symlinkSync(dir, alias);
		for (const name of ["trace.json", "manifest.json"]) {
			for (const suffix of ["", "nested/output"]) {
				assert.throws(() => main([...inputs, "--out", resolve(alias, name, suffix)]), /output directory inside input file/);
			}
		}
		assert.deepEqual(readdirSync(dir).sort(), ["alias", "manifest.json", "trace.json"]);
		inputs.forEach((path) => assert.equal(readFileSync(path, "utf8"), "synthetic input"));
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const name of bundleFiles) {
	for (const kind of ["directory", "symlink", "dangling symlink"] as const) {
		test(`preflight and promotion preserve ${kind} at ${name} without moving anything`, () => {
			const dir = mkdtempSync(resolve(tmpdir(), "asr-preflight-test-"));
			const staging = mkdtempSync(resolve(dir, ".staging-"));
			try {
				const destination = resolve(dir, name);
				const userFile = resolve(dir, "user-file"); writeFileSync(userFile, "user content");
				if (kind === "directory") {
					mkdirSync(destination); writeFileSync(resolve(destination, "keep"), "user content");
				} else symlinkSync(kind === "symlink" ? userFile : resolve(dir, "absent"), destination);
				for (const file of bundleFiles) {
					if (file !== name) writeFileSync(resolve(dir, file), `previous ${file}`);
					writeFileSync(resolve(staging, file), `new ${file}`);
				}
				const before = readdirSync(dir);
				assert.throws(() => main(["--session", "01-parser", "--out", dir]), /not a regular file/);
				assert.throws(() => promoteBundle(staging, dir), /not a regular file/);
				assert.deepEqual(readdirSync(dir), before);
				assert.equal(readFileSync(userFile, "utf8"), "user content");
				if (kind === "directory") {
					assert.deepEqual(readdirSync(destination), ["keep"]);
					assert.equal(readFileSync(resolve(destination, "keep"), "utf8"), "user content");
				} else {
					assert.ok(lstatSync(destination).isSymbolicLink());
					assert.equal(readlinkSync(destination), kind === "symlink" ? userFile : resolve(dir, "absent"));
				}
				for (const file of bundleFiles) {
					if (file !== name) assert.equal(readFileSync(resolve(dir, file), "utf8"), `previous ${file}`);
					assert.equal(readFileSync(resolve(staging, file), "utf8"), `new ${file}`);
				}
			} finally { rmSync(dir, { recursive: true, force: true }); }
		});
	}
}

for (const fault of ["rename-out second", "rename-in third", "undo previous", "undo new"] as const) {
	test(`bundle promotion preserves every previous file: ${fault}`, () => {
		const out = mkdtempSync(resolve(tmpdir(), "asr-promotion-test-"));
		const staging = mkdtempSync(resolve(out, ".staging-"));
		let previous = "";
		const cleanup: string[] = [];
		const attempts: Array<[string, string]> = [];
		try {
			for (const name of bundleFiles) {
				writeFileSync(resolve(out, name), `previous ${name}`);
				writeFileSync(resolve(staging, name), `new ${name}`);
			}
			let reported = "";
			assert.throws(() => promoteBundle(staging, out, {
				...promotionFs,
				mkdir(path) { previous = path; mkdirSync(path); },
				exists: existsSync,
				lstat: lstatSync,
				rm(path, options) { cleanup.push(path); rmSync(path, options); },
				rename(from, to) {
					attempts.push([from, to]);
					if ((fault === "rename-out second" && from === resolve(out, "evidence.md") && to === resolve(previous, "evidence.md")) ||
						(fault !== "rename-out second" && from === resolve(staging, "replay.mp4")) ||
						(fault === "undo previous" && from === resolve(previous, "evidence.md")) ||
						(fault === "undo new" && from === resolve(out, "evidence.md") && to === resolve(staging, "evidence.md"))) {
						throw new Error(`Injected EPERM: ${fault}`);
					}
					renameSync(from, to);
				},
			}), (error: unknown) => {
				assert.ok(error instanceof Error);
				reported = error.message;
				return true;
			});
			const incomplete = fault.startsWith("undo");
			assert.equal(existsSync(previous), incomplete);
			assert.equal(existsSync(staging), incomplete);
			assert.deepEqual(cleanup, incomplete ? [] : [previous, staging]);
			for (const name of bundleFiles) {
				const copies = [resolve(out, name), resolve(previous, name)].filter(existsSync);
				assert.ok(copies.some((path) => readFileSync(path, "utf8") === `previous ${name}`), `Lost previous ${name}`);
			}
			if (incomplete) {
				assert.ok(reported.includes(previous), reported);
				assert.ok(reported.includes(staging), reported);
				assert.ok(reported.includes(`${resolve(previous, "evidence.md")} -> ${resolve(out, "evidence.md")}`), reported);
				assert.match(reported, /Manual restore required/);
				// Restoring evidence.json follows the failed undo; rollback must continue.
				assert.deepEqual(attempts.at(-1), [resolve(previous, "evidence.json"), resolve(out, "evidence.json")]);
				assert.equal(readFileSync(resolve(out, "evidence.json"), "utf8"), "previous evidence.json");
				if (fault === "undo new") {
					assert.equal(readFileSync(resolve(out, "evidence.md"), "utf8"), "new evidence.md");
					assert.equal(readFileSync(resolve(previous, "evidence.md"), "utf8"), "previous evidence.md");
				}
			} else assert.match(reported, /Injected EPERM/);
		} finally { rmSync(out, { recursive: true, force: true }); }
	});
}

test("promotion installs a bundle and cleans recovery directories with or without a previous bundle", () => {
	for (const oldFiles of [[], bundleFiles]) {
		const out = mkdtempSync(resolve(tmpdir(), "asr-promotion-test-"));
		const staging = mkdtempSync(resolve(out, ".staging-"));
		try {
			for (const name of oldFiles) writeFileSync(resolve(out, name), `previous ${name}`);
			for (const name of bundleFiles) writeFileSync(resolve(staging, name), `new ${name}`);
			promoteBundle(staging, out);
			assert.deepEqual(readdirSync(out).sort(), [...bundleFiles].sort());
			for (const name of bundleFiles) assert.equal(readFileSync(resolve(out, name), "utf8"), `new ${name}`);
		} finally { rmSync(out, { recursive: true, force: true }); }
	}
});

test("interleaved promotions refuse the second bundle and keep the first coherent", () => {
	const out = mkdtempSync(resolve(tmpdir(), "asr-lock-test-"));
	try {
		const first = mkdtempSync(resolve(out, ".staging-a-"));
		const second = mkdtempSync(resolve(out, ".staging-b-"));
		const alias = resolve(out, "alias"); symlinkSync(out, alias);
		for (const name of bundleFiles) {
			writeFileSync(resolve(out, name), "old");
			writeFileSync(resolve(first, name), "bundle-a");
			writeFileSync(resolve(second, name), "bundle-b");
		}
		let interleaved = false;
		promoteBundle(first, out, { ...promotionFs, rename(from, to) {
			renameSync(from, to);
			if (!interleaved) {
				interleaved = true;
				assert.throws(() => promoteBundle(second, alias), /another export into .* is in progress/);
			}
		} });
		assert.ok(interleaved);
		for (const name of bundleFiles) assert.equal(readFileSync(resolve(out, name), "utf8"), "bundle-a");
		assert.ok(!existsSync(resolve(out, ".export.lock")));
	} finally { rmSync(out, { recursive: true, force: true }); }
});

test("an input at the lock path is preserved even if it resembles a stale lock", () => {
	const out = mkdtempSync(resolve(tmpdir(), "asr-lock-input-test-"));
	try {
		const input = resolve(out, ".export.lock");
		const content = JSON.stringify({ pid: 2147483647 });
		writeFileSync(input, content);
		const manifest = resolve(out, "manifest.json"); writeFileSync(manifest, "{}");
		assert.throws(() => main([input, manifest, "--out", out]), /lock destination that collides with input/);
		assert.equal(readFileSync(input, "utf8"), content);
	} finally { rmSync(out, { recursive: true, force: true }); }
});

test("stale locks are reclaimed once; live and malformed locks fail closed", () => {
	const out = mkdtempSync(resolve(tmpdir(), "asr-lock-test-"));
	try {
		const staging = mkdtempSync(resolve(out, ".staging-"));
		for (const name of bundleFiles) writeFileSync(resolve(staging, name), "bundle");
		const lock = resolve(out, ".export.lock");
		for (const value of [JSON.stringify({ pid: process.pid }), "invalid"]) {
			writeFileSync(lock, value);
			assert.throws(() => promoteBundle(staging, out), /another export into .* is in progress/);
			assert.equal(readFileSync(lock, "utf8"), value);
		}
		writeFileSync(lock, JSON.stringify({ pid: 123456, startedAt: "synthetic" }));
		promoteBundle(staging, out, { ...promotionFs, pidAlive: () => false });
		assert.ok(!existsSync(lock));
	} finally { rmSync(out, { recursive: true, force: true }); }
});

for (const failure of ["invalid manifest", "malformed manifest", "missing Chrome", "missing ffmpeg", "layout failure", "long caption", "slow captions"] as const) {
	test(`failed rerun preserves the existing bundle: ${failure}`, () => {
		const dir = mkdtempSync(resolve(tmpdir(), "asr-bundle-test-"));
		try {
			const { trace, faithful } = generateReplayFixtures().sessions[0]!;
			const previous = bundleFiles.map((name) => Buffer.from(`previous ${name}\n`));
			bundleFiles.forEach((name, i) => writeFileSync(resolve(dir, name), previous[i]!));
			if (failure === "invalid manifest") faithful.source.digest = "mismatched";
			if (failure === "long caption") faithful.captions[0]!.text = "x".repeat(401);
			if (failure === "slow captions") {
				const [first] = faithful.captions;
				faithful.captions = ["one", "two", "three"].map((id) => ({ ...first!, id, text: "x".repeat(400) }));
			}
			writeFileSync(resolve(dir, "trace.json"), JSON.stringify(trace));
			writeFileSync(resolve(dir, "manifest.json"), failure === "malformed manifest" ? "{}" : JSON.stringify(faithful));
			const run = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/export-replay.ts", resolve(dir, "trace.json"), resolve(dir, "manifest.json"), "--out", dir], {
				encoding: "utf8", env: { ...process.env,
					// Node is an existing executable that rejects Chrome flags immediately; no browser starts.
					CHROME_PATH: failure === "missing ffmpeg" || failure === "layout failure" ? process.execPath : "/missing",
					FFMPEG_PATH: failure === "layout failure" ? process.execPath : "/missing",
				},
			});
			assert.notEqual(run.status, 0);
			bundleFiles.forEach((name, i) => assert.deepEqual(readFileSync(resolve(dir, name)), previous[i]));
			const entries = readdirSync(dir);
			assert.ok(!entries.some((name) => name.startsWith(".staging-")));
			const failures = entries.filter((name) => name.startsWith("failed-"));
			assert.equal(failures.length, 1);
			const failed = resolve(dir, failures[0]!);
			assert.ok(run.stderr.includes(failed), run.stderr);
			assert.ok(readFileSync(resolve(failed, "evidence.md"), "utf8").length > 0);
			const evidence = JSON.parse(readFileSync(resolve(failed, "evidence.json"), "utf8"));
			const error = readFileSync(resolve(failed, "error.txt"), "utf8");
			const expected = {
				"invalid manifest": /Invalid manifest; refusing to render/, "malformed manifest": /invalid structure/,
				"missing Chrome": /Chrome not found/, "missing ffmpeg": /ffmpeg not found/,
				"layout failure": /Chrome layout check failed/, "long caption": /Caption \S+ needs 20\.60 s to read[\s\S]*Shorten it to 289 letters/,
				"slow captions": /Caption one needs 20\.55 s[\s\S]*Caption two[\s\S]*Caption three/,
			}[failure];
			assert.match(error, expected);
			if (failure === "long caption") assert.equal(evidence.scenes[0].captions[0].text, "x".repeat(401));
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});
}

// These process stubs exercise bundle handling, not browser layout or real video encoding.
const MOCK_TOOL = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const args = process.argv.slice(2);
if (args.includes("--headless=new")) assert.ok(args.includes("--use-mock-keychain") && args.includes("--password-store=basic"), "no window on the user's screen");
const screenshot = args.find((arg) => arg.startsWith("--screenshot="));
if (args.includes("--dump-dom")) {
	const card = path.basename(args.at(-1), ".html");
	console.log('<meta name="replay-layout" content="' + (process.env.ASR_MOCK_FAIL === "layout " + card ? "overflow" : "ok") + '">');
} else if (screenshot) {
	if (process.env.ASR_MOCK_FAIL === "screenshot") { console.error("synthetic screenshot failure"); process.exit(1); }
	const html = require("node:url").fileURLToPath(args.at(-1));
	fs.copyFileSync(html, path.join(process.env.ASR_MOCK_OUT, "captured-" + path.basename(html)));
	fs.writeFileSync(screenshot.slice("--screenshot=".length), Buffer.concat([Buffer.alloc(20), Buffer.from("IEND"), Buffer.alloc(8)]));
} else {
	const output = args.at(-1);
	fs.writeFileSync(path.join(process.env.ASR_MOCK_OUT, "ffmpeg-args.json"), JSON.stringify(args));
	assert.match(path.basename(path.dirname(output)), /^\\.staging-/);
	assert.ok(!args.includes("-y"));
	for (const name of ["evidence.json", "evidence.md", "replay.mp4"]) {
		assert.equal(fs.readFileSync(path.join(process.env.ASR_MOCK_OUT, name), "utf8"), "previous " + name);
	}
	fs.writeFileSync(output, "mock encoded video");
	if (process.env.ASR_MOCK_FAIL === "encoding") { console.error("synthetic encoding failure"); process.exit(1); }
}
`;

type Session = ReturnType<typeof generateReplayFixtures>["sessions"][number];
interface Film { status: number | null; error: string; cards: Array<{ card: string; neededMs: number; givenMs: number }>; html: string[]; evidence: Record<string, unknown> }
/** Exports a changed session with the stand-in browser and ffmpeg. */
function stagedFilm(change: (session: Session) => void, fail = "none", ...flags: string[]): Film {
	const dir = mkdtempSync(resolve(tmpdir(), "asr-film-test-"));
	try {
		const session = generateReplayFixtures().sessions[0]!;
		change(session);
		bundleFiles.forEach((name) => writeFileSync(resolve(dir, name), `previous ${name}`));
		const tool = resolve(dir, "mock-tool.cjs");
		writeFileSync(tool, MOCK_TOOL, { mode: 0o755 });
		writeFileSync(resolve(dir, "trace.json"), JSON.stringify(session.trace));
		writeFileSync(resolve(dir, "manifest.json"), JSON.stringify({ ...session.faithful, source: { ...session.faithful.source, digest: traceDigest(session.trace) } }));
		const run = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/export-replay.ts", resolve(dir, "trace.json"), resolve(dir, "manifest.json"), "--out", dir, ...flags], {
			encoding: "utf8", env: { ...process.env, CHROME_PATH: tool, FFMPEG_PATH: tool, ASR_MOCK_OUT: dir, ASR_MOCK_FAIL: fail },
		});
		const entries = readdirSync(dir);
		const failed = entries.find((name) => name.startsWith("failed-"));
		const evidence = JSON.parse(readFileSync(resolve(dir, failed ?? "", "evidence.json"), "utf8"));
		const html = entries.filter((name) => name.startsWith("captured-")).map((_, i) => readFileSync(resolve(dir, `captured-${i}.html`), "utf8"));
		return { status: run.status, error: failed ? readFileSync(resolve(dir, failed, "error.txt"), "utf8") : run.stderr, cards: evidence.cards, html, evidence };
	} finally { rmSync(dir, { recursive: true, force: true }); }
}
/** One scene with one step, and nothing else. */
const smallest = ({ trace, faithful }: Session) => {
	const id = trace.steps[0]!.step_id;
	faithful.scenes = [{ id: "b", range: { from: id, to: id }, steps: [id] }];
	faithful.captions = [];
	faithful.title = "a";
};
const timedAsShown = ({ cards, html }: Film) => {
	assert.equal(html.length, cards.length);
	cards.forEach((card, i) => assert.equal(card.neededMs, readingMs(letterCount(readableText(html[i]!))), card.card));
};

test("a long title, scene name, status and lane are cut on the card, and the timing counts the cut text", () => {
	const film = stagedFilm((session) => {
		smallest(session);
		session.faithful.title = "T".repeat(90);
		session.faithful.scenes[0]!.id = "N".repeat(90);
		Object.assign(session.trace.steps[0]!, { status: "S".repeat(90), subagent_id: "L-".repeat(45) });
	});
	assert.equal(film.status, 0, film.error);
	assert.ok(film.html[0]!.includes(`<h1>${"T".repeat(63)}…</h1>`));
	assert.ok(film.html[1]!.includes(`<h1>${"N".repeat(63)}…</h1>`));
	assert.ok(film.html[1]!.includes(`<span class="pill">${"S".repeat(23)}…</span><span class="lane">${"L ".repeat(12).trim()}…</span>`));
	timedAsShown(film);
	const step = (film.evidence.scenes as Array<{ steps: Array<{ status: string; lane: string }> }>)[0]!.steps[0]!;
	assert.deepEqual([film.evidence.title, step.status, step.lane], ["T".repeat(90), "S".repeat(90), "L-".repeat(45)], "the evidence keeps the full text");
});

test("signs that would join two parts of a card do not shorten its time", () => {
	const film = stagedFilm(({ trace, faithful }) => {
		faithful.title = "Film of a fairly long name to be read \u0600";
		for (const step of trace.steps) Object.assign(step, { status: "\u0301ok" });
	});
	assert.equal(film.status, 0, film.error);
	timedAsShown(film);
});

test("even the smallest film holds its opening and closing card for three and a half seconds", () => {
	const film = stagedFilm(smallest);
	assert.equal(film.status, 0, film.error);
	assert.deepEqual(film.cards.map(({ card }) => card), ["title", "scene b, page 1 of 1", "evidence summary"]);
	for (const card of [film.cards[0]!, film.cards.at(-1)!]) assert.ok(card.givenMs >= 3500, card.card);
});

test("finished evidence that does not hold up is refused before anything is drawn", () => {
	// A hold too long to count exactly passes the manifest check and only shows up in the finished reading times.
	const film = stagedFilm((session) => { smallest(session); session.faithful.scenes[0]!.durationMs = 1e300; });
	assert.notEqual(film.status, 0);
	assert.match(film.error, /^Invalid sidecar: Invalid reading times\./);
	assert.equal(film.html.length, 0);
});

test("a caption that needs the whole card is drawn without the heading", () => {
	const film = stagedFilm((session) => {
		smallest(session);
		const [step] = session.faithful.scenes[0]!.steps;
		session.faithful.scenes[0]!.id = "h".repeat(60);
		session.faithful.captions = [{ id: "c", sceneId: "h".repeat(60), kind: "shows", refs: [step!], text: "x".repeat(MAX_CAPTION_LETTERS) }];
	});
	assert.equal(film.status, 0, film.error);
	assert.deepEqual(film.html.map((html) => html.includes("<h1>")), [true, true, false, true]);
	timedAsShown(film);
});

test("--allow-invalid still draws a film whose range names an unknown step", () => {
	const film = stagedFilm((session) => { smallest(session); session.faithful.scenes[0]!.range.to = "missing"; }, "none", "--allow-invalid");
	assert.equal(film.status, 0, film.error);
	assert.equal(film.evidence.verdict, "INVALID");
});

test("a card that does not fit is refused by its name", () => {
	const film = stagedFilm(smallest, "layout 1");
	assert.notEqual(film.status, 0);
	assert.match(film.error, /Chrome layout check failed: scene b, page 1 of 1; captions must fit four lines/);
});

for (const scenario of ["none", "screenshot", "encoding", "missing cause", "missing effect", "missing shows"] as const) {
	const missing = scenario.startsWith("missing");
	const failure = missing ? "none" : scenario;
	test(`staged render ${scenario}: ${failure === "none" ? "replaces" : "preserves"} all three bundle files`, () => {
		const dir = mkdtempSync(resolve(tmpdir(), "asr-staging-test-"));
		try {
			bundleFiles.forEach((name) => writeFileSync(resolve(dir, name), `previous ${name}`));
			const tool = resolve(dir, "mock-tool.cjs");
			writeFileSync(tool, MOCK_TOOL, { mode: 0o755 });
			const session = generateReplayFixtures().sessions[0]!;
			const ids = session.trace.steps.map((step) => step.step_id);
			session.faithful.scenes = [
				{ id: "crowded", range: { from: ids[0]!, to: ids[19]! }, steps: ids.slice(0, 20) },
				{ id: "following", range: { from: ids[20]!, to: ids.at(-1)! }, steps: ids.slice(20) },
			];
			session.faithful.captions = Array.from({ length: 7 }, (_, i) => ({
				id: `caption-${i}`, sceneId: "crowded", kind: "shows", refs: [ids[0]!],
				text: i === 0 ? LONG_CAPTION : `Caption ${i}`,
			}));
			if (missing) {
				session.faithful.captions[1] = scenario === "missing shows" ? {
					id: "caption-1", sceneId: "crowded", kind: "shows", text: "Missing shown step.", refs: ["missing-shown", ids[0]!],
				} : {
					id: "caption-1", sceneId: "crowded", kind: "because", text: "Missing causal evidence.",
					cause: scenario === "missing cause" ? "missing-cause" : ids[0]!,
					effect: scenario === "missing effect" ? "missing-effect" : ids[1]!,
				};
			}
			writeFileSync(resolve(dir, "trace.json"), JSON.stringify(session.trace));
			writeFileSync(resolve(dir, "manifest.json"), JSON.stringify(session.faithful));
			const run = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/export-replay.ts", resolve(dir, "trace.json"), resolve(dir, "manifest.json"), "--out", dir, ...(missing ? ["--allow-invalid"] : [])], {
				encoding: "utf8", env: { ...process.env, CHROME_PATH: tool, FFMPEG_PATH: tool, ASR_MOCK_OUT: dir, ASR_MOCK_FAIL: failure },
			});
			const entries = readdirSync(dir);
			assert.ok(!entries.some((name) => name.startsWith(".staging-")));
			if (failure !== "none") {
				assert.notEqual(run.status, 0);
				bundleFiles.forEach((name) => assert.equal(readFileSync(resolve(dir, name), "utf8"), `previous ${name}`));
				const failed = entries.find((name) => name.startsWith("failed-"));
				assert.ok(failed);
				assert.match(readFileSync(resolve(dir, failed, "error.txt"), "utf8"), failure === "encoding" ? /ffmpeg failed: synthetic encoding failure/ : /Chrome screenshot failed: synthetic screenshot failure/);
				assert.ok(existsSync(resolve(dir, failed, "evidence.json")) && existsSync(resolve(dir, failed, "evidence.md")));
			} else {
				assert.equal(run.status, 0, run.stderr);
				assert.equal(readFileSync(resolve(dir, "replay.mp4"), "utf8"), "mock encoded video");
				const evidence = JSON.parse(readFileSync(resolve(dir, "evidence.json"), "utf8"));
				assert.equal(evidence.verdict, missing ? "INVALID" : "VALID");
				const markdown = readFileSync(resolve(dir, "evidence.md"), "utf8");
				assert.ok(markdown.includes(`Verdict: ${missing ? "INVALID" : "VALID"}`));
				const expected = buildSidecar(session.faithful, session.trace, validateExport(session.faithful, session.trace));
				const plan = planScenePages(expected.scenes[0]!);
				assert.ok(plan.length >= 3);
				const firstPages = plan.map((_, i) => readFileSync(resolve(dir, `captured-${i + 1}.html`), "utf8"));
				assert.deepEqual(firstPages.map((html) => (html.match(/class="step"/g) ?? []).length), plan.map((page) => page.steps.length));
				assert.deepEqual(firstPages.map((html) => (html.match(/class="caption"/g) ?? []).length), plan.map((page) => page.captions.length));
				firstPages.forEach((html, i) => assert.ok(html.includes(`page ${i + 1} of ${plan.length}`)));
				assert.ok(firstPages[0]!.includes(`<p>${missing ? "✗" : "✓"} ${session.faithful.captions[0]!.text}</p>`));
				if (missing) {
					const detail = scenario === "missing cause" ? "cause: unknown (id missing-cause) → effect: #2" :
						scenario === "missing effect" ? "cause: #1 → effect: unknown (id missing-effect)" : "unknown (id missing-shown), #1";
					assert.equal(firstPages.filter((html) => html.includes(`<div class="caption-ref">${detail}</div>`)).length, 1);
					assert.ok(markdown.includes(detail));
					assert.ok(readFileSync(resolve(dir, "captured-0.html"), "utf8").includes('class="badge invalid">INVALID'));
					const refs = evidence.scenes[0].captions[1].refs;
					assert.equal(refs.length, 2);
					const absent = refs[scenario === "missing effect" ? 1 : 0];
					assert.equal(absent.step, null);
					assert.equal(absent.id, scenario === "missing shows" ? "missing-shown" : scenario.replace(" ", "-"));
					if (scenario !== "missing shows") assert.deepEqual(refs.map((ref: { role: string }) => ref.role), ["cause", "effect"]);
				}
				// The evidence file holds needed and given time for every card, and no card is short.
				const cards: Array<{ card: string; neededMs: number; givenMs: number }> = evidence.cards;
				assert.equal(cards.length, entries.filter((name) => name.startsWith("captured-")).length);
				assert.deepEqual([cards[0]!.card, cards[1]!.card, cards.at(-1)!.card], ["title", `scene crowded, page 1 of ${plan.length}`, "evidence summary"]);
				cards.forEach((card, i) => {
					const words = readableText(readFileSync(resolve(dir, `captured-${i}.html`), "utf8"));
					assert.equal(card.neededMs, readingMs(letterCount(words)), `${card.card}: ${words}`);
				});
				const film = JSON.parse(readFileSync(resolve(dir, "ffmpeg-args.json"), "utf8")) as string[];
				const inputs = film.flatMap((arg, i) => arg === "-t" ? [Math.round(Number(film[i + 1]) * 1000)] : []);
				const starts = [...film[film.indexOf("-filter_complex") + 1]!.matchAll(/duration=([\d.]+):offset=([\d.]+)/g)].map((match) => [Number(match[1]) * 1000, Math.round(Number(match[2]) * 1000)]);
				assert.ok(inputs.every((ms) => ms % 40 === 0) && starts.every(([fade, at]) => fade === FADE_MS && at! % 40 === 0), "every hold is a whole number of frames");
				starts.forEach(([, at], i) => assert.equal(inputs[i], at! - (starts[i - 1]?.[1] ?? 0) + FADE_MS, "a card is there until the next one has faded in"));
				const ends = [...starts.map(([, at]) => at!), starts.at(-1)![1]! + inputs.at(-1)!];
				cards.forEach((card, i) => assert.equal(card.givenMs, ends[i]! - (i === 0 ? 0 : ends[i - 1]! + FADE_MS), `${card.card} is fully visible as long as the evidence says`));
				for (const card of cards) {
					assert.ok(card.givenMs >= card.neededMs, card.card);
					assert.ok(markdown.includes(`- ${card.card}: needs ${(card.neededMs / 1000).toFixed(2)} s, gets ${(card.givenMs / 1000).toFixed(2)} s`));
				}
				let positionMs = cards[0]!.givenMs;
				expected.scenes.forEach((scene, i) => {
					const durationMs = planScenePages(scene).reduce((sum, page) => sum + page.durationMs, 0);
					assert.equal(evidence.scenes[i].positionMs, positionMs);
					assert.equal(evidence.scenes[i].durationMs, durationMs);
					positionMs += durationMs;
				});
				assert.ok(!entries.some((name) => name.startsWith("failed-")));
			}
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});
}

/** The newest browser that Playwright installed for tests. Never the Chrome of whoever runs them. */
function playwrightBrowser(): string {
	const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, resolve(homedir(), "Library/Caches/ms-playwright"), resolve(homedir(), ".cache/ms-playwright")];
	for (const root of roots) {
		if (!root || !existsSync(root)) continue;
		const versions = readdirSync(root).filter((name) => name.startsWith("chromium_headless_shell-")).sort((a, b) => b.localeCompare(a, "en-US", { numeric: true }));
		for (const version of versions) {
			for (const build of readdirSync(resolve(root, version))) {
				const found = ["chrome-headless-shell", "headless_shell"].map((name) => resolve(root, version, build, name)).find((path) => existsSync(path));
				if (found) return found;
			}
		}
	}
	return "";
}
const chrome = process.env.CHROME_PATH ?? playwrightBrowser();
const ffmpeg = process.env.FFMPEG_PATH ?? "/opt/homebrew/bin/ffmpeg";
const ffprobe = process.env.FFPROBE_PATH ?? "/opt/homebrew/bin/ffprobe";
const skip = process.env.ASR_SKIP_VIDEO ? "real film render, ASR_SKIP_VIDEO is set" :
	![chrome, ffmpeg, ffprobe].every(existsSync) ? "Playwright's Chromium (or CHROME_PATH), ffmpeg or ffprobe unavailable" : false;
test("a caption of long words keeps every letter on a real card", { skip }, () => {
	const dir = mkdtempSync(resolve(tmpdir(), "asr-words-test-"));
	try {
		const session = generateReplayFixtures().sessions[0]!;
		const [id] = session.trace.steps.map((step) => step.step_id);
		const path = "packages/warehouse/src/migrations/alpha/build-summary.ts";
		const texts = [Array(5).fill(path).join(" "), "Short words wrap between the words, and none of them is lost on the way. ".repeat(4).trim()];
		session.faithful.title = "A film title that is longer than a card can show, so the evidence has to keep all of it";
		session.faithful.scenes = [{ id: "words", range: { from: id!, to: id! }, steps: [id!] }];
		session.faithful.captions = texts.map((text, i) => ({ id: `caption-${i}`, sceneId: "words", kind: "shows", refs: [id!], text }));
		// Keeps each measured page on its way from Chrome to the exporter.
		const spy = resolve(dir, "chrome.cjs");
		writeFileSync(spy, `#!${process.execPath}
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const run = spawnSync(${JSON.stringify(chrome)}, args, { encoding: "utf8" });
if (args.includes("--dump-dom")) require("node:fs").appendFileSync(${JSON.stringify(resolve(dir, "measured.html"))}, run.stdout);
process.stdout.write(run.stdout); process.stderr.write(run.stderr); process.exitCode = run.status ?? 1;
`, { mode: 0o755 });
		writeFileSync(resolve(dir, "trace.json"), JSON.stringify(session.trace));
		writeFileSync(resolve(dir, "manifest.json"), JSON.stringify(session.faithful));
		const run = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/export-replay.ts", resolve(dir, "trace.json"), resolve(dir, "manifest.json"), "--out", dir, "--allow-invalid"], { encoding: "utf8", env: { ...process.env, CHROME_PATH: spy } });
		assert.equal(run.status, 0, run.stderr);
		const lines = [...readFileSync(resolve(dir, "measured.html"), "utf8").matchAll(/<div class="caption"><p>([^<]*)<\/p>/g)].map((match) => match[1]!.replace(/^[✓✗] /, "").split("\n"));
		assert.deepEqual(lines.map((shown) => shown.join("").replace(/\s/g, "")), texts.map((text) => text.replace(/\s/g, "")));
		assert.ok(lines.every((shown) => shown.length > 1 && shown.length <= 4));
		assert.equal(lines[1]!.join(" "), texts[1], "short words are never broken");
		assert.ok(readFileSync(resolve(dir, "evidence.md"), "utf8").replace(/\s+/g, " ").includes(session.faithful.title));
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("replay export produces an H.264 video with the expected duration", { skip }, () => {
	const dir = mkdtempSync(resolve(tmpdir(), "asr-video-test-"));
	try {
		const session = generateReplayFixtures().sessions[0]!;
		const run = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/export-replay.ts", "--session", session.slug, "--out", dir], { encoding: "utf8", env: { ...process.env, CHROME_PATH: chrome } });
		assert.equal(run.status, 0, run.stderr);
		const file = resolve(dir, "replay.mp4");
		assert.ok(statSync(file).size > 20_000);
		const probe = spawnSync(ffprobe, ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], { encoding: "utf8" });
		assert.equal(probe.status, 0, probe.stderr);
		const info = JSON.parse(probe.stdout); const stream = info.streams.find((s: { codec_type: string }) => s.codec_type === "video");
		assert.equal(stream.codec_name, "h264"); assert.equal(stream.width, 1280); assert.equal(stream.height, 720);
		const { cards } = JSON.parse(readFileSync(resolve(dir, "evidence.json"), "utf8")) as { cards: Array<{ neededMs: number; givenMs: number }> };
		assert.ok(cards.every((card) => card.givenMs >= card.neededMs));
		const expected = (cards.reduce((sum, card) => sum + card.givenMs, 0) + (cards.length - 1) * FADE_MS) / 1000;
		assert.equal(Number(stream.nb_frames), Math.round(expected * 25), "the film has exactly the frames the evidence promises");
		// Sample the middle of the title, first scene and end cards while each is fully visible. Distinct frames confirm
		// that both bookend cards survived the assembled video.
		const middle = (index: number) => (cards.slice(0, index).reduce((sum, card) => sum + card.givenMs + FADE_MS, 0) + cards[index]!.givenMs / 2) / 1000;
		const frames = [0, 1, cards.length - 1].map(middle).map((at) => {
			const frame = spawnSync(ffmpeg, ["-v", "error", "-ss", String(at), "-i", file, "-frames:v", "1", "-f", "md5", "-"], { encoding: "utf8" });
			assert.equal(frame.status, 0, frame.stderr);
			assert.match(frame.stdout, /^MD5=[0-9a-f]{32}/);
			return frame.stdout.trim();
		});
		assert.equal(new Set(frames).size, 3, "title, scene and end cards must differ");
		assert.ok(existsSync(resolve(dir, "evidence.json")) && existsSync(resolve(dir, "evidence.md")));
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
