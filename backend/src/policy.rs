use crate::{
    app::AppState,
    authentication::OAuthSession,
    error::{AppError, Result},
    matrix::Matrix,
    store::{self, now},
};
use axum::http::StatusCode;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::OwnedMutexGuard;

fn default_true() -> bool {
    true
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
    pub started_at: u64,
    pub stage: String,
    pub counts: Value,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub enabled: bool,
    pub local_days: u64,
    pub remote_days: u64,
    pub interval_hours: u64,
    pub size_gt: u64,
    pub keep_profiles: bool,
    #[serde(default = "default_true")]
    pub clean_local: bool,
    #[serde(default = "default_true")]
    pub clean_remote: bool,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: false,
            local_days: 90,
            remote_days: 30,
            interval_hours: 24,
            size_gt: 0,
            keep_profiles: true,
            clean_local: true,
            clean_remote: true,
        }
    }
}
impl Settings {
    pub fn validate(&self) -> Result<()> {
        let max_days = now() / 86400000 - 1;
        if self.local_days == 0
            || self.remote_days == 0
            || self.local_days > max_days
            || self.remote_days > max_days
            || !(1..=8760).contains(&self.interval_hours)
            || self.size_gt > 9_007_199_254_740_991
        {
            return Err(AppError::new(
                400,
                "策略参数超出范围：天数必须为正且截止时间晚于 1970 年，间隔为 1–8760 小时",
            ));
        }
        if self.enabled && !self.clean_local && !self.clean_remote {
            return Err(AppError::new(
                400,
                "请至少勾选「清理本地到期媒体」或「清理远程媒体缓存」之一",
            ));
        }
        Ok(())
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    #[serde(flatten)]
    pub settings: Settings,
    pub credential: Option<String>,
    #[serde(default)]
    pub oauth_credential: Option<String>,
    pub owner: Option<String>,
    pub homeserver: String,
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
    policy: Option<&Policy>,
    running: bool,
    runtime: Option<&RuntimeStatus>,
    sweep_timeout_seconds: u64,
) -> Value {
    let mut value = policy
        .map(|p| serde_json::to_value(p).unwrap())
        .unwrap_or_else(|| serde_json::to_value(Settings::default()).unwrap());
    let object = value.as_object_mut().unwrap();
    let credential = object.remove("credential");
    let oauth_credential = object.remove("oauthCredential");
    let has_static = credential.is_some_and(|v| v.as_str().is_some_and(|v| !v.is_empty()));
    let has_oauth = oauth_credential.is_some_and(|v| v.as_str().is_some_and(|v| !v.is_empty()));
    object.insert("hasCredential".into(), json!(has_oauth || has_static));
    object.insert(
        "credentialType".into(),
        json!(if has_oauth {
            "oauth"
        } else if has_static {
            "token"
        } else {
            "none"
        }),
    );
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
    let mut map = state.policy_runtime.lock().await;
    if let Some(rt) = map.get_mut(origin) {
        rt.stage = stage.to_owned();
        rt.counts = counts.clone();
    }
}
async fn persist_rotated_oauth(
    state: &AppState,
    origin: &str,
    oauth: &OAuthSession,
) -> Result<String> {
    let key = origin.to_owned();
    let raw = serde_json::to_string(oauth).map_err(AppError::internal)?;
    store::access(&state.store, true, move |s| {
        let sealed = s.seal(&raw)?;
        if let Some(p) = s.data.policies.get_mut(&key) {
            p.oauth_credential = Some(sealed.clone());
        }
        Ok(sealed)
    })
    .await
}
async fn prepare(
    state: &AppState,
    origin: &str,
    force: bool,
) -> Result<Option<(OwnedMutexGuard<()>, Policy)>> {
    let mutex = state.policy_lock(origin).await;
    let guard = mutex
        .try_lock_owned()
        .map_err(|_| AppError::new(409, "媒体清理正在后台执行或策略正在保存"))?;
    let key = origin.to_owned();
    let policy = store::access(&state.store, false, move |s| {
        Ok(s.data.policies.get(&key).cloned())
    })
    .await?;
    let Some(policy) = policy.filter(|p| p.settings.enabled) else {
        return if force {
            Err(AppError::new(400, "请先保存并启用策略"))
        } else {
            Ok(None)
        };
    };
    if !force && now() < policy.next_run {
        return Ok(None);
    }
    Ok(Some((guard, policy)))
}
async fn execute(
    state: AppState,
    origin: String,
    mut policy: Policy,
    _guard: OwnedMutexGuard<()>,
) -> Result<Value> {
    let started = now();
    let mut counts = json!({});
    let credential_type = if policy
        .oauth_credential
        .as_deref()
        .is_some_and(|v| !v.is_empty())
    {
        "oauth"
    } else {
        "token"
    };
    state.policy_runtime.lock().await.insert(
        origin.clone(),
        RuntimeStatus {
            started_at: started,
            stage: "正在校验后台调度凭据…".into(),
            counts: counts.clone(),
        },
    );
    let (cancel_tx, mut cancel_rx) = tokio::sync::watch::channel(false);
    state
        .policy_cancel
        .lock()
        .await
        .insert(origin.clone(), cancel_tx);
    let mut canceled = false;
    let sweep_fut = async {
        // Reapply current address policy for every run, including migrated jobs.
        let matrix = Matrix::new(&state.config, &origin)?;
        let mut active_oauth: Option<OAuthSession> = None;
        let mut token = if let Some(sealed_oauth) =
            policy.oauth_credential.clone().filter(|v| !v.is_empty())
        {
            let raw = store::access(&state.store, false, move |s| s.unseal(&sealed_oauth)).await?;
            let mut oauth: OAuthSession = serde_json::from_str(&raw)
                .map_err(|_| AppError::new(500, "OIDC 后台凭据格式无效，请重新授权"))?;
            let (tok, rotated) = oauth.current_with_status(&state.config, &origin).await?;
            if rotated {
                policy.oauth_credential =
                    Some(persist_rotated_oauth(&state, &origin, &oauth).await?);
            }
            active_oauth = Some(oauth);
            tok
        } else {
            let credential = policy
                .credential
                .clone()
                .filter(|v| !v.is_empty())
                .ok_or_else(|| AppError::new(400, "请重新授权 OIDC 后台凭据或保存策略令牌"))?;
            store::access(&state.store, false, move |s| s.unseal(&credential)).await?
        };
        match matrix.verify(&token).await {
            Ok(_) => {}
            Err(err) if err.status == StatusCode::UNAUTHORIZED => {
                if let Some(oauth) = active_oauth.as_mut().filter(|o| o.has_refresh()) {
                    token = oauth.force_refresh(&state.config, &origin).await?;
                    policy.oauth_credential =
                        Some(persist_rotated_oauth(&state, &origin, oauth).await?);
                    matrix.verify(&token).await?;
                } else {
                    return Err(err);
                }
            }
            Err(err) => return Err(err),
        }
        // Long-running storage sweeps (e.g., S3/R2 remote-cache scans) use a dedicated wide timeout.
        let sweep_timeout = Some(state.config.limits.sweep_timeout_seconds);
        if policy.settings.clean_local {
            set_stage(&state, &origin, "正在清理本地到期媒体…", &counts).await;
            let cutoff = started.saturating_sub(policy.settings.local_days * 86400000);
            let path = format!(
                "/_synapse/admin/v1/media/delete?before_ts={cutoff}&size_gt={}&keep_profiles={}",
                policy.settings.size_gt, policy.settings.keep_profiles
            );
            let local = matrix
                .request_with_timeout(&token, Method::POST, &path, Some(&json!({})), sweep_timeout)
                .await?;
            counts["deleteOldMedia"] = local.get("total").cloned().unwrap_or(json!(0));
        }
        if policy.settings.clean_remote {
            set_stage(
                &state,
                &origin,
                "正在清理远程媒体缓存（对象存储逐条扫描可能耗时较长）…",
                &counts,
            )
            .await;
            if let Some(oauth) = active_oauth.as_mut() {
                let (fresh, rotated) = oauth.current_with_status(&state.config, &origin).await?;
                if rotated {
                    policy.oauth_credential =
                        Some(persist_rotated_oauth(&state, &origin, oauth).await?);
                }
                token = fresh;
            }
            let cutoff = started.saturating_sub(policy.settings.remote_days * 86400000);
            let remote = matrix
                .request_with_timeout(
                    &token,
                    Method::POST,
                    &format!("/_synapse/admin/v1/purge_media_cache?before_ts={cutoff}"),
                    Some(&json!({})),
                    sweep_timeout,
                )
                .await?;
            counts["purgeRemote"] = remote.get("deleted").cloned().unwrap_or(json!(0));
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
            Err(AppError::new(409, "已手动停止本次媒体生命周期清理"))
        }
    };
    state.policy_cancel.lock().await.remove(&origin);
    state.policy_runtime.lock().await.remove(&origin);
    let ok = result.is_ok();
    let duration_ms = now().saturating_sub(started);
    let (last_result, audit_detail_text) = match result {
        Ok(()) => {
            let local_n = counts
                .get("deleteOldMedia")
                .and_then(Value::as_u64)
                .map(|v| format!("本地 {v} 个"))
                .unwrap_or_else(|| "本地跳过".into());
            let remote_n = counts
                .get("purgeRemote")
                .and_then(Value::as_u64)
                .map(|v| format!("远程缓存 {v} 个"))
                .unwrap_or_else(|| "远程跳过".into());
            let detail = format!(
                "{local_n} · {remote_n} · 耗时 {:.1}s",
                duration_ms as f64 / 1000.0
            );
            (
                json!({
                    "ok": true,
                    "canceled": false,
                    "counts": counts,
                    "durationMs": duration_ms,
                    "credentialType": credential_type
                }),
                detail,
            )
        }
        Err(e) => {
            let is_timeout = !canceled
                && (e.status == StatusCode::GATEWAY_TIMEOUT
                    || e.status == StatusCode::REQUEST_TIMEOUT
                    || e.message.to_lowercase().contains("timed out"));
            let error_msg = if is_timeout
                && !e.message.contains("request_timeout")
                && !e.message.contains("sweep_timeout")
            {
                format!(
                    "{}（提示：若媒体托管在 S3/R2 等对象存储，请确保反向代理与 Tuwunel 的 [global.http] request_timeout 足够长）",
                    e.message
                )
            } else {
                e.message
            };
            let detail = format!("{}（耗时 {:.1}s）", error_msg, duration_ms as f64 / 1000.0);
            (
                json!({
                    "ok": false,
                    "canceled": canceled,
                    "counts": counts,
                    "error": error_msg,
                    "durationMs": duration_ms,
                    "credentialType": credential_type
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
    policy.next_run = now() + policy.settings.interval_hours * 3600000;
    let response = public(
        Some(&policy),
        false,
        None,
        state.config.limits.sweep_timeout_seconds,
    );
    store::access(&state.store, true, move |s| {
        s.audit_detail(
            &origin,
            policy.owner.as_deref().unwrap_or("scheduler"),
            "媒体生命周期清理",
            &origin,
            if ok { "success" } else { "failed" },
            &audit_detail_text,
        );
        s.data.policies.insert(origin, policy);
        Ok(())
    })
    .await?;
    Ok(response)
}
pub async fn cancel(state: &AppState, origin: &str, actor: &str) -> Result<Value> {
    let tx = state.policy_cancel.lock().await.get(origin).cloned();
    let Some(tx) = tx else {
        return Err(AppError::new(409, "当前没有正在运行的媒体生命周期清理任务"));
    };
    let _ = tx.send(true);
    let origin_owned = origin.to_owned();
    let actor_owned = actor.to_owned();
    store::access(&state.store, true, move |s| {
        s.audit_detail(
            &origin_owned,
            &actor_owned,
            "停止媒体生命周期清理",
            &origin_owned,
            "success",
            "已发出中止信号，正在释放任务锁",
        );
        Ok(())
    })
    .await?;
    Ok(json!({"ok": true}))
}
pub async fn spawn(state: AppState, origin: String, force: bool) -> Result<Value> {
    let Some((guard, policy)) = prepare(&state, &origin, force).await? else {
        return Ok(Value::Null);
    };
    let runtime = RuntimeStatus {
        started_at: now(),
        stage: "已挂起至后台，正在启动清理任务…".into(),
        counts: json!({}),
    };
    state
        .policy_runtime
        .lock()
        .await
        .insert(origin.clone(), runtime.clone());
    let response = public(
        Some(&policy),
        true,
        Some(&runtime),
        state.config.limits.sweep_timeout_seconds,
    );
    tokio::spawn(async move {
        let _ = execute(state, origin, policy, guard).await;
    });
    Ok(response)
}
pub async fn run(state: AppState, origin: String, force: bool) -> Result<Value> {
    let Some((guard, policy)) = prepare(&state, &origin, force).await? else {
        return Ok(Value::Null);
    };
    execute(state, origin, policy, guard).await
}
pub fn start(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(
            state.config.scheduler.poll_seconds,
        ));
        loop {
            interval.tick().await;
            let due = store::access(&state.store, false, |s| {
                Ok(s.data
                    .policies
                    .iter()
                    .filter(|(_, p)| p.settings.enabled && now() >= p.next_run)
                    .map(|(k, _)| k.clone())
                    .collect::<Vec<_>>())
            })
            .await;
            if let Ok(due) = due {
                // Bounded, independent per-origin work. A slow homeserver cannot
                // prevent other servers' jobs or foreground requests from running.
                let mut jobs = tokio::task::JoinSet::new();
                for origin in due {
                    if jobs.len() >= 4 {
                        let _ = jobs.join_next().await;
                    }
                    let state = state.clone();
                    jobs.spawn(async move {
                        let _ = run(state, origin, false).await;
                    });
                }
                while jobs.join_next().await.is_some() {}
            }
        }
    })
}
