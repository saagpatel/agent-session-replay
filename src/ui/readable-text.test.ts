import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const SMALLEST_PX = 11;
const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

const UNIT_PX = { px: 1, pt: 4 / 3, rem: 16 };

/**
 * Text sizes written in a stylesheet or a component, in pixels. React reads a
 * bare number as pixels. A size relative to its parent (em, %) counts as 0: it
 * can only be judged in a running page, so write px or rem instead. A size
 * worked out while the page runs is not seen here.
 */
function textSizes(source: string): { px: number; from: string }[] {
	const css = source.matchAll(/(?<![\w-])(?:font-size|font)\s*:\s*[^;}\n]*?([\d.]+)(px|rem|em|pt|%)/g);
	const react = source.matchAll(/fontSize\s*[:=]\s*["'`{]*\s*([\d.]+)(px|rem|em|pt|%)?/g);
	return [...css, ...react].map(([from, size, unit = "px"]) => ({
		px: Number(size) * (UNIT_PX[unit as keyof typeof UNIT_PX] ?? 0),
		from,
	}));
}

type Rgb = number[];

function rgb(hex: string): Rgb {
	return [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));
}

function luminance(color: Rgb): number {
	const [r = 0, g = 0, b = 0] = color.map((value) => {
		const channel = value / 255;
		return channel <= 0.04045
			? channel / 12.92
			: ((channel + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(one: Rgb, other: Rgb): number {
	const [dark = 0, light = 0] = [luminance(one), luminance(other)].sort(
		(a, b) => a - b,
	);
	return (light + 0.05) / (dark + 0.05);
}

function color(name: string): Rgb {
	const value = css.match(new RegExp(`--${name}: (#[0-9a-f]{6});`))?.[1];
	assert.ok(value, `--${name} is a six digit hex color`);
	return rgb(value);
}

/** `share` of one color over another, as color-mix() and a tint both work. */
function over(top: Rgb, share: number, below: Rgb): Rgb {
	return top.map((value, at) => value * share + (below[at] ?? 0) * (1 - share));
}

/** The share in `property: color-mix(in srgb, var(--...) N%, ...)` of a rule. */
function share(selector: string, property: string): number {
	const rule = css.split(`\n${selector} {`)[1]?.split("}")[0];
	const found = rule?.match(new RegExp(`(?:^|\\s)${property}: color-mix\\(in srgb, var\\([^)]*\\) (\\d+)%`));
	assert.ok(found, `${selector} mixes its ${property}`);
	return Number(found[1]) / 100;
}

test("no text is smaller than 11 pixels", () => {
	const here = new URL("./", import.meta.url);
	const names = readdirSync(here, { recursive: true, encoding: "utf8" });
	const sources = names
		.filter((name) => /\.(css|tsx?)$/.test(name) && !name.includes(".test."))
		.map((name) => readFileSync(new URL(name, here), "utf8"));
	const sizes = sources.flatMap(textSizes);
	assert.ok(sizes.length > 40, `only found ${sizes.length} sizes`);
	assert.deepEqual(
		sizes.filter(({ px }) => px < SMALLEST_PX).map(({ from }) => from),
		[],
	);
});

test("the size check sees the usual ways of writing a small size", () => {
	for (const small of [
		"font-size: 10.5px;",
		"font: 600 9px/1 monospace;",
		"font-size: 0.6rem;",
		"style={{ fontSize: \"10px\" }}",
		"style={{ fontSize: 9 }}",
		"style={{ fontSize: 10.5, color }}",
		"<text fontSize={9}>",
		"<text fontSize=\"9\">",
		"font-size: 0.9em;",
		"font-size: 85%;",
	]) {
		assert.ok(textSizes(small).some(({ px }) => px < SMALLEST_PX), small);
	}
	for (const fine of [
		"style={{ fontSize: 12 }}",
		"<text fontSize=\"11\">",
		"style={{ fontSize: 12, padding: \"4px\" }}",
		"font-size: 11px; padding: 0 5px;",
	]) {
		assert.deepEqual(textSizes(fine).filter(({ px }) => px < SMALLEST_PX), []);
	}
});

test("the grays used for text reach 4.5 to 1 on every surface", () => {
	for (const text of ["text", "muted", "faint"]) {
		for (const surface of ["ink", "panel", "panel-2"]) {
			const ratio = contrast(color(text), color(surface));
			assert.ok(ratio >= 4.5, `--${text} on --${surface}: ${ratio.toFixed(2)}`);
		}
	}
	// Three steps, not two: faint has to stay fainter than muted.
	const onPanel = (name: string) => contrast(color(name), color("panel"));
	assert.ok(onPanel("faint") < onPanel("muted"));
	assert.ok(onPanel("muted") < onPanel("text"));
});

test("small text in Run Diff reads on every tint it can sit on", () => {
	const text = color("text");
	const act = share(".rd-act", "background");
	const cells: [string, number][] = [
		["sev-warning", 0],
		["sev-warning", share(".rd-row--right-only .rd-cell--right", "background")],
		["sev-critical", share(".rd-cell--err", "background")],
	];
	const unknown = share(".rd-row--pivot .rd-cell__unknown", "color");
	const changed = share(".rd-eq-evidence--changed", "background");
	const previewRule = css.split("\n.rd-eq-originals.rd-eq-evidence--changed summary {")[1]?.split("}")[0];
	assert.match(previewRule ?? "", /color: var\(--text\);/, "a changed preview is written in the lightest color");
	const rows = [
		{ name: "plain", tint: 0, tag: share(".rd-act", "color"), note: 1, fail: 1 },
		{ name: "flagged", tint: share(".rd-row--flag", "background"), tag: share(".rd-act", "color"), note: 1, fail: 1 },
		{
			name: "pivot",
			tint: share(".rd-row--pivot", "background"),
			tag: share(".rd-row--pivot .rd-act", "color"),
			note: unknown,
			fail: share(".rd-row--pivot .rd-cell__fail", "color"),
		},
	];
	const view = readFileSync(new URL("./components/RunDiffView.tsx", import.meta.url), "utf8");
	const tags = [...new Set([...view.matchAll(/^\t\w+: "--([\w-]+)",$/gm)].map(([, name]) => name ?? ""))];
	assert.ok(tags.length > 5, "found the action colors");

	const low: string[] = [];
	const check = (what: string, front: Rgb, back: Rgb) => {
		const ratio = contrast(front, back);
		if (!(ratio >= 4.5)) low.push(`${what}: ${ratio.toFixed(2)}`);
	};
	for (const flag of ["sev-warning", "accent"]) {
		for (const row of rows) {
			const line = over(color(flag), row.tint, color("panel"));
			check(`${row.name} row number`, over(row.name === "pivot" ? color("muted") : color("faint"), row.note, text), line);
			for (const [tint, amount] of cells) {
				const cell = over(color(tint), amount, line);
				const where = `${row.name} row, ${tint} ${amount}`;
				check(`${where}, no result`, over(color("muted"), row.note, text), cell);
				check(`${where}, failed`, over(color("sev-critical"), row.fail, text), cell);
				check(`${where}, changed preview`, text, over(color("accent"), changed, cell));
				for (const tag of tags) {
					const c = color(tag);
					check(`${where}, ${tag} tag`, over(c, row.tag, text), over(c, act, cell));
				}
			}
		}
	}
	assert.deepEqual(low, []);
});
