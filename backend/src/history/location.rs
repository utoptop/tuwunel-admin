//! Matrix location pins and MSC3672 live sharing use different events.
//! Never extract coordinates or treat arbitrary text/map links as locations.
use super::*;

// MSC3672 also permits one state event type per tracker, for example
// m.beacon_info.@alice:example.org.1. Never match unrelated custom types.
pub(super) fn info(ty: &str, sender: &str) -> bool {
    ["m.beacon_info", "org.matrix.msc3672.beacon_info"]
        .iter()
        .any(|base| {
            ty == *base
                || ty
                    .strip_prefix(base)
                    .and_then(|s| s.strip_prefix('.'))
                    .and_then(|s| s.strip_prefix(sender))
                    .and_then(|s| s.strip_prefix('.'))
                    .is_some_and(|id| !id.is_empty() && !id.contains(char::is_whitespace))
        })
}

fn position(ty: &str) -> bool {
    matches!(ty, "m.beacon" | "org.matrix.msc3672.beacon")
}

pub(super) fn pin(ty: &str, content: &Value) -> bool {
    if matches!(ty, "m.location" | "org.matrix.msc3488.location") {
        return true;
    }
    if ty != "m.room.message" {
        return false;
    }
    let content = content.get("m.new_content").unwrap_or(content);
    matches!(
        content["msgtype"].as_str(),
        Some("m.location" | "org.matrix.msc3488.location")
    ) || ["m.location", "org.matrix.msc3488.location"]
        .iter()
        .any(|key| {
            content[*key]["uri"]
                .as_str()
                .is_some_and(|uri| uri.starts_with("geo:"))
        })
}

fn ended(ev: &Value, at: u64) -> bool {
    let c = &ev["content"];
    let meta = c
        .get("m.beacon_info")
        .or_else(|| c.get("org.matrix.msc3672.beacon_info"))
        .unwrap_or(c);
    if meta.get("live").or_else(|| c.get("live")) == Some(&Value::Bool(false)) {
        return true;
    }
    let Some(duration) = meta
        .get("timeout")
        .or_else(|| c.get("timeout"))
        .and_then(Value::as_u64)
    else {
        return false;
    };
    let start = [
        c.get("m.ts"),
        c.get("org.matrix.msc3488.ts"),
        meta.get("m.ts"),
        meta.get("org.matrix.msc3488.ts"),
        ev.get("origin_server_ts"),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_u64)
    .max();
    start
        .and_then(|ts| ts.checked_add(duration))
        .is_some_and(|end| end <= at)
}

#[derive(Default)]
pub(super) struct Locations {
    selected: HashSet<String>,
    protected: HashSet<String>,
    pins: usize,
    updates: usize,
    sessions: usize,
}

impl Locations {
    pub(super) fn select_session(&mut self, ev: &Value, id: &str, sender: &str) -> bool {
        if ev["state_key"] != sender || !ended(ev, now()) {
            self.protected.insert(id.to_owned());
            return false;
        }
        self.sessions += 1;
        self.selected.insert(id.to_owned());
        true
    }

    pub(super) fn select_point(
        &mut self,
        ty: &str,
        content: &Value,
        id: &str,
        only_locations: bool,
    ) -> bool {
        if position(ty) {
            if only_locations
                && content["m.relates_to"]["event_id"]
                    .as_str()
                    .is_some_and(|id| self.protected.contains(id))
            {
                return false;
            }
            self.updates += 1;
        } else if pin(ty, content) {
            self.pins += 1;
        } else {
            return false;
        }
        self.selected.insert(id.to_owned());
        true
    }

    pub(super) fn summary(&self, admin: Option<&admin::AdminPlan>) -> Value {
        let unsupported = self
            .selected
            .iter()
            .filter(|id| admin.is_some_and(|a| a.unsynced.contains(*id)))
            .count();
        json!({"matched":self.selected.len(),"pins":self.pins,"updates":self.updates,"sessions":self.sessions,"protected":self.protected.len(),"unsynced":unsupported})
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tracker_is_scoped_to_its_owner() {
        for ns in ["m", "org.matrix.msc3672"] {
            let prefix = format!("{ns}.beacon_info");
            assert!(info(&prefix, "@a:test"));
            assert!(info(&format!("{prefix}.@a:test.2"), "@a:test"));
            for suffix in [".@b:test.2", ".@a:test.", ".other", "_extra"] {
                assert!(!info(&format!("{prefix}{suffix}"), "@a:test"));
            }
        }
    }
    #[test]
    fn beacon_duration_may_be_nested_and_must_not_overflow() {
        let mut e = json!({"origin_server_ts":10,"content":{"m.ts":20,"m.beacon_info":{"live":true,"timeout":100}}});
        assert!(!ended(&e, 119));
        assert!(ended(&e, 120));
        e["content"]["m.beacon_info"]["timeout"] = json!(u64::MAX);
        assert!(!ended(&e, u64::MAX));
        e["content"] = json!({"live":true});
        assert!(!ended(&e, 200));
        e["content"] = json!({"live":false});
        assert!(ended(&e, 200));
    }
}
