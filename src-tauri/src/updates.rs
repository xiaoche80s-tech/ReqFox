use reqwest::{Client, Response};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{State, ipc::Channel};
use tempfile::NamedTempFile;
use tokio::sync::Mutex;

const CURRENT: &str = env!("CARGO_PKG_VERSION");
const LATEST: &str = "https://api.github.com/repos/xiaoche80s-tech/ReqFox/releases/latest";
const RELEASES: &str = "https://github.com/xiaoche80s-tech/ReqFox/releases/download";
const NOT_READY: &str = "新版本的安装包或校验信息尚未就绪，请稍后再试";
const BROKEN: &str = "安装包已丢失或损坏，请重新下载";

pub struct Updates {
    dir: PathBuf,
    // A single operation at a time. The WebView can select a version, never a URL or path.
    selected: Mutex<Option<Package>>,
}

impl Updates {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            selected: Mutex::new(None),
        }
    }

    fn cached(&self) -> Option<Package> {
        let data = fs::read(self.dir.join("pending.json")).ok()?;
        let package: Package = serde_json::from_slice(&data).ok()?;
        (newer(package.version()) && valid_hash(&package.sha256)).then_some(package)
    }
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    body: Option<String>,
    draft: bool,
    prerelease: bool,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    state: String,
    size: u64,
    digest: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Package {
    tag: String,
    notes: String,
    size: u64,
    sha256: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    version: String,
    notes: String,
    size: u64,
    file_name: String,
    ready: bool,
}

#[derive(Serialize)]
pub struct Status {
    current: &'static str,
    update: Option<Update>,
}

fn version(value: &str) -> Option<[u64; 3]> {
    let mut parts = value.split('.');
    let mut result = [0; 3];
    for n in &mut result {
        let part = parts.next()?;
        *n = part.parse().ok()?;
        if part != n.to_string() {
            return None;
        }
    }
    parts.next().is_none().then_some(result)
}

fn newer(value: &str) -> bool {
    version(value).is_some_and(|v| v > version(CURRENT).expect("invalid application version"))
}

fn suffix(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("macos", "aarch64") => Some("macOS-arm64.zip"),
        ("windows", "x86_64") => Some("x64-setup.exe"),
        ("linux", "x86_64") => Some("amd64.deb"),
        ("linux", "aarch64") => Some("arm64.deb"),
        _ => None,
    }
}

fn filename(version: &str) -> Result<String, String> {
    use std::env::consts::{ARCH, OS};
    let suffix = suffix(OS, ARCH).ok_or("当前平台尚无可用的安装包")?;
    Ok(format!("ReqFox_{version}_{suffix}"))
}

fn valid_hash(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit())
}

fn sha256(hasher: Sha256) -> String {
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

impl Package {
    fn version(&self) -> &str {
        self.tag.strip_prefix('v').unwrap_or(&self.tag)
    }

    fn view(&self, ready: bool) -> Result<Update, String> {
        Ok(Update {
            version: self.version().to_owned(),
            file_name: filename(self.version())?,
            notes: self.notes.clone(),
            size: self.size,
            ready,
        })
    }

    // Revalidate the file after a restart and immediately before handing it to the OS.
    async fn verified_path(&self, dir: &Path) -> Result<PathBuf, String> {
        let path = dir.join(filename(self.version())?);
        let expected = self.sha256.clone();
        let size = self.size;
        tokio::task::spawn_blocking(move || {
            let stat = path.symlink_metadata().ok()?;
            if !stat.is_file() || stat.len() != size || size == 0 {
                return None;
            }
            let mut file = fs::File::open(&path).ok()?;
            let mut hash = Sha256::new();
            let mut buf = [0; 65536];
            loop {
                let n = file.read(&mut buf).ok()?;
                if n == 0 {
                    break;
                }
                hash.update(&buf[..n]);
            }
            (sha256(hash) == expected).then_some(path)
        })
        .await
        .ok()
        .flatten()
        .ok_or_else(|| BROKEN.into())
    }
}

fn client() -> Result<Client, String> {
    Client::builder()
        .user_agent(concat!("ReqFox/", env!("CARGO_PKG_VERSION")))
        .https_only(true)
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            let url = attempt.url();
            if attempt.previous().len() < 5
                && url.scheme() == "https"
                && matches!(
                    url.host_str(),
                    Some(
                        "github.com"
                            | "api.github.com"
                            | "release-assets.githubusercontent.com"
                            | "objects.githubusercontent.com"
                            | "github-releases.githubusercontent.com"
                    )
                )
            {
                attempt.follow()
            } else {
                attempt.error("unexpected release redirect")
            }
        }))
        .build()
        .map_err(|_| "无法初始化更新服务".into())
}

async fn metadata(client: &Client, url: &str) -> Result<Vec<u8>, String> {
    let mut response = client
        .get(url)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|_| "无法连接 GitHub，请检查网络后重试")?;
    if !response.status().is_success() {
        return Err(format!("GitHub 更新信息暂不可用（{}）", response.status()));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "读取更新信息失败")? {
        if bytes.len() + chunk.len() > 1024 * 1024 {
            return Err("更新信息过大".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn checksum(text: &str, name: &str) -> Option<String> {
    text.lines().find_map(|line| {
        let (hash, file) = line.split_once("  ")?;
        (file == name && valid_hash(hash)).then(|| hash.to_ascii_lowercase())
    })
}

impl Release {
    async fn package(self, client: &Client) -> Result<Option<Package>, String> {
        let version = self.tag_name.strip_prefix('v').unwrap_or(&self.tag_name);
        if self.draft || self.prerelease || !newer(version) {
            return Ok(None);
        }
        let name = filename(version)?;
        let asset = |file: &str| {
            self.assets
                .iter()
                .find(|a| a.name == file && a.state == "uploaded" && a.size > 0)
        };
        let installer = asset(&name).ok_or(NOT_READY)?;
        let sha256 = match &installer.digest {
            Some(digest) => digest
                .strip_prefix("sha256:")
                .filter(|v| valid_hash(v))
                .ok_or(NOT_READY)?
                .to_ascii_lowercase(),
            None => {
                asset("SHA256SUMS.txt").ok_or(NOT_READY)?;
                let url = format!("{RELEASES}/{}/SHA256SUMS.txt", self.tag_name);
                let bytes = metadata(client, &url).await?;
                checksum(std::str::from_utf8(&bytes).map_err(|_| NOT_READY)?, &name)
                    .ok_or(NOT_READY)?
            }
        };
        Ok(Some(Package {
            tag: self.tag_name,
            notes: self.body.unwrap_or_default(),
            size: installer.size,
            sha256,
        }))
    }
}

#[tauri::command]
pub async fn update_status(updates: State<'_, Updates>) -> Result<Status, String> {
    let mut selected = updates.selected.lock().await;
    let update = if let Some(package) = updates.cached() {
        let ready = package.verified_path(&updates.dir).await.is_ok();
        let view = package.view(ready)?;
        *selected = Some(package);
        Some(view)
    } else {
        None
    };
    Ok(Status {
        current: CURRENT,
        update,
    })
}

#[tauri::command]
pub async fn check_update(updates: State<'_, Updates>) -> Result<Status, String> {
    let mut selected = updates.selected.lock().await;
    let client = client()?;
    let release: Release = serde_json::from_slice(&metadata(&client, LATEST).await?)
        .map_err(|_| "无法解析 GitHub 版本信息")?;
    let package = release.package(&client).await?;
    let update = match &package {
        Some(p) => Some(p.view(p.verified_path(&updates.dir).await.is_ok())?),
        None => None,
    };
    *selected = package;
    Ok(Status {
        current: CURRENT,
        update,
    })
}

fn disk_error(err: std::io::Error) -> String {
    format!("无法保存更新文件：{err}")
}

async fn save_download(
    dir: &Path,
    package: &Package,
    mut response: Response,
    progress: impl Fn(u64),
) -> Result<(), String> {
    let name = filename(package.version())?;
    if response.status() != 200
        || response
            .content_length()
            .is_some_and(|len| len != package.size)
    {
        return Err("获取安装包失败，请稍后重试".into());
    }
    fs::create_dir_all(dir).map_err(disk_error)?;
    let mut file = NamedTempFile::new_in(dir).map_err(disk_error)?;
    let mut hasher = Sha256::new();
    let mut written = 0;
    let mut reported = 0;
    while let Some(chunk) = response.chunk().await.map_err(|_| "下载中断，请重新下载")? {
        written += chunk.len() as u64;
        if written > package.size {
            return Err(BROKEN.into());
        }
        file.write_all(&chunk).map_err(disk_error)?;
        hasher.update(&chunk);
        if written == package.size || written - reported >= 256 * 1024 {
            progress(written);
            reported = written;
        }
    }
    if written != package.size || sha256(hasher) != package.sha256 {
        return Err("安装包校验失败，请重新下载".into());
    }
    let mut manifest = NamedTempFile::new_in(dir).map_err(disk_error)?;
    serde_json::to_writer(&mut manifest, package).map_err(|_| "无法记录安装包信息")?;
    file.persist(dir.join(name))
        .map_err(|e| disk_error(e.error))?;
    manifest
        .persist(dir.join("pending.json"))
        .map_err(|e| disk_error(e.error))?;
    Ok(())
}

#[tauri::command]
pub async fn download_update(
    updates: State<'_, Updates>,
    version: String,
    on_progress: Channel<u64>,
) -> Result<Update, String> {
    let selected = updates.selected.lock().await;
    let package = selected
        .as_ref()
        .filter(|p| p.version() == version)
        .ok_or("版本已变化，请重新检查更新")?;
    let name = filename(&version)?;
    let url = format!("{RELEASES}/{}/{name}", package.tag);
    let response = client()?
        .get(url)
        .send()
        .await
        .map_err(|_| "无法下载更新，请检查网络后重试")?;
    save_download(&updates.dir, package, response, |bytes| {
        let _ = on_progress.send(bytes);
    })
    .await?;
    package.view(true)
}

#[tauri::command]
pub async fn open_update(
    updates: State<'_, Updates>,
    version: String,
    reveal: bool,
) -> Result<(), String> {
    let selected = updates.selected.lock().await;
    let package = selected
        .as_ref()
        .filter(|p| p.version() == version)
        .ok_or(BROKEN)?;
    let path = package.verified_path(&updates.dir).await?;
    let target = if reveal { &updates.dir } else { &path };
    if open_file(target).await {
        Ok(())
    } else if reveal {
        Err("无法打开安装包所在目录".into())
    } else {
        Err("系统无法打开安装包，请在文件所在目录手动安装".into())
    }
}

#[cfg(windows)]
async fn open_file(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

    let file: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    // Use the shell's default action for this verified file, without command-line parsing.
    let result = unsafe {
        ShellExecuteW(
            null_mut(),
            null(),
            file.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    result as isize > 32
}

#[cfg(not(windows))]
async fn open_file(path: &Path) -> bool {
    #[cfg(target_os = "macos")]
    let mut cmd = tokio::process::Command::new("/usr/bin/open");
    #[cfg(target_os = "linux")]
    let mut cmd = tokio::process::Command::new("xdg-open");
    let Ok(mut child) = cmd.arg(path).spawn() else {
        return false;
    };
    // Some desktops keep xdg-open alive for the lifetime of the package manager.
    match tokio::time::timeout(Duration::from_secs(3), child.wait()).await {
        Ok(status) => status.is_ok_and(|s| s.success()),
        Err(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ABC: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    fn next_version() -> String {
        let [major, minor, patch] = version(CURRENT).unwrap();
        format!("{major}.{minor}.{}", patch + 1)
    }

    fn release() -> Release {
        let next = next_version();
        Release {
            tag_name: format!("v{next}"),
            body: Some("更新说明".into()),
            draft: false,
            prerelease: false,
            assets: vec![Asset {
                name: filename(&next).unwrap(),
                state: "uploaded".into(),
                size: 3,
                digest: Some(format!("sha256:{ABC}")),
            }],
        }
    }

    #[test]
    fn selects_exact_platform_and_compares_numbers() {
        assert_eq!(suffix("macos", "aarch64"), Some("macOS-arm64.zip"));
        assert_eq!(suffix("windows", "x86_64"), Some("x64-setup.exe"));
        assert_eq!(suffix("linux", "x86_64"), Some("amd64.deb"));
        assert_eq!(suffix("linux", "aarch64"), Some("arm64.deb"));
        assert_eq!(suffix("macos", "x86_64"), None);
        assert!(version("0.1.10") > version("0.1.9"));
        assert!(version("1.0.0") > version("0.99.99"));
        for bad in [
            "",
            "1.0",
            "1.2.3.4",
            "3.0.0-beta",
            "01.0.1",
            "../3.4.5",
            "+2.0.0",
        ] {
            assert_eq!(version(bad), None);
        }
        let list = format!("{ABC}  another.deb\n{ABC}  app.deb\n");
        assert_eq!(checksum(&list, "app.deb").as_deref(), Some(ABC));
        assert_eq!(checksum(&list, "other.deb"), None);
        assert_eq!(checksum("bad  app.deb", "app.deb"), None);
    }

    #[tokio::test]
    async fn only_offers_a_new_stable_verifiable_installer() {
        let client = client().unwrap();
        let p = release().package(&client).await.unwrap().unwrap();
        assert_eq!(p.version(), next_version());
        assert_eq!(p.sha256, ABC);
        for tag in [CURRENT.to_owned(), format!("v{CURRENT}"), "0.0.0".into()] {
            let old = Release {
                tag_name: tag,
                ..release()
            };
            assert!(old.package(&client).await.unwrap().is_none());
        }
        for skip in [
            Release {
                draft: true,
                ..release()
            },
            Release {
                prerelease: true,
                ..release()
            },
        ] {
            assert!(skip.package(&client).await.unwrap().is_none());
        }
        for i in 0..5 {
            let mut r = release();
            match i {
                0 => r.assets.clear(),
                1 => r.assets[0].name.push_str(".wrong"),
                2 => r.assets[0].size = 0,
                3 => r.assets[0].digest = None,
                _ => r.assets[0].state = "new".into(),
            }
            assert!(r.package(&client).await.is_err());
        }
    }

    fn response(data: &'static str) -> Response {
        tauri::http::Response::new(data).into()
    }

    #[tokio::test]
    async fn verifies_before_saving_and_again_when_reopened() {
        let dir = tempfile::tempdir().unwrap();
        let p = release()
            .package(&client().unwrap())
            .await
            .unwrap()
            .unwrap();
        for body in ["ab", "abcd", "bad"] {
            assert!(
                save_download(dir.path(), &p, response(body), |_| {})
                    .await
                    .is_err()
            );
            assert_eq!(dir.path().read_dir().unwrap().count(), 0);
        }
        let progress = std::cell::Cell::new(0);
        save_download(dir.path(), &p, response("abc"), |n| progress.set(n))
            .await
            .unwrap();
        assert_eq!(progress.get(), p.size);
        let restarted = Updates::new(dir.path().to_owned());
        let cached = restarted.cached().unwrap();
        let path = cached.verified_path(dir.path()).await.unwrap();
        assert_eq!(
            path.file_name().unwrap().to_str().unwrap(),
            filename(p.version()).unwrap()
        );
        fs::write(&path, "bad").unwrap();
        assert!(cached.verified_path(dir.path()).await.is_err());
        fs::remove_file(path).unwrap();
        assert!(cached.verified_path(dir.path()).await.is_err());
        for tag in ["v0.0.0", "v../../no"] {
            let stale = Package {
                tag: tag.into(),
                ..cached.clone()
            };
            fs::write(
                dir.path().join("pending.json"),
                serde_json::to_vec(&stale).unwrap(),
            )
            .unwrap();
            assert!(restarted.cached().is_none());
        }
    }
}
