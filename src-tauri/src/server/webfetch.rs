//! The agent's `web_fetch`: fetches a public web page safely with per-hop SSRF validation,
//! DNS pinning, up to 3 redirects, readable text extraction, and structured design signals.

use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::net::{IpAddr, SocketAddr};
use std::sync::OnceLock;
use std::time::Duration;
use url::Url;

const MAX_CHARS: usize = 16_000;
const MAX_READ_BYTES: usize = 1024 * 1024;
pub const MAX_REDIRECTS: usize = 3;

/// Returns `true` if `ip` is non-public (loopback, RFC1918, link-local/metadata, CGNAT, ULA, unspecified, multicast, or mapped IPv4).
pub(crate) fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let [a, b, ..] = v.octets();
            a == 0
                || a == 10
                || a == 127
                || (a == 169 && b == 254)
                || (a == 172 && (16..=31).contains(&b))
                || (a == 192 && b == 168)
                || (a == 100 && (64..=127).contains(&b))
                || v.is_loopback()
                || v.is_private()
                || v.is_link_local()
                || v.is_broadcast()
                || v.is_documentation()
                || v.is_multicast()
                || v.is_unspecified()
        }
        IpAddr::V6(v) => {
            if let Some(m) = v.to_ipv4_mapped() {
                return is_blocked_ip(IpAddr::V4(m));
            }
            if let Some(compat) = v.to_ipv4() {
                return is_blocked_ip(IpAddr::V4(compat));
            }
            let s = v.segments();
            v.is_loopback()
                || v.is_unspecified()
                || v.is_multicast()
                || (s[0] & 0xfe00) == 0xfc00 // ULA fc00::/7
                || (s[0] & 0xffc0) == 0xfe80 // Link-local fe80::/10
                || (s[0] & 0xffc0) == 0xfec0 // Deprecated site-local fec0::/10
                || (s[0] == 0x2001 && s[1] == 0x0db8) // Documentation 2001:db8::/32
        }
    }
}

pub(crate) fn is_blocked_hostname(host: &str) -> bool {
    let clean = host.trim().trim_start_matches('[').trim_end_matches(']').trim_end_matches('.');
    if clean.is_empty() {
        return true;
    }
    let lower = clean.to_ascii_lowercase();
    if lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".internal")
    {
        return true;
    }
    if let Ok(ip) = clean.parse::<IpAddr>() {
        return is_blocked_ip(ip);
    }
    false
}

pub(crate) fn clean_host(u: &Url) -> Option<String> {
    u.host_str()
        .map(|h| h.trim_start_matches('[').trim_end_matches(']').to_string())
        .filter(|h| !h.is_empty())
}

pub(crate) async fn resolve_public_addrs(u: &Url) -> Result<(String, Vec<SocketAddr>), (u16, String)> {
    if !matches!(u.scheme(), "http" | "https") {
        return Err((400, "Only http(s) URLs are allowed.".into()));
    }
    let host = clean_host(u).ok_or_else(|| (400, "Invalid URL.".to_string()))?;
    if is_blocked_hostname(&host) {
        return Err((403, "Blocked non-public target address.".into()));
    }
    let port = u.port_or_known_default().unwrap_or(443);
    if let Ok(ip) = host.parse::<IpAddr>() {
        if is_blocked_ip(ip) {
            return Err((403, "Blocked non-public target address.".into()));
        }
        return Ok((host, vec![SocketAddr::new(ip, port)]));
    }
    let addrs: Vec<SocketAddr> = match tokio::time::timeout(
        Duration::from_secs(5),
        tokio::net::lookup_host((host.as_str(), port)),
    )
    .await
    {
        Ok(Ok(iter)) => iter.collect(),
        _ => Vec::new(),
    };
    if addrs.is_empty() || addrs.iter().any(|a| is_blocked_ip(a.ip())) {
        return Err((403, "Blocked non-public target address.".into()));
    }
    Ok((host, addrs))
}

pub(crate) fn is_redirect_status(status: u16) -> bool {
    matches!(status, 301 | 302 | 303 | 307 | 308)
}

pub(crate) fn resolve_redirect_url(current: &Url, location: &str) -> Result<Url, (u16, String)> {
    let next = current
        .join(location.trim())
        .map_err(|_| (400, "Invalid redirect URL.".to_string()))?;
    if !matches!(next.scheme(), "http" | "https") {
        return Err((403, "Redirect target must use http(s).".into()));
    }
    Ok(next)
}

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("pattern"))
}

fn decode_entities(s: &str) -> String {
    s.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
}

fn clean_inline_text(raw: &str) -> String {
    static TAGS: OnceLock<Regex> = OnceLock::new();
    static SPACES: OnceLock<Regex> = OnceLock::new();
    let no_tags = re(&TAGS, r"<[^>]+>").replace_all(raw, " ");
    let decoded = decode_entities(&no_tags);
    re(&SPACES, r"\s+").replace_all(&decoded, " ").trim().to_string()
}

fn push_unique(vec: &mut Vec<String>, seen: &mut HashSet<String>, value: String, limit: usize) {
    if vec.len() >= limit {
        return;
    }
    let clean = value.trim().to_string();
    if clean.is_empty() {
        return;
    }
    let key = clean.to_ascii_lowercase();
    if seen.insert(key) {
        vec.push(clean);
    }
}

fn extract_attr(tag: &str, attr: &str) -> Option<String> {
    let pattern = format!(
        r#"(?is)\b{}\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))"#,
        regex::escape(attr)
    );
    let rx = Regex::new(&pattern).ok()?;
    let caps = rx.captures(tag)?;
    caps.get(1)
        .or_else(|| caps.get(2))
        .or_else(|| caps.get(3))
        .map(|m| decode_entities(m.as_str()).trim().to_string())
        .filter(|s| !s.is_empty())
}

fn parse_google_fonts_url(href: &str) -> Vec<String> {
    let Ok(u) = Url::parse(href) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (k, v) in u.query_pairs() {
        if k == "family" {
            for part in v.split('|') {
                let name = part.split(':').next().unwrap_or("").trim();
                if !name.is_empty() {
                    out.push(name.to_string());
                }
            }
        }
    }
    out
}

fn extract_design_signals(raw: &str, base_url: &Url) -> Value {
    static META_TAG: OnceLock<Regex> = OnceLock::new();
    static LINK_TAG: OnceLock<Regex> = OnceLock::new();
    static STYLE_BLOCK: OnceLock<Regex> = OnceLock::new();
    static INLINE_STYLE: OnceLock<Regex> = OnceLock::new();
    static FONT_FAMILY: OnceLock<Regex> = OnceLock::new();
    static CSS_VAR_COLOR: OnceLock<Regex> = OnceLock::new();
    static COLOR_LITERAL: OnceLock<Regex> = OnceLock::new();
    static HEADING_TAG: OnceLock<Regex> = OnceLock::new();
    static NAV_TAG: OnceLock<Regex> = OnceLock::new();
    static HEADER_TAG: OnceLock<Regex> = OnceLock::new();
    static ANCHOR_TAG: OnceLock<Regex> = OnceLock::new();
    static JSON_LD_BLOCK: OnceLock<Regex> = OnceLock::new();
    static IMG_TAG: OnceLock<Regex> = OnceLock::new();

    let mut theme_color: Option<String> = None;
    let mut og = Map::new();
    for m in re(&META_TAG, r"(?is)<meta\b[^>]*>").find_iter(raw) {
        let tag = m.as_str();
        let content = extract_attr(tag, "content");
        let name = extract_attr(tag, "name").map(|s| s.to_ascii_lowercase());
        let property = extract_attr(tag, "property").map(|s| s.to_ascii_lowercase());
        if let Some(content) = content {
            if name.as_deref() == Some("theme-color") && theme_color.is_none() {
                theme_color = Some(content.clone());
            }
            if let Some(prop) = property.as_deref().or(name.as_deref()) {
                if prop.starts_with("og:") && og.len() < 20 && !og.contains_key(prop) {
                    og.insert(prop.to_string(), json!(content));
                }
            }
        }
    }

    let mut fonts: Vec<String> = Vec::new();
    let mut font_seen: HashSet<String> = HashSet::new();
    for m in re(&LINK_TAG, r"(?is)<link\b[^>]*>").find_iter(raw) {
        let tag = m.as_str();
        let rel = extract_attr(tag, "rel").unwrap_or_default().to_ascii_lowercase();
        let href = match extract_attr(tag, "href") {
            Some(h) => h,
            None => continue,
        };
        let resolved = base_url.join(&href).map(|u| u.to_string()).unwrap_or(href);
        let low = resolved.to_ascii_lowercase();
        let is_font_link = low.contains("fonts.googleapis.com")
            || low.contains("fonts.bunny.net")
            || low.contains("use.typekit.net")
            || low.contains("fontshare.com")
            || low.contains("fonts.cdnfonts.com")
            || (rel.contains("stylesheet") && low.contains("font"))
            || low.ends_with(".woff2")
            || low.ends_with(".woff");
        if is_font_link {
            if low.contains("fonts.googleapis.com") {
                for fam in parse_google_fonts_url(&resolved) {
                    push_unique(&mut fonts, &mut font_seen, fam, 24);
                }
            }
            push_unique(&mut fonts, &mut font_seen, resolved, 24);
        }
    }

    let mut css_chunks: Vec<String> = Vec::new();
    for c in re(&STYLE_BLOCK, r"(?is)<style\b[^>]*>(.*?)</style>").captures_iter(raw) {
        if css_chunks.len() < 40 {
            css_chunks.push(c[1].to_string());
        }
    }
    for c in re(&INLINE_STYLE, r#"(?is)\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')"#).captures_iter(raw) {
        if css_chunks.len() < 120 {
            let s = c.get(1).or_else(|| c.get(2)).map(|m| m.as_str()).unwrap_or("");
            if !s.is_empty() {
                css_chunks.push(s.to_string());
            }
        }
    }
    let combined_css = css_chunks.join("\n");

    let generic_fonts = ["sans-serif", "serif", "monospace", "cursive", "fantasy", "system-ui", "ui-sans-serif", "ui-serif", "ui-monospace", "inherit", "initial", "unset"];
    for c in re(&FONT_FAMILY, r#"(?is)font-family\s*:\s*([^;}{"\n][^;}{]*)"#).captures_iter(&combined_css) {
        for part in c[1].split(',') {
            let cleaned = part.trim().trim_matches(|ch| ch == '"' || ch == '\'').trim();
            if cleaned.is_empty() || cleaned.starts_with("var(") {
                continue;
            }
            if generic_fonts.iter().any(|g| g.eq_ignore_ascii_case(cleaned)) {
                continue;
            }
            push_unique(&mut fonts, &mut font_seen, cleaned.to_string(), 24);
        }
    }

    let mut colors: Vec<String> = Vec::new();
    let mut color_seen: HashSet<String> = HashSet::new();
    let color_lit_rx = re(
        &COLOR_LITERAL,
        r"(?i)(?:#[0-9a-f]{3,8}\b|(?:oklch|oklab|rgb|rgba|hsl|hsla|color-mix)\([^()]{1,80}\))",
    );
    for c in re(&CSS_VAR_COLOR, r"(?is)(--[a-zA-Z0-9_-]+)\s*:\s*([^;}\n]{1,100})").captures_iter(&combined_css) {
        let var_name = c[1].trim();
        let val = c[2].trim();
        if color_lit_rx.is_match(val) {
            push_unique(&mut colors, &mut color_seen, format!("{var_name}: {val}"), 40);
        }
    }
    for m in color_lit_rx.find_iter(&combined_css) {
        push_unique(&mut colors, &mut color_seen, m.as_str().to_string(), 40);
    }

    let mut headings: Vec<String> = Vec::new();
    let mut heading_seen: HashSet<String> = HashSet::new();
    for c in re(&HEADING_TAG, r"(?is)<h([1-3])\b[^>]*>(.*?)</h[1-3]>").captures_iter(raw) {
        let txt = clean_inline_text(&c[2]);
        if !txt.is_empty() {
            let entry = format!("H{}: {}", &c[1], txt.chars().take(140).collect::<String>());
            push_unique(&mut headings, &mut heading_seen, entry, 30);
        }
    }

    let mut nav_links: Vec<String> = Vec::new();
    let mut nav_seen: HashSet<String> = HashSet::new();
    for container_re in [
        re(&NAV_TAG, r"(?is)<nav\b[^>]*>(.*?)</nav>"),
        re(&HEADER_TAG, r"(?is)<header\b[^>]*>(.*?)</header>"),
    ] {
        for c in container_re.captures_iter(raw) {
            let inner = &c[1];
            for a in re(&ANCHOR_TAG, r"(?is)<a\b([^>]*)>(.*?)</a>").captures_iter(inner) {
                let attrs = &a[1];
                let label = clean_inline_text(&a[2]);
                let href = extract_attr(attrs, "href").unwrap_or_default();
                if label.is_empty() || href.is_empty() || href.starts_with("javascript:") {
                    continue;
                }
                let entry = format!("{} ({})", label.chars().take(60).collect::<String>(), href);
                push_unique(&mut nav_links, &mut nav_seen, entry, 24);
            }
        }
    }

    let mut json_ld: Vec<Value> = Vec::new();
    for c in re(
        &JSON_LD_BLOCK,
        r#"(?is)<script\b[^>]*type\s*=\s*["']application/ld\+json["'][^>]*>(.*?)</script>"#,
    )
    .captures_iter(raw)
    {
        if json_ld.len() >= 10 {
            break;
        }
        let body = c[1].trim();
        if body.is_empty() {
            continue;
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(body) {
            json_ld.push(parsed);
        }
    }

    let mut images: Vec<Value> = Vec::new();
    let mut img_seen: HashSet<String> = HashSet::new();
    for m in re(&IMG_TAG, r"(?is)<img\b[^>]*>").find_iter(raw) {
        if images.len() >= 20 {
            break;
        }
        let tag = m.as_str();
        let src = extract_attr(tag, "src").or_else(|| extract_attr(tag, "data-src"));
        let Some(src) = src else { continue };
        if src.starts_with("data:") && src.len() > 256 {
            continue;
        }
        let resolved = base_url.join(&src).map(|u| u.to_string()).unwrap_or(src);
        let key = resolved.to_ascii_lowercase();
        if !img_seen.insert(key) {
            continue;
        }
        let alt = extract_attr(tag, "alt").unwrap_or_default();
        if alt.is_empty() {
            images.push(json!({ "url": resolved }));
        } else {
            images.push(json!({ "url": resolved, "alt": alt }));
        }
    }

    let mut design = Map::new();
    if let Some(tc) = theme_color {
        design.insert("themeColor".into(), json!(tc));
    }
    if !fonts.is_empty() {
        design.insert("fonts".into(), json!(fonts));
    }
    if !colors.is_empty() {
        design.insert("colors".into(), json!(colors));
    }
    if !headings.is_empty() {
        design.insert("headings".into(), json!(headings));
    }
    if !nav_links.is_empty() {
        design.insert("navLinks".into(), json!(nav_links));
    }
    if !og.is_empty() {
        design.insert("og".into(), Value::Object(og));
    }
    if !json_ld.is_empty() {
        design.insert("jsonLd".into(), json!(json_ld));
    }
    if !images.is_empty() {
        design.insert("images".into(), json!(images));
    }
    Value::Object(design)
}

pub(crate) fn extract_html_payload(raw: &str, final_url: &Url, status: u16, content_type: &str) -> Value {
    let mut title = String::new();
    let mut description = String::new();
    let mut text = raw.to_string();
    let mut design: Option<Value> = None;

    let head: String = raw.chars().take(1024).collect();
    static HTML: OnceLock<Regex> = OnceLock::new();
    if content_type.to_lowercase().contains("html") || re(&HTML, r"(?i)<(?:!doctype\s+html|html|head|body)\b").is_match(&head) {
        static TITLE: OnceLock<Regex> = OnceLock::new();
        static META_TAG: OnceLock<Regex> = OnceLock::new();
        static TAGS: OnceLock<Regex> = OnceLock::new();
        static STRIP_TAGS: OnceLock<Vec<Regex>> = OnceLock::new();
        static BLOCK: OnceLock<Regex> = OnceLock::new();
        static SPACES: OnceLock<Regex> = OnceLock::new();
        static LINES: OnceLock<Regex> = OnceLock::new();

        if let Some(c) = re(&TITLE, r"(?is)<title[^>]*>(.*?)</title>").captures(raw) {
            title = clean_inline_text(&c[1]);
        }
        for m in re(&META_TAG, r"(?is)<meta\b[^>]*>").find_iter(raw) {
            let tag = m.as_str();
            if extract_attr(tag, "name").is_some_and(|n| n.eq_ignore_ascii_case("description")) {
                if let Some(c) = extract_attr(tag, "content") {
                    description = c;
                    break;
                }
            }
        }

        let extracted_design = extract_design_signals(raw, final_url);
        if extracted_design.as_object().is_some_and(|m| !m.is_empty()) {
            design = Some(extracted_design);
        }

        let mut t = raw.to_string();
        let strip_res = STRIP_TAGS.get_or_init(|| {
            ["script", "style", "noscript", "svg", "template"]
                .into_iter()
                .map(|tag| Regex::new(&format!(r"(?is)<{tag}\b[^>]*>.*?</{tag}>")).expect("strip"))
                .collect()
        });
        for r in strip_res {
            t = r.replace_all(&t, " ").to_string();
        }
        t = re(&BLOCK, r"(?i)</?(p|div|section|article|main|header|footer|h[1-6]|li|tr|br|hr|blockquote|pre)[^>]*>")
            .replace_all(&t, "\n")
            .to_string();
        t = re(&TAGS, r"<[^>]+>").replace_all(&t, " ").to_string();
        t = decode_entities(&t);
        t = re(&SPACES, r"[ \t]{2,}").replace_all(&t, " ").to_string();
        t = re(&LINES, r"\n{3,}").replace_all(&t, "\n\n").trim().to_string();
        text = t;
    }

    let truncated = text.chars().count() > MAX_CHARS;
    if truncated {
        text = text.chars().take(MAX_CHARS).collect();
    }

    let mut out = json!({
        "url": final_url.as_str(),
        "status": status,
        "contentType": content_type,
        "title": title,
        "description": description,
        "text": text,
        "truncated": truncated,
    });
    if let Some(d) = design {
        out["design"] = d;
    }
    out
}

struct HopResponse {
    status: u16,
    location: Option<String>,
    content_type: String,
    body: Vec<u8>,
}

async fn send_pinned_hop(u: Url) -> Result<HopResponse, (u16, String)> {
    let (host, addrs) = resolve_public_addrs(&u).await?;
    let pinned = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .connect_timeout(Duration::from_secs(10))
        .resolve_to_addrs(&host, &addrs)
        .build()
        .map_err(|e| (500, format!("Could not initialize HTTP client: {e}")))?;

    let mut response = pinned
        .get(u.as_str())
        .header(
            "Accept",
            "text/html, application/xhtml+xml, text/plain, application/json, text/markdown;q=0.9",
        )
        .header("User-Agent", "OvertCMS-Studio/1.0 (+https://overtcms.com)")
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| (502, format!("Could not fetch URL: {e}")))?;

    let status = response.status().as_u16();
    let location = response
        .headers()
        .get("location")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    let mut buf: Vec<u8> = Vec::new();
    if !is_redirect_status(status) && !(300..400).contains(&status) {
        buf.reserve(64 * 1024);
        while let Some(chunk) = response.chunk().await.map_err(|e| (502, e.to_string()))? {
            let take = (MAX_READ_BYTES - buf.len()).min(chunk.len());
            buf.extend_from_slice(&chunk[..take]);
            if buf.len() >= MAX_READ_BYTES {
                break;
            }
        }
    }

    Ok(HopResponse {
        status,
        location,
        content_type,
        body: buf,
    })
}

pub async fn fetch(_client: &reqwest::Client, raw: &str) -> Result<Value, (u16, String)> {
    fetch_with(raw, send_pinned_hop).await
}

async fn fetch_with<F, Fut>(raw: &str, mut send_hop: F) -> Result<Value, (u16, String)>
where
    F: FnMut(Url) -> Fut,
    Fut: std::future::Future<Output = Result<HopResponse, (u16, String)>>,
{
    let mut current_url = Url::parse(raw.trim()).map_err(|_| (400, "Invalid URL.".to_string()))?;
    if !matches!(current_url.scheme(), "http" | "https") {
        return Err((400, "Only http(s) URLs are allowed.".into()));
    }
    let mut hops: usize = 0;

    let hop_res = loop {
        let resp = send_hop(current_url.clone()).await?;
        if is_redirect_status(resp.status) {
            if hops >= MAX_REDIRECTS {
                return Err((403, format!("Too many redirects (maximum {MAX_REDIRECTS} allowed).")));
            }
            let location = resp
                .location
                .ok_or_else(|| (502, "Redirect response missing Location header.".to_string()))?;
            current_url = resolve_redirect_url(&current_url, &location)?;
            hops += 1;
            continue;
        }
        if (300..400).contains(&resp.status) {
            return Err((403, format!("Unsupported redirect status ({}).", resp.status)));
        }
        break resp;
    };

    let body = String::from_utf8_lossy(&hop_res.body).to_string();
    Ok(extract_html_payload(&body, &current_url, hop_res.status, &hop_res.content_type))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssrf_blocks_loopback_private_link_local_cgnat_ula_and_mapped_ipv6() {
        for blocked in [
            "127.0.0.1",
            "127.0.1.5",
            "0.0.0.0",
            "10.0.0.1",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.1.10",
            "169.254.169.254",
            "100.64.0.1",
            "100.127.255.254",
            "::1",
            "::",
            "fe80::1",
            "fc00::1",
            "fd12:3456::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.5",
            "::ffff:169.254.169.254",
            "::ffff:100.64.0.10",
        ] {
            let ip: IpAddr = blocked.parse().unwrap();
            assert!(is_blocked_ip(ip), "expected blocked IP: {blocked}");
        }
        for allowed in ["93.184.216.34", "1.1.1.1", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111"] {
            let ip: IpAddr = allowed.parse().unwrap();
            assert!(!is_blocked_ip(ip), "expected public IP: {allowed}");
        }
        assert!(is_blocked_hostname("localhost"));
        assert!(is_blocked_hostname("sub.localhost"));
        assert!(is_blocked_hostname("metadata.google.internal"));
        assert!(!is_blocked_hostname("overtcms.com"));
    }

    #[test]
    fn redirect_validation_allows_301_302_303_307_308_and_blocks_bad_schemes() {
        for code in [301, 302, 303, 307, 308] {
            assert!(is_redirect_status(code));
        }
        assert!(!is_redirect_status(200));
        assert!(!is_redirect_status(304));

        let base = Url::parse("https://example.com/start").unwrap();
        assert_eq!(
            resolve_redirect_url(&base, "/next").unwrap().as_str(),
            "https://example.com/next"
        );
        assert_eq!(
            resolve_redirect_url(&base, "https://cdn.example.com/page").unwrap().as_str(),
            "https://cdn.example.com/page"
        );
        assert!(resolve_redirect_url(&base, "file:///etc/passwd").is_err());
        assert!(resolve_redirect_url(&base, "javascript:alert(1)").is_err());
    }

    #[tokio::test]
    async fn resolve_public_addrs_rejects_local_and_private_targets_before_connecting() {
        for bad in [
            "http://127.0.0.1:47821/",
            "http://localhost:4321/",
            "http://169.254.169.254/latest/meta-data/",
            "http://[::1]:8080/",
            "http://[::ffff:127.0.0.1]/",
            "http://100.64.0.5/",
            "file:///etc/passwd",
        ] {
            let u = Url::parse(bad).unwrap();
            assert!(resolve_public_addrs(&u).await.is_err(), "expected block for {bad}");
        }
    }

    #[test]
    fn extract_html_payload_captures_design_signals_and_strips_noise() {
        let html = r##"<!doctype html>
<html>
<head>
  <title>Atelier &amp; Co</title>
  <meta content="Editorial design studio" name="description">
  <meta name="theme-color" content="#18181b">
  <meta property="og:title" content="Atelier &amp; Co">
  <meta property="og:image" content="/og.jpg">
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Instrument+Serif&family=Inter:wght@400;600&display=swap">
  <style>
    :root { --accent: oklch(0.65 0.2 30); --ink: #111111; }
    body { font-family: 'Inter', sans-serif; color: var(--ink); background: rgb(250, 249, 246); }
  </style>
  <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Atelier"}</script>
  <script>console.log("ignore me");</script>
</head>
<body>
  <header>
    <nav>
      <a href="/work">Work</a>
      <a href="/about">About</a>
    </nav>
  </header>
  <main>
    <h1>Crafted digital systems</h1>
    <h2>Selected projects</h2>
    <p>Independent studio building fast web experiences.</p>
    <img src="/hero.jpg" alt="Studio showcase">
  </main>
</body>
</html>"##;
        let final_url = Url::parse("https://atelier.example/work").unwrap();
        let out = extract_html_payload(html, &final_url, 200, "text/html; charset=utf-8");
        assert_eq!(out["url"], "https://atelier.example/work");
        assert_eq!(out["title"], "Atelier & Co");
        assert_eq!(out["description"], "Editorial design studio");
        let text = out["text"].as_str().unwrap();
        assert!(text.contains("Crafted digital systems"));
        assert!(!text.contains("console.log"));
        assert!(!text.contains("oklch(0.65"));

        let design = &out["design"];
        assert_eq!(design["themeColor"], "#18181b");
        let fonts = design["fonts"].as_array().unwrap();
        assert!(fonts.iter().any(|f| f == "Instrument Serif"));
        assert!(fonts.iter().any(|f| f == "Inter"));
        let colors = design["colors"].as_array().unwrap();
        assert!(colors.iter().any(|c| c.as_str().unwrap().contains("--accent: oklch(0.65 0.2 30)")));
        assert!(colors.iter().any(|c| c == "rgb(250, 249, 246)"));
        assert_eq!(design["headings"][0], "H1: Crafted digital systems");
        assert_eq!(design["navLinks"][0], "Work (/work)");
        assert_eq!(design["og"]["og:title"], "Atelier & Co");
        assert_eq!(design["og"]["og:image"], "/og.jpg");
        assert_eq!(design["jsonLd"][0]["@type"], "Organization");
        assert_eq!(design["images"][0]["url"], "https://atelier.example/hero.jpg");
        assert_eq!(design["images"][0]["alt"], "Studio showcase");
    }

    #[tokio::test]
    async fn fetch_follows_up_to_three_redirects_and_blocks_excess_or_ssrf_hops() {
        let mock_hop = |u: Url| async move {
            let host = clean_host(&u).unwrap_or_default();
            if host != "public.example" {
                resolve_public_addrs(&u).await?;
            }
            match u.path() {
                "/hop0" => Ok(HopResponse {
                    status: 301,
                    location: Some("/hop1".into()),
                    content_type: String::new(),
                    body: Vec::new(),
                }),
                "/hop1" => Ok(HopResponse {
                    status: 302,
                    location: Some("/hop2".into()),
                    content_type: String::new(),
                    body: Vec::new(),
                }),
                "/hop2" => Ok(HopResponse {
                    status: 308,
                    location: Some("/final".into()),
                    content_type: String::new(),
                    body: Vec::new(),
                }),
                "/final" => Ok(HopResponse {
                    status: 200,
                    location: None,
                    content_type: "text/html; charset=utf-8".into(),
                    body: b"<html><head><title>Final</title></head><body>Ok</body></html>".to_vec(),
                }),
                "/too-many" => Ok(HopResponse {
                    status: 307,
                    location: Some("/hop0".into()),
                    content_type: String::new(),
                    body: Vec::new(),
                }),
                "/to-metadata" => Ok(HopResponse {
                    status: 302,
                    location: Some("http://169.254.169.254/latest/meta-data/".into()),
                    content_type: String::new(),
                    body: Vec::new(),
                }),
                _ => Ok(HopResponse {
                    status: 404,
                    location: None,
                    content_type: String::new(),
                    body: Vec::new(),
                }),
            }
        };

        // 3 redirects -> succeeds and reports final resolved URL
        let ok = fetch_with("https://public.example/hop0", mock_hop)
            .await
            .expect("3 redirects should succeed");
        assert_eq!(ok["url"], "https://public.example/final");
        assert_eq!(ok["title"], "Final");

        // 4 redirects -> rejected
        let too_many = fetch_with("https://public.example/too-many", mock_hop).await;
        assert_eq!(too_many.unwrap_err().0, 403);

        // Redirect to metadata SSRF target -> blocked on hop 2
        let ssrf = fetch_with("https://public.example/to-metadata", mock_hop).await;
        assert_eq!(ssrf.unwrap_err().0, 403);
    }
}
