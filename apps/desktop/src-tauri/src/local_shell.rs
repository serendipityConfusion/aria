use super::*;

use std::io::{Seek, Write};
use std::os::unix::fs::FileExt;

const PROFILE: &str = r#"(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-fork)
(allow process-exec file-read* file-map-executable
 (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/libexec")
 (subpath "/Library/Developer/CommandLineTools/usr/bin")
 (subpath "/usr/local/bin") (subpath "/opt/homebrew/bin")
 (regex #"^/(opt/homebrew|usr/local)/Cellar/[^/]+/[^/]+/bin/[^/]+$"))
(allow file-read* file-map-executable (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/share"))
(allow file-read-metadata (path-ancestors (param "WORK")) (subpath "/opt/homebrew/Cellar") (subpath "/usr/local/Cellar") (literal "/") (literal "/usr") (literal "/opt") (literal "/opt/homebrew") (literal "/usr/local"))
(allow file-read* (subpath (param "WORK")) (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/private/etc/ssl/openssl.cnf"))
(allow file-write-data (literal "/dev/null"))
(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name "kern.osrelease") (sysctl-name "kern.osversion") (sysctl-name "kern.ostype"))
(allow file-read-metadata (subpath "/opt/homebrew/opt") (subpath "/usr/local/opt"))
(allow file-read* file-map-executable (regex #"^/(opt/homebrew|usr/local)/Cellar/[^/]+/[^/]+/lib/[^/]+[.]dylib$"))
"#;
fn rules(mode: &str) -> Result<String> {
    let extra = match mode {
        "read" | "isolated" => "",
        "scratch" => r#"(allow file-write* (subpath (param "WORK")))"#,
        "network" => {
            r#"(allow network-outbound (remote tcp))
 (allow mach-lookup (global-name "com.apple.dnssd.service"))
 (allow file-read* (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf") (literal "/private/etc/ssl/cert.pem"))"#
        }
        _ => return Err(DENIED),
    };
    Ok(format!("{PROFILE}\n{extra}"))
}
pub(super) fn run(local: &Shared, req: &Value, cancel: &AtomicBool) -> Result<String> {
    let mode = req["mode"].as_str().ok_or(DENIED)?;
    let tmp = tempfile::tempdir().map_err(|_| DENIED)?;
    let work = tmp
        .path()
        .canonicalize()
        .map_err(|_| DENIED)?
        .join("project");
    fs::create_dir(&work).map_err(|_| DENIED)?;
    if matches!(mode, "read" | "scratch") {
        let get = || lock(local)?.project_folder(&req["directory"]);
        let folder = get()?;
        let mut budget = CopyBudget {
            files: 60000,
            bytes: 1024 * 1024 * 1024,
            cancel,
        };
        budget.copy(&folder, &folder.root()?, &work, 0)?;
        get()?.root()?;
    } else if req.get("directory").is_some() {
        return Err(DENIED);
    }
    execute_shell(&work, req, cancel)
}
fn stream(file: &File) -> Result<(String, bool)> {
    let size = file.metadata().map_err(|_| DENIED)?.len();
    let mut bytes = vec![0; size.min(12000) as usize];
    file.read_exact_at(&mut bytes, 0).map_err(|_| DENIED)?;
    Ok((String::from_utf8_lossy(&bytes).into_owned(), size > 12000))
}
fn execute_shell(work: &Path, req: &Value, cancel: &AtomicBool) -> Result<String> {
    let profile = rules(req["mode"].as_str().ok_or(DENIED)?)?;
    let command = req["command"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && !s.contains('\0'))
        .ok_or(DENIED)?;
    let stdin = req["stdin"].as_str().ok_or(DENIED)?;
    let timeout = req["timeoutMs"]
        .as_u64()
        .filter(|t| (100..=20000).contains(t))
        .ok_or(DENIED)?;
    if command.len() + stdin.len() > 16384 {
        return Err(DENIED);
    }
    let mut input = tempfile::tempfile().map_err(|_| DENIED)?;
    input
        .write_all(stdin.as_bytes())
        .and_then(|_| input.rewind())
        .map_err(|_| DENIED)?;
    let out = tempfile::tempfile().map_err(|_| DENIED)?;
    let err = tempfile::tempfile().map_err(|_| DENIED)?;
    let mut cmd = Command::new("/usr/bin/sandbox-exec");
    cmd.args([
        "-D",
        &format!("WORK={}", work.display()),
        "-p",
        &profile,
        "/bin/bash", "--noprofile", "--norc", "-o", "pipefail", "-c", command, "aria",
    ])
    .current_dir(work)
    .env_clear()
    .env("PATH", "/opt/homebrew/bin:/usr/local/bin:/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin")
    .env("TMPDIR", work)
    .env("LANG", "C")
    .env("HOME", work.parent().ok_or(DENIED)?)
    .env("GIT_CONFIG_NOSYSTEM", "1")
    .env("GIT_ATTR_NOSYSTEM", "1")
    .env("GIT_CONFIG_GLOBAL", "/dev/null")
    .stdin(input)
    .stdout(out.try_clone().map_err(|_| DENIED)?)
    .stderr(err.try_clone().map_err(|_| DENIED)?)
    .process_group(0);
    // SAFETY: only async-signal-safe setrlimit runs between fork and exec.
    unsafe {
        cmd.pre_exec(|| {
            let limit = libc::rlimit {
                rlim_cur: 4 * 1024 * 1024,
                rlim_max: 4 * 1024 * 1024,
            };
            if libc::setrlimit(libc::RLIMIT_FSIZE, &limit) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    if cancel.load(Ordering::Acquire) {
        return Err("CANCELLED");
    }
    let mut child = cmd.spawn().map_err(|_| DENIED)?;
    let start = Instant::now();
    let result = loop {
        if cancel.load(Ordering::Acquire) || start.elapsed() >= Duration::from_millis(timeout) {
            break Err("CANCELLED");
        }
        match child.try_wait() {
            Ok(Some(status)) => break status.code().ok_or(DENIED),
            Ok(None) => thread::sleep(Duration::from_millis(15)),
            Err(_) => break Err(DENIED),
        }
    };
    // Also stop background jobs after a successful shell exit.
    unsafe {
        libc::kill(-(child.id() as i32), libc::SIGKILL);
    }
    let _ = child.wait();
    let code = result?;
    let (stdout, a) = stream(&out)?;
    let (stderr, b) = stream(&err)?;
    if stderr.starts_with("sandbox-exec:") {
        return Err(DENIED);
    }
    Ok(
        serde_json::json!({"stdout":stdout,"stderr":stderr,"exitCode":code,"truncated":a||b})
            .to_string(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn call(work: &Path, bin: &str, args: Vec<&str>, mode: &str, stdin: &str) -> Value {
        let command = format!("{} {}", bin, args.join(" "));
        let req = serde_json::json!({"mode":mode,"command":command,"stdin":stdin,"timeoutMs":2000});
        serde_json::from_str(&execute_shell(work, &req, &AtomicBool::new(false)).unwrap()).unwrap()
    }
    #[test]
    fn network_is_opt_in() {
        use std::net::TcpListener;
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path().canonicalize().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let args = vec!["-q", "--max-time", "1", "-sS", &url];
        for mode in ["isolated", "read", "scratch"] {
            let response = call(&work, "/usr/bin/curl", args.clone(), mode, "");
            assert_ne!(response["exitCode"], 0);
            assert!(listener.accept().is_err());
        }
        thread::scope(|scope| {
            scope.spawn(|| {
                let start = Instant::now();
                while start.elapsed() < Duration::from_secs(2) {
                    if let Ok((mut stream, _)) = listener.accept() {
                        stream
                            .set_read_timeout(Some(Duration::from_secs(1)))
                            .unwrap();
                        let _ = stream.read(&mut [0u8; 1024]);
                        stream
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                            .unwrap();
                        break;
                    }
                    thread::sleep(Duration::from_millis(10));
                }
            });
            let response = call(&work, "/usr/bin/curl", args, "network", "");
            assert_eq!(response["stdout"], "ok", "{response}");
        });
    }
    #[test]
    fn cancellation_and_limits() {
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path().canonicalize().unwrap();
        let mut req = serde_json::json!({"mode":"isolated","command":"sleep 4 | cat","stdin":"","timeoutMs":100});
        let cancel = AtomicBool::new(false);
        let started = Instant::now();
        assert_eq!(execute_shell(&work, &req, &cancel), Err("CANCELLED"));
        req["timeoutMs"] = serde_json::json!(5000);
        thread::scope(|scope| {
            scope.spawn(|| {
                thread::sleep(Duration::from_millis(100));
                cancel.store(true, Ordering::Release)
            });
            assert_eq!(execute_shell(&work, &req, &cancel), Err("CANCELLED"));
        });
        assert!(started.elapsed() < Duration::from_secs(3));
        req["command"] = serde_json::json!(" ");
        assert_eq!(
            execute_shell(&work, &req, &AtomicBool::new(false)),
            Err(DENIED)
        );
        let result = call(&work, "/bin/cat", vec![], "isolated", &"a".repeat(13000));
        assert_eq!(result["stdout"].as_str().unwrap().len(), 12000);
        assert_eq!(result["truncated"], true);
    }
    #[test]
    fn background_pipeline_stops_with_shell() {
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path().canonicalize().unwrap();
        let result = call(
            &work,
            "(sleep 0.4; echo done > late) & echo $!",
            vec![],
            "scratch",
            "",
        );
        assert_eq!(result["exitCode"], 0, "{result}");
        let pid: i32 = result["stdout"].as_str().unwrap().trim().parse().unwrap();
        assert!(pid > 0);
        thread::sleep(Duration::from_millis(600));
        // Signal zero only checks whether the background process still exists.
        assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
        assert!(!work.join("late").exists());
    }
    #[test]
    fn system_tools() {
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path().canonicalize().unwrap();
        let git = call(&work, "git --version", vec![], "isolated", "");
        assert!(
            git["stdout"].as_str().unwrap().contains("git version"),
            "{git}"
        );
        if Path::new("/opt/homebrew/bin/jq").exists() || Path::new("/usr/local/bin/jq").exists() {
            let jq = call(&work, "jq -cS .", vec![], "isolated", r#"{"z":1,"a":2}"#);
            assert_eq!(
                jq["stdout"].as_str().unwrap().trim(),
                r#"{"a":2,"z":1}"#,
                "{jq}"
            );
        }
    }
    #[test]
    fn shell_permissions() {
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path().canonicalize().unwrap().join("project");
        fs::create_dir(&work).unwrap();
        fs::write(work.join("data"), "project").unwrap();
        fs::write(work.join("README.md"), "one\ntwo\n").unwrap();
        let count = call(&work, "/usr/bin/wc", vec!["-l", "README.md"], "read", "");
        assert_eq!(
            count["stdout"]
                .as_str()
                .unwrap()
                .split_whitespace()
                .collect::<Vec<_>>(),
            ["2", "README.md"],
            "{count}"
        );
        let pipe = call(
            &work,
            "sort | uniq | wc -l",
            vec![],
            "isolated",
            "b\na\na\n",
        );
        assert_eq!(pipe["stdout"].as_str().unwrap().trim(), "2", "{pipe}");
        let failed = call(&work, "false | cat", vec![], "isolated", "");
        assert_eq!(failed["exitCode"], 1, "{failed}");
        let sorted = call(&work, "/usr/bin/sort", vec![], "isolated", "b\na\nc\n");
        assert_eq!(sorted["stdout"], "a\nb\nc\n", "{sorted}");
        fs::write(work.parent().unwrap().join("secret"), "outside").unwrap();
        assert_eq!(
            call(&work, "/bin/cat", vec![], "isolated", "$(whoami)")["stdout"],
            "$(whoami)"
        );
        assert_eq!(
            call(&work, "/bin/cat", vec!["data"], "read", "")["stdout"],
            "project"
        );
        assert_ne!(
            call(&work, "/bin/cat", vec!["../secret"], "read", "")["exitCode"],
            0
        );
        assert_ne!(
            call(&work, "/usr/bin/touch", vec!["new"], "read", "")["exitCode"],
            0
        );
        assert!(!work.join("new").exists());
        assert_eq!(
            call(&work, "/usr/bin/touch", vec!["new"], "scratch", "")["exitCode"],
            0
        );
        assert!(work.join("new").exists());
        assert_ne!(
            call(&work, "/usr/bin/touch", vec!["../no"], "scratch", "")["exitCode"],
            0
        );
        assert!(call(&work, "/usr/bin/env", vec![], "network", "")["stdout"]
            .as_str()
            .unwrap()
            .contains("PATH=/opt/homebrew/bin"));
    }
}
