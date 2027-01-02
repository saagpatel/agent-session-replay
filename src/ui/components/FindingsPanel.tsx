import type { Finding, Severity } from "../../core/detect/types.ts";
import { alsoReports, noFindings, readWhole } from "../../core/integrity.ts";
import type { Trace } from "../../core/types.ts";

const SEV_VAR: Record<Severity, string> = {
	critical: "--sev-critical",
	warning: "--sev-warning",
	info: "--sev-info",
};

export function FindingsPanel({
	findings,
	activeId,
	onSelect,
	trace,
}: {
	findings: readonly Finding[];
	/** The transcript the findings are about: how much of it was read decides what finding none says. */
	trace: Trace;
	activeId: string | null;
	onSelect: (f: Finding) => void;
}) {
	const reported = alsoReports(trace);
	return (
		<div className="panel-findings">
			<div className="findings__head">
				<span className="label">Findings</span>
				<span className="label">{findings.length}</span>
			</div>
			{reported ? <p className="findings__reports">{reported}</p> : null}
			{findings.length === 0 ? (
				<div className={`findings__empty${readWhole(trace) ? "" : " findings__empty--partial"}`}>
					{noFindings(trace)}
				</div>
			) : (
				<div className="findings__list">
					{findings.map((f) => (
						<button
							type="button"
							key={f.id}
							className={`finding${activeId === f.id ? " finding--active" : ""}`}
							style={{ ["--fc" as string]: `var(${SEV_VAR[f.severity]})` }}
							onClick={() => onSelect(f)}
						>
							<span className="finding__top">
								<span className="sev-tag">{f.severity}</span>
								<span className="finding__title">{f.title}</span>
							</span>
							<span className="finding__detail">{f.detail}</span>
							<span className="finding__meta">
								{f.step_ids.length} step{f.step_ids.length === 1 ? "" : "s"}{" "}
								cited
							</span>
						</button>
					))}
				</div>
			)}
		</div>
	);
}
