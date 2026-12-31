//! Built-in LAN remote host.
//!
//! Serves the Tauri frontend to a browser, injects the remote client shim, and
//! relays remote `invoke` / host-resource work to the native page over a
//! long-poll queue. Assets come from Tauri's `AssetResolver`, so the same server
//! serves embedded assets in packaged builds and `src/` in development.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::extract::{Request, State};
use axum::http::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
    ACCESS_CONTROL_MAX_AGE, CACHE_CONTROL, CONTENT_TYPE, USER_AGENT,
};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::Response;
use base64::Engine;
use serde_json::{Map, Value, json};
use tokio::sync::{Notify, oneshot};
use tt_application::services::host_resource_service::is_host_resource_path;
use tt_contracts::host::{HostIdentity, HostKind, HostPlatform};

const DEFAULT_PORT: u16 = 8787;
const POLL_TIMEOUT: Duration = Duration::from_secs(25);
const BRIDGE_STALE: Duration = Duration::from_secs(35);
const TASK_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const REMOTE_CLIENT_PATH: &str = "/tauri/remote-host/client.js";
const FORWARDED_RESOURCE_HEADERS: [&str; 4] =
    ["range", "if-range", "if-none-match", "if-modified-since"];
const SKIPPED_RESOURCE_HEADERS: [&str; 5] = [
    "content-length",
    "content-encoding",
    "transfer-encoding",
    "connection",
    "keep-alive",
];

type AssetGetter = Arc<dyn Fn(&str) -> Option<Vec<u8>> + Send + Sync>;

#[derive(Clone)]
struct RemoteHostAssets {
    get: AssetGetter,
}

impl RemoteHostAssets {
    fn new<F>(get: F) -> Self
    where
        F: Fn(&str) -> Option<Vec<u8>> + Send + Sync + 'static,
    {
        Self { get: Arc::new(get) }
    }

    fn get(&self, path: &str) -> Option<Vec<u8>> {
        (self.get)(path)
    }
}

struct HostInner {
    assets: RemoteHostAssets,
    bridge: Mutex<BridgeState>,
    notify: Notify,
}

struct BridgeState {
    next_task_id: u64,
    queue: VecDeque<Value>,
    pending: HashMap<u64, oneshot::Sender<Value>>,
    last_bridge_poll_at: Option<Instant>,
}

#[derive(Clone)]
struct RemoteHostState {
    inner: Arc<HostInner>,
}

impl RemoteHostState {
    fn new(assets: RemoteHostAssets) -> Self {
        Self {
            inner: Arc::new(HostInner {
                assets,
                bridge: Mutex::new(BridgeState {
                    next_task_id: 1,
                    queue: VecDeque::new(),
                    pending: HashMap::new(),
                    last_bridge_poll_at: None,
                }),
                notify: Notify::new(),
            }),
        }
    }

    fn bridge(&self) -> std::sync::MutexGuard<'_, BridgeState> {
        self.inner.bridge.lock().expect("remote host bridge lock")
    }
}

struct PollGuard {
    state: RemoteHostState,
    active: bool,
}

impl PollGuard {
    fn new(state: RemoteHostState) -> Self {
        Self {
            state,
            active: true,
        }
    }

    fn disarm(&mut self) {
        self.active = false;
    }
}

impl Drop for PollGuard {
    fn drop(&mut self) {
        if self.active {
            self.state.bridge().last_bridge_poll_at = None;
        }
    }
}

pub(super) fn start(app: &tauri::App) {
    let resolver = app.asset_resolver();
    let embedded_keys: HashSet<String> = resolver.iter().map(|(key, _)| key.into_owned()).collect();
    // In production the resolver falls back to `index.html` for missing paths,
    // while dev mode leaves its embedded asset map empty and reads from disk.
    let enforce_exact = !embedded_keys.is_empty();
    let assets = RemoteHostAssets::new(move |path| {
        if enforce_exact && !embedded_keys.contains(path) {
            return None;
        }
        resolver.get(path.to_owned()).map(|asset| asset.bytes)
    });

    tauri::async_runtime::spawn(async move {
        if let Err(error) = serve(assets).await {
            tracing::error!(error = %error, "TauriTavern remote host failed");
        }
    });
}

async fn serve(assets: RemoteHostAssets) -> std::io::Result<()> {
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", DEFAULT_PORT)).await?;
    let address = listener.local_addr()?;
    tracing::info!("TauriTavern remote host listening on http://{address}");
    axum::serve(listener, router(assets)).await
}

fn router(assets: RemoteHostAssets) -> Router {
    Router::new()
        .fallback(handle_request)
        .with_state(RemoteHostState::new(assets))
}

async fn handle_request(State(state): State<RemoteHostState>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let path = parts.uri.path().to_owned();
    let full_url = parts
        .uri
        .path_and_query()
        .map(|value| value.as_str().to_owned())
        .unwrap_or_else(|| path.clone());

    if parts.method == Method::OPTIONS && path.starts_with("/__remote/") {
        return preflight_response();
    }
    if path == "/__remote/poll" {
        return handle_poll(state).await;
    }
    if path == "/__remote/result" {
        return handle_result(state, body).await;
    }
    if path == "/__remote/invoke" {
        return handle_invoke(state, body).await;
    }
    if is_host_resource_path(&path) {
        return handle_host_resource(state, parts.method, full_url, &parts.headers).await;
    }

    let user_agent = parts
        .headers
        .get(USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    handle_static(&state, parts.method, &path, user_agent).await
}

fn bridge_online(state: &RemoteHostState) -> bool {
    state
        .bridge()
        .last_bridge_poll_at
        .is_some_and(|at| at.elapsed() <= BRIDGE_STALE)
}

async fn enqueue_task(state: &RemoteHostState, mut fields: Map<String, Value>) -> Value {
    let (sender, receiver) = oneshot::channel();
    let id;
    {
        let mut bridge = state.bridge();
        id = bridge.next_task_id;
        bridge.next_task_id += 1;
        fields.insert("id".to_owned(), Value::from(id));
        bridge.pending.insert(id, sender);
        bridge.queue.push_back(Value::Object(fields));
    }
    state.inner.notify.notify_waiters();

    match tokio::time::timeout(TASK_TIMEOUT, receiver).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => json!({
            "ok": false,
            "error": { "message": "Remote bridge result channel closed" },
        }),
        Err(_) => {
            let mut bridge = state.bridge();
            if bridge.pending.remove(&id).is_some() {
                bridge
                    .queue
                    .retain(|task| task.get("id").and_then(Value::as_u64) != Some(id));
            }
            json!({
                "ok": false,
                "status": 504,
                "error": { "message": "Remote bridge task timed out" },
            })
        }
    }
}

async fn handle_poll(state: RemoteHostState) -> Response {
    state.bridge().last_bridge_poll_at = Some(Instant::now());
    let mut guard = PollGuard::new(state.clone());
    let deadline = tokio::time::Instant::now() + POLL_TIMEOUT;

    loop {
        let notified = state.inner.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();

        let task = state.bridge().queue.pop_front();
        if let Some(task) = task {
            guard.disarm();
            return bridge_json(StatusCode::OK, &task);
        }

        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero()
            || tokio::time::timeout(remaining, &mut notified)
                .await
                .is_err()
        {
            guard.disarm();
            return empty_bridge_response(StatusCode::NO_CONTENT);
        }
    }
}

async fn handle_invoke(state: RemoteHostState, body: Body) -> Response {
    let value = match read_json_body(body).await {
        Ok(value) => value,
        Err(error) => return text_response(StatusCode::INTERNAL_SERVER_ERROR, &error),
    };
    if !bridge_online(&state) {
        return bridge_json(
            StatusCode::OK,
            &json!({
                "ok": false,
                "error": { "message": "Remote bridge is not connected" },
            }),
        );
    }
    let Value::Object(mut task) = value else {
        return text_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Remote invoke body must be a JSON object",
        );
    };
    task.insert("kind".to_owned(), Value::String("invoke".to_owned()));
    let result = enqueue_task(&state, task).await;
    bridge_json(StatusCode::OK, &result)
}

async fn handle_result(state: RemoteHostState, body: Body) -> Response {
    let value = match read_json_body(body).await {
        Ok(value) => value,
        Err(error) => return text_response(StatusCode::INTERNAL_SERVER_ERROR, &error),
    };
    if let Value::Object(mut result) = value
        && let Some(id) = result.get("id").and_then(Value::as_u64)
    {
        result.remove("id");
        let sender = state.bridge().pending.remove(&id);
        if let Some(sender) = sender {
            let _ = sender.send(Value::Object(result));
        }
    }
    empty_bridge_response(StatusCode::NO_CONTENT)
}

async fn handle_host_resource(
    state: RemoteHostState,
    method: Method,
    url: String,
    headers: &HeaderMap,
) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return text_response(StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed");
    }
    if !bridge_online(&state) {
        return text_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "Remote bridge is not connected",
        );
    }

    let mut forwarded = Map::new();
    for name in FORWARDED_RESOURCE_HEADERS {
        let values: Vec<&str> = headers
            .get_all(name)
            .iter()
            .filter_map(|value| value.to_str().ok())
            .collect();
        if !values.is_empty() {
            forwarded.insert(name.to_owned(), Value::String(values.join(", ")));
        }
    }
    let mut task = Map::new();
    task.insert("kind".to_owned(), Value::String("resource".to_owned()));
    task.insert("url".to_owned(), Value::String(url));
    task.insert(
        "method".to_owned(),
        Value::String(method.as_str().to_owned()),
    );
    task.insert("headers".to_owned(), Value::Object(forwarded));

    let result = enqueue_task(&state, task).await;
    if result.get("ok").and_then(Value::as_bool) != Some(true) {
        let message = result
            .pointer("/error/message")
            .and_then(Value::as_str)
            .unwrap_or("Remote host resource request failed");
        let status = result_status(&result).unwrap_or(StatusCode::BAD_GATEWAY);
        return text_response(status, message);
    }

    let mut response = Response::new(Body::empty());
    *response.status_mut() = result_status(&result).unwrap_or(StatusCode::OK);
    if let Some(headers) = result.get("headers").and_then(Value::as_object) {
        for (name, value) in headers {
            let lower = name.to_ascii_lowercase();
            if SKIPPED_RESOURCE_HEADERS.contains(&lower.as_str()) {
                continue;
            }
            let value = match value {
                Value::String(value) => value.clone(),
                other => other.to_string(),
            };
            if let (Ok(name), Ok(value)) = (
                HeaderName::from_bytes(name.as_bytes()),
                HeaderValue::from_str(&value),
            ) {
                response.headers_mut().append(name, value);
            }
        }
    }
    if method != Method::HEAD {
        let body = match result.get("body").and_then(Value::as_str) {
            Some(encoded) if !encoded.is_empty() => {
                match base64::engine::general_purpose::STANDARD.decode(encoded) {
                    Ok(bytes) => bytes,
                    Err(error) => {
                        return text_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            &format!("Invalid remote resource body: {error}"),
                        );
                    }
                }
            }
            _ => Vec::new(),
        };
        *response.body_mut() = Body::from(body);
    }
    response
}

fn result_status(result: &Value) -> Option<StatusCode> {
    result
        .get("status")
        .and_then(Value::as_u64)
        .and_then(|status| u16::try_from(status).ok())
        .and_then(|status| StatusCode::from_u16(status).ok())
}

async fn handle_static(
    state: &RemoteHostState,
    method: Method,
    path: &str,
    user_agent: &str,
) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return text_response(StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed");
    }

    let decoded = match percent_encoding::percent_decode_str(path).decode_utf8() {
        Ok(decoded) => decoded,
        Err(error) => return text_response(StatusCode::INTERNAL_SERVER_ERROR, &error.to_string()),
    };
    let mut file_path = decoded.into_owned();
    if file_path.ends_with('/') {
        file_path.push_str("index.html");
    }
    if !file_path.starts_with('/')
        || file_path.contains('\\')
        || file_path.split('/').any(|segment| segment == "..")
    {
        return text_response(StatusCode::FORBIDDEN, "Forbidden");
    }

    let Some(mut content) = state.inner.assets.get(&file_path) else {
        return text_response(StatusCode::NOT_FOUND, "Not Found");
    };
    if file_path == "/index.html" {
        let identity = host_identity_for_user_agent(user_agent);
        content = inject_remote_client(&String::from_utf8_lossy(&content), identity).into_bytes();
    }

    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(content)
    };
    let mut response = Response::new(body);
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static(content_type_for_path(&file_path)),
    );
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn content_type_for_path(path: &str) -> &'static str {
    let extension = path
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase())
        .unwrap_or_default();
    match extension.as_str() {
        "css" => "text/css; charset=utf-8",
        "gif" => "image/gif",
        "html" => "text/html; charset=utf-8",
        "ico" => "image/x-icon",
        "jpeg" | "jpg" => "image/jpeg",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "mp3" => "audio/mpeg",
        "mp4" => "video/mp4",
        "ogg" => "audio/ogg",
        "otf" => "font/otf",
        "png" => "image/png",
        "svg" => "image/svg+xml",
        "ttf" => "font/ttf",
        "txt" => "text/plain; charset=utf-8",
        "wav" => "audio/wav",
        "wasm" => "application/wasm",
        "webm" => "video/webm",
        "webp" => "image/webp",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        _ => "application/octet-stream",
    }
}

fn host_identity_for_user_agent(user_agent: &str) -> HostIdentity {
    let user_agent = user_agent.to_ascii_lowercase();
    if user_agent.contains("android") {
        return HostIdentity {
            platform: HostPlatform::Android,
            kind: HostKind::Mobile,
        };
    }
    if user_agent.contains("iphone") || user_agent.contains("ipad") || user_agent.contains("ipod") {
        return HostIdentity {
            platform: HostPlatform::Ios,
            kind: HostKind::Mobile,
        };
    }
    let host_platform = crate::platform::identity::HOST_IDENTITY.platform;
    let platform = if user_agent.contains("windows") {
        HostPlatform::Windows
    } else if user_agent.contains("macintosh") || user_agent.contains("mac os x") {
        HostPlatform::Macos
    } else if user_agent.contains("linux") || user_agent.contains("x11") {
        HostPlatform::Linux
    } else if matches!(
        host_platform,
        HostPlatform::Windows | HostPlatform::Macos | HostPlatform::Linux
    ) {
        host_platform
    } else {
        HostPlatform::Windows
    };
    HostIdentity {
        platform,
        kind: HostKind::Desktop,
    }
}

fn inject_remote_client(html: &str, identity: HostIdentity) -> String {
    let identity = serde_json::to_string(&identity).expect("host identity is serializable");
    let head = format!(
        "<script>\nwindow.__TAURITAVERN_HOST__ = Object.freeze({identity});\nwindow.__TAURITAVERN_REMOTE__ = true;\n</script>\n<script type=\"module\" src=\"{REMOTE_CLIENT_PATH}\"></script>"
    );
    html.replacen("</head>", &format!("{head}\n</head>"), 1)
}

async fn read_json_body(body: Body) -> Result<Value, String> {
    let bytes = to_bytes(body, usize::MAX)
        .await
        .map_err(|error| error.to_string())?;
    serde_json::from_slice(&bytes).map_err(|error| error.to_string())
}

fn response_cors_headers(headers: &mut HeaderMap) {
    headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    headers.insert(
        HeaderName::from_static("access-control-allow-private-network"),
        HeaderValue::from_static("true"),
    );
}

fn preflight_response() -> Response {
    let mut response = empty_bridge_response(StatusCode::NO_CONTENT);
    let headers = response.headers_mut();
    headers.insert(
        ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, POST, OPTIONS"),
    );
    headers.insert(
        ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Content-Type"),
    );
    headers.insert(ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
    response
}

fn empty_bridge_response(status: StatusCode) -> Response {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = status;
    response_cors_headers(response.headers_mut());
    response
}

fn bridge_json(status: StatusCode, payload: &Value) -> Response {
    let body = serde_json::to_vec(payload).expect("remote host JSON payload serializes");
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response_cors_headers(response.headers_mut());
    response
}

fn text_response(status: StatusCode, text: &str) -> Response {
    let mut response = Response::new(Body::from(text.to_owned()));
    *response.status_mut() = status;
    response.headers_mut().insert(
        CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use tokio::task::JoinHandle;

    struct TestHost {
        base: String,
        state: RemoteHostState,
        task: JoinHandle<()>,
    }

    impl Drop for TestHost {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    async fn start_host(files: &[(&str, &str)]) -> TestHost {
        let files: HashMap<String, Vec<u8>> = files
            .iter()
            .map(|(path, content)| ((*path).to_owned(), content.as_bytes().to_vec()))
            .collect();
        let assets = RemoteHostAssets::new(move |path| files.get(path).cloned());
        let state = RemoteHostState::new(assets);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test host");
        let address = listener.local_addr().expect("test host address");
        let app = Router::new()
            .fallback(handle_request)
            .with_state(state.clone());
        let task = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("test host serves");
        });
        TestHost {
            base: format!("http://{address}"),
            state,
            task,
        }
    }

    async fn wait_for_bridge(host: &TestHost) {
        for _ in 0..1000 {
            if bridge_online(&host.state) {
                return;
            }
            tokio::task::yield_now().await;
        }
        panic!("bridge did not connect");
    }

    async fn post_json(url: &str, body: Value) -> reqwest::Response {
        reqwest::Client::new()
            .post(url)
            .json(&body)
            .send()
            .await
            .expect("post JSON")
    }

    #[tokio::test]
    async fn invoke_round_trips_through_pc_bridge_and_preserves_errors() {
        let host = start_host(&[]).await;
        let client = reqwest::Client::new();
        let poll_task = tokio::spawn({
            let url = format!("{}/__remote/poll", host.base);
            let client = client.clone();
            async move { client.get(url).send().await.expect("poll") }
        });
        wait_for_bridge(&host).await;

        let invoke_task = tokio::spawn({
            let url = format!("{}/__remote/invoke", host.base);
            async move {
                post_json(
                    &url,
                    json!({
                        "command": "read_generation_stream",
                        "args": { "streamId": "stream-1", "afterSeq": 0 },
                        "headers": { "x-test": "yes" },
                    }),
                )
                .await
            }
        });

        let poll_response = poll_task.await.expect("poll task");
        assert_eq!(
            poll_response
                .headers()
                .get("access-control-allow-origin")
                .unwrap(),
            "*"
        );
        let task: Value = poll_response.json().await.expect("poll JSON");
        assert_eq!(task["kind"], "invoke");
        assert_eq!(task["command"], "read_generation_stream");
        assert_eq!(task["args"]["streamId"], "stream-1");
        assert_eq!(task["headers"]["x-test"], "yes");

        let result = post_json(
            &format!("{}/__remote/result", host.base),
            json!({
                "id": task["id"],
                "ok": false,
                "error": { "value": { "BadRequest": "integrity" } },
            }),
        )
        .await;
        assert_eq!(result.status(), reqwest::StatusCode::NO_CONTENT);

        let invoke_response = invoke_task.await.expect("invoke task");
        assert_eq!(invoke_response.status(), reqwest::StatusCode::OK);
        assert_eq!(
            invoke_response.json::<Value>().await.unwrap(),
            json!({ "ok": false, "error": { "value": { "BadRequest": "integrity" } } })
        );
    }

    #[tokio::test]
    async fn host_resource_paths_are_fetched_through_the_bridge() {
        let host = start_host(&[]).await;
        let client = reqwest::Client::new();
        let poll_task = tokio::spawn({
            let url = format!("{}/__remote/poll", host.base);
            let client = client.clone();
            async move { client.get(url).send().await.expect("poll") }
        });
        wait_for_bridge(&host).await;

        let resource_task = tokio::spawn({
            let url = format!("{}/thumbnail?type=bg&file=a.png", host.base);
            let client = client.clone();
            async move {
                client
                    .get(url)
                    .header("Range", "bytes=0-3")
                    .send()
                    .await
                    .expect("resource")
            }
        });

        let task: Value = poll_task
            .await
            .expect("poll task")
            .json()
            .await
            .expect("poll JSON");
        assert_eq!(task["kind"], "resource");
        assert_eq!(task["url"], "/thumbnail?type=bg&file=a.png");
        assert_eq!(task["headers"]["range"], "bytes=0-3");

        let result = post_json(
            &format!("{}/__remote/result", host.base),
            json!({
                "id": task["id"],
                "ok": true,
                "status": 206,
                "headers": {
                    "content-type": "image/png",
                    "content-length": "999",
                    "content-range": "bytes 0-3/10",
                },
                "body": base64::engine::general_purpose::STANDARD.encode("abcd"),
            }),
        )
        .await;
        assert_eq!(result.status(), reqwest::StatusCode::NO_CONTENT);

        let response = resource_task.await.expect("resource task");
        assert_eq!(response.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers().get("content-type").unwrap(), "image/png");
        assert_eq!(
            response.headers().get("content-range").unwrap(),
            "bytes 0-3/10"
        );
        assert_ne!(response.headers().get("content-length").unwrap(), "999");
        assert_eq!(response.text().await.unwrap(), "abcd");
    }

    #[tokio::test]
    async fn bridge_endpoints_allow_cross_origin_requests_from_the_pc_page() {
        let host = start_host(&[]).await;
        let response = reqwest::Client::new()
            .request(
                reqwest::Method::OPTIONS,
                format!("{}/__remote/result", host.base),
            )
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::NO_CONTENT);
        assert_eq!(
            response
                .headers()
                .get("access-control-allow-origin")
                .unwrap(),
            "*"
        );
        assert_eq!(
            response
                .headers()
                .get("access-control-allow-private-network")
                .unwrap(),
            "true"
        );
    }

    #[tokio::test]
    async fn invoke_fails_fast_when_pc_bridge_is_not_connected() {
        let host = start_host(&[]).await;
        let response = post_json(
            &format!("{}/__remote/invoke", host.base),
            json!({ "command": "get_world_names" }),
        )
        .await;
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(
            response.json::<Value>().await.unwrap(),
            json!({
                "ok": false,
                "error": { "message": "Remote bridge is not connected" },
            })
        );
    }

    #[tokio::test]
    async fn serves_index_with_remote_client_and_rejects_missing_assets() {
        let host = start_host(&[("/index.html", "<html><head></head><body></body></html>")]).await;
        let client = reqwest::Client::new();

        let response = client
            .get(format!("{}/", host.base))
            .header("User-Agent", "Mozilla/5.0 (Linux; Android 15)")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), reqwest::StatusCode::OK);
        assert_eq!(response.headers().get("cache-control").unwrap(), "no-store");
        assert_eq!(
            response.headers().get("content-type").unwrap(),
            "text/html; charset=utf-8"
        );
        let body = response.text().await.unwrap();
        assert!(body.contains(
            "window.__TAURITAVERN_HOST__ = Object.freeze({\"platform\":\"android\",\"kind\":\"mobile\"});"
        ));
        assert!(body.contains("window.__TAURITAVERN_REMOTE__ = true;"));
        assert!(body.contains("src=\"/tauri/remote-host/client.js\""));

        let missing = client
            .get(format!("{}/missing.js", host.base))
            .send()
            .await
            .unwrap();
        assert_eq!(missing.status(), reqwest::StatusCode::NOT_FOUND);
    }

    #[test]
    fn identifies_remote_browser_as_browser_platform() {
        assert_eq!(
            host_identity_for_user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64)"),
            HostIdentity {
                platform: HostPlatform::Windows,
                kind: HostKind::Desktop,
            }
        );
        assert_eq!(
            host_identity_for_user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)"),
            HostIdentity {
                platform: HostPlatform::Macos,
                kind: HostKind::Desktop,
            }
        );
        assert_eq!(
            host_identity_for_user_agent("Mozilla/5.0 (X11; Linux x86_64)"),
            HostIdentity {
                platform: HostPlatform::Linux,
                kind: HostKind::Desktop,
            }
        );
        assert_eq!(
            host_identity_for_user_agent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)"),
            HostIdentity {
                platform: HostPlatform::Ios,
                kind: HostKind::Mobile,
            }
        );
    }
}
