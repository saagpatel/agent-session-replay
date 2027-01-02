import assert from "node:assert/strict";
import { test } from "node:test";

import { detect } from "../detect/engine.ts";
import { linesSkipped } from "../integrity.ts";
import { parseTranscript } from "../parse.ts";
import { ATTR, type Trace } from "../types.ts";
import { changes, SESSIONS } from "./mutate.ts";
import { watch } from "./shape.ts";

const read = (text: string): Trace => parseTranscript(text).trace;
const held = (trace: Trace): string => {
	const { unknown_lines: _a, unsupported_records: _b, malformed_lines: _c, ...rest } = trace;
	// A failed call keeps the printed words; that they are there is what is judged.
	return JSON.stringify(rest, (key, value) => (key === ATTR.TOOL_ERROR ? true : value));
};
/** What the screen judges by. */
const judged = (trace: Trace): string => JSON.stringify([
	detect(trace).map((finding) => [finding.kind, finding.severity]),
	trace.run.outcome?.status ?? null,
	trace.steps.map((step) => [step.kind, step.status ?? null]),
]);

/** Where one damaged field may give another result with nothing counted: the format itself writes the
 * record both ways, or the field is only shown. */
const ALLOWED: ReadonlyArray<[why: string, change: RegExp]> = [
	["the first line of a thread follows nothing", /^claude \S+ null parentUuid$/],
	["a message still being written has no stop reason", /^claude \S+ null message\.stop_reason$/],
	["which model a helper ran is only shown", /^claude \S+ drop toolUseResult\.resolvedModel$/],
	["the size after compaction is only shown", /^claude \S+ (?:drop|rename) compactMetadata\.postTokens$/],
	["run details are only shown", /^codex session_meta drop payload\.(?:cwd|cli_version|originator)$/],
];

for (const [tool, lines] of Object.entries(SESSIONS)) {
	test(`${tool}: the made-up session is read whole`, () => {
		const trace = read(lines.map((line) => JSON.stringify(line)).join("\n"));
		assert.equal(linesSkipped(trace), 0);
		assert.equal(trace.run.outcome?.status, "completed");
		for (const [index, line] of lines.entries()) {
			const rows = tool === "codex" && index > 0 ? [lines[0], line] : [line];
			assert.equal(read(rows.map((row) => JSON.stringify(row)).join("\n")).unknown_lines ?? 0, 0, `line ${index}`);
		}
	});

	test(`${tool}: a damaged line is counted, or changes nothing`, (t) => {
		const whole = read(lines.map((line) => JSON.stringify(line)).join("\n"));
		const tally = { changes: 0, counted: 0, same: 0, allowed: 0 };
		const wrong = new Map<string, string>();
		const used = new Set<string>();
		for (const change of changes(lines)) {
			const trace = read(change.text);
			tally.changes++;
			if (linesSkipped(trace) > 0) tally.counted++;
			else if (held(trace) === held(whole)) tally.same++;
			else {
				const why = ALLOWED.find(([, pattern]) => pattern.test(`${tool} ${change.path}`))?.[0];
				if (why === undefined) wrong.set(change.path, judged(trace) === judged(whole) ? "" : " (judged differently)");
				else {
					tally.allowed++;
					used.add(why);
					// Even these never make a run look better: nothing it was accused of goes, and it ends no better.
					const outcome = trace.run.outcome?.status;
					assert.ok(outcome === "unknown" || judged(trace) === judged(whole), `${change.name}: judged differently`);
				}
			}
		}
		t.diagnostic(`${tool}: ${JSON.stringify(tally)}`);
		assert.deepEqual([...wrong].map(([path, how]) => path + how), []);
		assert.deepEqual([...used].sort(), ALLOWED.filter(([, pattern]) => pattern.source.startsWith(`^${tool} `)).map(([why]) => why).sort(), "no allowance is left over");
	});
}

test("an item is read only when the file shows that it repeats another record", () => {
	const kinds = new Map<string, number>();
	for (const [index, line] of SESSIONS.codex.entries()) {
		const held = (line["payload"] as { type?: string; item?: { type: string } });
		if (held.type === "item_completed") kinds.set(held.item!.type, index);
	}
	assert.deepEqual([...kinds.keys()].sort(), ["AgentMessage", "ContextCompaction", "Reasoning", "SubAgentActivity", "UserMessage"]);
	const skipped = (rows: unknown[]) => linesSkipped(read(rows.map((row) => JSON.stringify(row)).join("\n")));
	for (const [kind, index] of kinds) {
		// Alone with the session's first line, there is nothing for it to repeat.
		assert.equal(skipped([SESSIONS.codex[0], SESSIONS.codex[index]]), 1, kind);
	}
	// A kind that says something nothing else says stays skipped, beside a call of the same id or not.
	const command = { timestamp: "2027-01-01T00:00:59Z", type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", id: "f4", exit_code: 1 } } };
	assert.equal(skipped([...SESSIONS.codex, command]), 1);
	// What the other agents' states say is in no other record, so this one stays skipped beside its call.
	const states = { ...command, payload: { type: "item_completed", item: {
		type: "CollabAgentToolCall", id: "f4", status: "completed", tool: "send_input", sender_thread_id: "a",
		receiver_thread_ids: ["b"], receiver_agents: [], agents_states: { b: "failed" },
	} } };
	assert.equal(skipped([...SESSIONS.codex, states]), 1);
	// A part of a kind the item is not known to hold may say what no record says.
	const asked = SESSIONS.codex.map((row) => JSON.stringify(row)).join("\n").replace('"type":"text","text":"Run the tests."', '"type":"new_block","text":"Run the tests."');
	assert.equal(linesSkipped(read(asked)), 1);
});

/** Passed over with any value, and why none of them can tell of a failure, a cut, a refusal or work left over. */
const HARMLESS: Record<string, string> = {
	"which file, run, account, machine or request a record belongs to, and when":
		"account accountUuid account_scoped agentId agentName agentSetting agentType agent_nickname agent_path agent_role agent_thread_id " +
		"aiTitle atis author bridgeSessionId call_id clientPlatform client_id commandUuid compaction_response_id completed_at completed_at_ms " +
		"creator_account_id creator_user_id current_date customTitle cwd deliveryId durationMs duration_ms entrypoint entrypointInherited " +
		"first_window_id folder forked_from_id frameUrl git gitBranch hash id key kind label lastPrompt lastRowUuid lastSequenceNum leafUuid " +
		"logicalParentUuid messageId name namespace organizationUuid ownerAccountUuid ownerOrganizationUuid parentLastUuid parentSessionId " +
		"parentToolUseID parentUuid parent_thread_id path prNumber prRepository prUrl previous_window_id promptId promptUuid recipient " +
		"relocatedCwd requestDigest requestId requestRef requestSessionId response_id role root_turn_id runtime_workspace_roots sentAtMs " +
		"sessionKind session_id sessions slug snapshotMessageId sourceToolAssistantUUID sourceToolUseID startTime started_at " +
		"started_at_ms teamName thread thread_id thread_source time_to_first_token_ms timestamp timezone title toolUseID toolUseId " +
		"trackingPath turnPromptId turn_id type userType v version via window_id window_number workspace_roots",
	"what was set or allowed, not what happened":
		"active_permission_profile advisorModel approvals_reviewer attributionPlugin base base_instructions cacheControl " +
		"collaboration_mode_kind comp_hash context_window cyber_access_program dangerouslyDisableSandbox dataFlowOn disabled_plugin_ids " +
		"dynamic_tools echoWireToolInputs effort file_system_sandbox_policy history_base history_mode isImage isMeta isSidechain " +
		"isSnapshotUpdate isVisibleInTranscriptOnly keep memory_mode model model_context_window model_provider multi_agent_mode " +
		"multi_agent_version perTurnEffort permission_profile personality phase querySource realtime_active reasoning reasoning_effort " +
		"requestedModel sandboxed source thinkingDisplay toolLimits trigger_turn",
	"counts, sizes and costs":
		"apiBlockIndex artifactCount content_token_count contextLength contextUsage harnessNoteCount harnessSectionHash " +
		"harnessTailCount hasOutput hasUnknownModelCost hookCount messageCount modelCallCostUSD modelUsage pageCounts " +
		"subagent_history_start_ordinal thinkingDurationMs thread_token_usage toolInputStreamMs toolStats totalAPIDuration " +
		"totalAPIDurationWithoutRetries totalCostUSD totalDuration totalLinesAdded totalLinesRemoved totalToolDuration " +
		"totalToolUseCount turn_token_usage usage",
	"words of a person, a model or a helper, which nothing reads as a result":
		"adviceNotes annotations brief citations content description encrypted_content hookAdditionalContext hookKinds hookText " +
		"hookTextLead ownNote planContent prompt raw_content signature summary summary_text textAuthors textNotTyped text_elements " +
		"wakeupText",
	"a request, a copy or a side store of what other records hold; a result record is the account of its call":
		"artifacts backup bashEditDiff commandName commandRun data delta executedInput gitOperation input " +
		"latest_token_usage_record mcpMeta mcp_resource_origins memory_citation message microcompactMetadata noOutputExpected " +
		"outputFile params records rendered renderedBesideToolResult renderedInHumanTurn renderedRole replacement_history " +
		"replacement_history_metadata resume_metadata retained_context savedFilesNote savedMemories serverClassifierContext " +
		"serverClassifierRequest shape shapeHash snapshot state tail thread_settings toolResultForClaude toolResultParts tools " +
		"verb wireIngestContext wireToolInputs worktreeBranch worktreePath worktreeSession writtenPaths",
	"how a line came to be: queued, typed, sent or shown. An abort's `reason` is beside the abort, which is read":
		"caller canContinueAgent canReadOutputFile classifierBoundary classifierMetaLines commandAuthors container credential " +
		"explicit fromConnector holdsPersonsWords hostSaysNotTyped imagePasteIds images inputSha256 invokedSkill " +
		"joinedNoticeLengths joinedNoticeOwn joinedNoticeRunIds local_images logprobs madeBy mayBeFromLink mayNotBeTyped " +
		"mcpCallNotReadOnly mergedSendUuids monitorCallRenamed notificationsRead operation pluginPrompt promptCacheRequested " +
		"promptHookNotice promptRewritten promptSource promptSubmitEnding provider queuePriority queueSkipAttachments " +
		"queueSkipSlashCommands queueTranscriptOnly reason rowSource senderMarks stop_sequence summarizedTurnPromptUuids tag " +
		"toolEndsTurn toolResultWriteKind toolsUsed toolsUsedLine turnAttributionKey turnCompanion turnOrigin turnPosition " +
		"wakeupSource",
	"the name has a word for trouble, and the field cannot report any": "cutAtBoundary staysIfReplyIsCut",
};

/** One line of each described kind that the made-up sessions do not hold. */
const EXTRA: Record<"claude" | "codex", object[]> = {
	claude: [
		...("summary agent-name agent-setting ai-title api-request api-request-blob api-request-route api-request-shape " +
			"artifact-autoreact-ledger artifact-comment-monitor atis-latch bridge-session call-started continued-in cost-state " +
			"custom-title data-flow-records derived-from dev-mods file-history-delta fork-context-ref frame-link last-prompt " +
			"launched pr-link progress relocated session-owner started tools-used worktree-state mode").split(" ")
			.map((type) => ({ type, uuid: `p-${type}`, timestamp: "2027-01-01T00:00:30Z", ...(type === "mode" ? { mode: "normal" } : {}) })),
		..."away_summary informational local_command memory_saved microcompact_boundary subagent_file_changes".split(" ")
			.map((subtype) => ({ type: "system", uuid: `p-${subtype}`, parentUuid: null, isSidechain: false, timestamp: "2027-01-01T00:00:30Z", subtype })),
	],
	codex: [
		["response_item", { type: "additional_tools" }],
		["response_item", { type: "configuration_update" }],
		["event_msg", { type: "thread_settings_applied" }],
		["inter_agent_communication_metadata", {}],
	].map(([type, payload]) => ({ timestamp: "2027-01-01T00:00:30Z", type, payload })),
};

test("every passed field, set to true, to \"failed\", to an error or to false, is counted, said, or on the harmless list", (t) => {
	const free = new Set<string>();
	const tally = { tried: 0, counted: 0, said: 0 };
	const reported = (trace: Trace) => Object.values(trace.reports ?? {}).reduce((sum, count) => sum + count, 0);
	for (const [tool, lines] of Object.entries(SESSIONS)) {
		for (const more of [null, ...EXTRA[tool as "claude" | "codex"]]) {
			const rows: unknown[] = more ? [...lines, more] : lines;
			const over = new Map<string, string[]>();
			watch.at = (value, names) => over.set(JSON.stringify(value), names);
			const whole = read(rows.map((row) => JSON.stringify(row)).join("\n"));
			assert.equal(linesSkipped(whole), 0, JSON.stringify(more));
			watch.at = undefined;
			for (const [index, row] of rows.entries()) {
				if (more && index !== rows.length - 1) continue;
				const walk = (value: unknown, put: (next: unknown) => unknown): void => {
					if (typeof value !== "object" || value === null) return;
					for (const name of over.get(JSON.stringify(value)) ?? []) {
						for (const probe of [true, "failed", { message: "made up" }, false]) {
							const damaged = rows.map((old, i) => JSON.stringify(i === index ? put({ ...value, [name]: probe }) : old));
							tally.tried++;
							const shown = read(damaged.join("\n"));
							if (linesSkipped(shown) > 0) tally.counted++;
							else if (reported(shown) > reported(whole)) tally.said++;
							// `false` is the harmless value of most such fields, and never of one that tells of success.
							else if (probe !== false) free.add(name);
							else assert.doesNotMatch(name, /success/i, `${tool}: ${name} false`);
						}
					}
					for (const [key, entry] of Object.entries(value)) {
						walk(entry, (next) => put(Array.isArray(value) ? value.map((old, i) => (String(i) === key ? next : old)) : { ...value, [key]: next }));
					}
				};
				walk(row, (next) => next);
			}
		}
	}
	t.diagnostic(JSON.stringify({ ...tally, harmless: free.size }));
	assert.deepEqual([...free].sort(), Object.values(HARMLESS).join(" ").split(" ").sort());
});

test("the few telling names that cannot report a failure are passed over, and only those", () => {
	const text = SESSIONS.claude.map((row) => JSON.stringify(row)).join("\n");
	const put = (from: string, to: string) => linesSkipped(read(text.replace(from, to)));
	assert.equal(put('"stop_sequence":null', '"stop_sequence":null,"diagnostics":{"cache_miss_reason":"made up"}'), 0);
	assert.equal(put('"stop_sequence":null', '"stop_sequence":null,"diagnostics":{"cache_miss_reason":"made up","other":1}'), 1);
	const listed = (result: object) => linesSkipped(read([
		...SESSIONS.claude,
		{ ...SESSIONS.claude[3], uuid: "u40", message: { ...(SESSIONS.claude[3]!["message"] as object), content: [{ type: "tool_use", id: "t40", name: "TaskUpdate", input: {} }] } },
		{ ...SESSIONS.claude[5], uuid: "u41", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t40", content: "ok" }] }, toolUseResult: result },
	].map((row) => JSON.stringify(row)).join("\n")));
	assert.equal(listed({ success: true, statusChange: { from: "pending", to: "completed" } }), 0);
	for (const result of [{ success: false }, { error: "made up" }, { truncated: true }, { retrieval_status: "timeout" }]) {
		assert.equal(listed(result), 1, JSON.stringify(result));
	}
});

test("a record that may hold more still may not hold news of a failure", () => {
	const text = SESSIONS.claude.map((row) => JSON.stringify(row)).join("\n");
	for (const [from, to] of [['"service_tier":"t"', '"error":"made up"'], ['"kind":"human"', '"kind":"human","status":"failed"']]) {
		assert.equal(linesSkipped(read(text.replace(from!, to!))), 1, to);
	}
});
