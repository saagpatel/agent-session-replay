/**
 * Dedupe state: which (session, finding, severity) triples already alerted.
 *
 * Keyed on severity too, so a finding that escalates (grind loop crossing
 * warning -> critical) re-alerts once at the new tier instead of staying
 * suppressed under its warning-level entry.
 */

import { closeSync, constants, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import type { Finding } from "../core/detect/types.ts";
import { contentEventId, eventIdFor } from "./policy.ts";
import { parseHeldBack, type HeldBack } from "./summary.ts";
import type { NotificationEvent } from "./types.ts";

/**
 * When an alert that the adapter could not deliver is offered again. Written before the first offer.
 * An alert without it comes from an older version and is never offered on its own account.
 */
export interface AlertRetry {
	/** Offers that did not deliver the alert. */
	attempts: number;
	nextMs: number;
	/** An answer was "unknown": the alert may have been shown. */
	unknown: boolean;
	/** Offers on which the adapter tried nothing, for example in quiet hours. Left out while zero. */
	untried?: number;
	/** The finding was gone at the last look. Left out while it stands. */
	gone?: boolean;
	/** When the alert was first offered. Without it no worse finding takes the alert's place. */
	sinceMs?: number;
}

interface SessionAlerts {
	findings: string[];
	updatedMs: number;
	/** mtime of the transcript when it was last parsed; unchanged -> skippable. */
	processedMtimeMs?: number;
	/** Held findings or failed posts from the last pass: never skip these. */
	pending?: boolean;
	/** Exact JSON sent for unacknowledged findings, keyed by finding + severity. */
	pendingPayloads?: Record<string, string>;
	/** Only for keys in pendingPayloads. */
	retries?: Record<string, AlertRetry>;
}

export interface WatchdogState {
	sessions: Record<string, SessionAlerts>;
	/** Alerts that wait for the next summary. */
	heldBack?: HeldBack;
}

export const STATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Longer than the ten minutes in which the adapter only repeats its stored answer. */
export const FIRST_RETRY_PAUSE_MS = 15 * 60 * 1000;
/** Pauses of 15, 30, 60, 120 and 240 minutes: almost eight hours. */
export const MAX_RETRIES = 5;
/** Pause after an offer on which the adapter tried nothing. A day of these, then they count like others. */
export const UNTRIED_PAUSE_MS = 30 * 60 * 1000;
export const MAX_UNTRIED = 48;
const LONGEST_RETRY_PAUSE_MS = FIRST_RETRY_PAUSE_MS * 2 ** (MAX_RETRIES - 1);
export const MAX_PENDING_PAYLOAD_BYTES = 16 * 1024;
export const MAX_RETAINED_PAYLOAD_BYTES = 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNonNegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validPayload(sessionPath: string, key: string, payload: unknown): payload is string {
	if (!key.length || key.length > 200 || typeof payload !== "string" ||
		Buffer.byteLength(payload) > MAX_PENDING_PAYLOAD_BYTES)
		return false;
	try {
		const event: unknown = JSON.parse(payload);
		return isRecord(event) &&
			(event.event_id === eventIdFor(sessionPath, key) ||
				event.event_id === contentEventId(sessionPath, key, event as unknown as NotificationEvent)) &&
			(event.source === "cc" || event.source === "codex") &&
			(event.level === "urgent" || event.level === "normal" || event.level === "info") &&
			typeof event.title === "string" && typeof event.body === "string" &&
			(event.project === undefined || typeof event.project === "string") &&
			(event.session_label === undefined || typeof event.session_label === "string") &&
			(event.dedupe_key === undefined || (typeof event.dedupe_key === "string" &&
				event.dedupe_key.length > 0 && event.dedupe_key.length <= 200)) &&
			(event.intent === undefined || event.intent === "needs_attention") &&
			isRecord(event.context) && Object.values(event.context).every(value =>
				typeof value === "string" || typeof value === "boolean" ||
				(typeof value === "number" && Number.isFinite(value)));
	} catch {
		return false;
	}
}

/** A damaged entry is left out, and its alert then counts as one of an older version: no retries. */
function parseRetries(value: unknown, payloads: Record<string, unknown>): Record<string, AlertRetry> {
	return Object.fromEntries(Object.entries(isRecord(value) ? value : {}).flatMap(([key, retry]) =>
		Object.hasOwn(payloads, key) && isRecord(retry) && isFiniteNonNegative(retry.attempts) &&
			isFiniteNonNegative(retry.nextMs) && typeof retry.unknown === "boolean" &&
			(retry.untried === undefined || isFiniteNonNegative(retry.untried)) &&
			(retry.gone === undefined || typeof retry.gone === "boolean") &&
			(retry.sinceMs === undefined || isFiniteNonNegative(retry.sinceMs))
			? [[key, {
				attempts: retry.attempts, nextMs: retry.nextMs, unknown: retry.unknown,
				...(retry.untried === undefined ? {} : { untried: retry.untried }),
				...(retry.gone === undefined ? {} : { gone: retry.gone }),
				...(retry.sinceMs === undefined ? {} : { sinceMs: retry.sinceMs }),
			}]] : []));
}

function parseSessionAlerts(sessionPath: string, value: unknown): SessionAlerts | null {
	if (!isRecord(value)) return null;
	if (
		!Array.isArray(value.findings) ||
		!value.findings.every(
			(item): item is string => typeof item === "string" && item.length > 0,
		) ||
		!isFiniteNonNegative(value.updatedMs) ||
		(value.processedMtimeMs !== undefined &&
			!isFiniteNonNegative(value.processedMtimeMs)) ||
		(value.pending !== undefined && typeof value.pending !== "boolean")
	) {
		return null;
	}
	const findings = value.findings;
	if (value.pendingPayloads !== undefined) {
		if (!isRecord(value.pendingPayloads)) return null;
		const payloads = Object.entries(value.pendingPayloads);
		if (payloads.some(([key, payload]) =>
			findings.includes(key) ||
			!validPayload(sessionPath, key, payload))) return null;
		// A payload may outlive its pending finding: it stays until acknowledged,
		// so a recurrence replays the same bytes under the same event ID.
	}

	const retries = parseRetries(value.retries, value.pendingPayloads ?? {});
	return {
		findings: [...value.findings],
		updatedMs: value.updatedMs,
		...(value.processedMtimeMs === undefined
			? {}
			: { processedMtimeMs: value.processedMtimeMs }),
		...(value.pending === undefined ? {} : { pending: value.pending }),
		...(value.pendingPayloads === undefined ? {} : {
			pendingPayloads: Object.fromEntries(Object.entries(value.pendingPayloads)) as Record<string, string>,
		}),
		...(Object.keys(retries).length === 0 ? {} : { retries }),
	};
}

export function findingKey(finding: Finding): string {
	return `${finding.id}@${finding.severity}`;
}

export function loadState(path: string): WatchdogState {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		// Only a missing file means "no state yet". Any other read failure must
		// fail the tick: starting clean would let the next save replace a valid
		// ledger and drop its retained, unacknowledged payloads.
		if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return { sessions: {} };
		throw error;
	}
	try {
		const parsed: unknown = JSON.parse(text);
		if (isRecord(parsed) && isRecord(parsed.sessions)) {
			let retainedBytes = 0;
			const sessions = Object.fromEntries(
				Object.entries(parsed.sessions).flatMap(([sessionPath, entry]) => {
					const validated = parseSessionAlerts(sessionPath, entry);
					if (!sessionPath.length || !validated) return [];
					const bytes = payloadBytes(validated);
					if (retainedBytes + bytes > MAX_RETAINED_PAYLOAD_BYTES) return [];
					retainedBytes += bytes;
					return [[sessionPath, validated] as const];
				}),
			);
			const heldBack = parseHeldBack(parsed.heldBack);
			return { sessions, ...(heldBack && { heldBack }) };
		}
	} catch {
		// corrupt -> start clean; worst case is one repeat alert
	}
	return { sessions: {} };
}

interface OwnedStateStage {
	dev?: bigint;
	ino?: bigint;
	uid?: bigint;
	closed: boolean;
}

const STATE_STAGE_SUFFIX = ".owned-stage.tmp";
const ownedStateStages = new Map<string, OwnedStateStage>();

function stageOwnershipError(): Error {
	return Object.assign(new Error("state staging ownership is unknown or changed; inspect retained staging before retrying"), { code: "ESTALE" });
}

/**
 * Replace state through one exclusively created, private sibling staging slot.
 * Failed saves retain that slot. Only this process may retry its remembered inode;
 * an occupied slot after restart fails closed for operator inspection/recovery.
 * The parent and staging namespace must remain trusted until rename; this does
 * not defend against same-user path substitution or promise power-loss durability.
 */
export function saveState(path: string, state: WatchdogState): void {
	const serialized = JSON.stringify(state, null, "\t");
	path = resolve(path);
	mkdirSync(dirname(path), { recursive: true });
	const tmp = path + STATE_STAGE_SUFFIX;
	let stage = ownedStateStages.get(path);
	let fd: number;
	if (stage) {
		if (!stage.closed || stage.dev === undefined || stage.ino === undefined || stage.uid === undefined) throw stageOwnershipError();
		// Do not truncate on open. NOFOLLOW rejects links; NONBLOCK prevents a
		// substituted FIFO from blocking before its descriptor type is checked.
		fd = openSync(tmp, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		stage.closed = false;
	} else {
		fd = openSync(tmp, "wx", 0o600);
		// Remember creation before any further operation can fail, so an unknown
		// descriptor identity cannot trigger another staging allocation.
		stage = { closed: false };
		ownedStateStages.set(path, stage);
	}
	try {
		const stat = fstatSync(fd, { bigint: true });
		if (!stat.isFile() || stat.nlink !== 1n || (stat.mode & 0o077n) !== 0n ||
			(typeof process.getuid === "function" && stat.uid !== BigInt(process.getuid())) ||
			(stage.dev !== undefined &&
				(stat.dev !== stage.dev || stat.ino !== stage.ino || stat.uid !== stage.uid))) throw stageOwnershipError();
		if (stage.dev === undefined) {
			stage.dev = stat.dev;
			stage.ino = stat.ino;
			stage.uid = stat.uid;
		} else {
			// Rewrite only the verified owned inode; retain the latest failed save.
			ftruncateSync(fd, 0);
		}
		writeFileSync(fd, serialized);
	} finally {
		closeSync(fd);
		stage.closed = true;
	}
	// No pathname cleanup: a replacement installed by another actor stays intact.
	renameSync(tmp, path);
	ownedStateStages.delete(path);
}

export function hasAlerted(
	state: WatchdogState,
	sessionPath: string,
	key: string,
): boolean {
	return state.sessions[sessionPath]?.findings.includes(key) ?? false;
}

export function markAlerted(
	state: WatchdogState,
	sessionPath: string,
	key: string,
	nowMs: number,
): void {
	const entry = state.sessions[sessionPath] ?? {
		findings: [],
		updatedMs: nowMs,
	};
	if (!entry.findings.includes(key)) entry.findings.push(key);
	dropPendingPayload(state, sessionPath, key);
	entry.updatedMs = nowMs;
	state.sessions[sessionPath] = entry;
}

/** True when the session can be skipped: transcript unchanged since it was
 * last parsed AND nothing from that pass (held finding, failed post) is
 * waiting on time or the local adapter to handle an attempt. */
export function canSkip(
	state: WatchdogState,
	sessionPath: string,
	mtimeMs: number,
): boolean {
	const entry = state.sessions[sessionPath];
	// A retained payload alone does not force a re-parse: its finding can only
	// recur through new transcript content, which changes mtime.
	return entry?.processedMtimeMs === mtimeMs && !entry.pending;
}

function payloadBytes(entry: SessionAlerts): number {
	return Object.values(entry.pendingPayloads ?? {})
		.reduce((bytes, payload) => bytes + Buffer.byteLength(payload), 0);
}

export function pendingPayloadFor(state: WatchdogState, sessionPath: string, key: string): string | undefined {
	return state.sessions[sessionPath]?.pendingPayloads?.[key];
}

export function dropPendingPayload(state: WatchdogState, sessionPath: string, key: string): void {
	const entry = state.sessions[sessionPath];
	if (entry?.pendingPayloads) {
		delete entry.pendingPayloads[key];
		if (Object.keys(entry.pendingPayloads).length === 0) delete entry.pendingPayloads;
	}
	dropRetry(state, sessionPath, key);
}

/**
 * Plan the next offer of a retained alert. "failed" showed nothing, so it gets MAX_RETRIES with
 * doubling pauses. "unknown" may have been shown, so a second "unknown" ends it.
 * An answer that the adapter only repeated from its store (`stored`) uses up no offer.
 * Returns undefined when no offer is left, or when an older version made the first one.
 */
export function planRetry(
	state: WatchdogState, sessionPath: string, key: string, outcome: "failed" | "unknown", nowMs: number,
	stored = false,
): AlertRetry | undefined {
	const entry = state.sessions[sessionPath];
	const last = entry?.retries?.[key];
	if (!last) return undefined;
	const untried = last.untried ?? 0;
	const since = last.sinceMs === undefined ? {} : { sinceMs: last.sinceMs };
	if (stored && untried < MAX_UNTRIED) {
		const waiting = { attempts: last.attempts, nextMs: nowMs + UNTRIED_PAUSE_MS, unknown: outcome === "unknown" || last.unknown, untried: untried + 1, ...since };
		entry.retries = { ...entry.retries, [key]: waiting };
		return waiting;
	}
	const attempts = last.attempts + 1;
	if (attempts > MAX_RETRIES || (outcome === "unknown" && last.unknown)) return undefined;
	const retry = {
		attempts,
		nextMs: nowMs + FIRST_RETRY_PAUSE_MS * 2 ** (attempts - 1),
		// Once in doubt, always in doubt: a later "failed" does not undo a banner that may have been seen.
		unknown: outcome === "unknown" || last.unknown,
		...(untried === 0 ? {} : { untried }),
		...since,
	};
	entry.retries = { ...entry.retries, [key]: retry };
	return retry;
}

/**
 * The finding is gone, so nothing is offered on its account. The alert stays for a late receipt. If the
 * finding returns, the same event starts a new plan, but not before the pause that was running, and one
 * unknown answer still counts.
 */
export function cancelRetry(state: WatchdogState, sessionPath: string, key: string): void {
	const retry = state.sessions[sessionPath]?.retries?.[key];
	if (retry) retry.gone = true;
}

/** The finding is there again: the same event gets a new plan. */
export function resumeRetry(state: WatchdogState, sessionPath: string, key: string): boolean {
	const retry = state.sessions[sessionPath]?.retries?.[key];
	if (!retry?.gone) return false;
	delete retry.gone;
	retry.attempts = 0;
	return true;
}

/** Forget the plan but keep the alert: the weekly lookup settles it. */
export function dropRetry(state: WatchdogState, sessionPath: string, key: string): void {
	const entry = state.sessions[sessionPath];
	if (!entry?.retries) return;
	delete entry.retries[key];
	if (Object.keys(entry.retries).length === 0) delete entry.retries;
}

/** True while an undelivered alert has to wait. A date beyond the longest pause means the clock was set back. */
export function retryWaits(state: WatchdogState, sessionPath: string, key: string, nowMs: number): boolean {
	const pause = (state.sessions[sessionPath]?.retries?.[key]?.nextMs ?? 0) - nowMs;
	return pause > 0 && pause <= LONGEST_RETRY_PAUSE_MS;
}

export function retainedPayloadStats(state: WatchdogState): {
	retainedPayloads: number; retainedPayloadBytes: number;
} {
	return Object.values(state.sessions).reduce((stats, entry) => ({
		retainedPayloads: stats.retainedPayloads + Object.keys(entry.pendingPayloads ?? {}).length,
		retainedPayloadBytes: stats.retainedPayloadBytes + payloadBytes(entry),
	}), { retainedPayloads: 0, retainedPayloadBytes: 0 });
}

export function pendingPayloadError(
	state: WatchdogState, sessionPath: string, key: string, payload: string,
): "payload invalid" | "retention cap reached" | undefined {
	const existing = pendingPayloadFor(state, sessionPath, key);
	if (existing !== undefined) return existing === payload ? undefined : "payload invalid";
	if (!validPayload(sessionPath, key, payload) || hasAlerted(state, sessionPath, key))
		return "payload invalid";
	if (retainedPayloadStats(state).retainedPayloadBytes + Buffer.byteLength(payload) > MAX_RETAINED_PAYLOAD_BYTES)
		return "retention cap reached";
	return undefined;
}

/** Bound retention by refusing new sends, never evicting an unknown attempt. */
export function retainPendingPayload(
	state: WatchdogState, sessionPath: string, key: string, payload: string, nowMs: number,
): boolean {
	if (pendingPayloadError(state, sessionPath, key, payload)) return false;
	if (pendingPayloadFor(state, sessionPath, key) !== undefined) return true;
	const entry = state.sessions[sessionPath] ?? { findings: [], updatedMs: nowMs };
	entry.pendingPayloads = { ...entry.pendingPayloads, [key]: payload };
	entry.retries = { ...entry.retries, [key]: { attempts: 0, nextMs: 0, unknown: false, sinceMs: nowMs } };
	entry.pending = true;
	entry.updatedMs = nowMs;
	state.sessions[sessionPath] = entry;
	return true;
}

/** Record the parse pass; returns whether the entry actually changed so the
 * caller can decide if the state file needs rewriting. */
export function markProcessed(
	state: WatchdogState,
	sessionPath: string,
	mtimeMs: number,
	pending: boolean,
	nowMs: number,
): boolean {
	const entry = state.sessions[sessionPath] ?? {
		findings: [],
		updatedMs: nowMs,
	};
	const changed =
		entry.processedMtimeMs !== mtimeMs || (entry.pending ?? false) !== pending;
	if (changed) {
		entry.processedMtimeMs = mtimeMs;
		entry.pending = pending;
		entry.updatedMs = nowMs;
	}
	state.sessions[sessionPath] = entry;
	return changed;
}

/** Drop sessions untouched for a week; they will never re-enter the window.
 * A session holding an unacknowledged payload is kept: a resumed session must
 * replay those bytes, and the retained-payload cap bounds what this keeps.
 * Returns the number of entries removed. */
export function pruneState(state: WatchdogState, nowMs: number): number {
	let removed = 0;
	for (const [path, entry] of Object.entries(state.sessions)) {
		if (Object.keys(entry.pendingPayloads ?? {}).length) continue;
		if (nowMs - entry.updatedMs > STATE_MAX_AGE_MS) {
			delete state.sessions[path];
			removed += 1;
		}
	}
	return removed;
}
