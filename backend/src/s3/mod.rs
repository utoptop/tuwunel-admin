mod client;
mod inventory;
pub use inventory::users;

use crate::{
    app::{AppState, Payload, Session, auth},
    error::{AppError, Result},
    matrix::normalize,
    store::{self, now},
};
use axum::{Json, extract::State, http::HeaderMap};
use client::S3;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    time::Duration,
};
use tokio::sync::{Mutex, Semaphore};

fn bad_xml() -> AppError {
    AppError::new(502, "S3 对象清单 XML 不完整、超限或格式不受支持")
}
fn xml(text: &str) -> Result<roxmltree::Document<'_>> {
    roxmltree::Document::parse_with_options(
        text,
        roxmltree::ParsingOptions {
            nodes_limit: 150000,
            ..Default::default()
        },
    )
    .map_err(|_| bad_xml())
}

#[derive(Default, Clone, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Sources {
    pub buckets: Vec<Bucket>,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Bucket {
    id: String,
    homeserver: String,
    server_name: String,
    bucket: String,
    endpoint: String,
    pub credentials_file: PathBuf,
    #[serde(default)]
    prefix: String,
    #[serde(default = "auto")]
    region: String,
    #[serde(default)]
    use_vhost_request: bool,
    // Legacy 1.7.6 settings are accepted for upgrades. Neither enables requests.
    #[serde(default, rename = "allow_lifecycle")]
    _allow_lifecycle: bool,
    #[serde(default, rename = "allow_bucket_root")]
    _allow_bucket_root: bool,
    #[serde(default)]
    local_media_dir: Option<PathBuf>,
    #[serde(default = "interval")]
    refresh_minutes: u64,
    #[serde(default)]
    budget: Budget,
}
fn auto() -> String {
    "auto".into()
}
fn interval() -> u64 {
    15
}
fn warning() -> u8 {
    80
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Budget {
    #[serde(default)]
    limit_gib: u64,
    #[serde(default = "warning")]
    warn_percent: u8,
}
impl Default for Budget {
    fn default() -> Self {
        Self {
            limit_gib: 0,
            warn_percent: warning(),
        }
    }
}
impl Budget {
    fn valid(&self) -> bool {
        (1..=100).contains(&self.warn_percent) && self.limit_gib <= 8_388_607
    }
}
impl Sources {
    pub fn validate(&mut self) -> Result<()> {
        let mut ids = HashSet::new();
        for b in &mut self.buckets {
            b.homeserver = normalize(&b.homeserver)?;
            b.endpoint = normalize(&b.endpoint)?;
            let valid_id = |s: &str| {
                (1..=64).contains(&s.len())
                    && s.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
            };
            if !valid_id(&b.id)
                || !ids.insert(b.id.clone())
                || !valid_id(&b.region)
                || b.server_name.trim().is_empty()
                || b.credentials_file.as_os_str().is_empty()
                || !(3..=63).contains(&b.bucket.len())
                || !b
                    .bucket
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b".-".contains(&c))
                || b.bucket.contains("..")
                || b.bucket.starts_with(['.', '-'])
                || b.bucket.ends_with(['.', '-'])
                || !(1..=10080).contains(&b.refresh_minutes)
                || !b.budget.valid()
                || (b.endpoint.starts_with("http://")
                    && !matches!(
                        url::Url::parse(&b.endpoint)
                            .ok()
                            .and_then(|u| u.host_str().map(str::to_owned))
                            .as_deref(),
                        Some("127.0.0.1" | "localhost" | "[::1]")
                    ))
                || b.prefix.starts_with('/')
                || b.prefix.len() > 1023
                || b.prefix.chars().any(char::is_control)
                || b.prefix.contains("//")
                || b.prefix.split('/').any(|s| matches!(s, "." | ".."))
                || b.local_media_dir.as_ref().is_some_and(|p| !p.is_absolute())
            {
                return Err(AppError::new(
                    500,
                    "S3 配置无效，请检查 ID、HTTPS 端点、目录、容量和刷新间隔",
                ));
            }
            if !b.prefix.is_empty() && !b.prefix.ends_with('/') {
                b.prefix.push('/');
            }
        }
        Ok(())
    }
    pub fn protected(&self, origin: &str) -> bool {
        self.buckets.iter().any(|b| b.homeserver == origin)
    }
    pub fn upload_scope(&self, origin: &str) -> &'static str {
        if self.protected(origin) {
            "本服上传 · 磁盘和 S3 匹配副本"
        } else {
            "本服上传 · 所有已配置存储"
        }
    }
    pub fn check_sweep(&self, origin: &str, keep_profiles: bool, remote: bool) -> Result<()> {
        if self.protected(origin) && (!keep_profiles || remote) {
            return Err(AppError::new(
                409,
                "已接入 S3，必须保留用户和房间头像。联邦缓存清理无法排除头像，已阻止执行。请更新并保存策略",
            ));
        }
        Ok(())
    }
}
impl Bucket {
    fn matches(&self, s: &Session) -> bool {
        self.homeserver == s.matrix.origin
            && s.user_id
                .split_once(':')
                .is_some_and(|(_, server)| server == self.server_name)
    }
    fn key(&self) -> String {
        format!(
            "{}\0{}\0{}\0{}\0{}\0{}",
            self.homeserver, self.server_name, self.id, self.endpoint, self.bucket, self.prefix
        )
    }
    fn target(&self) -> String {
        format!("s3://{}/{}", self.bucket, self.prefix)
    }
}
fn lookup<'a>(state: &'a AppState, s: &Session, id: &str) -> Result<&'a Bucket> {
    state
        .config
        .s3
        .buckets
        .iter()
        .find(|b| b.id == id && b.matches(s))
        .ok_or_else(|| AppError::new(404, "未找到此服务器的存储桶"))
}

#[derive(Clone, Serialize)]
struct Usage {
    #[serde(skip)]
    index: std::sync::Arc<inventory::Index>,
    count: u64,
    bytes: u64,
    at: u64,
}
#[derive(Default, Clone)]
struct Report {
    running: bool,
    finished: u64,
    usage: Option<Usage>,
    usage_error: Option<String>,
    disk: Option<Usage>,
    disk_error: Option<String>,
}
pub struct Monitor {
    reports: Mutex<HashMap<String, Report>>,
    lookups: Semaphore,
    scans: Semaphore,
}
impl Default for Monitor {
    fn default() -> Self {
        Self {
            reports: Mutex::default(),
            lookups: Semaphore::new(3),
            scans: Semaphore::new(2),
        }
    }
}

pub async fn list(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, false).await?;
    Ok(Json(json!({"buckets":snapshot(&state,&s).await?})))
}
pub async fn snapshot(state: &AppState, s: &Session) -> Result<Vec<Value>> {
    let buckets: Vec<_> = state
        .config
        .s3
        .buckets
        .iter()
        .filter(|b| b.matches(s))
        .collect();
    if buckets.is_empty() {
        return Ok(Vec::new());
    }
    let limits = store::access(&state.store, false, |s| Ok(s.data.s3_limits.clone())).await?;
    let reports = state.s3.reports.lock().await;
    let mut data = Vec::with_capacity(buckets.len());
    for b in buckets {
        let report = reports.get(&b.id).cloned().unwrap_or_default();
        let budget = limits.get(&b.key()).unwrap_or(&b.budget);
        let limit = budget.limit_gib << 30;
        let level = match &report.usage {
            Some(u) if limit > 0 && u.bytes >= limit => "over",
            Some(u)
                if limit > 0
                    && u.bytes as u128 * 100 >= limit as u128 * budget.warn_percent as u128 =>
            {
                "warning"
            }
            Some(_) => "ok",
            None => "unknown",
        };
        data.push(json!({
            "id": b.id, "target": b.target(), "prefix": b.prefix, "bucket": b.bucket,
            "running": report.running,
            "usage": report.usage, "usageError": report.usage_error,
            "disk": report.disk, "diskError": report.disk_error, "diskConfigured": b.local_media_dir.is_some(),
            "finished": report.finished,
            "level": level, "limitGiB": budget.limit_gib, "warnPercent": budget.warn_percent,
            "interval": if state.config.scheduler.enabled {b.refresh_minutes} else {0}
        }));
    }
    Ok(data)
}
enum Trigger {
    Manual,
    Visible,
    Background,
}
async fn scan(state: AppState, b: Bucket, trigger: Trigger) -> Result<bool> {
    {
        let mut reports = state.s3.reports.lock().await;
        let report = reports.entry(b.id.clone()).or_default();
        if report.running {
            return Ok(true);
        }
        let delay = match trigger {
            Trigger::Manual => 30_000,
            Trigger::Visible => 60_000,
            Trigger::Background => b.refresh_minutes * 60_000,
        };
        if now().saturating_sub(report.finished) < delay {
            if matches!(trigger, Trigger::Manual) {
                return Err(AppError::new(429, "已更新，请稍后再刷新"));
            }
            return Ok(false);
        }
        report.running = true;
    }
    tokio::spawn(async move {
        let _permit = state
            .s3
            .scans
            .acquire()
            .await
            .expect("monitor remains open");
        let (usage, disk) = tokio::join!(
            async {
                let s3 = S3::new(&b).await?;
                tokio::time::timeout(Duration::from_secs(1800), s3.usage())
                    .await
                    .unwrap_or_else(|_| Err(AppError::new(504, "清单读取超时，已丢弃不完整统计")))
            },
            inventory::disk(b.local_media_dir.clone())
        );
        let mut reports = state.s3.reports.lock().await;
        let report = reports.entry(b.id.clone()).or_default();
        report.running = false;
        if report.finished == 0
            || usage.is_err() != report.usage_error.is_some()
            || disk.is_err() != report.disk_error.is_some()
        {
            eprintln!(
                "存储统计 {} · S3 对象数 {} · 磁盘文件数 {} · 清单异常 {}",
                b.id,
                usage
                    .as_ref()
                    .ok()
                    .map(|v| v.count.to_string())
                    .unwrap_or_else(|| "—".into()),
                disk.as_ref()
                    .ok()
                    .and_then(|u| u.as_ref())
                    .map(|v| v.count.to_string())
                    .unwrap_or_else(|| "—".into()),
                usage.is_err() || disk.is_err()
            );
        }
        report.usage_error = usage.as_ref().err().map(ToString::to_string);
        if let Ok(usage) = usage {
            report.usage = Some(usage);
        }
        report.disk_error = disk.as_ref().err().map(ToString::to_string);
        if let Ok(local) = disk {
            report.disk = local;
        }
        report.finished = now();
    });
    Ok(true)
}
pub fn start(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            for bucket in &state.config.s3.buckets {
                let _ = scan(state.clone(), bucket.clone(), Trigger::Background).await;
            }
            tokio::time::sleep(Duration::from_secs(10)).await;
        }
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Target {
    id: String,
    #[serde(default)]
    automatic: bool,
}
pub async fn refresh(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(target): Payload<Target>,
) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, true).await?;
    let b = lookup(&state, &s, &target.id)?;
    let running = scan(
        state.clone(),
        b.clone(),
        if target.automatic {
            Trigger::Visible
        } else {
            Trigger::Manual
        },
    )
    .await?;
    Ok(Json(json!({"running":running})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Limit {
    id: String,
    #[serde(rename = "limitGiB")]
    limit_gib: u64,
    warn_percent: u8,
}
pub async fn budget(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<Limit>,
) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, true).await?;
    let b = lookup(&state, &s, &input.id)?;
    let limit = Budget {
        limit_gib: input.limit_gib,
        warn_percent: input.warn_percent,
    };
    if !limit.valid() {
        return Err(AppError::new(
            400,
            "容量须在 0–8388607 GiB，告警阈值须在 1–100%",
        ));
    }
    let (key, target) = (b.key(), b.target());
    store::access(&state.store, true, move |store| {
        store.audit_detail(
            &s.matrix.origin,
            &s.user_id,
            "调整 S3 容量告警",
            &target,
            "success",
            &format!("{} GiB / {}%", limit.limit_gib, limit.warn_percent),
        );
        store.data.s3_limits.insert(key, limit);
        Ok(())
    })
    .await?;
    Ok(Json(json!({"ok":true})))
}
