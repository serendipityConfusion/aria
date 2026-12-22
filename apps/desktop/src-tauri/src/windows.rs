// Both views share a window. Device commands stay in the bundled view.
// The chat origin is fixed for the lifetime of the window.
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{
    webview::{DownloadEvent, NewWindowResponse},
    window::Color,
    AppHandle, LogicalPosition, Manager, Theme, TitleBarStyle, WebviewBuilder, WebviewUrl, Window,
    WindowBuilder,
};
use url::Url;

const DEVICE_ACTION: &str = "/__aria_desktop__/device";

#[derive(PartialEq, Debug)]
enum Navigation {
    Allow,
    OpenDevice(DeviceTab),
    Block,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum DeviceTab {
    Overview,
    Files,
    Activity,
}

impl DeviceTab {
    fn script(self) -> &'static str {
        match self {
            Self::Overview => {
                "document.querySelector('.management-tabs [data-view=overview]')?.click()"
            }
            Self::Files => "document.querySelector('.management-tabs [data-view=files]')?.click()",
            Self::Activity => {
                "document.querySelector('.management-tabs [data-view=activity]')?.click()"
            }
        }
    }
}

pub const LOCAL_HOME: &str = "tauri://localhost/assistant/index.html";
fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port() == b.port()
        && b.username().is_empty()
        && b.password().is_none()
}
fn navigation(home: &Url, next: &Url) -> Navigation {
    if !same_origin(home, next) {
        return Navigation::Block;
    }
    match next.path() {
        path if path == home.path() => Navigation::Allow,
        DEVICE_ACTION if next.query().is_none() && next.fragment().is_none() => {
            Navigation::OpenDevice(DeviceTab::Overview)
        }
        "/__aria_desktop__/device/files" if next.query().is_none() && next.fragment().is_none() => {
            Navigation::OpenDevice(DeviceTab::Files)
        }
        "/__aria_desktop__/device/activity"
            if next.query().is_none() && next.fragment().is_none() =>
        {
            Navigation::OpenDevice(DeviceTab::Activity)
        }
        _ => Navigation::Block,
    }
}

fn is_sample(home: &Url, url: &Url) -> bool {
    home.join("./examples/第 50 周.md")
        .is_ok_and(|sample| sample == *url)
}

fn show(app: &AppHandle, label: &str) {
    let (Some(window), Some(view)) = (app.get_window("aria"), app.get_webview(label)) else {
        return;
    };
    app.state::<DeviceViewActive>()
        .0
        .store(label == "device", Ordering::Relaxed);
    let other = if label == "chat" { "device" } else { "chat" };
    if let Some(other) = app.get_webview(other) {
        let _ = other.hide();
    }
    let _ = view.show();
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    let _ = view.set_focus();
}

fn open_device_tab(app: &AppHandle, tab: DeviceTab) {
    if let Some(view) = app.get_webview("device") {
        let _ = view.eval(tab.script());
    }
    show(app, "device");
}

struct ChatHome(Url);
struct DeviceViewActive(AtomicBool);

// The bundled chat owns the shared frame, including temporary preferences
// when the two webviews cannot share storage. Never forward arbitrary script.
#[tauri::command]
pub fn set_window_appearance(window: Window, canvas: Color, theme: &str) -> tauri::Result<()> {
    let theme = match theme {
        "teal" | "violet" | "night" => theme,
        _ => "glacier",
    };
    window.set_theme(Some(if theme == "night" {
        Theme::Dark
    } else {
        Theme::Light
    }))?;
    window.set_background_color(Some(canvas))?;
    if let Some(device) = window.get_webview("device") {
        device.eval(format!(
            "document.documentElement.dataset.theme = '{theme}'"
        ))?;
    }
    Ok(())
}

#[tauri::command]
pub fn show_device(app: AppHandle) {
    open_device(&app)
}

#[tauri::command]
pub fn show_chat(app: AppHandle) {
    open_chat(&app)
}

// Keep the model editor on the chat origin so existing encrypted drafts and
// the selected assistant stay available. Device commands stay isolated.
#[tauri::command]
pub fn show_models(app: AppHandle) -> Result<(), &'static str> {
    open_settings(app, "aria-open-models")
}
#[tauri::command]
pub fn show_workspace(app: AppHandle) -> Result<(), &'static str> {
    open_settings(app, "aria-open-workspace")
}
fn open_settings(app: AppHandle, event: &str) -> Result<(), &'static str> {
    let chat = app.get_webview("chat").ok_or("请先打开对话")?;
    let home = app.state::<ChatHome>();
    let home = &home.0;
    if !chat
        .url()
        .is_ok_and(|url| url.path() == home.path() && same_origin(home, &url))
    {
        return Err("请先打开 Aria 对话");
    }
    chat.eval(format!("window.dispatchEvent(new Event('{event}'))"))
        .map_err(|_| "无法打开提供方管理")?;
    show(&app, "chat");
    Ok(())
}

pub fn model_home(app: &AppHandle, view: &tauri::Webview) -> Result<Url, &'static str> {
    with_model_home(app, view, |home| Ok(home.clone()))
}

pub fn with_model_home<T>(
    app: &AppHandle,
    view: &tauri::Webview,
    check: impl FnOnce(&Url) -> Result<T, &'static str>,
) -> Result<T, &'static str> {
    let url = view.url().map_err(|_| "destination")?;
    let state = app.state::<ChatHome>();
    let home = &state.0;
    if view.label() == "chat" && same_origin(home, &url) && url.path() == home.path() {
        check(home)
    } else {
        Err("destination")
    }
}

pub fn create(app: &AppHandle, home: Url, ephemeral: bool, page: WebviewUrl) -> tauri::Result<()> {
    let local = home.as_str() == LOCAL_HOME;
    app.manage(ChatHome(home));
    app.manage(DeviceViewActive(AtomicBool::new(false)));
    let window = WindowBuilder::new(app, "aria")
        .title("Aria")
        // Keep native dragging and traffic lights above the webviews.
        .title_bar_style(TitleBarStyle::Transparent)
        .background_color(Color(0xfb, 0xfc, 0xff, 255))
        .center()
        .inner_size(1080., 760.)
        .min_inner_size(450., 520.)
        .build()?;
    let size = window.inner_size()?;
    let at = LogicalPosition::new(0., 0.);
    let device = WebviewBuilder::new("device", WebviewUrl::App("index.html".into()))
        .incognito(ephemeral)
        .auto_resize()
        .on_navigation(|url| {
            matches!(
                url.as_str(),
                "tauri://localhost/" | "tauri://localhost" | "tauri://localhost/index.html"
            )
        })
        .on_new_window(|_, _| NewWindowResponse::Deny);
    window.add_child(device, at, size)?.hide()?;

    let handle = app.clone();
    let chat = WebviewBuilder::new("chat", page)
        .initialization_script(if local { include_str!("local-chat.js") } else { "" })
        // Isolate the smoke test's temporary origins from the user's persistent WebKit store.
        .incognito(ephemeral)
        .auto_resize()
        .initialization_script("Object.defineProperties(window,{__ARIA_DESKTOP__:{value:true},__ARIA_MANAGEMENT__:{value:true}})")
        .on_navigation(move |next| {
            let home = handle.state::<ChatHome>();
            let action = navigation(&home.0, next);
            match action {
                Navigation::Allow => true,
                Navigation::OpenDevice(tab) => {
                    open_device_tab(&handle, tab);
                    false
                }
                Navigation::Block => false,
            }
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        // WKWebView cancels <a download> without a handler. Require a native
        // save dialog and never use a filename supplied by the server.
        .on_download(|webview, event| {
            let DownloadEvent::Requested { url, destination } = event else {
                return true;
            };
            let home = webview.state::<ChatHome>();
            if !is_sample(&home.0, &url) {
                return false;
            }
            let Some(path) = rfd::FileDialog::new()
                .set_file_name("第 50 周.md")
                .add_filter("Markdown", &["md"])
                .save_file()
            else {
                return false;
            };
            *destination = path;
            true
        });
    window.add_child(chat, at, size)?;
    Ok(())
}

// Dock activation should reveal the current view without navigating away from
// a model test, unsaved configuration, or an open permission sheet.
pub fn restore(app: &AppHandle) {
    let device_active = app.state::<DeviceViewActive>().0.load(Ordering::Relaxed);
    let Some(window) = app.get_window("aria") else {
        return;
    };
    if window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false) {
        return;
    }
    show(app, if device_active { "device" } else { "chat" });
}

pub fn open_chat(app: &AppHandle) {
    if let Some(chat) = app.get_webview("chat") {
        let _ = chat.eval("window.dispatchEvent(new Event('aria-return-chat'))");
    }
    show(app, "chat");
}

pub fn open_device(app: &AppHandle) {
    show(app, "device");
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bundled_chat_cannot_navigate_to_a_web_service_or_legacy_shell() {
        let home = Url::parse(LOCAL_HOME).unwrap();
        let route = |path| navigation(&home, &home.join(path).unwrap());
        assert_eq!(route("?assistant=life&chat=abc"), Navigation::Allow);
        assert_eq!(
            route("/__aria_desktop__/device/files"),
            Navigation::OpenDevice(DeviceTab::Files)
        );
        for path in [
            "http://localhost:3210/",
            "https://localhost/assistant/index.html",
            "/chat.html",
            "/index.html",
            "/__aria_desktop__/device?action=choose",
        ] {
            assert_eq!(route(path), Navigation::Block);
        }
        assert!(is_sample(
            &home,
            &home.join("./examples/第 50 周.md").unwrap()
        ));
        assert!(!is_sample(
            &home,
            &home.join("/examples/第 50 周.md").unwrap()
        ));
    }
    #[test]
    fn download_is_limited_to_the_example_on_the_current_service() {
        let home = Url::parse("http://localhost:3210/").unwrap();
        assert!(is_sample(
            &home,
            &home.join("/examples/第%2050%20周.md").unwrap()
        ));
        for path in [
            "https://example.org/examples/第 50 周.md",
            "/api/devices",
            "/examples/other.md",
            "/examples/第 50 周.md?other",
        ] {
            assert!(!is_sample(&home, &home.join(path).unwrap()));
        }
    }
    #[test]
    fn chat_navigation_stays_on_current_service_and_only_opens_device_ui() {
        let home = Url::parse("http://localhost:3210/").unwrap();
        let route = |raw| navigation(&home, &Url::parse(raw).unwrap());
        assert_eq!(route("tauri://localhost/chat.html"), Navigation::Block);
        assert_eq!(
            route("http://localhost:3210/?assistant=life&chat=abc"),
            Navigation::Allow
        );
        assert_eq!(
            route("http://localhost:3210/__aria_desktop__/device"),
            Navigation::OpenDevice(DeviceTab::Overview)
        );
        assert_eq!(
            route("http://localhost:3210/__aria_desktop__/device/files"),
            Navigation::OpenDevice(DeviceTab::Files)
        );
        assert_eq!(
            route("http://localhost:3210/__aria_desktop__/device/activity"),
            Navigation::OpenDevice(DeviceTab::Activity)
        );
        for url in [
            "http://localhost:3211/",
            "tauri://localhost/index.html",
            "file:///tmp/a",
            "http://localhost:3210/api/devices",
            "https://example.org/__aria_desktop__/device",
            "http://localhost:3210/__aria_desktop__/device?action=choose",
            "http://localhost:3210/__aria_desktop__/device/files?action=choose",
            "http://localhost:3210/__aria_desktop__/device/unknown",
        ] {
            assert_eq!(route(url), Navigation::Block);
        }
    }
}
