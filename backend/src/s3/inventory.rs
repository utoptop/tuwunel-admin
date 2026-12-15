//! Attribute original uploads only when the complete Tuwunel key and size match.
//! No filenames, object keys or access credentials leave this module.
use super::{AppState, Session, Usage, auth};
use crate::{
    app::Payload,
    catalog::encode,
    error::{AppError, Result},
    store::now,
    workspace::validate_id,
};
use axum::{Json, extract::State, http::HeaderMap};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::Method;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::Arc,
};

type Key = [u8; 32];

#[derive(Default)]
pub(super) struct Index {
    objects: HashMap<Key, u64>,
    overflow: bool,
}
impl Index {
    // Allow the aggregate scan to finish even when the in-memory index is full.
    pub(super) fn record(&mut self, name: &str, size: u64) {
        if name.len() != 43 || self.overflow {
            return;
        }
        let mut key = [0; 32];
        if URL_SAFE_NO_PAD.decode_slice(name, &mut key) != Ok(32) {
            return;
        }
        if self.objects.len() >= 200_000 {
            self.overflow = true;
            self.objects = HashMap::new();
            return;
        }
        self.objects.insert(key, size);
    }
}

pub(super) async fn disk(path: Option<PathBuf>) -> Result<Option<Usage>> {
    let Some(path) = path else { return Ok(None) };
    let unavailable = || AppError::new(503, "本地媒体目录无法完整读取，请检查只读挂载和权限");
    tokio::task::spawn_blocking(move || {
        if !path.symlink_metadata()?.is_dir() {
            return Err(std::io::Error::other("invalid directory"));
        }
        let (mut count, mut bytes) = (0, 0u64);
        let mut index = Index::default();
        for entry in path.read_dir()? {
            let entry = entry?;
            let metadata = entry.metadata()?;
            if !metadata.is_file() {
                continue;
            }
            bytes = bytes
                .checked_add(metadata.len())
                .ok_or_else(|| std::io::Error::other("overflow"))?;
            count += 1;
            if let Some(name) = entry.file_name().to_str() {
                index.record(name, metadata.len());
            }
        }
        Ok(Some(Usage {
            count,
            bytes,
            index: Arc::new(index),
            at: now(),
        }))
    })
    .await
    .map_err(|_| unavailable())?
    .map_err(|_| unavailable())
}

// src/service/media/data.rs:create_file_metadata serializes an MXC, two
// big-endian u32 dimensions (zero for originals), disposition and MIME type.
// The admin API returns a parsed filename, so try supported header encodings.
// A candidate is never credited unless its SHA-256 exists in the inventory.
fn candidates(server: &str, id: &str, row: &Value) -> Vec<Key> {
    let mime = row["media_type"].as_str().unwrap_or_default();
    let file = row["upload_name"].as_str().unwrap_or_default();
    if file.len() > 4096 || mime.len() > 1024 {
        return Vec::new();
    }
    let mut hash = Sha256::new();
    hash.update(format!("mxc://{server}/{id}"));
    hash.update([0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0xff]);
    let mut options = Vec::new();
    if file.is_empty() {
        options.extend([String::new(), "inline".into(), "attachment".into()]);
    } else {
        let quoted = file.replace('\\', "\\\\").replace('"', "\\\"");
        let encoded = super::client::escape(file);
        for kind in ["inline", "attachment"] {
            options.push(format!("{kind}; filename=\"{quoted}\""));
            options.push(format!("{kind}; filename={file}"));
            for charset in ["utf-8", "UTF-8"] {
                options.push(format!("{kind}; filename*={charset}''{encoded}"));
            }
        }
    }
    options
        .into_iter()
        .map(|header| {
            hash.clone()
                .chain_update(header)
                .chain_update([0xff])
                .chain_update(mime)
                .finalize()
                .into()
        })
        .collect()
}

struct Stores {
    disk: Vec<Arc<Index>>,
    s3: Vec<Arc<Index>>,
    at: u64,
}
impl Stores {
    async fn load(state: &AppState, s: &Session) -> Result<Self> {
        let reports = state.s3.reports.lock().await;
        let mut result = Self {
            disk: vec![],
            s3: vec![],
            at: u64::MAX,
        };
        let mut paths = HashSet::new();
        let mut prefixes = HashSet::new();
        let mut has_bucket = false;
        let mut s3_ready = true;
        let mut disk_ready = true;
        for b in state.config.s3.buckets.iter().filter(|b| b.matches(s)) {
            has_bucket = true;
            let r = reports.get(&b.id);
            if let Some(u) = r
                .filter(|r| r.usage_error.is_none())
                .and_then(|r| r.usage.as_ref())
                .filter(|u| !u.index.overflow)
            {
                if prefixes.insert((&b.endpoint, &b.bucket, &b.prefix)) {
                    result.s3.push(u.index.clone());
                    result.at = result.at.min(u.at);
                }
            } else {
                s3_ready = false;
            }
            if let Some(path) = &b.local_media_dir
                && paths.insert(path)
            {
                if let Some(u) = r
                    .filter(|r| r.disk_error.is_none())
                    .and_then(|r| r.disk.as_ref())
                    .filter(|u| !u.index.overflow)
                {
                    result.disk.push(u.index.clone());
                    result.at = result.at.min(u.at);
                } else {
                    disk_ready = false;
                }
            }
        }
        if !has_bucket {
            return Err(AppError::new(404, "未接入存储统计"));
        }
        if !s3_ready {
            result.s3.clear();
        }
        if !disk_ready {
            result.disk.clear();
        }
        if result.disk.is_empty() && result.s3.is_empty() {
            return Err(AppError::new(503, "存储清单尚不可用或超过索引上限"));
        }
        Ok(result)
    }
    fn copies(stores: &[Arc<Index>], keys: &[Key], size: u64) -> u64 {
        stores
            .iter()
            .filter(|index| keys.iter().any(|key| index.objects.get(key) == Some(&size)))
            .count() as u64
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct User {
    user_id: String,
}

pub async fn users(
    State(state): State<AppState>,
    headers: HeaderMap,
    Payload(input): Payload<User>,
) -> Result<Json<Value>> {
    let (_, session) = auth(&state, &headers, true).await?;
    let id = &input.user_id;
    validate_id(id)?;
    let server = session
        .user_id
        .split_once(':')
        .map(|(_, s)| s)
        .unwrap_or_default();
    if !id
        .split_once(':')
        .is_some_and(|(user, s)| user.len() > 1 && server == s)
    {
        return Err(AppError::new(400, "只能核对本服用户的上传"));
    }
    let _permit = state
        .s3
        .lookups
        .acquire()
        .await
        .expect("monitor remains open");
    let stores = Stores::load(&state, &session).await?;
    let path = format!("/_synapse/admin/v1/users/{}/media", encode(id));
    let (mut disk, mut s3, mut unknown) = (0u64, 0u64, 0u64);
    let mut seen = HashSet::new();
    let mut total = None;
    let invalid = || AppError::new(502, "用户媒体清单不完整或已变化，请刷新重试");
    loop {
        let offset = seen.len();
        let response = session
            .matrix
            .request(
                &session.token,
                Method::GET,
                &format!("{path}?from={offset}&limit=5000&order_by=media_id&dir=f"),
                None,
            )
            .await?;
        let expected = response["total"].as_u64().ok_or_else(invalid)?;
        if expected > 200_000 || total.replace(expected).is_some_and(|n| n != expected) {
            return Err(invalid());
        }
        let rows = response["media"].as_array().ok_or_else(invalid)?;
        for row in rows {
            let mid = row["media_id"]
                .as_str()
                .filter(|m| !m.is_empty() && m.len() <= 1024 && !m.contains('/'))
                .ok_or_else(invalid)?;
            if !seen.insert(mid.to_owned()) || row["user_id"].as_str().is_some_and(|u| u != id) {
                return Err(invalid());
            }
            let Some(size) = row["media_length"].as_u64() else {
                unknown += 1;
                continue;
            };
            let keys = candidates(server, mid, row);
            let d = Stores::copies(&stores.disk, &keys, size);
            let c = Stores::copies(&stores.s3, &keys, size);
            if d + c == 0 {
                unknown += 1;
            }
            disk = d
                .checked_mul(size)
                .and_then(|v| disk.checked_add(v))
                .ok_or_else(invalid)?;
            s3 = c
                .checked_mul(size)
                .and_then(|v| s3.checked_add(v))
                .ok_or_else(invalid)?;
        }
        let next = &response["next_token"];
        if next.is_null() && seen.len() as u64 == expected {
            break;
        }
        let cursor = next.as_u64().or_else(|| next.as_str()?.parse().ok());
        if rows.is_empty() || seen.len() as u64 >= expected || cursor != Some(seen.len() as u64) {
            return Err(invalid());
        }
    }
    Ok(Json(
        json!({"disk":(!stores.disk.is_empty()).then_some(disk),"s3":(!stores.s3.is_empty()).then_some(s3),"unmatched":unknown,"count":seen.len(),"at":stores.at}),
    ))
}
