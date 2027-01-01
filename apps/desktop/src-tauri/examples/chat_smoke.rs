// Run via pnpm test:desktop:chat. Use real WKWebViews without the Keychain,
// device SQLite, native tools, or the user's server.
#[allow(dead_code)]
#[path = "../src/assistant.rs"]
mod assistant;
#[path = "../src/embedding.rs"]
mod embedding;
#[allow(dead_code)]
#[path = "../src/calendar.rs"]
mod calendar;
#[allow(dead_code)]
#[path = "../src/client.rs"]
mod client;
#[allow(dead_code)]
#[path = "../src/connection.rs"]
mod connection;
#[path = "../src/device_settings.rs"]
mod device_settings;
#[allow(dead_code)]
#[path = "../src/folder.rs"]
mod folder;
#[path = "../src/plugin_package.rs"]
mod plugin_package;

static SKILL_HOME: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();
fn skill_home() -> Option<std::path::PathBuf> {
    SKILL_HOME.get().cloned()
}

// Substitute only the OS selection, exercising the real package reader and private runtime.
async fn pick_agent_project() -> Option<std::path::PathBuf> {
    let project = skill_home()?.join("agent-project");
    std::fs::create_dir_all(&project).ok()?;
    std::fs::write(project.join("fixture.txt"), "WK_PROJECT_FILE_PROOF").ok()?;
    Some(project)
}
async fn pick_plugin(directory: bool) -> Option<std::path::PathBuf> {
    if directory {
        return Some(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/estimate"));
    }
    Some(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../registry/examples/minutes.json"),
    )
}
#[path = "../src/model_http.rs"]
mod model_http;
#[path = "../src/diagram.rs"]
mod diagram;
#[allow(dead_code)]
#[path = "../src/protocol.rs"]
mod protocol;
#[allow(dead_code)]
#[path = "../src/store.rs"]
mod store;
#[path = "../src/windows.rs"]
mod windows;
use std::{
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, LogicalSize, Manager, Webview};
use url::Url;

// Cancel the real panel first. Substitute a temporary choice only on the second attempt.
async fn pick_settings_folder(view: &Webview) -> Option<std::path::PathBuf> {
    use std::sync::atomic::{AtomicBool, Ordering};
    static OPENED: AtomicBool = AtomicBool::new(false);
    if !OPENED.swap(true, Ordering::Relaxed) {
        device_settings::pick_folder(view).await;
        return None;
    }
    let folder = skill_home()?.join("settings-folder");
    std::fs::create_dir_all(&folder).ok()?;
    Some(folder)
}

fn eval(window: &Webview, script: &str) -> String {
    let (tx, rx) = mpsc::channel();
    window
        .eval_with_callback(script, move |value| {
            let _ = tx.send(value);
        })
        .unwrap();
    // Wry queues scripts before the first document loads and drops their callback.
    rx.recv_timeout(Duration::from_secs(4)).unwrap_or_default()
}

fn expect(window: &Webview, expression: &str) {
    expect_within(window, expression, Duration::from_secs(12))
}

fn expect_within(window: &Webview, expression: &str, timeout: Duration) {
    // A background WKWebView may delay or drop callbacks. Bound the wait by
    // wall time so a stalled check reports its selector before the test timeout.
    let started = Instant::now();
    let mut diagnostic = String::new();
    while started.elapsed() < timeout {
        let result = eval(window, &format!("Boolean({expression}) || JSON.stringify({{ title: document.title, state: document.visibilityState, saving: document.querySelector('.model-editor fieldset')?.disabled, probe: window.ariaProbeResult?.map?.(event => [event.kind, event.status]) ?? window.ariaProbeResult, status: document.querySelector('.model-manager [role=status]')?.innerText, err: window.smokeError, detail: document.querySelector('.handoff-dialog [role=alert],.provider-picker [role=alert]')?.innerText || document.querySelector('.model-manager [role=alert]')?.innerText || document.querySelector('.model-editor :invalid')?.validationMessage || document.body.innerText.slice(0,180) }})"));
        if result == "true" {
            return;
        }
        if !result.is_empty() {
            diagnostic = result;
        }
        thread::sleep(Duration::from_millis(100));
    }
    panic!("{expression} failed at {:?} ({})", window.url(), diagnostic);
}

fn visible(view: &Webview, wanted: bool) {
    for _ in 0..50 {
        let (tx, rx) = mpsc::channel();
        view.with_webview(move |native| {
            let hidden: bool = unsafe {
                let object = &*native.inner().cast::<objc2::runtime::AnyObject>();
                objc2::msg_send![object, isHidden]
            };
            let _ = tx.send(hidden);
        })
        .unwrap();
        if rx.recv_timeout(Duration::from_secs(2)).unwrap() != wanted {
            return;
        }
        thread::sleep(Duration::from_millis(100));
    }
    panic!("{} visibility did not change to {}", view.label(), wanted);
}

fn check_published_model(chat: &Webview) {
    expect(
        chat,
        r#"document.querySelector('[aria-label="删除 临时模型"]:enabled') && !document.querySelector('.local-draft')"#,
    );
    chat.eval(r#"document.querySelector('[aria-label="删除 临时模型"]').click()"#)
        .unwrap();
    expect(chat, "document.querySelector('.model-confirm .model-save')?.innerText === '确认删除模型' && !document.querySelector('.model-confirm select')");
    chat.eval("document.querySelector('.model-confirm .model-save').click()")
        .unwrap();
    expect(
        chat,
        r#"document.querySelector('.model-manager [role=status]')?.innerText.includes('已删除') && !document.querySelector('[aria-label="删除 临时模型"]')"#,
    );
    eprintln!("WKWebView 已验证确认删除已发布模型。");
}

// Exercise native confirmations with isolated test data.
fn respond_to_sheet(view: &Webview, title: &'static str) {
    use objc2::{msg_send, runtime::AnyObject};
    unsafe fn click_button(node: &AnyObject, title: &str) -> bool {
        let target = objc2::class!(NSButton);
        let is_button: bool = msg_send![node, isKindOfClass: target];
        if is_button {
            let label: *const AnyObject = msg_send![node, title];
            let value: *const std::ffi::c_char = msg_send![label, UTF8String];
            if !value.is_null() && std::ffi::CStr::from_ptr(value).to_bytes() == title.as_bytes() {
                let _: () = msg_send![node, performClick: std::ptr::null::<AnyObject>()];
                return true;
            }
        }
        let children: *const AnyObject = msg_send![node, subviews];
        let count: usize = msg_send![children, count];
        (0..count).any(|index| {
            let child: *const AnyObject = msg_send![children, objectAtIndex: index];
            !child.is_null() && click_button(&*child, title)
        })
    }

    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(10) {
        let (tx, rx) = mpsc::channel();
        view.with_webview(move |native| {
            let answered = unsafe {
                let window = native.ns_window().cast::<AnyObject>();
                let sheet: *const AnyObject = msg_send![window, attachedSheet];
                if sheet.is_null() {
                    false
                } else {
                    let content: *const AnyObject = msg_send![sheet, contentView];
                    !content.is_null() && click_button(&*content, title)
                }
            };
            let _ = tx.send(answered);
        })
        .unwrap();
        if rx.recv_timeout(Duration::from_secs(2)).unwrap_or(false) {
            return;
        }
        thread::sleep(Duration::from_millis(100));
    }
    panic!("Aria 窗口未显示含有「{title}」的系统确认面板");
}

fn check_first_model_approval(app: &AppHandle, chat: &Webview) {
    let host: std::net::Ipv4Addr = std::env::var("ARIA_TEST_MODEL_HOST")
        .unwrap()
        .parse()
        .unwrap();
    let port: u16 = std::env::var("ARIA_TEST_MODEL_PORT")
        .unwrap()
        .parse()
        .unwrap();
    expect(chat, "location.search.includes('page=models')");
    let model = "mock-model";
    let (format, path, body) = if std::env::var("ARIA_TEST_MODEL_FORMAT").as_deref() == Ok("openai-responses") {
        ("openai-responses", "/coding/v1", serde_json::json!({
            "input":[{"role":"user","content":"请回复 OK"}],
            "stream":true, "store":false, "max_output_tokens":128
        }))
    } else {
        ("openai", "/v1", serde_json::json!({"messages":[{"role":"user","content":"请回复 OK"}]}))
    };
    let probe = format!(
        r#"(() => {{
        delete window.ariaProbeResult
        const core = window.__TAURI__.core
        const events = []
        core.invoke('model_http', {{
            id: crypto.randomUUID(),
            profile: {{baseUrl:'http://{host}:{port}{path}', model:'{model}', format:'{format}', apiKey:'wk-native-key'}},
            body: {body},
            output: new core.Channel(event => events.push(event)),
        }}).then(() => window.ariaProbeResult = events, error => window.ariaProbeResult = error)
    }})()"#
    );
    // Use the actual IPC command and sheet without depending on IndexedDB setup.
    chat.eval(&probe).unwrap();
    windows::restore(app);
    respond_to_sheet(chat, "取消");
    expect(
        chat,
        "location.search.includes('page=models') && window.ariaProbeResult === 'native-denied'",
    );
    chat.eval(&probe).unwrap();
    let local = app.try_state::<assistant::Assistant>().is_some();
    respond_to_sheet(chat, if local { "允许并记住" } else { "允许" });
    expect(chat, "location.search.includes('page=models') && window.ariaProbeResult?.some?.(event => event.kind === 'response' && event.status === 200) && window.ariaProbeResult?.some?.(event => event.kind === 'end')");
    eprintln!("WKWebView 已验证首次授权取消与允许，模型设置页未关闭。");
    if local {
        // A second request must finish without answering another sheet.
        chat.eval(&probe).unwrap();
        expect(chat, "window.ariaProbeResult?.some?.(e => e.kind === 'response' && e.status === 200)");
        expect(chat, &format!("document.querySelector('.origin-grant span')?.innerText === 'http://{host}:{port}'"));
        chat.eval("document.querySelector('.origin-grant button').click()").unwrap();
        respond_to_sheet(chat, "确认撤销授权");
        expect(chat, "!document.querySelector('.origin-grant button')");
        chat.eval(&probe).unwrap();
        respond_to_sheet(chat, "取消");
        expect(chat, "window.ariaProbeResult === 'native-denied'");
        eprintln!("WKWebView 已验证记住模型地址、免重复询问和撤销后再次确认。");
    }
}

fn check_local_model(chat: &Webview) {
    let host: std::net::Ipv4Addr = std::env::var("ARIA_TEST_MODEL_HOST")
        .unwrap()
        .parse()
        .unwrap();
    let port: u16 = std::env::var("ARIA_TEST_MODEL_PORT")
        .unwrap()
        .parse()
        .unwrap();
    chat.eval(r#"document.querySelector('[aria-label="编辑本机模型 本机测试草稿"]').click()"#)
        .unwrap();
    expect(
        chat,
        "document.querySelector('.model-editor input[type=url]')",
    );
    let format = std::env::var("ARIA_TEST_MODEL_FORMAT").unwrap_or_default();
    let supported = format == "openai-responses";
    if supported {
        chat.eval(format!(
            r#"{{
          const input = document.querySelector('.model-editor select[aria-label="接口格式"]')
          input.value = '{format}'
          input.dispatchEvent(new Event('change',{{bubbles:true}}))
        }}"#,
        ))
        .unwrap();
        expect(
            chat,
            &format!("document.querySelector('.model-editor select').value === '{format}'"),
        );
    }
    let path = if supported { "/coding/v1" } else { "/v1" };
    chat.eval(format!(r#"{{
      const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set
      for (const [selector,value] of [['input[type=url]','http://{host}:{port}{path}'],['input[type=password]','wk-native-key']]) {{
        const input=document.querySelector('.model-editor '+selector)
        set.call(input,value)
        input.dispatchEvent(new Event('input',{{bubbles:true}}))
      }}
    }}"#)).unwrap();
    if std::env::var_os("ARIA_TEST_STANDALONE").is_some() {
        expect(chat, r#"document.querySelector('[aria-label="Model reasoning effort"]:enabled')"#);
        chat.eval(r#"{ const effort=document.querySelector('[aria-label="Model reasoning effort"]'); effort.value='custom'; effort.dispatchEvent(new Event('change',{bubbles:true})) }"#).unwrap();
        expect(chat, r#"document.querySelector('[aria-label="Model reasoning effort"] option[value=low]')"#);
        chat.eval(r#"{ const effort=document.querySelector('[aria-label="Model reasoning effort"]'); effort.value='low'; effort.dispatchEvent(new Event('change',{bubbles:true})) }"#).unwrap();
    }
    chat.eval("document.querySelector('.catalog-heading button').click()").unwrap();
    expect(chat, r#"document.querySelector('[aria-label="管理可用模型"] option[value="aria-test-model"]')"#);
    chat.eval("document.querySelector('.model-editor .model-save:enabled')?.click()")
        .unwrap();
    expect(
        chat,
        r#"document.querySelector('[aria-label="本机使用 本机测试草稿"]:enabled')"#,
    );
    chat.eval(r#"document.querySelector('[aria-label="本机测试 本机测试草稿"]').click()"#)
        .unwrap();
    expect(chat, "document.querySelector('.model-manager [role=status]')?.innerText.includes('本机直连正常')");
    chat.eval(r#"document.querySelector('[aria-label="本机使用 本机测试草稿"]').click()"#)
        .unwrap();
    expect(chat, "document.querySelector('.apply-model:enabled')");
    if host.is_private() {
        expect(
            chat,
            "document.querySelector('.picker-impact')?.innerText.includes('HTTP 明文')",
        );
    }
    expect(chat, r#"!document.querySelector('.provider-picker .catalog-heading') && document.querySelector('[data-model="aria-test-model"]:enabled')"#);
    chat.eval(r#"document.querySelector('[data-model="aria-test-model"]').click()"#).unwrap();
    expect(
        chat,
        "document.querySelector('.picker-impact strong')?.innerText === 'aria-test-model'",
    );
    if std::env::var_os("ARIA_TEST_STANDALONE").is_some() {
        chat.eval(r#"document.querySelector('[data-model="aria-test-model"]').closest('.picker-row').querySelector('.set-default').click()"#).unwrap();
        expect(chat, "location.search.includes('page=models') && !document.querySelector('.provider-picker') && document.querySelector('.new-chat-setting')?.innerText.includes('aria-test-model')");
        chat.eval("document.querySelector('.space-heading button').click()")
            .unwrap();
        expect(chat, "!document.querySelector('.space')");
        expect(chat, "!document.querySelector('.provider-picker,.conversation-row') && !location.search.includes('chat=') && document.querySelector('.composer textarea').value==='未选模型' && !document.querySelector('.model-trigger').innerText.includes('aria-test-model')");
        chat.eval("location.reload()").unwrap();
        expect(chat, "document.querySelector('.model-trigger:enabled')?.innerText.includes('本机 · aria-test-model') && document.querySelector('.composer textarea')?.value===''");
        chat.eval("document.querySelector('.model-trigger').click()").unwrap();
        // The saved low effort belongs to the original model, not aria-test-model.
        expect(chat, r#"document.querySelector('[aria-label="Chat reasoning effort"] input:checked')?.value==='' && document.querySelector('.effort-grid input:checked').parentElement.textContent==='默认'"#);
        chat.eval("document.querySelector('.effort-grid button').click()").unwrap();
        expect(chat, "document.querySelector('.effort-grid input[value=high]')");
        chat.eval("document.querySelector('.effort-grid input[value=high]').click()").unwrap();
        expect(chat, "document.querySelector('.effort-grid input:checked')?.value==='high'");
        chat.eval("document.querySelector('.apply-model').click()").unwrap();
        expect(chat, "!document.querySelector('.provider-picker')");
        eprintln!("WKWebView 已验证保存默认模型不创建对话，刷新后保留选择，临时强度可调整。");
    } else {
        chat.eval("document.querySelector('.apply-model').click()").unwrap();
        expect(chat, "document.querySelector('.model-trigger:enabled')?.innerText.includes('本机 · aria-test-model')");
    }
    chat.eval(r#"{
        const input = document.querySelector('.composer textarea')
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input,window.__ARIA_LOCAL_CORE__ ? '我习惯先看结论。请整理会议纪要' : '免发布使用')
        input.dispatchEvent(new Event('input', {bubbles:true}))
    }"#).unwrap();
    expect(chat, "document.querySelector('.send:enabled')");
    chat.eval("document.querySelector('.send').click()")
        .unwrap();
    expect(chat, "document.body.innerText.includes('Mac 本机直连成功')");
    if std::env::var_os("ARIA_TEST_STANDALONE").is_some() {
        undo_automatic_memory(chat);
        check_saved_reply(chat, "Mac 本机直连成功");
        eprintln!("WKWebView 已验证本机模型免发布直连。");
        return;
    }
    chat.eval("document.querySelector('.model-trigger').click()")
        .unwrap();
    expect(
        chat,
        "document.querySelector('.picker-row[data-provider=assistant] [data-model]:enabled')",
    );
    chat.eval("document.querySelector('.picker-row[data-provider=assistant] [data-model]').click()")
        .unwrap();
    expect(chat, "document.querySelector('.apply-model:enabled')");
    chat.eval("document.querySelector('.apply-model').click()")
        .unwrap();
    expect(
        chat,
        "document.querySelector('.model-trigger:enabled')?.innerText.includes('本地演示')",
    );
    chat.eval("document.querySelector('.model-trigger').click()")
        .unwrap();
    expect(
        chat,
        "document.querySelector('.picker-actions button:enabled')",
    );
    chat.eval("document.querySelector('.picker-actions button').click()")
        .unwrap();
    eprintln!("WKWebView 已验证本机模型免发布直连和恢复助手默认。");
}

fn create_local_draft(chat: &Webview) {
    chat.eval("document.querySelector('.model-tabs button:first-child')?.click()")
        .unwrap();
    expect(
        chat,
        "document.querySelector('.local-model-actions button:first-child')?.innerText.includes('新增模型')",
    );
    chat.eval("document.querySelector('.local-model-actions button:first-child').click()")
        .unwrap();
    expect(
        chat,
        r#"document.querySelector('.model-editor input[type=password]') && document.querySelector('[aria-label="接口格式"]')"#,
    );
    chat.eval(r#"{
      const name = document.querySelector('.model-editor input')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(name, '本机测试草稿')
      name.dispatchEvent(new Event('input',{bubbles:true}))
    }"#).unwrap();
    expect(chat, "document.querySelector('.model-editor input')?.value === '本机测试草稿' && document.querySelector('.model-editor .model-save:enabled')");
    chat.eval("document.querySelector('.model-editor .model-save:enabled')?.click()")
        .unwrap();
    // The first IndexedDB write may wait for WebKit to initialize its encrypted key store.
    expect_within(
        chat,
        "document.querySelector('.local-draft') && !document.querySelector('.model-editor')",
        Duration::from_secs(40),
    );
    eprintln!("WKWebView 已创建模型草稿。");
}

fn exercise(app: &AppHandle, home: Url) {
    let chat = app.get_webview("chat").unwrap();
    assert!(app.get_webview("device").is_none());
    let window = app.get_window("aria").unwrap();
    assert_eq!(app.windows().len(), 1);
    assert_eq!(chat.window().label(), window.label());
    visible(&chat, true);
    expect(
        &chat,
        "window.__ARIA_DESKTOP__ && document.querySelector('.composer textarea')",
    );
    assert_eq!(chat.url().unwrap(), home);
    if std::env::var_os("ARIA_TEST_MODEL_APPROVAL").is_some() {
        expect(&chat, "document.querySelector('.model-trigger:enabled')");
        chat.eval("window.dispatchEvent(new Event('aria-open-models'))").unwrap();
        check_first_model_approval(app, &chat);
        return;
    }
    let model_only = std::env::var_os("ARIA_TEST_MODEL_ONLY").is_some();
    let management_only = std::env::var_os("ARIA_TEST_MANAGEMENT_ONLY").is_some();
    // Initialize the temporary encrypted store while the chat view is active.
    // Model calls and settings navigation are tested separately.
    if model_only || !management_only {
        // Wait for the SPA to attach its desktop event listeners before opening settings.
        expect(&chat, "document.querySelector('.model-trigger:enabled')");
        chat.eval("window.dispatchEvent(new Event('aria-open-models'))").unwrap();
        expect(
            &chat,
            "document.querySelector('.model-tabs button:first-child:enabled')",
        );
        create_local_draft(&chat);
        if model_only {
            check_local_model(&chat);
            return;
        }
        chat.eval(r#"document.querySelector('[aria-label="返回对话"]').click()"#)
            .unwrap();
        expect(
            &chat,
            "!document.querySelector('.space') && document.querySelector('.prompts button')",
        );
    }
    chat.eval("document.querySelector('.prompts button').click()")
        .unwrap();
    expect(&chat, "document.body.innerText.includes('伦敦当地时间为')");
    expect(&chat, "!document.querySelector('article .tool-details,article .progress')");
    expect(&chat, "document.querySelector('article .tool-group:not([open])')");
    chat.eval("document.querySelector('.tool-group > summary').click()").unwrap();
    chat.eval("document.querySelector('.tool-row > summary').click()").unwrap();
    expect(&chat, "document.querySelector('.tool-inline')?.innerText.includes('Europe/London')");
    chat.eval("document.querySelector('.tool-inline > button').click()").unwrap();
    expect(&chat, "document.querySelector('.trace-panel:not([hidden]) .tool-details')?.innerText.includes('Europe/London') && document.querySelector('.trace-detail')?.innerText.includes('调用参数')");
    chat.eval("document.querySelector('.trace-jump').click()").unwrap();
    expect(&chat, "document.querySelector('.trace-panel[hidden]') && document.activeElement.matches('.tool-row > summary')");
    eprintln!("WKWebView 已验证工具摘要、参数、结果与链路双向定位。");
    open_quick_menu(&chat, ".settings-shortcuts");
    chat.eval("document.querySelector('.directory-settings').click()")
        .unwrap();
    expect(
        &chat,
        "location.search.includes('page=devices') && document.querySelector('.workspace').hidden",
    );
    chat.eval(r#"document.querySelector('.space a[href*="page=devices"]').click()"#)
        .unwrap();
    expect(&chat, "document.querySelector('.devices') && !document.querySelector('.device-shortcut,.local-folders')");
    chat.eval(r#"document.querySelector('.space a[href*="page=plugins"]').click()"#)
        .unwrap();
    expect(
        &chat,
        r#"document.querySelector('[aria-label="插件 clock"][aria-checked="true"]:enabled')"#,
    );
    chat.eval(r#"document.querySelector('[aria-label="插件 clock"]').click()"#)
        .unwrap();
    expect(
        &chat,
        r#"document.querySelector('[aria-label="插件 clock"][aria-checked="false"]')"#,
    );
    chat.eval(r#"document.querySelector('[aria-label="返回对话"]').click()"#)
        .unwrap();
    expect(
        &chat,
        "!document.querySelector('.space') && !document.querySelector('.workspace').hidden",
    );
    assert!(chat.url().unwrap().query().unwrap().contains("chat="));
    eprintln!("WKWebView 已验证设置、目录与权限、独立插件管理和返回原对话。");
    let conversation = chat.url().unwrap();
    chat.eval(r#"{
        const input = document.querySelector('.composer textarea')
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input,'切换设置时保留')
        input.dispatchEvent(new Event('input', {bubbles:true}))
    }"#).unwrap();
    expect(
        &chat,
        "document.querySelector('.composer textarea')?.value === '切换设置时保留'",
    );
    windows::open_settings(app);
    expect(&chat, "document.querySelector('.settings-home') && !document.querySelector('.device-window')");
    window.set_size(LogicalSize::new(450., 520.)).unwrap();
    expect(&chat, "innerWidth === 450 && document.querySelector('.space-category')?.offsetWidth && document.documentElement.scrollWidth === innerWidth");
    chat.eval("const picker = document.querySelector('.space-category'); picker.value='models'; picker.dispatchEvent(new Event('change',{bubbles:true}))").unwrap();
    expect(&chat, "document.querySelector('.space-category')?.value==='models' && document.querySelector('.model-tabs button:enabled')");
    window.set_size(LogicalSize::new(1080., 760.)).unwrap();
    expect(&chat, "innerWidth === 1080 && document.querySelector('.space-side [aria-current]')?.innerText.includes('模型')");
    chat.eval("document.querySelector('.space-heading button').click()").unwrap();
    expect(&chat, "!document.querySelector('.space') && document.querySelector('.composer textarea')?.value === '切换设置时保留'");
    assert_eq!(chat.url().unwrap(), conversation);
    eprintln!("WKWebView 已验证统一设置，缩放后分类选中状态保持，返回对话保留草稿。");
    if std::env::var_os("ARIA_TEST_MANAGEMENT_ONLY").is_some() {
        return;
    }
    chat.eval("window.dispatchEvent(new Event('aria-open-models'))").unwrap();
    expect(
        &chat,
        "document.querySelector('.model-tabs button:last-child:enabled')",
    );
    chat.eval("document.querySelector('.model-tabs button:last-child').click()")
        .unwrap();
    expect(
        &chat,
        r#"location.search.includes('page=models') && document.querySelector('[aria-label="服务端默认模型"]') && document.querySelector('[aria-label="工作助手对话模型"]')"#,
    );
    chat.eval("document.querySelector('.model-tabs button:nth-child(2)').click()")
        .unwrap();
    check_published_model(&chat);
    chat.eval(r#"document.querySelector('[aria-label="返回对话"]').click()"#)
        .unwrap();
    expect(&chat, "document.querySelector('.model-trigger:enabled')");
    chat.eval("document.querySelector('.model-trigger').click()")
        .unwrap();
    expect(&chat, "document.querySelector('.picker-list [data-model=aria-demo]:enabled') && !document.querySelector('.picker-list').innerText.includes('本机测试草稿')");
    chat.eval("document.querySelector('.picker-list [data-model=aria-demo]').click()")
        .unwrap();
    expect(&chat, "document.querySelector('.apply-model:enabled')");
    chat.eval("document.querySelector('.apply-model').click()")
        .unwrap();
    expect(&chat, "document.querySelector('.model-trigger:enabled')?.title.startsWith('本地演示') && !document.querySelector('.model-picker')");
    chat.eval("document.querySelector('.model-trigger').click()")
        .unwrap();
    expect(&chat, "document.querySelector('.picker-list [data-model=aria-demo]')?.getAttribute('aria-pressed') === 'true'");
    eprintln!("WKWebView 已确认会话选择不会使用缺少凭据的外部模型，并可重新读取指定的模型。");
    chat.eval("document.querySelector('.picker-actions button').click()")
        .unwrap();
    expect(
        &chat,
        r#"document.querySelector('[aria-label="删除本机模型 本机测试草稿"]:enabled')"#,
    );
    check_local_model(&chat);
    expect(
        &chat,
        r#"document.querySelector('[aria-label="删除本机模型 本机测试草稿"]:enabled')"#,
    );
    chat.eval(r#"document.querySelector('[aria-label="删除本机模型 本机测试草稿"]').click()"#)
        .unwrap();
    expect(
        &chat,
        "document.querySelector('.model-confirm .model-save')",
    );
    chat.eval("document.querySelector('.model-confirm .model-save').click()")
        .unwrap();
    expect(
        &chat,
        "document.querySelector('.model-empty .local-model-actions') && !document.querySelector('.local-draft')",
    );
    eprintln!("WKWebView 已验证模型设置、服务端默认、助手选择和本地草稿保存、重读、删除。");
    chat.eval(r#"document.querySelector('[aria-label="返回对话"]').click()"#)
        .unwrap();
    expect(&chat, "!document.querySelector('.space')");
    let markdown = r#"{
        const input = document.querySelector('.composer textarea')
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input,'演示 Markdown')
        input.dispatchEvent(new Event('input', {bubbles:true}))
    }"#;
    for stop in [true, false] {
        chat.eval(markdown).unwrap();
        expect(&chat, "document.querySelector('.send:enabled')");
        chat.eval("document.querySelector('.send').click()")
            .unwrap();
        expect(&chat, "document.querySelector('.answer.streaming')");
        if stop {
            chat.eval("document.querySelector('.stop').click()")
                .unwrap();
            expect(&chat, "document.body.innerText.includes('已执行 /stop') && !document.querySelector('.answer.streaming')");
        } else {
            expect(&chat, "document.querySelector('.answer:not(.streaming) table') && document.querySelector('.answer:not(.streaming) pre code')");
        }
    }
    eprintln!("WKWebView 已验证插件切换、生成预览、停止和 Markdown 表格与代码块。");
    let conversation = chat.url().unwrap();
    assert!(conversation.query().unwrap().contains("chat="));
    chat.eval(r#"{
        const input = document.querySelector('.composer textarea')
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input,'草稿')
        input.dispatchEvent(new Event('input', {bubbles:true}))
    }"#).unwrap();
    expect(
        &chat,
        "document.querySelector('.composer textarea')?.value === '草稿'",
    );
    windows::open_settings(app);
    expect(&chat, "document.querySelector('.settings-home') && !document.querySelector('.connection-page, .local-folders')");
    windows::open_chat(app);
    expect(&chat, "!document.querySelector('.space')");
    expect(
        &chat,
        "document.querySelector('.composer textarea')?.value === '草稿'",
    );
    visible(&chat, true);
    assert_eq!(chat.url().unwrap(), conversation);
    eprintln!("WKWebView 已验证对话、工具明细、设置概览和返回后的草稿。");
    chat.navigate(home.clone()).unwrap();
    expect(
        &chat,
        "document.querySelector('.composer textarea')?.value === '' && !location.search",
    );
    assert_eq!(chat.url().unwrap(), home);
    expect(&chat, "document.querySelector('.conversation-row')");
    chat.eval("document.querySelector('.conversation-row button').click()")
        .unwrap();
    expect(&chat, "document.body.innerText.includes('伦敦当地时间为')");
    open_quick_menu(&chat, ".history-trigger");
    chat.eval("document.querySelector('.remove-chat').click()")
        .unwrap();
    expect(&chat, "document.querySelector('.history-dialog[open]')");
    chat.eval("document.querySelector('.history-dialog .primary').click()")
        .unwrap();
    expect(
        &chat,
        "document.querySelector('.prompts') && !document.querySelector('.conversation-row')",
    );
    eprintln!("WKWebView 已验证历史回放和删除确认。");
}

fn open_quick_menu(chat: &Webview, trigger: &str) {
    expect(chat, &format!("document.querySelector('{trigger}:enabled') && !document.querySelector('.quick-menu')"));
    chat.eval(format!("document.querySelector('{trigger}').click()")).unwrap();
    expect(chat, "document.querySelector('.quick-menu:modal') && document.querySelector('.quick-menu').getBoundingClientRect().right <= innerWidth && document.querySelector('.quick-menu').getBoundingClientRect().top>=0");
}

fn open_memories(chat: &Webview) {
    chat.eval("document.querySelector('[aria-label=展开侧栏]')?.click()").unwrap();
    open_quick_menu(chat, ".settings-shortcuts");
    expect(chat, "document.querySelector('.memory-link')");
    chat.eval("document.querySelector('.memory-link').click()").unwrap();
    expect(chat, "document.querySelector('.memory-page .memory-primary:enabled')");
}

fn check_memories(chat: &Webview) {
    open_memories(chat);
    expect(chat, "document.querySelector('.memory-empty') && !document.querySelector('.memory-row')");
    expect(chat, "document.querySelector('.memory-auto [aria-checked=false]:enabled')");
    chat.eval("document.querySelector('.memory-auto button').click()").unwrap();
    expect(chat, "document.querySelector('.memory-sheet:modal')?.innerText.includes('开启自动记忆')");
    chat.eval("document.querySelector('.memory-sheet footer button').click()").unwrap();
    expect(chat, "!document.querySelector('.memory-sheet') && document.querySelector('.memory-auto [aria-checked=false]')");
    chat.eval("document.querySelector('.memory-auto button').click()").unwrap();
    expect(chat,"document.querySelector('.memory-sheet:modal .memory-primary')");
    chat.eval("document.querySelector('.memory-sheet .memory-primary').click()").unwrap();
    expect(chat,"!document.querySelector('.memory-sheet') && document.querySelector('.memory-auto [aria-checked=true]:enabled')");
    chat.eval(r#"window.fillMemory=(selector,value)=>{
        const node=document.querySelector(selector)
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node),'value').set.call(node,value)
        node.dispatchEvent(new Event(node.tagName==='SELECT'?'change':'input',{bubbles:true}))
    }"#).unwrap();
    for (kind, value) in [("todo","WK_PRIVATE_TODO"),("knowledge","WK_PRIVATE_NOTE"),("preference","WK_PERSONAL_PIN")] {
        chat.eval("document.querySelector('.memory-tools .memory-primary').click()").unwrap();
        expect(chat, "document.querySelector('.memory-sheet:modal textarea') && !document.querySelector('.memory-sheet .memory-check input:checked')");
        chat.eval(format!("fillMemory('.memory-sheet .memory-kind select','{kind}');fillMemory('.memory-sheet textarea','{value}')")).unwrap();
        expect(chat, &format!("document.querySelector('.memory-sheet .memory-kind select').value==='{kind}' && document.querySelector('.memory-sheet .memory-primary:enabled')"));
        if kind == "preference" {
            chat.eval("document.querySelector('.memory-sheet .memory-check input').click()").unwrap();
            expect(chat, "document.querySelector('.memory-sheet .memory-check input:checked')");
        }
        chat.eval("document.querySelector('.memory-sheet .memory-primary').click()").unwrap();
        expect(chat, &format!("!document.querySelector('.memory-sheet') && document.querySelector('.memory-row').innerText.includes('{value}')"));
    }
    expect(chat, "document.querySelector('.memory-semantic input:not(:checked)')");
    chat.eval("fillMemory('.memory-tools input','会议准备');document.querySelector('.memory-semantic input').click()").unwrap();
    expect(chat, "document.querySelector('.memory-semantic .memory-primary:enabled')");
    chat.eval("document.querySelector('.memory-semantic .memory-primary').click()").unwrap();
    expect(chat, "document.querySelectorAll('.memory-row').length===3 || document.querySelector('.memory-semantic [role=alert]')?.innerText.includes('嵌入模型不可用')");
    chat.eval("document.querySelector('.memory-semantic input').click();fillMemory('.memory-tools input','private todo')").unwrap();
    expect(chat, "document.querySelectorAll('.memory-row').length===1 && document.querySelector('[aria-label=完成待办]')");
    chat.eval("document.querySelector('[aria-label=完成待办]').click()").unwrap();
    expect(chat, "document.querySelector('[aria-label=重新打开待办]:enabled')");
    chat.eval("document.querySelector('[aria-label=重新打开待办]').click()").unwrap();
    expect(chat, "document.querySelector('[aria-label=完成待办]:enabled')");
    chat.eval("fillMemory('.memory-tools input','private note')").unwrap();
    expect(chat, "document.querySelector('.memory-row').innerText.includes('WK_PRIVATE_NOTE')");
    chat.eval("document.querySelector('.memory-actions button').click()").unwrap();
    expect(chat, "!document.querySelector('.space') && document.querySelector('.memory-badge > button:enabled') && document.querySelector('.memory-pending')?.innerText.includes('1 项')");
    chat.eval("document.querySelector('.memory-badge button').click()").unwrap();
    expect(chat, "document.querySelectorAll('.memory-preview').length===2 && document.querySelector('.memory-sheet:modal')?.innerText.includes('WK_PRIVATE_NOTE')");
    expect(chat, "document.querySelector('.memory-sheet .memory-check input:checked')");
    chat.eval("document.querySelector('.memory-sheet .memory-check input').click()").unwrap();
    expect(chat, "document.querySelector('.memory-badge button').innerText.includes('本次不记')");
    chat.eval("document.querySelector('.memory-sheet .memory-check input').click()").unwrap();
    expect(chat, "document.querySelector('.memory-badge button').innerText.includes('自动记忆')");
    chat.eval("[...document.querySelectorAll('.memory-preview')].find(x=>x.innerText.includes('WK_PRIVATE_NOTE')).querySelector('button').click()").unwrap();
    expect(chat, "document.querySelectorAll('.memory-preview').length===1 && document.querySelector('.memory-sheet').innerText.includes('WK_PERSONAL_PIN')");
    chat.eval("document.querySelector('.memory-sheet header button').click()").unwrap();
    expect(chat, "!document.querySelector('.memory-sheet') && document.querySelector('.memory-badge > button:enabled')");
    check_memory_preview(chat, 1);
    eprintln!("WKWebView 已验证个人记忆分类、待办、检索、引用及本次移除。");
}

fn check_memory_preview(chat: &Webview, count: usize) {
    expect(chat, "!document.querySelector('.memory-badge > button').innerText.includes('条')");
    chat.eval("document.querySelector('.memory-badge > button').click()").unwrap();
    expect(chat, &format!("document.querySelectorAll('.memory-sheet:modal .memory-preview').length==={count}"));
    chat.eval("document.querySelector('.memory-sheet header button').click()").unwrap();
    expect(chat, "!document.querySelector('.memory-sheet')");
}

fn undo_automatic_memory(chat: &Webview) {
    expect(chat, "document.querySelector('.memory-references summary')?.innerText==='本条使用的个人记忆'");
    chat.eval("document.querySelector('.memory-references summary').click()").unwrap();
    expect(chat, "document.querySelector('.memory-references')?.innerText.includes('WK_PERSONAL_PIN')");
    chat.eval("[...document.querySelectorAll('.memory-references button')].find(b=>b.innerText==='本对话不再使用' && b.parentElement.innerText.includes('WK_PERSONAL_PIN')).click()").unwrap();
    expect(chat, "document.querySelector('.memory-references')?.innerText.includes('恢复本对话使用') && document.querySelector('.memory-badge > button:enabled')");
    check_memory_preview(chat, 1);
    chat.eval("[...document.querySelectorAll('.memory-references button')].find(b=>b.innerText==='恢复本对话使用').click()").unwrap();
    expect(chat, "document.querySelector('.memory-undo')?.innerText.includes('我习惯先看结论') && document.querySelector('.memory-badge > button:enabled') && !document.querySelector('article').innerText.includes('<!--aria-')");
    check_memory_preview(chat, 2);
    chat.eval("document.querySelector('.memory-undo button').click()").unwrap();
    expect(chat, "!document.querySelector('.memory-undo') && document.querySelector('.memory-badge > button:enabled')");
    check_memory_preview(chat, 1);
    open_memories(chat);
    expect(chat, "document.querySelector('.memory-auto [aria-checked=true]:enabled') && !document.querySelector('.memory-source')");
    chat.eval("document.querySelector('.memory-auto button').click()").unwrap();
    expect(chat, "document.querySelector('.memory-auto [aria-checked=false]:enabled')");
    chat.eval("document.querySelector('[aria-label=返回对话]').click()").unwrap();
    expect(chat, "!document.querySelector('.space') && document.querySelector('.memory-badge > button:enabled') && !document.querySelector('.memory-badge').innerText.includes('自动记忆')");
    check_memory_preview(chat, 1);
    eprintln!("WKWebView 已验证自动保存、撤销、关闭和保留手动引用。");
    for (before, after) in [("true", "false"), ("false", "true")] {
        open_quick_menu(chat, ".settings-shortcuts");
        expect(chat, &format!("Boolean(document.querySelector('.memory-link'))==={before}"));
        chat.eval("document.querySelector('.plugins-shortcut').click()").unwrap();
        let selector = r#"[aria-label="插件 aria-memory"]"#;
        expect(chat, &format!("document.querySelector('{selector}[aria-checked={before}]:enabled')"));
        chat.eval(format!("document.querySelector('{selector}').click()")).unwrap();
        expect(chat, &format!("document.querySelector('{selector}[aria-checked={after}]:enabled') && Boolean(document.querySelector('.space-side a[href*=personal]'))==={after}"));
        chat.eval("document.querySelector('[aria-label=返回对话]').click()").unwrap();
        expect(chat, &format!("!document.querySelector('.space') && Boolean(document.querySelector('.memory-save'))==={after} && Boolean(document.querySelector('.memory-badge'))==={after}"));
    }
    expect(chat, "document.querySelector('.memory-badge > button:enabled') && !document.querySelector('.memory-badge').innerText.includes('自动记忆')");
    check_memory_preview(chat, 1);
    eprintln!("WKWebView 已验证插件停用、隐藏入口、重启用和手动记忆恢复。");
}

fn check_saved_reply(chat: &Webview, text: &str) {
    expect(chat, "document.querySelector('.memory-save')");
    chat.eval("document.querySelector('.memory-save').click()").unwrap();
    expect(chat, &format!("document.querySelector('.memory-sheet:modal textarea')?.value.includes('{text}') && !document.querySelector('.memory-sheet .memory-check input:checked')"));
    chat.eval("document.querySelector('.memory-sheet .memory-primary').click()").unwrap();
    expect(chat, "!document.querySelector('.memory-sheet')");
    open_memories(chat);
    expect(chat, "document.querySelector('.memory-source')");
    chat.eval("document.querySelector('.memory-source').click()").unwrap();
    expect(chat, &format!("document.querySelector('.memory-original')?.innerText.includes('{text}')"));
    chat.eval("document.querySelector('.memory-sheet header button').click()").unwrap();
    expect(chat, "!document.querySelector('.memory-sheet') && document.querySelector('[aria-label=删除记忆]:enabled')");
    chat.eval("document.querySelector('[aria-label=删除记忆]').click()").unwrap();
    expect(chat, "document.querySelector('.memory-sheet:modal .memory-primary')");
    chat.eval("document.querySelector('.memory-sheet .memory-primary').click()").unwrap();
    expect(chat, "!document.querySelector('.memory-sheet,.memory-source') && document.querySelectorAll('.memory-row').length===3");
    chat.eval("document.querySelector('[aria-label=返回对话]').click()").unwrap();
    expect(chat, &format!("!document.querySelector('.space') && document.querySelector('.answer')?.innerText.includes('{text}')"));
}

fn check_window_frame(view: &Webview) {
    use objc2::{msg_send, runtime::AnyObject};
    let window = view.window();
    assert_eq!(view.position().unwrap(), tauri::PhysicalPosition::new(0, 0));
    assert_eq!(view.size().unwrap(), window.inner_size().unwrap());
    let (tx, rx) = mpsc::channel();
    view.with_webview(move |native| unsafe {
        let webview = &*native.inner().cast::<AnyObject>();
        let window: *const AnyObject = msg_send![webview, window];
        let transparent: bool = msg_send![window, titlebarAppearsTransparent];
        let color: *const AnyObject = msg_send![window, backgroundColor];
        let srgb: *const AnyObject = msg_send![objc2::class!(NSColorSpace), sRGBColorSpace];
        let rgb: *const AnyObject = msg_send![color, colorUsingColorSpace: srgb];
        let components: [f64; 3] = [
            msg_send![rgb, redComponent],
            msg_send![rgb, greenComponent],
            msg_send![rgb, blueComponent],
        ];
        let _ = tx.send((transparent, components.map(|c| (c * 255.).round() as u8)));
    })
    .unwrap();
    let (transparent, [r, g, b]) = rx.recv_timeout(Duration::from_secs(2)).unwrap();
    assert!(
        transparent,
        "macOS title bar masks the Aria background ({r}, {g}, {b})"
    );
    let scheme = if window.theme().unwrap() == tauri::Theme::Dark {
        "dark"
    } else {
        "light"
    };
    assert_eq!(
        eval(view, "getComputedStyle(document.documentElement).colorScheme"),
        format!(r#""{scheme}""#),
    );
    assert_eq!(
        eval(view, "getComputedStyle(document.documentElement).backgroundColor"),
        format!(r#""rgb({r}, {g}, {b})""#),
    );
}

fn check_window_appearance(app: &AppHandle, chat: &Webview) {
    check_window_frame(chat);
    for theme in ["teal", "violet", "night"] {
        set_appearance(chat, theme, false);
        check_window_frame(chat);
    }
    windows::open_settings(app);
    expect(chat, "document.querySelector('.settings-home') && document.documentElement.dataset.theme === 'night'");
    check_window_frame(chat);
    windows::open_chat(app);
    expect(chat, "!document.querySelector('.space')");

    // The temporary selection must update the frame, then yield to the saved
    // night palette on reload. Reload also restores the original storage API.
    chat.eval(r#"{
        const save = Storage.prototype.setItem
        Storage.prototype.setItem = function (key, value) {
            if (key === 'aria.theme') throw new DOMException('Unavailable', 'QuotaExceededError')
            return save.call(this, key, value)
        }
    }"#).unwrap();
    set_appearance(chat, "teal", false);
    check_window_frame(chat);
    chat.eval("location.reload()").unwrap();
    expect(chat, "document.documentElement.dataset.theme === 'night' && document.querySelector('.composer textarea')");
    check_window_frame(chat);
    set_appearance(chat, "glacier", false);
    check_window_frame(chat);
    eprintln!("WKWebView 已验证原生标题栏和窗口底色跟随四种主题、临时配色、刷新与设置切换。");
}

fn set_appearance(chat: &Webview, theme: &str, simple: bool) {
    open_quick_menu(chat, ".appearance-trigger");
    chat.eval(format!(r#"
        document.querySelector('.theme-grid label:has([data-theme="{theme}"]) input').click();
        if (document.querySelector('.simple-option input').checked !== {simple})
            document.querySelector('.simple-option input').click();
    "#)).unwrap();
    expect(chat, &format!("document.documentElement.dataset.theme === '{theme}' && document.documentElement.hasAttribute('data-simple') === {simple}"));
    chat.eval("document.querySelector('.appearance-heading button').click()").unwrap();
    expect(chat, "!document.querySelector('.quick-menu')");
}

fn codex_agent(chat: &Webview, port: u16) {
    let switch_source = |source: &str| {
        expect(chat, "document.querySelector('.model-trigger:enabled') && !document.querySelector('.chat-source')");
        chat.eval("document.querySelector('.model-trigger').click()").unwrap();
        let selector = format!(r#"[data-provider="codex:{source}"] button[data-model=""]"#);
        expect(chat, &format!("document.querySelector('{selector}:enabled')"));
        chat.eval(format!("document.querySelector('{selector}').click()")).unwrap();
        expect(chat, "document.querySelector('.apply-model:enabled')");
        chat.eval("document.querySelector('.apply-model').click()").unwrap();
        expect(chat, "!document.querySelector('.provider-picker') && document.querySelector('.agent-options:enabled')");
    };
    // Installing the CLI only adds options. Set a default and verify that it leaves this draft alone.
    expect(chat, "document.querySelector('.model-trigger:enabled') && !document.querySelector('.agent-room')");
    chat.eval("document.querySelector('.model-trigger').click()").unwrap();
    expect(chat, r#"document.querySelector('[data-provider="codex:local"]:has([data-model=""]) .set-default:enabled')"#);
    chat.eval(r#"document.querySelector('[data-provider="codex:local"]:has([data-model=""]) .set-default').click()"#).unwrap();
    expect(chat, "!document.querySelector('.provider-picker,.agent-room')");
    set_appearance(chat, "night", true);
    chat.eval("location.reload()").unwrap();
    let open_account = || {
        chat.eval("document.querySelector('.controls > .agent-options').click()").unwrap();
        expect(chat, "document.querySelector('.provider-account:enabled')");
        chat.eval("document.querySelector('.provider-account').click()").unwrap();
    };
    expect(chat, "!document.querySelector('.agent-mode') && document.querySelector('.agent-room .note')?.innerText.includes('可写入临时工作区') && document.querySelector('.controls > .agent-options:enabled') && document.querySelector('.controls > .directory-trigger:enabled')?.innerText.includes('授权目录') && document.querySelector('.sidebar-settings:enabled') && document.querySelectorAll('.prompts.scenarios button').length===3 && !document.querySelector('.agent-new,.conversation-row,.chat-source,.agent-folder,.agent-skills,.plugins-shortcut,.device-window') && document.querySelector('.chat-start .composer').getBoundingClientRect().bottom < innerHeight-50");
    expect(chat, "document.querySelector('.agent-options')?.textContent.includes('gpt-6.3-astra · ultra') && !document.querySelector('.codex-row,.agent-resources')");
    expect(chat, "!document.querySelector('.agent-room .codex-compatibility')");
    expect(chat, "getComputedStyle(document.documentElement).colorScheme === 'dark' && !document.querySelector('.prompts').getClientRects().length");
    set_appearance(chat, "glacier", false);
    expect(chat, "getComputedStyle(document.documentElement).colorScheme === 'light' && document.querySelector('.prompts').getClientRects().length");
    eprintln!("WKWebView 已验证配色与精简首页在刷新后保留并可恢复默认。");
    expect(chat, r#"(() => {
        const hero=document.querySelector('.chat-start .welcome img')
        const file=document.querySelector('.composer input[type=file]')
        return hero?.naturalWidth > 0 && file && !file.getClientRects().length
            && hero.getBoundingClientRect().bottom <= document.querySelector('.composer').getBoundingClientRect().top
    })()"#);
    let draft = |text: &str| {
        chat.eval(format!(r#"{{
            const input=document.querySelector('.agent-room textarea')
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'{text}')
            input.dispatchEvent(new Event('input',{{bubbles:true}}))
        }}"#)).unwrap();
        expect(chat, &format!("document.querySelector('.agent-room .send:enabled') && document.querySelector('.agent-room textarea').value==='{text}' && !document.querySelector('.agent-room .note').innerText.includes('自动判断') && !document.querySelector('.agent-override')"));
    };
    expect(chat, "document.querySelector('.agent-options')?.title.includes('请求档位为 xhigh')");
    draft("帮我改下 README");
    draft("先讨论这个问题");
    check_memories(chat);
    open_memories(chat);
    chat.eval("fillMemory('.memory-tools input','private note')").unwrap();
    expect(chat,"document.querySelectorAll('.memory-row').length===1 && document.querySelector('.memory-row').innerText.includes('WK_PRIVATE_NOTE')");
    chat.eval("document.querySelector('[aria-label=编辑记忆]').click()").unwrap();
    expect(chat,"document.querySelector('.memory-sheet textarea')?.value==='WK_PRIVATE_NOTE'");
    chat.eval("fillMemory('.memory-sheet textarea','WK_SHARED_ONCE')").unwrap();
    expect(chat,"document.querySelector('.memory-sheet textarea')?.value==='WK_SHARED_ONCE'");
    chat.eval("document.querySelector('.memory-sheet .memory-primary').click()").unwrap();
    // Once the exact match disappears, search still returns partial matches for “private”.
    expect(chat,"!document.querySelector('.memory-sheet') && document.querySelectorAll('.memory-row').length===1 && document.querySelector('.memory-row').innerText.includes('WK_PRIVATE_TODO')");
    chat.eval("fillMemory('.memory-tools input','shared once')").unwrap();
    expect(chat,"document.querySelector('.memory-row')?.innerText.includes('WK_SHARED_ONCE')");
    chat.eval("document.querySelector('.memory-actions button').click()").unwrap();
    expect(chat,"!document.querySelector('.space') && document.querySelector('.memory-badge > button:enabled')");
    check_memory_preview(chat, 2);
    let open_tools = || {
        open_quick_menu(chat, ".agent-tools");
        expect(chat, "document.querySelector('.quick-menu .agent-skills') && !document.querySelector('.quick-menu .agent-options,.quick-menu .directory-trigger,.quick-menu .agent-directory') && !document.querySelector('.quick-menu select,.agent-override') && !document.querySelector('.quick-menu').innerText.includes('仅本条')");
    };
    open_tools();
    expect(chat, "document.querySelector('.quick-menu .agent-folder') && document.querySelector('.quick-menu .agent-images')");
    chat.eval("document.querySelector('.quick-menu').dispatchEvent(new Event('cancel',{cancelable:true}))").unwrap();
    expect(chat, "!document.querySelector('.quick-menu')");
    // Only the temporary assistant is affected.
    let set_files = |enabled: bool| {
        chat.eval(format!(r#"{{
            const plugins=(body)=>window.__TAURI__.core.invoke('assistant_request',{{payload:{{method:body?'POST':'GET',url:'plugins',assistant:'main',body}}}})
            window.filesUpdated=false
            plugins().then(r=>plugins({{id:'files',enabled:{enabled},revision:r.data.revision}}))
                .then(r=>window.filesUpdated=r.data.plugins.some(p=>p.id==='files' && p.enabled==={enabled}))
        }}"#)).unwrap();
        expect(chat, "window.filesUpdated");
    };
    set_files(false);
    chat.eval("document.querySelector('.directory-trigger').click()").unwrap();
    expect(chat,"document.querySelector('.directory-picker:modal')?.innerText.includes('Codex · 系统配置') && !document.querySelector('.quick-menu,.codex-row')");
    expect(chat, "document.querySelector('.directory-picker .file-plugin-notice')?.innerText.includes('工作助手') && !document.querySelector('.directory-picker .file-plugin-notice button') && !document.querySelector('.directory-picker').innerText.includes('目录已授权')");
    chat.eval("document.querySelector('.directory-picker').dispatchEvent(new Event('cancel',{cancelable:true}))").unwrap();
    expect(chat,"!document.querySelector('.directory-picker')");
    expect(chat, "!document.querySelector('.quick-menu,.codex-row') && document.querySelector('.composer textarea').value==='先讨论这个问题'");
    chat.eval("document.querySelector('.directory-trigger').click()").unwrap();
    expect(chat, "document.querySelector('.directory-list button:enabled')?.innerText.includes('模拟周报')");
    chat.eval("document.querySelector('.directory-list button').click()").unwrap();
    expect(chat, "document.querySelector('.directory-picker .apply-model:enabled')?.innerText==='授权并启用文件检索'");
    chat.eval("document.querySelector('.directory-picker .apply-model').click()").unwrap();
    // Before first send a directory is only a draft. It neither enables the plugin nor pins the recipient.
    expect(chat, "!document.querySelector('.file-plugin-notice,.codex-row,.directory-picker') && document.querySelector('.directory-trigger[data-state=selected]:enabled')?.title==='模拟周报 · 首次发送时生效' && document.querySelector('.composer textarea').value==='先讨论这个问题'");
    chat.eval(r#"window.__TAURI__.core.invoke('assistant_request',{payload:{method:'GET',url:'plugins',assistant:'main'}})
        .then(r=>window.filesRemainDisabled=r.data.plugins.some(p=>p.id==='files' && !p.enabled))"#).unwrap();
    expect(chat, "window.filesRemainDisabled");
    chat.eval("document.querySelector('.agent-options').click()").unwrap();
    expect(chat, r#"document.querySelector('[data-provider="codex:aria"] button[data-model=""]')"#);
    chat.eval(r#"document.querySelector('[data-provider="codex:aria"] button[data-model=""]').click()"#).unwrap();
    expect(chat,"document.querySelector('.provider-picker .apply-model:enabled')?.innerText==='选用模型' && !document.querySelector('.picker-notices')?.innerText.includes('不读取文件')");
    chat.eval("document.querySelector('.provider-picker').dispatchEvent(new Event('cancel',{cancelable:true}))").unwrap();
    expect(chat,"!document.querySelector('.provider-picker')");
    // Restore file tools for the subsequent conversation without granting this directory.
    set_files(true);
    chat.eval("document.querySelector('.directory-trigger').click()").unwrap();
    expect(chat,"Array.from(document.querySelectorAll('.directory-picker button:enabled')).some(b=>b.innerText==='不读取文件')");
    chat.eval("Array.from(document.querySelectorAll('.directory-picker button:enabled')).find(b=>b.innerText==='不读取文件').click()").unwrap();
    expect(chat,"document.querySelector('.directory-trigger[data-state=disabled]:enabled') && !document.querySelector('.directory-picker')");
    switch_source("aria");
    expect(chat,"document.querySelector('.agent-room .note')?.innerText.includes('Codex · Aria 配置') && document.querySelector('.composer textarea').value==='先讨论这个问题'");
    switch_source("local");
    expect(chat,"document.querySelector('.agent-tools:enabled') && !document.querySelector('.directory-trigger[data-state=selected],.codex-row') && document.querySelector('.composer textarea').value==='先讨论这个问题'");
    open_tools();
    chat.eval("document.querySelector('.agent-skills').click()").unwrap();
    expect(chat, "Array.from(document.querySelectorAll('.resource-skill')).some(el=>el.innerText.includes('writing.polish'))");
    chat.eval("Array.from(document.querySelectorAll('.resource-skill')).find(el=>el.innerText.includes('writing.polish')).click()").unwrap();
    expect(chat, "document.querySelector('.resource-skill[aria-pressed=true]')");
    chat.eval("document.querySelector('.resource-footer .primary').click()").unwrap();
    expect(chat,"document.querySelector('.agent-room .send:enabled') && document.querySelector('.agent-picked')?.innerText.includes('writing.polish') && document.querySelector('.agent-room .note')?.innerText.includes('Codex · 系统配置') && !document.querySelector('.codex-row')");
    chat.eval("document.querySelector('.agent-room .send').click()").unwrap();
    expect(chat,"document.querySelector('.agent-room .answer')?.innerText.includes('日常问答完成') && document.querySelector('.agent-tools:enabled') && document.querySelectorAll('.codex-row').length===1");
    expect(chat, "!document.querySelector('.agent-room .codex-compatibility')");
    expect(chat, "document.querySelector('.agent-options')?.textContent.includes('gpt-6.3-astra · ultra')");
    expect(chat, "document.querySelector('.memory-badge > button:enabled') && !document.querySelector('.user').innerText.includes('WK_')");
    check_memory_preview(chat, 1);
    check_saved_reply(chat, "日常问答完成");
    open_quick_menu(chat, ".agent-details");
    expect(chat, "document.querySelector('.quick-menu')?.innerText.includes('请求档位为 xhigh')");
    chat.eval("document.querySelector('.quick-menu').dispatchEvent(new Event('cancel',{cancelable:true}))").unwrap();
    expect(chat, "!document.querySelector('.quick-menu')");
    open_tools();
    chat.eval("document.querySelector('.agent-folder').click()").unwrap();
    expect(chat, "document.querySelector('.agent-scope .primary:enabled') && document.querySelector('.agent-scope').innerText.includes('agent-project') && document.querySelector('.agent-scope').innerText.includes('修改项目文件') && !document.querySelector('.agent-scope').innerText.includes('仅本条')");
    chat.eval("document.querySelector('.agent-scope .primary').click()").unwrap();
    expect(chat,"document.querySelector('.agent-room .note')?.innerText.includes('可写入项目') && !document.querySelector('.agent-mode') && document.querySelector('.agent-project')?.innerText.includes('agent-project')");
    draft("就按这个做");
    draft("我习惯先看结论。讨论实施步骤");
    chat.eval("document.querySelector('.agent-room .send').click()").unwrap();
    expect(chat, "document.querySelector('.agent-tools:enabled') && document.querySelector('.agent-room article')?.innerText.includes('规划已完成') && !document.querySelector('.agent-continue')");
    undo_automatic_memory(chat);
    draft("就按这个做？");
    draft("就按这个做");
    expect(chat, "document.querySelectorAll('.user').length===2");
    open_account();
    expect(chat, "document.querySelector('.resource-account')?.innerText.includes('mock') && !document.querySelector('.agent-resources select')");
    chat.eval("document.querySelector('.resource-tabs button:nth-child(3)').click()").unwrap();
    expect(chat, "document.querySelector('.native-inventory')?.innerText.includes('多代理') && document.querySelector('.native-inventory').innerText.includes('Hooks') && !document.querySelector('.resource-body select').value");
    chat.eval("document.querySelector('.extension-actions button').click()")
        .unwrap();
    expect(chat, "document.querySelectorAll('.extension-row').length===2 && document.querySelector('.codex-extensions').innerText.includes('aria-wk-addon')");
    chat.eval(r#"{
        const input=document.querySelector('.codex-extensions input[type=search]')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'aria-wk-addon')
        input.dispatchEvent(new Event('input',{bubbles:true}))
    }"#).unwrap();
    expect(chat, "document.querySelectorAll('.extension-row').length===1 && document.querySelector('.extension-row button:enabled')");
    chat.eval("document.querySelector('.extension-row button').click()")
        .unwrap();
    expect(chat, "document.querySelector('.codex-extensions .resource-account button:enabled') && ['aria-wk-addon:check','1.2.3','Codex · 系统配置','确认安装'].every(t=>document.querySelector('.codex-extensions').innerText.includes(t))");
    chat.eval("document.querySelector('.codex-extensions .resource-account button').click()")
        .unwrap();
    expect(chat, "document.querySelector('.codex-extensions [role=status]')?.innerText.includes('已安装并启用') && document.querySelector('.resource-tabs button:enabled')");
    chat.eval("document.querySelector('.resource-tabs button:nth-child(2)').click()")
        .unwrap();
    expect(chat, "Array.from(document.querySelectorAll('.resource-skill')).some(el=>el.innerText.includes('aria-wk-addon:check'))");
    chat.eval("document.querySelector('.resource-tabs button:nth-child(3)').click()")
        .unwrap();
    expect(chat,"document.querySelector('.native-inventory') && document.querySelector('.extension-actions button:last-child:enabled')");
    chat.eval("document.querySelector('.extension-actions button:last-child').click()")
        .unwrap();
    expect(chat,"document.querySelector('.codex-extensions')?.innerText.includes('当前账号未提供应用') && document.querySelector('.resource-tabs button:enabled')");
    chat.eval("document.querySelector('.resource-tabs button:last-child').click()")
        .unwrap();
    expect(
        chat,
        "document.querySelector('.resource-body > .resource-check:enabled')",
    );
    chat.eval("document.querySelector('.resource-body > .resource-check').click()")
        .unwrap();
    expect(chat, "document.querySelector('.resource-server button:enabled') && document.querySelector('.resource-server').innerText.includes('需要授权')");
    chat.eval("document.querySelector('.resource-server button').click()")
        .unwrap();
    expect(chat, "document.querySelector('.resource-server .resource-account')?.innerText.includes('http://127.0.0.1:') && !document.querySelector('.resource-body').innerText.includes('state=') && document.querySelector('.resource-server .resource-account button:last-child')?.innerText.includes('取消授权请求') && !document.querySelector('.resource-tabs button:enabled')");
    chat.eval(
        "document.querySelector('.resource-server .resource-account button:last-child').click()",
    )
    .unwrap();
    expect(chat, "document.querySelector('.resource-tabs button:enabled') && !document.querySelector('.resource-server .resource-account,.agent-resources [role=alert]')");
    chat.eval("document.querySelector('.resource-tabs button:first-child').click()").unwrap();
    expect(chat, "document.querySelector('.resource-account')");
    chat.eval("document.querySelector('.resource-top button:last-child').click()").unwrap();
    expect(chat, "!document.querySelector('.agent-resources')");
    chat.eval("document.querySelector('.agent-options').click()").unwrap();
    expect(chat, r#"document.querySelector('[data-provider="codex:local"] [data-model="gpt-6.3-astra"]:enabled')"#);
    chat.eval(r#"document.querySelector('[data-provider="codex:local"] [data-model="gpt-6.3-astra"]').click()"#).unwrap();
    expect(chat, r#"(() => {
        const group=document.querySelector('[aria-label="Codex reasoning effort"]')
        const label=value=>group.querySelector('input[value="'+value+'"]')?.parentElement.textContent
        return group.querySelector('input:checked')?.value==='' && label('')==='Default · ultra' && label('high')==='high'
            && label('ultra')==='ultra' && label('persistent')==='persistent'
            && document.querySelector('.picker-row [aria-pressed=true]').getBoundingClientRect().height>=36
            && document.querySelector('#codex-effort-hint')?.innerText.includes('请求档位为 xhigh')
    })()"#);
    for (preset, hint) in [("persistent", "请求档位为 disabled"), ("ultra", "请求档位为 xhigh"), ("high", "仅用于当前对话")] {
        chat.eval(format!(r#"document.querySelector('.effort-grid input[value="{preset}"]').click()"#)).unwrap();
        expect(chat, &format!(r#"document.querySelector('.effort-grid input:checked')?.value==='{preset}' && document.querySelector('#codex-effort-hint')?.innerText.includes('{hint}')"#));
    }
    chat.eval("document.querySelector('.apply-model').click()").unwrap();
    expect(chat, "!document.querySelector('.provider-picker') && document.querySelector('.agent-options:enabled')?.textContent.includes('high')");
    open_account();
    expect(chat, "document.querySelector('.resource-tabs button:last-child:enabled')");
    chat.eval("document.querySelector('.resource-tabs button:last-child').click()").unwrap();
    expect(chat, "document.querySelector('.resource-server input:checked')");
    chat.eval("document.querySelector('.resource-server input').click()").unwrap();
    expect(chat, "document.querySelector('.resource-server')?.innerText.includes('本对话停用')");
    chat.eval("document.querySelector('.resource-tabs button:nth-child(2)').click()").unwrap();
    for name in ["aria-wk", "aria-wk-addon:check"] {
        let selector = format!(
            "Array.from(document.querySelectorAll('.resource-skill')).find(el=>el.querySelector('b')?.innerText==='${name}')"
        );
        expect(chat, &format!("{selector}?.disabled===false"));
        chat.eval(format!("{selector}.click()")).unwrap();
        expect(
            chat,
            &format!("{selector}?.getAttribute('aria-pressed')==='true'"),
        );
    }
    chat.eval("document.querySelector('.resource-footer .primary').click()").unwrap();
    expect(chat, "document.querySelector('.agent-picked')?.innerText.includes('aria-wk') && document.querySelector('.agent-options')?.textContent.includes('high')");
    expect(chat, "document.querySelector('.agent-room textarea').value==='就按这个做' && document.querySelector('.note').innerText.includes('可写入项目')");
    chat.eval("document.querySelector('.agent-room .send').click()").unwrap();
    expect(chat, "document.querySelector('.agent-approval')?.innerText.includes('denied.txt') && document.querySelector('.note')?.innerText.includes('可写入项目') && document.querySelector('.stop:enabled') && document.querySelector('.agent-state')?.innerText.trimEnd()==='等待你的确认'");
    expect(chat, "document.querySelector('.agent-options:disabled') && document.querySelector('.directory-trigger:disabled') && Array.from(document.querySelectorAll('article > :not(.execution-results)')).every(el=>!el.innerText.includes('denied.txt')) && !document.querySelector('article .execution-results [data-state=succeeded]')");
    chat.eval("document.querySelector('.conversation-tabs button:last-child').click()").unwrap();
    expect(chat, "document.querySelector('.trace-panel:not([hidden]) .trace-pending')");
    chat.eval("document.querySelector('.trace-pending').click()").unwrap();
    expect(chat, "document.querySelector('.trace-panel[hidden]') && document.activeElement.matches('.agent-approval[data-pending]') && document.querySelector('.agent-approval .primary:enabled')");
    chat.eval("document.querySelector('.agent-actions button').click()").unwrap();
    expect(chat, "document.querySelector('.agent-room article')?.innerText.includes('临时任务完成') && !document.querySelector('.agent-room .stop')");
    expect(chat, "!document.querySelector('.agent-picked')");
    assert!(!skill_home().unwrap().join("agent-project/denied.txt").exists());
    chat.eval("document.querySelector('.conversation-tabs button:last-child').click()").unwrap();
    expect(chat, "document.querySelector('.trace-panel:not([hidden])') && !document.querySelector('.trace-pending')");
    chat.eval("Array.from(document.querySelectorAll('.trace-filters button')).find(b=>b.innerText==='授权').click()").unwrap();
    expect(chat, "document.querySelector('.trace-view').innerText.includes('已拒绝')");
    chat.eval("document.querySelector('.trace-issues').click()").unwrap();
    expect(chat, "document.querySelector('.trace-view').innerText.includes('已拒绝')");
    chat.eval(r#"document.querySelector('.conversation-tabs button:first-child').click()"#).unwrap();
    expect(chat, "document.querySelector('.trace-panel[hidden]')");
    draft("为什么这么改？");
    open_tools();
    expect(chat, "!document.querySelector('.agent-folder') && document.querySelector('.controls > .directory-trigger') && document.querySelector('.agent-images')");
    chat.eval("document.querySelector('.quick-menu').dispatchEvent(new Event('cancel',{cancelable:true}))").unwrap();
    expect(chat, "!document.querySelector('.quick-menu') && document.querySelector('.agent-room textarea').value==='为什么这么改？'");
    chat.eval(r#"{
        const input=document.querySelector('.agent-room input[type=file]')
        const dt=new DataTransfer()
        const bytes=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), c=>c.charCodeAt(0))
        dt.items.add(new File([bytes], 'proof.png', {type:'image/png'}))
        input.files=dt.files
        input.dispatchEvent(new Event('change',{bubbles:true}))
    }"#).unwrap();
    expect(chat, "document.querySelector('.agent-picked img')?.naturalWidth===1 && document.querySelector('.send:enabled')");
    chat.eval("document.querySelector('.agent-room .send').click()").unwrap();
    expect(chat, "document.querySelector('article')?.innerText.includes('解释完成') && document.querySelector('.agent-tools:enabled') && !document.querySelector('.agent-override')");
    draft("请帮我读取测试服务中今天的报告");
    chat.eval("document.querySelector('.agent-room .send').click()").unwrap();
    expect(chat, "document.querySelector('.agent-approval[data-extension=install] .primary:enabled') && ['aria-in-chat@aria-tests','1.2.4','chat_mcp','Codex · 系统配置','确认安装','暂不安装','读取今天的报告需要访问测试服务，目前缺少读取工具。'].every(t=>document.querySelector('.agent-approval').innerText.includes(t)) && !document.querySelector('.agent-resources')");
    chat.eval("document.querySelector('.agent-approval .primary').click()").unwrap();
    expect(chat, "document.querySelector('.agent-approval[data-extension=inspect] .primary:enabled') && document.querySelector('.agent-approval').innerText.includes('chat_mcp')");
    chat.eval("document.querySelector('.agent-approval[data-extension=inspect] .primary').click()").unwrap();
    expect(chat, "document.querySelector('.agent-approval[data-extension=oauth]')?.innerText.includes('http://127.0.0.1:') && document.querySelector('.agent-approval').innerText.includes('chat_mcp') && !document.querySelector('.agent-approval').innerText.includes('state=')");
    chat.eval("Array.from(document.querySelectorAll('.agent-approval[data-extension=oauth] .agent-actions button')).find(b=>b.innerText.trim()==='暂不授权').click()").unwrap();
    expect(chat,"document.querySelector('article')?.innerText.includes('已跳过授权，暂时无法读取报告') && document.querySelector('.agent-tools:enabled')");
    chat.eval("document.querySelector('aside .new').click()").unwrap();
    expect(chat, "document.querySelector('.agent-tools:enabled') && !document.querySelector('.agent-room .answer')");
    chat.eval("document.querySelector('.codex-row button').click()").unwrap();
    expect(chat, "document.querySelector('.agent-room article')?.innerText.includes('临时任务完成')");
    draft("执行临时项目测试");
    chat.eval("document.querySelector('.agent-room .send').click()").unwrap();
    expect(chat, "document.querySelector('.agent-room [role=status]')?.innerText==='处理中' && document.querySelector('.agent-room article')?.innerText.includes('等待中断')");
    chat.eval("document.querySelector('.agent-room .stop').click()").unwrap();
    expect(chat, "document.querySelector('.agent-room')?.innerText.includes('已停止')");
    open_quick_menu(chat, ".agent-details");
    expect(chat, "document.querySelector('.quick-menu').innerText.includes('agent-project') && document.querySelector('.quick-menu').innerText.includes('对话累计') && !document.querySelector('.quick-menu').innerText.includes('预判')");
    expect(chat, "document.querySelector('.agent-fork:enabled') && document.querySelector('.agent-review:enabled') && document.querySelector('.agent-compact:enabled') && !document.querySelector('.agent-picked img')");
    chat.eval("document.querySelector('.agent-fork').click()").unwrap();
    expect(chat, "document.querySelectorAll('.codex-row').length===2 && document.querySelector('.agent-room article')?.innerText.includes('与原对话共用项目文件') && document.querySelector('.agent-room article').innerText.includes('解释完成')");
    open_quick_menu(chat, ".codex-row.selected .history-trigger");
    chat.eval("document.querySelector('.archive-chat').click()").unwrap();
    expect(chat, "document.querySelectorAll('.codex-row').length===1 && !document.querySelector('.codex-row.selected')");
    chat.eval("document.querySelector('.history-tabs button:last-child').click()").unwrap();
    open_quick_menu(chat, ".codex-row.selected .history-trigger");
    chat.eval("[...document.querySelectorAll('.quick-menu button')].find(b=>b.innerText.includes('重命名')).click()").unwrap();
    expect(chat, "document.querySelector('.history-dialog input')");
    chat.eval("fillMemory('.history-dialog input','已归档分支');").unwrap();
    expect(chat, "document.querySelector('.history-dialog .primary:enabled')");
    chat.eval("document.querySelector('.history-dialog .primary').click()").unwrap();
    expect(chat, "document.querySelector('.codex-row.selected span')?.textContent==='已归档分支' && document.querySelector('.agent-room .title')?.textContent==='已归档分支'");
    chat.eval("document.querySelector('.codex-row.selected span').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:80,clientY:130}))").unwrap();
    expect(chat, "document.querySelector('.quick-menu:modal .remove-chat:enabled')");
    chat.eval("document.querySelector('.remove-chat').click()").unwrap();
    expect(chat, "document.querySelector('.history-dialog .primary:enabled')");
    chat.eval("document.querySelector('.history-dialog .primary:enabled').click()").unwrap();
    expect(chat, "!document.querySelector('.codex-row,.agent-details,.history-dialog')");
    chat.eval("document.querySelector('.history-tabs button:first-child').click()").unwrap();
    expect(chat, "document.querySelectorAll('.codex-row').length===1 && !document.querySelector('.agent-details')");
    chat.eval("document.querySelector('.codex-row button').click()").unwrap();
    expect(chat, "document.querySelector('.agent-room article')?.innerText.includes('已停止') && !document.querySelector('.agent-room article').innerText.includes('已创建对话分支')");
    open_quick_menu(chat, ".agent-details");
    chat.eval("document.querySelector('.remove-chat').click()").unwrap();
    expect(chat, "document.querySelector('.history-dialog .primary:enabled')");
    chat.eval("document.querySelector('.history-dialog .primary:enabled').click()").unwrap();
    expect(chat, "document.querySelector('.agent-tools:enabled') && !document.querySelector('.codex-row')");
    // Only mutate the private test home, never the user's CLI configuration.
    use std::os::unix::fs::DirBuilderExt;
    let isolated = skill_home().unwrap().join("codex-agent");
    std::fs::DirBuilder::new()
        .mode(0o700)
        .recursive(true)
        .create(&isolated)
        .unwrap();
    let configure = |model: &str, effort: &str| {
        std::fs::write(
            isolated.join("config.toml"),
            format!("model = \"{model}\"\nmodel_reasoning_effort = \"{effort}\"\n"),
        )
        .unwrap();
    };
    configure("gpt-5.4", "medium");
    switch_source("aria");
    expect(chat, "document.querySelector('.agent-room .note')?.innerText.includes('Codex · Aria 配置') && document.querySelector('.agent-options')?.textContent.includes('gpt-5.4 · medium')");
    draft("切换窗口后继续编辑");
    configure("gpt-6.3-astra", "persistent");
    chat.eval("window.dispatchEvent(new Event('focus'))").unwrap();
    expect(chat, "document.querySelector('.agent-options')?.textContent.includes('gpt-6.3-astra · persistent') && document.querySelector('.agent-options')?.title.includes('请求档位为 disabled') && document.querySelector('.composer textarea').value==='切换窗口后继续编辑' && !document.querySelector('.codex-row')");
    open_account();
    expect(chat, "document.querySelector('.resource-account')?.innerText.includes('未登录') && document.querySelector('.resource-account button')?.innerText.includes('登录 ChatGPT')");
    chat.eval("document.querySelector('.resource-top button:last-child').click()").unwrap();
    expect(chat, "!document.querySelector('.agent-resources,.codex-row') && document.querySelector('.agent-room .note')?.innerText.includes('Codex · Aria 配置')");
    let window = chat.window();
    window.set_size(LogicalSize::new(450.,520.)).unwrap();
    expect(chat, "innerWidth===450 && document.documentElement.scrollWidth===innerWidth && document.querySelector('.agent-room .send').getBoundingClientRect().right<=innerWidth && document.querySelector('.agent-room .note')?.innerText.includes('Codex · Aria 配置')");
    expect(chat, "document.querySelector('.agent-room header button[aria-label=展开侧栏]')");
    chat.eval("document.querySelector('.agent-room header button[aria-label=展开侧栏]').click()").unwrap();
    switch_source("local");
    chat.eval("document.querySelector('.scrim').click()").unwrap();
    expect(chat, "document.querySelector('.agent-room .note')?.innerText.includes('Codex · 系统配置') && !document.querySelector('.codex-row')");
    expect(chat, "document.querySelector('.agent-options')?.textContent.includes('gpt-6.3-astra · ultra') && !document.querySelector('.codex-row')");
    // An encrypted direct entry must never become a second CLI model or supply the CLI with credentials.
    std::fs::write(
        isolated.join("config.toml"),
        format!(r#"model = "gpt-6.3-astra"
model_reasoning_effort = "ultra"
model_provider = "isolated_mock"
[model_providers.isolated_mock]
name = "Isolated mock"
base_url = "http://127.0.0.1:{port}/custom/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[analytics]
enabled = false
"#),
    ).unwrap();
    chat.eval(r#"{
        const localId=crypto.randomUUID(), version=crypto.randomUUID()
        const profile={name:'WK Direct',model:'gpt-6.3-astra',format:'openai',baseUrl:'http://127.0.0.1:PORT/custom/v1',proxy:'',apiKey:'wk-test-only',contextWindow:64000,maxOutputTokens:4096}
        window.__TAURI__.core.invoke('assistant_request',{payload:{method:'POST',url:'drafts',assistant:'main',body:{localId,next:{localId,version,profile}}}}).then(r=>window.directSaved=!r.error)
    }"#.replace("PORT", &port.to_string())).unwrap();
    expect(chat, "window.directSaved");
    chat.eval("document.querySelector('.controls > .agent-options').click()").unwrap();
    expect(chat, r#"document.querySelector('[data-provider^="local:"] [data-model]')?.getAttribute('aria-label').includes('WK Direct') && document.querySelector('[data-provider="codex:aria"] [data-model=""]') && !document.querySelector('[data-provider^="gateway:"]') && !document.querySelector('.provider-picker').innerText.includes('wk-test-only')"#);
    chat.eval(r#"document.querySelector('[data-provider="codex:aria"] [data-model=""]').click()"#).unwrap();
    expect(chat, "document.querySelector('.apply-model:enabled')");
    chat.eval("document.querySelector('.apply-model').click()").unwrap();
    expect(chat, "!document.querySelector('.provider-picker') && document.querySelector('.agent-room .note')?.innerText.includes('Codex · Aria 配置') && document.querySelector('.agent-options')?.innerText.includes('ultra')");
    open_tools();
    chat.eval("document.querySelector('.agent-folder').click()").unwrap();
    expect(chat, "document.querySelector('.agent-scope .primary:enabled')");
    chat.eval("document.querySelector('.agent-scope .primary').click()").unwrap();
    expect(chat, "document.querySelector('.agent-room .note')?.innerText.includes('可写入项目') && !document.querySelector('.agent-mode') && document.querySelector('.agent-project') && document.querySelector('.agent-room .send').getBoundingClientRect().right<=innerWidth && !document.querySelector('.agent-folder,.chat-source')");
    expect(chat, "document.querySelector('.agent-room .note')?.innerText.includes('Codex · Aria 配置')");
    draft("测试独立配置，读取 fixture.txt");
    chat.eval("document.querySelector('.agent-room .send').click()").unwrap();
    expect(chat, "document.querySelector('.agent-approval')?.innerText.includes('cat fixture.txt') && document.querySelector('.agent-approval .primary:enabled')?.innerText.includes('允许本次')");
    chat.eval("document.querySelector('.agent-approval .primary').click()").unwrap();
    expect(chat, "document.querySelector('.agent-room article')?.innerText.includes('本机模型测试完成') && document.querySelector('.agent-tools:enabled')");
    expect(chat, "document.querySelector('.agent-options')?.textContent.includes('gpt-6.3-astra · ultra')");
    chat.eval("document.querySelector('.controls > .agent-options').click()").unwrap();
    expect(chat, r#"document.querySelector('[data-provider="codex:aria"] [aria-pressed=true]') && document.documentElement.scrollWidth===innerWidth"#);
    chat.eval(r#"document.querySelector('[data-provider="codex:local"] [data-model=""]').click()"#).unwrap();
    expect(chat, "document.querySelector('.apply-model:enabled')?.innerText==='交接对话'");
    chat.eval(r#"document.querySelector('[data-provider="codex:aria"] [data-model=""]').click()"#).unwrap();
    expect(chat, r#"(() => {
        const footer=document.querySelector('.picker-actions')
        const body=document.querySelector('.picker-list')
        const tabs=document.querySelector('.picker-heading')
        const grid=document.querySelector('.effort-grid')
        return grid && [body,tabs,grid,footer].every(el=>el.scrollWidth<=el.clientWidth)
            && footer.getBoundingClientRect().bottom<=innerHeight
            && tabs.getBoundingClientRect().top>=0
    })()"#);
    chat.eval(r#"{const label=document.querySelector('.effort-grid input[value="persistent"]').parentElement
        label.scrollIntoView({block:'nearest'})
        label.click()
    }"#).unwrap();
    expect(chat, r#"document.querySelector('.effort-grid input:checked')?.value==='persistent'
        && document.querySelector('#codex-effort-hint')?.innerText.includes('持续推进任务')
        && document.querySelector('#codex-effort-hint').getBoundingClientRect().bottom <= document.querySelector('.picker-actions').getBoundingClientRect().top"#);
    chat.eval("document.querySelector('.apply-model').click()").unwrap();
    expect(chat, "document.querySelector('.agent-options')?.textContent.includes('gpt-6.3-astra · persistent') && !document.querySelector('.agent-options').textContent.includes('disabled')");
    draft("确认持续执行预设");
    expect(chat, r#"(() => {
        const controls=document.querySelector('.agent-room .controls')
        const fields=['.agent-tools','.agent-options','.directory-trigger','.send'].map(s=>controls.querySelector(s).getBoundingClientRect())
        return controls.scrollWidth<=controls.clientWidth && fields.every((b,i)=>b.width>26 && b.right<=innerWidth && (!i || fields[i-1].right<=b.left))
            && document.querySelector('article .tool-group:not([open])') && !document.querySelector('article .tool-group summary').innerText.includes('cat fixture.txt') && document.querySelector('.execution-results')?.innerText.includes('退出码 0')
    })()"#);
    chat.eval("document.querySelector('.conversation-tabs button:last-child').click()").unwrap();
    expect(chat, "Array.from(document.querySelectorAll('.trace-row')).some(el=>el.innerText.includes('命令'))");
    chat.eval("Array.from(document.querySelectorAll('.trace-row')).find(el=>el.innerText.includes('命令')).click()").unwrap();
    expect(chat, "document.querySelector('.trace-detail')?.innerText.includes('cat fixture.txt')");
    chat.eval("window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))").unwrap();
    expect(chat, "document.querySelector('.trace-panel[hidden]') && document.querySelector('.composer textarea').value==='确认持续执行预设'");
    chat.eval("document.querySelector('.agent-room .send').click()").unwrap();
    expect(chat, "document.querySelectorAll('.agent-room .answer').length===2 && document.querySelector('.agent-tools:enabled')");
    open_quick_menu(chat, ".agent-details");
    expect(chat, "document.querySelector('.quick-menu')?.innerText.includes('请求档位为 disabled') && document.querySelector('.agent-options')?.textContent.includes('gpt-6.3-astra · persistent')");
    chat.eval("document.querySelector('.quick-menu').dispatchEvent(new Event('cancel',{cancelable:true}))").unwrap();
    chat.eval("document.querySelector('.directory-trigger').click()").unwrap();
    expect(chat, "document.querySelector('.directory-picker:modal')?.innerText.includes('Codex · Aria 配置') && document.querySelector('.directory-list button:enabled')?.innerText.includes('模拟周报')");
    chat.eval("document.querySelector('.directory-list button').click()").unwrap();
    expect(chat, "document.querySelector('.directory-picker .apply-model:enabled')");
    chat.eval("document.querySelector('.directory-picker .apply-model').click()").unwrap();
    expect(chat, "document.querySelector('.directory-trigger[data-state=selected]')?.title==='模拟周报' && document.querySelector('.directory-trigger[data-state=selected] span').getBoundingClientRect().width>25 && getComputedStyle(document.querySelector('.directory-trigger[data-state=selected]')).visibility==='visible' && !document.querySelector('.directory-picker') && document.documentElement.scrollWidth===innerWidth");
    draft("读取授权目录里的周报并追加文字，写入前先确认");
    chat.eval("document.querySelector('.agent-room .send').click()").unwrap();
    expect(chat, "document.querySelector('.write-preview')?.innerText.includes('WK_ARIA_SCOPED_PROOF') && document.querySelector('.approval .grant:enabled')?.innerText.includes('确认写入')");
    chat.eval("document.querySelector('.conversation-tabs button:last-child').click()").unwrap();
    expect(chat, "document.querySelector('.trace-panel:not([hidden]) .trace-pending')?.innerText.includes('申请写入文件')");
    chat.eval("document.querySelector('.trace-pending').click()").unwrap();
    expect(chat, "document.querySelector('.trace-panel[hidden]') && document.activeElement.matches('.approval[data-pending]') && document.activeElement.querySelector('.write-preview')");
    assert_eq!(std::fs::read_to_string(skill_home().unwrap().join("reports/weekly.txt")).unwrap(), "WK_ARIA_SCOPED_PROOF");
    chat.eval("document.querySelector('.approval .grant').click()").unwrap();
    expect(chat, "document.querySelectorAll('.agent-room .answer').length===3 && document.querySelector('.agent-tools:enabled') && !document.querySelector('.approval') && !document.querySelector('.agent-room article').innerText.includes('SHA-256') && document.querySelector('article .tool-group:not([open])')");
    chat.eval("document.querySelector('.conversation-tabs button:last-child').click()").unwrap();
    chat.eval("document.querySelector('.trace-back')?.click()").unwrap();
    expect(chat, "document.querySelector('.trace-list-heading button')");
    chat.eval("Array.from(document.querySelectorAll('.trace-list-heading button')).find(b=>b.innerText==='全部展开')?.click()").unwrap();
    expect(chat, "document.querySelector('.trace-panel:not([hidden])')?.innerText.includes('写入文件')");
    chat.eval("Array.from(document.querySelectorAll('.trace-row')).find(el=>el.innerText.includes('写入文件')).click()").unwrap();
    expect(chat, "document.querySelector('.trace-detail pre')?.innerText.includes('weekly.txt') && !document.querySelector('article').innerText.includes('SHA-256') && document.querySelector('.trace-view').scrollWidth<=document.querySelector('.trace-view').clientWidth");
    chat.eval(r#"document.querySelector('.conversation-tabs button:first-child').click()"#).unwrap();
    expect(chat, "document.querySelector('.trace-panel[hidden]')");
    // A different window disables the plugin while this conversation stays open.
    set_files(false);
    draft("描述一下这个项目");
    chat.eval("document.querySelector('.agent-room .send').click()").unwrap();
    expect(chat, "document.querySelectorAll('.agent-room .answer').length===4 && document.querySelector('.agent-room .file-plugin-notice button:enabled') && !document.querySelector('article').innerText.includes('插件已停用')");
    chat.eval("document.querySelector('.conversation-tabs button:last-child').click()").unwrap();
    chat.eval("document.querySelector('.trace-back')?.click()").unwrap();
    for filter in ["工具", "授权", "仅异常"] {
        chat.eval(format!("Array.from(document.querySelectorAll('.trace-overview button')).find(el=>el.innerText==='{filter}').click()")).unwrap();
        expect(chat, "Array.from(document.querySelectorAll('.trace-row')).some(el=>el.innerText.includes('浏览目录') && el.innerText.includes('已阻止'))");
        chat.eval("Array.from(document.querySelectorAll('.trace-row')).find(el=>el.innerText.includes('浏览目录') && el.innerText.includes('已阻止')).click()").unwrap();
        expect(chat, "document.querySelector('.trace-detail pre')?.innerText.includes('「文件检索」插件已停用') && document.querySelector('.trace-detail pre').innerText.includes('启用文件检索') && !document.querySelector('.trace-view').innerText.includes('WK_ARIA_SCOPED_PROOF')");
        chat.eval("document.querySelector('.trace-back').click()").unwrap();
    }
    chat.eval(r#"document.querySelector('.conversation-tabs button:first-child').click()"#).unwrap();
    draft("保留我的草稿");
    chat.eval("document.querySelector('.directory-trigger').click()").unwrap();
    expect(chat, "document.querySelector('.directory-picker:modal .file-plugin-notice button:enabled') && document.querySelector('.directory-picker').scrollWidth<=document.querySelector('.directory-picker').clientWidth");
    chat.eval("document.querySelector('.directory-picker .file-plugin-notice button').click()").unwrap();
    expect(chat, "document.querySelector('.directory-picker:modal .directory-list button:enabled') && !document.querySelector('.file-plugin-notice')");
    chat.eval("document.querySelector('.directory-picker').dispatchEvent(new Event('cancel',{cancelable:true}))").unwrap();
    expect(chat, "!document.querySelector('.directory-picker') && document.querySelector('.directory-trigger[data-state=selected]:enabled')?.title==='模拟周报' && document.querySelector('.composer textarea').value==='保留我的草稿' && document.querySelectorAll('.agent-room .answer').length===4");
    assert_eq!(std::fs::read_to_string(skill_home().unwrap().join("reports/weekly.txt")).unwrap(), "WK_ARIA_SCOPED_PROOF 已完成");
    // The isolated CLI source has tool output, a project, a directory grant and an unsent draft.
    // The grant carries over, but only previewed history may be included on the first explicit send.
    chat.eval("document.querySelector('.controls > .agent-options').click()").unwrap();
    expect(chat, r#"document.querySelector('[data-provider="codex:local"] [data-model=""]')"#);
    chat.eval(r#"document.querySelector('[data-provider="codex:local"] [data-model=""]').click()"#).unwrap();
    expect(chat, "document.querySelector('.apply-model:enabled')?.innerText==='交接对话'");
    chat.eval("document.querySelector('.apply-model').click()").unwrap();
    expect(chat, "document.querySelector('.dock .handoff-dialog .primary:enabled') && !document.querySelector('.handoff-dialog details[open]') && document.querySelector('.handoff-dialog pre').textContent.includes('测试独立配置') && !/WK_ARIA_SCOPED_PROOF|WK_PROJECT_FILE_PROOF|保留我的草稿|wk-test-only/.test(document.querySelector('.handoff-dialog').textContent)");
    expect(chat, "['模拟周报','独立工作目录','原任务的审批不沿用'].every(t=>document.querySelector('.handoff-scope')?.innerText.includes(t))");
    chat.eval("window.beforeHandoff=location.href;document.querySelector('.handoff-dialog .primary').click()").unwrap();
    expect(chat, "location.href===window.beforeHandoff && document.querySelector('.handoff-marker')?.innerText.includes('下条消息') && document.querySelector('.agent-room .composer textarea:enabled')?.value==='保留我的草稿' && document.querySelector('.directory-trigger[data-state=selected]')?.title==='模拟周报' && !document.querySelector('.handoff-banner') && document.querySelectorAll('.agent-room .answer').length===4");
    draft("从交接会话继续");
    chat.eval("document.querySelector('.agent-room .send').click()").unwrap();
    expect(chat, "document.querySelector('.agent-room article')?.innerText.includes('已接手续聊') && document.querySelectorAll('.agent-room .answer').length===5 && !document.querySelector('.handoff-marker')?.innerText.includes('下条消息')");
    chat.eval("document.querySelector('.conversation-tabs button:last-child').click()").unwrap();
    expect(chat, "Array.from(document.querySelectorAll('.trace-overview button')).some(el=>el.innerText==='交接') && document.querySelector('.trace-overview').innerText.includes('4 次工具调用')");
    chat.eval("Array.from(document.querySelectorAll('.trace-overview button')).find(el=>el.innerText==='交接').click()").unwrap();
    expect(chat, "document.querySelectorAll('.trace-row').length===1 && document.querySelector('.trace-row').innerText.includes('接手对话') && !document.querySelector('.trace-row').innerText.includes('测试独立配置')");
    eprintln!("WKWebView 已验证独立 Codex 交给本机 Codex、原对话历史和草稿、沿用目录授权、首发与交接链路。");
}

fn cancel_file_panel(chat: &Webview) {
    let start = Instant::now();
    loop {
        assert!(start.elapsed() < Duration::from_secs(10), "系统文件面板未打开");
        let (tx, rx) = mpsc::channel();
        chat.with_webview(move |native| {
            use objc2::{msg_send, runtime::AnyObject};
            unsafe {
                let window = native.ns_window().cast::<AnyObject>();
                let sheet: *const AnyObject = msg_send![window, attachedSheet];
                if !sheet.is_null() {
                    let _: () = msg_send![sheet, cancel: std::ptr::null::<AnyObject>()];
                }
                let _ = tx.send(!sheet.is_null());
            }
        })
        .unwrap();
        if rx.recv_timeout(Duration::from_secs(2)).unwrap_or(false) {
            break;
        }
        thread::sleep(Duration::from_millis(100));
    }
}

fn check_settings(app: &AppHandle, chat: &Webview) {
    let window = app.get_window("aria").unwrap();
    assert!(app.get_webview("device").is_none());
    expect(chat, "document.querySelector('.sidebar-settings:enabled') && [...document.querySelectorAll('img[src$=\"aria.svg\"]')].every(img=>img.naturalWidth)");
    chat.eval(r#"{
        const input = document.querySelector('.composer textarea')
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input,'保留设置前的草稿')
        input.dispatchEvent(new Event('input', {bubbles:true}))
        window.checkScope = async (url,workspaceId) => {
            delete window.scopeResult
            const payload = {url:'desktop/settings/'+url, assistant:'main',method:'GET',workspaceId}
            window.scopeResult = await window.__TAURI__.core.invoke('assistant_request',{payload})
        }
        window.checkScope('devices')
    }"#).unwrap();
    expect(chat, "window.scopeResult?.error==='FORBIDDEN' && !window.scopeResult.data");
    chat.eval("document.querySelector('.sidebar-settings').click()").unwrap();
    expect(chat, "document.querySelector('.space-side [aria-current]')?.innerText.includes('设置概览') && document.querySelector('.settings-home')?.innerText.includes('今天 0 次直连请求')");
    chat.eval("window.settingsNav = document.querySelector('.space-side'); document.querySelector('.settings-home button').click()").unwrap();
    expect(chat, "window.settingsNav.isConnected && !document.querySelector('.management-tabs,.model-tabs') && document.querySelector('.local-model-actions button:enabled')");
    chat.eval("document.querySelector('.local-model-actions button').click()").unwrap();
    expect(chat, "document.querySelector('.settings-dialog:modal .model-editor')");
    chat.eval("document.querySelector('.settings-dialog header button').click()").unwrap();
    expect(chat, "window.settingsNav.isConnected && !document.querySelector('.settings-dialog')");
    chat.eval("document.querySelector('.space-side a[href*=workspace]').click()").unwrap();
    expect(chat, "window.settingsNav.isConnected && document.querySelector('.account-settings input[name=origin]') && !document.querySelector('.management-tabs')");
    window.set_size(LogicalSize::new(450., 520.)).unwrap();
    expect(chat, "innerWidth === 450 && document.querySelector('.space-category')?.offsetWidth && !document.querySelector('.space-side nav').offsetWidth");
    chat.eval("const picker = document.querySelector('.space-category'); picker.value='plugins'; picker.dispatchEvent(new Event('change',{bubbles:true}))").unwrap();
    expect(chat, "document.querySelector('.plugin-tabs')?.innerText.includes('MCP')");
    chat.eval("Array.from(document.querySelectorAll('.plugin-tabs button')).find(b=>b.innerText.includes('MCP')).click()").unwrap();
    expect(chat, "location.search.includes('page=plugins&tab=mcp') && document.querySelector('.ext-heading') && document.querySelector('.space-category').value==='plugins'");
    windows::open_settings(app);
    expect(chat, "window.settingsNav.isConnected && document.querySelector('.settings-home')?.innerText.includes('在线 · 策略已同步')");
    expect(chat, "document.querySelector('.settings-list:last-child') && document.querySelector('.settings-home section:last-child button').getBoundingClientRect().bottom<=innerHeight && document.querySelector('.space-scroll').scrollWidth<=innerWidth");
    chat.eval("window.checkScope('devices')").unwrap();
    expect(chat, "window.scopeResult?.error==='FORBIDDEN' && !window.scopeResult.data");
    window.set_size(LogicalSize::new(1080., 760.)).unwrap();
    expect(chat, "innerWidth === 1080 && document.querySelector('.space-side nav')?.offsetWidth");
    chat.eval("document.querySelector('.space-side a[href*=connection]').click()").unwrap();
    expect(chat, "document.querySelector('.connection-page [data-online=true]') && document.querySelector('.connection-events')");
    chat.eval("document.querySelector('.connection-page summary').click(); window.checkScope('connection','remote')").unwrap();
    expect(chat, "window.scopeResult?.error==='FORBIDDEN' && !window.scopeResult.data && document.querySelectorAll('.connection-details code').length===2");
    chat.eval("document.querySelector('.space-side a[href*=devices]').click()").unwrap();
    expect(chat, "document.querySelector('.local-folders .add-folder:enabled')");
    chat.eval("document.querySelector('.add-folder').click()").unwrap();
    expect(chat, "document.querySelector('.folder-entry input')");
    chat.eval(r#"{
        const input = document.querySelector('.folder-entry input')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '测试目录')
        input.dispatchEvent(new Event('input',{bubbles:true}))
    }"#).unwrap();
    expect(chat, "document.querySelector('.folder-entry button:enabled')");
    chat.eval("document.querySelector('.folder-entry button').click()").unwrap();
    cancel_file_panel(chat);
    expect(chat, "document.querySelector('.folder-entry input:enabled')?.value==='测试目录' && !document.querySelector('.bound-root')");
    chat.eval("document.querySelector('.folder-entry button').click()").unwrap();
    expect(chat, "document.querySelector('.bound-root')?.innerText.includes('测试目录') && document.querySelector('.bound-root .grant:enabled')");
    chat.eval("document.querySelector('.bound-root .grant').click()").unwrap();
    expect(chat, "document.querySelector('.bound-root p')?.innerText==='已绑定' && document.querySelector('.bound-root button:enabled:not(.remove-access)')");
    chat.eval("document.querySelector('.bound-root button:not(.remove-access)').click()").unwrap();
    expect(chat, "document.querySelector('.bound-root p')?.innerText==='按会话授权' && document.querySelector('.bound-root .remove-access:enabled')");
    chat.eval("document.querySelector('.bound-root .remove-access').click()").unwrap();
    respond_to_sheet(chat, "取消");
    expect(chat, "document.querySelector('.bound-root .remove-access:enabled')");
    chat.eval("document.querySelector('.bound-root .remove-access').click()").unwrap();
    respond_to_sheet(chat, "确认移除目录");
    expect(chat, "document.querySelector('.local-folders')?.innerText.includes('已移除目录') && !document.querySelector('.bound-root')");
    assert!(skill_home().unwrap().join("settings-folder").is_dir());
    let host = app.state::<assistant::Assistant>();
    client::lock(&host.local).unwrap().set_model_origin("https://example.org", true).unwrap();
    chat.eval("document.querySelector('.space-side a[href*=models]').click()").unwrap();
    expect(chat, "document.querySelector('.origin-grant span')?.innerText==='https://example.org'");
    chat.eval("document.querySelector('.origin-grant button').click()").unwrap();
    respond_to_sheet(chat, "取消");
    expect(chat, "document.querySelector('.origin-grant button:enabled')");
    chat.eval("document.querySelector('.origin-grant button').click()").unwrap();
    respond_to_sheet(chat, "确认撤销授权");
    expect(chat, "!document.querySelector('.origin-grant') && document.querySelector('.connection-grants')?.innerText.includes('已撤销授权')");
    assert!(client::lock(&host.local).unwrap().model_origins().is_empty());
    chat.eval("document.querySelector('.space-side a[href*=about]').click()").unwrap();
    expect(chat, &format!("window.settingsNav.isConnected && document.querySelector('.aria-about img')?.naturalWidth && document.querySelector('.aria-about')?.innerText.includes('版本 {}')",env!("CARGO_PKG_VERSION")));
    windows::open_chat(app);
    expect(chat, "!document.querySelector('.space') && !location.search && !document.querySelector('.workspace').hidden && document.querySelector('.composer textarea')?.value==='保留设置前的草稿'");
    eprintln!("WKWebView 已验证统一设置、菜单跳转、MCP、连接详情、目录选择与绑定、目录与模型的系统确认、版本和返回草稿。");
}

// A fixture in the isolated runtime exercises the bundled renderer, the real
// review transition, and the native save sheet without a model or any files.
fn check_diagram(app: &AppHandle, chat: &Webview) {
    use serde_json::json;
    let host = app.state::<assistant::Assistant>();
    let post = |body| {
        let frame = tauri::async_runtime::block_on(host.request(json!({
            "assistant":"main","method":"POST","url":"workflows","body":body
        })))
        .unwrap();
        assert!(frame["error"].is_null(), "{frame}");
        frame["data"]["runs"][0].clone()
    };
    let task = post(
        json!({"action":"start", "values":{}, "minutes":0,"cost":0,"tokens":0,
        "targets":[{"binding":"local:demo","version":"version","label":"Fixture","rate":0}],
        "template":{"version":1,"name":"图表验收","stages":[
            {"role":"plan","prompt":"画流程图","needs":[],"skill":"","confirm":true,"reviewRequired":true}
        ]}}),
    );
    let id = &task["id"];
    for action in ["approve", "claim"] {
        post(json!({"action":action,"id":id,"index":0}));
    }
    let pending = post(json!({"action":"finish","id":id,"index":0,"tokens":7,
        "text":"~~~mermaid\nflowchart LR\n A[规划] --> B{验收}\n B -->|通过| C[完成]\n~~~"}));
    assert_eq!(pending["status"], "review");
    chat.eval(r#"document.querySelector('[aria-label="任务"]').click()"#)
        .unwrap();
    expect(
        chat,
        "document.querySelector('.task-link')?.innerText.includes('待验收')",
    );
    chat.eval("document.querySelector('.task-link').click()")
        .unwrap();
    expect(
        chat,
        "document.querySelector('.diagram-preview img')?.naturalWidth>100",
    );
    let src = eval(
        chat,
        "document.querySelector('.diagram-preview img').src.split(',')[1]",
    );
    let raw = serde_json::from_str::<String>(&src).unwrap_or(src);
    let svg = diagram::decode("svg", &raw).unwrap();
    assert!(std::str::from_utf8(&svg).unwrap().contains("验收"));
    chat.eval("document.querySelector('.diagram-preview').click()")
        .unwrap();
    expect(
        chat,
        "document.querySelector('.diagram-pane img')?.width>100",
    );
    chat.eval(
        r#"{
          const pane = document.querySelector('.diagram-pane');
          const width = pane.querySelector('img').width;
          pane.dataset.initial = width;
          for(const [type,scale] of [['gesturestart',1],['gesturechange',1.5],['gesturechange',2],['gestureend',2]]) {
            const e = Object.assign(new Event(type,{bubbles:true,cancelable:true}),{scale});
            if(pane.dispatchEvent(e)) throw Error(type);
          }
        }"#,
    )
    .unwrap();
    expect(
        chat,
        "Math.abs(document.querySelector('.diagram-pane img').width - 2 * document.querySelector('.diagram-pane').dataset.initial) <= 1",
    );
    chat.eval(r#"document.querySelector('[aria-label="关闭图表"]').click()"#)
        .unwrap();
    expect(chat, "!document.querySelector('.diagram-pane')");
    for format in ["SVG", "PNG"] {
        chat.eval(format!(
            "document.querySelector('[aria-label=\"导出 {format}\"]').click()"
        ))
        .unwrap();
        expect(
            chat,
            "document.querySelector('.diagram-tools button:disabled')",
        );
        cancel_file_panel(chat);
        expect(chat,"!document.querySelector('.diagram-tools button:disabled') && !document.querySelector('.diagram').innerText.includes('导出失败')");
    }
    chat.eval("document.querySelector('.stage-review .primary').click()")
        .unwrap();
    expect(
        chat,
        "document.querySelector('[data-flow]')?.innerText.includes('已完成 · 1/1')",
    );
    chat.eval("document.querySelector('.stage-tools button:last-child').click()")
        .unwrap();
    expect(
        chat,
        "document.querySelector('.stage-playback[open] .diagram-preview img')?.naturalWidth>100",
    );
    chat.eval("document.querySelector('.stage-playback .diagram-preview').click()")
        .unwrap();
    expect(chat, "document.querySelector('.diagram-viewer[open]')");
    chat.eval(r#"document.querySelector('[aria-label="关闭图表"]').click()"#)
        .unwrap();
    expect(
        chat,
        "!document.querySelector('.diagram-viewer') && document.querySelector('.stage-playback[open]')",
    );
    chat.eval("document.querySelector('.stage-replay .primary').click()")
        .unwrap();
    expect(
        chat,
        "document.querySelector('.replay-origin') && document.querySelector('[data-flow]').innerText.includes('待确认 · 0/1')",
    );
    chat.eval("document.querySelector('.replay-origin button').click()")
        .unwrap();
    expect(
        chat,
        "document.querySelector('[data-flow]')?.innerText.includes('已完成 · 1/1')",
    );
    chat.eval("document.querySelector('.stage-tools button').click()")
        .unwrap();
    expect(
        chat,
        "document.querySelector('.stage-locked') && document.querySelector('.stage-count select')?.value==='2'",
    );
    chat.eval(
        r#"{
          const select = document.querySelector('.stage-count select');
          select.value = '4';
          select.dispatchEvent(new Event('change',{bubbles:true}));
        }"#,
    )
    .unwrap();
    expect(
        chat,
        "document.querySelectorAll('.stage-editor [data-stage]').length===3 && document.querySelectorAll('.stage-locked').length===1",
    );
    eprintln!(
        "WKWebView 已验证离线 Mermaid、模拟捏合缩放、保存面板、人工验收、阶段回放与动态追加。"
    );
}

fn standalone(app: &AppHandle, port: u16) {
    let chat = app.get_webview("chat").unwrap();
    expect_within(&chat,"window.__ARIA_LOCAL_CORE__ && document.documentElement.dataset.settings==='ready' && document.querySelector('.composer textarea')",Duration::from_secs(30));
    assert_eq!(chat.url().unwrap().as_str(), windows::LOCAL_HOME);
    if std::env::var_os("ARIA_TEST_DIAGRAM_ONLY").is_some() {
        return check_diagram(app, &chat);
    }
    if std::env::var_os("ARIA_TEST_MANAGEMENT_ONLY").is_some() {
        return check_settings(app, &chat);
    }
    if std::env::var_os("ARIA_TEST_MODEL_APPROVAL").is_some() {
        chat.eval("window.dispatchEvent(new Event('aria-open-models'))").unwrap();
        return check_first_model_approval(app, &chat);
    }
    if std::env::var_os("ARIA_TEST_CODEX_AGENT").is_some() {
        let root = skill_home().unwrap().join("reports");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("weekly.txt"), "WK_ARIA_SCOPED_PROOF").unwrap();
        let host = app.state::<assistant::Assistant>();
        let started = Instant::now();
        loop {
            let folder = folder::Folder::bind(&root, "模拟周报", vec![]).unwrap();
            let added = client::lock(&host.local).unwrap().add_folder(folder);
            match added {
                Ok(()) => break,
                Err("本机工具尚未就绪") if started.elapsed() < Duration::from_secs(10) => {
                    thread::sleep(Duration::from_millis(100))
                }
                Err(e) => panic!("temporary folder: {e}"),
            }
        }
        // add_folder schedules a reconnect. Wait until the private host has accepted
        // the new inventory before opening the picker on the very first screen.
        let syncing = Instant::now();
        loop {
            let frame = tauri::async_runtime::block_on(host.request(serde_json::json!({
                "assistant": "main", "method": "GET", "url": "devices"
            }))).unwrap();
            let status = &frame["data"];
            if status["device"]["online"] == true && status["roots"][0]["alias"] == "模拟周报" {
                break;
            }
            assert!(syncing.elapsed() < Duration::from_secs(12), "temporary folder did not sync");
            thread::sleep(Duration::from_millis(100));
        }
        return codex_agent(&chat, port);
    }
    check_window_appearance(app, &chat);
    expect(&chat, "document.querySelector('.welcome')?.innerText.includes('连接模型后即可开始对话') && document.querySelector('.welcome').innerText.includes('草稿会保留') && !document.querySelector('input[name=username],input[name=origin],input[type=password]')");
    expect(&chat,"document.querySelector('.model-trigger')?.innerText.includes('选择模型') && !document.body.innerText.includes('演示') && !document.body.innerText.includes('Web 推理')");
    chat.eval(r#"{
        const input=document.querySelector('.composer textarea')
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'当前授权目录里一共有多少个文件？')
        input.dispatchEvent(new Event('input',{bubbles:true}))
    }"#).unwrap();
    expect(
        &chat,
        "document.querySelector('.send:enabled') && !document.querySelector('.conversation-row')",
    );
    chat.eval(r#"{
        const input=document.querySelector('.composer textarea')
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'未选模型')
        input.dispatchEvent(new Event('input',{bubbles:true}))
        input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))
    }"#).unwrap();
    expect(&chat,"document.querySelector('.send:disabled') && document.querySelector('.composer textarea')?.value==='未选模型' && !document.querySelector('.conversation-row')");
    chat.eval("window.addEventListener('error',e=>window.smokeError=String(e.message));window.addEventListener('unhandledrejection',e=>window.smokeError=String(e.reason))").unwrap();
    open_quick_menu(&chat, ".settings-shortcuts");
    expect(
        &chat,
        "document.querySelector('.workspace-link')?.innerText.includes('账号与服务器')",
    );
    chat.eval("document.querySelector('.plugins-shortcut').click()")
        .unwrap();
    expect(&chat, "document.querySelector('.plugin-tabs [aria-current]')?.innerText.includes('已安装插件') && !document.querySelector('.space-side a[href*=library]')");
    expect(
        &chat,
        "document.querySelector('.local-install button:enabled')",
    );
    chat.eval("document.querySelector('.local-install button:first-child').click()")
        .unwrap();
    expect(&chat, "document.querySelector('.local-install .primary:enabled') && document.querySelector('.local-install')?.innerText.includes('会议纪要')");
    chat.eval("document.querySelector('.local-install details summary').click()")
        .unwrap();
    expect(
        &chat,
        "document.querySelector('.local-install pre')?.innerText.includes('按结论和待办整理')",
    );
    chat.eval("document.querySelector('.local-install button:last-child').click()")
        .unwrap();
    expect(&chat, "document.querySelector('.local-install button:enabled') && !document.querySelector('.local-install .primary, .library .release')");
    chat.eval("document.querySelector('.local-install button:first-child').click()")
        .unwrap();
    expect(
        &chat,
        "document.querySelector('.local-install .primary:enabled')",
    );
    chat.eval("document.querySelector('.local-install .primary').click()")
        .unwrap();
    expect(&chat, "document.querySelector('.library .release button:enabled')?.innerText.includes('启用此版') && document.querySelector('.library .release')?.innerText.includes('本机安装')");
    chat.eval("document.querySelector('.library .release button').click()")
        .unwrap();
    expect(
        &chat,
        "document.querySelector('.library .release button:enabled')?.innerText.includes('停用')",
    );
    let window = app.get_window("aria").unwrap();
    window.set_size(LogicalSize::new(450., 520.)).unwrap();
    expect(
        &chat,
        "innerWidth === 450 && document.documentElement.scrollWidth === innerWidth",
    );
    check_window_frame(&chat);
    chat.eval("document.querySelector('.local-install button:last-child').click()")
        .unwrap();
    expect(&chat, "document.querySelector('.local-install .primary:enabled') && document.querySelector('.local-install')?.innerText.includes('工时估价')");
    chat.eval("document.querySelectorAll('.local-install details').forEach(el=>el.open=true)")
        .unwrap();
    expect(&chat, "document.querySelector('.package-tool pre')?.innerText.includes('function run(') && document.querySelector('.local-install')?.innerText.includes('clock.now') && document.querySelector('.local-install code')?.offsetWidth && document.querySelector('.local-install').scrollWidth <= document.querySelector('.local-install').clientWidth && document.documentElement.scrollWidth === innerWidth");
    chat.eval("document.querySelector('.local-install .primary').click()")
        .unwrap();
    expect(&chat, "document.querySelectorAll('.library .release').length === 2 && [...document.querySelectorAll('.library .release')].some(row=>row.innerText.includes('工时估价') && row.querySelector('button:enabled')?.innerText.includes('启用此版'))");
    chat.eval("document.querySelector('.local-install button:last-child').click()")
        .unwrap();
    expect(&chat, "document.querySelector('.library [role=alert]')?.innerText.includes('该版本已安装') && document.querySelectorAll('.library .release').length === 2");
    window.set_size(LogicalSize::new(1080., 760.)).unwrap();
    expect(
        &chat,
        "innerWidth === 1080 && document.documentElement.scrollWidth === innerWidth",
    );
    chat.eval("document.querySelector('.codex-import button').click()")
        .unwrap();
    expect(&chat,"document.querySelector('.codex-list li')?.innerText.includes('test-skill') && document.querySelectorAll('.codex-list li').length===3");
    chat.eval("document.querySelector('.codex-list button').click()")
        .unwrap();
    expect(&chat,"document.querySelector('.local-install pre')?.innerText.includes('references/demo.md') && document.querySelector('.local-install')?.innerText.includes('$test-skill') && !document.body.innerText.includes('TEST_REF_BODY')");
    chat.eval("document.querySelector('.local-install .primary').click()")
        .unwrap();
    expect(&chat,"document.querySelectorAll('.library .release').length===3 && document.querySelector('.library .release:last-child')?.innerText.includes('启用此版')");
    chat.eval("document.querySelector('.library .release:last-child button').click()")
        .unwrap();
    expect(&chat,"document.querySelector('.library .release:last-child button:enabled')?.innerText.includes('停用')");
    chat.eval("document.querySelector('.codex-import button').click()")
        .unwrap();
    expect(
        &chat,
        "document.querySelectorAll('.codex-list input').length===3",
    );
    for i in [1, 2] {
        chat.eval(format!(
            "document.querySelectorAll('.codex-list input')[{i}].click()"
        ))
        .unwrap();
        expect(
            &chat,
            &format!("document.querySelectorAll('.codex-list input:checked').length==={i}"),
        );
    }
    chat.eval("[...document.querySelectorAll('.codex-import button')].find(b=>b.innerText.includes('预览已选')).click()").unwrap();
    expect(&chat,"document.querySelectorAll('.skill-choice input:checked').length===2 && !document.querySelector('.enable-skills input').checked && document.querySelector('.skill-choice pre') && document.querySelector('.package-tool pre')?.textContent.includes('print(42)')");
    chat.eval("document.querySelector('.enable-skills input').click()")
        .unwrap();
    expect(
        &chat,
        "document.querySelector('.enable-skills input').checked",
    );
    chat.eval("document.querySelector('.local-install .primary').click()")
        .unwrap();
    expect(&chat,"document.querySelectorAll('.library .release').length===5 && [...document.querySelectorAll('.library .release button')].slice(-2).every(b=>b.innerText.includes('停用'))");
    eprintln!("WKWebView 已验证本机 Codex 技能选择、批量预览和启用。");
    eprintln!("WKWebView 已验证离线插件包预览、取消、安装和启用，窄窗文件夹安装、默认停用与重复安装提示。");
    chat.eval("Array.from(document.querySelectorAll('.plugin-tabs button')).find(b=>b.innerText.includes('资源中心')).click()")
        .unwrap();
    expect(&chat, "location.search.includes('page=plugins&tab=resources') && document.querySelector('.library input[type=url]') && document.querySelector('.plugin-tabs [aria-current]')?.innerText.includes('资源中心')");
    chat.eval(r#"document.querySelector('[aria-label="返回对话"]').click()"#)
        .unwrap();
    expect(&chat, "!document.querySelector('.space') && document.querySelector('.composer textarea')?.value==='未选模型' && !location.search");
    eprintln!("WKWebView 已验证插件管理、资源中心和返回时的本机草稿。");
    check_memories(&chat);
    chat.eval("window.dispatchEvent(new Event('aria-open-models'))").unwrap();
    expect(&chat, "document.querySelector('.space-side [aria-current]')?.innerText.includes('模型') && document.querySelector('.new-chat-setting:enabled')");
    chat.eval("window.settingsNav = document.querySelector('.space-side'); document.querySelector('.space-side a[href*=workspace]').click()").unwrap();
    let account_tab = "location.search.includes('page=workspace') && document.querySelector('.space-side [aria-current]')?.innerText.includes('账号与服务器') && document.querySelector('.account-settings')";
    expect(&chat, account_tab);
    expect(&chat, "window.settingsNav.isConnected");
    chat.eval("document.querySelector('.space-side a[href*=models]').click()").unwrap();
    expect(&chat, "window.settingsNav.isConnected && !document.querySelector('.account-settings') && document.querySelector('.new-chat-setting')?.offsetWidth");
    chat.eval("document.querySelector('.new-chat-setting').click()")
        .unwrap();
    expect(&chat, "location.search.includes('page=models') && document.querySelector('.provider-picker[open]')");
    chat.eval("document.querySelector('.picker-actions button').click()")
        .unwrap();
    expect(&chat, "!document.querySelector('.provider-picker') && document.querySelector('.space-side [aria-current]')?.innerText.includes('模型') && document.querySelector('.composer textarea')?.value==='未选模型'");
    eprintln!("WKWebView 已验证账号与模型共用设置导航，取消选择后保留原页与草稿。");
    create_local_draft(&chat);
    expect(&chat, "!document.querySelector('.publish-model')");
    check_local_model(&chat);
    chat.eval("window.dispatchEvent(new Event('aria-open-workspace'))").unwrap();
    expect(&chat, account_tab);
    expect(
        &chat,
        "document.querySelector('.account-settings input[name=origin]:required') && document.querySelector('.account-settings input[name=username]:required') && document.querySelector('.account-settings input[type=password]:required') && document.querySelector('.account-settings .primary:disabled')",
    );
    chat.eval(format!(r#"{{
      const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set
      for(const [name,value] of [['origin','http://localhost:{port}'],['username','wk-test'],['password','wk-test-password']]) {{
        const input=document.querySelector('.account-settings input[name='+name+']')
        set.call(input,value)
        input.dispatchEvent(new Event('input',{{bubbles:true}}))
      }}
    }}"#)).unwrap();
    expect(
        &chat,
        "document.querySelector('.account-settings .primary:enabled')",
    );
    chat.eval("document.querySelector('.account-settings .primary').click()")
        .unwrap();
    expect_within(&chat,"document.querySelector('.sidebar-settings')?.innerText.includes('wk-test') && document.querySelector('.model-trigger')?.innerText.includes('远端') && !document.querySelector('.conversation-row,.prompts,.conversation-tabs button:last-child') && document.querySelector('.note')?.innerText.includes('wk-test')",Duration::from_secs(25));
    chat.eval("document.querySelector('.model-trigger').click()")
        .unwrap();
    expect(&chat,"document.querySelector('.picker-list button') && !document.querySelector('.picker-mode') && !document.querySelector('.picker-list').innerText.includes('aria-test-model')");
    chat.eval("document.querySelector('.model-picker [aria-label=关闭模型选择]').click()")
        .unwrap();
    // Exercise the actual dock in a temporary workspace with the demo clock.
    chat.eval("document.querySelector('.task-options').open=true;document.querySelector('.step-trigger').click()")
        .unwrap();
    expect(&chat, "document.querySelector('.step-dialog[open] input')");
    chat.eval(
        r#"{
        const input=document.querySelector('.step-dialog[open] input')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input,'1')
        input.dispatchEvent(new Event('input',{bubbles:true}))
    }"#,
    )
    .unwrap();
    expect(
        &chat,
        "document.querySelector('.step-dialog[open] input')?.value==='1'",
    );
    chat.eval("document.querySelector('.step-dialog[open] .primary').click()")
        .unwrap();
    expect(
        &chat,
        "document.querySelector('.step-trigger')?.title.includes('1 步')",
    );
    chat.eval(r#"{
        const input = document.querySelector('.composer textarea')
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input,'伦敦现在几点了')
        input.dispatchEvent(new Event('input', {bubbles:true}))
    }"#).unwrap();
    expect(&chat, "document.querySelector('.send:enabled')");
    chat.eval("document.querySelector('.send').click()")
        .unwrap();
    expect(
        &chat,
        "document.querySelector('.step-pause')?.innerText.includes('任务已暂停')",
    );
    chat.eval(r#"{
        const input=document.querySelector('.composer textarea')
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'保留暂停草稿')
        input.dispatchEvent(new Event('input',{bubbles:true}))
    }"#).unwrap();
    expect(&chat, "document.querySelector('.send:enabled')");
    chat.eval("document.querySelector('.send').click()")
        .unwrap();
    expect(
        &chat,
        "document.querySelector('.send-confirm[open]')?.innerText.includes('结束暂停的任务')",
    );
    chat.eval("document.querySelector('.send-confirm button').click()")
        .unwrap();
    expect(&chat, "!document.querySelector('.send-confirm') && document.querySelector('.composer textarea')?.value==='保留暂停草稿' && document.querySelector('.step-pause')");
    chat.eval("document.querySelector('.task-options').open=true;document.querySelector('.step-trigger').click()")
        .unwrap();
    expect(
        &chat,
        "document.querySelector('.step-dialog[open] .step-presets button')",
    );
    chat.eval("document.querySelector('.step-dialog[open] .step-presets button').click()")
        .unwrap();
    expect(
        &chat,
        "document.querySelector('.step-dialog[open] input')?.value===''",
    );
    chat.eval("document.querySelector('.step-dialog[open] .primary').click()")
        .unwrap();
    expect(
        &chat,
        "document.querySelector('.step-trigger')?.title.includes('自动')",
    );
    chat.eval("document.querySelector('.step-pause .primary').click()")
        .unwrap();
    expect(&chat, "!document.querySelector('.step-pause') && document.querySelector('.composer textarea')?.value==='保留暂停草稿' && document.querySelectorAll('article .user').length===1");
    eprintln!("WKWebView 已验证步数暂停、取消发送、保留草稿与继续执行。");
    expect(&chat, "document.body.innerText.includes('伦敦当地时间为')");
    open_quick_menu(&chat, ".settings-shortcuts");
    expect(&chat, "!document.querySelector('.chat-source,.device-window,.memory-link,.memory-badge,.memory-save,.memory-pending')");
    chat.eval("document.querySelector('.plugins-shortcut').click()")
        .unwrap();
    expect(&chat, "document.querySelector('.plugin-manager .plugin-list') && !document.querySelector('.plugin-tabs, .library') && !document.body.innerText.includes('资源中心')");
    chat.eval(r#"document.querySelector('[aria-label="返回对话"]').click()"#)
        .unwrap();
    expect(&chat, "!document.querySelector('.space')");
    open_quick_menu(&chat, ".settings-shortcuts");
    chat.eval("document.querySelector('.workspace-link').click()")
        .unwrap();
    expect(&chat, "document.querySelector('.workspace-logout:enabled')");
    chat.eval("document.querySelector('.workspace-logout').click()")
        .unwrap();
    expect(&chat,"document.querySelector('.sidebar-settings')?.innerText.includes('工作助手') && document.querySelector('.conversation-row button') && document.querySelector('.model-trigger')?.innerText.includes('本机 · aria-test-model')");
    chat.eval("document.querySelector('.conversation-row button').click()")
        .unwrap();
    expect(&chat,"document.body.innerText.includes('Mac 本机直连成功') && !document.body.innerText.includes('伦敦当地时间为')");
    eprintln!("WKWebView 已验证无模型、服务器登录、远端会话、退出和本机历史恢复。");
    assert_eq!(app.windows().len(), 1);
}

// Only this isolated WebKit harness can test browser-origin model requests.
fn allow_model_origin(app: &AppHandle, home: &Url) -> tauri::Result<()> {
    let origin = home.origin().ascii_serialization();
    app.add_capability(
        tauri::ipc::CapabilityBuilder::new(format!("model-http:{origin}"))
            .local(false)
            .remote(format!("{origin}/*"))
            .webview("chat")
            .permission("allow-model-http")
            .permission("allow-cancel-model-http"),
    )
}

fn main() {
    let port: u16 = std::env::var("ARIA_TEST_PORT").unwrap().parse().unwrap();
    let local = std::env::var_os("ARIA_TEST_STANDALONE").is_some();
    let temp = tempfile::tempdir().unwrap();
    SKILL_HOME.set(temp.path().to_owned()).unwrap();
    for name in ["tool-a", "tool-b"] {
        let path = temp.path().join(".codex/skills").join(name);
        std::fs::create_dir_all(path.join("scripts")).unwrap();
        std::fs::write(
            path.join("SKILL.md"),
            format!("---\nname: {name}\ndescription: 示例\n---\n使用 scripts/demo.py"),
        )
        .unwrap();
        std::fs::write(path.join("scripts/demo.py"), "print(42)").unwrap();
    }
    let example = temp.path().join(".codex/skills/test-skill");
    std::fs::create_dir_all(example.join("references")).unwrap();
    std::fs::write(
        example.join("SKILL.md"),
        "---\nname: test-skill\ndescription: 快照示例\n---\n按需读取 references/demo.md",
    )
    .unwrap();
    std::fs::write(example.join("references/demo.md"), "TEST_REF_BODY").unwrap();
    let home = if local {
        Url::parse(windows::LOCAL_HOME).unwrap()
    } else {
        Url::parse(&format!("http://localhost:{port}/")).unwrap()
    };
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            assistant::assistant_request,
            diagram::save_diagram,
            windows::set_window_appearance,
            model_http::model_http,
            model_http::cancel_model_http,
        ])
        .setup(move |app| {
            let state = if local {
                let path = std::env::var_os("ARIA_TEST_RUNTIME")
                    .map(std::path::PathBuf::from)
                    .unwrap_or_else(|| {
                        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("runtime")
                    });
                let assistant = assistant::Assistant::launch_with_cli(
                    &path,
                    temp.path(),
                    rand::random(),
                    if std::env::var_os("ARIA_TEST_CODEX_AGENT").is_some() {
                        Some(assistant::codex_binary().expect("Codex CLI required for agent smoke"))
                    } else {
                        None
                    },
                )?;
                let state = model_http::ModelHttp::with_local(assistant.local.clone());
                app.manage(assistant);
                app.manage(temp);
                state
            } else {
                model_http::ModelHttp::default()
            };
            // The dedicated approval test leaves the fake destination unapproved.
            if std::env::var_os("ARIA_TEST_MODEL_APPROVAL").is_none()
                && std::env::var_os("ARIA_TEST_DIAGRAM_ONLY").is_none()
                && std::env::var_os("ARIA_TEST_MANAGEMENT_ONLY").is_none()
            {
                let host = std::env::var("ARIA_TEST_MODEL_HOST")?;
                let port = std::env::var("ARIA_TEST_MODEL_PORT")?;
                let model = Url::parse(&format!("http://{host}:{port}/"))?;
                state.allow(&home, &model)?;
            }
            app.manage(state);
            let page = if local {
                tauri::WebviewUrl::App("assistant/index.html".into())
            } else {
                allow_model_origin(app.handle(), &home)?;
                tauri::WebviewUrl::External(home.clone())
            };
            windows::create(app.handle(), home.clone(), true, page)?;
            let app = app.handle().clone();
            thread::spawn(move || {
                let ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    if local {
                        standalone(&app, port)
                    } else {
                        exercise(&app, home)
                    }
                }))
                .is_ok();
                if local {
                    app.state::<assistant::Assistant>().stop();
                }
                if !ok {
                    std::process::exit(1);
                }
                println!("ARIA_CHAT_OK");
                app.exit(0);
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .unwrap();
}
