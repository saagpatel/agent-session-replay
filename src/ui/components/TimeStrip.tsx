import { BLOCK_LABELS, fmtSpan, type BlockKind, type TimeStrip as Strip } from "../../core/wait-anatomy/time-strip.ts";

/** Under this share a block is too thin to read in the bar; the legend still lists it. */
const THIN = 0.04;

export function TimeStripView({ strip }: { strip: Strip }) {
	if (!strip.measurable) {
		return (
			<section className="time-strip" aria-label="Where the time went">
				<p className="time-strip__sentence">{strip.sentence}</p>
			</section>
		);
	}
	return (
		<section className="time-strip" aria-label="Where the time went">
			<p className="time-strip__sentence">
				<span className="label">Where the time went</span>
				<strong>{strip.sentence}</strong>
				<span className="time-strip__total">of {fmtSpan(strip.wallMs)} in all</span>
			</p>
			<div className="time-strip__bar" role="img" aria-label={strip.textAlternative}>
				{strip.blocks.filter((b) => b.ms > 0).map((b) => (
					<span
						key={b.kind}
						className={`time-strip__seg block--${b.kind}`}
						style={{ flexGrow: b.ms }}
						title={`${b.label}: ${b.text}`}
					>
						{b.share >= THIN * 3 ? <span className="time-strip__seg-text">{b.label}</span> : null}
					</span>
				))}
			</div>
			<ul className="time-strip__legend">
				{strip.blocks.map((b) => (
					<li key={b.kind} className={b.ms === 0 ? "is-zero" : undefined}>
						<span className={`time-strip__swatch block--${b.kind}`} aria-hidden="true" />
						<span className="time-strip__name">{BLOCK_LABELS[b.kind as BlockKind]}</span>
						<span className="time-strip__time">{b.ms === 0 ? "0 s" : b.text}</span>
						<span className="time-strip__pct">{b.ms === 0 ? "" : b.share < 0.001 ? "<0.1%" : `${(b.share * 100).toFixed(1)}%`}</span>
					</li>
				))}
			</ul>
			{strip.caveats.length ? <p className="time-strip__note">{strip.caveats.join(" ")}</p> : null}
		</section>
	);
}
