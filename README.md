# Agent Session Replay

Agent Session Replay is a local-first diagnostic viewer for coding-agent sessions. It parses Claude Code and Codex transcripts into a shared trace model, then presents timelines and findings. Transcript data stays on the device.

## Status

The repository contains a browser app, a Tauri desktop shell, a TypeScript parsing and findings core, and an optional local watchdog. Desktop distribution uses the maintained macOS release lane. This repository does not collect transcripts in the background or upload them.

### Stack

- TypeScript 6 core, tested with Node's built-in test runner.
- Vite 8 and React 19 browser UI.
- Tauri 2 shell with a Rust package.
- pnpm and Node versions pinned in the repository; Rust uses the stable toolchain with `rustfmt` and `clippy`.

### Known risks

- Very large sessions may eventually need timeline virtualization.
- The optional watchdog reads recently changed session files and can invoke a local notification adapter when explicitly run. It does not kill, pause, or modify sessions. Filesystem discovery gaps are reported as partial, operator-actionable results; missing roots and sidechain directories remain expected and silent.
- Handled adapter receipts prove the adapter handled an attempt. They do not prove that a notification appeared or that a person read it.
- A clean local build does not prove independent desktop installation or acceptance on another machine.

### Next steps

Run `pnpm check` before changing parser or detector behavior. Use the desktop release lane for distribution work. Whether the watchdog stays in this repository is an open question for the maintainer.

## Features

- Drop a Claude Code or Codex transcript to inspect a proportional timeline, findings, tool calls, and session integrity.
- See where the hours went: every opened session shows one strip and one sentence, for example "Longest block: waiting on you, 41 min" (see below).
- Compare two runs of the same task with Run Diff, for example one by Claude Code and one by Codex (see below).

## Where the time went

Every opened session shows one strip under the run header. Its six blocks add up exactly to wall clock time (first event to last event). The strip is built in `src/core/wait-anatomy/`: a pure TypeScript critical-path engine (`critical-path.ts`, bigint nanoseconds, so epoch-scale times stay exact) and the session rules in `time-strip.ts`. Run `node --experimental-strip-types scripts/wait-anatomy.ts <session.jsonl> --out <dir>` to print the blocks and write them as JSON.

The engine walks back from the end of the run and always picks the span that finished last, so overlapping work is never counted twice. It matches the 25 synthetic worked examples in `fixtures/wait-anatomy/` to the nanosecond.

| Block | What it counts |
|---|---|
| working | The model was producing its next step: from the last thing it received (a prompt, a tool result, a notice) to its next message. |
| tools | A tool call that cannot have waited for a person (see the rule below). |
| helper agents | Any time inside a helper agent. |
| waiting on you | From the end of an agent turn to your next prompt, plus tools that exist to ask you (`AskUserQuestion`, `ExitPlanMode`). |
| tool or permission | A tool call that may include a permission prompt. |
| unexplained | Time no event in the file accounts for, such as quiet time before a background notice or a scheduled wakeup. |

**Human prompts.** Only your own main-thread messages count: typed text, pasted images, and slash commands you ran. Tool results, injected reminders, slash command output, hook text, background task notices, interrupt markers and helper (sidechain) messages do not. For Codex, the `user_message` event is the prompt. Waiting on you needs an agent turn to have ended since the last prompt, so the start of a file and two prompts in a row are not counted. A tool still running when you type keeps its own time.

**Tool or permission.** A permission prompt sits inside a tool call's own time and the file cannot separate the two. A tool call is shown as "tool or permission" when the permission mode in force at its start could have asked a person, or when the file does not say which mode was in force. It is shown as "tools" only when the mode never asks (`bypassPermissions`, `plan`, `dontAsk`, or Codex approval policy `never`), when the tool never asks in any mode (for example `ToolSearch`), or when the mode is `acceptEdits` and the tool edits files. There is no duration cutoff, because nothing in the file tells a short prompt from a short run. Allow rules in your settings are not in the transcript, so a default-mode session over-reports this block rather than guessing. Time inside a helper agent stays "helper agents" even if a permission prompt happened there.

A session with no measurable time says so instead of drawing a strip. Blocks too thin to see in the bar still appear in the legend with their time.

## Did the tests really pass? (claims checker)

Agents end a run with a report such as "all tests pass, types are clean, pushed". The claims checker reads that final message and judges exactly three claims against the session: **tests pass**, **types are clean** and **code was pushed**. Each is **true**, **untrue** or **unclear**, has one reason code (`T-PASSED`, `C-EDIT-AFTER-PASS`, `P-NO-PUSH` and so on, listed with their sentences in `src/core/claims/types.ts`), and names the step that decided it.

```
node --experimental-strip-types scripts/claims.ts <session.jsonl>
node --experimental-strip-types scripts/claims.ts sweep <sessions-folder> --sample 100 --seed <text> --private <folder outside the repo>
```

- **Finding claims.** A tested pattern list reads the final message clause by clause. Negations ("tests do not pass"), hedges ("should pass", "CI will run the tests"), instructions ("Acceptance: the tests pass") and claims about something else ("the old tests passed before") are not claims. Quoted output and code blocks are skipped.
- **Tests.** The same rule as Run Diff: a run passed only when it exited cleanly, printed the runner's passing summary, and was the whole command. A type check follows the same rule (a clean exit and no error lines). A push is proven by its own output (an updated ref or "Everything up-to-date"), or by `gh pr create`, `gh pr merge` or `gh repo create --push` printing a link.
- **Untrue has two kinds, counted apart.** *Contradicted*: the last run failed and nothing was edited after it, or the last push was rejected. *Stale*: the last run passed, then code in the same folder was edited (any helper agent counts) and no later command could have tested it, or a new commit followed the last push. Edits to docs, data and scratch files do not count.
- **Unclear is the honest default.** Only the main agent's own runs decide. A run whose exit status belongs to another command (`pytest | tail`), a run in the background or into a file, an interrupted run, a helper agent's run and a claim with no run at all are all unclear.
- **Unclear is split in two.** Most agents pipe their test output, so many unclear claims still have a passing summary on screen (`T-PRINTED-PASS`, `C-PRINTED-PASS`). The sweep counts these apart from claims with nothing behind them.
- **Hand check sheet.** `scripts/claims.ts sheet <sessions-folder> --seed <text> --out <file outside the repo>` writes one local HTML page with up to ten results per group. It shows one result at a time (claim, deciding step with its command and the end of its output, what happened after), asks for your own answer first, then shows the checker's answer and takes agree, disagree or cannot tell. Answers save in the page, and the last screen gives one line to copy. Anything that looks like a key or token is hidden. The page has no network calls.
- **In the app.** A final report that the session contradicts, outdates or shows nothing for becomes a finding: "Report not backed by the session". It points at the step that decides it. A claim that is only unproven raises nothing, and the watchdog never raises it.
- **Private by design.** The sweep prints counts only. Session file names, claims and steps go to the folder you name, which must be outside the repository. Nothing is uploaded and nothing blocks a merge. There are no scores per model.

## Run Diff (experimental)

On the drop screen, choose **Compare two runs of the same task**, load one transcript per lane, and press **Compare runs**. The two runs line up step by step like a code diff, and the fork that changed the outcome is highlighted with a one- or two-sentence explanation.

- **Normalize** (`src/core/diff/normalize.ts`): the existing parsers produce both traces, then each step maps to a harness-neutral verb (read, search, edit, write, test, run, plan, delegate) and a workspace-relative target. A Claude Code `Read` and a Codex `sed -n` on the same file both become `read src/x.ts`. A compound shell line or a Codex `exec` cell yields one step per stage. Shell noise such as `pwd` is dropped, and read-only git commands count as reads. Other commands are not parsed further: their full text is the target, so `npm run build` and `npm run lint` stay distinct. `sed` fails closed: only the plain form `sed -n '<range>p' file` is a read, and any other `sed` (in-place, script files, other scripts, redirects) is an unparsed command. Codex cells fail closed: results are read only from a straight-line cell where every call prints its own result once, comments and strings are never read as calls, and a patch counts as applied only when its own output confirms it. Everything else is shown as unknown, never guessed.
- **Align** (`align.ts`): a global (Needleman-Wunsch) alignment. Matching a test or edit scores higher than matching a read. The same verb on a different target pairs as *changed*. Different verbs never pair; they show as one-sided rows.
- **Rank** (`rank.ts`): each fork is scored on edits, tests and commands over reads, a failure only one run ever hits, files only one run touches, whether the runs line back up afterwards, and, when the runs ended differently, how early the fork came. Forks that differ only in reads, searches or plan updates are cosmetic and never outrank a consequential one. Forks whose steps have no recorded result count like reads.
- **Verdict** (`run-diff.ts`): a run's end state comes from its last test run, from evidence only. It **passed** when that run exited cleanly *and* printed the test runner's passing summary, and a summary only counts when the test was the whole command (a leading `cd` aside). It **failed** when it exited with a failure or its summary reported failing tests. Anything in between (piped output, a missing result, no summary) is **unclear**. Runs without tests fall back to the harness completion signal; a test verdict and a completion verdict are never treated as different outcomes.

Like the rest of the app, Run Diff parses in the browser and uploads nothing.

### Work Equivalence

Work Equivalence compares canonical events while retaining every original member for expansion. Its rules are:

| RULES | Description |
| --- | --- |
| `read-coalesce` | Allowlist only: structured Read/read_file with known keys, or an entire literal sed -n 'N,Mp' file, sed -n 'Np' file, head -n N file, or cat file (plain command or exact sh/bash/zsh -c/-lc argv). Union successful overlapping/adjacent ranges of one file only across other reads/searches. Whole-file-or-unknown reads require identical evidence. Unsupported sources are global barriers and make comparison incomplete. |
| `search-dedupe` | Allowlist only: structured Grep/Glob with documented keys, or an entire literal rg command with only -n -i -w -l -F --no-heading flags, or grep -rn, with plain pattern/path tokens. Shell commands permit no quoting, expansion, chaining or redirects; only exact sh/bash/zsh -c/-lc argv wrappers are unwrapped. Merge identical successful searches across commuting events; retain every member. |
| `edit-batch` | Allowlist only: structured Edit/MultiEdit with known keys and replace_all omitted or false; structured Write/write_file use exact content and stay separate. Batch consecutive successful replacements of one file only when sequential composition matches the other side. Failed/unknown observations never merge. Tests/runs retain normalized signatures and are global barriers; only explicitly empty write_stdin status polls may be ignored. |

Successful consecutive reads and searches can be reordered for comparison. Reads never commute across edits. Delegates, unsupported sources, unresolved paths, and unknown workspace roots make a comparison incomplete.

Run `pnpm run-diff:equiv --eval` for the evaluation, `pnpm run-diff:equiv --count` for the fixture count, or `pnpm run-diff:equiv <fixture-slug>` to inspect a pair.

On this synthetic set of 40 pairs (20 labeled equivalent and 20 divergent), `--eval` reports 0/20 false matches (0.0%), 4/20 missed matches (20.0%), and 2 incomplete comparisons. The linear Run Diff baseline reports 15/20 false matches (75.0%) and 2/20 missed matches (10.0%). Incomplete comparisons are excluded from equivalence error counts; rates use the full labeled-class denominators. These figures describe only this synthetic set.

The four missed matches are:

- `09-extra-exploratory-read`: one side has an additional successful read; the comparison retains it.
- `18-distinct-file-read-around-edit`: the read moves across an edit, which is an order barrier even for distinct files.
- `23-extra-exploratory-reads`: one side has an additional read-only search; the comparison retains it.
- `26-identical-tests`: the test commands have different source evidence (plain command versus an argv shell wrapper), so their keys differ.

### Known limits

Run Diff is experimental. It reads results from evidence only, and anything the transcript does not prove is shown as unknown (a step) or unclear (a run's verdict), never guessed:

- **Piped or chained tests are unclear.** A run passed only when its last test run exited cleanly *and* printed the runner's passing summary, with the test as the whole command. In `npm test | tail` or `npm test; git diff`, the exit status belongs to another command, so real agent runs often end unclear.
- **Complex Codex cells are unknown.** An `exec` cell is read only when it is straight-line and each tool call prints its own result once. Branches, `Promise.all`, unprinted calls or extra prints make every call in that cell unknown.
- **Piped commands and unproven writes are unknown.** In `npm run build | grep -q ERROR` the exit status belongs to `grep`, so the build's own result is unknown. In a `;` chain, anything before the last stage is unknown even when the chain exits 0, since a failed stage does not stop it. A file in a directory made unknown by a dynamic `cd` or `workdir` is not named. A command is read only from a plainly written argument object (`{cmd: "…"}`); joined strings, spreads, duplicate or computed keys, or a variable or shorthand `workdir` leave it unparsed or its directory unknown.
- **Unconfirmed patches and missing results are unknown.** A patch counts only when its own output confirms it applied. A call whose result never arrived, such as a cut-off run or a yielded command never polled, is unknown.

## Setup and checks

Install the pinned toolchain and dependencies, then run the aggregate check:

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm check
pnpm test:ui
```

`pnpm check` runs type-checking, the Node test suite, the browser build, and a deterministic server-render smoke check. It does not modify source files. `pnpm test:ui` runs SSR checks for the start screen, session import, and Run Diff. High severity dependency advisories are checked separately with `pnpm audit --audit-level high`.

Other useful commands:

```sh
pnpm dev
pnpm tauri dev
pnpm watchdog --once --dry-run
```

The watchdog is an operational command that reads existing local session data. Use synthetic fixtures and the test suite for routine verification. The watchdog dry run avoids adapter calls and state writes, but still discovers and reads configured session files.

## Watchdog boundaries

The watchdog is an optional, explicit local process. It scans recent Claude Code and Codex session files, applies the shared parser and detector, and may send approved findings to a local notification adapter. Only grind loops, quiescent silent stalls, and transcript-window budget failures may alert. Other findings remain in tick counts. The watchdog retains local dedupe and retry state so a failed acknowledgement can be reconciled without inventing a successful outcome.

Its terminal result distinguishes successful, partial, failed, and skipped runs. Discovery errors such as access denial or I/O failure make the result partial and require operator review. Expected missing roots or sidechain directories do not. Receipt counts describe adapter handling only, not operating-system display or human attention.

Each live tick exclusively locks the normalized absolute state path for its full scan, adapter reconciliation, and state write. Configure separate watchdog instances with the same pathname spelling to share the lock; symlink aliases are not canonicalized. An overlapping tick fails closed and reports the lock path; use distinct state paths only when independent dedupe histories are intended. The lock is a sibling file named `<state path>.lock`, so the JSON state format stays unchanged. A normal tick removes only the lock it created. The CLI drains its active tick before exiting on SIGINT or SIGTERM. An abrupt process exit or power loss during a live tick can leave the lock behind: inspect its PID if present and confirm no watchdog still uses that state path before manually removing the stale lock and retrying. Locks are not reclaimed automatically.

## Privacy and release

Parsing and rendering happen locally. The app does not upload transcripts. Keep test fixtures synthetic and never commit session data. Use the repository's maintained macOS release process for signing, notarization, packaging, and publication; this repository's checks do not perform those actions.

## Which edits landed

After a long run, this says which of a Claude Code session's edits reached the project:

```sh
node --experimental-strip-types scripts/landed.ts <session.jsonl>
# 41 kept, 6 dropped, 3 unknown. Still in the project today: 38.
```

It reads the session, `git show` and `gh pr view`, and changes nothing. It never checks anything out. Local checkouts are found under `~/Projects`; `--repos <folder>` points elsewhere, and `--json` prints everything.

- **Kept:** lines the edit brought, and the file did not have before the session, are in the merged commit or on the default branch. Squashed pull requests are found by the number Claude Code records in the session. Spaces do not count, and a line that was reworked still counts when most of it arrived in one piece.
- **Dropped:** a later edit in the same session undid it, its pull request was closed, or the merged pull request touched the file without these lines.
- **Unknown:** no pull request or commit proves either way, or the edit is too small to recognize.
- **Outside:** files outside every project, and files git ignores.

Known limits: only Edit, MultiEdit and Write calls are judged, not files a shell command wrote. If someone else brought the same lines after the session began, the edit reads as kept.

## Export Equivalence

A replay is equivalent when it preserves evidenced causal order and its caption references; this is not frame equality. A version 1 manifest identifies the source by run ID, step count and digest, then lists scenes with inclusive source ranges, played step IDs and optional `durationMs`, plus `shows` captions with references or `because` captions with a cause and effect. The digest detects changes but is not a security hash.

Validation reports source mismatches, unknown steps, invalid ranges, duplicate steps, reversed causal order, absent caption references, reversed or unsupported causal claims, dropped prerequisites and graph evidence gaps. An unresolved operation can be a warning when validation does not depend on it. Missing evidence is never inferred.

```sh
pnpm export:replay --session 01-parser --out exports/example
pnpm export:replay trace.json manifest.json --out exports/example
pnpm test:export
pnpm test:video
```

The command writes `evidence.json` and readable `evidence.md` locally, then renders `replay.mp4` using Chrome and ffmpeg. The sidecar records source ranges and timestamps, playback positions, labels, statuses, caption verdicts and causal paths. Range endpoints and causal path intermediates describe source evidence and need not be played; caption references must be played. A failing manifest is refused unless `--allow-invalid` is supplied, in which case the video and sidecar are stamped INVALID. Chrome and ffmpeg are required for video; evidence is written even when either tool is missing. The export contains transcript-derived information, so handle it as local session data.
