// This window inherits the *old* WebKit origin. It can offer one draft for
// native confirmation, never inspect the new store or dispatch chat commands.
use crate::{
    assistant::Assistant,
    client::{lock, Shared},
    store::Result,
};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State, Webview, WebviewUrl, WebviewWindowBuilder};
use url::Url;
const LABEL: &str = "legacy-import";
const ERROR: &str = "无法打开旧版模型导入";
fn source(state: &Shared) -> Result<Url> {
    let mut url = lock(state)?.web_url()?;
    url.set_query(Some("migration=desktop-v1"));
    Ok(url)
}

#[tauri::command]
pub async fn open_migration(app: AppHandle, state: State<'_, Shared>) -> Result<()> {
    open(&app, &state, false)
}
pub fn open(app: &AppHandle, state: &Shared, ephemeral: bool) -> Result<()> {
    if let Some(window) = app.get_webview_window(LABEL) {
        return window.set_focus().map_err(|_| ERROR);
    }
    let target = source(state)?;
    let origin = target.origin().ascii_serialization();
    app.add_capability(
        tauri::ipc::CapabilityBuilder::new(format!("legacy-import:{origin}"))
            .local(false)
            .remote(format!("{origin}/*"))
            .webview(LABEL)
            .permission("allow-import-draft"),
    )
    .map_err(|_| ERROR)?;
    WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(target.clone()))
        .incognito(ephemeral)
        .title(format!("导入旧版模型 · {origin}"))
        .inner_size(640., 550.)
        .initialization_script("Object.defineProperty(window,'__ARIA_MIGRATION__',{value:true})")
        .on_navigation(move |url| url == &target)
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .build()
        .map_err(|_| ERROR)?;
    Ok(())
}

#[tauri::command]
pub async fn import_draft(
    app: AppHandle,
    view: Webview,
    state: State<'_, Shared>,
    host: State<'_, Assistant>,
    item: Value,
) -> Result<()> {
    let current = source(&state)?;
    if view.label() != LABEL
        || view.url().map_err(|_| ERROR)? != current
        || item.to_string().len() > 65536
    {
        return Err(ERROR);
    }
    let address = item["profile"]["baseUrl"]
        .as_str()
        .and_then(|s| Url::parse(s).ok())
        .filter(|url| {
            matches!(url.scheme(), "http" | "https")
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
        })
        .ok_or(ERROR)?;
    let window = app.get_webview_window(LABEL).ok_or(ERROR)?;
    let consent = rfd::AsyncMessageDialog::new()
        .set_parent(&window)
        .set_title("导入旧版模型到这台 Mac？")
        .set_description(format!(
            "来源 {}\n模型服务 {}\n将复制此入口及其密钥，保留旧副本。不会调用模型或切换会话。",
            current.origin().ascii_serialization(),
            address.origin().ascii_serialization()
        ))
        .set_buttons(rfd::MessageButtons::OkCancelCustom(
            "导入".into(),
            "取消".into(),
        ))
        .show()
        .await;
    if consent != rfd::MessageDialogResult::Custom("导入".into()) {
        return Err("已取消导入");
    }
    if view.url().map_err(|_| ERROR)? != current || source(&state)? != current {
        return Err(ERROR);
    }
    let reply = host
        .request(json!({"url":"drafts/import","method":"POST","assistant":"main","body":item}))
        .await?;
    if reply["error"] == "DUPLICATE_MODEL_NAME" {
        return Err("同名配置已存在，请先在本机核对。");
    }
    if !reply["error"].is_null() {
        return Err("导入失败，请核对旧版配置或手动新建。");
    }
    if let Some(chat) = app.get_webview("chat") {
        let _ = chat.eval("window.dispatchEvent(new Event('aria-drafts-changed'))");
    }
    Ok(())
}
