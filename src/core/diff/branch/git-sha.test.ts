import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fixtureRepoCommitShas, gitBlobSha, gitTreeSha, type FixtureRepoCommit } from "./git-sha.ts";

function isolatedGitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	const env = { ...process.env, ...extra };
	for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) {
		delete env[key];
	}
	return env;
}

test("git blob hashes use exact Git object serialization", () => {
	assert.equal(gitBlobSha(""), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
	assert.equal(gitBlobSha("hello\n"), "ce013625030ba8dba906f756967f9e9ca394464a");
});

test("nested and UTF-8 paths use Git tree sort order", (context) => {
	const git = spawnSync("git", ["--version"], { encoding: "utf8" });
	if (git.error instanceof Error && "code" in git.error && git.error.code === "ENOENT") {
		context.skip("git is absent; tree ordering comparison requires the Git CLI");
		return;
	}
	const files = {
		"src/a/a.txt": "nested\n",
		"src/ä.txt": "unicode\n",
		"src/a-more.txt": "prefix sibling\n",
		"src/z.txt": "last\n",
	};
	const scratchRoot = resolve(".tmp");
	mkdirSync(scratchRoot, { recursive: true });
	const root = mkdtempSync(join(scratchRoot, "branch-tree-sha-"));
	try {
		const env = isolatedGitEnv({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
		const runGit = (...args: string[]) => {
			const result = spawnSync("git", args, { cwd: root, env, encoding: "utf8" });
			assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
			return result.stdout.trim();
		};
		runGit("init", "--quiet", "--initial-branch=main");
		for (const [path, content] of Object.entries(files)) {
			const destination = join(root, path);
			mkdirSync(dirname(destination), { recursive: true });
			writeFileSync(destination, content);
		}
		runGit("add", "--all");
		assert.equal(gitTreeSha(files), runGit("write-tree"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

// fast-import takes literal bytes and skips the cleanup done by git commit -m.
// Accept only nonempty single-line subjects that Git would leave unchanged.
function fixtureSubject(message: string): string {
	assert.ok(message.length > 0 && message === message.trim() && !/[\0\r\n]/.test(message),
		"expected a single trimmed fixture subject");
	return message + "\n";
}

test("the Git comparison rejects fixture subjects that need message cleanup", () => {
	assert.equal(fixtureSubject("ordinary subject"), "ordinary subject\n");
	for (const message of ["trailing space ", "trailing tab\t", "", "subject\n\n\nbody"]) {
		assert.throws(() => fixtureSubject(message), /single trimmed fixture subject/);
	}
});

test("fixture repository commit hashes match the Git CLI", (context) => {
	const git = spawnSync("git", ["--version"], { encoding: "utf8" });
	if (git.error instanceof Error && "code" in git.error && git.error.code === "ENOENT") {
		context.skip("git is absent; fixture commit materialization requires the Git CLI");
		return;
	}
	assert.equal(git.status, 0, `git --version failed: ${git.stderr}`);
	const reposDirectory = resolve("fixtures/run-diff/branch/repos");
	const repoFiles = readdirSync(reposDirectory).filter((name) => name.endsWith(".json")).sort();
	assert.ok(repoFiles.length > 0, "expected fixture repository JSON files");
	const scratchRoot = resolve(".tmp");
	mkdirSync(scratchRoot, { recursive: true });
	const scratch = mkdtempSync(join(scratchRoot, "branch-git-sha-"));
	try {
		// Give each history its own orphan branch. Git builds every tree and
		// commit, then reports all the resulting object IDs in one marks file.
		const env = isolatedGitEnv({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
		const init = spawnSync("git", ["init", "--quiet", "--bare", "--object-format=sha1"], {
			cwd: scratch, env, encoding: "utf8",
		});
		assert.equal(init.status, 0, init.stderr);
		const commands: string[] = [];
		const expected: { sha: string; label: string }[] = [];
		const data = (text: string) => commands.push(`data ${Buffer.byteLength(text)}\n${text}`);
		for (const [branch, repoFile] of repoFiles.entries()) {
			const repo = JSON.parse(readFileSync(join(reposDirectory, repoFile), "utf8")) as { commits: FixtureRepoCommit[] };
			const shas = fixtureRepoCommitShas(repo.commits);
			for (const [index, commit] of repo.commits.entries()) {
				expected.push({ sha: shas[index]!, label: `${repoFile} commit ${index + 1}` });
				commands.push(`commit refs/heads/fixture-${branch}`, `mark :${expected.length}`,
					"committer Fixture <fixture@example.invalid> 1767225600 +0000");
				data(fixtureSubject(commit.message));
				commands.push("deleteall"); // Each fixture declares the entire tree.
				for (const [path, content] of Object.entries(commit.files)) {
					commands.push(`M 100644 inline ${JSON.stringify(path)}`);
					data(content);
				}
				commands.push("");
			}
		}
		const imported = spawnSync("git", ["fast-import", "--quiet", "--export-marks=marks"], {
			cwd: scratch, env, encoding: "utf8", input: commands.join("\n") + "\n",
		});
		assert.equal(imported.status, 0, imported.stderr);
		const marks = new Map(readFileSync(join(scratch, "marks"), "utf8").trim().split("\n").map(line => {
			const [mark, sha] = line.split(" ");
			return [mark, sha] as const;
		}));
		assert.equal(marks.size, expected.length);
		for (const [index, { sha, label }] of expected.entries()) {
			assert.equal(marks.get(`:${index + 1}`), sha, label);
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});
