import { outcome, type Lamp, type RestartView } from "../../core/restarts/result.ts";

/** A sign, a class and words for each lamp, so its color is never the only thing that tells. A restart that broke off counts for nothing. */
function look({ passes, tries, stopped }: Lamp): [sign: string, name: string, words: string] {
	const usable = tries - stopped, off = stopped ? `${stopped} broke off` : "not tried";
	if (!usable) return ["?", "none", off];
	const words = `${passes} of ${usable} passed${stopped ? `, ${off}` : ""}`;
	return passes === usable ? ["✓", "green", words] : passes ? ["~", "mixed", words] : ["✗", "red", words];
}

function LampFace({ lamp }: { lamp: Lamp }) {
	const [sign, name, words] = look(lamp);
	return (
		<>
			<span className={`lamp__light lamp__light--${name}`} aria-hidden="true">{sign}</span>
			<strong>Step {lamp.step}</strong>{" "}
			<span>{lamp.tool || (lamp.step === 0 ? "start" : "no tool call")}</span>{" "}
			<span>{words}</span>
		</>
	);
}

function notes({ lamps, old, lost, unnamed }: RestartView): string[] {
	const stopped = lamps.reduce((sum, lamp) => sum + lamp.stopped, 0);
	return [
		old ? "This result was made before the session ended, so it says nothing about later steps." : "",
		stopped ? `${stopped === 1 ? "1 restart" : `${stopped} restarts`} broke off without passing. That is no usable try.` : "",
		unnamed ? `The result does not name the tool call of ${unnamed === 1 ? "1 lamp, so it selects" : `${unnamed} lamps, so they select`} nothing in the timeline.` : "",
		lost ? `${lost === 1 ? "1 lamp has" : `${lost} lamps have`} no step in the open files. Open the whole session folder to include helper agents.` : "",
	].filter(Boolean);
}

/** From which saved step a restart of the run still passes, from the file sank made. The app itself restarts nothing. */
export function RestartLamps({ restarts, selectedStepId, onSelect }: {
	/** The result, or why it could not be opened. */
	restarts: RestartView | string;
	selectedStepId: string | null;
	onSelect: (stepId: string) => void;
}) {
	const view = typeof restarts === "object" ? restarts : null;
	return (
		<section className="landed" aria-label="Where restarts still pass">
			<div className="landed__head">
				<span className="label">Where restarts still pass</span>
				<p className="landed__line" role="status">
					{view ? <strong>{outcome(view.lamps)}</strong> : <span className="landed__problem">{restarts as string}</span>}
				</p>
			</div>
			{view ? (
				<>
					<ol className="lamps" role="list">
						{view.lamps.map((lamp) => {
							const { step, call } = lamp;
							return (
								<li key={step}>
									{call === null ? <div className="lamp"><LampFace lamp={lamp} /></div> : (
										<button type="button" className="lamp" aria-current={call === selectedStepId || undefined} onClick={() => onSelect(call)}><LampFace lamp={lamp} /></button>
									)}
								</li>
							);
						})}
					</ol>
					{notes(view).map((note) => <p key={note} className="landed__note">{note}</p>)}
					<details>
						<summary>What the lamps mean</summary>
						<dl>
							<dt>Lamp</dt><dd>The files as they were after that step, and the same task given to an agent that remembers nothing. A restart passes when the project's tests pass at its end.</dd>
							<dt>Step</dt><dd>Counts only the states in which a file had changed, from 0. It is not the number of steps in the timeline.</dd>
							<dt>Usable try</dt><dd>A restart that passed, or that ran to its end and failed. Three from every step are needed before the sentence above says what probably happened, and it can still be wrong.</dd>
							<dt>Made</dt><dd>{new Date(view.made).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}</dd>
						</dl>
					</details>
				</>
			) : null}
		</section>
	);
}
