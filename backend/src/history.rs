//! Scheduled & on-demand room message history retention using Tuwunel's
//! `POST /_synapse/admin/v1/purge_history/{room_id}` endpoint.
use crate::{
    app::AppState,
    catalog::encode,
    error::{AppError, Result},
    matrix::Matrix,
    policy::{Policy, RuntimeStatus, credential_summary, resolve_background_auth},
    store::{self, now},
};
use axum::http::StatusCode;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};
use tokio::sync::OwnedMutexGuard;

const MAX_EXPLICIT_ROOMS: usize = 500;
const MAX_SERVER_ROOMS: usize = 50_000;
const MAX_RECORDED_ERRORS: usize = 40;

fn default_true() -> bool {
    true
}
fn default_scope() -> RoomScope {
    RoomScope::All
}
fn default_retention_days() -> u64 {
    90
}
fn default_interval_hours() -> u64 {
    24
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RoomScope {
    All,
    Include,
    Exclude,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySettings {
    pub enabled: bool,
    #[serde(default = "default_retention_days")]
    pub retention_days: u64,
    #[serde(default = "default_interval_hours")]
    pub interval_hours: u64,
    #[serde(default = "default_scope")]
    pub scope: RoomScope,
    #[serde(default)]
    pub rooms: Vec<String>,
    #[serde(default = "default_true")]
    pub delete_local_events: bool,
}

impl Default for HistorySettings {
    fn default() -> Self {
        Self {
            enabled: false,
            retention_days: 90,
            interval_hours: 24,
            scope: RoomScope::All,
            rooms: Vec::new(),
            delete_local_events: true,
        }
    }
}

pub fn valid_room_id(id: &str) -> bool {
    if !id.starts_with('!') || id.len() < 2 || id.len() > 255 {
        return false;
    }
    if id
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\' | '?' | '#' | '%'))
    {
        return false;
    }
    let body = &id[1..];
    // Support both Matrix v1–v11 (`!opaque:server`) and Matrix v12+ (`!opaque`, MSC4291).
    match body.split_once(':') {
        Some((local, server)) => !local.is_empty() && !server.is_empty(),
        None => !body.is_empty(),
    }
}

impl HistorySettings {
    pub fn normalize_and_validate(&mut self) -> Result<()> {
        let max_days = now() / 86_400_000 - 1;
        if self.retention_days == 0
            || self.retention_days > max_days
            || !(1..=8760).contains(&self.interval_hours)
        {
            return Err(AppError::new(
                400,
                "消息保留策略参数超出范围：保留天数必须为正且截止时间晚于 1970 年，执行间隔为 1–8760 小时",
            ));
        }
        let mut seen = HashSet::new();
        let mut clean = Vec::with_capacity(self.rooms.len());
        for raw in &self.rooms {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                continue;
            }
            if !valid_room_id(trimmed) {
                return Err(AppError::new(
                    400,
                    format!(
                        "房间 ID 格式无效（支持新版 v12 格式 !id 或传统格式 !id:server）：{trimmed}"
                    ),
                ));
            }
            if seen.insert(trimmed.to_owned()) {
                clean.push(trimmed.to_owned());
            }
        }
        if clean.len() > MAX_EXPLICIT_ROOMS {
            return Err(AppError::new(
                400,
                format!("显式房间列表最多支持 {MAX_EXPLICIT_ROOMS} 个房间"),
            ));
        }
        if self.scope == RoomScope::Include && clean.is_empty() {
            return Err(AppError::new(
                400,
                "选择「仅指定房间」时，请至少添加一个目标房间 ID",
            ));
        }
        self.rooms = clean;
        Ok(())
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPolicy {
    #[serde(flatten)]
    pub settings: HistorySettings,
    pub homeserver: String,
    #[serde(default)]
    pub owner: Option<String>,
    #[serde(default)]
    pub next_run: u64,
    #[serde(default)]
    pub last_run: Option<u64>,
    #[serde(default)]
    pub last_result: Option<Value>,
    #[serde(default)]
    pub history: Vec<Value>,
}

pub fn public(
    history_policy: Option<&HistoryPolicy>,
    media_policy: Option<&Policy>,
    running: bool,
    runtime: Option<&RuntimeStatus>,
    sweep_timeout_seconds: u64,
) -> Value {
    let mut value = history_policy
        .map(|p| serde_json::to_value(p).unwrap())
        .unwrap_or_else(|| serde_json::to_value(HistorySettings::default()).unwrap());
    let object = value.as_object_mut().unwrap();
    let (has_credential, cred_type, cred_owner) = credential_summary(media_policy);
    object.insert("hasCredential".into(), json!(has_credential));
    object.insert("credentialType".into(), json!(cred_type));
    if object.get("owner").is_none_or(Value::is_null)
        && let Some(owner) = cred_owner
    {
        object.insert("owner".into(), json!(owner));
    }
    object.insert("running".into(), json!(running));
    object.insert("sweepTimeoutSeconds".into(), json!(sweep_timeout_seconds));
    if running && let Some(rt) = runtime {
        object.insert("runningSince".into(), json!(rt.started_at));
        object.insert("stage".into(), json!(rt.stage));
        object.insert("liveCounts".into(), rt.counts.clone());
    }
    value
}

async fn set_stage(state: &AppState, origin: &str, stage: &str, counts: &Value) {
    let mut map = state.history_runtime.lock().await;
    if let Some(rt) = map.get_mut(origin) {
        rt.stage = stage.to_owned();
        rt.counts = counts.clone();
    }
}

async fn prepare(
    state: &AppState,
    origin: &str,
    force: bool,
) -> Result<Option<(OwnedMutexGuard<()>, HistoryPolicy, Option<Policy>)>> {
    let mutex = state.history_lock(origin).await;
    let guard = mutex
        .try_lock_owned()
        .map_err(|_| AppError::new(409, "消息历史清理正在后台执行或策略正在保存"))?;
    let key = origin.to_owned();
    let (policy, media_policy) = store::access(&state.store, false, move |s| {
        Ok((
            s.data.history_policies.get(&key).cloned(),
            s.data.policies.get(&key).cloned(),
        ))
    })
    .await?;
    let Some(policy) = policy else {
        return if force {
            Err(AppError::new(400, "请先保存消息历史保留策略"))
        } else {
            Ok(None)
        };
    };
    if !force && (!policy.settings.enabled || now() < policy.next_run) {
        return Ok(None);
    }
    Ok(Some((guard, policy, media_policy)))
}

async fn list_all_rooms(
    matrix: &Matrix,
    token: &str,
    timeout: Option<u64>,
) -> Result<Vec<(String, Option<String>)>> {
    let mut rooms = Vec::new();
    let mut from: Option<String> = None;
    let mut seen_batches = HashSet::new();
    loop {
        let path = match &from {
            Some(batch) => format!("/_synapse/admin/v1/rooms?from={}&limit=100", encode(batch)),
            None => "/_synapse/admin/v1/rooms?limit=100".to_owned(),
        };
        let page = matrix
            .request_with_timeout(token, Method::GET, &path, None, timeout)
            .await?;
        let chunk = page
            .get("rooms")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if chunk.is_empty() {
            break;
        }
        for row in chunk {
            if let Some(id) = row.get("room_id").and_then(Value::as_str)
                && valid_room_id(id)
            {
                let name = row
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned);
                rooms.push((id.to_owned(), name));
                if rooms.len() >= MAX_SERVER_ROOMS {
                    return Ok(rooms);
                }
            }
        }
        let next = page.get("next_batch").and_then(|v| {
            v.as_str()
                .map(str::to_owned)
                .or_else(|| v.as_u64().map(|n| n.to_string()))
        });
        let Some(next) = next.filter(|s| !s.is_empty()) else {
            break;
        };
        if !seen_batches.insert(next.clone()) {
            break;
        }
        from = Some(next);
    }
    Ok(rooms)
}

pub fn select_target_rooms(
    scope: &RoomScope,
    configured_rooms: &[String],
    server_rooms: Vec<String>,
) -> (Vec<String>, usize) {
    match scope {
        RoomScope::Include => (configured_rooms.to_vec(), 0),
        RoomScope::All => (server_rooms, 0),
        RoomScope::Exclude => {
            let excluded: HashSet<&str> = configured_rooms.iter().map(String::as_str).collect();
            let mut targets = Vec::with_capacity(server_rooms.len());
            let mut excluded_count = 0usize;
            for room in server_rooms {
                if excluded.contains(room.as_str()) {
                    excluded_count += 1;
                } else {
                    targets.push(room);
                }
            }
            (targets, excluded_count)
        }
    }
}

async fn fetch_room_purged_count(
    matrix: &Matrix,
    token: &str,
    room_id: &str,
    purge_id: &str,
    timeout: Option<u64>,
) -> Option<u64> {
    let path = format!(
        "/_synapse/admin/v1/scheduled_tasks?action_name=purge_history&resource_id={}",
        encode(room_id)
    );
    let resp = matrix
        .request_with_timeout(token, Method::GET, &path, None, timeout)
        .await
        .ok()?;
    let tasks = resp.get("scheduled_tasks").and_then(Value::as_array)?;
    for task in tasks {
        if task.get("id").and_then(Value::as_str) == Some(purge_id)
            && let Some(purged) = task
                .get("result")
                .and_then(|r| r.get("purged"))
                .and_then(Value::as_u64)
        {
            return Some(purged);
        }
    }
    None
}

async fn execute(
    state: AppState,
    origin: String,
    mut policy: HistoryPolicy,
    _guard: OwnedMutexGuard<()>,
    fallback_token: Option<(String, String)>,
) -> Result<Value> {
    let started = now();
    let mut counts = json!({
        "totalRooms": 0,
        "processed": 0,
        "percent": 0,
        "purgedRooms": 0,
        "purgedEvents": 0,
        "eventsCountKnown": false,
        "skippedRooms": 0,
        "excludedRooms": 0,
        "failedRooms": 0,
    });
    let mut errors: Vec<Value> = Vec::new();
    let mut room_details: Vec<Value> = Vec::new();
    let mut live_items: Vec<Value> = Vec::new();
    let mut credential_type: &'static str = "none";
    let mut actor_name = policy.owner.clone().unwrap_or_else(|| "scheduler".into());
    state.history_runtime.lock().await.insert(
        origin.clone(),
        RuntimeStatus {
            started_at: started,
            stage: "正在校验清理凭据…".into(),
            counts: json!({
                "totalRooms": 0,
                "processed": 0,
                "percent": 0,
                "purgedRooms": 0,
                "purgedEvents": 0,
                "eventsCountKnown": false,
                "skippedRooms": 0,
                "excludedRooms": 0,
                "failedRooms": 0,
                "items": [],
            }),
        },
    );
    let (cancel_tx, mut cancel_rx) = tokio::sync::watch::channel(false);
    state
        .history_cancel
        .lock()
        .await
        .insert(origin.clone(), cancel_tx);
    let mut canceled = false;

    let build_live = |base: &Value, active: Option<Value>, items: &[Value]| {
        let mut out = base.clone();
        let mut combined = Vec::with_capacity(items.len().min(29) + 1);
        if let Some(cur) = active {
            combined.push(cur);
        }
        combined.extend(items.iter().take(29).cloned());
        out["items"] = json!(combined);
        out
    };

    let sweep_fut = async {
        let matrix = Matrix::new(&state.config, &origin)?;
        let mut auth = resolve_background_auth(&state, &origin, &matrix, fallback_token).await?;
        credential_type = auth.credential_type;
        if let Some(owner) = &auth.owner {
            actor_name = owner.clone();
        }
        let sweep_timeout = Some(state.config.limits.sweep_timeout_seconds);
        let req_timeout = Some(state.config.limits.request_timeout_seconds.max(60));

        set_stage(
            &state,
            &origin,
            "正在获取目标房间列表…",
            &build_live(&counts, None, &live_items),
        )
        .await;
        let mut room_names: HashMap<String, String> = HashMap::new();
        let server_rooms = match policy.settings.scope {
            RoomScope::Include => Vec::new(),
            RoomScope::All | RoomScope::Exclude => {
                let fetched = list_all_rooms(&matrix, &auth.token, req_timeout).await?;
                let mut ids = Vec::with_capacity(fetched.len());
                for (id, name) in fetched {
                    if let Some(n) = name {
                        room_names.insert(id.clone(), n);
                    }
                    ids.push(id);
                }
                ids
            }
        };
        let (targets, excluded_rooms) =
            select_target_rooms(&policy.settings.scope, &policy.settings.rooms, server_rooms);
        if matches!(policy.settings.scope, RoomScope::Include) && targets.len() <= 20 {
            for room_id in &targets {
                let info_path = format!("/_synapse/admin/v1/rooms/{}", encode(room_id));
                if let Ok(info) = matrix
                    .request_with_timeout(&auth.token, Method::GET, &info_path, None, req_timeout)
                    .await
                    && let Some(name) = info
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                {
                    room_names.insert(room_id.clone(), name.to_owned());
                }
            }
        }
        let total_rooms = targets.len();
        let mut processed = 0usize;
        let mut purged_rooms = 0usize;
        let mut purged_events = 0u64;
        let mut known_any = false;
        let mut skipped_rooms = 0usize;
        let mut failed_rooms = 0usize;
        counts = json!({
            "totalRooms": total_rooms,
            "processed": 0,
            "percent": if total_rooms == 0 { 100 } else { 0 },
            "purgedRooms": 0,
            "purgedEvents": 0,
            "eventsCountKnown": false,
            "skippedRooms": 0,
            "excludedRooms": excluded_rooms,
            "failedRooms": 0,
        });
        let cutoff = started.saturating_sub(policy.settings.retention_days * 86_400_000);

        for (idx, room_id) in targets.iter().enumerate() {
            if idx > 0 && idx % 10 == 0 {
                auth.ensure_fresh(&state, &origin).await?;
            }
            let room_start = now();
            let room_name = room_names.get(room_id).cloned();
            let display_room = room_name
                .as_deref()
                .map(|n| format!("{n}（{room_id}）"))
                .unwrap_or_else(|| room_id.clone());
            let active_item = json!({
                "roomId": room_id,
                "roomName": room_name,
                "status": "running",
                "purgedEvents": null,
                "at": room_start,
            });
            set_stage(
                &state,
                &origin,
                &format!(
                    "正在清理房间历史（{}/{total_rooms}）：{display_room}",
                    idx + 1
                ),
                &build_live(&counts, Some(active_item), &live_items),
            )
            .await;

            let purge_path = format!("/_synapse/admin/v1/purge_history/{}", encode(room_id));
            let body = json!({
                "purge_up_to_ts": cutoff,
                "delete_local_events": policy.settings.delete_local_events,
            });
            let item_status;
            let item_purged: Option<u64>;
            let mut item_error: Option<String> = None;

            match matrix
                .request_with_timeout(
                    &auth.token,
                    Method::POST,
                    &purge_path,
                    Some(&body),
                    req_timeout,
                )
                .await
            {
                Ok(resp) => {
                    if let Some(purge_id) = resp.get("purge_id").and_then(Value::as_str) {
                        let purge_id = purge_id.to_owned();
                        let status_path = format!(
                            "/_synapse/admin/v1/purge_history_status/{}",
                            encode(&purge_id)
                        );
                        let deadline = tokio::time::Instant::now()
                            + Duration::from_secs(sweep_timeout.unwrap_or(600));
                        loop {
                            match matrix
                                .request_with_timeout(
                                    &auth.token,
                                    Method::GET,
                                    &status_path,
                                    None,
                                    req_timeout,
                                )
                                .await
                            {
                                Ok(st) => match st.get("status").and_then(Value::as_str) {
                                    Some("complete") => {
                                        if let Some(n) = fetch_room_purged_count(
                                            &matrix,
                                            &auth.token,
                                            room_id,
                                            &purge_id,
                                            req_timeout,
                                        )
                                        .await
                                        {
                                            known_any = true;
                                            purged_events = purged_events.saturating_add(n);
                                            item_purged = Some(n);
                                            if n > 0 {
                                                purged_rooms += 1;
                                                item_status = "purged";
                                            } else {
                                                skipped_rooms += 1;
                                                item_status = "no_events";
                                            }
                                        } else {
                                            purged_rooms += 1;
                                            item_status = "purged";
                                            item_purged = None;
                                        }
                                        break;
                                    }
                                    Some("failed") => {
                                        failed_rooms += 1;
                                        item_status = "failed";
                                        item_purged = Some(0);
                                        let msg = st
                                            .get("error")
                                            .and_then(Value::as_str)
                                            .unwrap_or("历史清理任务失败")
                                            .to_owned();
                                        item_error = Some(msg.clone());
                                        if errors.len() < MAX_RECORDED_ERRORS {
                                            errors.push(json!({
                                                "roomId": room_id,
                                                "roomName": room_name,
                                                "error": msg,
                                            }));
                                        }
                                        break;
                                    }
                                    _ => {
                                        if tokio::time::Instant::now() >= deadline {
                                            failed_rooms += 1;
                                            item_status = "failed";
                                            item_purged = Some(0);
                                            let msg = "等待房间历史清理完成超时".to_owned();
                                            item_error = Some(msg.clone());
                                            if errors.len() < MAX_RECORDED_ERRORS {
                                                errors.push(json!({
                                                    "roomId": room_id,
                                                    "roomName": room_name,
                                                    "error": msg,
                                                }));
                                            }
                                            break;
                                        }
                                        tokio::time::sleep(Duration::from_millis(350)).await;
                                    }
                                },
                                Err(err) if err.status == StatusCode::UNAUTHORIZED => {
                                    return Err(err);
                                }
                                Err(err) => {
                                    failed_rooms += 1;
                                    item_status = "failed";
                                    item_purged = Some(0);
                                    item_error = Some(err.message.clone());
                                    if errors.len() < MAX_RECORDED_ERRORS {
                                        errors.push(json!({
                                            "roomId": room_id,
                                            "roomName": room_name,
                                            "error": err.message,
                                        }));
                                    }
                                    break;
                                }
                            }
                        }
                    } else {
                        purged_rooms += 1;
                        item_status = "purged";
                        item_purged = None;
                    }
                }
                Err(err) if err.status == StatusCode::NOT_FOUND => {
                    // Tuwunel returns 404 M_NOT_FOUND when a room has no events older than cutoff.
                    skipped_rooms += 1;
                    item_status = "no_events";
                    item_purged = Some(0);
                }
                Err(err) if err.status == StatusCode::UNAUTHORIZED => return Err(err),
                Err(err) => {
                    failed_rooms += 1;
                    item_status = "failed";
                    item_purged = Some(0);
                    item_error = Some(err.message.clone());
                    if errors.len() < MAX_RECORDED_ERRORS {
                        errors.push(json!({
                            "roomId": room_id,
                            "roomName": room_name,
                            "error": err.message,
                        }));
                    }
                }
            }

            processed += 1;
            let room_dur = now().saturating_sub(room_start);
            let detail_entry = json!({
                "roomId": room_id,
                "roomName": room_name,
                "status": item_status,
                "purgedEvents": item_purged,
                "durationMs": room_dur,
                "error": item_error,
                "at": now(),
            });
            if room_details.len() < 60 {
                room_details.push(detail_entry.clone());
            }
            live_items.insert(0, detail_entry);
            live_items.truncate(40);

            let percent = if total_rooms == 0 {
                100
            } else {
                ((processed * 100) / total_rooms).min(100)
            };
            counts = json!({
                "totalRooms": total_rooms,
                "processed": processed,
                "percent": percent,
                "purgedRooms": purged_rooms,
                "purgedEvents": purged_events,
                "eventsCountKnown": known_any,
                "skippedRooms": skipped_rooms,
                "excludedRooms": excluded_rooms,
                "failedRooms": failed_rooms,
            });
            set_stage(
                &state,
                &origin,
                &format!(
                    "已扫描 {processed}/{total_rooms} 个房间（{percent}%）· 已删除 {purged_events} 条消息"
                ),
                &build_live(&counts, None, &live_items),
            )
            .await;
        }
        Ok(())
    };

    let result: Result<()> = tokio::select! {
        res = sweep_fut => res,
        _ = async {
            while !*cancel_rx.borrow() {
                if cancel_rx.changed().await.is_err() {
                    std::future::pending::<()>().await;
                }
            }
        } => {
            canceled = true;
            Err(AppError::new(409, "已手动停止本次消息历史清理"))
        }
    };
    state.history_cancel.lock().await.remove(&origin);
    state.history_runtime.lock().await.remove(&origin);

    let failed_rooms = counts["failedRooms"].as_u64().unwrap_or(0);
    let purged_rooms = counts["purgedRooms"].as_u64().unwrap_or(0);
    let purged_events = counts["purgedEvents"].as_u64().unwrap_or(0);
    let events_known = counts["eventsCountKnown"].as_bool().unwrap_or(false);
    let skipped_rooms = counts["skippedRooms"].as_u64().unwrap_or(0);
    let excluded_rooms = counts["excludedRooms"].as_u64().unwrap_or(0);
    let ok = result.is_ok() && failed_rooms == 0;
    let duration_ms = now().saturating_sub(started);

    let (last_result, audit_detail_text) = match result {
        Ok(()) if failed_rooms == 0 => {
            let mut parts = if events_known {
                vec![
                    format!("删除 {purged_events} 条消息（{purged_rooms} 个房间）"),
                    format!("无过期消息跳过 {skipped_rooms} 个"),
                ]
            } else {
                vec![
                    format!("清理 {purged_rooms} 个房间"),
                    format!("无过期跳过 {skipped_rooms} 个"),
                ]
            };
            if excluded_rooms > 0 {
                parts.push(format!("排除 {excluded_rooms} 个"));
            }
            parts.push(format!("耗时 {:.1}s", duration_ms as f64 / 1000.0));
            (
                json!({
                    "ok": true,
                    "canceled": false,
                    "counts": counts,
                    "roomDetails": room_details,
                    "errors": errors,
                    "durationMs": duration_ms,
                    "credentialType": credential_type,
                }),
                parts.join(" · "),
            )
        }
        Ok(()) => {
            let msg = format!(
                "部分房间清理失败：成功 {purged_rooms} · 跳过 {skipped_rooms} · 失败 {failed_rooms}"
            );
            let detail = format!("{msg}（耗时 {:.1}s）", duration_ms as f64 / 1000.0);
            (
                json!({
                    "ok": false,
                    "canceled": false,
                    "counts": counts,
                    "roomDetails": room_details,
                    "errors": errors,
                    "error": msg,
                    "durationMs": duration_ms,
                    "credentialType": credential_type,
                }),
                detail,
            )
        }
        Err(e) => {
            let detail = format!("{}（耗时 {:.1}s）", e.message, duration_ms as f64 / 1000.0);
            (
                json!({
                    "ok": false,
                    "canceled": canceled,
                    "counts": counts,
                    "roomDetails": room_details,
                    "errors": errors,
                    "error": e.message,
                    "durationMs": duration_ms,
                    "credentialType": credential_type,
                }),
                detail,
            )
        }
    };

    let mut history_entry = last_result.clone();
    history_entry["at"] = json!(started);
    policy.history.insert(0, history_entry);
    policy.history.truncate(10);
    policy.last_result = Some(last_result);
    policy.last_run = Some(started);
    policy.next_run = now() + policy.settings.interval_hours * 3_600_000;
    let sweep_timeout = state.config.limits.sweep_timeout_seconds;
    let response = store::access(&state.store, true, move |s| {
        let media_policy = s.data.policies.get(&origin).cloned();
        let response = public(
            Some(&policy),
            media_policy.as_ref(),
            false,
            None,
            sweep_timeout,
        );
        s.audit_detail(
            &origin,
            &actor_name,
            "消息历史保留清理",
            &origin,
            if ok { "success" } else { "failed" },
            &audit_detail_text,
        );
        s.data.history_policies.insert(origin, policy);
        Ok(response)
    })
    .await?;
    Ok(response)
}

pub async fn cancel(state: &AppState, origin: &str, actor: &str) -> Result<Value> {
    let tx = state.history_cancel.lock().await.get(origin).cloned();
    let Some(tx) = tx else {
        return Err(AppError::new(409, "当前没有正在运行的消息历史清理任务"));
    };
    let _ = tx.send(true);
    let origin_owned = origin.to_owned();
    let actor_owned = actor.to_owned();
    store::access(&state.store, true, move |s| {
        s.audit_detail(
            &origin_owned,
            &actor_owned,
            "停止消息历史保留清理",
            &origin_owned,
            "success",
            "已发出中止信号，正在释放任务锁",
        );
        Ok(())
    })
    .await?;
    Ok(json!({"ok": true}))
}

pub async fn spawn(
    state: AppState,
    origin: String,
    force: bool,
    fallback_token: Option<(String, String)>,
) -> Result<Value> {
    let Some((guard, policy, media_policy)) = prepare(&state, &origin, force).await? else {
        return Ok(Value::Null);
    };
    let runtime = RuntimeStatus {
        started_at: now(),
        stage: "已挂起至后台，正在启动消息历史清理…".into(),
        counts: json!({
            "totalRooms": 0,
            "processed": 0,
            "percent": 0,
            "purgedRooms": 0,
            "purgedEvents": 0,
            "eventsCountKnown": false,
            "skippedRooms": 0,
            "excludedRooms": 0,
            "failedRooms": 0,
            "items": [],
        }),
    };
    state
        .history_runtime
        .lock()
        .await
        .insert(origin.clone(), runtime.clone());
    let response = public(
        Some(&policy),
        media_policy.as_ref(),
        true,
        Some(&runtime),
        state.config.limits.sweep_timeout_seconds,
    );
    tokio::spawn(async move {
        let _ = execute(state, origin, policy, guard, fallback_token).await;
    });
    Ok(response)
}

pub async fn run(
    state: AppState,
    origin: String,
    force: bool,
    fallback_token: Option<(String, String)>,
) -> Result<Value> {
    let Some((guard, policy, _)) = prepare(&state, &origin, force).await? else {
        return Ok(Value::Null);
    };
    execute(state, origin, policy, guard, fallback_token).await
}

pub fn start(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut interval =
            tokio::time::interval(Duration::from_secs(state.config.scheduler.poll_seconds));
        loop {
            interval.tick().await;
            let due = store::access(&state.store, false, |s| {
                Ok(s.data
                    .history_policies
                    .iter()
                    .filter(|(_, p)| p.settings.enabled && now() >= p.next_run)
                    .map(|(k, _)| k.clone())
                    .collect::<Vec<_>>())
            })
            .await;
            if let Ok(due) = due {
                let mut jobs = tokio::task::JoinSet::new();
                for origin in due {
                    if jobs.len() >= 4 {
                        let _ = jobs.join_next().await;
                    }
                    let state = state.clone();
                    jobs.spawn(async move {
                        let _ = run(state, origin, false, None).await;
                    });
                }
                while jobs.join_next().await.is_some() {}
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_settings_validate_scopes_and_room_ids() {
        let mut s = HistorySettings {
            enabled: true,
            retention_days: 30,
            interval_hours: 24,
            scope: RoomScope::Include,
            rooms: vec![
                " !abc:example.com ".into(),
                "!abc:example.com".into(),
                "!yB1w4A_XkL9mN2pQrStUvWxYz0123456789-AbCdEf".into(),
            ],
            delete_local_events: true,
        };
        s.normalize_and_validate().unwrap();
        assert_eq!(
            s.rooms,
            vec![
                "!abc:example.com",
                "!yB1w4A_XkL9mN2pQrStUvWxYz0123456789-AbCdEf"
            ]
        );

        // Include with empty rooms must fail.
        let mut empty_include = HistorySettings {
            scope: RoomScope::Include,
            rooms: Vec::new(),
            ..HistorySettings::default()
        };
        assert!(empty_include.normalize_and_validate().is_err());

        // Invalid room ID must fail.
        let mut bad_room = HistorySettings {
            scope: RoomScope::Exclude,
            rooms: vec!["not-a-room".into()],
            ..HistorySettings::default()
        };
        assert!(bad_room.normalize_and_validate().is_err());
    }

    #[test]
    fn select_target_rooms_handles_all_include_exclude() {
        let server = vec![
            "!r1:example.com".to_owned(),
            "!r2:example.com".to_owned(),
            "!r3:example.com".to_owned(),
        ];
        let (all, ex0) = select_target_rooms(&RoomScope::All, &[], server.clone());
        assert_eq!(all.len(), 3);
        assert_eq!(ex0, 0);

        let (inc, ex1) =
            select_target_rooms(&RoomScope::Include, &["!r2:example.com".into()], vec![]);
        assert_eq!(inc, vec!["!r2:example.com"]);
        assert_eq!(ex1, 0);

        let (exc, ex2) =
            select_target_rooms(&RoomScope::Exclude, &["!r2:example.com".into()], server);
        assert_eq!(exc, vec!["!r1:example.com", "!r3:example.com"]);
        assert_eq!(ex2, 1);
    }
}
