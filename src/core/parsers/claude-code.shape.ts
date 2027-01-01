/**
 * What each Claude Code record may hold, and where. See `shape.ts`.
 *
 * The parser reads more leniently than this; a line that does not fit is still read, and counted as
 * skipped, so nothing is called clean over it.
 */

import { byType, either, every, fields, filled, flag, isObject, list, nothing, num, object, oneOf, passed, text, time, unread, type Shape } from "./shape.ts";

const TEXT = fields({ type: text, text, ...passed("citations") });
const MEDIA = fields({ type: text, source: object, ...passed("title context citations") });
const PART = byType({ text: TEXT, image: MEDIA, document: MEDIA, tool_reference: fields({ type: text, tool_name: text }) });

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
	tool_use: fields({ type: text, id: filled, name: filled, input: object, ...passed("caller") }),
});

const content = (block: Shape): Shape => either(filled, every(block, 1));

const USER_MESSAGE = fields({ "role?": oneOf("user"), content: content(USER_BLOCK) });
const ASSISTANT_MESSAGE = fields({
	"role?": oneOf("assistant"),
	id: filled,
	model: text,
	content: content(ASSISTANT_BLOCK),
	stop_reason: oneOf(null, "end_turn", "tool_use", "max_tokens", "stop_sequence", "refusal", "pause_turn", "model_context_window_exceeded"),
	usage: fields({ input_tokens: num, output_tokens: num, cache_read_input_tokens: num, cache_creation_input_tokens: num }, unread),
	...passed("type stop_sequence stop_details container context_management diagnostics input_transformations safeguard_results"),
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
	"isMeta?": flag,
	"isCompactSummary?": flag,
	"origin?": fields({ kind: filled }, unread),
	"permissionMode?": text,
	...passed(
		"bashEditDiff brief classifierBoundary classifierMetaLines clientPlatform commandAuthors executedInput fromConnector " +
		"holdsPersonsWords hookFeedback hookKinds hookText hookTextLead hostSaysNotTyped imagePasteIds interruptedByCancel " +
		"interruptedBySystem interruptedMessageId invokedSkill isVisibleInTranscriptOnly joinedNoticeLengths joinedNoticeOwn " +
		"joinedNoticeRunIds mayBeFromLink mayNotBeTyped mcpCallNotReadOnly mcpMeta mergedSendUuids noCommandRan notificationsRead " +
		"ownNote permissionDecision planContent pluginPrompt promptId promptRewritten promptSource queuePriority queueSkipAttachments " +
		"queueSkipSlashCommands queueTranscriptOnly refusalRetry refusedMessageId rowSource sandboxViolations sandboxed senderMarks " +
		"sentAtMs serverClassifierContext sourceToolAssistantUUID sourceToolUseID summarizedTurnPromptUuids textAuthors textNotTyped " +
		"toolCallEnded toolDenialKind toolDenialUnanswered toolEndsTurn toolRefusal toolResultFileRefusal toolResultForClaude " +
		"toolResultParts toolResultRemedy toolResultScreened toolResultWriteKind turnAttributionKey turnCompanion turnOrigin " +
		"turnPosition turnPromptId wakeupSource wakeupText",
	),
});

const ASSISTANT = fields({
	...LINE,
	message: ASSISTANT_MESSAGE,
	"isApiErrorMessage?": flag,
	...passed(
		"advisorModel apiBlockIndex apiError apiErrorParams apiErrorStatus apiErrorType effort error errorDetails " +
		"failedResponseHadNoToolCall isAbortedMidStream madeBy monitorCallRenamed perTurnEffort promptCacheRequested quotaLimits " +
		"refusedMessageId refusingModel requestId requestRef requestSessionId requestedModel serverClassifierRequest " +
		"staysIfReplyIsCut streamCutCause supersedesUuids thinkingDisplay thinkingDurationMs toolInputStreamMs truncatedAfterOutput " +
		"wireIngestContext wireToolInputs",
	),
});

const system = (spec: Record<string, Shape>): Shape =>
	fields({ ...LINE, subtype: text, ...passed("content level isMeta logicalParentUuid"), ...spec });

const REFUSAL = passed(
	"apiRefusalCategory apiRefusalCyberVerification apiRefusalExplanation direction fallbackModel originalModel " +
	"refusedUserMessageUuid requestId retractedMessageUuids scope trigger",
);

const SYSTEM: Record<string, Shape> = {
	api_error: system({ "retryInMs?": num, ...passed("cause error maxRetries retryAttempt source") }),
	away_summary: system({}),
	compact_boundary: system({ compactMetadata: fields({ trigger: text, preTokens: num, "postTokens?": num }, unread) }),
	// A hook that stops the run is said in a stop_hook_summary; here nothing reads it.
	informational: system({ "preventContinuation?": oneOf(false), ...passed("promptHookNotice promptSubmitEnding tag") }),
	local_command: system(passed("commandRun contextUsage")),
	memory_saved: system(passed("verb writtenPaths")),
	microcompact_boundary: system(passed("microcompactMetadata")),
	model_refusal_fallback: system(REFUSAL),
	model_refusal_no_fallback: system(REFUSAL),
	stop_hook_summary: system({
		hookInfos: every(fields({ command: text }, unread)),
		hookErrors: list,
		preventedContinuation: flag,
		toolUseID: text,
		...passed("failedHookErrorIndexes hasOutput hookAdditionalContext hookCount stopReason"),
	}),
	subagent_file_changes: system(passed("bashEditDiff")),
	turn_duration: system(passed("durationMs messageCount pendingBackgroundAgentCount")),
};

/** Bookkeeping lines the parser passes over. Their names are closed too, so a message that turns up
 * inside one does not go unnoticed. */
const aside = (names: string, spec: Record<string, Shape> = {}): Shape =>
	fields({ type: text, "uuid?": filled, "timestamp?": time, "sessionId?": text, ...passed(names), ...spec });

/** One that always says which line it is and when. */
const timed = (names: string): Shape => aside(names, { uuid: filled, timestamp: time });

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
		"agentId attachment cwd dataFlowOn entrypoint entrypointInherited gitBranch isSidechain parentUuid rendered " +
		"renderedBesideToolResult renderedInHumanTurn renderedRole senderMarks sessionKind session_id slug toolLimits userType version",
	),
	"bridge-session": aside("bridgeSessionId lastSequenceNum ownerAccountUuid ownerOrganizationUuid"),
	"call-started": aside("input lastRowUuid name promptUuid toolUseId"),
	"continued-in": aside(""),
	"cost-state": aside(
		"hasUnknownModelCost modelCallCostUSD modelUsage startTime totalAPIDuration totalAPIDurationWithoutRetries totalCostUSD " +
		"totalDuration totalLinesAdded totalLinesRemoved totalToolDuration",
	),
	"custom-title": aside("customTitle"),
	"data-flow-incomplete": aside("agentId codes v"),
	"data-flow-records": aside("agentId delta records snapshot v"),
	"derived-from": aside("sessions v"),
	"dev-mods": aside("folder"),
	"file-history-delta": aside("backup messageId snapshotMessageId trackingPath"),
	"file-history-snapshot": aside("isSnapshotUpdate messageId snapshot"),
	"fork-context-ref": aside("agentId contextLength parentLastUuid parentSessionId"),
	"frame-link": aside("artifactCount frameUrl path title"),
	"last-prompt": aside("cutUuid explicit lastPrompt leafUuid rewound"),
	launched: aside("inputSha256"),
	"pr-link": aside("prNumber prRepository prUrl"),
	progress: timed("agentId cwd data entrypoint gitBranch isSidechain parentToolUseID parentUuid slug teamName toolUseID userType version"),
	"queue-operation": aside("commandUuid content deliveryId operation reason"),
	relocated: aside("relocatedCwd"),
	result: aside("agentId foreignArtifactContent key remoteControlDeviceReport result toolsUsed"),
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

export function fitsClaudeLine(line: Record<string, unknown>): boolean {
	if (!LINE_SHAPE(line)) return false;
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

const BASH_RESULT = fields({
	interrupted: flag,
	stdout: text,
	stderr: text,
	"exitCode?": num,
	"staleReadFileStateHint?": text,
	// Not `hiddenRunFailure`: it reports a failure that nothing here reads.
	...passed(
		"assistantAutoBackgrounded backgroundCwdHint backgroundLimitMs backgroundOutputPath backgroundTaskId backgroundedAfterJob " +
		"backgroundedForAgentReport backgroundedToDeliverMessage bashEditDiff dangerouslyDisableSandbox exitMeaning ghRateLimitHint " +
		"gitOperation isImage mainAgentCapApplied noOutputExpected persistedOutputPath persistedOutputSize returnCodeInterpretation " +
		"savedMemories timedOutAfterMs",
	),
});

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
	...passed(
		"adviceNotes agentType background canContinueAgent canReadOutputFile commandName content description harnessNoteCount " +
		"harnessSectionHash harnessTailCount outputFile pageCounts prompt result savedFilesNote toolStats toolsUsed " +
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
	return (failed === true || !ownFailure) && fields({ "interrupted?": flag, "staleReadFileStateHint?": text }, unread)(value);
};

/** Whether the parser can use what a line says came back from `tool`. */
export function fitsResult(tool: "bash" | "agent" | "other", failed: unknown, result: unknown): boolean {
	if (result === undefined) return true;
	if (tool === "other") return otherResult(failed, result);
	// A call that failed leaves the error's words in place of the record.
	if (typeof result === "string") return failed === true;
	return (tool === "bash" ? BASH_RESULT : AGENT_RESULT)(result);
}
