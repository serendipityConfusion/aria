use super::*;
use crate::protocol::{hash, FileWrite};
use rustix::fs::{openat, unlinkat, Mode as Permissions, OFlags};
use serde_json::{json, Value};
use std::io::Write;

const CHANGED: &str = "FILE_CHANGED";
const FAILED: &str = "WRITE_FAILED";
const UNCERTAIN: &str = "WRITE_UNCERTAIN";

fn same(dir: &File, name: &str, file: &File) -> bool {
    let Ok(entry) = statat(dir, name, AtFlags::SYMLINK_NOFOLLOW) else {
        return false;
    };
    let Ok(meta) = file.metadata() else {
        return false;
    };
    entry.st_ino == meta.ino() && entry.st_dev as u64 == meta.dev() && meta.nlink() == 1
}

// Publish in the same directory. EXCL never replaces an existing name. SWAP
// keeps the displaced file available until its identity and content are checked.
fn publish(dir: &File, from: &str, to: &str, create: bool) -> Result<()> {
    let src = CString::new(from).map_err(|_| DENIED)?;
    let dst = CString::new(to).map_err(|_| DENIED)?;
    let flags = if create {
        libc::RENAME_EXCL
    } else {
        libc::RENAME_SWAP
    };
    // SAFETY: both paths are single NUL-terminated components under a live descriptor.
    if unsafe {
        libc::renameatx_np(
            dir.as_raw_fd(),
            src.as_ptr(),
            dir.as_raw_fd(),
            dst.as_ptr(),
            flags,
        )
    } == 0
    {
        return Ok(());
    }
    Err(match std::io::Error::last_os_error().raw_os_error() {
        Some(libc::EEXIST) => "FILE_EXISTS",
        Some(libc::ENOENT) => CHANGED,
        _ => FAILED,
    })
}

impl Folder {
    pub(super) fn undo_create(&self, path: &str, expected: &str) -> Result<()> {
        let file = self.resolve_file(path)?;
        let (parent, name) = path.rsplit_once('/').unwrap_or(("", path));
        let dir = self.child_dir(parent)?;
        if hash(self.read_text(path)?.as_bytes()) != expected || !same(&dir, name, &file) {
            return Err(CHANGED);
        }
        let tmp = format!(".aria-{}.undo", hex::encode(rand::random::<[u8; 16]>()));
        publish(&dir, name, &tmp, true)?;
        let mut bytes = Vec::new();
        if !same(&dir, &tmp, &file)
            || file
                .take(PROJECT_TEXT_BUDGET + 1)
                .read_to_end(&mut bytes)
                .is_err()
            || hash(&bytes) != expected
            || unlinkat(&dir, tmp.as_str(), AtFlags::empty()).is_err()
        {
            publish(&dir, &tmp, name, true).map_err(|_| UNCERTAIN)?;
            return Err(CHANGED);
        }
        Ok(())
    }
    pub fn write_in(folders: &[Folder], name: &str, plan: &FileWrite) -> Result<Value> {
        Self::publish_text(folders, name, plan, false)
    }
    pub(super) fn publish_text(
        folders: &[Folder],
        name: &str,
        plan: &FileWrite,
        restore: bool,
    ) -> Result<Value> {
        if name.chars().count() > 512
            || !name.split('/').all(visible)
            || (!restore && plan.text.is_empty())
            || plan.text.starts_with("%PDF-")
            || plan
                .text
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t' | '\u{c}'))
        {
            return Err(DENIED);
        }
        if plan.text.len() as u64 > PROJECT_TEXT_BUDGET {
            return Err("FILE_TOO_LARGE");
        }
        let mut matches = folders.iter().filter_map(|folder| {
            folder.scope.as_ref()?;
            let path = if folders.len() == 1 {
                name
            } else {
                name.strip_prefix(&folder.prefix())?
            };
            Some((folder, path))
        });
        let (folder, path) = matches.next().ok_or(DENIED)?;
        if matches.next().is_some() {
            return Err("AMBIGUOUS_PATH");
        }
        let (parent, leaf) = path.rsplit_once('/').unwrap_or(("", path));
        let dir = folder.child_dir(parent)?;
        if folder.excluded(&dir, leaf, 0)? {
            return Err(DENIED);
        }
        let old = match (plan.mode.as_str(), &plan.expected) {
            ("create", None) => None,
            ("append" | "replace", Some(expected)) => {
                let existing = folder.resolve_file(path)?;
                let meta = existing.metadata().map_err(|_| DENIED)?;
                if !meta.is_file()
                    || meta.nlink() != 1
                    || meta.mode() & 0o6000 != 0
                    || meta.mode() & 0o222 == 0
                {
                    return Err(DENIED);
                }
                let writable = File::from(
                    openat(
                        &dir,
                        leaf,
                        OFlags::WRONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
                        Permissions::empty(),
                    )
                    .map_err(|_| DENIED)?,
                );
                if !same(&dir, leaf, &existing) || !same(&dir, leaf, &writable) {
                    return Err(CHANGED);
                }
                let text = folder.read_text(path)?;
                if hash(text.as_bytes()) != *expected
                    || (plan.mode == "append" && !plan.text.starts_with(&text))
                {
                    return Err(CHANGED);
                }
                Some((existing, text))
            }
            _ => return Err(DENIED),
        };
        let tmp = format!(".aria-{}.tmp", hex::encode(rand::random::<[u8; 16]>()));
        let mut staged = File::from(
            openat(
                &dir,
                tmp.as_str(),
                OFlags::CREATE | OFlags::EXCL | OFlags::WRONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW,
                Permissions::RUSR | Permissions::WUSR,
            )
            .map_err(|_| FAILED)?,
        );
        let result = (|| {
            staged.write_all(plan.text.as_bytes()).map_err(|_| FAILED)?;
            if let Some((existing, _)) = &old {
                // SAFETY: both descriptors are live. Preserve mode, ACL and extended attributes.
                if unsafe {
                    libc::fcopyfile(
                        existing.as_raw_fd(),
                        staged.as_raw_fd(),
                        std::ptr::null_mut(),
                        libc::COPYFILE_ACL | libc::COPYFILE_XATTR,
                    )
                } != 0
                {
                    return Err(FAILED);
                }
                staged
                    .set_permissions(existing.metadata().map_err(|_| FAILED)?.permissions())
                    .map_err(|_| FAILED)?;
            }
            staged.sync_all().map_err(|_| FAILED)?;
            let check = folder.child_dir(parent)?.metadata().map_err(|_| DENIED)?;
            let here = dir.metadata().map_err(|_| DENIED)?;
            if here.dev() != check.dev() || here.ino() != check.ino() || !same(&dir, &tmp, &staged)
            {
                return Err("ROOT_CHANGED");
            }
            if let Some((existing, text)) = &old {
                if !same(&dir, leaf, existing) || folder.read_text(path)? != *text {
                    return Err(CHANGED);
                }
            }
            publish(&dir, &tmp, leaf, old.is_none())?;
            if let Some((existing, text)) = &old {
                let mut displaced = Vec::new();
                if !same(&dir, &tmp, existing)
                    || existing
                        .take(text.len() as u64 + 1)
                        .read_to_end(&mut displaced)
                        .is_err()
                    || displaced != text.as_bytes()
                {
                    if !same(&dir, leaf, &staged) {
                        return Err(UNCERTAIN);
                    }
                    publish(&dir, &tmp, leaf, false).map_err(|_| UNCERTAIN)?;
                    return Err(CHANGED);
                }
                unlinkat(&dir, tmp.as_str(), AtFlags::empty()).map_err(|_| UNCERTAIN)?;
            }
            if !same(&dir, leaf, &staged) || folder.read_text(path).as_ref() != Ok(&plan.text) {
                return Err(UNCERTAIN);
            }
            Ok(json!({"bytes":plan.text.len(),"digest":hash(plan.text.as_bytes())}))
        })();
        if result.is_err() && same(&dir, &tmp, &staged) {
            let _ = unlinkat(&dir, tmp.as_str(), AtFlags::empty());
        }
        result
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};
    fn plan(mode: &str, before: Option<&str>, text: &str) -> FileWrite {
        FileWrite {
            mode: mode.to_string(),
            expected: before.map(|s| hash(s.as_bytes())),
            text: text.into(),
        }
    }
    #[test]
    fn write_create_append_replace_and_detect_conflicts() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        std::fs::create_dir(base.join("资料")).unwrap();
        let root = Folder::bind(base, "文档", vec![]).unwrap();
        let scoped = root.scoped(Some(Directory {
            path: "资料".into(),
            identity: root.directory("资料").unwrap().1,
        }));
        let file = base.join("资料/记录.md");
        let folders = [scoped];
        let put = |p| Folder::write_in(&folders, "记录.md", &p);
        let created = put(plan("create", None, "首行")).unwrap();
        assert_eq!(created["bytes"], 6);
        assert_eq!(created["digest"], hash("首行".as_bytes()));
        assert_eq!(
            put(plan("create", None, "其它")).unwrap_err(),
            "FILE_EXISTS"
        );
        assert!(put(plan("append", Some("首行"), "覆盖")).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "首行");
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o640)).unwrap();
        put(plan("append", Some("首行"), "首行\n二")).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "首行\n二");
        assert_eq!(std::fs::metadata(&file).unwrap().mode() & 0o777, 0o640);
        assert_eq!(
            put(plan("replace", Some("首行"), "其它")).unwrap_err(),
            "FILE_CHANGED"
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "首行\n二");
        let large = "文档🌊\n".repeat(50000);
        put(plan("replace", Some("首行\n二"), &large)).unwrap();
        let appended = format!("{large}末行");
        put(plan("append", Some(&large), &appended)).unwrap();
        assert_eq!(folders[0].read_text("记录.md").unwrap(), appended);
        assert_eq!(put(plan("replace", Some(&large), "过期")), Err(CHANGED));
        put(plan("replace", Some(&appended), "已更新")).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "已更新");
        assert_eq!(std::fs::read_dir(base.join("资料")).unwrap().count(), 1);
        assert!(!base.join("记录.md").exists());
        assert_eq!(
            folders[0].undo_create("记录.md", &hash("首行".as_bytes())),
            Err(CHANGED)
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "已更新");
        folders[0]
            .undo_create("记录.md", &hash("已更新".as_bytes()))
            .unwrap();
        assert!(!file.exists());
    }
    #[test]
    fn write_rechecks_scope_and_rejects_links_hidden_excluded_and_non_text() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path();
        let root = Folder::bind(base, "文档", vec!["跳过".into()]).unwrap();
        let scoped = |path: &str| {
            root.scoped(Some(Directory {
                path: path.into(),
                identity: root.directory(path).unwrap().1,
            }))
        };
        for name in ["甲", "乙"] {
            std::fs::create_dir(base.join(name)).unwrap()
        }
        let dirs = [scoped("甲"), scoped("乙")];
        let new = plan("create", None, "你好");
        assert!(Folder::write_in(std::slice::from_ref(&root), "a.txt", &new).is_err());
        for name in [
            "a.txt",
            "文档/乙/../x",
            "文档/甲/.git/a",
            "文档/乙/.env",
            "文档/甲/跳过",
            "文档/甲/无目录/a",
            "文档/乙/ 目录",
            "文档/乙/a:b",
        ] {
            assert!(Folder::write_in(&dirs, name, &new).is_err(), "{name}")
        }
        let path = "文档/乙/记录.txt";
        for text in ["a\0b", "%PDF-test"] {
            assert!(Folder::write_in(&dirs, path, &plan("create", None, text)).is_err())
        }
        let outside = base.join("外部");
        std::fs::write(&outside, "原文").unwrap();
        symlink(&outside, base.join("乙/链接")).unwrap();
        symlink(base, base.join("乙/目录链接")).unwrap();
        std::fs::hard_link(&outside, base.join("乙/硬链接")).unwrap();
        for name in ["文档/乙/链接", "文档/乙/硬链接", "文档/乙/目录链接/外部"]
        {
            assert!(Folder::write_in(&dirs, name, &plan("replace", Some("原文"), "改动")).is_err());
        }
        assert_eq!(std::fs::read_to_string(outside).unwrap(), "原文");
        Folder::write_in(&dirs, path, &new).unwrap();
        assert_eq!(
            std::fs::read_to_string(base.join("乙/记录.txt")).unwrap(),
            "你好"
        );
        std::fs::rename(base.join("乙"), base.join("旧")).unwrap();
        std::fs::create_dir(base.join("乙")).unwrap();
        assert!(Folder::write_in(&dirs, path, &new).is_err());
        assert!(!base.join("乙/记录.txt").exists());
    }
}
