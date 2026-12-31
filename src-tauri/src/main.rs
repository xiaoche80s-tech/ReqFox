#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod browser;
mod devtools;
mod library;
mod mcp;
mod route;
mod send;
mod traffic;
mod updates;

use browser::{Browser, Certificate, Engine};
use serde::Serialize;
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{Manager, State};
use tokio_util::sync::CancellationToken;
use traffic::{Exchange, Traffic};

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Session {
    browser: Browser,
    id: String,
    port: Option<u16>,
    tls: bool,
    #[serde(flatten)]
    route: route::Route,
    phase: &'static str,
    error: Option<String>,
    #[serde(skip)]
    stop: CancellationToken,
}

#[derive(Default)]
struct Active {
    sessions: Vec<Session>,
    share: Option<mcp::Share>,
}

struct Core {
    engine: Engine,
    installed: Vec<Browser>,
    ca: tokio::sync::Mutex<Option<Certificate>>,
    active: Mutex<Active>,
    traffic: Traffic,
    sender: send::Sender,
}

impl Core {
    fn new(engine: Engine) -> Arc<Self> {
        Arc::new(Core {
            installed: [Browser::Chrome, Browser::Edge]
                .into_iter()
                .filter(|b| b.executable().is_some())
                .collect(),
            engine,
            ca: Default::default(),
            active: Default::default(),
            traffic: Default::default(),
            sender: Default::default(),
        })
    }

    async fn certificate(&self, refresh: bool) -> Result<Certificate, String> {
        let mut cert = self.ca.lock().await;
        if refresh || cert.is_none() {
            *cert = Some(self.engine.check_cert().await?);
        }
        Ok(cert.clone().unwrap())
    }

    async fn start(
        self: &Arc<Self>,
        browser: Browser,
        tls: bool,
        route: route::Route,
    ) -> Result<String, String> {
        if !self.installed.contains(&browser) {
            return Err("浏览器未安装".into());
        }
        if tls && route.uploads() {
            return Err("临时上传抓包和钥匙串证书模式不能同时启用".into());
        }
        if !route.uploads() && !self.certificate(tls).await?.trusted && tls {
            return Err("未检测到受信任的 ReqFox CA，请核对证书或选择隧道模式".into());
        }
        let id = uuid::Uuid::new_v4().to_string();
        let session = Session {
            browser,
            id: id.clone(),
            port: None,
            tls,
            route,
            phase: "starting",
            error: None,
            stop: CancellationToken::new(),
        };
        {
            let mut active = self.active.lock().unwrap();
            if active
                .sessions
                .iter()
                .any(|s| s.browser == browser && s.phase != "error")
            {
                return Err("该浏览器已有调试会话".into());
            }
            active.sessions.retain(|s| s.browser != browser);
            active.sessions.push(session.clone());
        }
        let core = self.clone();
        let sid = id.clone();
        tokio::spawn(async move {
            let result = browser::run(&core.engine, &session, &core.traffic, |port| {
                let mut active = core.active.lock().unwrap();
                if let Some(s) = active
                    .sessions
                    .iter_mut()
                    .find(|s| s.id == sid && s.phase == "starting")
                {
                    s.port = Some(port);
                    s.phase = "connected";
                }
            })
            .await;
            let mut active = core.active.lock().unwrap();
            if active
                .share
                .as_ref()
                .is_some_and(|g| g.grant.session_id == sid)
            {
                active.share = None;
            }
            if let Err(error) = result {
                if let Some(s) = active.sessions.iter_mut().find(|s| s.id == sid) {
                    s.phase = "error";
                    s.port = None;
                    s.error = Some(error);
                }
            } else {
                active.sessions.retain(|s| s.id != sid);
            }
        });
        Ok(id)
    }

    fn stop(&self, id: &str) {
        let mut active = self.active.lock().unwrap();
        if active
            .share
            .as_ref()
            .is_some_and(|g| g.grant.session_id == id)
        {
            active.share = None;
        }
        if let Some(s) = active.sessions.iter_mut().find(|s| s.id == id) {
            if s.phase == "error" {
                active.sessions.retain(|s| s.id != id);
                return;
            }
            s.phase = "stopping";
            s.stop.cancel();
        }
    }

    fn share(&self, id: Option<String>, bodies: bool) -> Result<Option<mcp::Grant>, String> {
        let mut active = self.active.lock().unwrap();
        let Some(id) = id else {
            active.share = None;
            return Ok(None);
        };
        let browser = active
            .sessions
            .iter()
            .find(|s| s.id == id && s.phase == "connected")
            .ok_or("只能共享已连接的调试实例")?
            .browser;
        let share = mcp::Share::open(id, browser.name().to_owned(), bodies, self.traffic.clone())
            .map_err(|err| err.to_string())?;
        let grant = share.grant.clone();
        active.share = Some(share);
        Ok(Some(grant))
    }

    async fn shutdown(&self) {
        {
            let mut active = self.active.lock().unwrap();
            active.share = None;
            for s in &active.sessions {
                s.stop.cancel();
            }
        }
        for _ in 0..120 {
            if self
                .active
                .lock()
                .unwrap()
                .sessions
                .iter()
                .all(|s| s.phase == "error")
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

type AppState<'a> = State<'a, Arc<Core>>;

#[derive(Serialize)]
struct Snapshot {
    installed: Vec<Browser>,
    sessions: Vec<Session>,
    share: Option<mcp::Grant>,
    changes: traffic::Changes,
}

#[tauri::command]
fn snapshot(core: AppState<'_>, since: u64) -> Snapshot {
    let active = core.active.lock().unwrap();
    Snapshot {
        installed: core.installed.clone(),
        sessions: active.sessions.clone(),
        share: active.share.as_ref().map(|s| s.grant.clone()),
        changes: core.traffic.lock().unwrap().changes(since),
    }
}

#[tauri::command]
async fn certificate(core: AppState<'_>) -> Result<Certificate, String> {
    core.certificate(true).await
}

#[tauri::command]
fn show_certificate(core: AppState<'_>, keychain: bool) -> Result<(), String> {
    if !cfg!(target_os = "macos") {
        return Err("仅 macOS 支持钥匙串证书模式".into());
    }
    let mut cmd = std::process::Command::new("/usr/bin/open");
    if keychain {
        cmd.args(["-a", "Keychain Access"]);
    } else {
        cmd.arg("-R").arg(core.engine.cert());
    }
    if cmd.status().is_ok_and(|s| s.success()) {
        Ok(())
    } else {
        Err("无法打开证书位置".into())
    }
}

#[tauri::command]
async fn start_session(
    core: AppState<'_>,
    browser: Browser,
    tls: bool,
    upload_all: bool,
    upload_hosts: Vec<String>,
) -> Result<String, String> {
    let mut route = route::Route::current().await;
    if upload_all && !upload_hosts.is_empty() {
        return Err("请选择全部域名或指定域名".into());
    }
    route.set_upload_hosts(&upload_hosts)?;
    route.upload_all = upload_all;
    core.inner().start(browser, tls, route).await
}
#[tauri::command]
fn stop_session(core: AppState<'_>, id: String) {
    core.stop(&id)
}

#[tauri::command]
async fn set_share(
    core: AppState<'_>,
    id: Option<String>,
    bodies: bool,
) -> Result<Option<mcp::Grant>, String> {
    core.share(id, bodies)
}

#[tauri::command]
fn recording(core: AppState<'_>, paused: bool, clear: bool) {
    let mut log = core.traffic.lock().unwrap();
    log.paused = paused;
    if clear {
        log.clear();
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Detail {
    #[serde(flatten)]
    exchange: Arc<Exchange>,
    form: Option<Vec<traffic::FormField>>,
    request_text: Option<String>,
    response_text: Option<String>,
}

#[tauri::command]
async fn detail(core: AppState<'_>, id: String) -> Result<Detail, String> {
    let exchange = core.traffic.lock().unwrap().get(&id)?;
    Ok(describe(exchange).await)
}

async fn describe(exchange: Arc<Exchange>) -> Detail {
    Detail {
        form: exchange.request.form_fields().await,
        request_text: exchange.request.text(),
        response_text: exchange.response.as_ref().and_then(|r| r.text()),
        exchange,
    }
}

#[tauri::command]
async fn preview(core: AppState<'_>, draft: send::Draft) -> Result<send::Preview, String> {
    send::preview(&draft, &core.traffic)
}
#[tauri::command]
async fn send_request(core: AppState<'_>, draft: send::Draft) -> Result<String, String> {
    core.sender.send(draft, &core.traffic).await
}
#[tauri::command]
fn cancel_request(core: AppState<'_>, id: String) -> Result<(), String> {
    core.sender.cancel(&id)
}

#[tauri::command]
async fn library_command(
    library: State<'_, Arc<library::Library>>,
    core: AppState<'_>,
    db: String,
    payload: serde_json::Value,
) -> Result<serde_json::Value, String> {
    library
        .invoke(&db, payload, &core.traffic, &core.sender)
        .await
}

fn main() {
    let args: Vec<_> = std::env::args().collect();
    if args.get(1).is_some_and(|v| v == "--mcp") {
        if args.len() != 3 || mcp::bridge(&args[2]).is_err() {
            eprintln!("ReqFox MCP 共享未开启或已撤销。请从应用复制当前连接配置。");
            std::process::exit(1);
        }
        return;
    }
    tauri::Builder::default()
        .setup(|app| {
            let engine = Engine::new(
                app.path().app_local_data_dir()?.join("ca"),
                &app.path().resource_dir()?,
            )
            .map_err(std::io::Error::other)?;
            app.manage(Core::new(engine));
            app.manage(updates::Updates::new(
                app.path().app_local_data_dir()?.join("updates"),
            ));
            let library = Arc::new(library::Library::new(
                app.path().app_local_data_dir()?.join("library"),
            ));
            library.start();
            app.manage(library);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            snapshot,
            certificate,
            show_certificate,
            start_session,
            stop_session,
            set_share,
            recording,
            detail,
            preview,
            send_request,
            cancel_request,
            library_command,
            updates::update_status,
            updates::check_update,
            updates::download_update,
            updates::open_update
        ])
        .build(tauri::generate_context!())
        .expect("ReqFox 启动失败")
        .run(|handle, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                let core = handle.state::<Arc<Core>>();
                let library = handle.state::<Arc<library::Library>>();
                tauri::async_runtime::block_on(async {
                    tokio::join!(core.shutdown(), library.shutdown());
                });
            }
        });
}

#[cfg(test)]
mod tests;
