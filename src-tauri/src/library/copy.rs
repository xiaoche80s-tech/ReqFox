use super::*;
use std::collections::HashSet;
use store::{Conn, Folder, Item, Run};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Selection {
    pub target: String,
    parent: String,
    folder: bool,
    id: String,
    run: Option<String>,
    all: bool,
    operation: String,
    confirm: Option<Estimate>,
}

#[derive(Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
struct Estimate {
    revision: i64,
    limit: i64,
    folders: usize,
    items: usize,
    records: usize,
    skipped: usize,
    bytes: i64,
    largest: usize,
    missing: usize,
}

struct Plan {
    estimate: Estimate,
    folders: Vec<Folder>,
    items: Vec<(Item, Vec<String>)>,
}

impl Store {
    async fn plan(&self, c: &mut Conn, s: &Selection, limit: i64) -> Result<Plan> {
        let mut catalog = self.catalog(c).await?;
        let mut estimate = Estimate {
            revision: catalog.revision,
            limit,
            ..Default::default()
        };
        let mut folders = vec![];
        if s.folder {
            let root = catalog
                .folders
                .iter()
                .find(|f| f.id == s.id)
                .ok_or("源收藏夹不存在")?
                .clone();
            let mut children = HashMap::<String, Vec<Folder>>::new();
            for f in catalog.folders {
                children.entry(f.parent.clone()).or_default().push(f);
            }
            folders.push(root);
            let mut ids = HashSet::new();
            let mut i = 0;
            while i < folders.len() {
                let id = folders[i].id.clone();
                if !ids.insert(id.clone()) {
                    return Err("源目录存在循环".into());
                }
                folders.extend(children.remove(&id).unwrap_or_default());
                i += 1;
            }
            catalog.items.retain(|it| ids.contains(&it.folder));
        } else {
            catalog.items.retain(|it| it.id == s.id);
            if catalog.items.is_empty() {
                return Err("源请求已不存在".into());
            }
        }
        let mut items = vec![];
        for item in catalog.items {
            let runs=self.q("SELECT id,ordinal,payload_size,summary FROM flowlens_records WHERE item_id=? ORDER BY ordinal DESC")
                .bind(&item.id).fetch_all(&mut *c).await?;
            let mut chosen = vec![];
            let mut draft_size = 0;
            let mut missing = false;
            for row in runs {
                let id: String = row.try_get("id")?;
                let size: i64 = row.try_get("payload_size")?;
                if row.try_get::<i64, _>("ordinal")? == 0 {
                    draft_size = size;
                    continue;
                }
                if !s.folder && s.run.as_ref() != Some(&id) {
                    continue;
                }
                if s.folder && !s.all && !chosen.is_empty() {
                    continue;
                }
                if chosen.len() >= limit as usize {
                    estimate.skipped += 1;
                    continue;
                }
                let run: Run = serde_json::from_str(&row.try_get::<String, _>("summary")?)?;
                if run.info.duration.is_none() {
                    return Err("所选记录仍在发送或待补存，请稍后复制".into());
                }
                if !s.folder {
                    // A selected send supplies the working copy as well as the historical pair.
                    estimate.bytes += run.request_bytes as i64;
                }
                missing |= !run.missing.is_empty();
                estimate.bytes += size;
                chosen.push(id);
            }
            if !s.folder && s.run.is_some() && chosen.is_empty() {
                return Err("选中的发送记录已不存在".into());
            }
            if s.folder || chosen.is_empty() {
                estimate.bytes += draft_size;
                missing |= item.missing;
            }
            if missing {
                estimate.missing += 1;
            }
            estimate.largest = estimate.largest.max(if s.folder && s.all {
                item.count as usize
            } else {
                chosen.len()
            });
            estimate.records += chosen.len();
            chosen.reverse();
            items.push((item, chosen));
        }
        estimate.folders = folders.len();
        estimate.items = items.len();
        Ok(Plan {
            estimate,
            folders,
            items,
        })
    }

    pub(super) async fn copy_to(&self, target: &Store, s: Selection) -> Result<Value> {
        uuid::Uuid::parse_str(&s.operation).map_err(|_| "复制标识无效")?;
        let Some(expected) = &s.confirm else {
            let mut dest = target.pool.acquire().await?;
            target.folder_exists(&mut dest, &s.parent).await?;
            let limit = target.limit(&mut dest).await?;
            drop(dest);
            let mut c = self.pool.begin().await?;
            let plan = self.plan(&mut c, &s, limit).await?;
            return Ok(json!({"estimate":plan.estimate}));
        };
        let mut tx = target.write().await?;
        // Check the receipt before reading the source again. Its rows may already
        // have changed or been removed since the previous COMMIT succeeded.
        if let Some(row) = target
            .q("SELECT result_id FROM flowlens_copies WHERE id=?")
            .bind(&s.operation)
            .fetch_optional(&mut *tx)
            .await?
        {
            return Ok(json!({"id":row.try_get::<String,_>("result_id")?}));
        }
        target.folder_exists(&mut tx, &s.parent).await?;
        let limit = target.limit(&mut tx).await?;
        // A single transaction prevents SQLite readers holding up their own writes.
        let mut source = if self.kind == target.kind && self.identity == target.identity {
            None
        } else {
            let mut read = self.pool.begin().await?;
            if self.kind == Kind::Postgres {
                sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
                    .execute(&mut *read)
                    .await?;
            }
            Some(read)
        };
        let mut plan = self
            .plan(source.as_deref_mut().unwrap_or(&mut tx), &s, limit)
            .await?;
        if source.is_none() {
            plan.estimate.revision -= 1;
        }
        if *expected != plan.estimate {
            return Err("复制范围发生变化，请返回重新预览".into());
        }
        let mut mapping = HashMap::<String, String>::new();
        let mut first = None;
        for folder in plan.folders {
            let parent = mapping.get(&folder.parent).unwrap_or(&s.parent);
            let id = target
                .put_folder(&mut tx, None, parent, &folder.name)
                .await?;
            first.get_or_insert(id.clone());
            mapping.insert(folder.id, id);
        }
        for (item, runs) in plan.items {
            let parent = mapping.get(&item.folder).unwrap_or(&s.parent);
            let selected = if s.folder { None } else { s.run.as_deref() };
            let draft = self
                .record(source.as_deref_mut().unwrap_or(&mut tx), &item.id, selected)
                .await?
                .draft();
            let key = Key::new(item.name, parent.clone(), item.instructions);
            let saved = target.put(&mut tx, &key, draft).await?;
            first.get_or_insert(saved.id.clone());
            // Copy one complete pair at a time. Responses never attach to edited drafts.
            for (i, id) in runs.iter().enumerate() {
                let mut record = self
                    .record(source.as_deref_mut().unwrap_or(&mut tx), &item.id, Some(id))
                    .await?;
                record.exchange.info.id = uid();
                target
                    .insert_record(&mut tx, &saved.id, (i + 1) as i64, record, "")
                    .await?;
            }
        }
        if let Some(mut read) = source {
            let revision: i64 = self
                .q("SELECT change_no FROM flowlens_library WHERE store_id=?")
                .bind(&self.identity)
                .fetch_one(&mut *read)
                .await?
                .try_get("change_no")?;
            if revision != expected.revision {
                return Err("源数据库发生变化，请重新预览".into());
            }
            read.commit().await?;
        }
        let id = first.ok_or("没有可复制的内容")?;
        target
            .q("INSERT INTO flowlens_copies (id,result_id) VALUES (?,?)")
            .bind(&s.operation)
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(json!({"id":id}))
    }
}
