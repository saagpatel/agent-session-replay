01 serial-chain — Three sequential spans.
02 parallel-tools — Two parallel tools; the later-ending tool wins.
03 fanout-straggler — Five tools with one straggler.
04 nested-agent — Nested sub-agent three levels deep.
05 nested-overhead — Nested call overhead before and after its child.
06 queue-before-tool — Queue wait followed by tool call.
07 retry-loop — Three sequential tool attempts.
08 equal-end — Equal ends choose later start; earlier span owns prefix.
09 exact-tie — Equal ends and starts choose smallest id.
10 unexplained-gap — Unexplained hole between top-level spans.
11 declared-gap — Recorder loss splits an unexplained hole.
12 gap-overlap — Declared recorder loss overlaps a span and stays attributed.
13 tail-gap — Window extends past the final span.
14 head-gap — Window begins before the first span.
15 zero-length — Zero-length spans never own time.
16 depth-ten — Ten nested spans; the deepest owns the window.
17 wide-concurrency — Forty concurrent spans with one straggler.
18 parallel-queues — Parallel queues select the later-ending wait.
19 execution-decoys — Long execution covers concurrent short tool decoys.
20 pipeline — Staggered overlapping stages switch at later starts.
21 branch-switch — Critical path switches top-level branches.
22 overlapping-children — Overlapping children switch at the later child's start.
23 all-categories — All four categories appear on the path.
24 tiny-window — Single span covers a one-millisecond window.
25 long-early-decoy — Longer span ends early; later-ending work wins the overlap.

These 25 traces are synthetic and were authored by the same owner as this repository. Each holds the expected critical path, bucket totals and path ids from the reference engine. `src/core/wait-anatomy/critical-path.test.ts` replays them in TypeScript and checks every nanosecond. Set `TRACEGLASS_ROOT` to a checkout of the reference engine to also compare every computed field, plain and shifted to epoch-scale times. The reference engine's file has two more fields, `format` and `limits`. They describe the file and are not computed, so the TypeScript engine does not return them, and a viewer that reads such a file needs them added.
