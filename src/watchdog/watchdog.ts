/**
 * One watchdog tick: scan -> parse -> detect -> policy -> dedupe -> post.
 *
 * Re-reads each active transcript under one aggregate byte ceiling. Files that
 * fit are parsed whole. A larger append-only JSONL transcript is parsed from a
 * stable, newline-aligned recent window so a long-lived session cannot turn
 * into a permanent coverage outage merely by growing past the ceiling.
 */

import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";

import { readWhole as everyLineRead } from "../core/integrity.ts";
import { detect } from "../core/detect/engine.ts";
import { parseClaudeCodeTranscript } from "../core/parsers/claude-code.ts";
import { parseCodexTranscript } from "../core/parsers/codex.ts";
import type { Finding } from "../core/detect/types.ts";
import type { Trace } from "../core/types.ts";
import { buildEvent, liveVerdict, withEventId } from "./policy.ts";
import { TickProgress } from "./progress.ts";
import { scanSessions } from "./scan.ts";
import { afterOffer, holdAlert, MAX_SUMMARY_DOUBTS, refreshHeldBack, summaryEvent, summaryIsDue } from "./summary.ts";
import { acquireTickLock } from "./tick-lock.ts";
import { eventStatus, isTerminalFailure, postEvent, undelivered, type PostResult } from "./sink.ts";
import {
	cancelRetry,
	canSkip,
	dropPendingPayload,
	dropRetry,
	findingKey,
	hasAlerted,
	loadState,
	markAlerted,
	markProcessed,
	MAX_RETAINED_PAYLOAD_BYTES,
	MAX_RETRIES,
	pendingPayloadFor,
	pendingPayloadError,
	planRetry,
	pruneState,
	resumeRetry,
	retainPendingPayload,
	retainedPayloadStats,
	retryWaits,
	saveState,
	STATE_MAX_AGE_MS,
} from "./state.ts";
import type {
	NotificationEvent,
	SessionFile,
	TickReport,
	WatchdogConfig,
} from "./types.ts";

const BUDGET_KEY = "transcript_budget_exceeded@critical";

/** Outside the scan, in one round. A slow adapter must not hold up the heartbeat. */
const MAX_LATE_OFFERS = 5;

class TranscriptBudgetError extends Error {}

// Public callers may request ticks concurrently even though the CLI loop is
// sequential. Serialize stateful ticks per state file so a later completion
// cannot publish an older loadState snapshot over newer session outcomes.
const activeTicks = new Map<string, Promise<void>>();

export function boundedReadSnapshotIsValid(
	before: { dev: number; ino: number; size: number; mtimeMs: number },
	after: { dev: number; ino: number; size: number; mtimeMs: number },
	consumed: number,
	startOffset = 0,
): boolean {
	return (
		before.dev === after.dev &&
		before.ino === after.ino &&
		after.size >= before.size &&
		startOffset + consumed === before.size &&
		(after.size > before.size || after.mtimeMs === before.mtimeMs)
	);
}

interface BoundedRead {
	text: string;
	readBytes: number;
	windowed: boolean;
	/** mtime observed after the read; later than discovery if it grew meanwhile. */
	mtimeMs: number;
}

function readBounded(path: string, byteBudget: number): BoundedRead {
	const fd = openSync(path, "r");
	try {
		const before = fstatSync(fd);
		if (!before.isFile() || byteBudget < 1)
			throw new TranscriptBudgetError("transcript has no readable byte budget");
		const snapshotSize = Math.min(before.size, byteBudget);
		const startOffset = before.size - snapshotSize;
		const chunks: Buffer[] = [];
		let consumed = 0;
		const buffer = Buffer.allocUnsafe(
			Math.max(1, Math.min(64 * 1024, snapshotSize)),
		);
		while (consumed < snapshotSize) {
			const read = readSync(
				fd,
				buffer,
				0,
				Math.min(buffer.length, snapshotSize - consumed),
				startOffset + consumed,
			);
			if (read === 0)
				throw new TranscriptBudgetError("transcript truncated during bounded read");
			consumed += read;
			chunks.push(Buffer.from(buffer.subarray(0, read)));
		}
		const after = fstatSync(fd);
		// Session transcripts are append-only. Accept a stable prefix when the
		// same inode grew while it was being read; the next tick will inspect
		// the appended bytes. Replacement, truncation, or same-size mutation
		// still fails closed.
		if (!boundedReadSnapshotIsValid(before, after, consumed, startOffset))
			throw new TranscriptBudgetError("transcript changed during bounded read");

		let bytes = Buffer.concat(chunks);
		if (startOffset > 0) {
			const prior = Buffer.allocUnsafe(1);
			const priorRead = readSync(fd, prior, 0, 1, startOffset - 1);
			if (priorRead !== 1)
				throw new TranscriptBudgetError(
					"transcript window boundary could not be verified",
				);
			if (prior[0] !== 0x0a) {
				const firstNewline = bytes.indexOf(0x0a);
				if (firstNewline < 0)
					throw new TranscriptBudgetError(
						"transcript window contains no complete JSONL event",
					);
				bytes = bytes.subarray(firstNewline + 1);
			}
			if (bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) {
				const lastNewline = bytes.lastIndexOf(0x0a);
				if (lastNewline < 0)
					throw new TranscriptBudgetError(
						"transcript window contains no complete JSONL event",
					);
				bytes = bytes.subarray(0, lastNewline + 1);
			}
			if (bytes.length === 0)
				throw new TranscriptBudgetError(
					"transcript window contains no complete JSONL event",
				);
		}
		return {
			text: bytes.toString("utf8"),
			readBytes: snapshotSize,
			windowed: startOffset > 0,
			mtimeMs: after.mtimeMs,
		};
	} finally {
		closeSync(fd);
	}
}

function parseSession(
	session: SessionFile,
	maxBytes: number,
): { trace: Trace; windowed: boolean; mtimeMs: number } {
	let remaining = maxBytes;
	let pathsRemaining = 1 + session.subagentPaths.length;
	let windowed = false;
	let mtimeMs = session.mtimeMs;
	const read = (path: string): string => {
		const allocation = Math.floor(remaining / pathsRemaining);
		if (allocation < 1)
			throw new TranscriptBudgetError(
				"aggregate transcript components exceed the byte budget",
			);
		const result = readBounded(path, allocation);
		remaining -= result.readBytes;
		pathsRemaining -= 1;
		windowed ||= result.windowed;
		mtimeMs = Math.max(mtimeMs, result.mtimeMs);
		return result.text;
	};
	if (session.harness === "codex")
		return { trace: parseCodexTranscript(read(session.path)), windowed, mtimeMs };
	// Read the smallest components first: each takes only what it needs from an
	// even share, so the unused remainder flows to the larger ones and a session
	// whose components fit the ceiling together is parsed whole.
	const paths = [session.path, ...session.subagentPaths];
	const sizeOf = (path: string): number => {
		try {
			return statSync(path).size;
		} catch {
			return Number.POSITIVE_INFINITY; // let readBounded report the failure
		}
	};
	const sizes = new Map(paths.map(path => [path, sizeOf(path)]));
	const texts = new Map<string, string>();
	for (const path of [...paths].sort((a, b) => (sizes.get(a) ?? 0) - (sizes.get(b) ?? 0)))
		texts.set(path, read(path));
	return {
		trace: parseClaudeCodeTranscript(
			texts.get(session.path) ?? "",
			session.subagentPaths.map(path => texts.get(path) ?? ""),
		),
		windowed,
		mtimeMs,
	};
}

function oversizeEvent(session: SessionFile, limit: number): NotificationEvent {
	return withEventId(session.path, BUDGET_KEY, {
		source: session.harness === "codex" ? "codex" : "cc",
		level: "urgent",
		title: "Watchdog: transcript window could not be verified",
		body: `The active transcript did not expose a stable, complete JSONL window within the ${limit}-byte watchdog ceiling. Detection is fail-closed until a verifiable event boundary is available. Transcript: ${session.path}`,
		session_label: basename(session.path),
		intent: "needs_attention",
		context: {
			detector: "transcript_budget_exceeded",
			severity: "critical",
			harness: session.harness,
			transcript_path: session.path,
			max_session_bytes: limit,
		},
	});
}

export async function tick(
	config: WatchdogConfig,
	nowMs: number,
): Promise<TickReport> {
	const statePath = resolve(config.statePath);
	const progress = new TickProgress();
	const previous = activeTicks.get(statePath);
	let release!: () => void;
	const turn = new Promise<void>((resolveTurn) => { release = resolveTurn; });
	activeTicks.set(statePath, turn);
	let releaseFilesystemLock: (() => void) | undefined;
	let report: TickReport | undefined;
	let failure: Error | undefined;
	try {
		await previous;
		if (!config.dryRun) releaseFilesystemLock = acquireTickLock(statePath);
		report = await tickWithProgress(config, nowMs, progress);
	} catch (error) {
		failure = progress.failure(error);
	} finally {
		try {
			releaseFilesystemLock?.();
		} catch (error) {
			if (failure) {
				console.error("watchdog: state lock release also failed after tick failure; inspect the retained lock");
			} else {
				failure = progress.failure(error);
			}
		} finally {
			release();
			if (activeTicks.get(statePath) === turn) activeTicks.delete(statePath);
		}
	}
	if (failure) throw failure;
	if (!report) throw new Error("watchdog tick completed without a report");
	return { ...report, progress: progress.snapshot() };
}

async function tickWithProgress(
	config: WatchdogConfig,
	nowMs: number,
	progress: TickProgress,
): Promise<TickReport> {
	const report: TickReport = {
		discoveryDiagnostics: [],
		scannedSessions: 0,
		windowedSessions: 0,
		skippedOversize: 0,
		skippedUnchanged: 0,
		parseFailures: 0,
		partlyReadSessions: 0,
		findings: 0,
		alertsPosted: 0,
		alertsDeduped: 0,
		alertsHeld: 0,
		postFailures: 0,
		terminalFailures: 0,
		retainedPayloads: 0,
		retainedPayloadBytes: 0,
		retentionCapReached: false,
		acceptedEventIds: [],
	};
	let dirty = false;

	const cutoffMs = nowMs - config.windowMinutes * 60 * 1000;
	const scan = scanSessions(
		config.claudeProjectsDir,
		config.codexSessionsDir,
		cutoffMs,
	);
	const sessions = scan.sessions;
	report.discoveryDiagnostics = scan.diagnostics;
	if (scan.missingRoots) report.missingRoots = scan.missingRoots;
	const state = loadState(config.statePath);
	const sessionsByPath = new Map(sessions.map(session => [session.path, session]));
	// Missing observations (including parse failures) cannot prove resolution.
	const observedKeys = new Map<string, Map<string, Finding> | undefined>();
	/** Sessions read from their first line to their last, with every sidechain, and no line skipped. */
	const readWhole = new Set<string>();
	/** Sessions in which a tool call was seen. That disproves a silent stall, however much else was skipped. */
	const calledTool = new Set<string>();
	const readInPart = new Set<string>();
	/** The time of a finding's last step, for critical ones only. */
	const lastStepMs = new Map<Finding, number>();
	const observe = (session: SessionFile, trace: Trace, findings: Finding[], windowed: boolean): void => {
		for (const finding of findings) {
			if (finding.severity !== "critical") continue;
			const own = new Set(finding.step_ids);
			lastStepMs.set(finding, trace.steps.reduce((last, step) =>
				own.has(step.step_id) ? Math.max(last, Date.parse(step.ended_at ?? step.started_at) || 0) : last, 0));
		}
		observedKeys.set(session.path, new Map(findings.map(finding => [findingKey(finding), finding])));
		if (trace.steps.some((step) => step.kind === "tool_call")) calledTool.add(session.path);
		if (!windowed && !session.incomplete && !session.olderSidechains && everyLineRead(trace)) readWhole.add(session.path);
		else readInPart.add(session.path);
		// Counted once, whether the scan read it or a late retry did.
		report.partlyReadSessions = readInPart.size;
	};
	/** Only a reading that would have shown the finding proves that it is gone. */
	const isGone = (session: SessionFile, key: string): boolean => {
		const keys = observedKeys.get(session.path);
		if (!keys || keys.has(key)) return false;
		if (key.startsWith("silent_stall@") && calledTool.has(session.path)) return true;
		return readWhole.has(session.path) || (key === BUDGET_KEY && !session.incomplete && !session.olderSidechains);
	};
	const cancelPlan = (path: string, key: string, reason: string): void => {
		cancelRetry(state, path, key);
		dirty = true;
		console.error(`watchdog: ${key} was not delivered and is not offered again: ${reason}`);
	};
	/** Keeps what the summary needs, before the alert's text is dropped. */
	const hold = (path: string, key: string, reason: Parameters<typeof holdAlert>[3]): void => {
		const payload = pendingPayloadFor(state, path, key);
		if (payload === undefined) return;
		state.heldBack = holdAlert(state.heldBack, payload, { path, key }, reason, nowMs);
		console.log(`watchdog: ${key} waits for the summary (${reason}): ${path}`);
	};
	/** One event for everything that was held back, when it is due. */
	const offerSummary = async (): Promise<void> => {
		if (config.dryRun || !state.heldBack) return;
		// A missing file proves nothing when this round's scan could not list everything.
		const complete = !scan.missingRoots && scan.diagnostics.length === 0;
		const before = state.heldBack;
		const held = refreshHeldBack(before, ({ path, key }) => {
			const session = sessionsByPath.get(path);
			return session ? isGone(session, key) : complete && !existsSync(path);
		}, nowMs);
		const removed = before.alerts.length - (held?.alerts.length ?? 0);
		if (removed > 0) {
			dirty = true;
			console.log(`watchdog: ${removed} alert(s) left the summary: the finding is gone or too old`);
		}
		state.heldBack = held;
		if (!held || !summaryIsDue(held, nowMs)) return;
		dirty = true;
		if (held.doubts >= MAX_SUMMARY_DOUBTS) { // the last offer was cut off
			state.heldBack = undefined;
			console.error(`watchdog: the summary of ${held.alerts.length} alert(s) may not have been shown and is not offered again`);
			return;
		}
		const event = JSON.stringify(summaryEvent(held, nowMs));
		const sent = state.heldBack = { ...held, doubts: held.doubts + 1 };
		progress.publish(() => saveState(config.statePath, state)); // before sending, so that a crash counts as a doubt
		const result = await progress.request(() => postEvent(config.localAdapterPath, event, config.localReceiptStore));
		const { left, words } = afterOffer(sent, result, nowMs);
		state.heldBack = left;
		if (result.ok && result.eventId) {
			report.alertsPosted += 1;
			report.acceptedEventIds.push(result.eventId);
		} else {
			report.postFailures += 1;
		}
		console.log(`watchdog: the summary of ${sent.alerts.length} alert(s) ${words}`);
		if (left) return;
		for (const alert of sent.alerts)
			console.log(`watchdog: in the summary: ${alert.key} at ${new Date(alert.atMs).toISOString()}: ${alert.path}`);
	};
	const statusResults = new Map<string, PostResult>();
	/** False when the alert stays open. Only the answer to an offer plans the next one, a lookup never does. */
	const applyOutcome = (path: string, key: string, result: PostResult, offered = true): boolean => {
		if (result.ok && result.eventId) {
			const payload = pendingPayloadFor(state, path, key);
			if (payload) {
				const event = JSON.parse(payload) as NotificationEvent;
				console.log(`watchdog: handled ${event.level} '${event.title}' (state=${result.state})`);
			}
			// A lookup only reads an old answer: what an earlier version settled is never sent later.
			if (offered && result.state === "suppressed_quiet_hours") hold(path, key, "quiet hours");
			if (offered && result.state === "suppressed_hourly_cap") hold(path, key, "hourly cap");
			markAlerted(state, path, key, nowMs);
			dirty = true;
			report.alertsPosted += 1;
			report.acceptedEventIds.push(result.eventId);
			return true;
		}
		const outcome = offered ? undelivered(result) : undefined;
		const retry = outcome && planRetry(state, path, key, outcome, nowMs, result.stored);
		if (retry) {
			dirty = true;
			console.error(`watchdog: ${key} ${outcome === "failed" ? "was not shown" : "may not have been shown"}; next offer in ${Math.round((retry.nextMs - nowMs) / 60_000)} min${result.stored ? ", the adapter tried nothing this time" : outcome === "failed" ? ` (${retry.attempts} of at most ${MAX_RETRIES})` : ", at most once more after an unknown answer"}`);
			return false;
		}
		if (isTerminalFailure(result)) {
			console.error(
				`watchdog: TERMINAL notification failure for ${key} (state=${result.state ?? "changed_payload_rejection"}, exit=${result.status ?? "no-response"}): ${result.error ?? ""}; will not retry`,
			);
			// Without a plan an older version made the first offer. After an unknown answer it may have been shown.
			if (outcome === "failed" && state.sessions[path]?.retries?.[key]?.unknown === false) hold(path, key, "undelivered");
			markAlerted(state, path, key, nowMs);
			dirty = true;
			report.terminalFailures += 1;
			return true;
		}
		return false;
	};
	const keysFor = (session: SessionFile): Map<string, Finding> | undefined => {
		if (!observedKeys.has(session.path)) {
			try {
				const { trace, windowed } = parseSession(session, config.maxSessionBytes);
				observe(session, trace, detect(trace), windowed);
			} catch {
				// A coverage/budget failure cannot prove an older finding disappeared.
				observedKeys.set(session.path, undefined);
			}
		}
		return observedKeys.get(session.path);
	};
	const evictObsoletePayloads = async (weeklyOnly: boolean): Promise<void> => {
		if (config.dryRun) return; // even status may create the adapter's store
		for (const [path, entry] of Object.entries(state.sessions)) {
			if (weeklyOnly && nowMs - entry.updatedMs <= STATE_MAX_AGE_MS) continue;
			for (const key of Object.keys(entry.pendingPayloads ?? {})) {
				const session = sessionsByPath.get(path);
				if (session) {
					const keys = keysFor(session);
					if (keys === undefined || keys.has(key)) continue;
				}
				// Retained bytes carry the ID they were (or may have been) sent under.
				const retained = pendingPayloadFor(state, path, key);
				if (retained === undefined) continue;
				const id = (JSON.parse(retained) as NotificationEvent).event_id!;
				let result = statusResults.get(id);
				if (!result) {
					result = await progress.request(() => eventStatus(config.localAdapterPath, id, config.localReceiptStore), "status");
					statusResults.set(id, result);
				}
				if (result.status === 0 && result.eventId === id && result.state === "not_found") {
					dropPendingPayload(state, path, key);
					dirty = true;
				} else if (result.status !== 0 || result.eventId !== id || !applyOutcome(path, key, result, false)) {
					console.error(`watchdog: retained ${key}; status unresolved (state=${result.state ?? "no-response"}, exit=${result.status ?? "no-response"}): ${result.error ?? ""}`);
				}
			}
		}
	};
	let capEvictionAttempted = false;
	const reportRetentionCap = (): void => {
		if (report.retentionCapReached) return;
		report.retentionCapReached = true;
		const stats = retainedPayloadStats(state);
		console.error(`watchdog: retention cap reached (${stats.retainedPayloads} payloads, ${stats.retainedPayloadBytes} bytes); operator action required; new sends blocked`);
	};
	const postPending = async (
		path: string, key: string, createEvent: () => NotificationEvent,
	): Promise<PostResult> => {
		const payload = pendingPayloadFor(state, path, key) ??
			JSON.stringify(createEvent());
		let error = pendingPayloadError(state, path, key, payload);
		if (error === "retention cap reached" && !capEvictionAttempted) {
			capEvictionAttempted = true;
			await evictObsoletePayloads(false);
			error = pendingPayloadError(state, path, key, payload);
		}
		if (error) {
			if (error === "retention cap reached") reportRetentionCap();
			return { ok: false, error };
		}
		retainPendingPayload(state, path, key, payload, nowMs);
		// Save BEFORE sending: a lost receipt, crash, or failed acknowledgement
		// write must leave the exact first payload available to the next tick.
		// If this write fails, do not invoke the adapter.
		progress.publish(() => saveState(config.statePath, state));
		return progress.request(() => postEvent(config.localAdapterPath, payload, config.localReceiptStore));
	};

	/**
	 * A session leaves the scan half an hour after its last write, often before a retry is due. It may have
	 * changed since it was last read, or be deleted, so a due alert is checked against the files first.
	 * The same goes for a scanned session whose older sidechains the scan left out.
	 */
	const offerOutsideScan = async (): Promise<void> => {
		if (config.dryRun) return;
		// A folder that is missing as a whole, such as one on an unmounted disk, says nothing about its sessions.
		const present = [config.claudeProjectsDir, config.codexSessionsDir].filter(root => existsSync(root)).map(root => join(root) + sep);
		let left = MAX_LATE_OFFERS;
		let wide: { sessions: Map<string, SessionFile>; complete: boolean } | undefined;
		for (const [path, entry] of Object.entries(state.sessions)) {
			const scanned = sessionsByPath.get(path);
			const seen = observedKeys.get(path);
			// The scan itself knows whether the finding still stands, unless it left out sidechains.
			if (scanned && (!scanned.olderSidechains || (observedKeys.has(path) && !seen))) continue;
			let reread = scanned !== undefined;
			for (const [key, retry] of Object.entries(entry.retries ?? {})) {
				if (retry.gone || seen?.has(key) || retryWaits(state, path, key, nowMs)) continue;
				if (left === 0) return; // the others stay due for the next round
				if (!wide) {
					const found = scanSessions(config.claudeProjectsDir, config.codexSessionsDir, nowMs - STATE_MAX_AGE_MS);
					wide = { sessions: new Map(found.sessions.map(session => [session.path, session])), complete: found.diagnostics.length === 0 };
				}
				const session = wide.sessions.get(path);
				if (!session && wide.complete && present.some(root => path.startsWith(root))) {
					cancelPlan(path, key, "the session is no longer there");
					continue;
				}
				if (reread) observedKeys.delete(path);
				reread = false;
				const findings = session && keysFor(session);
				const raised = [...findings?.values() ?? []].find(({ id, severity }) => severity === "critical" && key !== `${id}@critical` && key.startsWith(`${id}@`));
				// An older loop, such as a helper's, may stand there at a higher severity. Only one that went on after the first offer is this alert's.
				const worse = raised && (lastStepMs.get(raised) ?? 0) > (retry.sinceMs ?? Infinity) ? raised : undefined;
				const offerKey = worse ? findingKey(worse) : key;
				if (worse && (hasAlerted(state, path, offerKey) || entry.retries?.[offerKey])) {
					resumeRetry(state, path, offerKey);
					cancelPlan(path, key, "it got worse and has an alert of its own");
					continue;
				}
				const finding = findings?.get(offerKey);
				if (session && !raised && isGone(session, key)) {
					cancelPlan(path, key, "the session no longer shows it");
					continue;
				}
				// A silent stall says something is absent. It is only offered again by a complete reading, made now,
				// that still shows it; without one the payload waits.
				if (key.startsWith("silent_stall@") && !(finding && readWhole.has(path))) continue;
				if (session && finding && liveVerdict(finding, nowMs - session.mtimeMs, config.stallQuietSeconds * 1000) !== "alert") continue;
				left -= 1;
				const payload = pendingPayloadFor(state, path, key)!;
				const result = await postPending(path, offerKey, () => session && worse ? buildEvent(worse, session, undefined) : JSON.parse(payload) as NotificationEvent);
				// Without room for the new alert the old one stays due.
				if (worse && pendingPayloadFor(state, path, offerKey) !== undefined) cancelPlan(path, key, "it got worse and has an alert of its own");
				else if (worse) {
					report.postFailures += 1;
					left += 1; // nothing was sent
					continue;
				}
				if (!applyOutcome(path, offerKey, result)) {
					report.postFailures += 1;
					console.error(`watchdog: post failed (${result.status ?? "no-response"}): ${result.error ?? ""}`);
					if (undelivered(result)) continue;
					// A broken adapter gives no usable answer. It gets the same pauses and the same limit.
					dirty = true;
					if (!planRetry(state, path, offerKey, "failed", nowMs)) {
						if (state.sessions[path]?.retries?.[offerKey]?.unknown === false) hold(path, offerKey, "undelivered");
						dropRetry(state, path, offerKey);
						console.error(`watchdog: ${offerKey} was not delivered and is not offered again: the adapter gave no usable answer`);
					}
					return; // asking it again in this round would only take time
				}
			}
		}
	};

	for (const session of sessions) {
		// Idle sessions linger in the mtime window for many ticks; skip the
		// re-parse when nothing changed AND the last pass left nothing pending
		// (a held silent_stall waiting out quiescence, or a failed post).
		// An incomplete discovery cannot vouch for an unchanged session: its
		// unlisted sidechains may be older than the cached mtime.
		if (!session.incomplete && canSkip(state, session.path, session.mtimeMs)) {
			report.skippedUnchanged += 1;
			continue;
		}
		report.scannedSessions += 1;
		// Record the retry requirement before parsing, so a read failure that
		// exits early cannot leave an earlier "done" entry in place.
		if (session.incomplete)
			dirty = markProcessed(state, session.path, session.mtimeMs, true, nowMs) || dirty;

		let trace: Trace;
		let windowed: boolean;
		let observedMtimeMs: number;
		try {
			const parsed = parseSession(session, config.maxSessionBytes);
			trace = parsed.trace;
			windowed = parsed.windowed;
			observedMtimeMs = parsed.mtimeMs;
			if (parsed.windowed) report.windowedSessions += 1;
		} catch (err) {
			if (err instanceof TranscriptBudgetError) {
				observedKeys.set(session.path, undefined);
				report.skippedOversize += 1;
				const key = BUDGET_KEY;
				if (!config.dryRun && resumeRetry(state, session.path, key)) dirty = true;
				if (!hasAlerted(state, session.path, key)) {
					if (config.dryRun) {
						if (pendingPayloadFor(state, session.path, key) !== undefined) {
							console.log(`watchdog[dry-run]: live attempt pending for ${key}; left untouched`);
							// Coverage checks stay pending below, including this live payload.
						} else {
							const event = oversizeEvent(session, config.maxSessionBytes);
							console.log(`watchdog[dry-run]: ${event.level} ${event.title}`);
							markAlerted(state, session.path, key, nowMs);
							dirty = true;
							report.alertsPosted += 1;
						}
					} else if (retryWaits(state, session.path, key, nowMs)) {
						report.alertsHeld += 1;
					} else {
						const result = await postPending(
							session.path, key, () => oversizeEvent(session, config.maxSessionBytes),
						);
						if (!applyOutcome(session.path, key, result)) {
							report.postFailures += 1;
							console.error(
								`watchdog: post failed (${result.status ?? "no-response"}): ${result.error ?? ""}`,
							);
						}
					}
				} else {
					report.alertsDeduped += 1;
				}
				// Keep retrying coverage checks even once the budget alert is handled.
				dirty = markProcessed(state, session.path, session.mtimeMs, true, nowMs) || dirty;
				continue;
			}
			observedKeys.set(session.path, undefined);
			if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
				// Removed between discovery and parse: an expected absence, not a
				// coverage failure. Nothing is cached, so a reappearance is re-read.
				console.log(`watchdog: transcript removed before parse: ${session.path}`);
				continue;
			}
			report.parseFailures += 1;
			console.error(
				`watchdog: parse failed for ${session.path}: ${String(err)}`,
			);
			continue;
		}

		const findings = detect(trace);
		observe(session, trace, findings, windowed);
		for (const [key, retry] of Object.entries(config.dryRun ? {} : state.sessions[session.path]?.retries ?? {})) {
			if (!retry.gone && isGone(session, key)) cancelPlan(session.path, key, "the session no longer shows it");
			if (observedKeys.get(session.path)?.has(key) && resumeRetry(state, session.path, key)) dirty = true;
		}
		report.findings += findings.length;
		// A write seen during the read is new activity: quiescence counts from it.
		const quietMs = nowMs - Math.max(session.mtimeMs, observedMtimeMs);
		// Retain unresolved payloads until status proves safe eviction or a final
		// disposition. A recurrence must otherwise replay the same exact bytes.
		let held = 0;
		let failed = 0;

		for (const finding of findings) {
			// silent_stall claims the whole run made no tool call; a bounded tail
			// cannot show that, so a windowed trace never raises it.
			if (windowed && finding.kind === "silent_stall") continue;
			const verdict = liveVerdict(
				finding,
				quietMs,
				config.stallQuietSeconds * 1000,
			);
			if (verdict === "never") continue;
			if (verdict === "hold") {
				held += 1;
				report.alertsHeld += 1;
				continue;
			}
			const key = findingKey(finding);
			if (hasAlerted(state, session.path, key)) {
				report.alertsDeduped += 1;
				continue;
			}

			if (config.dryRun) {
				// A live attempt awaiting acknowledgement owns this key: a dry run must
				// not mark it alerted, which would drop the payload a retry replays.
				if (pendingPayloadFor(state, session.path, key) !== undefined) {
					console.log(`watchdog[dry-run]: live attempt pending for ${key}; left untouched`);
					held += 1; // keep the session pending so the next live tick retries it
					continue;
				}
				const event = buildEvent(finding, session, trace.run.workspace?.cwd);
				console.log(`watchdog[dry-run]: ${event.level} ${event.title}`);
				markAlerted(state, session.path, key, nowMs);
				dirty = true;
				report.alertsPosted += 1;
				continue;
			}
			if (retryWaits(state, session.path, key, nowMs)) {
				held += 1; // keep the session pending so that the retry comes when it is due
				report.alertsHeld += 1;
				continue;
			}
			const result = await postPending(
				session.path, key, () => buildEvent(finding, session, trace.run.workspace?.cwd),
			);
			if (!applyOutcome(session.path, key, result)) {
				// Not marked alerted -> retry the retained payload next tick.
				failed += 1;
				report.postFailures += 1;
				console.error(
					`watchdog: post failed (${result.status ?? "no-response"}): ${result.error ?? ""}`,
				);
			}
		}

		dirty =
			markProcessed(
				state,
				session.path,
				session.mtimeMs,
				held > 0 || failed > 0 || session.incomplete === true,
				nowMs,
			) || dirty;
	}

	await evictObsoletePayloads(true);
	await offerOutsideScan();
	await offerSummary();
	if (!config.dryRun) {
		const pruned = pruneState(state, nowMs);
		if (dirty || pruned > 0) progress.publish(() => saveState(config.statePath, state));
	}
	Object.assign(report, retainedPayloadStats(state));
	if (report.retainedPayloadBytes >= MAX_RETAINED_PAYLOAD_BYTES) reportRetentionCap();
	return report;
}
