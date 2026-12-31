//! Network events from the two disposable Chromium instances only.
//! No TCP debugger, DevTools discovery or script injection.
use crate::traffic::{Event, Headers, MAX_BODY, Message, Traffic, now};
use base64::{Engine, engine::general_purpose::STANDARD};
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::{collections::HashMap, io};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    sync::oneshot,
};
use uuid::Uuid;

#[cfg(unix)]
type Pipe = (
    tokio::net::unix::OwnedReadHalf,
    tokio::net::unix::OwnedWriteHalf,
);

// Chromium reads NUL-separated JSON on fd 3 and writes replies on fd 4.
#[cfg(unix)]
pub fn spawn(mut cmd: Command, observe: bool) -> io::Result<(Child, Option<Pipe>)> {
    use std::os::{fd::AsRawFd, unix::net::UnixStream};
    if !observe {
        return Ok((cmd.spawn()?, None));
    }
    let (parent, child) = UnixStream::pair()?;
    parent.set_nonblocking(true)?;
    let pipe = tokio::net::UnixStream::from_std(parent)?.into_split();
    cmd.arg("--remote-debugging-pipe");
    // SAFETY: Only async-signal-safe dup2 is used between fork and exec.
    // Use the other slot first so both destinations lose FD_CLOEXEC.
    unsafe {
        cmd.pre_exec(move || {
            let fd = child.as_raw_fd();
            let (a, b) = if fd == 3 { (4, 3) } else { (3, 4) };
            if libc::dup2(fd, a) < 0 || libc::dup2(a, b) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok((cmd.spawn()?, Some(pipe)))
}

#[cfg(windows)]
type Pipe = (tokio::fs::File, tokio::fs::File);

// Browser and proxy spawns must not overlap while handles are inheritable.
#[cfg(windows)]
pub static SPAWN_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(windows)]
pub fn spawn(mut cmd: Command, observe: bool) -> io::Result<(Child, Option<Pipe>)> {
    use std::os::windows::io::{AsRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation};

    let _guard = SPAWN_LOCK.lock().unwrap();
    if !observe {
        return Ok((cmd.spawn()?, None));
    }
    let (child_read, output) = io::pipe()?;
    let (input, child_write) = io::pipe()?;
    let read = child_read.as_raw_handle();
    let write = child_write.as_raw_handle();
    for handle in [read, write] {
        // SAFETY: Both child ends stay alive until spawn returns, then close
        // before the lock is released. Parent handles are never inheritable.
        if unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
            return Err(io::Error::last_os_error());
        }
    }
    // Chromium expects decimal uint32 handles in browser read/write order.
    cmd.arg("--remote-debugging-pipe").arg(format!(
        "--remote-debugging-io-pipes={},{}",
        read as usize as u32, write as usize as u32
    ));
    let input = tokio::fs::File::from_std(OwnedHandle::from(input).into());
    let output = tokio::fs::File::from_std(OwnedHandle::from(output).into());
    Ok((cmd.spawn()?, Some((input, output))))
}

#[cfg(windows)]
pub fn owns_profile(profile: &std::path::Path, pid: u32) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowExW, GetWindowThreadProcessId, HWND_MESSAGE,
    };
    // Chromium's Windows ProcessSingleton names a message-only window after
    // its user data directory. Validate its process, as for Unix SingletonLock.
    let name: Vec<_> = profile.as_os_str().encode_wide().chain([0]).collect();
    let mut owner = 0;
    // SAFETY: Both strings are NUL-terminated and owner is a live DWORD.
    unsafe {
        let window = FindWindowExW(
            HWND_MESSAGE,
            std::ptr::null_mut(),
            windows_sys::w!("Chrome_MessageWindow"),
            name.as_ptr(),
        );
        !window.is_null() && GetWindowThreadProcessId(window, &mut owner) != 0 && owner == pid
    }
}

fn headers(value: &Value) -> Headers {
    value
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(key, v)| Some((key, v.as_str()?)))
        .flat_map(|(key, v)| {
            v.split('\n')
                .map(move |line| (key.clone(), line.to_owned()))
        })
        .collect()
}

fn merge_headers(current: &mut Headers, extra: Headers) {
    current.retain(|(field, _)| !extra.iter().any(|(k, _)| k.eq_ignore_ascii_case(field)));
    current.extend(extra);
}

fn request_body(req: &Value) -> Option<String> {
    // Entries preserve binary data. An entry without bytes may represent a file.
    if let Some(entries) = req["postDataEntries"].as_array().filter(|v| !v.is_empty()) {
        let mut raw = vec![];
        for entry in entries {
            let bytes = STANDARD.decode(entry["bytes"].as_str()?).ok()?;
            if raw.len() + bytes.len() > MAX_BODY {
                return None;
            }
            raw.extend_from_slice(&bytes);
        }
        Some(STANDARD.encode(raw))
    } else if let Some(text) = req["postData"].as_str() {
        (text.len() <= MAX_BODY).then(|| STANDARD.encode(text))
    } else if req["hasPostData"] == true {
        None
    } else {
        Some(String::new())
    }
}

fn decoded_length(body: &str) -> Option<usize> {
    let padding = body.len() - body.trim_end_matches('=').len();
    (body.len() / 4 * 3).checked_sub(padding)
}

fn encoded_body(result: &Value, key: &str) -> Option<String> {
    let body = result[key].as_str()?;
    if result["base64Encoded"] == true {
        (decoded_length(body)? <= MAX_BODY).then(|| body.to_owned())
    } else {
        (body.len() <= MAX_BODY).then(|| STANDARD.encode(body))
    }
}

// Some Chromium versions include an inline multipart string with the file bytes
// removed. Check the actual network length even when it arrives in ExtraInfo.
fn check_upload(request: &mut Message) -> bool {
    if !request
        .header("content-type")
        .split(';')
        .next()
        .is_some_and(|t| t.trim().eq_ignore_ascii_case("multipart/form-data"))
    {
        return false;
    }
    let length = request.header("content-length").parse::<usize>().ok();
    if let (Some(len), Some(body)) = (length, request.body.as_ref())
        && decoded_length(body) != Some(len)
    {
        request.form_preview = request.body.take();
    }
    request.body.is_none() && request.form_preview.is_none() && length.is_none_or(|n| n <= MAX_BODY)
}

// Leave proxied requests to mitmdump to avoid duplicate rows.
fn browser_url(url: &str, route: &crate::route::Route) -> bool {
    (url.starts_with("https://")
        && (!route.uploads() || reqwest::Url::parse(url).is_ok_and(|u| !route.captures_tls(&u))))
        || (url.starts_with("http://") && reqwest::Url::parse(url).is_ok_and(|u| route.direct(&u)))
}

fn response_head(response: &Value) -> Option<(u16, Message)> {
    let status = response["status"].as_f64()? as u16;
    let protocol = match response["protocol"].as_str().unwrap_or("") {
        "h2" => "HTTP/2".to_owned(),
        "h3" => "HTTP/3".to_owned(),
        other => other.to_ascii_uppercase(),
    };
    Some((
        status,
        Message {
            headers: headers(&response["headers"]),
            version: protocol,
            decoded: true,
            ..Default::default()
        },
    ))
}

enum Reply {
    Enable,
    FormPreview { target: String, id: String },
    Body { target: String, id: String, at: u64 },
}

struct Observer<'a> {
    sid: &'a str,
    route: &'a crate::route::Route,
    browser: &'a str,
    traffic: &'a Traffic,
    ready: Option<oneshot::Sender<()>>,
    next: u64,
    pending: HashMap<u64, Reply>,
    // CDP request ids are local to each attached target and reused on redirects.
    active: HashMap<(String, String), String>,
    // CDP is allowed to deliver the actual network headers before the URL.
    early: IndexMap<(String, String), Headers>,
}

fn auto_attach() -> Value {
    json!({"autoAttach":true,"flatten":true,"waitForDebuggerOnStart":true,
           "filter":[{"type":"page"},{"type":"iframe"},{"type":"worker"},
                     {"type":"shared_worker"},{"type":"service_worker"}]})
}

impl Observer<'_> {
    fn command(
        &mut self,
        target: &str,
        method: &str,
        params: Value,
        reply: Option<Reply>,
        out: &mut Vec<u8>,
    ) {
        self.next += 1;
        if let Some(reply) = reply {
            self.pending.insert(self.next, reply);
        }
        let mut msg = json!({"id":self.next,"method":method,"params":params});
        if !target.is_empty() {
            msg["sessionId"] = json!(target)
        }
        serde_json::to_writer(&mut *out, &msg).expect("valid DevTools request");
        out.push(0);
    }

    fn finish(&self, id: &str, at: u64, body: Option<String>) {
        let mut log = self.traffic.lock().unwrap();
        let Ok(row) = log.get(id) else { return };
        let result = match (row.info.status, row.response.as_ref()) {
            (Some(status), Some(head)) => Ok((
                status,
                Message {
                    body,
                    ..head.clone()
                },
            )),
            _ => Err("浏览器未提供响应".to_owned()),
        };
        drop(row);
        log.finish(id, at, result);
    }

    fn detach(&mut self, target: &str) {
        self.early.retain(|(session, _), _| session != target);
        let mut log = self.traffic.lock().unwrap();
        self.active.retain(|(session, _), id| {
            if session != target {
                return true;
            }
            log.finish(id, now(), Err("页面已关闭".to_owned()));
            false
        });
        drop(log);
        let unfinished: Vec<_> = self
            .pending
            .iter()
            .filter_map(|(key, reply)| match reply {
                Reply::Body { target: t, .. } | Reply::FormPreview { target: t, .. }
                    if t == target =>
                {
                    Some(*key)
                }
                _ => None,
            })
            .collect();
        for key in unfinished {
            if let Some(Reply::Body { id, at, .. }) = self.pending.remove(&key) {
                self.finish(&id, at, None)
            }
        }
    }

    fn handle(&mut self, msg: Value, out: &mut Vec<u8>) {
        if let Some(key) = msg["id"].as_u64() {
            match self.pending.remove(&key) {
                Some(Reply::Enable) if msg["error"].is_null() => {
                    if let Some(ready) = self.ready.take() {
                        let _ = ready.send(());
                    }
                }
                Some(Reply::Body { id, at, .. }) => {
                    self.finish(&id, at, encoded_body(&msg["result"], "body"))
                }
                Some(Reply::FormPreview { id, .. }) => {
                    if let Some(preview) = encoded_body(&msg["result"], "postData") {
                        self.traffic.lock().unwrap().update_existing(&id, |row| {
                            row.request.form_preview = Some(preview);
                        });
                    }
                }
                _ => {}
            }
            return;
        }
        let p = &msg["params"];
        let target = msg["sessionId"].as_str().unwrap_or("");
        let method = msg["method"].as_str().unwrap_or("");
        if method == "Target.attachedToTarget" {
            if let Some(child) = p["sessionId"].as_str() {
                let page = p["targetInfo"]["type"] == "page";
                self.command(
                    child,
                    "Network.enable",
                    json!({"maxTotalBufferSize":MAX_BODY*4,
                    "maxResourceBufferSize":MAX_BODY,"maxPostDataSize":MAX_BODY}),
                    page.then_some(Reply::Enable),
                    out,
                );
                if page || p["targetInfo"]["type"] == "iframe" {
                    self.command(child, "Target.setAutoAttach", auto_attach(), None, out);
                }
                self.command(
                    child,
                    "Runtime.runIfWaitingForDebugger",
                    json!({}),
                    None,
                    out,
                );
            }
            return;
        }
        if method == "Target.detachedFromTarget" {
            if let Some(child) = p["sessionId"].as_str() {
                self.detach(child)
            }
            return;
        }
        let Some(rid) = p["requestId"].as_str() else {
            return;
        };
        let key = (target.to_owned(), rid.to_owned());
        if matches!(method, "Network.loadingFinished" | "Network.loadingFailed") {
            self.early.swap_remove(&key);
        }
        match method {
            "Network.requestWillBeSent" => {
                if let Some(id) = self.active.remove(&key) {
                    let result = response_head(&p["redirectResponse"])
                        .ok_or_else(|| "浏览器重定向".to_owned());
                    self.traffic.lock().unwrap().finish(&id, now(), result);
                }
                let req = &p["request"];
                let early = self.early.swap_remove(&key);
                let url = req["url"].as_str().unwrap_or("");
                if !browser_url(url, self.route) {
                    return;
                }
                if self.traffic.lock().unwrap().paused {
                    return;
                }
                let id = Uuid::new_v4().to_string();
                let method = req["method"].as_str().unwrap_or("GET").to_owned();
                let mut request = Message {
                    headers: headers(&req["headers"]),
                    body: request_body(req),
                    ..Default::default()
                };
                if let Some(extra) = early {
                    merge_headers(&mut request.headers, extra)
                }
                if check_upload(&mut request) {
                    self.command(
                        target,
                        "Network.getRequestPostData",
                        json!({"requestId":rid}),
                        Some(Reply::FormPreview {
                            target: target.to_owned(),
                            id: id.clone(),
                        }),
                        out,
                    );
                }
                self.traffic.lock().unwrap().handle(
                    self.sid,
                    self.browser,
                    Event::Request {
                        id: id.clone(),
                        method,
                        url: url.to_owned(),
                        at: now(),
                        request,
                    },
                );
                self.active.insert(key, id);
            }
            "Network.requestWillBeSentExtraInfo" => {
                let extra = headers(&p["headers"]);
                if let Some(id) = self.active.get(&key) {
                    self.traffic.lock().unwrap().update_pending(id, |row| {
                        merge_headers(&mut row.request.headers, extra);
                        check_upload(&mut row.request);
                    });
                } else if !self.traffic.lock().unwrap().paused {
                    if self.early.len() >= 128 {
                        self.early.shift_remove_index(0);
                    }
                    self.early.insert(key, extra);
                }
            }
            "Network.responseReceived" => {
                if let (Some(id), Some((status, head))) =
                    (self.active.get(&key), response_head(&p["response"]))
                {
                    self.traffic.lock().unwrap().update_pending(id, |row| {
                        row.info.status = Some(status);
                        row.request.version = head.version.clone();
                        row.response = Some(head);
                    });
                }
            }
            "Network.loadingFinished" => {
                if let Some(id) = self.active.remove(&key) {
                    let at = now();
                    if self.traffic.lock().unwrap().get(&id).is_err() {
                        return;
                    }
                    if p["encodedBodyLength"]
                        .as_f64()
                        .is_some_and(|n| n > MAX_BODY as f64)
                    {
                        self.finish(&id, at, None);
                    } else {
                        self.command(
                            target,
                            "Network.getResponseBody",
                            json!({"requestId":rid}),
                            Some(Reply::Body {
                                target: target.to_owned(),
                                id,
                                at,
                            }),
                            out,
                        );
                    }
                }
            }
            "Network.loadingFailed" => {
                if let Some(id) = self.active.remove(&key) {
                    let error = p["errorText"].as_str().unwrap_or("请求失败");
                    self.traffic
                        .lock()
                        .unwrap()
                        .finish(&id, now(), Err(error.to_owned()));
                }
            }
            _ => {}
        }
    }
}

pub async fn observe(
    socket: Option<Pipe>,
    traffic: &Traffic,
    sid: &str,
    browser: &str,
    ready: oneshot::Sender<()>,
    route: &crate::route::Route,
) -> Result<(), String> {
    let Some((input, mut output)) = socket else {
        return std::future::pending().await;
    };
    let mut observer = Observer {
        sid,
        route,
        browser,
        traffic,
        ready: Some(ready),
        next: 0,
        pending: HashMap::new(),
        active: HashMap::new(),
        early: IndexMap::new(),
    };
    let mut reader = BufReader::new(input).split(0);
    let mut out = vec![];
    observer.command("", "Target.setAutoAttach", auto_attach(), None, &mut out);
    loop {
        if !out.is_empty() {
            output
                .write_all(&out)
                .await
                .map_err(|_| "无法连接独立浏览器调试通道")?;
            #[cfg(windows)]
            output
                .flush()
                .await
                .map_err(|_| "无法连接独立浏览器调试通道")?;
            out.clear();
        }
        let Some(bytes) = reader
            .next_segment()
            .await
            .map_err(|_| "浏览器调试通道读取失败")?
        else {
            return Ok(());
        };
        let msg = serde_json::from_slice(&bytes).map_err(|_| "无法读取浏览器网络事件")?;
        observer.handle(msg, &mut out);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inline_form_shorter_than_network_length_is_only_a_preview() {
        let mut message = Message {
            headers: vec![(
                "Content-Type".into(),
                "multipart/form-data; boundary=q".into(),
            )],
            body: Some(STANDARD.encode("test")),
            ..Default::default()
        };
        assert!(!check_upload(&mut message));
        assert_eq!(message.bytes().unwrap(), b"test");
        message.headers.push(("content-length".into(), "12".into()));
        assert!(!check_upload(&mut message));
        assert!(message.bytes().is_err());
        assert_eq!(message.form_preview, Some(STANDARD.encode("test")));
    }

    #[test]
    fn binary_and_incomplete_uploads_keep_distinct_replay_semantics() {
        let req = json!({"hasPostData":true,"postDataEntries":[{"bytes":"AA=="},{"bytes":"/w=="}]});
        assert_eq!(request_body(&req).as_deref(), Some("AP8="));
        assert_eq!(
            request_body(&json!({"hasPostData":true,"postDataEntries":[{}]})),
            None
        );
        assert_eq!(request_body(&json!({"hasPostData":true})), None);
        assert_eq!(request_body(&json!({})), Some(String::new()));
    }

    #[test]
    fn headers_match_their_own_tab_and_cleared_requests_stay_cleared() {
        let traffic = Traffic::default();
        let mut observer = Observer {
            sid: "id",
            browser: "Chrome",
            traffic: &traffic,
            route: &crate::route::Route::default(),
            ready: None,
            next: 0,
            pending: HashMap::new(),
            active: HashMap::new(),
            early: IndexMap::new(),
        };
        let mut out = vec![];
        let request = |target: &str| {
            json!({"sessionId":target,"method":"Network.requestWillBeSent",
            "params":{"requestId":"1","request":{"url":"https://example.test/start","method":"GET",
                "headers":{"Accept":"text/plain"}}}})
        };
        let extra = |target: &str| {
            json!({"sessionId":target,"method":"Network.requestWillBeSentExtraInfo",
            "params":{"requestId":"1","headers":{"accept":"application/json","x-target":target}}})
        };
        observer.handle(extra("a"), &mut out);
        observer.handle(request("b"), &mut out);
        observer.handle(extra("b"), &mut out);
        observer.handle(request("a"), &mut out);
        for tab in ["a", "b"] {
            let id = &observer.active[&(tab.into(), "1".into())];
            let row = traffic.lock().unwrap().get(id).unwrap();
            assert_eq!(row.request.headers.len(), 2);
            assert_eq!(row.request.header("x-target"), tab);
            assert_eq!(row.request.header("accept"), "application/json");
        }
        traffic.lock().unwrap().clear();
        observer.handle(
            json!({"sessionId":"b","method":"Network.responseReceived","params":{
            "requestId":"1","response":{"status":200,"headers":{},"protocol":"h2"}}}),
            &mut out,
        );
        observer.handle(
            json!({"sessionId":"b","method":"Network.loadingFinished","params":{"requestId":"1"}}),
            &mut out,
        );
        assert!(traffic.lock().unwrap().rows.is_empty());
        assert!(out.is_empty());
    }
}
