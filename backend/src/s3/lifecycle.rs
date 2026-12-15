//! S3 lifecycle cannot distinguish a Matrix avatar from any other hashed object.
//! Only online STANDARD_IA transitions and aborting unfinished uploads are expressible.
use super::{
    Bucket, bad_xml,
    client::{Reply, S3},
    xml,
};
use crate::error::{AppError, Result};
use roxmltree::Node;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::ops::Range;

#[derive(Clone, Default, Serialize, Deserialize, PartialEq, Debug)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Rules {
    pub enabled: bool,
    pub transition_days: Option<u32>,
    pub abort_days: Option<u32>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub revision: String,
    pub rules: Option<Rules>,
    pub risks: usize,
    pub others: usize,
    pub conflict: bool,
}
struct Inspection {
    status: Status,
    range: Range<usize>,
    empty: bool,
}
fn field<'a>(node: Node<'a, '_>, name: &str) -> Option<&'a str> {
    node.children()
        .find(|n| n.has_tag_name(name))
        .map(|n| n.text().unwrap_or(""))
}
fn id(b: &Bucket) -> String {
    format!(
        "tuwunel-admin-safe-v1-{:x}",
        Sha256::digest(format!("{}/{}", b.bucket, b.prefix))
    )
}
fn owned(node: Node<'_, '_>, b: &Bucket) -> Option<Rules> {
    let mut r = Rules::default();
    let mut names = std::collections::HashSet::new();
    for child in node.children().filter(Node::is_element) {
        if !names.insert(child.tag_name().name()) {
            return None;
        }
        match child.tag_name().name() {
            "ID" => {}
            "Status" => {
                r.enabled = match child.text()? {
                    "Enabled" => true,
                    "Disabled" => false,
                    _ => return None,
                }
            }
            "Filter"
                if child.children().filter(Node::is_element).count() == 1
                    && field(child, "Prefix") == Some(&b.prefix) => {}
            "Prefix" if child.text().unwrap_or_default() == b.prefix => {}
            "Transition"
                if child.children().filter(Node::is_element).count() == 2
                    && field(child, "StorageClass") == Some("STANDARD_IA") =>
            {
                r.transition_days = Some(field(child, "Days")?.parse().ok()?);
            }
            "AbortIncompleteMultipartUpload"
                if child.children().filter(Node::is_element).count() == 1 =>
            {
                r.abort_days = Some(field(child, "DaysAfterInitiation")?.parse().ok()?);
            }
            _ => return None,
        }
    }
    if !names.contains("Status")
        || (names.contains("Filter") && names.contains("Prefix"))
        || (!names.contains("Filter") && !names.contains("Prefix") && !b.prefix.is_empty())
        || (r.transition_days.is_none() && r.abort_days.is_none())
    {
        return None;
    }
    Some(r)
}
fn inspect(reply: &Reply, b: &Bucket) -> Result<Inspection> {
    let doc = xml(&reply.body)?;
    let root = doc.root_element();
    if !root.has_tag_name("LifecycleConfiguration")
        || !reply.body[root.range()].starts_with("<LifecycleConfiguration")
    {
        return Err(bad_xml());
    }
    let empty = reply.body[root.range()].ends_with("/>");
    let end = if empty {
        root.range().end - 2
    } else {
        reply
            .body
            .rfind("</LifecycleConfiguration")
            .ok_or_else(bad_xml)?
    };
    let mut range = end..end;
    let mut status = Status {
        revision: format!(
            "{:x}",
            Sha256::digest(format!(
                "{}\0{}",
                reply.minimum.as_deref().unwrap_or_default(),
                reply.body
            ))
        ),
        rules: None,
        risks: 0,
        others: 0,
        conflict: false,
    };
    let rule_id = id(b);
    for node in root.children().filter(Node::is_element) {
        if !node.has_tag_name("Rule") {
            return Err(bad_xml());
        }
        let prefix = node
            .descendants()
            .find(|n| n.has_tag_name("Prefix"))
            .and_then(|n| n.text())
            .unwrap_or("");
        if field(node, "Status") != Some("Disabled")
            && (b.prefix.starts_with(prefix) || prefix.starts_with(&b.prefix))
            && node.descendants().any(|n| {
                n.has_tag_name("Expiration") || n.has_tag_name("NoncurrentVersionExpiration")
            })
        {
            status.risks += 1;
        }
        if field(node, "ID") == Some(rule_id.as_str()) {
            let rules = owned(node, b);
            status.conflict |= status.rules.is_some() || rules.is_none();
            status.rules = rules;
            range = node.range();
        } else {
            status.others += 1;
        }
    }
    Ok(Inspection {
        status,
        range,
        empty,
    })
}
pub async fn read(s3: &S3<'_>, b: &Bucket) -> Result<Status> {
    Ok(inspect(&s3.lifecycle().await?, b)?.status)
}

fn render(b: &Bucket, rules: &Rules) -> Result<String> {
    if rules.transition_days.is_none() && rules.abort_days.is_none()
        || rules
            .transition_days
            .is_some_and(|n| !(30..=36500).contains(&n))
        || rules.abort_days.is_some_and(|n| !(1..=365).contains(&n))
    {
        return Err(AppError::new(
            400,
            "至少选择一项。低频存储支持 30–36500 天，未完成上传支持 1–365 天",
        ));
    }
    let prefix = b
        .prefix
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let mut s = format!(
        "<Rule><ID>{}</ID><Filter><Prefix>{prefix}</Prefix></Filter><Status>{}</Status>",
        id(b),
        if rules.enabled { "Enabled" } else { "Disabled" }
    );
    if let Some(days) = rules.transition_days {
        s.push_str(&format!(
            "<Transition><Days>{days}</Days><StorageClass>STANDARD_IA</StorageClass></Transition>"
        ));
    }
    if let Some(days) = rules.abort_days {
        s.push_str(&format!("<AbortIncompleteMultipartUpload><DaysAfterInitiation>{days}</DaysAfterInitiation></AbortIncompleteMultipartUpload>"));
    }
    s.push_str("</Rule>");
    Ok(s)
}

pub async fn update(s3: &S3<'_>, b: &Bucket, revision: &str, mut rules: Rules) -> Result<Status> {
    let mut reply = s3.lifecycle().await?;
    let Inspection {
        status,
        range,
        empty,
    } = inspect(&reply, b)?;
    if status.revision != revision {
        return Err(AppError::new(409, "桶规则已变更，请重新扫描后核对"));
    }
    if status.risks > 0 || status.conflict {
        return Err(AppError::new(
            409,
            "检测到可能删除头像的到期规则或规则冲突，请先在存储服务中核对",
        ));
    }
    if !rules.enabled {
        rules = status
            .rules
            .ok_or_else(|| AppError::new(409, "没有可停用的面板规则"))?;
        rules.enabled = false;
    }
    let rule = render(b, &rules)?;
    if empty {
        reply.body.replace_range(
            range.start..range.start + 2,
            &format!(">{rule}</LifecycleConfiguration>"),
        );
    } else {
        reply.body.replace_range(range, &rule);
    }
    let desired = inspect(&reply, b)?.status;
    if desired.conflict
        || desired.rules.as_ref() != Some(&rules)
        || desired.others != status.others
        || desired.risks > 0
    {
        return Err(bad_xml());
    }
    s3.put_lifecycle(reply.body, reply.minimum.as_deref())
        .await?;
    let saved = read(s3, b)
        .await
        .map_err(|_| AppError::new(502, "已提交，暂时无法复核，请重新扫描后确认"))?;
    if saved.rules != Some(rules)
        || saved.others != desired.others
        || saved.conflict
        || saved.risks > 0
    {
        return Err(AppError::new(
            409,
            "存储服务回读的规则与提交不一致，请重新扫描并检查服务商控制台",
        ));
    }
    Ok(saved)
}
