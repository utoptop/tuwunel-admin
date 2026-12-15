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
            if (users && crate::workspace::validate_id(identifier).is_err())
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

pub async fn preview(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    let (sid, s) = auth(&state, &headers, true).await?;
    let all = directory(&s, false).await?;
    let total = all.len();
    let rooms: BTreeMap<_, _> = all
        .into_iter()
        .filter_map(|(id, row)| Some((id, snapshot(&row)?)))
        .collect();
    let plan = Plan {
        at: now(),
        id: store::random_hex(24),
        origin: s.matrix.origin,
        rooms,
    };
    let response = json!({"planId":plan.id,"serverTime":plan.at,"expiresAt":plan.at+TTL,"total":total,"rooms":plan.rooms.values().collect::<Vec<_>>()});
    let mut plans = state.orphan_plans.lock().await;
    plans.retain(|_, p| now().saturating_sub(p.at) < TTL);
    if plans.len() >= 16 && !plans.contains_key(&sid) {
        return Err(AppError::new(429, "预检过多，请稍后重试"));
    }
    plans.insert(sid, plan);
    Ok(Json(response))
}

fn members_ok(v: &Value, expected: u64, server: &str) -> bool {
    let Some(list) = v["members"].as_array() else {
        return false;
    };
    let mut seen = HashSet::new();
    v["total"].as_u64() == Some(expected)
        && list.len() as u64 == expected
        && list.iter().all(|entry| {
            entry.as_str().is_some_and(|id| {
                crate::workspace::validate_id(id).is_ok()
                    && id.split_once(':').is_some_and(|(name, domain)| {
                        name.len() > 1
                            && !domain.is_empty()
                            && !domain.contains(char::is_whitespace)
                    })
                    && !sender_is_local(id, server)
                    && seen.insert(id)
            })
        })
}

async fn delete_room(
    state: &AppState,
    s: &Session,
    server: &str,
    id: &str,
    expected: &Value,
) -> Result<media::Inventory> {
    let path = format!("/_synapse/admin/v1/rooms/{}", encode(id));
    if snapshot(&get(s, &path).await?).as_ref() != Some(expected) {
        return Err(changed());
    }
    let mut files = media::inventory(s, server, id).await?;
    if expected["encrypted"] == true {
        files.mark_encrypted()
    }
    let members = get(s, &format!("{path}/members")).await?;
    if !members_ok(
        &members,
        expected["remote"].as_u64().ok_or_else(changed)?,
        server,
    ) {
        return Err(AppError::new(409, "发现本服成员或成员列表发生变化，已跳过"));
    }
    // Last possible guard. Tuwunel has no atomic "delete if still empty".
    if snapshot(&get(s, &path).await?).as_ref() != Some(expected) {
        return Err(changed());
    }
    let reply = s
        .matrix
        .request_with_timeout(
            &s.token,
            Method::DELETE,
            &path,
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
    match get(s, &path).await {
        Err(e) if e.status == StatusCode::NOT_FOUND && e.code == "M_NOT_FOUND" => {}
        _ => {
            return Err(AppError::new(
                502,
                "已请求删除，但无法确认房间已移除，未处理附件",
            ));
        }
    }
    state
        .room_cache
        .lock()
        .await
        .remove(&format!("{}\0{id}", s.matrix.origin));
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
    let mut ids = input.rooms;
    let (rooms, next_plan_id) = {
        let mut plans = state.orphan_plans.lock().await;
        let plan = plans.get_mut(&sid).ok_or_else(changed)?;
        if plan.origin != origin
            || plan.id != input.plan_id
            || now().saturating_sub(plan.at) >= TTL
            || ids.iter().any(|id| !plan.rooms.contains_key(id))
        {
            return Err(changed());
        }
        // A full selection references the frozen plan, never a fresh listing.
        // This avoids exceeding the HTTP body limit for large deployments.
        if input.all {
            if !ids.is_empty() {
                return Err(AppError::new(400, "不能同时提交全部和指定房间"));
            }
            ids.extend(plan.rooms.keys().cloned());
        }
        let total = ids.len();
        if total == 0
            || input.confirm != format!("删除 {total} 个房间")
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
    let mut job = json!({"id":store::random_hex(16),"startedAt":now(),"running":true,"stage":"复核房间成员","processed":0,"deleted":0,"failed":0,"total":total,"issues":[]});
    audit_detail(
        &state,
        &s,
        "开始清理悬空房间",
        &origin,
        "success",
        &format!("已确认 {total} 个房间"),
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
                    ("success", "已核实本机房间不存在".to_owned())
                }
                Err(err) => {
                    failed += 1;
                    if issues.len() < MAX_RECORDED_ERRORS {
                        issues.push(json!({"roomId":id,"message":err.message}))
                    }
                    ("error", err.message)
                }
            };
            let _ = audit_detail(&state, &s, "清理悬空房间", &id, status, &detail).await;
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
                "已核验 {deleted}/{total} 个房间，媒体已删除 {}，保留 {}，失败 {}",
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
            (json!(["@bot:LOCAL"]), false),
            (json!([]), false),
            (json!(["broken"]), false),
        ] {
            assert_eq!(
                members_ok(&json!({"members":members,"total":1}), 1, "local"),
                ok
            );
        }
        assert!(snapshot(&json!({"joined_members":0})).is_none());
    }
}
