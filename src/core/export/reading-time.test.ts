import { test } from "node:test";
import assert from "node:assert/strict";
import { letterCount, MAX_CAPTION_LETTERS, MAX_CARD_MS, readingMs } from "./reading-time.ts";

test("letters are what a reader sees: no spaces, and one emoji is one letter", () => {
	assert.equal(letterCount("Two  words\n"), 8);
	assert.equal(letterCount("👩‍💻 é"), 2);
	assert.equal(letterCount("   "), 0);
});

test("reading time matches Frame Lint's caption rule", () => {
	assert.equal(readingMs(0), 1000);
	assert.equal(readingMs(10), 1000);
	assert.equal(readingMs(100), 5500);
	assert.equal(readingMs(MAX_CAPTION_LETTERS + 1), MAX_CARD_MS);
	assert.ok(readingMs(MAX_CAPTION_LETTERS + 2) > MAX_CARD_MS);
});
