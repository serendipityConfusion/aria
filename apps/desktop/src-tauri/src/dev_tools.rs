use super::*;
use serde_json::json;
use std::collections::BTreeMap;
use std::path::PathBuf;

const SYSTEM: &str = "/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin";
const BREW: &str = "/opt/homebrew/bin:/usr/local/bin";
fn managed() -> BTreeMap<String, (PathBuf, PathBuf)> {
    let mut out = BTreeMap::new();
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else {
        return out;
    };
    for (name, parent, bin) in [
        ("nvm", ".nvm/versions/node", "bin/node"),
        ("pyenv", ".pyenv/versions", "bin/python3"),
        ("java", ".sdkman/candidates/java", "bin/java"),
        ("gradle", ".sdkman/candidates/gradle", "bin/gradle"),
        ("maven", ".sdkman/candidates/maven", "bin/mvn"),
        ("rustup", ".rustup/toolchains", "bin/rustc"),
        ("corepack", ".cache/node/corepack/v1/pnpm", "bin/pnpm.mjs"),
    ] {
        let root = home.join(parent);
        if root.canonicalize().ok().as_ref() != Some(&root) {
            continue;
        }
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        for ent in entries.flatten().take(100) {
            let Some(version) = ent.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let dir = ent.path();
            if version.starts_with('.')
                || !version
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._+-".contains(&c))
                || dir.canonicalize().ok().as_ref() != Some(&dir)
                || !dir.join(bin).is_file()
            {
                continue;
            }
            out.insert(format!("{name}/{version}"), (dir.clone(), dir.join("bin")));
        }
    }
    out
}
pub(super) fn info() -> Value {
    let paths = format!("{BREW}:{SYSTEM}");
    let tools = [
        "bash", "git", "jq", "rg", "node", "npm", "pnpm", "corepack", "python3", "pip3", "java",
        "mvn", "gradle", "go", "rustc", "cargo",
    ]
    .map(|name| {
        let paths: Vec<_> = paths
            .split(':')
            .map(|p| Path::new(p).join(name))
            .filter(|p| {
                p.metadata()
                    .is_ok_and(|m| m.is_file() && m.mode() & 0o111 != 0)
            })
            .collect();
        json!({"name":name,"paths":paths})
    });
    json!({"tools":tools,"managed":managed().keys().collect::<Vec<_>>()})
}
pub(super) fn configure(
    cmd: &mut Command,
    config: &Value,
    profile: &mut String,
    work: &Path,
) -> Result<()> {
    let mut path = if config["path"] == "system" {
        format!("{SYSTEM}:{BREW}")
    } else {
        format!("{BREW}:{SYSTEM}")
    };
    if let Some(ids) = config["managed"].as_array().filter(|v| !v.is_empty()) {
        let all = managed();
        let mut sources = std::collections::HashSet::new();
        for (i, id) in ids.iter().enumerate() {
            let id = id.as_str().ok_or(DENIED)?;
            let (dir, bin) = all.get(id).ok_or(DENIED)?;
            let source = id.split('/').next().ok_or(DENIED)?;
            if !sources.insert(source) || dir.to_string_lossy().contains(':') {
                return Err(DENIED);
            }
            cmd.args(["-D", &format!("SDK{i}={}", dir.display())]);
            profile.push_str(&format!("\n(allow file-read* file-map-executable process-exec (subpath (param \"SDK{i}\")))\n(allow file-read-metadata (path-ancestors (param \"SDK{i}\")))"));
            if source == "corepack" {
                let exe = if dir.join("pnpm-native").is_file() {
                    dir.join("pnpm-native")
                } else {
                    bin.join("pnpm.mjs")
                };
                cmd.env("ARIA_PNPM", exe);
            } else {
                path = format!("{}:{path}", bin.display());
                if source == "java" {
                    cmd.env("JAVA_HOME", dir);
                }
                if source == "gradle" {
                    cmd.env("GRADLE_HOME", dir);
                }
            }
        }
    }
    cmd.env("npm_config_cache", work.join(".aria-npm"))
        .env("npm_config_offline", "true")
        .env("npm_config_ignore_scripts", "true")
        .env("PNPM_HOME", work.join(".aria-pnpm"))
        .env("PIP_CACHE_DIR", work.join(".aria-pip"))
        .env("PIP_NO_INDEX", "1")
        .env("PATH", path)
        .env("GOCACHE", work.join(".aria-go"))
        .env("GOPROXY", "off")
        .env("CARGO_NET_OFFLINE", "true")
        .env("CARGO_HOME", work.join(".aria-cargo"))
        .env("GRADLE_USER_HOME", work.join(".aria-gradle"));
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "requires developer toolchains"]
    fn projects() {
        let tmp = tempfile::tempdir().unwrap();
        let work = tmp.path().canonicalize().unwrap();
        fs::write(work.join("main.go"), "package main\nfunc main() {}").unwrap();
        fs::write(work.join("main.rs"), "fn main() {}").unwrap();
        fs::write(
            work.join("package.json"),
            r#"{"name":"demo","scripts":{"test":"node --check index.js"}}"#,
        )
        .unwrap();
        fs::write(work.join("index.js"), "console.log(1)").unwrap();
        let mut failed = vec![];
        let all = managed();
        let rust = all.keys().find(|s| s.starts_with("rustup/stable")).unwrap();
        let mut cases = vec![
            ("go build main.go", vec![]),
            ("rustc --emit=metadata main.rs", vec![rust]),
        ];
        for id in all.keys().filter(|s| s.starts_with("corepack/")) {
            cases.push(("pnpm test", vec![id]));
        }
        assert!(cases.len() > 2);
        fs::create_dir(work.join("vendor")).unwrap();
        fs::write(
            work.join("vendor/package.json"),
            r#"{"name":"fixture","version":"1.0.0","scripts":{"install":"exit 1"}}"#,
        )
        .unwrap();
        cases.push(("npm install --offline --ignore-scripts --no-audit ./vendor && test -e node_modules/fixture/package.json",vec![]));
        for (command, managed) in cases {
            let req = json!({"mode":"scratch","stdin":"","timeoutMs":60000,"command":command,"settings":{"managed":managed,"build":true}});
            let result = local_shell::execute_shell(&work, &req, &AtomicBool::new(false)).unwrap();
            eprintln!(
                "{command}: {}",
                result.chars().take(450).collect::<String>()
            );
            if serde_json::from_str::<Value>(&result).unwrap()["exitCode"] != 0 {
                failed.push(command)
            }
        }
        assert!(failed.is_empty(), "{failed:?}");
    }
}
