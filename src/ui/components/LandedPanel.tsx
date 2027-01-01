import { useRef, useState } from "react";

import { visible, type LandedView } from "../../core/landed/result.ts";
import { readWhole, scope } from "../../core/integrity.ts";
import { summarize, summaryLine, type Reason } from "../../core/landed/verdict.ts";
import type { ResultFile } from "../../core/results.ts";
import { droppedFiles, filesFromDrop, sortFiles, type DroppedFile } from "./DropZone.tsx";
import type { Trace } from "../../core/types.ts";

type Edit = LandedView["edits"][number];

const WHY: Record<Exclude<Reason, "taken-out-later" | "landed-in-part">, string> = {
	"landed": "It came to the default branch.",
	"not-on-default-branch": "No version of the file since the edit has any line that was new in it. If it only took lines out, they are still there.",
	"outside-every-project": "The file is outside every project.",
	"place-unknown": "Nobody can tell which project the file belongs to.",
	"no-default-branch": "The project has no known default branch.",
	"before-unknown": "Nobody can tell what the file looked like before the edit.",
	"already-there": "Nothing in it was new to the default branch.",
	"call-without-result": "The session has no result for this call, so nobody knows whether the file was changed.",
	"too-small": "It has no line long enough to recognize.",
	"reworked": "Its lines may be there in another form.",
	"not-readable": "A version of the file could not be read.",
	"deletion-unclear": "It took lines out, and git does not show whether that came to the default branch.",
	"project-guessed": "The project was only guessed from the name of a removed folder.",
};

function why({ reason, replacedBy, share }: Edit): string {
	if (reason === "taken-out-later") return `Edit ${replacedBy} took its lines out again.`;
	if (reason === "landed-in-part") return `At most ${Math.ceil(share * 100)}% of what the edit changed came to the default branch.`;
	return WHY[reason];
}

/** Longer lists start closed, so they do not push the timeline away. */
const OPEN_UP_TO = 12;

function EditList({ title, edits, named, selectedStepId, onSelect }: { title: string; edits: Edit[]; named: boolean; selectedStepId: string | null; onSelect: (stepId: string) => void }) {
	if (!edits.length) return null;
	return (
		<details open={edits.length <= OPEN_UP_TO}>
			<summary>{title} ({edits.length})</summary>
			<ul className="landed__list" role="list">
				{edits.map((edit) => {
					const { number, step } = edit, path = edit.path === null ? "path left out" : visible(named && edit.project ? `${edit.project}: ${edit.path}` : edit.path);
					return (
						<li key={number}>
							{step === null ? <span className="landed__number">Edit {number}</span> : (
								<button type="button" className="linklike" aria-label={`Edit ${number}, ${path}`} aria-current={step === selectedStepId || undefined} onClick={() => onSelect(step)}>Edit {number}</button>
							)}
							<code>{path}</code>
							<span>{why(edit)}</span>
						</li>
					);
				})}
			</ul>
		</details>
	);
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function notes({ edits, projects, old, missing }: LandedView): string[] {
	const lost = edits.filter(({ step }) => step === null).length;
	return [
		old ? "This result was made before the session ended, so later edits may be missing." : "",
		missing ? `${count(missing, "edit of this session is", "edits of this session are")} not in the result.` : "",
		lost ? `${count(lost, "edit has", "edits have")} no step in the open files. Open the whole session folder to include helper agents.` : "",
		...projects.map(({ name, branch }) => branch === "remote" ? "" : visible(branch ? `${name} has no remote, so its edits were compared with the branch that was checked out.` : `${name} has no known default branch, so its edits are unknown.`)),
	].filter(Boolean);
}

function Result({ view, trace, ...rest }: { view: LandedView; trace: Trace; selectedStepId: string | null; onSelect: (stepId: string) => void }) {
	const { edits, projects, made } = view, list = (mark: string) => edits.filter((edit) => edit.mark === mark);
	const props = { ...rest, named: projects.length > 1 }, absent = list("absent"), summary = summarize(edits);
	return (
		<>
			{notes(view).map((note) => <p key={note} className="landed__note">{note}</p>)}
			{readWhole(trace) ? null : <p className="landed__note">Lines of this session were skipped, so it may hold edits that were not judged.</p>}
			{!view.old && !view.missing && summary.kept > 0 && summary.kept + summary.outside === edits.length ? <p className="landed__note">Every edit{scope(trace)} inside a project came to the default branch.</p> : null}
			{absent.length ? <p className="landed__note">“Not on the default branch” says nothing about other branches, open pull requests or anything after the last fetch.</p> : null}
			<div className="landed__lists">
				<EditList title="Not on the default branch" edits={absent} {...props} />
				<EditList title="Undone by the session itself" edits={list("undone")} {...props} />
				<EditList title="Unknown" edits={list("unknown")} {...props} />
				<details>
					<summary>What this means</summary>
					<dl>
						<dt>Own lines</dt><dd>The lines of an edit that the default branch did not have just before it.</dd>
						<dt>Kept</dt><dd>At least half of the edit's own lines came to the default branch. They may have left again. An edit that only took lines out is kept when they went from there.</dd>
						<dt>Still there today</dt><dd>Kept, and still there when the result was made.</dd>
						<dt>Not on the default branch</dt><dd>No version of the file there since the edit has any of its own lines, or the lines it only took out are still there. It may be on another branch, or heavily reworked.</dd>
						<dt>Undone</dt><dd>A later edit of the same session took its lines out again, and less than half had come to the default branch.</dd>
						<dt>Unknown</dt><dd>Git does not show enough to tell.</dd>
						<dt>Made</dt><dd>{new Date(made).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}{projects.map(({ name, commit }) => (commit ? visible(`, ${name} at ${commit.slice(0, 7)}`) : ""))}</dd>
					</dl>
				</details>
			</div>
		</>
	);
}

/** Which edits reached the default branch, from the file scripts/landed.ts made. The app itself never asks git. */
export function LandedPanel({ landed, trace, onResults, ...rest }: {
	/** The open session: a line that was skipped may hold an edit. */
	trace: Trace;
	/** The result, or why it could not be opened. */
	landed: LandedView | string | undefined;
	onResults: (results: ResultFile[]) => void;
	onSelect: (stepId: string) => void;
	selectedStepId: string | null;
}) {
	const [over, setOver] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);
	const view = typeof landed === "object" ? landed : null;
	const take = async (files: DroppedFile[]) => { if (files.length) onResults((await sortFiles(files)).results); };
	return (
		<section
			className={`landed${over ? " landed--over" : ""}`}
			aria-label="Which edits landed"
			onDragOver={(e) => {
				e.preventDefault();
				setOver(true);
			}}
			onDragLeave={() => setOver(false)}
			onDrop={(e) => {
				e.preventDefault();
				setOver(false);
				void filesFromDrop(e.dataTransfer).then(take).catch(() => onResults([]));
			}}
		>
			<div className="landed__head">
				<span className="label">Which edits landed</span>
				<p className="landed__line" role="status">
					{view ? (
						<strong>{view.edits.length ? summaryLine(summarize(view.edits)) : "The result has no edits. Only Edit, MultiEdit and Write calls are judged."}</strong>
					) : landed ? <span className="landed__problem">{landed as string}</span> : (
						<span className="landed__note">Open the result of scripts/landed.ts to see which edits are on the default branch.</span>
					)}
				</p>
				<button type="button" className="rd-btn rd-btn--small" onClick={() => inputRef.current?.click()}>
					{view ? "Open another result" : "Open a result"}
				</button>
				<input
					ref={inputRef}
					type="file"
					accept=".json,application/json"
					hidden
					onChange={(e) => {
						const files = droppedFiles(Array.from(e.target.files ?? []));
						e.target.value = "";
						void take(files).catch(() => onResults([]));
					}}
				/>
			</div>
			{view ? <Result view={view} trace={trace} {...rest} /> : null}
		</section>
	);
}
