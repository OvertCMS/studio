//! What is wrong with a finished build that one page's review cannot see: links to pages that do
//! not exist, pages without a title or with another page's, pages the sitemap leaves out, forms
//! that post nowhere, sample addresses left in. Read from the built files alone, in plain
//! sentences, so the assistant can fix them before anyone publishes. Never blocks a build.

use regex::Regex;
use std::collections::{BTreeMap, BTreeSet, HashSet};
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
    let sitemap: Option<HashSet<String>> = fs::read_to_string(dist.join("sitemap.xml")).ok().map(|xml| {
        re!(r"(?i)<loc>\s*([^<\s]+)\s*</loc>")
            .captures_iter(&xml)
            .map(|c| url::Url::parse(&c[1]).map(|u| u.path().to_string()).unwrap_or_else(|_| c[1].to_string()))
            .map(|p| format!("/{}", decoded(&p).trim_matches('/')))
            .collect()
    });

    let mut dead: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut anchors: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut samples: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut titles: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let (mut untitled, mut undescribed, mut headings, mut unlisted, mut empty, mut idle) = (BTreeSet::new(), BTreeSet::new(), BTreeSet::new(), BTreeSet::new(), BTreeSet::new(), BTreeSet::new());

    for file in files.iter().filter(|f| f.ends_with(".html")).take(MAX_PAGES) {
        let Ok(raw) = fs::read_to_string(dist.join(file)) else { continue };
        let page = address_of(file);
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
        let title = re!(r"(?is)<title[^>]*>(.*?)</title>").captures(&html).map(|c| c[1].trim().to_string()).unwrap_or_default();
        if title.is_empty() {
            untitled.insert(page.clone());
        } else {
            titles.entry(title).or_default().insert(page.clone());
        }
        if !re!(r#"(?i)<meta[^>]+name\s*=\s*["']description["'][^>]*content\s*=\s*["'][^"']"#).is_match(&html) {
            undescribed.insert(page.clone());
        }
        if re!(r"(?i)<h1\b").find_iter(&html).count() != 1 {
            headings.insert(page.clone());
        }
        if sitemap.as_ref().is_some_and(|s| !s.is_empty() && !s.contains(&page)) {
            unlisted.insert(page.clone());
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
    group(&unlisted, "Pages missing from sitemap.xml (add code-only pages to STATIC_ROUTES)");
    for (title, on) in titles.iter().filter(|(_, on)| on.len() > 1) {
        out.push(format!("Same title \"{title}\" on {}.", some(on)));
    }
    if !samples.is_empty() {
        let hosts: BTreeSet<String> = samples.keys().cloned().collect();
        let on: BTreeSet<String> = samples.values().flatten().cloned().collect();
        out.push(format!("Links to sample addresses ({}) on {}: replace them before publishing.", some(&hosts), some(&on)));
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

    #[test]
    fn finds_what_breaks_across_pages_and_nothing_else() {
        let dir = std::env::temp_dir().join(format!("studio-sitecheck-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let put = |p: &str, s: &str| {
            let f = dir.join(p);
            fs::create_dir_all(f.parent().unwrap()).unwrap();
            fs::write(f, s).unwrap();
        };
        let head = |t: &str| format!(r#"<title>{t}</title><meta name="description" content="About {t}">"#);
        put("index.html", &format!(r##"{}<h1 id="hi">Hi</h1><a href="/about">A</a><a href="/about/?x=1#team">B</a><a href="#hi">C</a><a href="/old">R</a><img src="/caf%C3%A9.png"><a href="/delivery/v1/media/x">M</a><a href="https://real.com">E</a><pre>&lt;a href="/not-a-link"&gt;</pre><script>const s = '<a href="/nor-this">';</script><form action="https://c/forms/x/submissions" method="post"></form><form method="dialog"></form>"##, head("Home")));
        put("about/index.html", &format!("{}<h1>About</h1>", head("About")));
        put("404.html", "<p>Nothing here</p>");
        put("café.png", "x");
        put("_redirects", "/old /about 301\n");
        put("sitemap.xml", "<urlset><url><loc>https://a.com/</loc></url><url><loc>https://a.com/about</loc></url></urlset>");
        assert_eq!(problems(&dir), Vec::<String>::new());

        put("pricing.html", &format!(r##"{}<h2>No h1</h2><a href="/gone">G</a><a href="#nope">N</a><a href="#">E</a><a href="https://shop.test/x">S</a><form><input></form>"##, head("About")));
        let all = problems(&dir).join("\n");
        for want in ["Broken link to /gone (on /pricing)", "Link to #nope", "Links with no address (empty or \"#\"): /pricing", "Forms with no action", "exactly one H1: /pricing", "missing from sitemap.xml", "Same title \"About\" on /about, /pricing", "sample addresses (shop.test) on /pricing"] {
            assert!(all.contains(want), "{want}\n{all}");
        }
        let _ = fs::remove_dir_all(&dir);
    }
}
