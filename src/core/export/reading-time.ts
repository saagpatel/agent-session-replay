/** How long a card must stay on screen so its text can be read.
 *
 * The rule and its numbers are Frame Lint's caption rule: half a second to find the text, then 20 letters a second,
 * and never under one second. Spaces do not count as letters. */
export const BASE_READ_MS = 500;
export const MS_PER_LETTER = 50;
export const MIN_READ_MS = 1000;
/** A card that needs longer than this is split into more pages. */
export const MAX_CARD_MS = 15_000;

/** The film's frames. A card's time on screen is a whole number of them. */
export const FRAME_MS = 40;

/** Splits text into the letters a reader sees, so an emoji made of several signs is one. */
export const graphemes = new Intl.Segmenter("en-US", { granularity: "grapheme" });

export function letterCount(text: string): number {
	let count = 0;
	for (const { segment } of graphemes.segment(text)) if (!/^\s+$/u.test(segment)) count++;
	return count;
}

export function readingMs(letters: number): number {
	return Math.max(MIN_READ_MS, BASE_READ_MS + letters * MS_PER_LETTER);
}

/** Exact: needed times are steps of 50 ms, given times whole frames of 40 ms. */
export const secondsText = (ms: number): string => `${(ms / 1000).toFixed(2)} s`;

/** The most letters one caption may hold and still fit a card of its own, beside the tick or cross before it. */
export const MAX_CAPTION_LETTERS = Math.floor((MAX_CARD_MS - BASE_READ_MS) / MS_PER_LETTER) - 1;
