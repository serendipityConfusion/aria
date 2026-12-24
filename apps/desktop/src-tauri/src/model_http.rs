// Reuses reqwest, the engine of Tauri's official HTTP client plugin.
// Only the current Aria chat can invoke this model-specific bridge.
use std::{
    collections::{HashMap, HashSet},
    sync::Mutex,
    time::Duration,
};

use reqwest::header::{HeaderValue, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{ipc::Channel, AppHandle, State, Webview};
use tokio::sync::oneshot;
use url::Url;

const LIMIT: usize = 4 * 1024 * 1024;

#[derive(Default)]
pub struct ModelHttp {
    client: std::sync::OnceLock<reqwest::Client>,
    local: Option<crate::client::Shared>,
    approved: Mutex<HashSet<(String, String)>>,
    active: Mutex<HashMap<String, Option<oneshot::Sender<()>>>>,
    prompt: tokio::sync::Mutex<()>,
}

impl ModelHttp {
    pub(crate) fn with_local(local: crate::client::Shared) -> Self {
        Self {
            local: Some(local),
            ..Self::default()
        }
    }

    // Only the bundled assistant can use durable grants. Compatibility
    // webviews keep their own session permissions.
    fn persistent(&self, home: &Url) -> Option<&crate::client::Shared> {
        self.local
            .as_ref()
            .filter(|_| home.as_str() == super::windows::LOCAL_HOME)
    }

    fn is_allowed(&self, home: &Url, target: &Url) -> Result<bool, &'static str> {
        if let Some(local) = self.persistent(home) {
            return Ok(crate::client::lock(local)
                .map_err(|_| "native-network")?
                .model_origins()
                .contains(&target.origin().ascii_serialization()));
        }
        self.approved
            .lock()
            .map(|grants| grants.contains(&origin_pair(home, target)))
            .map_err(|_| "native-network")
    }

    pub(crate) fn allow(&self, home: &Url, target: &Url) -> Result<(), &'static str> {
        if let Some(local) = self.persistent(home) {
            return crate::client::lock(local)
                .map_err(|_| "native-network")?
                .set_model_origin(&target.origin().ascii_serialization(), true)
                .map_err(|_| "native-network");
        }
        self.approved
            .lock()
            .map_err(|_| "native-network")?
            .insert(origin_pair(home, target));
        Ok(())
    }
}

fn origin_pair(home: &Url, target: &Url) -> (String, String) {
    (
        if home.scheme() == "tauri" {
            "本机助手".to_owned()
        } else {
            home.origin().ascii_serialization()
        },
        target.origin().ascii_serialization(),
    )
}

#[derive(Deserialize)]
pub struct Profile {
    #[serde(default)]
    operation: Operation,
    #[serde(rename = "timeoutSeconds")]
    timeout_seconds: Option<u64>,
    #[serde(rename = "baseUrl")]
    base_url: String,
    format: Format,
    model: String,
    #[serde(rename = "apiKey")]
    api_key: Option<String>,
    #[serde(rename = "anthropicVersion")]
    anthropic_version: Option<String>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Format {
    Openai,
    #[serde(rename = "openai-responses")]
    OpenaiResponses,
    Anthropic,
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Operation {
    #[default]
    Chat,
    List,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Event {
    Response {
        status: u16,
        stream: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        issue: Option<&'static str>,
    },
    Data {
        bytes: String,
    },
    End,
}

fn request_id(id: &str) -> bool {
    id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
}
fn model_url(profile: &Profile, home: &Url) -> Result<Url, &'static str> {
    let base = Url::parse(&profile.base_url).map_err(|_| "destination")?;
    if !matches!(base.scheme(), "http" | "https")
        || base.host().is_none()
        || !base.username().is_empty()
        || base.password().is_some()
        || base.query().is_some()
        || base.fragment().is_some()
        || base.origin() == home.origin()
        || (matches!(profile.operation, Operation::Chat) && profile.model.trim().is_empty())
    {
        return Err("destination");
    }
    let suffix = match (profile.operation, profile.format) {
        (Operation::List, _) => "/models",
        (_, Format::Openai) => "/chat/completions",
        (_, Format::OpenaiResponses) => "/responses",
        (_, Format::Anthropic) => "/messages",
    };
    Url::parse(&format!("{}{suffix}", base.as_str().trim_end_matches('/')))
        .map_err(|_| "destination")
}

async fn approve(
    app: &AppHandle,
    view: &Webview,
    state: &ModelHttp,
    home: &Url,
    url: &Url,
) -> Result<(), &'static str> {
    if !state.is_allowed(home, url)? {
        let _prompt = state.prompt.lock().await;
        if !state.is_allowed(home, url)? {
            let (source, origin) = origin_pair(home, url);
            let (action, detail) = if state.persistent(home).is_some() {
                ("允许并记住", format!("允许本机助手直接连接 {origin}？\n\n这台 Mac 会记住该地址的授权。可在「本机管理 → 连接概览」撤销。"))
            } else {
                ("允许", format!("允许 Aria（{source}）在本次应用运行期间，从这台 Mac 直接访问模型服务 {origin}？"))
            };
            // Anchor the permission prompt to Aria's window. Without a parent,
            // rfd uses a separate macOS system alert.
            let accepted = rfd::AsyncMessageDialog::new()
                .set_parent(&view.window())
                .set_title("允许本机模型连接")
                .set_description(detail)
                .set_buttons(rfd::MessageButtons::OkCancelCustom(
                    action.into(),
                    "取消".into(),
                ))
                .show()
                .await;
            if accepted != rfd::MessageDialogResult::Custom(action.into()) {
                return Err("native-denied");
            }
            // The active view may have changed while the confirmation was open.
            super::windows::with_model_home(app, view, |current| {
                if current != home {
                    return Err("destination");
                }
                state.allow(home, url)
            })?;
        }
    }
    if super::windows::model_home(app, view)? != *home {
        return Err("destination");
    }
    Ok(())
}

#[tauri::command]
pub async fn revoke_model_origin(
    host: State<'_, crate::assistant::Assistant>,
    origin: String,
) -> Result<(), &'static str> {
    crate::client::lock(&host.local)?.set_model_origin(&origin, false)
}

#[tauri::command]
pub async fn model_http(
    app: AppHandle,
    view: Webview,
    state: State<'_, ModelHttp>,
    id: String,
    profile: Profile,
    mut body: serde_json::Map<String, Value>,
    output: Channel<Event>,
) -> Result<(), &'static str> {
    let home = super::windows::model_home(&app, &view)?;
    if !request_id(&id) {
        return Err("destination");
    }
    let url = model_url(&profile, &home)?;
    let timeout = match profile.operation {
        Operation::List => Duration::from_secs(15),
        Operation::Chat => chat_timeout(profile.timeout_seconds)?,
    };
    let client = if let Some(client) = state.client.get() {
        client
    } else {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map_err(|_| "native-network")?;
        state.client.get_or_init(|| client)
    };
    let mut request = match profile.operation {
        Operation::List => client.get(url.clone()).timeout(Duration::from_secs(15)),
        Operation::Chat => client
            .post(url.clone())
            .header(CONTENT_TYPE, "application/json"),
    };
    if let Format::Anthropic = profile.format {
        let version = profile.anthropic_version.as_deref().unwrap_or("2023-06-01");
        let valid = version.len() == 10
            && version.bytes().enumerate().all(|(i, b)| {
                if i == 4 || i == 7 {
                    b == b'-'
                } else {
                    b.is_ascii_digit()
                }
            });
        if !valid {
            return Err("destination");
        }
        request = request.header("anthropic-version", version);
    }
    if let Some(key) = profile
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !key.bytes().all(|b| (33..=126).contains(&b)) {
            return Err("destination");
        }
        let (name, value) = match profile.format {
            Format::Openai | Format::OpenaiResponses => ("authorization", format!("Bearer {key}")),
            Format::Anthropic => ("x-api-key", key.to_owned()),
        };
        let mut value = HeaderValue::from_str(&value).map_err(|_| "destination")?;
        value.set_sensitive(true);
        request = request.header(name, value);
    }
    if matches!(profile.operation, Operation::Chat) {
        body.insert("model".into(), Value::String(profile.model.clone()));
        let serialized = serde_json::to_vec(&body).map_err(|_| "format")?;
        if serialized.len() > LIMIT {
            return Err("size");
        }
        request = request.body(serialized);
    } else if !body.is_empty() {
        return Err("format");
    }
    let (cancel, cancelled) = oneshot::channel();
    {
        let mut active = state.active.lock().map_err(|_| "native-network")?;
        if active.len() >= 4 || active.contains_key(&id) {
            return Err("native-busy");
        }
        active.insert(id.clone(), Some(cancel));
    }
    let result = tokio::select! {
        biased;
        _ = cancelled => Err("cancelled"),
        result = async {
            approve(&app, &view, &state, &home, &url).await?;
            send(request, output, timeout).await
        } => result,
    };
    state
        .active
        .lock()
        .map_err(|_| "native-network")?
        .remove(&id);
    result
}

#[tauri::command]
pub fn cancel_model_http(
    app: AppHandle,
    view: Webview,
    state: State<'_, ModelHttp>,
    id: String,
) -> Result<(), &'static str> {
    super::windows::model_home(&app, &view)?;
    if let Some(cancel) = state
        .active
        .lock()
        .map_err(|_| "native-network")?
        .get_mut(&id)
        .and_then(Option::take)
    {
        let _ = cancel.send(());
    }
    Ok(())
}

fn network(error: reqwest::Error) -> &'static str {
    if error.is_timeout() {
        "timeout"
    } else if error.is_body() || error.is_decode() {
        "native-response"
    } else {
        "native-network"
    }
}

// Never relay error text: providers can echo credentials or submitted content.
fn request_issue(bytes: &[u8]) -> Option<&'static str> {
    let body: Value = serde_json::from_slice(bytes).ok()?;
    let error = body.get("error").unwrap_or(&body);
    let text = ["code", "param", "message"]
        .iter()
        .filter_map(|key| error.get(*key)?.as_str())
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();
    let contains = |terms: &[&str]| terms.iter().any(|term| text.contains(term));
    if contains(&[
        "context_length",
        "context length",
        "context window",
        "too many messages",
        "prompt is too long",
        "input too long",
        "maximum number of messages",
    ]) {
        Some("MODEL_INPUT_LIMIT")
    } else if contains(&[
        "tool_call",
        "tool message",
        "tool choice",
        "tool_choice",
        "role 'tool'",
        "reasoning_content",
    ]) {
        Some("MODEL_TOOL_HISTORY")
    } else if contains(&[
        "reasoning_effort",
        "max_tokens",
        "max_completion_tokens",
        "unsupported parameter",
        "invalid model",
    ]) {
        Some("MODEL_PARAMETER")
    } else {
        None
    }
}

async fn rejection(response: &mut reqwest::Response) -> Option<&'static str> {
    let mut bytes = Vec::new();
    while let Some(part) = response.chunk().await.ok()? {
        if bytes.len() + part.len() > 16384 {
            return None;
        }
        bytes.extend_from_slice(&part);
    }
    request_issue(&bytes)
}

fn chat_timeout(seconds: Option<u64>) -> Result<Duration, &'static str> {
    match seconds.unwrap_or(180) {
        n @ 1..=1800 => Ok(Duration::from_secs(n)),
        _ => Err("destination"),
    }
}

async fn send(
    request: reqwest::RequestBuilder,
    output: Channel<Event>,
    timeout: Duration,
) -> Result<(), &'static str> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let mut deadline = tokio::time::Instant::now() + timeout;
    let mut response = tokio::time::timeout_at(deadline, request.send())
        .await
        .map_err(|_| "timeout")?
        .map_err(network)?;
    let status = response.status();
    let stream = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|value| value.contains("text/event-stream"));
    if status.is_redirection() {
        return Err("native-redirect");
    }
    let report = |event| output.send(event).map_err(|_| "native-channel");
    let issue = if status.as_u16() == 400 {
        tokio::time::timeout(Duration::from_secs(2), rejection(&mut response))
            .await
            .ok()
            .flatten()
    } else {
        None
    };
    report(Event::Response {
        issue,
        status: status.as_u16(),
        stream,
    })?;
    if status.is_success() {
        if response
            .content_length()
            .is_some_and(|size| size > LIMIT as u64)
        {
            return Err("size");
        }
        let mut total = 0;
        while let Some(data) = tokio::time::timeout_at(deadline, response.chunk())
            .await
            .map_err(|_| "timeout")?
            .map_err(network)?
        {
            if stream && !data.is_empty() {
                deadline = tokio::time::Instant::now() + timeout;
            }
            total += data.len();
            if total > LIMIT {
                return Err("size");
            }
            // Keep frames below Tauri's direct IPC limit so CSP needn't allow new destinations.
            for part in data.chunks(4096) {
                report(Event::Data {
                    bytes: STANDARD.encode(part),
                })?;
            }
        }
    }
    report(Event::End)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{client::Local, store::Store, windows::LOCAL_HOME};
    use serde_json::json;

    #[test]
    fn model_timeout_is_bounded_and_legacy_profiles_get_three_minutes() {
        assert_eq!(chat_timeout(None).unwrap().as_secs(), 180);
        assert_eq!(chat_timeout(Some(300)).unwrap().as_secs(), 300);
        assert!(chat_timeout(Some(0)).is_err());
        assert!(chat_timeout(Some(1801)).is_err());
    }

    #[test]
    fn only_known_rejection_categories_cross_the_bridge() {
        assert_eq!(
            request_issue(br#"{"error":{"code":"context_length_exceeded"}}"#),
            Some("MODEL_INPUT_LIMIT")
        );
        assert_eq!(
            request_issue(br#"{"error":{"message":"missing tool_call_id for private input"}}"#),
            Some("MODEL_TOOL_HISTORY")
        );
        assert_eq!(
            request_issue(br#"{"error":{"param":"reasoning_effort"}}"#),
            Some("MODEL_PARAMETER")
        );
        assert_eq!(
            request_issue(br#"{"error":{"message":"private input"}}"#),
            None
        );
        assert_eq!(request_issue(b"not JSON"), None);
    }

    #[test]
    fn local_consent_survives_restart_and_is_scoped_to_the_exact_origin() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("device.sqlite3");
        let open = || {
            let local = Local::new(Store::open(&file, [7; 32]).unwrap(), [6; 32]).unwrap();
            ModelHttp::with_local(local)
        };
        let home = Url::parse(LOCAL_HOME).unwrap();
        let remote = Url::parse("https://workspace.test/").unwrap();
        let list = Url::parse("http://Gateway.test:80/v1/models").unwrap();
        let chat = Url::parse("http://gateway.test/coding/v1/responses").unwrap();
        let state = open();
        assert!(!state.is_allowed(&home, &list).unwrap());
        state.allow(&home, &list).unwrap();
        assert!(!state.is_allowed(&remote, &list).unwrap());
        state.allow(&remote, &list).unwrap();
        assert!(state.is_allowed(&remote, &chat).unwrap());
        drop(state);
        let state = open();
        assert!(state.is_allowed(&home, &chat).unwrap());
        assert!(!state.is_allowed(&remote, &chat).unwrap());
        for other in [
            "https://gateway.test",
            "http://gateway.test:81",
            "http://other.test",
        ] {
            assert!(!state
                .is_allowed(&home, &Url::parse(other).unwrap())
                .unwrap());
        }
        let bytes = std::fs::read(&file).unwrap();
        assert!(!bytes
            .windows(b"gateway.test".len())
            .any(|w| w == b"gateway.test"));
    }

    #[test]
    fn old_config_starts_unapproved_and_a_failed_save_cannot_grant_access() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("device.sqlite3");
        let store = Store::open(&file, [7; 32]).unwrap();
        // Empty grants are omitted on disk, just like the previous config format.
        store.save(&crate::store::Config::default()).unwrap();
        let local = Local::new(store, [6; 32]).unwrap();
        let state = ModelHttp::with_local(local.clone());
        let home = Url::parse(LOCAL_HOME).unwrap();
        let target = Url::parse("https://models.test/v1").unwrap();
        assert!(!state.is_allowed(&home, &target).unwrap());
        rusqlite::Connection::open(file).unwrap().execute_batch(
            "CREATE TRIGGER fail_save BEFORE INSERT ON config BEGIN SELECT RAISE(ABORT, 'read-only'); END;"
        ).unwrap();
        assert!(state.allow(&home, &target).is_err());
        assert!(!state.is_allowed(&home, &target).unwrap());
        assert_eq!(
            local.lock().unwrap().local_state()["modelOrigins"],
            json!([])
        );
    }

    #[test]
    fn revoking_one_origin_takes_effect_immediately_and_after_restart() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("device.sqlite3");
        let open = || Local::new(Store::open(&file, [7; 32]).unwrap(), [6; 32]).unwrap();
        let local = open();
        let home = Url::parse(LOCAL_HOME).unwrap();
        let first = Url::parse("http://localhost:8000/v1/models").unwrap();
        let other = Url::parse("http://localhost:8001/v1/models").unwrap();
        let state = ModelHttp::with_local(local.clone());
        state.allow(&home, &first).unwrap();
        state.allow(&home, &other).unwrap();
        assert_eq!(
            local.lock().unwrap().local_state()["modelOrigins"],
            json!(["http://localhost:8000", "http://localhost:8001"])
        );
        local
            .lock()
            .unwrap()
            .set_model_origin("http://localhost:8000", false)
            .unwrap();
        assert!(!state.is_allowed(&home, &first).unwrap());
        drop(state);
        drop(local);
        let state = ModelHttp::with_local(open());
        assert!(!state.is_allowed(&home, &first).unwrap());
        assert!(state.is_allowed(&home, &other).unwrap());
    }

    #[test]
    fn retired_codex_profiles_cannot_start_native_requests() {
        // Reject before constructing a URL or asking for model-origin approval.
        for operation in ["chat", "list"] {
            let profile = json!({
                "operation": operation,
                "baseUrl": "https://model.test/v1",
                "format": "codex",
                "model": "custom"
            });
            assert!(serde_json::from_value::<Profile>(profile).is_err());
        }
    }

    #[test]
    fn listing_uses_only_the_providers_models_endpoint_and_keeps_legacy_chat_urls() {
        let home = Url::parse("http://localhost:3210/").unwrap();
        for (format, path) in [
            ("openai", "chat/completions"),
            ("openai-responses", "responses"),
            ("anthropic", "messages"),
        ] {
            let mut config = json!({"baseUrl":"http://gateway.test/coding/v1/", "format": format, "model":"test"});
            let profile: Profile = serde_json::from_value(config.clone()).unwrap();
            assert_eq!(
                model_url(&profile, &home).unwrap().path(),
                format!("/coding/v1/{path}")
            );
            config["operation"] = json!("list");
            config["model"] = json!("");
            let profile: Profile = serde_json::from_value(config.clone()).unwrap();
            assert_eq!(
                model_url(&profile, &home).unwrap().as_str(),
                "http://gateway.test/coding/v1/models"
            );
            config["baseUrl"] = json!(home.as_str());
            let profile: Profile = serde_json::from_value(config.clone()).unwrap();
            assert_eq!(model_url(&profile, &home), Err("destination"));
            config["operation"] = json!("other");
            assert!(serde_json::from_value::<Profile>(config).is_err());
        }
    }
}
