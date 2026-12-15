//! Tuwunel stores MXCs globally. A link in an arbitrary room does not grant
//! permission to erase a file. Require the actual uploader's message and scan
//! remaining references once per batch, after the rooms are confirmed gone.
use super::*;

#[derive(Default)]
pub(super) struct Inventory {
    local: HashMap<String, HashSet<String>>,
    remote: HashSet<String>,
    avatars: HashSet<String>,
    encrypted: usize,
}
fn local_id<'a>(uri: &'a str, server: &str) -> Option<&'a str> {
    let (origin, id) = uri.strip_prefix("mxc://")?.split_once('/')?;
    (server.eq_ignore_ascii_case(origin)
        && !id.is_empty()
        && id.len() <= 255
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_')))
    .then_some(id)
}
pub(super) async fn references(s: &Session, id: &str) -> Result<Value> {
    let data = get(s, &format!("/_synapse/admin/v1/room/{}/media", encode(id))).await?;
    for name in ["local", "remote"] {
        if !data[name]
            .as_array()
            .is_some_and(|list| list.iter().all(Value::is_string))
        {
            return Err(incomplete());
        }
    }
    Ok(data)
}

pub(super) async fn inventory(s: &Session, server: &str, id: &str) -> Result<Inventory> {
    let mut out = Inventory::default();
    let refs = references(s, id).await?;
    for uri in refs["remote"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        out.remote.insert(uri.to_owned());
    }
    for uri in refs["local"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        out.local.entry(uri.to_owned()).or_default();
    }
    if out.local.is_empty() {
        return Ok(out);
    }
    let base = format!(
        "/_synapse/admin/v1/rooms/{}/messages?dir=f&limit=100",
        encode(id)
    );
    let mut path = base.clone();
    let mut seen = HashSet::new();
    loop {
        let page = get(s, &path).await?;
        for e in page["chunk"].as_array().ok_or_else(incomplete)? {
            if e.get("room_id").is_some_and(|room| room != id) {
                return Err(incomplete());
            }
            let content = &e["content"];
            match e["type"].as_str() {
                Some("m.room.avatar") => {
                    out.protect_avatar(&content["url"]);
                    out.protect_avatar(&content["info"]["thumbnail_url"]);
                    continue;
                }
                Some("m.room.member") => {
                    out.protect_avatar(&content["avatar_url"]);
                    continue;
                }
                _ => {}
            }
            let Some(sender) = e["sender"].as_str().filter(|u| sender_is_local(u, server)) else {
                continue;
            };
            if !matches!(
                e["type"].as_str(),
                Some("m.room.message" | "m.sticker" | "m.image" | "m.video" | "m.audio" | "m.file")
            ) {
                continue;
            }
            for uri in [&content["url"], &content["info"]["thumbnail_url"]]
                .into_iter()
                .filter_map(Value::as_str)
            {
                if let Some(senders) = out.local.get_mut(uri) {
                    senders.insert(sender.to_owned());
                }
            }
        }
        if page["end"].is_null() {
            break;
        }
        let cursor = page["end"]
            .as_str()
            .filter(|c| !c.is_empty())
            .ok_or_else(incomplete)?;
        if !seen.insert(cursor.to_owned()) || seen.len() > 20_000 {
            return Err(incomplete());
        }
        path = format!("{base}&from={}", encode(cursor));
    }
    Ok(out)
}

fn protect(value: &Value, files: &mut HashMap<String, HashSet<String>>) {
    match value {
        Value::String(uri) => {
            files.remove(uri);
        }
        Value::Array(a) => {
            for v in a {
                protect(v, files)
            }
        }
        Value::Object(o) => {
            for v in o.values() {
                protect(v, files)
            }
        }
        _ => {}
    }
}

impl Inventory {
    pub(super) fn protect_avatar(&mut self, url: &Value) {
        if let Some(mxc) = url.as_str().filter(|s| s.starts_with("mxc://")) {
            self.avatars.insert(mxc.to_owned());
        }
    }

    pub(super) fn merge(&mut self, other: Self) {
        self.remote.extend(other.remote);
        self.avatars.extend(other.avatars);
        for (uri, owners) in other.local {
            self.local.entry(uri).or_default().extend(owners)
        }
        self.encrypted += other.encrypted;
    }
    pub(super) fn mark_encrypted(&mut self) {
        self.encrypted += 1;
    }

    async fn exclude_references(&mut self, s: &Session) -> Result<()> {
        self.local
            .retain(|uri, owners| !owners.is_empty() && !self.avatars.contains(uri));
        if self.local.is_empty() {
            return Ok(());
        }
        let rooms = directory(s, false).await?;
        for (id, row) in &rooms {
            if empty_index(s, id, row).await? {
                continue;
            }
            let refs = references(s, id).await?;
            protect(&refs["local"], &mut self.local);
            if self.local.is_empty() {
                return Ok(());
            }
            let state = get(s, &format!("/_synapse/admin/v1/rooms/{}/state", encode(id))).await?;
            if !state["state"].is_array() {
                return Err(incomplete());
            }
            protect(&state["state"], &mut self.local);
        }
        for user in directory(s, true).await?.values() {
            protect(&user["avatar_url"], &mut self.local)
        }
        if rooms.keys().ne(directory(s, false).await?.keys()) {
            return Err(changed());
        }
        Ok(())
    }

    pub(super) async fn clean(mut self, s: &Session, server: &str) -> Value {
        let total = self.local.len();
        let mut deleted = 0;
        let mut failed = 0;
        let mut bytes = 0u64;
        let mut error = None;
        if let Err(e) = self.exclude_references(s).await {
            error = Some(format!("无法核实其他引用，已保留全部附件。{}", e.message));
        } else {
            for (uri, owners) in self.local {
                let Some(id) = local_id(&uri, server) else {
                    continue;
                };
                match delete_file(s, server, id, &owners).await {
                    Ok(Some(size)) => {
                        deleted += 1;
                        bytes = bytes.saturating_add(size);
                    }
                    Ok(None) => {}
                    Err(_) => {
                        failed += 1;
                    }
                }
            }
        }
        json!({"total":total,"deleted":deleted,"bytes":bytes,"kept":total-deleted-failed,"failed":failed,"remote":self.remote.len(),"encryptedRooms":self.encrypted,"error":error})
    }
}
async fn delete_file(
    s: &Session,
    server: &str,
    id: &str,
    owners: &HashSet<String>,
) -> Result<Option<u64>> {
    let path = format!("/_synapse/admin/v1/media/{}/{}", encode(server), encode(id));
    let data = match get(s, &path).await {
        Err(e) if e.status == StatusCode::NOT_FOUND && e.code == "M_NOT_FOUND" => return Ok(None),
        other => other?,
    };
    let m = &data["media_info"];
    if m["media_id"] != id
        || !m["user_id"]
            .as_str()
            .is_some_and(|owner| owners.contains(owner))
        || m["safe_from_quarantine"] != false
        || !m["quarantined_by"].is_null()
        || !m["url_cache"].is_null()
    {
        return Ok(None);
    }
    let reply = s
        .matrix
        .request(&s.token, Method::DELETE, &path, None)
        .await?;
    if reply["total"] != 1 || reply["deleted_media"] != json!([id]) {
        return Err(incomplete());
    }
    match get(s, &path).await {
        Err(e) if e.status == StatusCode::NOT_FOUND && e.code == "M_NOT_FOUND" => {
            Ok(Some(m["media_length"].as_u64().unwrap_or_default()))
        }
        _ => Err(incomplete()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn protects_avatars_referenced_across_removed_rooms() {
        let mut original = Inventory::default();
        original.protect_avatar(&json!("mxc://test/shared"));
        let mut second = Inventory::default();
        second.local.insert(
            "mxc://test/shared".into(),
            HashSet::from(["@a:test".into()]),
        );
        original.merge(second);
        assert!(original.avatars.contains("mxc://test/shared"));
    }
    #[test]
    fn only_opaque_local_ids_can_be_deleted() {
        for uri in [
            "mxc://other/file",
            "mxc://test/..",
            "mxc://test/a%2fb",
            "mxc://test/a/b",
            "mxc://test/",
        ] {
            assert!(local_id(uri, "test").is_none());
        }
        assert_eq!(local_id("mxc://test/a_b-1", "test"), Some("a_b-1"));
    }
}
