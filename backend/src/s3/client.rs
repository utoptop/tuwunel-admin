//! Only bucket-level list and lifecycle requests. No object write/delete API.
use super::{Bucket, bad_xml, xml};
use crate::error::{AppError, Result};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::Utc;
use hmac::{Hmac, Mac};
use md5::Md5;
use reqwest::{Client, Method, redirect::Policy};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    time::Duration,
};
use url::{Position, Url};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Keys {
    key: String,
    secret: String,
    #[serde(default)]
    token: String,
}

pub struct S3<'a> {
    http: Client,
    bucket: &'a Bucket,
    url: Url,
    keys: Keys,
}
pub struct Reply {
    pub body: String,
    pub minimum: Option<String>,
}
const MINIMUM: &str = "x-amz-transition-default-minimum-object-size";

fn mac(key: &[u8], data: &str) -> Vec<u8> {
    let mut h = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts any key length");
    h.update(data.as_bytes());
    h.finalize().into_bytes().to_vec()
}
fn escape(value: &str) -> String {
    use std::fmt::Write;
    let mut result = String::new();
    for b in value.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
            result.push(char::from(b));
        } else {
            let _ = write!(result, "%{b:02X}");
        }
    }
    result
}
fn network(_: reqwest::Error) -> AppError {
    AppError::new(502, "无法连接对象存储或请求超时，请检查端点、TLS 和网络")
}
impl<'a> S3<'a> {
    pub async fn new(b: &'a Bucket) -> Result<Self> {
        let cred_error = || AppError::new(503, "S3 凭据文件不可用，请检查挂载、权限和 TOML 字段");
        let text = tokio::fs::read_to_string(&b.credentials_file)
            .await
            .map_err(|_| cred_error())?;
        let keys: Keys = toml::from_str(&text).map_err(|_| cred_error())?;
        if keys.key.is_empty()
            || keys.secret.is_empty()
            || !keys.key.bytes().all(|c| c.is_ascii_graphic())
            || !keys.token.bytes().all(|c| c.is_ascii_graphic())
        {
            return Err(cred_error());
        }
        let http = Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(Policy::none())
            .build()
            .map_err(network)?;
        let mut url = Url::parse(&b.endpoint).map_err(|_| AppError::new(500, "S3 端点无效"))?;
        if b.use_vhost_request {
            let host = format!("{}.{}", b.bucket, url.host_str().unwrap_or_default());
            url.set_host(Some(&host))
                .map_err(|_| AppError::new(500, "存储桶域名无效"))?;
        } else {
            url.set_path(&format!("/{}", b.bucket));
        }
        Ok(Self {
            http,
            bucket: b,
            url,
            keys,
        })
    }

    // AWS Signature V4. Query arguments are encoded once and sorted before signing.
    async fn send(
        &self,
        params: BTreeMap<&str, &str>,
        body: Option<String>,
        minimum: Option<&str>,
    ) -> Result<Reply> {
        let lifecycle = params.contains_key("lifecycle");
        let method = if body.is_some() {
            Method::PUT
        } else {
            Method::GET
        };
        let data = body.unwrap_or_default();
        let query = params
            .iter()
            .map(|(k, v)| format!("{k}={}", escape(v)))
            .collect::<Vec<_>>()
            .join("&");
        let mut url = self.url.clone();
        url.set_query(Some(&query));
        let timestamp = Utc::now().format("%Y%m%dT%H%M%SZ").to_string();
        let day = &timestamp[..8];
        let region = &self.bucket.region;
        let scope = format!("{day}/{region}/s3/aws4_request");
        let hash = format!("{:x}", Sha256::digest(data.as_bytes()));
        let mut headers = BTreeMap::from([
            (
                "host",
                url[Position::BeforeHost..Position::AfterPort].to_owned(),
            ),
            ("x-amz-content-sha256", hash.clone()),
            ("x-amz-date", timestamp.clone()),
        ]);
        if !self.keys.token.is_empty() {
            headers.insert("x-amz-security-token", self.keys.token.clone());
        }
        if method == Method::PUT {
            headers.insert("content-md5", STANDARD.encode(Md5::digest(data.as_bytes())));
            headers.insert("content-type", "application/xml".to_owned());
            if let Some(v) = minimum {
                headers.insert(MINIMUM, v.to_owned());
            }
        }
        let names = headers.keys().copied().collect::<Vec<_>>().join(";");
        let lines = headers
            .iter()
            .map(|(k, v)| format!("{k}:{v}\n"))
            .collect::<String>();
        let canonical = format!(
            "{method}\n{}\n{query}\n{lines}\n{names}\n{hash}",
            url.path()
        );
        let signing = format!(
            "AWS4-HMAC-SHA256\n{timestamp}\n{scope}\n{:x}",
            Sha256::digest(canonical)
        );
        let mut key = format!("AWS4{}", self.keys.secret).into_bytes();
        for part in [day, region, "s3", "aws4_request"] {
            key = mac(&key, part);
        }
        let signature = mac(&key, &signing)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let auth = format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={names}, Signature={signature}",
            self.keys.key
        );
        let mut request = self
            .http
            .request(method.clone(), url)
            .header("authorization", auth);
        for (name, value) in headers {
            request = request.header(name, value);
        }
        if !data.is_empty() {
            request = request.body(data);
        }
        let mut response = request.send().await.map_err(network)?;
        let status = response.status().as_u16();
        let minimum = match response.headers().get(MINIMUM) {
            None => None,
            Some(h) => match h.to_str().unwrap_or_default() {
                v @ ("varies_by_storage_class" | "all_storage_classes_128K") => Some(v.to_owned()),
                _ => return Err(bad_xml()),
            },
        };
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(network)? {
            if bytes.len() + chunk.len() > 8 * 1024 * 1024 {
                return Err(bad_xml());
            }
            bytes.extend_from_slice(&chunk);
        }
        let body = String::from_utf8(bytes).map_err(|_| bad_xml())?;
        if (200..300).contains(&status) {
            return Ok(Reply { body, minimum });
        }
        if lifecycle
            && method == Method::GET
            && status == 404
            && xml(&body).is_ok_and(|doc| {
                doc.root_element().has_tag_name("Error")
                    && doc.root_element().children().any(|n| {
                        n.has_tag_name("Code") && n.text() == Some("NoSuchLifecycleConfiguration")
                    })
            })
        {
            return Ok(Reply{body:r#"<LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></LifecycleConfiguration>"#.into(),minimum:None});
        }
        Err(AppError::new(
            502,
            match status {
                401 | 403 => "S3 拒绝访问，请检查授权、密钥、区域和时钟".into(),
                301 | 307 => "存储端点发生重定向，请配置正确的区域端点".into(),
                404 => "找不到桶或服务不支持此接口".into(),
                405 | 501 => "存储服务不支持此操作".into(),
                _ => format!("对象存储请求失败（HTTP {status}）"),
            },
        ))
    }

    pub async fn lifecycle(&self) -> Result<Reply> {
        self.send(BTreeMap::from([("lifecycle", "")]), None, None)
            .await
    }
    pub(super) async fn put_lifecycle(&self, body: String, minimum: Option<&str>) -> Result<()> {
        self.send(BTreeMap::from([("lifecycle", "")]), Some(body), minimum)
            .await?;
        Ok(())
    }

    pub async fn usage(&self) -> Result<super::Usage> {
        let prefix = self.bucket.prefix.as_str();
        let mut token = String::new();
        let mut tokens = HashSet::new();
        let (mut count, mut bytes) = (0u64, 0u64);
        loop {
            let mut query = BTreeMap::from([
                ("list-type", "2"),
                ("prefix", prefix),
                ("max-keys", "1000"),
                ("encoding-type", "url"),
            ]);
            if !token.is_empty() {
                query.insert("continuation-token", &token);
            }
            let reply = self.send(query, None, None).await?;
            let doc = xml(&reply.body)?;
            let root = doc.root_element();
            if !root.has_tag_name("ListBucketResult") {
                return Err(bad_xml());
            }
            let child = |name: &str| {
                root.children()
                    .find(|n| n.has_tag_name(name))
                    .and_then(|n| n.text())
            };
            let encoded = child("EncodingType") == Some("url");
            if child("Name").is_some_and(|name| name != self.bucket.bucket)
                || root.children().any(|n| n.has_tag_name("CommonPrefixes"))
            {
                return Err(bad_xml());
            }
            let before = count;
            for row in root.children().filter(|n| n.has_tag_name("Contents")) {
                let name = row
                    .children()
                    .find(|n| n.has_tag_name("Key"))
                    .and_then(|n| n.text())
                    .ok_or_else(bad_xml)?;
                let decoded = if encoded {
                    percent_encoding::percent_decode_str(name)
                        .decode_utf8()
                        .map_err(|_| bad_xml())?
                } else {
                    name.into()
                };
                if !decoded.starts_with(prefix) {
                    return Err(bad_xml());
                }
                let size = row
                    .children()
                    .find(|n| n.has_tag_name("Size"))
                    .and_then(|n| n.text())
                    .and_then(|s| s.parse::<u64>().ok())
                    .ok_or_else(bad_xml)?;
                bytes = bytes.checked_add(size).ok_or_else(bad_xml)?;
                count += 1;
            }
            if child("KeyCount").is_some_and(|s| s.parse::<u64>().ok() != Some(count - before)) {
                return Err(bad_xml());
            }
            match child("IsTruncated") {
                Some("false") => {
                    return Ok(super::Usage {
                        count,
                        bytes,
                        at: crate::store::now(),
                    });
                }
                Some("true") if count > before => {
                    token = child("NextContinuationToken")
                        .unwrap_or_default()
                        .to_owned();
                    if token.is_empty()
                        || token.len() > 8192
                        || !tokens.insert(Sha256::digest(&token))
                    {
                        return Err(bad_xml());
                    }
                }
                _ => return Err(bad_xml()),
            }
        }
    }
}
