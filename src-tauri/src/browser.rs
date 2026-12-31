use crate::traffic::{Event, Traffic};
use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader, Lines},
    process::{Child, ChildStdout, Command},
    time::timeout,
};

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Browser {
    Chrome,
    Edge,
}

impl Browser {
    pub fn name(self) -> &'static str {
        match self {
            Self::Chrome => "Chrome",
            Self::Edge => "Edge",
        }
    }

    #[cfg(windows)]
    pub fn executable(self) -> Option<PathBuf> {
        let path = match self {
            Self::Chrome => "Google/Chrome/Application/chrome.exe",
            Self::Edge => "Microsoft/Edge/Application/msedge.exe",
        };
        ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
            .into_iter()
            .filter_map(env::var_os)
            .map(|root| PathBuf::from(root).join(path))
            .find(|p| p.is_file())
    }

    #[cfg(target_os = "linux")]
    pub fn executable(self) -> Option<PathBuf> {
        let paths = match self {
            Self::Chrome => [
                "/usr/bin/google-chrome-stable",
                "/usr/bin/google-chrome",
                "/opt/google/chrome/google-chrome",
            ],
            Self::Edge => [
                "/usr/bin/microsoft-edge-stable",
                "/usr/bin/microsoft-edge",
                "/opt/microsoft/msedge/microsoft-edge",
            ],
        };
        paths.into_iter().map(PathBuf::from).find(|p| p.is_file())
    }

    #[cfg(target_os = "macos")]
    pub fn executable(self) -> Option<PathBuf> {
        let brand = match self {
            Self::Chrome => "Google Chrome",
            Self::Edge => "Microsoft Edge",
        };
        let mut dirs = vec![PathBuf::from("/Applications")];
        if let Some(home) = env::var_os("HOME") {
            dirs.push(PathBuf::from(home).join("Applications"));
        }
        if let Ok(exe) = env::current_exe()
            && let Some(apps) = exe.ancestors().nth(4)
        {
            dirs.push(apps.to_owned());
        }
        #[cfg(debug_assertions)]
        dirs.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../build"));
        dirs.into_iter()
            .map(|dir| dir.join(format!("{brand}.app/Contents/MacOS/{brand}")))
            .find(|p| p.is_file())
            .or_else(|| self.registered_executable(brand))
    }

    #[cfg(target_os = "macos")]
    fn registered_executable(self, brand: &str) -> Option<PathBuf> {
        use objc2_app_kit::NSWorkspace;
        use objc2_foundation::NSString;

        // A browser left outside Applications may be registered under any path.
        // Check its publisher before passing it the debug session.
        let (id, team) = match self {
            Self::Chrome => ("com.google.Chrome", "EQHXZ8M8AV"),
            Self::Edge => ("com.microsoft.edgemac", "UBF8T346G9"),
        };
        let path = NSWorkspace::sharedWorkspace()
            .URLForApplicationWithBundleIdentifier(&NSString::from_str(id))?
            .to_file_path()?
            .join("Contents/MacOS")
            .join(brand);
        let requirement = format!(
            r#"-R=anchor apple generic and identifier "{id}" and certificate leaf[subject.OU] = "{team}""#
        );
        std::process::Command::new("/usr/bin/codesign")
            .args(["--verify", &requirement])
            .arg(&path)
            .output()
            .ok()?
            .status
            .success()
            .then_some(path)
    }

    const POLICIES: [&'static str; 4] =
        ["ProxySettings", "ProxyMode", "ProxyServer", "UserDataDir"];

    #[cfg(windows)]
    fn policy_check(self) -> Result<(), String> {
        use winreg::{
            RegKey,
            enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE},
        };
        let path = match self {
            Self::Chrome => r"SOFTWARE\Policies\Google\Chrome",
            Self::Edge => r"SOFTWARE\Policies\Microsoft\Edge",
        };
        for root in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
            if let Ok(policy) = RegKey::predef(root).open_subkey(path) {
                for key in Self::POLICIES {
                    if policy.get_raw_value(key).is_ok() || policy.open_subkey(key).is_ok() {
                        return Err(format!("检测到受管策略 {key}，未启动调试实例"));
                    }
                }
            }
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    fn policy_check(self) -> Result<(), String> {
        let dir = match self {
            Self::Chrome => "/etc/opt/chrome/policies/managed",
            Self::Edge => "/etc/opt/edge/policies/managed",
        };
        for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|ext| ext == "json") {
                let policy = fs::read_to_string(path).map_err(|_| "无法读取浏览器管理策略")?;
                for key in Self::POLICIES {
                    if policy.contains(&format!(r#""{key}""#)) {
                        return Err(format!("检测到受管策略 {key}，未启动调试实例"));
                    }
                }
            }
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    fn policy_check(self) -> Result<(), String> {
        let domain = match self {
            Self::Chrome => "com.google.Chrome",
            Self::Edge => "com.microsoft.Edge",
        };
        let managed = Path::new("/Library/Managed Preferences");
        let user = env::var("USER").unwrap_or_default();
        for dir in [managed.to_owned(), managed.join(user)] {
            let path = dir.join(format!("{domain}.plist"));
            if !path.is_file() {
                continue;
            }
            for key in Self::POLICIES {
                if std::process::Command::new("/usr/bin/plutil")
                    .args(["-extract", key, "xml1", "-o", "-"])
                    .arg(&path)
                    .output()
                    .is_ok_and(|out| out.status.success())
                {
                    return Err(format!("检测到受管策略 {key}，未启动调试实例"));
                }
            }
        }
        Ok(())
    }
}

#[derive(Clone)]
pub struct Engine {
    pub dir: PathBuf,
    program: PathBuf,
    script: PathBuf,
    #[cfg(test)]
    pub automation: bool,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Certificate {
    pub fingerprint: String,
    #[serde(default)]
    pub trusted: bool,
}

impl Engine {
    #[cfg(test)]
    pub fn for_test(dir: &Path) -> Self {
        // Cargo test binaries can be nested under build/<crate>/<hash>/out.
        let resources = Path::new(env!("OUT_DIR"))
            .ancestors()
            .find(|path| path.ends_with("build"))
            .unwrap()
            .parent()
            .unwrap();
        Self::new(dir.to_owned(), resources).unwrap()
    }

    pub fn new(dir: PathBuf, resources: &Path) -> Result<Self, String> {
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
        let script = resources.join("capture.py");
        #[cfg(target_os = "macos")]
        let program = if cfg!(any(debug_assertions, test)) {
            Path::new(env!("CARGO_MANIFEST_DIR")).join("binaries")
        } else {
            resources.join("../Helpers")
        }
        .join("mitmproxy.app/Contents/MacOS/mitmdump");
        #[cfg(not(target_os = "macos"))]
        let program = if cfg!(test) {
            resources.to_owned()
        } else {
            tauri::utils::platform::external_bin_dir().map_err(|e| e.to_string())?
        }
        .join(format!("flowlens-mitmdump{}", env::consts::EXE_SUFFIX));
        if !program.is_file() || !script.is_file() {
            return Err("未找到代理引擎，请运行 npm run prepare:proxy".into());
        }
        Ok(Self {
            dir,
            program,
            script,
            #[cfg(test)]
            automation: false,
        })
    }

    pub fn cert(&self) -> PathBuf {
        self.dir.join("mitmproxy-ca-cert.pem")
    }

    fn command(&self, dir: &Path) -> Command {
        let mut cmd = Command::new(&self.program);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        cmd.kill_on_drop(true)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .env_remove("SSLKEYLOGFILE")
            .env_remove("MITMPROXY_SSLKEYLOGFILE")
            .env_remove("FLOWLENS_PROBE")
            .env_remove("FLOWLENS_TLS")
            .env_remove("FLOWLENS_SESSION_CA")
            .args(["-q", "--set"])
            .arg(format!("confdir={}", dir.display()))
            .args(["--set", "flow_detail=0", "-s"])
            .arg(&self.script);
        cmd
    }

    pub async fn check_cert(&self) -> Result<Certificate, String> {
        let output = {
            #[cfg(windows)]
            let _guard = crate::devtools::SPAWN_LOCK.lock().unwrap();
            self.command(&self.dir)
                .args(["--set", "server=false"])
                .output()
        };
        let out = timeout(Duration::from_secs(15), output)
            .await
            .map_err(|_| "初始化证书超时")?
            .map_err(|e| e.to_string())?;
        let mut cert: Certificate = String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|s| s.strip_prefix("FL:"))
            .find_map(|s| serde_json::from_str(s).ok())
            .ok_or("无法读取本地 CA，请检查代理程序和数据目录")?;
        cert.trusted = cfg!(target_os = "macos")
            && Command::new("/usr/bin/security")
                .args(["verify-cert", "-L", "-p", "basic", "-c"])
                .arg(self.cert())
                .output()
                .await
                .is_ok_and(|out| out.status.success());
        Ok(cert)
    }

    fn launch(
        &self,
        id: &str,
        tls: bool,
        route: &crate::route::Route,
        dir: &Path,
    ) -> Result<Child, String> {
        let mode = match &route.upstream {
            Some(url) => format!("upstream:{url}@127.0.0.1:0"),
            None => "regular@127.0.0.1:0".to_string(),
        };
        let mut cmd = self.command(dir);
        cmd.stdin(Stdio::piped())
            .env("FLOWLENS_PROBE", id)
            .env("FLOWLENS_TLS", if tls { "1" } else { "0" })
            .args([
                "--mode",
                &mode,
                "--set",
                "connection_strategy=lazy",
                "--set",
                "upstream_cert=false",
                "--set",
                "stream_large_bodies=8m",
            ]);
        if route.uploads() {
            cmd.env(
                "FLOWLENS_SESSION_CA",
                if route.upload_all { "all" } else { "selected" },
            );
            if !route.upload_all {
                cmd.args(["--allow-hosts", r"^probe\.invalid:443$"]);
                for host in &route.upload_hosts {
                    cmd.arg("--allow-hosts")
                        .arg(format!(r"^{}:[0-9]+$", host.replace('.', r"\.")));
                }
            }
        } else if !tls {
            cmd.args(["--ignore-hosts", ".*"]);
        }
        #[cfg(test)]
        if self.automation && self.dir.join("fixture-ca.pem").is_file() {
            cmd.arg("--set").arg(format!(
                "ssl_verify_upstream_trusted_ca={}",
                self.dir.join("fixture-ca.pem").display()
            ));
        }
        #[cfg(windows)]
        let _guard = crate::devtools::SPAWN_LOCK.lock().unwrap();
        cmd.spawn().map_err(|e| format!("启动代理失败 · {e}"))
    }
}

pub async fn next_event(lines: &mut Lines<BufReader<ChildStdout>>) -> Result<Event, String> {
    while let Some(line) = lines.next_line().await.map_err(|e| e.to_string())? {
        if let Some(json) = line.strip_prefix("FL:") {
            return serde_json::from_str(json).map_err(|_| "无法读取代理事件".into());
        }
    }
    Err("代理进程已退出，请重新启动会话".into())
}

#[tokio::test]
async fn bundled_proxy_starts_and_exits_on_parent_eof() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::for_test(dir.path());
    let mut proxy = engine
        .launch("test", false, &crate::route::Route::default(), &engine.dir)
        .unwrap();
    let mut lines = BufReader::new(proxy.stdout.take().unwrap()).lines();
    let event = timeout(Duration::from_secs(15), next_event(&mut lines))
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(event, Event::Ready { port, .. } if port > 0));
    drop(proxy.stdin.take());
    let status = timeout(Duration::from_secs(8), proxy.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(status.success());
}

async fn terminate(child: &mut Child) {
    if child.try_wait().ok().flatten().is_some() {
        return;
    }
    #[cfg(windows)]
    let _ = child.kill().await;
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        // Signal only the direct child whose handle has not been reaped.
        unsafe {
            libc::kill(pid as i32, libc::SIGTERM);
        }
        if timeout(Duration::from_secs(3), child.wait()).await.is_err() {
            let _ = child.kill().await;
        }
    }
}

fn private_dir(prefix: &str) -> std::io::Result<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    builder.permissions(fs::Permissions::from_mode(0o700));
    builder.prefix(prefix).tempdir()
}

pub async fn run(
    engine: &Engine,
    session: &crate::Session,
    traffic: &Traffic,
    ready: impl FnOnce(u16),
) -> Result<(), String> {
    let browser = session.browser;
    let id = session.id.as_str();
    let route = &session.route;
    let stop = &session.stop;
    let tls = session.tls || route.uploads();
    browser.policy_check()?;
    let binary = browser.executable().ok_or("找不到选定的浏览器")?;
    let profile = private_dir("flowlens-profile-").map_err(|e| e.to_string())?;
    // A fresh issuer per debug instance. Its key never enters the system keychain.
    let ca = route
        .uploads()
        .then(|| private_dir("flowlens-ca-"))
        .transpose()
        .map_err(|e| e.to_string())?;
    let dir = ca.as_ref().map_or(engine.dir.as_path(), |d| d.path());
    let mut proxy = engine.launch(id, tls, route, dir)?;
    let mut lines = BufReader::new(proxy.stdout.take().unwrap()).lines();
    let (port, spki) = tokio::select! {
        _=stop.cancelled()=>return Ok(()),
        event=timeout(Duration::from_secs(15),next_event(&mut lines))=>match event.map_err(|_|"本地代理启动超时")??{
            Event::Ready{port,spki} if port>0=>(port,spki),
            _=>return Err("代理没有绑定正确的本机端口".into()),
        }
    };
    let scheme = if tls { "https" } else { "http" };
    let mut cmd = Command::new(binary);
    if route.uploads() {
        let pin = spki
            .filter(|s| {
                s.len() == 44
                    && s.ends_with('=')
                    && s[..43]
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
            })
            .ok_or("无法验证本次调试代理的公钥")?;
        cmd.arg(format!("--ignore-certificate-errors-spki-list={pin}"));
    }
    if !route.exceptions.is_empty() {
        cmd.arg(format!(
            "--proxy-bypass-list={}",
            route.exceptions.join(";")
        ));
    }
    cmd.arg(format!("--user-data-dir={}", profile.path().display()))
        .arg(format!("--proxy-server=http://127.0.0.1:{port}"))
        .args([
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-sync",
            "--disable-background-networking",
        ]);
    #[cfg(test)]
    if engine.automation {
        cmd.args([
            "--headless=new",
            "--disable-component-update",
            "--remote-debugging-port=0",
        ]);
    }
    cmd.arg(format!("{scheme}://probe.invalid/{id}"));
    cmd.kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let (mut child, socket) =
        crate::devtools::spawn(cmd, !session.tls).map_err(|e| format!("启动浏览器失败 · {e}"))?;
    let pid = child.id().unwrap();
    let (started, mut listening) = tokio::sync::oneshot::channel();
    let events = crate::devtools::observe(socket, traffic, id, browser.name(), started, route);
    tokio::pin!(events);
    let mut network_ready = session.tls;
    let mut probe_seen = false;
    let mut ready = Some(ready);
    let probe_timeout = tokio::time::sleep(Duration::from_secs(40));
    tokio::pin!(probe_timeout);
    let result = loop {
        tokio::select! {
            _=stop.cancelled()=>break Ok(()),
            result=&mut events=>{
                if ready.is_some(){break Err("无法读取调试窗口的网络事件，请检查浏览器调试策略".into())}
                break result;
            }
            result=&mut listening, if !network_ready=>{
                if result.is_err(){break Err("浏览器调试通道已关闭".into())}
                network_ready=true;
            }
            _=&mut probe_timeout, if ready.is_some()=>break Err(if route.uploads() {
                "临时证书或调试通道未通过验证，请检查浏览器策略或切回普通模式".into()
            }else if tls {
                "HTTPS 探测超时，请检查证书信任或关闭解密后重试".into()
            }else if !network_ready{"无法读取页面请求，请检查浏览器是否允许开发者工具和远程调试".into()}
            else{"浏览器未通过代理探测，请检查浏览器策略".into()}),
            _=child.wait()=>break if ready.is_some(){Err("未能启动独立浏览器，请检查策略与配置目录".into())}else{Ok(())},
            event=next_event(&mut lines)=>match event {
                Err(err)=>break Err(err),
                Ok(Event::Probe)=>probe_seen=true,
                // The browser reports individual HTTPS exchanges within the tunnel.
                Ok(Event::Tunnel{..}) if !tls=>{}
                Ok(event) if ready.is_none()=>traffic.lock().unwrap().handle(id,browser.name(),event),
                Ok(_)=>{}
            }
        }
        if probe_seen
            && network_ready
            && let Some(connected) = ready.take()
        {
            #[cfg(unix)]
            let owns_profile = fs::read_link(profile.path().join("SingletonLock"))
                .is_ok_and(|lock| lock.to_string_lossy().ends_with(&format!("-{pid}")));
            #[cfg(windows)]
            let owns_profile = crate::devtools::owns_profile(profile.path(), pid);
            if !owns_profile {
                break Err("无法确认调试窗口的临时配置目录归属".into());
            }
            #[cfg(test)]
            if engine.automation {
                fs::write(
                    engine.dir.join(browser.name()),
                    profile.path().as_os_str().as_encoded_bytes(),
                )
                .unwrap();
            }
            connected(port);
        }
    };
    terminate(&mut child).await;
    drop(proxy.stdin.take());
    if timeout(Duration::from_secs(2), proxy.wait()).await.is_err() {
        let _ = proxy.kill().await;
    }
    traffic.lock().unwrap().disconnect(id);
    result
}
