import { test } from "node:test";
import assert from "node:assert/strict";
import { hideSecrets, sheetHtml, toItem } from "./sheet.ts";

test("keys and tokens are hidden, ordinary text stays", () => {
	const fake = ["sk-" + "a1B2c3D4e5F6g7H8i9", "ghp_" + "A1b2C3d4E5f6G7h8I9j0", "Bearer " + "abcdefghijklmnop1234", "api_token=" + "zzzzzzzz9999", "a".repeat(40), "eyJhbGciOiJIUzI1" + ".eyJzdWIiOiJ4" + ".c2lnbmF0dXJl", "Xy9Kq2LmN8pR4sT6vW1zA3bC5dE7fG9hJ2kM4nP6"];
	for (const s of fake) assert.ok(hideSecrets(`before ${s} after`).includes("[hidden]"), s.slice(0, 6));
	const keep = "pnpm test in /Users/example/Projects/some-long-folder-name/with/deep/path.ts at 79add61, 12 passed";
	assert.equal(hideSecrets(keep), keep);
});

test("the page embeds its data safely and shows no verdict before an answer", () => {
	const item = toItem("r01", { kind: "tests", sentence: "All tests pass </script>", mark: "unclear", basis: null, reason: "T-NO-RUN", deciding: null, later: null }, ["step 3: Bash ls"], 0, "done");
	assert.equal(item.step, null);
	const html = sheetHtml([item], "1 result");
	assert.equal(html.match(/<\/script>/g)?.length, 2);
	assert.ok(html.includes("Decide first"));
	assert.ok(html.includes("prefers-color-scheme:dark") && html.includes("max-width:480px"));
	assert.ok(!html.includes("fetch(") && !html.includes("XMLHttpRequest"));
});
