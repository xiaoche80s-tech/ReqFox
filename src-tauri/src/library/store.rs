use super::*;
use sqlx::{
    Any, AnyConnection, AnyPool, AssertSqlSafe, Row, Transaction,
    any::{AnyArguments, AnyPoolOptions, AnyRow},
    query::Query,
};
use std::collections::HashSet;

#[derive(Clone)]
pub(super) struct Store {
    pub pool: AnyPool,
    pub identity: String,
    pub kind: Kind,
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Kind {
    Sqlite,
    Mysql,
    Postgres,
}

pub(super) type Conn = AnyConnection;

#[derive(Serialize, Clone)]
pub(super) struct Folder {
    pub id: String,
    pub parent: String,
    pub name: String,
}

#[derive(Serialize, Clone)]
pub(super) struct Item {
    pub id: String,
    pub folder: String,
    pub name: String,
    pub method: String,
    pub url: String,
    pub revision: String,
    pub count: i64,
    pub missing: bool,
    pub instructions: String,
}

#[derive(Serialize)]
pub(super) struct Catalog {
    pub folders: Vec<Folder>,
    pub items: Vec<Item>,
    pub limit: i64,
    pub revision: i64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Run {
    #[serde(flatten)]
    pub info: Summary,
    #[serde(default)]
    pub request_bytes: usize,
    #[serde(default)]
    pub missing: Vec<String>,
    // Only draft summaries carry instructions. Old collections need no schema change.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub instructions: String,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Record {
    pub exchange: Exchange,
    // The credential boundary survives saving a draft with a different URL.
    pub origin: String,
    #[serde(default)]
    preview_only: bool,
    #[serde(default)]
    pub upgrade: bool,
}

impl Record {
    pub fn new(mut exchange: Exchange) -> Self {
        exchange.info.session_id = None;
        exchange.info.parent_id = None;
        let origin = exchange.info.url.clone();
        let upgrade =
            exchange.info.status == Some(101) || !exchange.request.header("upgrade").is_empty();
        Self {
            exchange,
            origin,
            preview_only: false,
            upgrade,
        }
    }

    fn unpack(row: &AnyRow) -> Result<Self> {
        let mut value: Record = serde_json::from_str(&row.try_get::<String, _>("metadata")?)?;
        let bytes = |column: &str| -> Result<Option<String>> {
            Ok(row
                .try_get::<Option<Vec<u8>>, _>(column)?
                .map(|b| STANDARD.encode(b)))
        };
        let request = &mut value.exchange.request;
        if value.preview_only {
            request.form_preview = bytes("request_data")?;
        } else {
            request.body = bytes("request_data")?;
        }
        if let Some(msg) = &mut value.exchange.response {
            msg.body = bytes("response_data")?;
        }
        Ok(value)
    }

    pub fn draft(&self) -> Self {
        let original = &self.exchange;
        let mut draft = Self::new(Exchange {
            info: Summary {
                method: original.info.method.clone(),
                url: original.info.url.clone(),
                source: "library".into(),
                replayable: original.info.replayable,
                ..Default::default()
            },
            request: original.request.clone(),
            response: None,
        });
        draft.origin.clone_from(&self.origin);
        draft.upgrade = self.upgrade;
        draft
    }
}

fn valid_name(value: &str) -> Result<&str> {
    let name = value.trim();
    if name.is_empty() || name.chars().count() > 200 {
        return Err("名称需为 1 到 200 个字符".into());
    }
    Ok(name)
}

impl Store {
    pub async fn connect(url: &str) -> Result<AnyPool> {
        sqlx::any::install_default_drivers();
        Ok(AnyPoolOptions::new()
            .max_connections(4)
            .acquire_timeout(Duration::from_secs(6))
            .connect(url)
            .await?)
    }

    // Only fixed SQL passes through this adapter. Values are bound separately.
    pub fn q(&self, sql: &'static str) -> Query<'static, Any, AnyArguments> {
        if self.kind != Kind::Postgres {
            return sqlx::query(sql);
        }
        let mut parts = sql.split('?');
        let mut numbered = parts.next().unwrap().to_owned();
        for (i, tail) in parts.enumerate() {
            numbered.push('$');
            numbered.push_str(&(i + 1).to_string());
            numbered.push_str(tail);
        }
        sqlx::query(AssertSqlSafe(numbered))
    }

    pub async fn open(pool: AnyPool, kind: Kind, create: bool) -> Result<Self> {
        let mut db = Self {
            pool,
            kind,
            identity: String::new(),
        };
        if create {
            let (binary, text, suffix) = match kind {
                Kind::Mysql => (
                    "MEDIUMBLOB",
                    "LONGTEXT",
                    " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4",
                ),
                Kind::Postgres => ("BYTEA", "TEXT", ""),
                Kind::Sqlite => ("BLOB", "TEXT", ""),
            };
            for ddl in [
                "flowlens_library (singleton BIGINT PRIMARY KEY, store_id VARCHAR(36) NOT NULL, keep_count BIGINT NOT NULL, change_no BIGINT NOT NULL)",
                "flowlens_folders (id VARCHAR(36) PRIMARY KEY, parent_id VARCHAR(36) NOT NULL, title VARCHAR(200) NOT NULL)",
                "flowlens_requests (id VARCHAR(36) PRIMARY KEY, folder_id VARCHAR(36) NOT NULL, title VARCHAR(200) NOT NULL, method VARCHAR(64) NOT NULL, url FL_TEXT NOT NULL, revision VARCHAR(36) NOT NULL, missing BIGINT NOT NULL, edited BIGINT NOT NULL)",
                "flowlens_records (id VARCHAR(36) PRIMARY KEY, item_id VARCHAR(36) NOT NULL, ordinal BIGINT NOT NULL, summary FL_TEXT NOT NULL, metadata FL_TEXT NOT NULL, request_data FL_BYTES, response_data FL_BYTES, payload_size BIGINT NOT NULL, UNIQUE(item_id, ordinal))",
                "flowlens_copies (id VARCHAR(36) PRIMARY KEY, result_id VARCHAR(36) NOT NULL)",
            ] {
                let ddl = ddl.replace("FL_BYTES", binary).replace("FL_TEXT", text);
                sqlx::query(AssertSqlSafe(format!(
                    "CREATE TABLE IF NOT EXISTS {ddl}{suffix}"
                )))
                .execute(&db.pool)
                .await?;
            }
            let init = db.q("INSERT INTO flowlens_library (singleton,store_id,keep_count,change_no) SELECT 1,?,100,0 WHERE NOT EXISTS (SELECT 1 FROM flowlens_library WHERE singleton=1)")
                .bind(uid()).execute(&db.pool).await;
            if let Err(e) = init
                && !e
                    .as_database_error()
                    .is_some_and(|e| e.is_unique_violation())
            {
                return Err(e.into());
            }
        }
        db.identity = db
            .q("SELECT store_id FROM flowlens_library WHERE singleton=1")
            .fetch_one(&db.pool)
            .await?
            .try_get("store_id")?;
        Ok(db)
    }

    // Serialize mutations across clients. A reconfigured server must not receive
    // records for an unrelated library, even after a pool reconnect.
    pub async fn write(&self) -> Result<Transaction<'static, Any>> {
        let mut tx = self.pool.begin().await?;
        let result = self
            .q("UPDATE flowlens_library SET change_no=change_no+1 WHERE store_id=? AND singleton=1")
            .bind(&self.identity)
            .execute(&mut *tx)
            .await?;
        if result.rows_affected() != 1 {
            return Err("数据库身份已变更，请重新配置连接".into());
        }
        Ok(tx)
    }

    pub async fn limit(&self, c: &mut Conn) -> Result<i64> {
        Ok(self
            .q("SELECT keep_count FROM flowlens_library WHERE store_id=?")
            .bind(&self.identity)
            .fetch_one(c)
            .await?
            .try_get("keep_count")?)
    }

    pub async fn catalog(&self, c: &mut Conn) -> Result<Catalog> {
        let meta = self
            .q("SELECT keep_count,change_no FROM flowlens_library WHERE store_id=?")
            .bind(&self.identity)
            .fetch_one(&mut *c)
            .await?;
        let mut folders = Vec::new();
        for row in self
            .q("SELECT id,parent_id,title FROM flowlens_folders ORDER BY title,id")
            .fetch_all(&mut *c)
            .await?
        {
            folders.push(Folder {
                id: row.try_get("id")?,
                parent: row.try_get("parent_id")?,
                name: row.try_get("title")?,
            });
        }
        let mut items = Vec::new();
        for row in self
            .q(
                "SELECT r.id,folder_id,title,method,url,revision,missing,d.summary,
            (SELECT COUNT(*) FROM flowlens_records s WHERE s.item_id=r.id AND s.ordinal>0) AS total
            FROM flowlens_requests r JOIN flowlens_records d ON d.item_id=r.id AND d.ordinal=0
            ORDER BY edited DESC,r.id",
            )
            .fetch_all(c)
            .await?
        {
            items.push(Item {
                id: row.try_get("id")?,
                folder: row.try_get("folder_id")?,
                name: row.try_get("title")?,
                method: row.try_get("method")?,
                url: row.try_get("url")?,
                revision: row.try_get("revision")?,
                count: row.try_get("total")?,
                missing: row.try_get::<i64, _>("missing")? != 0,
                instructions: serde_json::from_str::<Run>(&row.try_get::<String, _>("summary")?)?
                    .instructions,
            });
        }
        Ok(Catalog {
            folders,
            items,
            limit: meta.try_get("keep_count")?,
            revision: meta.try_get("change_no")?,
        })
    }

    pub async fn folder_exists(&self, c: &mut Conn, id: &str) -> Result<()> {
        if !id.is_empty()
            && self
                .q("SELECT id FROM flowlens_folders WHERE id=?")
                .bind(id)
                .fetch_optional(c)
                .await?
                .is_none()
        {
            return Err("目标收藏夹已不存在".into());
        }
        Ok(())
    }

    pub async fn put_folder(
        &self,
        c: &mut Conn,
        id: Option<&str>,
        parent: &str,
        title: &str,
    ) -> Result<String> {
        let name = valid_name(title)?;
        self.folder_exists(c, parent).await?;
        if let Some(id) = id {
            self.folder_exists(c, id).await?;
            let mut next = parent.to_owned();
            let mut seen = HashSet::from([id.to_owned()]);
            while !next.is_empty() {
                if !seen.insert(next.clone()) {
                    return Err("不能将收藏夹移到自身或子目录".into());
                }
                next = self
                    .q("SELECT parent_id FROM flowlens_folders WHERE id=?")
                    .bind(next)
                    .fetch_one(&mut *c)
                    .await?
                    .try_get("parent_id")?;
            }
            self.q("UPDATE flowlens_folders SET parent_id=?,title=? WHERE id=?")
                .bind(parent)
                .bind(name)
                .bind(id)
                .execute(c)
                .await?;
            return Ok(id.to_string());
        }
        let id = uid();
        self.q("INSERT INTO flowlens_folders (id,parent_id,title) VALUES (?,?,?)")
            .bind(&id)
            .bind(parent)
            .bind(name)
            .execute(c)
            .await?;
        Ok(id)
    }

    pub async fn delete_folder(&self, c: &mut Conn, id: &str) -> Result<()> {
        if self.q("SELECT id FROM flowlens_folders WHERE parent_id=? UNION ALL SELECT id FROM flowlens_requests WHERE folder_id=? LIMIT 1")
            .bind(id).bind(id).fetch_optional(&mut *c).await?.is_some() {
            return Err("请先移出该收藏夹中的请求和子目录".into());
        }
        self.q("DELETE FROM flowlens_folders WHERE id=?")
            .bind(id)
            .execute(c)
            .await?;
        Ok(())
    }

    pub async fn record(&self, c: &mut Conn, item: &str, run: Option<&str>) -> Result<Record> {
        let row=match run {
            Some(id)=>self.q("SELECT metadata,request_data,response_data FROM flowlens_records WHERE item_id=? AND id=?")
                .bind(item).bind(id).fetch_optional(c).await?,
            None=>self.q("SELECT metadata,request_data,response_data FROM flowlens_records WHERE item_id=? AND ordinal=0")
                .bind(item).fetch_optional(c).await?,
        }.ok_or("请求或历史记录已被删除，请刷新后重试")?;
        Record::unpack(&row)
    }

    // Ordinal 0 is the working copy. Immutable sends have positive ordinals.
    pub async fn insert_record(
        &self,
        c: &mut Conn,
        item: &str,
        ordinal: i64,
        mut r: Record,
        instructions: &str,
    ) -> Result<()> {
        let e = &mut r.exchange;
        let req = &mut e.request;
        r.preview_only = req.body.is_none() && req.form_preview.is_some();
        let decode = |body: Option<String>| body.map(|s| STANDARD.decode(s)).transpose();
        let request = decode(req.body.take().or_else(|| req.form_preview.take()))?;
        let response = decode(e.response.as_mut().and_then(|m| m.body.take()))?;
        let size = request.as_ref().map_or(0, Vec::len) + response.as_ref().map_or(0, Vec::len);
        let mut missing = Vec::new();
        if request.is_none() || r.preview_only {
            missing.push("请求正文".to_string());
        }
        if ordinal > 0 && e.info.duration.is_some() && response.is_none() {
            missing.push(
                if e.response.is_some() {
                    "响应正文"
                } else {
                    "响应"
                }
                .to_string(),
            );
        }
        let summary = serde_json::to_string(&Run {
            info: e.info.clone(),
            request_bytes: request.as_ref().map_or(0, Vec::len),
            missing,
            instructions: instructions.to_owned(),
        })?;
        let id = e.info.id.clone();
        self.q("INSERT INTO flowlens_records
            (id,item_id,ordinal,summary,metadata,request_data,response_data,payload_size) VALUES (?,?,?,?,?,?,?,?)")
            .bind(id).bind(item).bind(ordinal).bind(summary).bind(serde_json::to_string(&r)?)
            .bind(request).bind(response).bind(size as i64).execute(c).await?;
        Ok(())
    }

    pub async fn history(&self, c: &mut Conn, item: &str) -> Result<Vec<Run>> {
        let mut result = vec![];
        for r in self.q("SELECT summary FROM flowlens_records WHERE item_id=? AND ordinal>0 ORDER BY ordinal DESC").bind(item).fetch_all(c).await? {
            result.push(serde_json::from_str(&r.try_get::<String,_>("summary")?)?);
        }
        Ok(result)
    }

    pub async fn put(&self, c: &mut Conn, key: &Key, mut draft: Record) -> Result<Saved> {
        let name = valid_name(&key.name)?;
        self.folder_exists(c, &key.folder).await?;
        let info = &mut draft.exchange.info;
        info.id = uid();
        let rev = info.id.clone();
        let id = key.id.clone().unwrap_or_else(uid);
        let sql = if key.id.is_some() {
            "UPDATE flowlens_requests SET folder_id=?, title=?,method=?,url=?,revision=?,missing=?,edited=? WHERE id=? AND revision=?"
        } else {
            "INSERT INTO flowlens_requests (folder_id,title,method,url,revision,missing,edited,id) VALUES (?,?,?,?,?,?,?,?)"
        };
        let mut q = self
            .q(sql)
            .bind(&key.folder)
            .bind(name)
            .bind(&info.method)
            .bind(&info.url)
            .bind(&rev)
            .bind(i64::from(draft.exchange.request.body.is_none()))
            .bind(now() as i64)
            .bind(&id);
        if key.id.is_some() {
            q = q.bind(key.revision.as_deref().ok_or("缺少草稿标识")?);
        }
        if q.execute(&mut *c).await?.rows_affected() != 1 {
            return Err("收藏已被修改或删除，请刷新后再保存".into());
        }
        if key.id.is_some() {
            self.q("DELETE FROM flowlens_records WHERE item_id=? AND ordinal=0")
                .bind(&id)
                .execute(&mut *c)
                .await?;
        }
        self.insert_record(c, &id, 0, draft, &key.instructions)
            .await?;
        Ok(Saved { id, revision: rev })
    }

    pub async fn save_capture(&self, key: Key, mut record: Record) -> Result<Saved> {
        if record.exchange.info.method == "CONNECT" {
            return Err("隧道不包含 HTTP 请求".into());
        }
        if record.exchange.info.duration.is_none() {
            return Err("请等待请求结束后再收藏".into());
        }
        let mut tx = self.write().await?;
        let saved = self.put(&mut tx, &key, record.draft()).await?;
        record.exchange.info.id = uid();
        self.insert_record(&mut tx, &saved.id, 1, record, "")
            .await?;
        tx.commit().await?;
        Ok(saved)
    }

    pub async fn delete_item(
        &self,
        c: &mut Conn,
        id: &str,
        revision: &str,
        expected: usize,
    ) -> Result<()> {
        let records = self.history(c, id).await?;
        if records.len() != expected || records.iter().any(|s| s.info.duration.is_none()) {
            return Err("发送记录已变化或仍在处理中，请稍后刷新再删除".into());
        }
        if self
            .q("DELETE FROM flowlens_requests WHERE id=? AND revision=?")
            .bind(id)
            .bind(revision)
            .execute(&mut *c)
            .await?
            .rows_affected()
            != 1
        {
            return Err("收藏已变化，请刷新后重试".into());
        }
        self.q("DELETE FROM flowlens_records WHERE item_id=?")
            .bind(id)
            .execute(c)
            .await?;
        Ok(())
    }

    pub async fn trim(
        &self,
        c: &mut Conn,
        item: &str,
        limit: i64,
        approved: usize,
    ) -> Result<usize> {
        let all = self.history(c, item).await?;
        let dropped = all.get(limit as usize..).unwrap_or_default();
        if approved != dropped.len() {
            return Err("超出上限的数量已变化，请刷新后重新确认".into());
        }
        for entry in dropped {
            if entry.info.duration.is_none() {
                return Err("最早记录仍在发送或等待补存，请稍后再试".into());
            }
            self.q("DELETE FROM flowlens_records WHERE id=? AND item_id=?")
                .bind(&entry.info.id)
                .bind(item)
                .execute(&mut *c)
                .await?;
        }
        Ok(dropped.len())
    }

    pub async fn set_limit(&self, limit: i64, approved: usize, revision: i64) -> Result<()> {
        if limit < 1 {
            return Err("每条请求至少保留 1 次发送记录".into());
        }
        let mut tx = self.write().await?;
        let catalog = self.catalog(&mut tx).await?;
        // write() has just incremented this counter while taking the database lock.
        if revision != catalog.revision - 1 {
            return Err("运维请求已更新，请刷新后重新确认上限".into());
        }
        let mut total = 0;
        for item in catalog.items {
            if item.count > limit {
                total += self
                    .trim(&mut tx, &item.id, limit, (item.count - limit) as usize)
                    .await?;
            }
        }
        if total != approved {
            return Err("待清理数量已变化，请刷新后重新确认".into());
        }
        self.q("UPDATE flowlens_library SET keep_count=? WHERE singleton=1")
            .bind(limit)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }
}
