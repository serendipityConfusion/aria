use super::*;
use serde_json::json;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;

pub(super) fn request(folder: &Folder, req: &Value, cancel: &AtomicBool) -> Result<String> {
    let path = req["path"].as_str().unwrap_or("");
    let action = req["action"].as_str().ok_or(DENIED)?;
    let result = match action {
        "list" | "search" => {
            let list = action == "list";
            let filter = FileFilter {
                mode: if list { Mode::List } else { Mode::Any },
                extension: String::new(),
                keyword: if list { String::new() } else { path.into() },
                path: list.then(|| path.to_owned()),
                after: req["after"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned),
            };
            serde_json::to_value(Folder::find_in(std::slice::from_ref(folder), &filter)?)
                .map_err(|_| DENIED)?
        }
        "read" => json!({"text":folder.read_text(path)?}),
        "instructions" => json!(["AGENTS.md", "README.md"]
            .iter()
            .filter_map(|p| folder
                .read_text(p)
                .ok()
                .map(|s| json!({"file":p,"text":s.chars().take(2800).collect::<String>()})))
            .collect::<Vec<_>>()),
        "git" | "diff" | "commit" | "push" => {
            let scope = folder.scope.as_ref().ok_or(DENIED)?;
            let root = folder.path.join(&scope.path);
            if !root
                .join(".git")
                .symlink_metadata()
                .is_ok_and(|m| m.is_dir())
                || !folder.exclude.is_empty()
            {
                return Err(DENIED);
            }
            let repo = Repo {
                root: &root,
                cancel,
                folder,
            };
            repo.handle(req, action)?
        }
        _ => return Err(DENIED),
    };
    Ok(result.to_string())
}

struct Repo<'a> {
    root: &'a Path,
    cancel: &'a AtomicBool,
    folder: &'a Folder,
}
impl Repo<'_> {
    fn run(&self, args: &[&str], index: Option<&Path>, input: Option<&str>) -> Result<String> {
        let fd = self.folder.root()?.metadata().map_err(|_| DENIED)?;
        let disk = self.root.metadata().map_err(|_| DENIED)?;
        if fd.dev() != disk.dev() || fd.ino() != disk.ino() || self.cancel.load(Ordering::Acquire) {
            return Err(DENIED);
        }
        let mut cmd = Command::new("/usr/bin/git");
        cmd.current_dir(self.root)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .args([
                "--no-pager",
                "--no-replace-objects",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.untrackedCache=false",
                "-c",
                "protocol.allow=never",
                "-c",
                "protocol.https.allow=always",
                "-c",
                "credential.helper=",
                "-c",
                "credential.helper=osxkeychain",
                "-c",
                "core.askPass=",
                "-c",
                "http.followRedirects=false",
                "-c",
                "gc.auto=0",
            ])
            .args(args);
        if args.first() == Some(&"commit-tree") {
            for (field, var) in [("user.name", "NAME"), ("user.email", "EMAIL")] {
                if self.git(&["config", "--local", "--get", field]).is_ok() {
                    continue;
                }
                let Some(home) = std::env::var_os("HOME") else {
                    return Err(DENIED);
                };
                let output = Command::new("/usr/bin/git")
                    .env_clear()
                    .env("HOME", home)
                    .args(["config", "--global", "--no-includes", "--get", field])
                    .output()
                    .map_err(|_| DENIED)?;
                if !output.status.success() {
                    return Err(DENIED);
                }
                let value = String::from_utf8(output.stdout).map_err(|_| DENIED)?;
                for role in ["AUTHOR", "COMMITTER"] {
                    cmd.env(format!("GIT_{role}_{var}"), value.trim());
                }
            }
        }
        if let Some(file) = index {
            cmd.env("GIT_INDEX_FILE", file);
        }
        let mut data = tempfile::tempfile().map_err(|_| DENIED)?;
        if let Some(text) = input {
            use std::io::Seek;
            data.write_all(text.as_bytes())
                .and_then(|_| data.rewind())
                .map_err(|_| DENIED)?;
        }
        let mut out = tempfile::tempfile().map_err(|_| DENIED)?;
        let mut child = cmd
            .process_group(0)
            .stdin(data)
            .stdout(out.try_clone().map_err(|_| DENIED)?)
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| DENIED)?;
        let start = Instant::now();
        loop {
            if self.cancel.load(Ordering::Acquire)
                || start.elapsed() > Duration::from_secs(90)
                || out.metadata().map_err(|_| DENIED)?.len() > 1048576
            {
                // SAFETY: this child owns a new process group and has not been reaped.
                unsafe {
                    libc::kill(-(child.id() as i32), libc::SIGKILL);
                }
                let _ = child.wait();
                return Err("WRITE_UNCERTAIN");
            }
            if let Some(status) = child.try_wait().map_err(|_| DENIED)? {
                if !status.success() {
                    return Err("GIT_FAILED");
                }
                break;
            }
            thread::sleep(Duration::from_millis(10))
        }
        use std::io::Seek;
        out.rewind().map_err(|_| DENIED)?;
        let mut s = String::new();
        out.take(1048577)
            .read_to_string(&mut s)
            .map_err(|_| DENIED)?;
        if s.len() > 1048576 {
            return Err("PROJECT_TOO_LARGE");
        }
        Ok(s)
    }
    fn git(&self, args: &[&str]) -> Result<String> {
        self.run(args, None, None)
    }
    fn head(&self) -> Result<String> {
        Ok(self.git(&["rev-parse", "--verify", "HEAD"])?.trim().into())
    }
    fn handle(&self, req: &Value, action: &str) -> Result<Value> {
        // No included configs, external filters, remote helpers, URL rewrites or alternate work trees.
        let config = self.root.join(".git/config");
        if !config
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.len() <= 65536)
        {
            return Err(DENIED);
        }
        let keys = self.git(&[
            "config",
            "--file",
            config.to_str().ok_or(DENIED)?,
            "--no-includes",
            "--name-only",
            "--null",
            "--list",
        ])?;
        for key in keys.split_terminator('\0') {
            if !matches!(
                key,
                "core.repositoryformatversion"
                    | "core.filemode"
                    | "core.bare"
                    | "core.logallrefupdates"
                    | "core.ignorecase"
                    | "core.precomposeunicode"
                    | "core.autocrlf"
                    | "user.name"
                    | "user.email"
                    | "remote.origin.url"
                    | "remote.origin.fetch"
                    | "remote.origin.pushurl"
                    | "init.defaultbranch"
            ) && !(key.starts_with("branch.")
                && (key.ends_with(".remote")
                    || key.ends_with(".merge")
                    || key.ends_with(".vscode-merge-base")))
            {
                return Err(DENIED);
            }
        }
        let head = self.head()?;
        let branch = self
            .git(&["symbolic-ref", "--short", "HEAD"])
            .unwrap_or_default()
            .trim()
            .to_owned();
        let remote = self
            .git(&["remote", "get-url", "--push", "origin"])
            .ok()
            .and_then(|s| {
                let url = url::Url::parse(s.trim()).ok()?;
                (url.scheme() == "https"
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.query().is_none()
                    && url.fragment().is_none())
                .then(|| s.trim().to_owned())
            })
            .unwrap_or_default();
        let clean = self
            .git(&[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--cached",
                "--quiet",
            ])
            .is_ok();
        if action == "git" {
            return Ok(
                json!({"head":head,"branch":branch,"remote":remote,"cleanIndex":clean,"history":self.git(&["log","-10","--format=%h %s"])?, "status":self.git(&["status","--short","--ignore-submodules=all","--",".",":(exclude,glob)**/.*",":(exclude,glob)**/.*/**"])?}),
            );
        }
        if action == "diff" {
            return Ok(
                json!({"text":self.git(&["diff","--no-ext-diff","--no-textconv","--find-renames","HEAD","--",".",":(exclude,glob)**/.*",":(exclude,glob)**/.*/**"])?}),
            );
        }
        if branch.is_empty() || req["head"] != head || req["branch"] != branch || !clean {
            return Err("STALE_REVISION");
        }
        let changes = req["changes"]
            .as_array()
            .filter(|a| !a.is_empty() && a.len() <= 64)
            .ok_or(DENIED)?;
        if action == "push" {
            if remote.is_empty() || req["remote"] != remote {
                return Err(DENIED);
            }
            let dest = format!("{head}:refs/heads/{branch}");
            self.git(&[
                "push",
                "--no-follow-tags",
                "--recurse-submodules=no",
                "--",
                &remote,
                &dest,
            ])?;
            return Ok(json!({"head":head}));
        }
        let message = req["message"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.len() <= 512 && !s.chars().any(char::is_control))
            .ok_or(DENIED)?;
        let git = self.root.join(".git");
        if [
            "MERGE_HEAD",
            "CHERRY_PICK_HEAD",
            "rebase-merge",
            "rebase-apply",
            "REVERT_HEAD",
        ]
        .iter()
        .any(|name| git.join(name).exists())
        {
            return Err(DENIED);
        }
        let lock = git.join("index.lock");
        let mut staged = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&lock)
            .map_err(|_| DENIED)?;
        let result = (|| {
            self.git(&[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--cached",
                "--quiet",
            ])?;
            let tmp = tempfile::tempdir().map_err(|_| DENIED)?;
            let index = tmp.path().join("index");
            let run = |args: &[&str]| self.run(args, Some(&index), None);
            let original = git.join("index");
            if !original
                .symlink_metadata()
                .is_ok_and(|s| s.is_file() && s.len() <= 33554432)
            {
                return Err(DENIED);
            }
            fs::copy(original, &index).map_err(|_| DENIED)?;
            if run(&["write-tree"])?.trim() != self.git(&["rev-parse", "HEAD^{tree}"])?.trim() {
                return Err("FILE_CHANGED");
            }
            for row in changes {
                let name = row["name"]
                    .as_str()
                    .filter(|n| !n.contains(['[', '*', '?']) && n.split('/').all(visible))
                    .ok_or(DENIED)?;
                let entry = self.git(&["ls-tree", "-z", &head, "--", name])?;
                let mode = if let Some(before) = row["before"].as_str() {
                    let mode = entry.split(' ').next().ok_or(DENIED)?;
                    if !matches!(mode, "100644" | "100755")
                        || self.git(&["cat-file", "blob", &format!("{head}:{name}")])? != before
                    {
                        return Err("FILE_CHANGED");
                    }
                    mode
                } else {
                    if !entry.is_empty()
                        || !self
                            .git(&[
                                "ls-files",
                                "--others",
                                "--exclude-standard",
                                "-z",
                                "--",
                                name,
                            ])?
                            .split('\0')
                            .any(|x| x == name)
                    {
                        return Err("FILE_CHANGED");
                    }
                    "100644"
                };
                if let Some(after) = row["after"].as_str() {
                    if self.folder.read_text(name)? != after {
                        return Err("FILE_CHANGED");
                    }
                    let blob = self.run(&["hash-object", "-w", "--stdin"], None, Some(after))?;
                    run(&[
                        "update-index",
                        "--add",
                        "--cacheinfo",
                        mode,
                        blob.trim(),
                        name,
                    ])?;
                } else {
                    if self.root.join(name).try_exists().map_err(|_| DENIED)? {
                        return Err("FILE_CHANGED");
                    }
                    run(&["update-index", "--force-remove", "--", name])?;
                }
            }
            let tree = run(&["write-tree"])?;
            let oid = self.git(&["commit-tree", tree.trim(), "-p", &head, "-m", message])?;
            staged
                .write_all(&fs::read(index).map_err(|_| DENIED)?)
                .and_then(|_| staged.sync_all())
                .map_err(|_| DENIED)?;
            if self.git(&["symbolic-ref", "--short", "HEAD"])?.trim() != branch {
                return Err("STALE_REVISION");
            }
            self.git(&[
                "update-ref",
                "-m",
                message,
                &format!("refs/heads/{branch}"),
                oid.trim(),
                &head,
            ])?;
            fs::rename(&lock, git.join("index")).map_err(|_| "WRITE_UNCERTAIN")?;
            Ok(json!({"head":oid.trim()}))
        })();
        if result.is_err() {
            let _ = fs::remove_file(lock);
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn commit_only_verified_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let git = |args: &[&str]| {
            let output = Command::new("/usr/bin/git")
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .current_dir(&root)
                .args(args)
                .output()
                .unwrap();
            assert!(output.status.success(), "{output:?}");
            String::from_utf8(output.stdout).unwrap()
        };
        git(&["init", "-b", "main"]);
        git(&["config", "user.name", "Aria Test"]);
        git(&["config", "user.email", "test@example.invalid"]);
        for name in ["a", "b", "c"] {
            fs::write(root.join(name), "before").unwrap()
        }
        git(&["add", "."]);
        git(&["commit", "-m", "base"]);
        let f = Folder::bind(&root, "test", vec![]).unwrap();
        let folder = f.scoped(Some(Directory {
            path: String::new(),
            identity: f.directory("").unwrap().1,
        }));
        let cancel = AtomicBool::new(false);
        let repo = Repo {
            root: &root,
            folder: &folder,
            cancel: &cancel,
        };
        let state = repo.handle(&json!({}), "git").unwrap();
        fs::write(root.join("b"), "existing").unwrap();
        fs::write(root.join("a"), "after").unwrap();
        fs::write(root.join("new file"), "new").unwrap();
        fs::remove_file(root.join("c")).unwrap();
        let req = json!({"head":state["head"],"branch":"main","message":"update","changes":[{"name":"a","before":"before","after":"after"},{"name":"c","before":"before","after":null},{"name":"new file","before":null,"after":"new"}]});
        git(&["add", "b"]);
        assert!(repo.handle(&req, "commit").is_err());
        git(&["restore", "--staged", "b"]);
        let mut stale = req.clone();
        stale["changes"][0]["before"] = json!("existing");
        assert!(repo.handle(&stale, "commit").is_err());
        let result = repo.handle(&req, "commit").unwrap();
        assert_ne!(result["head"], state["head"]);
        assert_eq!(git(&["status", "--short"]), " M b\n");
        assert!(repo.handle(&req, "commit").is_err());
        assert!(repo.handle(&req, "push").is_err());
        assert_eq!(git(&["show", "HEAD:a"]), "after");
        fs::write(root.join(".private"), "private").unwrap();
        assert!(!repo.handle(&json!({}), "git").unwrap()["status"]
            .as_str()
            .unwrap()
            .contains("private"));
        git(&["config", "core.hooksPath", "hooks"]);
        assert!(repo.handle(&json!({}), "git").is_err());
    }
}
