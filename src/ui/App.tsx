import { useCallback, useMemo, useRef, useState } from "react";

import { claimFindings } from "../core/claims/finding.ts";
import { detect, rankFindings } from "../core/detect/engine.ts";
import { diffRuns } from "../core/diff/run-diff.ts";
import type { RunDiff } from "../core/diff/types.ts";
import type { Finding } from "../core/detect/types.ts";
import { type Harness, parseTranscript } from "../core/parse.ts";
import { sessionEdits } from "../core/landed/edits.ts";
import { openResult, type LandedView } from "../core/landed/result.ts";
import { openRestarts, type RestartView } from "../core/restarts/result.ts";
import type { ResultFile } from "../core/results.ts";
import type { Step, Trace } from "../core/types.ts";
import { buildTimeline, type TimelineView } from "../core/view/timeline.ts";
import { DropZone, type DropPayload } from "./components/DropZone.tsx";
import { FindingsPanel } from "./components/FindingsPanel.tsx";
import { LandedPanel } from "./components/LandedPanel.tsx";
import { RestartLamps } from "./components/RestartLamps.tsx";
import { type LoadedRun, RunDiffLoader } from "./components/RunDiffLoader.tsx";
import { RunDiffView } from "./components/RunDiffView.tsx";
import { RunHeader } from "./components/RunHeader.tsx";
import { StepInspector } from "./components/StepInspector.tsx";
import { TimeStripView } from "./components/TimeStrip.tsx";
import { Waterfall } from "./components/Waterfall.tsx";
import { noStepsMessage } from "./format.ts";
import { buildTimeStrip, type TimeStrip } from "../core/wait-anatomy/time-strip.ts";

interface LoadedSession {
	mode: "session";
	fileName: string;
	harness: Harness;
	trace: Trace;
	findings: Finding[];
	timeline: TimelineView;
	strip: TimeStrip;
	/** The file of every edit in the session, by its step. */
	edits: Map<string, string>;
	beside: Beside;
}

/** What the result files dropped with a session, or later, show beside it: a view, or why there is none. */
interface Beside {
	landed?: LandedView | string;
	restarts?: RestartView | string;
}

function openOne<T>(already: T | string | undefined, open: () => T): T | string {
	if (already !== undefined) return "Two results at once. Open one of them.";
	try { return open(); } catch (e) { return e instanceof Error ? e.message : String(e); }
}

/** Each kind of result file has its case here. */
export function openResults(results: readonly ResultFile[], { trace, edits }: Pick<LoadedSession, "trace" | "edits">): Beside {
	const beside: Beside = {};
	for (const { kind, text } of results) {
		switch (kind) {
			case "agent-session-replay-landed":
				beside.landed = openOne(beside.landed, () => openResult(text, trace.run, edits));
				break;
			case "sank":
				beside.restarts = openOne(beside.restarts, () => openRestarts(text, trace));
		}
	}
	return beside;
}

interface LoadedDiff {
	mode: "diff";
	fileName: string;
	leftFile: string;
	rightFile: string;
	diff: RunDiff;
	leftTrace: Trace;
	rightTrace: Trace;
}

type Loaded = LoadedSession | LoadedDiff;

export function App() {
	const [loaded, setLoaded] = useState<Loaded | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
	const [focusedFindingId, setFocusedFindingId] = useState<string | null>(null);
	const [comparing, setComparing] = useState(false);
	const [lastPair, setLastPair] = useState<{ left: LoadedRun; right: LoadedRun } | null>(null);
	const inspectorOpenerRef = useRef<HTMLElement | null>(null);

	const load = useCallback((payload: DropPayload) => {
		try {
			if (!payload.session) {
				setError("This is a result. Drop it together with its session.");
				return;
			}
			const { harness, trace } = parseTranscript(payload.session.text);
			if (trace.steps.length === 0) {
				setError(noStepsMessage(trace));
				return;
			}
			const findings = rankFindings([...detect(trace), ...claimFindings(trace, payload.session.text)]);
			const timeline = buildTimeline(trace, findings);
			const edits = new Map(sessionEdits(trace).map((edit) => [edit.stepId, edit.file]));
			setLoaded({
				mode: "session",
				fileName: payload.session.name,
				harness,
				trace,
				findings,
				timeline,
				strip: buildTimeStrip(trace),
				edits,
				beside: openResults(payload.results, { trace, edits }),
			});
			setSelectedStepId(null);
			setFocusedFindingId(null);
			setError(null);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
	}, []);

	/** The session can have changed by the time a file is read, so it says for which one it was chosen. */
	const addResults = useCallback((trace: Trace, results: ResultFile[]) => {
		setLoaded((now) => now?.mode === "session" && now.trace === trace
			? { ...now, beside: { ...now.beside, ...(results.length ? openResults(results, now) : { landed: "There is no result in that file that this app knows." }) } }
			: now);
	}, []);

	const compare = useCallback((left: LoadedRun, right: LoadedRun) => {
		try {
			const diff = diffRuns(left.trace, right.trace);
			setLastPair({ left, right });
			setLoaded({
				mode: "diff",
				fileName: `${left.fileName} vs ${right.fileName}`,
				leftFile: left.fileName,
				rightFile: right.fileName,
				diff,
				leftTrace: left.trace,
				rightTrace: right.trace,
			});
			setComparing(false);
			setError(null);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
	}, []);

	const selectedStep = useMemo<Step | null>(() => {
		if (!loaded || loaded.mode !== "session" || !selectedStepId) return null;
		return loaded.trace.steps.find((s) => s.step_id === selectedStepId) ?? null;
	}, [loaded, selectedStepId]);

	const rememberInspectorOpener = useCallback(() => {
		if (document.activeElement instanceof HTMLElement) {
			inspectorOpenerRef.current = document.activeElement;
		}
	}, []);

	const selectStep = useCallback(
		(stepId: string) => {
			rememberInspectorOpener();
			setSelectedStepId(stepId);
		},
		[rememberInspectorOpener],
	);

	const focusFinding = useCallback((f: Finding) => {
		rememberInspectorOpener();
		setFocusedFindingId(f.id);
		setSelectedStepId(f.step_ids[0] ?? null);
	}, [rememberInspectorOpener]);

	const closeInspector = useCallback(() => {
		setSelectedStepId(null);
		requestAnimationFrame(() => {
			const opener = inspectorOpenerRef.current;
			if (opener?.isConnected) opener.focus();
		});
	}, []);

	return (
		<div className="app">
			<header className="topbar">
				<div className="topbar__brand">
					<span className="rec" aria-hidden="true" />
					<h1 className="topbar__title">Agent Session Replay</h1>
				</div>
				{loaded ? (
					<div className="topbar__meta">
						<span className="chip chip--harness">
							{loaded.mode === "session" ? loaded.harness : "run diff"}
						</span>
						{loaded.mode === "session" ? (
							<span>{loaded.trace.run.model ?? "—"}</span>
						) : (
							<span>
								{loaded.diff.left.label} vs {loaded.diff.right.label}
							</span>
						)}
						<span title={loaded.fileName}>
							{loaded.mode === "session"
								? loaded.trace.run.run_id.slice(0, 12)
								: `${loaded.diff.rows.length} aligned rows`}
						</span>
						{loaded.mode === "session" && loaded.trace.malformed_lines ? (
							<span
								className="chip chip--warn"
								title={`${loaded.trace.malformed_lines} transcript line(s) could not be parsed and were skipped — this view may under-report`}
							>
								⚠ {loaded.trace.malformed_lines} unparsed
							</span>
						) : null}
						{loaded.mode === "session" && loaded.trace.unknown_lines ? (
							<span
								className="chip chip--warn"
								title={`${loaded.trace.unknown_lines} transcript line(s) hold something this viewer does not fully understand. What they hold may be missing here or only partly shown — this view may under-report`}
							>
								⚠ {loaded.trace.unknown_lines} unknown
							</span>
						) : null}
						{loaded.mode === "session" && loaded.trace.unsupported_records ? (
							<span
								className="chip chip--warn"
								title={`${loaded.trace.unsupported_records} record(s) could not be shown and were skipped — this view may under-report`}
							>
								⚠ {loaded.trace.unsupported_records} unsupported
							</span>
						) : null}
						<button
							type="button"
							className="linklike"
							onClick={() => {
								setComparing(loaded.mode === "diff");
								setLoaded(null);
								setError(null);
							}}
						>
							load another
						</button>
					</div>
				) : null}
			</header>

			{loaded?.mode === "session" ? (
				<main className="session-view">
					<RunHeader
						trace={loaded.trace}
						findings={loaded.findings}
						timeline={loaded.timeline}
					/>
					<TimeStripView strip={loaded.strip} />
					{loaded.edits.size || loaded.beside.landed ? (
						<LandedPanel
							trace={loaded.trace}
							landed={loaded.beside.landed}
							onResults={(results) => addResults(loaded.trace, results)}
							onSelect={selectStep}
							selectedStepId={selectedStepId}
						/>
					) : null}
					{loaded.beside.restarts ? <RestartLamps restarts={loaded.beside.restarts} onSelect={selectStep} selectedStepId={selectedStepId} /> : null}
					<div className="main">
						<div className="waterfall-wrap">
							<Waterfall
								timeline={loaded.timeline}
								selectedStepId={selectedStepId}
								onSelect={selectStep}
								focusedFindingId={focusedFindingId}
							/>
						</div>
						<FindingsPanel
							findings={loaded.findings}
							trace={loaded.trace}
							activeId={focusedFindingId}
							onSelect={focusFinding}
						/>
					</div>
					{selectedStep ? (
						<StepInspector
							step={selectedStep}
							onClose={closeInspector}
						/>
					) : null}
				</main>
			) : loaded?.mode === "diff" ? (
				<RunDiffView
					diff={loaded.diff}
					leftFile={loaded.leftFile}
					rightFile={loaded.rightFile}
					leftTrace={loaded.leftTrace}
					rightTrace={loaded.rightTrace}
				/>
			) : comparing ? (
				<RunDiffLoader
					initial={lastPair}
					onCompare={compare}
					onBack={() => setComparing(false)}
					onError={setError}
					onClearError={() => setError(null)}
				/>
			) : (
				<DropZone
					onLoad={load}
					onError={setError}
					onCompare={() => {
						setError(null);
						setComparing(true);
					}}
				/>
			)}

			{error ? (
				<div className="toast" role="alert" aria-atomic="true">
					{error}
				</div>
			) : null}
		</div>
	);
}
