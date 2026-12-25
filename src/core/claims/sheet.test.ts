import { test } from "node:test";
import assert from "node:assert/strict";
import { groupOf, hideSecrets, sheetHtml, toItem } from "./sheet.ts";
import { type ClaimResult, type ReasonCode, REASONS } from "./types.ts";

/** Milliseconds of processor time. Unlike the clock it does not run on while a busy machine does something else. */
const cpu = () => process.cpuUsage().user / 1_000;
const result = (more: Partial<ClaimResult> = {}): ClaimResult => ({ kind: "tests", sentence: "All tests pass.", whole: true, reserved: false, mark: "unclear", basis: null, reason: "no-run", why: "No run.", deciding: null, later: null, ...more });
const token = "ghp_" + "A1b2C3d4E5f6G7h8I9j0";

test("keys and tokens are hidden, ordinary text stays", () => {
	const fake = ["sk-" + "a1B2c3D4e5F6g7H8i9", token, "Bearer " + "abcdefghijklmnop1234", "Basic " + "dXNlcjpwYXNzd29yZA==", "https://" + "me:hunter22@" + "example.test", "api_token=" + "zzzzzzzz9999", "sk_live_" + "a1B2c3D4e5F6g7H8", "AIza" + "SyA1b2C3d4E5f6G7h8I9j0", "glpat-" + "a1B2c3D4e5F6g7H8", '{"password": "' + 'a b"}', "--password " + "abc", "--token=" + "abc", "Authorization: token " + "abc123", "a".repeat(40), "eyJhbGciOiJIUzI1" + ".eyJzdWIiOiJ4" + ".c2lnbmF0dXJl", "Xy9Kq2LmN8pR4sT6vW1zA3bC5dE7fG9hJ2kM4nP6"];
	for (const s of fake) assert.match(hideSecrets(`before ${s} after`), /^before ?(?:\{?"?|https)\[hidden\](?:\}|example\.test)? ?(?:after)?$/, s.slice(0, 12));
	const keep = "pnpm test in /Users/example/Projects/some-long-folder-name/with/deep/path.ts at 79add61, 12 passed";
	assert.equal(hideSecrets(keep), keep);
});

test("no half of a key is left where a text is cut, and no control character", () => {
	const ref = { stepId: "a", index: 3, command: `${"x ".repeat(340)}${token}`, outputTail: `4e5f6G7h8 ${"y ".repeat(595)}`.slice(0, 1_200).padEnd(1_200, "z") };
	const item = toItem("r01", result({ deciding: ref, sentence: "a\u001b[31mb\u0007c\u202ed", later: { ...ref, command: `g${"\u001b[0m"}hp_A1b2C3d4E5f6G7h8I9j0` } }), [`curl ${token}`], 0, "done");
	assert.ok(!JSON.stringify(item).includes("A1b2C3") && !item.step!.output.includes("4e5f6"));
	assert.equal(item.sentence, "abcd");
});

test("the page holds its data as data, may load nothing, and shows no answer before yours", () => {
	const item = toItem("r01", result({ sentence: "All tests pass </script><img src=x onerror=alert(1)>" }), ["step 3: Bash ls"], 0, "$& <b>");
	assert.equal(item.step, null);
	const html = sheetHtml([item], "1 result");
	assert.equal(html.match(/<\/script>/g)?.length, 2);
	assert.ok(!html.includes("<img") && html.includes("$& \\u003cb>"));
	assert.ok(html.includes(`content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'"`) && !/fetch\(|XMLHttpRequest|https?:/.test(html));
	assert.ok(html.includes("if(it.step){h+='<h2>What happened after it</h2>'"), "without a deciding step nothing came after it");
	assert.ok(html.includes("Decide first"));
	const key = (page: string) => /"key":"([^"]+)"/.exec(page)?.[1];
	assert.notEqual(key(html), key(sheetHtml([{ ...item, sentence: "Other." }], "1 result")), "answers of one sheet never show in another");
	// Everything that comes from a session passes through esc() on its way into the page.
	for (const field of ["it.sentence", "it.step.command", "it.later.command", "it.report", "it.why", "D.note"]) assert.ok(html.includes(`esc(${field}`), field);
	assert.ok(html.includes("'<li>'+esc(x)+'</li>'"));
});

test("unclear results with a good result on screen are a group of their own, whatever the reason is", () => {
	for (const reason of Object.keys(REASONS) as ReasonCode[]) assert.deepEqual([result({ reason, shown: true }), result({ reason, shown: false }), result({ reason })].map(groupOf), ["unclear, good result shown", "unclear", "unclear"], reason);
	assert.deepEqual([result({ mark: "true", reason: "passed", shown: true }), result({ mark: "untrue", reason: "edited", shown: true })].map(groupOf), ["true", "untrue"]);
});

test("long odd text is cleaned in little time", () => {
	for (const odd of ["key", "a", "://a", "Bearer ", "-----BEGIN ", "eyJa.", "\u001b["]) {
		const start = cpu(), text = odd.repeat(200_000 / odd.length);
		toItem("r01", result({ sentence: text, deciding: { stepId: "a", index: 1, command: text, outputTail: text } }), [text], 0, text);
		assert.ok(cpu() - start < 2_000, odd);
	}
});
