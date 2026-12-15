//! One-off room jobs share the policy execution lock, but never overwrite
//! the scheduled policy, its history, or its execution credentials.
use super::*;
use crate::{
    app::{Payload, Session, audit_detail, auth},
    policy::BackgroundAuth,
};
use axum::{Json, extract::State, http::HeaderMap};
use sha2::{Digest, Sha256};
use tokio::sync::watch;

pub struct Job {
    pub(crate) data: Value,
    cancel: watch::Sender<bool>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    room_id: String,
    kind: Kind,
    before_ts: Option<u64>,
    event_id: Option<String>,
    #[serde(default)]
    event_ids: Vec<String>,
    delete_local_events: bool,
    #[serde(default)]
    redact_profile_history: bool,
    #[serde(skip_serializing)]
    preview_at: Option<u64>,
    #[serde(skip_serializing)]
    plan_id: Option<String>,
    #[serde(skip_serializing)]
    confirm_room: Option<String>,
}

impl Request {
    fn select<'a>(&'a self, server: &'a str) -> Result<Selection<'a>> {
        if self.redact_profile_history && self.kind != Kind::Time {
            return Err(AppError::new(400, "历史资料撤回只支持按时间清理"));
        }
        if self.kind == Kind::Replay {
            let mut seen = HashSet::new();
            if self.event_ids.is_empty()
                || self.event_ids.len() > 400
                || self.event_ids.iter().any(|id| {
                    !scan::valid_event_id(id)
                        || !id[1..]
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"+/-_=:.[]".contains(&c))
                        || !seen.insert(id)
                })
            {
                return Err(AppError::new(
                    400,
                    "每次补发需要 1 至 400 个不同的有效事件 ID",
                ));
            }
        } else if !self.event_ids.is_empty() {
            return Err(AppError::new(400, "只有补发撤回支持批量事件 ID"));
        }
        if !valid_room_id(&self.room_id)
            || self.before_ts.is_some_and(|t| t == 0 || t > now())
            || match self.kind {
                Kind::Event => {
                    self.before_ts.is_some()
                        || !self.event_id.as_deref().is_some_and(scan::valid_event_id)
                }
                Kind::Time | Kind::Redacted => self.before_ts.is_none() || self.event_id.is_some(),
                Kind::Media | Kind::Location => self.event_id.is_some(),
                Kind::Replay => {
                    self.event_id.is_some() || self.before_ts.is_some() || !self.delete_local_events
                }
            }
        {
            return Err(AppError::new(
                400,
                "请提供有效的房间 ID 和清理范围，截止时间不得晚于当前时间",
            ));
        }
        Ok(Selection {
            kind: self.kind.clone(),
            cutoff: self.before_ts.unwrap_or(u64::MAX),
            event_id: self.event_id.as_deref(),
            replay_ids: &self.event_ids,
            delete_local: self.delete_local_events,
            server,
            admin_redaction: false,
            redact_profile_history: self.redact_profile_history,
            redact_expired_shares: matches!(self.kind, Kind::Location | Kind::Time),
        })
    }

    fn hash(
        &self,
        session: &str,
        ts: u64,
        plan: &RoomInspection,
        moderator: Option<&moderator::Grant>,
    ) -> String {
        let mut digest = Sha256::new();
        digest.update(session.as_bytes());
        digest.update(ts.to_be_bytes());
        if let Some(m) = moderator {
            digest.update(m.revision());
        }
        digest.update(serde_json::to_vec(self).expect("serializable room request"));
        digest.update(plan.fingerprint.as_bytes());
        digest.update([u8::from(plan.admin.is_some())]);
        if let Some(batch) = &plan.admin {
            for ((sender, ts), slot) in &batch.slots {
                digest.update(
                    serde_json::to_vec(&(sender, ts, &slot.ids)).expect("redaction selector"),
                );
            }
        }
        if let Some(boundary) = &plan.boundary_event_id {
            digest.update(boundary.as_bytes());
        }
        for target in &plan.targets {
            digest.update([0]);
            digest.update(target.as_bytes());
        }
        format!("{:x}", digest.finalize())
    }

    async fn inspect(
        &self,
        state: &AppState,
        session: &Session,
    ) -> Result<(RoomInspection, Option<bool>, Option<moderator::Grant>)> {
        let server = local_server_name(&session.user_id, &session.matrix.origin);
        let mut selection = self.select(&server)?;
        let joined = joined_rooms(&session.matrix, &session.token, &session.user_id)
            .await
            .map(|ids| ids.contains(&self.room_id));
        let moderator = if self.kind == Kind::Redacted {
            None
        } else {
            moderator::list(state, &session.matrix.origin)
                .await?
                .remove(&self.room_id)
        };
        if let Some(grant) = &moderator {
            moderator::verify_role(
                &session.matrix,
                &session.token,
                &self.room_id,
                &server,
                &grant.user,
            )
            .await?;
        } else if !matches!(self.kind, Kind::Replay | Kind::Redacted) {
            selection.admin_redaction = moderator::use_admin_task(
                &session.matrix,
                &session.token,
                &self.room_id,
                &server,
                &session.user_id,
                joined,
            )
            .await;
        }
        let plan = scan(
            &session.matrix,
            &session.token,
            &self.room_id,
            &selection,
            Some(state.config.limits.request_timeout_seconds.max(60)),
        )
        .await?;
        Ok((plan, joined, moderator))
    }
}

pub async fn preview(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<Request>,
) -> Result<Json<Value>> {
    let (sid, s) = auth(&state, &headers, true).await?;
    let (plan, joined, moderator) = input.inspect(&state, &s).await?;
    let ts = now();
    Ok(Json(json!({
        "profileHistory":plan.profiles.summary(plan.admin.as_ref()),
        "locationHistory":plan.locations.summary(plan.admin.as_ref()),
        "moderator":moderator.as_ref().map(|g|&g.user),"executor":s.user_id, "executorJoined":joined,
        "adminRedaction":plan.admin.as_ref().map(admin::AdminPlan::summary),
        "roomId":input.room_id,"kind":input.kind,"previewAt":ts,"planId":input.hash(&sid,ts,&plan,moderator.as_ref()),
        "presentEvents":plan.present_events,
        "matched":plan.targets.len(),"encryptedSkipped":plan.encrypted_skipped,
        "redactionNotices":plan.old_notices,"deferredRedactions":plan.deferred_redactions,
        "alreadyRedacted":plan.already_redacted,"skippedLocal":plan.skipped_local_messages,
        "purgeableEvents":plan.expected_purge(true),"outOfOrderTs":plan.out_of_order_ts
    })))
}

pub async fn run(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<Request>,
) -> Result<Json<Value>> {
    let (sid, s) = auth(&state, &headers, true).await?;
    if input.confirm_room.as_ref() != Some(&input.room_id) || input.plan_id.is_none() {
        return Err(AppError::new(400, "请先预览并输入完整的房间 ID 确认清理"));
    }
    let origin = s.matrix.origin.clone();
    let guard = state
        .history_lock(&origin)
        .await
        .try_lock_owned()
        .map_err(|_| AppError::new(409, "已有房间清理或消息保留策略正在执行"))?;
    let ts = input.preview_at.unwrap_or_default();
    if now().saturating_sub(ts) > 600_000 {
        return Err(AppError::new(409, "预览已过期，请重新预览"));
    }
    let (plan, _, moderator) = input.inspect(&state, &s).await?;
    let checked_at = now();
    if ts > checked_at
        || checked_at.saturating_sub(ts) > 600_000
        || input.plan_id.as_deref() != Some(&input.hash(&sid, ts, &plan, moderator.as_ref()))
    {
        return Err(AppError::new(409, "预览已过期或清理范围已变化，请重新预览"));
    }
    if plan.targets.is_empty() && plan.purgeable == 0 {
        return Err(AppError::new(400, "没有符合条件的消息"));
    }
    let (tx, mut rx) = watch::channel(false);
    let data = json!({"roomId":input.room_id,"kind":input.kind,"jobId":input.plan_id,
        "profileHistory":plan.profiles.summary(plan.admin.as_ref()),
        "locationHistory":plan.locations.summary(plan.admin.as_ref()),
        "moderator":moderator.as_ref().map(|g|&g.user),"running":true,"startedAt":now(),"matched":plan.targets.len(),"redactedEvents":0,
        "encryptedSkipped":plan.encrypted_skipped,"stage":"正在启动"});
    audit_detail(
        &state,
        &s,
        "开始房间消息清理",
        &input.room_id,
        "success",
        &format!(
            "待撤回 {} 条，跳过密文 {} 条",
            plan.targets.len(),
            plan.encrypted_skipped
        ),
    )
    .await?;
    {
        let mut jobs = state.room_cleanup.lock().await;
        if jobs.len() >= 128 && !jobs.contains_key(&origin) {
            jobs.retain(|_, j| j.data["running"] == true);
            if jobs.len() >= 128 {
                return Err(AppError::new(429, "同时运行的任务过多"));
            }
        }
        jobs.insert(
            origin.clone(),
            Job {
                data: data.clone(),
                cancel: tx,
            },
        );
    }
    tokio::spawn(async move {
        let _guard = guard;
        let mut credentials = BackgroundAuth {
            token: s.token.clone(),
            owner: Some(s.user_id.clone()),
            oauth: None,
            credential_type: "session",
        };
        let server = local_server_name(&s.user_id, &origin);
        let sel = Selection {
            kind: input.kind.clone(),
            cutoff: input.before_ts.unwrap_or(u64::MAX),
            event_id: input.event_id.as_deref(),
            replay_ids: &input.event_ids,
            delete_local: input.delete_local_events,
            server: &server,
            admin_redaction: plan.admin.is_some(),
            redact_profile_history: input.redact_profile_history,
            redact_expired_shares: matches!(input.kind, Kind::Location | Kind::Time),
        };
        let action = Action {
            moderator: moderator.as_ref(),
            state: &state,
            matrix: &s.matrix,
            room: &input.room_id,
            sel: &sel,
            plan: &plan,
            sync: true,
            allow_unsynced: false,
            timeout: Some(state.config.limits.request_timeout_seconds.max(60)),
        };
        let state_ref = &state;
        let origin_ref = &origin;
        let mut done = 0;
        let result = tokio::select! {
            biased;
            _ = rx.changed() => Err(AppError::new(409,
                "已停止，已发送的撤回和已提交的服务器任务无法取消")),
            res = action.perform(&mut credentials, |n, stage| {
                done = n;
                async move {
                    if let Some(job) = state_ref.room_cleanup.lock().await.get_mut(origin_ref) {
                        job.data["redactedEvents"] = json!(n);
                        job.data["stage"] = json!(stage.to_string());
                    }
                }
            }) => res
        };
        let removed = if let Ok(Outcome::Purged(_, n)) = &result {
            *n
        } else {
            0
        };
        let (ok, purged, error) = match result {
            Ok(Outcome::Purged(n, _)) => (true, n, None),
            Ok(_) => (true, Some(0), None),
            Err(e) => (false, None, Some(e.message)),
        };
        let detail = format!(
            "已提交撤回 {done} 条，本机清理 {} 条。{}",
            purged
                .map(|n| n.to_string())
                .unwrap_or_else(|| "未知".into()),
            error.as_deref().unwrap_or("")
        );
        let label = if input.kind == Kind::Replay {
            "补发历史撤回"
        } else if input.kind == Kind::Redacted {
            "原生清理已撤回记录"
        } else if input.kind == Kind::Location {
            "清理房间位置共享"
        } else if input.kind == Kind::Media {
            "清理房间媒体消息"
        } else {
            "清理房间历史消息"
        };
        eprintln!(
            "room_cleanup kind={:?} ok={} matched={} submitted={} purged={:?}",
            input.kind,
            ok,
            plan.targets.len(),
            done,
            purged
        );
        let _ = audit_detail(
            &state,
            &s,
            label,
            &input.room_id,
            if ok { "success" } else { "failed" },
            &detail,
        )
        .await;
        if let Some(job) = state.room_cleanup.lock().await.get_mut(&origin) {
            job.data["verifiedPurgedEvents"] = json!(removed);
            job.data["running"] = json!(false);
            job.data["ok"] = json!(ok);
            job.data["verifiedRedactions"] = if ok { json!(done) } else { Value::Null };
            job.data["stage"] = json!(if ok { "已完成" } else { "未完成" });
            job.data["purgedEvents"] = json!(purged);
            job.data["error"] = json!(error);
            job.data["finishedAt"] = json!(now());
        }
    });
    Ok(Json(data))
}

pub async fn status(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, false).await?;
    Ok(Json(
        state
            .room_cleanup
            .lock()
            .await
            .get(&s.matrix.origin)
            .map(|j| j.data.clone())
            .unwrap_or(Value::Null),
    ))
}

pub async fn cancel(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<Value>,
) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, true).await?;
    let tx = state
        .room_cleanup
        .lock()
        .await
        .get(&s.matrix.origin)
        .filter(|j| j.data["running"] == true && j.data["jobId"] == input["jobId"])
        .map(|j| j.cancel.clone())
        .ok_or_else(|| AppError::new(409, "指定的房间清理任务未在运行"))?;
    let _ = tx.send(true);
    Ok(Json(json!({"ok":true})))
}
