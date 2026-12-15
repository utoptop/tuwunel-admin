use super::*;
use crate::policy::BackgroundAuth;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Phase {
    Sending,
    Checking,
    Verified,
    Purging,
}
impl std::fmt::Display for Phase {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Sending => "正在撤回",
            Self::Checking => "正在核验撤回",
            Self::Verified => "已核验撤回",
            Self::Purging => "正在清理本机历史",
        })
    }
}

pub(super) enum Outcome {
    NoEvents,
    RedactedOnly,
    Purged(Option<u64>),
}

pub(super) struct Action<'a> {
    pub state: &'a AppState,
    pub matrix: &'a Matrix,
    pub room: &'a str,
    pub sel: &'a Selection<'a>,
    pub plan: &'a RoomInspection,
    pub moderator: Option<&'a moderator::Grant>,
    pub sync: bool,
    pub allow_unsynced: bool,
    pub timeout: Option<u64>,
}

impl Action<'_> {
    pub async fn perform<F: Future<Output = ()> + Send>(
        &self,
        auth: &mut BackgroundAuth,
        mut progress: impl FnMut(u64, Phase) -> F + Send,
    ) -> Result<Outcome> {
        let Self {
            state,
            matrix,
            room,
            sel,
            plan,
            moderator,
            sync,
            allow_unsynced,
            timeout,
        } = *self;
        let mut boundary = plan.boundary_event_id.clone();
        let mut purgeable = plan.purgeable;
        let count = (plan.targets.len() - plan.unsynced()) as u64;
        if sync && plan.unsynced() > 0 && !allow_unsynced {
            return Err(AppError::new(
                409,
                format!(
                    "{} 条消息无法通过管理员接口同步撤回，已保留本机历史。可在消息保留中选择管理员清理。",
                    plan.unsynced()
                ),
            ));
        }
        if sync && count > 0 {
            let mut receipts = Vec::new();
            progress(0, Phase::Sending).await;
            if let Some(batch) = &plan.admin {
                let mut submitted = 0;
                for ((sender, ts), slot) in &batch.slots {
                    auth.ensure_fresh(state, &matrix.origin).await?;
                    admin::redact(
                        matrix,
                        &auth.token,
                        room,
                        sender,
                        *ts,
                        slot.ids.len(),
                        timeout,
                    )
                    .await?;
                    submitted += slot.ids.len() as u64;
                    progress(submitted, Phase::Sending).await;
                }
            } else {
                let mut delegated = None;
                for (i, event) in plan.targets.iter().enumerate() {
                    if i % 25 == 0 {
                        auth.ensure_fresh(state, &matrix.origin).await?;
                        if let Some(grant) = moderator {
                            delegated = Some(
                                moderator::token(
                                    state,
                                    matrix,
                                    &auth.token,
                                    room,
                                    sel.server,
                                    grant,
                                )
                                .await?,
                            );
                        }
                    }
                    let receipt = scan::redact(
                        matrix,
                        delegated.as_deref().unwrap_or(&auth.token),
                        room,
                        event,
                        timeout,
                    )
                    .await?;
                    if sel.kind == Kind::Replay {
                        receipts.push((event.clone(), receipt));
                    }
                    progress(i as u64 + 1, Phase::Sending).await;
                }
            }
            progress(count, Phase::Checking).await;
            auth.ensure_fresh(state, &matrix.origin).await?;
            let verify = Selection {
                admin_redaction: false,
                ..sel.clone()
            };
            let checked = scan(matrix, &auth.token, room, &verify, timeout).await?;
            if sel.kind == Kind::Replay {
                if !receipts.iter().all(|pair| checked.receipts.contains(pair)) {
                    return Err(AppError::new(
                        502,
                        "服务器未返回全部对应的补发事件，请检查房间权限和时间线",
                    ));
                }
                progress(count, Phase::Verified).await;
                return Ok(Outcome::RedactedOnly);
            }
            let unsynced =
                |id: &String| plan.admin.as_ref().is_some_and(|p| p.unsynced.contains(id));
            if !plan
                .targets
                .iter()
                .filter(|id| !unsynced(id))
                .all(|id| checked.redacted_ids.contains(id))
            {
                return Err(AppError::new(
                    502,
                    "未能在时间线核实全部撤回，已阻止本机清理",
                ));
            }
            progress(count, Phase::Verified).await;
            if sel.kind != Kind::Media {
                if checked.fingerprint != plan.fingerprint || !checked.targets.iter().all(unsynced)
                {
                    return Err(AppError::new(
                        409,
                        "执行中时间线已变化，已停止本机清理，请重新预览",
                    ));
                }
                // In a fully expired room the first new redaction is a safe
                // exclusive boundary only after rechecking the entire prefix.
                if plan.all_before_cutoff {
                    boundary = checked.boundary_event_id;
                    purgeable = checked.purgeable;
                }
            }
        }
        if matches!(sel.kind, Kind::Media | Kind::Replay) || purgeable == 0 {
            return Ok(if sync && count > 0 {
                Outcome::RedactedOnly
            } else {
                Outcome::NoEvents
            });
        }
        let boundary = boundary.ok_or_else(|| AppError::new(409, "无法确定安全清理边界"))?;
        progress(if sync { count } else { 0 }, Phase::Purging).await;
        let path = format!("/_synapse/admin/v1/purge_history/{}", encode(room));
        let body = json!({"purge_up_to_event_id":boundary,"delete_local_events":sel.delete_local});
        let reply = matrix
            .request_with_timeout(&auth.token, Method::POST, &path, Some(&body), timeout)
            .await?;
        let id = reply["purge_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| AppError::new(502, "服务器没有返回历史清理任务 ID"))?;
        let status_path = format!("/_synapse/admin/v1/purge_history_status/{}", encode(id));
        let deadline = tokio::time::Instant::now()
            + Duration::from_secs(state.config.limits.sweep_timeout_seconds);
        loop {
            let response = matrix
                .request_with_timeout(&auth.token, Method::GET, &status_path, None, timeout)
                .await?;
            match response["status"].as_str() {
                Some("complete") => {
                    let n = fetch_room_purged_count(matrix, &auth.token, room, id, timeout).await;
                    return Ok(Outcome::Purged(n));
                }
                Some("failed") => {
                    return Err(AppError::new(
                        502,
                        response["error"].as_str().unwrap_or("历史清理任务失败"),
                    ));
                }
                _ if tokio::time::Instant::now() >= deadline => {
                    return Err(AppError::new(
                        504,
                        "等待清理超时，已提交给服务器的任务可能仍在执行",
                    ));
                }
                _ => tokio::time::sleep(Duration::from_millis(350)).await,
            }
        }
    }
}
