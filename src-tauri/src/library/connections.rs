use super::*;
use sqlx::{AnyPool, Row};
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

#[derive(Serialize, Deserialize, Clone)]
pub(super) struct Connection {
    name: String,
    kind: Kind,
    host: String,
    port: u16,
    database: String,
    username: String,
    tls: bool,
}

#[derive(Serialize, Deserialize, Clone)]
pub(super) struct Profile {
    id: String,
    protected: bool,
    #[serde(flatten)]
    options: Connection,
}

impl Connection {
    fn url(&self, password: &str) -> Result<String> {
        if self.name.trim().is_empty()
            || self.host.trim().is_empty()
            || self.port == 0
            || self.username.trim().is_empty()
            || self.database.trim().is_empty()
            || matches!(self.database.as_str(), "." | "..")
            || self.host.contains(['/', '@', '?', '#', '\\'])
        {
            return Err("请填写连接名称、主机、端口、数据库和用户名".into());
        }
        let (base, ssl) = match self.kind {
            Kind::Sqlite => return Err("仅支持配置 MySQL 或 PostgreSQL".into()),
            Kind::Mysql => (
                "mysql://localhost",
                if self.tls {
                    "verify_identity"
                } else {
                    "disabled"
                },
            ),
            Kind::Postgres => (
                "postgres://localhost",
                if self.tls { "verify-full" } else { "disable" },
            ),
        };
        let mut url = reqwest::Url::parse(base)?;
        url.set_host(Some(self.host.trim()))
            .map_err(|_| "数据库地址不合法")?;
        url.set_port(Some(self.port)).map_err(|_| "端口不合法")?;
        url.set_username(&self.username.replace('%', "%25"))
            .map_err(|_| "用户名不合法")?;
        url.set_password(Some(&password.replace('%', "%25")))
            .map_err(|_| "密码不合法")?;
        url.path_segments_mut()
            .map_err(|_| "库名不合法")?
            .push(&self.database);
        url.query_pairs_mut().append_pair("sslmode", ssl);
        Ok(url.to_string())
    }

    pub(super) async fn connect(&self, password: &str) -> Result<AnyPool> {
        let url = self.url(password)?;
        let pool =
            Store::connect(&url)
                .await
                .map_err(|err| match err.downcast_ref::<sqlx::Error>() {
                    Some(sqlx::Error::Tls(_)) => "无法验证数据库 TLS 证书，请检查主机名与证书",
                    Some(sqlx::Error::Database(_)) => "数据库拒绝连接，请检查数据库名、用户和密码",
                    _ => "连接数据库失败，请检查网络、主机、端口及 TLS 配置",
                })?;
        sqlx::query("SELECT 1").fetch_one(&pool).await?;
        if self.kind == Kind::Mysql {
            let row = sqlx::query("SELECT CAST(@@max_allowed_packet AS SIGNED) AS packet_bytes")
                .fetch_one(&pool)
                .await?;
            if row.try_get::<i64, _>("packet_bytes")? <= (2 * MAX_BODY) as i64 {
                return Err(
                    "MySQL 的 max_allowed_packet 太小，请配置为至少 32 MiB，以保存双侧正文".into(),
                );
            }
        }
        Ok(pool)
    }
}

#[cfg(target_os = "macos")]
const SERVICE: &str = "dev.flowlens.desktop.library";

fn password(profile: &Profile) -> Result<String> {
    if !profile.protected {
        return Ok(String::new());
    }
    #[cfg(target_os = "macos")]
    {
        let bytes = security_framework::passwords::get_generic_password(SERVICE, &profile.id)
            .map_err(|_| "无法读取连接密码，请检查钥匙串权限或更新连接")?;
        Ok(String::from_utf8(bytes)?)
    }
    #[cfg(not(target_os = "macos"))]
    Err("此系统尚未接入密码管理器".into())
}

impl Library {
    pub(super) async fn local(&self) -> Result<&Store> {
        self.local
            .get_or_try_init(|| async {
                fs::create_dir_all(&self.path)?;
                #[cfg(unix)]
                fs::set_permissions(&self.path, fs::Permissions::from_mode(0o700))?;
                let path = self.path.join("requests.sqlite3");
                let file = reqwest::Url::from_file_path(&path).map_err(|_| "本机数据库路径无效")?;
                // SQLx takes the SQLite filename literally, including the drive letter.
                #[cfg(windows)]
                let url = format!("sqlite:{}?mode=rwc", file.path().trim_start_matches('/'));
                #[cfg(unix)]
                let url = format!("sqlite://{}?mode=rwc", file.path());
                let pool = Store::connect(&url).await?;
                #[cfg(unix)]
                fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
                let db = Store::open(pool, Kind::Sqlite, true).await?;
                sqlx::query(
                    "CREATE TABLE IF NOT EXISTS flowlens_connections
                (id TEXT PRIMARY KEY, profile TEXT NOT NULL)",
                )
                .execute(&db.pool)
                .await?;
                sqlx::query(
                    "CREATE TABLE IF NOT EXISTS flowlens_pending
                (id TEXT PRIMARY KEY, store_id TEXT NOT NULL, result TEXT NOT NULL)",
                )
                .execute(&db.pool)
                .await?;
                Ok(db)
            })
            .await
    }

    pub(super) async fn profiles(&self) -> Result<Vec<Profile>> {
        let rows = sqlx::query("SELECT profile FROM flowlens_connections ORDER BY rowid")
            .fetch_all(&self.local().await?.pool)
            .await?;
        rows.iter()
            .map(|row| Ok(serde_json::from_str(&row.try_get::<String, _>("profile")?)?))
            .collect()
    }

    pub(super) async fn db(&self, id: &str) -> Result<Store> {
        let local = self.local().await?;
        if id == "local" {
            return Ok(local.clone());
        }
        if let Some(db) = self.remotes.lock().await.get(id) {
            return Ok(db.clone());
        }
        let p = self
            .profiles()
            .await?
            .into_iter()
            .find(|p| p.id == id)
            .ok_or("数据库连接不存在")?;
        let secret = password(&p)?;
        let pool = p.options.connect(&secret).await?;
        let db = Store::open(pool, p.options.kind, false).await?;
        if db.identity != id {
            return Err("连接指向了其他数据库，已暂停写入".into());
        }
        self.remotes.lock().await.insert(id.into(), db.clone());
        Ok(db)
    }

    pub(super) async fn configure(
        &self,
        options: Connection,
        secret: String,
        test: bool,
        previous: Option<String>,
    ) -> Result<String> {
        #[cfg(not(target_os = "macos"))]
        if !test && !secret.is_empty() {
            return Err("此系统尚未接入密码管理器，不能保存带密码的连接".into());
        }
        let pool = options.connect(&secret).await?;
        if test {
            pool.close().await;
            return Ok("连接成功".into());
        }
        // Editing a profile must never initialise an unrelated empty database.
        let db = Store::open(pool, options.kind, previous.is_none()).await?;
        let id = db.identity.clone();
        uuid::Uuid::parse_str(&id).map_err(|_| "数据库标识不合法")?;
        if previous.as_ref().is_some_and(|p| p != &id) {
            return Err("数据库标识不同，请作为新连接添加".into());
        }
        let existing = self.profiles().await?.into_iter().find(|p| p.id == id);
        if existing.is_some() && previous.is_none() {
            return Err("此数据库已配置，请编辑现有连接".into());
        }
        if previous.is_some() && existing.is_none() {
            return Err("原连接已移除，请重新添加".into());
        }
        #[cfg(target_os = "macos")]
        if !secret.is_empty() {
            security_framework::passwords::set_generic_password(SERVICE, &id, secret.as_bytes())
                .map_err(|_| "无法将连接密码保存到 macOS 钥匙串")?;
        } else if existing.is_some_and(|p| p.protected) {
            let _ = security_framework::passwords::delete_generic_password(SERVICE, &id);
        }
        let profile = Profile {
            id: id.clone(),
            options,
            protected: !secret.is_empty(),
        };
        sqlx::query("INSERT OR REPLACE INTO flowlens_connections (id,profile) VALUES (?,?)")
            .bind(&id)
            .bind(serde_json::to_string(&profile)?)
            .execute(&self.local().await?.pool)
            .await?;
        self.remotes.lock().await.insert(id.clone(), db);
        Ok(id)
    }

    pub(super) async fn forget(&self, id: &str) -> Result<()> {
        let _exclusive = self
            .sending
            .try_write()
            .map_err(|_| "仍有请求正在发送，请稍后移除")?;
        let _profile = self
            .profiles()
            .await?
            .into_iter()
            .find(|p| p.id == id)
            .ok_or("无法移除该连接")?;
        if self.pending().await?.contains_key(id) {
            return Err("有尚未补存的记录，恢复连接后再移除".into());
        }
        #[cfg(target_os = "macos")]
        if _profile.protected {
            let _ = security_framework::passwords::delete_generic_password(SERVICE, id);
        }
        sqlx::query("DELETE FROM flowlens_connections WHERE id=?")
            .bind(id)
            .execute(&self.local().await?.pool)
            .await?;
        self.remotes.lock().await.remove(id);
        Ok(())
    }
}
