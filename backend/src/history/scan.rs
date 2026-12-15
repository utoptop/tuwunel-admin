use super::*;
use sha2::{Digest, Sha256};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Kind {
    Media,
    Location,
    Redacted,
    Time,
    Event,
    Replay,
}

#[derive(Clone)]
pub(super) struct Selection<'a> {
    pub kind: Kind,
    pub cutoff: u64,
    pub event_id: Option<&'a str>,
    pub replay_ids: &'a [String],
    pub delete_local: bool,
    pub server: &'a str,
    pub admin_redaction: bool,
    pub redact_profile_history: bool,
    pub redact_expired_shares: bool,
}

pub(super) fn valid_event_id(id: &str) -> bool {
    id.starts_with('$')
        && (2..=255).contains(&id.len())
        && !id.chars().any(|c| c.is_whitespace() || c.is_control())
}

fn media_type(ty: &str) -> bool {
    matches!(
        ty,
        "m.image"
            | "m.video"
            | "m.audio"
            | "m.file"
            | "m.sticker"
            | "org.matrix.msc1767.image"
            | "org.matrix.msc1767.video"
            | "org.matrix.msc1767.audio"
            | "org.matrix.msc1767.file"
            | "org.matrix.msc3245.voice"
    )
}

fn is_media(ty: &str, content: &Value) -> bool {
    if ty != "m.room.message" {
        return media_type(ty);
    }
    let message = content.get("m.new_content").unwrap_or(content);
    message["msgtype"].as_str().is_some_and(media_type)
}

fn invalid() -> AppError {
    AppError::new(502, "房间时间线缺少必要字段或分页异常，已停止清理")
}

// Collect only IDs, never plaintext or attachment URLs. An incomplete scan cannot
// authorize either a redaction or a stream-range purge.
pub(super) async fn scan(
    matrix: &Matrix,
    token: &str,
    room: &str,
    sel: &Selection<'_>,
    timeout: Option<u64>,
) -> Result<RoomInspection> {
    let mut out = RoomInspection::default();
    let current = if sel.redact_profile_history {
        profiles::snapshot(matrix, token, room, timeout).await?
    } else {
        profiles::Snapshot::new()
    };
    if sel.admin_redaction && sel.kind != Kind::Replay {
        out.admin = Some(admin::AdminPlan::default());
    }
    let base = format!(
        "/_synapse/admin/v1/rooms/{}/messages?dir=f&limit=100",
        encode(room)
    );
    let mut path = base.clone();
    let mut cursors = HashSet::new();
    let mut seen = HashSet::new();
    let mut last = None;
    let mut last_purgeable = false;
    let replay: HashSet<&str> = sel.replay_ids.iter().map(String::as_str).collect();
    let mut fingerprint = Sha256::new();
    'pages: loop {
        let resp = matrix
            .request_with_timeout(token, Method::GET, &path, None, timeout)
            .await?;
        let chunk = resp["chunk"].as_array().ok_or_else(invalid)?;
        for ev in chunk {
            let id = ev["event_id"]
                .as_str()
                .filter(|v| valid_event_id(v))
                .ok_or_else(invalid)?;
            if ev.get("room_id").is_some_and(|v| v != room) {
                return Err(invalid());
            }
            if !seen.insert(id.to_owned()) {
                continue;
            }
            if seen.len() > 1_000_000 {
                return Err(AppError::new(
                    413,
                    "单次扫描超过一百万个事件，请分段按事件 ID 清理",
                ));
            }
            let ts = ev["origin_server_ts"].as_u64().ok_or_else(invalid)?;
            let ty = ev["type"]
                .as_str()
                .filter(|t| !t.is_empty())
                .ok_or_else(invalid)?;
            let sender = ev["sender"]
                .as_str()
                .filter(|s| s.starts_with('@') && s.contains(':'))
                .ok_or_else(invalid)?;
            let state = ev.get("state_key").is_some();
            if !state
                && matches!(
                    ty,
                    "m.room.member"
                        | "m.room.name"
                        | "m.room.topic"
                        | "m.room.avatar"
                        | "m.room.create"
                        | "m.room.power_levels"
                )
            {
                return Err(invalid());
            }
            let local = sender_is_local(sender, sel.server);
            let admin_message = matches!(ty, "m.room.message" | "m.room.encrypted");
            if let Some(plan) = &mut out.admin
                && local
                && (admin_message || ty == "m.room.member")
            {
                plan.slots.entry((sender.to_owned(), ts)).or_default().seen += 1;
            }
            if sel.kind == Kind::Event {
                if sel.event_id == Some(id) {
                    out.boundary_event_id = Some(id.to_owned());
                    if !sel.admin_redaction {
                        break 'pages;
                    }
                }
                // Beyond the fence, only look for timestamp collisions.
                if out.boundary_event_id.is_some() {
                    continue;
                }
            }
            let expired = sel.kind == Kind::Event || ts < sel.cutoff;
            let content = &ev["content"];
            last = Some(id.to_owned());
            last_purgeable = false;
            out.newest_event_ts = Some(ts);
            if sel.kind == Kind::Replay {
                // Some room versions use a top-level redacts, others content.redacts.
                if ty == "m.room.redaction"
                    && !state
                    && let Some(target) = content["redacts"]
                        .as_str()
                        .or_else(|| ev["redacts"].as_str())
                    && replay.contains(target)
                {
                    out.redacted_ids.insert(target.to_owned());
                    out.receipts.insert((target.to_owned(), id.to_owned()));
                }
                continue;
            }
            if ty == "m.room.create" && state {
                out.create_ts = Some(ts);
                out.room_version = content["room_version"].as_str().map(str::to_owned);
                out.predecessor_room_id = content["predecessor"]["room_id"]
                    .as_str()
                    .filter(|v| valid_room_id(v))
                    .map(str::to_owned);
            }
            if !state && ty != "m.room.redaction" {
                out.oldest_message_ts.get_or_insert(ts);
                if out.oldest_messages.len() < 3 {
                    out.oldest_messages
                        .push(json!({"ts":ts,"type":ty,"sender":sender,"expired":expired}));
                }
            }
            if !expired {
                // A purge is ordered by stream position, NOT by origin_server_ts.
                // Never move this fence past newer content to catch a late old event.
                if !matches!(sel.kind, Kind::Media | Kind::Location) {
                    out.boundary_event_id.get_or_insert_with(|| id.to_owned());
                }
                continue;
            }
            if state {
                out.state_events_before_cutoff += 1;
                if location::info(ty, sender)
                    && sel.redact_expired_shares
                    && (sel.delete_local || !local)
                {
                    if ev["unsigned"]["redacted_because"].is_object() {
                        if content.as_object().is_some_and(|c| c.is_empty()) {
                            out.redacted_ids.insert(id.to_owned());
                            out.already_redacted += 1;
                        }
                    } else if out.locations.select_session(ev, id, sender) {
                        if !local && let Some(plan) = &mut out.admin {
                            plan.remote += 1;
                        }
                        out.targets.push(id.to_owned());
                    }
                } else if sel.kind == Kind::Time
                    && (sel.delete_local || !local)
                    && out.profiles.inspect(
                        ev,
                        id,
                        &current,
                        sel.redact_profile_history,
                        &mut out.redacted_ids,
                    )?
                {
                    if let Some(plan) = &mut out.admin {
                        if !local {
                            plan.remote += 1;
                        } else if ty == "m.room.member" && ev["state_key"] == sender {
                            // The admin task only accepts joined membership events.
                            // The slot must contain no protected event at this timestamp.
                            plan.slots
                                .entry((sender.to_owned(), ts))
                                .or_default()
                                .ids
                                .push(id.to_owned());
                        }
                    }
                    out.targets.push(id.to_owned());
                }
                continue;
            }
            // The purge API deletes a prefix. In redacted-only mode the
            // first ordinary event is an immutable fence, even for empty
            // content. Never infer a redaction from an empty object alone.
            let notice = ty == "m.room.redaction";
            let confirmed = ev["unsigned"]["redacted_because"].is_object();
            if sel.kind == Kind::Redacted && !confirmed && !notice {
                out.boundary_event_id.get_or_insert_with(|| id.to_owned());
                continue;
            }
            if !sel.delete_local && local {
                out.skipped_local_messages += 1;
                continue;
            }
            if !matches!(sel.kind, Kind::Media | Kind::Location) {
                if out.boundary_event_id.is_some() {
                    if confirmed || notice {
                        out.deferred_redactions += 1;
                    }
                    if sel.kind != Kind::Redacted {
                        out.out_of_order_ts = true;
                    }
                } else {
                    out.purgeable += 1;
                    last_purgeable = true;
                    fingerprint.update(id.as_bytes());
                    fingerprint.update([0]);
                }
            }
            if notice {
                out.old_notices += 1;
                continue;
            }
            let redacted = ev["unsigned"]["redacted_because"].is_object()
                || (matches!(ty, "m.room.message" | "m.room.encrypted") || media_type(ty))
                    && content.as_object().is_some_and(|c| c.is_empty());
            if redacted {
                out.already_redacted += 1;
                if ev["unsigned"]["redacted_because"].is_object() {
                    out.redacted_ids.insert(id.to_owned());
                }
                continue;
            }
            let location = sel.kind != Kind::Media
                && out
                    .locations
                    .select_point(ty, content, id, sel.kind == Kind::Location);
            if matches!(sel.kind, Kind::Media | Kind::Location) {
                if ty == "m.room.encrypted" {
                    out.encrypted_skipped += 1;
                    continue;
                }
                if (sel.kind == Kind::Media && !is_media(ty, content))
                    || (sel.kind == Kind::Location && !location)
                {
                    continue;
                }
            }
            if let Some(plan) = &mut out.admin {
                if !local {
                    plan.remote += 1;
                } else if admin_message {
                    plan.slots
                        .entry((sender.to_owned(), ts))
                        .or_default()
                        .ids
                        .push(id.to_owned());
                }
            }
            out.targets.push(id.to_owned());
        }
        let next = match resp.get("end") {
            None | Some(Value::Null) => break,
            Some(v) => v.as_str().filter(|v| !v.is_empty()).ok_or_else(invalid)?,
        };
        if !cursors.insert(next.to_owned()) || cursors.len() > 20_000 {
            return Err(invalid());
        }
        let suffix = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("from", next)
            .finish();
        path = format!("{base}&{suffix}");
    }
    if out.boundary_event_id.is_none() {
        if sel.kind == Kind::Event {
            return Err(AppError::new(400, "指定事件不在此房间的可读时间线中"));
        }
        if matches!(sel.kind, Kind::Time | Kind::Redacted) {
            out.all_before_cutoff = true;
            out.boundary_event_id = last;
            if last_purgeable {
                out.tail_eligible = true;
                if sel.kind == Kind::Redacted {
                    out.deferred_redactions += 1;
                }
                out.purgeable -= 1;
            }
        }
    }
    if sel.kind == Kind::Replay {
        if seen.is_empty() {
            return Err(AppError::new(
                409,
                "房间没有可读取的时间线，无法核对补发范围",
            ));
        }
        for id in sel.replay_ids {
            if seen.contains(id) {
                out.present_events += 1;
            } else if out.redacted_ids.contains(id) {
                out.already_redacted += 1;
            } else {
                out.targets.push(id.clone());
            }
        }
    }
    out.inspected = true;
    out.fingerprint = format!("{:x}", fingerprint.finalize());
    out.eligible_messages = out.targets.len() as u64;
    if let Some(plan) = &mut out.admin {
        plan.prepare(matrix, token, room, &out.targets).await?;
    }
    out.reason = Some(if sel.kind == Kind::Redacted {
        format!(
            "可原生删除 {} 条已撤回记录与过期通知，受边界保护 {} 条",
            out.purgeable, out.deferred_redactions
        )
    } else if out.out_of_order_ts {
        "消息时间乱序，保留首条未过期事件及之后的本机记录，过期消息仍可单独撤回".into()
    } else if out.eligible_messages > 0 {
        format!("匹配 {} 条待撤回事件", out.eligible_messages)
    } else if out.skipped_local_messages > 0 {
        format!("已排除 {} 条本地用户消息", out.skipped_local_messages)
    } else if out.purgeable > 0 {
        "仅有已撤回记录或撤回通知可在本机清理".into()
    } else if out.oldest_message_ts.is_some_and(|ts| ts >= sel.cutoff) {
        "最早的普通消息晚于截止时间或恰好在截止时间".into()
    } else {
        "没有符合条件的消息".into()
    });
    Ok(out)
}

pub(super) async fn redact(
    matrix: &Matrix,
    token: &str,
    room: &str,
    event: &str,
    timeout: Option<u64>,
) -> Result<String> {
    let txn = format!("ta-{:x}", Sha256::digest(format!("{room}\0{event}")));
    let path = format!(
        "/_matrix/client/v3/rooms/{}/redact/{}/{txn}",
        encode(room),
        encode(event)
    );
    let body = json!({"reason":"Room message retention"});
    for attempt in 0..=3 {
        match matrix
            .request_with_timeout(token, Method::PUT, &path, Some(&body), timeout)
            .await
        {
            Ok(v) if v["event_id"].as_str().is_some_and(valid_event_id) => {
                return Ok(v["event_id"].as_str().unwrap().to_owned());
            }
            Ok(_) => return Err(AppError::new(502, "服务器未返回有效撤回事件 ID")),
            Err(e) if e.status == StatusCode::TOO_MANY_REQUESTS && attempt < 3 => {
                tokio::time::sleep(Duration::from_secs(1 << attempt)).await;
            }
            Err(e) if e.status == StatusCode::FORBIDDEN => {
                return Err(AppError::new(
                    403,
                    format!(
                        "撤回被拒绝，请确认执行账号已加入此房间且有撤回权限。{}",
                        e.message
                    ),
                ));
            }
            Err(e) => return Err(e),
        }
    }
    unreachable!()
}
