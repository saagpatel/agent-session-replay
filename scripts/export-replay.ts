import { spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { generateReplayFixtures } from "../src/core/export/fixtures/generate.ts";
import { validateExport } from "../src/core/export/index.ts";
import { parseManifest } from "../src/core/export/manifest.ts";
import { letterCount, MAX_CAPTION_LETTERS, MAX_CARD_MS, readingMs } from "../src/core/export/reading-time.ts";
import { buildSidecar, formatCaptionRefs, renderSidecarMarkdown, validateSidecar, type Sidecar } from "../src/core/export/sidecar.ts";
import type { Trace } from "../src/core/types.ts";

type EvidenceScene = Sidecar["scenes"][number];
export interface ScenePage {
	/** Whether the card shows the scene's heading. A caption that needs the whole card pushes it off. */
	heading: boolean;
	steps: EvidenceScene["steps"]; captions: EvidenceScene["captions"];
	page: number; pageCount: number; neededMs: number; durationMs: number;
}

const STEPS_PER_PAGE = 8;
const CAPTIONS_PER_PAGE = 3;
/** The film runs at 25 frames a second, so every hold is a whole number of 40 ms frames. */
const FPS = 25;
const FRAME_MS = 1000 / FPS;
const FADE_MS = 10 * FRAME_MS;
const MIN_PAGE_MS = 2000;
const BOOKEND_MS = 3500;
/** Without the last two, a Chrome with a fresh profile can put a keychain window on the user's screen. */
const CHROME_FLAGS = ["--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--window-size=1280,720", "--use-mock-keychain", "--password-store=basic"];
/** A card shows at most this much of a heading or step label, less when the letters are wide. The evidence file keeps
 * the text it was cut from. */
const HEADING_CHARS = 64;
const LABEL_CHARS = 60;
const STATUS_CHARS = 24;
const LANE_CHARS = 24;

/** A long label is usually a shell command: its start says what ran, and the rest only costs reading time. */
export function clip(text: string, limit: number): string {
	const chars = Array.from(text.replace(/\s+/g, " ").trim());
	return chars.length > limit ? `${chars.slice(0, limit - 1).join("").trimEnd()}…` : chars.join("");
}
/** What a card shows of a step and of a caption, written once for the timing and for the drawing. */
const stepText = (step: EvidenceScene["steps"][number]) => ({
	label: clip(step.label, LABEL_CHARS), status: clip(step.status, STATUS_CHARS), lane: clip(step.lane ?? "", LANE_CHARS).replaceAll("-", " "),
});
const stepLetters = (step: EvidenceScene["steps"][number]) => letterCount(Object.values(stepText(step)).join(""));
const captionText = (caption: EvidenceScene["captions"][number]) => `${caption.ok ? "✓" : "✗"} ${caption.text}`;
/** Rounded up, so what the evidence file says a card gets is what the film gives it. */
const wholeFrames = (ms: number) => Math.ceil(ms / FRAME_MS) * FRAME_MS;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** Every item appears once, in order. A page holds what can be read within the card limit, and lasts at least that long.
 * The heading counts on every page that shows it, with step lines and captions. Scene and page counters, step numbers
 * and caption references are there to look up, and do not count. */
export function planScenePages(scene: EvidenceScene): ScenePage[] {
	for (const caption of scene.captions) {
		if (Array.from(caption.text).length > 400) throw new Error(`Caption ${caption.id} exceeds 400 characters; refusing to render.`);
	}
	const slow = scene.captions.filter((caption) => letterCount(caption.text) > MAX_CAPTION_LETTERS);
	if (slow.length) {
		throw new Error(slow.map((caption) => `Caption ${caption.id} needs ${seconds(readingMs(letterCount(captionText(caption))))} to read, and a card lasts ${seconds(MAX_CARD_MS)} at most. Shorten it to ${MAX_CAPTION_LETTERS} letters.`).join("\n"));
	}
	const pages: Array<Pick<ScenePage, "heading" | "steps" | "captions" | "neededMs">> = [];
	let nextStep = 0, nextCaption = 0;
	const more = () => nextStep < scene.steps.length || nextCaption < scene.captions.length;
	/** Takes as many of the next items as one card can hold. */
	const fill = (heading: boolean) => {
		const steps: EvidenceScene["steps"] = [], captions: EvidenceScene["captions"] = [];
		let letters = heading ? letterCount(clip(scene.id, HEADING_CHARS)) : 0;
		const fits = (extra: number) => readingMs(letters + extra) <= MAX_CARD_MS;
		const takeCaption = (): boolean => {
			const caption = scene.captions[nextCaption];
			if (!caption || captions.length === CAPTIONS_PER_PAGE || !fits(letterCount(captionText(caption)))) return false;
			captions.push(caption); letters += letterCount(captionText(caption)); nextCaption++;
			return true;
		};
		takeCaption();
		for (let step = scene.steps[nextStep]; step && steps.length < STEPS_PER_PAGE && fits(stepLetters(step)); step = scene.steps[nextStep]) {
			steps.push(step); letters += stepLetters(step); nextStep++;
		}
		while (takeCaption()) { /* fill the rest of the page */ }
		return { heading, steps, captions, neededMs: readingMs(letters) };
	};
	const needsWholeCard = () => {
		const caption = scene.captions[nextCaption];
		return caption !== undefined && readingMs(letterCount(clip(scene.id, HEADING_CHARS) + captionText(caption))) > MAX_CARD_MS;
	};
	do {
		// Page one shows the heading, alone or with steps when the first caption leaves no room beside it. Later on, such a
		// caption takes its turn without the heading, so it never waits behind all the steps.
		const page = fill(pages.length === 0 || !needsWholeCard());
		if (pages.length > 0 && page.steps.length + page.captions.length === 0) throw new Error(`Scene ${scene.id} has an item that cannot fit on a card; refusing to render.`);
		pages.push(page);
	} while (more());
	return pages.map((page, i) => ({
		...page, page: i + 1, pageCount: pages.length,
		durationMs: wholeFrames(Math.max(MIN_PAGE_MS, page.neededMs + FADE_MS, scene.durationMs / pages.length)),
	}));
}

const bundleFiles = ["evidence.json", "evidence.md", "replay.mp4"];

/** Resolve existing ancestors too, including an output directory that does not exist yet. */
function resolvedPath(path: string): string {
	try { return realpathSync(path); } catch (error) {
		if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "") || dirname(path) === path) throw error;
		return resolve(resolvedPath(dirname(path)), basename(path));
	}
}

function regularBundleFiles(dir: string, lstat: PromotionFs["lstat"]): string[] {
	return bundleFiles.filter((name) => {
		const path = resolve(dir, name);
		let entry;
		try { entry = lstat(path); } catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			throw error;
		}
		if (!entry.isFile()) throw new Error(`Refusing bundle destination that is not a regular file: ${path}`);
		return true;
	});
}

function checkOutputLocation(out: string, inputs: string[]): void {
	const sources = inputs.map((input) => realpathSync(resolve(input)));
	const output = resolvedPath(resolve(out));
	for (const source of sources) {
		if (output === source || output.startsWith(`${source}${sep}`)) {
			throw new Error(`Refusing output directory inside input file: ${source}`);
		}
		if ([".export.lock", ".export.lock.reclaim"].some((name) => resolvedPath(resolve(out, name)) === source)) {
			throw new Error(`Refusing lock destination that collides with input: ${source}`);
		}
	}
}

function preflightOutput(out: string, inputs: string[]): void {
	checkOutputLocation(out, inputs);
	const destinations = [...bundleFiles, ".export.lock", ".export.lock.reclaim"].map((name) => resolvedPath(resolve(out, name)));
	for (const source of inputs.map((input) => realpathSync(resolve(input)))) {
		if (destinations.includes(source)) throw new Error(`Refusing bundle destination that collides with input: ${source}`);
	}
	regularBundleFiles(out, lstatSync);
}

export interface PromotionFs {
	rename(from: string, to: string): void;
	rm(path: string, options: { recursive: boolean; force: boolean }): void;
	mkdir(path: string): void;
	exists(path: string): boolean;
	lstat(path: string): { isFile(): boolean };
	realpath(path: string): string;
	createLock(path: string): void;
	readLock(path: string): string;
	unlinkLock(path: string): void;
	pidAlive(pid: number): boolean;
}
export const promotionFs: PromotionFs = {
	rename: renameSync, rm: rmSync, mkdir: mkdirSync, exists: existsSync, lstat: lstatSync, realpath: realpathSync,
	createLock(path) {
		const fd = openSync(path, "wx");
		try { writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })); }
		catch (error) { closeSync(fd); unlinkSync(path); throw error; }
		closeSync(fd);
	},
	readLock: (path) => readFileSync(path, "utf8"), unlinkLock: unlinkSync,
	pidAlive(pid) {
		try { process.kill(pid, 0); return true; }
		catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; return true; }
	},
};
class BundleRecoveryError extends Error {}

function acquireLock(out: string, fs: PromotionFs): () => void {
	const canonical = fs.realpath(out);
	const lock = resolve(canonical, ".export.lock");
	for (let attempt = 0; attempt < 2; attempt++) {
		try { fs.createLock(lock); return () => fs.unlinkLock(lock); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (attempt === 0) {
				const guard = `${lock}.reclaim`;
				try { fs.createLock(guard); } catch (guardError) {
					if ((guardError as NodeJS.ErrnoException).code !== "EEXIST") throw guardError;
					throw new Error(`another export into ${canonical} is in progress`);
				}
				let stale = false;
				try {
					let pid: unknown;
					try { pid = JSON.parse(fs.readLock(lock)).pid; } catch { /* Unreadable locks fail closed. */ }
					if (Number.isSafeInteger(pid) && Number(pid) > 0 && !fs.pidAlive(Number(pid))) {
						fs.unlinkLock(lock);
						stale = true;
					}
				} finally { fs.unlinkLock(guard); }
				if (stale) continue;
			}
			throw new Error(`another export into ${canonical} is in progress`);
		}
	}
	throw new Error(`another export into ${canonical} is in progress`);
}

/** Promotion owns cleanup; incomplete rollback keeps both directories for manual recovery. */
export function promoteBundle(staging: string, out: string, fs: PromotionFs = promotionFs): void {
	const release = acquireLock(out, fs);
	try { promoteLockedBundle(staging, out, fs); } finally { release(); }
}

function promoteLockedBundle(staging: string, out: string, fs: PromotionFs): void {
	const oldFiles = regularBundleFiles(out, fs.lstat);
	if (regularBundleFiles(staging, fs.lstat).length !== bundleFiles.length) throw new Error("Incomplete staged bundle; refusing promotion.");
	const previous = resolve(out, `.previous-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	fs.mkdir(previous);
	const moves: Array<{ from: string; to: string }> = [];
	const move = (from: string, to: string) => { fs.rename(from, to); moves.push({ from, to }); };
	try {
		for (const name of oldFiles) move(resolve(out, name), resolve(previous, name));
		for (const name of bundleFiles) move(resolve(staging, name), resolve(out, name));
	} catch (error) {
		const failures: string[] = [];
		for (const { from, to } of moves.reverse()) {
			try {
				// A failed undo may leave a new file here; never overwrite that recovery copy.
				if (fs.exists(from)) throw new Error(`Destination already exists: ${from}`);
				fs.rename(to, from);
			} catch (undoError) {
				failures.push(`${to} -> ${from}: ${undoError instanceof Error ? undoError.message : String(undoError)}`);
			}
		}
		if (failures.length) {
			throw new BundleRecoveryError(`Promotion failed; rollback incomplete. Kept previous bundle: ${previous}\nKept staging: ${staging}\nManual restore required:\n${failures.join("\n")}`, { cause: error });
		}
		fs.rm(previous, { recursive: true, force: true });
		fs.rm(staging, { recursive: true, force: true });
		throw error;
	}
	fs.rm(previous, { recursive: true, force: true });
	fs.rm(staging, { recursive: true, force: true });
}

export function main(args = process.argv.slice(2)): void {
	const usage = "Usage: pnpm export:replay <trace.json> <manifest.json> --out <dir> [--allow-invalid] | --session <NN-slug> --out <dir> [--allow-invalid]";
	const allowInvalid = args.includes("--allow-invalid");
	const positional: string[] = []; let out = ""; let slug = "";
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--allow-invalid") continue;
		if (arg === "--out" || arg === "--session") {
			const next = args[++i]; if (!next || next.startsWith("--")) throw new Error(usage);
			if (arg === "--out") { if (out) throw new Error(usage); out = next; }
			else { if (slug) throw new Error(usage); slug = next; }
		} else if (arg.startsWith("--")) throw new Error(usage);
		else positional.push(arg);
	}
	if (!out || (slug ? positional.length !== 0 : positional.length !== 2)) throw new Error(usage);
	checkOutputLocation(out, positional);
	mkdirSync(resolve(out), { recursive: true });
	const release = acquireLock(out, promotionFs);
	try {
	preflightOutput(out, positional);
	const staging = mkdtempSync(resolve(out, ".staging-"));
	let evidence: unknown;
	let markdown = "";
	let preserveStaging = false;
	try {
		const session = slug ? generateReplayFixtures().sessions.find((s) => s.slug === slug) : undefined;
		if (slug && !session) throw new Error(`Unknown session: ${slug}`);
		const trace: Trace = session?.trace ?? JSON.parse(readFileSync(positional[0]!, "utf8"));
		const parsed = parseManifest(session?.faithful ?? readFileSync(positional[1]!, "utf8"));
		if ("errors" in parsed) {
			evidence = { verdict: "INVALID", failures: parsed.errors };
			throw new Error(parsed.errors.map((e) => e.message).join("\n"));
		}
		const validation = validateExport(parsed, trace);
		const sidecar = buildSidecar(parsed, trace, validation);
		evidence = sidecar;
		markdown = renderSidecarMarkdown(sidecar);
		const sidecarValidation = validateSidecar(sidecar, parsed, trace);
		if (!validation.ok && !allowInvalid) throw new Error(`Invalid manifest; refusing to render: ${validation.failures.map((f) => f.reason).join(", ")}`);
		if (!sidecarValidation.ok && validation.ok) throw new Error(`Invalid sidecar: ${sidecarValidation.errors.join("; ")}`);
		const pages = sidecar.scenes.map(planScenePages);
		const { counts } = sidecar;
		const opening = {
			eyebrow: "Agent Session Replay · Local export", heading: clip(parsed.title, HEADING_CHARS),
			lines: [`Source run ${parsed.source.runId.slice(0, 12)}`, `Shortened replay: ${counts.exportedSteps} of ${counts.sourceSteps} source steps, ${counts.scenes} scenes`],
		};
		const closing = {
			eyebrow: "Replay complete", heading: "Evidence summary",
			lines: [`${counts.exportedSteps} of ${counts.sourceSteps} source steps · ${counts.scenes} scenes · ${counts.captions} captions`, "Evidence: evidence.md"],
		};
		const bookend = ({ eyebrow, heading, lines }: typeof opening) => readingMs(letterCount([eyebrow, heading, sidecar.verdict, ...lines].join("")));
		const openingNeed = bookend(opening), closingNeed = bookend(closing);
		const timeline = [
			{ card: "title", neededMs: openingNeed, durationMs: wholeFrames(Math.max(BOOKEND_MS, openingNeed)) },
			...sidecar.scenes.flatMap((scene, i) => pages[i]!.map((page) => ({
				card: `scene ${scene.id}, page ${page.page} of ${page.pageCount}`, neededMs: page.neededMs, durationMs: page.durationMs,
			}))),
			{ card: "evidence summary", neededMs: closingNeed, durationMs: wholeFrames(Math.max(BOOKEND_MS, closingNeed + FADE_MS)) },
		];
		// Every card but the first fades in, and only counts as readable once the fade is over.
		sidecar.cards = timeline.map(({ card, neededMs, durationMs }, i) => ({ card, neededMs, givenMs: durationMs - (i === 0 ? 0 : FADE_MS) }));
		const rushed = sidecar.cards.filter((card) => card.givenMs < card.neededMs);
		if (rushed.length) throw new Error(`Too little reading time: ${rushed.map((card) => card.card).join("; ")}`);
		let positionMs = timeline[0]!.durationMs;
		sidecar.scenes.forEach((scene, i) => {
			scene.positionMs = positionMs;
			scene.durationMs = pages[i]!.reduce((sum, page) => sum + page.durationMs, 0);
			positionMs += scene.durationMs;
		});
		markdown = renderSidecarMarkdown(sidecar);
		writeFileSync(resolve(staging, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
		writeFileSync(resolve(staging, "evidence.md"), markdown);
		const chrome = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
		const ffmpeg = process.env.FFMPEG_PATH ?? "/opt/homebrew/bin/ffmpeg";
		if (!existsSync(chrome)) throw new Error(`Chrome not found: ${chrome}`);
		if (!existsSync(ffmpeg)) throw new Error(`ffmpeg not found: ${ffmpeg}`);
		const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
		const badge = `<span class="badge ${sidecar.verdict === "INVALID" ? "invalid" : ""}">${sidecar.verdict}</span>`;
		const card = (body: string) => `<!doctype html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;background:#0a1020;color:#eef4ff;font:24px -apple-system,BlinkMacSystemFont,sans-serif}
main{height:720px;padding:24px 72px;background:radial-gradient(circle at 95% 0%,#243c62,#0a1020 60%);display:flex;flex-direction:column}
.eyebrow{color:#75dfd2;letter-spacing:.15em;font-size:17px;text-transform:uppercase}h1{font-size:32px;line-height:36px;margin:8px 0 12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hero{margin:auto 0}.hero p{color:#b7c9e2}.badge,.pill,.lane{display:inline-block;border-radius:20px;padding:5px 12px;font-size:15px;white-space:nowrap}.badge{color:#75dfd2;border:1px solid #75dfd2;font-weight:700}.invalid{color:#ff9c9f;border-color:#ff9c9f}
.steps{display:flex;flex-direction:column;border-left:2px solid #416b79;padding-left:16px;gap:2px}.step{display:flex;align-items:center;gap:10px;height:24px;flex-shrink:0;font-size:18px}.num{color:#75dfd2}.label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}.pill{background:#ffffff16;color:#dbe9fa}.lane{background:#214b58;color:#a8f0e4}.captions{margin-top:12px;color:#f4f8ff;font:18px/22px monospace}.caption{margin:4px 0}.captions p{margin:0;overflow-wrap:anywhere;white-space:pre-wrap}.caption-ref{color:#8eddd2;font:16px/18px monospace}footer{color:#9db0ca;font-size:16px;line-height:20px;margin-top:auto;padding-top:8px}.progress{position:absolute;bottom:0;left:0;height:5px;background:#75dfd2}
</style></head><body><main>${body}</main><script>
// Wrap measured glyphs at the caption font size, between words when four lines are enough for that, anywhere when they
// are not. Fail closed if content cannot fit.
let fits = true;
const wrap = (element, text, between) => {
	const context = document.createElement("canvas").getContext("2d");
	context.font = getComputedStyle(element).font;
	const lines = []; let line = "";
	for (const char of text) {
		if (line && context.measureText(line + char).width > element.clientWidth) {
			const space = between && char !== " " ? line.lastIndexOf(" ") : -1;
			lines.push(space > 0 ? line.slice(0, space) : line);
			line = space > 0 ? line.slice(space + 1) : "";
		}
		if (line || char !== " ") line += char;
	}
	if (line) lines.push(line);
	return lines;
};
for (const element of document.querySelectorAll(".captions p")) {
	const text = Array.from(element.textContent.replace(/\\s+/g, " ").trim());
	let lines = wrap(element, text, true);
	if (lines.length > 4) lines = wrap(element, text, false);
	element.textContent = lines.join("\\n");
	const letters = (from) => Array.from(from).filter((char) => char.trim()).join("");
	if (lines.length > 4 || letters(element.textContent) !== letters(text)) fits = false;
}
for (const element of document.querySelectorAll(".step, .caption, footer")) {
	const bounds = element.getBoundingClientRect();
	if (bounds.bottom > 696 || bounds.right > 1208 || bounds.top < 24) fits = false;
}
const marker = document.createElement("meta");
marker.name = "replay-layout"; marker.content = fits ? "ok" : "overflow";
document.head.append(marker);
</script></body></html>`;
		const number = (step: { index: number } | undefined) => step ? `#${step.index + 1}` : "unknown";
		const stepLine = (step: EvidenceScene["steps"][number]) => {
			const { label, status, lane } = stepText(step);
			return `<div class="step"><span class="num">${number(step)}</span><span class="label">${escape(label)}</span><span class="pill">${escape(status)}</span>${lane ? `<span class="lane">${escape(lane)}</span>` : ""}</div>`;
		};
		const captionLine = (caption: EvidenceScene["captions"][number]) => `<div class="caption"><p>${escape(captionText(caption))}</p><div class="caption-ref">${escape(formatCaptionRefs(caption))}</div></div>`;
		const eyebrow = (text: string) => `<div class="eyebrow">${escape(text)}</div>`;
		const paragraphs = (lines: string[]) => lines.map((line) => `<p>${escape(line)}</p>`).join("");
		const cards = [card(`${eyebrow(opening.eyebrow)}<div class="hero"><h1>${escape(opening.heading)}</h1>${paragraphs(opening.lines)}${badge}</div>`),
			...sidecar.scenes.flatMap((scene, i) => pages[i]!.map((page) => card(`${eyebrow(`Scene ${i + 1} of ${sidecar.counts.scenes}`)}${page.heading ? `<h1>${escape(clip(scene.id, HEADING_CHARS))}</h1>` : ""}<div class="steps">${page.steps.map(stepLine).join("")}</div><div class="captions">${page.captions.map(captionLine).join("")}</div><footer>page ${page.page} of ${page.pageCount} · steps ${scene.range.from ? scene.range.from.index + 1 : "?"}–${scene.range.to ? scene.range.to.index + 1 : "?"} of ${trace.steps.length}</footer><div class="progress" style="width:${(i + 1) / sidecar.counts.scenes * 100}%"></div>`))),
			card(`${eyebrow(closing.eyebrow)}<div class="hero"><h1>${escape(closing.heading)}</h1>${badge}${paragraphs(closing.lines)}</div><footer>Source digest: ${escape(sidecar.sourceDigest)}</footer>`)];
		const durations = timeline.map((card) => card.durationMs);
		const temp = mkdtempSync(resolve(staging, "cards-"));
		try {
			for (let i = 0; i < cards.length; i++) {
				const html = resolve(temp, `${i}.html`); const png = resolve(temp, `${i}.png`);
				writeFileSync(html, cards[i]!);
				// Check the actual fixed-font layout before capturing; never encode a clipped VALID card.
				const layout = spawnSync(chrome, [...CHROME_FLAGS, `--user-data-dir=${resolve(temp, `chrome-layout-${i}`)}`, "--dump-dom", pathToFileURL(html).href], { encoding: "utf8", timeout: 30000, killSignal: "SIGKILL" });
				if (layout.error || layout.status !== 0 || !layout.stdout.includes('<meta name="replay-layout" content="ok">')) {
					throw new Error(`Chrome layout check failed: ${timeline[i]!.card}; captions must fit four lines at 18px and all rows must fit the page. ${layout.error?.message ?? layout.stderr}`);
				}
				// An isolated profile per attempt keeps headless Chrome from attaching to a running browser;
				// headless screenshots occasionally hang under load, so retry once before failing.
				const shoot = (attempt: number) => spawnSync(chrome, [...CHROME_FLAGS, `--user-data-dir=${resolve(temp, `chrome-profile-${i}-${attempt}`)}`, "--hide-scrollbars", `--screenshot=${png}`, pathToFileURL(html).href], { encoding: "utf8", timeout: 30000, killSignal: "SIGKILL" });
				// Headless Chrome sometimes writes the screenshot and then fails to exit; a complete PNG is the evidence.
				const written = () => {
					try {
						const bytes = readFileSync(png);
						return bytes.length > 12 && bytes.subarray(-12).includes("IEND");
					} catch {
						return false; // not written (yet)
					}
				};
				let result = shoot(1);
				if (!written()) result = shoot(2);
				if (!written()) throw new Error(`Chrome screenshot failed: ${result.error?.message ?? result.stderr}`);
			}
			const inSeconds = (ms: number) => (ms / 1000).toFixed(3);
			const input = cards.flatMap((_, i) => ["-loop", "1", "-framerate", String(FPS), "-t", inSeconds(durations[i]! + (i < cards.length - 1 ? FADE_MS : 0)), "-i", resolve(temp, `${i}.png`)]);
			let offsetMs = 0; const filters: string[] = [];
			for (let i = 1; i < cards.length; i++) {
				offsetMs += durations[i - 1]!;
				filters.push(`${i === 1 ? "[0:v]" : `[v${i - 1}]`}[${i}:v]xfade=transition=fade:duration=${inSeconds(FADE_MS)}:offset=${inSeconds(offsetMs)}[v${i}]`);
			}
			const filterArgs = filters.length ? ["-filter_complex", filters.join(";"), "-map", `[v${cards.length - 1}]`] : [];
			const result = spawnSync(ffmpeg, ["-hide_banner", "-loglevel", "error", ...input, ...filterArgs, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", resolve(staging, "replay.mp4")], { encoding: "utf8" });
			if (result.error || result.status !== 0) throw new Error(`ffmpeg failed: ${result.error?.message ?? result.stderr}`);
		} finally { rmSync(temp, { recursive: true, force: true }); }
		promoteLockedBundle(staging, out, promotionFs);
	} catch (error) {
		preserveStaging = error instanceof BundleRecoveryError;
		const message = error instanceof Error ? error.message : String(error);
		const failed = mkdtempSync(resolve(out, `failed-${new Date().toISOString().replaceAll(":", "-")}-`));
		writeFileSync(resolve(failed, "evidence.json"), `${JSON.stringify(evidence ?? { verdict: "INVALID", failures: [message] }, null, 2)}\n`);
		writeFileSync(resolve(failed, "evidence.md"), markdown || `# Replay evidence\nVerdict: INVALID\n${message}\n`);
		writeFileSync(resolve(failed, "error.txt"), `${message}\n`);
		console.error(`Export failed; evidence saved to ${failed}`);
		throw error;
	} finally { if (!preserveStaging) rmSync(staging, { recursive: true, force: true }); }
	} finally { release(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	try { main(); } catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}
