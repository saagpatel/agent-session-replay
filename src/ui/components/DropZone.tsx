import { useRef, useState } from "react";

import { parseJsonl } from "../../core/jsonl.ts";
import { mainFirst } from "../../core/parse.ts";
import { MAX_RESULT_BYTES, resultKind, type ResultFile } from "../../core/results.ts";

const JSONL = /\.jsonl?$/i;
const RECORDER_FILE = /\.afr\.jsonl?$/i;

export interface DropPayload {
	/** Null when only result files were dropped. */
	session: { name: string; text: string } | null;
	results: ResultFile[];
}

export interface DroppedFile {
	file: File;
	name: string;
	path: string;
	size: number;
	text: () => Promise<string>;
}

function droppedFile(file: File, path: string): DroppedFile {
	return {
		file,
		name: file.name,
		path,
		size: file.size,
		text: () => file.text(),
	};
}

/** Recursively collect files from a dropped entry (so a session folder picks up
 * its subagents/ sidechains). Entries must be read synchronously from the drop. */
export function readEntry(entry: FileSystemEntry, out: DroppedFile[]): Promise<void> {
	return new Promise((resolve, reject) => {
		if (entry.isFile) {
			(entry as FileSystemFileEntry).file(
				(f) => {
					out.push(droppedFile(f, entry.fullPath || f.name));
					resolve();
				},
				(error) => reject(new Error(`Could not read dropped file '${entry.fullPath}': ${error?.message ?? "unknown error"}`)),
			);
		} else if (entry.isDirectory) {
			const reader = (entry as FileSystemDirectoryEntry).createReader();
			const collected: FileSystemEntry[] = [];
			const pump = () =>
				reader.readEntries(
					(batch) => {
						if (batch.length === 0) {
							Promise.all(collected.map((e) => readEntry(e, out))).then(() => resolve(), reject);
						} else {
							collected.push(...batch);
							pump();
						}
					},
					(error) => reject(new Error(`Could not read dropped directory '${entry.fullPath}': ${error?.message ?? "unknown error"}`)),
				);
			pump();
		} else {
			resolve();
		}
	});
}

export function droppedFiles(files: File[]): DroppedFile[] {
	return files.map((file) =>
		droppedFile(file, file.webkitRelativePath || file.name),
	);
}

export async function filesFromDrop(dt: DataTransfer): Promise<DroppedFile[]> {
	const items = dt.items;
	const roots: FileSystemEntry[] = [];
	if (items?.length && typeof items[0]?.webkitGetAsEntry === "function") {
		for (const it of Array.from(items)) {
			const e = it.webkitGetAsEntry?.();
			if (e) roots.push(e);
		}
	}
	if (roots.length === 0) return droppedFiles(Array.from(dt.files));
	const out: DroppedFile[] = [];
	await Promise.all(roots.map((e) => readEntry(e, out)));
	return out.length > 0 ? out : droppedFiles(Array.from(dt.files));
}

/** Tells result files from the rest by what their `format` says. */
export async function sortFiles(files: DroppedFile[]): Promise<{ results: ResultFile[]; rest: DroppedFile[] }> {
	const results: ResultFile[] = [], rest: DroppedFile[] = [];
	for (const f of files) {
		const kind = /\.json$/i.test(f.name) ? resultKind(await f.file.slice(0, 400).text()) : null;
		if (kind) results.push({ kind, text: await f.file.slice(0, MAX_RESULT_BYTES + 1).text() });
		else rest.push(f);
	}
	return { results, rest };
}

/** Merge the .jsonl files of a session into one event stream (main first). */
export async function combine(
	files: DroppedFile[],
): Promise<{ name: string; text: string } | null> {
	if (files.some((f) => RECORDER_FILE.test(f.name))) {
		throw new Error("Recorder archives no longer open here. Drop a Claude Code or Codex session transcript.");
	}
	const jsonl = files.filter((f) => JSONL.test(f.name));
	if (jsonl.length === 0) return null;
	jsonl.sort((a, b) => b.size - a.size);
	const loaded = await Promise.all(jsonl.map(async (f) => ({ name: f.name, text: await f.text() })));
	// The main transcript is the largest file that is not a helper's; it goes first.
	const ordered = mainFirst(loaded);
	const texts = ordered.map((f) => f.text);
	const main = ordered[0]?.name ?? "session";
	const ids = new Set<string>();
	for (const text of texts) {
		for (const row of parseJsonl(text)) {
			if (!row || typeof row !== "object") continue;
			const event = row as Record<string, unknown>;
			const payload = event.payload;
			const id = event.type === "session_meta" && payload && typeof payload === "object" && "id" in payload
				? payload.id : event.sessionId;
			if (typeof id === "string" && id.trim()) ids.add(id);
			if (ids.size > 1) throw new Error("These files belong to different sessions. Drop one session at a time.");
		}
	}
	const name = jsonl.length === 1 ? main : `${main} +${jsonl.length - 1}`;
	return { name, text: texts.join("\n") };
}

export function DropZone({
	onLoad,
	onError,
	onCompare,
}: {
	onLoad: (payload: DropPayload) => void;
	onError: (message: string) => void;
	/** Opens Run Diff: two runs of one task, side by side. */
	onCompare?: () => void;
}) {
	const [over, setOver] = useState(false);
	const inputRef = useRef<HTMLInputElement>(null);

	async function take(files: DroppedFile[]): Promise<void> {
		try {
			const { results, rest } = await sortFiles(files);
			const session = await combine(rest);
			if (!session && !results.length) {
				onError("No transcript found. Drop a session folder or .jsonl files.");
				return;
			}
			onLoad({ session, results });
		} catch (e) {
			onError(e instanceof Error ? e.message : String(e));
		}
	}

	return (
		<main className="drop">
			<div
				className={`drop__box${over ? " drop__box--over" : ""}`}
				role="button"
				aria-label="Choose a session transcript"
				aria-describedby="drop-description drop-results drop-privacy"
				tabIndex={0}
				onClick={() => inputRef.current?.click()}
				onKeyDown={(e) => {
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						inputRef.current?.click();
					}
				}}
				onDragOver={(e) => {
					e.preventDefault();
					setOver(true);
				}}
				onDragLeave={() => setOver(false)}
				onDrop={(e) => {
					e.preventDefault();
					setOver(false);
					void filesFromDrop(e.dataTransfer)
						.then(take)
						.catch((err: unknown) => onError(String(err)));
				}}
			>
				<svg
					className="drop__wave"
					width="64"
					height="30"
					viewBox="0 0 64 30"
					fill="none"
					stroke="currentColor"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
					aria-hidden="true"
				>
					<path d="M1 15 H10 L15 4 L22 26 L29 9 L35 21 L40 15 H63" />
				</svg>
				<h2 className="drop__title">Replay an agent session</h2>
				<p className="drop__desc" id="drop-description">
					Drop a Claude Code session folder (or its .jsonl files), or a Codex
					rollout, to see exactly where the run went wrong.
				</p>
				<p className="drop__hint" id="drop-results">
					Add the result of <code>scripts/landed.ts</code> to see which edits
					landed, or a restart result to see from which step a restart still passes.
				</p>
				<span className="chip">Drop a session folder / .jsonl files</span>
				<input
					ref={inputRef}
					type="file"
					accept=".jsonl,.json,application/json"
					multiple
					hidden
					onChange={(e) => {
						const files = droppedFiles(Array.from(e.target.files ?? []));
						e.target.value = ""; // allow re-picking the same file after an error
						void take(files);
					}}
				/>
				<p className="drop__priv" id="drop-privacy">
					Parsed entirely in your browser. <b>Nothing is uploaded.</b>
				</p>
			</div>
			{onCompare ? (
				<button type="button" className="drop__compare" onClick={onCompare}>
					<span aria-hidden="true">⇆</span> Compare two runs of the same task
				</button>
			) : null}
		</main>
	);
}
