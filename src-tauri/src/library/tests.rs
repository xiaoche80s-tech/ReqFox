use super::*;
use crate::traffic::Message;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

struct Fixture {
    dir: tempfile::TempDir,
    lib: Library,
    traffic: Traffic,
    sender: send::Sender,
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let lib = Library::new(dir.path().join("本机 100%"));
    Fixture {
        dir,
        lib,
        traffic: Default::default(),
        sender: Default::default(),
    }
}

fn captured(req: Option<&[u8]>, res: Option<&[u8]>) -> Exchange {
    Exchange {
        info: Summary {
            id: uid(),
            method: "POST".into(),
            url: "https://api.example.test/report?q=1".into(),
            at: now(),
            duration: Some(54),
            status: Some(200),
            source: "chrome".into(),
            replayable: req.is_some(),
            ..Default::default()
        },
        request: Message {
            headers: vec![
                ("X-Tag".into(), "one".into()),
                ("X-Tag".into(), "two".into()),
                ("Cookie".into(), "test=1".into()),
            ],
            body: req.map(|x| STANDARD.encode(x)),
            ..Default::default()
        },
        response: Some(Message {
            headers: vec![("Set-Cookie".into(), "test=value".into())],
            body: res.map(|x| STANDARD.encode(x)),
            ..Default::default()
        }),
    }
}

fn work(name: &str, url: &str) -> Value {
    json!({"key":{"name":name,"folder":""},"url":url,"method":"POST","headers":[],"body":"{}","credentials":false})
}

impl Fixture {
    async fn try_call(&self, db: &str, p: Value) -> std::result::Result<Value, String> {
        self.lib.invoke(db, p, &self.traffic, &self.sender).await
    }
    async fn call(&self, db: &str, p: Value) -> Value {
        self.try_call(db, p).await.unwrap()
    }
    async fn local(&self, p: Value) -> Value {
        self.call("local", p).await
    }
    async fn capture(&self, db: &str, folder: &str, e: Exchange) -> Value {
        let id = e.info.id.clone();
        self.traffic.lock().unwrap().insert(e);
        let result = self
            .call(
                db,
                json!({"action":"capture","folder":folder,"name":"导入 📊","capture":id,"instructions":"先核对表头\n再导入 📊"}),
            )
            .await;
        self.traffic.lock().unwrap().clear();
        result
    }
    async fn copy(&self, db: &str, mut spec: Value, records: usize) -> Value {
        spec["operation"] = json!(uid());
        let plan = self.call(db, json!({"action":"copy","spec":spec})).await;
        assert_eq!(plan["estimate"]["records"], records);
        spec["confirm"] = plan["estimate"].clone();
        let cmd = json!({"action":"copy","spec":spec});
        let result = self.call(db, cmd.clone()).await;
        assert_eq!(self.call(db, cmd).await, result);
        result
    }
}

#[tokio::test]
async fn folder_copy_round_trip() {
    let f = fixture();
    let root = f
        .local(json!({"action":"folder","name":"根","parent":""}))
        .await;
    let child = f
        .local(json!({"action":"folder","name":"子","parent":root}))
        .await;
    assert!(
        f.try_call(
            "local",
            json!({"action":"folder","id":root,"parent":child,"name":"cycle"})
        )
        .await
        .is_err()
    );
    assert!(
        f.try_call("local", json!({"action":"deleteFolder","id":root}))
            .await
            .is_err()
    );
    let saved = f
        .capture(
            "local",
            child.as_str().unwrap(),
            captured(Some(&[0, 1, 255]), Some(&[])),
        )
        .await;
    let copy = f
        .copy(
            "local",
            json!({"target":"local","id":root,"parent":"","folder":true,"all":false}),
            1,
        )
        .await;
    assert_ne!(copy["id"], root);
    let cat = f.local(json!({"action":"catalog"})).await;
    assert_eq!(cat["limit"], 100);
    assert_eq!(cat["folders"].as_array().unwrap().len(), 4);
    assert_eq!(cat["items"].as_array().unwrap().len(), 2);
    let second = cat["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] != saved["id"])
        .unwrap();
    assert_eq!(second["instructions"], "先核对表头\n再导入 📊");
    assert_ne!(second["folder"], child);
    let child2 = cat["folders"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == second["folder"])
        .unwrap();
    assert_eq!(child2["parent"], copy["id"]);
    let reopened = Library::new(f.dir.path().join("本机 100%"));
    let item = reopened
        .invoke(
            "local",
            json!({"action":"item","id":saved["id"]}),
            &f.traffic,
            &f.sender,
        )
        .await
        .unwrap();
    let run = item["history"][0]["id"].clone();
    assert!(item["history"][0].get("instructions").is_none());
    let pair = f
        .local(json!({"action":"history","id":saved["id"],"run":run}))
        .await;
    assert_eq!(pair["request"]["headers"].as_array().unwrap().len(), 3);
    assert_eq!(pair["request"]["body"], STANDARD.encode([0, 1, 255]));
    assert_eq!(pair["response"]["body"], "");
    f.local(json!({"action":"delete","id":second["id"],"revision":second["revision"],"count":1}))
        .await;
    assert_eq!(
        f.local(json!({"action":"catalog"})).await["items"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

fn remote_settings(kind: Kind) -> (Value, String) {
    let (prefix, user) = if kind == Kind::Mysql {
        ("FLOW_MY", "fl_test")
    } else {
        ("FLOW_PG", "flowlens")
    };
    let port: u16 = std::env::var(format!("{prefix}_PORT"))
        .unwrap()
        .parse()
        .unwrap();
    let password = std::env::var(format!("{prefix}_PASS")).unwrap();
    (
        json!({"name":"test","host":"127.0.0.1","port":port,"kind":kind,"username":user,"database":"fl_tests","tls":false}),
        password,
    )
}

async fn remote(kind: Kind) -> Store {
    let (settings, password) = remote_settings(kind);
    let conn: Connection = serde_json::from_value(settings).unwrap();
    let pool = conn.connect(&password).await.unwrap();
    Store::open(pool, kind, true).await.unwrap()
}

#[tokio::test]
#[ignore = "requires dedicated disposable local MySQL and PostgreSQL databases"]
async fn external_database_round_trip() {
    let f = fixture();
    let my = remote(Kind::Mysql).await;
    let pg = remote(Kind::Postgres).await;
    let mut dbs = f.lib.remotes.lock().await;
    dbs.insert(my.identity.clone(), my.clone());
    dbs.insert(pg.identity.clone(), pg.clone());
    drop(dbs);
    let payload = vec![0xfe; MAX_BODY];
    let folder = f
        .local(json!({"action":"folder","parent":"","name":uid()}))
        .await;
    f.capture(
        "local",
        folder.as_str().unwrap(),
        captured(Some(&payload), Some(&payload)),
    )
    .await;
    let mut w = work("空草稿", "http://example.test/");
    w["key"]["folder"] = folder.clone();
    w["body"] = json!("");
    f.local(json!({"action":"save","work":w})).await;
    let mut previous = "local";
    let mut id = folder;
    for dest in [&my.identity[..], &pg.identity[..], "local"] {
        let result = f
            .copy(
                previous,
                json!({"target":dest,"id":id,"parent":"","folder":true,"all":true}),
                1,
            )
            .await;
        id = result["id"].clone();
        let cat = f.call(dest, json!({"action":"catalog"})).await;
        let items: Vec<_> = cat["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|it| it["folder"] == id)
            .collect();
        assert_eq!(items.len(), 2);
        for item in items {
            let data = f.call(dest, json!({"action":"item","id":item["id"]})).await;
            if item["count"] == 0 {
                assert_eq!(item["instructions"], "");
                assert_eq!(data["draft"]["request"]["body"], "");
            } else {
                assert_eq!(item["instructions"], "先核对表头\n再导入 📊");
                let pair = f
                    .call(
                        dest,
                        json!({"action":"history","id":item["id"],"run":data["history"][0]["id"]}),
                    )
                    .await;
                assert_eq!(pair["request"]["headers"].as_array().unwrap().len(), 3);
                assert!(pair["request"]["body"] == STANDARD.encode(&payload));
                assert!(pair["response"]["body"] == STANDARD.encode(&payload));
            }
        }
        previous = dest;
    }
}

#[tokio::test]
async fn incomplete_upload_and_credentials() {
    let f = fixture();
    let mut e = captured(None, None);
    e.request.headers.push((
        "Content-Type".into(),
        "multipart/form-data; boundary=xyz".into(),
    ));
    e.request.form_preview=Some(STANDARD.encode(b"--xyz\r\nContent-Disposition: form-data; name=\"sheet\"; filename=\"orders.csv\"\r\n\r\n\r\n--xyz--\r\n"));
    let saved = f.capture("local", "", e.clone()).await;
    let item = f.local(json!({"action":"item","id":saved["id"]})).await;
    assert_eq!(item["draft"]["form"][0]["filename"], "orders.csv");
    assert!(item["draft"]["request"]["body"].is_null());
    let mut w = work("保留", "https://api.example.test/other");
    w["key"]["id"] = saved["id"].clone();
    w["key"]["revision"] = saved["revision"].clone();
    w["headers"] = json!(e.request.headers);
    w["body"] = Value::Null;
    assert!(
        f.try_call("local", json!({"action":"preview","work":w}))
            .await
            .unwrap_err()
            .contains("缺失")
    );
    w["raw"] = json!(STANDARD.encode([0, 255, 21]));
    let preview = f.local(json!({"action":"preview","work":w})).await;
    assert_eq!(preview["bytes"], 3);
    assert_eq!(preview["removed"], json!(["cookie"]));
    w["credentials"] = json!(true);
    assert_eq!(
        f.local(json!({"action":"preview","work":w})).await["removed"],
        json!([])
    );
    w["url"] = json!("https://another.example.test/report");
    let update = f.local(json!({"action":"save","work":w})).await;
    assert!(
        f.try_call("local", json!({"action":"save","work":w}))
            .await
            .is_err()
    );
    w["key"]["revision"] = update["revision"].clone();
    w["raw"] = Value::Null;
    let cross = f.local(json!({"action":"preview","work":w})).await;
    assert_eq!(cross["crossOrigin"], true);
    assert_eq!(cross["removed"], json!(["cookie"]));
    let old = f
        .local(json!({"action":"history","id":saved["id"],"run":item["history"][0]["id"]}))
        .await;
    assert!(old["request"]["body"].is_null());
    assert!(old["response"]["body"].is_null());
    assert_eq!(old["form"][0]["filename"], "orders.csv");
    let copy=f.copy("local",json!({"id":saved["id"],"run":old["id"],"target":"local","parent":"","folder":false,"all":false}),1).await;
    assert_eq!(
        f.local(json!({"action":"item","id":copy["id"]})).await["draft"]["form"],
        old["form"]
    );
}

// All HTTP exchanges in these tests stay on an ephemeral loopback server.
async fn http_fixture(status: u16, disconnect: Option<sqlx::AnyPool>) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/orders", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut data = [0; 2048];
        let n = stream.read(&mut data).await.unwrap();
        assert!(data[..n].starts_with(b"POST /orders "));
        if let Some(pool) = disconnect {
            pool.close().await;
        }
        let body = format!(
            "HTTP/1.1 {status} Result\r\nContent-Length: 11\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{{\"ok\":true}}"
        );
        stream.write_all(body.as_bytes()).await.unwrap();
    });
    url
}

#[tokio::test]
async fn draft_send_history_and_cleanup() {
    let f = fixture();
    let mut w = work("订单", &http_fixture(200, None).await);
    w["key"]["instructions"] = json!("仅在订单异常时使用");
    let draft = f.local(json!({"action":"save","work":w})).await;
    let id = &draft["id"];
    w["key"]["id"] = id.clone();
    w["key"]["revision"] = draft["revision"].clone();
    assert!(f.traffic.lock().unwrap().rows.is_empty());
    assert_eq!(
        f.local(json!({"action":"item","id":id})).await["history"],
        json!([])
    );
    let first = f
        .local(json!({"action":"send","operation":uid(),"work":w,"approved":0}))
        .await;
    assert_eq!(first["warning"], "");
    w["key"]["revision"] = first["saved"]["revision"].clone();
    w["url"] = json!(http_fixture(400, None).await);
    w["key"]["instructions"] = json!("核对订单号\n勿重复提交");
    w["body"] = json!("{\"another\":true}");
    let second = f
        .local(json!({"action":"send","operation":uid(),"work":w,"approved":0}))
        .await;
    f.traffic.lock().unwrap().clear();
    let list = f.local(json!({"action":"item","id":id})).await;
    assert_eq!(list["history"][0]["status"], 400);
    assert_eq!(list["history"][1]["status"], 200);
    let old = f
        .local(json!({"action":"history","id":id,"run":first["run"]}))
        .await;
    assert_eq!(old["requestText"], "{}");
    assert_eq!(old["responseText"], "{\"ok\":true}");
    let copy=f.copy("local",json!({"target":"local","id":id,"run":first["run"],"folder":false,"parent":"","all":false}),1).await;
    let copied = f.local(json!({"action":"item","id":copy["id"]})).await;
    assert_eq!(copied["history"][0]["status"], 200);
    assert_eq!(copied["draft"]["requestText"], "{}");
    let catalog = f.local(json!({"action":"catalog"})).await;
    assert!(
        catalog["items"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["instructions"] == "核对订单号\n勿重复提交")
    );
    let revision = f.local(json!({"action":"catalog"})).await["revision"].clone();
    assert!(
        f.try_call(
            "local",
            json!({"action":"limit","limit":1,"revision":revision,"approved":0})
        )
        .await
        .is_err()
    );
    assert_eq!(f.local(json!({"action":"catalog"})).await["limit"], 100);
    f.local(json!({"action":"limit","limit":1,"revision":revision,"approved":1}))
        .await;
    assert!(
        f.try_call(
            "local",
            json!({"action":"history","id":id,"run":first["run"]})
        )
        .await
        .is_err()
    );
    w["key"]["revision"] = second["saved"]["revision"].clone();
    w["url"] = json!(http_fixture(202, None).await);
    assert!(
        f.try_call(
            "local",
            json!({"action":"send","operation":uid(),"work":w,"approved":0})
        )
        .await
        .is_err()
    );
    assert!(f.traffic.lock().unwrap().rows.is_empty());
    let op = uid();
    f.local(json!({"action":"send","operation":op,"work":w,"approved":1}))
        .await;
    assert!(
        f.try_call(
            "local",
            json!({"action":"send","operation":op,"work":w,"approved":1})
        )
        .await
        .is_err()
    );
    let last = f.local(json!({"action":"item","id":id})).await;
    assert_eq!(last["history"].as_array().unwrap().len(), 1);
    assert_eq!(last["history"][0]["status"], 202);
}

#[tokio::test]
#[ignore = "requires disposable local MySQL and PostgreSQL"]
async fn external_pending_survives_restart() {
    let f = fixture();
    for kind in [Kind::Mysql, Kind::Postgres] {
        let db = remote(kind).await;
        let id = &db.identity;
        f.lib.remotes.lock().await.insert(id.clone(), db.clone());
        let url = http_fixture(200, Some(db.pool.clone())).await;
        let command =
            json!({"action":"send","work":work("断线测试",&url),"operation":uid(),"approved":0});
        let result = f.call(id, command).await;
        assert!(result["warning"].as_str().unwrap().contains("已暂存"));
        assert_eq!(result["detail"]["status"], 200);
        let new = Library::new(f.lib.path.clone());
        assert!(new.flush().await.is_err());
        assert_eq!(new.pending().await.unwrap()[id], 1);
        let local = &new.local().await.unwrap().pool;
        let pending: String = sqlx::query("SELECT result FROM flowlens_pending WHERE store_id=?")
            .bind(id)
            .fetch_one(local)
            .await
            .unwrap()
            .get("result");
        let reconnected = remote(kind).await;
        new.remotes.lock().await.insert(id.clone(), reconnected);
        new.flush().await.unwrap();
        // The COMMIT was received but the acknowledgement was lost. A second flush
        // must recognise this operation without creating a second history row.
        sqlx::query("INSERT INTO flowlens_pending(id,store_id,result) VALUES(?,?,?)")
            .bind(result["run"].as_str().unwrap())
            .bind(id)
            .bind(pending)
            .execute(local)
            .await
            .unwrap();
        new.flush().await.unwrap();
        assert!(new.pending().await.unwrap().is_empty());
        let item = new
            .invoke(
                id,
                json!({"action":"item","id":result["saved"]["id"]}),
                &f.traffic,
                &f.sender,
            )
            .await
            .unwrap();
        assert_eq!(item["history"].as_array().unwrap().len(), 1);
        assert_eq!(item["history"][0]["id"], result["run"]);
        assert_eq!(item["history"][0]["status"], 200);
    }
    assert_eq!(f.traffic.lock().unwrap().rows.len(), 2);
}

// Only compiled in the test target. Playwright supplies an ephemeral HTTP origin,
// a disposable database and the same IPC commands as the desktop UI.
#[tokio::test]
#[ignore = "driven by tests/library-ui.mjs"]
async fn library_ui_bridge() {
    use std::io::{BufRead, Write};
    let Ok(url) = std::env::var("FLOWLENS_LIBRARY_FIXTURE") else {
        return;
    };
    assert_eq!(
        reqwest::Url::parse(&url).unwrap().host_str(),
        Some("127.0.0.1")
    );
    let f = fixture();
    let mut e = captured(
        Some(br#"{"orders":[{"name":"first"}]}"#),
        Some(b")]}'\n{\"response\":{\"ok\":true}}"),
    );
    e.info.url = url.clone();
    e.info.session_id = Some(uid());
    e.request
        .headers
        .push(("Content-Type".into(), "application/json".into()));
    let mut incomplete = captured(None, None);
    incomplete.info.at = e.info.at - 100;
    incomplete.info.url = "https://upload.example.test/upload".into();
    {
        let mut traffic = f.traffic.lock().unwrap();
        traffic.insert(e);
        traffic.insert(incomplete);
    }
    if std::env::var_os("FLOW_MY_PORT").is_some() {
        for (kind, name) in [
            (Kind::Mysql, "MySQL 测试"),
            (Kind::Postgres, "PostgreSQL 测试"),
        ] {
            let db = remote(kind).await;
            let profile = json!({"id":db.identity,"name":name,"host":"127.0.0.1","kind":kind,"port":1,"database":"fl_tests","username":"test","tls":false,"protected":false});
            sqlx::query("INSERT INTO flowlens_connections (id,profile) VALUES (?,?)")
                .bind(&db.identity)
                .bind(profile.to_string())
                .execute(&f.lib.local().await.unwrap().pool)
                .await
                .unwrap();
            f.lib.remotes.lock().await.insert(db.identity.clone(), db);
        }
    }
    println!("FLOWLENS_READY");
    for line in std::io::stdin().lock().lines() {
        let req: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let args = &req["args"];
        let result: std::result::Result<Value, String> = match req["command"].as_str().unwrap() {
            "snapshot" => Ok(
                json!({"sessions":[],"installed":["chrome","edge"],"share":null,
                "changes":f.traffic.lock().unwrap().changes(args["since"].as_u64().unwrap())}),
            ),
            "detail" => {
                let e = f.traffic.lock().unwrap().get(args["id"].as_str().unwrap());
                match e {
                    Ok(entry) => Ok(json!(describe(entry).await)),
                    Err(message) => Err(message),
                }
            }
            "recording" => {
                if args["clear"] == true {
                    f.traffic.lock().unwrap().clear();
                }
                Ok(Value::Null)
            }
            "preview" => {
                let draft = serde_json::from_value(args["draft"].clone()).unwrap();
                send::preview(&draft, &f.traffic).map(|preview| json!(preview))
            }
            "send_request" => {
                let draft: send::Draft = serde_json::from_value(args["draft"].clone()).unwrap();
                assert_eq!(draft.url, url);
                f.sender.send(draft, &f.traffic).await.map(Value::String)
            }
            "library_command" => {
                let p = &args["payload"];
                if p["action"] == "send" {
                    assert_eq!(p["work"]["url"], url);
                }
                if p["action"] == "configure" || p["action"] == "forget" {
                    Err("测试中禁止更改本机连接".into())
                } else {
                    f.try_call(args["db"].as_str().unwrap(), p.clone()).await
                }
            }
            c => panic!("unexpected test command {c}"),
        };
        println!(
            "FLOWLENS_RESULT {}",
            serde_json::to_string(&result).unwrap()
        );
        std::io::stdout().flush().unwrap();
    }
}

#[tokio::test]
async fn folder_history_limit_and_atomic_copy_retry() {
    let f = fixture();
    let target = fixture();
    let dest = target.lib.local().await.unwrap().clone();
    let db = &dest.identity;
    f.lib.remotes.lock().await.insert(db.clone(), dest.clone());
    let folder = f
        .local(json!({"action":"folder","name":"订单","parent":""}))
        .await;
    let original = f
        .capture(
            "local",
            folder.as_str().unwrap(),
            captured(Some(b"first"), Some(b"response-1")),
        )
        .await;
    let source = f.lib.local().await.unwrap();
    let mut tx = source.write().await.unwrap();
    for n in 2..=3 {
        let e = captured(
            Some(format!("order-{n}").as_bytes()),
            Some(format!("response-{n}").as_bytes()),
        );
        source
            .insert_record(
                &mut tx,
                original["id"].as_str().unwrap(),
                n,
                Record::new(e),
                "",
            )
            .await
            .unwrap();
    }
    tx.commit().await.unwrap();
    let spec =
        json!({"target":db,"parent":"","folder":true,"id":folder,"all":false,"operation":uid()});
    let default = f.copy("local", spec.clone(), 1).await;
    let latest = target.local(json!({"action":"catalog"})).await;
    assert_eq!(latest["items"][0]["folder"], default["id"]);
    assert_eq!(latest["items"][0]["count"], 1);
    dest.set_limit(2, 0, latest["revision"].as_i64().unwrap())
        .await
        .unwrap();
    let mut chosen = spec.clone();
    chosen["all"] = json!(true);
    let estimate = f.local(json!({"action":"copy","spec":chosen})).await;
    assert_eq!(estimate["estimate"]["skipped"], 1);
    assert_eq!(estimate["estimate"]["largest"], 3);
    chosen["confirm"] = estimate["estimate"].clone();
    let request = json!({"action":"copy","spec":chosen});
    sqlx::query("CREATE TRIGGER reject_last BEFORE INSERT ON flowlens_records WHEN NEW.ordinal=2 BEGIN SELECT RAISE(ABORT,'reject record'); END")
      .execute(&dest.pool).await.unwrap();
    assert!(
        f.try_call("local", request.clone())
            .await
            .unwrap_err()
            .contains("reject record")
    );
    let after = target.local(json!({"action":"catalog"})).await;
    assert_eq!(after["items"], latest["items"]);
    assert_eq!(after["folders"], latest["folders"]);
    sqlx::query("DROP TRIGGER reject_last")
        .execute(&dest.pool)
        .await
        .unwrap();
    let copied = f.local(request.clone()).await;
    let cat = target.local(json!({"action":"catalog"})).await;
    let item = cat["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|it| it["folder"] == copied["id"])
        .unwrap();
    let entry = target.local(json!({"action":"item","id":item["id"]})).await;
    assert_eq!(entry["history"].as_array().unwrap().len(), 2);
    for (index, n) in [3, 2].into_iter().enumerate() {
        let detail = target
            .local(json!({"action":"history","id":item["id"],"run":entry["history"][index]["id"]}))
            .await;
        assert_eq!(detail["responseText"], format!("response-{n}"));
    }
    assert_eq!(
        f.local(json!({"action":"catalog"})).await["items"][0]["count"],
        3
    );
    // No data can be dropped under a stale cleanup approval of the same size.
    assert!(
        dest.set_limit(1, 1, latest["revision"].as_i64().unwrap())
            .await
            .is_err()
    );
    dest.set_limit(3, 0, cat["revision"].as_i64().unwrap())
        .await
        .unwrap();
    chosen["operation"] = json!(uid());
    chosen["confirm"] = Value::Null;
    f.copy("local", chosen.clone(), 3).await;
    chosen["confirm"] = f.local(json!({"action":"copy","spec":chosen})).await["estimate"].clone();
    f.local(
        json!({"action":"delete","id":original["id"],"revision":original["revision"],"count":3}),
    )
    .await;
    assert!(
        f.try_call("local", json!({"action":"copy","spec":chosen}))
            .await
            .is_err()
    );
    assert_eq!(f.local(request).await, copied);
}

#[tokio::test]
async fn cancelled_library_send_is_an_immutable_result() {
    let f = fixture();
    let socket = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/cancel", socket.local_addr().unwrap());
    let op = uid();
    let send =
        f.local(json!({"action":"send","operation":op,"approved":0,"work":work("取消测试",&url)}));
    let cancel = async {
        let (_client, _) = tokio::time::timeout(Duration::from_secs(5), socket.accept())
            .await
            .unwrap()
            .unwrap();
        f.sender.cancel(&op).unwrap();
    };
    let (result, _) = tokio::join!(send, cancel);
    let run = f
        .local(json!({"action":"history","id":result["saved"]["id"],"run":op}))
        .await;
    assert!(run["response"].is_null());
    assert!(run["error"].as_str().unwrap().contains("取消"));
    assert_eq!(run["requestText"], "{}");
    assert!(run["duration"].is_number());
}

#[tokio::test]
#[ignore = "requires disposable local MySQL and PostgreSQL"]
async fn external_connection_check_does_not_save_password_or_profile() {
    let f = fixture();
    for kind in [Kind::Mysql, Kind::Postgres] {
        let (opts, password) = remote_settings(kind);
        let ok = f
            .local(json!({"action":"configure","options":opts,"password":password,"test":true}))
            .await;
        assert_eq!(ok, "连接成功");
        let wrong = uid();
        let failure = f
            .try_call(
                "local",
                json!({"action":"configure","options":opts,"password":wrong,"test":true}),
            )
            .await
            .unwrap_err();
        assert!(!failure.contains(&wrong));
    }
    let profiles = f.local(json!({"action":"profiles"})).await;
    assert_eq!(profiles["connections"], json!([]));
}

#[tokio::test]
async fn real_multipart_bytes_survive_a_library_resend() {
    let f = fixture();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/file", listener.local_addr().unwrap());
    let payload=b"--abc\r\nContent-Disposition: form-data; name=\"file\"; filename=\"report.csv\"\r\nContent-Type: text/csv\r\n\r\n\x00\xff\x01\r\n--abc--\r\n";
    let mut capture = captured(Some(payload), Some(b"accepted"));
    capture.info.url = url.clone();
    capture.request.headers.push((
        "Content-Type".into(),
        "multipart/form-data; boundary=abc".into(),
    ));
    let saved = f.capture("local", "", capture.clone()).await;
    let entry = f.local(json!({"action":"item","id":saved["id"]})).await;
    assert_eq!(entry["draft"]["form"][0]["size"], 3);
    let mut w = work("导入", &url);
    w["key"]["id"] = saved["id"].clone();
    w["key"]["revision"] = saved["revision"].clone();
    w["headers"] = json!(capture.request.headers);
    w["body"] = Value::Null;
    let receiver = async {
        let (mut io, _) = listener.accept().await.unwrap();
        let mut bytes = Vec::new();
        let mut buf = [0u8; 2048];
        while !bytes.ends_with(b"--abc--\r\n") {
            let n = io.read(&mut buf).await.unwrap();
            assert!(n > 0);
            bytes.extend_from_slice(&buf[..n]);
        }
        let split = bytes.windows(4).position(|p| p == b"\r\n\r\n").unwrap();
        assert_eq!(&bytes[split + 4..], payload);
        let headers = String::from_utf8(bytes[..split].to_vec()).unwrap();
        assert!(headers.contains("multipart/form-data; boundary=abc"));
        assert!(!headers.contains("cookie:"));
        io.write_all(b"HTTP/1.1 201 Created\r\nContent-Length: 0\r\n\r\n")
            .await
            .unwrap();
    };
    let send = f.local(json!({"action":"send","work":w,"operation":uid(),"approved":0}));
    let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(send, receiver)
    })
    .await
    .unwrap();
    let pair = f
        .local(json!({"action":"history","id":saved["id"],"run":result["run"]}))
        .await;
    assert_eq!(pair["status"], 201);
    assert_eq!(pair["request"]["body"], STANDARD.encode(payload));
    assert_eq!(pair["response"]["body"], "");
}
