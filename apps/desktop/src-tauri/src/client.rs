use crate::{
    connection::Connection,
    folder::Folder,
    protocol::{hash, Call, Policy, QueryFilter},
    store::{Config, Result, Store},
};
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{json, Value};
use std::{
    sync::{Arc, Mutex, MutexGuard},
    thread,
    time::{Duration, Instant},
};
#[cfg(test)]
#[path = "test_loopback.rs"]
mod test_loopback;

trait Transport {
    // No frame is available yet. Let the caller service native prompts.
    fn receive(&mut self, timeout: Duration) -> Result<Option<String>>;
    fn write(&mut self, frame: Value) -> Result<()>;
}

pub struct Pipe {
    pub input: std::sync::mpsc::Receiver<String>,
    pub output: Box<dyn Fn(String) -> Result<()> + Send>,
}
impl Transport for Pipe {
    fn receive(&mut self, timeout: Duration) -> Result<Option<String>> {
        match self.input.recv_timeout(timeout) {
            Ok(data) => Ok(Some(data)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => Ok(None),
            Err(_) => Err(OFFLINE),
        }
    }
    fn write(&mut self, frame: Value) -> Result<()> {
        (self.output)(frame.to_string())
    }
}

const SYNCING: &str = "正在同步目录";
const CHANGED: &str = "设置已更新";
const OFFLINE: &str = "连接中断，正在重连";
const INVALID: &str = "设备协议校验失败";
pub struct Local {
    store: Store,
    config: Config,
    generation: u64,
    status: &'static str,
    connection: Connection,
    key: SigningKey,
}
pub type Shared = Arc<Mutex<Local>>;
pub fn lock(s: &Shared) -> Result<MutexGuard<'_, Local>> {
    s.lock().map_err(|_| "客户端状态不可用")
}
impl Local {
    pub(crate) fn project_folder(&self, target: &Value) -> Result<Folder> {
        let id = target["rootId"].as_str().ok_or("ROOT_CHANGED")?;
        let scope = crate::folder::Directory {
            path: target["path"].as_str().ok_or("ROOT_CHANGED")?.into(),
            identity: target["identity"].as_str().ok_or("ROOT_CHANGED")?.into(),
        };
        Ok(self.config.root(id)?.scoped(Some(scope)))
    }
    pub fn new(store: Store, seed: [u8; 32]) -> Result<Shared> {
        let config = store.load()?;
        let mut connection = Connection::default();
        connection.connecting("正在连接本机助手");
        let mut local = Self {
            config,
            store,
            generation: 0,
            status: "正在连接本机助手",
            connection,
            key: SigningKey::from_bytes(&seed),
        };
        let missing = invalid_root_ids(local.config.roots());
        local.remove_folders(&missing)?;
        Ok(Arc::new(Mutex::new(local)))
    }
    pub fn model_origins(&self) -> &std::collections::BTreeSet<String> {
        &self.config.model_origins
    }
    pub fn set_model_origin(&mut self, origin: &str, allowed: bool) -> Result<()> {
        let mut next = self.config.clone();
        if allowed {
            next.model_origins.insert(origin.to_owned());
        } else {
            next.model_origins.remove(origin);
        }
        // A local model decision must not reconnect the device or invalidate tool grants.
        self.store.save(&next)?;
        self.config = next;
        Ok(())
    }
    pub fn syncing_folders(&self) -> bool {
        self.status == SYNCING
    }
    pub fn local_state(&self) -> Value {
        let fingerprint = hash(self.key.verifying_key().as_bytes());
        json!({
            "local":true,"modelOrigins": self.model_origins(),"version": env!("CARGO_PKG_VERSION"),
            "status": self.status, "connection": self.connection,
            "fingerprint": &fingerprint[..32], "name": self.config.name,
            "alias": self.config.folder.as_ref().map(|f| &f.alias),
            "folders": self.config.roots().map(|f| json!({"id":f.id,"alias":f.alias,"bound":self.connection.bound(&f.id)})).collect::<Vec<_>>(),
            "deviceId": self.config.device,
            "revision": self.config.revision,
        })
    }
    pub fn add_folder(&mut self, folder: Folder) -> Result<()> {
        if self.config.device.is_none() {
            return Err("本机工具尚未就绪");
        }
        if self.config.roots().any(|f| f.same_root(&folder)) {
            return Err("该目录已添加");
        }
        if self.config.roots().any(|f| f.alias == folder.alias) {
            return Err("请使用不同的目录别名");
        }
        if self.config.roots().count() >= 16 {
            return Err("最多添加 16 个目录");
        }
        let mut config = self.config.clone();
        if config.folder.is_none() && config.additional.is_empty() {
            config.folder = Some(folder);
        } else {
            config.additional.push(folder);
        }
        self.replace(config)
    }
    // A system selection only registers a candidate. Re-selecting an existing
    // folder preserves its original alias, exclusions and stable root ID.
    fn register_choice(&mut self, path: &std::path::Path) -> Result<String> {
        let mut folder = Folder::bind(path, "文件目录", vec![])?;
        if let Some(existing) = self.config.roots().find(|f| f.same_root(&folder)) {
            return Ok(existing.id.clone());
        }
        if self.config.roots().count() >= 16 {
            return Err("DIRECTORY_LIMIT");
        }
        let base = path
            .file_name()
            .and_then(|s| s.to_str())
            .map(str::trim)
            .filter(|s| {
                !s.is_empty()
                    && s.len() <= 88
                    && !s.starts_with('.')
                    && s.chars()
                        .all(|c| c.is_alphanumeric() || " ._-()（）".contains(c))
            })
            .unwrap_or("文件目录");
        folder.alias = base.to_string();
        let mut n = 2;
        while self.config.roots().any(|f| f.alias == folder.alias) {
            folder.alias = format!("{base} ({n})");
            n += 1;
        }
        let id = folder.id.clone();
        self.add_folder(folder)?;
        Ok(id)
    }
    pub fn folder_alias(&self, id: &str) -> Result<String> {
        self.config
            .root(id)
            .map(|f| f.alias.clone())
            .map_err(|_| "ROOT_CHANGED")
    }
    pub fn remove_folder(&mut self, id: &str) -> Result<()> {
        self.config.root(id)?;
        self.remove_folders(&[id.to_owned()])
    }
    fn remove_folders(&mut self, ids: &[String]) -> Result<()> {
        if !self.config.roots().any(|f| ids.contains(&f.id)) {
            return Ok(());
        }
        let mut config = self.config.clone();
        // 不把其它授权目录提升为旧会话的默认目录。
        config.folder = config.folder.filter(|f| !ids.contains(&f.id));
        config.additional.retain(|f| !ids.contains(&f.id));
        self.replace(config)
    }
    fn replace(&mut self, config: Config) -> Result<()> {
        self.store.save(&config)?;
        self.store.pending(0)?;
        self.config = config;
        self.status = SYNCING;
        self.connection.connecting(SYNCING);
        self.generation += 1;
        Ok(())
    }
}
fn invalid_root_ids<'a>(roots: impl Iterator<Item = &'a Folder>) -> Vec<String> {
    roots
        .filter(|f| f.grant_invalidated())
        .map(|f| f.id.clone())
        .collect()
}

// Never hold the device mutex while opening possibly slow volume paths.
// Reconcile by grant ID so a concurrent re-authorization is preserved.
pub async fn refresh_folders(state: &Shared) -> Result<()> {
    let roots = lock(state)?.config.roots().cloned().collect::<Vec<_>>();
    if roots.is_empty() {
        return Ok(());
    }
    let missing = tokio::task::spawn_blocking(move || invalid_root_ids(roots.iter()))
        .await
        .map_err(|_| OFFLINE)?;
    lock(state)?.remove_folders(&missing)
}

fn send(ws: &mut impl Transport, v: Value) -> Result<()> {
    ws.write(v)
}
fn get(state: &Shared, generation: u64) -> Result<MutexGuard<'_, Local>> {
    let current = lock(state)?;
    if current.generation != generation {
        return Err(CHANGED);
    }
    Ok(current)
}
fn calendar_result(state: &Shared, generation: u64, p: &Policy, m: &Value) -> Result<Value> {
    let s = get(state, generation)?;
    crate::calendar::handle(
        &s.store,
        p,
        s.config.calendar.as_ref(),
        m.clone(),
        crate::calendar::native,
    )
}

struct DirectoryPrompt {
    request_id: String,
    revision: u32,
    started: Instant,
    response: std::sync::mpsc::Receiver<Option<std::path::PathBuf>>,
}

#[cfg(not(test))]
fn pick_folder() -> Option<std::path::PathBuf> {
    rfd::FileDialog::new()
        .set_title("添加到本机目录列表。请回到会话确认读取范围")
        .pick_folder()
}
#[cfg(test)]
fn pick_folder() -> Option<std::path::PathBuf> {
    std::env::var_os("ARIA_TEST_PICK").map(Into::into)
}
impl DirectoryPrompt {
    fn start(request_id: String, revision: u32) -> Option<Self> {
        use std::sync::atomic::{AtomicBool, Ordering};
        static OPEN: AtomicBool = AtomicBool::new(false);
        if OPEN.swap(true, Ordering::AcqRel) {
            return None;
        }
        let (tx, response) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let path = std::panic::catch_unwind(pick_folder).unwrap_or(None);
            OPEN.store(false, Ordering::Release);
            let _ = tx.send(path);
        });
        Some(Self {
            request_id,
            revision,
            started: Instant::now(),
            response,
        })
    }
    fn poll(
        &self,
        state: &Shared,
        generation: u64,
        p: &Policy,
        ws: &mut impl Transport,
    ) -> Result<bool> {
        if p.revision != self.revision || self.started.elapsed() >= Duration::from_secs(119) {
            return Ok(true);
        }
        let path = match self.response.try_recv() {
            Ok(path) => path,
            Err(std::sync::mpsc::TryRecvError::Empty) => return Ok(false),
            Err(_) => None,
        };
        let result = match path {
            None => Err("CANCELLED"),
            Some(path) => get(state, generation)?.register_choice(&path),
        };
        // Saving a new candidate advances generation. Send just its ID, then
        // reconnect with the normal signed hello before any browsing can occur.
        let (code, root) = match result {
            Ok(id) => ("OK", Some(id)),
            Err("CANCELLED") => ("CANCELLED", None),
            Err("DIRECTORY_LIMIT") => ("DIRECTORY_LIMIT", None),
            Err(_) => ("DIRECTORY_PICK_FAILED", None),
        };
        send(
            ws,
            json!({"type":"directoryPicked","requestId":self.request_id,"revision":self.revision,"deviceId":p.device_id,"code":code,"rootId":root}),
        )?;
        Ok(true)
    }
}

pub fn run_private(state: Shared, mut open: impl FnMut() -> Option<Pipe>) {
    loop {
        let generation = match lock(&state) {
            Ok(mut s) => {
                s.config.name = "本机 Mac".into();
                s.generation
            }
            Err(_) => return,
        };
        let Some(pipe) = open() else { return };
        if let Err(reason) = serve(&state, generation, pipe) {
            if let Ok(mut s) = get(&state, generation) {
                s.status = reason;
                s.connection.offline(reason);
            }
        }
        thread::sleep(Duration::from_millis(120))
    }
}
fn file_result(call: &Call, folders: Vec<Folder>) -> Result<Value> {
    let mut out = call.reference("result");
    let data = match (&call.filter, call.tool.as_str()) {
        (Some(QueryFilter::Reports(filter)), "reports.search") => {
            Folder::search_in(&folders, filter).map(|v| json!(v))
        }
        (Some(QueryFilter::Files(filter)), "files.search") => {
            Folder::find_in(&folders, filter).map(|v| json!(v))
        }
        (None, "files.write") => Folder::write_in(
            &folders,
            &call.relative_path,
            call.write.as_ref().ok_or(INVALID)?,
        ),
        (None, "files.read" | "reports.read") => {
            Folder::read_in(&folders, &call.relative_path, call.tool == "reports.read")
                .map(|text| json!({"text":text}))
        }
        _ => Err(INVALID),
    };
    match data {
        Ok(fields) => {
            out["code"] = json!("OK");
            for (name, value) in fields.as_object().ok_or(INVALID)? {
                out[name] = value.clone();
            }
        }
        Err(code) => out["code"] = json!(code),
    }
    if let Some(scope) = call.scope_digest() {
        out["scopeDigest"] = if call.additional.is_empty() {
            json!(scope)
        } else {
            let mut keys = call.extra_digests();
            keys.push(scope);
            json!(keys)
        };
    }

    Ok(out)
}

fn send_receipt(
    state: &Shared,
    generation: u64,
    ws: &mut impl Transport,
    mut result: Value,
) -> Result<()> {
    result.as_object_mut().ok_or(INVALID)?.remove("scopeDigest");
    drop(get(state, generation)?);
    send_result(ws, result)
}

// Keep every UTF-8 fragment inside the existing wire envelope, even with JSON escaping.
// The durable receipt stays whole. A resumed call starts again at byte zero.
fn send_result(ws: &mut impl Transport, mut result: Value) -> Result<()> {
    const CHUNK: usize = 64 * 1024;
    if result["text"].as_str().is_some_and(|s| s.len() > CHUNK) {
        let Value::String(text) = result["text"].take() else {
            return Err(INVALID);
        };
        let mut start = 0;
        while start < text.len() {
            let mut end = (start + CHUNK).min(text.len());
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            result["offset"] = json!(start);
            result["type"] = json!(if end == text.len() {
                "result"
            } else {
                "fileChunk"
            });
            result["text"] = json!(&text[start..end]);
            ws.write(result.clone())?;
            start = end;
        }
        return Ok(());
    }
    send(ws, result)
}

type FileRead = thread::JoinHandle<Result<(Call, Value)>>;

fn finish_read(
    state: &Shared,
    generation: u64,
    ws: &mut impl Transport,
    read: FileRead,
) -> Result<()> {
    let (call, result) = read.join().map_err(|_| OFFLINE)??;
    get(state, generation)?.store.complete(&call, &result)?;
    send_receipt(state, generation, ws, result)
}

fn serve(state: &Shared, generation: u64, mut ws: impl Transport) -> Result<()> {
    let mut policy: Option<Policy> = None;
    let mut authenticated = false;
    // Only validated probes may wait for EventKit. Keep processing pings and
    // policy updates, and recheck all permissions before resuming a probe.
    let mut picker: Option<DirectoryPrompt> = None;
    let mut prompts = Vec::<Value>::new();
    let mut next_check = Instant::now();
    let mut reads: Vec<FileRead> = Vec::new();
    loop {
        drop(get(state, generation)?);
        if let Some(prompt) = &picker {
            if prompt.poll(state, generation, policy.as_ref().ok_or(INVALID)?, &mut ws)? {
                picker = None;
                continue;
            }
        }
        if !prompts.is_empty() && Instant::now() >= next_check {
            let p = policy.as_ref().ok_or(INVALID)?;
            for m in std::mem::take(&mut prompts) {
                let result = calendar_result(state, generation, p, &m)?;
                if result["code"] == "ACCESS_PENDING" {
                    prompts.push(m)
                } else {
                    send(&mut ws, result)?;
                }
            }
            next_check = Instant::now() + Duration::from_millis(300);
        }
        while let Some(i) = reads.iter().position(|read| read.is_finished()) {
            finish_read(state, generation, &mut ws, reads.swap_remove(i))?;
        }
        if reads.len() >= 4 {
            finish_read(state, generation, &mut ws, reads.remove(0))?;
        }
        let timeout = Duration::from_millis(if reads.is_empty() { 400 } else { 10 });
        let Some(raw) = ws.receive(timeout)? else {
            continue;
        };
        get(state, generation)?.connection.received();
        let m: Value = serde_json::from_str(&raw).map_err(|_| INVALID)?;
        let kind = m["type"].as_str().ok_or(INVALID)?;
        // Preserve wire order across policy updates, acknowledgements and writes.
        if kind != "read" {
            for read in reads.drain(..) {
                finish_read(state, generation, &mut ws, read)?;
            }
        }
        match kind {
            "challenge" if !authenticated => {
                let nonce = m["nonce"]
                    .as_str()
                    .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                    .ok_or(INVALID)?;
                let hello = {
                    let s = get(state, generation)?;
                    let sig = s.key.sign(format!("aria-v1|{nonce}").as_bytes());
                    let root = s
                        .config
                        .folder
                        .as_ref()
                        .map(|f| json!({"id":f.id,"alias":f.alias}));
                    json!({"type":"hello","name":s.config.name,"publicKey":hex::encode(s.key.verifying_key().as_bytes()),"signature":hex::encode(sig.to_bytes()),"root":root,"directoryVersion":"1.0.0","conversationDirectoryVersion":"1.0.0","multipleDirectoryVersion":"1.0.0","additional":s.config.additional.iter().map(|f|json!({"id":f.id,"alias":f.alias})).collect::<Vec<_>>(),"tool":"reports.read","version":"1.0.0","searchVersion":"1.0.0","filesVersion":"1.0.0","fileCountVersion":"1.0.0","fileWriteVersion":"1.0.0","fileMetadataVersion":"1.0.0","calendarVersion":"1.0.0","systemCalendar":true,"calendar":s.config.calendar.as_ref().map(|c|json!({"alias":c.alias,"id":c.id}))})
                };
                send(&mut ws, hello)?;
                authenticated = true;
            }
            "policy" if authenticated => {
                let p: Policy = serde_json::from_value(m).map_err(|_| INVALID)?;
                let pending = {
                    let mut s = get(state, generation)?;
                    if p.kind != "policy"
                        || p.device_id.is_empty()
                        || p.revision == 0
                        || p.revision < s.config.revision
                        || s.config
                            .device
                            .as_ref()
                            .is_some_and(|id| id != &p.device_id)
                        || p.calendar_id.as_ref().is_some_and(|id| {
                            id != crate::calendar::SYSTEM_CALENDAR
                                && s.config.calendar.as_ref().map(|c| &c.id) != Some(id)
                        })
                        || p.root_ids.iter().any(|id| s.config.root(id).is_err())
                        || p.selectable_root_ids
                            .as_ref()
                            .is_some_and(|ids| ids.iter().any(|id| s.config.root(id).is_err()))
                        || p.root_id
                            .as_ref()
                            .is_some_and(|id| s.config.folder.as_ref().map(|f| &f.id) != Some(id))
                    {
                        return Err(INVALID);
                    }
                    let config = Config {
                        device: Some(p.device_id.clone()),
                        revision: p.revision,
                        ..s.config.clone()
                    };
                    s.store.save(&config)?;
                    s.config = config;
                    s.store.pending(p.revision)?
                };
                send(
                    &mut ws,
                    json!({"type":"synced","syncId":p.sync_id,"revision":p.revision}),
                )?;
                for (id, attempt) in pending {
                    send(
                        &mut ws,
                        json!({"type":"pendingReceipt","callId":id,"attempt":attempt,"revision":p.revision,"deviceId":p.device_id}),
                    )?;
                }
                let mut s = get(state, generation)?;
                s.connection.synced(&p);
                s.status = "已连接";
                policy = Some(p);
            }
            "calendar" => {
                #[cfg(test)]
                let drop_after_save = m["mode"] == "create"
                    && std::env::var("ARIA_TEST_CALENDAR").as_deref() == Ok("lost");
                let p = policy.as_ref().ok_or(INVALID)?;
                let result = calendar_result(state, generation, p, &m)?;
                if result["code"] == "ACCESS_PENDING" {
                    if prompts.len() >= 16 {
                        return Err(INVALID);
                    }
                    prompts.push(m);
                    continue;
                }
                #[cfg(test)]
                if drop_after_save && result["code"] == "OK" {
                    return Err(OFFLINE);
                }
                send(&mut ws, result)?;
            }
            "directoryScopes" => {
                let p = policy.as_mut().ok_or(INVALID)?;
                let scopes = m["scopes"].as_array().ok_or(INVALID)?;
                if m["revision"] != p.revision
                    || m["deviceId"] != p.device_id
                    || p.selectable_root_ids.is_none()
                    || scopes.len() > 1000
                {
                    return Err(INVALID);
                }
                if m["reset"].as_bool().ok_or(INVALID)? {
                    p.directory_scopes.clear();
                }
                for item in scopes {
                    let key = item
                        .as_str()
                        .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                        .ok_or(INVALID)?;
                    p.directory_scopes.insert(key.to_owned());
                }
            }
            "chooseDirectory" => {
                let p = policy.as_ref().ok_or(INVALID)?;
                let id = m["requestId"].as_str().ok_or(INVALID)?;
                if m["revision"] != p.revision
                    || m["deviceId"] != p.device_id
                    || p.selectable_root_ids.is_none()
                    || !(p.file_read || p.file_search || p.report_read == Some(true))
                    || id.len() != 36
                {
                    return Err(INVALID);
                }
                if picker.is_none() {
                    picker = DirectoryPrompt::start(id.to_string(), p.revision);
                    if picker.is_some() {
                        continue;
                    }
                }
                send(
                    &mut ws,
                    json!({"type":"directoryPicked","requestId":id,"deviceId":p.device_id,"revision":p.revision,"code":"BUSY"}),
                )?;
            }
            "directories" => {
                let p = policy.as_ref().ok_or(INVALID)?;
                let root_id = m["rootId"].as_str().ok_or(INVALID)?;
                let request_id = m["requestId"].as_str().ok_or(INVALID)?;
                let path = m["path"].as_str().ok_or(INVALID)?;
                let after = m["after"].as_str().ok_or(INVALID)?;
                let verify = m["verify"].as_bool().ok_or(INVALID)?;
                let result = if m["revision"] == p.revision
                    && m["deviceId"] == p.device_id
                    && (p.bound(root_id) || (m["forConversation"] == true && p.selectable(root_id)))
                    && (p.file_read || p.file_search || p.report_read == Some(true))
                {
                    get(state, generation)?
                        .config
                        .root(root_id)?
                        .browse(path, after, verify)
                } else {
                    Err("PERMISSION_DENIED")
                };
                drop(get(state, generation)?);
                let (code, page) = match result {
                    Ok(page) => ("OK", page),
                    Err(code) => (code, Value::Null),
                };
                send(
                    &mut ws,
                    json!({"type":"directories","requestId":request_id,"revision":p.revision,"deviceId":p.device_id,"code":code,"page":page}),
                )?;
            }
            "read" | "write" => {
                let p = policy.as_ref().ok_or(INVALID)?;
                let call: Call = serde_json::from_value(m).map_err(|_| INVALID)?;
                let fresh = {
                    let s = get(state, generation)?;
                    if !call.allowed(p, s.config.root(&call.root_id)?) {
                        return Err(INVALID);
                    }
                    s.store.begin(&call)?
                };
                send(&mut ws, call.reference("accepted"))?;
                if !fresh {
                    let mut result = get(state, generation)?
                        .store
                        .receipt(&call.call_id, call.attempt)
                        .unwrap_or_else(|_| {
                            let mut out = call.reference("result");
                            out["code"] = json!("INTERRUPTED");
                            out
                        });
                    result.as_object_mut().ok_or(INVALID)?.remove("scopeDigest");
                    send(&mut ws, result)?;
                    continue;
                }
                let s = get(state, generation)?;
                let folder = s.config.root(&call.root_id)?;
                if !call.allowed(p, folder) {
                    return Err(CHANGED);
                }
                let mut folders = vec![folder.scoped(call.directory.clone())];
                for d in &call.additional {
                    folders.push(s.config.root(&d.root_id)?.scoped(Some(
                        crate::folder::Directory {
                            path: d.path.clone(),
                            identity: d.identity.clone(),
                        },
                    )));
                }
                if call.write.is_some() {
                    // A write still holds the configuration lock through receipt persistence.
                    let result = file_result(&call, folders)?;
                    s.store.complete(&call, &result)?;
                    drop(s);
                    send_receipt(state, generation, &mut ws, result)?;
                } else {
                    drop(s);
                    reads.push(
                        thread::Builder::new()
                            .spawn(move || {
                                let result = file_result(&call, folders)?;
                                Ok((call, result))
                            })
                            .map_err(|_| OFFLINE)?,
                    );
                }
            }
            "ack" | "discard" | "resume" => {
                let p = policy.as_ref().ok_or(INVALID)?;
                let id = m["callId"].as_str().ok_or(INVALID)?;
                let attempt = m["attempt"]
                    .as_u64()
                    .and_then(|n| u8::try_from(n).ok())
                    .ok_or(INVALID)?;
                if kind == "resume" {
                    let mut receipt = get(state, generation)?.store.receipt(id, attempt)?;
                    let valid = match receipt
                        .as_object_mut()
                        .ok_or(INVALID)?
                        .remove("scopeDigest")
                    {
                        Some(Value::Array(keys)) => {
                            !keys.is_empty()
                                && keys.iter().all(|key| {
                                    key.as_str().is_some_and(|k| p.directory_scopes.contains(k))
                                })
                        }
                        Some(key) => key.as_str().is_some_and(|k| p.directory_scopes.contains(k)),
                        None => p.root_id.is_some() || !p.root_ids.is_empty(),
                    };
                    if receipt["revision"] != p.revision
                        || receipt["deviceId"] != p.device_id
                        || !valid
                    {
                        return Err(INVALID);
                    }
                    send_result(&mut ws, receipt)?;
                } else {
                    get(state, generation)?.store.ack(id, attempt)?
                }
            }
            _ => return Err(INVALID),
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_status_cannot_expose_a_legacy_web_destination() {
        let key = [7; 32];
        let store = Store::open(std::path::Path::new(":memory:"), key).unwrap();
        let legacy = "wss://old.invalid/api/device";
        store
            .save(&Config {
                url: legacy.to_string(),
                device: Some("local".into()),
                ..Default::default()
            })
            .unwrap();
        let local = Local::new(store, key).unwrap();
        let s = lock(&local).unwrap();
        let view = s.local_state();
        assert_eq!(view["local"], true);
        for field in ["paired", "sharing", "url"] {
            assert!(view.get(field).is_none(), "{field}");
        }
        assert!(!view.to_string().contains(legacy));
        assert_eq!(s.store.load().unwrap().url, legacy);
    }

    #[test]
    fn legacy_pairing_events_cannot_clear_local_grants() {
        let key = [7; 32];
        let local = Local::new(
            Store::open(std::path::Path::new(":memory:"), key).unwrap(),
            key,
        )
        .unwrap();
        let origin = "https://model.test";
        lock(&local)
            .unwrap()
            .set_model_origin(origin, true)
            .unwrap();
        for kind in ["pending", "unpaired", "revoked"] {
            let (tx, input) = std::sync::mpsc::channel();
            tx.send(json!({"type": "challenge", "nonce": "a".repeat(64)}).to_string())
                .unwrap();
            tx.send(json!({"type": kind}).to_string()).unwrap();
            drop(tx);
            let pipe = Pipe {
                input,
                output: Box::new(|response| {
                    let hello: Value = serde_json::from_str(&response).unwrap();
                    assert_eq!(hello["type"], "hello");
                    assert!(hello.get("code").is_none());
                    Ok(())
                }),
            };
            assert_eq!(serve(&local, 0, pipe), Err(INVALID));
            assert!(lock(&local).unwrap().model_origins().contains(origin));
        }
    }

    #[test]
    fn stale_local_identity_is_removed_from_storage_even_when_the_directory_exists() {
        let dir = tempfile::tempdir().unwrap();
        let key = [4; 32];
        let store = Store::open(&dir.path().join("config.db"), key).unwrap();
        let home = std::env::home_dir().unwrap();
        let mut saved = json!(Folder::bind(&home, "test", vec![]).unwrap());
        if saved["data_volume"] != true || !home.starts_with("/Users") {
            return;
        }
        saved.as_object_mut().unwrap().remove("data_volume");
        saved["dev"] = json!(saved["dev"].as_u64().unwrap() ^ 1);
        store
            .save(&Config {
                folder: Some(serde_json::from_value(saved).unwrap()),
                ..Default::default()
            })
            .unwrap();
        let local = Local::new(store, key).unwrap();
        let state = lock(&local).unwrap();
        assert!(state.store.load().unwrap().folder.is_none());
        assert_eq!(state.local_state()["folders"], json!([]));
        assert!(home.is_dir());
    }

    #[test]
    fn prune_missing_roots_once_without_promoting_or_rebinding() {
        let dir = tempfile::tempdir().unwrap();
        let key = [3; 32];
        let store = Store::open(&dir.path().join("config.db"), key).unwrap();
        let bind = |name: &str| {
            let path = dir.path().join(name);
            std::fs::create_dir_all(&path).unwrap();
            Folder::bind(&path, name, vec![]).unwrap()
        };
        let first = bind("first");
        let nested_path = dir.path().join("parent/child");
        std::fs::create_dir_all(&nested_path).unwrap();
        let nested = Folder::bind(&nested_path, "nested", vec![]).unwrap();
        let keep = bind("keep");
        let replaced = bind("replaced");
        store
            .save(&Config {
                device: Some("device".into()),
                folder: Some(first.clone()),
                additional: vec![nested, keep.clone(), replaced.clone()],
                ..Default::default()
            })
            .unwrap();
        std::fs::remove_dir(dir.path().join("first")).unwrap();
        std::fs::remove_dir_all(dir.path().join("parent")).unwrap();
        std::fs::rename(dir.path().join("replaced"), dir.path().join("old")).unwrap();
        std::os::unix::fs::symlink(dir.path().join("keep"), dir.path().join("replaced")).unwrap();
        let local = Local::new(store, key).unwrap();
        let mut s = lock(&local).unwrap();
        assert_eq!(s.generation, 1);
        let persisted = s.store.load().unwrap();
        assert!(persisted.folder.is_none());
        assert_eq!(persisted.additional.len(), 2);
        assert_eq!(persisted.additional[0].id, keep.id);
        assert!(persisted
            .root(&replaced.id)
            .unwrap()
            .browse("", "", false)
            .is_err());
        s.remove_folders(&[first.id.clone()]).unwrap();
        assert_eq!(s.generation, 1);
        std::fs::create_dir(dir.path().join("first")).unwrap();
        let new_id = s.register_choice(&dir.path().join("first")).unwrap();
        assert_ne!(new_id, first.id);
        assert_eq!(s.config.root(&new_id).unwrap().alias, "first");
    }

    #[test]
    fn picker_reuses_original_exclusions_and_only_exposes_unique_aliases() {
        let key = [7; 32];
        let local = Local::new(
            Store::open(std::path::Path::new(":memory:"), key).unwrap(),
            key,
        )
        .unwrap();
        let mut s = lock(&local).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("a/资料");
        let second = dir.path().join("b/资料");
        std::fs::create_dir_all(first.join("排除")).unwrap();
        std::fs::create_dir_all(&second).unwrap();
        assert!(s.register_choice(&first).is_err());
        s.config.device = Some("device".to_string());
        let f = Folder::bind(&first, "资料", vec!["排除".to_string()]).unwrap();
        let id = f.id.clone();
        s.add_folder(f).unwrap();
        let generation = s.generation;
        assert_eq!(s.register_choice(&first).unwrap(), id);
        assert_eq!(s.generation, generation);
        assert!(s
            .config
            .root(&id)
            .unwrap()
            .browse("排除", "", false)
            .is_err());
        let other = s.register_choice(&second).unwrap();
        assert_ne!(id, other);
        assert_eq!(s.config.root(&other).unwrap().alias, "资料 (2)");
        assert!(!s
            .local_state()
            .to_string()
            .contains(dir.path().to_str().unwrap()));
        assert!(!s.connection.bound(&other));
    }
    #[test]
    #[ignore = "由 NestJS 联调测试提供临时端口和配对码"]
    fn loopback_device() {
        let url = std::env::var("ARIA_TEST_WS").unwrap();
        assert!(url.starts_with("ws://127.0.0.1:") || url.starts_with("wss://127.0.0.1:"));
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("reports");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("第 50 周.md"), "进展：桌面端已联通\n风险：无").unwrap();
        let search = std::env::var_os("ARIA_TEST_SEARCH").is_some();
        if search {
            std::fs::create_dir(root.join("历史")).unwrap();
            std::fs::write(root.join("历史/清单.csv"), "项目,状态\n配送,全部完成").unwrap();
            std::fs::write(root.join("发票.PDF"), b"%PDF-1.6\0").unwrap();
            std::fs::write(root.join("README"), "项目说明").unwrap();
            std::fs::write(root.join("历史/第 49 周.md"), "进展：已选中上周报告").unwrap();
        }
        let key = rand::random();
        let local = Local::new(Store::open(&dir.path().join("db"), key).unwrap(), key).unwrap();
        lock(&local).unwrap().config.name = "Rust 测试电脑".into();
        let code = std::env::var("ARIA_TEST_CODE").unwrap();
        let runner = local.clone();
        thread::spawn(move || test_loopback::run(runner, url, code));
        let start = Instant::now();
        let mut selected = false;
        loop {
            if start.elapsed() > Duration::from_secs(55) {
                panic!("等待联调超时")
            }
            {
                let mut s = lock(&local).unwrap();
                if std::env::var_os("ARIA_TEST_EMPTY").is_some() {
                    selected = true;
                }
                if !selected && s.config.device.is_some() {
                    s.add_folder(Folder::bind(&root, "测试周报", vec![]).unwrap())
                        .unwrap();
                    if std::env::var_os("ARIA_TEST_DIRECTORIES").is_some() {
                        let other = dir.path().join("other");
                        for (name, content) in [
                            ("资料/甲组", "进展：本组工作已完成"),
                            ("资料/乙组", "进展：其它组不可见"),
                            ("私人", "进展：隔离资料"),
                        ] {
                            std::fs::create_dir_all(other.join(name)).unwrap();
                            std::fs::write(other.join(name).join("清单.md"), content).unwrap();
                        }
                        s.add_folder(
                            Folder::bind(&other, "项目文档", vec!["私人".into()]).unwrap(),
                        )
                        .unwrap();
                    }
                    selected = true;
                }
                if selected
                    && s.store.acknowledged(
                        std::env::var("ARIA_TEST_ACKS")
                            .ok()
                            .and_then(|n| n.parse().ok())
                            .unwrap_or(if search { 2 } else { 1 }),
                    )
                {
                    return;
                }
            }
            thread::sleep(Duration::from_millis(50))
        }
    }
}
