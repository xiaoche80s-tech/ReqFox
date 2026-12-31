use base64::{Engine, engine::general_purpose::STANDARD};
use flate2::read::{GzDecoder, ZlibDecoder};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use std::{
    io::Read,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};

pub const MAX_BODY: usize = 8 * 1024 * 1024;
const CACHE_BYTES: usize = 256 * 1024 * 1024;
const MAX_ROWS: usize = 10_000;
pub type Headers = Vec<(String, String)>;
pub type Traffic = Arc<Mutex<Log>>;

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Default, Clone, Debug, Serialize, Deserialize)]
pub struct Message {
    pub headers: Headers,
    pub version: String,
    // The browser reports decoded response bytes but preserves HTTP wire headers.
    #[serde(default)]
    pub decoded: bool,
    // None means missing or over budget. Some("") is a real empty body.
    pub body: Option<String>,
    // Browser-only form data may omit a file. Never use it as a replay payload.
    #[serde(skip)]
    pub form_preview: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FormField {
    pub name: String,
    pub value: Option<String>,
    pub filename: Option<String>,
    pub content_type: Option<String>,
    pub size: Option<usize>,
}

impl Message {
    pub fn header(&self, name: &str) -> &str {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map_or("", |(_, v)| v.as_str())
    }

    pub fn bytes(&self) -> Result<Vec<u8>, String> {
        let body = self.body.as_ref().ok_or("正文未完整保留")?;
        STANDARD
            .decode(body)
            .map_err(|_| "无法读取原始正文".to_owned())
    }

    // Parse only on inspection. The raw body and boundary remain unchanged for replay.
    pub async fn form_fields(&self) -> Option<Vec<FormField>> {
        let boundary = multer::parse_boundary(self.header("content-type")).ok()?;
        if boundary.is_empty() || boundary.len() > 70 {
            return None;
        }
        let raw = STANDARD
            .decode(self.body.as_ref().or(self.form_preview.as_ref())?)
            .ok()?;
        let stream = futures_util::stream::once(async { Ok::<_, std::io::Error>(raw) });
        let mut form = multer::Multipart::new(stream, boundary);
        let mut fields = Vec::new();
        while let Some(part) = form.next_field().await.ok()? {
            let name = part.name().unwrap_or_default().to_string();
            let filename = part.file_name().map(str::to_owned);
            let content_type = part.content_type().map(ToString::to_string);
            let bytes = part.bytes().await.ok()?;
            let size = self.body.is_some().then_some(bytes.len());
            let value = filename.is_none().then(|| {
                let text = String::from_utf8_lossy(&bytes);
                if text.len() > 16_384 {
                    format!("{}…（已截断）", &text[..text.floor_char_boundary(16_384)])
                } else {
                    text.into_owned()
                }
            });
            fields.push(FormField {
                name,
                filename,
                content_type,
                size,
                value,
            });
            if fields.len() > 256 {
                break;
            }
        }
        Some(fields)
    }

    pub fn text(&self) -> Option<String> {
        let bytes = self.bytes().ok()?;
        let encoding = if self.decoded {
            ""
        } else {
            self.header("content-encoding")
        };
        let decoder: Box<dyn Read> = match encoding.trim().to_ascii_lowercase().as_str() {
            "" | "identity" => return String::from_utf8(bytes).ok().filter(|s| !s.contains('\0')),
            "gzip" => Box::new(GzDecoder::new(bytes.as_slice())),
            "deflate" => Box::new(ZlibDecoder::new(bytes.as_slice())),
            "br" => Box::new(brotli::Decompressor::new(bytes.as_slice(), 4096)),
            _ => return None,
        };
        let mut text = String::new();
        decoder
            .take(MAX_BODY as u64 + 1)
            .read_to_string(&mut text)
            .ok()?;
        (text.len() <= MAX_BODY && !text.contains('\0')).then_some(text)
    }

    fn weight(&self) -> usize {
        self.headers
            .iter()
            .map(|(k, v)| k.len() + v.len())
            .sum::<usize>()
            + self.body.as_ref().map_or(0, String::len)
            + self.form_preview.as_ref().map_or(0, String::len)
    }
}

#[derive(Default, Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub id: String,
    pub session_id: Option<String>,
    pub source: String,
    pub parent_id: Option<String>,
    pub method: String,
    pub url: String,
    pub at: u64,
    pub duration: Option<u64>,
    pub status: Option<u16>,
    pub error: Option<String>,
    pub replayable: bool,
}

#[derive(Default, Clone, Serialize, Deserialize, Debug)]
pub struct Exchange {
    #[serde(flatten)]
    pub info: Summary,
    pub request: Message,
    pub response: Option<Message>,
}

impl Exchange {
    fn weight(&self) -> usize {
        self.info.url.len()
            + self.request.weight()
            + self.response.as_ref().map_or(0, Message::weight)
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Event {
    Ready {
        port: u16,
        spki: Option<String>,
    },
    Probe,
    Request {
        id: String,
        url: String,
        at: u64,
        method: String,
        request: Message,
    },
    Response {
        id: String,
        at: u64,
        status: u16,
        response: Message,
    },
    Error {
        id: String,
        at: u64,
        error: String,
    },
    Tunnel {
        id: String,
        url: String,
        at: u64,
    },
}

#[derive(Default)]
pub struct Log {
    pub rows: IndexMap<String, (u64, Arc<Exchange>)>,
    pub paused: bool,
    revision: u64,
    reset_at: u64,
    bytes: usize,
}

#[derive(Serialize)]
pub struct Changes {
    pub revision: u64,
    pub reset: bool,
    pub paused: bool,
    pub rows: Vec<Summary>,
}

impl Log {
    pub fn changes(&self, since: u64) -> Changes {
        let reset = since == 0 || since < self.reset_at || since > self.revision;
        let rows = if !reset && since == self.revision {
            vec![]
        } else {
            self.rows
                .values()
                .filter(|(rev, _)| reset || *rev > since)
                .map(|(_, e)| e.info.clone())
                .collect()
        };
        Changes {
            revision: self.revision,
            reset,
            paused: self.paused,
            rows,
        }
    }

    pub fn clear(&mut self) {
        self.rows.clear();
        self.bytes = 0;
        self.revision += 1;
        self.reset_at = self.revision;
    }

    pub fn get(&self, id: &str) -> Result<Arc<Exchange>, String> {
        self.rows
            .get(id)
            .map(|(_, e)| e.clone())
            .ok_or_else(|| "该记录不存在或已清除".into())
    }

    pub fn insert(&mut self, e: Exchange) {
        self.revision += 1;
        self.bytes += e.weight();
        if let Some((_, old)) = self
            .rows
            .insert(e.info.id.clone(), (self.revision, Arc::new(e)))
        {
            self.bytes -= old.weight();
        }
        self.enforce_limits();
    }

    fn enforce_limits(&mut self) {
        while self.rows.len() > MAX_ROWS || self.bytes > CACHE_BYTES {
            if let Some((_, (_, old))) = self.rows.shift_remove_index(0) {
                self.bytes -= old.weight();
                self.reset_at = self.revision;
            }
        }
    }

    pub fn finish(&mut self, id: &str, at: u64, result: Result<(u16, Message), String>) {
        let Some((rev, record)) = self.rows.get_mut(id) else {
            return;
        };
        if record.info.duration.is_some() {
            return;
        }
        self.revision += 1;
        *rev = self.revision;
        let e = Arc::make_mut(record);
        e.info.duration = Some(at.saturating_sub(e.info.at));
        match result {
            Ok((status, mut response)) => {
                self.bytes -= e.response.as_ref().map_or(0, Message::weight);
                e.info.status = Some(status);
                if response.weight() + self.bytes > CACHE_BYTES {
                    response.body = None;
                }
                self.bytes += response.weight();
                e.response = Some(response);
            }
            Err(error) => e.info.error = Some(error),
        }
        e.info.replayable = e.request.body.is_some()
            && e.info.method != "CONNECT"
            && e.info.status != Some(101)
            && e.request.header("upgrade").is_empty();
        self.enforce_limits();
    }

    // Update only a still-live row. A late browser event after clear must never
    // re-insert the request or expose it to a later MCP grant.
    pub fn update_pending(&mut self, id: &str, update: impl FnOnce(&mut Exchange)) {
        if self
            .rows
            .get(id)
            .is_some_and(|(_, row)| row.info.duration.is_none())
        {
            self.update_existing(id, update);
        }
    }

    // Metadata for a browser upload can arrive after the response has finished.
    pub fn update_existing(&mut self, id: &str, update: impl FnOnce(&mut Exchange)) {
        let Some((rev, record)) = self.rows.get_mut(id) else {
            return;
        };
        self.revision += 1;
        *rev = self.revision;
        self.bytes -= record.weight();
        update(Arc::make_mut(record));
        self.bytes += record.weight();
        self.enforce_limits();
    }

    pub fn handle(&mut self, sid: &str, browser: &str, event: Event) {
        let info = |id, url, at, method| Summary {
            id,
            url,
            at,
            method,
            session_id: Some(sid.to_owned()),
            source: browser.to_owned(),
            ..Default::default()
        };
        match event {
            Event::Request {
                id,
                url,
                at,
                method,
                request,
            } if !self.paused => {
                self.insert(Exchange {
                    info: info(id, url, at, method),
                    request,
                    response: None,
                });
            }
            Event::Tunnel { id, url, at } if !self.paused => {
                self.insert(Exchange {
                    info: info(id, url, at, "CONNECT".to_owned()),
                    ..Default::default()
                });
            }
            Event::Response {
                id,
                at,
                status,
                response,
            } => self.finish(&id, at, Ok((status, response))),
            Event::Error { id, at, error } => self.finish(&id, at, Err(error)),
            _ => {}
        }
    }

    pub fn disconnect(&mut self, sid: &str) {
        let pending: Vec<_> = self
            .rows
            .values()
            .filter(|(_, e)| {
                e.info.session_id.as_deref() == Some(sid)
                    && e.info.duration.is_none()
                    && e.info.method != "CONNECT"
            })
            .map(|(_, e)| e.info.id.clone())
            .collect();
        for id in pending {
            self.finish(&id, now(), Err("调试会话已结束".into()));
        }
    }
}
