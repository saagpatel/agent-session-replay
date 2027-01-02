# Agent Session Replay

Agent Session Replay is a local-first diagnostic viewer for coding-agent sessions. It parses Claude Code and Codex transcripts into a shared trace model, then presents timelines and findings. Transcript data stays on the device.

I fix things here when I feel like it, with no schedule and no promised dates.

## Status

The repository contains a browser app, a Tauri desktop shell, a TypeScript parsing and findings core, and an optional local watchdog. Desktop distribution uses the maintained macOS release lane. This repository does not collect transcripts in the background or upload them.

### Stack

- TypeScript 6 core, tested with Node's built-in test runner.
- Vite 8 and React 19 browser UI.
- Tauri 2 shell with a Rust package.
- pnpm and Node versions pinned in the repository; Rust uses the stable toolchain with `rustfmt` and `clippy`.

### Known risks

- Very large sessions may eventually need timeline virtualization.
- The optional watchdog reads recently changed session files and can invoke a local notification adapter when explicitly run. It does not kill, pause, or modify sessions. While it watches, except with `--dry-run`, it rewrites one small heartbeat file with the time, its process id and the boot id, so a frozen watchdog can be noticed. It leaves the old heartbeat to age after a round that ended partial or failed, or that found one of the two session folders missing, and says so once in its log. Filesystem discovery gaps are reported as partial, operator-actionable results; missing roots and sidechain directories remain expected and do not make a result partial.
- Handled adapter receipts prove the adapter handled an attempt. They do not prove that a notification appeared or that a person read it.
- A clean local build does not prove independent desktop installation or acceptance on another machine.

### Next steps

Run `pnpm check` before changing parser or detector behavior. Use the desktop release lane for distribution work. Whether the watchdog stays in this repository is an open question for the maintainer.

## Features

- Drop a Claude Code or Codex transcript to inspect a proportional timeline, findings, tool calls, and session integrity.
- See where the hours went: every opened session shows one strip and one sentence, for example "Longest block: waiting on you, 41 min" (see below).
- Compare two runs of the same task with Run Diff, for example one by Claude Code and one by Codex (see below).

## Where the time went

Every opened session shows one strip under the run header: six blocks and one sentence, for example "Longest block: waiting on you, 41 min". The blocks add up exactly to wall clock time (first event to last event). The strip is built in `src/core/wait-anatomy/`: a pure TypeScript critical-path engine (`critical-path.ts`, bigint nanoseconds, so epoch-scale times stay exact) and the session rules in `time-strip.ts`. Run `node --experimental-strip-types scripts/wait-anatomy.ts <session.jsonl> --out <dir>` to print the same blocks and write them as two JSON files. It reads the helper transcripts beside the session as well: every `agent-*.jsonl` under `<session>/subagents`, also those of workflows further down. Links in that folder are not followed. If either file exists already, the script stops and writes neither.

The engine walks back from the end of the run and always picks the span that finished last, so overlapping work is never counted twice. It matches the 25 synthetic worked examples in `fixtures/wait-anatomy/` to the nanosecond.

| Block | What it counts |
|---|---|
| working | The model was producing its next step: from the last thing it received (a prompt, a tool result, a notice, the opening of a turn) to the last output of the response that follows. It starts only from an input, so a message with no input before it, such as one long after a tool call that never got a result, is not work. A failed request, a hook or a compaction on the way is not work either: the count starts again after it, and after a failed request only when the recorded delay before the next try is over, whatever arrives in between, unless you interrupt. |
| tools | A tool call under a mode that does not usually ask (see the rule below). |
| helper agents | Any time inside a helper agent. Helper time is known only for Claude Code's `Agent` tool. Codex has none. The older Claude Code name `Task` is not recognized, so those helpers are not shown. |
| waiting on you | From the recorded end of an agent turn to your next prompt, plus tools that exist to ask you (`AskUserQuestion`, `ExitPlanMode`, Codex `request_user_input`). |
| tool or permission | A tool call that may include a permission prompt. |
| unexplained | Time no event in the file accounts for, such as quiet time before a background notice or a scheduled wakeup, the time a stop hook, a compaction or a failed request with its retry delay took, or time after a turn with no recorded end. |

The strip never claims more than the file shows. When the file does not say, the time is unexplained.

**How it reads a file.** Each parser gives one list of events for the main thread and one for each helper: inputs, outputs, turn ends and permission modes. One pass over each list decides what is work and what is a wait. Events at the same time keep their order in the file. A helper's line that does not say which helper belongs to an unknown helper, never to the main thread. Outputs belong to one response when they share a Claude Code message id. A line that Claude Code writes in the model's name (model `<synthetic>`, or an API error message) is no output. Codex records no such id, so a Codex response is over after a tool call, a second message or a usage record.

**Human prompts.** Only your own main-thread messages count: typed text, pasted images, slash commands that run a prompt, and `!` shell lines in their newer form. Tool results, injected reminders, hook text, background task notices, messages from other agents, interrupt markers, compact summaries and helper (sidechain) messages do not. Claude Code puts a reminder before some of your messages. Such a message counts as yours when the file marks it as coming from a person and text is left after the reminders. Otherwise it does not count, and the wait before it is unexplained. Local commands such as `/model` and `/clear` never reach the model, so they neither end nor split a wait, even when they fail. A `!` shell line counts as yours when the file marks it as coming from a person and has the command and its output in one line: the model answers such a line. Older files put the output on a line of its own and name no sender. Those lines are treated like local commands, even where the model went on after them. The time around those is then unexplained. The caveat that Claude Code writes next to local commands is treated the same, also in its older form without a tag. For Codex, a prompt is a `user_message` event. In files without such events it is a user message that does not open with a marker Codex is known to add (`# AGENTS.md instructions`, `<environment_context>`, `<user_instructions>`, `<turn_aborted>`, `<subagent_notification>`, `<user_shell_command>`, `<external_codex_apps_...>`). A message that opens with any other tag counts as yours.

**Waiting on you.** It starts only where the file records the end of the agent's turn: for Claude Code a final stop reason (`end_turn`, `stop_sequence`, `max_tokens`, `refusal`) or the interrupt marker, for Codex `task_complete` or `turn_aborted`. It ends at your next prompt, and only if the main thread received and wrote nothing else in between. A background notice or stop hook feedback before your prompt therefore leaves that time unexplained. When Claude Code records a stop hook summary, a compaction, a turn duration, a failed request or a placeholder reply after the end, or Codex a compaction, the wait starts at that line and the time before it is unexplained. After a failed request it starts when the retry delay is over. Codex writes `task_started` just before your prompt. It belongs to the prompt when the prompt is the first input after it, no other turn opened in between, and the line names no parent turn, automation or app tool as its cause. A message typed in the middle of a turn is no wait, two prompts in a row are no wait, and a tool call without a result never becomes one. Without a recorded end the time is unexplained.

**Tool or permission.** A permission prompt sits inside a tool call's own time and the file cannot separate the two. A tool call is shown as "tool or permission" when the permission mode in force at its start may have asked a person, or when the file does not say which mode was in force (a Codex approval policy that is not a word counts as not said). It is shown as "tools" only when the mode usually does not ask (`bypassPermissions`, `dontAsk`, or Codex approval policy `never`), when the tool never asks in any mode (for example `ToolSearch`), or when the mode is `acceptEdits` and the tool edits files. Those modes can still ask in rare cases. `bypassPermissions` still asks for a few risky commands, and `acceptEdits` asks for protected paths. Such a prompt cannot be told apart from the tool run and counts as tools. `plan` is not in the list, because it can ask. There is no duration cutoff, because nothing in the file tells a short prompt from a short run. Allow rules in your settings are not in the transcript, so a default-mode session over-reports this block rather than guessing. Time inside a helper agent stays "helper agents" even if a permission prompt happened there.

**Limits.** A line with no readable time of its own starts and ends nothing. It is left out and counted in a note. Only a permission mode applies without one, from its place in the file. A line repeated with the same id counts once, and a copy of a tool call without a time never replaces the one with a time. A session whose first and last events are more than 104 days apart cannot be measured exactly and says so. With several files the main transcript is read first.

A session with no measurable time says so instead of drawing a strip. The legend under the bar names all six blocks with their time and share, also those too thin to read in the bar. Screen readers get the same words and times.

## Did the tests really pass? (claims checker)

Agents end a run with a report such as "all tests pass, types are clean, pushed". The claims checker (`src/core/claims`) reads that last message and judges exactly these three claims against the session. Each is **true**, **untrue** or **unclear**, with one reason (all are listed in `types.ts`) and the step that decides. It works with short lists of what it knows. A sentence that is not of a known form gives no claim. An option of the run that is not on a list keeps a passed run unclear. Any other command that is not on a list may have changed files and may have been a test run. It leaves a run unproven when it came after that run, ran outside its folder, failed, printed failures, or names tests or types itself. So unclear is a common answer.

A report that has a word from a broad list of reservations anywhere, such as "but", "still", "only", "not" or "failing", is never called untrue: where the session speaks against it, the answer is unclear.

For tests and types it looks at the last run before the report. When the report names a runner anywhere outside code blocks, such as `pytest`, only runs of that runner count here, and when it names several, each needs its own, whatever the report says about it. The first row that fits decides:

| The session shows | Answer |
|---|---|
| The report names a language, a suite or a place, such as "Python", "the e2e tests" or "tests pass on main", or has another sentence about it that says less | unclear |
| No run it can read, or none of a runner that the report names | unclear |
| The report names runners, and the last run of all is a failed one of another runner | unclear |
| The last run failed, it was the main agent's, it ran in the one folder where the session worked, no change after it is shown that matters to it, and no other run speaks against it | **untrue**, contradicted |
| Any other failed last run | unclear |
| The last run was good and also the main agent's in that one folder, code in its folder and language was edited after it, and no later command could have repeated it | **untrue**, edited after |
| The last run was good, and files changed or may have changed during or after it | unclear |
| The last run was piped (except into `tail` as described below), chained with `;` or `\|\|`, in the background or stopped, or it printed no summary | unclear |
| The last run covered a part only, or had an option or a variable that is not on a list | unclear |
| A different run failed or shows no result, or an unknown command failed or may have been a run | unclear |
| The last run was in another folder than the work, or files outside its reach were or may have been changed | unclear |
| The run shows another number of passed tests than the report names for it | unclear |
| The last run was the whole command, exited cleanly and showed no failure | **true** |

- **A run** is a test runner or type checker from the list in `commands.ts`. It covers everything only when every option and variable is one that leaves nothing out. Commands joined by `&&` alone count as whole, because a clean exit covers all of them. A pipe hides the exit status, with one exception: after `set -o pipefail &&` in the same command, also written `-eo` or `-euo`, a run piped only into `tail` with a number of lines (`tail -5`, `tail -n 30`) counts like one without a pipe. The whole command must be joined by `&&` alone, with no second `set` in it, and the summary must be in the lines shown. Tests must also print a summary with a passed test. A type checker is often silent, so a clean exit without error lines is enough there.
- **A change** is an edit, a file written, moved or removed by the shell, a commit or a push whose hooks printed something, or any command that is not on the list of those that leave files alone. The head of a `for` loop over plain words changes nothing, and what the loop does is read command by command. A test runner with an option that is on no list counts as such a command, because it may update snapshots. Edits to documents and to scratch files outside the tested folder are ignored. The checker does not read what an edit changed, so an edit of a comment counts as well. What `pnpm test` and other package scripts run is not shown, so an edit after one is unclear, never untrue.
- **Pushes.** True needs git's own line for the updated branch, or "Everything up-to-date" for a branch that the command names, and no commit or unknown command after it that may be left without a push. Every branch that the items about pushing name, or that another sentence starts with, must be one that the push updated, no other sentence may speak of something unpushed, and a report that says "everything" needs every edited file added and committed. A push speaks only for its own folder tree and for worktrees that the session added to it, so an edit, a commit or a failed push in another repository needs a good push there. Untrue needs the main agent's rejected push where the session worked, or a commit on the same branch after the last push, and no later command that could have pushed. When the report names one thing ("pushed the fix") or speaks of another commit, a later commit makes the answer unclear, and so does an edit that was never committed. After "committed and pushed", so does any edit with no commit after it.
- **Helper agents** count for the work: their runs and edits count like the main agent's, but a helper's run never makes a report untrue. Only the main agent's last message is read for claims.
- **Claims** must be plain English statements by the agent about itself or without a subject. Every word before the claim must be on a list, except one word that says which tests ("the parser tests pass") and a first part that says what the agent did or what became of a thing ("I refactored the parser and all tests pass", "The gap is closed, and all tests pass"). In a list such as "all 95 tests and the build pass", the tests count as passed. "96 tests, 0 failures" and "`cargo test` — 3/3 PASS" are read too. A gate of the project that names what it holds ("`make check` passes: 142 tests, mypy") is a claim as well. Negated, conditional, quoted, past and partial sentences, open boxes, tables, lists under a heading that does not promise results, somebody else's report and other languages give no claim. Many true sentences give none either. A claim that names one group of tests, a language, a suite, a place or such a gate is never called true or untrue. One that mentions skipped tests can be true, but is never called untrue. All sentences about the same thing are read as one claim: each adds the numbers and branches it names, and one that fails or is negated keeps the claim from being true.
- **Limits.** Package scripts named `build`, `dev`, `start`, `preview` or `serve` are trusted by name to change no code. A `pnpm test` that by itself runs only a part of the tests looks like a whole run. So does `cd packages/a && pnpm test` in a repository with more packages, a bare `cargo test` in such a workspace, and a bare `tsc --noEmit` whose `tsconfig.json` holds only `references`. Skipped tests do not change the answer.

**In the app.** An opened session gets a finding when its report does not hold: a warning when the session contradicts it or code was edited after the last run, a note when this checker found no run or push it can read. The finding points at the steps that decide. A claim that is only unproven raises nothing, and neither does a missing run when an unknown command or a package script may have been it. The watchdog never raises it.

**On the command line.** The terminal shows answers, reasons, step numbers and counts, never text from a session.

```
node --experimental-strip-types scripts/claims.ts <session.jsonl>
node --experimental-strip-types scripts/claims.ts count <sessions-folder>
node --experimental-strip-types scripts/claims.ts sheet <sessions-folder> --out <file.html>
```

`count` reads a folder that holds one folder per project. Unclear claims are counted apart when a good result of that kind is shown anywhere before the report, whatever the reason is. `sheet` writes one local page to check the checker by hand, with up to ten results per group. It shows the claim, the deciding step and what came after, asks for your answer first, and then shows its own. Your answers stay in the page. The page holds text from your sessions, so its file must be new and outside any repository. Common forms of keys, tokens and passwords are hidden, others are not, so read the page before you share it. It is set to load nothing from anywhere.

## Finder preview (Session Strip)

The `quicklook/` folder holds a small macOS app and a Quick Look extension. Select a saved Claude Code session (`.jsonl`) in Finder and press Space. You see one strip of its tool calls, red where a call failed, plus the run length and the last message. The file of a helper agent shows that helper's last message; in the file of the session itself, a helper's words are never shown as the last message. Only lines that can be read count for this. When a line was too long to read, no helper's message is shown. Other `.jsonl` files show their first lines as plain text.

- Each tick is one `tool_use` entry of a message in the file. A long session merges neighbouring calls into one tick, and a failure or a missing result always stays visible. A failed call is one whose result has `is_error` set. A call with no result is drawn hollow, or as a ring where ticks are narrow. The words below give the exact counts, and say when lines could not be read.
- It is read-only and sandboxed, has no network entitlement, and reads the file line by line. A line over 32 MiB is skipped and counted.
- The parser is a plain Swift package with tests: `quicklook/scripts/test.sh`. The command line tool `session-strip FILE` prints the counts.
- Build the app with `quicklook/scripts/build.sh WORKDIR`. It is signed ad hoc for local use only.
- macOS decides which preview wins for `.jsonl`, so the preview may not appear until the app has been opened once and Quick Look is reset with `qlmanage -r`. It cannot appear while another app's own type for `.jsonl` wins.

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

For a quick local check, pass every changed path to `scripts/test-affected` from the repository root.
For example, `scripts/test-affected src/core/diff/branch/git-sha.ts` includes branch tests,
parser evidence and server-render checks. Watchdog source edits run all watchdog tests,
including the slower real heartbeat and adapter checks. A test file selects itself.
Use `scripts/test-affected --help` for supported paths.
The command reads the current source on every run. Use the full checks below for shared code,
unsupported changes and delivery.

Install the pinned toolchain and dependencies, then run the aggregate check:

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm check
```

`pnpm check` runs type-checking, the Node tests, the server-rendered screen checks (`pnpm test:ui` runs only those), the browser build, and a deterministic server-render smoke check. It does not modify source files and works on a Mac without Xcode. It leaves out the two real film renders and says so: `pnpm test:video` runs them. The Swift tests of the Finder preview run with `quicklook/scripts/test.sh`. CI runs `pnpm check` on Linux and the Swift tests on macOS. High severity dependency advisories are checked separately with `pnpm audit --audit-level high`.

Other useful commands:

```sh
pnpm dev
pnpm tauri dev
pnpm watchdog --once --dry-run
```

The watchdog is an operational command that reads existing local session data. Use synthetic fixtures and the test suite for routine verification. The watchdog dry run avoids adapter calls and state writes, but still discovers and reads configured session files.

## Watchdog boundaries

The watchdog is an optional, explicit local process. It scans recent Claude Code and Codex session files, applies the shared parser and detector, and may send approved findings to a local notification adapter. Only grind loops, quiescent silent stalls, and transcript-window budget failures may alert. Other findings remain in tick counts. The watchdog retains local dedupe and retry state so a failed acknowledgement can be reconciled without inventing a successful outcome.

An alert that the adapter answers with `failed` was not shown. It is offered again, as the same event, after 15, 30, 60, 120 and 240 minutes, until the adapter takes it. After the last one the watchdog gives up and says so. An alert answered with `unknown` may have been shown. It is offered once more after the next pause, so at worst you see it twice. If the answer is `unknown` again, the watchdog gives up and says so. A due alert is offered only if its finding still stands, also when the session was quiet for so long that it is no longer scanned: the watchdog then reads its files once more. When a complete reading no longer shows the finding, or the session is deleted, the offers end and the watchdog says so. A session folder that is missing as a whole does not count as deleted sessions. A reading that failed or was not complete ends nothing. If the finding returns, the same alert starts again, after the pause that was running. If the finding went on after the first offer and is critical now, a critical alert takes its place. When an alert of a scanned session is due and the scan left out older helper files, the watchdog reads those again too. Every failed answer makes that tick's result partial, and so does an alert that is given up after its last offer. In quiet hours, or when its hourly limit is full, the adapter tries nothing and repeats its last answer. The watchdog sees that by the date in the answer, does not count the offer, and asks again after 30 minutes, for a day at most.

If the adapter gives no usable answer at all, the alert of a session that is no longer scanned gets the same pauses and the same limit, and the watchdog says when it gives up. For such sessions it makes at most five offers in one round and stops for that round after the first unusable answer. When the store of retained alerts is full, the watchdog may end waiting retries early, and says so, to make room. The number of offers, the time of the next one, the time of the first one, whether an answer was unknown, how often nothing was tried and whether the finding is gone stand next to the retained alert in the state file. An alert that you abandoned in the adapter is not shown again. Neither is an alert that an older version of the watchdog already settled, whatever the answer was.

An alert that the adapter holds back in quiet hours or above its hourly cap is not lost. It waits in the state file, and the watchdog sends one summary for all of them: at the first full or half hour after quiet hours end, or as soon as the cap allows, checked every ten minutes. An alert that was given up after failed offers goes into the next summary too. The summary names only the kinds of alerts, those with urgent ones first, and how many of each; the details are in the watchdog's log. An alert leaves the list when its finding or its session is gone, after seven days, or when more than 200 wait; the last two are counted in the summary. A summary with an unknown answer is offered once more, so at worst you see it twice. Quiet hours stay quiet, also for urgent alerts. This needs an adapter that accepts `agent_watchdog.summary` events; until then the alerts stay on the list. Status: waiting for the maintainer's yes.

Its terminal result distinguishes successful, partial, failed, and skipped runs. Discovery errors such as access denial or I/O failure make the result partial and require operator review. Expected missing roots or sidechain directories do not. Receipt counts describe adapter handling only, not operating-system display or human attention.

Each live tick exclusively locks the normalized absolute state path for its full scan, adapter reconciliation, and state write. Configure separate watchdog instances with the same pathname spelling to share the lock; symlink aliases are not canonicalized. An overlapping tick fails closed and reports the lock path; use distinct state paths only when independent dedupe histories are intended. The lock is a sibling file named `<state path>.lock`, so the JSON state format stays unchanged. A normal tick removes only the lock it created. The CLI drains its active tick before exiting on SIGINT or SIGTERM. An abrupt process exit or power loss during a live tick can leave the lock behind: every later tick then stops at it and says so. Pause the watchdog's job, make sure no round is running on any machine that uses the state folder, look at the lock file, then remove it. The process id in it is a hint and no proof. Locks are not reclaimed automatically.

## Privacy and release

Parsing and rendering happen locally. The app does not upload transcripts. Keep test fixtures synthetic and never commit session data. Use the repository's maintained macOS release process for signing, notarization, packaging, and publication; this repository's checks do not perform those actions.

## Which edits landed

After a long run, this says which of a Claude Code session's edits are on the default branch, edits by helper agents and workflow helpers included:

```sh
node --experimental-strip-types scripts/landed.ts <session.jsonl>
# 41 kept, 3 undone by the session itself, 6 not on the default branch, 2 unknown. Still there today: 38.
```

It reads the session and git, and changes neither. It never uses the network, not even for what a partial clone lacks (git must know `--no-lazy-fetch`), runs no program from a repository's settings, and ignores replaced commits and grafts. Local checkouts are found under `~/Projects`; `--repos <folder>` points elsewhere, and `--json` prints everything. Variables such as `GIT_DIR`, which a git hook hands on, are not passed to git.

To see the verdicts in the app, write them to a file and open it with the session:

```sh
node --experimental-strip-types scripts/landed.ts <session.jsonl> --out <new file.json>
```

Drop the session and this file together on the start screen, or open the file later in the panel "Which edits landed" of the open session. The panel shows the summary, then the edits that are not on the default branch, those the session undid, and the unknown ones. Each has its path, a reason and a button that opens its step. The app only reads the file. It never asks git.

`--out` never replaces a file, and only you can read the new one. It holds the session's id, the time, the name and compared commit of each project, and for each edit its number, step id, path inside the project, verdict and reason. It holds no text of an edit. A path that is outside every project or would name your home folder is left out, and the app then takes it from the open session. Project names and paths are in it, so look before you share it. The app refuses a file that is damaged, too large (8 MB, 10,000 edits), of another version, or made from another session. It says when the session went on after the file was made.

An edit's own lines are those its file did not have on the default branch just before the edit was made. Lines are compared whole and without spaces. Only a line of 40 characters or more may be spread over several lines, for formatters that wrap. An edit that only removed lines is kept when they stand there less often.

The default branch is the one the clone last saw on `origin`, along its first parents. A project without a remote is compared with its checked-out branch, and a note says so. The first line that fits decides:

| What the session and git show | Verdict |
|---|---|
| The file is outside every project, or git ignores and does not track it | **outside** |
| The project, its default branch, or the file just before the edit cannot be told or read, as in a shallow clone, or when commit dates run backwards around the edit | unknown |
| The session has no result for the call, as when it stops in the middle of one, so nobody knows whether the file was changed | unknown |
| The edit has no lines of its own, or only very short ones | unknown |
| A version of the file on the default branch since the edit has at least half of its lines | **kept** |
| The edit and the versions are so large that the search was given up | unknown |
| Later edits of the session took nearly all of its lines out of the same file, no copy that the session put in is left, and none was put elsewhere or only reworked | **undone** |
| A version has fewer than half of its lines | unknown, with the share |
| Something new in a version looks like one of its lines reworked, where quote signs, commas and semicolons do not count, or the search got too long to tell | unknown |
| A version of the file cannot be read: it is missing in this clone, not UTF-8 text, a link, a Git LFS pointer, under a `filter` attribute today or just before the first edit, or git knows the path only in another case or accent form | unknown |
| The edit only removed lines, and the whole file is gone or the session itself had added one of those lines | unknown |
| The project was only guessed from the name of a removed worktree | unknown |
| Every version can be read, and none has any of its lines | **absent** |

Absent says nothing about other branches, open pull requests, or anything after the last fetch. For an edit that only removed lines, it means that they are still there. A line that was heavily reworked can read as absent too: the search for likenesses only raises doubt, it does not find everything.

A worktree counts as removed when its `.git` is gone, even if other files stayed behind. Its project is then told from its place or its name.

Known limits: only Edit, MultiEdit and Write calls are judged, not files a shell command wrote. A file is followed by its path, so work that moved to another file is absent. If someone else brought the same lines after the edit, or removed the same lines, it reads as kept. A Write or edit at the same path that was meant for another branch marks the earlier edit as undone.

## Where restarts still pass

A tool that saves the files after every step of a run can restart a failed run from several of those steps and test each result. The app shows what came out, one lamp for each step: how many of its usable tries passed, and one sentence, for example "Green turns red between step 3 and step 4: step 4 probably sank the run." A restart that broke off without passing counts neither for nor against its step. The sentence says "Not clear" when tries from one step disagree, when a later step passes after an earlier one failed, or when a step has fewer than three usable tries. The app only reads the file. It restarts nothing.

Drop the session and the result file together on the start screen. For a session with edits you can also open the file later, with the button in the panel "Which edits landed".

The file is JSON and its name ends in `.json`. At the top it has `format` (`"sank/1"`), `session`, `project`, `model` (or null), `made_at` (UTC, to the second), `verdict` and `lamps`. Each lamp has `step` (0 is the start, and only states with a changed file count), `tool`, `passes`, `green` (more than half passed) and `tries`. Each try has `passed`, `seconds`, `turns`, `cost_usd`, `trouble` (why it broke off) and `kept` (the branch it was kept as). The last four can be null. `tool` is Bash, Edit, MultiEdit, Write, NotebookEdit, or empty when no tool call made the step, as at the start. A lamp can also have `tool_use_id`, the id of the tool call it was saved after, or an empty text when there was none. Only with an id does it become a button that opens its step, because the step number alone does not say which call it was.

The app refuses a file that is damaged, too large (8 MB, 100 lamps, 100 tries for each), of another version, or made from another session. It does not show the file's own `verdict`.

## Export Equivalence

A replay is equivalent when it preserves evidenced causal order and its caption references; this is not frame equality. A version 1 manifest identifies the source by run ID, step count and digest, then lists scenes with inclusive source ranges, played step IDs and optional `durationMs`, plus `shows` captions with references or `because` captions with a cause and effect. The digest detects changes but is not a security hash.

Validation reports source mismatches, unknown steps, invalid ranges, duplicate steps, reversed causal order, absent caption references, reversed or unsupported causal claims, dropped prerequisites and graph evidence gaps. An unresolved operation can be a warning when validation does not depend on it. Missing evidence is never inferred.

```sh
pnpm export:replay --session 01-parser --out exports/example
pnpm export:replay trace.json manifest.json --out exports/example
pnpm test:export
pnpm test:video
```

The command writes `evidence.json` and readable `evidence.md` locally, then renders `replay.mp4` using Chrome and ffmpeg. The sidecar records source ranges and timestamps, playback positions, labels, statuses, caption verdicts and causal paths. Range endpoints and causal path intermediates describe source evidence and need not be played; caption references must be played. A failing manifest is refused unless `--allow-invalid` is supplied, in which case the video and sidecar are stamped INVALID. Every card stays on screen at least as long as its text takes to read: half a second plus 20 letters a second, the rule Frame Lint uses for captions, rounded up to whole film frames. Headings, step lines and captions count on every card that shows them. Scene and page counters, step numbers, caption references and the source digest are there to look up and do not count. A card that would need more than 15 seconds is split into more pages, and a caption that would need more than that alone is refused by name. A card shows at most 60 characters of a step label, 64 of a title or scene name and 24 of a status or lane, and fewer when the letters are wide. The evidence keeps the text each was cut from, which for a tool step is itself at most 100 characters, and lists the seconds each card needs and gets. Chrome and ffmpeg are required for video; evidence is written even when either tool is missing. Chrome runs headless with a throwaway profile and never opens your keychain. `pnpm test:video` renders with the Chromium that Playwright installed, or the browser named in `CHROME_PATH`, and skips the real renders, by name, when there is none or when `ASR_SKIP_VIDEO` is set. The export contains transcript-derived information, so handle it as local session data.
