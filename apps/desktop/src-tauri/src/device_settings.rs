// Local settings are handled before assistant requests can reach the runtime or a server.
// Only the visible category's projection is returned. Native prompts own destructive actions.
use crate::{assistant::Assistant, client, folder::Folder, store::Result, windows};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Webview};
use url::Url;

const FORBIDDEN: &str = "FORBIDDEN";

#[derive(Debug, PartialEq, Clone, Copy)]
enum Page {
    Overview,
    Devices,
    Connection,
    Models,
    About,
}
fn page(url: &Url) -> Result<Page> {
    let mut pages = url.query_pairs().filter(|(k, _)| k == "page");
    let (_, name) = pages.next().ok_or(FORBIDDEN)?;
    if pages.next().is_some() {
        return Err(FORBIDDEN);
    }
    match name.as_ref() {
        "settings" => Ok(Page::Overview),
        "devices" => Ok(Page::Devices),
        "connection" => Ok(Page::Connection),
        "models"
            if !url
                .query_pairs()
                .any(|(k, v)| k == "tab" && v == "workspace") =>
        {
            Ok(Page::Models)
        }
        "about" => Ok(Page::About),
        _ => Err(FORBIDDEN),
    }
}

#[derive(Deserialize, Debug)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Change {
    AddFolder { alias: String, exclude: Vec<String> },
    RemoveFolder { id: String },
    RevokeOrigin { origin: String },
}
fn parse(active: Page, payload: &Value) -> Result<Option<Change>> {
    if !payload["workspaceId"].is_null() {
        return Err(FORBIDDEN);
    }
    if payload["method"] == "GET" && payload["body"].is_null() {
        return Ok(None);
    }
    if payload["method"] != "POST" {
        return Err(FORBIDDEN);
    }
    let action: Change = serde_json::from_value(payload["body"].clone()).map_err(|_| FORBIDDEN)?;
    match (&action, active) {
        (Change::AddFolder { .. } | Change::RemoveFolder { .. }, Page::Devices)
        | (Change::RevokeOrigin { .. }, Page::Models) => Ok(Some(action)),
        _ => Err(FORBIDDEN),
    }
}

fn project(active: Page, state: &Value) -> Value {
    match active {
        Page::Overview => {
            let folders = state["folders"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default();
            let bound = folders.iter().filter(|item| item["bound"] == true).count();
            json!({
                "phase":state["connection"]["phase"], "version":state["version"],
                "folderCount":folders.len(), "boundCount":bound
            })
        }
        Page::Devices => json!({"phase":state["connection"]["phase"],"folders":state["folders"]}),
        Page::Models => json!({"modelOrigins":state["modelOrigins"]}),
        Page::About => json!({"version":state["version"]}),
        Page::Connection => json!({
            "name":state["name"],"status":state["status"],"deviceId":state["deviceId"],
            "fingerprint":state["fingerprint"],"revision":state["revision"],"connection":state["connection"]
        }),
    }
}

fn current(app: &AppHandle, view: &Webview) -> Result<Page> {
    if windows::model_home(app, view)?.as_str() != windows::LOCAL_HOME {
        return Err(FORBIDDEN);
    }
    page(&view.url().map_err(|_| FORBIDDEN)?)
}

fn local_workspace(workspace: &Value) -> bool {
    let data = &workspace["data"];
    data.get("remote") == Some(&Value::Null)
        && (data["damaged"].is_null() || data["damaged"] == false)
        && workspace["error"].is_null()
}

async fn verify(app: &AppHandle, view: &Webview, host: &Assistant, active: Page) -> Result<()> {
    let workspace = host
        .request(json!({"url":"workspace","assistant":"main","method":"GET"}))
        .await?;
    if !local_workspace(&workspace) || current(app, view)? != active {
        return Err(FORBIDDEN);
    }
    Ok(())
}

pub async fn pick_folder(view: &Webview) -> Option<std::path::PathBuf> {
    rfd::AsyncFileDialog::new()
        .set_parent(&view.window())
        .set_title("选择添加到 Aria 的目录，稍后可按会话授权")
        .pick_folder()
        .await
        .map(|folder| folder.path().to_owned())
}

async fn confirm(view: &Webview, title: &str, description: String, action: &str) -> bool {
    let answer = rfd::AsyncMessageDialog::new()
        .set_parent(&view.window())
        .set_title(title)
        .set_description(description)
        .set_buttons(rfd::MessageButtons::OkCancelCustom(
            action.into(),
            "取消".into(),
        ))
        .show()
        .await;
    answer == rfd::MessageDialogResult::Custom(action.into())
}

pub async fn request(
    app: &AppHandle,
    view: &Webview,
    host: &Assistant,
    payload: &Value,
) -> Result<Value> {
    let active = current(app, view)?;
    let target = match active {
        Page::Overview => "desktop/settings/overview",
        Page::Devices => "desktop/settings/devices",
        Page::Models => "desktop/settings/models",
        Page::Connection => "desktop/settings/connection",
        Page::About => "desktop/settings/about",
    };
    if payload["url"] != target {
        return Err(FORBIDDEN);
    }
    let change = parse(active, payload)?;
    verify(app, view, host, active).await?;
    match change {
        None => {
            return Ok(project(active, &client::lock(&host.local)?.local_state()));
        }
        Some(Change::AddFolder { alias, exclude }) => {
            let alias = alias.trim();
            if !Folder::valid_options(alias, &exclude) {
                return Err("DIRECTORY_INVALID");
            }
            let Some(selected) = crate::pick_settings_folder(view).await else {
                return Ok(json!(false));
            };
            verify(app, view, host, active).await?;
            let folder =
                Folder::bind(&selected, alias, exclude).map_err(|_| "DIRECTORY_INVALID")?;
            client::lock(&host.local)?
                .add_folder(folder)
                .map_err(|reason| match reason {
                    "该目录已添加" => "DIRECTORY_EXISTS",
                    "请使用不同的目录别名" => "DIRECTORY_ALIAS_EXISTS",
                    "最多添加 16 个目录" => "DIRECTORY_LIMIT",
                    "本机工具尚未就绪" => "DEVICE_OFFLINE",
                    _ => "DIRECTORY_PICK_FAILED",
                })?;
        }
        Some(Change::RemoveFolder { id }) => {
            let alias = client::lock(&host.local)?.folder_alias(&id)?;
            if !confirm(
                view,
                "移除目录？",
                format!("将停止访问「{alias}」。已选择此目录的会话需重新选择，磁盘文件会保留。"),
                "确认移除目录",
            )
            .await
            {
                return Ok(json!(false));
            }
            verify(app, view, host, active).await?;
            client::lock(&host.local)?
                .remove_folder(&id)
                .map_err(|_| "ROOT_CHANGED")?;
        }
        Some(Change::RevokeOrigin { origin }) => {
            if !client::lock(&host.local)?.model_origins().contains(&origin) {
                return Err("STALE_REVISION");
            }
            if !confirm(
                view,
                "撤销连接授权？",
                format!("下次连接 {origin} 时会重新询问，已保存的模型配置会保留。"),
                "确认撤销授权",
            )
            .await
            {
                return Ok(json!(false));
            }
            verify(app, view, host, active).await?;
            client::lock(&host.local)?.set_model_origin(&origin, false)?;
        }
    }
    Ok(json!(true))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_pages_return_only_their_own_fields() {
        let state = json!({"name":"mac","connection":{"phase":"online","activity":[]},"folders":[{"id":"one","bound":true}],
             "modelOrigins":["https://example.org"],"deviceId":"mac-01","fingerprint":"abcd","version":"1.2.3","revision":4});
        assert_eq!(
            project(Page::Overview, &state),
            json!({"phase":"online","version":"1.2.3","folderCount":1,"boundCount":1})
        );
        assert_eq!(project(Page::About, &state), json!({"version":"1.2.3"}));
        assert_eq!(
            project(Page::Devices, &state),
            json!({"phase":"online","folders":[{"id":"one","bound":true}]})
        );
        assert_eq!(
            project(Page::Models, &state),
            json!({"modelOrigins":["https://example.org"]})
        );
        let detail = project(Page::Connection, &state);
        assert_eq!(detail["deviceId"], "mac-01");
        assert!(detail.get("folders").is_none() && detail.get("modelOrigins").is_none());
    }

    #[test]
    fn only_a_healthy_local_workspace_can_use_device_settings() {
        assert!(local_workspace(&json!({"data":{"remote":null}})));
        assert!(local_workspace(
            &json!({"data":{"remote":null,"damaged":false}})
        ));
        for frame in [
            json!({"data":{"remote":{"id":"remote-1"}}}),
            json!({"data":{"remote":null,"damaged":true}}),
            json!({"data":{"remote":null},"error":"WORKSPACE_EXPIRED"}),
            json!({"data":{}}),
            json!(null),
        ] {
            assert!(!local_workspace(&frame));
        }
    }

    #[test]
    fn only_the_corresponding_settings_page_can_request_a_native_prompt() {
        let home = Url::parse(windows::LOCAL_HOME).unwrap();
        assert_eq!(
            page(&home.join("?chat=abc&assistant=life&page=devices").unwrap()),
            Ok(Page::Devices)
        );
        for query in [
            "",
            "?chat=a",
            "?page=workspace",
            "?page=models&tab=workspace",
            "?page=devices&page=models",
        ] {
            assert!(page(&home.join(query).unwrap()).is_err());
        }
        let add = json!({"method":"POST","body":{"action":"addFolder","alias":"项目","exclude":["临时"]}});
        let revoke = json!({"method":"POST","body":{"action":"revokeOrigin","origin":"https://example.org"}});
        let remove = json!({"method":"POST","body":{"action":"removeFolder","id":"one"}});
        assert!(parse(Page::Devices, &add).is_ok());
        assert!(parse(Page::Devices, &remove).is_ok());
        assert!(parse(Page::Models, &revoke).is_ok());
        assert!(parse(Page::Models, &add).is_err());
        assert!(parse(Page::Devices, &revoke).is_err());
        assert!(parse(Page::Overview, &remove).is_err());
        assert!(parse(
            Page::Connection,
            &json!({"method":"GET","workspaceId":"remote"})
        )
        .is_err());
        let mut with_path = add;
        with_path["body"]["path"] = json!("/tmp");
        assert!(parse(Page::Devices, &with_path).is_err());
    }
}
