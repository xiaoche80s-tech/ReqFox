use super::*;

impl Work {
    pub(super) fn request(
        &self,
        draft: &Record,
        operation: String,
    ) -> Result<(send::Draft, Option<Exchange>)> {
        let e = &draft.exchange;
        if e.request.body.is_none() {
            return Err("请求正文缺失，请先补全正文".into());
        }
        if !e.info.replayable {
            return Err("不支持重放协议升级请求".into());
        }
        let mut parent = e.clone();
        parent.info.url.clone_from(&draft.origin);
        let fresh = self.key.id.is_none() && self.capture.is_none();
        let request = send::Draft {
            operation,
            parent_id: None,
            method: self.method.clone(),
            url: self.url.clone(),
            headers: e.request.headers.clone(),
            body: None,
            credentials: fresh || self.credentials,
            confirmed: true,
        };
        Ok((request, Some(parent)))
    }
}

#[derive(Serialize, Deserialize)]
struct Completion {
    item: String,
    exchange: Exchange,
}

impl Store {
    // Commit the exact request that passed preview before contacting the origin.
    // No database transaction or traffic mutex spans the HTTP exchange.
    async fn reserve(
        &self,
        key: &Key,
        draft: Record,
        entry: &Exchange,
        approved: usize,
    ) -> Result<Saved> {
        let mut tx = self.write().await?;
        let saved = self.put(&mut tx, key, draft).await?;
        let ordinal: i64 = self
            .q("SELECT COALESCE(MAX(ordinal),0) AS last_run FROM flowlens_records WHERE item_id=?")
            .bind(&saved.id)
            .fetch_one(&mut *tx)
            .await?
            .try_get("last_run")?;
        self.insert_record(
            &mut tx,
            &saved.id,
            ordinal + 1,
            Record::new(entry.clone()),
            "",
        )
        .await?;
        let limit = self.limit(&mut tx).await?;
        self.trim(&mut tx, &saved.id, limit, approved).await?;
        tx.commit().await?;
        Ok(saved)
    }

    async fn complete(&self, completion: &Completion) -> Result<()> {
        let mut tx = self.write().await?;
        let run = &completion.exchange.info.id;
        let row=self.q("SELECT ordinal,summary FROM flowlens_records WHERE id=? AND item_id=? AND ordinal>0")
            .bind(run).bind(&completion.item).fetch_optional(&mut *tx).await?
            .ok_or("原始发送记录不存在，补存已暂停")?;
        let info: Summary = serde_json::from_str(&row.try_get::<String, _>("summary")?)?;
        if info.duration.is_none() {
            self.q("DELETE FROM flowlens_records WHERE id=?")
                .bind(run)
                .execute(&mut *tx)
                .await?;
            self.insert_record(
                &mut tx,
                &completion.item,
                row.try_get("ordinal")?,
                Record::new(completion.exchange.clone()),
                "",
            )
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }
}

impl Library {
    pub(super) async fn pending(&self) -> Result<HashMap<String, i64>> {
        let mut counts = HashMap::new();
        for row in
            sqlx::query("SELECT store_id,COUNT(*) AS total FROM flowlens_pending GROUP BY store_id")
                .fetch_all(&self.local().await?.pool)
                .await?
        {
            counts.insert(row.try_get("store_id")?, row.try_get("total")?);
        }
        Ok(counts)
    }

    async fn enqueue(&self, id: &str, completion: &Completion) -> Result<()> {
        sqlx::query("INSERT INTO flowlens_pending(id,store_id,result) VALUES(?,?,?)")
            .bind(&completion.exchange.info.id)
            .bind(id)
            .bind(serde_json::to_string(completion)?)
            .execute(&self.local().await?.pool)
            .await?;
        Ok(())
    }

    async fn remove_pending(&self, id: &str) -> Result<()> {
        sqlx::query("DELETE FROM flowlens_pending WHERE id=?")
            .bind(id)
            .execute(&self.local().await?.pool)
            .await?;
        Ok(())
    }

    async fn flush_one(&self, id: &str) -> Result<()> {
        let db = self.db(id).await?;
        let pool = &self.local().await?.pool;
        let rows = sqlx::query("SELECT id FROM flowlens_pending WHERE store_id=? ORDER BY rowid")
            .bind(id)
            .fetch_all(pool)
            .await?;
        for row in rows {
            let run: String = row.try_get("id")?;
            if let Some(value) =
                sqlx::query("SELECT result FROM flowlens_pending WHERE id=? AND store_id=?")
                    .bind(&run)
                    .bind(id)
                    .fetch_optional(pool)
                    .await?
            {
                let entry: Completion =
                    serde_json::from_str(&value.try_get::<String, _>("result")?)?;
                if entry.exchange.info.id != run {
                    return Err("待补存记录不匹配".into());
                }
                db.complete(&entry).await?;
                self.remove_pending(&run).await?;
            }
        }
        Ok(())
    }

    pub(super) async fn flush(&self) -> Result<()> {
        let Ok(_guard) = self.flushing.try_lock() else {
            return Ok(());
        };
        let mut errors = Vec::new();
        for id in self.pending().await?.into_keys() {
            if let Err(error) = self.flush_one(&id).await {
                errors.push(error.to_string());
            }
        }
        if !errors.is_empty() {
            return Err(errors.join("，").into());
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn send(
        &self,
        db: &Store,
        work: Work,
        operation: String,
        approved: usize,
        traffic: &Traffic,
        sender: &send::Sender,
    ) -> Result<Value> {
        let active = self.sending.read().await;
        if self.stop.is_cancelled() {
            return Err("应用正在退出".into());
        }
        let draft = work.materialize(db, traffic).await?;
        let (request, parent) = work.request(&draft, operation)?;
        let mut prepared = send::Prepared::new(request, parent.as_ref())?;
        prepared.entry.info.source = "library".into();
        let saved = db
            .reserve(&work.key, draft, &prepared.entry, approved)
            .await?;
        let exchange = sender.perform(prepared, traffic).await?;
        let result = Completion {
            item: saved.id.clone(),
            exchange,
        };
        let run = &result.exchange.info.id;
        // Durable handoff covers a lost COMMIT acknowledgement as well as a closed connection.
        let remote = db.kind != Kind::Sqlite;
        let queued = remote && self.enqueue(&db.identity, &result).await.is_ok();
        // Only a durable outbox entry lets shutdown proceed before the final write.
        if queued {
            drop(active);
        }
        let written = matches!(
            tokio::time::timeout(Duration::from_secs(7), db.complete(&result)).await,
            Ok(Ok(()))
        );
        let warning = if written {
            if queued {
                let _ = self.remove_pending(run).await;
            }
            ""
        } else if queued {
            "已暂存到本机，恢复连接后将自动补存"
        } else {
            "发送结果未保存，请保留本次结果，勿重复发送"
        };
        let detail = if written {
            None
        } else {
            Some(describe(Arc::new(result.exchange.clone())).await)
        };
        Ok(json!({"saved":saved,"run":run,"warning":warning,"detail":detail}))
    }
}
