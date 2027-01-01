// Only the native host can construct device frames. UI requests are always
// wrapped in a separate envelope, even when the payload itself contains "type".
use crate::{
    client::{self, Local, Pipe, Shared},
    store::{Result, Store},
};
use ed25519_dalek::SigningKey;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::File,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tokio::sync::oneshot;
const OFFLINE: &str = "LOCAL_CORE_UNAVAILABLE";
type Answer = oneshot::Sender<Result<Value>>;
struct State {
    projects: HashMap<u64, Arc<std::sync::atomic::AtomicBool>>,
    input: Option<mpsc::SyncSender<Value>>,
    requests: HashMap<u64, Answer>,
    device: Option<(u64, mpsc::Sender<String>)>,
}
impl State {
    fn write(&mut self, value: Value) -> Result<()> {
        // Never block the response reader or the UI on the child's stdin.
        self.input
            .as_ref()
            .ok_or(OFFLINE)?
            .try_send(value)
            .map_err(|e| match e {
                mpsc::TrySendError::Full(_) => "RATE_LIMITED",
                mpsc::TrySendError::Disconnected(_) => OFFLINE,
            })
    }
    fn close(&mut self) {
        for flag in self.projects.values() {
            flag.store(true, Ordering::Release);
        }
        self.input.take();
        self.device.take();
        self.requests.clear();
    }
}
#[derive(Clone)]
pub struct Assistant {
    state: Arc<Mutex<State>>,
    scratch: crate::folder::ScratchCache,
    child: Arc<Mutex<Child>>,
    next: Arc<AtomicU64>,
    pub local: Shared,
    _lock: Arc<File>,
}
fn derive(key: [u8; 32], purpose: &[u8]) -> [u8; 32] {
    Sha256::new()
        .chain_update(b"aria.desktop.v2/")
        .chain_update(purpose)
        .chain_update(key)
        .finalize()
        .into()
}
pub(crate) fn codex_binary() -> Option<PathBuf> {
    // Use a local CLI installation. Neither a remote workspace nor a model profile can select a program.
    let home = std::env::var_os("HOME").map(PathBuf::from);
    [
        home.map(|p| p.join(".local/bin/codex")),
        Some(PathBuf::from("/opt/homebrew/bin/codex")),
        Some(PathBuf::from("/usr/local/bin/codex")),
        Some(PathBuf::from("/usr/bin/codex")),
    ]
    .into_iter()
    .flatten()
    .find(|p| p.is_file())
}

impl Assistant {
    pub fn launch(runtime: &Path, dir: &Path, seed: [u8; 32]) -> Result<Self> {
        Self::launch_with_cli(runtime, dir, seed, codex_binary())
    }

    pub(crate) fn launch_with_cli(
        runtime: &Path,
        dir: &Path,
        seed: [u8; 32],
        binary: Option<PathBuf>,
    ) -> Result<Self> {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)
            .map_err(|_| OFFLINE)?;
        let lock = File::options()
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join("runtime.lock"))
            .map_err(|_| OFFLINE)?;
        rustix::fs::flock(&lock, rustix::fs::FlockOperation::NonBlockingLockExclusive)
            .map_err(|_| "本机助手已在运行")?;
        let identity = derive(seed, b"device");
        let local = Local::new(
            Store::open(&dir.join("device.sqlite3"), derive(seed, b"store"))?,
            identity,
        )?;
        let mut cmd = Command::new(runtime.join("node"));
        cmd.arg(runtime.join("dist/main.js"))
            .arg(dir)
            .current_dir(runtime)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("LANG", "en_US.UTF-8")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(zone) = std::env::var_os("TZ") {
            cmd.env("TZ", zone);
        }
        let mut child = cmd.spawn().map_err(|_| OFFLINE)?;
        let reader = BufReader::new(child.stdout.take().ok_or(OFFLINE)?);
        let mut stdin = child.stdin.take().ok_or(OFFLINE)?;
        let (input, outgoing) = mpsc::sync_channel::<Value>(160);
        thread::spawn(move || {
            for frame in outgoing {
                if writeln!(stdin, "{frame}").is_err() {
                    break;
                }
            }
        });
        let mut state = State {
            projects: HashMap::new(),
            input: Some(input),
            requests: HashMap::new(),
            device: None,
        };
        // Only trusted startup frames can select the executable and the user's Codex profile.
        let codex = binary
            .zip(crate::skill_home())
            .map(|(binary, home)| {
                let profile = std::env::var_os("CODEX_HOME")
                    .map(PathBuf::from)
                    .filter(|p| p.is_absolute())
                    .unwrap_or_else(|| home.join(".codex"));
                json!({"binary":binary, "home":home, "codexHome":profile, "version":env!("CARGO_PKG_VERSION")})
            });
        state.write(json!({"type":"start","publicKey":hex::encode(SigningKey::from_bytes(&identity).verifying_key().as_bytes()),"key":hex::encode(derive(seed,b"core")), "codex":codex}))?;
        let host = Self {
            state: Arc::new(Mutex::new(state)),
            scratch: Default::default(),
            child: Arc::new(Mutex::new(child)),
            next: Arc::new(AtomicU64::new(1)),
            local,
            _lock: Arc::new(lock),
        };
        let handler = host.clone();
        thread::spawn(move || {
            for line in reader.lines().map_while(std::result::Result::ok) {
                let Ok(frame) = serde_json::from_str::<Value>(&line) else {
                    break;
                };
                if handler.receive(frame).is_err() {
                    break;
                }
            }
            if let Ok(mut state) = handler.state.lock() {
                state.close();
            }
        });
        Ok(host)
    }
    fn receive(&self, mut frame: Value) -> Result<()> {
        let mut state = self.state.lock().map_err(|_| OFFLINE)?;
        match frame["type"].as_str() {
            Some("ready") => {
                let host = self.clone();
                thread::spawn(move || client::run_private(host.local.clone(), || host.device()));
            }
            Some("project.cancel") => {
                if let Some(flag) = state.projects.get(&frame["id"].as_u64().ok_or(OFFLINE)?) {
                    flag.store(true, Ordering::Release);
                }
            }
            Some("project") => {
                let id = frame["id"].as_u64().ok_or(OFFLINE)?;
                let host = self.clone();
                let flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
                state.projects.insert(id, flag.clone());
                thread::spawn(move || {
                    let result = crate::folder::run_project(
                        &host.local,
                        &frame["request"],
                        &flag,
                        &host.scratch,
                        |progress| {
                            if let Ok(mut state) = host.state.lock() {
                                let _ = state.write(
                                    json!({"type":"project.progress","id":id,"progress":progress}),
                                );
                            }
                        },
                    );
                    if let Ok(mut state) = host.state.lock() {
                        state.projects.remove(&id);
                        let _ = state
                            .write(json!({"type":"project.result","id":id,"result":result.ok()}));
                    }
                });
            }
            Some("response") => {
                let id = frame["id"].as_u64().ok_or(OFFLINE)?;
                if let Some(tx) = state.requests.remove(&id) {
                    let _ = tx.send(Ok(frame));
                }
            }
            Some("device" | "device.close") => {
                if let Some((id, tx)) = &state.device {
                    if Some(*id) == frame["generation"].as_u64() {
                        if let Value::String(data) = frame["data"].take() {
                            let _ = tx.send(data);
                        } else {
                            state.device = None;
                        }
                    }
                }
            }
            _ => return Err(OFFLINE),
        }
        Ok(())
    }
    fn device(&self) -> Option<Pipe> {
        let mut state = self.state.lock().ok()?;
        let generation = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, input) = mpsc::channel();
        state.device = Some((generation, tx));
        state
            .write(json!({"type":"device.open","generation":generation}))
            .ok()?;
        let writer = self.state.clone();
        Some(Pipe {
            input,
            output: Box::new(move |data| {
                // A large receipt may exceed the channel capacity. Only the device worker
                // waits for stdin to drain, never the shared state lock or UI.
                let sender = writer
                    .lock()
                    .map_err(|_| OFFLINE)?
                    .input
                    .clone()
                    .ok_or(OFFLINE)?;
                sender
                    .send(json!({"type":"device","generation":generation,"data":data}))
                    .map_err(|_| OFFLINE)
            }),
        })
    }
    pub async fn request(&self, payload: Value) -> Result<Value> {
        if payload["url"] == "devices"
            && payload["method"] == "GET"
            && payload["workspaceId"].is_null()
        {
            client::refresh_folders(&self.local).await?;
            // Do not return the old inventory while the authenticated device reconnects.
            for _ in 0..40 {
                if !client::lock(&self.local)?.syncing_folders() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
        self.dispatch(payload, None).await
    }
    async fn dispatch(&self, payload: Value, project: Option<std::path::PathBuf>) -> Result<Value> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut state = self.state.lock().map_err(|_| OFFLINE)?;
            if state.requests.len() >= 128 {
                return Err("RATE_LIMITED");
            }
            state.write(json!({"type":"request","id":id,"payload":payload,"project":project}))?;
            state.requests.insert(id, tx);
        }
        match tokio::time::timeout(Duration::from_secs(135), rx).await {
            Ok(Ok(reply)) => reply,
            _ => {
                self.state.lock().map_err(|_| OFFLINE)?.requests.remove(&id);
                Err(OFFLINE)
            }
        }
    }
    pub fn stop(&self) {
        if let Ok(mut state) = self.state.lock() {
            let _ = state.write(json!({"type":"stop"}));
            state.close();
        }
        self.scratch.close();
        if let Ok(mut child) = self.child.lock() {
            let deadline = Instant::now() + Duration::from_secs(8);
            while Instant::now() < deadline {
                if let Ok(Some(_)) = child.try_wait() {
                    return;
                }
                thread::sleep(Duration::from_millis(40));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[tauri::command]
pub async fn assistant_request(
    view: tauri::Webview,
    app: tauri::AppHandle,
    host: tauri::State<'_, Assistant>,
    payload: serde_json::Value,
) -> Result<serde_json::Value> {
    if crate::windows::model_home(&app, &view)?.as_str() != crate::windows::LOCAL_HOME {
        return Err("FORBIDDEN");
    }
    if payload["url"]
        .as_str()
        .is_some_and(|s| s.starts_with("desktop/settings/"))
    {
        return Ok(
            match crate::device_settings::request(&app, &view, &host, &payload).await {
                Ok(data) => json!({"data":data}),
                Err(error) => json!({"error":error}),
            },
        );
    }
    if payload["url"] == "personal/similarity" {
        return Ok(crate::embedding::search(&app, &view, &host, &payload)
            .await
            .unwrap_or_else(|code| json!({"error":code})));
    }
    if payload["url"] == "agent/project" {
        if !payload["workspaceId"].is_null() || payload["method"] != "POST" {
            return Ok(json!({"error":"FORBIDDEN"}));
        }
        let status = host
            .request(json!({"url":"workspace","assistant":payload["assistant"],"method":"GET"}))
            .await?;
        if !status["data"]["remote"].is_null() || !status["error"].is_null() {
            return Ok(json!({"error":"FORBIDDEN"}));
        }
        let Some(folder) = crate::pick_agent_project().await else {
            return Ok(json!({"data":null}));
        };
        if crate::windows::model_home(&app, &view)?.as_str() != crate::windows::LOCAL_HOME {
            return Err("FORBIDDEN");
        }
        // The path is outside the renderer-controlled payload.
        return host.dispatch(payload, Some(folder)).await;
    }
    if payload["url"] == "library/codex" {
        if !payload["workspaceId"].is_null() || payload["method"] != "GET" {
            return Err("FORBIDDEN");
        }
        let status = host
            .request(json!({"url":"workspace","assistant":payload["assistant"],"method":"GET"}))
            .await?;
        if !status["data"]["remote"].is_null() || !status["error"].is_null() {
            return Err("FORBIDDEN");
        }
        let home = crate::skill_home().ok_or(OFFLINE)?;
        let list =
            tauri::async_runtime::spawn_blocking(move || crate::plugin_package::discover(&home))
                .await
                .map_err(|_| OFFLINE)?;
        if crate::windows::model_home(&app, &view)?.as_str() != crate::windows::LOCAL_HOME {
            return Err("FORBIDDEN");
        }
        return Ok(json!({"data":list}));
    }
    if payload["url"] == "library/preview" {
        if !payload["workspaceId"].is_null() || payload["method"] != "POST" {
            return Ok(json!({"error":"FORBIDDEN"}));
        }
        let raw = match payload["body"]["kind"].as_str() {
            Some("codex") => {
                let home = crate::skill_home().ok_or(OFFLINE)?;
                let source = payload["body"]["source"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                let folder = payload["body"]["folder"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                tauri::async_runtime::spawn_blocking(move || {
                    crate::plugin_package::existing(&home, &source, &folder)
                })
                .await
            }
            Some(kind @ ("file" | "folder")) => {
                let directory = kind == "folder";
                let Some(path) = crate::pick_plugin(directory).await else {
                    return Ok(json!({"data":null}));
                };
                tauri::async_runtime::spawn_blocking(move || {
                    crate::plugin_package::snapshot(&path, directory)
                })
                .await
            }
            _ => return Ok(json!({"error":"INVALID_MESSAGE"})),
        }
        .map_err(|_| OFFLINE)?;
        let raw = match raw {
            Ok(text) => text,
            Err(code) => return Ok(json!({"error": code})),
        };
        if crate::windows::model_home(&app, &view)?.as_str() != crate::windows::LOCAL_HOME {
            return Err("FORBIDDEN");
        }
        return host.request(json!({"url":"library/preview","assistant":payload["assistant"],"method":"POST","body":{"raw":raw,"batch":payload["body"]["batch"]}})).await;
    }
    host.request(payload).await
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::lock;
    use crate::folder::Folder;
    async fn call(host: &Assistant, url: &str, body: Value) -> Value {
        let mut request = json!({"assistant":"main","url":url,"method":if body.is_null(){"GET"}else{"POST"},"body":body});
        if !url.starts_with("handoff/") {
            request["modelRouteId"] = json!("unconfigured");
            request["fileVersion"] = json!(1);
        }
        let frame = host.request(request).await.unwrap();
        assert_eq!(frame["error"], Value::Null, "{url} {frame}");
        frame["data"].clone()
    }
    async fn online(host: &Assistant, roots: usize) -> Value {
        for _ in 0..80 {
            let status = call(host, "devices", Value::Null).await;
            if status["device"]["online"] == true
                && status["roots"].as_array().unwrap().len() == roots
            {
                return status;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!(
            "private device did not sync: {}",
            lock(&host.local).unwrap().local_state()
        )
    }
    #[derive(Debug, PartialEq)]
    enum RepairStage {
        Full,
        Fail,
        Resume,
    }

    async fn repair(
        host: &Assistant,
        project: &str,
        chosen: &Value,
        id: &str,
        file: &str,
        stage: RepairStage,
    ) -> Value {
        let sent=host.request(json!({"assistant":"main","url":format!("{project}/messages"),"method":"POST","modelRouteId":chosen["modelRouteId"],"fileVersion":1,"body":{"clientMessageId":format!("patch-test-{stage:?}"),"text":"修复项目代码问题并运行测试"}})).await.unwrap();
        assert!(sent["error"].is_null(), "{sent}");
        let mut step = if stage == RepairStage::Resume { 4 } else { 0 };
        let mut final_state = Value::Null;
        let mut approved = false;
        for _ in 0..120 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            let batch = call(
                host,
                &format!("{project}/poll"),
                json!({"after":0,"mark":""}),
            )
            .await;
            for notice in batch["notices"].as_array().unwrap() {
                let job = format!("{project}/local/{}", notice["requestId"].as_str().unwrap());
                let claimed = call(host, &format!("{job}/claim"), json!({"routeId":id})).await;
                let body = &claimed["body"];
                let tools = body["tools"].as_array().unwrap();
                let (name, args) = if tools[0]["function"]["name"] == "aria_intent" {
                    ("aria_intent", json!({"keywords":[],"relation":"new"}))
                } else {
                    let action = |prefix: &str| {
                        tools
                            .iter()
                            .find(|t| {
                                t["function"]["description"]
                                    .as_str()
                                    .unwrap_or("")
                                    .starts_with(prefix)
                            })
                            .unwrap_or_else(|| panic!("missing {prefix} {tools:?}"))["function"]
                            ["name"]
                            .as_str()
                            .unwrap()
                    };
                    step += 1;
                    match step {
                        1 => (
                            action("project.plan"),
                            json!({"steps":["定位","修复","测试"],"completed":0}),
                        ),
                        5 if stage == RepairStage::Fail => {
                            ("aria_finish", json!({"text":"测试失败，请核对"}))
                        }
                        2 | 5 => (action("files.read"), json!({"relativePath":file})),
                        3 => (
                            action("files.patch"),
                            json!({"relativePath":file,"oldText":"龙井茶","newText":"绿茶"}),
                        ),
                        4 | 7 => (action("project.shell"), json!({"command":"make test"})),
                        6 => {
                            if stage == RepairStage::Full {
                                assert!(body["messages"].to_string().contains("退出码 2"));
                            }
                            (
                                action("files.patch"),
                                json!({"relativePath":file,"oldText":"绿茶","newText":"红茶"}),
                            )
                        }
                        _ => ("aria_finish", json!({"text":"完成"})),
                    }
                };
                let data=json!({"choices":[{"message":{"tool_calls":[{"type":"function","id":notice["requestId"],"function":{"name":name,"arguments":args.to_string()}}]},"finish_reason":"tool_calls"}]}).to_string();
                call(host,&format!("{job}/result"),json!({"ticket":claimed["ticket"],"seq":0,"status":200,"stream":false,"done":true,"data":data})).await;
            }
            final_state = call(host, project, Value::Null).await;
            if final_state["task"]["status"] == "waiting_input" {
                assert!(!approved, "unexpected second prompt {final_state}");
                assert_eq!(step, if stage == RepairStage::Resume { 4 } else { 0 });
                let prompt = final_state["events"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .rev()
                    .find(|event| event["type"] == "task.waiting_input")
                    .unwrap();
                assert_eq!(prompt["taskId"], final_state["task"]["taskId"]);
                assert_eq!(prompt["data"]["upgrade"], "modify");
                assert_eq!(prompt["data"]["fileVersion"], 1);
                let resume = host.request(json!({
                        "assistant":"main","url":format!("{project}/messages"),"method":"POST",
                        "modelRouteId":chosen["modelRouteId"],"fileVersion":1,
                        "body":{"clientMessageId":format!("patch-resume-{stage:?}"),"projectMode":"modify","text":"继续",
                            "modePromptSeq":prompt["data"]["modePromptSeq"]}
                    })).await.unwrap();
                assert!(resume["error"].is_null(), "{resume}");
                approved = true;
            }
            if matches!(
                final_state["task"]["status"].as_str(),
                Some("completed" | "failed")
            ) {
                break;
            }
        }
        assert_eq!(
            final_state["task"]["status"], "completed",
            "{step} {final_state}"
        );
        assert!(approved);
        final_state
    }

    async fn scratch_write(
        host: &Assistant,
        dir: &Value,
        id: &str,
        root: &std::path::Path,
        approve: bool,
        batch_write: bool,
    ) {
        let status = online(host, 2).await;
        let created=call(host,"conversations/directory",json!({"directory":dir,"version":0,"revision":status["revision"],"forConversation":true,"confirm":true})).await;
        let project = format!(
            "conversations/{}",
            created["conversationId"].as_str().unwrap()
        );
        let chosen=call(host,&format!("{project}/model"),json!({"revision":0,"modelRouteId":"unconfigured","confirm":true,"id":id,"local":{"format":"openai","contextWindow":32768,"maxOutputTokens":4096}})).await;
        let sent=host.request(json!({"assistant":"main","url":format!("{project}/messages"),"method":"POST","modelRouteId":chosen["modelRouteId"],"fileVersion":1,"body":{"clientMessageId":"shell-write","projectMode":"modify","text":"用 Shell 修改 example.txt 并保存文件"}})).await.unwrap();
        assert!(sent["error"].is_null(), "{sent}");
        let mut step = 0;
        let mut live = false;
        let mut preview = false;
        let mut snapshot = Value::Null;
        for _ in 0..120 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            let batch = call(
                host,
                &format!("{project}/poll"),
                json!({"after":0,"mark":""}),
            )
            .await;
            for notice in batch["notices"].as_array().unwrap() {
                let job = format!("{project}/local/{}", notice["requestId"].as_str().unwrap());
                let claimed = call(host, &format!("{job}/claim"), json!({"routeId":id})).await;
                let tools = claimed["body"]["tools"].as_array().unwrap();
                let (name, args) = if tools[0]["function"]["name"] == "aria_intent" {
                    (
                        "aria_intent",
                        json!({"keywords":["Shell"],"relation":"new"}),
                    )
                } else {
                    let action = |prefix: &str| {
                        tools
                            .iter()
                            .find(|t| {
                                t["function"]["description"]
                                    .as_str()
                                    .unwrap_or("")
                                    .starts_with(prefix)
                            })
                            .unwrap_or_else(|| panic!("missing {prefix} {tools:?}"))["function"]
                            ["name"]
                            .as_str()
                            .unwrap()
                    };
                    step += 1;
                    if batch_write && step == 2 {
                        assert!(claimed["body"]["messages"]
                            .to_string()
                            .contains("核对副本结果"));
                    }
                    match step {
                        1 => (
                            action("shell.scratch"),
                            json!({"command":"test \"$CI\" = true && grep -q original example.txt && printf updated > example.txt && printf added > extra.txt","stdin":""}),
                        ),
                        2 => (
                            action("shell.scratch"),
                            json!({"command":"cat example.txt && sleep 1","stdin":""}),
                        ),
                        3 if batch_write => ("aria_finish", json!({"text":"临时修改已完成"})),
                        3 => (action("files.read"), json!({"relativePath":"example.txt"})),
                        4 => (
                            action("files.write"),
                            json!({"mode":"replace","relativePath":"example.txt","content":"updated"}),
                        ),
                        _ => ("aria_finish", json!({"text":"已核对"})),
                    }
                };
                let data=json!({"choices":[{"message":{"tool_calls":[{"type":"function","id":notice["requestId"],"function":{"name":name,"arguments":args.to_string()}}]},"finish_reason":"tool_calls"}]}).to_string();
                call(host,&format!("{job}/result"),json!({"ticket":claimed["ticket"],"seq":0,"status":200,"stream":false,"done":true,"data":data})).await;
            }
            snapshot = call(host, &project, Value::Null).await;
            let progress = call(host, &format!("{project}/shell"), Value::Null).await;
            if progress["stdout"] == "updated" && !live {
                let jobs = call(host, "shell/jobs", Value::Null).await;
                assert_eq!(jobs[0]["conversationId"], created["conversationId"]);
                assert_eq!(jobs[0]["timeoutMs"], 96000);
                assert!(jobs[0].get("stdout").is_none());
                live = true;
            }
            if snapshot["task"]["status"] == "waiting_permission" {
                let card = &snapshot["task"]["permission"];
                assert_eq!(
                    std::fs::read_to_string(root.join("example.txt")).unwrap(),
                    "original"
                );
                if batch_write && step == 1 {
                    let guide=call(host,&format!("{project}/guidance"),json!({"taskId":snapshot["task"]["taskId"],"version":1,"previous":"","steps":["核对副本结果"],"note":"检查输出"})).await;
                    assert!(guide["id"].is_string(), "{guide}");
                }
                let mut confirm = json!({"requestId":card["requestId"],"revision":card["revision"],"actionId":format!("scratch-{step}"),"choice":"once"});
                if card["toolId"] == "files.write" {
                    assert_eq!(card["writePreview"]["before"], "original");
                    assert_eq!(card["writePreview"]["after"], "updated");
                    preview = true;
                    if approve {
                        confirm["writeDigest"] = card["writeDigest"].clone()
                    } else {
                        confirm["choice"] = json!("deny")
                    }
                } else {
                    assert_eq!(card["toolId"], "shell.scratch");
                }
                call(host, &format!("{project}/permission"), confirm).await;
                if !approve && preview {
                    break;
                }
            }
            if matches!(
                snapshot["task"]["status"].as_str(),
                Some("completed" | "failed" | "waiting_input")
            ) {
                break;
            }
        }
        if batch_write {
            assert!(live);
            assert_eq!(call(host, "shell/jobs", Value::Null).await, json!([]));
            let log = &snapshot["project"]["shellLogs"][0];
            let output = call(
                host,
                &format!("{project}/commands/{}/receipt", log["id"].as_str().unwrap()),
                json!({}),
            )
            .await;
            assert!(output["output"].as_str().unwrap().contains("updated"));
            let item = &snapshot["project"]["batches"][0];
            assert_eq!(item["count"], 2, "{snapshot}");
            let url = format!("{project}/scratch/{}", item["id"].as_str().unwrap());
            let diff = call(host, &format!("{url}/preview"), json!({})).await;
            assert_eq!(diff["changes"].as_array().unwrap().len(), 2);
            let confirm = json!({"names":["example.txt","extra.txt"],"confirm":true});
            let written = call(host, &format!("{url}/apply"), confirm.clone()).await;
            assert_eq!(
                std::fs::read_to_string(root.join("extra.txt")).unwrap(),
                "added"
            );
            assert_eq!(
                std::fs::read_to_string(root.join("example.txt")).unwrap(),
                "updated"
            );
            let checkpoint = call(
                host,
                &format!("{project}/project"),
                json!({"version":1,"taskId":snapshot["task"]["taskId"],"action":"checkpoint"}),
            )
            .await;
            assert_eq!(checkpoint["changes"].as_array().unwrap().len(), 2);
            let undo = written["batches"][0]["id"].as_str().unwrap();
            call(host, &format!("{project}/scratch/{undo}/undo"), confirm).await;
            assert!(!root.join("extra.txt").exists());
            assert_eq!(
                std::fs::read_to_string(root.join("example.txt")).unwrap(),
                "original"
            );
            return;
        }
        assert!(live && preview, "{step} {snapshot}");
        assert_eq!(
            std::fs::read_to_string(root.join("example.txt")).unwrap(),
            if approve { "updated" } else { "original" }
        );
    }

    #[test]
    #[ignore = "requires the prepared portable runtime"]
    fn standalone() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let runtime = std::env::var_os("ARIA_TEST_RUNTIME")
                .map(PathBuf::from)
                .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("runtime"));
            let data = dir.path().join("data");
            let key = rand::random();
            let host = Assistant::launch_with_cli(&runtime, &data, key, None).unwrap();
            assert!(Assistant::launch_with_cli(&runtime, &data, key, None).is_err());
            assert_eq!(call(&host, "conversations", Value::Null).await, json!([]));
            assert_eq!(
                call(&host, "agent/list", Value::Null).await["available"],
                false
            );
            online(&host, 0).await;
            crate::model_http::ModelHttp::with_local(host.local.clone())
                .allow(
                    &crate::windows::LOCAL_HOME.parse().unwrap(),
                    &"https://model.test/v1/models".parse().unwrap(),
                )
                .unwrap();
            let raw = crate::plugin_package::snapshot(
                &Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/actions"),
                true,
            )
            .unwrap();
            let preview = call(&host, "library/preview", json!({"raw": raw})).await;
            assert_eq!(preview["id"], "actions");
            let digest = preview["digest"].clone();
            let installed = call(
                &host,
                "library/confirm",
                json!({"digest":digest, "confirm":true}),
            )
            .await;
            assert_eq!(installed["installed"][0]["active"], false);
            call(&host, "library", json!({"kind":"enable","digest":digest})).await;
            let raw = crate::plugin_package::snapshot(
                &Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/estimate"),
                true,
            )
            .unwrap();
            let preview = call(&host, "library/preview", json!({"raw":raw})).await;
            assert_eq!(preview["tools"][0]["implementation"]["kind"], "script");
            let script_digest = preview["digest"].clone();
            call(
                &host,
                "library/confirm",
                json!({"digest":script_digest,"confirm":true}),
            )
            .await;
            call(
                &host,
                "library",
                json!({"kind":"enable","digest":script_digest}),
            )
            .await;
            let raw = crate::plugin_package::snapshot(
                &Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/brief-review"),
                true,
            )
            .unwrap();
            let preview = call(&host, "library/preview", json!({"raw":raw})).await;
            assert_eq!(preview["codex"]["name"], "brief-review");
            assert_eq!(
                preview["codex"]["references"],
                json!(["references/risk.md"])
            );
            assert_eq!(preview["tools"], json!([]));
            let skill_digest = preview["digest"].clone();
            let panel = call(
                &host,
                "library/confirm",
                json!({"digest":skill_digest,"confirm":true}),
            )
            .await;
            assert_eq!(panel["installed"][2]["active"], false);
            call(
                &host,
                "library",
                json!({"kind":"enable","digest":skill_digest}),
            )
            .await;
            for name in ["甲", "乙"] {
                let root = dir.path().join(name);
                std::fs::create_dir(&root).unwrap();
                std::fs::write(
                    root.join(format!("{name}.txt")),
                    format!("龙井茶 资料{name}"),
                )
                .unwrap();
                lock(&host.local)
                    .unwrap()
                    .add_folder(Folder::bind(&root, name, vec![]).unwrap())
                    .unwrap();
            }
            let status = online(&host, 2).await;
            let mut dirs = vec![];
            for root in status["roots"].as_array().unwrap() {
                let page=call(&host,"devices/directories",json!({"rootId":root["id"],"path":"","revision":status["revision"],"forConversation":true})).await;
                dirs.push(json!({"rootId":root["id"],"path":"","identity":page["identity"]}));
            }
            let created=call(&host,"conversations/directory",json!({"directory":dirs[0],"additional":[dirs[1]],"version":0,"revision":status["revision"],"forConversation":true,"confirm":true})).await;
            let path = format!(
                "conversations/{}",
                created["conversationId"].as_str().unwrap()
            );
            let id = "local:12345678-0000-4000-8000-012345678901";
            let empty = call(&host, "models", Value::Null).await;
            assert_eq!(empty["profiles"], json!([]));
            let offline_count=host.request(json!({
                "assistant":"main","url":format!("{path}/messages"),"method":"POST","modelRouteId":"unconfigured","fileVersion":1,
                "body":{"clientMessageId":"offline-count","text":"count *.txt"}
            })).await.unwrap();
            assert!(offline_count["error"].is_null(), "{offline_count}");
            for _ in 0..80 {
                tokio::time::sleep(Duration::from_millis(100)).await;
                let state = call(&host, &path, Value::Null).await;
                if state["messages"]
                    .to_string()
                    .contains("共有 2 个 .txt 文件")
                {
                    break;
                }
            }
            assert!(call(&host, &path, Value::Null).await["messages"]
                .to_string()
                .contains("共有 2 个 .txt 文件"));
            let chosen=call(&host,&format!("{path}/model"),json!({"revision":0,"modelRouteId":"unconfigured","confirm":true,"id":id,"local":{"format":"openai","contextWindow":32768,"maxOutputTokens":4096}})).await;
            let recipient = chosen["modelRouteId"].clone();
            for n in 0..75 {
                std::fs::write(dir.path().join("甲").join(format!("file{n}.bin")), [255]).unwrap();
            }
            let counted=host.request(json!({
                "assistant":"main","url":format!("{path}/messages"),"method":"POST","modelRouteId":recipient,"fileVersion":1,
                "body":{"clientMessageId":"count-test","text":"当前授权目录一共有多少个文件？"}
            })).await.unwrap();
            assert!(counted["error"].is_null(), "{counted}");
            let mut complete = false;
            for _ in 0..80 {
                tokio::time::sleep(Duration::from_millis(100)).await;
                let state = call(&host, &path, Value::Null).await;
                if state["task"]["status"] == "completed" {
                    assert!(state["messages"].to_string().contains("共有 77 个普通文件"));
                    assert!(state["task"]["fileChoices"].is_null());
                    complete = true;
                    break;
                }
            }
            assert!(complete, "count did not complete");
            let nested = dir.path().join("乙").join("文档");
            std::fs::create_dir(&nested).unwrap();
            std::fs::write(nested.join("说明.ts"), "export const ver = 25").unwrap();
            let mut snapshot = Value::Null;
            for (request_id, query) in [
                ("estimate-test", "工时估价，7小时，每小时6元"),
                ("shell-test", "用 Shell 对 b、a、b 三行排序去重"),
                ("project-test", "帮我分析这个项目的结构"),
                ("write-test", "在乙的文档目录中新建一份变更记录：写入前先确认"),
                ("standalone-test", "grep 龙井茶"),
            ] {
                let sent=host.request(json!({
                "assistant":"main","url":format!("{path}/messages"),"method":"POST","modelRouteId":recipient,"fileVersion":1,
                "body":{"clientMessageId":request_id,"text":query,"projectMode":if request_id == "write-test" {"modify"} else {"auto"}}
            })).await.unwrap();
                assert!(sent["error"].is_null(), "{sent}");
                for _ in 0..120 {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    // Simulate an OpenAI-compatible client through the local claim/result channel.
                    let batch =
                        call(&host, &format!("{path}/poll"), json!({"after":0,"mark":""})).await;
                    for notice in batch["notices"].as_array().unwrap() {
                        let job = format!("{path}/local/{}", notice["requestId"].as_str().unwrap());
                        let claimed =
                            call(&host, &format!("{job}/claim"), json!({"routeId":id})).await;
                        let body = &claimed["body"];
                        assert!(!body.to_string().contains("rootId"));
                        assert!(!body.to_string().contains(dir.path().to_str().unwrap()));
                        let selection = body["tools"][0]["function"]["name"] == "aria_select_files";
                        let messages = body["messages"].as_array().unwrap();
                        let context = messages
                            .iter()
                            .find(|m| {
                                m["role"] == if selection { "user" } else { "system" }
                                    && m["content"].as_str().unwrap().contains("\"directories\"")
                            })
                            .expect("missing authorized directories");
                        let payload: Value = serde_json::from_str(
                            context["content"].as_str().unwrap().lines().last().unwrap(),
                        )
                        .unwrap();
                        let expected: Vec<_> = status["roots"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|r| &r["alias"])
                            .collect();
                        assert_eq!(payload["directories"], json!(expected));
                        let mut parallel = None;
                        let (name, args) = match body["tools"][0]["function"]["name"]
                            .as_str()
                            .unwrap()
                        {
                            "aria_intent" => {
                                ("aria_intent", json!({"keywords":[],"relation":"new"}))
                            }
                            "aria_select_files" => {
                                let content = body["messages"].as_array().unwrap().last().unwrap()
                                    ["content"]
                                    .as_str()
                                    .unwrap();
                                let files: Value = serde_json::from_str(content).unwrap();
                                let indices: Vec<_> = files["files"]
                                    .as_array()
                                    .unwrap()
                                    .iter()
                                    .map(|f| &f["index"])
                                    .collect();
                                ("aria_select_files", json!({"indices":indices}))
                            }
                            _ if request_id == "shell-test" => {
                                let tools = body["tools"].as_array().unwrap();
                                // Two directories are selected, so only the offline empty environment is eligible.
                                let shell: Vec<_> = tools
                                    .iter()
                                    .filter(|t| {
                                        t["function"]["description"]
                                            .as_str()
                                            .is_some_and(|d| d.starts_with("shell."))
                                    })
                                    .collect();
                                assert_eq!(shell.len(), 1, "{tools:?}");
                                assert!(shell[0]["function"]["description"]
                                    .as_str()
                                    .unwrap()
                                    .starts_with("shell.isolated"));
                                let last = messages.last().unwrap();
                                if last["role"] == "tool" {
                                    let result: Value =
                                        serde_json::from_str(last["content"].as_str().unwrap())
                                            .unwrap();
                                    assert_eq!(result["stdout"], "a\nb\n");
                                    assert_eq!(result["exitCode"], 0);
                                    ("aria_finish", json!({"text":"管道已返回两行"}))
                                } else {
                                    (
                                        shell[0]["function"]["name"].as_str().unwrap(),
                                        json!({"command":"sort | uniq","stdin":"b\na\nb\n"}),
                                    )
                                }
                            }
                            _ if request_id == "write-test" => {
                                let tools = body["tools"].as_array().unwrap();
                                let write = tools
                                    .iter()
                                    .find(|t| {
                                        t["function"]["description"]
                                            .as_str()
                                            .is_some_and(|s| s.starts_with("files.write"))
                                    })
                                    .expect("missing files.write");
                                let last = body["messages"].as_array().unwrap().last().unwrap();
                                if last["role"] == "tool" {
                                    let result: Value =
                                        serde_json::from_str(last["content"].as_str().unwrap())
                                            .unwrap();
                                    assert_eq!(result["written"], true);
                                    assert_eq!(result["bytes"], 12);
                                    ("aria_finish", json!({"text":"已写入乙的变更记录"}))
                                } else {
                                    (
                                        write["function"]["name"].as_str().unwrap(),
                                        json!({"mode":"create","relativePath":"乙/文档/变更记录.md","content":"版本更新"}),
                                    )
                                }
                            }
                            _ if request_id == "project-test" => {
                                let action = |id: &str| {
                                    body["tools"]
                                        .as_array()
                                        .unwrap()
                                        .iter()
                                        .find(|tool| {
                                            tool["function"]["description"]
                                                .as_str()
                                                .is_some_and(|s| s.starts_with(id))
                                        })
                                        .unwrap_or_else(|| {
                                            panic!("missing {id}: {}", body["tools"])
                                        })["function"]["name"]
                                        .as_str()
                                        .unwrap()
                                };
                                let results: Vec<Value> = body["messages"]
                                    .as_array()
                                    .unwrap()
                                    .iter()
                                    .filter(|m| m["role"] == "tool")
                                    .map(|m| {
                                        serde_json::from_str(m["content"].as_str().unwrap())
                                            .unwrap()
                                    })
                                    .collect();
                                let previous = results.last().unwrap_or(&Value::Null);
                                match results.len() {
                                    0 => (action("files.list"), json!({})),
                                    1 | 2 => {
                                        assert_eq!(previous["files"].as_array().unwrap().len(), 32);
                                        assert!(previous["next"].is_string());
                                        (action("files.list"), json!({"after":previous["next"]}))
                                    }
                                    3 => {
                                        assert!(previous["next"].is_null());
                                        let all = results
                                            .iter()
                                            .flat_map(|p| p["files"].as_array().unwrap())
                                            .collect::<Vec<_>>();
                                        assert_eq!(all.len(), 78);
                                        assert!(all
                                            .iter()
                                            .any(|f| f["path"] == "乙/文档"
                                                && f["kind"] == "directory"));
                                        (action("files.list"), json!({"path":"乙/文档"}))
                                    }
                                    4 => {
                                        assert_eq!(previous["files"][0]["path"], "乙/文档/说明.ts");
                                        (
                                            action("files.stat"),
                                            json!({"relativePath":"乙/文档/说明.ts"}),
                                        )
                                    }
                                    5 => {
                                        assert_eq!(previous["files"][0]["kind"], "file");
                                        assert_eq!(previous["files"][0]["size"], 21);
                                        (
                                            action("files.search"),
                                            json!({"keyword":"export const","extension":".ts","mode":"any"}),
                                        )
                                    }
                                    6 => {
                                        assert_eq!(body["parallel_tool_calls"], true);
                                        parallel = Some(action("files.count"));
                                        assert_eq!(previous["files"][0]["path"], "乙/文档/说明.ts");
                                        (
                                            action("files.read"),
                                            json!({"relativePath":previous["files"][0]["path"]}),
                                        )
                                    }
                                    8 => {
                                        assert_eq!(results[6]["text"], "export const ver = 25");
                                        let messages = body["messages"].as_array().unwrap();
                                        let group = &messages[messages.len() - 3]["tool_calls"];
                                        assert_eq!(group.as_array().unwrap().len(), 2);
                                        assert_eq!(group[1]["id"], "count_parallel");
                                        assert_eq!(previous["count"], 78);
                                        assert_eq!(previous["directories"], 1);
                                        (
                                            "aria_finish",
                                            json!({"text":"项目共 78 个文件，乙/文档/说明.ts 中的版本是 25。"}),
                                        )
                                    }
                                    _ => panic!("unexpected extra tool call"),
                                }
                            }
                            _ if request_id == "estimate-test" => {
                                let messages = body["messages"].as_array().unwrap();
                                assert!(!body.to_string().contains("function run("));
                                if messages.last().unwrap()["role"] == "tool" {
                                    let result: Value = serde_json::from_str(
                                        messages.last().unwrap()["content"].as_str().unwrap(),
                                    )
                                    .unwrap();
                                    assert_eq!(result["total"], 42);
                                    ("aria_finish", json!({"text":"总费用为42元"}))
                                } else {
                                    assert!(body["tools"].to_string().contains("计算总费用"));
                                    ("tool_1", json!({"hours":7,"rate":6}))
                                }
                            }
                            _ => {
                                let messages = body["messages"].to_string();
                                assert!(
                                    messages.contains("资料甲") && messages.contains("资料乙"),
                                    "{messages}"
                                );
                                ("aria_finish", json!({"text":"已读资料甲和资料乙"}))
                            }
                        };
                        let mut calls = vec![
                            json!({"type":"function","id":notice["requestId"],"function":{"name":name,"arguments":args.to_string()}}),
                        ];
                        if let Some(count) = parallel {
                            calls.push(json!({"type":"function","id":"count_parallel","function":{"name":count,"arguments":"{}"}}));
                        }
                        let data=json!({"choices":[{"message":{"tool_calls":calls},"finish_reason":"tool_calls"}]}).to_string();
                        call(&host,&format!("{job}/result"),json!({"ticket":claimed["ticket"],"seq":0,"status":200,"stream":false,"done":true,"data":data})).await;
                    }
                    snapshot = call(&host, &path, Value::Null).await;
                    if request_id == "shell-test"
                        && snapshot["task"]["status"] == "waiting_permission"
                    {
                        let card = &snapshot["task"]["permission"];
                        assert_eq!(card["onceOnly"], true);
                        assert_eq!(card["shellRequest"], true);
                        assert_eq!(card["toolId"], "shell.isolated");
                        let args: Value =
                            serde_json::from_str(card["arguments"].as_str().unwrap()).unwrap();
                        assert_eq!(args, json!({"command":"sort | uniq","stdin":"b\na\nb\n"}));
                        let confirm = json!({"requestId":card["requestId"],"actionId":"shell-once","revision":card["revision"],"choice":"once"});
                        call(&host, &format!("{path}/permission"), confirm).await;
                    }
                    if request_id == "write-test"
                        && snapshot["task"]["status"] == "waiting_permission"
                    {
                        let card = &snapshot["task"]["permission"];
                        assert_eq!(card["onceOnly"], true);
                        assert_eq!(card["writePreview"]["after"], "版本更新");
                        assert!(!nested.join("变更记录.md").exists());
                        let confirm = json!({"requestId":card["requestId"],"actionId":"write-once","writeDigest":card["writeDigest"],"revision":card["revision"],"choice":"once"});
                        call(&host, &format!("{path}/permission"), confirm.clone()).await;
                        call(&host, &format!("{path}/permission"), confirm).await;
                    }
                    if snapshot["task"]["status"] == "completed"
                        && snapshot["messages"].to_string().contains(query)
                    {
                        break;
                    }
                }
                assert_eq!(
                    snapshot["task"]["status"], "completed",
                    "{} {}",
                    request_id, snapshot["task"]
                );
                assert!(snapshot["messages"].to_string().contains("总费用为42元"));
                if request_id == "shell-test" {
                    assert!(snapshot["messages"].to_string().contains("管道已返回两行"));
                    assert!(!snapshot["events"].to_string().contains("sort | uniq"));
                }
                if request_id == "project-test" {
                    assert!(snapshot["messages"].to_string().contains("版本是 25"));
                    assert!(snapshot["task"]["fileChoices"].is_null());
                }
            }
            assert_eq!(
                std::fs::read_to_string(nested.join("变更记录.md")).unwrap(),
                "版本更新"
            );
            assert!(!snapshot["events"].to_string().contains("版本更新"));
            let text = snapshot["messages"].to_string();
            assert!(
                text.contains("资料甲") && text.contains("资料乙"),
                "{} {}",
                text,
                snapshot["task"]
            );
            assert_eq!(
                snapshot["fileScope"]["directories"]
                    .as_array()
                    .unwrap()
                    .len(),
                2
            );
            // Drive an ordinary OpenAI-compatible route through two edits, then undo both.
            let status = online(&host, 2).await;
            let created=call(&host,"conversations/directory",json!({"directory":dirs[0],"version":0,"revision":status["revision"],"forConversation":true,"confirm":true})).await;
            let project = format!(
                "conversations/{}",
                created["conversationId"].as_str().unwrap()
            );
            let chosen=call(&host,&format!("{project}/model"),json!({"revision":0,"modelRouteId":"unconfigured","confirm":true,"id":id,"local":{"format":"openai","contextWindow":32768,"maxOutputTokens":4096}})).await;
            let alias = status["roots"][0]["alias"].as_str().unwrap();
            std::fs::write(
                dir.path().join(alias).join("Makefile"),
                "test:\n\t@grep -q 红茶 *.txt\n",
            )
            .unwrap();
            let root = dir.path().join(alias);
            std::fs::write(root.join("example.txt"), "original").unwrap();
            let settings = json!({"path":"system","env":{"CI":"true"},"timeout":97});
            assert_eq!(
                call(&host, "shell/settings", settings.clone()).await,
                settings
            );
            let workspace = format!("{project}/project");
            let inventory = call(&host, "shell/tools", Value::Null).await;
            assert!(inventory["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["name"] == "git"));
            let listing = call(&host, &workspace, json!({"action":"list","version":1})).await;
            assert!(
                listing["files"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|f| f["path"] == "example.txt"),
                "{listing}"
            );
            let preview = call(
                &host,
                &workspace,
                json!({"action":"read","path":"example.txt","version":1}),
            )
            .await;
            assert_eq!(preview["text"], "original");
            let options = json!({"timeout":96,"env":{"CI":"true"},"path":"system","build":true});
            call(
                &host,
                &workspace,
                json!({"action":"save","version":1,"settings":options,"confirm":true}),
            )
            .await;
            assert_eq!(
                call(&host, &workspace, json!({"action":"options","version":1})).await["settings"],
                options
            );
            scratch_write(&host, &dirs[0], id, &root, true, true).await;
            for approve in [false, true] {
                scratch_write(&host, &dirs[0], id, &root, approve, false).await;
            }
            std::fs::remove_file(root.join("example.txt")).unwrap();
            let file = format!("{alias}.txt");
            let original = format!("龙井茶\n{}尾部", "中文🌊\n".repeat(42000));
            std::fs::write(root.join(&file), &original).unwrap();
            let final_state = repair(&host, &project, &chosen, id, &file, RepairStage::Full).await;
            assert_eq!(final_state["project"]["commands"][0]["result"], "退出码 0");
            let check = &final_state["project"]["lastCheck"];
            assert_eq!(check["exitCode"], 0);
            assert_eq!(check["state"], "succeeded");
            assert!(check["completedAt"].is_number());
            let failed = &final_state["project"]["commands"][1];
            assert_eq!(failed["exitCode"], 2);
            assert_eq!(failed["stale"], true);
            let receipt = format!("{project}/commands/{}/receipt", failed["id"].as_str().unwrap());
            assert!(call(&host, &receipt, json!({})).await["output"]
                .as_str().unwrap().starts_with("退出码 2"));
            let changes = final_state["project"]["changes"].as_array().unwrap();
            assert_eq!(changes.len(), 2, "{final_state}");
            for (change, word) in changes.iter().zip(["红茶", "绿茶"]) {
                let url = format!("{project}/changes/{}", change["id"].as_str().unwrap());
                let preview = call(&host, &format!("{url}/preview"), json!({})).await;
                assert!(preview["after"].as_str().unwrap().starts_with(word));
                call(&host, &format!("{url}/undo"), json!({})).await;
                let undone = call(&host, &project, Value::Null).await;
                assert_eq!(undone["project"]["needsCheck"], true);
                assert_eq!(undone["project"]["lastCheck"]["stale"], true);
            }
            assert_eq!(std::fs::read_to_string(root.join(&file)).unwrap(), original);
            // Leave the failed edit in place and transfer only its directory, never its approval.
            let file = format!("{alias}.txt");
            let failed = repair(&host, &project, &chosen, id, &file, RepairStage::Fail).await;
            assert_eq!(failed["project"]["lastCheck"]["exitCode"], 2);
            let local = "12345678-0000-4000-8000-012345678902";
            let version = "12345678-0000-4000-8000-012345678903";
            call(&host, "drafts", json!({"localId":local,"next":{
                "localId":local,"version":version,"binding":version,"serverRevision":0,"models":[],
                "profile":{"name":"恢复测试","model":"sample","apiKey":"test","proxy":"",
                "baseUrl":"https://model.test/v1","format":"openai","contextWindow":32768,"maxOutputTokens":4096}
            }})).await;
            let binding = format!("local:{version}");
            let mut proposal = json!({"from":{"engine":"direct","conversationId":created["conversationId"]},
                "strategy":"summary","inline":true,
                "to":{"providerId":format!("local:{local}"),"binding":binding,"model":"sample"}});
            let preview = call(&host, "handoff/preview", proposal.clone()).await;
            assert_eq!(
                preview["scope"],
                json!({"state":"selected","target":"direct","tools":["files.read","files.search"],"directories":[{"alias":alias,"path":""}]})
            );
            proposal["revision"] = preview["revision"].clone();
            proposal["confirm"] = json!(true);
            proposal["actionId"] = json!("12345678-0000-4000-8000-012345678904");
            let link = call(&host, "handoff/start", proposal).await;
            assert_eq!(link["status"], "departed", "{link}");
            let target = format!(
                "conversations/{}",
                link["to"]["conversationId"].as_str().unwrap()
            );
            let pending = call(&host, &target, Value::Null).await;
            assert_eq!(pending["fileScope"], failed["fileScope"]);
            assert!(pending["task"].is_null());
            host.stop();
            drop(host);
            tokio::time::sleep(Duration::from_millis(500)).await;
            let reopened = Assistant::launch_with_cli(&runtime, &data, key, None).unwrap();
            assert_eq!(call(&reopened,"shell/settings",Value::Null).await,settings);
            online(&reopened, 2).await;
            let resumed = call(&reopened, &target, Value::Null).await;
            assert_eq!(resumed["fileScope"], pending["fileScope"]);
            assert_eq!(resumed["handoffs"][0]["awaitingMessage"], true);
            let fixed = repair(
                &reopened,
                &target,
                &resumed["conversationModel"],
                &binding,
                &file,
                RepairStage::Resume,
            )
            .await;
            assert_eq!(fixed["project"]["lastCheck"]["exitCode"], 0);
            assert_eq!(fixed["project"]["commands"].as_array().unwrap().len(), 1);
            assert_eq!(fixed["project"]["changes"].as_array().unwrap().len(), 1);
            let change = fixed["project"]["changes"][0]["id"].as_str().unwrap();
            let edit = format!("{target}/changes/{change}");
            call(&reopened, &format!("{edit}/preview"), json!({})).await;
            call(&reopened, &format!("{edit}/undo"), json!({})).await;
            assert!(std::fs::read_to_string(dir.path().join(alias).join(file))
                .unwrap()
                .starts_with("绿茶"));
            assert_eq!(
                call(&reopened, &target, Value::Null).await["project"]["needsCheck"],
                true
            );
            let restored = call(&reopened, &project, Value::Null).await;
            assert_eq!(restored["project"]["lastCheck"]["exitCode"], 2);
            assert_eq!(
                lock(&reopened.local).unwrap().local_state()["modelOrigins"],
                json!(["https://model.test"])
            );
            let library = call(&reopened, "library", Value::Null).await;
            assert_eq!(library["installed"][0]["active"], true);
            assert_eq!(library["installed"][0]["digest"], digest);
            assert_eq!(library["installed"][2]["digest"], skill_digest);
            assert_eq!(library["installed"][2]["active"], true);
            assert_eq!(
                call(&reopened, &path, Value::Null).await["messages"],
                snapshot["messages"]
            );
            let removed = &status["roots"][0];
            std::fs::rename(
                dir.path().join(removed["alias"].as_str().unwrap()),
                dir.path().join("移走"),
            )
            .unwrap();
            let refreshed = call(&reopened, "devices", Value::Null).await;
            assert_eq!(refreshed["roots"].as_array().unwrap().len(), 1);
            assert_ne!(refreshed["roots"][0]["id"], removed["id"]);
            let narrowed = call(&reopened, &path, Value::Null).await;
            let remaining = narrowed["fileScope"]["directories"].as_array().unwrap();
            assert_eq!(remaining.len(), 1);
            assert_eq!(remaining[0]["rootId"], refreshed["roots"][0]["id"]);
            let revoked = call(&reopened, &project, Value::Null).await;
            assert_eq!(revoked["fileScope"]["state"], "revoked");
            // Removing a nested grant must leave its root and sibling usable.
            let root = &refreshed["roots"][0];
            let base = dir.path().join(root["alias"].as_str().unwrap());
            let mut children = vec![];
            for child in ["组/子目录", "保留"] {
                std::fs::create_dir_all(base.join(child)).unwrap();
                let page = call(
                    &reopened,
                    "devices/directories",
                    json!({
                        "rootId": root["id"], "path": child,
                        "revision": refreshed["revision"], "forConversation": true
                    }),
                ).await;
                children
                    .push(json!({"rootId":root["id"],"path":child,"identity":page["identity"]}));
            }
            let selected = call(
                &reopened,
                "conversations/directory",
                json!({
                    "directory": children[0], "additional": [children[1]], "version": 0,
                    "revision": refreshed["revision"], "forConversation": true, "confirm": true
                }),
            ).await;
            let nested = format!(
                "conversations/{}",
                selected["conversationId"].as_str().unwrap()
            );
            std::fs::remove_dir_all(base.join("组")).unwrap();
            let inventory = call(&reopened, "devices", Value::Null).await;
            assert_eq!(inventory["roots"], refreshed["roots"]);
            assert_eq!(inventory["revision"], refreshed["revision"]);
            let reduced = call(&reopened, &nested, Value::Null).await;
            assert_eq!(reduced["fileScope"]["version"], 2);
            assert_eq!(reduced["fileScope"]["pruned"], true);
            assert_eq!(reduced["fileScope"]["directories"][0]["path"], "保留");
            assert_eq!(
                reduced["fileScope"]["directories"]
                    .as_array()
                    .unwrap()
                    .len(),
                1
            );
            std::fs::remove_dir(base.join("保留")).unwrap();
            reopened.stop();
            drop(reopened);
            tokio::time::sleep(Duration::from_millis(500)).await;
            let restarted = Assistant::launch_with_cli(&runtime, &data, key, None).unwrap();
            online(&restarted, 1).await;
            let last = call(&restarted, &nested, Value::Null).await;
            assert_eq!(
                last["fileScope"],
                json!({"version":3,"state":"revoked","pruned":true})
            );
            assert_eq!(
                call(&restarted, &path, Value::Null).await["fileScope"],
                narrowed["fileScope"]
            );
            restarted.stop();
        })
    }
}
