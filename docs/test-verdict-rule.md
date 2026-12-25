# When a transcript proves a test ran, and what its result was

Status: proposal. No code follows this document yet.

Four places decide today whether a transcript shows a test run and how it ended: Run Diff (`src/core/diff/normalize.ts`, `run-diff.ts`, `src/core/test-signal.ts`), the branch graph (`src/core/diff/branch/model.ts`), and both parsers (`src/core/parsers/claude-code.ts`, `codex.ts`). Each has its own shell reading, its own idea of when a command has settled, and its own summary scan. Four fix branches (receipts, conditional commands, background tasks, branch-graph directories) each failed two review rounds. Every finding was real, and the fixes kept moving the same boundary problems between these four copies. This document states the rule once, so the four places can call one predicate.

## Principle

A transcript proves a test result only when one recorded **execution** has an attributable **runner** and **terminal evidence** bound to that same execution. A failure needs the runner's own nonzero exit, or the runner's failing summary on an execution that has ended. A pass needs the runner's own exit 0 **and** the runner's passing summary. Everything else is `unclear`. When the rule cannot tell, it says `unclear` and does not guess.

## Terms

- **Execution**: one command the transcript shows being started. That is a Claude Code `Bash` call, a Codex `exec_command`, `shell` or `local_shell` call, or one literal inner call of a Codex `exec` cell (as `literalExecCalls` extracts it).
- **Record**: anything attached to an execution after it starts. That covers a tool result, a Codex `CommandExecution` receipt, a `write_stdin` poll, a `TaskOutput`/`BashOutput` poll, an exec-cell chunk, and a background launch acknowledgement.
- **Context**: the main run, or one subagent. A sidechain without an `agentId` is a context of its own, never the main run.

## C: command identity (which command ran)

- **C1. One command.** A call that records its command more than once (`cmd` and `command`, or argv and a script) with different values is **opaque**. A call refused before launch (guard, hook deny, user rejection, `Tool execution rejected`) is not an execution.
- **C2. Literal grammar.** A command is **literal** when, after unwrapping at most one `sh|bash|zsh -c|-lc '<script>'` layer, it consists only of the following:
  - words, either bare or quoted, with no `$`, `` ` `` or `\` inside double quotes;
  - stages joined by `&&`;
  - the redirect `2>&1`;
  - one final pipe into `head` or `tail` with numeric options only.

  An argv array without a shell wrapper is literal by construction. Each element is one word and is never re-tokenized.
- **C3. Opaque.** Anything else is opaque. That covers `;`, `||`, any other pipe, `&`, a newline, `$`, a backtick, `(`, `)`, `{`, `}`, other redirects, heredocs and shell keywords. The rule does not try to read an opaque command.
- **C4. Stage-local reading.** In a literal command, each stage is read once, in the directory D2 gives it. No consumer re-reads stages with its own splitter.

## R: runner attribution (is it a test, and whose output grammar applies)

- **R1. Test shape.** An execution is a **test** when its command is literal and its stages are zero or more `cd <word>` stages followed by exactly one runner stage, optionally ending in the C2 pipe. Leading `NAME=value` words, `env NAME=value …`, and wrappers (`npx`, `bunx`, `pnpm exec|dlx`, `yarn exec`, `uv run`, `poetry run`, `timeout N`, `time`) are prefix words of the runner stage.
- **R2. Runner table.** A runner stage matches one entry exactly at the command position:
  - `pytest`, `python[3] -m pytest|unittest`, `node --test`, `vitest`, `jest`, `cargo test|nextest`, `go test`, `swift test`, `make test`;
  - `npm|pnpm|yarn|bun [run] test` or `test:<name>`, with no other suffix, so `npm run testimonials` is not a test;
  - `xcodebuild` only when the bare action word `test` or `test-without-building` appears and is not the value of an option, so `-scheme test build` is not a test.

  Each entry names its summary grammar. Package-manager scripts use the JavaScript family (node test, TAP, vitest, jest, mocha). `make test` and the other entries with no grammar can fail by exit but never pass.
- **R3. Possible test.** If a runner form appears at a command position of a literal command that is not in test shape, the execution is a **possible test**. So is an opaque command in which a runner name appears as a word anywhere. Examples: `false && pytest`, `npm run build && npm test`, `false || pytest`. A possible test's result is always `unclear`, and like any test it supersedes earlier verdicts. Every other execution is **no test**.
- **R4. Grammar.** Only the attributed runner's grammar reads the output. Output is read as the parser decoded it. There is no textual `\n` unescape, and a line is a physical line.
- **R5. Parsers record, the predicate decides.** For each piece of whole output, parsers store a map from grammar to `pass|fail`, computed for every grammar. They never set a single test flag. The predicate picks the attributed runner's entry.
  - **A snapshot** holds the output from its start, such as a finished tool result. It is read as it is.
  - **A fragment** is one chunk of a stream. Fragments of one execution and one stream are joined in their recorded order before any line is read, so `BY` followed by `PASS` is the word `BYPASS`.
  - When the order or a neighbor is unknown, the first and the last line of a fragment are not whole lines and are not read. Only the lines between them count.

- **R6. Whose exit it is.** An exit belongs to the runner only when the record can show that.
  - **Exit 0** belongs to the runner whenever the C2 pipe is absent. Every stage of an `&&` chain must have ended 0, and a wrapper ends 0 only when the command it started did.
  - **A nonzero exit** belongs to the runner only when the runner stage is the whole command and starts without a wrapper. After a `cd` stage, or behind `env`, `npx`, `bunx`, `pnpm exec|dlx`, `yarn exec`, `uv run`, `poetry run`, `timeout N` or `time`, it may come from the part in front, so it is treated as absent. Leading `NAME=value` words start nothing and change nothing.
  - **126, 127 and anything above 128** come from the shell or a signal, never from the runner.
  - **With the C2 pipe** every exit belongs to `head` or `tail`.
  - A package script and `make test` are the runner themselves here (R2), so their exit is the runner's.

  A failure behind a prefix or a wrapper is still seen through the runner's failing summary (T4.2).

## T: terminal evidence (which records belong to the execution, and what they show)

- **T1. Binding by identifier only.**
  - A record binds to an execution only through an identifier both carry. That can be a `call_id`, an item id, a `tool_use_id`, a session id or background task id that the execution's own earlier record announced, or a parent cell id when the cell has exactly one literal child of the receipt's kind.
  - Every identifier a record carries must resolve to the same execution, so a parser registers every alias a call declares. A poll is the one exception, because its result names the poll and not the command:
    1. The result binds to the poll call through the call id they share (`write_stdin` in Codex, `TaskOutput` or `BashOutput` in Claude Code).
    2. The poll call binds to the execution whose earlier record announced the session id or task id in the poll's arguments.

    The result is then a record of that execution. The one-target check applies inside each step: the ids of step 1 must name one poll, the ids of step 2 one execution. A session or task id that no earlier record announced, or that two executions announced, leaves the result unbound.
  - A command string on the record must equal the execution's command, and a record timestamped before the execution started does not bind.
  - Anything else is **unbound**: it is counted as unsupported and never matched by command text or position. ID-less receipts are unbound.
  - An exact duplicate of a bound record is the same record.
- **T2. What a record says.** Each record yields a state (`running | ended | interrupted | unknown`), an exit (an integer, or absent), and summaries.
  - **Where state is read.** Only from fields the harness writes:
    - Codex: the `status`, `exit_code` and `session_id` fields of a result or an exec-cell chunk, and the envelope lines `Process running with session ID N` and `Process exited with code N` in front of the output.
    - Claude Code: `status`, `isAsync`, `interrupted`, `exitCode` and `is_error` of a result, and the `<status>` and `<exit_code>` tags of a poll's envelope.

    The command's own stdout and stderr are never read for state. A test that prints `running` is not running.
  - **Running drops the exit.** When the recognized state is running, launched or pending, any exit on the same record belongs to the launcher and is dropped.
  - **Acknowledgements carry identity only.** A background launch acknowledgement contributes its identity and nothing else: no exit and no summaries.
  - **No exit is not 0.** A missing exit is absent.
  - **Disagreeing fields make the record unknown.** When two recognized fields name different states, or two different exits, the record is `unknown`. This comes before the running clause: structured `ended` with rendered `running` is `unknown`. A field that is missing disagrees with nothing.
- **T3. Order-free.** An execution's evidence is the set of its bound records. The order in which records arrive in the file never changes the result. Joining fragments (R5) uses the order the stream itself records, not the order in the file. Summaries combine with failure winning: a failing line in any bound record means fail, as in a Go run with `ok a` and later `FAIL b`.
- **T4. Result**, first match wins:
  1. Two `ended` records with different exits give `unclear`.
  2. A failing summary from the attributed runner gives `failed`, once an `ended` record is bound. Until then the summary is kept and the result is `unclear`: `go test ./...` can print `FAIL` for one package while others still run.
  3. An `ended` record with a nonzero exit owned by the runner (R6) gives `failed`.
  4. An `interrupted` record, or no `ended` record, gives `unclear`.
  5. Runner-owned exit 0 and a passing summary give `passed`.
  6. Anything else gives `unclear`.
- **T5. Context.** Only main-context executions feed the run verdict. The run verdict is the result of the last main-context test or possible test, in start order. With none, the existing harness `completed`/`unfinished` fallback stands.

## D: directory state (where a command ran)

- **D1. Recorded first.** An execution's directory is the first of these that applies:
  1. its own `workdir`/`working_directory`/`cwd` argument, resolved against the next source;
  2. the cwd recorded on the call's own envelope or on a bound record, such as a receipt. All of them must agree. If two differ, the directory is unknown;
  3. the session cwd, subject to D3, only when neither the call nor any bound record names a directory.
- **D2. Within a command.** In a literal command, `cd <word>` moves the stages after it. A `cd` target containing `$`, `~`, `` ` `` or `*` makes the directory unknown. In an opaque command every file target is unknown. A consumer never re-resolves a stage's target with an outer directory.
- **D3. Across calls.** No directory is carried from one call to the next. In a harness whose shell persists (Claude Code `Bash`), a call with no recorded directory gets an unknown directory once any earlier call in the same context ran a `cd`. Codex calls do not persist a shell, so the session cwd applies.
- **D4. Printed `pwd`.** The output of a literal `pwd` is evidence about its own execution only. If it contradicts the directory D1 gave that execution, the context's directory is unknown until a later call records one.
- **D5. Unknown means no target.** An unknown directory gives a file target of `null`, never a workspace-relative guess. A stage whose head is read-only (`pwd`, `cat`, `ls`, …) never invalidates tree state. This is decided per stage (C4), never from the first word of the command: in `pwd && rm keep.ts` the second stage can delete `keep.ts`, so the state of the tree is no longer known.

## One predicate, and what each caller stops doing

```ts
// src/core/evidence/: command.ts (C, R1–R3, R6), runners.ts (R2, R4, R5), records.ts (T1–T3), verdict.ts (T4), directory.ts (D)
type TestEvidence =
  | { kind: "none" }
  | { kind: "possible"; result: "unclear"; reason: string }
  | { kind: "test"; runner: RunnerId; target: string; result: "passed" | "failed" | "unclear"; reason: string };

function testEvidence(execution: Execution): TestEvidence;   // pure; no trace-wide state
function directoryOf(execution: Execution, context: ContextState): Directory;
```

An `Execution` carries a stable key (call, child or stage), its context, its command (argv or script, plus any conflicting fields), its recorded directories, and its bound records with their ids, timestamps, states, exits and summary maps. Test steps map `passed`, `failed` and `unclear` to `ok`, `error` and `unknown`.

| Caller | Gives the predicate | Stops doing |
|---|---|---|
| Codex parser | Executions with every declared alias, receipts, polls, exec-cell children and per-grammar summaries | ID-less receipt matching, `hasTestFailures`/`hasTestPasses` flags, settling test status |
| Claude parser | Executions with `tool_use_id`, task ids, acknowledgements, `TaskOutput` polls (structured and rendered fields kept apart), interruptions and per-event cwd | Retroactive background settlement, flags from generic result text |
| Run Diff (`normalize.ts`, `run-diff.ts`) | Nothing new. It projects `testEvidence` into test steps, and `runVerdict` reads the last one | `TEST_RE`, `solo`, the test branch of `resolveStatuses`, the pending-poll test merge |
| Branch graph (`model.ts`) | Nothing new. Test nodes take `testEvidence`, and file targets take `directoryOf` | Its own `settled` check, synthetic exec children built from a chunk, outer `stageDirectory` re-resolution, re-tokenizing argv |

## Every review finding, settled

The finding numbers are line numbers in the review files under the phase-2 handoff folder. The receipts round-1 findings come from that round's `review.json`, and #132 is the hunt's combined PR. "Deliberate" means the rule chooses `unclear` where a cleverer parser could be right. Each one is a candidate for a later, separately reviewed widening.

### Round 2 (the four branches at the review cap)

| Finding | Scenario | Question | Clause | Result under the rule |
|---|---|---|---|---|
| receipts r2 #1 | receipt with call_id A and command `pnpm test other-suite` credited to A's `pnpm test` | terminal evidence | T1 (command must equal) | Receipt unbound and counted unsupported. A rests on its own records, so `unclear` if it has none |
| receipts r2 #2 | literal cell child with a zero chunk and an exit-1 receipt; graph and Run Diff disagree | terminal evidence | T1 (parent id, one child), T4.1, one predicate | `unclear` (exits conflict) in both views. With only a passing receipt, `passed` in both |
| receipts r2 #3 | call with id I and call_id A; receipt carries both | terminal evidence | T1 (register every alias) | Receipt binds once, and the result follows T4 |
| conditional r2 #1 | `false \|\| env CI=1 pytest -q`, `cat data \| env CI=1 pytest -q`, `false \|\| command pytest` after a pass | command identity | C3, R3 | Possible test, `unclear`. The earlier pass no longer stands |
| conditional r2 #2 | `FOO=1;pytest -q` after a pass | command identity | C3, R3 | Possible test, `unclear` |
| conditional r2 #3 | `xcodebuild -scheme test build`, `npm run testimonials`, exit 1 | runner attribution | R2 | No test. A failed run step; the test verdict is unaffected |
| conditional r2 #4 | `interrupted: true`, exit 0, passing pytest summary | terminal evidence | T4.4 | `unclear`, never "exited with a failure" |
| conditional r2 #5 | `rg "pytest" "$(pwd)"` after a pass | command identity | C3, R3 | Possible test, `unclear`. **Deliberate** |
| background r2 #1 | `TaskOutput` with `<status>running</status>`, structured exit 0, passing output | terminal evidence | T2 (running drops the exit) | No ended record, so `unclear` |
| background r2 #2 | acknowledgement, launch result with a failing summary, terminal poll passing; order flips the verdict | terminal evidence | T2 (acknowledgements carry identity only), T3 | `passed` in either order |
| background r2 #3 | structured completed with exit 1, rendered completed without an exit, failing output | terminal evidence | T2 (no exit is not 0) | `failed` |
| background r2 #4 | `cd nested && cat a.txt & cat b.txt`, `cd nested & cat report.txt` | directory state | C3, D2 | Read targets unknown. **Deliberate** |
| background r2 #5 | `pytest -k ${FILTER:-a&b}` emits a stray `b}` step | command identity | C3, R3 | One possible-test step, `unclear`, no stray step. **Deliberate** (a pass is not credited) |
| graph r2 #1 | argv `["pwd"]` invalidates `keep.ts` | command identity | C2 (argv literal), D5 | Read-only literal command; `keep.ts` kept |
| graph r2 #2 | argv `["cat", "O'Brien.ts"]`, `["cat", "cash$flow.ts"]` | command identity | C2 (argv never re-tokenized) | One read of the named file; nothing invalidated |
| graph r2 #3 | session `/work/fixture`, call and receipt cwd `/work/fixture/sub`, `cat x.ts` | directory state | D1 | Target `sub/x.ts` |

### Review of this document

| Scenario | Question | Clause | Result under the rule |
|---|---|---|---|
| `cd missing && pytest`, exit 1, no summary | terminal evidence | R6 | The exit may be `cd`'s, so `unclear` |
| `timeout 1 pytest`, exit 124, no summary | terminal evidence | R6 | The exit may be `timeout`'s, so `unclear` |
| `cd pkg && pytest`, exit 1, failing pytest summary | terminal evidence | T4.2 | `failed` |
| Codex command yields, then a `write_stdin` result with its own call id reports exit 0 and a passing summary; the same with a Claude `TaskOutput` poll | terminal evidence | T1 (two steps) | Bound to the command, `passed` |
| finished pytest run that prints `running` to stdout, exit 0, passing summary | terminal evidence | T2 (where state is read) | `passed` |
| structured `ended`, rendered `running` | terminal evidence | T2 (disagreeing fields) | Record `unknown`, so `unclear` |
| `go test ./...` still running, last poll shows `FAIL` for one package, transcript ends | terminal evidence | T4.2, T4.4 | `unclear` |
| Go output `BY` and `PASS` in two chunks | runner attribution | R5 | One line `BYPASS`, no summary |
| a real `PASS` line split over two ordered chunks | runner attribution | R5 | Joined, one passing summary |
| `cat x.ts`, no cwd on the call, receipt cwd `/work/sub`, session `/work` | directory state | D1 | `/work/sub/x.ts` |
| the same with two receipts that name different directories | directory state | D1 | Target unknown |
| `pwd` alone, and `pwd && rm keep.ts` | directory state | D5 | `keep.ts` kept in the first, unknown after the second |

### Round 1 and #132 (same boundaries, earlier rounds)

| Finding | Scenario | Question | Clause | Result under the rule |
|---|---|---|---|---|
| receipts r1 #1 | receipt on a yielded command hides its terminal poll | terminal evidence | T3, T4.1 | Passing poll plus an empty zero receipt gives `passed`. Nonzero poll plus a passing receipt gives `unclear` (exits conflict) |
| receipts r1 #2 | running-session output removes a command from ID-less matching | terminal evidence | T1 | ID-less receipt unbound; no candidate credited |
| receipts r1 #3 | replayed ID-less receipt credits a later rerun | terminal evidence | T1 (no ID-less binding; no binding before start) | Rerun stays `unclear` |
| receipts r1 #4 | receipt with `id: "B"` takes the ID-less path | terminal evidence | T1 (aliases) | A known B binds to B only. An unknown B is unsupported, and A is not credited |
| conditional r1 #1 | `go test ./... \| head -n 1` with one `ok` line | terminal evidence | C2, R6, T4.6 | Exit belongs to `head`, so `unclear` |
| conditional r1 #2 | `pytest -q \| tail -1` printing `PASS` | runner attribution | R4 | Not a pytest summary, so `unclear` |
| conditional r1 #3 | literal `\n` makes a fake pytest summary line | runner attribution | R4 (no unescape) | `unclear` |
| conditional r1 #4 | `case x in "x") pytest -q;; esac` after a pass | command identity | C3, R3 | Possible test, `unclear` |
| conditional r1 #5 | `(cd pkg && pytest); cat README.md` reads `pkg/README.md` | directory state | C3, D2 | Read target unknown. **Deliberate** |
| conditional r1 #6 | pytest summary `65.00s (0:01:05)` read as `unclear` | runner attribution | R4 (grammar fixture) | `passed` |
| background r1 #1 | running poll with exit 0, later failing poll | terminal evidence | T2, T3 | `failed` |
| background r1 #2 | acknowledgement after its receipt in the array | terminal evidence | T3 | `failed` in either order |
| background r1 #3 | launch's own result `interrupted: true` | terminal evidence | T2, T4.4 | State `interrupted`, `unclear` |
| background r1 #4 | `pytest -n $((3 & 1))` | command identity | C3, R3 | Possible test, `unclear`. **Deliberate** |
| graph r1 #1 | earlier `cd sub` overrides the call's recorded `/work/other` | directory state | D1 | `/work/other/x` |
| graph r1 #2 | anonymous sidechain `cd` moves a main-run read | directory state | Context, D3 | Main read unaffected |
| graph r1 #3 | rejected Codex `cd`, or a Claude background `cd`, moves the next read | directory state | C1 (rejected is not an execution), D3 | Codex: session cwd. Claude: the call's own cwd, else unknown |
| graph r1 #4 | `cmd: 'echo ignored'` and `command: 'cd sub'` | command identity | C1 | Opaque; no directory change |
| graph r1 #5 | `bash -lc 'cd sub && cat x'` read as `x` | directory state | C4, D2 | `sub/x` |
| graph r1 #6 | exec child `pwd` prints `/work/other`; next `cat x` is `x` | directory state | D4 | Context directory unknown, so the next target is unknown. **Deliberate** |
| #132 r1 #1 | duplicate Bash results with exit 0 then exit 7 | terminal evidence | T1 (both bound), T4.1 | `unclear` |
| #132 r1 #2, r2 #1 | unknown payload types dropped without an unsupported count | none of the four | Out of scope | Coverage accounting, tracked separately. The rule only needs unbound records counted (T1) |

The hunt audit's piped-test finding (45 quiet passing and 9 quiet failing pytest summaries behind pipes) comes out as follows. Under C2 and T4.2, the 9 failures become `failed`. The 45 passes stay `unclear`, because no runner-owned exit 0 exists. The audit's `false && pytest` case becomes a possible test, so its reason reads "a test may have run", never "the last test run".

## Comparison with Astra's independent proposal

GPT-6.2 Astra got the same inputs and none of this text, and wrote its own proposal first. The two agree on the following:

- the four-way split;
- keeping "possible test" apart from "no test", and letting it supersede earlier passes;
- binding by identifier only, with every alias registered and ID-less receipts unsupported;
- order-free merging, with "running" beating exit 0;
- absent exit is not 0, and interruption is `unclear`;
- runner-scoped grammars with no unescape;
- argv kept as argv, recorded cwd before inferred cwd, and anonymous sidechains kept separate;
- one pure predicate over a reconciled execution, with the graph and Run Diff showing the same result for the same trace.

They differ in four places:

1. **Shell reading.** Astra proposes a faithful parser: substitutions, arithmetic and parameter expansions, subshell and detached-list scope, and conditional arms. That reading makes background r1 #4, background r2 #4 and #5, conditional r1 #5 and conditional r2 #5 come out *correct* rather than `unclear`. This rule uses a literal subset and calls everything else opaque. The reason is what happened in the reviews. Most conditional and background findings in both rounds were the parser misreading syntax it had just learned (`FOO=1;`, `${…&…}`, `$((…&…))`, `case`, subshell `cd`, `&`), and each construct added opened a new boundary. The literal subset closes that class now. Astra's constructs can come back one at a time later, each a widening with its own tests.
2. **Conflicting exits.** Astra keeps an attributable failure (`failed`). This rule says `unclear` when two ended records disagree (T4.1), which matches the fix the #132 reviewer asked for. It affects receipts r1 #1 and receipts r2 #2.
3. **Directory across calls.** Astra allows carrying the cwd with evidence of a persistent shell. This rule never carries it (D3), and turns the gap into `unknown`.
4. **Package scripts.** Astra treats a package script's reporter as unknown unless identified, which leaves `npm test` passes `unclear`. This rule reads the JavaScript grammar family for package scripts (R2), so common `pnpm test` runs can still pass.

## Open questions that need a product decision

1. **ID-less Codex receipts.** The hunt's real case (a later passing `CommandExecution` after an earlier failure) needs the receipt to carry `call_id`. If real rollouts often omit it, T1 leaves those runs `unclear`. Check a sample of real rollouts before PR 5.
2. **Piped passes.** Should `pytest | tail` ever pass? That would need evidence of `pipefail`, which the C2 grammar cannot express today. The default here is no.
3. **Preparatory stages.** `npm run build && npm test` and `source .venv/bin/activate && pytest` are possible tests, so `unclear`. Widening R1 to a quiet-prefix allowlist is the most likely first relaxation.
4. **Conflicting exits:** `unclear` (here) or `failed` (Astra).
5. **Graph status meaning.** A test node's status shows the test result. Should the graph also show that the process itself finished?

## Order of small PRs

Each PR is reviewed against the rows of the tables above that it names.

1. **This document.**
2. **Runner table and grammars** (`evidence/runners.ts`). Per-runner grammars, no unescape, the pytest duration fix. Parsers also record per-grammar summary maps. No verdict change. Rows: conditional r1 #2, #3, #6.
3. **Command shape** (`evidence/command.ts`). Literal grammar, argv handling, possible-test detection, rejected calls. Pure and table-driven, with no consumer change. Rows: every command-identity and runner-attribution row.
4. **Predicate** (`evidence/records.ts`, `verdict.ts`). `testEvidence` over synthetic executions, with every T row and order permutations.
5. **Codex parser emits executions.** Aliases, receipts, polls and exec children; ID-less matching removed. Rows: all receipts rows.
6. **Claude parser emits executions.** Acknowledgements, `TaskOutput`, interruptions and duplicates. Rows: background T rows, #132 r1 #1.
7. **Run Diff switches to the predicate.** Delete `TEST_RE`, `solo`, the test branch of `resolveStatuses` and the pending-poll test merge. Rows: all conditional rows.
8. **Directory and branch graph** (`evidence/directory.ts`, `model.ts`). Test nodes from the predicate and targets from `directoryOf`, with a parity test (graph vs Run Diff on the same trace). Rows: all graph rows, background r2 #4, conditional r1 #5.
9. **Cleanup.** Remove `ATTR.TEST_FAILURES`/`TEST_PASSES` and `test-signal.ts` once nothing reads them.

The four `codex/p2-asr-*-r2` branches are not merged. Their regression tests are good material for PRs 3 to 8, kept wherever the expected result agrees with the tables above.
