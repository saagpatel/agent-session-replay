//! Read-only questions about one git repository.
//!
//! The person picks the folder in a native dialog. The page never sends a folder, a git argument or a
//! branch name: it can only ask the two questions below about the folder that was picked. Nothing is
//! checked out, fetched or written.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};

const MAX_PATHS: usize = 2_000;
const MAX_FILE_BYTES: usize = 4 * 1024 * 1024;
const MAX_HISTORY: &str = "--max-count=20000";

#[derive(Deserialize, Debug)]
#[serde(tag = "ask", rename_all = "snake_case")]
pub enum Question {
    /// Where the default branch stood when a session began, where it is now, and which commits
    /// brought the given pull requests in.
    History { since: i64, pull_requests: Vec<u32> },
    /// The text of some files at one commit.
    Files { commit: String, paths: Vec<String> },
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(tag = "answer", rename_all = "snake_case")]
pub enum Answer {
    History {
        before: Option<String>,
        today: String,
        merges: BTreeMap<u32, Merge>,
    },
    Files { files: BTreeMap<String, FileText> },
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Merge {
    pub commit: String,
    pub files: Vec<String>,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct FileText {
    /// None when the file is absent at that commit, too large, or not text.
    pub text: Option<String>,
    pub ignored: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Project {
    /// The folder's own name, used to recognize worktrees that are gone.
    pub name: String,
    pub root: PathBuf,
    /// "owner/name" on GitHub, in lower case, when the project has one.
    pub github: Option<String>,
}

/// Runs git with settings that keep a repository's own configuration from starting other programs.
fn git(root: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "log.showSignature=false"])
        .args(args)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .stdin(Stdio::null())
        .output()
        .map_err(|error| format!("git could not be started: {error}"))?;
    if output.status.success() {
        Ok(output.stdout)
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_owned())
    }
}

fn line(root: &Path, args: &[&str]) -> Result<String, String> {
    git(root, args).map(|bytes| String::from_utf8_lossy(&bytes).trim().to_owned())
}

/// The main checkout behind a picked folder, also when the folder is a worktree or lies deeper inside.
pub fn open(folder: &Path) -> Result<Project, String> {
    let common = line(folder, &["rev-parse", "--path-format=absolute", "--git-common-dir"])
        .map_err(|_| "That folder is not part of a git project.".to_owned())?;
    let common = PathBuf::from(common);
    let root = if common.ends_with(".git") { common.parent().unwrap_or(&common).to_owned() } else { common };
    let name = root.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let github = line(&root, &["config", "--get", "remote.origin.url"]).ok().and_then(|url| github_name(&url));
    Ok(Project { name, root, github })
}

fn github_name(url: &str) -> Option<String> {
    let rest = url.split_once("github.com")?.1.trim_start_matches([':', '/']);
    let name = rest.trim_end_matches('/').trim_end_matches(".git").to_lowercase();
    (name.split('/').count() == 2 && name.split('/').all(|part| !part.is_empty())).then_some(name)
}

fn is_commit(text: &str) -> bool {
    matches!(text.len(), 40 | 64) && text.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Only plain relative paths that stay inside the project.
fn is_inside(path: &str) -> bool {
    !path.is_empty()
        && !path.contains(['\0', '\n', '\\'])
        && path.split('/').all(|part| !part.is_empty() && part != "." && part != "..")
}

/// The pull request a commit on the default branch says it came from: "title (#12)" or "Merge pull request #12 from".
fn pull_request(subject: &str) -> Option<u32> {
    if let Some(rest) = subject.strip_prefix("Merge pull request #") {
        return rest.split(' ').next()?.parse().ok();
    }
    subject.trim_end().strip_suffix(')')?.rsplit_once("(#")?.1.parse().ok()
}

fn history(root: &Path, since: i64, wanted: &[u32]) -> Result<Answer, String> {
    let today = line(root, &["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD^{commit}"])
        .or_else(|_| line(root, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]))
        .map_err(|_| "This project has no commits yet.".to_owned())?;
    let before = line(root, &["rev-list", "-1", "--first-parent", &format!("--before={since}"), &today])?;
    let wanted: BTreeSet<u32> = wanted.iter().copied().collect();
    let mut merges = BTreeMap::new();
    if !wanted.is_empty() {
        let log = line(root, &["log", "--first-parent", MAX_HISTORY, "--format=%H %s", &today])?;
        for entry in log.lines() {
            let Some((commit, subject)) = entry.split_once(' ') else { continue };
            let Some(number) = pull_request(subject).filter(|number| wanted.contains(number)) else { continue };
            if merges.contains_key(&number) {
                continue; // newest first: a later commit that names the number again wins
            }
            let names = git(root, &["diff-tree", "--root", "-r", "-z", "--no-commit-id", "--name-only", "-m", "--first-parent", commit])?;
            let files = String::from_utf8_lossy(&names).split('\0').filter(|name| !name.is_empty()).map(str::to_owned).collect();
            merges.insert(number, Merge { commit: commit.to_owned(), files });
        }
    }
    Ok(Answer::History { before: Some(before).filter(|commit| !commit.is_empty()), today, merges })
}

fn files(root: &Path, commit: &str, paths: &[String]) -> Result<Answer, String> {
    if !is_commit(commit) {
        return Err("Not a commit id.".to_owned());
    }
    if paths.len() > MAX_PATHS {
        return Err(format!("Too many files at once: {} of {MAX_PATHS}.", paths.len()));
    }
    if let Some(path) = paths.iter().find(|path| !is_inside(path)) {
        return Err(format!("Refused: {path:?} is not a path inside the project."));
    }
    let mut found = BTreeMap::new();
    for path in paths {
        let object = format!("{commit}:{path}");
        // cat-file prints stored bytes as they are: no filters, no text conversion programs.
        let small = line(root, &["cat-file", "-s", &object]).ok().and_then(|size| size.parse::<usize>().ok()).is_some_and(|size| size <= MAX_FILE_BYTES);
        let text = if small { git(root, &["cat-file", "blob", &object]).ok().and_then(|bytes| String::from_utf8(bytes).ok()) } else { None };
        let ignored = git(root, &["check-ignore", "--quiet", "--no-index", "--", path]).is_ok();
        found.insert(path.clone(), FileText { text, ignored });
    }
    Ok(Answer::Files { files: found })
}

pub fn answer(project: &Project, question: &Question) -> Result<Answer, String> {
    match question {
        Question::History { since, pull_requests } => history(&project.root, *since, pull_requests),
        Question::Files { commit, paths } => files(&project.root, commit, paths),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct Repo(PathBuf);
    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    impl Repo {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("asr-project-{}-{name}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            let repo = Repo(fs::canonicalize(&dir).unwrap());
            repo.run(&["init", "-q", "-b", "main"], 0);
            repo
        }
        fn run(&self, args: &[&str], at: i64) {
            let date = format!("{at} +0000");
            let status = Command::new("git")
                .arg("-C")
                .arg(&self.0)
                .args(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false"])
                .args(args)
                .env("GIT_AUTHOR_DATE", &date)
                .env("GIT_COMMITTER_DATE", &date)
                .status()
                .unwrap();
            assert!(status.success(), "{args:?}");
        }
        fn commit(&self, path: &str, text: &str, subject: &str, at: i64) -> String {
            let file = self.0.join(path);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, text).unwrap();
            self.run(&["add", "-A"], at);
            self.run(&["commit", "-q", "-m", subject], at);
            line(&self.0, &["rev-parse", "HEAD"]).unwrap()
        }
    }

    #[test]
    fn history_finds_the_start_and_squashed_pull_requests() {
        let repo = Repo::new("history");
        let first = repo.commit("src/a.ts", "one\n", "start", 1_000_000);
        let squashed = repo.commit("src/a.ts", "two\n", "feat: change a (#12)", 2_000_000);
        let last = repo.commit("b.txt", "b\n", "Merge pull request #13 from someone/branch", 3_000_000);
        let project = open(&repo.0.join("src")).unwrap();
        assert_eq!(project.root, repo.0);
        let Answer::History { before, today, merges } =
            answer(&project, &Question::History { since: 1_500_000, pull_requests: vec![12, 13, 99] }).unwrap()
        else { panic!("wrong answer") };
        assert_eq!((before, today), (Some(first), last.clone()));
        assert_eq!(merges[&12], Merge { commit: squashed, files: vec!["src/a.ts".into()] });
        assert_eq!(merges[&13].commit, last);
        assert!(!merges.contains_key(&99));
    }

    #[test]
    fn files_come_from_the_commit_not_from_the_disk() {
        let repo = Repo::new("files");
        let commit = repo.commit("a.txt", "committed\n", "start", 1_000_000);
        fs::write(repo.0.join("a.txt"), "only on disk\n").unwrap();
        fs::write(repo.0.join(".gitignore"), "plans/\n").unwrap();
        let project = open(&repo.0).unwrap();
        let question = Question::Files { commit, paths: vec!["a.txt".into(), "gone.txt".into(), "plans/x.md".into()] };
        let Answer::Files { files } = answer(&project, &question).unwrap() else { panic!("wrong answer") };
        assert_eq!(files["a.txt"], FileText { text: Some("committed\n".into()), ignored: false });
        assert_eq!(files["gone.txt"], FileText { text: None, ignored: false });
        assert_eq!(files["plans/x.md"], FileText { text: None, ignored: true });
    }

    #[test]
    fn a_path_outside_the_chosen_project_is_refused() {
        let repo = Repo::new("outside");
        let commit = repo.commit("a.txt", "a\n", "start", 1_000_000);
        let project = open(&repo.0).unwrap();
        for path in ["../secret", "/etc/hosts", "a/../../secret", "", ".", "a//b", "a\0b", "..\\secret"] {
            let error = answer(&project, &Question::Files { commit: commit.clone(), paths: vec!["a.txt".into(), path.into()] }).unwrap_err();
            assert!(error.starts_with("Refused"), "{path:?}: {error}");
        }
    }

    #[test]
    fn a_commit_must_be_a_full_id_so_no_git_option_or_name_gets_through() {
        let repo = Repo::new("commit");
        repo.commit("a.txt", "a\n", "start", 1_000_000);
        let project = open(&repo.0).unwrap();
        for commit in ["HEAD", "main", "--output=/tmp/x", "abc123", ""] {
            assert!(answer(&project, &Question::Files { commit: commit.into(), paths: vec!["a.txt".into()] }).is_err(), "{commit:?}");
        }
    }

    #[test]
    fn a_folder_without_git_is_refused() {
        assert!(open(Path::new("/")).is_err());
    }

    #[test]
    fn github_names_come_from_both_kinds_of_address() {
        assert_eq!(github_name("https://github.com/Some/App.git"), Some("some/app".into()));
        assert_eq!(github_name("git@github.com:some/app"), Some("some/app".into()));
        assert_eq!(github_name("https://example.com/some/app"), None);
    }

    #[test]
    fn pull_request_numbers_come_from_the_end_of_a_squash_title_or_a_merge_title() {
        assert_eq!(pull_request("feat: fix (#7) again (#12)"), Some(12));
        assert_eq!(pull_request("Merge pull request #13 from a/b"), Some(13));
        assert_eq!(pull_request("fix #14"), None);
    }
}
