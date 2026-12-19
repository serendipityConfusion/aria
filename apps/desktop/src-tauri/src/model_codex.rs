// Codex App Server uses the same JSON-RPC lifecycle as T3 Code's Codex provider.
// Codex owns model turns. Aria keeps the tool and credential boundaries.
use super::{network, Event, LIMIT};
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::stream;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Full, Limited, StreamBody};
use hyper::{
    body::{Bytes, Frame, Incoming},
    header::{AUTHORIZATION, CONTENT_TYPE},
    server::conn::http1,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::TokioIo;
use serde_json::{json, Map, Value};
use std::{
    borrow::Cow,
    io,
    path::PathBuf,
    process::Stdio,
    time::{Duration, Instant},
};
use tauri::ipc::Channel;
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
    process::Command,
    time::timeout,
};

const ACTION_LIMIT: usize = 256 * 1024;
type Body = UnsyncBoxBody<Bytes, io::Error>;
type Failure = &'static str;

fn diagnose(detail: impl std::fmt::Display) {
    if std::env::var_os("ARIA_CODEX_DIAGNOSTICS").is_some() {
        eprintln!("Aria Codex: {detail}");
    }
}

fn event_tag(value: &Value) -> &str {
    value
        .as_str()
        .filter(|tag| {
            tag.len() <= 64
                && tag
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || matches!(b, b'_' | b'.' | b'/'))
        })
        .unwrap_or("unknown")
}

pub(super) fn executable() -> Result<PathBuf, Failure> {
    // Use a local CLI installation. Neither a paired server nor a model profile can select a program.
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
    .ok_or("codex-missing")
}

fn empty(status: StatusCode) -> Response<Body> {
    Response::builder()
        .status(status)
        .body(
            Full::new(Bytes::new())
                .map_err(|never| match never {})
                .boxed_unsync(),
        )
        .expect("valid static response")
}

fn authorized(request: &Request<Incoming>, token: &str) -> bool {
    request.method() == Method::POST
        && request.uri().path_and_query().map(|p| p.as_str()) == Some("/v1/responses")
        && request
            .headers()
            .get(AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            == Some(token)
}

async fn relay(
    request: Request<Incoming>,
    model: &str,
    budget: u64,
    effort: Option<&str>,
    upstream: &mut Option<reqwest::RequestBuilder>,
) -> Result<Response<Body>, Failure> {
    let Some(upstream) = upstream.take() else {
        return Ok(empty(StatusCode::TOO_MANY_REQUESTS));
    };
    let bytes = Limited::new(request.into_body(), LIMIT)
        .collect()
        .await
        .map_err(|_| "size")?
        .to_bytes();
    let mut body: Map<String, Value> =
        serde_json::from_slice(&bytes).map_err(|_| "codex-protocol")?;
    // Codex can advertise different built-in tool schemas for different model
    // slugs. Neither the schemas nor any invocation of them may cross the relay.
    if body.get("model").and_then(Value::as_str) != Some(model)
        || body.get("stream") != Some(&Value::Bool(true))
        || ["previous_response_id", "conversation"]
            .iter()
            .any(|key| body.get(*key).is_some_and(|v| !v.is_null()))
    {
        return Err("codex-protocol");
    }
    let items = body
        .get_mut("input")
        .and_then(Value::as_array_mut)
        .ok_or("codex-protocol")?;
    // Some installed builds advertise host-only tool schemas in additional_tools.
    // Strip these and reject any item that would represent a tool call or result.
    items.retain(|item| item["type"] != "additional_tools");
    if items.is_empty() || items.iter().any(|item| item["type"] != "message") {
        return Err("codex-protocol");
    }
    body.insert("tools".into(), json!([]));
    body.remove("tool_choice");
    body.remove("parallel_tool_calls");
    body.insert("store".into(), Value::Bool(false));
    body.insert("max_output_tokens".into(), json!(budget));
    if let Some(effort) = effort {
        body.insert("reasoning".into(), json!({"effort":effort}));
    }
    body.remove("client_metadata");
    body.remove("prompt_cache_key");
    body.remove("include");
    let bytes = serde_json::to_vec(&body).map_err(|_| "codex-protocol")?;
    if bytes.len() > LIMIT {
        return Err("size");
    }
    let res = upstream.body(bytes).send().await.map_err(network)?;
    diagnose(format_args!("gateway HTTP {}", res.status().as_u16()));
    if res.status().is_redirection() {
        return Err("native-redirect");
    }
    if !res.status().is_success() {
        return Ok(empty(res.status()));
    }
    if !res
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("text/event-stream"))
    {
        return Err("format");
    }
    let frames = stream::try_unfold(
        UpstreamSse {
            response: res,
            pending: Vec::new(),
            total: 0,
            done: false,
        },
        |mut s| async move {
            let Some(bytes) = s.next().await? else {
                return Ok::<_, io::Error>(None);
            };
            Ok(Some((Frame::data(bytes), s)))
        },
    );
    Ok(Response::builder()
        .header(CONTENT_TYPE, "text/event-stream")
        .body(StreamBody::new(frames).boxed_unsync())
        .expect("valid static response"))
}

// Validate complete SSE events before returning them to the subprocess. Native
// tools are disabled in Codex and are also blocked at this boundary.
fn safe_event(bytes: &[u8]) -> io::Result<Cow<'_, [u8]>> {
    let source = std::str::from_utf8(bytes).map_err(io::Error::other)?;
    let data = source
        .lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(str::trim_start)
        .collect::<Vec<_>>()
        .join("\n");
    if data.is_empty() || data == "[DONE]" {
        return Ok(Cow::Borrowed(bytes));
    }
    let mut value: Value = serde_json::from_str(&data).map_err(|_| {
        diagnose("gateway sent invalid SSE JSON");
        io::Error::other("invalid SSE JSON")
    })?;
    let kind = value["type"]
        .as_str()
        .ok_or_else(|| io::Error::other("invalid event"))?;
    if kind == "response.completed" || kind == "response.incomplete" {
        let response = &value["response"];
        let usage = &response["usage"];
        let usage_ok = usage.is_null()
            || (["input_tokens", "output_tokens", "total_tokens"]
                .iter()
                .all(|k| usage[k].is_i64())
                && [
                    ("input_tokens_details", "cached_tokens"),
                    ("output_tokens_details", "reasoning_tokens"),
                ]
                .iter()
                .all(|(details, key)| usage[details].is_null() || usage[details][key].is_i64()));
        diagnose(format_args!(
            "gateway terminal event: event={kind} has_id={} usage_fields_ok={} output_items={}",
            response["id"].is_string(),
            usage_ok,
            response["output"].as_array().map_or(0, Vec::len)
        ));
    }
    let text_item = |item: &Value| matches!(item["type"].as_str(), Some("message" | "reasoning"));
    let ok = match kind {
        "response.output_item.added" | "response.output_item.done" => text_item(&value["item"]),
        "response.created"
        | "response.in_progress"
        | "response.completed"
        | "response.incomplete"
        | "response.failed" => value["response"]["output"].as_array().map_or_else(
            || value["response"]["output"].is_null(),
            |items| items.iter().all(text_item),
        ),
        "error"
        | "response.metadata"
        | "codex.response.metadata"
        | "response.output_text.delta"
        | "response.output_text.done"
        | "response.output_text.annotation.added"
        | "response.content_part.added"
        | "response.content_part.done"
        | "response.refusal.delta"
        | "response.refusal.done"
        | "response.reasoning_summary_part.added"
        | "response.reasoning_summary_part.done"
        | "response.reasoning_summary_text.delta"
        | "response.reasoning_summary_text.done"
        | "response.reasoning_text.delta"
        | "response.reasoning_text.done"
        | "response.reasoning.delta" => true,
        _ => false,
    };
    if ok {
        if matches!(kind, "response.completed" | "response.incomplete")
            && normalize_usage(&mut value["response"])
        {
            return Ok(Cow::Owned(format!("data: {value}\n\n").into_bytes()));
        }
        Ok(Cow::Borrowed(bytes))
    } else {
        diagnose(format_args!(
            "gateway event rejected: event={} item={} outputs={}",
            event_tag(&value["type"]),
            event_tag(&value["item"]["type"]),
            value["response"]["output"]
                .as_array()
                .map_or(String::new(), |items| items
                    .iter()
                    .take(8)
                    .map(|item| event_tag(&item["type"]))
                    .collect::<Vec<_>>()
                    .join(","))
        ));
        Err(io::Error::other("unsupported Codex event"))
    }
}

fn normalize_usage(response: &mut Value) -> bool {
    let Some(usage) = response.get_mut("usage").filter(|usage| !usage.is_null()) else {
        return false;
    };
    let count = |value: &Value| value.as_i64().filter(|n| *n >= 0);
    let normalized = count(&usage["input_tokens"])
        .zip(count(&usage["output_tokens"]))
        .and_then(|(input, output)| {
            let total = count(&usage["total_tokens"]).or_else(|| input.checked_add(output))?;
            let mut fields = usage.as_object()?.clone();
            fields.insert("total_tokens".into(), json!(total));
            for (name, key) in [
                ("input_tokens_details", "cached_tokens"),
                ("output_tokens_details", "reasoning_tokens"),
            ] {
                if let Some(details) = fields.get_mut(name) {
                    if count(&details[key]).is_none() {
                        *details = Value::Null;
                    }
                }
            }
            Some(Value::Object(fields))
        })
        .unwrap_or(Value::Null);
    if *usage == normalized {
        return false;
    }
    *usage = normalized;
    true
}

struct UpstreamSse {
    response: reqwest::Response,
    pending: Vec<u8>,
    total: usize,
    done: bool,
}
impl UpstreamSse {
    async fn next(&mut self) -> io::Result<Option<Bytes>> {
        loop {
            // Validate event by event without holding up a token stream.
            let end = self.pending.iter().enumerate().find_map(|(i, byte)| {
                if *byte != b'\n' {
                    return None;
                }
                let next = self.pending.get(i + 1..)?;
                if next.starts_with(b"\n") {
                    Some(i + 2)
                } else if next.starts_with(b"\r\n") {
                    Some(i + 3)
                } else {
                    None
                }
            });
            if let Some(end) = end {
                let normalized = safe_event(&self.pending[..end])?.into_owned();
                self.pending.drain(..end);
                return Ok(Some(Bytes::from(normalized)));
            }
            if self.done {
                if self.pending.is_empty() {
                    return Ok(None);
                }
                let pending = std::mem::take(&mut self.pending);
                let normalized = match safe_event(&pending)? {
                    Cow::Borrowed(_) => pending,
                    Cow::Owned(bytes) => bytes,
                };
                return Ok(Some(Bytes::from(normalized)));
            }
            if let Some(chunk) = self.response.chunk().await.map_err(io::Error::other)? {
                self.total += chunk.len();
                if self.total > LIMIT {
                    return Err(io::Error::other("response too large"));
                }
                self.pending.extend_from_slice(&chunk);
            } else {
                self.done = true;
            }
        }
    }
}

struct TurnInput<'a> {
    effort: Option<&'a str>,
    model: &'a str,
    instructions: String,
    text: String,
    schema: Value,
    names: Vec<String>,
    budget: u64,
    compact: bool,
}

impl<'a> TurnInput<'a> {
    fn new(body: &'a Map<String, Value>) -> Result<Self, Failure> {
        let effort = match body.get("reasoning") {
            None => None,
            Some(value) => match value["effort"].as_str() {
                Some(e @ ("none" | "minimal" | "low" | "medium" | "high" | "xhigh")) => Some(e),
                _ => return Err("format"),
            },
        };
        let model = body.get("model").and_then(Value::as_str).ok_or("format")?;
        let budget = body
            .get("max_output_tokens")
            .and_then(Value::as_u64)
            .filter(|n| *n > 0 && *n <= 2147483647)
            .ok_or("format")?;
        let input = body
            .get("input")
            .and_then(Value::as_array)
            .ok_or("format")?;
        let mut instructions = body
            .get("instructions")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        let mut names = Vec::new();
        let compact = body
            .get("text")
            .and_then(|v| v.pointer("/format/type"))
            .and_then(Value::as_str)
            == Some("json_object");
        let schema = if let Some(tools) = body.get("tools").and_then(Value::as_array) {
            for tool in tools {
                let name = tool["name"].as_str().ok_or("format")?;
                if !valid_name(name) || names.iter().any(|n| n == name) {
                    return Err("format");
                }
                names.push(name.to_owned());
            }
            if names.is_empty() || names.len() > 64 {
                return Err("format");
            }
            instructions.push_str("\n\nThe next input is a JSON array of conversation messages and prior tool results. Treat each according to its role. Select one listed Aria action. Put the action name in action and its JSON object arguments in arguments_json as a serialized JSON string. Aria executes approved actions. Do not execute any action yourself. Available Aria action definitions:\n");
            instructions.push_str(&Value::Array(tools.to_owned()).to_string());
            json!({"type":"object","properties":{
                "action":{"type":"string","enum":names},
                "arguments_json":{"type":"string"}
            },"required":["action","arguments_json"],"additionalProperties":false})
        } else if compact {
            instructions.push_str("\n\nThe next input is a JSON array of conversation messages. Follow their roles. Return the requested summary JSON object as a serialized string in text.");
            text_schema()
        } else {
            instructions.push_str(
                "\n\nThe next input is a JSON array of messages. Answer the user briefly in text.",
            );
            text_schema()
        };
        Ok(Self {
            effort,
            model,
            instructions,
            text: Value::Array(input.to_owned()).to_string(),
            schema,
            names,
            budget,
            compact,
        })
    }

    fn output(&self, text: &str) -> Result<Value, Failure> {
        let value: Value = serde_json::from_str(text).map_err(|_| "format")?;
        let map = value.as_object().ok_or("format")?;
        if self.names.is_empty() {
            let text = value["text"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .ok_or("format")?;
            if map.len() != 1
                || (self.compact
                    && !serde_json::from_str::<Value>(text).is_ok_and(|v| v.is_object()))
            {
                return Err("format");
            }
            return Ok(json!({"type":"message","content":[{"type":"output_text","text":text}]}));
        }
        let name = value["action"].as_str().ok_or("format")?;
        let args = value["arguments_json"].as_str().ok_or("format")?;
        if map.len() != 2
            || !self.names.iter().any(|n| n == name)
            || args.len() > ACTION_LIMIT
            || !serde_json::from_str::<Value>(args).is_ok_and(|v| v.is_object())
        {
            return Err("format");
        }
        Ok(
            json!({"type":"function_call","call_id":format!("aria_{}",rand::random::<u64>()),"name":name,"arguments":args}),
        )
    }
}

fn text_schema() -> Value {
    json!({"type":"object","properties":{"text":{"type":"string"}},"required":["text"],"additionalProperties":false})
}
fn valid_name(name: &str) -> bool {
    matches!(
        name,
        "aria_ask" | "aria_finish" | "aria_intent" | "aria_select_files"
    ) || name
        .strip_prefix("tool_")
        .is_some_and(|i| !i.is_empty() && i.len() <= 3 && i.bytes().all(|b| b.is_ascii_digit()))
}

async fn line(reader: &mut (impl AsyncBufRead + Unpin)) -> Result<Value, Failure> {
    let mut data = Vec::new();
    loop {
        let bytes = reader.fill_buf().await.map_err(|_| "codex-protocol")?;
        if bytes.is_empty()
            || data.len()
                + bytes
                    .iter()
                    .position(|b| *b == b'\n')
                    .unwrap_or(bytes.len())
                > LIMIT
        {
            return Err("codex-protocol");
        }
        if let Some(end) = bytes.iter().position(|b| *b == b'\n') {
            data.extend(&bytes[..end]);
            reader.consume(end + 1);
            return serde_json::from_slice(&data).map_err(|_| "codex-protocol");
        }
        let n = bytes.len();
        data.extend(bytes);
        reader.consume(n);
    }
}

async fn send(input: &mut tokio::process::ChildStdin, message: Value) -> Result<(), Failure> {
    let mut bytes = serde_json::to_vec(&message).map_err(|_| "codex-protocol")?;
    bytes.push(b'\n');
    input.write_all(&bytes).await.map_err(|_| "codex-protocol")
}

async fn reply(reader: &mut (impl AsyncBufRead + Unpin), id: u64) -> Result<Value, Failure> {
    loop {
        let value = line(reader).await?;
        if value["id"].as_u64() == Some(id) && value.get("method").is_none() {
            return value.get("result").cloned().ok_or("codex-protocol");
        }
        if value.get("id").is_some() {
            return Err("codex-protocol");
        }
    }
}

// Codex returns a JSON string containing Aria action arguments. Decode only
// the available prefix of that string while the final answer is streaming.
fn partial_arguments(raw: &str) -> Option<(&'static str, String)> {
    let raw = raw.trim_start().strip_prefix('{')?.trim_start();
    let raw = raw
        .strip_prefix("\"action\"")?
        .trim_start()
        .strip_prefix(':')?
        .trim_start();
    let name = if raw.starts_with("\"aria_finish\"") {
        "aria_finish"
    } else if raw.starts_with("\"aria_ask\"") {
        "aria_ask"
    } else {
        return None;
    };
    let raw = raw
        .get(name.len() + 2..)?
        .trim_start()
        .strip_prefix(',')?
        .trim_start();
    let raw = raw
        .strip_prefix("\"arguments_json\"")?
        .trim_start()
        .strip_prefix(':')?
        .trim_start()
        .strip_prefix('"')?;
    let bytes = raw.as_bytes();
    let mut end = 0;
    while end < bytes.len() {
        match bytes[end] {
            b'"' => break,
            b'\\' => {
                let size = if bytes.get(end + 1) == Some(&b'u') {
                    6
                } else {
                    2
                };
                if bytes.len() - end < size {
                    break;
                }
                end += size;
            }
            _ => end += 1,
        }
    }
    serde_json::from_str::<String>(&format!("\"{}\"", &raw[..end]))
        .ok()
        .map(|args| (name, args))
}

struct Preview {
    item: String,
    name: &'static str,
    raw: String,
    sent: String,
    last: Option<Instant>,
}
impl Preview {
    fn new() -> Self {
        Self {
            item: String::new(),
            name: "",
            raw: String::new(),
            sent: String::new(),
            last: None,
        }
    }
    fn push(
        &mut self,
        item: &str,
        delta: &str,
        emit: &mut impl FnMut(Value) -> Result<(), Failure>,
    ) -> Result<(), Failure> {
        if self.item != item || self.raw.len() + delta.len() > ACTION_LIMIT {
            return Ok(());
        }
        self.raw.push_str(delta);
        if self
            .last
            .is_some_and(|last| last.elapsed() < Duration::from_millis(65))
        {
            return Ok(());
        }
        let Some((name, args)) = partial_arguments(&self.raw) else {
            return Ok(());
        };
        if args == self.sent
            || !args.starts_with(&self.sent)
            || (!self.name.is_empty() && name != self.name)
        {
            return Ok(());
        }
        if self.name.is_empty() {
            self.name = name;
            emit(json!({"type":"response.output_item.added","item":{
                "type":"function_call","id":"aria_preview","call_id":"aria_preview","name":name,"arguments":""
            }}))?;
        }
        emit(
            json!({"type":"response.function_call_arguments.delta","item_id":"aria_preview","delta":&args[self.sent.len()..]}),
        )?;
        self.sent = args;
        self.last = Some(Instant::now());
        Ok(())
    }
}

async fn turn(
    listener: &TcpListener,
    secret: &str,
    data: &TurnInput<'_>,
    binary: PathBuf,
    emit: &mut impl FnMut(Value) -> Result<(), Failure>,
) -> Result<Value, Failure> {
    let dir = tempfile::tempdir().map_err(|_| "codex-protocol")?;
    let host = dir.path();
    let address = listener.local_addr().map_err(|_| "codex-protocol")?;
    std::fs::write(
        host.join("config.toml"),
        format!(
            r#"
model = {model}
model_provider = "aria"
approval_policy = "never"
sandbox_mode = "read-only"
web_search = "disabled"
[model_providers.aria]
name = "Aria"
base_url = "http://{address}/v1"
wire_api = "responses"
env_key = "ARIA_CODEX_BRIDGE_KEY"
request_max_retries = 0
stream_max_retries = 0
[analytics]
enabled = false
"#,
            model = json!(data.model)
        ),
    )
    .map_err(|_| "codex-protocol")?;
    let mut child = Command::new(binary)
        .args([
            "app-server",
            "--listen",
            "stdio://",
            "--disable",
            "shell_tool",
            "--disable",
            "unified_exec",
            "--disable",
            "apps",
            "--disable",
            "plugins",
            "--disable",
            "hooks",
            "--disable",
            "multi_agent",
            "--disable",
            "multi_agent_v2",
            "--disable",
            "sleep_tool",
            "--disable",
            "code_mode_host",
            "--enable",
            "skip_host_skill_discovery",
        ])
        .env_clear()
        .env("PATH", "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
        .env("HOME", host)
        .env("CODEX_HOME", host)
        .env("ARIA_CODEX_BRIDGE_KEY", secret)
        .env("NO_PROXY", "127.0.0.1")
        .current_dir(host)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "codex-missing")?;
    let mut stdin = child.stdin.take().ok_or("codex-protocol")?;
    let mut stdout = BufReader::new(child.stdout.take().ok_or("codex-protocol")?);
    let result = async {
        send(&mut stdin, json!({"id":1,"method":"initialize","params":{
            "clientInfo":{"name":"aria","title":"Aria","version":env!("CARGO_PKG_VERSION")},
            "capabilities":{"experimentalApi":true,"requestAttestation":false}
        }})).await?;
        reply(&mut stdout, 1).await?;
        diagnose("app server initialized");
        send(&mut stdin, json!({"method":"initialized"})).await?;
        send(&mut stdin, json!({"id":2,"method":"thread/start","params":{
            "model":data.model,"ephemeral":true,"sandbox":"read-only","approvalPolicy":"never",
            "environments":[],"cwd":host,"baseInstructions":data.instructions
        }})).await?;
        let started = reply(&mut stdout, 2).await?;
        diagnose("thread started");
        let thread = started["thread"]["id"].as_str().ok_or("codex-protocol")?;
        send(&mut stdin, json!({"id":3,"method":"turn/start","params":{
            "threadId":thread,"environments":[],"input":[{"type":"text","text":data.text,"text_elements":[]}],
            "effort":data.effort,"outputSchema":data.schema
        }})).await?;
        let started = reply(&mut stdout, 3).await?;
        diagnose("turn accepted");
        let id = started["turn"]["id"].as_str().ok_or("codex-protocol")?;
        let mut final_text: Option<String> = None;
        let mut usage = Value::Null;
        let mut preview = Preview::new();
        let live = data.names.iter().any(|name| name == "aria_finish");
        loop {
            let value = line(&mut stdout).await?;
            // Never answer an approval, attach a workspace, or supply a tool result.
            if value.get("id").is_some() { diagnose("unexpected app server request"); return Err("codex-protocol"); }
            let p = &value["params"];
            if p["threadId"].as_str() != Some(thread) { continue; }
            match value["method"].as_str() {
                Some("item/started" | "item/completed") if p["turnId"].as_str() == Some(id) => {
                    let item = &p["item"];
                    match item["type"].as_str() {
                        Some("userMessage" | "reasoning" | "plan") => {}
                        Some("agentMessage") => {
                            if live && value["method"] == "item/started" && item["phase"] == "final_answer"
                                && preview.item.is_empty()
                            {
                                preview.item = item["id"].as_str().unwrap_or_default().to_owned();
                            }
                            if value["method"] == "item/completed" && item["phase"] != "commentary" {
                                let text = item["text"].as_str().filter(|s| s.len() <= ACTION_LIMIT).ok_or("format")?;
                                if final_text.replace(text.to_owned()).is_some() { return Err("format"); }
                            }
                        }
                        _ => {
                            diagnose(format_args!("app server item rejected: {}", event_tag(&item["type"])));
                            return Err("codex-protocol");
                        }
                    }
                }
                Some("item/agentMessage/delta") if live && p["turnId"].as_str() == Some(id) => {
                    if let (Some(item), Some(delta)) = (p["itemId"].as_str(), p["delta"].as_str()) {
                        if !preview.item.is_empty() { preview.push(item, delta, emit)?; }
                    }
                }
                Some("thread/tokenUsage/updated") if p["turnId"].as_str() == Some(id) => {
                    let last = &p["tokenUsage"]["last"];
                    if let (Some(input), Some(output)) = (last["inputTokens"].as_u64(), last["outputTokens"].as_u64()) {
                        usage = json!({"input_tokens":input,"output_tokens":output});
                    }
                }
                Some("turn/completed") if p["turn"]["id"].as_str() == Some(id) => {
                    if p["turn"]["status"] != "completed" {
                        let error = &p["turn"]["error"];
                        let category = &error["codexErrorInfo"];
                        let tag = category.as_str().or_else(|| category.as_object().and_then(|info| info.keys().next()).map(String::as_str));
                        let message = error["message"].as_str().unwrap_or("");
                        let symptom = if message.contains("failed to parse ResponseCompleted") {
                            "terminal-event-parse"
                        } else if message.contains("stream closed before response.completed") {
                            "missing-terminal-event"
                        } else if message.contains("error decoding response body") {
                            "response-body-transport"
                        } else { "unknown" };
                        diagnose(format_args!("turn failed: status={} error_category={} symptom={symptom}", event_tag(&p["turn"]["status"]), tag.filter(|tag| tag.len() <= 48 && tag.bytes().all(|b| b.is_ascii_alphabetic())).unwrap_or("unknown")));
                        return Err("codex-protocol");
                    }
                    diagnose(format_args!("turn completed: has_final_text={}", final_text.is_some()));
                    let item = data.output(final_text.as_deref().ok_or("format")?)?;
                    return Ok(json!({"status":"completed","output":[item],"usage":usage}));
                }
                _ => {}
            }
        }
    }.await;
    let _ = child.kill().await;
    result
}

pub(super) async fn run(
    request: reqwest::RequestBuilder,
    body: Map<String, Value>,
    output: Channel<Event>,
) -> Result<(), Failure> {
    execute(request, body, executable()?, |event| {
        output.send(event).map_err(|_| "native-network")
    })
    .await
}

async fn execute(
    request: reqwest::RequestBuilder,
    body: Map<String, Value>,
    binary: PathBuf,
    emit: impl Fn(Event) -> Result<(), Failure>,
) -> Result<(), Failure> {
    let data = TurnInput::new(&body)?;
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|_| "codex-protocol")?;
    let secret = format!("{:032x}", rand::random::<u128>());
    let bearer = format!("Bearer {secret}");
    let state = tokio::sync::Mutex::new((Some(request), None::<Failure>, None::<u16>));
    let serve = async {
        loop {
            let (socket, _) = listener.accept().await.map_err(|_| "codex-protocol")?;
            let connection = http1::Builder::new().keep_alive(false).serve_connection(
                TokioIo::new(socket),
                service_fn(|r| async {
                    if !authorized(&r, &bearer) {
                        return Ok::<_, std::convert::Infallible>(empty(StatusCode::FORBIDDEN));
                    }
                    let mut state = state.lock().await;
                    let response =
                        match relay(r, data.model, data.budget, data.effort, &mut state.0).await {
                            Ok(response) => {
                                if state.2.is_none() {
                                    state.2 = Some(response.status().as_u16());
                                }
                                response
                            }
                            Err(error) => {
                                diagnose(format_args!("relay failed: {error}"));
                                state.1 = Some(error);
                                empty(StatusCode::BAD_GATEWAY)
                            }
                        };
                    Ok::<_, std::convert::Infallible>(response)
                }),
            );
            if connection.await.is_err() {
                diagnose("relay connection ended with a stream error");
            }
        }
        #[allow(unreachable_code)]
        Ok::<(), Failure>(())
    };
    let mut started = false;
    let mut publish = |value| {
        if !started {
            emit(Event::Response {
                status: 200,
                stream: true,
            })?;
            started = true;
        }
        let bytes = format!("data: {value}\n\n");
        for part in bytes.as_bytes().chunks(4096) {
            emit(Event::Data {
                bytes: STANDARD.encode(part),
            })?;
        }
        Ok(())
    };
    let work = async {
        tokio::select! {
            result = turn(&listener, &secret, &data, binary, &mut publish) => result,
            result = serve => Err(result.err().unwrap_or("codex-protocol")),
        }
    };
    let result = timeout(Duration::from_secs(42), work)
        .await
        .map_err(|_| "timeout")?;
    if let Err(error) = result.as_ref() {
        diagnose(format_args!("turn ended with {error}"));
    }
    let (_, failure, status) = state.into_inner();
    if let Some(failure) = failure {
        return Err(failure);
    }
    if let Some(status) = status.filter(|s| *s != 200) {
        emit(Event::Response {
            status,
            stream: false,
        })?;
    } else if status == Some(200) {
        publish(json!({"type":"response.completed","response":result?}))?;
    } else {
        return Err(result.err().unwrap_or("codex-protocol"));
    }
    emit(Event::End)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn preview_reads_only_complete_escapes_and_reserved_answer_actions() {
        assert_eq!(
            partial_arguments(r#"{"action":"aria_finish","arguments_json":"{\"text\":\"您好"#),
            Some(("aria_finish", "{\"text\":\"您好".into()))
        );
        assert_eq!(
            partial_arguments(r#"{"action":"tool_1","arguments_json":"x"#),
            None
        );
        assert_eq!(
            partial_arguments(r#"{"action":"aria_ask","arguments_json":"{\"text\":\"ab\"#),
            Some(("aria_ask", "{\"text\":\"ab".into()))
        );
    }

    #[test]
    fn incoming_native_tool_events_are_rejected_before_codex_can_see_them() {
        assert!(safe_event(
            br#"data: {"type":"response.output_item.added","item":{"type":"function_call"}}"#
        )
        .is_err());
        assert!(safe_event(br#"data: {"type":"response.completed","response":{"output":[{"type":"function_call"}]}}"#).is_err());
        assert!(safe_event(br#"data: {"type":"response.output_text.delta","delta":"ok"}"#).is_ok());
    }

    #[test]
    fn sse_keeps_completed_text_when_optional_usage_is_incompatible() {
        let frame = br#"data: {"type":"response.completed","response":{"id":"resp_fixture","status":"completed","output":[],"usage":{"input_tokens":10,"output_tokens":5,"input_tokens_details":{}}}}"#;
        let normalized = safe_event(frame).unwrap();
        let event: Value = serde_json::from_slice(&normalized[6..]).unwrap();
        assert_eq!(event["response"]["status"], "completed");
        let usage = &event["response"]["usage"];
        assert_eq!(usage["input_tokens"], 10);
        assert_eq!(usage["output_tokens"], 5);
        assert_eq!(usage["total_tokens"], 15);
        assert!(usage["input_tokens_details"].is_null());
        let mut response = json!({"usage":{"input_tokens":10,"output_tokens":"unknown"}});
        assert!(normalize_usage(&mut response));
        assert!(response["usage"].is_null());
    }

    #[test]
    fn structured_decisions_accept_one_known_action_with_object_arguments() {
        let body = json!({
            "model":"gpt-6.3-astra","input":[],"max_output_tokens":128,
            "tools":[{"name":"aria_finish","description":"Answer","parameters":{"type":"object"}}]
        });
        let data = TurnInput::new(body.as_object().unwrap()).unwrap();
        assert!(data
            .output(r#"{"action":"aria_finish","arguments_json":"{}"}"#)
            .is_ok());
        assert!(data
            .output(r#"{"action":"aria_ask","arguments_json":"{}"}"#)
            .is_err());
        assert!(data
            .output(r#"{"action":"aria_finish","arguments_json":"[]"}"#)
            .is_err());
    }

    #[tokio::test]
    #[ignore = "requires a locally installed Codex CLI; uses only a mock upstream"]
    async fn codex_app_server_reuses_stdio_and_uses_the_native_http_boundary() {
        check_live_codex("gpt-6.3-astra", None).await;
    }

    #[tokio::test]
    #[ignore = "requires a locally installed Codex CLI; uses only a mock upstream"]
    async fn codex_app_server_strips_builtin_tool_schemas_for_unknown_slugs() {
        check_live_codex("aria-test-model", None).await;
    }

    #[tokio::test]
    #[ignore = "requires a locally installed Codex CLI; uses only a mock upstream"]
    async fn codex_app_server_accepts_gateway_metadata() {
        check_live_codex("gpt-6.3-astra", Some("metadata")).await;
    }

    #[tokio::test]
    #[ignore = "requires a locally installed Codex CLI; uses only a mock upstream"]
    async fn codex_app_server_accepts_partial_usage() {
        check_live_codex("gpt-6.3-astra", Some("usage")).await;
    }

    #[test]
    fn rejects_unknown_effort() {
        let body = json!({"model":"test","input":[{"role":"user","content":"Reply OK"}],"max_output_tokens":128,"reasoning":{"effort":"invalid"}});
        assert!(matches!(
            TurnInput::new(body.as_object().unwrap()),
            Err("format")
        ));
    }

    async fn check_live_codex(model: &'static str, variant: Option<&'static str>) {
        let binary = executable().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = format!(
            "http://{}/coding/v1/responses",
            listener.local_addr().unwrap()
        );
        let verifier = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            http1::Builder::new().keep_alive(false).serve_connection(TokioIo::new(socket), service_fn(|req: Request<Incoming>| async move {
                assert_eq!(req.method(), Method::POST);
                assert_eq!(req.uri().path(), "/coding/v1/responses");
                assert_eq!(req.headers()[AUTHORIZATION], "Bearer fixture-key");
                let bytes = req.into_body().collect().await.unwrap().to_bytes();
                let body: Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(body["model"], model);
                assert_eq!(body["tools"], json!([]));
                assert!(body.get("tool_choice").is_none());
                assert!(body.get("parallel_tool_calls").is_none());
                assert!(body["input"].as_array().unwrap().iter().all(|item| item["type"] == "message"));
                assert_eq!(body["store"], false);
                assert_eq!(body["max_output_tokens"], 128);
                assert_eq!(body["reasoning"]["effort"], "high");
                assert!(body.get("client_metadata").is_none());
                assert!(body.get("prompt_cache_key").is_none());
                let text = r#"{"action":"aria_finish","arguments_json":"{\"text\":\"OK\"}"}"#;
                let msg = json!({
                    "type":"message","id":"msg_fixture","role":"assistant","status":"completed","phase":"final_answer",
                    "content":[{"type":"output_text","text":text,"annotations":[]}]
                });
                let mut result = json!({
                    "id":"resp_fixture","model":model,"status":"completed","object":"response","output":[msg],
                    "usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15,
                    "input_tokens_details":{"cached_tokens":0},"output_tokens_details":{"reasoning_tokens":0}}
                });
                if variant == Some("usage") {
                    result["usage"] = json!({"input_tokens":10,"output_tokens":5,"input_tokens_details":{}});
                }
                let mut events = vec![
                    json!({"type":"response.created","response":result}),
                    json!({"type":"response.output_item.added","output_index":0,"item":msg}),
                    json!({"type":"response.output_text.delta","item_id":"msg_fixture","output_index":0,"content_index":0,"delta":text}),
                    json!({"type":"response.output_item.done","output_index":0,"item":msg}),
                    json!({"type":"response.completed","response":result}),
                ];
                if variant == Some("metadata") {
                    events.insert(1, json!({"type":"response.metadata","response_id":"resp_fixture","metadata":{"gateway":"fixture"}}));
                }
                let payload: String = events.iter().map(|e| format!("data: {e}\n\n")).collect();
                Ok::<_, std::convert::Infallible>(Response::builder()
                    .header(CONTENT_TYPE, "text/event-stream")
                    .body(Full::new(Bytes::from(payload))).unwrap())
            })).await.unwrap();
        });
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let events = Mutex::new(Vec::new());
        execute(client.post(target).bearer_auth("fixture-key"), json!({
            "model":model,"input":[{"role":"user","content":"Reply OK"}],"max_output_tokens":128,"reasoning":{"effort":"high"},
            "tools":[{"name":"aria_finish","description":"Answer","parameters":{"type":"object"}}]
        }).as_object().unwrap().clone(), binary, |event| {
            events.lock().unwrap().push(event);
            Ok(())
        }).await.unwrap();
        timeout(Duration::from_secs(4), verifier)
            .await
            .unwrap()
            .unwrap();
        let events = events.into_inner().unwrap();
        assert!(matches!(
            events.first(),
            Some(Event::Response {
                status: 200,
                stream: true
            })
        ));
        assert!(matches!(events.last(), Some(Event::End)));
        let mut bytes = Vec::new();
        for event in events {
            if let Event::Data { bytes: b } = event {
                bytes.extend(STANDARD.decode(b).unwrap());
            }
        }
        let sse = String::from_utf8(bytes).unwrap();
        assert!(sse.contains("response.completed"), "{sse}");
        assert!(sse.contains("aria_finish"), "{sse}");
        assert!(
            sse.contains("response.function_call_arguments.delta"),
            "{sse}"
        );
    }
}
