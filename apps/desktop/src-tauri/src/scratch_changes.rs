use super::*;
use crate::protocol::hash;
use serde_json::json;
use std::collections::BTreeMap;

type Index = BTreeMap<String, Option<String>>;
// Record hashes from the actual disposable copy, never infer deletes by
// comparing two different versions of the user's live directory.
pub(super) fn index(work: &Path, cancel: &AtomicBool) -> Result<Index> {
    fn walk(
        folder: &Folder,
        dir: &File,
        prefix: &str,
        remaining: &mut usize,
        bytes: &mut u64,
        out: &mut Index,
        cancel: &AtomicBool,
    ) -> Result<()> {
        for e in Dir::read_from(dir).map_err(|_| DENIED)? {
            if cancel.load(Ordering::Acquire) {
                return Err("CANCELLED");
            }
            *remaining = remaining.checked_sub(1).ok_or(DENIED)?;
            let e = e.map_err(|_| DENIED)?;
            let Ok(name) = e.file_name().to_str() else {
                continue;
            };
            if !visible(name) || matches!(name, "target" | "coverage" | "node_modules") {
                continue;
            }
            let path = format!("{prefix}{name}");
            if path.len() > 512 || path.matches('/').count() > 48 {
                return Err(DENIED);
            }
            let meta = statat(dir, name, AtFlags::SYMLINK_NOFOLLOW).map_err(|_| DENIED)?;
            if meta.st_dev as u64 != folder.dev {
                return Err(DENIED);
            }
            match FileType::from_raw_mode(meta.st_mode) {
                FileType::Directory => walk(
                    folder,
                    &open(dir, name, true)?,
                    &format!("{path}/"),
                    remaining,
                    bytes,
                    out,
                    cancel,
                )?,
                FileType::RegularFile => {
                    *bytes = bytes.checked_sub(meta.st_size as u64).ok_or(DENIED)?;
                    let digest = folder.read_text(&path).ok().map(|s| hash(s.as_bytes()));
                    out.insert(path, digest);
                }
                _ => {
                    out.insert(path, None);
                }
            }
        }
        Ok(())
    }
    let folder = Folder::bind(work, "scratch", vec![])?;
    let mut out = Index::new();
    walk(
        &folder,
        &folder.root()?,
        "",
        &mut 65000,
        &mut 1_073_741_824,
        &mut out,
        cancel,
    )?;
    Ok(out)
}
pub(super) fn diff(
    base: &Index,
    work: &Path,
    original: &Folder,
    cancel: &AtomicBool,
) -> Result<Value> {
    let next = index(work, cancel)?;
    let folder = Folder::bind(work, "scratch", vec![])?;
    let mut changes = Vec::new();
    let mut bytes = 0;
    let mut skipped = 0;
    for path in base
        .keys()
        .chain(next.keys().filter(|p| !base.contains_key(*p)))
    {
        if next.get(path) == base.get(path) {
            continue;
        }
        let read = |index: &Index, source: &Folder| -> Result<Option<String>> {
            let Some(digest) = index.get(path) else {
                return Ok(None);
            };
            let text = source.read_text(path)?;
            if Some(hash(text.as_bytes())) != *digest {
                return Err(DENIED);
            }
            Ok(Some(text))
        };
        if changes.len() >= 64 || bytes >= PROJECT_TEXT_BUDGET as usize {
            skipped += 1;
            continue;
        }
        let (Ok(before), Ok(after)) = (read(base, original), read(&next, &folder)) else {
            skipped += 1;
            continue;
        };
        // Do not offer new paths under missing parents, or deletion of executable
        // and read-only files. A content snapshot cannot restore executable bits.
        if before.is_none() && !can_create(original, path)
            || after.is_none() && !can_delete(original, path)
        {
            skipped += 1;
            continue;
        }
        let row = json!({"name":path,"before":before,"after":after});
        let size = row.to_string().len();
        if bytes + size > PROJECT_TEXT_BUDGET as usize {
            skipped += 1;
            continue;
        }
        bytes += size;
        changes.push(row)
    }
    Ok(json!({"changes":changes,"skipped":skipped}))
}
fn can_create(folder: &Folder, path: &str) -> bool {
    let (parent, leaf) = path.rsplit_once('/').unwrap_or(("", path));
    let Ok(dir) = folder.child_dir(parent) else {
        return false;
    };
    matches!(folder.excluded(&dir, leaf, 0), Ok(false))
        && matches!(
            statat(&dir, leaf, AtFlags::SYMLINK_NOFOLLOW),
            Err(rustix::io::Errno::NOENT)
        )
}
fn can_delete(folder: &Folder, path: &str) -> bool {
    folder
        .resolve_file(path)
        .ok()
        .and_then(|f| f.metadata().ok())
        .is_some_and(|m| m.mode() & 0o6111 == 0 && m.mode() & 0o222 != 0)
}
fn apply(folder: &Folder, row: &Value, reverse: bool) -> Result<()> {
    let path = row["name"].as_str().ok_or(DENIED)?;
    let (old, new) = if reverse {
        (&row["after"], &row["before"])
    } else {
        (&row["before"], &row["after"])
    };
    let expected = old.as_str().map(|s| hash(s.as_bytes()));
    if let Some(text) = new.as_str() {
        Folder::publish_text(
            std::slice::from_ref(folder),
            path,
            &FileWrite {
                mode: if old.is_null() { "create" } else { "replace" }.into(),
                expected,
                text: text.to_owned(),
            },
            true,
        )?;
    } else {
        if !can_delete(folder, path) {
            return Err(DENIED);
        }
        folder.undo_create(path, &expected.ok_or(DENIED)?)?;
    }
    Ok(())
}
pub(super) fn publish(
    get: impl Fn() -> Result<Folder>,
    req: &Value,
    cancel: &AtomicBool,
) -> Result<String> {
    let rows = req["changes"]
        .as_array()
        .filter(|r| !r.is_empty() && r.len() <= 64)
        .ok_or(DENIED)?;
    let folder = get()?;
    for row in rows {
        let path = row["name"].as_str().ok_or(DENIED)?;
        if path.len() > 512
            || !path.split('/').all(visible)
            || !row
                .get("before")
                .is_some_and(|v| v.is_string() || v.is_null())
            || !row
                .get("after")
                .is_some_and(|v| v.is_string() || v.is_null())
            || row["before"] == row["after"]
        {
            return Err(DENIED);
        }
        if let Some(before) = row["before"].as_str() {
            if folder.read_text(path)? != before
                || (row["after"].is_null() && !can_delete(&folder, path))
            {
                return Err(DENIED);
            }
        } else if !can_create(&folder, path) {
            return Err(DENIED);
        }
    }
    for (i, row) in rows.iter().enumerate() {
        let result = if cancel.load(Ordering::Acquire) {
            Err("CANCELLED")
        } else {
            get().and_then(|f| apply(&f, row, false))
        };
        if let Err(error) = result {
            for done in rows[..i].iter().rev() {
                apply(&folder, done, true).map_err(|_| "WRITE_UNCERTAIN")?
            }
            return Err(error);
        }
    }
    Ok("ok".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preview_publish_conflict_and_undo() {
        let dir = tempfile::tempdir().unwrap();
        let copy = tempfile::tempdir().unwrap();
        let large = "测试🌊\n".repeat(30000);
        for root in [dir.path(), copy.path()] {
            fs::write(root.join("edit"), "before").unwrap();
            fs::write(root.join("remove"), "old").unwrap();
            fs::write(root.join("run"), "executable").unwrap();
            fs::set_permissions(root.join("run"), fs::Permissions::from_mode(0o755)).unwrap();
        }
        let cancel = AtomicBool::new(false);
        let f = Folder::bind(dir.path(), "demo", vec![]).unwrap();
        let f = f.scoped(Some(Directory {
            path: "".into(),
            identity: f.directory("").unwrap().1,
        }));
        let index = index(copy.path(), &cancel).unwrap();
        fs::write(copy.path().join("create"), "new").unwrap();
        fs::write(copy.path().join("edit"), &large).unwrap();
        fs::remove_file(copy.path().join("remove")).unwrap();
        fs::remove_file(copy.path().join("run")).unwrap();
        fs::create_dir(copy.path().join("sub")).unwrap();
        fs::write(copy.path().join("sub/new"), "new").unwrap();
        std::os::unix::fs::symlink(dir.path(), copy.path().join("link")).unwrap();
        let mut preview = diff(&index, copy.path(), &f, &cancel).unwrap();
        assert_eq!(preview["changes"].as_array().unwrap().len(), 3, "{preview}");
        assert_eq!(preview["skipped"], 3);
        fs::write(dir.path().join("edit"), "external").unwrap();
        assert!(publish(|| Ok(f.clone()), &preview, &cancel).is_err());
        assert!(!dir.path().join("create").exists());
        fs::write(dir.path().join("edit"), "before").unwrap();
        publish(|| Ok(f.clone()), &preview, &cancel).unwrap();
        assert_eq!(f.read_text("edit").unwrap(), large);
        assert!(!dir.path().join("remove").exists());
        for row in preview["changes"].as_array_mut().unwrap() {
            let old = row["before"].take();
            row["before"] = row["after"].take();
            row["after"] = old;
        }
        publish(|| Ok(f.clone()), &preview, &cancel).unwrap();
        assert_eq!(f.read_text("edit").unwrap(), "before");
        assert_eq!(f.read_text("remove").unwrap(), "old");
        assert!(!dir.path().join("create").exists());
    }
}
