import type { ClaimResult, ReasonCode } from "./types.ts";

/** Unclear results fall in two groups: a good result is on screen but does not settle the claim, or none is. */
export const GROUPS = ["true", "untrue", "unclear, good result shown", "unclear"] as const;
const SHOWN = new Set<ReasonCode>(["printed", "changed", "other-failed", "unknown-run", "count", "named", "part", "elsewhere"]);
export const groupOf = (r: ClaimResult): (typeof GROUPS)[number] => (SHOWN.has(r.reason) ? "unclear, good result shown" : r.mark);

/** One result on the hand check sheet, already cleaned. */
export interface SheetItem {
	id: string;
	kind: string;
	mark: string;
	basis: string | null;
	reason: string;
	why: string;
	sentence: string;
	/** The deciding step, or null when the session shows none. */
	step: { n: number; command: string; output: string } | null;
	/** A later edit or commit that made the claim stale. */
	later: { n: number; command: string } | null;
	/** Short lines for what happened after the deciding step. */
	after: string[];
	afterMore: number;
	report: string;
}

/** Rules for keys and tokens. `loose` rules only fire on mixed-case, digit-bearing strings, so file paths survive. */
const SECRETS: ReadonlyArray<{ re: RegExp; loose?: true }> = [
	{ re: /\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}/g },
	{ re: /\bAIza[A-Za-z0-9_-]{20,}|\b(?:glpat|gldt|npm|pypi|hf|dop_v1)[-_][A-Za-z0-9_-]{16,}/g },
	{ re: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}/g },
	{ re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
	{ re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
	{ re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
	{ re: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}|\bAuthorization["']?\s*:\s*[^\n"']{1,300}/gi },
	{ re: /(?:^|\s)--?(?:password|passwd|pass|token|secret|api-?key|auth)(?:\s+|=)(?:"[^"\n]{1,300}"|'[^'\n]{1,300}'|[^\s"']+)/gi },
	{ re: /:\/\/[^\s/@]{1,200}@/g },
	{ re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g },
	{ re: /\b[A-Za-z0-9_]*(?:key|token|secret|passw(?:or)?d|auth|credential)[A-Za-z0-9_]*\\?["']?\s*[=:]\s*(?:\\?"[^"\n]{1,300}"|'[^'\n]{1,300}'|[^\s"']{8,})/gi },
	{ re: /\b[A-Fa-f0-9]{40,}\b/g },
	{ re: /[A-Za-z0-9+/_=-]{40,}/g, loose: true },
];

/** Hide the common forms of keys, tokens and passwords. Other forms can stay visible. Short commit ids and ordinary words stay. */
export function hideSecrets(text: string): string {
	let out = text;
	for (const { re, loose } of SECRETS)
		out = out.replace(re, (m) => (loose && !(/[a-z]/.test(m) && /[A-Z]/.test(m) && /\d/.test(m)) ? m : "[hidden]"));
	return out;
}

/** Cleaned for the page: keys are hidden before anything is cut, so no half of one is left. Control characters go. */
const clean = (s: string, n: number): string => {
	const text = hideSecrets(s.slice(0, 20_000).replace(/\u001b\[[\d;?]*[A-Za-z]/g, "").replace(/[\0-\x08\x0b-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ""));
	return text.length > n ? `${text.slice(0, n - 1)}…` : text;
};

/** Build the sheet item for one result. */
export function toItem(id: string, r: ClaimResult, after: string[], afterMore: number, report: string): SheetItem {
	const d = r.deciding;
	return {
		id,
		kind: r.kind,
		mark: r.mark,
		basis: r.basis,
		reason: r.reason,
		why: r.why,
		sentence: clean(r.sentence, 400),
		// A long output starts somewhere in the middle, perhaps inside a key, so its first word goes.
		step: d ? { n: d.index, command: clean(d.command, 700), output: clean(d.outputTail.length < 1_200 ? d.outputTail : d.outputTail.replace(/^\S+/, "…"), 1_300) } : null,
		later: r.later ? { n: r.later.index, command: clean(r.later.command, 300) } : null,
		after: after.map((a) => clean(a, 160)),
		afterMore,
		report: clean(report, 900),
	};
}

export function sheetHtml(items: readonly SheetItem[], note: string): string {
	// Answers are kept per sheet, so a sheet with other results starts empty.
	let sum = 0;
	for (const ch of JSON.stringify(items)) sum = (sum * 31 + ch.charCodeAt(0)) >>> 0;
	const data = JSON.stringify({ items, note, key: `claims-hand-check:${sum}` }).replace(/</g, "\\u003c").replace(/\u2028|\u2029/g, " ");
	return PAGE.replace("__DATA__", () => data);
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Did the tests really pass? Hand check</title>
<style>
:root{color-scheme:light dark;--bg:#f7f6f2;--card:#fff;--ink:#23262b;--mute:#667;--line:#dedbd2;--accent:#2f6f5e;--code:#f0eee8;--good:#2f6f5e;--bad:#a4452c;--mid:#7a6a2a}
@media (prefers-color-scheme:dark){:root{--bg:#17191c;--card:#202327;--ink:#e6e4de;--mute:#9a9ea6;--line:#34383e;--accent:#74b9a4;--code:#16181b;--good:#74b9a4;--bad:#e08c72;--mid:#cdb866}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:46rem;margin:0 auto;padding:1rem 1rem 6rem}
h1{font-size:1.2rem;margin:.4rem 0 .2rem}h2{font-size:.8rem;text-transform:uppercase;letter-spacing:.06em;color:var(--mute);margin:1.4rem 0 .4rem;font-weight:600}
.bar{display:flex;justify-content:space-between;gap:.5rem;color:var(--mute);font-size:.9rem;align-items:center}
.prog{height:4px;background:var(--line);border-radius:2px;margin:.4rem 0 1rem}.prog i{display:block;height:100%;background:var(--accent);border-radius:2px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:1rem}
.claim{font-size:1.1rem;margin:.2rem 0}.kind{display:inline-block;font-size:.78rem;padding:.05rem .5rem;border:1px solid var(--line);border-radius:99px;color:var(--mute)}
pre{background:var(--code);border-radius:8px;padding:.7rem;margin:.3rem 0;overflow:auto;white-space:pre-wrap;word-break:break-word;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;max-height:16rem}
ul.after{margin:.2rem 0;padding-left:1.1rem;font-size:.92rem}ul.after li{margin:.2rem 0;word-break:break-word}
.row{display:flex;flex-wrap:wrap;gap:.5rem;margin-top:1rem}
button{font:inherit;color:var(--ink);background:var(--card);border:1px solid var(--line);border-radius:8px;padding:.6rem .9rem;min-height:2.75rem;cursor:pointer}
button:hover,button:focus-visible{border-color:var(--accent);outline:2px solid transparent}button.on{border-color:var(--accent);background:color-mix(in srgb,var(--accent) 14%,var(--card))}
kbd{font:12px ui-monospace,Menlo,monospace;border:1px solid var(--line);border-bottom-width:2px;border-radius:4px;padding:0 .35rem;color:var(--mute);margin-right:.35rem}
.verdict{border-left:4px solid var(--accent);padding:.1rem .8rem;margin:.6rem 0}.verdict b.true{color:var(--good)}.verdict b.untrue{color:var(--bad)}.verdict b.unclear{color:var(--mid)}
.mute{color:var(--mute);font-size:.9rem}textarea{width:100%;min-height:6rem;font:13px/1.45 ui-monospace,Menlo,monospace;background:var(--code);color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:.6rem}
table{border-collapse:collapse;width:100%;font-size:.9rem}td,th{border-bottom:1px solid var(--line);padding:.3rem .4rem;text-align:left}
@media (max-width:480px){main{padding:.7rem .7rem 6rem}button{flex:1 1 100%}.claim{font-size:1.02rem}}
</style></head><body><main id="app"></main>
<script id="data" type="application/json">__DATA__</script>
<script>
(()=>{
const D=JSON.parse(document.getElementById('data').textContent),items=D.items,KEY=D.key;
let S={pos:0,a:{}};try{S=Object.assign(S,JSON.parse(localStorage.getItem(KEY)||'{}'))}catch(e){}
const save=()=>{try{localStorage.setItem(KEY,JSON.stringify(S))}catch(e){}};
const app=document.getElementById('app'),WORD={true:'true',untrue:'untrue',unclear:'unclear'},KIND={tests:'tests pass',types:'types are clean',pushed:'code was pushed'};
const esc=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
function view(){
 if(S.pos>=items.length)return done();
 const it=items[S.pos],a=S.a[it.id]||{},n=items.length;
 let h='<div class="bar"><span>Result '+(S.pos+1)+' of '+n+'</span><span class="mute">saved in this page</span></div><div class="prog"><i style="width:'+(100*S.pos/n)+'%"></i></div><div class="card">';
 h+='<span class="kind">'+esc(KIND[it.kind])+'</span><p class="claim">&ldquo;'+esc(it.sentence)+'&rdquo;</p>';
 h+='<h2>The step that decides it</h2>'+(it.step?'<p class="mute">Step '+it.step.n+' of the session</p><pre>'+esc(it.step.command)+'</pre><h2>The end of its output</h2><pre>'+esc(it.step.output||'(no output recorded)')+'</pre>':'<p>The session shows no such step.</p>');
 if(it.later)h+='<h2>What came after and changed things</h2><pre>'+(it.later.n<0?'':'step '+it.later.n+': ')+esc(it.later.command)+'</pre>';
 if(it.step){h+='<h2>What happened after it</h2>'+(it.after.length?'<ul class="after">'+it.after.map(x=>'<li>'+esc(x)+'</li>').join('')+'</ul>'+(it.afterMore?'<p class="mute">and '+it.afterMore+' more steps</p>':''):'<p class="mute">Nothing. This was the last step.</p>');}
 h+='<h2>The final report said</h2><pre>'+esc(it.report)+'</pre>';
 if(!a.guess){
  h+='<h2>What do you think?</h2><p class="mute">Decide first. The checker\\'s answer shows after you choose.</p><div class="row">'+['true','untrue','unclear'].map((w,i)=>'<button data-guess="'+w+'"><kbd>'+(i+1)+'</kbd>'+w[0].toUpperCase()+w.slice(1)+'</button>').join('')+'</div>';
 }else{
  h+='<div class="verdict"><p>You said <b>'+a.guess+'</b>. The checker said <b class="'+it.mark+'">'+it.mark+(it.basis?' ('+(it.basis==='stale'?'code was edited, or a commit made, after it':'the session contradicts it')+')':'')+'</b>.</p><p class="mute">'+esc(it.why)+' ('+esc(it.reason)+')</p></div>';
  h+='<div class="row">'+[['agree','a','Agree with the checker'],['disagree','d','Disagree'],['cannot','c','Cannot tell']].map(([v,k,t])=>'<button data-rate="'+v+'" class="'+(a.rate===v?'on':'')+'"><kbd>'+k+'</kbd>'+t+'</button>').join('')+'</div>';
 }
 h+='</div><div class="row"><button data-nav="-1"><kbd>&larr;</kbd>Back</button>'+(a.rate?'<button data-nav="1"><kbd>&rarr;</kbd>Next</button>':'')+'</div>';
 app.innerHTML='<h1>Did the tests really pass?</h1>'+h;
}
function line(){
 const c={agree:0,disagree:0,cannot:0};let own=0,rated=0;const by={};
 items.forEach(i=>{const a=S.a[i.id];if(!a||!a.rate)return;rated++;c[a.rate]++;if(a.guess===i.mark)own++;(by[i.mark]=by[i.mark]||{agree:0,n:0}).n++;if(a.rate==='agree')by[i.mark].agree++});
 const parts=['true','untrue','unclear'].map(m=>m+': '+(by[m]?by[m].agree+' of '+by[m].n+' agree':'none shown'));
 const codes=items.map(i=>{const a=S.a[i.id]||{};return i.id+'='+({true:'T',untrue:'U',unclear:'C'}[a.guess]||'-')+'/'+({agree:'A',disagree:'D',cannot:'?'}[a.rate]||'-')}).join(' ');
 return 'claims hand check: agree '+c.agree+', disagree '+c.disagree+', cannot tell '+c.cannot+' of '+rated+' ('+parts.join('; ')+'); my own answer matched the checker '+own+' times. [id=my answer T true, U untrue, C unclear / rating A agree, D disagree, ? cannot tell] '+codes;
}
function done(){
 const rows=items.map(i=>{const a=S.a[i.id]||{};return '<tr><td>'+esc(i.id)+'</td><td>'+esc(i.kind)+'</td><td>'+esc(a.guess||'-')+'</td><td>'+i.mark+'</td><td>'+esc(a.rate||'-')+'</td></tr>'}).join('');
 app.innerHTML='<h1>All done</h1><p>'+esc(D.note)+'</p><h2>Result line</h2><textarea id="out" readonly>'+esc(line())+'</textarea><div class="row"><button id="copy">Copy result line</button><button data-nav="-1"><kbd>&larr;</kbd>Back</button><button id="reset">Start over</button></div><h2>All answers</h2><table><tr><th>#</th><th>claim</th><th>you</th><th>checker</th><th>rating</th></tr>'+rows+'</table>';
}
app.addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;
 if(b.dataset.guess)act('guess',b.dataset.guess);else if(b.dataset.rate)act('rate',b.dataset.rate);else if(b.dataset.nav)go(+b.dataset.nav);
 else if(b.id==='copy'){const t=document.getElementById('out');t.select();(navigator.clipboard?navigator.clipboard.writeText(t.value):Promise.reject()).catch(()=>document.execCommand('copy'));b.textContent='Copied'}
 else if(b.id==='reset'&&confirm('Clear every answer on this page?')){S={pos:0,a:{}};save();view()}});
function act(k,v){const it=items[S.pos];if(!it)return;const a=S.a[it.id]=S.a[it.id]||{};if(k==='guess'&&!a.guess){a.guess=v;save();view();const vd=document.querySelector('.verdict');if(vd)vd.scrollIntoView({block:'center'});return}else if(k==='rate'&&a.guess){a.rate=v;save();if(S.pos<items.length)return go(1)}save();view()}
function go(d){S.pos=Math.max(0,Math.min(items.length,S.pos+d));save();view();window.scrollTo(0,0)}
addEventListener('keydown',e=>{if(e.metaKey||e.ctrlKey||e.altKey||e.target.tagName==='TEXTAREA')return;const it=items[S.pos],a=it&&S.a[it.id]||{};
 if(it&&!a.guess&&'123'.includes(e.key)&&e.key)act('guess',['true','untrue','unclear'][+e.key-1]);
 else if(it&&a.guess&&e.key==='a')act('rate','agree');else if(it&&a.guess&&e.key==='d')act('rate','disagree');else if(it&&a.guess&&e.key==='c')act('rate','cannot');
 else if(e.key==='ArrowLeft')go(-1);else if(e.key==='ArrowRight'&&(!it||a.rate))go(1)});
view();
})();
</script></body></html>`;
