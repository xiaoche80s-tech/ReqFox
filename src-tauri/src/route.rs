//! Keep an existing manual loopback proxy in the path. Never write network settings.
use reqwest::Url;
use std::net::IpAddr;

#[derive(Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Route {
    #[serde(skip)]
    pub upstream: Option<String>,
    #[serde(skip)]
    pub exceptions: Vec<String>,
    pub upload_all: bool,
    pub upload_hosts: Vec<String>,
}

impl Route {
    #[cfg(not(target_os = "macos"))]
    pub async fn current() -> Self {
        Self::default()
    }

    #[cfg(target_os = "macos")]
    pub async fn current() -> Self {
        match tokio::process::Command::new("/usr/sbin/scutil")
            .arg("--proxy")
            .output()
            .await
        {
            Ok(out) if out.status.success() => Self::parse(&String::from_utf8_lossy(&out.stdout)),
            _ => Self::default(),
        }
    }

    #[cfg(any(target_os = "macos", test))]
    fn parse(settings: &str) -> Self {
        let mut fields = std::collections::HashMap::new();
        let mut exceptions = vec![];
        let mut inside = false;
        for line in settings.lines().map(str::trim) {
            if line == "}" {
                inside = false;
                continue;
            }
            let Some((key, value)) = line.split_once(" : ") else {
                continue;
            };
            if key == "ExceptionsList" {
                inside = true
            } else if inside {
                if !value.is_empty() && !value.contains([',', ';']) {
                    exceptions.push(value.to_ascii_lowercase())
                }
            } else {
                fields.insert(key, value);
            }
        }
        // A single upstream is correct only when both schemes have the same local
        // HTTP proxy. Do not guess at PAC, WPAD, credentials or corporate routes.
        let get = |name: &str| fields.get(name).copied().unwrap_or_default();
        if get("HTTPEnable") != "1"
            || get("HTTPSEnable") != "1"
            || get("ProxyAutoConfigEnable") == "1"
            || get("ProxyAutoDiscoveryEnable") == "1"
            || get("HTTPProxy") != get("HTTPSProxy")
            || get("HTTPPort") != get("HTTPSPort")
        {
            return Self::default();
        }
        let host = match get("HTTPProxy") {
            "localhost" | "127.0.0.1" => "127.0.0.1",
            "::1" | "[::1]" => "[::1]",
            _ => return Self::default(),
        };
        let Ok(port) = get("HTTPPort").parse::<std::num::NonZeroU16>() else {
            return Self::default();
        };
        if get("ExcludeSimpleHostnames") == "1" {
            exceptions.push("<local>".into())
        }
        Self {
            upstream: Some(format!("http://{host}:{port}")),
            exceptions,
            ..Self::default()
        }
    }

    pub fn set_upload_hosts(&mut self, hosts: &[String]) -> Result<(), String> {
        let mut selected = Vec::new();
        for input in hosts {
            let host = input.trim().to_ascii_lowercase();
            if host.is_empty() || selected.contains(&host) {
                continue;
            }
            if host.len() > 253
                || !host.contains('.')
                || host == "probe.invalid"
                || host.split('.').any(|s| {
                    s.is_empty()
                        || s.len() > 63
                        || s.starts_with('-')
                        || s.ends_with('-')
                        || !s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
                })
            {
                return Err("请每行填写一个完整域名，不含协议、端口、路径或通配符".into());
            }
            let url = Url::parse(&format!("https://{host}")).map_err(|_| "上传抓包域名无效")?;
            if url.domain() != Some(host.as_str()) || self.direct(&url) {
                return Err(format!("{host} 不是可代理的域名，请检查直连例外"));
            }
            selected.push(host);
        }
        self.upload_hosts = selected;
        Ok(())
    }

    pub fn uploads(&self) -> bool {
        self.upload_all || !self.upload_hosts.is_empty()
    }

    pub fn captures_tls(&self, url: &Url) -> bool {
        self.uploads()
            && !self.direct(url)
            && (self.upload_all
                || url.host_str().is_some_and(|host| {
                    host == "probe.invalid" || self.upload_hosts.iter().any(|s| s == host)
                }))
    }

    pub fn direct(&self, url: &Url) -> bool {
        let host = url
            .host_str()
            .unwrap_or("")
            .trim_end_matches('.')
            .trim_matches(['[', ']']);
        let ip = host.parse::<IpAddr>().ok();
        if host == "localhost"
            || host.ends_with(".localhost")
            || ip.is_some_and(|ip| match ip {
                IpAddr::V4(v) => v.is_loopback() || v.is_link_local(),
                IpAddr::V6(v) => v.is_loopback() || v.is_unicast_link_local(),
            })
        {
            return true;
        }
        self.exceptions.iter().any(|rule| {
            if rule == "<local>" {
                return ip.is_none() && !host.contains('.');
            }
            if let (Some(addr), Ok(net)) = (ip, rule.parse::<ipnet::IpNet>()) {
                return net.contains(&addr);
            }
            glob::Pattern::new(rule).is_ok_and(|pattern| pattern.matches(host))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn uploads_require_exact_domains_and_respect_bypass_rules() {
        let mut route = Route {
            exceptions: vec!["*.internal".into()],
            ..Route::default()
        };
        for invalid in [
            "*.example.test",
            "https://api.test/",
            "api.test:443",
            "api.test|.*",
            "localhost",
            "api.internal",
            "127.0.0.1",
            "probe.invalid",
            "a..test",
            "bad.test/path",
        ] {
            assert!(
                route.set_upload_hosts(&[invalid.into()]).is_err(),
                "{invalid}"
            );
        }
        route
            .set_upload_hosts(&["API.test ".into(), "api.test".into(), "upload.test".into()])
            .unwrap();
        assert_eq!(route.upload_hosts, ["api.test", "upload.test"]);
        for host in ["api.test", "upload.test:8443"] {
            assert!(route.captures_tls(&Url::parse(&format!("https://{host}")).unwrap()));
        }
        for host in [
            "sub.api.test",
            "notapi.test",
            "api.test.other",
            "other.test",
        ] {
            assert!(!route.captures_tls(&Url::parse(&format!("https://{host}")).unwrap()));
        }
        route.upload_all = true;
        assert!(route.captures_tls(&Url::parse("https://sub.api.test").unwrap()));
        for host in ["localhost", "127.0.0.1", "[::1]", "a.internal"] {
            assert!(!route.captures_tls(&Url::parse(&format!("https://{host}")).unwrap()));
        }
    }
    #[test]
    fn honors_local_forward_proxy_and_excludes_private_targets() {
        let s = "HTTPEnable : 1\nHTTPSEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPSProxy : 127.0.0.1\nHTTPPort : 8123\nHTTPSPort : 8123\nExceptionsList : <array> {\n0 : 10.0.0.0/8\n1 : *.local\n2 : <local>\n}";
        let route = Route::parse(s);
        assert_eq!(route.upstream.as_deref(), Some("http://127.0.0.1:8123"));
        for url in [
            "http://localhost",
            "https://[::1]",
            "http://127.0.0.2",
            "http://10.1.2.3",
            "http://host.local",
            "http://printer",
        ] {
            assert!(route.direct(&Url::parse(url).unwrap()));
        }
        assert!(!route.direct(&Url::parse("https://example.com").unwrap()));
        for extra in [
            "ProxyAutoConfigEnable : 1",
            "HTTPSPort : 7777",
            "HTTPProxy : remote.example",
            "HTTPSEnable : 0",
        ] {
            assert!(Route::parse(&format!("{s}\n{extra}")).upstream.is_none());
        }
    }
}
