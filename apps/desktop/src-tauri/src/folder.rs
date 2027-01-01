#[path = "project.rs"]
mod project;
pub(crate) use project::{run_project, ScratchCache};
#[path = "file_write.rs"]
mod file_write;
use grep_matcher::Matcher;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use rustix::fs::{statat, AtFlags, Dir, FileType};
use serde::{Deserialize, Serialize};
use std::{
    ffi::CString,
    fs::File,
    io::Read,
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::fs::MetadataExt,
    },
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize, Clone)]
pub struct Folder {
    pub id: String,
    pub alias: String,
    path: PathBuf,
    #[serde(default)]
    data_volume: Option<bool>,
    dev: u64,
    ino: u64,
    exclude: Vec<String>,
    #[serde(skip)]
    scope: Option<Directory>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Directory {
    pub path: String,
    pub identity: String,
}

fn visible(part: &str) -> bool {
    let invisible = |c| matches!(c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}');
    safe(part) && part.trim() == part && !part.chars().any(invisible)
}
type Result<T> = std::result::Result<T, &'static str>;
const DENIED: &str = "PERMISSION_DENIED";
#[derive(Serialize)]
pub struct Candidate {
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<&'static str>,
    path: String,
    modified: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    line: Option<usize>,
}
#[derive(Serialize, Default)]
pub struct Search {
    files: Vec<Candidate>,
    truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    directories: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    next: Option<String>,
}
// 字段按字母序序列化，与服务端 fingerprint(filter) 的授权摘要一致。
#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Filter {
    #[serde(rename = "allowUndated", skip_serializing_if = "Option::is_none")]
    pub allow_undated: Option<bool>,
    pub keyword: String,
    pub week: u8,
    pub year: u16,
}
impl Filter {
    pub fn valid(&self) -> bool {
        self.keyword.chars().count() <= 128
            && (self.allow_undated.is_none() || (self.week > 0 && self.year > 0))
            && !self.keyword.chars().any(char::is_control)
            && self.week <= 53
            && (self.year == 0 || (2000..=2099).contains(&self.year))
    }
    // 直接复用 ripgrep 的匹配器。外部输入只能作为固定字符串；周次和年份由已经限界的整数生成。
    fn compile(&self) -> Result<Patterns> {
        if !self.valid() {
            return Err("INVALID_INPUT");
        }
        let mut patterns = Vec::new();
        if !self.keyword.is_empty() {
            patterns.push(
                RegexMatcherBuilder::new()
                    .case_insensitive(true)
                    .fixed_strings(true)
                    .build(&self.keyword)
                    .map_err(|_| "INVALID_INPUT")?,
            );
        }
        if self.week != 0 {
            let n = self.week;
            let pattern = format!(
                r"(?i)(?:^|[^0-9])0?{n}[ \t]*周(?:$|[^期])|(?:^|[^a-z])w(?:eek)?[ _-]*0?{n}(?:$|[^0-9])"
            );
            patterns.push(RegexMatcher::new(&pattern).map_err(|_| "INVALID_INPUT")?);
        }
        let year = if self.year == 0 {
            None
        } else {
            Some(
                RegexMatcher::new(&format!(r"(?:^|[^0-9]){}(?:$|[^0-9])", self.year))
                    .map_err(|_| "INVALID_INPUT")?,
            )
        };
        let any_year = if self.allow_undated == Some(true) {
            Some(
                RegexMatcher::new(r"(?:^|[^0-9])20[0-9]{2}(?:$|[^0-9])")
                    .map_err(|_| "INVALID_INPUT")?,
            )
        } else {
            None
        };
        Ok(Patterns {
            terms: patterns,
            year,
            any_year,
        })
    }
}
struct Patterns {
    terms: Vec<RegexMatcher>,
    year: Option<RegexMatcher>,
    any_year: Option<RegexMatcher>,
}
impl Patterns {
    fn matches(&self, path: &str, text: Option<&str>) -> bool {
        let hit = |p: &RegexMatcher| {
            p.is_match(path.as_bytes()).unwrap_or(false)
                || text.is_some_and(|body| p.is_match(body.as_bytes()).unwrap_or(false))
        };
        if !self.terms.iter().all(hit) {
            return false;
        }
        // “上周”允许省略年份。检查过正文后，才能确定文件确实没有注明年份。
        self.year.as_ref().is_none_or(hit)
            || (text.is_some() && self.any_year.as_ref().is_some_and(|p| !hit(p)))
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Name,
    Any,
    Count,
    List,
    Stat,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FileFilter {
    // Alphabetical field order is part of the grant digest.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    pub extension: String,
    pub keyword: String,
    pub mode: Mode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}
impl FileFilter {
    pub fn valid(&self) -> bool {
        let valid_path = |v: &str| v.chars().count() <= 512 && v.split('/').all(visible);
        if matches!(self.mode, Mode::List | Mode::Stat) {
            return self.extension.is_empty()
                && self.keyword.is_empty()
                && self
                    .path
                    .as_deref()
                    .is_some_and(|s| (s.is_empty() && self.mode == Mode::List) || valid_path(s))
                && self
                    .after
                    .as_deref()
                    .is_none_or(|s| self.mode == Mode::List && valid_path(s));
        }
        self.path.is_none()
            && self.after.is_none()
            && (self.mode != Mode::Count || self.keyword.is_empty())
            && self.extension.len() <= 32
            && self
                .extension
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"_+-".contains(&c))
            && self.keyword.chars().count() <= 128
            && !self.keyword.chars().any(char::is_control)
    }
}
const REPORT_LIMIT: u64 = 65536;
const PROJECT_TEXT_BUDGET: u64 = 64 * 1024 * 1024;
const GREP_LIMIT: u64 = 8 * 1024 * 1024;
enum Query<'a> {
    Reports(Patterns),
    Files {
        filter: &'a FileFilter,
        matcher: Option<RegexMatcher>,
    },
}
struct Scan<'a> {
    query: Query<'a>,
    selected: std::collections::HashSet<(u64, u64)>,
    entries: usize,
    deadline: Option<std::time::Instant>,
    bytes: u64,
    result: Search,
    line: Option<usize>,
}
impl Scan<'_> {
    fn check(&mut self, folder: &Folder, path: &str, size: u64) -> Result<bool> {
        match &self.query {
            Query::Reports(patterns) => {
                if !path.ends_with(".md") || size > REPORT_LIMIT {
                    return Ok(false);
                }
                if patterns.matches(path, None) {
                    return Ok(true);
                }
                Ok(patterns.matches(path, Some(&folder.read(path)?)))
            }
            Query::Files { filter, matcher } => {
                if !filter.extension.is_empty()
                    && !Path::new(path)
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case(&filter.extension))
                {
                    return Ok(false);
                }
                let Some(matcher) = matcher else {
                    return Ok(true);
                };
                if matcher.is_match(path.as_bytes()).unwrap_or(false) {
                    return Ok(true);
                }
                if filter.mode == Mode::Name {
                    return Ok(false);
                }
                if size > GREP_LIMIT || size > self.bytes {
                    self.result.truncated = true;
                    return Ok(false);
                }
                self.bytes -= size;
                let text = folder.read_checked(path, size)?;
                let Some(hit) = matcher.find(text.as_bytes()).map_err(|_| DENIED)? else {
                    return Ok(false);
                };
                self.line = Some(
                    1 + text.as_bytes()[..hit.start()]
                        .iter()
                        .filter(|&&c| c == b'\n')
                        .count(),
                );
                Ok(true)
            }
        }
    }
}
fn safe(part: &str) -> bool {
    !part.is_empty()
        && !part.starts_with('.')
        && !part.contains([':', '\\'])
        && !part.chars().any(char::is_control)
}
fn open(parent: &File, name: &str, directory: bool) -> Result<File> {
    let c = CString::new(name).map_err(|_| DENIED)?;
    let flags = libc::O_RDONLY
        | libc::O_NOFOLLOW
        | libc::O_CLOEXEC
        | libc::O_NONBLOCK
        | if directory { libc::O_DIRECTORY } else { 0 };
    // SAFETY: the parent fd and NUL-terminated name remain valid during openat.
    let fd = unsafe { libc::openat(parent.as_raw_fd(), c.as_ptr(), flags) };
    if fd < 0 {
        return Err(
            if std::io::Error::last_os_error().raw_os_error() == Some(libc::ENOENT) {
                "FILE_NOT_FOUND"
            } else {
                DENIED
            },
        );
    }
    // SAFETY: openat returned a new owned descriptor.
    Ok(unsafe { File::from_raw_fd(fd) })
}
impl Folder {
    pub fn valid_options(alias: &str, exclude: &[String]) -> bool {
        !alias.trim().is_empty()
            && alias.len() <= 96
            && !alias.contains('/')
            && safe(alias)
            && exclude.iter().all(|s| safe(s) && !s.contains('/'))
    }
    pub fn bind(path: &Path, alias: &str, exclude: Vec<String>) -> Result<Self> {
        if !Self::valid_options(alias, &exclude) {
            return Err("INVALID_INPUT");
        }
        let meta = path.symlink_metadata().map_err(|_| DENIED)?;
        let path = path.canonicalize().map_err(|_| DENIED)?;
        if !meta.is_dir() || path.parent().is_none() {
            return Err(DENIED);
        }
        let mut folder = Self {
            id: hex::encode(rand::random::<[u8; 16]>()),
            alias: alias.to_owned(),
            path,
            data_volume: None,
            dev: meta.dev(),
            ino: meta.ino(),
            exclude,
            scope: None,
        };
        folder.data_volume = Self::on_data_volume(&folder.root()?);
        Ok(folder)
    }
    fn on_data_volume(dir: &File) -> Option<bool> {
        let stat = rustix::fs::fstatfs(dir).ok()?;
        let mount = stat.f_mntonname.split(|c| *c == 0).next()?;
        Some(
            mount
                .iter()
                .map(|c| *c as u8)
                .eq(b"/System/Volumes/Data".iter().copied()),
        )
    }

    fn can_confirm_removal(&self, parent: &File) -> bool {
        let Ok(meta) = parent.metadata() else {
            return false;
        };
        // A mount point can disappear while its parent remains on the startup disk.
        let data = Self::on_data_volume(parent);
        if data == Some(true)
            && (self.path.starts_with("/Volumes") || self.data_volume == Some(false))
        {
            return false;
        }
        if meta.dev() == self.dev {
            return self.data_volume.is_none() || self.data_volume == data;
        }
        // Device numbers can change across boots. For grants predating the volume
        // marker, limit recovery to the current user's local home directory.
        let local = self.data_volume.unwrap_or_else(|| {
            std::env::home_dir()
                .is_some_and(|home| home.starts_with("/Users") && self.path.starts_with(home))
        });
        local && data == Some(true)
    }

    fn replaced_by_file(&self, parent: &File, name: &str) -> bool {
        statat(parent, name, AtFlags::SYMLINK_NOFOLLOW).is_ok_and(|m| {
            m.st_dev as u64 == self.dev
                && FileType::from_raw_mode(m.st_mode) == FileType::RegularFile
        })
    }
    // Revoke confirmed missing or replaced roots and stale local identities.
    // /Volumes may still exist while the disk containing the grant is offline.
    pub(crate) fn grant_invalidated(&self) -> bool {
        let Ok(mut parent) = File::open("/") else {
            return false;
        };
        for part in self.path.iter().skip(1) {
            let Some(name) = part.to_str() else {
                return false;
            };
            match open(&parent, name, true) {
                Ok(child) => parent = child,
                Err("FILE_NOT_FOUND") => {
                    return self.can_confirm_removal(&parent);
                }
                Err(_) => return self.replaced_by_file(&parent, name),
            }
        }
        // An open path can still fail base() after a local device renumbering.
        // Revoke that stale grant instead of trusting the inode on a new device.
        parent.metadata().is_ok_and(|m| {
            (m.dev() != self.dev || m.ino() != self.ino) && self.can_confirm_removal(&parent)
        })
    }
    // Check only previously selected relative paths under the original root.
    // Preserve grants on unreadable paths, symlinks and volume changes.
    pub(crate) fn missing_subdirectory(&self) -> bool {
        let Some(scope) = &self.scope else {
            return false;
        };
        let Ok(mut parent) = self.base() else {
            return false;
        };
        for part in scope.path.split('/') {
            if !visible(part) {
                return false;
            }
            match open(&parent, part, true) {
                Ok(child) => {
                    let Ok(meta) = child.metadata() else {
                        return false;
                    };
                    if meta.dev() != self.dev
                        || self.excluded(&parent, part, meta.ino()).unwrap_or(true)
                    {
                        return false;
                    }
                    parent = child;
                }
                Err("FILE_NOT_FOUND") => return true,
                Err(_) => return self.replaced_by_file(&parent, part),
            }
        }
        parent
            .metadata()
            .is_ok_and(|meta| self.directory_identity(meta.ino(), &scope.path) != scope.identity)
    }
    fn base(&self) -> Result<File> {
        let mut fd = File::open("/").map_err(|_| DENIED)?;
        for p in self.path.iter().skip(1) {
            fd = open(&fd, p.to_str().ok_or(DENIED)?, true).map_err(|_| "ROOT_CHANGED")?;
        }
        let m = fd.metadata().map_err(|_| DENIED)?;
        if m.dev() != self.dev || m.ino() != self.ino {
            return Err("ROOT_CHANGED");
        }
        Ok(fd)
    }
    pub fn same_root(&self, other: &Folder) -> bool {
        self.dev == other.dev && self.ino == other.ino
    }
    // 每次重新从原始根逐段打开，核对用户确认时的目录身份。绝不拼接绝对路径。
    fn directory(&self, path: &str) -> Result<(File, String)> {
        let mut fd = self.base()?;
        if !path.is_empty() {
            if path.chars().count() > 512 || path.split('/').count() > 32 {
                return Err(DENIED);
            }
            for part in path.split('/') {
                if !visible(part) {
                    return Err(DENIED);
                }
                let child = open(&fd, part, true).map_err(|_| "ROOT_CHANGED")?;
                let m = child.metadata().map_err(|_| DENIED)?;
                if m.dev() != self.dev || self.excluded(&fd, part, m.ino())? {
                    return Err(DENIED);
                }
                fd = child;
            }
        }
        let meta = fd.metadata().map_err(|_| DENIED)?;
        Ok((fd, self.directory_identity(meta.ino(), path)))
    }
    fn directory_identity(&self, ino: u64, path: &str) -> String {
        crate::protocol::hash(format!("{}:{}:{ino}:{path}", self.id, self.dev).as_bytes())
    }
    fn root(&self) -> Result<File> {
        let Some(scope) = &self.scope else {
            return self.base();
        };
        let (fd, identity) = self.directory(&scope.path)?;
        if identity != scope.identity {
            return Err("ROOT_CHANGED");
        }
        Ok(fd)
    }
    pub fn scoped(&self, scope: Option<Directory>) -> Self {
        Self {
            scope,
            ..self.clone()
        }
    }
    // 只返回一层可进入的目录。分页按名称排序，不读取文件正文。
    pub fn browse(&self, path: &str, after: &str, verify_only: bool) -> Result<serde_json::Value> {
        let (dir, identity) = self.directory(path)?;
        let mut names = std::collections::BTreeSet::new();
        let mut more = false;
        if !verify_only && (path.is_empty() || path.split('/').count() < 32) {
            for entry in Dir::read_from(&dir).map_err(|_| DENIED)? {
                let entry = entry.map_err(|_| DENIED)?;
                let Ok(part) = entry.file_name().to_str() else {
                    continue;
                };
                if part <= after
                    || !visible(part)
                    || path.chars().count() + usize::from(!path.is_empty()) + part.chars().count()
                        > 512
                {
                    continue;
                }
                let Ok(m) = statat(&dir, part, AtFlags::SYMLINK_NOFOLLOW) else {
                    continue;
                };
                if FileType::from_raw_mode(m.st_mode) != FileType::Directory
                    || m.st_dev as u64 != self.dev
                    || self.excluded(&dir, part, m.st_ino)?
                    || open(&dir, part, true).is_err()
                {
                    continue;
                }
                names.insert(part.to_owned());
                if names.len() > 128 {
                    names.pop_last();
                    more = true;
                }
            }
            if self.directory(path)?.1 != identity {
                return Err("ROOT_CHANGED");
            }
        }
        Ok(serde_json::json!({"identity":identity,"names":names,"more":more}))
    }
    // 读取和检索共用排除规则，按 inode 比较大小写和 Unicode 归一化别名。
    fn excluded(&self, parent: &File, name: &str, ino: u64) -> Result<bool> {
        for excluded in &self.exclude {
            if excluded.eq_ignore_ascii_case(name) {
                return Ok(true);
            }
            match statat(parent, excluded.as_str(), AtFlags::SYMLINK_NOFOLLOW) {
                Ok(m) if m.st_ino == ino => return Ok(true),
                Err(rustix::io::Errno::NOENT) | Ok(_) => (),
                Err(_) => return Err(DENIED),
            }
        }
        Ok(false)
    }
    // 没有过滤条件时只列目录。先在本机过滤，再按修改时间限制返回条数。
    #[cfg(test)]
    pub fn search(&self, filter: &Filter) -> Result<Search> {
        Self::search_in(std::slice::from_ref(self), filter)
    }
    pub fn search_in(folders: &[Folder], filter: &Filter) -> Result<Search> {
        Self::collect(folders, Query::Reports(filter.compile()?))
    }
    #[cfg(test)]
    pub fn find(&self, filter: &FileFilter) -> Result<Search> {
        Self::find_in(std::slice::from_ref(self), filter)
    }
    pub fn find_in(folders: &[Folder], filter: &FileFilter) -> Result<Search> {
        if !filter.valid() {
            return Err("INVALID_INPUT");
        }
        if matches!(filter.mode, Mode::List | Mode::Stat) {
            return Self::inspect_in(folders, filter);
        }
        let matcher = if filter.keyword.is_empty() {
            None
        } else {
            Some(
                RegexMatcherBuilder::new()
                    .fixed_strings(true)
                    .case_insensitive(true)
                    .build(&filter.keyword)
                    .map_err(|_| "INVALID_INPUT")?,
            )
        };
        Self::collect(folders, Query::Files { filter, matcher })
    }
    // Start at the approved descriptor, never at the underlying device root.
    fn child_dir(&self, path: &str) -> Result<File> {
        let mut dir = self.root()?;
        if path.is_empty() {
            return Ok(dir);
        }
        for part in path.split('/') {
            if !visible(part) {
                return Err(DENIED);
            }
            let next = open(&dir, part, true)?;
            let m = next.metadata().map_err(|_| DENIED)?;
            if m.dev() != self.dev || self.excluded(&dir, part, m.ino())? {
                return Err(DENIED);
            }
            dir = next;
        }
        Ok(dir)
    }

    fn describe(&self, dir: &File, part: &str, path: String) -> Result<Option<Candidate>> {
        if !visible(part) {
            return Ok(None);
        }
        let m = statat(dir, part, AtFlags::SYMLINK_NOFOLLOW).map_err(|_| "FILE_NOT_FOUND")?;
        if m.st_dev as u64 != self.dev || self.excluded(dir, part, m.st_ino)? {
            return Ok(None);
        }
        let (kind, size) = match FileType::from_raw_mode(m.st_mode) {
            FileType::Directory => ("directory", 0),
            FileType::RegularFile if m.st_nlink == 1 && m.st_size >= 0 => {
                ("file", m.st_size as u64)
            }
            _ => return Ok(None),
        };
        let modified = (m.st_mtime.max(0) as u64)
            .saturating_mul(1000)
            .saturating_add(m.st_mtime_nsec as u64 / 1_000_000);
        Ok(Some(Candidate {
            path,
            kind: Some(kind),
            size: Some(size),
            modified,
            line: None,
        }))
    }

    // An empty path merges the top level of all selections. A nonempty multi-root
    // path must carry its source prefix, exactly as it appeared in a prior result.
    fn inspect_in(folders: &[Folder], filter: &FileFilter) -> Result<Search> {
        const PAGE: usize = 32;
        let path = filter.path.as_deref().ok_or(DENIED)?;
        let stat = filter.mode == Mode::Stat;
        let multi = folders.len() > 1;
        let mut out = Search::default();
        let mut items = std::collections::BTreeMap::new();
        let mut seen = std::collections::HashSet::new();
        let mut more = false;
        let mut matched = false;
        let end = std::time::Instant::now() + std::time::Duration::from_secs(20);
        let mut remaining = 1_000_000;
        for folder in folders {
            let prefix = if multi {
                folder.prefix()
            } else {
                String::new()
            };
            let relative = if path.is_empty() {
                ""
            } else if let Some(p) = path.strip_prefix(&prefix) {
                p
            } else {
                continue;
            };
            if !path.is_empty() && matched {
                return Err("AMBIGUOUS_PATH");
            }
            matched = true;
            let (parent, leaf) = if stat {
                relative.rsplit_once('/').unwrap_or(("", relative))
            } else {
                (relative, "")
            };
            let dir = folder.child_dir(parent)?;
            let identity = dir.metadata().map_err(|_| DENIED)?;
            if !seen.insert((identity.dev(), identity.ino())) {
                continue;
            }
            if stat {
                let file = folder.describe(&dir, leaf, path.into())?.ok_or(DENIED)?;
                items.insert(path.to_owned(), file);
            } else {
                let base = if parent.is_empty() {
                    prefix
                } else {
                    format!("{prefix}{parent}/")
                };
                for item in Dir::read_from(&dir).map_err(|_| DENIED)? {
                    if remaining == 0 || std::time::Instant::now() >= end {
                        out.truncated = true;
                        break;
                    }
                    remaining -= 1;
                    let Ok(entry) = item else {
                        out.truncated = true;
                        continue;
                    };
                    let Ok(part) = entry.file_name().to_str() else {
                        out.truncated = true;
                        continue;
                    };
                    if !visible(part) {
                        continue;
                    }
                    let name = format!("{base}{part}");
                    if name.chars().count() > 512 {
                        out.truncated = true;
                        continue;
                    }
                    if filter.after.as_ref().is_some_and(|cursor| &name <= cursor) {
                        continue;
                    }
                    match folder.describe(&dir, part, name.clone()) {
                        Ok(Some(info)) => {
                            items.insert(name, info);
                            if items.len() > PAGE {
                                items.pop_last();
                                more = true;
                            }
                        }
                        Ok(None) => (),
                        Err(_) => out.truncated = true,
                    }
                }
            }
            let verified = folder.child_dir(parent)?.metadata().map_err(|_| DENIED)?;
            if (verified.dev(), verified.ino()) != (identity.dev(), identity.ino()) {
                return Err("ROOT_CHANGED");
            }
        }
        if !matched {
            return Err(DENIED);
        }
        // A partial scan cannot promise that advancing the cursor won't skip entries.
        if more && !out.truncated {
            out.next = items.last_key_value().map(|(path, _)| path.clone());
        }
        out.files = items.into_values().collect();
        Ok(out)
    }
    fn prefix(&self) -> String {
        match &self.scope {
            Some(d) if !d.path.is_empty() => format!("{}/{}/", self.alias, d.path),
            _ => format!("{}/", self.alias),
        }
    }
    // 多目录下，检索结果携带稳定的来源前缀。未指定来源时先核对唯一性，不读取候选正文。
    pub fn read_in(folders: &[Folder], name: &str, report: bool) -> Result<String> {
        let read = |f: &Folder, path: &str| {
            if report {
                f.read(path)
            } else {
                f.read_text(path)
            }
        };
        if let [folder] = folders {
            return read(folder, name);
        }
        for folder in folders {
            if let Some(path) = name.strip_prefix(&folder.prefix()) {
                return read(folder, path);
            }
        }
        let mut found = None;
        for folder in folders {
            match folder.resolve_file(name) {
                Ok(file) => {
                    let m = file.metadata().map_err(|_| DENIED)?;
                    let identity = (m.dev(), m.ino());
                    if let Some((_, other)) = found {
                        if identity != other {
                            return Err("AMBIGUOUS_PATH");
                        }
                    } else {
                        found = Some((folder, identity))
                    }
                }
                Err("FILE_NOT_FOUND") => (),
                Err(code) => return Err(code),
            }
        }
        read(found.ok_or("FILE_NOT_FOUND")?.0, name)
    }
    fn collect(folders: &[Folder], query: Query<'_>) -> Result<Search> {
        // 同一物理目录可同时是一个根和另一个根的子目录。按身份去重，单独扫描已选子树。
        let mut selected = std::collections::HashSet::new();
        let mut unique = Vec::new();
        for folder in folders {
            let dir = folder.root()?;
            let m = dir.metadata().map_err(|_| DENIED)?;
            if selected.insert((m.dev(), m.ino())) {
                unique.push((folder, dir))
            }
        }
        // Counting never collects paths or reads content. Keep a separate traversal budget.
        let counting = matches!(&query, Query::Files { filter, .. } if filter.mode == Mode::Count);
        let mut scan = Scan {
            query,
            selected,
            entries: if counting { 1_000_000 } else { 4096 },
            deadline: counting
                .then(|| std::time::Instant::now() + std::time::Duration::from_secs(20)),
            bytes: PROJECT_TEXT_BUDGET,
            result: Search {
                count: counting.then_some(0),
                directories: counting.then_some(0),
                ..Default::default()
            },
            line: None,
        };
        let count = unique.len();
        for (index, (folder, dir)) in unique.into_iter().enumerate() {
            // Share one scan budget and reserve a fair share for later roots.
            let remaining = count - index;
            let entries = if counting {
                0
            } else {
                scan.entries - scan.entries / remaining
            };
            let bytes = scan.bytes - scan.bytes / remaining as u64;
            scan.entries -= entries;
            scan.bytes -= bytes;
            let start = scan.result.files.len();
            folder.scan(&dir, "", 0, &mut scan)?;
            scan.entries += entries;
            scan.bytes += bytes;
            if folders.len() > 1 {
                let prefix = folder.prefix();
                for item in &mut scan.result.files[start..] {
                    item.path.insert_str(0, &prefix);
                }
            }
        }
        for folder in folders {
            folder.root()?;
        }
        scan.result.files.retain(|f| {
            let fits = f.path.chars().count() <= 512;
            scan.result.truncated |= !fits;
            fits
        });
        let mut result = scan.result;
        result.files.sort_by(|a, b| {
            b.modified
                .cmp(&a.modified)
                .then_with(|| a.path.cmp(&b.path))
        });
        result.truncated |= result.files.len() > 64;
        result.files.truncate(64);
        Ok(result)
    }
    fn scan(&self, dir: &File, prefix: &str, depth: usize, scan: &mut Scan<'_>) -> Result<()> {
        for entry in Dir::read_from(dir).map_err(|_| DENIED)? {
            if scan.entries == 0
                || scan
                    .deadline
                    .is_some_and(|end| std::time::Instant::now() >= end)
            {
                scan.result.truncated = true;
                break;
            }
            scan.entries -= 1;
            let entry = entry.map_err(|_| DENIED)?;
            let Ok(part) = entry.file_name().to_str() else {
                scan.result.truncated = true;
                continue;
            };
            if !visible(part) {
                continue;
            }
            let path = format!("{prefix}{part}");
            if scan.result.count.is_none() && path.chars().count() > 512 {
                scan.result.truncated = true;
                continue;
            }
            let Ok(meta) = statat(dir, part, AtFlags::SYMLINK_NOFOLLOW) else {
                scan.result.truncated = true;
                continue;
            };
            if meta.st_dev as u64 != self.dev || self.excluded(dir, part, meta.st_ino)? {
                continue;
            }
            match FileType::from_raw_mode(meta.st_mode) {
                FileType::Directory => {
                    if scan.selected.contains(&(self.dev, meta.st_ino)) {
                        // Still count the child itself. Its contents are scanned as a separate root.
                        if let Some(total) = &mut scan.result.directories {
                            *total += 1;
                        }
                        continue;
                    }
                    if depth >= if scan.result.count.is_some() { 128 } else { 8 } {
                        scan.result.truncated = true;
                        continue;
                    }
                    let Ok(child) = open(dir, part, true) else {
                        scan.result.truncated = true;
                        continue;
                    };
                    let check = child.metadata().map_err(|_| DENIED)?;
                    if check.dev() != self.dev || check.ino() != meta.st_ino {
                        return Err(DENIED);
                    }
                    let start = scan.result.files.len();
                    let before = scan.result.count;
                    let dirs_before = scan.result.directories;
                    if let Some(dirs) = &mut scan.result.directories {
                        *dirs += 1;
                    }
                    if self
                        .scan(&child, &format!("{path}/"), depth + 1, scan)
                        .is_err()
                    {
                        scan.result.files.truncate(start);
                        scan.result.count = before;
                        scan.result.directories = dirs_before;
                        scan.result.truncated = true
                    }
                    let after = statat(dir, part, AtFlags::SYMLINK_NOFOLLOW).map_err(|_| DENIED)?;
                    if after.st_dev != meta.st_dev || after.st_ino != meta.st_ino {
                        return Err(DENIED);
                    }
                }
                FileType::RegularFile if meta.st_nlink == 1 && meta.st_size >= 0 => {
                    let bytes = meta.st_size as u64;
                    scan.line = None;
                    match scan.check(self, &path, bytes) {
                        Ok(true) => (),
                        Ok(false) | Err("INVALID_OUTPUT" | "NOT_TEXT") => continue,
                        Err(_) => {
                            scan.result.truncated = true;
                            continue;
                        }
                    }
                    if let Some(total) = &mut scan.result.count {
                        *total += 1;
                        continue;
                    }
                    let modified = (meta.st_mtime.max(0) as u64)
                        .saturating_mul(1000)
                        .saturating_add(meta.st_mtime_nsec as u64 / 1_000_000);
                    scan.result.files.push(Candidate {
                        kind: None,
                        path,
                        modified,
                        size: matches!(scan.query, Query::Files { .. }).then_some(bytes),
                        line: scan.line,
                    })
                }
                _ => (),
            }
        }
        Ok(())
    }
    fn resolve_file(&self, name: &str) -> Result<File> {
        if name.chars().count() > 512 || !name.split('/').all(safe) {
            return Err(DENIED);
        }
        let mut fd = self.root()?;
        let mut parts = name.split('/').peekable();
        while let Some(part) = parts.next() {
            let directory = parts.peek().is_some();
            let child = open(&fd, part, directory)?;
            let m = child.metadata().map_err(|_| DENIED)?;
            if m.dev() != self.dev || directory != m.is_dir() {
                return Err(DENIED);
            }
            if self.excluded(&fd, part, m.ino())? {
                return Err(DENIED);
            }
            fd = child;
        }
        Ok(fd)
    }
    pub fn read(&self, name: &str) -> Result<String> {
        if !name.ends_with(".md") {
            return Err(DENIED);
        }
        self.read_checked(name, REPORT_LIMIT).map_err(|e| {
            if e == "NOT_TEXT" {
                "INVALID_OUTPUT"
            } else {
                e
            }
        })
    }
    pub fn read_text(&self, name: &str) -> Result<String> {
        self.read_checked(name, PROJECT_TEXT_BUDGET)
    }
    fn read_checked(&self, name: &str, limit: u64) -> Result<String> {
        let fd = self.resolve_file(name)?;
        let meta = fd.metadata().map_err(|_| DENIED)?;
        if !meta.is_file() || meta.nlink() != 1 {
            return Err(DENIED);
        }
        if meta.len() > limit {
            return Err("FILE_TOO_LARGE");
        }
        let mut bytes = Vec::new();
        (&fd)
            .take(limit + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| DENIED)?;
        if bytes.len() as u64 > limit {
            return Err("FILE_TOO_LARGE");
        }
        let after = fd.metadata().map_err(|_| DENIED)?;
        if after.nlink() != 1 || meta.modified().ok() != after.modified().ok() {
            return Err(DENIED);
        }
        // 再从根句柄核对路径，读取期间被移动或替换的对象不返回正文。
        let verified = self.resolve_file(name)?.metadata().map_err(|_| DENIED)?;
        if verified.ino() != meta.ino() || verified.dev() != meta.dev() || verified.nlink() != 1 {
            return Err(DENIED);
        }
        let text = String::from_utf8(bytes).map_err(|_| "NOT_TEXT")?;
        if text.starts_with("%PDF-")
            || text
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t' | '\u{c}'))
        {
            return Err("NOT_TEXT");
        }
        Ok(text)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    #[test]
    fn subdirectory_cleanup_only_accepts_a_confirmed_missing_entry() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().join("root");
        std::fs::create_dir_all(base.join("excluded")).unwrap();
        std::fs::create_dir_all(base.join("live")).unwrap();
        symlink(base.join("live"), base.join("link")).unwrap();
        let root = Folder::bind(&base, "资料", vec!["excluded".into()]).unwrap();
        let missing = |path: &str| {
            root.scoped(Some(Directory {
                path: path.into(),
                identity: root.directory(path).map(|(_, id)| id).unwrap_or_default(),
            }))
            .missing_subdirectory()
        };
        for path in ["", "live", "excluded/gone", "link/gone", "../gone", "/gone"] {
            assert!(!missing(path), "{path}");
        }
        assert!(missing("live/gone"));
        assert!(missing("gone/child"));
        std::fs::rename(&base, temp.path().join("moved")).unwrap();
        assert!(!missing("live/gone"));
    }

    #[test]
    fn same_name_replacements_do_not_inherit_grants() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("test");
        let child = path.join("child");
        std::fs::create_dir_all(&child).unwrap();
        let root = Folder::bind(&path, "test", vec![]).unwrap();
        let selected = root.scoped(Some(Directory {
            path: "child".into(),
            identity: root.directory("child").unwrap().1,
        }));
        assert!(!selected.missing_subdirectory());
        std::fs::rename(&child, path.join("old-child")).unwrap();
        std::fs::create_dir(&child).unwrap();
        assert!(selected.missing_subdirectory());
        std::fs::remove_dir(&child).unwrap();
        std::fs::write(&child, "").unwrap();
        assert!(selected.missing_subdirectory());
        assert!(!root.grant_invalidated());
        std::fs::rename(&path, temp.path().join("old-test")).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert!(root.grant_invalidated());
        assert_eq!(root.base().unwrap_err(), "ROOT_CHANGED");
        std::fs::remove_dir(&path).unwrap();
        std::fs::write(&path, "").unwrap();
        assert!(root.grant_invalidated());
    }

    #[test]
    fn missing_home_entry_after_device_renumbering() {
        let home = std::env::home_dir().unwrap();
        let mut folder = Folder::bind(&home, "home", vec![]).unwrap();
        if folder.data_volume != Some(true) || !home.starts_with("/Users") {
            return;
        }
        let dev = folder.dev;
        folder.dev ^= 1;
        assert_eq!(folder.base().unwrap_err(), "ROOT_CHANGED");
        assert!(folder.grant_invalidated());
        folder.data_volume = None;
        assert!(folder.grant_invalidated());
        folder.data_volume = Some(false);
        assert!(!folder.grant_invalidated());
        folder.data_volume = Some(true);
        folder.path.push(format!("aria-missing-{}", folder.id));
        assert!(folder.grant_invalidated());
        folder.data_volume = None;
        assert!(folder.grant_invalidated());
        folder.data_volume = Some(false);
        assert!(!folder.grant_invalidated());
        folder.dev = dev;
        folder.data_volume = None;
        folder.path = Path::new("/Volumes").join(format!("aria-offline-{}", folder.id));
        assert!(!folder.grant_invalidated());
    }

    #[test]
    fn missing_entry_must_be_on_the_granted_volume() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("project");
        std::fs::create_dir(&path).unwrap();
        let mut folder = Folder::bind(&path, "project", vec![]).unwrap();
        assert!(!folder.grant_invalidated());
        std::fs::remove_dir(&path).unwrap();
        assert!(folder.grant_invalidated());
        // The parent visible after unmount belongs to a different volume.
        folder.data_volume = Some(false);
        folder.dev ^= 1;
        assert!(!folder.grant_invalidated());
    }

    #[test]
    fn multi_directory_reads_are_qualified_and_scan_overlaps_once() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path();
        let root = Folder::bind(base, "文档", vec![]).unwrap();
        let mut folders = vec![];
        for part in ["甲", "乙", "保密"] {
            std::fs::create_dir(base.join(part)).unwrap();
            std::fs::write(base.join(part).join("清单.md"), part).unwrap();
            if part != "保密" {
                folders.push(root.scoped(Some(Directory {
                    path: part.into(),
                    identity: root.directory(part).unwrap().1,
                })));
            }
        }
        let hits = Folder::search_in(&folders, &Filter::default()).unwrap();
        assert_eq!(hits.files.len(), 2);
        for file in hits.files {
            let text = Folder::read_in(&folders, &file.path, true).unwrap();
            assert_eq!(file.path, format!("文档/{text}/清单.md"));
        }
        assert_eq!(
            Folder::read_in(&folders, "清单.md", true).unwrap_err(),
            "AMBIGUOUS_PATH"
        );
        assert!(Folder::read_in(&folders, "文档/甲/../保密/清单.md", true).is_err());
        assert!(Folder::read_in(&folders, "文档/保密/清单.md", true).is_err());
        std::fs::write(base.join("乙/备注.txt"), "进展").unwrap();
        assert_eq!(
            Folder::read_in(&folders, "备注.txt", false).unwrap(),
            "进展"
        );
        let nested = Folder::bind(&base.join("乙"), "另一根", vec![]).unwrap();
        let overlap = [root.clone(), nested.clone(), folders[1].clone()];
        let hits = Folder::find_in(
            &overlap,
            &FileFilter {
                after: None,
                path: None,
                extension: "".into(),
                keyword: "进展".into(),
                mode: Mode::Any,
            },
        )
        .unwrap();
        assert_eq!(hits.files.len(), 1);
        assert_eq!(hits.files[0].path, "另一根/备注.txt");
        let counted = Folder::find_in(
            &overlap,
            &FileFilter {
                after: None,
                path: None,
                extension: String::new(),
                keyword: String::new(),
                mode: Mode::Count,
            },
        )
        .unwrap();
        assert_eq!(counted.count, Some(4));
        assert_eq!(counted.directories, Some(3));
        assert!(!counted.truncated && counted.files.is_empty());
        assert!(!hits.truncated);
        std::fs::rename(base.join("乙"), base.join("移走")).unwrap();
        std::fs::create_dir(base.join("乙")).unwrap();
        assert!(matches!(
            Folder::search_in(&folders, &Filter::default()),
            Err("ROOT_CHANGED")
        ));
        assert_eq!(
            Folder::read_in(&folders, "文档/乙/清单.md", true).unwrap_err(),
            "ROOT_CHANGED"
        );
    }
    #[test]
    fn scoped_metadata_pages_and_stat_are_read_only() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let base = root.join("allowed");
        std::fs::create_dir_all(base.join("src")).unwrap();
        for i in 0..36 {
            std::fs::write(base.join(format!("item{i:02}")), [0xff]).unwrap();
        }
        std::fs::write(base.join("src/data.bin"), [0xff; 91]).unwrap();
        for name in [".hidden", "denied", "unsafe "] {
            std::fs::write(base.join(name), "x").unwrap();
        }
        std::fs::write(root.join("private"), "private").unwrap();
        std::os::unix::fs::symlink(root, base.join("link")).unwrap();
        let f = Folder::bind(root, "授权", vec!["denied".into()]).unwrap();
        let f = f.scoped(Some(Directory {
            path: "allowed".into(),
            identity: f.directory("allowed").unwrap().1,
        }));
        let mut q = FileFilter {
            mode: Mode::List,
            extension: String::new(),
            keyword: String::new(),
            path: Some(String::new()),
            after: None,
        };
        let first = f.find(&q).unwrap();
        assert_eq!(first.files.len(), 32);
        assert_eq!(first.next.as_deref(), Some("item31"));
        q.after = first.next;
        let page = f.find(&q).unwrap();
        assert!(page.next.is_none() && !page.truncated);
        assert_eq!(page.files.len(), 5);
        assert_eq!(page.files[4].kind, Some("directory"));
        q.after = None;
        q.mode = Mode::Stat;
        q.path = Some("src/data.bin".into());
        assert_eq!(f.find(&q).unwrap().files[0].size, Some(91));
        for name in [
            "../private",
            "/private",
            "denied",
            ".hidden",
            "link",
            "link/private",
        ] {
            q.path = Some(name.into());
            assert!(f.find(&q).is_err());
        }
        let other = Folder::bind(&base.join("src"), "其它", vec![]).unwrap();
        let folders = [f, other];
        q.mode = Mode::List;
        q.path = Some("授权/allowed/src".into());
        let page = Folder::find_in(&folders, &q).unwrap();
        assert_eq!(page.files[0].path, "授权/allowed/src/data.bin");
        q.path = Some("src".into());
        assert!(Folder::find_in(&folders, &q).is_err());
        q.mode = Mode::Count;
        q.path = None;
        let result = Folder::find_in(&folders, &q).unwrap();
        assert_eq!(result.count, Some(37));
        assert_eq!(result.directories, Some(1));
    }
    #[test]
    fn count_without_candidates_or_text_is_not_limited_to_search_results() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let folder = Folder::bind(root, "测试", vec!["skip".into()]).unwrap();
        let deep = root.join("a/b/c/d/e/f/g/h/i/j");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(root.join(".hidden"), "").unwrap();
        std::fs::write(root.join("skip"), "").unwrap();
        std::os::unix::fs::symlink(&deep, root.join("link")).unwrap();
        std::fs::write(deep.join("report.PDF"), [255]).unwrap();
        for i in 0..4100 {
            File::create(root.join(format!("{i}.bin"))).unwrap();
        }
        let mut f = FileFilter {
            after: None,
            path: None,
            extension: String::new(),
            keyword: String::new(),
            mode: Mode::Count,
        };
        let result = folder.find(&f).unwrap();
        assert_eq!(result.count, Some(4101));
        assert!(!result.truncated && result.files.is_empty());
        f.extension = "pdf".into();
        assert_eq!(folder.find(&f).unwrap().count, Some(1));
        f.keyword = "secret".into();
        assert!(!f.valid());
    }
    #[test]
    fn scoped_search_and_reads_do_not_cross_siblings_or_replacements() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for name in ["项目", "项目二", "私人", ".隐藏"] {
            std::fs::create_dir(root.join(name)).unwrap();
            std::fs::write(root.join(name).join("清单.md"), name).unwrap();
        }
        symlink(root.join("项目二"), root.join("链接")).unwrap();
        let folder = Folder::bind(root, "文档", vec!["私人".into()]).unwrap();
        assert_eq!(
            folder.browse("", "", false).unwrap()["names"],
            serde_json::json!(["项目", "项目二"])
        );
        for name in [
            "链接",
            "私人",
            "../项目",
            "项目/..",
            "/项目",
            ".隐藏",
            "项目//目录",
        ] {
            assert!(folder.browse(name, "", false).is_err());
        }
        let page = folder.browse("项目", "", false).unwrap();
        let scoped = folder.scoped(Some(Directory {
            path: "项目".into(),
            identity: page["identity"].as_str().unwrap().into(),
        }));
        assert_eq!(scoped.read("清单.md").unwrap(), "项目");
        assert!(scoped.read_text("../项目二/清单.md").is_err());
        assert_eq!(
            scoped.search(&Filter::default()).unwrap().files[0].path,
            "清单.md"
        );
        assert!(scoped
            .find(&FileFilter {
                after: None,
                path: None,
                keyword: "项目二".into(),
                mode: Mode::Any,
                extension: String::new()
            })
            .unwrap()
            .files
            .is_empty());
        std::fs::rename(root.join("项目"), root.join("已移动")).unwrap();
        std::fs::rename(root.join("项目二"), root.join("项目")).unwrap();
        assert_eq!(scoped.read_text("清单.md").unwrap_err(), "ROOT_CHANGED");
        assert!(scoped.search(&Filter::default()).is_err());
    }
    #[test]
    fn discovers_only_allowed_markdown_without_reading_contents() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("周报");
        for name in ["子目录", ".隐藏", "私人"] {
            std::fs::create_dir_all(root.join(name)).unwrap();
            std::fs::write(root.join(name).join("报告.md"), "不应出现在结果里").unwrap();
        }
        let other = temp.path().join("outside.md");
        std::fs::write(&other, "other").unwrap();
        std::fs::hard_link(&other, root.join("hard.md")).unwrap();
        symlink(&other, root.join("soft.md")).unwrap();
        symlink(temp.path(), root.join("outside")).unwrap();
        std::fs::write(root.join("large.md"), vec![1; 65537]).unwrap();
        std::fs::write(root.join("note.txt"), "note").unwrap();
        std::fs::write(root.join(".hidden.md"), "hidden").unwrap();
        let folder = Folder::bind(&root, "工作", vec!["私人".into()]).unwrap();
        let result = folder.search(&Filter::default()).unwrap();
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].path, "子目录/报告.md");
        assert!(!result.truncated);
        assert!(!serde_json::to_string(&result)
            .unwrap()
            .contains("不应出现在结果里"));
        for i in 0..70 {
            std::fs::write(root.join(format!("{i}.md")), "").unwrap();
        }
        let result = folder.search(&Filter::default()).unwrap();
        assert_eq!(result.files.len(), 64);
        assert!(result.truncated);
        std::fs::rename(&root, temp.path().join("旧目录")).unwrap();
        std::fs::create_dir(&root).unwrap();
        assert!(folder.search(&Filter::default()).is_err());
    }
    #[test]
    fn grep_matches_live_text_and_paths_before_limiting_results() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for name in ["资料", "私人", ".隐藏"] {
            std::fs::create_dir(root.join(name)).unwrap();
            std::fs::write(
                root.join(name).join("记录.md"),
                "第 50 周，进展：A.B[1] 顺利发布",
            )
            .unwrap();
        }
        for i in 0..70 {
            std::fs::write(root.join(format!("{i}.md")), "第 5 周，进展：axb1").unwrap();
        }
        std::fs::write(root.join("2026周报.md"), "测试").unwrap();
        std::fs::write(root.join("2026-W50.md"), "记录").unwrap();
        std::fs::write(root.join("2025-W50.md"), "对照").unwrap();
        let folder = Folder::bind(root, "工作", vec!["私人".into()]).unwrap();
        let filter = Filter {
            allow_undated: None,
            keyword: "a.b[1]".into(),
            week: 50,
            year: 0,
        };
        let found = folder.search(&filter).unwrap();
        assert_eq!(found.files.len(), 1);
        assert!(!found.truncated);
        assert_eq!(found.files[0].path, "资料/记录.md");
        assert!(!serde_json::to_string(&found).unwrap().contains("发布"));
        std::fs::write(root.join("资料/记录.md"), "已更新").unwrap();
        assert!(folder.search(&filter).unwrap().files.is_empty());
        let filter = Filter {
            allow_undated: None,
            keyword: String::new(),
            week: 50,
            year: 2026,
        };
        let found = folder.search(&filter).unwrap();
        assert_eq!(found.files.len(), 1);
        assert_eq!(found.files[0].path, "2026-W50.md");
        std::fs::write(root.join("第50周.md"), "无年份").unwrap();
        std::fs::write(root.join("历史.md"), "2024年第50周").unwrap();
        assert_eq!(folder.search(&filter).unwrap().files.len(), 1);
        let current = folder
            .search(&Filter {
                allow_undated: Some(true),
                ..filter
            })
            .unwrap();
        assert_eq!(current.files.len(), 2);
        assert!(current.files.iter().any(|f| f.path == "第50周.md"));
        assert!(folder
            .search(&Filter {
                week: 26,
                ..Default::default()
            })
            .unwrap()
            .files
            .is_empty());
        assert!(folder
            .search(&Filter {
                keyword: "a\nb".into(),
                ..Default::default()
            })
            .is_err());
    }
    #[test]
    fn file_search_is_not_limited_to_markdown_or_small_text() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("files");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("私人")).unwrap();
        for name in [
            "src/app.ts",
            "config.json",
            "README",
            "私人/secret.txt",
            ".dotfile",
        ] {
            std::fs::write(root.join(name), "标题\nOrder_PAID\n").unwrap();
        }
        std::fs::write(root.join("付款.PDF"), b"%PDF\0order_paid").unwrap();
        std::fs::write(root.join("订单.png"), [0, 255, 6]).unwrap();
        std::fs::write(root.join("service.log"), "x".repeat(70000) + "order_paid").unwrap();
        symlink(root.join("README"), root.join("link.txt")).unwrap();
        let folder = Folder::bind(&root, "文件", vec!["私人".into()]).unwrap();
        let query = |mode, keyword: &str, extension: &str| {
            folder
                .find(&FileFilter {
                    after: None,
                    path: None,
                    mode,
                    keyword: keyword.into(),
                    extension: extension.into(),
                })
                .unwrap()
        };
        let all = query(Mode::Name, "", "");
        assert_eq!(all.files.len(), 6);
        assert!(!all.truncated);
        assert_eq!(query(Mode::Name, "", "pdf").files[0].path, "付款.PDF");
        assert_eq!(query(Mode::Name, "订单", "").files[0].path, "订单.png");
        assert!(query(Mode::Name, "order_paid", "").files.is_empty());
        let hits = query(Mode::Any, "order_paid", "");
        assert_eq!(hits.files.len(), 4);
        assert!(hits
            .files
            .iter()
            .any(|f| f.path == "service.log" && f.size.unwrap() > 65536));
        assert!(hits
            .files
            .iter()
            .any(|f| f.path == "src/app.ts" && f.line == Some(2)));
        assert_eq!(query(Mode::Any, "order_paid", "json").files.len(), 1);
        assert!(!serde_json::to_string(&hits).unwrap().contains("Order_PAID"));
        assert_eq!(folder.read_text("README").unwrap(), "标题\nOrder_PAID\n");
        assert_eq!(folder.read_text("付款.PDF"), Err("NOT_TEXT"));
        assert_eq!(
            folder.read_text("service.log").unwrap(),
            "x".repeat(70000) + "order_paid"
        );
        for path in [
            "link.txt",
            "../other.txt",
            "私人/secret.txt",
            ".dotfile",
            "src//app.ts",
        ] {
            assert!(folder.read_text(path).is_err());
        }
    }
    #[test]
    fn only_selected_markdown() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("报告");
        std::fs::create_dir_all(root.join("2026")).unwrap();
        std::fs::create_dir(root.join("私人")).unwrap();
        let other = temp.path().join("outside.md");
        std::fs::write(&other, "outside").unwrap();
        std::fs::write(root.join("2026/第 50 周.md"), "完成里程碑").unwrap();
        std::fs::write(root.join("私人/个人.md"), "private").unwrap();
        std::fs::write(root.join("large.md"), vec![65; 65537]).unwrap();
        std::fs::write(root.join("bad.md"), [255]).unwrap();
        std::fs::write(root.join("not.txt"), "text").unwrap();
        std::fs::hard_link(&other, root.join("hard.md")).unwrap();
        symlink(&other, root.join("link.md")).unwrap();
        symlink(temp.path(), root.join("escape")).unwrap();
        let binding = Folder::bind(&root, "周报", vec!["私人".to_owned()]).unwrap();
        assert_eq!(binding.read("2026/第 50 周.md").unwrap(), "完成里程碑");
        for file in [
            "../outside.md",
            "link.md",
            "hard.md",
            "escape/outside.md",
            "/etc/test.md",
            "私人/个人.md",
            "large.md",
            "bad.md",
            "not.txt",
            "2026//第 50 周.md",
            ".hidden.md",
            "C:\\test.md",
        ] {
            assert!(binding.read(file).is_err(), "{file}");
        }
        std::fs::rename(&root, temp.path().join("old")).unwrap();
        std::fs::create_dir_all(root.join("2026")).unwrap();
        std::fs::write(root.join("2026/第 50 周.md"), "replaced").unwrap();
        assert!(binding.read("2026/第 50 周.md").is_err());
    }
}
