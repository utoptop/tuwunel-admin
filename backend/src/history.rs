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
const MAX_SCAN_PAGES: usize = 5;
const MAX_PREVIEW_ROOMS: usize = 20;

fn local_server_name(actor: &str, origin: &str) -> String {
    if let Some((_, server)) = actor.split_once(':')
        && !server.is_empty()
    {
        return server.to_ascii_lowercase();
    }
    reqwest::Url::parse(origin)
        .ok()
        .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
        .unwrap_or_default()
}

fn sender_is_local(sender: &str, local_server: &str) -> bool {
    if local_server.is_empty() {
        return false;
    }
    sender
        .split_once(':')
        .is_some_and(|(_, server)| server.eq_ignore_ascii_case(local_server))
}

#[derive(Default)]
struct RoomInspection {
    inspected: bool,
    boundary_event_id: Option<String>,
    all_before_cutoff: bool,
    create_ts: Option<u64>,
    room_version: Option<String>,
    predecessor_room_id: Option<String>,
    oldest_message_ts: Option<u64>,
    oldest_messages: Vec<Value>,
    newest_event_ts: Option<u64>,
    eligible_messages: u64,
    eligible_truncated: bool,
    skipped_local_messages: u64,
    state_events_before_cutoff: u64,
    out_of_order_ts: bool,
    reason: Option<String>,
}

async fn fetch_room_purge_history(
    matrix: &Matrix,
    token: &str,
    room_id: &str,
    timeout: Option<u64>,
) -> Vec<Value> {
    let path = format!(
        "/_synapse/admin/v1/scheduled_tasks?action_name=purge_history&resource_id={}",
        encode(room_id)
    );
    let Ok(resp) = matrix
        .request_with_timeout(token, Method::GET, &path, None, timeout)
        .await
    else {
        return Vec::new();
    };
    let Some(tasks) = resp.get("scheduled_tasks").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut rows: Vec<(u64, Value)> = Vec::new();
    for t in tasks {
        if let Some(res_id) = t.get("resource_id").and_then(Value::as_str)
            && res_id != room_id
        {
            continue;
        }
        let ts = t.get("timestamp_ms").and_then(Value::as_u64).unwrap_or(0);
        let status = t.get("status").and_then(Value::as_str).unwrap_or("unknown");
        let purged = t
            .get("result")
            .and_then(|r| r.get("purged"))
            .and_then(Value::as_u64);
        let id = t.get("id").and_then(Value::as_str).unwrap_or("");
        rows.push((
            ts,
            json!({
                "id": id,
                "at": ts,
                "status": status,
                "purged": purged,
            }),
        ));
    }
    rows.sort_by(|a, b| b.0.cmp(&a.0));
    rows.into_iter().take(8).map(|(_, v)| v).collect()
}

#[allow(clippy::too_many_arguments)]
async fn inspect_room_for_cutoff(
    matrix: &Matrix,
    token: &str,
    room_id: &str,
    cutoff: u64,
    delete_local_events: bool,
    local_server: &str,
    fetch_newest: bool,
    timeout: Option<u64>,
) -> RoomInspection {
    let mut out = RoomInspection::default();
    let mut from: Option<String> = None;
    let mut seen_tokens = HashSet::new();
    let mut last_seen_event_id: Option<String> = None;
    let mut last_seen_ts: Option<u64> = None;
    let mut last_seen_was_eligible = false;
    let mut exhausted = false;
    let mut post_cutoff_events = 0usize;

    for page_idx in 0..MAX_SCAN_PAGES {
        let path = match &from {
            Some(tok) => format!(
                "/_synapse/admin/v1/rooms/{}/messages?dir=f&limit=100&from={}",
                encode(room_id),
                encode(tok)
            ),
            None => format!(
                "/_synapse/admin/v1/rooms/{}/messages?dir=f&limit=100",
                encode(room_id)
            ),
        };
        let Ok(resp) = matrix
            .request_with_timeout(token, Method::GET, &path, None, timeout)
            .await
        else {
            return if page_idx == 0 {
                RoomInspection::default()
            } else {
                out
            };
        };
        let Some(chunk) = resp.get("chunk").and_then(Value::as_array) else {
            return if page_idx == 0 {
                RoomInspection::default()
            } else {
                out
            };
        };
        out.inspected = true;
        if chunk.is_empty() {
            exhausted = true;
            break;
        }
        for ev in chunk {
            let ts = ev.get("origin_server_ts").and_then(Value::as_u64);
            let ev_type = ev.get("type").and_then(Value::as_str).unwrap_or("");
            let is_state = ev.get("state_key").is_some();
            let sender = ev.get("sender").and_then(Value::as_str).unwrap_or("");
            let ev_id = ev
                .get("event_id")
                .and_then(Value::as_str)
                .map(str::to_owned);

            if ev_type == "m.room.create" && is_state {
                if out.create_ts.is_none() {
                    out.create_ts = ts;
                }
                if let Some(content) = ev.get("content") {
                    if out.room_version.is_none() {
                        out.room_version = content
                            .get("room_version")
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                    }
                    if out.predecessor_room_id.is_none() {
                        out.predecessor_room_id = content
                            .get("predecessor")
                            .and_then(|p| p.get("room_id"))
                            .and_then(Value::as_str)
                            .filter(|id| valid_room_id(id))
                            .map(str::to_owned);
                    }
                }
            }

            if !is_state {
                if out.oldest_message_ts.is_none() {
                    out.oldest_message_ts = ts;
                }
                if out.oldest_messages.len() < 3
                    && let Some(t) = ts
                {
                    out.oldest_messages.push(json!({
                        "ts": t,
                        "type": ev_type,
                        "sender": sender,
                        "expired": t < cutoff,
                    }));
                }
            }

            if let Some(t) = ts {
                last_seen_ts = Some(t);
                last_seen_event_id = ev_id.clone();
                if t >= cutoff {
                    if out.boundary_event_id.is_none() {
                        out.boundary_event_id = ev_id;
                    }
                    post_cutoff_events += 1;
                    // Keep scanning the rest of this page (up to 40 events past cutoff) so any
                    // slightly out-of-order timestamp event after an early state/skewed event
                    // is still caught and included before the purge boundary.
                    if post_cutoff_events >= 40 && out.oldest_messages.len() >= 3 {
                        break;
                    }
                    continue;
                }
                // Found an event strictly older than cutoff.
                if out.boundary_event_id.is_some() {
                    // Out-of-order timestamp detected: advance boundary past this older event.
                    out.out_of_order_ts = true;
                    out.boundary_event_id = None;
                    post_cutoff_events = 0;
                }
                if is_state {
                    out.state_events_before_cutoff += 1;
                    last_seen_was_eligible = false;
                } else if !delete_local_events && sender_is_local(sender, local_server) {
                    out.skipped_local_messages += 1;
                    last_seen_was_eligible = false;
                } else {
                    out.eligible_messages += 1;
                    last_seen_was_eligible = true;
                }
            }
        }
        if out.boundary_event_id.is_some() {
            break;
        }
        let next = resp
            .get("end")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let Some(next) = next else {
            exhausted = true;
            break;
        };
        if !seen_tokens.insert(next.clone()) {
            exhausted = true;
            break;
        }
        from = Some(next);
    }

    if out.boundary_event_id.is_none() {
        if exhausted {
            out.all_before_cutoff = true;
            out.newest_event_ts = last_seen_ts;
            if last_seen_was_eligible {
                // Tuwunel's purge_history deletes strictly before the boundary event and preserves
                // forward extremities, so the very latest event in the room remains.
                out.eligible_messages = out.eligible_messages.saturating_sub(1);
            }
            out.boundary_event_id = last_seen_event_id;
        } else {
            out.eligible_truncated = true;
            let ts_path = format!(
                "/_synapse/admin/v1/rooms/{}/timestamp_to_event?ts={cutoff}&dir=f",
                encode(room_id)
            );
            if let Ok(ts_resp) = matrix
                .request_with_timeout(token, Method::GET, &ts_path, None, timeout)
                .await
                && let Some(ev_id) = ts_resp.get("event_id").and_then(Value::as_str)
            {
                let ev_ts = ts_resp.get("origin_server_ts").and_then(Value::as_u64);
                out.boundary_event_id = Some(ev_id.to_owned());
                if ev_ts.is_some_and(|t| t < cutoff) {
                    out.all_before_cutoff = true;
                    out.newest_event_ts = ev_ts;
                }
            }
        }
    }

    if fetch_newest && out.newest_event_ts.is_none() {
        let latest_path = format!(
            "/_synapse/admin/v1/rooms/{}/messages?dir=b&limit=1",
            encode(room_id)
        );
        if let Ok(latest) = matrix
            .request_with_timeout(token, Method::GET, &latest_path, None, timeout)
            .await
            && let Some(ev) = latest
                .get("chunk")
                .and_then(Value::as_array)
                .and_then(|c| c.first())
        {
            out.newest_event_ts = ev.get("origin_server_ts").and_then(Value::as_u64);
            if out.oldest_message_ts.is_none() && ev.get("state_key").is_none() {
                out.oldest_message_ts = out.newest_event_ts;
            }
        }
    }

    out.reason = Some(if out.eligible_messages > 0 {
        if out.eligible_truncated {
            format!(
                "已检测到 {}+ 条早于截止时间的可清理聊天消息（将按精确事件边界执行清理）",
                out.eligible_messages
            )
        } else if out.all_before_cutoff {
            format!(
                "可清理 {} 条历史消息（另保留 {} 条房间状态事件及最后 1 条最新极值事件）",
                out.eligible_messages, out.state_events_before_cutoff
            )
        } else {
            format!(
                "检测到 {} 条早于截止时间的可清理聊天消息",
                out.eligible_messages
            )
        }
    } else if out.skipped_local_messages > 0 {
        format!(
            "截止时间前有 {} 条本地用户消息，但未开启「同时删除本地用户发送的消息」",
            out.skipped_local_messages
        )
    } else if out.all_before_cutoff && last_seen_was_eligible {
        "截止时间前仅剩最后 1 条消息（Tuwunel 需保留房间最新极值事件以维持时间线完整）".into()
    } else if out.oldest_message_ts.is_some_and(|t| t >= cutoff) {
        "服务端当前最早的普通聊天消息晚于截止时间，90 天前（截止时间前）已无普通聊天消息（若客户端仍可见，请清除客户端缓存或检查是否由旧房间升级而来）"
            .into()
    } else if out.state_events_before_cutoff > 0 {
        format!(
            "截止时间前仅有 {} 条房间状态事件（建房/成员/权限/加密配置），无普通聊天消息可清理",
            out.state_events_before_cutoff
        )
    } else {
        "房间内暂无早于截止时间的普通聊天消息".into()
    });

    out
}

pub async fn preview(
    state: &AppState,
    matrix: &Matrix,
    token: &str,
    actor: &str,
    mut settings: HistorySettings,
) -> Result<Value> {
    settings.normalize_and_validate()?;
    let now_ts = now();
    let cutoff = now_ts.saturating_sub(settings.retention_days * 86_400_000);
    let req_timeout = Some(state.config.limits.request_timeout_seconds.max(60));
    let local_server = local_server_name(actor, &matrix.origin);

    let mut room_names: HashMap<String, String> = HashMap::new();
    let server_rooms = match settings.scope {
        RoomScope::Include => Vec::new(),
        RoomScope::All | RoomScope::Exclude => list_all_rooms(matrix, token, req_timeout).await?,
    };
    let mut server_ids = Vec::with_capacity(server_rooms.len());
    for (id, name) in server_rooms {
        if let Some(n) = name {
            room_names.insert(id.clone(), n);
        }
        server_ids.push(id);
    }
    let (targets, excluded_rooms) =
        select_target_rooms(&settings.scope, &settings.rooms, server_ids);
    let total_target_rooms = targets.len();
    let truncated_rooms = total_target_rooms > MAX_PREVIEW_ROOMS;
    let sample_targets: Vec<String> = targets.into_iter().take(MAX_PREVIEW_ROOMS).collect();

    if matches!(settings.scope, RoomScope::Include) {
        for room_id in &sample_targets {
            let info_path = format!("/_synapse/admin/v1/rooms/{}", encode(room_id));
            if let Ok(info) = matrix
                .request_with_timeout(token, Method::GET, &info_path, None, req_timeout)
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

    let mut total_eligible = 0u64;
    let mut any_truncated = false;
    let mut rooms_out = Vec::with_capacity(sample_targets.len());
    for room_id in &sample_targets {
        let insp = inspect_room_for_cutoff(
            matrix,
            token,
            room_id,
            cutoff,
            settings.delete_local_events,
            &local_server,
            true,
            req_timeout,
        )
        .await;
        let recent_purges = fetch_room_purge_history(matrix, token, room_id, req_timeout).await;
        let total_previously_purged: u64 = recent_purges
            .iter()
            .filter_map(|t| t.get("purged").and_then(Value::as_u64))
            .sum();

        // Follow Matrix room upgrade predecessor chain (up to 5 hops) so admins immediately
        // see when older history visible in Element actually lives in a tombstoned predecessor room.
        let mut predecessors: Vec<Value> = Vec::new();
        let mut next_pred = insp.predecessor_room_id.clone();
        let mut visited_pred = HashSet::new();
        visited_pred.insert(room_id.clone());
        for _ in 0..5 {
            let Some(pred_id) = next_pred.take() else {
                break;
            };
            if !visited_pred.insert(pred_id.clone()) {
                break;
            }
            let pred_name = {
                let info_path = format!("/_synapse/admin/v1/rooms/{}", encode(&pred_id));
                matrix
                    .request_with_timeout(token, Method::GET, &info_path, None, req_timeout)
                    .await
                    .ok()
                    .and_then(|info| {
                        info.get("name")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                    })
            };
            let pred_insp = inspect_room_for_cutoff(
                matrix,
                token,
                &pred_id,
                cutoff,
                settings.delete_local_events,
                &local_server,
                true,
                req_timeout,
            )
            .await;
            next_pred = pred_insp.predecessor_room_id.clone();
            predecessors.push(json!({
                "roomId": pred_id,
                "roomName": pred_name,
                "inspected": pred_insp.inspected,
                "createTs": pred_insp.create_ts,
                "roomVersion": pred_insp.room_version,
                "oldestMessageTs": pred_insp.oldest_message_ts,
                "newestEventTs": pred_insp.newest_event_ts,
                "eligibleMessages": pred_insp.eligible_messages,
                "eligibleTruncated": pred_insp.eligible_truncated,
                "stateEventsBeforeCutoff": pred_insp.state_events_before_cutoff,
                "reason": pred_insp.reason,
            }));
        }

        total_eligible = total_eligible.saturating_add(insp.eligible_messages);
        if insp.eligible_truncated {
            any_truncated = true;
        }
        rooms_out.push(json!({
            "roomId": room_id,
            "roomName": room_names.get(room_id).cloned(),
            "inspected": insp.inspected,
            "createTs": insp.create_ts,
            "roomVersion": insp.room_version,
            "predecessorRoomId": insp.predecessor_room_id,
            "predecessors": predecessors,
            "oldestMessageTs": insp.oldest_message_ts,
            "oldestMessages": insp.oldest_messages,
            "newestEventTs": insp.newest_event_ts,
            "eligibleMessages": insp.eligible_messages,
            "eligibleTruncated": insp.eligible_truncated,
            "skippedLocalMessages": insp.skipped_local_messages,
            "stateEventsBeforeCutoff": insp.state_events_before_cutoff,
            "outOfOrderTs": insp.out_of_order_ts,
            "boundaryEventId": insp.boundary_event_id,
            "recentServerPurges": recent_purges,
            "totalPreviouslyPurged": total_previously_purged,
            "reason": insp.reason.unwrap_or_else(|| "服务器暂不支持管理员房间消息预览接口".into()),
        }));
    }

    Ok(json!({
        "nowTs": now_ts,
        "cutoffTs": cutoff,
        "retentionDays": settings.retention_days,
        "deleteLocalEvents": settings.delete_local_events,
        "totalTargetRooms": total_target_rooms,
        "excludedRooms": excluded_rooms,
        "inspectedRooms": rooms_out.len(),
        "truncatedRooms": truncated_rooms,
        "totalEligibleMessages": total_eligible,
        "anyEligibleTruncated": any_truncated,
        "rooms": rooms_out,
    }))
}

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
        let local_server = local_server_name(&actor_name, &origin);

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

            // Inspect room timeline directly via /messages so we can use an exact exclusive
            // event boundary (`purge_up_to_event_id`) rather than relying solely on Tuwunel's
            // timestamp index (`purge_up_to_ts`), which has an off-by-one boundary and can miss
            // events if `roomid_tscount_pducount` is incomplete.
            let insp = inspect_room_for_cutoff(
                &matrix,
                &auth.token,
                room_id,
                cutoff,
                policy.settings.delete_local_events,
                &local_server,
                total_rooms <= MAX_PREVIEW_ROOMS,
                req_timeout,
            )
            .await;

            let purge_path = format!("/_synapse/admin/v1/purge_history/{}", encode(room_id));
            let item_status;
            let item_purged: Option<u64>;
            let mut item_error: Option<String> = None;
            let mut item_reason: Option<String> = insp.reason.clone();
            let purge_mode: &'static str;

            if insp.inspected && insp.eligible_messages == 0 && !insp.eligible_truncated {
                known_any = true;
                skipped_rooms += 1;
                item_status = "no_events";
                item_purged = Some(0);
                purge_mode = "precheck_skip";
            } else {
                let body = if let Some(ev_id) = &insp.boundary_event_id {
                    purge_mode = "event_boundary";
                    json!({
                        "purge_up_to_event_id": ev_id,
                        "delete_local_events": policy.settings.delete_local_events,
                    })
                } else {
                    purge_mode = "timestamp";
                    json!({
                        "purge_up_to_ts": cutoff,
                        "delete_local_events": policy.settings.delete_local_events,
                    })
                };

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
                                                    item_reason = Some(format!(
                                                        "已从服务端物理清除 {n} 条过期消息"
                                                    ));
                                                } else {
                                                    skipped_rooms += 1;
                                                    item_status = "no_events";
                                                    if item_reason.is_none() {
                                                        item_reason = Some(
                                                            "截止时间前实际删除 0 条聊天消息（可能仅剩房间状态事件或消息均在保留期内）"
                                                                .into(),
                                                        );
                                                    }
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
                        if item_reason.is_none() {
                            item_reason = Some("房间在截止时间之前无任何事件".into());
                        }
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
            }

            processed += 1;
            let room_dur = now().saturating_sub(room_start);
            let detail_entry = json!({
                "roomId": room_id,
                "roomName": room_name,
                "status": item_status,
                "purgedEvents": item_purged,
                "purgeMode": purge_mode,
                "predecessorRoomId": insp.predecessor_room_id,
                "oldestMessageTs": insp.oldest_message_ts,
                "newestEventTs": insp.newest_event_ts,
                "stateEventsBeforeCutoff": insp.state_events_before_cutoff,
                "skippedLocalMessages": insp.skipped_local_messages,
                "reason": item_reason,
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

    let cutoff_ts = started.saturating_sub(policy.settings.retention_days * 86_400_000);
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
                    "cutoffTs": cutoff_ts,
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
                    "cutoffTs": cutoff_ts,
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
                    "cutoffTs": cutoff_ts,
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
