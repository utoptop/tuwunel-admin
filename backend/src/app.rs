use crate::{
    authentication::{self, Discovery, OAuthSession, Pending},
    catalog::{self, AdminRequest, Endpoint},
    config::Config,
    error::{AppError, Result},
    history::{self, HistoryPolicy, HistorySettings},
    matrix::Matrix,
    policy::{self, Policy, Settings},
    store::{self, SharedStore, Store, now, random_hex},
};
use axum::{
    Json, Router,
    body::Body,
    extract::{
        ConnectInfo, DefaultBodyLimit, FromRequest, Request, State, rejection::JsonRejection,
    },
    http::{HeaderMap, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex as StdMutex},
};
use subtle::ConstantTimeEq;
use tokio::sync::{Mutex, RwLock};
use tower_http::services::{ServeDir, ServeFile};

#[derive(Clone)]
pub struct Session {
    pub token: String,
    pub owned: bool,
    pub user_id: String,
    pub csrf: String,
    pub expires: u64,
    pub verified: u64,
    pub matrix: Matrix,
    pub oauth: Option<Arc<Mutex<OAuthSession>>>,
    pub verify_lock: Arc<Mutex<()>>,
}
#[derive(Serialize, Deserialize)]
struct PersistedSession {
    token: String,
    owned: bool,
    user_id: String,
    csrf: String,
    expires: u64,
    origin: String,
    oauth: Option<OAuthSession>,
}
impl Session {
    async fn to_persisted(&self) -> PersistedSession {
        let oauth = match &self.oauth {
            Some(oauth) => Some(oauth.lock().await.clone()),
            None => None,
        };
        PersistedSession {
            token: self.token.clone(),
            owned: self.owned,
            user_id: self.user_id.clone(),
            csrf: self.csrf.clone(),
            expires: self.expires,
            origin: self.matrix.origin.clone(),
            oauth,
        }
    }
}
pub struct Inner {
    pub config: Config,
    pub s3: crate::s3::Monitor,
    pub store: SharedStore,
    pub catalog: HashMap<String, Endpoint>,
    sessions: RwLock<HashMap<String, Session>>,
    pub attempts: Mutex<HashMap<IpAddr, Vec<u64>>>,
    pub discovery_attempts: Mutex<HashMap<IpAddr, Vec<u64>>>,
    pub discovery: Mutex<HashMap<String, Discovery>>,
    pub pending_auth: Mutex<HashMap<String, Pending>>,
    pub registration_lock: Mutex<()>,
    pub avatar_limit: tokio::sync::Semaphore,
    pub directory_cache: Mutex<HashMap<String, crate::bridges::Directory>>,
    pub directory_lock: Mutex<()>,
    pub cleanup_plans: Mutex<HashMap<String, crate::bridges::Plan>>,
    pub room_cache: Mutex<HashMap<String, (u64, Value)>>,
    pub policy_runtime: Mutex<HashMap<String, policy::RuntimeStatus>>,
    pub policy_cancel: Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>>,
    policy_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    pub orphan_plans: Mutex<HashMap<String, history::orphans::Plan>>,
    pub orphan_jobs: Mutex<HashMap<String, Value>>,
    pub room_cleanup: Mutex<HashMap<String, history::cleanup::Job>>,
    pub history_runtime: Mutex<HashMap<String, policy::RuntimeStatus>>,
    pub history_cancel: Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>>,
    history_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    pub media_sweep_runtime: Mutex<HashMap<String, crate::media_sweep::SweepRuntime>>,
    pub media_sweep_cancel: Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>>,
    pub media_sweep_history: Mutex<HashMap<String, Vec<Value>>>,
    media_sweep_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}
pub type AppState = Arc<Inner>;
impl Inner {
    pub fn new(mut config: Config) -> Result<AppState> {
        config.validate()?;
        let mut store_inner = Store::open(&config)?;
        let current = now();
        let mut restored = HashMap::new();
        let mut pruned = false;
        let existing = std::mem::take(&mut store_inner.data.sessions);
        for (id, sealed) in existing {
            let keep = store_inner
                .unseal(&sealed)
                .ok()
                .and_then(|raw| serde_json::from_str::<PersistedSession>(&raw).ok())
                .filter(|p| p.expires > current)
                .and_then(|p| {
                    let matrix = Matrix::new(&config, &p.origin).ok()?;
                    Some(Session {
                        token: p.token,
                        owned: p.owned,
                        user_id: p.user_id,
                        csrf: p.csrf,
                        expires: p.expires,
                        verified: 0,
                        matrix,
                        oauth: p.oauth.map(|o| Arc::new(Mutex::new(o))),
                        verify_lock: Arc::new(Mutex::new(())),
                    })
                });
            if let Some(session) = keep {
                restored.insert(id.clone(), session);
                store_inner.data.sessions.insert(id, sealed);
            } else {
                pruned = true;
            }
        }
        if pruned {
            let _ = store_inner.save();
        }
        let store = Arc::new(StdMutex::new(store_inner));
        Ok(Arc::new(Self {
            s3: crate::s3::Monitor::default(),
            config,
            store,
            catalog: catalog::catalog(),
            sessions: RwLock::new(restored),
            attempts: Mutex::new(HashMap::new()),
            discovery_attempts: Mutex::new(HashMap::new()),
            discovery: Mutex::new(HashMap::new()),
            pending_auth: Mutex::new(HashMap::new()),
            registration_lock: Mutex::new(()),
            avatar_limit: tokio::sync::Semaphore::new(8),
            directory_cache: Mutex::new(HashMap::new()),
            directory_lock: Mutex::new(()),
            cleanup_plans: Mutex::new(HashMap::new()),
            room_cache: Mutex::new(HashMap::new()),
            policy_runtime: Mutex::new(HashMap::new()),
            policy_cancel: Mutex::new(HashMap::new()),
            policy_locks: Mutex::new(HashMap::new()),
            orphan_plans: Mutex::new(HashMap::new()),
            orphan_jobs: Mutex::new(HashMap::new()),
            room_cleanup: Mutex::new(HashMap::new()),
            history_runtime: Mutex::new(HashMap::new()),
            history_cancel: Mutex::new(HashMap::new()),
            history_locks: Mutex::new(HashMap::new()),
            media_sweep_runtime: Mutex::new(HashMap::new()),
            media_sweep_cancel: Mutex::new(HashMap::new()),
            media_sweep_history: Mutex::new(HashMap::new()),
            media_sweep_locks: Mutex::new(HashMap::new()),
        }))
    }
    pub async fn policy_lock(&self, origin: &str) -> Arc<Mutex<()>> {
        let mut locks = self.policy_locks.lock().await;
        // Entries with no outstanding holder can be recreated, bounding idle origins.
        locks.retain(|_, lock| Arc::strong_count(lock) > 1);
        locks.entry(origin.into()).or_default().clone()
    }
    pub async fn history_lock(&self, origin: &str) -> Arc<Mutex<()>> {
        let mut locks = self.history_locks.lock().await;
        locks.retain(|_, lock| Arc::strong_count(lock) > 1);
        locks.entry(origin.into()).or_default().clone()
    }
    pub async fn media_sweep_lock(&self, origin: &str) -> Arc<Mutex<()>> {
        let mut locks = self.media_sweep_locks.lock().await;
        locks.retain(|_, lock| Arc::strong_count(lock) > 1);
        locks.entry(origin.into()).or_default().clone()
    }
}
pub struct Payload<T>(pub T);
impl<S, T> FromRequest<S> for Payload<T>
where
    S: Send + Sync,
    T: DeserializeOwned + Send,
{
    type Rejection = AppError;
    async fn from_request(req: Request, state: &S) -> Result<Self> {
        Json::<T>::from_request(req, state)
            .await
            .map(|Json(v)| Self(v))
            .map_err(|e: JsonRejection| {
                AppError::new(
                    e.status().as_u16(),
                    "无效 JSON 请求、字段类型错误或请求体过大",
                )
            })
    }
}
fn cookie_id(headers: &HeaderMap) -> Option<String> {
    cookie_value(headers, "ta_session")
}
pub fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get("cookie")?
        .to_str()
        .ok()?
        .split(';')
        .filter_map(|c| c.trim().split_once('='))
        .find(|(k, _)| *k == name)
        .map(|(_, v)| v.to_owned())
}
fn cookie(state: &AppState, value: &str, max_age: u64) -> String {
    format!(
        "ta_session={value}; Path=/; HttpOnly; SameSite=Strict; Max-Age={max_age}{}",
        if state.config.server.cookie_secure {
            "; Secure"
        } else {
            ""
        }
    )
}
fn session_json(state: &AppState, s: &Session) -> Value {
    let mut session =
        json!({"userId":s.user_id,"csrf":s.csrf,"homeserver":s.matrix.origin,"expires":s.expires});
    if state.config.s3.protected(&s.matrix.origin) {
        session["s3Protected"] = json!(true);
    }
    session
}
async fn persist_session(state: &AppState, id: &str, session: &Session) {
    let id = id.to_owned();
    let persisted = session.to_persisted().await;
    let _ = store::access(&state.store, true, move |store| {
        let raw = serde_json::to_string(&persisted).map_err(AppError::internal)?;
        let sealed = store.seal(&raw)?;
        store.data.sessions.insert(id, sealed);
        Ok(())
    })
    .await;
}
async fn forget_session(state: &AppState, id: &str) {
    let id = id.to_owned();
    let _ = store::access(&state.store, true, move |store| {
        store.data.sessions.remove(&id);
        Ok(())
    })
    .await;
}
pub async fn auth(
    state: &AppState,
    headers: &HeaderMap,
    mutation: bool,
) -> Result<(String, Session)> {
    let id = cookie_id(headers).ok_or_else(|| AppError::new(401, "会话已过期，请重新登录"))?;
    active_session(state, id, mutation.then_some(headers)).await
}

// A cross-site OAuth callback may only carry the single-use SameSite=Lax
// nonce. Its server-side pending grant is tied to the initiating session.
pub(crate) async fn room_callback_session(
    state: &AppState,
    headers: &HeaderMap,
    id: String,
) -> Result<Session> {
    if cookie_id(headers).is_some_and(|current| current != id) {
        return Err(AppError::new(401, "授权期间管理员会话已变更"));
    }
    active_session(state, id, None).await.map(|(_, s)| s)
}

async fn active_session(
    state: &AppState,
    id: String,
    mutation_headers: Option<&HeaderMap>,
) -> Result<(String, Session)> {
    let mut session = state
        .sessions
        .read()
        .await
        .get(&id)
        .cloned()
        .filter(|s| s.expires > now())
        .ok_or_else(|| AppError::new(401, "会话已过期，请重新登录"))?;
    if let Some(headers) = mutation_headers {
        let csrf = headers
            .get("x-csrf-token")
            .map(|v| v.as_bytes())
            .unwrap_or_default();
        if !bool::from(csrf.ct_eq(session.csrf.as_bytes())) {
            return Err(AppError::new(403, "CSRF 校验失败，请刷新页面"));
        }
    }
    let mut token_rotated = false;
    if let Some(oauth) = &session.oauth {
        let mut oauth = oauth.lock().await;
        match oauth.current(&state.config, &session.matrix.origin).await {
            Ok(token) => {
                if token != session.token {
                    session.token = token;
                    session.verified = 0;
                    token_rotated = true;
                    if let Some(s) = state.sessions.write().await.get_mut(&id) {
                        s.token = session.token.clone();
                        s.verified = 0;
                    }
                }
            }
            Err(error) => {
                drop(oauth);
                state.sessions.write().await.remove(&id);
                forget_session(state, &id).await;
                return Err(error);
            }
        }
    }
    if token_rotated {
        persist_session(state, &id, &session).await;
    }
    if now() - session.verified > 60000 {
        let verify_lock = session.verify_lock.clone();
        let _verify_guard = verify_lock.lock().await;
        // Re-check after acquiring per-session lock so parallel requests share one upstream verify.
        let latest = state.sessions.read().await.get(&id).cloned();
        match latest {
            None => return Err(AppError::new(401, "会话已过期，请重新登录")),
            Some(fresh) if now() - fresh.verified <= 60000 => {
                session = fresh;
            }
            Some(fresh) => {
                session = fresh;
                let mut verification =
                    session
                        .matrix
                        .verify(&session.token)
                        .await
                        .and_then(|user| {
                            if user == session.user_id {
                                Ok(user)
                            } else {
                                Err(AppError::new(401, "认证身份发生变化，请重新登录"))
                            }
                        });
                if let Err(ref e) = verification
                    && e.status == StatusCode::UNAUTHORIZED
                    && let Some(oauth) = &session.oauth
                {
                    let refreshed = {
                        let mut guard = oauth.lock().await;
                        if guard.has_refresh() {
                            Some(
                                guard
                                    .force_refresh(&state.config, &session.matrix.origin)
                                    .await,
                            )
                        } else {
                            None
                        }
                    };
                    if let Some(Ok(new_token)) = refreshed {
                        session.token = new_token;
                        session.verified = 0;
                        if let Some(s) = state.sessions.write().await.get_mut(&id) {
                            s.token = session.token.clone();
                            s.verified = 0;
                        }
                        persist_session(state, &id, &session).await;
                        verification =
                            session
                                .matrix
                                .verify(&session.token)
                                .await
                                .and_then(|user| {
                                    if user == session.user_id {
                                        Ok(user)
                                    } else {
                                        Err(AppError::new(401, "认证身份发生变化，请重新登录"))
                                    }
                                });
                    }
                }
                if let Err(e) = verification {
                    if e.status == StatusCode::UNAUTHORIZED || e.status == StatusCode::FORBIDDEN {
                        state.sessions.write().await.remove(&id);
                        forget_session(state, &id).await;
                    }
                    return Err(e);
                }
                let verified_at = now();
                session.verified = verified_at;
                if let Some(s) = state.sessions.write().await.get_mut(&id) {
                    s.verified = verified_at;
                }
            }
        }
    }
    Ok((id, session))
}
pub(crate) async fn audit_detail(
    state: &AppState,
    s: &Session,
    action: &str,
    target: &str,
    status: &str,
    detail: &str,
) -> Result<()> {
    let (origin, user, action, target, status, detail) = (
        s.matrix.origin.clone(),
        s.user_id.clone(),
        action.to_owned(),
        target.to_owned(),
        status.to_owned(),
        detail.to_owned(),
    );
    store::access(&state.store, true, move |store| {
        store.audit_detail(&origin, &user, &action, &target, &status, &detail);
        Ok(())
    })
    .await
}
pub fn router(state: AppState) -> Router {
    let static_files = ServeDir::new(&state.config.server.static_dir).not_found_service(
        ServeFile::new(state.config.server.static_dir.join("index.html")),
    );
    Router::new()
        .route(
            "/api/health",
            get(|| async {
                Json(json!({"status":"ok","version":env!("CARGO_PKG_VERSION"),"runtime":"rust"}))
            }),
        )
        .route("/api/config", get(public_config))
        .route("/api/login", post(login))
        .route("/api/auth/discover", post(authentication::probe))
        .route("/api/auth/start", post(authentication::start))
        .route("/api/auth/callback", get(authentication::callback))
        .route("/api/avatar", get(crate::avatar::avatar))
        .route("/api/context", get(crate::workspace::context))
        .route("/api/rooms", post(crate::workspace::rooms))
        .route(
            "/api/media/jobs",
            get(crate::media_jobs::list).post(crate::media_jobs::start),
        )
        .route("/api/media/jobs/cancel", post(crate::media_jobs::cancel))
        .route(
            "/api/media/sweep",
            get(crate::media_sweep::status).post(crate::media_sweep::start),
        )
        .route("/api/media/sweep/cancel", post(crate::media_sweep::cancel))
        .route("/api/observability", get(crate::observability::read))
        .route("/api/s3", get(crate::s3::list))
        .route("/api/s3/refresh", post(crate::s3::refresh))
        .route("/api/s3/budget", post(crate::s3::budget))
        .route("/api/s3/users", post(crate::s3::users))
        .route(
            "/api/observability/account",
            post(crate::observability::account),
        )
        .route(
            "/api/observability/reload",
            post(crate::observability::reload),
        )
        .route("/api/user-rooms", post(crate::workspace::user_rooms))
        .route("/api/directory", post(crate::bridges::directory))
        .route("/api/bridges/preview", post(crate::bridges::preview))
        .route("/api/bridges/cleanup", post(crate::bridges::start))
        .route("/api/bridges/jobs", get(crate::bridges::jobs))
        .route("/api/bridges/jobs/cancel", post(crate::bridges::cancel))
        .route("/api/session", get(session))
        .route("/api/logout", post(logout))
        .route("/api/catalog", get(get_catalog))
        .route("/api/admin", post(admin))
        .route("/api/audit", get(get_audit))
        .route("/api/tasks/overview", get(tasks_overview))
        .route("/api/policy", get(get_policy).put(save_policy))
        .route("/api/policy/auth/start", post(authentication::start_policy))
        .route(
            "/api/room-moderator",
            get(history::moderator::info).post(history::moderator::bind),
        )
        .route(
            "/api/room-moderator/revoke",
            post(history::moderator::unbind),
        )
        .route(
            "/api/room-moderator/auth/start",
            post(authentication::start_room),
        )
        .route(
            "/api/policy/credential/revoke",
            post(revoke_policy_credential),
        )
        .route("/api/policy/run", post(run_policy))
        .route("/api/policy/cancel", post(cancel_policy))
        .route(
            "/api/history-policy",
            get(get_history_policy).put(save_history_policy),
        )
        .route("/api/orphan-rooms", get(history::orphans::status))
        .route("/api/orphan-rooms/preview", post(history::orphans::preview))
        .route("/api/orphan-rooms/run", post(history::orphans::run))
        .route("/api/room-cleanup", get(history::cleanup::status))
        .route("/api/room-cleanup/preview", post(history::cleanup::preview))
        .route("/api/room-cleanup/run", post(history::cleanup::run))
        .route("/api/room-cleanup/cancel", post(history::cleanup::cancel))
        .route("/api/history-policy/preview", post(preview_history_policy))
        .route("/api/history-policy/run", post(run_history_policy))
        .route("/api/history-policy/cancel", post(cancel_history_policy))
        .route(
            "/api/{*path}",
            get(|| async { AppError::new(404, "接口不存在") })
                .post(|| async { AppError::new(404, "接口不存在") }),
        )
        .fallback_service(static_files)
        .layer(DefaultBodyLimit::max(128 * 1024))
        .layer(middleware::from_fn_with_state(state.clone(), guard))
        .with_state(state)
}
async fn guard(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let req_path = req.uri().path().to_owned();
    let mut response = if req_path.starts_with("/api/")
        && !matches!(*req.method(), Method::GET | Method::HEAD)
        && req.headers().get("origin").and_then(|v| v.to_str().ok())
            != Some(&state.config.server.public_url)
    {
        AppError::new(
            403,
            "请求来源不匹配，请检查 config.toml 中的 server.public_url",
        )
        .into_response()
    } else {
        next.run(req).await
    };
    let cache_control = if req_path.starts_with("/assets/") && response.status().is_success() {
        "public, max-age=31536000, immutable"
    } else if req_path == "/api/avatar" && response.status().is_success() {
        "private, max-age=300"
    } else if req_path.starts_with("/api/") {
        "no-store"
    } else {
        "no-cache"
    };
    for (name, value) in [
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "DENY"),
        ("referrer-policy", "no-referrer"),
        ("cache-control", cache_control),
        (
            "content-security-policy",
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        ),
    ] {
        response
            .headers_mut()
            .insert(name, HeaderValue::from_static(value));
    }
    response
}
async fn public_config(State(state): State<AppState>) -> Json<Value> {
    let matrix = &state.config.matrix;
    Json(
        json!({"homeserver":matrix.homeserver,"locked":matrix.locked,"allowedHomeservers":matrix.allowed_homeservers,"configured":!matrix.locked||!matrix.homeserver.is_empty(),"version":env!("CARGO_PKG_VERSION")}),
    )
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Login {
    homeserver: Option<String>,
    username: Option<String>,
    password: Option<String>,
    access_token: Option<String>,
}
async fn login(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Payload(input): Payload<Login>,
) -> Result<Response> {
    limit(
        &state.attempts,
        addr.ip(),
        state.config.limits.login_attempts,
        state.config.limits.login_window_seconds * 1000,
    )
    .await?;
    let (origin, _) = state
        .config
        .select_homeserver(input.homeserver.as_deref())?;
    let matrix = Matrix::new(&state.config, &origin)?;
    let (token, owned) = if let Some(token) = input.access_token.filter(|v| !v.is_empty()) {
        (token, false)
    } else {
        let d = authentication::discover(&state, Some(&origin)).await?;
        if d.metadata.is_some() {
            return Err(AppError::new(
                400,
                "服务器已启用 OIDC 认证，请通过 OIDC 认证入口登录",
            ));
        }
        if !d.password {
            return Err(AppError::new(400, "服务器使用外部认证，请通过认证入口登录"));
        }
        let username = input
            .username
            .filter(|v| !v.is_empty())
            .ok_or_else(|| AppError::new(400, "请输入管理员账号"))?;
        let password = input
            .password
            .filter(|v| !v.is_empty())
            .ok_or_else(|| AppError::new(400, "请输入密码"))?;
        let login=matrix.request("",Method::POST,"/_matrix/client/v3/login",Some(&json!({"type":"m.login.password","identifier":{"type":"m.id.user","user":username},"password":password,"initial_device_display_name":"Tuwunel Admin"}))).await?;
        (
            login["access_token"]
                .as_str()
                .ok_or_else(|| AppError::new(502, "上游未返回访问令牌"))?
                .to_owned(),
            true,
        )
    };
    let response = finish_login(&state, &headers, matrix, token, owned, None).await?;
    state.attempts.lock().await.remove(&addr.ip());
    Ok(response)
}
pub async fn finish_login(
    state: &AppState,
    headers: &HeaderMap,
    matrix: Matrix,
    token: String,
    owned: bool,
    oauth: Option<Arc<Mutex<OAuthSession>>>,
) -> Result<Response> {
    let user_id = match matrix.verify(&token).await {
        Ok(user) => user,
        Err(error) => {
            if let Some(oauth) = &oauth {
                oauth
                    .lock()
                    .await
                    .revoke(&state.config, &matrix.origin)
                    .await;
            } else if owned {
                let _ = matrix
                    .request(
                        &token,
                        Method::POST,
                        "/_matrix/client/v3/logout",
                        Some(&json!({})),
                    )
                    .await;
            }
            return Err(error);
        }
    };
    let session = Session {
        token,
        owned,
        user_id,
        csrf: random_hex(24),
        expires: now() + state.config.limits.session_hours * 3600000,
        verified: now(),
        matrix,
        oauth,
        verify_lock: Arc::new(Mutex::new(())),
    };
    let id = random_hex(32);
    let old_id = cookie_id(&headers);
    // Reserve capacity before disk I/O; never hold the session map while awaiting network.
    let old = {
        let mut sessions = state.sessions.write().await;
        if sessions.len() >= state.config.limits.max_sessions {
            drop(sessions);
            revoke(state.config.clone(), session).await;
            return Err(AppError::new(429, "当前会话数量已达上限，请稍后重试"));
        }
        let old = old_id.as_ref().and_then(|id| sessions.remove(id));
        sessions.insert(id.clone(), session.clone());
        old
    };
    if let Some(old) = old {
        if old.token != session.token || old.matrix.origin != session.matrix.origin {
            tokio::spawn(revoke(state.config.clone(), old));
        }
    }
    let persisted = session.to_persisted().await;
    let saved_id = id.clone();
    let origin = session.matrix.origin.clone();
    let user = session.user_id.clone();
    if let Err(error) = store::access(&state.store, true, move |store| {
        if let Some(old_id) = old_id {
            store.data.sessions.remove(&old_id);
        }
        let raw = serde_json::to_string(&persisted).map_err(AppError::internal)?;
        let sealed = store.seal(&raw)?;
        store.data.sessions.insert(saved_id, sealed);
        store.audit(&origin, &user, "管理员登录", "", "success");
        Ok(())
    })
    .await
    {
        state.sessions.write().await.remove(&id);
        revoke(state.config.clone(), session).await;
        return Err(error);
    }
    let mut response = Json(session_json(state, &session)).into_response();
    response.headers_mut().insert(
        "set-cookie",
        HeaderValue::from_str(&cookie(
            &state,
            &id,
            state.config.limits.session_hours * 3600,
        ))
        .unwrap(),
    );
    Ok(response)
}
async fn revoke(config: Config, s: Session) {
    if let Some(oauth) = &s.oauth {
        oauth.lock().await.revoke(&config, &s.matrix.origin).await;
    } else if s.owned {
        let _ = s
            .matrix
            .request(
                &s.token,
                Method::POST,
                "/_matrix/client/v3/logout",
                Some(&json!({})),
            )
            .await;
    }
}
async fn session(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, false).await?;
    Ok(Json(session_json(&state, &s)))
}
async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Result<Response> {
    let (id, s) = auth(&state, &headers, true).await?;
    state.sessions.write().await.remove(&id);
    tokio::spawn(revoke(state.config.clone(), s.clone()));
    let origin = s.matrix.origin.clone();
    let user = s.user_id.clone();
    store::access(&state.store, true, move |store| {
        store.data.sessions.remove(&id);
        store.audit(&origin, &user, "退出登录", "", "success");
        Ok(())
    })
    .await?;
    let mut response = Json(json!({"ok":true})).into_response();
    response.headers_mut().insert(
        "set-cookie",
        HeaderValue::from_str(&cookie(&state, "", 0)).unwrap(),
    );
    Ok(response)
}
async fn get_catalog(State(state): State<AppState>, headers: HeaderMap) -> Result<Response> {
    auth(&state, &headers, false).await?;
    Ok((
        [("content-type", "application/json; charset=utf-8")],
        Body::from(catalog::RAW),
    )
        .into_response())
}
async fn admin(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<AdminRequest>,
) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, true).await?;
    let endpoint = state
        .catalog
        .get(&input.id)
        .ok_or_else(|| AppError::new(400, "未允许的管理 API"))?;
    let (method, path, body) = catalog::build(endpoint, &input)?;
    if matches!(input.id.as_str(), "deleteOldMedia" | "purgeRemote") {
        state.config.s3.check_sweep(
            &s.matrix.origin,
            input.query.get("keep_profiles") == Some(&Value::Bool(true)),
            input.id == "purgeRemote",
        )?;
    }
    if state.config.s3.protected(&s.matrix.origin) {
        match input.id.as_str() {
            "deleteUserMedia" => {
                return Err(AppError::new(
                    409,
                    "此接口无法排除头像，请使用用户媒体清理任务",
                ));
            }
            "deleteMedia" => {
                let server = input.params["server_name"].as_str().unwrap_or_default();
                let id = input.params["media_id"].as_str().unwrap_or_default();
                if crate::media_jobs::avatars(&s)
                    .await?
                    .contains(&format!("mxc://{server}/{id}"))
                {
                    return Err(AppError::new(409, "该媒体用于用户或房间头像，已阻止删除"));
                }
            }
            _ => {}
        }
    }
    let mutating = method != Method::GET;
    let mut target = input
        .params
        .as_object()
        .unwrap()
        .iter()
        .filter(|(k, _)| {
            !["token", "password", "secret"]
                .iter()
                .any(|s| k.to_lowercase().contains(s))
        })
        .filter_map(|(_, v)| v.as_str())
        .collect::<Vec<_>>()
        .join(" · ");
    if target.is_empty() {
        if let Some(u) = input
            .body
            .as_object()
            .and_then(|o| o.get("user_id").or_else(|| o.get("room_id")))
            .and_then(Value::as_str)
        {
            target = u.to_owned();
        } else if let Some(q) = input.query.as_object() {
            target = q
                .iter()
                .filter(|(k, v)| {
                    !v.is_null()
                        && !["token", "password", "secret", "authorization"]
                            .iter()
                            .any(|s| k.to_lowercase().contains(s))
                })
                .map(|(k, v)| match v {
                    Value::String(s) => format!("{k}={s}"),
                    _ => format!("{k}={v}"),
                })
                .take(3)
                .collect::<Vec<_>>()
                .join(" · ");
        }
    }
    let target: String = target.chars().take(512).collect();
    let long_timeout = matches!(
        input.id.as_str(),
        "deleteOldMedia"
            | "purgeRemote"
            | "deleteUserMedia"
            | "deactivate"
            | "purgeHistory"
            | "purgeHistoryByEvent"
            | "redactUser"
    )
    .then_some(state.config.limits.sweep_timeout_seconds);
    let result = s
        .matrix
        .request_with_timeout(&s.token, method, &path, body.as_ref(), long_timeout)
        .await;
    let result = crate::workspace::token_result(&state, &s, &input, result).await?;
    if mutating {
        state.directory_cache.lock().await.remove(&s.matrix.origin);
        let prefix = format!("{}\0", s.matrix.origin);
        state
            .room_cache
            .lock()
            .await
            .retain(|k, _| !k.starts_with(&prefix));
        let detail = match &result {
            Ok(_) => String::new(),
            Err(e) => e.message.clone(),
        };
        audit_detail(
            &state,
            &s,
            &endpoint.label,
            &target,
            if result.is_ok() { "success" } else { "failed" },
            &detail,
        )
        .await?;
    }
    result.map(Json)
}
async fn tasks_overview(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, false).await?;
    let s3_alerts: Vec<_> = crate::s3::snapshot(&state, &s)
        .await?
        .into_iter()
        .filter(|v| {
            v["level"] == "over"
                || v["level"] == "warning"
                || !v["usageError"].is_null()
                || !v["diskError"].is_null()
        })
        .map(|v| v["id"].clone())
        .collect();
    let origin = s.matrix.origin;
    let mutex = state.policy_lock(&origin).await;
    let policy_running = mutex.try_lock().is_err();
    let runtime = state.policy_runtime.lock().await.get(&origin).cloned();
    let history_runtime = state.history_runtime.lock().await.get(&origin).cloned();
    let history_running = history_runtime.is_some();
    let orphan_job = state.orphan_jobs.lock().await.get(&origin).cloned();
    let room_cleanup = state
        .room_cleanup
        .lock()
        .await
        .get(&origin)
        .map(|job| job.data.clone());
    let (media_sweep_running, media_sweep) =
        crate::media_sweep::overview_snapshot(&state, &origin).await;
    let sweep_timeout = state.config.limits.sweep_timeout_seconds;
    let protected = state.config.s3.protected(&origin);
    let payload = store::access(&state.store, false, move |store| {
        let media_policy = store.data.policies.get(&origin);
        let mut policy = policy::public(
            media_policy,
            policy_running,
            runtime.as_ref(),
            sweep_timeout,
        );
        policy["blocked"] = json!(
            protected
                && policy["enabled"] == true
                && (policy["keepProfiles"] != true || policy["cleanRemote"] == true)
        );
        let history_policy = history::public(
            store.data.history_policies.get(&origin),
            media_policy,
            history_running,
            history_runtime.as_ref(),
            sweep_timeout,
        );
        let mut media_jobs = store
            .data
            .media_jobs
            .values()
            .filter(|v| v["homeserver"] == origin)
            .cloned()
            .collect::<Vec<_>>();
        media_jobs.sort_by_key(|v| std::cmp::Reverse(v["created"].as_u64().unwrap_or(0)));
        let media_running = media_jobs
            .iter()
            .filter(|j| j["status"] == "running")
            .count();
        media_jobs.truncate(10);

        let mut bridge_jobs = store
            .data
            .cleanup_jobs
            .values()
            .filter(|v| v["homeserver"] == origin)
            .cloned()
            .collect::<Vec<_>>();
        bridge_jobs.sort_by_key(|v| std::cmp::Reverse(v["created"].as_u64().unwrap_or(0)));
        let bridge_running = bridge_jobs
            .iter()
            .filter(|j| j["status"] == "running")
            .count();
        bridge_jobs.truncate(10);

        let active_count = usize::from(policy_running)
            + usize::from(history_running)
            + usize::from(orphan_job.as_ref().is_some_and(|j| j["running"] == true))
            + usize::from(
                room_cleanup
                    .as_ref()
                    .is_some_and(|job| job["running"] == true),
            )
            + usize::from(media_sweep_running)
            + media_running
            + bridge_running;
        Ok(json!({
            "activeCount": active_count,
            "s3Alerts":s3_alerts,
            "policy": policy,
            "historyPolicy": history_policy,
            "roomCleanup":room_cleanup,
            "orphanRooms":orphan_job,
            "mediaSweep": media_sweep,
            "mediaJobs": media_jobs,
            "bridgeJobs": bridge_jobs
        }))
    })
    .await?;
    Ok(Json(payload))
}
async fn get_audit(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, false).await?;
    let origin = s.matrix.origin;
    let rows = store::access(&state.store, false, move |store| {
        Ok(store
            .data
            .audit
            .iter()
            .filter(|e| e["homeserver"] == origin)
            .cloned()
            .collect::<Vec<_>>())
    })
    .await?;
    Ok(Json(json!({"entries":rows})))
}
async fn get_policy(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, false).await?;
    let origin = s.matrix.origin;
    let mutex = state.policy_lock(&origin).await;
    let running = mutex.try_lock().is_err();
    let runtime = state.policy_runtime.lock().await.get(&origin).cloned();
    let sweep_timeout = state.config.limits.sweep_timeout_seconds;
    let value = store::access(&state.store, false, move |store| {
        Ok(policy::public(
            store.data.policies.get(&origin),
            running,
            runtime.as_ref(),
            sweep_timeout,
        ))
    })
    .await?;
    Ok(Json(value))
}
async fn save_policy(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<Value>,
) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, true).await?;
    if input["confirm"] != true {
        return Err(AppError::new(400, "保存策略需要明确确认"));
    }
    let mut settings: Settings = serde_json::from_value(input.clone())
        .map_err(|_| AppError::new(400, "无效的媒体策略字段"))?;
    settings.normalize_and_validate()?;
    if settings.enabled {
        state.config.s3.check_sweep(
            &s.matrix.origin,
            settings.keep_profiles,
            settings.clean_remote,
        )?;
    }
    let origin = s.matrix.origin.clone();
    let mutex = state.policy_lock(&origin).await;
    let _guard = mutex
        .try_lock()
        .map_err(|_| AppError::new(409, "清理运行期间不能修改策略"))?;
    let token = input
        .get("schedulerToken")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let owner = match &token {
        Some(token) => Some(s.matrix.verify(token).await?),
        None => None,
    };
    let origin_for_revoke = origin.clone();
    let sweep_timeout = state.config.limits.sweep_timeout_seconds;
    let (value, replaced_oauth) = store::access(&state.store, true, move |store| {
        let old = store.data.policies.get(&origin);
        if old.is_none() && store.data.policies.len() >= 128 {
            return Err(AppError::new(400, "媒体策略数量达到上限"));
        }
        let replaced_oauth = if token.is_some() {
            old.and_then(|p| p.oauth_credential.as_deref())
                .and_then(|sealed| store.unseal(sealed).ok())
                .and_then(|raw| serde_json::from_str::<OAuthSession>(&raw).ok())
        } else {
            None
        };
        let (credential, oauth_credential) = match token {
            Some(token) => (Some(store.seal(&token)?), None),
            None => (
                old.and_then(|p| p.credential.clone()),
                old.and_then(|p| p.oauth_credential.clone()),
            ),
        };
        let owner = owner.or_else(|| old.and_then(|p| p.owner.clone()));
        if settings.enabled && credential.is_none() && oauth_credential.is_none() {
            return Err(AppError::new(
                400,
                "启用策略需要授权 OIDC 后台凭据或填写独立的管理员访问令牌",
            ));
        }
        let enabled = settings.enabled;
        let policy = Policy {
            next_run: now() + settings.interval_hours * 3600000,
            settings,
            credential,
            oauth_credential,
            owner,
            homeserver: origin.clone(),
            last_run: old.and_then(|p| p.last_run),
            last_result: old.and_then(|p| p.last_result.clone()),
            history: old.map(|p| p.history.clone()).unwrap_or_default(),
        };
        let public = policy::public(Some(&policy), false, None, sweep_timeout);
        store.data.policies.insert(origin.clone(), policy);
        store.audit(
            &origin,
            &s.user_id,
            "更新媒体生命周期策略",
            if enabled { "enabled" } else { "disabled" },
            "success",
        );
        Ok((public, replaced_oauth))
    })
    .await?;
    if let Some(old) = replaced_oauth {
        let config = state.config.clone();
        tokio::spawn(async move {
            old.revoke(&config, &origin_for_revoke).await;
        });
    }
    Ok(Json(value))
}
async fn revoke_policy_credential(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<Value>,
) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, true).await?;
    if input["confirm"] != true {
        return Err(AppError::new(400, "撤销后台凭据需要明确确认"));
    }
    let origin = s.matrix.origin.clone();
    let mutex = state.policy_lock(&origin).await;
    let _guard = mutex
        .try_lock()
        .map_err(|_| AppError::new(409, "清理运行期间不能撤销凭据"))?;
    let origin_for_revoke = origin.clone();
    let sweep_timeout = state.config.limits.sweep_timeout_seconds;
    let (value, old_oauth) = store::access(&state.store, true, move |store| {
        let old_oauth = store
            .data
            .policies
            .get(&origin)
            .and_then(|p| p.oauth_credential.as_deref())
            .and_then(|sealed| store.unseal(sealed).ok())
            .and_then(|raw| serde_json::from_str::<OAuthSession>(&raw).ok());
        let public = if let Some(policy) = store.data.policies.get_mut(&origin) {
            policy.credential = None;
            policy.oauth_credential = None;
            policy.owner = None;
            policy.settings.enabled = false;
            policy::public(Some(policy), false, None, sweep_timeout)
        } else {
            policy::public(None, false, None, sweep_timeout)
        };
        if let Some(hp) = store.data.history_policies.get_mut(&origin) {
            hp.settings.enabled = false;
        }
        store.audit(&origin, &s.user_id, "撤销媒体调度凭据", &origin, "success");
        Ok((public, old_oauth))
    })
    .await?;
    if let Some(old) = old_oauth {
        let config = state.config.clone();
        tokio::spawn(async move {
            old.revoke(&config, &origin_for_revoke).await;
        });
    }
    Ok(Json(value))
}
async fn run_policy(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<Value>,
) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, true).await?;
    if input["confirm"] != true {
        return Err(AppError::new(400, "清理需要明确确认"));
    }
    if input["background"] == true {
        return policy::spawn(state, s.matrix.origin, true).await.map(Json);
    }
    policy::run(state, s.matrix.origin, true).await.map(Json)
}
async fn cancel_policy(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, true).await?;
    policy::cancel(&state, &s.matrix.origin, &s.user_id)
        .await
        .map(Json)
}
async fn get_history_policy(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, false).await?;
    let origin = s.matrix.origin;
    let runtime = state.history_runtime.lock().await.get(&origin).cloned();
    let running = runtime.is_some();
    let sweep_timeout = state.config.limits.sweep_timeout_seconds;
    let value = store::access(&state.store, false, move |store| {
        Ok(history::public(
            store.data.history_policies.get(&origin),
            store.data.policies.get(&origin),
            running,
            runtime.as_ref(),
            sweep_timeout,
        ))
    })
    .await?;
    Ok(Json(value))
}
// Defaults for new API submissions only. Stored schedules keep their original scope.
fn history_defaults(settings: &mut serde_json::Map<String, Value>) {
    let sync = settings.entry("syncRedactions").or_insert(json!(true)) == &json!(true);
    settings.entry("redactExpiredShares").or_insert(json!(sync));
}

async fn save_history_policy(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<Value>,
) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, true).await?;
    if input["confirm"] != true {
        return Err(AppError::new(400, "保存消息保留策略需要明确确认"));
    }
    let mut input = input;
    if let Some(settings) = input.as_object_mut() {
        history_defaults(settings);
    }
    let mut settings: HistorySettings =
        serde_json::from_value(input).map_err(|_| AppError::new(400, "无效的消息保留策略字段"))?;
    settings.normalize_and_validate()?;
    let origin = s.matrix.origin.clone();
    let mutex = state.history_lock(&origin).await;
    let _guard = mutex
        .try_lock()
        .map_err(|_| AppError::new(409, "消息历史清理运行期间不能修改策略"))?;
    let sweep_timeout = state.config.limits.sweep_timeout_seconds;
    let value = store::access(&state.store, true, move |store| {
        let old = store.data.history_policies.get(&origin);
        if old.is_none() && store.data.history_policies.len() >= 128 {
            return Err(AppError::new(400, "消息保留策略数量达到上限"));
        }
        let media_policy = store.data.policies.get(&origin);
        let (has_cred, _, cred_owner) = policy::credential_summary(media_policy);
        if settings.enabled && !has_cred {
            return Err(AppError::new(
                400,
                "启用自动清理需要先授权 OIDC 后台自动续期凭据或在媒体生命周期中保存独立管理员令牌",
            ));
        }
        let enabled = settings.enabled;
        let scope_label = match settings.scope {
            history::RoomScope::All => "全服务器房间".to_owned(),
            history::RoomScope::Include => format!("仅 {} 个指定房间", settings.rooms.len()),
            history::RoomScope::Exclude => format!("排除 {} 个房间", settings.rooms.len()),
        };
        let detail = format!(
            "{} · 保留 {} 天 · {} · 每 {} 小时",
            if enabled { "已启用" } else { "已暂停" },
            settings.retention_days,
            scope_label,
            settings.interval_hours
        );
        let policy = HistoryPolicy {
            next_run: now() + settings.interval_hours * 3_600_000,
            settings,
            homeserver: origin.clone(),
            owner: cred_owner.or_else(|| Some(s.user_id.clone())),
            last_run: old.and_then(|p| p.last_run),
            last_result: old.and_then(|p| p.last_result.clone()),
            history: old.map(|p| p.history.clone()).unwrap_or_default(),
        };
        let public = history::public(Some(&policy), media_policy, false, None, sweep_timeout);
        store.data.history_policies.insert(origin.clone(), policy);
        store.audit_detail(
            &origin,
            &s.user_id,
            "更新消息历史保留策略",
            if enabled { "enabled" } else { "disabled" },
            "success",
            &detail,
        );
        Ok(public)
    })
    .await?;
    Ok(Json(value))
}
async fn preview_history_policy(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<Value>,
) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, true).await?;
    let mut obj = input
        .as_object()
        .cloned()
        .ok_or_else(|| AppError::new(400, "请求格式无效"))?;
    obj.entry("enabled").or_insert(json!(false));
    history_defaults(&mut obj);
    obj.entry("intervalHours").or_insert(json!(24));
    let settings: history::HistorySettings = serde_json::from_value(Value::Object(obj))
        .map_err(|_| AppError::new(400, "消息保留预览参数格式无效"))?;
    history::preview(&state, &s.matrix, &s.token, &s.user_id, settings)
        .await
        .map(Json)
}
async fn run_history_policy(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<Value>,
) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, true).await?;
    if input["confirm"] != true {
        return Err(AppError::new(400, "清理历史消息需要明确确认"));
    }
    let fallback = Some((s.token.clone(), s.user_id.clone()));
    if input["background"] == true {
        let mut input = input;
        if let Some(settings) = input
            .pointer_mut("/review/settings")
            .and_then(Value::as_object_mut)
        {
            history_defaults(settings);
        }
        let review = input
            .get("review")
            .cloned()
            .map(serde_json::from_value)
            .transpose()
            .map_err(|_| AppError::new(400, "无效的预检参数"))?;
        return history::spawn(state, s.matrix.origin, true, fallback, review)
            .await
            .map(Json);
    }
    history::run(state, s.matrix.origin, true, fallback)
        .await
        .map(Json)
}
async fn cancel_history_policy(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, true).await?;
    history::cancel(&state, &s.matrix.origin, &s.user_id)
        .await
        .map(Json)
}
pub fn maintenance(state: AppState) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
        loop {
            interval.tick().await;
            let (expired_ids, expired) = {
                let mut sessions = state.sessions.write().await;
                let ids = sessions
                    .iter()
                    .filter(|(_, s)| s.expires <= now())
                    .map(|(id, _)| id.clone())
                    .collect::<Vec<_>>();
                let removed = ids
                    .iter()
                    .filter_map(|id| sessions.remove(id))
                    .collect::<Vec<_>>();
                (ids, removed)
            };
            if !expired_ids.is_empty() {
                let _ = store::access(&state.store, true, move |store| {
                    for id in expired_ids {
                        store.data.sessions.remove(&id);
                    }
                    Ok(())
                })
                .await;
            }
            for s in expired {
                tokio::spawn(revoke(state.config.clone(), s));
            }
        }
    })
}

pub async fn limit(
    map: &Mutex<HashMap<IpAddr, Vec<u64>>>,
    ip: IpAddr,
    max: usize,
    window: u64,
) -> Result<()> {
    let mut attempts = map.lock().await;
    attempts.retain(|_, v| {
        v.retain(|t| now().saturating_sub(*t) < window);
        !v.is_empty()
    });
    if attempts.len() >= 4096 && !attempts.contains_key(&ip) {
        return Err(AppError::new(429, "登录流量过大，请稍后重试"));
    }
    let recent = attempts.entry(ip).or_default();
    if recent.len() >= max {
        return Err(AppError::new(429, "尝试过多，请稍后重试"));
    }
    recent.push(now());
    Ok(())
}
