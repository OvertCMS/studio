//! What is wrong with a finished build that one page's review cannot see: links to pages that do
//! not exist, pages without a title or with another page's, pages the sitemap leaves out, forms
//! that post nowhere, sample addresses left in, broken SEO/AEO metadata, or wrong image loading.
//! Read from the built files alone, in plain sentences, so the assistant can fix them before
//! anyone publishes. Never blocks a build.

use regex::Regex;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

const MAX_PAGES: usize = 400;
const MAX_PROBLEMS: usize = 20;

macro_rules! re {
    ($s:expr) => {{
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| Regex::new($s).expect("site check"))
    }};
}

fn files_of(dist: &Path) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let mut stack = vec![dist.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for ent in fs::read_dir(&dir).into_iter().flatten().flatten() {
            let Ok(ft) = ent.file_type() else { continue };
            if ft.is_dir() {
                stack.push(ent.path());
            } else if let Ok(rel) = ent.path().strip_prefix(dist) {
                out.insert(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    out
}

/// `about/index.html` and `about.html` are both at `/about`.
fn address_of(file: &str) -> String {
    let p = file.strip_suffix("index.html").or_else(|| file.strip_suffix(".html")).unwrap_or(file);
    format!("/{}", p.trim_matches('/'))
}

fn decoded(path: &str) -> String {
    percent_encoding::percent_decode_str(path).decode_utf8_lossy().into_owned()
}

/// "/a, /b and 3 more".
fn some(pages: &BTreeSet<String>) -> String {
    let shown: Vec<&str> = pages.iter().take(4).map(String::as_str).collect();
    match pages.len().saturating_sub(4) {
        0 => shown.join(", "),
        n => format!("{} and {n} more", shown.join(", ")),
    }
}

fn attrs_of(tag: &str) -> HashMap<String, String> {
    let trimmed = tag.trim_end_matches('>').trim_end_matches('/').trim();
    let rest = re!(r"^<[a-zA-Z0-9-]+").replace(trimmed, "");
    let mut map = HashMap::new();
    for c in re!(r#"(?s)([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?"#).captures_iter(&rest) {
        let k = c[1].to_ascii_lowercase();
        let v = c.get(2).or_else(|| c.get(3)).or_else(|| c.get(4)).map_or("", |m| m.as_str()).to_string();
        map.insert(k, v);
    }
    map
}

fn is_placeholder_host_or_email(text: &str) -> Option<String> {
    let re = re!(r"(?i)(?:^|[@./\s])(?:[a-z0-9-]+\.)*(example\.(?:com|org|net)|[a-z0-9-]+\.(?:test|example))(?:$|[:/?#\s])");
    re.captures(text).and_then(|c| c.get(1)).map(|m| m.as_str().to_ascii_lowercase())
}

fn json_placeholder(val: &Value) -> Option<String> {
    match val {
        Value::String(s) => is_placeholder_host_or_email(s),
        Value::Array(arr) => arr.iter().find_map(json_placeholder),
        Value::Object(map) => map.values().find_map(json_placeholder),
        _ => None,
    }
}

fn normalize_sitemap_loc(raw: &str) -> String {
    let p = url::Url::parse(raw)
        .map(|u| u.path().to_string())
        .unwrap_or_else(|_| raw.to_string());
    format!("/{}", decoded(&p).trim_matches('/'))
}

fn load_sitemap_paths(dist: &Path) -> Option<HashSet<String>> {
    let primary = fs::read_to_string(dist.join("sitemap.xml"))
        .or_else(|_| fs::read_to_string(dist.join("sitemap-index.xml")))
        .ok()?;
    let loc_re = re!(r"(?is)<loc>\s*([^<\s]+)\s*</loc>");
    if re!(r"(?i)<sitemapindex\b").is_match(&primary) {
        let mut paths = HashSet::new();
        for c in loc_re.captures_iter(&primary).take(20) {
            let rel = url::Url::parse(&c[1])
                .map(|u| u.path().to_string())
                .unwrap_or_else(|_| c[1].to_string());
            let rel_trimmed = rel.trim_start_matches('/');
            if rel_trimmed.is_empty() || rel_trimmed.contains("..") {
                continue;
            }
            if let Ok(child_xml) = fs::read_to_string(dist.join(rel_trimmed)) {
                for child_cap in loc_re.captures_iter(&child_xml) {
                    paths.insert(normalize_sitemap_loc(&child_cap[1]));
                }
            }
        }
        return Some(paths);
    }
    let paths: HashSet<String> = loc_re.captures_iter(&primary).map(|c| normalize_sitemap_loc(&c[1])).collect();
    Some(paths)
}

fn robots_disallows_root(robots_txt: &str) -> bool {
    let mut in_wildcard_ua = false;
    for raw_line in robots_txt.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("User-agent:").or_else(|| line.strip_prefix("user-agent:")) {
            in_wildcard_ua = rest.trim() == "*";
        } else if in_wildcard_ua {
            if let Some((k, v)) = line.split_once(':') {
                if k.trim().eq_ignore_ascii_case("disallow") && v.trim() == "/" {
                    return true;
                }
            }
        }
    }
    false
}

pub fn problems(dist: &Path) -> Vec<String> {
    let files = files_of(dist);
    let redirects: HashSet<String> = fs::read_to_string(dist.join("_redirects"))
        .unwrap_or_default()
        .lines()
        .filter_map(|l| l.split_whitespace().next())
        .filter(|p| p.starts_with('/'))
        .map(|p| p.trim_end_matches('/').to_string())
        .collect();
    let exists = |path: &str| {
        let p = path.trim_matches('/');
        p.is_empty() || files.contains(p) || files.contains(&format!("{p}/index.html")) || files.contains(&format!("{p}.html")) || redirects.contains(&format!("/{p}"))
    };
    let sitemap = load_sitemap_paths(dist);

    let mut dead: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut anchors: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut samples: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut titles: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let (
        mut untitled,
        mut undescribed,
        mut headings,
        mut unlisted,
        mut empty,
        mut idle,
        mut canonical_slash,
        mut missing_social,
        mut jsonld_invalid,
        mut jsonld_unescaped,
        mut jsonld_no_graph,
        mut jsonld_placeholder,
        mut img_missing_alt,
        mut img_missing_dims,
        mut img_hero_lazy,
        mut img_hero_no_priority,
        mut img_below_eager,
    ) = (
        BTreeSet::new(),
        BTreeSet::new(),
        BTreeSet::new(),
        BTreeSet::new(),
        BTreeSet::new(),
        BTreeSet::new(),
        BTreeSet::new(),
        BTreeSet::new(),
        BTreeSet::new(),
        BTreeSet::new(),
        BTreeSet::new(),
        BTreeSet::new(),
        BTreeSet::new(),
        BTreeSet::new(),
        BTreeSet::new(),
        BTreeSet::new(),
        BTreeSet::new(),
    );
    let mut has_indexable_pages = false;

    for file in files.iter().filter(|f| f.ends_with(".html")).take(MAX_PAGES) {
        let Ok(raw) = fs::read_to_string(dist.join(file)) else { continue };
        let page = address_of(file);

        // Extract JSON-LD before stripping <script> blocks.
        let mut page_jsonld_blocks: Vec<String> = Vec::new();
        for c in re!(r#"(?is)<script\b[^>]*\btype\s*=\s*(?:"application/ld\+json"|'application/ld\+json'|application/ld\+json)[^>]*>(.*?)</script>"#).captures_iter(&raw) {
            page_jsonld_blocks.push(c[1].to_string());
        }

        // What scripts, styles and comments say is not the page.
        let html = re!(r"(?is)<script\b.*?</script>|<style\b.*?</style>|<!--.*?-->").replace_all(&raw, "");
        // A page that only sends the visitor on.
        if re!(r#"(?i)<meta[^>]+http-equiv\s*=\s*["']?refresh"#).is_match(&html) {
            continue;
        }
        let ids: HashSet<&str> = re!(r#"(?i)<[a-z][^>]*?\s(?:id|name)\s*=\s*["']([^"']+)["']"#).captures_iter(&html).filter_map(|c| c.get(1)).map(|m| m.as_str()).collect();
        for c in re!(r#"(?i)<([a-z][a-z0-9-]*)\b[^>]*?\s(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')"#).captures_iter(&html) {
            let tag = c[1].to_ascii_lowercase();
            let link = c.get(2).or_else(|| c.get(3)).map_or("", |m| m.as_str()).trim().replace("&amp;", "&");
            if tag == "a" && (link.is_empty() || link == "#") {
                empty.insert(page.clone());
            } else if let Some(id) = link.strip_prefix('#') {
                if !id.is_empty() && !id.eq_ignore_ascii_case("top") && !ids.contains(id) && !ids.contains(decoded(id).as_str()) {
                    anchors.entry(link.clone()).or_default().insert(page.clone());
                }
            } else if link.starts_with('/') && !link.starts_with("//") {
                let path = decoded(link.split(['?', '#']).next().unwrap_or("/"));
                // The Core's own addresses, answered by it and not by a file.
                if !path.starts_with("/delivery/") && !path.starts_with("/__") && !exists(&path) {
                    dead.entry(path).or_default().insert(page.clone());
                }
            } else if tag == "a" {
                if let Some(host) = url::Url::parse(&link).ok().and_then(|u| u.host_str().map(str::to_string)) {
                    if host.ends_with(".test") || host.ends_with(".example") || ["example.com", "example.org", "example.net"].iter().any(|h| host == *h || host.ends_with(&format!(".{h}"))) {
                        samples.entry(host).or_default().insert(page.clone());
                    }
                }
            }
        }
        for form in re!(r"(?is)<form\b[^>]*>").find_iter(&html) {
            if !re!(r#"(?i)\s(?:action\s*=\s*["']?[^"'\s>]|method\s*=\s*["']?dialog|role\s*=\s*["']?search)"#).is_match(form.as_str()) {
                idle.insert(page.clone());
            }
        }
        // Pages kept out of search need no title of their own, description or sitemap line.
        if page == "/404" || re!(r#"(?i)<meta[^>]+name\s*=\s*["']robots["'][^>]*noindex"#).is_match(&html) {
            continue;
        }
        has_indexable_pages = true;

        let title = re!(r"(?is)<title[^>]*>(.*?)</title>").captures(&html).map(|c| c[1].trim().to_string()).unwrap_or_default();
        if title.is_empty() {
            untitled.insert(page.clone());
        } else {
            titles.entry(title).or_default().insert(page.clone());
        }

        let mut has_description = false;
        let mut has_og_title = false;
        let mut has_og_type = false;
        let mut has_twitter_card = false;
        let mut has_twitter_title = false;
        for m in re!(r"(?is)<meta\b[^>]*>").find_iter(&html) {
            let attrs = attrs_of(m.as_str());
            let content = attrs.get("content").map(String::as_str).unwrap_or("").trim();
            if content.is_empty() {
                continue;
            }
            if let Some(name) = attrs.get("name").map(|s| s.to_ascii_lowercase()) {
                match name.as_str() {
                    "description" => has_description = true,
                    "twitter:card" => has_twitter_card = true,
                    "twitter:title" => has_twitter_title = true,
                    _ => {}
                }
            }
            if let Some(prop) = attrs.get("property").map(|s| s.to_ascii_lowercase()) {
                match prop.as_str() {
                    "og:title" => has_og_title = true,
                    "og:type" => has_og_type = true,
                    _ => {}
                }
            }
        }
        if !has_description {
            undescribed.insert(page.clone());
        }
        if !(has_og_title && has_og_type && has_twitter_card && has_twitter_title) {
            missing_social.insert(page.clone());
        }

        for l in re!(r"(?is)<link\b[^>]*>").find_iter(&html) {
            let attrs = attrs_of(l.as_str());
            let is_canonical = attrs
                .get("rel")
                .is_some_and(|r| r.split_whitespace().any(|tok| tok.eq_ignore_ascii_case("canonical")));
            if !is_canonical {
                continue;
            }
            if let Some(href) = attrs.get("href").map(|s| s.trim()).filter(|s| !s.is_empty()) {
                if let Some(ph) = is_placeholder_host_or_email(href) {
                    samples.entry(ph).or_default().insert(page.clone());
                }
                let path = url::Url::parse(href)
                    .map(|u| u.path().to_string())
                    .unwrap_or_else(|_| href.split(['?', '#']).next().unwrap_or("").to_string());
                if path != "/" && path.ends_with('/') {
                    canonical_slash.insert(page.clone());
                }
            }
        }

        for ld_raw in &page_jsonld_blocks {
            if ld_raw.contains('<') || ld_raw.contains('>') {
                jsonld_unescaped.insert(page.clone());
            }
            match serde_json::from_str::<Value>(ld_raw.trim()) {
                Ok(val) => {
                    let has_graph = val.get("@graph").and_then(Value::as_array).is_some_and(|a| !a.is_empty());
                    if !has_graph {
                        jsonld_no_graph.insert(page.clone());
                    }
                    if json_placeholder(&val).is_some() {
                        jsonld_placeholder.insert(page.clone());
                    }
                }
                Err(_) => {
                    jsonld_invalid.insert(page.clone());
                }
            }
        }

        if re!(r"(?i)<h1\b").find_iter(&html).count() != 1 {
            headings.insert(page.clone());
        }
        if sitemap.as_ref().is_some_and(|s| !s.is_empty() && !s.contains(&page)) {
            unlisted.insert(page.clone());
        }

        // Image alt/dimensions check across the whole page.
        for im in re!(r"(?is)<img\b[^>]*>").find_iter(&html) {
            let attrs = attrs_of(im.as_str());
            if !attrs.contains_key("alt") {
                img_missing_alt.insert(page.clone());
            }
            let has_wh = attrs.get("width").is_some_and(|v| !v.trim().is_empty())
                && attrs.get("height").is_some_and(|v| !v.trim().is_empty());
            let has_aspect = attrs.get("style").is_some_and(|s| s.to_ascii_lowercase().contains("aspect-ratio"));
            if !has_wh && !has_aspect {
                img_missing_dims.insert(page.clone());
            }
        }

        // Hero LCP vs below-the-fold image loading inside main/body content (excluding header/nav/footer chrome).
        let body_area = re!(r"(?is)<main\b[^>]*>.*?</main>")
            .find(&html)
            .map(|m| m.as_str().to_string())
            .unwrap_or_else(|| re!(r"(?is)<header\b.*?</header>|<nav\b.*?</nav>|<footer\b.*?</footer>").replace_all(&html, "").to_string());
        let has_sections = re!(r"(?i)<section\b").is_match(&body_area);
        let mut section_idx: usize = 0;
        let mut content_img_idx: usize = 0;
        let mut saw_first_section = false;
        let mut checked_hero = false;
        for m in re!(r"(?is)<section\b[^>]*>|<img\b[^>]*>").find_iter(&body_area) {
            let tag = m.as_str();
            if tag.get(..8).is_some_and(|p| p.eq_ignore_ascii_case("<section")) {
                if saw_first_section {
                    section_idx += 1;
                } else {
                    saw_first_section = true;
                }
                continue;
            }
            let attrs = attrs_of(tag);
            let w = attrs.get("width").and_then(|s| s.trim().parse::<u32>().ok());
            let h = attrs.get("height").and_then(|s| s.trim().parse::<u32>().ok());
            if w.is_some_and(|v| v <= 64) && h.is_some_and(|v| v <= 64) {
                continue;
            }
            let loading = attrs.get("loading").map(|s| s.trim().to_ascii_lowercase()).unwrap_or_default();
            let fp = attrs.get("fetchpriority").map(|s| s.trim().to_ascii_lowercase()).unwrap_or_default();
            let in_hero_region = if has_sections { section_idx == 0 } else { content_img_idx == 0 };
            if !checked_hero && in_hero_region {
                checked_hero = true;
                if loading == "lazy" {
                    img_hero_lazy.insert(page.clone());
                }
                if fp != "high" {
                    img_hero_no_priority.insert(page.clone());
                }
            } else if !in_hero_region && loading != "lazy" {
                img_below_eager.insert(page.clone());
            }
            content_img_idx += 1;
        }
    }

    let mut out = vec![];
    for (to, on) in &dead {
        out.push(format!("Broken link to {to} (on {}): no such page or file in the build.", some(on)));
    }
    for (to, on) in &anchors {
        out.push(format!("Link to {to} goes nowhere (on {}): nothing on the page has that id.", some(on)));
    }
    let mut group = |pages: &BTreeSet<String>, what: &str| {
        if !pages.is_empty() {
            out.push(format!("{what}: {}.", some(pages)));
        }
    };
    group(&empty, "Links with no address (empty or \"#\")");
    group(&idle, "Forms with no action, so nothing a visitor sends is kept (create_form, then CoreForm or its submit address)");
    group(&untitled, "Pages without a title");
    group(&undescribed, "Pages without a meta description");
    group(&headings, "Pages without exactly one H1");
    group(&missing_social, "Pages missing Open Graph or Twitter meta tags (og:title, og:type, twitter:card, twitter:title)");
    group(&canonical_slash, "Canonical URLs ending with a trailing slash (must match trailingSlash: \"never\")");
    group(&jsonld_invalid, "Pages with invalid JSON-LD");
    group(&jsonld_unescaped, "Pages with unescaped < or > inside JSON-LD (use safeJsonLd)");
    group(&jsonld_no_graph, "Pages whose JSON-LD is missing a non-empty @graph array");
    group(&jsonld_placeholder, "Pages with placeholder domains or emails in JSON-LD (example.com, .test)");
    group(&img_missing_alt, "Pages with images missing an alt attribute");
    group(&img_missing_dims, "Pages with images missing width/height dimensions");
    group(&img_hero_lazy, "Pages where the hero LCP image uses loading=\"lazy\" (use eager)");
    group(&img_hero_no_priority, "Pages where the hero LCP image is missing fetchpriority=\"high\"");
    group(&img_below_eager, "Pages with below-the-fold images missing loading=\"lazy\"");
    group(&unlisted, "Pages missing from sitemap.xml (add code-only pages to STATIC_ROUTES)");
    for (title, on) in titles.iter().filter(|(_, on)| on.len() > 1) {
        out.push(format!("Same title \"{title}\" on {}.", some(on)));
    }
    if !samples.is_empty() {
        let hosts: BTreeSet<String> = samples.keys().cloned().collect();
        let on: BTreeSet<String> = samples.values().flatten().cloned().collect();
        out.push(format!("Links to sample addresses ({}) on {}: replace them before publishing.", some(&hosts), some(&on)));
    }
    if has_indexable_pages {
        if let Ok(robots) = fs::read_to_string(dist.join("robots.txt")) {
            if robots_disallows_root(&robots) {
                out.push("robots.txt blocks search crawlers (Disallow: /): check Visibility settings or robots.txt.".to_string());
            }
        }
    }
    if dist.join("llms.txt").is_file() {
        if let Ok(llms) = fs::read_to_string(dist.join("llms.txt")) {
            let trimmed = llms.trim();
            let lower = trimmed.to_ascii_lowercase();
            if trimmed.len() < 20 {
                out.push("llms.txt is present but empty or incomplete.".to_string());
            } else if lower.starts_with("<!doctype") || lower.starts_with("<html") {
                out.push("llms.txt contains HTML instead of plain text/Markdown.".to_string());
            } else if !trimmed.lines().any(|l| l.trim_start().starts_with('#')) {
                out.push("llms.txt should include a Markdown # heading describing the site.".to_string());
            } else if let Some(ph) = is_placeholder_host_or_email(trimmed) {
                out.push(format!("llms.txt contains placeholder address ({ph}): replace it before publishing."));
            }
        }
    }
    if out.len() > MAX_PROBLEMS {
        let more = out.len() - MAX_PROBLEMS;
        out.truncate(MAX_PROBLEMS);
        out.push(format!("…and {more} more. Fix these and build again to see them."));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("studio-sitecheck-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn write(dir: &Path, p: &str, s: &str) {
        let f = dir.join(p);
        fs::create_dir_all(f.parent().unwrap()).unwrap();
        fs::write(f, s).unwrap();
    }

    fn valid_head(t: &str, canonical: &str) -> String {
        format!(
            r#"<title>{t}</title><meta content="About {t}" name="description"><link rel="canonical" href="{canonical}"><meta property="og:title" content="{t}"><meta property="og:type" content="website"><meta name="twitter:card" content="summary"><meta name="twitter:title" content="{t}"><script type="application/ld+json">{{"@context":"https://schema.org","@graph":[{{"@type":"WebPage","name":"{t}\u003c/script\u003e"}}]}}</script>"#
        )
    }

    #[test]
    fn finds_what_breaks_across_pages_and_nothing_else() {
        let dir = temp_dir("core");
        write(
            &dir,
            "index.html",
            &format!(
                r##"{}<main><section><h1 id="hi">Hi</h1><a href="/about">A</a><a href="/about/?x=1#team">B</a><a href="#hi">C</a><a href="/old">R</a><img src="/caf%C3%A9.png" alt="Cafe" width="1200" height="800" fetchpriority="high"><a href="/delivery/v1/media/x">M</a><a href="https://real.com">E</a><pre>&lt;a href="/not-a-link"&gt;</pre><script>const s = '<a href="/nor-this">';</script><form action="https://c/forms/x/submissions" method="post"></form><form method="dialog"></form></section><section><img src="/caf%C3%A9.png" alt="Detail" width="600" height="400" loading="lazy"></section></main>"##,
                valid_head("Home", "https://a.com/")
            ),
        );
        write(&dir, "about/index.html", &format!("{}<h1>About</h1>", valid_head("About", "https://a.com/about")));
        write(&dir, "404.html", "<p>Nothing here</p>");
        write(&dir, "café.png", "x");
        write(&dir, "_redirects", "/old /about 301\n");
        write(&dir, "robots.txt", "User-agent: *\nAllow: /\n");
        write(&dir, "sitemap.xml", "<urlset><url><loc>https://a.com/</loc></url><url><loc>https://a.com/about</loc></url></urlset>");
        assert_eq!(problems(&dir), Vec::<String>::new());

        write(
            &dir,
            "pricing.html",
            &format!(
                r##"{}<h2>No h1</h2><a href="/gone">G</a><a href="#nope">N</a><a href="#">E</a><a href="https://shop.test/x">S</a><form><input></form>"##,
                valid_head("About", "https://a.com/pricing")
            ),
        );
        let all = problems(&dir).join("\n");
        for want in [
            "Broken link to /gone (on /pricing)",
            "Link to #nope",
            "Links with no address (empty or \"#\"): /pricing",
            "Forms with no action",
            "exactly one H1: /pricing",
            "missing from sitemap.xml",
            "Same title \"About\" on /about, /pricing",
            "sample addresses (shop.test) on /pricing",
        ] {
            assert!(all.contains(want), "{want}\n{all}");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn checks_seo_aeo_social_jsonld_canonical_robots_llms_and_images() {
        let dir = temp_dir("seo");
        // Missing OG/Twitter, trailing slash canonical, invalid JSON-LD & placeholder JSON-LD, bad images, Disallow: /, bad llms.txt.
        write(
            &dir,
            "index.html",
            r#"<title>Home</title><meta name="description" content="Desc"><link rel="canonical" href="https://real.com/home/"><script type="application/ld+json">{"@context":"https://schema.org","url":"https://example.com","html":"<b>x</b>"}</script><main><section><h1>Home</h1><img src="/hero.jpg" loading="lazy"></section><section><img src="/card.jpg" alt="Card" width="400" height="300"></section></main>"#,
        );
        write(&dir, "hero.jpg", "x");
        write(&dir, "card.jpg", "x");
        write(&dir, "robots.txt", "User-agent: *\nDisallow: /\n");
        write(&dir, "llms.txt", "<html><body>not llms</body></html>");
        write(&dir, "sitemap-index.xml", "<sitemapindex><sitemap><loc>https://real.com/sitemap-0.xml</loc></sitemap></sitemapindex>");
        write(&dir, "sitemap-0.xml", "<urlset><url><loc>https://real.com/</loc></url></urlset>");

        let all = problems(&dir).join("\n");
        for want in [
            "missing Open Graph or Twitter meta tags",
            "Canonical URLs ending with a trailing slash",
            "unescaped < or > inside JSON-LD",
            "missing a non-empty @graph",
            "placeholder domains or emails in JSON-LD",
            "images missing an alt attribute",
            "images missing width/height dimensions",
            "hero LCP image uses loading=\"lazy\"",
            "hero LCP image is missing fetchpriority=\"high\"",
            "below-the-fold images missing loading=\"lazy\"",
            "robots.txt blocks search crawlers",
            "llms.txt contains HTML",
        ] {
            assert!(all.contains(want), "missing '{want}' in:\n{all}");
        }

        // Valid llms.txt with placeholder fails; removing llms.txt produces zero llms errors.
        write(&dir, "llms.txt", "# Real Site\n\nContact hello@example.com for support.\n");
        assert!(problems(&dir).join("\n").contains("llms.txt contains placeholder address"));

        fs::remove_file(dir.join("llms.txt")).unwrap();
        assert!(!problems(&dir).join("\n").contains("llms.txt"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn allows_robots_disallow_when_all_pages_are_noindex_and_sitemap_index_coverage() {
        let dir = temp_dir("noindex");
        write(
            &dir,
            "index.html",
            &format!(
                r#"<meta name="robots" content="noindex, nofollow">{}<h1>Staging</h1>"#,
                valid_head("Staging", "https://staging.real.com/")
            ),
        );
        write(&dir, "robots.txt", "User-agent: *\nDisallow: /\n");
        assert_eq!(problems(&dir), Vec::<String>::new());

        // When indexable and sitemap-index.xml exists, unlisted routes are flagged.
        write(
            &dir,
            "index.html",
            &format!("{}<h1>Home</h1>", valid_head("Home", "https://real.com/")),
        );
        write(&dir, "about.html", &format!("{}<h1>About</h1>", valid_head("About", "https://real.com/about")));
        write(&dir, "robots.txt", "User-agent: *\nAllow: /\n");
        write(&dir, "sitemap-index.xml", "<sitemapindex><sitemap><loc>https://real.com/sitemap-0.xml</loc></sitemap></sitemapindex>");
        write(&dir, "sitemap-0.xml", "<urlset><url><loc>https://real.com/</loc></url></urlset>");
        let out = problems(&dir).join("\n");
        assert!(out.contains("missing from sitemap.xml") && out.contains("/about"), "{out}");

        let _ = fs::remove_dir_all(&dir);
    }
}
