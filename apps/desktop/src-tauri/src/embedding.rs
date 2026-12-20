use crate::store::Result;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    ffi::{c_char, CStr, CString},
    time::Duration,
};
use url::Url;

const INVALID: &str = "INVALID_EMBEDDING";
const FAILED: &str = "EMBEDDING_UNAVAILABLE";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    engine: String,
    query: String,
    items: Vec<Value>,
    endpoint: Option<String>,
    model: Option<String>,
    api_key: Option<String>,
}

fn endpoint(raw: &str) -> Result<Url> {
    let url = Url::parse(raw).map_err(|_| INVALID)?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if (url.scheme() != "https" && !(local && url.scheme() == "http"))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.path().ends_with("/embeddings")
        || raw.len() > 1024
    {
        return Err(INVALID);
    }
    Ok(url)
}

fn local(input: Value) -> Result<Value> {
    extern "C-unwind" {
        fn aria_memory_scores(input: *const c_char) -> *mut c_char;
    }
    let input = CString::new(input.to_string()).map_err(|_| INVALID)?;
    let ptr = objc2::exception::catch(|| unsafe { aria_memory_scores(input.as_ptr()) })
        .unwrap_or(std::ptr::null_mut());
    if ptr.is_null() {
        return Err(FAILED);
    }
    // Swift allocates a synchronous UTF-8 response with strdup.
    unsafe {
        let result = serde_json::from_slice(CStr::from_ptr(ptr).to_bytes()).map_err(|_| FAILED);
        libc::free(ptr.cast());
        result
    }
}

#[derive(Deserialize)]
struct Response {
    data: Vec<Vector>,
}
#[derive(Deserialize)]
struct Vector {
    index: usize,
    embedding: Vec<f64>,
}
fn scores(mut response: Response, count: usize) -> Result<Value> {
    if response.data.len() != count + 1 {
        return Err(FAILED);
    }
    response.data.sort_unstable_by_key(|v| v.index);
    let query = &response.data[0].embedding;
    if response.data[0].index != 0 || query.is_empty() || query.len() > 8192 {
        return Err(FAILED);
    }
    let norm = |v: &[f64]| v.iter().map(|n| n * n).sum::<f64>().sqrt();
    let size = norm(query);
    let mut values = Vec::with_capacity(count);
    for (i, v) in response.data.iter().enumerate().skip(1) {
        if v.index != i || v.embedding.len() != query.len() {
            return Err(FAILED);
        }
        let score = query
            .iter()
            .zip(&v.embedding)
            .map(|(a, b)| a * b)
            .sum::<f64>()
            / (size * norm(&v.embedding));
        if !score.is_finite() || score.abs() > 1.001 {
            return Err(FAILED);
        }
        values.push(score);
    }
    Ok(json!(values))
}

async fn compatible(
    url: Url,
    model: &str,
    key: Option<&str>,
    query: &str,
    texts: &[Value],
) -> Result<Value> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(Duration::from_secs(45))
        .build()
        .map_err(|_| FAILED)?;
    let mut input = vec![json!(query)];
    input.extend_from_slice(texts);
    let mut request = client
        .post(url)
        .header("Content-Type", "application/json")
        .body(json!({"input":input,"model":model,"encoding_format":"float"}).to_string());
    if let Some(key) = key.filter(|s| !s.is_empty()) {
        request = request.bearer_auth(key)
    }
    let mut response = request.send().await.map_err(|_| FAILED)?;
    if !response.status().is_success() {
        return Err(FAILED);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| FAILED)? {
        if bytes.len() + chunk.len() > 16 * 1024 * 1024 {
            return Err(FAILED);
        }
        bytes.extend_from_slice(&chunk);
    }
    scores(
        serde_json::from_slice(&bytes).map_err(|_| FAILED)?,
        texts.len(),
    )
}

pub async fn search(
    app: &tauri::AppHandle,
    view: &tauri::Webview,
    host: &crate::assistant::Assistant,
    payload: &Value,
) -> Result<Value> {
    if payload["method"] != "POST" || !payload["workspaceId"].is_null() {
        return Err("FORBIDDEN");
    }
    let q: Request = serde_json::from_value(payload["body"].clone()).map_err(|_| INVALID)?;
    let external = q.engine == "compatible";
    if (!external && q.engine != "system")
        || q.query.trim().is_empty()
        || q.query.chars().count() > 512
        || q.items.is_empty()
        || q.items.len() > if external { 32 } else { 2000 }
    {
        return Err(INVALID);
    }
    let url = if external {
        let url = endpoint(q.endpoint.as_deref().ok_or(INVALID)?)?;
        let model = q.model.as_deref().ok_or(INVALID)?;
        if model.trim().is_empty() || model.len() > 128 || model.chars().any(char::is_control) {
            return Err(INVALID);
        }
        // Consent covers this particular search only, even for a previously allowed model origin.
        let description = format!(
            "仅本次，将搜索词和勾选的 {} 条记忆正文（各前 512 字）发送到 {}，使用模型 {}。服务方可能保留文本。不会发送聊天草稿、标签或来源。",
            q.items.len(), url, model
        );
        let result = rfd::AsyncMessageDialog::new()
            .set_parent(&view.window())
            .set_title("确认发送记忆文本")
            .set_description(description)
            .set_buttons(rfd::MessageButtons::OkCancelCustom(
                "发送并检索".into(),
                "取消".into(),
            ))
            .show()
            .await;
        if result != rfd::MessageDialogResult::Custom("发送并检索".into()) {
            return Err("EMBEDDING_DENIED");
        }
        Some(url)
    } else {
        None
    };
    // Re-resolve versions after the native dialog, without forwarding credentials or query.
    let result = host
        .request(json!({
            "assistant": payload["assistant"],
            "method": "POST",
            "url": "personal/embedding-input",
            "body": {"items":q.items,"external":external}
        }))
        .await?;
    if !result["error"].is_null() {
        return Ok(result);
    }
    let texts = result["data"].as_array().ok_or(FAILED)?;
    if texts.len() != q.items.len()
        || crate::windows::model_home(app, view)?.as_str() != crate::windows::LOCAL_HOME
    {
        return Err("FORBIDDEN");
    }
    let data = if let Some(url) = url {
        compatible(
            url,
            q.model.as_deref().ok_or(INVALID)?,
            q.api_key.as_deref(),
            &q.query,
            texts,
        )
        .await?
    } else {
        let input = json!({"query":q.query,"texts":texts});
        tauri::async_runtime::spawn_blocking(move || local(input))
            .await
            .map_err(|_| FAILED)??
    };
    Ok(json!({"data":data}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn destinations_and_response_order() {
        for s in [
            "http://example.com/embeddings",
            "https://x:y@example.com/embeddings",
            "https://example.com/v1/chat",
            "https://example.com/embeddings?x=1",
        ] {
            assert!(endpoint(s).is_err())
        }
        assert!(endpoint("http://127.0.0.1:11434/v1/embeddings").is_ok());
        let v = |index, embedding| Vector { index, embedding };
        assert_eq!(
            scores(
                Response {
                    data: vec![v(1, vec![0., 1.]), v(0, vec![1., 0.])]
                },
                1
            )
            .unwrap(),
            json!([0.0])
        );
        assert!(scores(
            Response {
                data: vec![v(0, vec![1.]), v(0, vec![1.])]
            },
            1
        )
        .is_err());
        assert!(scores(
            Response {
                data: vec![v(0, vec![1.]), v(1, vec![0.])]
            },
            1
        )
        .is_err());
    }
    #[tokio::test]
    async fn compatibility_request_only_sends_approved_text_and_never_follows_redirects() {
        use http_body_util::{BodyExt, Full};
        use hyper::{body::Bytes, server::conn::http1, service::service_fn};
        use hyper_util::rt::TokioIo;
        use std::convert::Infallible;
        use tokio::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let url = endpoint(&format!("{origin}/v1/embeddings")).unwrap();
        let redirect = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let location = format!("http://{}/other", redirect.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for should_redirect in [false, true] {
                let (stream, _) = listener.accept().await.unwrap();
                let location = location.clone();
                let service = service_fn(move |request: hyper::Request<hyper::body::Incoming>| {
                    let location = location.clone();
                    async move {
                        assert_eq!(request.method(), "POST");
                        assert_eq!(request.uri().path(), "/v1/embeddings");
                        assert_eq!(request.headers()["authorization"], "Bearer local-test");
                        let bytes = request.into_body().collect().await.unwrap().to_bytes();
                        assert_eq!(
                            serde_json::from_slice::<Value>(&bytes).unwrap(),
                            json!({
                                "input":["搜索词","手选正文"],"encoding_format":"float","model":"test"
                            })
                        );
                        let body = json!({"data":[{"index":1,"embedding":[1,0]},{"index":0,"embedding":[1,0]}]});
                        let mut res = hyper::Response::builder();
                        if should_redirect {
                            res = res.status(307).header("Location", location);
                        }
                        Ok::<_, Infallible>(
                            res.body(Full::new(Bytes::from(body.to_string()))).unwrap(),
                        )
                    }
                });
                http1::Builder::new()
                    .keep_alive(false)
                    .serve_connection(TokioIo::new(stream), service)
                    .await
                    .unwrap();
            }
        });
        let input = [json!("手选正文")];
        let request = || compatible(url.clone(), "test", Some("local-test"), "搜索词", &input);
        assert_eq!(request().await.unwrap(), json!([1.0]));
        tokio::select! {
            result=request()=> assert_eq!(result.unwrap_err(),FAILED),
            _=redirect.accept()=> panic!("unexpected redirect"),
        }
        server.await.unwrap();
    }

    #[test]
    fn native_similarity_or_missing_language_asset() {
        let result = local(json!({"query":"周报摘要","texts":["周报摘要","咖啡店"]}));
        match result {
            Ok(scores) => assert!(scores[0].as_f64().unwrap() > 0.99),
            Err(code) => assert_eq!(code, FAILED),
        }
    }
}
