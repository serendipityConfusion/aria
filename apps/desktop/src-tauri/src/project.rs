#[path = "dev_tools.rs"]
mod dev_tools;
#[path = "local_shell.rs"]
mod local_shell;
#[path = "scratch_changes.rs"]
mod scratch_changes;
#[path = "workspace.rs"]
mod workspace;
use super::*;
use crate::{
    client::{lock, Shared},
    protocol::FileWrite,
};
pub(crate) use local_shell::ScratchCache;
use serde_json::Value;
use std::{
    fs,
    os::unix::{fs::PermissionsExt, process::CommandExt},
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

// A directory grant covers standard build/test entry points in the disposable
// sandbox. Never decide by prefix: shell syntax and unknown options need consent.
fn inherits_directory(cmd: &str) -> bool {
    if !cmd
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b" ._/-:".contains(&b))
    {
        return false;
    }
    let words: Vec<_> = cmd.split_ascii_whitespace().collect();
    let script = |s: &str| {
        matches!(
            s,
            "build"
                | "compile"
                | "test"
                | "check"
                | "typecheck"
                | "test:unit"
                | "test:ci"
                | "test:integration"
                | "test:e2e"
        )
    };
    let js_flags = |args: &[&str]| {
        args.iter().all(|a| {
            matches!(
                *a,
                "--" | "--run" | "--ci" | "--runInBand" | "--coverage" | "--silent"
            )
        })
    };
    match words.as_slice() {
        ["ls"] | ["ls", "-l"] | ["pwd"] | ["uname", "-m"] | ["which", "node" | "make"] => true,
        ["make" | "gmake", targets @ ..] => targets.iter().all(|s| {
            matches!(
                *s,
                "all"
                    | "build"
                    | "compile"
                    | "test"
                    | "check"
                    | "typecheck"
                    | "desktop-prepare"
                    | "desktop-debug"
                    | "desktop-build"
                    | "desktop-test"
                    | "test-unit"
                    | "test-e2e"
                    | "test-integration"
            )
        }),
        ["pnpm", "-r", "build" | "test" | "typecheck"] => true,
        ["npm" | "pnpm" | "yarn" | "bun", "run", name, args @ ..]
        | ["pnpm" | "yarn" | "bun", name, args @ ..] => script(name) && js_flags(args),
        ["npm", "test" | "t", args @ ..] => js_flags(args),
        ["node", "--test"] | ["vitest", "run"] | ["tsc", "--noEmit"] => true,
        ["cargo", "build" | "test" | "check", args @ ..] => args.iter().all(|a| {
            matches!(
                *a,
                "--locked"
                    | "--offline"
                    | "--workspace"
                    | "--all"
                    | "--all-targets"
                    | "--all-features"
                    | "--release"
                    | "--lib"
                    | "--tests"
                    | "--quiet"
                    | "-q"
            )
        }),
        ["go", "test" | "build", args @ ..] => args
            .iter()
            .all(|a| matches!(*a, "./..." | "." | "-v" | "-race" | "-short")),
        ["pytest" | "py.test", args @ ..]
        | ["python" | "python3", "-m", "pytest" | "unittest", args @ ..] => args
            .iter()
            .all(|a| matches!(*a, "-q" | "-v" | "-x" | "tests" | "tests/" | "discover")),
        ["mvn" | "./mvnw", args @ ..] => {
            args.iter().any(|a| {
                matches!(
                    *a,
                    "compile" | "test" | "package" | "verify" | "test-compile"
                )
            }) && args.iter().all(|a| {
                matches!(
                    *a,
                    "compile"
                        | "test"
                        | "package"
                        | "verify"
                        | "test-compile"
                        | "clean"
                        | "-q"
                        | "-B"
                        | "-o"
                        | "-DskipTests"
                )
            })
        }
        ["gradle" | "./gradlew", "test" | "build" | "check" | "assemble" | "compileJava"]
        | ["swift" | "dotnet", "test" | "build"]
        | ["cmake", "--build", "build" | "."]
        | ["ctest"] => true,
        _ => false,
    }
}

pub(crate) fn run_project(
    local: &Shared,
    request: &Value,
    cancel: &AtomicBool,
    cache: &ScratchCache,
    progress: impl Fn(Value),
) -> Result<String> {
    if request["kind"] == "toolInventory" {
        return Ok(dev_tools::info().to_string());
    }
    if request["kind"] == "localShell" {
        return local_shell::run(local, request, cancel, cache, progress);
    }
    if request["kind"] == "missingDirectories" {
        let targets = request["directories"]
            .as_array()
            .filter(|xs| xs.len() <= 64)
            .ok_or(DENIED)?;
        let mut missing = Vec::new();
        for (i, target) in targets.iter().enumerate() {
            if cancel.load(Ordering::Acquire) {
                return Err(DENIED);
            }
            let folder = lock(local)?.project_folder(target);
            if folder.is_ok_and(|f| f.missing_subdirectory()) {
                missing.push(i);
            }
        }
        return Ok(serde_json::json!(missing).to_string());
    }
    let target = &request["directory"];
    let get = || lock(local)?.project_folder(target);
    let folder = get()?;
    folder.root()?;
    if request["kind"] == "workspace" {
        return workspace::request(&folder, request, cancel);
    }
    if request["kind"] == "publishScratch" {
        return scratch_changes::publish(get, request, cancel);
    }
    if request["kind"] == "undo" {
        let name = request["name"].as_str().ok_or(DENIED)?;
        let expected = request["expected"].as_str().ok_or(DENIED)?;
        if let Some(text) = request["before"].as_str() {
            Folder::publish_text(
                &[folder],
                name,
                &FileWrite {
                    mode: "replace".into(),
                    expected: Some(expected.into()),
                    text: text.into(),
                },
                true,
            )?;
        } else if request.get("before") == Some(&Value::Null) {
            folder.undo_create(name, expected)?
        } else {
            return Err(DENIED);
        }
        return Ok("ok".into());
    }
    if request["kind"] != "shell" {
        return Err(DENIED);
    }
    let cmd = request["command"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 4000 && !s.chars().any(char::is_control))
        .ok_or(DENIED)?;
    if !inherits_directory(cmd) {
        let detail=format!("目录：{} / {}\n\n{}\n\n将在离线临时副本执行，可能运行项目脚本。命令输出将发送给当前模型。",folder.alias,folder.scope.as_ref().ok_or(DENIED)?.path,cmd);
        let answer = rfd::MessageDialog::new()
            .set_title("运行项目命令")
            .set_description(detail)
            .set_buttons(rfd::MessageButtons::OkCancelCustom(
                "运行一次".into(),
                "取消".into(),
            ))
            .show();
        if answer != rfd::MessageDialogResult::Custom("运行一次".into()) {
            return Ok("已取消，命令未执行".into());
        }
    }
    let folder = get()?;
    let tmp = tempfile::tempdir().map_err(|_| DENIED)?;
    let dir = tmp.path().canonicalize().map_err(|_| DENIED)?;
    let work = dir.join("project");
    fs::create_dir(&work).map_err(|_| DENIED)?;
    let mut budget = CopyBudget {
        files: 60000,
        bytes: 1024 * 1024 * 1024,
        cancel,
    };
    if let Err(code) = budget.copy(&folder, &folder.root()?, &work, 0) {
        return Ok(format!("无法创建隔离副本：{code}"));
    }
    get()?.root()?;
    if let Some(settings) = request.get("settings") {
        let timeout = settings["timeout"]
            .as_u64()
            .filter(|n| (5..=600).contains(n))
            .ok_or(DENIED)?;
        let args = serde_json::json!({"mode":"scratch","stdin":"","command":cmd,"timeoutMs":timeout*1000,"settings":settings});
        let result: Value =
            serde_json::from_str(&local_shell::execute_shell(&work, &args, cancel)?)
                .map_err(|_| DENIED)?;
        let status = if result["timedOut"] == true {
            "已停止，命令超时".to_owned()
        } else {
            format!("退出码 {}", result["exitCode"])
        };
        let text = format!(
            "{}\n{}{}\n{}",
            status,
            if result["truncated"] == true {
                "[输出已截断]\n"
            } else {
                ""
            },
            result["stdout"].as_str().unwrap_or(""),
            result["stderr"].as_str().unwrap_or("")
        );
        return Ok(text.replace(dir.to_str().ok_or(DENIED)?, "$WORK"));
    }
    execute(&dir, cmd, cancel)
}
struct CopyBudget<'a> {
    files: usize,
    bytes: u64,
    cancel: &'a AtomicBool,
}
impl CopyBudget<'_> {
    fn copy(&mut self, folder: &Folder, src: &File, dest: &Path, depth: usize) -> Result<()> {
        if depth > 48 {
            return Err("PROJECT_TOO_LARGE");
        }
        for entry in Dir::read_from(src).map_err(|_| DENIED)? {
            if self.cancel.load(Ordering::Acquire) {
                return Err("CANCELLED");
            }
            let entry = entry.map_err(|_| DENIED)?;
            let Ok(name) = entry.file_name().to_str() else {
                continue;
            };
            if !visible(name) || matches!(name, "target" | "coverage") {
                continue;
            }
            let meta = statat(src, name, AtFlags::SYMLINK_NOFOLLOW).map_err(|_| DENIED)?;
            if meta.st_dev as u64 != folder.dev || folder.excluded(src, name, meta.st_ino)? {
                continue;
            }
            let ty = FileType::from_raw_mode(meta.st_mode);
            if !matches!(ty, FileType::Directory | FileType::RegularFile) {
                continue;
            }
            let file = open(src, name, ty == FileType::Directory)?;
            let m = file.metadata().map_err(|_| DENIED)?;
            if m.ino() != meta.st_ino || m.dev() != folder.dev {
                return Err(DENIED);
            }
            self.files = self.files.checked_sub(1).ok_or("PROJECT_TOO_LARGE")?;
            let out = dest.join(name);
            if m.is_dir() {
                fs::create_dir(&out).map_err(|_| DENIED)?;
                self.copy(folder, &file, &out, depth + 1)?;
            } else if m.is_file() && m.nlink() == 1 {
                self.bytes = self.bytes.checked_sub(m.len()).ok_or("PROJECT_TOO_LARGE")?;
                let mut target = File::create_new(&out).map_err(|_| DENIED)?;
                if std::io::copy(&mut file.take(m.len() + 1), &mut target).map_err(|_| DENIED)?
                    != m.len()
                {
                    return Err(DENIED);
                }
                if m.mode() & 0o111 != 0 {
                    target
                        .set_permissions(fs::Permissions::from_mode(0o700))
                        .map_err(|_| DENIED)?
                }
            }
        }
        Ok(())
    }
}
const PROFILE: &str = r#"(version 1)
(deny default)
(import "dyld-support.sb")
(allow file-read* (path-ancestors (param "WORK")))
(allow process-fork process-exec sysctl-read file-read-metadata)
(allow file-read* (subpath "/System/Library") (subpath "/usr/bin") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/usr/libexec") (subpath "/bin") (subpath "/sbin") (subpath "/Library/Developer") (subpath "/Applications/Xcode.app") (subpath "/opt/homebrew/Cellar") (subpath "/opt/homebrew/bin") (subpath "/usr/local/bin") (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom") (literal "/private/etc/paths"))
(allow file-read* file-write* (subpath (param "WORK")) (literal "/dev/null"))
(allow mach-lookup (global-name "com.apple.system.logger"))
"#;
fn execute(dir: &Path, cmd: &str, cancel: &AtomicBool) -> Result<String> {
    if cancel.load(Ordering::Acquire) {
        return Err("CANCELLED");
    }
    let out = tempfile::tempfile().map_err(|_| DENIED)?;
    let path = concat!(
        "/opt/homebrew/bin:/usr/local/bin:/Library/Developer/CommandLineTools/usr/bin:",
        "/usr/bin:/bin:/usr/sbin:/sbin"
    );
    let mut child = Command::new("/usr/bin/sandbox-exec")
        .args([
            "-D",
            &format!("WORK={}", dir.display()),
            "-p",
            PROFILE,
            "/bin/sh",
            "-c",
            r#"ulimit -f 65536; ulimit -t 90; exec /bin/sh -c "$1""#,
            "aria",
            cmd,
        ])
        .current_dir(dir.join("project"))
        .env_clear()
        .env("HOME", dir)
        .env("TMPDIR", dir)
        .env("LANG", "en_US.UTF-8")
        .env("PATH", path)
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(out.try_clone().map_err(|_| DENIED)?)
        .stderr(out.try_clone().map_err(|_| DENIED)?)
        .spawn()
        .map_err(|_| DENIED)?;
    let start = Instant::now();
    let status = loop {
        if let Ok(Some(status)) = child.try_wait() {
            break format!("退出码 {}", status.code().unwrap_or(-1));
        }
        if cancel.load(Ordering::Acquire)
            || start.elapsed() > Duration::from_secs(120)
            || out.metadata().map_or(true, |m| m.len() > 4 * 1024 * 1024)
        {
            break "已停止，命令取消、超时或输出过多".into();
        }
        thread::sleep(Duration::from_millis(50));
    };
    // SAFETY: this child's dedicated process group contains its tool subprocesses.
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    let _ = child.wait();
    use std::os::unix::fs::FileExt;
    let size = out.metadata().map_err(|_| DENIED)?.len();
    let mut bytes = vec![0; size.min(10000) as usize];
    out.read_exact_at(&mut bytes, size.saturating_sub(10000))
        .map_err(|_| DENIED)?;
    Ok(format!(
        "{}\n{}{}",
        status,
        if size > 10000 {
            "[仅保留末尾]\n"
        } else {
            ""
        },
        String::from_utf8_lossy(&bytes).replace(dir.to_str().unwrap_or(""), "$WORK")
    ))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn directory_grant_covers_only_known_commands() {
        for cmd in [
            "make",
            "make test",
            "make desktop-build",
            "npm run build",
            "pnpm test --run",
            "pnpm -r test",
            "pnpm run test:unit",
            "bun test",
            "yarn build",
            "cargo test --locked",
            "go test ./...",
            "python3 -m pytest -q",
            "mvn -DskipTests compile",
            "./gradlew test",
            "swift build",
            "ls -l",
        ] {
            assert!(inherits_directory(cmd), "{cmd}");
        }
        for cmd in [
            "",
            "make deploy",
            "make test && echo ok",
            "make test; ls",
            "make test | cat",
            "make test > result",
            "make test\nls",
            "make -f other test",
            "make test VAR=value",
            "npm run build:publish",
            "npm run deploy",
            "pnpm test $(pwd)",
            "npm test -- --require other",
            "cargo test --config other",
            "go generate",
            "python -c pass",
            "./test",
            "sh test.sh",
            "sudo make test",
        ] {
            assert!(!inherits_directory(cmd), "{cmd}");
        }
    }
    #[test]
    fn offline_shell() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().canonicalize().unwrap();
        fs::create_dir(dir.join("project")).unwrap();
        let cancel = AtomicBool::new(false);
        let answer = execute(
            &dir,
            "echo hello > a; cat a; echo fail >&2; exit 3",
            &cancel,
        )
        .unwrap();
        assert!(
            answer.contains("退出码 3") && answer.contains("hello") && answer.contains("fail"),
            "{answer}"
        );
        fs::write(dir.join("project/Makefile"), "test:\n\t@echo test-passed\n").unwrap();
        let build = execute(&dir, "make test", &cancel).unwrap();
        assert!(
            build.contains("退出码 0") && build.contains("test-passed"),
            "{build}"
        );
        let answer = execute(
            &dir,
            "cat /etc/passwd; echo bad > ../../aria-test-denied",
            &cancel,
        )
        .unwrap();
        assert!(
            !answer.contains("root:") && !answer.contains("退出码 0"),
            "{answer}"
        );
        let start = Instant::now();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                thread::sleep(Duration::from_millis(300));
                cancel.store(true, Ordering::Release);
            });
            let result = execute(&dir, "sleep 30", &cancel).unwrap();
            assert!(result.contains("已停止"));
        });
        assert!(start.elapsed() < Duration::from_secs(5));
    }
}
