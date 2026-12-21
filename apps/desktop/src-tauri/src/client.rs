use crate::{
    connection::Connection,
    folder::Folder,
    protocol::{endpoint, hash, Call, Policy, QueryFilter},
    store::{Config, Result, Store},
};
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{json, Value};
use std::{
    io::ErrorKind,
    net::{TcpStream, ToSocketAddrs},
    sync::{Arc, Mutex, MutexGuard},
    thread,
    time::{Duration, Instant},
};
use tungstenite::{
    client_tls_with_config, protocol::WebSocketConfig, stream::MaybeTlsStream, Error, Message,
    WebSocket,
};
type NetworkSocket = WebSocket<MaybeTlsStream<TcpStream>>;
pub struct Pipe {
    pub input: std::sync::mpsc::Receiver<String>,
    pub output: Box<dyn Fn(String) -> Result<()> + Send>,
}
enum Socket {
    Network(Box<NetworkSocket>),
    Local(Pipe),
}
impl Socket {
    fn read(&mut self) -> std::result::Result<Message, Error> {
        match self {
            Socket::Network(ws) => ws.read(),
            Socket::Local(pipe) => match pipe.input.recv_timeout(Duration::from_millis(400)) {
                Ok(data) => Ok(Message::text(data)),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    Err(Error::Io(ErrorKind::TimedOut.into()))
                }
                Err(_) => Err(Error::ConnectionClosed),
            },
        }
    }
}

const CHANGED: &str = "设置已更新";
const OFFLINE: &str = "连接中断，正在重连";
const INVALID: &str = "设备协议校验失败";
pub struct Local {
    store: Store,
    config: Config,
    code: Option<String>,
    generation: u64,
    status: &'static str,
    connection: Connection,
    key: SigningKey,
    web_enabled: bool,
    pub on_service_change: Option<Box<dyn Fn(url::Url) + Send>>,
}
pub type Shared = Arc<Mutex<Local>>;
pub fn lock(s: &Shared) -> Result<MutexGuard<'_, Local>> {
    s.lock().map_err(|_| "客户端状态不可用")
}
impl Local {
    pub fn new(store: Store, seed: [u8; 32]) -> Result<Shared> {
        let config = store.load()?;
        let mut connection = Connection::default();
        let status = if config.device.is_some() {
            connection.connecting("正在连接");
            "正在连接"
        } else {
            "未配对"
        };
        Ok(Arc::new(Mutex::new(Self {
            config,
            store,
            code: None,
            generation: 0,
            status,
            connection,
            key: SigningKey::from_bytes(&seed),
            web_enabled: true,
            on_service_change: None,
        })))
    }
    pub fn enable_web(&mut self, enabled: bool) {
        self.web_enabled = enabled;
        self.generation += 1;
        self.connection = Connection::default();
        if !enabled {
            self.code = None;
        }
        self.status = if !enabled {
            "已暂停 Web 工具共享"
        } else if self.config.device.is_some() {
            "正在连接"
        } else {
            "未配对"
        };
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
    pub fn local_state(&self) -> Value {
        let mut info = self.state();
        info["modelOrigins"] = json!(self.model_origins());
        info["local"] = true.into();
        info["url"] = "本机私有进程 · 无需配对".into();
        info["paired"] = true.into();
        info
    }
    pub fn state(&self) -> Value {
        let fingerprint = hash(self.key.verifying_key().as_bytes());
        json!({
            "sharing":self.web_enabled,"version": env!("CARGO_PKG_VERSION"),
            "status": self.status, "connection": self.connection,
            "fingerprint": &fingerprint[..32], "url": self.config.url, "name": self.config.name,
            "alias": self.config.folder.as_ref().map(|f| &f.alias),
            "folders": self.config.roots().map(|f| json!({"id":f.id,"alias":f.alias,"bound":self.connection.bound(&f.id)})).collect::<Vec<_>>(),
            "paired": self.config.device.is_some(), "deviceId": self.config.device,
            "revision": self.config.revision,
        })
    }
    pub fn web_url(&self) -> Result<url::Url> {
        // Only device tools require pairing. A pending pairing must not redirect chat.
        if self.config.device.is_none() {
            return url::Url::parse("http://localhost:3210/").map_err(|_| INVALID);
        }
        let mut url = endpoint(&self.config.url)?;
        let scheme = if url.scheme() == "wss" {
            "https"
        } else {
            // The local web server and passkey origin both require localhost.
            url.set_host(Some("localhost")).map_err(|_| INVALID)?;
            "http"
        };
        url.set_scheme(scheme).map_err(|_| INVALID)?;
        url.set_path("/");
        Ok(url)
    }
    pub fn cancel_pair(&mut self) -> Result<()> {
        if self.config.device.is_some() {
            return Err("配对已完成，请在连接详情中管理。");
        }
        self.reset()
    }
    pub fn pair(&mut self, url: String, name: String, code: String) -> Result<()> {
        endpoint(&url)?;
        if code.len() != 8
            || !code.bytes().all(|c| c.is_ascii_digit())
            || name.trim().is_empty()
            || name.len() > 96
            || name.contains(['/', ':', '\\'])
            || name.chars().any(char::is_control)
        {
            return Err("请检查名称和八位配对码");
        }
        if self.config.device.is_some() {
            return Err("请先断开当前配对");
        }
        self.replace(
            Config {
                url,
                name,
                ..Config::default()
            },
            "正在连接",
        )?;
        self.code = Some(code);
        Ok(())
    }
    pub fn add_folder(&mut self, folder: Folder) -> Result<()> {
        if self.config.device.is_none() {
            return Err("请先配对");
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
        self.replace(config, "正在同步目录")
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
    pub fn remove_folder(&mut self, id: &str) -> Result<()> {
        self.config.root(id)?;
        let mut config = self.config.clone();
        // 不把其它授权目录提升为旧会话的默认目录。
        config.folder = config.folder.filter(|f| f.id != id);
        config.additional.retain(|f| f.id != id);
        self.replace(config, "正在同步目录")
    }
    pub fn reset(&mut self) -> Result<()> {
        self.code = None;
        self.replace(Config::default(), "未配对")
    }
    fn apply_saved_config(&mut self, config: Config) -> Result<()> {
        let changed = self.config.device != config.device;
        self.config = config;
        if changed {
            if let Some(notify) = &self.on_service_change {
                notify(self.web_url()?);
            }
        }
        Ok(())
    }
    fn replace(&mut self, config: Config, status: &'static str) -> Result<()> {
        self.store.save(&config)?;
        self.store.pending(0)?;
        self.apply_saved_config(config)?;
        self.status = status;
        if self.config.url.is_empty() {
            self.connection = Connection::default();
        } else {
            self.connection.connecting(status);
        }
        self.generation += 1;
        Ok(())
    }
}
fn send(ws: &mut Socket, v: Value) -> Result<()> {
    match ws {
        Socket::Network(ws) => ws
            .send(Message::Text(v.to_string().into()))
            .map_err(|_| OFFLINE),
        Socket::Local(pipe) => (pipe.output)(v.to_string()),
    }
}
fn connect(url: &str) -> Result<Socket> {
    let remote = endpoint(url)?;
    let port = remote.port_or_known_default().ok_or(INVALID)?;
    let host = remote.host_str().ok_or(INVALID)?.trim_matches(['[', ']']);
    let tcp = (host, port)
        .to_socket_addrs()
        .map_err(|_| OFFLINE)?
        .filter(|addr| remote.scheme() == "wss" || addr.ip().is_loopback())
        .find_map(|addr| TcpStream::connect_timeout(&addr, Duration::from_secs(5)).ok())
        .ok_or(OFFLINE)?;
    tcp.set_read_timeout(Some(Duration::from_secs(10)))
        .map_err(|_| OFFLINE)?;
    tcp.set_write_timeout(Some(Duration::from_secs(10)))
        .map_err(|_| OFFLINE)?;
    let timeout = tcp.try_clone().map_err(|_| OFFLINE)?;
    let config = WebSocketConfig::default()
        .max_message_size(Some(262144))
        .max_frame_size(Some(262144));
    let (ws, _) = client_tls_with_config(url, tcp, Some(config), None).map_err(|_| OFFLINE)?;
    timeout
        .set_read_timeout(Some(Duration::from_millis(400)))
        .map_err(|_| OFFLINE)?;
    Ok(Socket::Network(Box::new(ws)))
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
fn pick_folder(_local: bool) -> Option<std::path::PathBuf> {
    rfd::FileDialog::new()
        .set_title(if _local {
            "添加到本机目录列表。请回到会话确认读取范围"
        } else {
            "添加到 Aria 目录列表，目录名将同步到配对服务。请回到会话确认读取范围"
        })
        .pick_folder()
}
#[cfg(test)]
fn pick_folder(_local: bool) -> Option<std::path::PathBuf> {
    std::env::var_os("ARIA_TEST_PICK").map(Into::into)
}
impl DirectoryPrompt {
    fn start(request_id: String, revision: u32, local: bool) -> Option<Self> {
        use std::sync::atomic::{AtomicBool, Ordering};
        static OPEN: AtomicBool = AtomicBool::new(false);
        if OPEN.swap(true, Ordering::AcqRel) {
            return None;
        }
        let (tx, response) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let path = std::panic::catch_unwind(|| pick_folder(local)).unwrap_or(None);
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
    fn poll(&self, state: &Shared, generation: u64, p: &Policy, ws: &mut Socket) -> Result<bool> {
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

fn session(state: &Shared, generation: u64, url: &str) -> Result<()> {
    serve(state, generation, connect(url)?)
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
        if let Err(reason) = serve(&state, generation, Socket::Local(pipe)) {
            if let Ok(mut s) = get(&state, generation) {
                s.status = reason;
                s.connection.offline(reason);
            }
        }
        thread::sleep(Duration::from_millis(120))
    }
}
fn serve(state: &Shared, generation: u64, mut ws: Socket) -> Result<()> {
    let mut seen = Instant::now();
    let mut policy: Option<Policy> = None;
    let mut authenticated = false;
    // Only validated probes may wait for EventKit. Keep processing pings and
    // policy updates, and recheck all permissions before resuming a probe.
    let mut picker: Option<DirectoryPrompt> = None;
    let mut prompts = Vec::<Value>::new();
    let mut next_check = Instant::now();
    loop {
        drop(get(state, generation)?);
        if matches!(ws, Socket::Network(_)) && seen.elapsed() > Duration::from_secs(35) {
            return Err(OFFLINE);
        }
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
        let msg = match ws.read() {
            Err(Error::Io(ref e))
                if matches!(e.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) =>
            {
                continue
            }
            Err(_) => return Err(OFFLINE),
            Ok(m) => m,
        };
        seen = Instant::now();
        get(state, generation)?.connection.received();
        let raw = match msg {
            Message::Text(t) => t,
            Message::Ping(_) => {
                if let Socket::Network(ref mut socket) = ws {
                    socket.flush().map_err(|_| OFFLINE)?;
                }
                continue;
            }
            _ => return Err(OFFLINE),
        };
        let m: Value = serde_json::from_str(&raw).map_err(|_| INVALID)?;
        let kind = m["type"].as_str().ok_or(INVALID)?;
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
                    json!({"type":"hello","name":s.config.name,"code":s.code,"publicKey":hex::encode(s.key.verifying_key().as_bytes()),"signature":hex::encode(sig.to_bytes()),"root":root,"directoryVersion":"1.0.0","conversationDirectoryVersion":"1.0.0","multipleDirectoryVersion":"1.0.0","additional":s.config.additional.iter().map(|f|json!({"id":f.id,"alias":f.alias})).collect::<Vec<_>>(),"tool":"reports.read","version":"1.0.0","searchVersion":"1.0.0","filesVersion":"1.0.0","fileCountVersion":"1.0.0","fileWriteVersion":"1.0.0","fileMetadataVersion":"1.0.0","calendarVersion":"1.0.0","systemCalendar":true,"calendar":s.config.calendar.as_ref().map(|c|json!({"alias":c.alias,"id":c.id}))})
                };
                send(&mut ws, hello)?;
                authenticated = true;
            }
            "pending" if authenticated => {
                let mut s = get(state, generation)?;
                s.connection.pending();
                s.status = "请在「个人空间 → 设备与权限」中核对指纹并确认配对";
            }
            "revoked" | "unpaired" if authenticated => {
                let mut s = get(state, generation)?;
                s.reset()?;
                s.status = "配对已失效，请在「个人空间 → 设备与权限」中生成新码";
                return Ok(());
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
                    s.apply_saved_config(config)?;
                    s.code = None;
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
                    picker = DirectoryPrompt::start(
                        id.to_string(),
                        p.revision,
                        matches!(ws, Socket::Local(_)),
                    );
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
                let mut result = {
                    let s = get(state, generation)?;
                    if !fresh {
                        s.store
                            .receipt(&call.call_id, call.attempt)
                            .unwrap_or_else(|_| {
                                let mut out = call.reference("result");
                                out["code"] = json!("INTERRUPTED");
                                out
                            })
                    } else {
                        let folder = s.config.root(&call.root_id)?;
                        let mut out = call.reference("result");
                        let data = if !call.allowed(p, folder) {
                            Err("EXPIRED")
                        } else {
                            let mut folders = vec![folder.scoped(call.directory.clone())];
                            for d in &call.additional {
                                folders.push(s.config.root(&d.root_id)?.scoped(Some(
                                    crate::folder::Directory {
                                        path: d.path.clone(),
                                        identity: d.identity.clone(),
                                    },
                                )));
                            }
                            match (&call.filter, call.tool.as_str()) {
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
                                (None, "files.read" | "reports.read") => Folder::read_in(
                                    &folders,
                                    &call.relative_path,
                                    call.tool == "reports.read",
                                )
                                .map(|text| json!({"text":text})),
                                _ => Err(INVALID),
                            }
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
                        s.store.complete(&call, &out)?;
                        out
                    }
                };
                result.as_object_mut().ok_or(INVALID)?.remove("scopeDigest");
                // Recheck the pairing generation before sending the receipt.
                drop(get(state, generation)?);
                send(&mut ws, result)?;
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
                    send(&mut ws, receipt)?;
                } else {
                    get(state, generation)?.store.ack(id, attempt)?
                }
            }
            _ => return Err(INVALID),
        }
    }
}
pub fn run(state: Shared) {
    loop {
        let (url, generation, connectable) = match lock(&state) {
            Ok(s) => (
                s.config.url.clone(),
                s.generation,
                s.web_enabled && (s.code.is_some() || s.config.device.is_some()),
            ),
            Err(_) => return,
        };
        if connectable {
            if let Err(reason) = session(&state, generation, &url) {
                if let Ok(mut s) = get(&state, generation) {
                    s.status = reason;
                    s.connection.offline(reason);
                }
                for _ in 0..10 {
                    if get(&state, generation).is_err() {
                        break;
                    }
                    thread::sleep(Duration::from_millis(200));
                }
            }
        } else {
            thread::sleep(Duration::from_millis(200))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pairing_and_saved_device_do_not_imply_online() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db");
        let key = [7; 32];
        let local = Local::new(Store::open(&path, key).unwrap(), key).unwrap();
        let mut s = lock(&local).unwrap();
        assert_eq!(s.state()["connection"]["phase"], "unpaired");
        assert_eq!(s.web_url().unwrap().as_str(), "http://localhost:3210/");
        s.pair(
            "ws://127.0.0.1:3210/api/device".into(),
            "Mac".into(),
            "12345678".into(),
        )
        .unwrap();
        assert_eq!(s.state()["connection"]["phase"], "connecting");
        assert_eq!(s.web_url().unwrap().as_str(), "http://localhost:3210/");
        assert!(!s.state().to_string().contains("12345678"));
        s.config.device = Some("paired-device".into());
        s.config.revision = 42;
        s.store.save(&s.config).unwrap();
        drop(s);
        let restored = Local::new(Store::open(&path, key).unwrap(), key).unwrap();
        let mut s = lock(&restored).unwrap();
        assert_eq!(s.state()["paired"], true);
        assert!(s.cancel_pair().is_err());
        assert_eq!(s.web_url().unwrap().as_str(), "http://localhost:3210/");
        s.config.url = "wss://aria.example:8443/api/device".into();
        assert_eq!(s.web_url().unwrap().as_str(), "https://aria.example:8443/");
        s.config.url = "file:///tmp/other".into();
        assert!(s.web_url().is_err());
        assert_eq!(s.state()["connection"]["phase"], "connecting");
        assert!(s.state()["connection"]["policy"].is_null());
        s.reset().unwrap();
        assert_eq!(s.state()["connection"]["phase"], "unpaired");
        assert_eq!(s.state()["connection"]["activity"], json!([]));
    }

    #[test]
    fn only_a_confirmed_pairing_changes_the_chat_service() {
        let key = [7; 32];
        let local = Local::new(
            Store::open(std::path::Path::new(":memory:"), key).unwrap(),
            key,
        )
        .unwrap();
        let mut s = lock(&local).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        s.on_service_change = Some(Box::new(move |url| tx.send(url).unwrap()));
        s.pair(
            "wss://aria.example/api/device".into(),
            "Mac".into(),
            "12345678".into(),
        )
        .unwrap();
        assert!(rx.try_recv().is_err());
        let paired = Config {
            device: Some("mac".into()),
            ..s.config.clone()
        };
        s.apply_saved_config(paired).unwrap();
        assert_eq!(rx.try_recv().unwrap().as_str(), "https://aria.example/");
        let dir = tempfile::tempdir().unwrap();
        let f = Folder::bind(dir.path(), "资料", vec![]).unwrap();
        let id = f.id.clone();
        s.add_folder(f.clone()).unwrap();
        assert!(s.add_folder(f).is_err());
        s.remove_folder(&id).unwrap();
        assert!(rx.try_recv().is_err());
        s.reset().unwrap();
        assert_eq!(rx.try_recv().unwrap().as_str(), "http://localhost:3210/");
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
        assert!(!s.state().to_string().contains(dir.path().to_str().unwrap()));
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
        lock(&local)
            .unwrap()
            .pair(
                url,
                "Rust 测试电脑".into(),
                std::env::var("ARIA_TEST_CODE").unwrap(),
            )
            .unwrap();
        let runner = local.clone();
        thread::spawn(move || run(runner));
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
