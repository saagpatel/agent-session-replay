import type {
	AfrBundle,
	AfrReconciliationSource,
	AfrRecord,
	PrivacyTier,
} from "../afr/types.ts";
import { SEVERITY_RANK, type Severity } from "../detect/types.ts";
import type {
	ControlAction,
	ControlActionBundleExport,
	ControlActionBundlePreview,
	ControlActionBundleReplayPreview,
	ControlActionCategory,
	ControlCommandExport,
	ControlCommandDeltaPreview,
	ControlDecisionNoteExport,
	ControlEvidenceRefExport,
	ControlActionReadiness,
	ControlActionSafety,
	ControlActionSourceExplanation,
	ControlActionTrace,
	ControlFinding,
	ControlPresetEmptyGuidance,
	ControlCommandSafetyLedger,
	ControlReport,
	ControlSummary,
	ControlSourcePreset,
	SourceFreshnessState,
} from "./types.ts";
import {
	actionReasonForSource,
	actionTitleForSource,
	sourceFreshnessOverride,
	sourceFreshnessReason,
	staleSourceDecisionReason,
} from "./source-contracts.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_ARCHIVE_MS = DAY_MS;
const TRUSTED_SOURCES = new Set([
	"artifact-store", "bridge-db", "codex", "codex-hooks", "cost-tracker",
	"evals", "hooks", "mcp", "mcp-config", "notification-hub", "personal-ops",
]);

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function timelineCommand(source: string): string {
	return `uv run afr-local latest timeline --source ${shellQuote(source)} --limit 20`;
}

function reconciliationCommand(source: string): string {
	return `uv run afr-local latest reconciliation --source ${shellQuote(source)}`;
}

/** Accept only a complete command emitted by one of our typed templates. */
function trustedImportedCommand(command: string | undefined, source: string): string | null {
	if (!command || !TRUSTED_SOURCES.has(source)) return null;
	const accepted = [
		timelineCommand(source),
		reconciliationCommand(source),
	];
	if (accepted.includes(command)) return command;
	// Older archives serialized safe token-only source names without shell
	// quoting. Recognize only the exact legacy templates and rebuild canonically.
	if (!/^[A-Za-z0-9_-]+$/.test(source)) return null;
	if (command === `uv run afr-local latest timeline --source ${source} --limit 20`)
		return timelineCommand(source);
	if (command === `uv run afr-local latest reconciliation --source ${source}`)
		return reconciliationCommand(source);
	return null;
}

function privacyTier(value: string | undefined): PrivacyTier {
	return value === "P0" || value === "P1" || value === "P2"
		? value
		: "unknown";
}

function strongestPrivacyTier(records: AfrRecord[]): PrivacyTier {
	const rank: Record<PrivacyTier, number> = {
		unknown: 0,
		P2: 1,
		P1: 2,
		P0: 3,
	};
	let strongest: PrivacyTier = "unknown";
	for (const record of records) {
		const tier = privacyTier(record.privacy_tier);
		if (rank[tier] > rank[strongest]) strongest = tier;
	}
	return strongest;
}

function countBy(values: string[]): Record<string, number> {
	const out: Record<string, number> = {};
	for (const value of values) out[value] = (out[value] ?? 0) + 1;
	return out;
}

function uniq(values: Array<string | undefined>): string[] {
	return [...new Set(values.filter((value): value is string => Boolean(value)))]
		.sort();
}

function uniqInOrder(values: Array<string | undefined>): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const value of values) {
		if (!value || seen.has(value)) continue;
		seen.add(value);
		out.push(value);
	}
	return out;
}

function evidence(record: AfrRecord): string {
	return record.evidence_ref ?? record.record_id ?? "-";
}

function sourceSystems(records: AfrRecord[]): string[] {
	return uniq(records.map((record) => record.source_system));
}

function newestTimestamp(records: AfrRecord[]): number | null {
	let newest: number | null = null;
	for (const record of records) {
		if (!record.timestamp) continue;
		const ms = Date.parse(record.timestamp);
		if (!Number.isFinite(ms)) continue;
		newest = newest === null ? ms : Math.max(newest, ms);
	}
	return newest;
}

function freshnessForTimestamp(
	timestampMs: number | null,
	nowMs: number,
): SourceFreshnessState {
	if (timestampMs === null || !Number.isFinite(timestampMs)) return "unknown";
	return nowMs - timestampMs > STALE_ARCHIVE_MS ? "stale" : "fresh";
}

function reportFreshness(bundle: AfrBundle, nowMs: number): SourceFreshnessState {
	const createdAtMs = bundle.createdAt ? Date.parse(bundle.createdAt) : NaN;
	const newestRecordMs = newestTimestamp(bundle.records);
	const observedMs = Number.isFinite(createdAtMs)
		? createdAtMs
		: newestRecordMs;
	return freshnessForTimestamp(observedMs, nowMs);
}

function add(
	findings: ControlFinding[],
	finding: Omit<ControlFinding, "id"> & { id: string },
): void {
	findings.push({
		...finding,
		evidenceRefs: uniqInOrder(finding.evidenceRefs),
	});
}

function sourceFreshness(
	bundle: AfrBundle,
	nowMs: number,
): ControlSummary["sourceFreshness"] {
	const out: ControlSummary["sourceFreshness"] = {};
	for (const source of sourceSystems(bundle.records)) {
		const sourceRecords = bundle.records.filter(
			(record) => record.source_system === source,
		);
		const newestMs = newestTimestamp(sourceRecords);
		const reconciliationRow = reconciliationRowForSource(bundle, source);
		const freshness =
			sourceFreshnessOverride(source, reconciliationRow) ??
			freshnessForTimestamp(newestMs, nowMs);
		out[source] = {
			newestTimestamp:
				newestMs === null || !Number.isFinite(newestMs)
					? null
					: new Date(newestMs).toISOString(),
			freshness,
			reason:
				sourceFreshnessReason(source, reconciliationRow) ??
				(newestMs === null || !Number.isFinite(newestMs)
					? "no timestamped source records"
					: "derived from newest source record timestamp"),
		};
	}
	return out;
}

function numberTotal(records: AfrRecord[], field: "amount_usd"): number {
	return records.reduce((total, record) => {
		const value = record[field];
		return typeof value === "number" && Number.isFinite(value)
			? total + value
			: total;
	}, 0);
}

function money(value: number): string {
	return new Intl.NumberFormat("en-US", {
		style: "currency",
		currency: "USD",
		maximumFractionDigits: 2,
	}).format(value);
}

function increment(map: Map<string, number>, key: string): void {
	map.set(key, (map.get(key) ?? 0) + 1);
}

function validationWarningBucket(warning: string): string {
	const lower = warning.toLowerCase();
	if (lower.includes("cost quality") && lower.includes("estimated")) {
		return "cost_quality_estimated";
	}
	if (lower.includes("correlation confidence") && lower.includes("heuristic")) {
		return "correlation_confidence_heuristic";
	}
	if (lower.includes("multiple trace_id")) return "multiple_trace_ids";
	if (lower.includes("missing") || lower.includes("required")) {
		return "schema_field";
	}
	return "other_validation_warning";
}

function validationWarningSource(warning: string): string | null {
	const lower = warning.toLowerCase();
	const prefixedRecord =
		/^line\s+\d+:\s+([a-z0-9-]+?)(?:-snapshot|-v\d|-record|-session|:)/i.exec(
			warning,
		);
	if (prefixedRecord?.[1]) return prefixedRecord[1];
	if (lower.includes("cost quality") || lower.includes("correlation confidence")) {
		return "cost-tracker";
	}
	return null;
}

function summarizeValidationWarnings(warnings: unknown[]): {
	signal: string;
	sources: string[];
	dominantBucket: string | null;
	dominantSource: string | null;
} {
	const bucketCounts = new Map<string, number>();
	const sourceCounts = new Map<string, number>();
	for (const warning of warnings) {
		if (typeof warning !== "string") {
			increment(bucketCounts, "other_validation_warning");
			continue;
		}
		increment(bucketCounts, validationWarningBucket(warning));
		const source = validationWarningSource(warning);
		if (source) increment(sourceCounts, source);
	}
	const topEntries = (counts: Map<string, number>) =>
		[...counts.entries()]
			.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
			.slice(0, 3);
	const bucketEntries = topEntries(bucketCounts);
	const sourceEntries = topEntries(sourceCounts);
	const bucketText =
		bucketEntries.length > 0
			? bucketEntries.map(([bucket, count]) => `${bucket} ${count}`).join(" / ")
			: "unclassified";
	const sourceText =
		sourceEntries.length > 0
			? `; likely source ${sourceEntries
					.map(([source, count]) => `${source} ${count}`)
					.join(" / ")}`
			: "";
	return {
		signal: `${bucketText}${sourceText}`,
		sources: sourceEntries.map(([source]) => source),
		dominantBucket: bucketEntries[0]?.[0] ?? null,
		dominantSource: sourceEntries[0]?.[0] ?? null,
	};
}

function attributeString(record: AfrRecord, key: string): string | null {
	const value = record.attributes?.[key];
	return typeof value === "string" ? value : null;
}

function attributeNumber(record: AfrRecord, key: string): number {
	const value = record.attributes?.[key];
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function timeRange(records: AfrRecord[]): { oldest: string | null; newest: string | null } {
	const timestamps = records
		.map((record) => record.timestamp)
		.filter((timestamp): timestamp is string => Boolean(timestamp))
		.sort();
	return {
		oldest: timestamps[0] ?? null,
		newest: timestamps.at(-1) ?? null,
	};
}

function reconciliationRows(
	sources: NonNullable<AfrBundle["reconciliationReport"]>["sources"],
): Array<[string, AfrReconciliationSource]> {
	if (!sources) return [];
	if (Array.isArray(sources)) {
		return sources.map((row, index) => [
			typeof row.source === "string" && row.source ? row.source : `source-${index + 1}`,
			row,
		]);
	}
	return Object.entries(sources);
}

function reconciliationRowForSource(
	bundle: AfrBundle,
	source: string,
): AfrReconciliationSource | null {
	return (
		reconciliationRows(bundle.reconciliationReport?.sources).find(
			([rowSource]) => rowSource === source,
		)?.[1] ?? null
	);
}

function summary(bundle: AfrBundle, nowMs: number): ControlSummary {
	const recordTypes = bundle.records.map((record) => record.record_type ?? "unknown");
	const privacyTiers = bundle.records.map(
		(record) => record.privacy_tier ?? "unknown",
	);
	const statuses = bundle.records.map((record) => record.status ?? "unknown");
	return {
		recordCount: bundle.records.length,
		sourceSystems: sourceSystems(bundle.records),
		recordTypeCounts: countBy(recordTypes),
		privacyTierCounts: countBy(privacyTiers),
		statusCounts: countBy(statuses),
		costRecordCount: bundle.records.filter(
			(record) => record.record_type === "cost_observation",
		).length,
		failureRecordCount: bundle.records.filter(
			(record) => record.record_type === "failure_marker",
		).length,
		decisionRecordCount: bundle.records.filter(
			(record) => record.record_type === "decision",
		).length,
		validationOk: bundle.validationReport?.ok ?? null,
		privacyOk: bundle.privacyReport?.ok ?? null,
		reconciliationOk: bundle.reconciliationReport?.ok ?? null,
		archiveCreatedAt: bundle.createdAt,
		archiveSuffix: bundle.archiveSuffix,
		sourceFreshness: sourceFreshness(bundle, nowMs),
	};
}

function tierForCount(count: number, warnAt: number, criticalAt: number): Severity {
	if (count >= criticalAt) return "critical";
	if (count >= warnAt) return "warning";
	return "info";
}

function actionCategory(finding: ControlFinding): ControlActionCategory {
	if (
		finding.kind === "privacy_violation" ||
		finding.kind === "validation_failure"
	) {
		return "repair";
	}
	if (finding.id.startsWith("stale_source:")) {
		return "inspect";
	}
	if (
		finding.kind === "stale_source" ||
		finding.kind === "missing_all_source_archive"
	) {
		return "refresh";
	}
	if (
		finding.kind === "cost_attention" ||
		finding.kind === "eval_failure" ||
		finding.kind === "failure_marker"
	) {
		return "route";
	}
	return "inspect";
}

function mergeSeverity(a: Severity, b: Severity): Severity {
	return SEVERITY_RANK[b] > SEVERITY_RANK[a] ? b : a;
}

function actionTitle(category: ControlActionCategory, sources: string[]): string {
	const source =
		sources.length === 1 ? (sources[0] ?? "source") : `${sources.length} sources`;
	switch (category) {
		case "repair":
			return `Repair ${source}`;
		case "refresh":
			return `Refresh ${source}`;
		case "route":
			return actionTitleForSource(source, category) ?? `Route ${source}`;
		case "inspect":
			return actionTitleForSource(source, category) ?? `Inspect ${source}`;
	}
}

function pressureTitle(
	action: Pick<
		ControlAction,
		"category" | "command" | "findingIds" | "sourceSystems"
	>,
): string {
	if (
		action.command === "uv run afr-local latest costs --limit 5" &&
		action.findingIds.includes("cost_attention") &&
		action.findingIds.includes("validation_warning")
	) {
		return "Review estimated cost signals";
	}
	return actionTitle(action.category, action.sourceSystems);
}

function actionReason(finding: ControlFinding): string {
	if (finding.kind === "eval_failure") return `${finding.severity} eval failures`;
	if (finding.kind === "cost_attention") {
		return finding.severity === "warning" ? "estimated cost signal" : "cost signal";
	}
	if (
		finding.kind === "bridge_pending_handoff" ||
		finding.kind === "boundary_event"
	) {
		const sourceReason = actionReasonForSource(finding.sourceSystems[0] ?? "");
		if (sourceReason) return sourceReason;
	}
	if (finding.id.startsWith("stale_source:")) {
		return staleSourceDecisionReason(finding.sourceSystems[0] ?? "source");
	}
	if (finding.kind === "stale_source") return "stale archive";
	if (finding.kind === "missing_all_source_archive") return "not all-source";
	if (finding.kind === "privacy_violation") return "privacy failed";
	if (finding.kind === "validation_failure") return "validation failed";
	if (finding.kind === "validation_warning") return "validation warnings";
	if (finding.kind === "bridge_pending_handoff") return "pending handoffs";
	if (finding.kind === "reconciliation_warning") return "reconciliation warning";
	if (finding.kind === "failure_marker") return "failure markers";
	if (finding.kind === "boundary_event") return "boundary event";
	if (finding.kind === "malformed_records") return "malformed records";
	return finding.title;
}

function safetyNoteForCommand(command: string): string {
	if (!isTrustedCommand(command)) return "Imported command does not match a trusted command template.";
	if (command.startsWith("uv run afr-local collect ")) {
		return "Creates a fresh local AFR metadata archive; no upload, daemon, or external mutation implied by the command text.";
	}
	if (
		command.startsWith("uv run afr-local latest ") ||
		command.startsWith("afr-local latest ")
	) {
		return "Reads the latest local AFR metadata archive only; no raw transcript export or external write.";
	}
	if (command.startsWith("uv run afr validate ")) {
		return "Validates a local AFR archive contract without uploading archive contents.";
	}
	if (command.startsWith("bridge:")) {
		return "Uses a bridge read tool for inspection; do not pair with write calls unless separately approved.";
	}
	return "Inspect before running; command is suggested from metadata evidence only.";
}

// Read tools of the live bridge service; any other bridge tool writes.
const BRIDGE_READ_TOOLS = ["brief", "search", "recent", "session", "attention"];

function commandSafety(command: string): ControlActionSafety {
	if (!isTrustedCommand(command)) return "unknown";
	if (command.startsWith("uv run afr-local collect ")) return "local_write";
	if (
		command.startsWith("uv run afr-local latest ") ||
		command.startsWith("afr-local latest ") ||
		command.startsWith("uv run afr validate ")
	) {
		return "read_only";
	}
	if (command.startsWith("bridge:")) {
		return BRIDGE_READ_TOOLS.includes(command.slice("bridge:".length))
			? "read_only"
			: "external_write";
	}
	return "unknown";
}

function isTrustedCommand(command: string): boolean {
	if ([
		"uv run afr-local collect all --limit 50",
		"uv run afr-local latest summary",
		"uv run afr-local latest costs --limit 5",
		"uv run afr-local latest failures --limit 5",
		"uv run afr validate <archive>",
		"bridge:attention",
	].includes(command)) return true;
	return [...TRUSTED_SOURCES].some((source) =>
		command === timelineCommand(source) || command === reconciliationCommand(source));
}

function commandBoundary(
	commandSafetyValue: ControlActionSafety,
	safetyNote: string,
): string {
	switch (commandSafetyValue) {
		case "read_only":
			return `Read-only inspection. ${safetyNote}`;
		case "local_write":
			return `Local write. ${safetyNote}`;
		case "external_write":
			return `External write risk. ${safetyNote}`;
		case "unknown":
			return `Unknown command boundary. ${safetyNote}`;
	}
}

function commandReadiness(
	command: string,
	commandSafetyValue: ControlActionSafety,
): ControlActionReadiness {
	if (/<[^>]+>/.test(command)) {
		return {
			state: "needs_placeholder",
			reason: "Fill the placeholder value before running this command.",
		};
	}
	if (commandSafetyValue === "local_write") {
		return {
			state: "needs_approval",
			reason:
				"Creates local artifacts; run only after explicitly approving local collection.",
		};
	}
	if (commandSafetyValue === "external_write") {
		return {
			state: "needs_approval",
			reason:
				"May mutate an external or shared system; confirm the exact boundary first.",
		};
	}
	if (commandSafetyValue === "unknown") {
		return {
			state: "needs_approval",
			reason:
				"Command boundary is unknown; inspect and approve before running.",
		};
	}
	return {
		state: "runnable_now",
		reason: "Runnable as a read-only local inspection command.",
	};
}

function sourceExplanation(
	source: string,
	sourceFreshness: ControlSummary["sourceFreshness"],
): ControlActionSourceExplanation {
	const row = sourceFreshness[source];
	return {
		source,
		freshness: row?.freshness ?? "unknown",
		freshnessReason: row?.reason ?? "no source freshness row in this archive",
	};
}

function sourceExplanations(
	sources: string[],
	sourceFreshness: ControlSummary["sourceFreshness"],
): ControlActionSourceExplanation[] {
	return sources.map((source) => sourceExplanation(source, sourceFreshness));
}

function findingFreshnessForSources(
	sources: string[],
	sourceFreshness: ControlSummary["sourceFreshness"],
	fallback: SourceFreshnessState,
): SourceFreshnessState {
	const sourceStates = sources.map(
		(source) => sourceFreshness[source]?.freshness ?? "unknown",
	);
	if (sourceStates.length === 0) return fallback;
	if (sourceStates.includes("stale")) return "stale";
	if (sourceStates.includes("unknown")) return "unknown";
	if (sourceStates.every((state) => state === "historical")) return "historical";
	return "fresh";
}

function actionTrace(finding: ControlFinding): ControlActionTrace {
	return {
		findingId: finding.id,
		kind: finding.kind,
		severity: finding.severity,
		sourceSystems: finding.sourceSystems,
		boundaryEvent: finding.boundaryEvent,
		costSignal: finding.costSignal,
		validationSignal: finding.validationSignal,
		outcomeSignal: finding.outcomeSignal,
		evidenceRefCount: finding.evidenceRefs.length,
	};
}

function buildActions(
	findings: ControlFinding[],
	sourceFreshness: ControlSummary["sourceFreshness"],
): ControlAction[] {
	const actions = new Map<string, ControlAction>();
	for (const finding of findings) {
		if (!finding.nextCommand) continue;
		const category = actionCategory(finding);
		const key = finding.nextCommand;
		const reason = actionReason(finding);
		const existing = actions.get(key);
		if (existing) {
			const replaceReason =
				SEVERITY_RANK[finding.severity] > SEVERITY_RANK[existing.severity] ||
				finding.score > existing.priority;
			existing.findingIds.push(finding.id);
			existing.evidenceRefs = uniqInOrder([
				...existing.evidenceRefs,
				...finding.evidenceRefs,
			]);
			existing.sourceSystems = uniq([
				...existing.sourceSystems,
				...finding.sourceSystems,
			]);
			existing.severity = mergeSeverity(existing.severity, finding.severity);
			existing.privacyTier = strongestPrivacyTier([
				{ privacy_tier: existing.privacyTier },
				{ privacy_tier: finding.privacyTier },
			]);
			existing.priority = Math.max(existing.priority, finding.score);
			existing.categories = uniq([
				...existing.categories,
				category,
			]) as ControlActionCategory[];
			existing.decisionReasons = uniqInOrder([
				...existing.decisionReasons,
				reason,
			]);
			existing.boundaryEvents = uniqInOrder([
				...existing.boundaryEvents,
				finding.boundaryEvent,
			]);
			existing.trace.push(actionTrace(finding));
			existing.sourceExplanations = sourceExplanations(
				existing.sourceSystems,
				sourceFreshness,
			);
			existing.preview = {
				why: existing.decisionReasons,
				boundary: commandBoundary(existing.commandSafety, existing.safetyNote),
				evidenceRefs: existing.evidenceRefs,
			};
			if (replaceReason) {
				existing.category = category;
				existing.rationale = finding.title;
				existing.decisionReason = reason;
			}
			existing.title = pressureTitle(existing);
			continue;
		}
		const safetyNote = safetyNoteForCommand(finding.nextCommand);
		const safety = commandSafety(finding.nextCommand);
		const readiness = commandReadiness(finding.nextCommand, safety);
		actions.set(key, {
			id: key,
			category,
			categories: [category],
			priority: finding.score,
			title: actionTitle(category, finding.sourceSystems),
			command: finding.nextCommand,
			commandSafety: safety,
			commandReadiness: readiness,
			sourceSystems: finding.sourceSystems,
			findingIds: [finding.id],
			evidenceRefs: finding.evidenceRefs,
			severity: finding.severity,
			privacyTier: finding.privacyTier,
			rationale: finding.title,
			decisionReason: reason,
			decisionReasons: [reason],
			boundaryEvents: uniqInOrder([finding.boundaryEvent]),
			safetyNote,
			sourceExplanations: sourceExplanations(finding.sourceSystems, sourceFreshness),
			trace: [actionTrace(finding)],
			preview: {
				why: [reason],
				boundary: commandBoundary(safety, safetyNote),
				evidenceRefs: finding.evidenceRefs,
			},
		});
	}
	return [...actions.values()].sort(
		(a, b) =>
			SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
			b.priority - a.priority ||
			a.category.localeCompare(b.category) ||
			a.command.localeCompare(b.command),
	);
}

export function analyzeControlBundle(
	bundle: AfrBundle,
	nowMs = Date.now(),
): ControlReport {
	const findings: ControlFinding[] = [];
	const sources = sourceSystems(bundle.records);
	const freshness = reportFreshness(bundle, nowMs);
	const reportSummary = summary(bundle, nowMs);

	if (bundle.archiveSuffix !== "all") {
		add(findings, {
			id: "missing_all_source_archive",
			kind: "missing_all_source_archive",
			severity: "warning",
			title: "Archive is not all-source",
			detail:
				"This bundle does not look like an AFR all-source archive, so the flight deck cannot compare Codex, bridge-db, notification-hub, cost, eval, artifact, and personal-ops evidence together.",
			sourceSystems: sources,
			privacyTier: strongestPrivacyTier(bundle.records),
			freshness,
			evidenceRefs: [bundle.name],
			nextCommand: "uv run afr-local collect all --limit 50",
			score: 80,
		});
	}

	if (freshness === "stale") {
		add(findings, {
			id: "stale_source",
			kind: "stale_source",
			severity: "warning",
			title: "Archive is stale",
			detail:
				"The newest archive timestamp is more than 24 hours old. Treat its findings as historical until a fresh metadata-only archive is collected intentionally.",
			sourceSystems: sources,
			privacyTier: strongestPrivacyTier(bundle.records),
			freshness,
			evidenceRefs: [bundle.createdAt ?? bundle.name],
			nextCommand: "uv run afr-local collect all --limit 50",
			score: 70,
		});
	}

	if (freshness !== "stale" || bundle.archiveSuffix !== "all") {
		for (const [source, sourceState] of Object.entries(
			reportSummary.sourceFreshness,
		)) {
			if (sourceState.freshness !== "stale") continue;
			add(findings, {
				id: `stale_source:${source}`,
				kind: "stale_source",
				severity: "warning",
				title: `Stale source evidence: ${source}`,
				detail:
					"This source's newest AFR record is more than 24 hours old. Treat source-specific routing and outcome conclusions as stale until a fresh metadata-only archive is collected intentionally.",
				sourceSystems: [source],
				privacyTier: strongestPrivacyTier(
					bundle.records.filter((record) => record.source_system === source),
				),
				freshness: "stale",
				evidenceRefs: [sourceState.newestTimestamp ?? source],
				nextCommand: timelineCommand(source),
				score: 120,
			});
		}
	}

	if (bundle.malformedRecords > 0) {
		add(findings, {
			id: "malformed_records",
			kind: "malformed_records",
			severity: "warning",
			title: `${bundle.malformedRecords} AFR line(s) could not parse`,
			detail:
				"Malformed metadata lines were skipped. The flight deck may be under-reporting the archive.",
			sourceSystems: sources,
			privacyTier: strongestPrivacyTier(bundle.records),
			freshness,
			evidenceRefs: [bundle.name],
			score: 60 + bundle.malformedRecords,
		});
	}

	if (bundle.privacyReport?.ok === false) {
		const violations = bundle.privacyReport.violations?.length ?? 1;
		add(findings, {
			id: "privacy_violation",
			kind: "privacy_violation",
			severity: "critical",
			title: "Privacy report failed",
			detail: `${violations} privacy violation${violations === 1 ? "" : "s"} found. Do not export or share this bundle until it is repaired.`,
			sourceSystems: sources,
			privacyTier: strongestPrivacyTier(bundle.records),
			freshness,
			evidenceRefs: ["privacy-report.afr.json"],
			nextCommand: "uv run afr-local latest summary",
			score: 300 + violations,
		});
	}

	if (bundle.validationReport?.ok === false) {
		const errors = bundle.validationReport.errors?.length ?? 1;
		add(findings, {
			id: "validation_failure",
			kind: "validation_failure",
			severity: "critical",
			title: "Validation report failed",
			detail: `${errors} validation error${errors === 1 ? "" : "s"} found. The archive contract is not safe to trust as a complete control-plane input.`,
			sourceSystems: sources,
			privacyTier: strongestPrivacyTier(bundle.records),
			freshness,
			evidenceRefs: ["validation-report.afr.json"],
			nextCommand: "uv run afr validate <archive>",
			score: 290 + errors,
		});
	}

	if (bundle.validationReport?.ok !== false) {
		const warnings = bundle.validationReport?.warnings?.length ?? 0;
		if (warnings > 0) {
			const warningSummary = summarizeValidationWarnings(
				bundle.validationReport?.warnings ?? [],
			);
			const warningSources =
				warningSummary.sources.length > 0 ? warningSummary.sources : sources;
			const nextCommand =
				warningSummary.dominantSource === "cost-tracker" ||
				warningSummary.dominantBucket === "cost_quality_estimated" ||
				warningSummary.dominantBucket === "correlation_confidence_heuristic"
					? "uv run afr-local latest costs --limit 5"
					: "uv run afr validate <archive>";
			add(findings, {
				id: "validation_warning",
				kind: "validation_warning",
				severity: "warning",
				title: `${warnings} validation warning${warnings === 1 ? "" : "s"}`,
				detail: `The archive schema passed, but validation warnings reduce confidence in source completeness or field quality. Top warning buckets: ${warningSummary.signal}.`,
				sourceSystems: warningSources,
				privacyTier: strongestPrivacyTier(bundle.records),
				freshness: findingFreshnessForSources(
					warningSources,
					reportSummary.sourceFreshness,
					freshness,
				),
				validationSignal: warningSummary.signal,
				evidenceRefs: ["validation-report.afr.json"],
				nextCommand,
				score: 130 + warnings,
			});
		}
	}

	for (const [source, row] of reconciliationRows(
		bundle.reconciliationReport?.sources,
	)) {
		const warnings = row.warnings?.length ?? 0;
		const rowSeverity =
			row.severity === "error" || row.status === "error"
				? "critical"
				: "warning";
		if (
			rowSeverity === "warning" &&
			warnings === 0 &&
			row.status !== "skipped" &&
			row.status !== "warning"
		)
			continue;
		add(findings, {
			id: `reconciliation_warning:${source}`,
			kind: "reconciliation_warning",
			severity: rowSeverity,
			title: `Reconciliation needs attention: ${source}`,
			detail: `Source status is '${row.status ?? "unknown"}'${
				warnings > 0 ? ` with ${warnings} warning code(s)` : ""
			}.`,
			sourceSystems: [source],
			privacyTier: strongestPrivacyTier(bundle.records),
			freshness: findingFreshnessForSources(
				[source],
				reportSummary.sourceFreshness,
				freshness,
			),
			evidenceRefs: ["reconciliation-report.afr.json"],
			nextCommand: row.next_command === undefined
				? reconciliationCommand(source)
				: trustedImportedCommand(row.next_command, source) ?? row.next_command,
			score: rowSeverity === "critical" ? 250 + warnings : 140 + warnings,
		});
	}

	const failureRecords = bundle.records.filter(
		(record) => record.record_type === "failure_marker",
	);
	if (failureRecords.length > 0) {
		add(findings, {
			id: "failure_marker",
			kind: "failure_marker",
			severity: tierForCount(failureRecords.length, 1, 5),
			title: `${failureRecords.length} failure marker${failureRecords.length === 1 ? "" : "s"}`,
			detail:
				"AFR recorded explicit failure markers. Review these before trusting the run as complete.",
			sourceSystems: sourceSystems(failureRecords),
			privacyTier: strongestPrivacyTier(failureRecords),
			freshness: findingFreshnessForSources(
				sourceSystems(failureRecords),
				reportSummary.sourceFreshness,
				freshness,
			),
			outcomeSignal: `${failureRecords.length} failure marker(s)`,
			evidenceRefs: failureRecords.slice(0, 5).map(evidence),
			nextCommand: "uv run afr-local latest failures --limit 5",
			score: 200 + failureRecords.length,
		});
	}

	const failedEvalRecords = bundle.records.filter(
		(record) =>
			record.record_type === "eval_observation" &&
			(record.validation_status === "failed" || record.status === "failed"),
	);
	if (failedEvalRecords.length > 0) {
		const failedTests = failedEvalRecords.reduce(
			(total, record) => total + attributeNumber(record, "tests_failed_count"),
			0,
		);
		const passedInsideFailures = failedEvalRecords.reduce(
			(total, record) => total + attributeNumber(record, "tests_passed_count"),
			0,
		);
		const commandResults = failedEvalRecords.reduce(
			(total, record) => total + attributeNumber(record, "command_results_count"),
			0,
		);
		const failedRange = timeRange(failedEvalRecords);
		const failedTestSignal =
			failedTests > 0
				? `${failedTests} failed test assertion${failedTests === 1 ? "" : "s"}`
				: "failed status without exposed assertion count";
		const passedSignal =
			passedInsideFailures > 0
				? `; ${passedInsideFailures} passed assertion${passedInsideFailures === 1 ? "" : "s"} inside failed observations`
				: "";
		const commandSignal =
			commandResults > 0
				? `; ${commandResults} command result${commandResults === 1 ? "" : "s"}`
				: "";
		const rangeSignal =
			failedRange.oldest && failedRange.newest
				? `; failed window ${failedRange.oldest} to ${failedRange.newest}`
				: "";
		add(findings, {
			id: "eval_failure",
			kind: "eval_failure",
			severity: tierForCount(failedEvalRecords.length, 1, 3),
			title: `${failedEvalRecords.length} eval failure${failedEvalRecords.length === 1 ? "" : "s"}`,
			detail:
				"Evaluation records show failed expectations. Case labels, prompts, outputs, paths, and commands may be intentionally redacted by AFR privacy policy, so route from the aggregate outcome signal before trusting similar work to the same agent path.",
			sourceSystems: sourceSystems(failedEvalRecords),
			privacyTier: strongestPrivacyTier(failedEvalRecords),
			freshness: findingFreshnessForSources(
				sourceSystems(failedEvalRecords),
				reportSummary.sourceFreshness,
				freshness,
			),
			outcomeSignal: `${failedEvalRecords.length} failed eval observation(s); ${failedTestSignal}${passedSignal}${commandSignal}${rangeSignal}`,
			evidenceRefs: failedEvalRecords.slice(0, 5).map(evidence),
			nextCommand: timelineCommand("evals"),
			score: 180 + failedEvalRecords.length + failedTests,
		});
	}

	const pendingHandoffRecords = bundle.records.filter(
		(record) =>
			record.source_system === "bridge-db" &&
			attributeString(record, "handoff_status") === "pending",
	);
	if (pendingHandoffRecords.length > 0) {
		add(findings, {
			id: "bridge_pending_handoff",
			kind: "bridge_pending_handoff",
			severity: tierForCount(pendingHandoffRecords.length, 1, 5),
			title: `${pendingHandoffRecords.length} pending bridge-db handoff${pendingHandoffRecords.length === 1 ? "" : "s"}`,
			detail:
				"Bridge-db handoff records indicate pending work that may need pickup, clearing, or provenance review before the operating layer is quiet.",
			sourceSystems: ["bridge-db"],
			privacyTier: strongestPrivacyTier(pendingHandoffRecords),
			freshness: findingFreshnessForSources(
				["bridge-db"],
				reportSummary.sourceFreshness,
				freshness,
			),
			boundaryEvent:
				actionReasonForSource("bridge-db") ?? "bridge handoff pressure",
			outcomeSignal: `${pendingHandoffRecords.length} pending handoff record(s)`,
			evidenceRefs: pendingHandoffRecords.slice(0, 5).map(evidence),
			nextCommand: "bridge:attention",
			score: 170 + pendingHandoffRecords.length,
		});
	}

	const costRecords = bundle.records.filter(
		(record) =>
			record.record_type === "cost_observation" ||
			record.cost_quality === "estimated" ||
			record.status === "estimated" ||
			record.validation_status === "estimated",
	);
	if (costRecords.length > 0) {
		const estimated = costRecords.filter(
			(record) =>
				record.cost_quality === "estimated" ||
				record.status === "estimated" ||
				record.validation_status === "estimated",
		).length;
		const total = numberTotal(costRecords, "amount_usd");
		add(findings, {
			id: "cost_attention",
			kind: "cost_attention",
			severity: estimated > 0 ? "warning" : "info",
			title: `${costRecords.length} cost signal${costRecords.length === 1 ? "" : "s"}`,
			detail:
				estimated > 0
					? "Cost observations include estimated values. Treat them as routing evidence, not invoices, and compare them against outcome/failure markers."
					: "Authoritative cost observations are present. Treat them as routing evidence, not invoices, and compare them against outcome/failure markers.",
			sourceSystems: sourceSystems(costRecords),
			privacyTier: strongestPrivacyTier(costRecords),
			freshness: findingFreshnessForSources(
				sourceSystems(costRecords),
				reportSummary.sourceFreshness,
				freshness,
			),
			costSignal: `${total > 0 ? `${money(total)} across ` : ""}${costRecords.length} cost observation(s)${
				estimated > 0 ? `; ${estimated} estimated` : ""
			}`,
			evidenceRefs: costRecords.slice(0, 5).map(evidence),
			nextCommand: "uv run afr-local latest costs --limit 5",
			score: (estimated > 0 ? 145 : 50) + costRecords.length,
		});
	}

	const boundaryRecords = bundle.records.filter((record) => {
		const marker = `${record.record_type ?? ""} ${record.span_kind ?? ""} ${
			record.event_kind ?? ""
		} ${record.summary ?? ""}`.toLowerCase();
		return (
			marker.includes("hook") ||
			marker.includes("permission") ||
			marker.includes("guard") ||
			marker.includes("handoff") ||
			marker.includes("mcp")
		);
	});
	for (const source of sourceSystems(boundaryRecords)) {
		const sourceBoundaryRecords = boundaryRecords.filter(
			(record) => record.source_system === source,
		);
		add(findings, {
			id: `boundary_event:${source}`,
			kind: "boundary_event",
			severity: "info",
			title: `${sourceBoundaryRecords.length} boundary/control event${sourceBoundaryRecords.length === 1 ? "" : "s"}: ${source}`,
			detail:
				"The archive includes governance-shaped events such as hooks, permissions, MCP, guardrails, or handoffs.",
			sourceSystems: [source],
			privacyTier: strongestPrivacyTier(sourceBoundaryRecords),
			freshness: findingFreshnessForSources(
				[source],
				reportSummary.sourceFreshness,
				freshness,
			),
			boundaryEvent:
				actionReasonForSource(source) ?? "hook/permission/MCP/handoff signal",
			evidenceRefs: sourceBoundaryRecords.slice(0, 5).map(evidence),
			nextCommand: timelineCommand(source),
			score: 40 + sourceBoundaryRecords.length,
		});
	}

	findings.sort(
		(a, b) =>
			SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
			b.score - a.score ||
			(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
	);

	return {
		summary: reportSummary,
		findings,
		actions: buildActions(findings, reportSummary.sourceFreshness),
	};
}

export function exportRunnableReadOnlyCommands(
	actions: ControlAction[],
): ControlCommandExport {
	const commands: string[] = [];
	const excludedCounts = new Map<string, number>();
	for (const action of actions) {
		if (
			action.commandSafety === "read_only" &&
			action.commandReadiness.state === "runnable_now"
		) {
			commands.push(action.command);
			continue;
		}
		const reason =
			action.commandReadiness.state !== "runnable_now"
				? action.commandReadiness.state
				: action.commandSafety;
		excludedCounts.set(reason, (excludedCounts.get(reason) ?? 0) + 1);
	}
	const text =
		commands.length > 0
			? [
					"# Decision Flight Deck runnable read-only commands",
					...commands,
				].join("\n")
			: "";
	return {
		commands,
		text,
		includedCount: commands.length,
		excludedCount: actions.length - commands.length,
		excludedReasons: [...excludedCounts.entries()].map(([reason, count]) => ({
			reason: reason as ControlCommandExport["excludedReasons"][number]["reason"],
			count,
		})),
	};
}

export function buildCommandSafetyLedger(
	actions: ControlAction[],
): ControlCommandSafetyLedger {
	const safetyOrder: ControlActionSafety[] = [
		"read_only",
		"local_write",
		"external_write",
		"unknown",
	];
	const groups = safetyOrder.map((safety) => ({
		safety,
		actions: actions
			.filter((action) => action.commandSafety === safety)
			.map((action) => ({
				id: action.id,
				title: action.title,
				command: action.command,
				readiness: action.commandReadiness,
				exportEligible:
					action.commandSafety === "read_only" &&
					action.commandReadiness.state === "runnable_now",
			})),
	}));
	return {
		groups,
		totalCount: actions.length,
		exportEligibleCount: groups
			.flatMap((group) => group.actions)
			.filter((action) => action.exportEligible).length,
	};
}

function commandDeltaAction(action: ControlAction) {
	return {
		command: action.command,
		title: action.title,
		safety: action.commandSafety,
		readiness: action.commandReadiness,
	};
}

function readinessChanged(
	before: ControlActionReadiness,
	after: ControlActionReadiness,
): boolean {
	return before.state !== after.state || before.reason !== after.reason;
}

export function compareCommandActions(
	beforeActions: ControlAction[],
	afterActions: ControlAction[],
): ControlCommandDeltaPreview {
	const beforeByCommand = new Map(
		beforeActions.map((action) => [action.command, action]),
	);
	const afterByCommand = new Map(
		afterActions.map((action) => [action.command, action]),
	);
	const appeared = afterActions
		.filter((action) => !beforeByCommand.has(action.command))
		.map(commandDeltaAction);
	const disappeared = beforeActions
		.filter((action) => !afterByCommand.has(action.command))
		.map(commandDeltaAction);
	const changed = afterActions.flatMap((after) => {
		const before = beforeByCommand.get(after.command);
		if (!before) return [];
		if (
			before.title === after.title &&
			before.commandSafety === after.commandSafety &&
			!readinessChanged(before.commandReadiness, after.commandReadiness)
		) {
			return [];
		}
		return [
			{
				command: after.command,
				beforeTitle: before.title,
				afterTitle: after.title,
				beforeSafety: before.commandSafety,
				afterSafety: after.commandSafety,
				beforeReadiness: before.commandReadiness,
				afterReadiness: after.commandReadiness,
			},
		];
	});
	return {
		appeared,
		disappeared,
		changed,
		unchangedCount: afterActions.filter((after) => {
			const before = beforeByCommand.get(after.command);
			if (!before) return false;
			return (
				before.title === after.title &&
				before.commandSafety === after.commandSafety &&
				!readinessChanged(before.commandReadiness, after.commandReadiness)
			);
		}).length,
		totalBefore: beforeActions.length,
		totalAfter: afterActions.length,
	};
}

function isMetadataEvidenceRef(ref: string): boolean {
	const trimmed = ref.trim();
	return (
		trimmed.length > 0 &&
		trimmed.length <= 200 &&
		!trimmed.includes("\n") &&
		!trimmed.includes("\r") &&
		!trimmed.startsWith("{") &&
		!trimmed.startsWith("[")
	);
}

function evidenceRefSource(ref: string, sourceSystems: string[]): string {
	const [prefix] = ref.split(":", 1);
	if (prefix && sourceSystems.includes(prefix)) return prefix;
	if (prefix && prefix !== ref && /^[a-z][a-z0-9._-]*$/i.test(prefix)) {
		return prefix;
	}
	if (
		/^\d{4}-\d{2}-\d{2}T/.test(ref) ||
		/\.(json|jsonl)$/i.test(ref)
	) {
		return "metadata";
	}
	if (sourceSystems.length === 1) return sourceSystems[0] ?? "metadata";
	return "metadata";
}

export function exportMetadataEvidenceRefs(input: {
	sourceSystems: string[];
	evidenceRefs: string[];
	title?: string;
}): ControlEvidenceRefExport {
	const groups = new Map<string, string[]>();
	let excludedCount = 0;
	for (const ref of uniqInOrder(input.evidenceRefs)) {
		if (!isMetadataEvidenceRef(ref)) {
			excludedCount += 1;
			continue;
		}
		const source = evidenceRefSource(ref, input.sourceSystems);
		groups.set(source, [...(groups.get(source) ?? []), ref]);
	}
	const grouped = [...groups.entries()].map(([source, refs]) => ({
		source,
		refs,
	}));
	const text =
		grouped.length > 0
			? [
					`# Decision Flight Deck evidence refs${input.title ? `: ${input.title}` : ""}`,
					...grouped.flatMap((group) => [
						`## ${group.source}`,
						...group.refs.map((ref) => `- ${ref}`),
					]),
				].join("\n")
			: "";
	return {
		groups: grouped,
		text,
		includedCount: grouped.reduce((total, group) => total + group.refs.length, 0),
		excludedCount,
	};
}

export function buildActionBundlePreview(
	action: ControlAction,
): ControlActionBundlePreview {
	const evidenceExport = exportMetadataEvidenceRefs({
		sourceSystems: action.sourceSystems,
		evidenceRefs: action.evidenceRefs,
		title: action.title,
	});
	return {
		commandExportEligible:
			action.commandSafety === "read_only" &&
			action.commandReadiness.state === "runnable_now",
		commandSafety: action.commandSafety,
		commandReadiness: action.commandReadiness,
		command: action.command,
		boundary: action.preview.boundary,
		evidenceRefCount: evidenceExport.includedCount,
		excludedEvidenceRefCount: evidenceExport.excludedCount,
		evidenceSources: evidenceExport.groups.map((group) => group.source),
	};
}

function actionTraceLines(action: ControlAction): string[] {
	return action.trace.map((trace) => {
		const signals = [
			trace.boundaryEvent ? `boundary=${trace.boundaryEvent}` : null,
			trace.costSignal ? `cost=${trace.costSignal}` : null,
			trace.validationSignal ? `validation=${trace.validationSignal}` : null,
			trace.outcomeSignal ? `outcome=${trace.outcomeSignal}` : null,
		].filter(Boolean);
		return [
			`- ${trace.kind} [${trace.severity}]`,
			`sources=${trace.sourceSystems.join(",") || "none"}`,
			`refs=${trace.evidenceRefCount}`,
			...signals,
		].join(" / ");
	});
}

export function exportActionBundle(action: ControlAction): ControlActionBundleExport {
	const preview = buildActionBundlePreview(action);
	if (!preview.commandExportEligible) {
		return {
			preview,
			text: "",
		};
	}
	const evidenceExport = exportMetadataEvidenceRefs({
		sourceSystems: action.sourceSystems,
		evidenceRefs: action.evidenceRefs,
		title: action.title,
	});
	const refsBlock =
		evidenceExport.groups.length > 0
			? evidenceExport.groups
					.flatMap((group) => [
						`## ${group.source}`,
						...group.refs.map((ref) => `- ${ref}`),
					])
					.join("\n")
			: "none";
	return {
		preview,
		text: [
			`# Decision Flight Deck action bundle: ${action.title}`,
			"## Command",
			action.command,
			"## Preflight",
			`- export: eligible`,
			`- safety: ${action.commandSafety}`,
			`- readiness: ${action.commandReadiness.state}`,
			`- boundary: ${action.preview.boundary}`,
			`- metadata refs: ${preview.evidenceRefCount}`,
			`- excluded refs: ${preview.excludedEvidenceRefCount}`,
			"## Why this command exists",
			...actionTraceLines(action),
			"## Evidence refs",
			refsBlock,
		].join("\n"),
	};
}

function sectionText(lines: string[], heading: string): string {
	const start = lines.findIndex((line) => line.trim() === `## ${heading}`);
	if (start < 0) return "";
	const out: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (line.startsWith("## ")) break;
		out.push(line);
	}
	return out.join("\n").trim();
}

function parseActionBundleText(text: string): {
	title: string | null;
	command: string | null;
	evidenceRefs: string[];
	safety: ControlActionSafety | null;
	readiness: ControlActionReadiness["state"] | null;
} {
	const lines = text.split(/\r?\n/);
	const heading = lines.find((line) =>
		line.startsWith("# Decision Flight Deck action bundle: "),
	);
	const title = heading
		? heading.replace("# Decision Flight Deck action bundle: ", "").trim() || null
		: null;
	const command = sectionText(lines, "Command").split(/\r?\n/)[0]?.trim() || null;
	const evidenceStart = lines.findIndex(
		(line) => line.trim() === "## Evidence refs",
	);
	const evidenceLines = evidenceStart >= 0 ? lines.slice(evidenceStart + 1) : [];
	const preflightLines = sectionText(lines, "Preflight")
		.split(/\r?\n/)
		.map((line) => line.trim());
	const preflightValue = (key: string): string | null => {
		const prefix = `- ${key}: `;
		const line = preflightLines.find((item) => item.startsWith(prefix));
		return line ? line.slice(prefix.length).trim() || null : null;
	};
	const safety = preflightValue("safety");
	const readiness = preflightValue("readiness");
	const evidenceRefs = evidenceLines
		.map((line) => line.trim())
		.filter((line) => line.startsWith("- "))
		.map((line) => line.slice(2).trim())
		.filter(Boolean);
	return {
		title,
		command,
		evidenceRefs: uniqInOrder(evidenceRefs),
		safety:
			safety === "read_only" ||
			safety === "local_write" ||
			safety === "external_write" ||
			safety === "unknown"
				? safety
				: null,
		readiness:
			readiness === "runnable_now" ||
			readiness === "needs_placeholder" ||
			readiness === "needs_approval"
				? readiness
				: null,
	};
}

function replayEmpty(status: ControlActionBundleReplayPreview["status"], input: {
	command?: string | null;
	title?: string | null;
	importedEvidenceRefs?: string[];
	missingEvidenceRefs?: string[];
	warnings: string[];
	commandScope?: ControlActionBundleReplayPreview["commandScope"];
	commandDrift?: string[];
	operatorHint?: string;
}): ControlActionBundleReplayPreview {
	return {
		status,
		command: input.command ?? null,
		title: input.title ?? null,
		matchedActionId: null,
		matchedActionTitle: null,
		commandScope: input.commandScope ?? "missing_from_archive",
		commandDrift: input.commandDrift ?? [],
		importedEvidenceRefs: input.importedEvidenceRefs ?? [],
		missingEvidenceRefs: input.missingEvidenceRefs ?? [],
		sourceFreshness: [],
		warnings: input.warnings,
		operatorHint: input.operatorHint ?? replayOperatorHint(status),
	};
}

function replayOperatorHint(
	status: ControlActionBundleReplayPreview["status"],
): string {
	switch (status) {
		case "empty":
			return "Paste an action bundle to check whether its command still matches this archive.";
		case "invalid":
			return "Copy a fresh action bundle from the deck before using this replay preview.";
		case "matched":
			return "Command still matches this context; review warnings before copying or running it.";
		case "hidden_by_preset":
			return "Switch to the all-source view or the command's source preset to inspect this action.";
		case "command_missing":
			return "Inspect the loaded archive or refresh local AFR evidence before reusing this command.";
		case "blocked":
			return "Do not run this from the replay preview; resolve the readiness or approval blocker first.";
	}
}

function commandDriftForParsedBundle(
	parsed: ReturnType<typeof parseActionBundleText>,
	action: ControlAction,
): string[] {
	const drift: string[] = [];
	if (parsed.title && parsed.title !== action.title) {
		drift.push(`Title changed: ${parsed.title} -> ${action.title}`);
	}
	if (parsed.safety && parsed.safety !== action.commandSafety) {
		drift.push(`Safety changed: ${parsed.safety} -> ${action.commandSafety}`);
	}
	if (parsed.readiness && parsed.readiness !== action.commandReadiness.state) {
		drift.push(
			`Readiness changed: ${parsed.readiness} -> ${action.commandReadiness.state}`,
		);
	}
	return drift;
}

export function previewImportedActionBundle(
	text: string,
	report: ControlReport,
	fullReport: ControlReport = report,
): ControlActionBundleReplayPreview {
	if (!text.trim()) {
		return replayEmpty("empty", {
			warnings: ["Paste an action bundle to preview it."],
		});
	}
	const parsed = parseActionBundleText(text);
	if (!parsed.command) {
		return replayEmpty("invalid", {
			title: parsed.title,
			importedEvidenceRefs: parsed.evidenceRefs,
			missingEvidenceRefs: parsed.evidenceRefs,
			warnings: ["No command section found in pasted bundle."],
		});
	}
	const action = report.actions.find((candidate) => candidate.command === parsed.command);
	if (!action) {
		const archiveAction = fullReport.actions.find(
			(candidate) => candidate.command === parsed.command,
		);
		if (archiveAction) {
			const drift = commandDriftForParsedBundle(parsed, archiveAction);
			return {
				status: "hidden_by_preset",
				command: parsed.command,
				title: parsed.title,
				matchedActionId: archiveAction.id,
				matchedActionTitle: archiveAction.title,
				commandScope: "hidden_by_preset",
				commandDrift: drift,
				importedEvidenceRefs: parsed.evidenceRefs,
				missingEvidenceRefs: [],
				sourceFreshness: archiveAction.sourceExplanations,
				warnings: [
					"Command exists in the loaded AFR archive but is hidden by the active source preset.",
					...drift,
				],
				operatorHint: replayOperatorHint("hidden_by_preset"),
			};
		}
		return replayEmpty("command_missing", {
			command: parsed.command,
			title: parsed.title,
			importedEvidenceRefs: parsed.evidenceRefs,
			missingEvidenceRefs: parsed.evidenceRefs,
			commandScope: "missing_from_archive",
			warnings: ["Command is not present in the currently loaded AFR evidence."],
		});
	}
	const currentRefs = new Set(
		exportMetadataEvidenceRefs({
			sourceSystems: action.sourceSystems,
			evidenceRefs: action.evidenceRefs,
			title: action.title,
		}).groups.flatMap((group) => group.refs),
	);
	const missingEvidenceRefs = parsed.evidenceRefs.filter((ref) => !currentRefs.has(ref));
	const replayPreview = buildActionBundlePreview(action);
	const commandDrift = commandDriftForParsedBundle(parsed, action);
	const warnings = [
		...commandDrift,
		...missingEvidenceRefs.map((ref) => `Missing metadata ref: ${ref}`),
		...action.sourceExplanations
			.filter((row) => row.freshness !== "fresh" && row.freshness !== "historical")
			.map((row) => `${row.source} is ${row.freshness}: ${row.freshnessReason}`),
	];
	if (!replayPreview.commandExportEligible) {
		warnings.push(replayPreview.commandReadiness.reason);
	}
	return {
		status: replayPreview.commandExportEligible ? "matched" : "blocked",
		command: parsed.command,
		title: parsed.title,
		matchedActionId: action.id,
		matchedActionTitle: action.title,
		commandScope: "current_context",
		commandDrift,
		importedEvidenceRefs: parsed.evidenceRefs,
		missingEvidenceRefs,
		sourceFreshness: action.sourceExplanations,
		warnings,
		operatorHint: replayOperatorHint(
			replayPreview.commandExportEligible ? "matched" : "blocked",
		),
	};
}

function decisionNoteEvidenceRefs(
	report: ControlReport,
	replayPreview: ControlActionBundleReplayPreview | null,
): string[] {
	return uniqInOrder([
		...report.findings.slice(0, 5).flatMap((finding) => finding.evidenceRefs),
		...report.actions.slice(0, 3).flatMap((action) => action.evidenceRefs),
		...(replayPreview?.importedEvidenceRefs ?? []),
	]);
}

function compactSignals(action: ControlAction): string {
	return uniqInOrder(
		action.trace.flatMap((trace) => [
			trace.boundaryEvent ? `boundary=${trace.boundaryEvent}` : undefined,
			trace.costSignal ? `cost=${trace.costSignal}` : undefined,
			trace.validationSignal ? `validation=${trace.validationSignal}` : undefined,
			trace.outcomeSignal ? `outcome=${trace.outcomeSignal}` : undefined,
		]),
	).join(" / ");
}

function decisionPressureLines(actions: ControlAction[]): string[] {
	if (actions.length === 0) return ["none"];
	return actions.map((action, index) => {
		const freshness = action.sourceExplanations
			.map((row) => `${row.source} ${row.freshness}`)
			.join(" / ");
		const signals = compactSignals(action);
		return [
			`${index + 1}. ${action.title}`,
			`reasons=${action.decisionReasons.join(" / ") || "none"}`,
			`sources=${action.sourceSystems.join(",") || "none"}`,
			`freshness=${freshness || "unknown"}`,
			signals ? `signals=${signals}` : null,
			`command=${action.command}`,
		]
			.filter(Boolean)
			.join(" / ");
	});
}

export function exportDecisionNote(input: {
	report: ControlReport;
	archiveName: string;
	replayPreview?: ControlActionBundleReplayPreview | null;
	fullReport?: ControlReport | null;
	emptyPresetGuidance?: ControlPresetEmptyGuidance | null;
}): ControlDecisionNoteExport {
	const {
		report,
		archiveName,
		replayPreview = null,
		fullReport = null,
		emptyPresetGuidance = null,
	} = input;
	const topFindings = report.findings.slice(0, 5);
	const topActions = report.actions.slice(0, 3);
	const hiddenFindings =
		fullReport && fullReport !== report
			? fullReport.findings.filter(
					(finding) => !report.findings.some((item) => item.id === finding.id),
				)
			: [];
	const hiddenActions =
		fullReport && fullReport !== report
			? fullReport.actions.filter(
					(action) => !report.actions.some((item) => item.id === action.id),
				)
			: [];
	const evidenceExport = exportMetadataEvidenceRefs({
		sourceSystems: report.summary.sourceSystems,
		evidenceRefs: decisionNoteEvidenceRefs(report, replayPreview),
		title: "Decision note",
	});
	const scopeLines =
		hiddenFindings.length > 0 || hiddenActions.length > 0
			? [
					`- active view findings: ${report.findings.length} of ${fullReport?.findings.length ?? report.findings.length}`,
					`- active view actions: ${report.actions.length} of ${fullReport?.actions.length ?? report.actions.length}`,
					`- hidden findings: ${hiddenFindings.length}`,
					`- hidden actions: ${hiddenActions.length}`,
					`- hidden action titles: ${
						hiddenActions.length > 0
							? hiddenActions
									.slice(0, 5)
									.map((action) => action.title)
									.join(" / ")
							: "none"
					}`,
					"- note: filtered view is not an all-clear; switch to all-source for complete context.",
				]
			: ["- active view includes all loaded findings/actions."];
	const replayLines = replayPreview
		? [
				`- status: ${replayPreview.status}`,
				`- scope: ${replayPreview.commandScope}`,
				`- command: ${replayPreview.command ?? "none"}`,
				`- match: ${replayPreview.matchedActionTitle ?? "none"}`,
				`- drift: ${
					replayPreview.commandDrift.length > 0
						? replayPreview.commandDrift.join(" / ")
						: "none"
				}`,
				`- missing refs: ${replayPreview.missingEvidenceRefs.length}`,
				`- warnings: ${
					replayPreview.warnings.length > 0
						? replayPreview.warnings.join(" / ")
						: "none"
				}`,
				`- next: ${replayPreview.operatorHint}`,
			]
		: ["- status: no pasted bundle preview"];
	const text = [
		"# Decision Flight Deck Note",
		`- archive: ${archiveName}`,
		`- records: ${report.summary.recordCount}`,
		`- findings: ${report.findings.length}`,
		`- actions: ${report.actions.length}`,
		`- privacy: ${report.summary.privacyOk === null ? "missing" : report.summary.privacyOk ? "ok" : "failed"}`,
		`- validation: ${report.summary.validationOk === null ? "missing" : report.summary.validationOk ? "ok" : "failed"}`,
		`- reconciliation: ${report.summary.reconciliationOk === null ? "missing" : report.summary.reconciliationOk ? "ok" : "failed"}`,
		"",
		"## Decision Pressure Map",
		...decisionPressureLines(topActions),
		"",
		"## Scope Caveat",
		...scopeLines,
		"",
		...(emptyPresetGuidance
			? [
					"## Empty Preset Guidance",
					`- title: ${emptyPresetGuidance.title}`,
					`- detail: ${emptyPresetGuidance.detail}`,
					`- safe inspect command: ${emptyPresetGuidance.command}`,
					"",
				]
			: []),
		"## Top Findings",
		...(topFindings.length > 0
			? topFindings.map(
					(finding, index) =>
						`${index + 1}. [${finding.severity}] ${finding.title} — ${finding.detail}`,
				)
			: ["none"]),
		"",
		"## Next Actions",
		...(topActions.length > 0
			? topActions.flatMap((action, index) => [
					`${index + 1}. ${action.title} — ${action.command} (${action.commandSafety}, ${action.commandReadiness.state})`,
					...actionTraceLines(action).map((line) => `   ${line}`),
				])
			: ["none"]),
		"",
		"## Replay Preview",
		...replayLines,
		"",
		"## Metadata Evidence Refs",
		evidenceExport.text
			? evidenceExport.text.replace(/^# Decision Flight Deck evidence refs: Decision note\n/, "")
			: "none",
	].join("\n");
	return {
		text,
		findingCount: topFindings.length,
		actionCount: topActions.length,
		evidenceRefCount: evidenceExport.includedCount,
		scope: {
			includedEvidenceRefs: evidenceExport.groups.flatMap((group) => group.refs),
			excludedEvidenceRefCount: evidenceExport.excludedCount,
			evidenceSources: evidenceExport.groups.map((group) => group.source),
			privacyTierCounts: report.summary.privacyTierCounts,
			hiddenFindingCount: hiddenFindings.length,
			hiddenActionCount: hiddenActions.length,
		},
	};
}

function sourceMatchesPreset(source: string, preset: ControlSourcePreset): boolean {
	const normalized = source.toLowerCase().replaceAll("_", "-");
	if (preset === "all") return true;
	if (preset === "bridge-db") return normalized === "bridge-db";
	if (preset === "evals") return normalized === "evals";
	if (preset === "cost") return normalized.includes("cost");
	return normalized.includes("hook") || normalized.includes("mcp");
}

function presetInspectSource(preset: ControlSourcePreset): string {
	if (preset === "bridge-db") return "bridge-db";
	if (preset === "evals") return "evals";
	if (preset === "cost") return "cost-tracker";
	if (preset === "hooks-mcp") return "mcp";
	return "all";
}

function presetLabel(preset: ControlSourcePreset): string {
	if (preset === "hooks-mcp") return "hooks/MCP";
	return preset;
}

function anySourceMatchesPreset(
	sources: string[],
	preset: ControlSourcePreset,
): boolean {
	return preset === "all" || sources.some((source) => sourceMatchesPreset(source, preset));
}

function filteredCounts(values: string[]): Record<string, number> {
	return countBy(values.filter(Boolean));
}

export function filterControlReportBySourcePreset(
	report: ControlReport,
	preset: ControlSourcePreset,
): ControlReport {
	if (preset === "all") return report;
	const findings = report.findings.filter((finding) =>
		anySourceMatchesPreset(finding.sourceSystems, preset),
	);
	const findingIds = new Set(findings.map((finding) => finding.id));
	const actions = report.actions.filter(
		(action) =>
			anySourceMatchesPreset(action.sourceSystems, preset) ||
			action.findingIds.some((id) => findingIds.has(id)),
	);
	const sourceFreshness = Object.fromEntries(
		Object.entries(report.summary.sourceFreshness).filter(([source]) =>
			sourceMatchesPreset(source, preset),
		),
	);
	const sourceSystems = uniq([
		...Object.keys(sourceFreshness),
		...findings.flatMap((finding) => finding.sourceSystems),
		...actions.flatMap((action) => action.sourceSystems),
	]).filter((source) => sourceMatchesPreset(source, preset));
	return {
		summary: {
			...report.summary,
			sourceSystems,
			sourceFreshness,
			privacyTierCounts: filteredCounts(findings.map((finding) => finding.privacyTier)),
			statusCounts: report.summary.statusCounts,
			failureRecordCount: findings.filter((finding) =>
				["failure_marker", "eval_failure"].includes(finding.kind),
			).length,
			costRecordCount: findings.filter((finding) => finding.kind === "cost_attention")
				.length,
			decisionRecordCount: actions.length,
		},
		findings,
		actions,
	};
}

export function emptyPresetGuidance(
	preset: ControlSourcePreset,
	report: ControlReport,
): ControlPresetEmptyGuidance | null {
	if (preset === "all" || report.findings.length > 0 || report.actions.length > 0) {
		return null;
	}
	const source = presetInspectSource(preset);
	const label = presetLabel(preset);
	const sourceKnown = report.summary.sourceSystems.some((item) =>
		sourceMatchesPreset(item, preset),
	);
	return {
		title: `${label} has no active control findings`,
		detail: sourceKnown
			? `The loaded AFR archive has ${label} metadata, but no findings or actions matched this preset.`
			: `The loaded AFR archive has no ${label} metadata matching this preset.`,
		command: timelineCommand(source),
	};
}
