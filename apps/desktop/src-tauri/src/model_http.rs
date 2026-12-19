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

#[path = "model_codex.rs"]
mod model_codex;

pub(crate) fn codex_binary() -> Option<std::path::PathBuf> {
    model_codex::executable().ok()
}

const LIMIT: usize = 4 * 1024 * 1024;

#[derive(Default)]
pub struct ModelHttp {
    client: std::sync::OnceLock<reqwest::Client>,
    approved: Mutex<HashSet<(String, String)>>,
    active: Mutex<HashMap<String, Option<oneshot::Sender<()>>>>,
    prompt: tokio::sync::Mutex<()>,
}

impl ModelHttp {
    pub(crate) fn allow(&self, home: &Url, target: &Url) -> Result<(), &'static str> {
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
    Codex,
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
    Response { status: u16, stream: bool },
    Data { bytes: String },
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
        (_, Format::OpenaiResponses | Format::Codex) => "/responses",
        (_, Format::Anthropic) => "/messages",
    };
    Url::parse(&format!("{}{suffix}", base.as_str().trim_end_matches('/')))
        .map_err(|_| "destination")
}

pub(crate) async fn approve(
    app: &AppHandle,
    view: &Webview,
    state: &ModelHttp,
    home: &Url,
    url: &Url,
) -> Result<(), &'static str> {
    let grant = origin_pair(home, url);
    let approved = || {
        state
            .approved
            .lock()
            .map(|grants| grants.contains(&grant))
            .map_err(|_| "native-network")
    };
    if !approved()? {
        let _prompt = state.prompt.lock().await;
        if !approved()? {
            // Anchor the permission prompt to Aria's window. Without a parent,
            // rfd uses a separate macOS system alert.
            let accepted = rfd::AsyncMessageDialog::new()
                .set_parent(&view.window())
                .set_title("允许本机模型连接")
                .set_description(format!(
                    "允许 Aria（{}）在本次应用运行期间，从这台 Mac 直接访问模型服务 {}？",
                    grant.0, grant.1,
                ))
                .set_buttons(rfd::MessageButtons::OkCancelCustom(
                    "允许".into(),
                    "取消".into(),
                ))
                .show()
                .await;
            if accepted != rfd::MessageDialogResult::Custom("允许".into()) {
                return Err("native-denied");
            }
            // The paired server may have changed while the confirmation was open.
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
    let client = if let Some(client) = state.client.get() {
        client
    } else {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(42))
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
            Format::Openai | Format::OpenaiResponses | Format::Codex => {
                ("authorization", format!("Bearer {key}"))
            }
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
        if !matches!(profile.format, Format::Codex) {
            request = request.body(serialized);
        }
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
            if matches!((profile.operation, profile.format), (Operation::Chat, Format::Codex)) {
                model_codex::run(request, body, output).await
            } else {
                send(request, output).await
            }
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

pub fn reset(app: &AppHandle) {
    use tauri::Manager;
    let Some(state) = app.try_state::<ModelHttp>() else {
        return;
    };
    if let Ok(mut grants) = state.approved.lock() {
        grants.clear();
    }
    if let Ok(mut active) = state.active.lock() {
        for cancel in active.values_mut() {
            cancel.take();
        }
    };
}

fn network(error: reqwest::Error) -> &'static str {
    if error.is_timeout() {
        "timeout"
    } else {
        "native-network"
    }
}

async fn send(
    request: reqwest::RequestBuilder,
    output: Channel<Event>,
) -> Result<(), &'static str> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let mut response = request.send().await.map_err(network)?;
    let status = response.status();
    let stream = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|value| value.contains("text/event-stream"));
    if status.is_redirection() {
        return Err("native-redirect");
    }
    let report = |event| output.send(event).map_err(|_| "native-network");
    report(Event::Response {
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
        while let Some(data) = response.chunk().await.map_err(network)? {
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
    use serde_json::json;

    #[test]
    fn listing_uses_only_the_providers_models_endpoint_and_keeps_legacy_chat_urls() {
        let home = Url::parse("http://localhost:3210/").unwrap();
        for (format, path) in [
            ("openai", "chat/completions"),
            ("openai-responses", "responses"),
            ("codex", "responses"),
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
