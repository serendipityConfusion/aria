// Settings share the bundled chat view. Only the fixed home document may navigate.
use tauri::{
    webview::{DownloadEvent, NewWindowResponse},
    window::Color,
    AppHandle, LogicalPosition, Manager, Theme, TitleBarStyle, WebviewBuilder, WebviewUrl, Window,
    WindowBuilder,
};
use url::Url;

pub const LOCAL_HOME: &str = "tauri://localhost/assistant/index.html";
fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port() == b.port()
        && b.username().is_empty()
        && b.password().is_none()
}
fn navigation(home: &Url, next: &Url) -> bool {
    same_origin(home, next) && next.path() == home.path()
}

fn is_sample(home: &Url, url: &Url) -> bool {
    home.join("./examples/第 50 周.md")
        .is_ok_and(|sample| sample == *url)
}

fn show(app: &AppHandle) {
    let (Some(window), Some(view)) = (app.get_window("aria"), app.get_webview("chat")) else {
        return;
    };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    let _ = view.set_focus();
}

struct ChatHome(Url);

#[tauri::command]
pub fn set_window_appearance(window: Window, canvas: Color, theme: &str) -> tauri::Result<()> {
    window.set_theme(Some(if theme == "night" {
        Theme::Dark
    } else {
        Theme::Light
    }))?;
    window.set_background_color(Some(canvas))
}

// A menu click reveals the existing view, preserving the assistant, drafts and
// background jobs. Never load a new document to show settings.
pub fn open_settings(app: &AppHandle) {
    if let Some(chat) = app.get_webview("chat") {
        if model_home(app, &chat).is_ok() {
            let _ = chat.eval("window.dispatchEvent(new Event('aria-open-settings'))");
        }
    }
    show(app);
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
    let handle = app.clone();
    let chat = WebviewBuilder::new("chat", page)
        .initialization_script(if local {
            include_str!("local-chat.js")
        } else {
            ""
        })
        // Isolate the smoke test's temporary origins from the user's persistent WebKit store.
        .incognito(ephemeral)
        .auto_resize()
        .initialization_script("Object.defineProperty(window,'__ARIA_DESKTOP__',{value:true})")
        .on_navigation(move |next| navigation(&handle.state::<ChatHome>().0, next))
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
    let Some(window) = app.get_window("aria") else {
        return;
    };
    if window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false) {
        return;
    }
    show(app);
}

pub fn open_chat(app: &AppHandle) {
    if let Some(chat) = app.get_webview("chat") {
        let _ = chat.eval("window.dispatchEvent(new Event('aria-return-chat'))");
    }
    show(app);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bundled_chat_cannot_navigate_to_a_web_service_or_legacy_shell() {
        let home = Url::parse(LOCAL_HOME).unwrap();
        let route = |path| navigation(&home, &home.join(path).unwrap());
        assert!(route("?assistant=life&chat=abc"));
        assert!(route("?assistant=life&chat=abc&page=connection"));
        for path in [
            "http://localhost:3210/",
            "https://localhost/assistant/index.html",
            "/chat.html",
            "/index.html",
            "/__aria_desktop__/device",
            "/__aria_desktop__/device/files",
            "/__aria_desktop__/device?action=choose",
        ] {
            assert!(!route(path));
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
    fn chat_navigation_stays_on_current_service_without_a_device_route() {
        let home = Url::parse("http://localhost:3210/").unwrap();
        let route = |raw| navigation(&home, &Url::parse(raw).unwrap());
        assert!(!route("tauri://localhost/chat.html"));
        assert!(route(
            "http://localhost:3210/?assistant=life&chat=abc&page=settings"
        ));
        for url in [
            "http://localhost:3211/",
            "http://localhost:3210/__aria_desktop__/device",
            "http://localhost:3210/__aria_desktop__/device/activity",
            "tauri://localhost/index.html",
            "file:///tmp/a",
            "http://localhost:3210/api/devices",
            "https://example.org/__aria_desktop__/device",
            "http://localhost:3210/__aria_desktop__/device?action=choose",
            "http://localhost:3210/__aria_desktop__/device/files?action=choose",
            "http://localhost:3210/__aria_desktop__/device/unknown",
        ] {
            assert!(!route(url));
        }
    }
}
