//! A room with no joined local users may still have remote members. Never use
//! an untrusted room ID or an empty page as evidence that a room is orphaned.
use super::*;
use crate::app::{Payload, Session, audit_detail, auth};
use axum::{Json, extract::State, http::HeaderMap};
use std::collections::BTreeMap;
mod media;

const TTL: u64 = 600_000;
pub struct Plan {
    at: u64,
    id: String,
    origin: String,
    rooms: BTreeMap<String, Value>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Request {
    plan_id: String,
    #[serde(default)]
    rooms: Vec<String>,
    #[serde(default)]
    all: bool,
    #[serde(default)]
    index_only: bool,
    confirm: String,
}

fn incomplete() -> AppError {
    AppError::new(502, "服务器列表或分页不完整，请重新扫描")
}
fn changed() -> AppError {
    AppError::new(409, "预检失效或房间信息已变化，请重新扫描")
}
async fn get(s: &Session, path: &str) -> Result<Value> {
    s.matrix.request(&s.token, Method::GET, path, None).await
}

// The listing is also the basis for the media reference check, so truncation,
// cursor loops and changes to the reported total must fail closed.
pub(crate) async fn directory(s: &Session, users: bool) -> Result<BTreeMap<String, Value>> {
    let mut out = BTreeMap::new();
    let mut total = None;
    let mut from = 0;
    let (key, id, total_key, cursor) = if users {
        ("users", "name", "total", "next_token")
    } else {
        ("rooms", "room_id", "total_rooms", "next_batch")
    };
    loop {
        let path = if users {
            format!("/_synapse/admin/v2/users?from={from}&limit=500&deactivated=true&locked=true")
        } else {
            format!("/_synapse/admin/v1/rooms?from={from}&limit=100")
        };
        let data = get(s, &path).await?;
        let n = data[total_key].as_u64().ok_or_else(incomplete)?;
        if total.replace(n).is_some_and(|v| v != n) || n > MAX_SERVER_ROOMS as u64 {
            return Err(incomplete());
        }
        let page = data[key].as_array().ok_or_else(incomplete)?;
        for row in page {
            let identifier = row[id].as_str().ok_or_else(incomplete)?;
            if (users && member_domain(identifier).is_none())
                || (!users && !valid_room_id(identifier))
                || out.insert(identifier.to_owned(), row.clone()).is_some()
            {
                return Err(incomplete());
            }
        }
        if data[cursor].is_null() {
            return if out.len() as u64 == n {
                Ok(out)
            } else {
                Err(incomplete())
            };
        }
        let next = data[cursor]
            .as_u64()
            .or_else(|| data[cursor].as_str()?.parse().ok())
            .ok_or_else(incomplete)?;
        if next <= from || page.is_empty() {
            return Err(incomplete());
        }
        from = next;
    }
}

fn snapshot(row: &Value) -> Option<Value> {
    if row["joined_local_members"].as_u64() != Some(0) {
        return None;
    }
    let joined = row["joined_members"].as_u64()?;
    Some(
        json!({"roomId":row["room_id"],"name":row["name"],"alias":row["canonical_alias"],
        "creator":row["creator"],"remote":joined,"stateEvents":row["state_events"],"encrypted":!row["encryption"].is_null()}),
    )
}

// Tuwunel lists short room IDs, but the detail and members endpoints require
// at least one PDU. Never infer absence from an arbitrary 404 or state error.
fn candidate_index(row: &Value) -> bool {
    row["joined_local_members"] == 0
        && row["joined_members"] == 0
        && row["state_events"] == 0
        && row["public"] != true
        && [
            "name",
            "canonical_alias",
            "creator",
            "encryption",
            "avatar",
            "room_type",
        ]
        .iter()
        .all(|k| row[*k].is_null())
}
fn not_found(e: &AppError) -> bool {
    e.status == StatusCode::NOT_FOUND && e.code == "M_NOT_FOUND"
}
pub(crate) async fn empty_index(s: &Session, id: &str, row: &Value) -> Result<bool> {
    if !candidate_index(row) {
        return Ok(false);
    }
    let path = format!("/_synapse/admin/v1/rooms/{}", encode(id));
    match get(s, &path).await {
        Ok(_) => return Ok(false),
        Err(e) if not_found(&e) => {}
        Err(e) => return Err(e),
    }
    match get(s, &format!("{path}/members")).await {
        Err(e) if not_found(&e) => {}
        Err(e) => return Err(e),
        Ok(_) => return Err(changed()),
    }
    let refs = media::references(s, id).await?;
    if !["local", "remote"]
        .iter()
        .all(|k| refs[*k].as_array().is_some_and(Vec::is_empty))
    {
        return Err(AppError::new(
            409,
            "房间详情不存在但仍有媒体引用，已保留索引",
        ));
    }
    Ok(true)
}

pub async fn preview(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    let (sid, s) = auth(&state, &headers, true).await?;
    let all = directory(&s, false).await?;
    let total = all.len();
    let mut rooms = BTreeMap::new();
    let mut unavailable = 0;
    let mut issues = Vec::new();
    for (id, row) in all {
        let Some(mut item) = snapshot(&row) else {
            continue;
        };
        match empty_index(&s, &id, &row).await {
            Ok(true) => item["indexOnly"] = json!(true),
            Ok(false) => {}
            Err(e) => {
                if matches!(
                    e.status,
                    StatusCode::UNAUTHORIZED
                        | StatusCode::FORBIDDEN
                        | StatusCode::TOO_MANY_REQUESTS
                ) {
                    return Err(e);
                }
                unavailable += 1;
                if issues.len() < MAX_RECORDED_ERRORS {
                    issues.push(json!({"roomId":id,"message":e.message}));
                }
                continue;
            }
        }
        rooms.insert(id, item);
    }
    let plan = Plan {
        at: now(),
        id: store::random_hex(24),
        origin: s.matrix.origin,
        rooms,
    };
    let (indexes, regular): (Vec<_>, Vec<_>) = plan
        .rooms
        .values()
        .partition(|row| row["indexOnly"] == true);
    let response = json!({"planId":plan.id,"serverTime":plan.at,"expiresAt":plan.at+TTL,"total":total,"rooms":regular,"indexes":indexes,"unavailable":unavailable,"issues":issues});
    let mut plans = state.orphan_plans.lock().await;
    plans.retain(|_, p| now().saturating_sub(p.at) < TTL);
    if plans.len() >= 16 && !plans.contains_key(&sid) {
        return Err(AppError::new(429, "预检过多，请稍后重试"));
    }
    plans.insert(sid, plan);
    Ok(Json(response))
}

// This value is data, never a URL path. Matrix permits '/' and '+' as
// well as historical localparts outside the current registration alphabet.
// Validate the server name independently so a local user can never be
// classified as remote based on its localpart.
fn member_domain(id: &str) -> Option<&str> {
    let (local, server) = id.strip_prefix('@')?.split_once(':')?;
    // Historical Matrix IDs may even have an empty localpart (@:server).
    // Still check the domain of such IDs against our own homeserver.
    if id.len() > 1024 || local.chars().any(char::is_control) {
        return None;
    }
    let authority = server.parse::<axum::http::uri::Authority>().ok()?;
    let host = authority.host();
    if host.is_empty()
        || server.contains('@')
        || server.ends_with(':')
        || (server.len() > host.len() && authority.port_u16().is_none())
    {
        return None;
    }
    if host.starts_with('[') {
        host.strip_prefix('[')?
            .strip_suffix(']')?
            .parse::<std::net::Ipv6Addr>()
            .ok()?;
    } else if !host
        .bytes()
        .all(|c| c.is_ascii_alphanumeric() || b".-_".contains(&c))
    {
        return None;
    }
    Some(server)
}

fn check_members(v: &Value, expected: u64, server: &str) -> Result<()> {
    let list = v["members"].as_array().ok_or_else(incomplete)?;
    if v["total"].as_u64() != Some(list.len() as u64) || list.len() as u64 != expected {
        return Err(AppError::new(
            409,
            format!(
                "成员数不一致，房间摘要 {expected}，成员清单 {}，已跳过",
                list.len()
            ),
        ));
    }
    let mut seen = HashSet::new();
    for entry in list {
        let id = entry.as_str().ok_or_else(incomplete)?;
        let domain =
            member_domain(id).ok_or_else(|| AppError::new(409, "成员 ID 无法解析，已跳过"))?;
        if server.is_empty() || domain.eq_ignore_ascii_case(server) {
            return Err(AppError::new(409, "发现本服成员，已跳过"));
        }
        if !seen.insert(id) {
            return Err(AppError::new(409, "成员列表重复，已跳过"));
        }
    }
    Ok(())
}

async fn remove_and_verify(
    state: &AppState,
    s: &Session,
    id: &str,
    path: &str,
    index_only: bool,
) -> Result<()> {
    let reply = s
        .matrix
        .request_with_timeout(
            &s.token,
            Method::DELETE,
            path,
            Some(&json!({"purge":true,"block":false})),
            Some(state.config.limits.sweep_timeout_seconds),
        )
        .await?;
    if !["kicked_users", "failed_to_kick_users"]
        .iter()
        .all(|k| reply[*k].as_array().is_some_and(Vec::is_empty))
    {
        return Err(AppError::new(
            502,
            "删除回执异常或有成员在删除时加入，请立即核对该房间",
        ));
    }
    if index_only {
        // GET detail was already 404 before DELETE. Only the complete directory proves removal.
        if directory(s, false).await?.contains_key(id) {
            return Err(AppError::new(502, "服务器仍列出该索引，未确认清除"));
        }
    } else if !matches!(get(s,path).await,Err(e) if not_found(&e)) {
        return Err(AppError::new(
            502,
            "已请求删除，但无法确认房间已移除，未处理附件",
        ));
    }
    state
        .room_cache
        .lock()
        .await
        .remove(&format!("{}\0{id}", s.matrix.origin));
    Ok(())
}

async fn delete_room(
    state: &AppState,
    s: &Session,
    server: &str,
    id: &str,
    expected: &Value,
) -> Result<media::Inventory> {
    let path = format!("/_synapse/admin/v1/rooms/{}", encode(id));
    if expected["indexOnly"] == true {
        let current = directory(s, false).await?;
        let row = current.get(id).ok_or_else(changed)?;
        if !empty_index(s, id, row).await? {
            return Err(changed());
        }
        // Recheck the same local member count used by Tuwunel's shutdown
        // immediately before the request. No normal room can enter this path.
        if !directory(s, false)
            .await?
            .get(id)
            .is_some_and(candidate_index)
        {
            return Err(changed());
        }
        remove_and_verify(state, s, id, &path, true).await?;
        return Ok(media::Inventory::default());
    }
    let details = get(s, &path).await.map_err(|e| {
        if not_found(&e) {
            AppError::new(409, "房间已不存在或仅剩索引，请查看刷新后的列表")
        } else {
            e
        }
    })?;
    if snapshot(&details).as_ref() != Some(expected) {
        return Err(changed());
    }
    let mut files = media::inventory(s, server, id).await?;
    files.protect_avatar(&details["avatar"]);
    if expected["encrypted"] == true {
        files.mark_encrypted()
    }
    let members = get(s, &format!("{path}/members")).await?;
    check_members(
        &members,
        expected["remote"].as_u64().ok_or_else(changed)?,
        server,
    )?;
    // Last possible guard. Tuwunel has no atomic "delete if still empty".
    let last = get(s, &path).await?;
    if snapshot(&last).as_ref() != Some(expected) {
        return Err(changed());
    }
    files.protect_avatar(&last["avatar"]);
    remove_and_verify(state, s, id, &path, false).await?;
    Ok(files)
}

pub async fn status(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, false).await?;
    Ok(Json(
        state
            .orphan_jobs
            .lock()
            .await
            .get(&s.matrix.origin)
            .cloned()
            .unwrap_or(json!({})),
    ))
}

async fn publish(state: &AppState, origin: &str, job: &Value) {
    let mut jobs = state.orphan_jobs.lock().await;
    jobs.retain(|_, j| {
        j["running"] == true
            || now().saturating_sub(j["finishedAt"].as_u64().unwrap_or(0)) < 86_400_000
    });
    jobs.insert(origin.to_owned(), job.clone());
}

pub async fn run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<Request>,
) -> Result<Json<Value>> {
    let (sid, s) = auth(&state, &headers, true).await?;
    let origin = s.matrix.origin.clone();
    let lock = state
        .history_lock(&origin)
        .await
        .try_lock_owned()
        .map_err(|_| AppError::new(409, "已有房间清理或保留任务在运行"))?;
    let index_only = input.index_only;
    let kind = if index_only { "空索引" } else { "房间" };
    let mut ids = input.rooms;
    let (rooms, next_plan_id) = {
        let mut plans = state.orphan_plans.lock().await;
        let plan = plans.get_mut(&sid).ok_or_else(changed)?;
        if plan.origin != origin
            || plan.id != input.plan_id
            || now().saturating_sub(plan.at) >= TTL
            || ids.iter().any(|id| {
                plan.rooms
                    .get(id)
                    .is_none_or(|r| (r["indexOnly"] == true) != index_only)
            })
        {
            return Err(changed());
        }
        // A full selection references the frozen plan, never a fresh listing.
        // This avoids exceeding the HTTP body limit for large deployments.
        if input.all {
            if !ids.is_empty() {
                return Err(AppError::new(400, "不能同时提交全部和指定房间"));
            }
            ids.extend(
                plan.rooms
                    .iter()
                    .filter(|(_, r)| (r["indexOnly"] == true) == index_only)
                    .map(|(id, _)| id.clone()),
            );
        }
        let total = ids.len();
        if total == 0
            || input.confirm != format!("删除 {total} 个{kind}")
            || ids.iter().collect::<HashSet<_>>().len() != total
        {
            return Err(AppError::new(400, "请勾选需要删除的房间并输入确认文字"));
        }
        // Consume the selected IDs only. A fresh, private token can address
        // the untouched subset until the original scan expires. The old
        // token cannot be replayed, even with a different selection.
        let mut selected = BTreeMap::new();
        for id in &ids {
            selected.insert(id.clone(), plan.rooms.remove(id).ok_or_else(changed)?);
        }
        let next = if plan.rooms.is_empty() {
            plans.remove(&sid);
            None
        } else {
            plan.id = store::random_hex(24);
            Some(plan.id.clone())
        };
        (selected, next)
    };
    let total = ids.len();
    let server = local_server_name(&s.user_id, &origin);
    if server.is_empty() {
        return Err(changed());
    }
    let mut job = json!({
        "id": store::random_hex(16), "startedAt":now(), "running":true,
        "indexOnly":index_only,
        "stage":if index_only {"复核空索引"}else{"复核房间成员"},
        "processed":0,"deleted":0,"failed":0,"total":total,"issues":[]
    });
    audit_detail(
        &state,
        &s,
        "开始清理悬空房间",
        &origin,
        "success",
        &format!("已确认 {total} 个{kind}"),
    )
    .await?;
    publish(&state, &origin, &job).await;
    let mut start = job.clone();
    // Never publish a session's continuation to the shared job status.
    if let Some(next) = next_plan_id {
        start["nextPlanId"] = json!(next);
    }
    tokio::spawn(async move {
        let _guard = lock;
        let mut inventory = media::Inventory::default();
        let mut deleted = 0;
        let mut failed = 0;
        let mut issues = Vec::new();
        for id in ids {
            let result = delete_room(&state, &s, &server, &id, &rooms[&id]).await;
            let (status, detail) = match result {
                Ok(files) => {
                    deleted += 1;
                    inventory.merge(files);
                    if moderator::remove(&state, &s, id.clone(), false)
                        .await
                        .is_err()
                        && issues.len() < MAX_RECORDED_ERRORS
                    {
                        issues.push(json!({"roomId":id,"message":"房间已删除，解除房管授权失败"}));
                    }
                    ("success", format!("已核实本机{kind}不存在"))
                }
                Err(err) => {
                    failed += 1;
                    if issues.len() < MAX_RECORDED_ERRORS {
                        issues.push(json!({"roomId":id,"message":err.message}))
                    }
                    ("error", err.message)
                }
            };
            let _ = audit_detail(
                &state,
                &s,
                if index_only {
                    "清理空索引"
                } else {
                    "清理悬空房间"
                },
                &id,
                status,
                &detail,
            )
            .await;
            job["deleted"] = json!(deleted);
            job["failed"] = json!(failed);
            job["processed"] = json!(deleted + failed);
            job["issues"] = json!(issues);
            publish(&state, &origin, &job).await;
        }
        job["stage"] = json!("核对其他房间和头像引用");
        publish(&state, &origin, &job).await;
        let media = inventory.clean(&s, &server).await;
        let ok =
            failed == 0 && issues.is_empty() && media["error"].is_null() && media["failed"] == 0;
        let _ = audit_detail(
            &state,
            &s,
            "完成悬空房间清理",
            &origin,
            if ok { "success" } else { "error" },
            &format!(
                "已核验 {deleted}/{total} 个{kind}，媒体已删除 {}，保留 {}，失败 {}",
                media["deleted"], media["kept"], media["failed"]
            ),
        )
        .await;
        job["media"] = media;
        job["ok"] = json!(ok);
        job["stage"] = json!(if ok {
            "清理完成"
        } else {
            "请核对清理结果"
        });
        job["running"] = json!(false);
        job["finishedAt"] = json!(now());
        publish(&state, &origin, &job).await;
    });
    Ok(Json(start))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn federated_members_are_allowed_but_unknown_or_local_members_block() {
        for (members, ok) in [
            (json!(["@a:remote"]), true),
            (json!(["@matrix/bridge+one:example.org:8448"]), true),
            (json!(["@matrix/bridge:LOCAL"]), false),
            (json!(["@:remote.example"]), true),
            (json!(["@:LOCAL"]), false),
            (json!(["@bad:"]), false),
            (json!(["@legacy~id/one:remote.example"]), true),
            (json!(["@historical~ä:LOCAL"]), false),
            (json!(["@id:[2001:db8::1]:8448"]), true),
            (json!(["@matrix:LOCAL/remote"]), false),
            (json!(["@matrix:remote:bad"]), false),
            (json!(["@matrix:remote@other"]), false),
            (json!(["@bot:LOCAL"]), false),
            (json!([]), false),
            (json!(["broken"]), false),
        ] {
            assert_eq!(
                check_members(&json!({"members":members,"total":1}), 1, "local").is_ok(),
                ok
            );
        }
        assert!(snapshot(&json!({"joined_members":0})).is_none());
    }
}
