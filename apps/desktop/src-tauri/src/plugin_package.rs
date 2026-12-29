// Snapshot only the selected package. No renderer-supplied path or chat directory grant.
use crate::store::Result;
use rustix::fs::{openat, Dir, Mode, OFlags};
use serde_json::json;
use std::{
    fs::{File, OpenOptions},
    io::Read,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};

const LIMIT: usize = 1024 * 1024;
const BAD: &str = "INVALID_LOCAL_PLUGIN";
const LARGE: &str = "PLUGIN_TOO_LARGE";

fn read(file: File, budget: &mut usize) -> Result<String> {
    let meta = file.metadata().map_err(|_| BAD)?;
    if !meta.is_file() || meta.nlink() != 1 {
        return Err(BAD);
    }
    if meta.len() > *budget as u64 {
        return Err(LARGE);
    }
    let mut text = String::new();
    file.take(*budget as u64 + 1)
        .read_to_string(&mut text)
        .map_err(|_| BAD)?;
    *budget = budget.checked_sub(text.len()).ok_or(LARGE)?;
    Ok(text)
}

fn entries(dir: &File) -> Result<Vec<String>> {
    let mut names = Vec::new();
    for item in Dir::read_from(dir).map_err(|_| BAD)? {
        let entry = item.map_err(|_| BAD)?;
        let name = entry.file_name().to_str().map_err(|_| BAD)?;
        if matches!(name, "." | ".." | ".DS_Store") {
            continue;
        }
        if names.len() >= 127 {
            return Err(BAD);
        }
        names.push(name.to_owned());
    }
    names.sort();
    Ok(names)
}

const CODEX_BAD: &str = "INVALID_CODEX_SKILL";
fn child(dir: &File, name: &str, directory: bool) -> Result<File> {
    if name.starts_with('.') && !matches!(name, ".codex" | ".agents")
        || name.contains('/')
        || name.is_empty()
    {
        return Err(CODEX_BAD);
    }
    let mut flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
    if directory {
        flags |= OFlags::DIRECTORY;
    }
    openat(dir, name, flags, Mode::empty())
        .map(File::from)
        .map_err(|_| CODEX_BAD)
}
fn source_dir(home: &Path, source: &str) -> Result<File> {
    if !matches!(source, ".codex" | ".agents") {
        return Err(CODEX_BAD);
    }
    let home = File::open(home).map_err(|_| CODEX_BAD)?;
    child(&child(&home, source, true)?, "skills", true)
}
fn skill_dir(root: &File, name: &str) -> Result<File> {
    if name.starts_with('.') || name.chars().any(char::is_control) {
        return Err(CODEX_BAD);
    }
    let dir = child(root, name, true)?;
    let meta = child(&dir, "SKILL.md", false)?
        .metadata()
        .map_err(|_| CODEX_BAD)?;
    if !meta.is_file() || meta.nlink() != 1 {
        return Err(CODEX_BAD);
    }
    Ok(dir)
}
// Discovery only lists names. Reopen the user's choice relative to fixed roots for preview.
pub fn discover(home: &Path) -> serde_json::Value {
    let mut list = vec![];
    for source in [".codex", ".agents"] {
        let Ok(root) = source_dir(home, source) else {
            continue;
        };
        let Ok(dir) = Dir::read_from(&root) else {
            continue;
        };
        let mut names = dir
            .take(4096)
            .flatten()
            .filter_map(|item| item.file_name().to_str().ok().map(str::to_owned))
            .collect::<Vec<_>>();
        names.sort();
        for folder in names {
            if skill_dir(&root, &folder).is_ok() {
                list.push(json!({"source":source,"folder":folder}));
            }
        }
    }
    json!(list)
}
pub fn existing(home: &Path, source: &str, folder: &str) -> Result<String> {
    let dir = skill_dir(&source_dir(home, source)?, folder)?;
    codex(dir, true)
}
struct TextPackage {
    files: Vec<serde_json::Value>,
    scripts: Vec<String>,
    sources: Vec<serde_json::Value>,
    budget: usize,
    visited: usize,
}
impl TextPackage {
    fn add(&mut self, file: File, path: &str) -> Result<()> {
        let text =
            read(file, &mut self.budget).map_err(|e| if e == LARGE { LARGE } else { CODEX_BAD })?;
        self.files.push(json!({"path":path,"text":text}));
        Ok(())
    }
    fn collect(&mut self, dir: &File, prefix: &str, depth: usize) -> Result<()> {
        if depth > 12 {
            return Err(CODEX_BAD);
        }
        for name in entries(dir)? {
            self.visited += 1;
            if self.visited > 1024 {
                return Err(LARGE);
            }
            if name.starts_with('.') || name == "__pycache__" {
                continue;
            }
            let path = format!("{prefix}/{name}");
            let f = child(dir, &name, false)?;
            let meta = f.metadata().map_err(|_| CODEX_BAD)?;
            if meta.is_dir() {
                self.collect(&f, &path, depth + 1)?;
            } else if !meta.is_file() || meta.nlink() != 1 {
                return Err(CODEX_BAD);
            } else if prefix.starts_with("scripts") {
                if matches!(
                    name.rsplit_once('.')
                        .map(|(_, ext)| ext.to_ascii_lowercase())
                        .as_deref(),
                    Some("js" | "mjs" | "cjs" | "py" | "sh" | "bash")
                ) && meta.len() <= 65536
                {
                    let text = read(f, &mut self.budget)?;
                    if !text.trim().is_empty() && !text.contains('\0') {
                        self.sources.push(json!({"path":path,"text":text}));
                    }
                }
                self.scripts.push(path);
            } else if matches!(
                name.rsplit_once('.')
                    .map(|(_, ext)| ext.to_ascii_lowercase())
                    .as_deref(),
                Some("md" | "mdx" | "txt" | "json" | "csv" | "yaml" | "yml" | "rst")
            ) {
                self.add(f, &path)?;
            }
            if self.files.len() + self.scripts.len() > 128 {
                return Err(LARGE);
            }
        }
        Ok(())
    }
}
fn codex(selected: File, directory: bool) -> Result<String> {
    let mut pkg = TextPackage {
        files: vec![],
        scripts: vec![],
        sources: vec![],
        budget: LIMIT,
        visited: 0,
    };
    if directory {
        pkg.add(child(&selected, "SKILL.md", false)?, "SKILL.md")?;
        for name in entries(&selected)? {
            match name.as_str() {
                "agents" => {
                    let agents = child(&selected, "agents", true)?;
                    if entries(&agents)?.iter().any(|n| n == "openai.yaml") {
                        pkg.add(child(&agents, "openai.yaml", false)?, "agents/openai.yaml")?;
                    }
                }
                "references" | "scripts" => {
                    pkg.collect(&child(&selected, &name, true)?, &name, 0)?
                }
                _ => {}
            }
        }
    } else {
        pkg.add(selected, "SKILL.md")?;
    }
    let raw =
        json!({"kind":"codex-skill","files":pkg.files,"scripts":pkg.scripts,"sources":pkg.sources})
            .to_string();
    if raw.len() > LIMIT {
        return Err(LARGE);
    }
    Ok(raw)
}

pub fn snapshot(path: &Path, directory: bool) -> Result<String> {
    let mut budget = LIMIT;
    let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
    let selected = OpenOptions::new()
        .read(true)
        .custom_flags(
            libc::O_NOFOLLOW | libc::O_NONBLOCK | if directory { libc::O_DIRECTORY } else { 0 },
        )
        .open(path)
        .map_err(|_| BAD)?;
    if !directory {
        if path.file_name().is_some_and(|s| s == "SKILL.md") {
            return codex(selected, false);
        }
        if !path
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("json"))
        {
            return Err(BAD);
        }
        return read(selected, &mut budget);
    }
    let entries_at_root = entries(&selected)?;
    if entries_at_root.iter().any(|name| name == "SKILL.md")
        && !entries_at_root.iter().any(|name| name == "manifest.yaml")
    {
        return codex(selected, true);
    }
    if !entries_at_root.iter().any(|name| name == "manifest.yaml")
        || !entries_at_root
            .iter()
            .any(|name| name == "skills" || name == "tools")
    {
        return Err(BAD);
    }
    let manifest = openat(&selected, "manifest.yaml", flags, Mode::empty()).map_err(|_| BAD)?;
    let mut files = vec![json!({"path":"manifest.yaml","text":read(manifest.into(),&mut budget)?})];
    for directory in entries_at_root {
        let extension = match directory.as_str() {
            "manifest.yaml" => continue,
            "skills" => ".md",
            "tools" => ".json",
            "scripts" => ".js",
            _ => return Err(BAD),
        };
        let dir = File::from(
            openat(
                &selected,
                directory.as_str(),
                flags | OFlags::DIRECTORY,
                Mode::empty(),
            )
            .map_err(|_| BAD)?,
        );
        let names = entries(&dir)?;
        if names.is_empty() || files.len() + names.len() > 128 {
            return Err(BAD);
        }
        for name in names {
            let stem = name.strip_suffix(extension).ok_or(BAD)?;
            if !stem.starts_with(|c: char| c.is_ascii_lowercase())
                || !stem.bytes().all(|c| {
                    c.is_ascii_lowercase()
                        || c.is_ascii_digit()
                        || matches!(c, b'_' | b'-')
                        || (directory == "tools" && c == b'.')
                })
            {
                return Err(BAD);
            }
            let file = openat(&dir, name.as_str(), flags, Mode::empty()).map_err(|_| BAD)?;
            files.push(json!({"path":format!("{directory}/{name}"),"text":read(file.into(), &mut budget)?}));
        }
    }
    let raw = json!({"files":files}).to_string();
    if raw.len() > LIMIT {
        return Err(LARGE);
    }
    Ok(raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};
    #[test]
    fn codex_snapshot_captures_supported_scripts_but_skips_binary_and_assets() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().join(".agents/skills");
        let dir = root.join("demo");
        for folder in ["references/a", "scripts", "agents", "assets"] {
            fs::create_dir_all(dir.join(folder)).unwrap();
        }
        fs::write(dir.join("SKILL.md"), "body").unwrap();
        fs::write(dir.join("references/a/test.md"), "reference text").unwrap();
        fs::write(dir.join("agents/openai.yaml"), "policy: {}").unwrap();
        fs::write(dir.join("scripts/test.py"), "print(42)").unwrap();
        fs::write(dir.join("scripts/bin.dat"), "SECRET_BINARY").unwrap();
        fs::write(dir.join("assets/.env"), "SECRET_ASSET").unwrap();
        symlink(&dir, root.join("link")).unwrap();
        assert_eq!(
            discover(home.path()),
            json!([{"source":".agents","folder":"demo"}])
        );
        let data = existing(home.path(), ".agents", "demo").unwrap();
        assert!(
            data.contains("reference text")
                && data.contains("scripts/test.py")
                && data.contains("print(42)")
                && data.contains("policy: {}")
                && !data.contains("SECRET")
        );
        assert_eq!(data, snapshot(&dir, true).unwrap());
        assert!(!snapshot(&dir.join("SKILL.md"), false)
            .unwrap()
            .contains("reference text"));
        assert!(existing(home.path(), ".agents", "../demo").is_err());
        assert!(existing(home.path(), "other", "demo").is_err());
        assert!(existing(home.path(), ".agents", "link").is_err());
        symlink(dir.join("scripts/test.py"), dir.join("references/link.md")).unwrap();
        assert!(snapshot(&dir, true).is_err());
    }
    #[test]
    fn snapshots_tool_only_folder() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("tools_only");
        fs::create_dir_all(dir.join("tools")).unwrap();
        fs::write(dir.join("manifest.yaml"), "schemaVersion: 2").unwrap();
        fs::write(dir.join("tools/example.read.json"), "{}").unwrap();
        assert!(snapshot(&dir, true)
            .unwrap()
            .contains("tools/example.read.json"));
    }
    #[test]
    fn reads_bounded_packages_and_rejects_links_and_extra_files() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("meeting");
        fs::create_dir_all(dir.join("skills")).unwrap();
        let file = temp.path().join("local.json");
        fs::write(&file, "sample").unwrap();
        assert_eq!(snapshot(&file, false).unwrap(), "sample");
        let alias = temp.path().join("alias.json");
        symlink(&file, &alias).unwrap();
        assert_eq!(snapshot(&alias, false), Err(BAD));
        fs::write(dir.join("manifest.yaml"), "example").unwrap();
        let md = dir.join("skills/test.md");
        symlink(&file, &md).unwrap();
        assert_eq!(snapshot(&dir, true), Err(BAD));
        fs::remove_file(&md).unwrap();
        fs::write(&md, "内容").unwrap();
        fs::write(dir.join(".DS_Store"), "").unwrap();
        let text = snapshot(&dir, true).unwrap();
        fs::create_dir(dir.join("scripts")).unwrap();
        symlink(&file, dir.join("scripts/test.js")).unwrap();
        assert_eq!(snapshot(&dir, true), Err(BAD));
        fs::remove_file(dir.join("scripts/test.js")).unwrap();
        fs::write(dir.join("scripts/test.js"), "function run(){}").unwrap();
        assert!(snapshot(&dir, true).unwrap().contains("scripts/test.js"));
        assert!(
            text.contains("skills/test.md") && text.contains("内容") && !text.contains(".DS_Store")
        );
        fs::write(dir.join("run.sh"), "").unwrap();
        assert_eq!(snapshot(&dir, true), Err(BAD));
        fs::remove_file(dir.join("run.sh")).unwrap();
        fs::write(&file, vec![0; LIMIT + 1]).unwrap();
        assert_eq!(snapshot(&file, false), Err(LARGE));
        fs::rename(dir.join("skills"), temp.path().join("other")).unwrap();
        symlink(temp.path().join("other"), dir.join("skills")).unwrap();
        assert_eq!(snapshot(&dir, true), Err(BAD));
    }
}
