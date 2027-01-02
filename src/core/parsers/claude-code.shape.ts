/**
 * What each Claude Code record may hold, and where. See `shape.ts`.
 *
 * The parser reads more leniently than this; a line that does not fit is still read, and counted as
 * skipped, so nothing is called clean over it.
 */

import { byType, cannotTell, either, every, fields, filled, flag, harmless, isObject, list, note, nothing, num, object, oneOf, passed, quiet, says, text, time, unread, type Shape } from "./shape.ts";

const TEXT = fields({ type: text, text, ...passed("citations") });
const MEDIA = fields({ type: text, source: object, ...passed("title context citations") });
const PART = byType({ text: TEXT, image: MEDIA, document: MEDIA, tool_reference: fields({ type: text, tool_name: text }) });

/** What an edit has to say for the edit to be followed into a result. */
const CHANGE = fields({ old_string: text, new_string: text }, unread);
const EDIT_INPUT: Partial<Record<string, Shape>> = {
	Write: fields({ file_path: filled, content: text }, unread),
	Edit: fields({ file_path: filled, old_string: text, new_string: text }, unread),
	MultiEdit: fields({ file_path: filled, edits: every(CHANGE, 1) }, unread),
};

/** Each block only where the parser uses it: calls in the model's lines, results in the user's. */
const USER_BLOCK = byType({
	text: TEXT,
	image: MEDIA,
	document: MEDIA,
	tool_result: fields({ type: text, tool_use_id: filled, content: either(text, every(PART)), "is_error?": flag }),
});
const ASSISTANT_BLOCK = byType({
	text: TEXT,
	thinking: fields({ type: text, thinking: text, ...passed("signature") }),
	redacted_thinking: fields({ type: text, data: unread }),
	tool_use: (value) => fields({ type: text, id: filled, name: filled, input: object, ...passed("caller") })(value) &&
		isObject(value) && (EDIT_INPUT[value["name"] as string]?.(value["input"]) ?? true),
});

const content = (block: Shape): Shape => either(filled, every(block, 1));

const USER_MESSAGE = fields({ "role?": oneOf("user"), content: content(USER_BLOCK) });
const ASSISTANT_MESSAGE = fields({
	"role?": oneOf("assistant"),
	id: filled,
	model: text,
	content: content(ASSISTANT_BLOCK),
	// A reply that was cut off, refused or paused is not one of these.
	stop_reason: oneOf(null, "end_turn", "tool_use", "stop_sequence"),
	usage: fields({ input_tokens: num, output_tokens: num, cache_read_input_tokens: num, cache_creation_input_tokens: num }, unread),
	...passed("type stop_sequence container"),
	// Why the cache was missed says nothing about the run. Anything else in there might.
	"diagnostics?": either(nothing, fields({ "cache_miss_reason?": unread })),
	...quiet("stop_details context_management input_transformations safeguard_results"),
});

/** What every conversation line carries. */
const LINE = {
	type: text,
	uuid: filled,
	timestamp: time,
	"parentUuid?": either(text, nothing),
	"isSidechain?": flag,
	"agentId?": filled,
	"sessionId?": text,
	"version?": text,
	"entrypoint?": text,
	"cwd?": text,
	"gitBranch?": text,
	"userType?": text,
	"attributionSkill?": text,
	"attributionMcpServer?": text,
	"attributionMcpTool?": text,
	"attributionAgent?": text,
	...passed("attributionPlugin dataFlowOn entrypointInherited sessionKind session_id slug teamName toolLimits"),
};

const USER = fields({
	...LINE,
	message: USER_MESSAGE,
	"toolUseResult?": unread, // Judged against its call, in `fitsResult`.
	// A permission that was given is no news, and one that was refused is said. Any other answer is unknown.
	"permissionDecision?": either(fields({ decision: oneOf("accept") }, unread), says("denied", fields({ decision: oneOf("reject") }, unread))),
	// A call that was denied, refused or stopped, and what was advised instead. See `holdsDeniedCall`.
	"toolDenialKind?": says("denied"),
	"toolDenialUnanswered?": says("denied"),
	"toolDenialBeforeRun?": says("denied"),
	"toolRefusal?": says("denied"),
	"toolResultFileRefusal?": says("denied"),
	"toolResultRemedy?": says("denied"),
	"toolCallEnded?": says("denied"),
	"noCommandRan?": says("denied"),
	"hookFeedback?": says("hooks"),
	"toolResultScreened?": says("screened", flag),
	"interruptedByCancel?": says("aborted"),
	"interruptedBySystem?": says("aborted"),
	"interruptedMessageId?": says("aborted"),
	"isMeta?": flag,
	"isCompactSummary?": flag,
	"origin?": fields({ kind: filled }, unread),
	"permissionMode?": text,
	...passed(
		"bashEditDiff brief classifierBoundary classifierMetaLines clientPlatform commandAuthors executedInput fromConnector " +
		"holdsPersonsWords hookKinds hookText hookTextLead hostSaysNotTyped imagePasteIds " +
		"invokedSkill isVisibleInTranscriptOnly joinedNoticeLengths joinedNoticeOwn " +
		"joinedNoticeRunIds mayBeFromLink mayNotBeTyped mcpCallNotReadOnly mcpMeta mergedSendUuids notificationsRead " +
		"ownNote planContent pluginPrompt promptId promptRewritten promptSource queuePriority queueSkipAttachments " +
		"queueSkipSlashCommands queueTranscriptOnly refusalRetry refusedMessageId rowSource sandboxViolations sandboxed senderMarks " +
		"sentAtMs serverClassifierContext sourceToolAssistantUUID sourceToolUseID summarizedTurnPromptUuids textAuthors textNotTyped " +
		"toolEndsTurn toolResultForClaude " +
		"toolResultParts toolResultWriteKind turnAttributionKey turnCompanion turnOrigin " +
		"turnPosition turnPromptId wakeupSource wakeupText",
	),
});

const ASSISTANT = fields({
	...LINE,
	message: ASSISTANT_MESSAGE,
	"isApiErrorMessage?": oneOf(false),
	...passed(
		"advisorModel apiBlockIndex apiError apiErrorParams apiErrorStatus apiErrorType effort error errorDetails " +
		"failedResponseHadNoToolCall isAbortedMidStream madeBy monitorCallRenamed perTurnEffort promptCacheRequested " +
		"refusedMessageId refusingModel requestId requestRef requestSessionId requestedModel serverClassifierRequest " +
		"streamCutCause thinkingDisplay thinkingDurationMs toolInputStreamMs truncatedAfterOutput " +
		"wireIngestContext wireToolInputs",
	),
	"quotaLimits?": says("quota"),
	...quiet("supersedesUuids"),
	// What would become of a reply if it were cut, not that one was.
	...cannotTell("staysIfReplyIsCut"),
});

const system = (spec: Record<string, Shape>): Shape =>
	// A line marked as a warning or an error says that something went wrong.
	fields({ ...LINE, subtype: text, "level?": oneOf(null, "info", "notice", "suggestion"), ...passed("content isMeta logicalParentUuid"), ...spec });

const SYSTEM: Record<string, Shape> = {
	away_summary: system({}),
	compact_boundary: system({ compactMetadata: fields({ trigger: text, preTokens: num, "postTokens?": num }, unread) }),
	// A hook that stops the run is said in a stop_hook_summary; here nothing reads it.
	informational: system({ "preventContinuation?": oneOf(false), ...passed("promptHookNotice promptSubmitEnding tag") }),
	local_command: system(passed("commandRun contextUsage")),
	memory_saved: system(passed("verb writtenPaths")),
	microcompact_boundary: system(passed("microcompactMetadata")),
	stop_hook_summary: system({
		hookInfos: every(fields({ command: text }, unread)),
		hookErrors: list,
		preventedContinuation: flag,
		toolUseID: text,
		"stopReason?": oneOf(null, ""),
		...passed("failedHookErrorIndexes hasOutput hookAdditionalContext hookCount"),
	}),
	subagent_file_changes: system(passed("bashEditDiff")),
	turn_duration: system({ "pendingBackgroundAgentCount?": oneOf(0, null), ...passed("durationMs messageCount") }),
};

/** Bookkeeping lines the parser passes over. Their names are closed too, so a message that turns up
 * inside one does not go unnoticed. */
const aside = (names: string, spec: Record<string, Shape> = {}): Shape =>
	fields({ type: text, "uuid?": filled, "timestamp?": time, "sessionId?": text, ...passed(names), ...spec });

/** What is attached without being news of a failure. Hook errors, editor diagnostics and cut reads are not listed. */
const ATTACHED = oneOf(...(
	"agent_listing_delta async_hook_response auto_mode auto_mode_rules bash_output_audience_note batching_reminder_sent budget_usd " +
	"command_permissions compact_file_reference companion_intro credential_org critical_system_reminder date date_change " +
	"deferred_tools_delta deferred_tools_record directory edited_text_file environment file hook_additional_context hook_success " +
	"hook_system_message instructions invoked_skills mcp_instructions_delta model nested_memory output_style " +
	"output_style_instructions plan_mode prompt_render_point prompt_snapshot queued_command remote_session_change " +
	"sandbox_instructions session_context silent_turn_reminder skill_listing structured_output task_reminder todo_reminder " +
	"total_tokens_reminder"
).split(" "));

const HOOK_NEWS = oneOf("hook_blocking_error", "hook_non_blocking_error", "hook_cancelled", "async_hook_response");
const attached = (kind: Shape): Shape => (value) => isObject(value) && kind(value["type"]);

/** An attachment with no news of a failure, or one whose news is said on the screen. */
const ATTACHMENT = either(
	// `cutAtBoundary` is where a stored copy of the prompt is split.
	fields({ type: ATTACHED, "failedMcpServers?": says("servers", list), ...cannotTell("cutAtBoundary") }, unread),
	says("hooks", attached(HOOK_NEWS)),
	says("diagnostics", attached(oneOf("diagnostics"))),
);

/** One that always says which line it is and when. */
const timed = (names: string, spec: Record<string, Shape> = {}): Shape => aside(names, { uuid: filled, timestamp: time, ...spec });

const LINES: Record<string, Shape> = {
	user: USER,
	assistant: ASSISTANT,
	system: (value) => isObject(value) && typeof value["subtype"] === "string" &&
		Object.hasOwn(SYSTEM, value["subtype"]) && SYSTEM[value["subtype"]]!(value),
	"permission-mode": aside("", { permissionMode: filled }),
	mode: aside("", { mode: filled }),
	summary: aside("summary leafUuid"),
	"agent-name": aside("agentName"),
	"agent-setting": aside("agentSetting"),
	"ai-title": aside("aiTitle"),
	"api-request": aside("account agentId base cacheControl echoWireToolInputs id keep params querySource requestDigest shapeHash tail thread version"),
	"api-request-blob": aside("agentId hash message"),
	"api-request-route": aside("credential provider"),
	"api-request-shape": aside("agentId shape shapeHash version"),
	"artifact-autoreact-ledger": aside("accountUuid artifacts v"),
	"artifact-comment-monitor": aside("artifacts v"),
	"atis-latch": aside("atis"),
	attachment: timed(
		"agentId cwd dataFlowOn entrypoint entrypointInherited gitBranch isSidechain parentUuid rendered " +
		"renderedBesideToolResult renderedInHumanTurn renderedRole senderMarks sessionKind session_id slug toolLimits userType version",
		{ "attachment?": ATTACHMENT },
	),
	"bridge-session": aside("bridgeSessionId lastSequenceNum ownerAccountUuid ownerOrganizationUuid"),
	"call-started": aside("input lastRowUuid name promptUuid toolUseId"),
	"continued-in": aside(""),
	"cost-state": aside(
		"hasUnknownModelCost modelCallCostUSD modelUsage startTime totalAPIDuration totalAPIDurationWithoutRetries totalCostUSD " +
		"totalDuration totalLinesAdded totalLinesRemoved totalToolDuration",
	),
	"custom-title": aside("customTitle"),
	"data-flow-records": aside("agentId delta records snapshot v"),
	"derived-from": aside("sessions v"),
	"dev-mods": aside("folder"),
	"file-history-delta": aside("backup messageId snapshotMessageId trackingPath"),
	"file-history-snapshot": aside("isSnapshotUpdate messageId snapshot"),
	"fork-context-ref": aside("agentId contextLength parentLastUuid parentSessionId"),
	"frame-link": aside("artifactCount frameUrl path title"),
	"last-prompt": aside("cutUuid explicit lastPrompt leafUuid", quiet("rewound")),
	launched: aside("inputSha256"),
	"pr-link": aside("prNumber prRepository prUrl"),
	progress: timed("agentId cwd data entrypoint gitBranch isSidechain parentToolUseID parentUuid slug teamName toolUseID userType version"),
	"queue-operation": aside("commandUuid content deliveryId operation reason"),
	relocated: aside("relocatedCwd"),
	"session-owner": aside("accountUuid organizationUuid via"),
	started: aside("agentId key label phase"),
	"tools-used": aside("tools"),
	"worktree-state": aside("worktreeSession"),
};

const LINE_SHAPE = byType(LINES);

const holdsResult = (line: Record<string, unknown>): boolean => {
	const message = line["message"];
	return isObject(message) && Array.isArray(message["content"]) &&
		message["content"].some((block) => isObject(block) && block["type"] === "tool_result");
};

/** A denial is only said of a call that reads as failed. One that reads as gone well is not understood. */
const DENIAL = "toolDenialKind toolDenialUnanswered toolDenialBeforeRun toolRefusal toolResultFileRefusal toolResultRemedy toolCallEnded".split(" ");
const holdsDeniedCall = (line: Record<string, unknown>): boolean => {
	const decision = line["permissionDecision"];
	const denied = DENIAL.some((name) => line[name] !== undefined && !harmless(line[name])) ||
		(isObject(decision) && decision["decision"] === "reject");
	const message = line["message"];
	return denied && isObject(message) && Array.isArray(message["content"]) &&
		message["content"].some((block) => isObject(block) && block["type"] === "tool_result" && block["is_error"] !== true);
};

/** The words a line carries as a message, a queued command or a queued message. */
const saidIn = (line: Record<string, unknown>): string[] => {
	const message = line["message"], attachment = line["attachment"];
	const content = line["type"] === "user" && isObject(message) ? message["content"]
		: line["type"] === "attachment" && isObject(attachment) && attachment["type"] === "queued_command" ? attachment["prompt"]
		: line["type"] === "queue-operation" ? line["content"] : undefined;
	const parts = Array.isArray(content) ? content : [{ text: content }];
	return parts.flatMap((part) => (isObject(part) && typeof part["text"] === "string" ? [part["text"]] : []));
};

/** A background task that did not end well. Nothing shows that on the call that started it. */
const announcesFailure = (line: Record<string, unknown>): boolean => saidIn(line).some((words) =>
	words.startsWith("<task-notification>") && /<status>(?:failed|killed|stopped)<\/status>/.test(words.slice(0, 2_000)));

/** What Claude Code writes in the person's name when a turn is stopped. */
const STOPPED = /^\[Request interrupted/;
const saysStopped = (line: Record<string, unknown>): boolean =>
	line["type"] === "user" && saidIn(line).some((words) => STOPPED.test(words));

export function fitsClaudeLine(line: Record<string, unknown>): boolean {
	if (!LINE_SHAPE(line) || holdsDeniedCall(line) || announcesFailure(line)) return false;
	if (saysStopped(line)) note("aborted");
	const type = line["type"];
	if (type !== "user" && type !== "assistant" && type !== "system") return true;
	// A record of what a tool gave back is read through its result block. Without one it is read by nobody.
	if (type === "user" && Object.hasOwn(line, "toolUseResult") && !holdsResult(line)) return false;
	// A line that says whose it is also says what it follows.
	if (line["isSidechain"] !== undefined && !Object.hasOwn(line, "parentUuid")) return false;
	// A helper's line says both that it is one and which one.
	if ((line["agentId"] !== undefined) !== (line["isSidechain"] === true)) return false;
	// The main thread always writes down what a tool gave back; helpers' files leave it out.
	return !(type === "user" && line["isSidechain"] === false && !Object.hasOwn(line, "toolUseResult") && holdsResult(line));
}

const BASH_FIELDS = fields({
	interrupted: flag,
	stdout: text,
	stderr: text,
	"exitCode?": num,
	"staleReadFileStateHint?": text,
	// Still running when the line was written. How it ends is announced later: see `announcesFailure`.
	"assistantAutoBackgrounded?": says("background"),
	"backgroundCwdHint?": says("background"),
	"backgroundLimitMs?": says("background"),
	"backgroundOutputPath?": says("background"),
	"backgroundTaskId?": says("background", either(filled, nothing)),
	"backgroundedAfterJob?": says("background"),
	"backgroundedForAgentReport?": says("background"),
	"backgroundedToDeliverMessage?": says("background"),
	"mainAgentCapApplied?": says("background"),
	"timedOutAfterMs?": says("background"),
	"persistedOutputPath?": says("trimmed"),
	"persistedOutputSize?": says("trimmed"),
	// Claude Code's own reading of a nonzero code as no failure.
	"returnCodeInterpretation?": says("nonzero"),
	"exitMeaning?": says("nonzero"),
	// Not `hiddenRunFailure`: it reports a failure that nothing here reads.
	"ghRateLimitHint?": says("quota"),
	...passed("bashEditDiff dangerouslyDisableSandbox gitOperation isImage noOutputExpected savedMemories"),
});
/** A command that timed out and was not moved to the background was stopped, and does not say how. */
const BASH_RESULT: Shape = (value) => BASH_FIELDS(value) && isObject(value) &&
	(value["timedOutAfterMs"] === undefined || filled(value["backgroundTaskId"]));

const AGENT_FIELDS = fields({
	// Any other status is one this parser would show as a step that went well.
	status: oneOf("completed", "async_launched"),
	"success?": oneOf(true),
	agentId: filled,
	"isAsync?": flag,
	"resolvedModel?": text,
	"totalTokens?": num,
	"totalDurationMs?": num,
	"interrupted?": flag,
	"background?": says("background"),
	...quiet("result"),
	...passed(
		"adviceNotes agentType canContinueAgent canReadOutputFile commandName content description harnessNoteCount " +
		"harnessSectionHash harnessTailCount outputFile pageCounts prompt savedFilesNote toolStats toolsUsed " +
		"toolsUsedLine totalToolUseCount usage worktreeBranch worktreePath",
	),
});

/** A finished helper says what it cost; one that was only started says so. */
const AGENT_RESULT: Shape = (value) => {
	if (!isObject(value) || !AGENT_FIELDS(value)) return false;
	if (value["status"] === "async_launched") return value["isAsync"] === true;
	return value["status"] !== "completed" || value["isAsync"] === true ||
		(num(value["totalTokens"]) && num(value["totalDurationMs"]));
};

/** What else a result may say about its call, for the tools whose results differ too much to list.
 * One that reports a failure its call does not show is not understood. */
const otherResult = (failed: unknown, value: unknown): boolean => {
	if (!isObject(value)) return true;
	const ownFailure = value["success"] === false || value["status"] === "failed" || value["status"] === "error";
	// `statusChange` is a to-do item moving on its list.
	const shape = fields({ "interrupted?": flag, "staleReadFileStateHint?": text, ...cannotTell("statusChange") }, unread);
	return (failed === true || !ownFailure) && shape(value);
};

/** Whether the parser can use what a line says came back from `tool`. */
export function fitsResult(tool: "bash" | "agent" | "other", failed: unknown, result: unknown): boolean {
	if (result === undefined) return true;
	if (tool === "other") return otherResult(failed, result);
	// A call that failed leaves the error's words in place of the record.
	if (typeof result === "string") return failed === true;
	return (tool === "bash" ? BASH_RESULT : AGENT_RESULT)(result);
}
