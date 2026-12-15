//! Tuwunel's administrator task can redact a local user's own messages without
//! joining the room. It selects by sender and inclusive milliseconds, not ID.
use super::*;
use std::collections::BTreeMap;

#[derive(Default)]
pub(super) struct Slot {
    pub seen: usize,
    pub ids: Vec<String>,
}

#[derive(Default)]
pub(super) struct AdminPlan {
    pub slots: BTreeMap<(String, u64), Slot>,
    pub unsynced: HashSet<String>,
    pub remote: usize,
    pub departed: usize,
    pub ambiguous: usize,
}

impl AdminPlan {
    pub fn summary(&self) -> Value {
        json!({"unsynced":self.unsynced.len(),"remote":self.remote,
            "departed":self.departed,"ambiguous":self.ambiguous})
    }

    pub async fn prepare(
        &mut self,
        matrix: &Matrix,
        token: &str,
        room: &str,
        targets: &[String],
    ) -> Result<()> {
        self.unsynced = targets.iter().cloned().collect();
        self.slots.retain(|_, slot| !slot.ids.is_empty());
        if self.slots.is_empty() {
            return Ok(());
        }
        // An older implementation that ignores timestamps could redact unrelated
        // messages. Never probe support with a destructive request.
        let version = matrix
            .request(
                token,
                Method::GET,
                "/_synapse/admin/v1/server_version",
                None,
            )
            .await?;
        let supported = version["server_version"].as_str().is_some_and(|v| {
            let mut parts = v.trim_start_matches('v').split('.');
            parts.next() == Some("2")
                && parts
                    .next()
                    .and_then(|s| s.parse::<u32>().ok())
                    .is_some_and(|n| n >= 1)
        });
        if !supported {
            return Err(AppError::new(
                409,
                "无法确认服务器支持按毫秒限定撤回任务。请检查 Tuwunel 版本或授权房管。",
            ));
        }
        let path = format!("/_synapse/admin/v1/rooms/{}/members", encode(room));
        let members = matrix.request(token, Method::GET, &path, None).await?;
        let joined = members["members"]
            .as_array()
            .and_then(|list| {
                list.iter()
                    .map(Value::as_str)
                    .collect::<Option<HashSet<_>>>()
            })
            .ok_or_else(|| AppError::new(502, "无法核实原发送者的房间成员状态"))?;
        if members["total"]
            .as_u64()
            .is_some_and(|n| n != joined.len() as u64)
        {
            return Err(AppError::new(502, "房间成员列表不完整，已停止清理"));
        }
        self.slots.retain(|(sender, ts), slot| {
            if !joined.contains(sender.as_str()) {
                self.departed += slot.ids.len();
                return false;
            }
            // A membership event, excluded message or retained event sharing
            // the timestamp makes this selector unsafe, even with a limit.
            if slot.seen != slot.ids.len() || *ts > 9_007_199_254_740_991 {
                self.ambiguous += slot.ids.len();
                return false;
            }
            for id in &slot.ids {
                self.unsynced.remove(id);
            }
            true
        });
        Ok(())
    }
}

pub(super) async fn redact(
    matrix: &Matrix,
    token: &str,
    room: &str,
    sender: &str,
    ts: u64,
    count: usize,
    timeout: Option<u64>,
) -> Result<()> {
    let path = format!("/_synapse/admin/v1/user/{}/redact", encode(sender));
    let body = json!({"rooms":[room],"after_ts":ts,"before_ts":ts,"limit":count,
        "use_admin":false,"reason":"Server administrator: room message retention"});
    let result = matrix
        .request_with_timeout(token, Method::POST, &path, Some(&body), timeout)
        .await?;
    let id = result["redact_id"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 255)
        .ok_or_else(|| AppError::new(502, "未收到管理员撤回任务 ID"))?;
    let status = format!("/_synapse/admin/v1/user/redact_status/{}", encode(id));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout.unwrap_or(60));
    loop {
        let reply = matrix
            .request_with_timeout(token, Method::GET, &status, None, timeout)
            .await?;
        match reply["status"].as_str() {
            Some("complete")
                if reply["failed_redactions"]
                    .as_object()
                    .is_some_and(|m| m.is_empty()) =>
            {
                return Ok(());
            }
            Some("active" | "scheduled" | "pending" | "running")
                if tokio::time::Instant::now() < deadline =>
            {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Some("active" | "scheduled" | "pending" | "running") => {
                return Err(AppError::new(504, "等待管理员撤回任务超时，已停止本机清理"));
            }
            _ => {
                return Err(AppError::new(
                    502,
                    "管理员撤回任务失败或结果不完整，已停止本机清理",
                ));
            }
        }
    }
}
