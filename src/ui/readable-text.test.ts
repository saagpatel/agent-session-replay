import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const SMALLEST_PX = 11;
const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");

/**
 * Text sizes written as numbers in a stylesheet or a component, in pixels.
 * React reads a bare number as pixels. A size worked out while the page runs
 * is not seen here.
 */
function textSizes(source: string): { px: number; from: string }[] {
	const withUnit = source.matchAll(
		/(?:font-size|fontSize|font)\s*[:=]\s*[^;}\n]*?([\d.]+)(px|rem|em|pt|%)/g,
	);
	const bare = source.matchAll(/fontSize\s*[:=]\s*["'{]*\s*([\d.]+)(?![\d.a-z%])/g);
	const scale = { px: 1, pt: 4 / 3, rem: 16, em: 13, "%": 0.13 };
	return [...withUnit, ...bare].map(([from, size, unit = "px"]) => ({
		px: Number(size) * scale[unit as keyof typeof scale],
		from,
	}));
}

function luminance(hex: string): number {
	const [r = 0, g = 0, b = 0] = [1, 3, 5].map((at) => {
		const channel = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
		return channel <= 0.04045
			? channel / 12.92
			: ((channel + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(one: string, other: string): number {
	const [dark = 0, light = 0] = [luminance(one), luminance(other)].sort(
		(a, b) => a - b,
	);
	return (light + 0.05) / (dark + 0.05);
}

function color(name: string): string {
	const value = css.match(new RegExp(`--${name}: (#[0-9a-f]{6});`))?.[1];
	assert.ok(value, `--${name} is a six digit hex color`);
	return value;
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
	]) {
		assert.ok(textSizes(small).some(({ px }) => px < SMALLEST_PX), small);
	}
	for (const fine of ["style={{ fontSize: 12 }}", "<text fontSize=\"11\">"]) {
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
