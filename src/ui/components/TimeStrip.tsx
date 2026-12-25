import { fmtShare, fmtSpan, type TimeStrip as Strip } from "../../core/wait-anatomy/time-strip.ts";

/** A block gets its name written in the bar from this share up; thinner ones are in the legend only. */
const NAMED_FROM = 0.12;

export function TimeStripView({ strip }: { strip: Strip }) {
	if (!strip.measurable) {
		return (
			<section className="time-strip" aria-label="Where the time went">
				<p className="time-strip__sentence">
					<span className="label">Where the time went</span>
					<span>{strip.sentence}</span>
				</p>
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
						{b.share >= NAMED_FROM ? <span className="time-strip__seg-text">{b.label}</span> : null}
					</span>
				))}
			</div>
			{/* The role keeps it a list for VoiceOver, which drops lists without markers. */}
			<ul className="time-strip__legend" role="list">
				{strip.blocks.map((b) => (
					<li key={b.kind} className={b.ms === 0 ? "is-zero" : undefined}>
						<span className={`time-strip__swatch block--${b.kind}`} aria-hidden="true" />
						<span className="time-strip__name">{b.label}</span>
						<span className="time-strip__time">{b.text}</span>
						<span className="time-strip__pct">{fmtShare(b.share)}</span>
					</li>
				))}
			</ul>
			{strip.caveats.length ? <p className="time-strip__note">{strip.caveats.join(" ")}</p> : null}
		</section>
	);
}
