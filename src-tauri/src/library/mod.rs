mod connections;
mod copy;
mod sending;
mod store;

use super::{
    describe, send,
    traffic::{Exchange, MAX_BODY, Summary, Traffic, now},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use connections::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::Row;
use std::{collections::HashMap, path::PathBuf, sync::Arc, time::Duration};
use store::{Kind, Record, Store};
use tokio::sync::{Mutex, OnceCell, RwLock};
use tokio_util::sync::CancellationToken;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
fn uid() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub struct Library {
    path: PathBuf,
    local: OnceCell<Store>,
    remotes: Mutex<HashMap<String, Store>>,
    sending: RwLock<()>,
    flushing: Mutex<()>,
    stop: CancellationToken,
}

#[derive(Deserialize)]
struct Key {
    id: Option<String>,
    revision: Option<String>,
    name: String,
    folder: String,
    #[serde(default)]
    instructions: String,
}
impl Key {
    fn new(name: String, folder: String, instructions: String) -> Self {
        Self {
            id: None,
            revision: None,
            name,
            folder,
            instructions,
        }
    }
}
#[derive(Serialize)]
struct Saved {
    id: String,
    revision: String,
}

#[derive(Deserialize)]
struct Work {
    key: Key,
    // Either an immutable history row or the last explicitly saved draft.
    base: Option<String>,
    capture: Option<String>,
    method: String,
    url: String,
    headers: crate::traffic::Headers,
    body: Option<String>,
    raw: Option<String>,
    credentials: bool,
}

impl Work {
    async fn materialize(&self, db: &Store, traffic: &Traffic) -> Result<Record> {
        let url = reqwest::Url::parse(&self.url).map_err(|_| "请填写完整的 HTTP(S) 请求地址")?;
        if !matches!(url.scheme(), "http" | "https")
            || url.host().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err("请填写不含账号和密码的 HTTP(S) 请求地址".into());
        }
        if self.method == "CONNECT"
            || self.method.len() > 64
            || reqwest::Method::from_bytes(self.method.as_bytes()).is_err()
        {
            return Err("不支持的请求方法".into());
        }
        let mut draft = if let Some(id) = &self.key.id {
            let mut c = db.pool.acquire().await?;
            db.record(&mut c, id, self.base.as_deref()).await?.draft()
        } else if let Some(id) = &self.capture {
            let original = traffic.lock().unwrap().get(id)?;
            Record::new((*original).clone()).draft()
        } else {
            let mut blank = Record::new(Exchange::default());
            blank.origin = self.url.clone();
            blank
        };
        let e = &mut draft.exchange;
        e.info.source = "library".into();
        e.info.method.clone_from(&self.method);
        e.info.url.clone_from(&self.url);
        e.request.headers.clone_from(&self.headers);
        if self.body.is_some() || self.raw.is_some() {
            let bytes = match &self.raw {
                Some(raw) => STANDARD.decode(raw).map_err(|_| "请选择完整的二进制正文")?,
                None => self.body.as_deref().unwrap_or_default().as_bytes().to_vec(),
            };
            if bytes.len() > MAX_BODY {
                return Err("正文超过 8 MiB".into());
            }
            e.request.body = Some(STANDARD.encode(bytes));
            e.request.form_preview = None;
            e.request.decoded = false;
            e.request.headers.retain(|(name, _)| {
                !matches!(
                    name.trim().to_ascii_lowercase().as_str(),
                    "content-encoding"
                        | "content-md5"
                        | "digest"
                        | "content-digest"
                        | "content-length"
                )
            });
        }
        e.info.replayable =
            !draft.upgrade && e.request.body.is_some() && e.request.header("upgrade").is_empty();
        Ok(draft)
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Command {
    Profiles,
    Configure {
        options: Connection,
        password: String,
        test: bool,
        previous: Option<String>,
    },
    Forget,
    Retry,
    Catalog,
    Folder {
        id: Option<String>,
        parent: String,
        name: String,
    },
    DeleteFolder {
        id: String,
    },
    Delete {
        id: String,
        revision: String,
        count: usize,
    },
    Limit {
        limit: i64,
        approved: usize,
        revision: i64,
    },
    Capture {
        name: String,
        folder: String,
        capture: String,
        #[serde(default)]
        instructions: String,
    },
    Save {
        work: Work,
    },
    Item {
        id: String,
    },
    History {
        id: String,
        run: String,
    },
    Preview {
        work: Work,
    },
    Send {
        work: Work,
        operation: String,
        approved: usize,
    },
    Copy {
        spec: copy::Selection,
    },
}

impl Library {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            local: OnceCell::new(),
            remotes: Mutex::default(),
            sending: RwLock::default(),
            flushing: Mutex::default(),
            stop: CancellationToken::new(),
        }
    }

    pub fn start(self: &Arc<Self>) {
        let lib = self.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                if lib.stop.is_cancelled() {
                    break;
                }
                let _ = lib.flush().await;
                tokio::select! {
                    _=lib.stop.cancelled()=>break,
                    _=tokio::time::sleep(Duration::from_secs(15))=>{}
                }
            }
        });
    }

    pub async fn shutdown(&self) {
        self.stop.cancel();
        let _drain = self.sending.write().await;
    }

    async fn call(
        &self,
        db_id: &str,
        command: Command,
        traffic: &Traffic,
        sender: &send::Sender,
    ) -> Result<Value> {
        let command = match command {
            Command::Profiles => {
                return Ok(
                    json!({"connections":self.profiles().await?, "pending":self.pending().await?}),
                );
            }
            Command::Configure {
                options,
                password,
                test,
                previous,
            } => {
                return Ok(json!(
                    self.configure(options, password, test, previous).await?
                ));
            }
            Command::Forget => {
                self.forget(db_id).await?;
                return Ok(Value::Null);
            }
            Command::Retry => {
                self.flush().await?;
                return Ok(json!(self.pending().await?));
            }
            other => other,
        };
        let db = self.db(db_id).await?;
        Ok(match command {
            Command::Catalog => {
                let mut c = db.pool.acquire().await?;
                json!(db.catalog(&mut c).await?)
            }
            Command::Folder { id, parent, name } => {
                let mut tx = db.write().await?;
                let id = db
                    .put_folder(&mut tx, id.as_deref(), &parent, &name)
                    .await?;
                tx.commit().await?;
                json!(id)
            }
            Command::DeleteFolder { id } => {
                let mut tx = db.write().await?;
                db.delete_folder(&mut tx, &id).await?;
                tx.commit().await?;
                Value::Null
            }
            Command::Delete {
                id,
                revision,
                count,
            } => {
                let mut tx = db.write().await?;
                db.delete_item(&mut tx, &id, &revision, count).await?;
                tx.commit().await?;
                Value::Null
            }
            Command::Limit {
                limit,
                approved,
                revision,
            } => {
                db.set_limit(limit, approved, revision).await?;
                Value::Null
            }
            Command::Capture {
                name,
                folder,
                capture,
                instructions,
            } => {
                let original = traffic.lock().unwrap().get(&capture)?;
                let key = Key::new(name, folder, instructions);
                json!(
                    db.save_capture(key, Record::new((*original).clone()))
                        .await?
                )
            }
            Command::Save { work } => {
                let draft = work.materialize(&db, traffic).await?;
                let mut tx = db.write().await?;
                let saved = db.put(&mut tx, &work.key, draft).await?;
                tx.commit().await?;
                json!(saved)
            }
            Command::Item { id } => {
                let mut tx = db.pool.begin().await?;
                let draft = db.record(&mut tx, &id, None).await?;
                let history = db.history(&mut tx, &id).await?;
                tx.commit().await?;
                json!({"draft":describe(Arc::new(draft.exchange)).await,"origin":draft.origin,"history":history})
            }
            Command::History { id, run } => {
                let mut c = db.pool.acquire().await?;
                let record = db.record(&mut c, &id, Some(&run)).await?;
                json!(describe(Arc::new(record.exchange)).await)
            }
            Command::Preview { work } => {
                let draft = work.materialize(&db, traffic).await?;
                let (request, parent) = work.request(&draft, uid())?;
                json!(send::preview_with(&request, parent.as_ref())?)
            }
            Command::Send {
                work,
                operation,
                approved,
            } => {
                self.send(&db, work, operation, approved, traffic, sender)
                    .await?
            }
            Command::Copy { spec } => {
                let target = self.db(&spec.target).await?;
                db.copy_to(&target, spec).await?
            }
            _ => unreachable!(),
        })
    }

    pub async fn invoke(
        &self,
        db: &str,
        payload: Value,
        traffic: &Traffic,
        sender: &send::Sender,
    ) -> std::result::Result<Value, String> {
        let command = serde_json::from_value(payload)
            .map_err(|_| "运维请求参数无效，请重新打开页面".to_owned())?;
        self.call(db, command, traffic, sender)
            .await
            .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests;
