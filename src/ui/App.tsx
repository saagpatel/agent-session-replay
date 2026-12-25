import { useCallback, useMemo, useRef, useState } from "react";

import { detect } from "../core/detect/engine.ts";
import { diffRuns } from "../core/diff/run-diff.ts";
import type { RunDiff } from "../core/diff/types.ts";
import type { Finding } from "../core/detect/types.ts";
import { type Harness, parseTranscript } from "../core/parse.ts";
import { isRestartReport, parseRestartReport, type RestartReport } from "../core/restarts/sank.ts";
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
import { askProject, canReadProjects, chooseProject } from "./project.ts";
import { buildTimeStrip, type TimeStrip } from "../core/wait-anatomy/time-strip.ts";

interface LoadedSession {
	mode: "session";
	fileName: string;
	harness: Harness;
	trace: Trace;
	findings: Finding[];
	timeline: TimelineView;
	strip: TimeStrip;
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

interface LoadedRestarts {
	mode: "restarts";
	fileName: string;
	report: RestartReport;
}

type Loaded = LoadedSession | LoadedDiff | LoadedRestarts;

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
			if (isRestartReport(payload.text)) {
				setLoaded({ mode: "restarts", fileName: payload.name, report: parseRestartReport(payload.text) });
				setError(null);
				return;
			}
			const { harness, trace } = parseTranscript(payload.text);
			if (trace.steps.length === 0) {
				setError("No steps parsed. Is this a Claude Code or Codex transcript?");
				return;
			}
			const findings = detect(trace);
			const timeline = buildTimeline(trace, findings);
			setLoaded({
				mode: "session",
				fileName: payload.name,
				harness,
				trace,
				findings,
				timeline,
				strip: buildTimeStrip(trace),
			});
			setSelectedStepId(null);
			setFocusedFindingId(null);
			setError(null);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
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
							{loaded.mode === "session" ? loaded.harness : loaded.mode === "diff" ? "run diff" : "restarts"}
						</span>
						{loaded.mode === "session" ? (
							<span>{loaded.trace.run.model ?? "—"}</span>
						) : loaded.mode === "diff" ? (
							<span>
								{loaded.diff.left.label} vs {loaded.diff.right.label}
							</span>
						) : null}
						<span title={loaded.fileName}>
							{loaded.mode === "session"
								? loaded.trace.run.run_id.slice(0, 12)
								: loaded.mode === "diff"
									? `${loaded.diff.rows.length} aligned rows`
									: loaded.report.session.slice(0, 12)}
						</span>
						{loaded.mode === "session" && loaded.trace.malformed_lines ? (
							<span
								className="chip chip--warn"
								title={`${loaded.trace.malformed_lines} transcript line(s) could not be parsed and were skipped — this view may under-report`}
							>
								⚠ {loaded.trace.malformed_lines} unparsed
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
					{canReadProjects() && loaded.harness === "claude-code" ? (
						<LandedPanel
							key={loaded.trace.run.run_id}
							trace={loaded.trace}
							choose={chooseProject}
							ask={askProject}
							onSelect={selectStep}
							onError={setError}
						/>
					) : null}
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
			) : loaded?.mode === "restarts" ? (
				<RestartLamps report={loaded.report} />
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
