import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTranscript } from "../parse.ts";
import { checkEdits, pathInProject, type Ask, type Question } from "./link.ts";

const project = { name: "app", root: "/home/me/Projects/app", github: "me/app" };

test("paths are found in the checkout, in its worktrees, and in worktrees that are gone", () => {
	const at = (file: string) => pathInProject(file, project);
	assert.equal(at("/home/me/Projects/app/src/a.ts"), "src/a.ts");
	assert.equal(at("/home/me/Projects/app/.claude/worktrees/quick-fox/src/a.ts"), "src/a.ts");
	assert.equal(at("/home/me/Projects/_claude-worktrees/app-fix/src/a.ts"), "src/a.ts");
	assert.equal(at("/home/me/Projects/_claude-worktrees/other-fix/src/a.ts"), null);
	assert.equal(at("/home/me/Projects/app-two/src/a.ts"), null);
	assert.equal(at("/home/me/Projects/app/../secret"), null);
});

const call = (n: number, file: string, content: string) => [
	{ type: "assistant", uuid: `a${n}`, sessionId: "s", timestamp: `2026-06-20T10:0${n}:00.000Z`, message: { content: [{ type: "tool_use", id: `t${n}`, name: "Write", input: { file_path: file, content } }] } },
	{ type: "user", uuid: `r${n}`, sessionId: "s", timestamp: `2026-06-20T10:0${n}:01.000Z`, message: { content: [{ type: "tool_result", tool_use_id: `t${n}`, content: "ok" }] } },
];
const say = (n: number, text: string, extra = {}) => ({ type: "assistant", uuid: `m${n}`, sessionId: "s", timestamp: `2026-06-20T10:1${n}:00.000Z`, message: { content: [{ type: "text", text }] }, ...extra });
const { trace } = parseTranscript([
	...call(1, `${project.root}/src/kept.ts`, "export const kept = 1;"),
	...call(2, `${project.root}/src/lost.ts`, "export const lost = 1;"),
	...call(3, `${project.root}/src/quiet.ts`, "export const quiet = 1;"),
	...call(4, `${project.root}/plans/plan.md`, "a plan that git ignores"),
	...call(5, "/tmp/scratch.txt", "a note somewhere else"),
	{ type: "pr-link", sessionId: "s", prNumber: 12, prRepository: "Me/App", prUrl: "https://github.com/me/app/pull/12", timestamp: "2026-06-20T10:09:00.000Z" },
	{ type: "pr-link", sessionId: "s", prNumber: 99, prRepository: "me/other", prUrl: "https://github.com/me/other/pull/99", timestamp: "2026-06-20T10:09:01.000Z" },
	say(1, "Still working."), say(2, "Done. I added kept.ts and `lost.ts`."), say(3, "helper words", { isSidechain: true, agentId: "x" }),
].map((event) => JSON.stringify(event)).join("\n"));

test("the parser keeps the final report and the linked pull requests", () => {
	assert.equal(trace.final_report, "Done. I added kept.ts and `lost.ts`.");
	assert.deepEqual(trace.pull_requests, [{ repo: "me/app", number: 12 }, { repo: "me/other", number: 99 }]);
});

test("a check asks only about this project, and lists what the report still claims", async () => {
	const asked: Question[] = [];
	const ask: Ask = async (question) => {
		asked.push(question);
		if (question.ask === "history") return { answer: "history", before: "b", today: "t", merges: { 12: { commit: "m", files: ["src/kept.ts", "src/lost.ts", "src/quiet.ts"] } } };
		return { answer: "files", files: Object.fromEntries(question.paths.map((path) => [path, { text: path === "src/kept.ts" && question.commit !== "b" ? "export const kept = 1;\n" : null, ignored: path.startsWith("plans/") }])) };
	};
	const verdicts = await checkEdits(trace, project, ask);
	assert.deepEqual(asked[0], { ask: "history", since: Date.parse("2026-06-20T10:01:00Z") / 1000, pull_requests: [12] });
	assert.ok(asked.slice(1).every((q) => q.ask === "files" && !q.paths.some((path) => path.startsWith("/") || path.includes("scratch"))));
	assert.deepEqual(verdicts.map((v) => [v.path, v.mark, v.claimed]), [
		["src/kept.ts", "kept", false], ["src/lost.ts", "dropped", true], ["src/quiet.ts", "dropped", false],
		[`${project.root}/plans/plan.md`, "outside", false], ["/tmp/scratch.txt", "outside", false],
	]);
});
