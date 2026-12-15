//! Profile changes are state events. A purge never removes them. Only redact
//! superseded public profile fields, and keep the current state authoritative.
use super::*;

type Key = (String, String);
pub(super) type Snapshot = HashMap<Key, String>;

fn key(event: &Value) -> Option<Key> {
    let ty = event["type"].as_str()?;
    let state_key = event["state_key"].as_str()?;
    match ty {
        "m.room.member" if state_key.starts_with('@') && state_key.contains(':') => {}
        "m.room.name" | "m.room.avatar" | "m.room.topic" if state_key.is_empty() => {}
        _ => return None,
    }
    Some((ty.to_owned(), state_key.to_owned()))
}

fn invalid() -> AppError {
    AppError::new(502, "无法核实房间当前资料，已停止此房间的清理")
}

pub(super) async fn snapshot(
    matrix: &Matrix,
    token: &str,
    room: &str,
    timeout: Option<u64>,
) -> Result<Snapshot> {
    let path = format!("/_synapse/admin/v1/rooms/{}/state", encode(room));
    let data = matrix
        .request_with_timeout(token, Method::GET, &path, None, timeout)
        .await?;
    let mut current = Snapshot::new();
    for e in data["state"].as_array().ok_or_else(invalid)? {
        if e.get("room_id").is_some_and(|r| r != room) {
            return Err(invalid());
        }
        if let Some(k) = key(e) {
            let id = e["event_id"]
                .as_str()
                .filter(|v| scan::valid_event_id(v))
                .ok_or_else(invalid)?;
            if current.insert(k, id.to_owned()).is_some() {
                return Err(invalid());
            }
        }
    }
    Ok(current)
}

#[derive(Default)]
pub(super) struct Profiles {
    // Never persist old display names, avatars or topics in plans or logs.
    selected: HashMap<String, Key>,
    member: u64,
    room: u64,
    current: u64,
    stripped: u64,
    pub(super) joins: u64,
    pub(super) changes: u64,
}

impl Profiles {
    pub(super) fn inspect(
        &mut self,
        ev: &Value,
        id: &str,
        current: &Snapshot,
        enabled: bool,
        redacted: &mut HashSet<String>,
    ) -> Result<bool> {
        let Some(k) = key(ev) else { return Ok(false) };
        let member = k.0 == "m.room.member";
        let content = &ev["content"];
        let stripped = ev["unsigned"]["redacted_because"].is_object();
        let has_data = match k.0.as_str() {
            "m.room.member" => {
                content.get("displayname").is_some() || content.get("avatar_url").is_some()
            }
            "m.room.avatar" => content.get("url").is_some() || content.get("info").is_some(),
            "m.room.name" => content.get("name").is_some(),
            "m.room.topic" => content.get("topic").is_some() || content.get("m.topic").is_some(),
            _ => false,
        };
        if stripped {
            // Require actual removal as well as the redaction marker.
            if !has_data {
                redacted.insert(id.to_owned());
                self.stripped += 1;
            }
            return Ok(false);
        }
        if member {
            if content["membership"] != "join" {
                return Ok(false);
            }
            if ev["unsigned"]["prev_content"]["membership"] == "join" {
                self.changes += 1;
            } else {
                self.joins += 1;
            }
        }
        if !enabled || !has_data {
            return Ok(false);
        }
        let latest = current.get(&k).ok_or_else(invalid)?;
        if latest == id {
            self.current += 1;
            return Ok(false);
        }
        if member {
            self.member += 1;
        } else {
            self.room += 1;
        }
        self.selected.insert(id.to_owned(), k);
        Ok(true)
    }

    pub(super) fn count(&self) -> usize {
        self.selected.len()
    }
    pub(super) fn summary(&self, admin: Option<&admin::AdminPlan>) -> Value {
        let unsupported = self
            .selected
            .keys()
            .filter(|id| admin.is_some_and(|a| a.unsynced.contains(*id)))
            .count();
        json!({"matched":self.count(),"member":self.member,"room":self.room,"current":self.current,
            "alreadyRedacted":self.stripped,"unsynced":unsupported, "joins":self.joins,"changes":self.changes})
    }

    pub(super) async fn check_current(
        &self,
        matrix: &Matrix,
        token: &str,
        room: &str,
        timeout: Option<u64>,
    ) -> Result<()> {
        if self.selected.is_empty() {
            return Ok(());
        }
        let latest = snapshot(matrix, token, room, timeout).await?;
        for (id, key) in &self.selected {
            if latest.get(key).is_none_or(|v| v == id) {
                return Err(AppError::new(409, "房间当前状态已变化，请重新预检"));
            }
        }
        Ok(())
    }
}
