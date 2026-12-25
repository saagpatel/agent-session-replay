import { sankAt, type Lamp, type RestartReport } from "../../core/restarts/sank.ts";

const toolName = (lamp: Lamp) => lamp.step === 0 ? "start" : lamp.tool || "step";

/** Restarts of a failed run: one lamp for each step that was tried again. */
export function RestartLamps({ report }: { report: RestartReport }) {
	const edge = sankAt(report.lamps);
	const kept = report.lamps.flatMap((lamp) => lamp.tries.flatMap((item) => item.kept ?? []));
	const trouble = [...new Set(report.lamps.flatMap((lamp) => lamp.tries.flatMap((item) => item.trouble ?? [])))];
	const restarts = report.lamps.reduce((sum, lamp) => sum + lamp.tries.length, 0);
	return (
		<main className="lamps">
			<p className="label">Restarts in {report.project}</p>
			<h2 className="lamps__verdict">{report.verdict}</h2>
			<ol className="lamps__strip">
				{report.lamps.map((lamp, i) => (
					<li key={lamp.step} className={`lamp${lamp.green ? " lamp--green" : " lamp--red"}${i === edge ? " lamp--edge" : ""}`}>
						<span className="lamp__light" aria-hidden="true">{lamp.green ? "✓" : "✗"}</span>
						<strong>Step {lamp.step}</strong>
						<span>{toolName(lamp)}</span>
						<span>{lamp.passes} of {lamp.tries.length} passed</span>
					</li>
				))}
			</ol>
			<p className="lamps__note">
				Each lamp is the project as it was after that step, with the same task given to a fresh agent. {restarts} restarts{report.model ? ` on ${report.model}` : ""}.
			</p>
			{trouble.length ? <p className="lamps__note">Some stopped early: {trouble.join("; ")}.</p> : null}
			{kept.length ? (
				<details className="lamps__kept">
					<summary>Branches kept from restarts that passed ({kept.length})</summary>
					<ul>{kept.map((branch) => <li key={branch}><code>{branch}</code></li>)}</ul>
				</details>
			) : null}
		</main>
	);
}
