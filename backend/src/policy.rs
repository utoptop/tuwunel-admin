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
use std::collections::HashSet;
use tokio::sync::OwnedMutexGuard;

const MAX_LOCAL_RULES: usize = 8;
const MAX_SIZE_BYTES: u64 = 9_007_199_254_740_991;

fn default_true() -> bool {
    true
}
fn default_local_days() -> u64 {
    90
}
pub fn format_size_bytes(bytes: u64) -> String {
    if bytes == 0 {
        return "全部文件".into();
    }
    const KB: f64 = 1024.0;
    const MB: f64 = 1024.0 * 1024.0;
    const GB: f64 = 1024.0 * 1024.0 * 1024.0;
    let b = bytes as f64;
    if b >= GB {
        let v = b / GB;
        if (v - v.round()).abs() < 0.01 {
            format!("> {} GB", v.round() as u64)
        } else {
            format!("> {v:.2} GB")
        }
    } else if b >= MB {
        let v = b / MB;
        if (v - v.round()).abs() < 0.01 {
            format!("> {} MB", v.round() as u64)
        } else {
            format!("> {v:.1} MB")
        }
    } else if b >= KB {
        format!("> {:.1} KB", b / KB)
    } else {
        format!("> {bytes} B")
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalRule {
    pub size_gt: u64,
    pub days: u64,
    #[serde(default)]
    pub label: String,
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
    #[serde(default = "default_local_days")]
    pub local_days: u64,
    pub remote_days: u64,
    pub interval_hours: u64,
    #[serde(default)]
    pub size_gt: u64,
    pub keep_profiles: bool,
    #[serde(default = "default_true")]
    pub clean_local: bool,
    #[serde(default = "default_true")]
    pub clean_remote: bool,
    #[serde(default)]
    pub local_rules: Vec<LocalRule>,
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
            local_rules: vec![LocalRule {
                size_gt: 0,
                days: 90,
                label: String::new(),
            }],
        }
    }
}
impl Settings {
    pub fn effective_local_rules(&self) -> Vec<LocalRule> {
        let mut rules = if self.local_rules.is_empty() {
            vec![LocalRule {
                size_gt: self.size_gt,
                days: self.local_days.max(1),
                label: String::new(),
            }]
        } else {
            self.local_rules.clone()
        };
        rules.sort_by(|a, b| b.size_gt.cmp(&a.size_gt));
        rules
    }
    pub fn normalize_and_validate(&mut self) -> Result<()> {
        let max_days = now() / 86400000 - 1;
        if self.remote_days == 0
            || self.remote_days > max_days
            || !(1..=8760).contains(&self.interval_hours)
            || self.size_gt > MAX_SIZE_BYTES
        {
            return Err(AppError::new(
                400,
                "策略参数超出范围：天数必须为正且截止时间晚于 1970 年，间隔为 1–8760 小时",
            ));
        }
        if self.enabled && !self.clean_local && !self.clean_remote {
            return Err(AppError::new(
                400,
                "请至少勾选「清理到期的本服上传」或「清理联邦缓存」之一",
            ));
        }
        if self.local_rules.is_empty() {
            if self.local_days == 0 || self.local_days > max_days {
                return Err(AppError::new(
                    400,
                    "策略参数超出范围：本服上传保留天数必须为正且截止时间晚于 1970 年",
                ));
            }
            self.local_rules = vec![LocalRule {
                size_gt: self.size_gt,
                days: self.local_days,
                label: String::new(),
            }];
            return Ok(());
        }
        if self.local_rules.len() > MAX_LOCAL_RULES {
            return Err(AppError::new(
                400,
                format!("本服上传大小分级规则最多支持 {MAX_LOCAL_RULES} 档"),
            ));
        }
        let mut seen_sizes = HashSet::new();
        for rule in &mut self.local_rules {
            rule.label = rule.label.trim().to_owned();
            if rule.label.chars().count() > 64 {
                return Err(AppError::new(400, "档位备注长度不能超过 64 个字符"));
            }
            if rule.days == 0 || rule.days > max_days || rule.size_gt > MAX_SIZE_BYTES {
                return Err(AppError::new(
                    400,
                    "分级规则参数超出范围：保留天数必须为正，文件大小必须为有效字节数",
                ));
            }
            if !seen_sizes.insert(rule.size_gt) {
                return Err(AppError::new(
                    400,
                    format!(
                        "存在重复的文件大小阈值档位（{}），请合并或修改",
                        format_size_bytes(rule.size_gt)
                    ),
                ));
            }
        }
        // Sort largest size threshold first so each tier cleans progressively smaller files.
        self.local_rules.sort_by(|a, b| b.size_gt.cmp(&a.size_gt));
        for pair in self.local_rules.windows(2) {
            let larger = &pair[0];
            let smaller = &pair[1];
            if larger.days >= smaller.days {
                return Err(AppError::new(
                    400,
                    format!(
                        "规则冲突：{} 档位的保留天数（{} 天）必须小于 {} 档位（{} 天），否则大文件会被较小档位提前覆盖清理",
                        format_size_bytes(larger.size_gt),
                        larger.days,
                        format_size_bytes(smaller.size_gt),
                        smaller.days
                    ),
                ));
            }
        }
        if let Some(base) = self.local_rules.last() {
            self.local_days = base.days;
            self.size_gt = base.size_gt;
        }
        Ok(())
    }
    pub fn validate(&self) -> Result<()> {
        let mut cloned = self.clone();
        cloned.normalize_and_validate()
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
pub fn credential_summary(policy: Option<&Policy>) -> (bool, &'static str, Option<String>) {
    let has_oauth = policy
        .and_then(|p| p.oauth_credential.as_deref())
        .is_some_and(|v| !v.is_empty());
    let has_static = policy
        .and_then(|p| p.credential.as_deref())
        .is_some_and(|v| !v.is_empty());
    let kind = if has_oauth {
        "oauth"
    } else if has_static {
        "token"
    } else {
        "none"
    };
    (
        has_oauth || has_static,
        kind,
        policy.and_then(|p| p.owner.clone()),
    )
}
pub fn public(
    policy: Option<&Policy>,
    running: bool,
    runtime: Option<&RuntimeStatus>,
    sweep_timeout_seconds: u64,
) -> Value {
    let effective_rules = policy
        .map(|p| p.settings.effective_local_rules())
        .unwrap_or_else(|| Settings::default().effective_local_rules());
    let mut value = policy
        .map(|p| serde_json::to_value(p).unwrap())
        .unwrap_or_else(|| serde_json::to_value(Settings::default()).unwrap());
    let object = value.as_object_mut().unwrap();
    object.remove("credential");
    object.remove("oauthCredential");
    let (has_credential, cred_type, _) = credential_summary(policy);
    object.insert("localRules".into(), json!(effective_rules));
    object.insert("hasCredential".into(), json!(has_credential));
    object.insert("credentialType".into(), json!(cred_type));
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
pub async fn persist_rotated_oauth(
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
pub struct BackgroundAuth {
    pub token: String,
    pub oauth: Option<OAuthSession>,
    pub credential_type: &'static str,
    pub owner: Option<String>,
}
impl BackgroundAuth {
    pub async fn ensure_fresh(&mut self, state: &AppState, origin: &str) -> Result<()> {
        if let Some(oauth) = self.oauth.as_mut() {
            let (fresh, rotated) = oauth.current_with_status(&state.config, origin).await?;
            if rotated {
                let _ = persist_rotated_oauth(state, origin, oauth).await?;
            }
            self.token = fresh;
        }
        Ok(())
    }
}
pub async fn resolve_background_auth(
    state: &AppState,
    origin: &str,
    matrix: &Matrix,
    fallback_token: Option<(String, String)>,
) -> Result<BackgroundAuth> {
    let key = origin.to_owned();
    let (sealed_oauth, sealed_static, stored_owner) =
        store::access(&state.store, false, move |s| {
            let p = s.data.policies.get(&key);
            Ok((
                p.and_then(|p| p.oauth_credential.clone())
                    .filter(|v| !v.is_empty()),
                p.and_then(|p| p.credential.clone())
                    .filter(|v| !v.is_empty()),
                p.and_then(|p| p.owner.clone()),
            ))
        })
        .await?;

    let mut auth = if let Some(sealed) = sealed_oauth {
        let raw = store::access(&state.store, false, move |s| s.unseal(&sealed)).await?;
        let mut oauth: OAuthSession = serde_json::from_str(&raw)
            .map_err(|_| AppError::new(500, "OIDC 后台凭据格式无效，请重新授权"))?;
        let (tok, rotated) = oauth.current_with_status(&state.config, origin).await?;
        if rotated {
            let _ = persist_rotated_oauth(state, origin, &oauth).await?;
        }
        BackgroundAuth {
            token: tok,
            oauth: Some(oauth),
            credential_type: "oauth",
            owner: stored_owner,
        }
    } else if let Some(sealed) = sealed_static {
        let tok = store::access(&state.store, false, move |s| s.unseal(&sealed)).await?;
        BackgroundAuth {
            token: tok,
            oauth: None,
            credential_type: "token",
            owner: stored_owner,
        }
    } else if let Some((tok, actor)) = fallback_token {
        BackgroundAuth {
            token: tok,
            oauth: None,
            credential_type: "session",
            owner: Some(actor),
        }
    } else {
        return Err(AppError::new(
            400,
            "请先授权 OIDC 后台自动续期凭据或在媒体生命周期中保存独立管理员令牌",
        ));
    };

    match matrix.verify(&auth.token).await {
        Ok(id) => auth.owner = Some(id),
        Err(err) if err.status == StatusCode::UNAUTHORIZED => {
            if let Some(oauth) = auth.oauth.as_mut().filter(|o| o.has_refresh()) {
                auth.token = oauth.force_refresh(&state.config, origin).await?;
                let _ = persist_rotated_oauth(state, origin, oauth).await?;
                auth.owner = Some(matrix.verify(&auth.token).await?);
            } else {
                return Err(err);
            }
        }
        Err(err) => return Err(err),
    }
    Ok(auth)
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
    state.config.s3.check_sweep(
        origin,
        policy.settings.keep_profiles,
        policy.settings.clean_remote,
    )?;
    Ok(Some((guard, policy)))
}
fn build_step_items(settings: &Settings) -> Vec<Value> {
    let rules = settings.effective_local_rules();
    let mut step_items: Vec<Value> = Vec::new();
    if settings.clean_local {
        for (idx, rule) in rules.iter().enumerate() {
            let title = if rule.label.is_empty() {
                format!(
                    "本服上传 · 所有存储 · {} · 保留 {} 天",
                    format_size_bytes(rule.size_gt),
                    rule.days
                )
            } else {
                format!(
                    "本服上传 · 所有存储 · {}（{} · 保留 {} 天）",
                    rule.label,
                    format_size_bytes(rule.size_gt),
                    rule.days
                )
            };
            step_items.push(json!({
                "id": format!("local-{idx}"),
                "kind": "local",
                "title": title,
                "sizeGt": rule.size_gt,
                "days": rule.days,
                "status": "pending",
                "deleted": 0,
                "durationMs": null,
                "deletedMedia": [],
            }));
        }
    }
    if settings.clean_remote {
        step_items.push(json!({
            "id": "remote",
            "kind": "remote",
            "title": format!("联邦缓存 · 保留 {} 天", settings.remote_days),
            "days": settings.remote_days,
            "status": "pending",
            "deleted": 0,
            "durationMs": null,
        }));
    }
    step_items
}
async fn execute(
    state: AppState,
    origin: String,
    mut policy: Policy,
    _guard: OwnedMutexGuard<()>,
) -> Result<Value> {
    let started = now();
    let mut counts = json!({});
    let (_, initial_cred_type, _) = credential_summary(Some(&policy));
    let mut credential_type = initial_cred_type;
    let rules = policy.settings.effective_local_rules();
    let scope = match (policy.settings.clean_local, policy.settings.clean_remote) {
        (true, false) => state.config.s3.upload_scope(&origin),
        (false, true) => "联邦缓存",
        _ => "本服上传和联邦缓存 · 所有已配置存储",
    };
    let mut step_items = build_step_items(&policy.settings);
    let total_steps = step_items.len();
    let mut completed_steps = 0usize;
    let mut total_deleted = 0u64;
    let mut deleted_media_samples: Vec<String> = Vec::new();

    let live_snapshot = |completed: usize, total_del: u64, counts: &Value, steps: &[Value]| {
        let pct = if total_steps == 0 {
            100
        } else {
            ((completed * 100) / total_steps).min(100)
        };
        json!({
            "totalSteps": total_steps,
            "storageScope":scope,
            "completedSteps": completed,
            "percent": pct,
            "deleteOldMedia": counts.get("deleteOldMedia").cloned().unwrap_or(Value::Null),
            "purgeRemote": counts.get("purgeRemote").cloned().unwrap_or(Value::Null),
            "totalDeleted": total_del,
            "steps": steps,
        })
    };

    state.policy_runtime.lock().await.insert(
        origin.clone(),
        RuntimeStatus {
            started_at: started,
            stage: "正在校验后台调度凭据…".into(),
            counts: live_snapshot(0, 0, &counts, &step_items),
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
        let mut auth = resolve_background_auth(&state, &origin, &matrix, None).await?;
        credential_type = auth.credential_type;
        // Long-running storage sweeps (e.g., S3/R2 remote-cache scans) use a dedicated wide timeout.
        let sweep_timeout = Some(state.config.limits.sweep_timeout_seconds);
        let mut step_cursor = 0usize;
        if policy.settings.clean_local {
            let mut local_total = 0u64;
            let mut tier_results = Vec::with_capacity(rules.len());
            for (idx, rule) in rules.iter().enumerate() {
                if idx > 0 {
                    auth.ensure_fresh(&state, &origin).await?;
                }
                let step_start = now();
                if let Some(step) = step_items.get_mut(step_cursor) {
                    step["status"] = json!("running");
                }
                let stage = if rules.len() > 1 {
                    let tag = if rule.label.is_empty() {
                        format_size_bytes(rule.size_gt)
                    } else {
                        format!("{} · {}", rule.label, format_size_bytes(rule.size_gt))
                    };
                    format!(
                        "正在清理本服上传（第 {}/{} 档：{} · 保留 {} 天）…",
                        idx + 1,
                        rules.len(),
                        tag,
                        rule.days
                    )
                } else {
                    "正在清理到期的本服上传…".to_owned()
                };
                set_stage(
                    &state,
                    &origin,
                    &stage,
                    &live_snapshot(completed_steps, total_deleted, &counts, &step_items),
                )
                .await;
                let cutoff = started.saturating_sub(rule.days * 86400000);
                let path = format!(
                    "/_synapse/admin/v1/media/delete?before_ts={cutoff}&size_gt={}&keep_profiles={}",
                    rule.size_gt, policy.settings.keep_profiles
                );
                let local = matrix
                    .request_with_timeout(
                        &auth.token,
                        Method::POST,
                        &path,
                        Some(&json!({})),
                        sweep_timeout,
                    )
                    .await;
                let local = match local {
                    Ok(v) => v,
                    Err(e) => {
                        if let Some(step) = step_items.get_mut(step_cursor) {
                            step["status"] = json!("failed");
                            step["durationMs"] = json!(now().saturating_sub(step_start));
                            step["error"] = json!(e.message);
                        }
                        return Err(e);
                    }
                };
                let deleted = local.get("total").and_then(Value::as_u64).unwrap_or(0);
                let sample_ids: Vec<String> = local
                    .get("deleted_media")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .take(30)
                            .map(str::to_owned)
                            .collect()
                    })
                    .unwrap_or_default();
                for id in &sample_ids {
                    if deleted_media_samples.len() < 50 {
                        deleted_media_samples.push(id.clone());
                    }
                }
                local_total = local_total.saturating_add(deleted);
                total_deleted = total_deleted.saturating_add(deleted);
                completed_steps += 1;
                if let Some(step) = step_items.get_mut(step_cursor) {
                    step["status"] = json!("done");
                    step["deleted"] = json!(deleted);
                    step["durationMs"] = json!(now().saturating_sub(step_start));
                    step["deletedMedia"] = json!(sample_ids);
                }
                step_cursor += 1;
                tier_results.push(json!({
                    "sizeGt": rule.size_gt,
                    "days": rule.days,
                    "label": rule.label,
                    "deleted": deleted,
                }));
                counts["deleteOldMedia"] = json!(local_total);
                if rules.len() > 1 {
                    counts["localTiers"] = json!(tier_results);
                }
                set_stage(
                    &state,
                    &origin,
                    &format!("已完成 {completed_steps}/{total_steps} 步 · 累计清理 {total_deleted} 个文件"),
                    &live_snapshot(completed_steps, total_deleted, &counts, &step_items),
                )
                .await;
            }
        }
        if policy.settings.clean_remote {
            let step_start = now();
            if let Some(step) = step_items.get_mut(step_cursor) {
                step["status"] = json!("running");
            }
            set_stage(
                &state,
                &origin,
                "正在清理联邦缓存（对象存储逐条扫描可能耗时较长）…",
                &live_snapshot(completed_steps, total_deleted, &counts, &step_items),
            )
            .await;
            auth.ensure_fresh(&state, &origin).await?;
            let cutoff = started.saturating_sub(policy.settings.remote_days * 86400000);
            let remote = matrix
                .request_with_timeout(
                    &auth.token,
                    Method::POST,
                    &format!("/_synapse/admin/v1/purge_media_cache?before_ts={cutoff}"),
                    Some(&json!({})),
                    sweep_timeout,
                )
                .await;
            let remote = match remote {
                Ok(v) => v,
                Err(e) => {
                    if let Some(step) = step_items.get_mut(step_cursor) {
                        step["status"] = json!("failed");
                        step["durationMs"] = json!(now().saturating_sub(step_start));
                        step["error"] = json!(e.message);
                    }
                    return Err(e);
                }
            };
            let deleted = remote.get("deleted").and_then(Value::as_u64).unwrap_or(0);
            total_deleted = total_deleted.saturating_add(deleted);
            completed_steps += 1;
            if let Some(step) = step_items.get_mut(step_cursor) {
                step["status"] = json!("done");
                step["deleted"] = json!(deleted);
                step["durationMs"] = json!(now().saturating_sub(step_start));
            }
            counts["purgeRemote"] = json!(deleted);
            set_stage(
                &state,
                &origin,
                &format!(
                    "已完成 {completed_steps}/{total_steps} 步 · 累计清理 {total_deleted} 个文件"
                ),
                &live_snapshot(completed_steps, total_deleted, &counts, &step_items),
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
            Err(AppError::new(409, "已手动停止本次媒体生命周期清理"))
        }
    };
    state.policy_cancel.lock().await.remove(&origin);
    state.policy_runtime.lock().await.remove(&origin);
    let ok = result.is_ok();
    let duration_ms = now().saturating_sub(started);
    let (mut last_result, audit_detail_text) = match result {
        Ok(()) => {
            let local_n = counts
                .get("deleteOldMedia")
                .and_then(Value::as_u64)
                .map(|v| {
                    if rules.len() > 1 {
                        format!("本服上传 {v} 个（{} 档）", rules.len())
                    } else {
                        format!("本服上传 {v} 个")
                    }
                })
                .unwrap_or_else(|| "本服上传跳过".into());
            let remote_n = counts
                .get("purgeRemote")
                .and_then(Value::as_u64)
                .map(|v| format!("联邦缓存 {v} 个"))
                .unwrap_or_else(|| "联邦缓存跳过".into());
            let detail = format!(
                "共清理 {total_deleted} 个（{local_n} · {remote_n}）· 耗时 {:.1}s",
                duration_ms as f64 / 1000.0
            );
            (
                json!({
                    "ok": true,
                    "canceled": false,
                    "counts": counts,
                    "totalDeleted": total_deleted,
                    "steps": step_items,
                    "deletedMedia": deleted_media_samples,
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
                    "totalDeleted": total_deleted,
                    "steps": step_items,
                    "deletedMedia": deleted_media_samples,
                    "error": error_msg,
                    "durationMs": duration_ms,
                    "credentialType": credential_type
                }),
                detail,
            )
        }
    };
    last_result["storageScope"] = json!(scope);
    let audit_detail_text = format!("{scope} · {audit_detail_text}");
    let mut history_entry = last_result.clone();
    history_entry["at"] = json!(started);
    policy.history.insert(0, history_entry);
    policy.history.truncate(10);
    policy.last_result = Some(last_result);
    policy.last_run = Some(started);
    policy.next_run = now() + policy.settings.interval_hours * 3600000;
    let sweep_timeout = state.config.limits.sweep_timeout_seconds;
    let response = store::access(&state.store, true, move |s| {
        // Keep the latest rotated OAuth credential if it was updated during the run.
        if let Some(current_stored) = s.data.policies.get(&origin) {
            policy.oauth_credential = current_stored.oauth_credential.clone();
            policy.credential = current_stored.credential.clone();
        }
        let response = public(Some(&policy), false, None, sweep_timeout);
        s.audit_detail(
            &origin,
            policy.owner.as_deref().unwrap_or("scheduler"),
            "媒体生命周期清理",
            &origin,
            if ok { "success" } else { "failed" },
            &audit_detail_text,
        );
        s.data.policies.insert(origin, policy);
        Ok(response)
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
    let initial_steps = build_step_items(&policy.settings);
    let runtime = RuntimeStatus {
        started_at: now(),
        stage: "已挂起至后台，正在启动清理任务…".into(),
        counts: json!({
            "totalSteps": initial_steps.len(),
            "completedSteps": 0,
            "percent": 0,
            "totalDeleted": 0,
            "steps": initial_steps,
        }),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tiered_rules_sort_descending_and_reject_conflicts() {
        let mut s = Settings {
            enabled: true,
            local_days: 90,
            remote_days: 30,
            interval_hours: 24,
            size_gt: 0,
            keep_profiles: true,
            clean_local: true,
            clean_remote: true,
            local_rules: vec![
                LocalRule {
                    size_gt: 0,
                    days: 90,
                    label: "小文件".into(),
                },
                LocalRule {
                    size_gt: 300 * 1024 * 1024,
                    days: 7,
                    label: "超大视频".into(),
                },
                LocalRule {
                    size_gt: 50 * 1024 * 1024,
                    days: 30,
                    label: "中大文件".into(),
                },
            ],
        };
        s.normalize_and_validate().unwrap();
        assert_eq!(s.local_rules[0].size_gt, 300 * 1024 * 1024);
        assert_eq!(s.local_rules[1].size_gt, 50 * 1024 * 1024);
        assert_eq!(s.local_rules[2].size_gt, 0);
        assert_eq!(s.local_days, 90);
        assert_eq!(s.size_gt, 0);

        // Larger tier with longer retention than smaller tier must be rejected.
        let mut invalid = s.clone();
        invalid.local_rules[0].days = 45;
        assert!(invalid.normalize_and_validate().is_err());

        // Duplicate size threshold must be rejected.
        let mut dup = s.clone();
        dup.local_rules[1].size_gt = 300 * 1024 * 1024;
        assert!(dup.normalize_and_validate().is_err());
    }

    #[test]
    fn legacy_single_rule_migrates_cleanly() {
        let mut legacy = Settings {
            enabled: true,
            local_days: 60,
            remote_days: 14,
            interval_hours: 12,
            size_gt: 10 * 1024 * 1024,
            keep_profiles: true,
            clean_local: true,
            clean_remote: false,
            local_rules: Vec::new(),
        };
        legacy.normalize_and_validate().unwrap();
        assert_eq!(legacy.local_rules.len(), 1);
        assert_eq!(legacy.local_rules[0].size_gt, 10 * 1024 * 1024);
        assert_eq!(legacy.local_rules[0].days, 60);
    }
}
