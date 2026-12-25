import { useState } from "react";
import { checkEdits, type Ask, type ChosenProject } from "../../core/landed/link.ts";
import { summarize, summaryLine, type EditVerdict, type Reason } from "../../core/landed/verdict.ts";
import type { Trace } from "../../core/types.ts";

const REASONS: Record<Reason, string> = {
	"landed": "It is in the project.",
	"landed-in-part": "Less than half of it is in the project.",
	"replaced-later": "A later edit undid it.",
	"not-in-merge": "The merged pull request changed this file without it.",
	"pull-request-closed": "Its pull request was closed.",
	"pull-request-open": "Its pull request is still open.",
	"no-landing-found": "No commit shows what became of it.",
	"already-there": "The project had these lines before the session.",
	"too-small": "It is too small to recognize.",
	"outside-every-project": "The file is not in this project.",
};

function why(v: EditVerdict): string {
	if (v.replacedBy !== null) return `Edit ${v.replacedBy} undid it.`;
	if (v.pullRequest !== null && v.reason === "not-in-merge") return `Pull request ${v.pullRequest} changed this file without it.`;
	return REASONS[v.reason];
}

function EditList({ title, verdicts, onSelect }: { title: string; verdicts: EditVerdict[]; onSelect: (stepId: string) => void }) {
	if (verdicts.length === 0) return null;
	return (
		<details open={verdicts.length <= 12}>
			<summary>{title} ({verdicts.length})</summary>
			<ul className="landed__list">
				{verdicts.map((v) => (
					<li key={v.edit.number}>
						<button type="button" className="linklike" onClick={() => onSelect(v.edit.stepId)}>Edit {v.edit.number}</button>
						<code>{v.path}</code>
						<span>{why(v)}</span>
					</li>
				))}
			</ul>
		</details>
	);
}

export function LandedResult({ verdicts, project, onSelect }: { verdicts: EditVerdict[]; project: string; onSelect: (stepId: string) => void }) {
	const dropped = verdicts.filter((v) => v.mark === "dropped");
	const claimed = dropped.filter((v) => v.claimed);
	return (
		<>
			<p className="landed__line">
				<span className="label">Edits in {project}</span>
				<strong>{summaryLine(summarize(verdicts), "this project")}</strong>
			</p>
			<div className={claimed.length ? "landed__claimed" : undefined}>
				<EditList title="Dropped, but the final report still names the file" verdicts={claimed} onSelect={onSelect} />
			</div>
			<EditList title="Dropped" verdicts={dropped.filter((v) => !v.claimed)} onSelect={onSelect} />
			<EditList title="Unknown" verdicts={verdicts.filter((v) => v.mark === "unknown")} onSelect={onSelect} />
		</>
	);
}

/** Which edits reached the project. Asks for the project only when the person wants to know. */
export function LandedPanel({ trace, choose, ask, onSelect, onError }: {
	trace: Trace;
	choose: () => Promise<ChosenProject | null>;
	ask: Ask;
	onSelect: (stepId: string) => void;
	onError: (message: string) => void;
}) {
	const [result, setResult] = useState<{ project: string; verdicts: EditVerdict[] } | null>(null);
	const [busy, setBusy] = useState(false);
	async function check(): Promise<void> {
		setBusy(true);
		try {
			const project = await choose();
			if (project) setResult({ project: project.name, verdicts: await checkEdits(trace, project, ask) });
		} catch (e) {
			onError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	}
	return (
		<section className="landed" aria-label="Which edits landed" aria-busy={busy}>
			{result ? <LandedResult {...result} onSelect={onSelect} /> : null}
			<button type="button" className="rd-btn rd-btn--small" disabled={busy} onClick={() => void check()}>
				{busy ? "Checking…" : result ? "Check another project" : "Check which edits landed"}
			</button>
		</section>
	);
}
