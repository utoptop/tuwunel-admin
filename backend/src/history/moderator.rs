//! A room moderator explicitly authorizes redactions. The credential never
//! replaces the administrator session used for scanning and purging.
use super::*;
use crate::{
    app::{Payload, Session, auth},
    authentication::{OAuthSession, discover},
};
use axum::{
    Json,
    extract::{Query, State},
    http::HeaderMap,
};
use std::collections::BTreeMap;

#[derive(Clone, Serialize, Deserialize)]
pub struct Grant {
    id: String,
    pub(super) user: String,
    sealed: String,
}
#[derive(Serialize, Deserialize)]
struct Secret {
    origin: String,
    room: String,
    user: String,
    token: String,
    oauth: Option<OAuthSession>,
}
impl Grant {
    fn open(&self, store: &store::Store, origin: &str, room: &str) -> Result<Secret> {
        let secret: Secret =
            serde_json::from_str(&store.unseal(&self.sealed)?).map_err(|_| invalid())?;
        if secret.room != room || secret.origin != origin || secret.user != self.user {
            return Err(invalid());
        }
        Ok(secret)
    }
    pub(super) fn revision(&self) -> &str {
        &self.id
    }
}

fn invalid() -> AppError {
    AppError::new(409, "房间授权已失效，请重新核对授权账号和房间权限")
}
fn level(v: &Value, default: i64) -> Result<i64> {
    if v.is_null() {
        return Ok(default);
    }
    v.as_i64()
        .or_else(|| v.as_str()?.parse().ok())
        .ok_or_else(invalid)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Roles {
    creator: String,
    local_creator: bool,
    room_version: String,
    required_level: i64,
    moderators: Vec<String>,
}
fn parse_roles(events: &[Value], server: &str) -> Result<Roles> {
    let find = |ty: &str| {
        events
            .iter()
            .find(|e| e["type"] == ty && e["state_key"] == "")
    };
    let create = find("m.room.create").ok_or_else(invalid)?;
    let creator = create["sender"]
        .as_str()
        .or_else(|| create["content"]["creator"].as_str())
        .ok_or_else(invalid)?;
    let version = create["content"]["room_version"].as_str().unwrap_or("1");
    let power = find("m.room.power_levels")
        .map(|e| &e["content"])
        .unwrap_or(&Value::Null);
    let required = level(&power["redact"], 50)?.max(level(
        &power["events"]["m.room.redaction"],
        level(&power["events_default"], 0)?,
    )?);
    let default = level(&power["users_default"], 0)?;
    let mut moderators = Vec::new();
    for event in events
        .iter()
        .filter(|e| e["type"] == "m.room.member" && e["content"]["membership"] == "join")
    {
        let Some(user) = event["state_key"]
            .as_str()
            .filter(|s| s.starts_with('@') && sender_is_local(s, server))
        else {
            continue;
        };
        let immutable = version == "12"
            && (user == creator
                || create["content"]["additional_creators"]
                    .as_array()
                    .is_some_and(|ids| ids.iter().any(|u| u == user)));
        let fallback = if power.is_null() && user == creator {
            100
        } else {
            default
        };
        if immutable || level(&power["users"][user], fallback)? >= required {
            moderators.push(user.to_owned());
        }
    }
    moderators.sort_unstable();
    moderators.dedup();
    Ok(Roles {
        creator: creator.to_owned(),
        local_creator: sender_is_local(creator, server),
        room_version: version.to_owned(),
        required_level: required,
        moderators,
    })
}

async fn roles(matrix: &Matrix, token: &str, room: &str, server: &str) -> Result<Roles> {
    if !valid_room_id(room) {
        return Err(AppError::new(400, "无效的房间 ID"));
    }
    let path = format!("/_synapse/admin/v1/rooms/{}/state", encode(room));
    let state = matrix.request(token, Method::GET, &path, None).await?;
    let events = state["state"].as_array().ok_or_else(invalid)?;
    if events
        .iter()
        .any(|e| e.get("room_id").is_some_and(|r| r != room))
    {
        return Err(invalid());
    }
    parse_roles(events, server)
}
async fn identity(matrix: &Matrix, token: &str) -> Result<String> {
    if token.is_empty() || token.len() > 8192 || token.chars().any(char::is_whitespace) {
        return Err(invalid());
    }
    let who = matrix
        .request(
            token,
            Method::GET,
            "/_matrix/client/v3/account/whoami",
            None,
        )
        .await
        .map_err(|_| invalid())?;
    who["user_id"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(invalid)
}
pub(super) async fn verify_role(
    matrix: &Matrix,
    admin: &str,
    room: &str,
    server: &str,
    user: &str,
) -> Result<()> {
    let current = roles(matrix, admin, room, server).await?;
    if !current.moderators.iter().any(|m| m == user) {
        return Err(AppError::new(
            403,
            "授权账号必须是本服务器上已加入该房间且拥有撤回权限的成员",
        ));
    }
    Ok(())
}

// Membership alone does not grant moderation power. An ordinary member can
// still use the server admin API for eligible local senders.
pub(super) async fn use_admin_task(
    matrix: &Matrix,
    token: &str,
    room: &str,
    server: &str,
    executor: &str,
    joined: Option<bool>,
) -> bool {
    if joined == Some(false) {
        return true;
    }
    roles(matrix, token, room, server)
        .await
        .is_ok_and(|current| !current.moderators.iter().any(|m| m == executor))
}

pub(super) type Grants = BTreeMap<String, Grant>;
pub(super) async fn list(state: &AppState, origin: &str) -> Result<Grants> {
    let origin = origin.to_owned();
    store::access(&state.store, false, move |s| {
        Ok(s.data
            .room_moderators
            .get(&origin)
            .cloned()
            .unwrap_or_default())
    })
    .await
}
pub(super) fn revision(grants: &Grants) -> String {
    use sha2::{Digest, Sha256};
    let mut digest = Sha256::new();
    for grant in grants.values() {
        digest.update(grant.revision());
    }
    format!("{:x}", digest.finalize())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Room {
    pub room_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Bind {
    pub room_id: String,
    pub confirm_room: String,
    #[serde(default)]
    token: String,
}
impl Bind {
    pub fn validate(&self) -> Result<()> {
        if !valid_room_id(&self.room_id) || self.confirm_room != self.room_id {
            return Err(AppError::new(400, "请确认授权的房间 ID"));
        }
        Ok(())
    }
}
pub async fn info(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(input): Query<Room>,
) -> Result<Json<Value>> {
    let (_, session) = auth(&state, &headers, false).await?;
    let origin = &session.matrix.origin;
    let server = local_server_name(&session.user_id, origin);
    if !valid_room_id(&input.room_id) {
        return Err(AppError::new(400, "房间 ID 无效"));
    }
    let current = roles(&session.matrix, &session.token, &input.room_id, &server).await;
    let grants = list(&state, origin).await?;
    let oauth = discover(&state, Some(origin))
        .await
        .ok()
        .map(|d| d.metadata.is_some());
    Ok(Json(
        json!({"roles":current.ok(),"owner":grants.get(&input.room_id).map(|g|&g.user),"oauth":oauth}),
    ))
}
pub async fn bind(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<Bind>,
) -> Result<Json<Value>> {
    let (_, s) = auth(&state, &headers, true).await?;
    input.validate()?;
    if discover(&state, Some(&s.matrix.origin))
        .await?
        .metadata
        .is_some()
    {
        return Err(AppError::new(400, "当前服务器请使用 OAuth 授权"));
    }
    save(&state, &s, &input.room_id, input.token, None).await?;
    Ok(Json(json!({"ok":true})))
}
pub async fn save(
    state: &AppState,
    s: &Session,
    room: &str,
    token: String,
    oauth: Option<OAuthSession>,
) -> Result<()> {
    let origin = s.matrix.origin.clone();
    let _guard = state
        .history_lock(&origin)
        .await
        .try_lock_owned()
        .map_err(|_| AppError::new(409, "请等待房间清理结束后再授权"))?;
    let owner = identity(&s.matrix, &token).await?;
    verify_role(
        &s.matrix,
        &s.token,
        room,
        &local_server_name(&s.user_id, &origin),
        &owner,
    )
    .await?;
    let secret = Secret {
        origin: origin.clone(),
        room: room.to_owned(),
        user: owner.clone(),
        token: if oauth.is_some() {
            String::new()
        } else {
            token
        },
        oauth,
    };
    let actor = s.user_id.clone();
    let raw = serde_json::to_string(&secret).map_err(AppError::internal)?;
    store::access(&state.store, true, move |s| {
        let sealed = s.seal(&raw)?;
        let grants = s.data.room_moderators.entry(origin.clone()).or_default();
        if grants.contains_key(&secret.room) {
            return Err(AppError::new(409, "此房间已有授权，请先解除旧授权"));
        }
        if grants.len() >= 500 {
            return Err(AppError::new(400, "每台服务器最多绑定 500 个房间"));
        }
        grants.insert(
            secret.room.clone(),
            Grant {
                id: store::random_hex(16),
                user: owner.clone(),
                sealed,
            },
        );
        s.audit_detail(
            &origin,
            &actor,
            "授权房间撤回",
            &secret.room,
            "success",
            &owner,
        );
        Ok(())
    })
    .await
}
pub async fn unbind(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<Bind>,
) -> Result<Json<Value>> {
    let (_, session) = auth(&state, &headers, true).await?;
    input.validate()?;
    let origin = session.matrix.origin.clone();
    let _guard = state
        .history_lock(&origin)
        .await
        .try_lock_owned()
        .map_err(|_| AppError::new(409, "请等待房间清理结束后再解除授权"))?;
    remove(&state, &session, input.room_id, true).await?;
    Ok(Json(json!({"ok":true})))
}

// Both callers hold the homeserver history lock.
pub(super) async fn remove(
    state: &AppState,
    session: &Session,
    room: String,
    required: bool,
) -> Result<()> {
    let origin = session.matrix.origin.clone();
    let actor = session.user_id.clone();
    let old = store::access(&state.store, true, move |s| {
        let Some(grant) = s
            .data
            .room_moderators
            .get_mut(&origin)
            .and_then(|g| g.remove(&room))
        else {
            return if required { Err(invalid()) } else { Ok(None) };
        };
        let oauth = grant.open(s, &origin, &room).ok().and_then(|v| v.oauth);
        s.audit_detail(
            &origin,
            &actor,
            "解除房间撤回授权",
            &room,
            "success",
            &grant.user,
        );
        Ok(oauth)
    })
    .await?;
    if let Some(oauth) = old {
        oauth.revoke(&state.config, &session.matrix.origin).await;
    }
    Ok(())
}

// Called while the server's history lock is held. Refresh rotation stays in
// this room's encrypted record, independent from the scheduler's OAuth session.
pub(super) async fn token(
    state: &AppState,
    matrix: &Matrix,
    admin: &str,
    room: &str,
    server: &str,
    grant: &Grant,
) -> Result<String> {
    verify_role(matrix, admin, room, server, &grant.user).await?;
    let (g, origin, target) = (grant.clone(), matrix.origin.clone(), room.to_owned());
    let mut secret =
        store::access(&state.store, false, move |s| g.open(s, &origin, &target)).await?;
    let token = if let Some(oauth) = &mut secret.oauth {
        let (access, rotated) = oauth
            .current_with_status(&state.config, &matrix.origin)
            .await
            .map_err(|_| invalid())?;
        if rotated {
            let raw = serde_json::to_string(&secret).map_err(AppError::internal)?;
            let id = grant.id.clone();
            store::access(&state.store, true, move |s| {
                let sealed = s.seal(&raw)?;
                let stored = s
                    .data
                    .room_moderators
                    .get_mut(&secret.origin)
                    .and_then(|map| map.get_mut(&secret.room))
                    .filter(|g| g.id == id)
                    .ok_or_else(invalid)?;
                stored.sealed = sealed;
                Ok(())
            })
            .await?;
        }
        access
    } else {
        secret.token
    };
    if identity(matrix, &token).await? != grant.user {
        return Err(invalid());
    }
    Ok(token)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_joined_local_moderators_with_both_permissions_qualify() {
        let mut state = vec![
            json!({"type":"m.room.create","state_key":"","sender":"@owner:test","content":{"room_version":"12","additional_creators":["@extra:test"]}}),
            json!({"type":"m.room.power_levels","state_key":"","content":{
                "redact":60, "events":{"m.room.redaction":70},
                "users":{"@a:test":70,"@b:test":60,"@left:test":100,"@remote:other":100}
            }}),
            json!({"type":"m.room.member","state_key":"@left:test","content":{"membership":"leave"}}),
        ];
        for user in [
            "@a:test",
            "@b:test",
            "@extra:test",
            "@owner:test",
            "@remote:other",
        ] {
            state.push(
                json!({"type":"m.room.member","state_key":user,"content":{"membership":"join"}}),
            );
        }
        let roles = parse_roles(&state, "test").unwrap();
        assert!(roles.local_creator);
        assert_eq!(roles.required_level, 70);
        assert_eq!(roles.moderators, ["@a:test", "@extra:test", "@owner:test"]);
        state[0]["content"]["room_version"] = json!("11");
        assert_eq!(parse_roles(&state, "test").unwrap().moderators, ["@a:test"]);
    }

    #[test]
    fn legacy_numeric_levels_and_missing_or_broken_state() {
        let mut state = vec![
            json!({"type":"m.room.create","state_key":"","content":{"creator":"@remote:elsewhere"}}),
            json!({"type":"m.room.power_levels","state_key":"","content":{"redact":"70","users":{"@a:test":"70"}}}),
            json!({"type":"m.room.member","state_key":"@a:test","content":{"membership":"join"}}),
        ];
        let roles = parse_roles(&state, "test").unwrap();
        assert!(!roles.local_creator);
        assert_eq!(roles.moderators, ["@a:test"]);
        state[1]["content"]["redact"] = json!("bad");
        assert!(parse_roles(&state, "test").is_err());
        assert!(parse_roles(&[], "test").is_err());
    }
}
