mod assistant;
mod embedding;
mod migration;
mod plugin_package;

use assistant::Assistant;
mod calendar;
mod client;
mod connection;
mod folder;
mod model_http;
mod protocol;
mod store;
mod windows;
use client::{lock, Local, Shared};
use security_framework::passwords::{get_generic_password, set_generic_password};
use store::{Result, Store};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Manager, State,
};

fn skill_home() -> Option<std::path::PathBuf> {
    std::env::home_dir()
}

async fn pick_agent_project() -> Option<std::path::PathBuf> {
    rfd::AsyncFileDialog::new()
        .set_title("选择可信项目 · Codex 可在项目中运行命令、修改文件")
        .pick_folder()
        .await
        .map(|folder| folder.path().to_owned())
}

async fn pick_plugin(directory: bool) -> Option<std::path::PathBuf> {
    let dialog = rfd::AsyncFileDialog::new();
    let selected = if directory {
        dialog
            .set_title("选择包含 SKILL.md 或 manifest.yaml 的文件夹")
            .pick_folder()
            .await
    } else {
        dialog
            .set_title("选择 SKILL.md 或 Aria 插件包")
            .add_filter("Aria 插件包或 Codex 技能", &["json", "md"])
            .pick_file()
            .await
    };
    selected.map(|file| file.path().to_owned())
}

fn seed() -> Result<[u8; 32]> {
    if let Some(hash) = option_env!("ARIA_KEYCHAIN_HELPER_SHA256") {
        return helper_seed(hash);
    }
    const SERVICE: &str = "local.aria.desktop";
    const ACCOUNT: &str = "device.ed25519.v1";
    const ERR: &str = "无法访问 macOS 钥匙串";
    match get_generic_password(SERVICE, ACCOUNT) {
        Ok(bytes) => bytes.try_into().map_err(|_| ERR),
        Err(e) if e.code() == -25300 => {
            let bytes = rand::random::<[u8; 32]>();
            set_generic_password(SERVICE, ACCOUNT, &bytes).map_err(|_| ERR)?;
            Ok(bytes)
        }
        Err(_) => Err(ERR),
    }
}

// The helper authenticates the socket creator using its kernel audit token.
// Never retry directly if the signed build is missing its helper or access was denied.
fn helper_seed(expected: &str) -> Result<[u8; 32]> {
    use sha2::{Digest, Sha256};
    use std::{
        io::Read,
        os::{fd::OwnedFd, unix::net::UnixStream},
        process::{Command, Stdio},
    };
    const INVALID: &str = "无法验证 Aria 钥匙串组件";
    const DENIED: &str = "无法访问 macOS 钥匙串";
    let exe = std::env::current_exe().map_err(|_| INVALID)?;
    let helper = exe
        .parent()
        .and_then(|p| p.parent())
        .ok_or(INVALID)?
        .join("Helpers/Aria Keychain");
    let bytes = std::fs::read(&helper).map_err(|_| INVALID)?;
    if hex::encode(Sha256::digest(bytes)) != expected {
        return Err(INVALID);
    }
    let (mut host, child) = UnixStream::pair().map_err(|_| DENIED)?;
    let status = Command::new(helper)
        .env_clear()
        .stdin(Stdio::from(OwnedFd::from(child)))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|_| INVALID)?;
    if !status.success() {
        return Err(if status.code() == Some(77) {
            INVALID
        } else {
            DENIED
        });
    }
    let mut seed = [0; 32];
    host.read_exact(&mut seed).map_err(|_| DENIED)?;
    Ok(seed)
}
#[tauri::command]
async fn status(
    state: State<'_, Shared>,
    host: State<'_, Assistant>,
    web: Option<bool>,
) -> Result<serde_json::Value> {
    if web == Some(true) {
        return Ok(lock(&state)?.state());
    }
    Ok(lock(&host.local)?.local_state())
}
#[tauri::command]
fn share_web(state: State<Shared>, enabled: bool) -> Result<()> {
    lock(&state)?.enable_web(enabled);
    Ok(())
}
#[tauri::command]
fn pair(state: State<Shared>, url: String, name: String, code: String) -> Result<()> {
    lock(&state)?.pair(url, name, code)
}
#[tauri::command]
fn cancel_pair(state: State<Shared>) -> Result<()> {
    lock(&state)?.cancel_pair()
}
#[tauri::command]
async fn open_web(state: State<'_, Shared>) -> Result<()> {
    const ERROR: &str = "无法打开默认浏览器，请检查本机设置。";
    let url = lock(&state)?.web_url()?;
    let launched = tauri::async_runtime::spawn_blocking(move || {
        std::process::Command::new("/usr/bin/open")
            .arg(url.as_str())
            .status()
    })
    .await
    .map_err(|_| ERROR)?
    .map_err(|_| ERROR)?;
    if launched.success() {
        Ok(())
    } else {
        Err(ERROR)
    }
}
#[tauri::command]
async fn choose(
    host: State<'_, Assistant>,
    web: bool,
    state: State<'_, Shared>,
    alias: String,
    exclude: Vec<String>,
) -> Result<()> {
    let path = rfd::AsyncFileDialog::new()
        .set_title("选择 Aria 可访问的文件目录")
        .pick_folder()
        .await
        .ok_or("已取消选择")?;
    let binding = folder::Folder::bind(path.path(), alias.trim(), exclude)
        .map_err(|_| "请选择有效的非链接目录，检查别名和排除项")?;
    lock(if web { &state } else { &host.local })?.add_folder(binding)
}
#[tauri::command]
fn unbind(host: State<Assistant>, web: bool, state: State<Shared>, id: String) -> Result<()> {
    lock(if web { &state } else { &host.local })?.remove_folder(&id)
}
#[tauri::command]
fn disconnect(state: State<Shared>) -> Result<()> {
    lock(&state)?.reset()
}
fn commands() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        assistant::assistant_request,
        migration::open_migration,
        migration::import_draft,
        share_web,
        windows::chat_target,
        windows::set_window_appearance,
        windows::show_device,
        windows::show_chat,
        windows::show_models,
        windows::show_workspace,
        model_http::model_http,
        model_http::cancel_model_http,
        status,
        model_http::revoke_model_origin,
        pair,
        cancel_pair,
        open_web,
        choose,
        unbind,
        disconnect
    ]
}
fn main() {
    let dispatch = commands();
    tauri::Builder::default()
        .invoke_handler(move |invoke| {
            let label = invoke.message.webview_ref().label();
            if label != "device"
                && !(label == "legacy-import" && invoke.message.command() == "import_draft")
                && !(label == "chat"
                    && matches!(
                        invoke.message.command(),
                        "assistant_request"
                            | "open_migration"
                            | "chat_target"
                            | "set_window_appearance"
                            | "show_device"
                            | "model_http"
                            | "cancel_model_http"
                    ))
            {
                invoke.resolver.reject("此窗口无权执行本机操作");
                return true;
            }
            dispatch(invoke)
        })
        .setup(|app| {
            let directory = app.path().app_local_data_dir()?;
            std::fs::create_dir_all(&directory)?;
            let key = seed()?;
            let state = Local::new(Store::open(&directory.join("device.sqlite3"), key)?, key)?;
            app.manage(state.clone());
            lock(&state)?.enable_web(false);
            let runtime = if cfg!(debug_assertions) {
                std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            } else {
                app.path().resource_dir()?
            }
            .join("runtime");
            let assistant = Assistant::launch(&runtime, &directory.join("assistant"), key)?;
            app.manage(model_http::ModelHttp::with_local(assistant.local.clone()));
            app.manage(assistant);
            windows::create(app.handle(), windows::LOCAL_HOME.parse()?, false)?;
            let show = MenuItem::with_id(app, "show", "打开对话", true, None::<&str>)?;
            let device = MenuItem::with_id(app, "device", "本机管理", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &device, &quit])?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "show" => windows::open_chat(app),
                    "device" => windows::open_device(app),
                    "quit" => app.exit(0),
                    _ => (),
                })
                .build(app)?;
            std::thread::spawn(move || client::run(state));
            Ok(())
        })
        .on_window_event(|w, event| {
            if w.label() != "aria" {
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = w.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("Aria 桌面端启动失败")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<Assistant>().stop();
            }
            if let tauri::RunEvent::Reopen { .. } = event {
                windows::restore(app);
            }
        })
}
