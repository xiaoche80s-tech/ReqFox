use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{path::Path, process::Stdio};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    time::{sleep, timeout},
};
use uuid::Uuid;

fn draft(parent: Option<&str>, url: &str) -> send::Draft {
    send::Draft {
        operation: Uuid::new_v4().to_string(),
        parent_id: parent.map(str::to_owned),
        method: "POST".into(),
        url: url.into(),
        headers: vec![],
        body: Some(r#"{"value":2,"text":"重发"}"#.into()),
        credentials: false,
        confirmed: true,
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "real browsers, disposable local origin and stdio MCP client"]
async fn browsers_replay_mcp() {
    let dir = tempfile::tempdir().unwrap();
    let mut engine = Engine::for_test(dir.path());
    engine.automation = true;
    let core = Core::new(engine);
    assert_eq!(
        core.installed.len(),
        2,
        "Install Chrome and Edge for the browser test"
    );
    assert!(core.share(Some("absent".into()), true).is_err());
    assert!(!core.certificate(false).await.unwrap().trusted);
    assert!(
        core.start(Browser::Chrome, true, route::Route::current().await)
            .await
            .is_err()
    );
    let first = core
        .start(Browser::Chrome, false, route::Route::current().await)
        .await
        .unwrap();
    let second = core
        .start(Browser::Edge, false, route::Route::current().await)
        .await
        .unwrap();
    assert!(
        core.start(Browser::Chrome, false, route::Route::current().await)
            .await
            .is_err()
    );
    let mut ports = vec![];
    for _ in 0..600 {
        {
            let active = core.active.lock().unwrap();
            for session in &active.sessions {
                assert!(
                    session.error.is_none(),
                    "{:?}: {:?}",
                    session.browser,
                    session.error
                )
            }
            ports = active.sessions.iter().filter_map(|s| s.port).collect();
        }
        if ports.len() == 2 {
            break;
        }
        sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(ports.len(), 2);
    assert_ne!(ports[0], ports[1]);
    println!("Chrome and Edge both confirmed profile ownership and proxy connectivity.");
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let mut fixture = Command::new("node")
        .arg(root.join("tests/fixture.mjs"))
        .arg(dir.path())
        .arg(std::env::var_os("FLOWLENS_TEST_APP").unwrap_or_else(|| {
            root.join("src-tauri/target/debug/flowlens")
                .into_os_string()
        }))
        .arg(Browser::Chrome.executable().unwrap())
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = fixture.stdin.take().unwrap();
    let mut lines = BufReader::new(fixture.stdout.take().unwrap()).lines();
    let result = timeout(Duration::from_secs(80), lines.next_line())
        .await
        .unwrap()
        .unwrap()
        .expect("browser fixture failed");
    let result: Value = serde_json::from_str(&result).unwrap();
    assert_eq!(result["count"], 300);
    let base = result["base"].as_str().unwrap();
    let local = result["loopback"].as_str().unwrap();
    sleep(Duration::from_millis(200)).await;
    let rows = core.traffic.lock().unwrap().changes(0).rows;
    let mut ids = vec![];
    for (i, (sid, name)) in [(&first, "Chrome"), (&second, "Edge")]
        .into_iter()
        .enumerate()
    {
        let captures = rows
            .iter()
            .filter(|r| r.session_id.as_ref() == Some(sid) && r.url.starts_with(local))
            .collect::<Vec<_>>();
        assert!(
            captures
                .iter()
                .any(|r| r.url.ends_with("/jump") && r.status == Some(302))
        );
        assert!(
            captures
                .iter()
                .any(|r| r.url.ends_with("/local") && r.status == Some(200))
        );
        let echo = captures
            .iter()
            .filter(|r| r.url.ends_with("/echo?q=1&q=2"))
            .collect::<Vec<_>>();
        assert_eq!(echo.len(), 1);
        let entry = core.traffic.lock().unwrap().get(&echo[0].id).unwrap();
        assert_eq!(entry.info.status, Some(201));
        assert_eq!(entry.request.header("x-check"), "loopback");
        let expected = json!({"i":i,"value":"中文🌍"}).to_string();
        assert_eq!(entry.request.text().as_deref(), Some(expected.as_str()));
        let response = entry.response.as_ref().unwrap();
        assert_eq!(response.header("content-encoding"), "gzip");
        assert_eq!(response.text().as_deref(), Some(expected.as_str()));
        assert!(entry.info.replayable);
        let form = captures.iter().find(|r| r.url.ends_with("/file")).unwrap();
        let file = core.traffic.lock().unwrap().get(&form.id).unwrap();
        assert_eq!(form.status, Some(201));
        assert!(!form.replayable && file.request.body.is_none());
        let fields = file
            .request
            .form_fields()
            .await
            .expect("form preview missing");
        assert_eq!(fields[0].value.as_deref(), Some("导入"));
        assert_eq!(fields[1].filename.as_deref(), Some("example.xlsx"));
        assert_eq!(fields[1].size, None);
        assert!(file.request.bytes().is_err());
        assert!(file.request.text().is_none());
        println!("{name} new tab, redirect, local POST, gzip and preview-only upload verified");
        let visible: Vec<_> = rows
            .iter()
            .filter(|r| {
                r.session_id.as_ref() == Some(sid) && r.url.starts_with(base) && r.method == "POST"
            })
            .collect();
        assert_eq!(visible.len(), 100, "{name} capture count");
        assert!(
            visible
                .iter()
                .all(|r| r.url.contains(&format!("/{name}/")) && r.status == Some(200))
        );
        ids.push(visible[1].id.clone());
    }
    assert!(!rows.iter().any(|r| r.url.contains("/control/")));
    println!("300 HTTP POSTs verified. Chrome 100, Edge 100, unproxied requests recorded 0.");
    let source = core.traffic.lock().unwrap().get(&ids[0]).unwrap();
    let mut d = draft(Some(&ids[0]), &format!("{base}edited?n=a&n=b"));
    d.headers = source.request.headers.clone();
    d.headers.push(("x-test".into(), "modified".into()));
    let preview = send::preview(&d, &core.traffic).unwrap();
    assert!(
        serde_json::to_value(preview).unwrap()["removed"]
            .to_string()
            .contains("authorization")
    );
    let mut again = draft(Some(&ids[0]), &d.url);
    again.operation = d.operation.clone();
    let (sent, duplicate) = tokio::join!(biased;core.sender.send(d,&core.traffic),core.sender.send(again,&core.traffic));
    assert!(duplicate.is_err());
    let result = core.traffic.lock().unwrap().get(&sent.unwrap()).unwrap();
    assert_eq!(result.info.status, Some(200), "{:?}", result.info.error);
    assert_eq!(result.info.parent_id.as_ref(), Some(&ids[0]));
    assert!(
        core.traffic
            .lock()
            .unwrap()
            .get(&ids[0])
            .unwrap()
            .request
            .text()
            .unwrap()
            .contains("\"value\":1")
    );
    let mut previous = String::new();
    for action in [
        "count", "headers", "bodies", "revoked", "headers", "ended", "stop",
    ] {
        let bodies = action == "bodies";
        if bodies || action == "headers" {
            previous = core
                .share(Some(first.clone()), bodies)
                .unwrap()
                .unwrap()
                .socket;
        }
        if action == "revoked" {
            core.share(None, false).unwrap();
        }
        if action == "ended" {
            core.stop(&first);
            assert!(core.active.lock().unwrap().share.is_none());
        }
        let cmd = json!({"action":action,"socket":previous,"id":ids[0],"other":ids[1],"replay":result.info.id,"bodies":bodies});
        input
            .write_all(format!("{cmd}\n").as_bytes())
            .await
            .unwrap();
        if action != "stop" {
            let ack = timeout(Duration::from_secs(45), lines.next_line())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(ack.as_deref(), Some("ok"), "{action}");
            println!("{action} verified");
        }
    }
    assert!(fixture.wait().await.unwrap().success());
    core.shutdown().await;
    assert!(core.active.lock().unwrap().sessions.is_empty());
    for name in ["Chrome", "Edge"] {
        let profile = std::fs::read_to_string(dir.path().join(name)).unwrap();
        assert!(!Path::new(&profile).exists(), "profile cleanup");
    }
    for port in ports {
        assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err());
    }
}

#[test]
fn clear_is_final_and_pause_does_not_create_new_records() {
    use traffic::Event;
    let mut log = traffic::Log::default();
    let req = || Event::Request {
        id: "a".into(),
        url: "https://example.test".into(),
        at: 1,
        method: "GET".into(),
        request: Default::default(),
    };
    log.paused = true;
    log.handle("a", "Chrome", req());
    assert!(log.rows.is_empty());
    log.paused = false;
    log.handle("a", "Chrome", req());
    assert_eq!(log.rows.len(), 1);
    let rev = log.changes(0).revision;
    log.clear();
    log.handle(
        "a",
        "Chrome",
        Event::Error {
            id: "a".into(),
            at: 2,
            error: "lost".into(),
        },
    );
    assert!(log.changes(rev).reset);
    assert!(log.rows.is_empty());
}

#[test]
fn empty_and_missing_bodies_are_different() {
    let mut part = traffic::Message::default();
    assert!(part.bytes().is_err());
    part.body = Some(String::new());
    assert_eq!(part.bytes().unwrap(), b"");
    part.body = Some(STANDARD.encode([0, 255, 2]));
    assert!(part.text().is_none());
    assert_eq!(part.bytes().unwrap(), [0, 255, 2]);
}

fn capture(body: Option<String>) -> Traffic {
    let traffic = Traffic::default();
    let mut log = traffic.lock().unwrap();
    log.insert(Exchange {
        info: traffic::Summary {
            id: "original".into(),
            method: "POST".into(),
            url: "https://app.test/v1".into(),
            ..Default::default()
        },
        request: traffic::Message {
            body,
            ..Default::default()
        },
        ..Default::default()
    });
    log.finish("original", 1, Ok((200, Default::default())));
    drop(log);
    traffic
}

#[test]
fn credentials_require_same_origin_and_explicit_consent() {
    let traffic = capture(Some(String::new()));
    let mut d = draft(Some("original"), "https://app.test:443/other?a=1&a=2#omit");
    d.headers = [
        ("Cookie", "test=1"),
        ("Authorization", "Bearer example"),
        ("X-Api-Key", "private"),
        ("Origin", "https://app.test"),
        ("Connection", "X-Internal, Keep-Alive"),
        ("X-Internal", "private"),
        ("Content-Length", "999"),
        ("Proxy-Authorization", "never"),
        (":authority", "never"),
        ("X-Label", "a"),
        ("X-Label", "b"),
    ]
    .map(|(k, v)| (k.into(), v.into()))
    .to_vec();
    let preview =
        |d: &send::Draft| serde_json::to_value(send::preview(d, &traffic).unwrap()).unwrap();
    let stripped = preview(&d);
    assert_eq!(stripped["url"], "https://app.test/other?a=1&a=2");
    assert_eq!(
        stripped["headers"],
        json!([
            ["origin", "https://app.test"],
            ["x-label", "a"],
            ["x-label", "b"]
        ])
    );
    d.credentials = true;
    let same = preview(&d);
    assert_eq!(same["crossOrigin"], false);
    assert_eq!(same["headers"].as_array().unwrap().len(), 6);
    for changed in [
        "http://app.test",
        "https://app.test:8000",
        "https://other.test",
    ] {
        d.url = changed.into();
        let diff = preview(&d);
        assert_eq!(diff["crossOrigin"], true);
        assert_eq!(diff["headers"], json!([["x-label", "a"], ["x-label", "b"]]));
    }
}

#[test]
fn missing_original_invalid_urls_and_malformed_headers_cannot_be_sent() {
    let traffic = capture(None);
    let d = draft(Some("original"), "https://app.test/");
    assert!(send::preview(&d, &traffic).is_err());
    let mut d = draft(None, "");
    for url in [
        "file:///tmp/test",
        "https://secret@test.invalid",
        "missing-scheme",
    ] {
        d.url = url.into();
        assert!(send::preview(&d, &traffic).is_err());
    }
    d.url = "https://app.test/".into();
    d.headers.push(("X-Test".into(), "a\r\nOther: b".into()));
    assert!(send::preview(&d, &traffic).is_err());
    d.headers.clear();
    d.method = "CONNECT".into();
    assert!(send::preview(&d, &traffic).is_err());
}

#[test]
fn compressed_request_preserves_encoded_bytes_until_edited() {
    use flate2::{Compression, write::GzEncoder};
    use std::io::Write;
    let mut writer = GzEncoder::new(vec![], Compression::fast());
    writer.write_all("中文".as_bytes()).unwrap();
    let raw = writer.finish().unwrap();
    let mut part = traffic::Message {
        body: Some(STANDARD.encode(&raw)),
        ..Default::default()
    };
    part.headers
        .push(("Content-Encoding".into(), "gzip".into()));
    assert_eq!(part.text().as_deref(), Some("中文"));
    let traffic = capture(part.body);
    let mut d = draft(Some("original"), "https://app.test/");
    d.body = None;
    d.headers = part.headers;
    let original = serde_json::to_value(send::preview(&d, &traffic).unwrap()).unwrap();
    assert_eq!(original["headers"], json!([["content-encoding", "gzip"]]));
    assert_eq!(original["bytes"], raw.len());
    d.body = Some("改".into());
    let changed = serde_json::to_value(send::preview(&d, &traffic).unwrap()).unwrap();
    assert_eq!(changed["headers"], json!([]));
    assert_eq!(changed["bytes"], 3);
}

#[tokio::test]
async fn cross_origin_binary_replay_does_not_forward_secrets_or_follow_redirects() {
    use tokio::io::AsyncReadExt;
    let bytes =
        b"--aa\r\nContent-Disposition: form-data; name=\"bin\"\r\n\r\n\0\xff\x7f\r\n--aa--\r\n";
    let traffic = capture(Some(STANDARD.encode(bytes)));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut d = draft(
        Some("original"),
        &format!("http://{}/echo", listener.local_addr().unwrap()),
    );
    d.body = None;
    d.credentials = true;
    d.headers = vec![
        ("Authorization".into(), "Bearer private".into()),
        ("cookie".into(), "private".into()),
        (
            "Content-Type".into(),
            "multipart/form-data; boundary=aa".into(),
        ),
    ];
    let echo = async {
        let (stream, _) = listener.accept().await.unwrap();
        let mut buffered = BufReader::new(stream);
        let mut headers = String::new();
        while !headers.ends_with("\r\n\r\n") {
            assert!(buffered.read_line(&mut headers).await.unwrap() > 0);
        }
        let headers = headers.to_lowercase();
        assert!(!headers.contains("private"));
        assert!(headers.contains("multipart/form-data; boundary=aa"));
        assert!(headers.contains(&format!("content-length: {}", bytes.len())));
        let mut body = vec![0; bytes.len()];
        buffered.read_exact(&mut body).await.unwrap();
        assert_eq!(body, bytes);
        buffered.get_mut().write_all(b"HTTP/1.1 307 Temporary Redirect\r\nLocation: /again\r\nConnection: close\r\nContent-Length: 0\r\n\r\n").await.unwrap();
    };
    let sender = send::Sender::default();
    let (id, ()) = timeout(Duration::from_secs(5), async {
        tokio::join!(sender.send(d, &traffic), echo)
    })
    .await
    .unwrap();
    let result = traffic.lock().unwrap().get(&id.unwrap()).unwrap();
    assert_eq!(result.info.status, Some(307));
    assert_eq!(result.request.bytes().unwrap(), bytes);
}

#[tokio::test]
async fn manual_send_requires_confirmation_and_can_be_cancelled() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let traffic = Traffic::default();
    let sender = send::Sender::default();
    let d = draft(
        None,
        &format!("http://{}/slow", listener.local_addr().unwrap()),
    );
    let id = d.operation.clone();
    let mut unconfirmed = draft(None, &d.url);
    unconfirmed.confirmed = false;
    assert!(sender.send(unconfirmed, &traffic).await.is_err());
    assert!(traffic.lock().unwrap().rows.is_empty());
    let cancel = async {
        let (socket, _) = listener.accept().await.unwrap();
        sender.cancel(&id).unwrap();
        socket
    };
    let (result, _socket) = timeout(Duration::from_secs(5), async {
        tokio::join!(sender.send(d, &traffic), cancel)
    })
    .await
    .unwrap();
    let entry = traffic.lock().unwrap().get(&result.unwrap()).unwrap();
    assert_eq!(entry.info.source, "send");
    assert!(entry.info.error.as_deref().unwrap().contains("已取消"));
    assert!(sender.cancel(&id).is_err());
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "two isolated browsers and a local HTTPS upload origin"]
async fn multipart_uploads() {
    let dir = tempfile::tempdir().unwrap();
    let mut engine = Engine::for_test(dir.path());
    engine.automation = true;
    let core = Core::new(engine);
    let mut fixture = Command::new("node")
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/uploads.mjs"))
        .arg(dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut input = fixture.stdin.take().unwrap();
    let mut output = BufReader::new(fixture.stdout.take().unwrap()).lines();
    let port = output
        .next_line()
        .await
        .unwrap()
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let base = format!("http://127.0.0.1:{port}");
    for (browser, scope) in [
        (Browser::Chrome, "all"),
        (Browser::Edge, "all"),
        (Browser::Edge, "selected"),
    ] {
        let mut route = route::Route {
            upstream: Some(base.clone()),
            ..Default::default()
        };
        if scope == "all" {
            route.upload_all = true;
        } else {
            route.set_upload_hosts(&["upload.test".into()]).unwrap();
        }
        let id = core.start(browser, false, route).await.unwrap();
        let name = browser.name();
        timeout(Duration::from_secs(50), async {
            while !dir.path().join(name).exists() {
                if let Some(reason) = core
                    .active
                    .lock()
                    .unwrap()
                    .sessions
                    .iter()
                    .find_map(|s| s.error.clone())
                {
                    panic!("{reason}");
                }
                sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap();
        println!("{name} · {scope} · temporary HTTPS certificate verified");
        let session = serde_json::to_value(&core.active.lock().unwrap().sessions[0]).unwrap();
        assert_eq!(session["uploadAll"], scope == "all");
        assert_eq!(session["tls"], false);
        assert!(session.get("upstream").is_none());
        assert!(!core.engine.cert().exists(), "persistent CA was created");
        let profile = std::fs::read_to_string(dir.path().join(name)).unwrap();
        input
            .write_all(format!("{name} {scope}\n").as_bytes())
            .await
            .unwrap();
        let expected = timeout(Duration::from_secs(30), output.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .parse::<usize>()
            .unwrap();
        core.shutdown().await;
        assert!(
            !Path::new(&profile).exists(),
            "temporary profile was left behind"
        );
        std::fs::remove_file(dir.path().join(name)).unwrap();
        let entries: Vec<_> = core
            .traffic
            .lock()
            .unwrap()
            .rows
            .values()
            .filter(|(_, e)| e.info.session_id.as_ref() == Some(&id) && e.info.method == "POST")
            .filter(|(_, e)| {
                e.info.url.starts_with("https://upload.test/")
                    || e.info.url.starts_with("https://sub.upload.test/")
            })
            .map(|(_, e)| e.clone())
            .collect();
        assert_eq!(
            entries.len(),
            if browser == Browser::Chrome {
                4
            } else if scope == "all" {
                2
            } else {
                1
            }
        );
        for e in entries {
            assert_eq!(e.info.status, Some(201));
            if e.info.url.ends_with("/over") {
                assert!(
                    e.request.header("content-length").parse::<usize>().unwrap()
                        > traffic::MAX_BODY
                );
                assert!(e.request.body.is_none());
                assert!(!e.info.replayable);
                println!("Over-limit multipart forwarded, no partial replay");
                continue;
            }
            assert!(e.info.replayable);
            let fields = e.request.form_fields().await.expect("multipart form");
            assert_eq!(fields.len(), 3);
            assert_eq!(fields[0].name, "category");
            assert_eq!(fields[0].value.as_deref(), Some("中文"));
            assert_eq!(fields[1].filename.as_deref(), Some("导入表格.xlsx"));
            let file_len = if e.info.url.ends_with("/near") {
                traffic::MAX_BODY - 1024
            } else {
                256 * 1024 + 17
            };
            assert_eq!(fields[1].size, Some(file_len));
            assert_eq!(fields[2].name, "category");
            assert_eq!(fields[2].value.as_deref(), Some("第二项"));
            let raw = e.request.bytes().unwrap();
            if e.info.url == format!("https://upload.test/{name}-{scope}") {
                assert_eq!(raw.len(), expected);
            }
            let path = reqwest::Url::parse(&e.info.url).unwrap().path().to_string();
            let mut replay = draft(Some(&e.info.id), &format!("{base}{path}"));
            replay.headers = e.request.headers.clone();
            replay.body = None;
            let result = core.sender.send(replay, &core.traffic).await.unwrap();
            assert_eq!(
                core.traffic
                    .lock()
                    .unwrap()
                    .get(&result)
                    .unwrap()
                    .info
                    .status,
                Some(200)
            );
            println!(
                "{name} · {} multipart bytes, boundary and file verified by the local receiver",
                raw.len()
            );
        }
    }
    drop(input);
    assert!(
        timeout(Duration::from_secs(5), fixture.wait())
            .await
            .unwrap()
            .unwrap()
            .success()
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "HTTPS smoke test with a disposable browser and the public example.com page"]
async fn https_page_details() {
    let dir = tempfile::tempdir().unwrap();
    let mut engine = Engine::for_test(dir.path());
    engine.automation = true;
    let core = Core::new(engine);
    for browser in [Browser::Chrome, Browser::Edge] {
        let mut route = route::Route::current().await;
        route.upload_all = std::env::var_os("FLOWLENS_TEST_UPLOAD_ALL").is_some();
        let id = core.start(browser, false, route).await.unwrap();
        let marker = dir.path().join(browser.name());
        for _ in 0..550 {
            if marker.exists() {
                break;
            }
            {
                let active = core.active.lock().unwrap();
                if let Some(err) = active.sessions.iter().find_map(|s| s.error.as_ref()) {
                    panic!("{err}");
                }
            }
            sleep(Duration::from_millis(100)).await;
        }
        assert!(marker.exists(), "browser startup failed");
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/page-details.mjs");
        let status = Command::new("node")
            .arg(script)
            .arg(&marker)
            .kill_on_drop(true)
            .status()
            .await
            .unwrap();
        let mut record = None;
        for _ in 0..30 {
            {
                let log = core.traffic.lock().unwrap();
                record = log
                    .rows
                    .values()
                    .map(|(_, e)| e)
                    .find(|e| {
                        e.info.session_id.as_ref() == Some(&id)
                            && e.info.method == "GET"
                            && e.info.url == "https://example.com/"
                            && e.info.status == Some(200)
                            && e.info.duration.is_some()
                    })
                    .cloned();
            }
            if record.is_some() || !status.success() {
                break;
            }
            sleep(Duration::from_millis(50)).await;
        }
        core.shutdown().await;
        assert!(status.success(), "test page did not load");
        let tunnels = core
            .traffic
            .lock()
            .unwrap()
            .rows
            .values()
            .filter(|(_, e)| {
                e.info.session_id.as_ref() == Some(&id)
                    && e.info.method == "CONNECT"
                    && e.info.url.contains("example.com")
            })
            .count();
        println!(
            "{browser:?} · CONNECT {tunnels} · HTTPS GET details {}",
            u8::from(record.is_some())
        );
        let e = record.expect("Browser received HTTPS 200, ReqFox did not record the request");
        assert_eq!(tunnels, 0);
        assert!(!e.request.headers.is_empty());
        let response = e.response.as_ref().unwrap();
        assert!(!response.headers.is_empty());
        assert!(response.text().unwrap().contains("Example Domain"));
        assert!(e.info.replayable);
        // Exercise the real, independent replay client after the browser closes.
        let mut replay = draft(Some(&e.info.id), &e.info.url);
        replay.method = "GET".into();
        replay.body = None;
        replay.headers = e.request.headers.clone();
        let replay_id = core.sender.send(replay, &core.traffic).await.unwrap();
        let sent = core.traffic.lock().unwrap().get(&replay_id).unwrap();
        assert_eq!(sent.info.status, Some(200), "{:?}", sent.info.error);
        println!("{browser:?} · HTTPS replay returned 200");
    }
}
