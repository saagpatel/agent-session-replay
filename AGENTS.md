# AGENTS.md

## Purpose

Agent Session Replay is a local-first diagnostic viewer for coding-agent sessions. It parses Claude Code and Codex transcripts into a shared trace model, then presents timelines and findings. Transcript data is not uploaded.

## Layout

- `src/core/`: transcript parsers, trace model, detectors, run comparison, and replay export.
- `src/ui/`: Vite and React browser interface.
- `src/watchdog/`: explicit local session scan, alert policy, adapter, and terminal result.
- `src-tauri/`: Tauri desktop shell and Rust package.
- `scripts/`: local developer helpers, deterministic SSR checks, and release generation tools.
- `fixtures/`: synthetic inputs and expected smoke-test results.

## Setup

Use the versions pinned by `.node-version`, `package.json`, and `rust-toolchain.toml`. Install JavaScript dependencies with `pnpm install --frozen-lockfile`. Core tests use Node's built-in test runner and do not require a separate test framework.

## Checks

- `pnpm check`: type-check, tests in `src/` and `scripts/`, SSR screen checks, browser build, and deterministic render smoke. It needs no Xcode. It leaves out the two real film renders and the Swift tests.
- `pnpm test:ui`: only the SSR checks for the start screen, session import, time strip, landed edits, restart lamps, and Run Diff.
- `pnpm test:video`: the film export tests with the two real renders. They need ffmpeg and a browser, and are named as skipped without them.
- `quicklook/scripts/test.sh`: the Swift tests of the Finder preview. Needs Xcode on a Mac.
- `pnpm audit --audit-level high`: dependency advisory gate.
- `cargo check --locked --manifest-path src-tauri/Cargo.toml`: Rust shell compile check.
- `python3 -m unittest scripts.test_build_watchdog_release`: atomic release-builder tests.

CI runs `pnpm check` and the advisory gate on Linux, and the Rust compile check and the Swift tests on macOS. A pull request to main runs the Rust compile check only when it changes `src-tauri/`, `rust-toolchain.toml` or the workflow; main always runs it. The real film renders and the release-builder tests run nowhere by themselves, so run them by hand after a change there.

A check must not be green when it looked at nothing. `scripts/tests-ran.mjs` fails a run in which a test file ran no test or ended early, and names every skipped test. Put new tests in `src/` or `scripts/` as `*.test.ts`. A new Swift test file is named `*Tests.swift`, with a class of the same name.

There is no separate lint or format command configured. Keep changes focused and run the smallest relevant checks during development, followed by the requested delivery gates.

## Boundaries

- Parsing, findings, and rendering remain local. Do not commit real session data.
- Keep fixtures synthetic and free of personal identifiers and machine-specific paths.
- The optional watchdog runs only when explicitly invoked. It reads recent session files and can call a local notification adapter; it does not stop, pause, or modify sessions.
- While it watches, except with `--dry-run`, it rewrites one heartbeat file after each round that succeeded and found both session folders. Maintainer decision of December 24, 2026: the file holds the time, the process id and the boot id, and nothing about sessions. Do not add fields without a new decision.
- Missing discovery roots and sidechain directories are expected. Permission and I/O discovery failures must remain visible as partial, operator-actionable results.
- Adapter-handled receipts do not prove display or human attention.
- `scripts/landed.ts` and `scripts/claims.ts sheet` each write one file, only when `--out` asks for it: `scripts/landed.ts` a result for the app, without the text of edits, and `sheet` a private page for checking claims by hand, with text from sessions. Maintainer decision of December 25, 2026: a new file only, readable only by its owner. Do not add fields or other files without a new decision.
- Do not add collection, upload, daemon, or write flows without a separate maintainer decision.
- Use the maintained desktop release process for signing, notarization, packaging, and publication.

## Delivery

Run `pnpm check` and relevant platform checks before delivery. Keep public release, signing, publishing, and deployment work out of routine source changes. Preserve the existing privacy boundary and report local checks separately from hosted, desktop-installation, or human-acceptance evidence.
