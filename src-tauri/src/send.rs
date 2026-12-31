use crate::traffic::{Exchange, Headers, MAX_BODY, Message, Summary, Traffic, now};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{Client, Method, Request, Url};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::Mutex, time::Duration};
use tokio::sync::oneshot;
use uuid::Uuid;

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub operation: String,
    pub parent_id: Option<String>,
    pub method: String,
    pub url: String,
    pub headers: Headers,
    // A null body explicitly requests the unmodified bytes of the original.
    pub body: Option<String>,
    pub credentials: bool,
    pub confirmed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    url: String,
    headers: Headers,
    cross_origin: bool,
    removed: Vec<String>,
    bytes: usize,
}

pub fn sensitive(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [
        "cookie",
        "auth",
        "token",
        "secret",
        "key",
        "session",
        "credential",
        "signature",
        "csrf",
        "xsrf",
        "password",
    ]
    .iter()
    .any(|part| lower.contains(part))
}

fn strip_hop(name: &str, headers: &Headers) -> bool {
    matches!(
        name,
        "host"
            | "content-length"
            | "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "expect"
    ) || name.starts_with(':')
        || headers
            .iter()
            .filter(|(key, _)| key.trim().eq_ignore_ascii_case("connection"))
            .any(|(_, v)| {
                v.split(',')
                    .any(|val| val.trim().eq_ignore_ascii_case(name))
            })
}

fn fields(headers: &reqwest::header::HeaderMap) -> Headers {
    headers
        .iter()
        .map(|(k, v)| {
            (
                k.to_string(),
                String::from_utf8_lossy(v.as_bytes()).into_owned(),
            )
        })
        .collect()
}

#[derive(Default)]
pub struct Sender {
    // Retain completed IDs so retries of the same UI action cannot issue another request.
    operations: Mutex<HashMap<String, Option<oneshot::Sender<()>>>>,
}

fn prepare(d: &Draft, parent: Option<&Exchange>) -> Result<(Request, Preview), String> {
    let method = Method::from_bytes(d.method.as_bytes()).map_err(|_| "HTTP 方法不合法")?;
    if method == Method::CONNECT {
        return Err("不支持发送 CONNECT 隧道".into());
    }
    let mut url = Url::parse(&d.url).map_err(|_| "请填写完整的 http:// 或 https:// 地址")?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("仅允许不含账号密码的 HTTP(S) 地址".into());
    }
    url.set_fragment(None);
    if parent.as_ref().is_some_and(|e| !e.info.replayable) {
        return Err("该请求尚未完成、不是普通 HTTP 或正文缺失，无法重发".into());
    }
    let cross_origin = parent
        .as_ref()
        .is_some_and(|e| Url::parse(&e.info.url).map_or(true, |x| x.origin() != url.origin()));
    let bytes = match &d.body {
        Some(text) => text.as_bytes().to_vec(),
        None => parent.as_ref().ok_or("缺少原请求")?.request.bytes()?,
    };
    if bytes.len() > MAX_BODY {
        return Err("正文超过 8 MiB".into());
    }
    let mut req = Request::new(method, url.clone());
    let mut removed = Vec::new();
    for (name, value) in &d.headers {
        let key = name.trim().to_ascii_lowercase();
        if strip_hop(&key, &d.headers)
            || (parent.is_some() && (!d.credentials || cross_origin) && sensitive(&key))
            || (cross_origin && matches!(key.as_str(), "referer" | "origin"))
            || (d.body.is_some()
                && matches!(
                    key.as_str(),
                    "content-encoding" | "content-md5" | "digest" | "content-digest"
                ))
        {
            removed.push(key);
            continue;
        }
        let name = reqwest::header::HeaderName::from_bytes(key.as_bytes())
            .map_err(|_| "请求头名称不合法")?;
        let value =
            reqwest::header::HeaderValue::from_str(value).map_err(|_| "请求头的值不合法")?;
        req.headers_mut().append(name, value);
    }
    let preview = Preview {
        url: url.to_string(),
        headers: fields(req.headers()),
        removed,
        cross_origin,
        bytes: bytes.len(),
    };
    if !bytes.is_empty() || !matches!(*req.method(), Method::GET | Method::HEAD) {
        *req.body_mut() = Some(bytes.into());
    }
    Ok((req, preview))
}

fn original(d: &Draft, traffic: &Traffic) -> Result<Option<std::sync::Arc<Exchange>>, String> {
    d.parent_id
        .as_ref()
        .map(|id| traffic.lock().unwrap().get(id))
        .transpose()
}

pub fn preview(d: &Draft, traffic: &Traffic) -> Result<Preview, String> {
    preview_with(d, original(d, traffic)?.as_deref())
}

pub fn preview_with(d: &Draft, parent: Option<&Exchange>) -> Result<Preview, String> {
    prepare(d, parent).map(|(_, preview)| preview)
}

async fn execute(req: Request) -> Result<(u16, Message), String> {
    let route = crate::route::Route::current().await;
    let mut client = Client::builder().no_proxy();
    if let Some(proxy) = &route.upstream
        && !route.direct(req.url())
    {
        client = client.proxy(reqwest::Proxy::all(proxy).map_err(|_| "无法读取本机代理设置")?);
    }
    let client = client
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(Duration::from_secs(45))
        .build()
        .map_err(|_| "无法初始化 HTTP 客户端")?;
    let mut res = client
        .execute(req)
        .await
        .map_err(|e| e.without_url().to_string())?;
    let status = res.status().as_u16();
    let mut message = Message {
        headers: fields(res.headers()),
        version: format!("{:?}", res.version()),
        ..Default::default()
    };
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| e.without_url().to_string())? {
        if bytes.len() + chunk.len() > MAX_BODY {
            return Ok((status, message));
        }
        bytes.extend_from_slice(&chunk);
    }
    message.body = Some(STANDARD.encode(bytes));
    Ok((status, message))
}

pub struct Prepared {
    req: Request,
    pub entry: Exchange,
}

impl Prepared {
    pub fn new(d: Draft, parent: Option<&Exchange>) -> Result<Self, String> {
        let (req, preview) = prepare(&d, parent)?;
        if !matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS) && !d.confirmed {
            return Err("请确认发送可能修改服务端数据的请求".into());
        }
        let id = Uuid::parse_str(&d.operation)
            .map_err(|_| "操作 ID 不合法")?
            .to_string();
        let body = req
            .body()
            .and_then(reqwest::Body::as_bytes)
            .unwrap_or_default();
        let entry = Exchange {
            info: Summary {
                id: id.clone(),
                at: now(),
                method: d.method,
                url: preview.url,
                source: if parent.is_some() { "replay" } else { "send" }.into(),
                parent_id: d.parent_id,
                ..Default::default()
            },
            request: Message {
                headers: preview.headers,
                body: Some(STANDARD.encode(body)),
                ..Default::default()
            },
            response: None,
        };
        Ok(Self { req, entry })
    }
}

impl Sender {
    pub async fn send(&self, d: Draft, traffic: &Traffic) -> Result<String, String> {
        let parent = original(&d, traffic)?;
        let prepared = Prepared::new(d, parent.as_deref())?;
        Ok(self.perform(prepared, traffic).await?.info.id)
    }

    // Keep the returned exchange independent of cache eviction, pause and clear.
    pub async fn perform(&self, prepared: Prepared, traffic: &Traffic) -> Result<Exchange, String> {
        let Prepared { req, mut entry } = prepared;
        let id = entry.info.id.clone();
        let (tx, rx) = oneshot::channel();
        {
            use std::collections::hash_map::Entry;
            match self.operations.lock().unwrap().entry(id.clone()) {
                Entry::Occupied(_) => return Err("该操作已提交，请勿重复发送".into()),
                Entry::Vacant(e) => {
                    e.insert(Some(tx));
                }
            }
        }
        entry.info.at = now();
        traffic.lock().unwrap().insert(entry.clone());
        let result = tokio::select! {
            biased;
            _=rx=>Err("已取消，服务端仍可能已处理此请求".into()),
            result=execute(req)=>result,
        };
        self.operations.lock().unwrap().insert(id.clone(), None);
        let finished = now();
        traffic
            .lock()
            .unwrap()
            .finish(&id, finished, result.clone());
        entry.info.duration = Some(finished.saturating_sub(entry.info.at));
        match result {
            Ok((status, response)) => {
                entry.info.status = Some(status);
                entry.response = Some(response);
            }
            Err(error) => entry.info.error = Some(error),
        }
        entry.info.replayable = entry.info.status != Some(101);
        Ok(entry)
    }

    pub fn cancel(&self, id: &str) -> Result<(), String> {
        let tx = self
            .operations
            .lock()
            .unwrap()
            .get_mut(id)
            .and_then(Option::take)
            .ok_or("请求已结束或尚未发出")?;
        tx.send(()).map_err(|_| "请求已结束".into())
    }
}
