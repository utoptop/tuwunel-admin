//! Linux observer, HTTP concurrency telemetry, and opt-in SIGUSR1 server hot-reload.
use crate::{
    app::{AppState, Payload, audit_detail, auth},
    error::{AppError, Result},
    store::{now, random_hex},
};
use axum::{
    Json,
    extract::{Query, State},
    http::HeaderMap,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    net::{TcpStream, ToSocketAddrs},
    path::{Path, PathBuf},
    time::Duration,
};

#[derive(Clone, Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Sources {
    pub sources: Vec<Source>,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    pub homeserver: String,
    pub snapshot_file: PathBuf,
    #[serde(default)]
    pub allow_reload: bool,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReloadResult {
    pub id: String,
    pub ok: bool,
    pub at: u64,
    pub pid: u32,
    pub actor: String,
    pub message: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReloadRequest {
    id: String,
    homeserver: String,
    server_name: String,
    actor: String,
    requested_at: u64,
}
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Metrics {
    pub at: u64,
    pub pid: u32,
    pub rss_bytes: Option<u64>,
    pub threads: Option<u64>,
    pub cpu_percent: Option<f64>,
    pub read_bytes_per_second: Option<f64>,
    pub write_bytes_per_second: Option<f64>,
    pub received_bytes_per_second: Option<f64>,
    pub sent_bytes_per_second: Option<f64>,
    pub tcp_connections: Option<u64>,
    #[serde(default)]
    pub uptime_seconds: Option<u64>,
    #[serde(default)]
    pub open_fds: Option<u64>,
    #[serde(default)]
    pub max_fds: Option<u64>,
    #[serde(default)]
    pub disk_available_bytes: Option<u64>,
    #[serde(default)]
    pub disk_total_bytes: Option<u64>,
    #[serde(default)]
    pub active_http_requests: Option<u64>,
    #[serde(default)]
    pub queued_http_requests: Option<u64>,
    #[serde(default)]
    pub max_http_requests: Option<u64>,
    #[serde(default)]
    pub http_requests_per_second: Option<f64>,
    #[serde(default)]
    pub http_avg_response_ms: Option<u64>,
    #[serde(default)]
    pub inbound_connections: Option<u64>,
    #[serde(default)]
    pub http_source: Option<String>,
}
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct IpCount {
    pub ip: String,
    pub success: u64,
    pub refused: u64,
    pub challenges: u64,
    pub limited: u64,
    pub server_errors: u64,
    pub last_seen: u64,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Creation {
    pub user_id: String,
    pub ip: String,
    pub at: u64,
}
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Registrations {
    pub available: bool,
    pub truncated: bool,
    pub since: Option<u64>,
    pub invalid_lines: u64,
    pub ips: Vec<IpCount>,
    pub accounts: Vec<Creation>,
}
#[derive(Serialize, Deserialize)]
pub struct Snapshot {
    pub schema: u8,
    pub homeserver: String,
    pub server_name: String,
    pub generated_at: u64,
    pub metrics: Option<Metrics>,
    pub history: Vec<Metrics>,
    pub configuration: BTreeMap<String, Value>,
    pub registrations: Registrations,
    pub diagnostics: Vec<String>,
    #[serde(default)]
    pub reload_enabled: bool,
    #[serde(default)]
    pub last_reload: Option<ReloadResult>,
}
const SAFE_KEYS: &[&str] = &[
    "server_name",
    "address",
    "port",
    "allow_registration",
    "allow_federation",
    "allow_guest_registration",
    "max_request_size",
    "max_concurrent_requests",
    "tokio_workers",
    "tokio_blocking_threads",
    "db_pool_workers",
    "db_pool_workers_limit",
    "stream_width_default",
    "stream_width_scale",
    "stream_amplification",
    "rocksdb_parallelism_threads",
    "db_cache_capacity_mb",
    "registration.enable",
    "registration.guests.allow",
    "federation.enable",
    "http.max_request_size",
    "http.request_timeout",
    "http.receive_timeout",
    "http.response_timeout",
    "http.ip_source",
    "runtime.stream.width_default",
    "runtime.stream.width_scale",
    "runtime.stream.amplification",
    "database.pool.workers",
    "database.pool.workers_limit",
    "rocksdb.parallelism_threads",
    "rocksdb.cache_capacity_mb",
    "server.listen.address",
    "server.listen.port",
    "listening.address",
    "listening.port",
    "registration.allow",
    "federation.allow",
    "media.max_upload_size",
    "database.backend",
    "database.cache_capacity_mb",
    "authentication.oidc.enable",
    "authentication.oidc.native_auth",
    "authentication.oidc.browser_session_ttl",
    "authentication.oidc.require_pkce",
    "authentication.oidc.require_client_approval",
    "authentication.oidc.require_device_scope",
    "authentication.oidc.strict_scope",
    "authentication.oidc.registration_allowed_redirect_hosts",
    "authentication.oidc.issuer_url",
    "authentication.login.with_password",
    "authentication.login.via_token",
    "authentication.login.single_sso",
    "authentication.login.oidc_aware_preferred",
    "authentication.login.via_existing_session",
    "authentication.access_token_ttl",
    "authentication.refresh_token.ttl",
    "authentication.refresh_token.idle_only",
    "oidc_native_auth",
    "oidc_browser_session_ttl",
    "oidc_require_pkce",
    "oidc_require_client_approval",
    "oidc_registration_allowed_redirect_hosts",
    "login_with_password",
    "login_via_token",
    "login_via_existing_session",
    "cache.capacity_modifier",
    "database.pool.affinity",
    "http.compression.zstd",
    "media.storage_providers",
    "media.store_on_providers",
    "well_known.client",
    "well_known.server",
    "well_known.livekit_url",
];
fn allowed(key: &str, value: &Value) -> bool {
    SAFE_KEYS.contains(&key)
        && match value {
            Value::String(v) => v.len() < 256,
            Value::Number(_) | Value::Bool(_) => true,
            Value::Array(v) => {
                v.len() <= 32
                    && v.iter()
                        .all(|s| s.as_str().is_some_and(|s| s.len() < 256) || s.is_number())
            }
            _ => false,
        }
}
pub fn safe_configuration(text: &str) -> std::result::Result<BTreeMap<String, Value>, String> {
    let parsed: toml::Value =
        toml::from_str(text).map_err(|_| "Tuwunel 配置文件格式无法解析".to_owned())?;
    let value = serde_json::to_value(parsed).map_err(|_| "配置读取失败".to_owned())?;
    let root = value.get("global").unwrap_or(&value);
    let mut out = BTreeMap::new();
    for key in SAFE_KEYS {
        let mut v = Some(root);
        for part in key.split('.') {
            v = v.and_then(|v| v.get(part));
        }
        if let Some(v) = v {
            if allowed(key, v) {
                out.insert((*key).into(), v.clone());
            }
        }
    }
    Ok(out)
}
fn read_bounded(path: &Path, limit: u64) -> std::io::Result<Vec<u8>> {
    let mut data = Vec::new();
    File::open(path)?.take(limit + 1).read_to_end(&mut data)?;
    if data.len() as u64 > limit {
        return Err(std::io::Error::other("file too large"));
    }
    Ok(data)
}
#[derive(Default, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum View {
    #[default]
    Full,
    Metrics,
    Configuration,
    Registration,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct SnapshotQuery {
    view: View,
    since: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AccountQuery {
    user_id: String,
}

pub async fn read(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<SnapshotQuery>,
) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, false).await?;
    if query.since.is_some() && query.view != View::Metrics {
        return Err(AppError::new(400, "采样游标仅适用于运行指标"));
    }
    snapshot_for(&state, &s, query, None).await
}

pub async fn account(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<AccountQuery>,
) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, true).await?;
    crate::workspace::validate_id(&input.user_id)?;
    snapshot_for(&state, &s, SnapshotQuery::default(), Some(&input.user_id)).await
}

async fn snapshot_for(
    state: &AppState,
    s: &crate::app::Session,
    query: SnapshotQuery,
    account: Option<&str>,
) -> Result<Json<Value>> {
    let Some(source) = state
        .config
        .observability
        .sources
        .iter()
        .find(|c| c.homeserver == s.matrix.origin)
    else {
        return Ok(Json(
            json!({"available":false,"message":"此服务器尚未接入只读采集器。Tuwunel HTTP API 不提供进程指标、完整配置或注册 IP 历史。"}),
        ));
    };
    let path = source.snapshot_file.clone();
    let result = tokio::task::spawn_blocking(move || {
        read_bounded(&path, 8 * 1024 * 1024).map(|data| serde_json::from_slice::<Snapshot>(&data))
    })
    .await
    .map_err(AppError::internal)?;
    let Ok(parsed) = result else {
        return Ok(Json(
            json!({"available":false,"message":"无法读取采集快照，请检查采集器、共享目录及读取权限。"}),
        ));
    };
    let mut snapshot = parsed.map_err(|_| AppError::new(502, "采集快照格式无效"))?;
    if snapshot.schema != 1
        || snapshot.homeserver != s.matrix.origin
        || Some(snapshot.server_name.as_str()) != s.user_id.split_once(':').map(|v| v.1)
    {
        return Err(AppError::new(502, "采集快照的服务器身份与当前登录不一致"));
    }
    snapshot.configuration.retain(|k, v| allowed(k, v));
    if snapshot.history.len() > 240 {
        snapshot.history.drain(..snapshot.history.len() - 240);
    }
    snapshot.registrations.ips.truncate(2000);
    snapshot.registrations.accounts.truncate(10000);
    if let Some(user) = account {
        let record = snapshot
            .registrations
            .accounts
            .iter()
            .find(|row| row.user_id == user);
        return Ok(Json(
            json!({"available":snapshot.registrations.available,"creation":record}),
        ));
    }
    let time = now();
    let age = time.saturating_sub(snapshot.generated_at);
    let stale = age > 30000 || snapshot.generated_at > time + 10000;
    let reload_available = source.allow_reload && snapshot.reload_enabled && !stale;
    let mut result = json!({
        "available": true,
        "stale": stale,
        "ageSeconds": age / 1000,
        "reloadAvailable": reload_available,
        "reloadConfigured": source.allow_reload,
        "snapshot": {
            "generated_at":snapshot.generated_at, "server_name":snapshot.server_name,
            "reload_enabled":snapshot.reload_enabled, "diagnostics":snapshot.diagnostics,
        }
    });
    let out = &mut result["snapshot"];
    match query.view {
        View::Full => *out = json!(snapshot),
        View::Configuration => out["configuration"] = json!(snapshot.configuration),
        View::Registration => out["registrations"] = json!(snapshot.registrations),
        View::Metrics => {
            // A cursor is usable only inside this exact, ordered observation
            // window. Restarted or older collectors must send a fresh baseline.
            let history = &snapshot.history;
            let pos = query
                .since
                .filter(|_| history.windows(2).all(|w| w[0].at < w[1].at))
                .and_then(|since| history.iter().position(|m| m.at == since));
            out["history"] = json!(&history[pos.map_or(0, |n| n + 1)..]);
            out["historyDelta"] = json!(pos.is_some());
            out["historyCount"] = json!(history.len());
            out["metrics"] = json!(snapshot.metrics);
            out["last_reload"] = json!(snapshot.last_reload);
        }
    }
    Ok(Json(result))
}
pub fn control_paths(snapshot_file: &Path) -> (PathBuf, PathBuf) {
    let dir = snapshot_file.parent().unwrap_or(Path::new("."));
    let stem = snapshot_file
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("server");
    (
        dir.join(format!("{stem}.reload.req.json")),
        dir.join(format!("{stem}.reload.res.json")),
    )
}
pub async fn reload(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<Value>,
) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, true).await?;
    if input["confirm"] != true {
        return Err(AppError::new(400, "热重载服务器配置需要明确确认"));
    }
    let Some(source) = state
        .config
        .observability
        .sources
        .iter()
        .find(|c| c.homeserver == s.matrix.origin)
        .cloned()
    else {
        return Err(AppError::new(404, "当前服务器尚未配置监测采集器"));
    };
    if !source.allow_reload {
        return Err(AppError::new(
            403,
            "当前服务器未启用配置热重载；请在 config.toml 的 [[observability.sources]] 与 observer.toml 中开启 allow_reload = true",
        ));
    }
    let snap_path = source.snapshot_file.clone();
    let snap_bytes = tokio::task::spawn_blocking(move || read_bounded(&snap_path, 8 * 1024 * 1024))
        .await
        .map_err(AppError::internal)?
        .map_err(|_| AppError::new(502, "无法读取采集快照，请检查采集器运行状态"))?;
    let snapshot: Snapshot =
        serde_json::from_slice(&snap_bytes).map_err(|_| AppError::new(502, "采集快照格式无效"))?;
    if snapshot.schema != 1
        || snapshot.homeserver != s.matrix.origin
        || Some(snapshot.server_name.as_str()) != s.user_id.split_once(':').map(|v| v.1)
    {
        return Err(AppError::new(502, "采集快照的服务器身份与当前登录不一致"));
    }
    if !snapshot.reload_enabled {
        return Err(AppError::new(
            403,
            "采集器侧未启用热重载；请在 observer.toml 中设置 allow_reload = true 并重启采集器",
        ));
    }
    let age = now().saturating_sub(snapshot.generated_at);
    if age > 30000 {
        return Err(AppError::new(
            503,
            "采集器快照已过期，请先确认 tuwunel-observer 正常运行",
        ));
    }
    let req_id = random_hex(12);
    let req = ReloadRequest {
        id: req_id.clone(),
        homeserver: s.matrix.origin.clone(),
        server_name: snapshot.server_name.clone(),
        actor: s.user_id.clone(),
        requested_at: now(),
    };
    let (req_path, res_path) = control_paths(&source.snapshot_file);
    let write_path = req_path.clone();
    let req_payload = serde_json::to_vec(&req).map_err(AppError::internal)?;
    tokio::task::spawn_blocking(move || -> std::io::Result<()> {
        let tmp = write_path.with_extension("tmp");
        std::fs::write(&tmp, &req_payload)?;
        std::fs::rename(&tmp, &write_path)?;
        Ok(())
    })
    .await
    .map_err(AppError::internal)?
    .map_err(|_| {
        AppError::new(
            500,
            "无法写入热重载指令，请确认 tuwunel-admin 对共享 observability 目录具有写权限",
        )
    })?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    let mut matched: Option<ReloadResult> = None;
    while tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(150)).await;
        let check_path = res_path.clone();
        let bytes = tokio::task::spawn_blocking(move || read_bounded(&check_path, 64 * 1024))
            .await
            .map_err(AppError::internal)?;
        if let Ok(bytes) = bytes
            && let Ok(res) = serde_json::from_slice::<ReloadResult>(&bytes)
            && res.id == req_id
        {
            matched = Some(res);
            break;
        }
    }
    let Some(res) = matched else {
        let _ = std::fs::remove_file(&req_path);
        let msg = "等待采集器响应热重载超时，请检查 tuwunel-observer 日志与权限";
        let _ = audit_detail(
            &state,
            &s,
            "热重载服务器配置 (SIGUSR1)",
            &s.matrix.origin,
            "failed",
            msg,
        )
        .await;
        return Err(AppError::new(504, msg));
    };
    let _ = audit_detail(
        &state,
        &s,
        "热重载服务器配置 (SIGUSR1)",
        &s.matrix.origin,
        if res.ok { "success" } else { "failed" },
        &res.message,
    )
    .await;
    if !res.ok {
        return Err(AppError::new(400, res.message));
    }
    Ok(Json(json!({"ok": true, "result": res})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ObserverConfig {
    pub homeserver: String,
    pub server_name: String,
    pub output_file: PathBuf,
    #[serde(default = "default_proc")]
    pub proc_root: PathBuf,
    #[serde(default = "default_pid")]
    pub pid: u32,
    #[serde(default = "default_name")]
    pub process_name: String,
    #[serde(default)]
    pub tuwunel_config: Option<PathBuf>,
    #[serde(default)]
    pub registration_log: Option<PathBuf>,
    #[serde(default = "default_interval")]
    pub interval_seconds: u64,
    #[serde(default)]
    pub allow_reload: bool,
    #[serde(default)]
    pub haproxy_stats_url: Option<String>,
    #[serde(default)]
    pub haproxy_stats_auth: Option<String>,
    #[serde(default)]
    pub haproxy_backends: Vec<String>,
}
fn default_proc() -> PathBuf {
    "/proc".into()
}
fn default_pid() -> u32 {
    1
}
fn default_name() -> String {
    "tuwunel".into()
}
fn default_interval() -> u64 {
    5
}
#[derive(Default, Clone)]
pub struct Counters {
    at: u64,
    start: u64,
    ticks: u64,
    read: Option<u64>,
    write: Option<u64>,
    rx: Option<u64>,
    tx: Option<u64>,
    http_total: Option<u64>,
}
#[derive(Debug, Default, PartialEq, Eq)]
pub struct HaproxyStats {
    pub active: u64,
    pub queued: u64,
    pub max: u64,
    pub rate: u64,
    pub avg_response_ms: Option<u64>,
    pub total_responses: u64,
}
fn decode_chunked(raw: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < raw.len() {
        let end = raw[i..].windows(2).position(|w| w == b"\r\n")?;
        let line = std::str::from_utf8(&raw[i..i + end]).ok()?;
        let size_str = line.split(';').next()?.trim();
        let size = usize::from_str_radix(size_str, 16).ok()?;
        i += end + 2;
        if size == 0 {
            break;
        }
        if i + size > raw.len() {
            return None;
        }
        out.extend_from_slice(&raw[i..i + size]);
        i += size;
        if raw.get(i..i + 2) == Some(b"\r\n") {
            i += 2;
        }
    }
    Some(out)
}
fn fetch_http_csv(url_str: &str, auth: Option<&str>) -> std::result::Result<String, String> {
    let parsed = url::Url::parse(url_str).map_err(|_| "HAProxy 统计地址格式无效".to_owned())?;
    if parsed.scheme() != "http" {
        return Err(
            "HAProxy 统计采集仅支持内网 HTTP 地址（如 http://127.0.0.1:8888/;csv;norefresh）"
                .into(),
        );
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "HAProxy 统计地址缺少主机名".to_owned())?;
    let port = parsed.port().unwrap_or(80);
    let addr = (host, port)
        .to_socket_addrs()
        .map_err(|_| "无法解析 HAProxy 统计地址".to_owned())?
        .next()
        .ok_or_else(|| "无法解析 HAProxy 统计地址".to_owned())?;
    let timeout = Duration::from_secs(2);
    let mut stream = TcpStream::connect_timeout(&addr, timeout)
        .map_err(|_| "无法连接 HAProxy 统计端口".to_owned())?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let mut path = parsed.path().to_owned();
    if path.is_empty() {
        path.push('/');
    }
    if let Some(q) = parsed.query() {
        path.push('?');
        path.push_str(q);
    }
    let host_header = if port == 80 {
        host.to_owned()
    } else {
        format!("{host}:{port}")
    };
    let mut req = format!(
        "GET {path} HTTP/1.1\r\nHost: {host_header}\r\nUser-Agent: tuwunel-observer\r\nConnection: close\r\n"
    );
    if let Some(cred) = auth.filter(|v| !v.is_empty()) {
        req.push_str("Authorization: Basic ");
        req.push_str(&STANDARD.encode(cred.as_bytes()));
        req.push_str("\r\n");
    }
    req.push_str("\r\n");
    stream
        .write_all(req.as_bytes())
        .map_err(|_| "发送 HAProxy 统计请求失败".to_owned())?;
    let mut buf = Vec::new();
    stream
        .take(1024 * 1024 + 1)
        .read_to_end(&mut buf)
        .map_err(|_| "读取 HAProxy 统计响应失败".to_owned())?;
    if buf.len() > 1024 * 1024 {
        return Err("HAProxy 统计响应过大".into());
    }
    let split = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "HAProxy 统计响应格式无效".to_owned())?;
    let headers = String::from_utf8_lossy(&buf[..split]);
    let status_line = headers.lines().next().unwrap_or_default();
    let code = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(0);
    if code != 200 {
        return Err(format!("HAProxy 统计接口返回 HTTP {code}"));
    }
    let chunked = headers.lines().any(|l| {
        l.to_ascii_lowercase().starts_with("transfer-encoding:")
            && l.to_ascii_lowercase().contains("chunked")
    });
    let body = &buf[split + 4..];
    let decoded = if chunked {
        decode_chunked(body).ok_or_else(|| "HAProxy 统计分块响应无效".to_owned())?
    } else {
        body.to_vec()
    };
    Ok(String::from_utf8_lossy(&decoded).into_owned())
}
pub fn parse_haproxy_csv(
    csv: &str,
    backends: &[String],
) -> std::result::Result<HaproxyStats, String> {
    let mut lines = csv.lines();
    let header_line = lines
        .find(|l| l.starts_with("# ") || l.starts_with('#'))
        .ok_or_else(|| "HAProxy CSV 缺少表头".to_owned())?;
    let cols: HashMap<&str, usize> = header_line
        .trim_start_matches('#')
        .trim()
        .split(',')
        .enumerate()
        .map(|(i, k)| (k.trim(), i))
        .collect();
    let idx = |name: &str| cols.get(name).copied();
    let (Some(px_i), Some(sv_i), Some(scur_i)) = (idx("pxname"), idx("svname"), idx("scur")) else {
        return Err("HAProxy CSV 缺少关键列".into());
    };
    let get_u64 = |parts: &[&str], key: &str| -> u64 {
        idx(key)
            .and_then(|i| parts.get(i))
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(0)
    };
    let mut out = HaproxyStats::default();
    let mut matched = 0usize;
    let mut rtime_weighted: u64 = 0;
    let mut rtime_weight: u64 = 0;
    let mut rtime_max: u64 = 0;
    for line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let parts: Vec<&str> = trimmed.split(',').collect();
        let px = parts.get(px_i).copied().unwrap_or_default();
        let sv = parts.get(sv_i).copied().unwrap_or_default();
        if sv != "BACKEND" {
            continue;
        }
        if !backends.is_empty() && !backends.iter().any(|b| b == px) {
            continue;
        }
        matched += 1;
        let scur = parts
            .get(scur_i)
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let qcur = get_u64(&parts, "qcur");
        let smax = get_u64(&parts, "smax");
        let rate = get_u64(&parts, "rate");
        let rtime = get_u64(&parts, "rtime");
        let total = get_u64(&parts, "hrsp_1xx")
            + get_u64(&parts, "hrsp_2xx")
            + get_u64(&parts, "hrsp_3xx")
            + get_u64(&parts, "hrsp_4xx")
            + get_u64(&parts, "hrsp_5xx")
            + get_u64(&parts, "hrsp_other");
        out.active += scur;
        out.queued += qcur;
        out.max += smax;
        out.rate += rate;
        out.total_responses += total;
        if rtime > 0 {
            rtime_max = rtime_max.max(rtime);
            let weight = scur.max(rate).max(1);
            rtime_weighted += rtime.saturating_mul(weight);
            rtime_weight += weight;
        }
    }
    if matched == 0 {
        return Err("HAProxy 统计中未匹配到配置的后端名称".into());
    }
    if rtime_weight > 0 {
        out.avg_response_ms = Some(rtime_weighted / rtime_weight);
    } else if rtime_max > 0 {
        out.avg_response_ms = Some(rtime_max);
    }
    Ok(out)
}
pub fn sample_proc_inbound(proc_pid_dir: &Path) -> Option<u64> {
    let entries = std::fs::read_dir(proc_pid_dir.join("fd")).ok()?;
    let mut own_inodes = HashSet::new();
    for entry in entries.flatten() {
        if let Ok(target) = std::fs::read_link(entry.path())
            && let Some(text) = target.to_str()
            && let Some(rest) = text
                .strip_prefix("socket:[")
                .and_then(|s| s.strip_suffix(']'))
            && let Ok(inode) = rest.parse::<u64>()
        {
            own_inodes.insert(inode);
        }
    }
    if own_inodes.is_empty() {
        return Some(0);
    }
    let mut inbound = 0u64;
    if let Ok(unix_text) = std::fs::read_to_string(proc_pid_dir.join("net/unix")) {
        let mut listen_paths = HashSet::new();
        let mut connected = Vec::new();
        for line in unix_text.lines().skip(1) {
            let cols: Vec<&str> = line.split_whitespace().collect();
            if cols.len() < 7 {
                continue;
            }
            let Ok(inode) = cols[6].parse::<u64>() else {
                continue;
            };
            if !own_inodes.contains(&inode) {
                continue;
            }
            let path = cols.get(7).copied().unwrap_or_default();
            if path.is_empty() {
                continue;
            }
            let flags = cols[3];
            let state = cols[5];
            if state == "01" || flags == "00010000" {
                listen_paths.insert(path);
            } else if state == "03" {
                connected.push(path);
            }
        }
        inbound += connected
            .into_iter()
            .filter(|p| listen_paths.contains(p))
            .count() as u64;
    }
    for tcp_file in ["net/tcp", "net/tcp6"] {
        let Ok(text) = std::fs::read_to_string(proc_pid_dir.join(tcp_file)) else {
            continue;
        };
        let mut listen_ports = HashSet::new();
        let mut established = Vec::new();
        for line in text.lines().skip(1) {
            let cols: Vec<&str> = line.split_whitespace().collect();
            if cols.len() < 10 {
                continue;
            }
            let Ok(inode) = cols[9].parse::<u64>() else {
                continue;
            };
            if !own_inodes.contains(&inode) {
                continue;
            }
            let Some((_, port)) = cols[1].split_once(':') else {
                continue;
            };
            match cols[3] {
                "0A" => {
                    listen_ports.insert(port);
                }
                "01" => {
                    established.push(port);
                }
                _ => {}
            }
        }
        inbound += established
            .into_iter()
            .filter(|p| listen_ports.contains(p))
            .count() as u64;
    }
    Some(inbound)
}
pub fn take_and_execute_reload(config: &ObserverConfig) -> Option<ReloadResult> {
    if !config.allow_reload {
        return None;
    }
    let (req_path, _) = control_paths(&config.output_file);
    let raw = std::fs::read(&req_path).ok()?;
    let _ = std::fs::remove_file(&req_path);
    let req: ReloadRequest = serde_json::from_slice(&raw).ok()?;
    let mut result = ReloadResult {
        id: req.id.clone(),
        ok: false,
        at: now(),
        pid: config.pid,
        actor: req.actor.clone(),
        message: String::new(),
    };
    if req.homeserver != config.homeserver || req.server_name != config.server_name {
        result.message = "热重载请求目标与当前采集器服务器不匹配，已拒绝".into();
    } else if now().saturating_sub(req.requested_at) > 30_000 {
        result.message = "热重载请求已过期，请重新发起".into();
    } else {
        let comm_path = config.proc_root.join(config.pid.to_string()).join("comm");
        let comm = std::fs::read_to_string(&comm_path).ok();
        if comm.as_deref().map(str::trim) != Some(config.process_name.as_str()) {
            result.message = format!(
                "目标 PID {} 不是预期进程 {}，已拒绝发送热重载信号",
                config.pid, config.process_name
            );
        } else if let Some(cfg_path) = &config.tuwunel_config
            && std::fs::read_to_string(cfg_path)
                .ok()
                .and_then(|t| toml::from_str::<toml::Value>(&t).ok())
                .is_none()
        {
            result.message = "Tuwunel 配置文件无法读取或 TOML 语法无效，已中止热重载".into();
        } else {
            #[cfg(unix)]
            {
                let rc = unsafe { libc::kill(config.pid as libc::pid_t, libc::SIGUSR1) };
                if rc == 0 {
                    result.ok = true;
                    result.message = format!(
                        "已向 {} (PID {}) 发送 SIGUSR1 热重载信号并刷新配置快照",
                        config.process_name, config.pid
                    );
                } else {
                    let err = std::io::Error::last_os_error();
                    result.message = format!("发送 SIGUSR1 热重载信号失败：{err}");
                }
            }
            #[cfg(not(unix))]
            {
                result.message = "当前平台不支持 POSIX SIGUSR1 信号热重载".into();
            }
        }
    }
    Some(result)
}
pub fn commit_reload_result(config: &ObserverConfig, result: &ReloadResult) {
    let (_, res_path) = control_paths(&config.output_file);
    if let Ok(encoded) = serde_json::to_vec(result) {
        let tmp = res_path.with_extension("tmp");
        if std::fs::write(&tmp, &encoded).is_ok() {
            let _ = std::fs::rename(&tmp, &res_path);
        }
    }
}
pub fn process_reload_request(config: &ObserverConfig) -> Option<ReloadResult> {
    let result = take_and_execute_reload(config)?;
    commit_reload_result(config, &result);
    Some(result)
}
fn fields(text: &str) -> BTreeMap<&str, u64> {
    text.lines()
        .filter_map(|l| {
            let (k, v) = l.split_once(':')?;
            Some((k, v.split_whitespace().next()?.parse().ok()?))
        })
        .collect()
}
fn rate(new: Option<u64>, old: Option<u64>, elapsed: f64) -> Option<f64> {
    Some(new?.checked_sub(old?)? as f64 / elapsed)
}
pub fn sample(
    config: &ObserverConfig,
    previous: Option<&Counters>,
    ticks_per_second: f64,
) -> std::result::Result<(Metrics, Counters, Vec<String>), String> {
    let path = config.proc_root.join(config.pid.to_string());
    let comm = std::fs::read_to_string(path.join("comm"))
        .map_err(|_| "无法读取目标进程；检查 PID 与共享进程命名空间".to_owned())?;
    if comm.trim() != config.process_name {
        return Err("目标 PID 的进程名称与配置不一致，未采集其他进程".into());
    }
    let status =
        std::fs::read_to_string(path.join("status")).map_err(|_| "进程状态不可读".to_owned())?;
    let status = fields(&status);
    let stat =
        std::fs::read_to_string(path.join("stat")).map_err(|_| "进程 CPU 状态不可读".to_owned())?;
    let stat = stat
        .rsplit_once(") ")
        .ok_or("进程 stat 格式无效")?
        .1
        .split_whitespace()
        .collect::<Vec<_>>();
    let number = |i: usize| {
        stat.get(i)
            .and_then(|v| v.parse::<u64>().ok())
            .ok_or("进程计数器格式无效")
    };
    let mut c = Counters {
        at: now(),
        start: number(19)?,
        ticks: number(11)? + number(12)?,
        ..Default::default()
    };
    let mut diagnostics = Vec::new();
    if let Ok(io) = std::fs::read_to_string(path.join("io")) {
        let io = fields(&io);
        c.read = io.get("read_bytes").copied();
        c.write = io.get("write_bytes").copied();
    } else {
        diagnostics.push("磁盘 I/O 不可读：采集进程需具有读取目标 /proc/PID/io 的权限".into());
    }
    if let Ok(net) = std::fs::read_to_string(path.join("net/dev")) {
        let mut rx = 0;
        let mut tx = 0;
        for l in net.lines() {
            if let Some((name, values)) = l.split_once(':') {
                if name.trim() == "lo" {
                    continue;
                }
                let v = values.split_whitespace().collect::<Vec<_>>();
                if let (Some(r), Some(t)) = (
                    v.first().and_then(|v| v.parse::<u64>().ok()),
                    v.get(8).and_then(|v| v.parse::<u64>().ok()),
                ) {
                    rx += r;
                    tx += t;
                }
            }
        }
        c.rx = Some(rx);
        c.tx = Some(tx);
    } else {
        diagnostics.push("目标网络命名空间统计不可读".into());
    }
    let tcp = ["net/tcp", "net/tcp6"]
        .iter()
        .map(|p| {
            std::fs::read_to_string(path.join(p)).ok().map(|v| {
                v.lines()
                    .skip(1)
                    .filter(|l| l.split_whitespace().nth(3) == Some("01"))
                    .count() as u64
            })
        })
        .collect::<Vec<_>>();
    let uptime_seconds = std::fs::read_to_string(config.proc_root.join("uptime"))
        .ok()
        .and_then(|s| s.split_whitespace().next()?.parse::<f64>().ok())
        .filter(|_| ticks_per_second > 0.)
        .map(|up| (up - (c.start as f64 / ticks_per_second)).max(0.) as u64);
    let open_fds = std::fs::read_dir(path.join("fd"))
        .ok()
        .map(|entries| entries.count() as u64);
    let max_fds = std::fs::read_to_string(path.join("limits"))
        .ok()
        .and_then(|text| {
            text.lines().find_map(|l| {
                l.strip_prefix("Max open files")?
                    .split_whitespace()
                    .next()?
                    .parse::<u64>()
                    .ok()
            })
        });
    let disk_dir = config
        .output_file
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let inbound_connections = sample_proc_inbound(&path);
    let mut active_http_requests = inbound_connections;
    let mut queued_http_requests = None;
    let mut max_http_requests = None;
    let mut http_requests_per_second = None;
    let mut http_avg_response_ms = None;
    let mut http_source = inbound_connections.map(|_| "proc_socket".to_owned());

    if let Some(stats_url) = config
        .haproxy_stats_url
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        match fetch_http_csv(stats_url, config.haproxy_stats_auth.as_deref())
            .and_then(|csv| parse_haproxy_csv(&csv, &config.haproxy_backends))
        {
            Ok(hp) => {
                active_http_requests = Some(hp.active);
                queued_http_requests = Some(hp.queued);
                max_http_requests = Some(hp.max);
                http_avg_response_ms = hp.avg_response_ms;
                http_source = Some("haproxy".to_owned());
                c.http_total = Some(hp.total_responses);
                http_requests_per_second = Some(hp.rate as f64);
            }
            Err(e) => {
                diagnostics.push(format!("HAProxy 并发指标回退至进程套接字：{e}"));
            }
        }
    }

    let mut m = Metrics {
        at: c.at,
        pid: config.pid,
        rss_bytes: status.get("VmRSS").map(|v| v * 1024),
        threads: status.get("Threads").copied(),
        tcp_connections: if tcp.iter().all(Option::is_some) {
            Some(tcp.iter().flatten().sum())
        } else {
            None
        },
        uptime_seconds,
        open_fds,
        max_fds,
        disk_available_bytes: fs2::available_space(disk_dir).ok(),
        disk_total_bytes: fs2::total_space(disk_dir).ok(),
        active_http_requests,
        queued_http_requests,
        max_http_requests,
        http_requests_per_second,
        http_avg_response_ms,
        inbound_connections,
        http_source,
        ..Default::default()
    };
    if let Some(p) = previous.filter(|p| p.start == c.start && p.at < c.at) {
        let seconds = (c.at - p.at) as f64 / 1000.;
        m.cpu_percent =
            rate(Some(c.ticks), Some(p.ticks), seconds).map(|v| v / ticks_per_second * 100.);
        m.read_bytes_per_second = rate(c.read, p.read, seconds);
        m.write_bytes_per_second = rate(c.write, p.write, seconds);
        m.received_bytes_per_second = rate(c.rx, p.rx, seconds);
        m.sent_bytes_per_second = rate(c.tx, p.tx, seconds);
        if let Some(delta_rps) = rate(c.http_total, p.http_total, seconds) {
            m.http_requests_per_second = Some(delta_rps);
        }
    }
    Ok((m, c, diagnostics))
}
pub fn registration_events(
    text: &str,
    server_name: &str,
    at: u64,
    truncated: bool,
) -> Registrations {
    let mut ips: BTreeMap<String, IpCount> = BTreeMap::new();
    let mut accounts: BTreeMap<String, Creation> = BTreeMap::new();
    let mut out = Registrations {
        available: true,
        truncated,
        ..Default::default()
    };
    for line in text.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            out.invalid_lines += 1;
            continue;
        };
        if v["method"] != "POST"
            || !matches!(
                v["path"].as_str(),
                Some("/_matrix/client/v3/register" | "/_matrix/client/r0/register")
            )
        {
            continue;
        }
        let Some(ip) = v["ip"]
            .as_str()
            .and_then(|s| s.parse::<std::net::IpAddr>().ok())
            .map(|v| v.to_string())
        else {
            out.invalid_lines += 1;
            continue;
        };
        let time = v["time"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|v| v.timestamp_millis().max(0) as u64);
        let Some(time) = time.filter(|t| *t <= at + 10000) else {
            out.invalid_lines += 1;
            continue;
        };
        out.since = Some(out.since.map_or(time, |old| old.min(time)));
        let status = v["status"]
            .as_u64()
            .or_else(|| v["status"].as_str().and_then(|s| s.parse().ok()))
            .unwrap_or(0);
        if matches!(status, 200 | 201) {
            if let Some(id) = v["user_id"].as_str().filter(|id| {
                crate::workspace::validate_id(id).is_ok()
                    && id.split_once(':').map(|v| v.1) == Some(server_name)
            }) {
                let row = Creation {
                    user_id: id.into(),
                    ip: ip.clone(),
                    at: time,
                };
                if accounts.get(id).is_none_or(|old| old.at > time) {
                    accounts.insert(id.into(), row);
                }
            }
        }
        if at.saturating_sub(time) > 86400 * 1000 {
            continue;
        }
        let row = ips.entry(ip.clone()).or_insert_with(|| IpCount {
            ip,
            ..Default::default()
        });
        row.last_seen = row.last_seen.max(time);
        match status {
            200 | 201 => row.success += 1,
            401 => row.challenges += 1,
            429 => row.limited += 1,
            400..=499 => row.refused += 1,
            500..=599 => row.server_errors += 1,
            _ => {}
        }
    }
    out.ips = ips.into_values().collect();
    out.ips
        .sort_by_key(|r| std::cmp::Reverse((r.refused + r.limited, r.last_seen)));
    if out.ips.len() > 2000 {
        out.truncated = true;
        out.ips.truncate(2000);
    }
    out.accounts = accounts.into_values().collect();
    out.accounts.sort_by_key(|r| std::cmp::Reverse(r.at));
    if out.accounts.len() > 10000 {
        out.truncated = true;
        out.accounts.truncate(10000);
    }
    out
}
pub fn read_registrations(path: &Path, server: &str) -> std::result::Result<Registrations, String> {
    let mut file = File::open(path).map_err(|_| "注册审计日志不可读".to_owned())?;
    let size = file.metadata().map_err(|_| "无法读取日志信息")?.len();
    let limit = 8 * 1024 * 1024;
    let truncated = size > limit;
    if truncated {
        file.seek(SeekFrom::Start(size - limit))
            .map_err(|_| "无法读取日志尾部")?;
    }
    let mut bytes = Vec::new();
    file.take(limit)
        .read_to_end(&mut bytes)
        .map_err(|_| "无法读取注册审计日志")?;
    let text = String::from_utf8_lossy(&bytes);
    let text = if truncated {
        text.split_once('\n').map_or("", |v| v.1)
    } else {
        &text
    };
    Ok(registration_events(text, server, now(), truncated))
}
pub fn collect(
    config: &ObserverConfig,
    previous: Option<&Counters>,
    history: &mut Vec<Metrics>,
    ticks: f64,
    last_reload: Option<&ReloadResult>,
) -> (Snapshot, Option<Counters>) {
    let mut s = Snapshot {
        schema: 1,
        homeserver: config.homeserver.clone(),
        server_name: config.server_name.clone(),
        generated_at: now(),
        metrics: None,
        history: Vec::new(),
        configuration: BTreeMap::new(),
        registrations: Registrations::default(),
        diagnostics: Vec::new(),
        reload_enabled: config.allow_reload,
        last_reload: last_reload.cloned(),
    };
    let counters = match sample(config, previous, ticks) {
        Ok((m, c, diag)) => {
            history.push(m.clone());
            if history.len() > 120 {
                history.remove(0);
            }
            s.metrics = Some(m);
            s.diagnostics.extend(diag);
            Some(c)
        }
        Err(e) => {
            s.diagnostics.push(e);
            history.clear();
            None
        }
    };
    s.history = history.clone();
    if let Some(p) = &config.tuwunel_config {
        match read_bounded(p, 2 * 1024 * 1024)
            .map_err(|_| "配置文件无法读取".to_owned())
            .and_then(|b| safe_configuration(&String::from_utf8_lossy(&b)))
        {
            Ok(v) => s.configuration = v,
            Err(e) => s.diagnostics.push(e),
        }
    }
    if let Some(p) = &config.registration_log {
        match read_registrations(p, &config.server_name) {
            Ok(v) => s.registrations = v,
            Err(e) => s.diagnostics.push(e),
        }
    }
    (s, counters)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn secrets_never_leave_the_collector() {
        let result=safe_configuration("[global]\nserver_name='test'\nregistration_token='secret'\npassword='secret'\n[global.runtime.stream]\nwidth_default=32\n[global.authentication]\nregistration_access_token='secret'\n").unwrap();
        assert_eq!(result["runtime.stream.width_default"], 32);
        assert_eq!(result.len(), 2);
        assert!(!serde_json::to_string(&result).unwrap().contains("secret"));
    }
    #[test]
    fn registration_challenges_are_not_failures_and_only_confirmed_ids_are_mapped() {
        let at = chrono::DateTime::parse_from_rfc3339("2026-11-17T12:00:00Z")
            .unwrap()
            .timestamp_millis() as u64;
        let mut events = Vec::new();
        for status in [401, 401, 403, 429, 500, 200] {
            events.push(json!({"time":"2026-11-17T11:59:00Z","ip":"192.0.2.1","method":"POST","path":"/_matrix/client/v3/register","status":status,"user_id":"@alice:test","password":"never-export"}).to_string());
        }
        events.push(json!({"time":"2026-11-17T11:59:00Z","ip":"192.0.2.2","method":"POST","path":"/_matrix/client/v3/login","status":200,"user_id":"@wrong:test"}).to_string());
        let result = registration_events(&events.join("\n"), "test", at, false);
        assert_eq!(result.ips.len(), 1);
        let ip = &result.ips[0];
        assert_eq!(
            (
                ip.success,
                ip.refused,
                ip.challenges,
                ip.limited,
                ip.server_errors
            ),
            (1, 1, 2, 1, 1)
        );
        assert_eq!(result.accounts.len(), 1);
        assert_eq!(result.accounts[0].ip, "192.0.2.1");
        assert!(
            !serde_json::to_string(&result)
                .unwrap()
                .contains("never-export")
        );
        let denied = registration_events(&events[..5].join("\n"), "test", at, false);
        assert!(denied.accounts.is_empty());
    }
    #[test]
    fn proc_sample_checks_identity_and_computes_rates_only_across_same_process() {
        let dir = tempfile::tempdir().unwrap();
        let proc = dir.path().join("123");
        std::fs::create_dir_all(proc.join("net")).unwrap();
        std::fs::write(proc.join("comm"), "tuwunel\n").unwrap();
        std::fs::write(proc.join("status"), "VmRSS:\t2048 kB\nThreads:\t8\n").unwrap();
        let mut stat = vec!["0"; 20];
        stat[0] = "S";
        stat[11] = "200";
        stat[12] = "100";
        stat[19] = "99";
        std::fs::write(
            proc.join("stat"),
            format!("123 (tuwunel) {}", stat.join(" ")),
        )
        .unwrap();
        std::fs::write(proc.join("io"), "read_bytes: 5000\nwrite_bytes: 1000\n").unwrap();
        std::fs::write(
            proc.join("net/dev"),
            "eth0: 2000 0 0 0 0 0 0 0 8000 0 0 0 0 0 0 0\nlo: 99999 0 0 0 0 0 0 0 99999\n",
        )
        .unwrap();
        std::fs::write(proc.join("net/tcp"), "header\n 0: a b 01\n 1: a b 0A\n").unwrap();
        std::fs::write(proc.join("net/tcp6"), "header\n").unwrap();
        let config = ObserverConfig {
            homeserver: "https://test".into(),
            server_name: "test".into(),
            pid: 123,
            proc_root: dir.path().into(),
            process_name: "tuwunel".into(),
            output_file: dir.path().join("out.json"),
            interval_seconds: 5,
            tuwunel_config: None,
            registration_log: None,
            allow_reload: false,
            haproxy_stats_url: None,
            haproxy_stats_auth: None,
            haproxy_backends: Vec::new(),
        };
        let (m, c, _) = sample(&config, None, 100.).unwrap();
        assert_eq!(m.rss_bytes, Some(2097152));
        assert_eq!(m.threads, Some(8));
        assert_eq!(m.tcp_connections, Some(1));
        assert_eq!(m.cpu_percent, None);
        assert_eq!(c.rx, Some(2000));
        let previous = Counters {
            at: now() - 1000,
            start: 99,
            ticks: 200,
            read: Some(4000),
            write: Some(900),
            rx: Some(1000),
            tx: Some(7000),
            http_total: None,
        };
        let (m, _, _) = sample(&config, Some(&previous), 100.).unwrap();
        assert!((m.cpu_percent.unwrap() - 100.).abs() < 3.);
        assert!(m.received_bytes_per_second.unwrap() > 950.);
        let previous = Counters {
            start: 98,
            ..previous
        };
        assert_eq!(
            sample(&config, Some(&previous), 100.)
                .unwrap()
                .0
                .cpu_percent,
            None
        );
        std::fs::write(proc.join("comm"), "another-process").unwrap();
        assert!(sample(&config, None, 100.).is_err());
    }
    #[test]
    fn parse_haproxy_csv_extracts_concurrency_and_rates() {
        let csv = "# pxname,svname,qcur,qmax,scur,smax,slim,stot,bin,bout,dreq,dresp,ereq,econ,eresp,wretr,wredis,status,weight,act,bck,chkfail,chkdown,lastchg,downtime,qlimit,pid,iid,sid,throttle,lbtot,tracked,type,rate,rate_lim,rate_max,check_status,check_code,check_duration,hrsp_1xx,hrsp_2xx,hrsp_3xx,hrsp_4xx,hrsp_5xx,hrsp_other,hanafail,req_rate,req_rate_max,req_tot,cli_abrt,srv_abrt,comp_in,comp_out,comp_byp,comp_rsp,lastsess,last_chk,last_agt,qtime,ctime,rtime,ttime\n\
bk_matrix_client,s1,0,0,2,10,12000,100,0,0,0,0,0,0,0,0,0,UP,1,1,0,0,0,10,0,,1,2,1,,0,,2,1,0,5,L4OK,,1,0,90,0,5,1,0,,0,0,0,0,0,0,0,0,0,0,,,0,0,20,20\n\
bk_matrix_client,BACKEND,1,2,4,37,12000,100,0,0,0,0,0,0,0,0,0,UP,1,1,0,0,0,10,0,,1,2,0,,0,,1,3,0,5,,,,0,37155,10,12241,244,0,,0,0,0,0,0,0,0,0,0,0,,,0,0,120,125\n\
bk_matrix_federation,BACKEND,0,0,2,8,2048,100,0,0,0,0,0,0,0,0,0,UP,1,1,0,0,0,10,0,,1,3,0,,0,,1,2,0,5,,,,0,63566,0,1311,72,0,,0,0,0,0,0,0,0,0,0,0,,,0,0,30,35\n\
bk_other,BACKEND,5,5,99,99,100,100,0,0,0,0,0,0,0,0,0,UP,1,1,0,0,0,10,0,,1,4,0,,0,,1,50,0,50,,,,0,999,0,0,0,0,,0,0,0,0,0,0,0,0,0,0,,,0,0,999,999\n";
        let stats = parse_haproxy_csv(
            csv,
            &["bk_matrix_client".into(), "bk_matrix_federation".into()],
        )
        .unwrap();
        assert_eq!(stats.active, 6);
        assert_eq!(stats.queued, 1);
        assert_eq!(stats.max, 45);
        assert_eq!(stats.rate, 5);
        assert_eq!(
            stats.total_responses,
            37155 + 10 + 12241 + 244 + 63566 + 1311 + 72
        );
        assert_eq!(stats.avg_response_ms, Some((120 * 4 + 30 * 2) / 6));
    }
    #[test]
    fn reload_request_rejects_invalid_toml_before_signaling() {
        let dir = tempfile::tempdir().unwrap();
        let proc = dir.path().join("123");
        std::fs::create_dir_all(&proc).unwrap();
        std::fs::write(proc.join("comm"), "tuwunel\n").unwrap();
        let bad_toml = dir.path().join("tuwunel.toml");
        std::fs::write(&bad_toml, "[global\nbroken =").unwrap();
        let out_file = dir.path().join("server.json");
        let config = ObserverConfig {
            homeserver: "https://test".into(),
            server_name: "test".into(),
            pid: 123,
            proc_root: dir.path().into(),
            process_name: "tuwunel".into(),
            output_file: out_file.clone(),
            interval_seconds: 5,
            tuwunel_config: Some(bad_toml),
            registration_log: None,
            allow_reload: true,
            haproxy_stats_url: None,
            haproxy_stats_auth: None,
            haproxy_backends: Vec::new(),
        };
        let (req_path, res_path) = control_paths(&out_file);
        let req = ReloadRequest {
            id: "abc".into(),
            homeserver: "https://test".into(),
            server_name: "test".into(),
            actor: "@admin:test".into(),
            requested_at: now(),
        };
        std::fs::write(&req_path, serde_json::to_vec(&req).unwrap()).unwrap();
        let res = process_reload_request(&config).unwrap();
        assert!(!res.ok);
        assert!(res.message.contains("TOML"));
        assert!(res_path.exists());
        assert!(!req_path.exists());
    }
}
