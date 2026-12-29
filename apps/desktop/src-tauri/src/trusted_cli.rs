use super::*;
use sha2::{Digest, Sha256};
use std::io::{Seek, Write};
use std::os::unix::fs::FileExt;

const PROFILE: &str = r#"(version 1)
(deny default)
(import "dyld-support.sb")
(allow process-exec (literal (param "BIN")))
(allow file-read* file-map-executable (literal (param "BIN")) (subpath "/System/Library") (subpath "/usr/lib"))
(allow file-read-metadata (path-ancestors (param "BIN")) (path-ancestors (param "WORK")))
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
    execute_cli(&work, req, cancel)
}
fn stream(file: &File) -> Result<(String, bool)> {
    let size = file.metadata().map_err(|_| DENIED)?.len();
    let mut bytes = vec![0; size.min(12000) as usize];
    file.read_exact_at(&mut bytes, 0).map_err(|_| DENIED)?;
    Ok((String::from_utf8_lossy(&bytes).into_owned(), size > 12000))
}
fn execute_cli(work: &Path, req: &Value, cancel: &AtomicBool) -> Result<String> {
    let profile = rules(req["mode"].as_str().ok_or(DENIED)?)?;
    let bin = req["executable"].as_str().ok_or(DENIED)?;
    let path = Path::new(bin);
    if !path.is_absolute()
        || path.canonicalize().map_err(|_| DENIED)? != path
        || ![
            "/usr/bin",
            "/bin",
            "/Library/Developer/CommandLineTools/usr/bin",
            "/opt/homebrew/bin",
            "/usr/local/bin",
        ]
        .iter()
        .any(|d| path.parent() == Some(Path::new(d)))
            && !["/opt/homebrew/Cellar", "/usr/local/Cellar"]
                .iter()
                .any(|d| {
                    path.strip_prefix(d).is_ok_and(|p| {
                        p.components().count() == 4
                            && p.parent()
                                .and_then(Path::file_name)
                                .is_some_and(|s| s == "bin")
                    })
                })
    {
        return Err(DENIED);
    }
    let args = req["argv"]
        .as_array()
        .filter(|a| a.len() <= 64)
        .ok_or(DENIED)?
        .iter()
        .map(|s| s.as_str().filter(|v| !v.contains('\0')).ok_or(DENIED))
        .collect::<Result<Vec<_>>>()?;
    let stdin = req["stdin"].as_str().ok_or(DENIED)?;
    let timeout = req["timeoutMs"]
        .as_u64()
        .filter(|t| (100..=20000).contains(t))
        .ok_or(DENIED)?;
    if args.iter().map(|v| v.len()).sum::<usize>() + stdin.len() > 16384
        || cancel.load(Ordering::Acquire)
    {
        return Err(DENIED);
    }
    let mut binary = File::open(path).map_err(|_| DENIED)?;
    let meta = binary.metadata().map_err(|_| DENIED)?;
    if !meta.is_file() || meta.len() > 128 * 1024 * 1024 || meta.mode() & 0o6002 != 0 {
        return Err(DENIED);
    }
    let mut sha = Sha256::new();
    std::io::copy(&mut binary, &mut sha).map_err(|_| DENIED)?;
    if req["digest"] != hex::encode(sha.finalize()) {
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
        &format!("BIN={bin}"),
        "-D",
        &format!("WORK={}", work.display()),
        "-p",
        &profile,
        bin,
    ])
    .args(args)
    .current_dir(work)
    .env_clear()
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
    let code = loop {
        if let Ok(Some(status)) = child.try_wait() {
            break status.code().ok_or(DENIED)?;
        }
        if cancel.load(Ordering::Acquire) || start.elapsed() >= Duration::from_millis(timeout) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("CANCELLED");
        }
        thread::sleep(Duration::from_millis(15));
    };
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
        let req = serde_json::json!({"mode":mode,"executable":bin,"digest":hex::encode(Sha256::digest(fs::read(bin).unwrap())),"argv":args,"stdin":stdin,"timeoutMs":2000});
        serde_json::from_str(&execute_cli(work, &req, &AtomicBool::new(false)).unwrap()).unwrap()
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
        let bin = "/bin/sleep";
        let mut req = serde_json::json!({"mode":"isolated","executable":bin,"digest":hex::encode(Sha256::digest(fs::read(bin).unwrap())),"argv":["4"],"stdin":"","timeoutMs":100});
        let cancel = AtomicBool::new(false);
        let started = Instant::now();
        assert_eq!(execute_cli(&work, &req, &cancel), Err("CANCELLED"));
        req["timeoutMs"] = serde_json::json!(5000);
        thread::scope(|scope| {
            scope.spawn(|| {
                thread::sleep(Duration::from_millis(100));
                cancel.store(true, Ordering::Release)
            });
            assert_eq!(execute_cli(&work, &req, &cancel), Err("CANCELLED"));
        });
        assert!(started.elapsed() < Duration::from_secs(3));
        req["digest"] = serde_json::json!("changed");
        assert_eq!(
            execute_cli(&work, &req, &AtomicBool::new(false)),
            Err(DENIED)
        );
        let result = call(&work, "/bin/cat", vec![], "isolated", &"a".repeat(13000));
        assert_eq!(result["stdout"].as_str().unwrap().len(), 12000);
        assert_eq!(result["truncated"], true);
    }
    #[test]
    fn trusted_cli() {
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
        assert!(
            !call(&work, "/usr/bin/env", vec![], "network", "")["stdout"]
                .as_str()
                .unwrap()
                .contains("PATH=")
        );
    }
}
