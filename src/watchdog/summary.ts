/**
 * Alerts that quiet hours or the hourly cap held back, and alerts given up after failed offers.
 * They wait here and go out together as one event with an identity of its own. It carries only
 * kinds and counts: the adapter writes the words.
 *
 * The watchdog does not know the adapter's quiet hours. It offers the summary at every full and
 * half hour, and the adapter lets it through when they are over.
 */

import { createHash } from "node:crypto";
import type { PostResult } from "./sink.ts";
import type { NotificationEvent, SummaryEvent } from "./types.ts";

export interface HeldAlert {
	/** Session path and finding key, as in the rest of the state. */
	path: string;
	key: string;
	kind: string;
	urgent: boolean;
	atMs: number;
	/** Given up after failed offers, not held back. */
	undelivered: boolean;
}

export interface HeldBack {
	alerts: HeldAlert[];
	/** Alerts that had to leave the list, too many or too old, since the last summary. */
	dropped: number;
	nextMs: number;
	/** Failed offers in a row, for growing pauses. */
	failures: number;
	/** Offers without a clear answer. Counted before sending, so a crash counts too. */
	doubts: number;
}

export const MAX_HELD_ALERTS = 200;
export const HELD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** The summary may have been shown, so it is offered once more and never a third time. */
export const MAX_SUMMARY_DOUBTS = 2;
const MINUTE = 60_000;
const HALF_HOUR = 30 * MINUTE;
const CAP_PAUSE_MS = 10 * MINUTE;
const LONGEST_PAUSE_MS = 240 * MINUTE;
/** The adapter refuses larger counts. */
const MAX_COUNT = 9999;

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** What a state file holds, or undefined. A damaged alert is left out and counted as dropped. */
export function parseHeldBack(value: unknown): HeldBack | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { alerts, dropped, nextMs, failures, doubts } = value as Record<string, unknown>;
	if (!Array.isArray(alerts)) return undefined;
	const good = alerts.flatMap((alert: unknown) => {
		const { path, key, kind, urgent, atMs, undelivered } = Object(alert) as Record<string, unknown>;
		return typeof path === "string" && typeof key === "string" && typeof kind === "string" && isCount(atMs)
			? [{ path, key, kind, urgent: urgent === true, atMs, undelivered: undelivered === true }] : [];
	});
	return {
		alerts: good,
		dropped: (isCount(dropped) ? dropped : 0) + alerts.length - good.length,
		nextMs: isCount(nextMs) ? nextMs : 0,
		failures: isCount(failures) ? failures : 0,
		doubts: isCount(doubts) ? doubts : 0,
	};
}

/** The next full or half hour. Quiet hours end at one, so the summary comes with their end. */
const nextHalfHour = (nowMs: number): number => (Math.floor(nowMs / HALF_HOUR) + 1) * HALF_HOUR;

/** Adds one alert. A newer entry for the same finding replaces the older one. */
export function holdAlert(
	before: HeldBack | undefined, payload: string, where: { path: string; key: string },
	reason: "quiet hours" | "hourly cap" | "undelivered", nowMs: number,
): HeldBack {
	const event = JSON.parse(payload) as NotificationEvent;
	const alert: HeldAlert = {
		...where, kind: String(event.context.detector), urgent: event.level === "urgent", atMs: nowMs,
		undelivered: reason === "undelivered",
	};
	const held = before ?? { alerts: [], dropped: 0, nextMs: 0, failures: 0, doubts: 0 };
	const alerts = [...held.alerts.filter(({ path, key }) => path !== where.path || key !== where.key), alert];
	let dropped = held.dropped;
	if (alerts.length > MAX_HELD_ALERTS) {
		// The oldest leaves, but an urgent one only when there is no other.
		const first = alerts.findIndex(({ urgent }) => !urgent);
		alerts.splice(first < 0 ? 0 : first, 1);
		dropped += 1;
	}
	const due = reason === "quiet hours" ? nextHalfHour(nowMs) : nowMs + CAP_PAUSE_MS;
	return { ...held, alerts, dropped, nextMs: held.alerts.length > 0 ? held.nextMs : due };
}

/** Takes out alerts that are too old, and those that `gone` names. Undefined when nothing is left to say. */
export function refreshHeldBack(held: HeldBack, gone: (alert: HeldAlert) => boolean, nowMs: number): HeldBack | undefined {
	const young = held.alerts.filter(({ atMs }) => nowMs - atMs <= HELD_MAX_AGE_MS);
	const alerts = young.filter((alert) => !gone(alert));
	if (alerts.length === 0) return undefined;
	return { ...held, alerts, dropped: held.dropped + held.alerts.length - young.length };
}

/** A date further away than any pause means that the clock was set back. */
export function summaryIsDue(held: HeldBack, nowMs: number): boolean {
	return held.nextMs <= nowMs || held.nextMs - nowMs > LONGEST_PAUSE_MS;
}

/** One new event per offer: the adapter never sends a stored answer's event again in quiet hours. */
export function summaryEvent(held: HeldBack, nowMs: number): SummaryEvent {
	const kinds = [...new Set(held.alerts.map(({ kind }) => kind))].map((kind) => {
		const same = held.alerts.filter((alert) => alert.kind === kind);
		return { kind, count: same.length, urgent: same.filter(({ urgent }) => urgent).length };
	}).sort((a, b) => b.urgent - a.urgent || b.count - a.count);
	const undelivered = held.alerts.filter((alert) => alert.undelivered).length;
	const id = `agent-watchdog-summary:${createHash("sha256").update(JSON.stringify([nowMs, held.alerts])).digest("hex")}`;
	return {
		event_id: id,
		dedupe_key: id, // two summaries are never the same alert
		event_type: "agent_watchdog.summary",
		producer: "agent-watchdog",
		source: "cc",
		level: kinds.some(({ urgent }) => urgent > 0) ? "urgent" : "normal",
		title: "Watchdog: alerts were held back",
		body: `${held.alerts.length} alerts were held back.`,
		intent: "needs_attention",
		context: {
			kinds: kinds.map(({ kind, count }) => ({ kind, count })),
			undelivered,
			dropped: Math.min(held.dropped, MAX_COUNT),
		},
	};
}

/** What is left after an offer. `held` is the list as it was sent, its doubt already counted. */
export function afterOffer(held: HeldBack, result: PostResult, nowMs: number): { left: HeldBack | undefined; words: string } {
	const { state } = result;
	const sure = { ...held, doubts: Math.max(0, held.doubts - 1) };
	if (result.ok && state === "suppressed_quiet_hours")
		return { left: { ...sure, failures: 0, nextMs: nextHalfHour(nowMs) }, words: "waits for the end of quiet hours" };
	if (result.ok && state === "suppressed_hourly_cap")
		return { left: { ...sure, failures: 0, nextMs: nowMs + CAP_PAUSE_MS }, words: "waits for the hourly cap" };
	if (result.ok) return { left: undefined, words: `was handed over (state=${state})` };
	const failures = held.failures + 1;
	const next = { failures, nextMs: nowMs + Math.min(LONGEST_PAUSE_MS, 15 * MINUTE * 2 ** Math.min(held.failures, 4)) };
	// The adapter said that nothing was shown, or refused the event before any attempt.
	if (state === "failed" || (result.status !== undefined && result.status !== 0))
		return { left: { ...sure, ...next }, words: `was not shown (${result.error ?? state})` };
	if (held.doubts < MAX_SUMMARY_DOUBTS) return { left: { ...held, ...next }, words: "may not have been shown and is offered once more" };
	return { left: undefined, words: "may not have been shown, twice, and is not offered again" };
}
