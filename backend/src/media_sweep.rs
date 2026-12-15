//! Background manual sweeps for local media (`/media/delete`) and remote media
//! cache (`/purge_media_cache`) triggered from the Media Tools page.
use crate::{
    app::{AppState, Payload, auth},
    error::{AppError, Result},
    policy::format_size_bytes,
    store::{self, now},
};
use axum::{
    Json,
    extract::State,
    http::{HeaderMap, StatusCode},
};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use tokio::sync::OwnedMutexGuard;

const MAX_SIZE_BYTES: u64 = 9_007_199_254_740_991;

fn default_true() -> bool {
    true
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SweepKind {
    Local,
    Remote,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SweepRequest {
    pub kind: SweepKind,
    pub before_ts: u64,
    #[serde(default)]
    pub size_gt: u64,
    #[serde(default = "default_true")]
    pub keep_profiles: bool,
    #[serde(default)]
    pub confirm: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SweepRuntime {
    pub started_at: u64,
    pub kind: SweepKind,
    pub stage: String,
    pub before_ts: u64,
    pub size_gt: u64,
    pub keep_profiles: bool,
}

pub fn snapshot_value(
    running: bool,
    runtime: Option<&SweepRuntime>,
    history: &[Value],
    sweep_timeout_seconds: u64,
) -> Value {
    let last_result = history.first().cloned();
    let mut out = json!({
        "running": running,
        "sweepTimeoutSeconds": sweep_timeout_seconds,
        "lastResult": last_result,
        "history": history,
    });
    if running && let Some(rt) = runtime {
        let obj = out.as_object_mut().unwrap();
        obj.insert("runningSince".into(), json!(rt.started_at));
        obj.insert("kind".into(), json!(rt.kind));
        obj.insert("stage".into(), json!(rt.stage));
        obj.insert("beforeTs".into(), json!(rt.before_ts));
        obj.insert("sizeGt".into(), json!(rt.size_gt));
        obj.insert("keepProfiles".into(), json!(rt.keep_profiles));
    }
    out
}

pub async fn status(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, false).await?;
    let origin = s.matrix.origin;
    let mutex = state.media_sweep_lock(&origin).await;
    let running = mutex.try_lock().is_err();
    let runtime = state.media_sweep_runtime.lock().await.get(&origin).cloned();
    let history = state
        .media_sweep_history
        .lock()
        .await
        .get(&origin)
        .cloned()
        .unwrap_or_default();
    Ok(Json(snapshot_value(
        running,
        runtime.as_ref(),
        &history,
        state.config.limits.sweep_timeout_seconds,
    )))
}

pub async fn start(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<SweepRequest>,
) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, true).await?;
    if !input.confirm {
        return Err(AppError::new(400, "手动媒体清理需要明确确认"));
    }
    state.config.s3.check_sweep(
        &s.matrix.origin,
        input.keep_profiles,
        input.kind == SweepKind::Remote,
    )?;
    if input.before_ts < 1 || input.before_ts > now().saturating_add(86_400_000) {
        return Err(AppError::new(
            400,
            "截止时间无效，请选择早于当前时间的有效日期",
        ));
    }
    if input.size_gt > MAX_SIZE_BYTES {
        return Err(AppError::new(400, "最小文件大小超出有效范围"));
    }
    let origin = s.matrix.origin.clone();
    let mutex = state.media_sweep_lock(&origin).await;
    let guard = mutex
        .try_lock_owned()
        .map_err(|_| AppError::new(409, "已有手动媒体清理任务正在后台运行"))?;

    let started = now();
    let stage = match input.kind {
        SweepKind::Local => format!(
            "正在后台清理本服上传的各存储副本（{} · {}）…",
            format_size_bytes(input.size_gt),
            if input.keep_profiles {
                "保留头像"
            } else {
                "含头像"
            }
        ),
        SweepKind::Remote => "正在后台清理联邦缓存（对象存储扫描可能耗时数分钟）…".into(),
    };
    let runtime = SweepRuntime {
        started_at: started,
        kind: input.kind,
        stage,
        before_ts: input.before_ts,
        size_gt: input.size_gt,
        keep_profiles: input.keep_profiles,
    };
    state
        .media_sweep_runtime
        .lock()
        .await
        .insert(origin.clone(), runtime.clone());
    let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
    state
        .media_sweep_cancel
        .lock()
        .await
        .insert(origin.clone(), cancel_tx);

    let history = state
        .media_sweep_history
        .lock()
        .await
        .get(&origin)
        .cloned()
        .unwrap_or_default();
    let response = snapshot_value(
        true,
        Some(&runtime),
        &history,
        state.config.limits.sweep_timeout_seconds,
    );

    let matrix = s.matrix.clone();
    let token = s.token.clone();
    let actor = s.user_id.clone();
    tokio::spawn(async move {
        execute(
            state, origin, matrix, token, actor, runtime, guard, cancel_rx,
        )
        .await;
    });
    Ok(Json(response))
}

#[allow(clippy::too_many_arguments)]
async fn execute(
    state: AppState,
    origin: String,
    matrix: crate::matrix::Matrix,
    token: String,
    actor: String,
    runtime: SweepRuntime,
    _guard: OwnedMutexGuard<()>,
    mut cancel_rx: tokio::sync::watch::Receiver<bool>,
) {
    let sweep_timeout = Some(state.config.limits.sweep_timeout_seconds);
    let path = match runtime.kind {
        SweepKind::Local => format!(
            "/_synapse/admin/v1/media/delete?before_ts={}&size_gt={}&keep_profiles={}",
            runtime.before_ts, runtime.size_gt, runtime.keep_profiles
        ),
        SweepKind::Remote => format!(
            "/_synapse/admin/v1/purge_media_cache?before_ts={}",
            runtime.before_ts
        ),
    };
    let empty_body = json!({});
    let mut canceled = false;
    let res = tokio::select! {
        r = matrix.request_with_timeout(&token, Method::POST, &path, Some(&empty_body), sweep_timeout) => r,
        _ = async {
            while !*cancel_rx.borrow() {
                if cancel_rx.changed().await.is_err() {
                    std::future::pending::<()>().await;
                }
            }
        } => {
            canceled = true;
            Err(AppError::new(409, "已手动停止本次媒体清理任务"))
        }
    };
    state.media_sweep_cancel.lock().await.remove(&origin);
    state.media_sweep_runtime.lock().await.remove(&origin);

    let duration_ms = now().saturating_sub(runtime.started_at);
    let action_label = match runtime.kind {
        SweepKind::Local => "手动清理本服上传（后台）",
        SweepKind::Remote => "手动清理联邦缓存（后台）",
    };
    let (ok, mut entry, audit_detail) = match res {
        Ok(data) => {
            let deleted = match runtime.kind {
                SweepKind::Local => data.get("total").and_then(Value::as_u64).unwrap_or(0),
                SweepKind::Remote => data.get("deleted").and_then(Value::as_u64).unwrap_or(0),
            };
            let deleted_media: Vec<String> = data
                .get("deleted_media")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .take(50)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            let detail = match runtime.kind {
                SweepKind::Local => format!(
                    "删除 {deleted} 个本服上传（{} · 耗时 {:.1}s）",
                    format_size_bytes(runtime.size_gt),
                    duration_ms as f64 / 1000.0
                ),
                SweepKind::Remote => format!(
                    "删除 {deleted} 个联邦缓存文件（耗时 {:.1}s）",
                    duration_ms as f64 / 1000.0
                ),
            };
            (
                true,
                json!({
                    "ok": true,
                    "canceled": false,
                    "at": runtime.started_at,
                    "kind": runtime.kind,
                    "beforeTs": runtime.before_ts,
                    "sizeGt": runtime.size_gt,
                    "keepProfiles": runtime.keep_profiles,
                    "deleted": deleted,
                    "deletedMedia": deleted_media,
                    "durationMs": duration_ms,
                    "raw": data,
                }),
                detail,
            )
        }
        Err(e) => {
            let is_timeout = !canceled
                && (e.status == StatusCode::GATEWAY_TIMEOUT
                    || e.status == StatusCode::REQUEST_TIMEOUT
                    || e.message.to_lowercase().contains("timed out"));
            let error_msg = if is_timeout && !e.message.contains("sweep_timeout") {
                format!(
                    "{}（提示：对象存储扫描耗时较长，请确认反向代理与 Tuwunel request_timeout 足够宽裕）",
                    e.message
                )
            } else {
                e.message
            };
            let detail = format!("{}（耗时 {:.1}s）", error_msg, duration_ms as f64 / 1000.0);
            (
                false,
                json!({
                    "ok": false,
                    "canceled": canceled,
                    "at": runtime.started_at,
                    "kind": runtime.kind,
                    "beforeTs": runtime.before_ts,
                    "sizeGt": runtime.size_gt,
                    "keepProfiles": runtime.keep_profiles,
                    "deleted": 0,
                    "durationMs": duration_ms,
                    "error": error_msg,
                }),
                detail,
            )
        }
    };
    let scope = match runtime.kind {
        SweepKind::Local => state.config.s3.upload_scope(&origin),
        SweepKind::Remote => "联邦缓存",
    };
    entry["storageScope"] = json!(scope);
    let audit_detail = format!("{scope} · {audit_detail}");
    {
        let mut hist_map = state.media_sweep_history.lock().await;
        let list = hist_map.entry(origin.clone()).or_default();
        list.insert(0, entry);
        list.truncate(10);
    }
    let _ = store::access(&state.store, true, move |s| {
        s.audit_detail(
            &origin,
            &actor,
            action_label,
            &origin,
            if ok { "success" } else { "failed" },
            &audit_detail,
        );
        Ok(())
    })
    .await;
}

pub async fn cancel(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, true).await?;
    let origin = s.matrix.origin.clone();
    let tx = state.media_sweep_cancel.lock().await.get(&origin).cloned();
    let Some(tx) = tx else {
        return Err(AppError::new(409, "当前没有正在运行的手动媒体清理任务"));
    };
    let _ = tx.send(true);
    let actor = s.user_id.clone();
    store::access(&state.store, true, move |s| {
        s.audit_detail(
            &origin,
            &actor,
            "停止手动媒体清理",
            &origin,
            "success",
            "已发出中止信号，正在释放任务锁",
        );
        Ok(())
    })
    .await?;
    Ok(Json(json!({"ok": true})))
}

pub async fn overview_snapshot(state: &AppState, origin: &str) -> (bool, Value) {
    let mutex = state.media_sweep_lock(origin).await;
    let running = mutex.try_lock().is_err();
    let runtime = state.media_sweep_runtime.lock().await.get(origin).cloned();
    let history = state
        .media_sweep_history
        .lock()
        .await
        .get(origin)
        .cloned()
        .unwrap_or_default();
    let val = snapshot_value(
        running,
        runtime.as_ref(),
        &history,
        state.config.limits.sweep_timeout_seconds,
    );
    (running, val)
}

#[allow(dead_code)]
pub type SweepHistoryMap = HashMap<String, Vec<Value>>;
