//! The agent's `web_fetch`: one public page, read as text. Never a private, loopback, link-local
//! or metadata address, and no redirects (the agent fetches the final address itself).

use regex::Regex;
use serde_json::{json, Value};
use std::net::IpAddr;
use std::sync::OnceLock;
use std::time::Duration;

const MAX_CHARS: usize = 16_000;

fn private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let [a, b, ..] = v.octets();
            a == 10 || a == 127 || a == 0 || (a == 169 && b == 254) || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168) || (a == 100 && (64..=127).contains(&b))
        }
        IpAddr::V6(v) => {
            if let Some(m) = v.to_ipv4_mapped() {
                return private(IpAddr::V4(m));
            }
            let s = v.segments();
            v.is_loopback() || v.is_unspecified() || (s[0] & 0xfe00) == 0xfc00 || (s[0] & 0xffc0) == 0xfe80
        }
    }
}

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("pattern"))
}

pub async fn fetch(_client: &reqwest::Client, raw: &str) -> Result<Value, (u16, String)> {
    let u = url::Url::parse(raw.trim()).map_err(|_| (400, "Invalid URL.".to_string()))?;
    if !matches!(u.scheme(), "http" | "https") {
        return Err((400, "Only http(s) URLs are allowed.".into()));
    }
    let host = u.host_str().ok_or((400, "Invalid URL.".to_string()))?.trim_start_matches('[').trim_end_matches(']').to_string();
    let port = u.port_or_known_default().unwrap_or(443);
    let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host.as_str(), port)).await.map(|it| it.collect()).unwrap_or_default();
    if addrs.is_empty() || addrs.iter().any(|a| private(a.ip())) {
        return Err((403, "Blocked non-public target address.".into()));
    }
    // Pin the validated resolved address to prevent DNS rebinding between check and connect.
    let pinned = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .resolve(&host, addrs[0])
        .build()
        .map_err(|e| (500, format!("Could not initialize HTTP client: {e}")))?;
    let res = pinned
        .get(u.as_str())
        .header("Accept", "text/html, application/xhtml+xml, text/plain, application/json, text/markdown;q=0.9")
        .header("User-Agent", "OvertCMS-Studio/1.0 (+https://overtcms.com)")
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| (502, format!("Could not fetch URL: {e}")))?;
    let status = res.status().as_u16();
    if (300..400).contains(&status) {
        return Err((403, "Redirects are blocked for safety; fetch the final URL directly.".into()));
    }
    let content_type = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    const MAX_READ_BYTES: usize = 1024 * 1024;
    let mut buf: Vec<u8> = Vec::with_capacity(64 * 1024);
    let mut res = res;
    while let Some(chunk) = res.chunk().await.map_err(|e| (502, e.to_string()))? {
        let take = (MAX_READ_BYTES - buf.len()).min(chunk.len());
        buf.extend_from_slice(&chunk[..take]);
        if buf.len() >= MAX_READ_BYTES {
            break;
        }
    }
    let raw = String::from_utf8_lossy(&buf).to_string();

    let (mut title, mut description, mut text) = (String::new(), String::new(), raw.clone());
    let head: String = raw.chars().take(512).collect();
    static HTML: OnceLock<Regex> = OnceLock::new();
    if content_type.to_lowercase().contains("html") || re(&HTML, r"(?i)<html\b").is_match(&head) {
        static TITLE: OnceLock<Regex> = OnceLock::new();
        static DESC: OnceLock<Regex> = OnceLock::new();
        static TAGS: OnceLock<Regex> = OnceLock::new();
        static STRIP_TAGS: OnceLock<Vec<Regex>> = OnceLock::new();
        static BLOCK: OnceLock<Regex> = OnceLock::new();
        static SPACES: OnceLock<Regex> = OnceLock::new();
        static LINES: OnceLock<Regex> = OnceLock::new();
        if let Some(c) = re(&TITLE, r"(?is)<title[^>]*>(.*?)</title>").captures(&raw) {
            title = re(&TAGS, r"<[^>]+>").replace_all(&c[1], "").trim().to_string();
        }
        if let Some(c) = re(&DESC, r#"(?i)<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']"#).captures(&raw) {
            description = c[1].trim().to_string();
        }
        let mut t = raw.clone();
        let strip_res = STRIP_TAGS.get_or_init(|| {
            ["script", "style", "noscript", "svg", "template"]
                .into_iter()
                .map(|tag| Regex::new(&format!(r"(?is)<{tag}\b[^>]*>.*?</{tag}>")).expect("strip"))
                .collect()
        });
        for r in strip_res {
            t = r.replace_all(&t, " ").to_string();
        }
        t = re(&BLOCK, r"(?i)</?(p|div|section|article|main|header|footer|h[1-6]|li|tr|br|hr|blockquote|pre)[^>]*>").replace_all(&t, "\n").to_string();
        t = re(&TAGS, r"<[^>]+>").replace_all(&t, " ").to_string();
        t = t.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"");
        t = re(&SPACES, r"[ \t]{2,}").replace_all(&t, " ").to_string();
        t = re(&LINES, r"\n{3,}").replace_all(&t, "\n\n").trim().to_string();
        text = t;
    }
    let truncated = text.chars().count() > MAX_CHARS;
    if truncated {
        text = text.chars().take(MAX_CHARS).collect();
    }
    Ok(json!({ "url": u.as_str(), "status": status, "contentType": content_type, "title": title, "description": description, "text": text, "truncated": truncated }))
}
