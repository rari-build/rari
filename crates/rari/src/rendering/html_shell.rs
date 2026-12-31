use std::{
    env,
    fmt::Write,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use cow_utils::CowUtils;
use dashmap::DashMap;
use parking_lot::RwLock;
use rustc_hash::FxHashSet;
use tokio::fs;

use crate::{error::RariError, server::routing::app_router::AppRouteMatch};

pub(crate) const CLIENT_HEAD_FILE: &str = "rari-client-head.html";

static CLIENT_HEADS: LazyLock<DashMap<PathBuf, String>> = LazyLock::new(DashMap::new);

static DEV_LAYOUT_CSS: LazyLock<RwLock<String>> =
    LazyLock::new(|| RwLock::new(env::var("RARI_DEV_LAYOUT_CSS").unwrap_or_default()));

pub(crate) fn set_dev_layout_css(hrefs: &[String]) {
    *DEV_LAYOUT_CSS.write() = hrefs.join(",");
}

pub(crate) async fn load_client_head_file(public_dir: &Path, use_cache: bool) -> Option<String> {
    let path = public_dir.join(CLIENT_HEAD_FILE);
    if use_cache && let Some(cached) = CLIENT_HEADS.get(&path) {
        return Some(cached.value().clone());
    }

    match fs::read_to_string(&path).await {
        Ok(content) => {
            if use_cache {
                CLIENT_HEADS.insert(path, content.clone());
            }
            Some(content)
        }
        Err(_) => {
            tracing::warn!(path = %path.display(), "Client head file not found");
            None
        }
    }
}

fn split_head_inject_units(tags: &str) -> Vec<String> {
    let mut units = Vec::new();
    let mut rest = tags.trim();

    while !rest.is_empty() {
        let trimmed = rest.trim_start();
        if trimmed.is_empty() {
            break;
        }

        let trimmed_lower = trimmed.to_ascii_lowercase();
        if trimmed_lower.starts_with("<script") {
            const CLOSE: &str = "</script>";
            if let Some(rel) = trimmed_lower.find(CLOSE) {
                let end = rel + CLOSE.len();
                units.push(trimmed[..end].trim_end().to_string());
                rest = &trimmed[end..];
                continue;
            }
        }

        if let Some(nl) = trimmed.find('\n') {
            let line = trimmed[..nl].trim();
            if !line.is_empty() {
                units.push(line.to_string());
            }
            rest = &trimmed[nl + 1..];
        } else {
            units.push(trimmed.to_string());
            break;
        }
    }

    units
}

fn find_closing_head_tag(html: &str) -> Option<usize> {
    const HEAD_CLOSE: &[u8] = b"</head>";
    const RAW_TAGS: &[(&[u8], &[u8])] = &[
        (b"<script", b"</script>"),
        (b"<style", b"</style>"),
        (b"<title", b"</title>"),
        (b"<textarea", b"</textarea>"),
        (b"<noscript", b"</noscript>"),
    ];

    enum ScanState {
        Data,
        Comment,
        RawText { close: &'static [u8] },
    }

    let bytes = html.as_bytes();
    let mut i = 0;
    let mut state = ScanState::Data;

    while i < bytes.len() {
        match state {
            ScanState::Data => {
                if bytes[i..].starts_with(b"<!--") {
                    state = ScanState::Comment;
                    i += 4;
                    continue;
                }

                if i + HEAD_CLOSE.len() <= bytes.len()
                    && bytes[i..i + HEAD_CLOSE.len()].eq_ignore_ascii_case(HEAD_CLOSE)
                {
                    return Some(i);
                }

                let mut entered_raw = false;
                for &(open, close) in RAW_TAGS {
                    if i + open.len() > bytes.len()
                        || !bytes[i..i + open.len()].eq_ignore_ascii_case(open)
                    {
                        continue;
                    }
                    let after = i + open.len();
                    let boundary_ok = after >= bytes.len()
                        || matches!(bytes[after], b'>' | b'/' | b' ' | b'\t' | b'\n' | b'\r');
                    if !boundary_ok {
                        continue;
                    }
                    let gt_rel = bytes[i..].iter().position(|&b| b == b'>')?;
                    let gt = i + gt_rel;
                    let open_end = gt + 1;
                    if gt >= 1 && bytes[gt - 1] == b'/' {
                        i = open_end;
                    } else {
                        state = ScanState::RawText { close };
                        i = open_end;
                    }
                    entered_raw = true;
                    break;
                }
                if entered_raw {
                    continue;
                }

                i += 1;
            }
            ScanState::Comment => {
                if i + 2 < bytes.len() && &bytes[i..i + 3] == b"-->" {
                    state = ScanState::Data;
                    i += 3;
                } else {
                    i += 1;
                }
            }
            ScanState::RawText { close } => {
                if i + close.len() <= bytes.len()
                    && bytes[i..i + close.len()].eq_ignore_ascii_case(close)
                {
                    state = ScanState::Data;
                    i += close.len();
                } else {
                    i += 1;
                }
            }
        }
    }

    None
}

pub fn escape_html(text: &str) -> String {
    text.cow_replace('&', "&amp;")
        .cow_replace('<', "&lt;")
        .cow_replace('>', "&gt;")
        .cow_replace('"', "&quot;")
        .cow_replace('\'', "&#39;")
        .into_owned()
}

pub struct HtmlShell {
    public_dir: PathBuf,
}

pub(crate) fn starts_with_ignore_ascii_case(html: &str, prefix: &str) -> bool {
    html.trim_start()
        .as_bytes()
        .get(..prefix.len())
        .is_some_and(|head| head.eq_ignore_ascii_case(prefix.as_bytes()))
}

#[cfg(test)]
pub(crate) fn inject_head_tags(template: &str, tags: &str) -> String {
    inject_head_tags_into(template.to_string(), tags)
}

pub(crate) fn inject_head_tags_into(mut document: String, tags: &str) -> String {
    let tags = tags.trim();
    if tags.is_empty() {
        return document;
    }

    let tag_block = split_head_inject_units(tags)
        .into_iter()
        .filter(|unit| !document.contains(unit.as_str()))
        .collect::<Vec<_>>()
        .join("\n");

    if tag_block.is_empty() {
        return document;
    }

    let tag_block = format!("{tag_block}\n");
    let insert_at = find_closing_head_tag(&document).unwrap_or(0);
    document.insert_str(insert_at, &tag_block);
    document
}

pub(crate) fn inject_css_links(template: &str, css_links: &[String]) -> String {
    inject_css_links_into(template.to_string(), css_links)
}

pub(crate) fn inject_css_links_into(mut result: String, css_links: &[String]) -> String {
    if css_links.is_empty() {
        return result;
    }

    let mut stylesheet_links = Vec::new();
    let mut preload_links = Vec::new();

    let head_end = find_closing_head_tag(&result);
    let head = &result[..head_end.unwrap_or(result.len())];

    for href in css_links {
        if let Some(font_url) = href.strip_prefix("preload:") {
            if HtmlShell::template_has_href(head, font_url) {
                continue;
            }
            let type_attr = if font_url.ends_with(".woff") {
                "font/woff"
            } else if font_url.ends_with(".ttf") {
                "font/ttf"
            } else if font_url.ends_with(".otf") {
                "font/otf"
            } else {
                "font/woff2"
            };
            preload_links.push(format!(
                r#"<link rel="preload" href="{}" as="font" type="{}" crossorigin>"#,
                HtmlShell::escape_html_attribute(font_url),
                type_attr
            ));
        } else if !HtmlShell::template_has_href(head, href) {
            stylesheet_links.push(format!(
                r#"<link rel="stylesheet" href="{}">"#,
                HtmlShell::escape_html_attribute(href)
            ));
        }
    }

    if preload_links.is_empty() && stylesheet_links.is_empty() {
        return result;
    }

    let Some(head_end) = head_end else {
        let mut combined = Vec::with_capacity(preload_links.len() + stylesheet_links.len());
        combined.extend(preload_links);
        combined.extend(stylesheet_links);
        let block = format!("{}\n", combined.join("\n"));
        result.insert_str(0, &block);
        return result;
    };

    let preload_at = HtmlShell::first_stylesheet_link_offset(head).unwrap_or(head_end);

    if !stylesheet_links.is_empty() {
        result.insert_str(head_end, &format!("{}\n", stylesheet_links.join("\n")));
    }

    if !preload_links.is_empty() {
        result.insert_str(preload_at, &format!("{}\n", preload_links.join("\n")));
    }

    result
}

impl HtmlShell {
    pub fn new(public_dir: PathBuf) -> Self {
        Self { public_dir }
    }

    pub async fn load_template(
        &self,
        cache_enabled: bool,
        is_dev_mode: bool,
        vite_host: &str,
        vite_port: u16,
    ) -> Result<String, RariError> {
        if is_dev_mode {
            return Ok(Self::generate_dev_client_head(vite_host, vite_port));
        }

        Ok(load_client_head_file(&self.public_dir, cache_enabled).await.unwrap_or_default())
    }

    pub(crate) fn browser_vite_host(host: &str) -> &str {
        match host {
            "0.0.0.0" | "::" | "[::]" => "localhost",
            other => other,
        }
    }

    pub(crate) fn format_vite_origin_host(host: &str) -> String {
        let host = Self::browser_vite_host(host);
        if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]")
        } else {
            host.to_string()
        }
    }

    pub(crate) fn generate_dev_client_head(vite_host: &str, vite_port: u16) -> String {
        Self::generate_dev_client_head_with_css(
            vite_host,
            vite_port,
            Some(DEV_LAYOUT_CSS.read().as_str()),
        )
    }

    pub(crate) fn generate_dev_client_head_with_css(
        vite_host: &str,
        vite_port: u16,
        layout_css: Option<&str>,
    ) -> String {
        let host = Self::format_vite_origin_host(vite_host);
        let mut head = String::new();

        if let Some(css_list) = layout_css {
            for href in css_list.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                let url = if href.starts_with("http://") || href.starts_with("https://") {
                    href.to_string()
                } else if href.starts_with('/') {
                    format!("http://{host}:{vite_port}{href}")
                } else {
                    format!("http://{host}:{vite_port}/{href}")
                };
                let _ = write!(head, r#"<link rel="stylesheet" href="{url}" />"#);
                head.push('\n');
            }
        }

        let _ = write!(
            head,
            r#"<script type="module">
import {{ injectIntoGlobalHook }} from 'http://{host}:{vite_port}/@react-refresh'
injectIntoGlobalHook(window)
window.$RefreshReg$ = () => {{}}
window.$RefreshSig$ = () => type => type
window.__vite_plugin_react_preamble_installed__ = true
</script>
<script type="module" src="http://{host}:{vite_port}/@vite/client"></script>
<script type="module">
import 'http://{host}:{vite_port}/@id/virtual:rari-entry-client';
</script>
"#
        );
        head
    }

    pub(crate) fn client_head_fragment(template: &str) -> &str {
        if let Some(start) = template.find("<head>")
            && let Some(end) = template.find("</head>")
            && end >= start + 6
        {
            return &template[start + 6..end];
        }
        template
    }

    pub(crate) fn css_links_for_route(route_match: &AppRouteMatch) -> Vec<String> {
        let mut seen = FxHashSet::default();
        let mut css_links = Vec::new();

        let mut push_css = |links: &[String]| {
            for css in links {
                if !seen.contains(css.as_str()) {
                    seen.insert(css.clone());
                    css_links.push(css.clone());
                }
            }
        };

        for layout in &route_match.layouts {
            push_css(&layout.css);
        }

        if let Some(loading) = &route_match.loading {
            push_css(&loading.css);
        }

        if let Some(error) = &route_match.error {
            push_css(&error.css);
        }

        if let Some(not_found) = &route_match.not_found {
            push_css(&not_found.css);
        } else {
            push_css(&route_match.route.css);
            if let Some(boundary) = &route_match.not_found_boundary {
                push_css(&boundary.css);
            }
        }

        css_links
    }

    fn mask_byte_range_preserve_newlines(out: &mut [u8], start: usize, end: usize) {
        for byte in &mut out[start..end] {
            if *byte != b'\n' && *byte != b'\r' {
                *byte = b' ';
            }
        }
    }

    fn mask_html_comments_in_place(out: &mut [u8]) {
        let mut i = 0;
        while i < out.len() {
            if out[i..].starts_with(b"<!--") {
                let start = i;
                i += 4;
                let mut closed = false;
                while i + 2 < out.len() {
                    if &out[i..i + 3] == b"-->" {
                        i += 3;
                        closed = true;
                        break;
                    }
                    i += 1;
                }
                let end = if closed { i } else { out.len() };
                Self::mask_byte_range_preserve_newlines(out, start, end);
                if !closed {
                    break;
                }
                continue;
            }
            i += 1;
        }
    }

    fn find_ascii_tag_ci(haystack: &[u8], from: usize, open: &[u8]) -> Option<usize> {
        let mut i = from;
        while i + open.len() <= haystack.len() {
            if haystack[i..i + open.len()].eq_ignore_ascii_case(open) {
                let after = i + open.len();
                let boundary_ok = after >= haystack.len()
                    || matches!(haystack[after], b'>' | b'/' | b' ' | b'\t' | b'\n' | b'\r');
                if boundary_ok {
                    return Some(i);
                }
            }
            i += 1;
        }
        None
    }

    fn mask_raw_text_element_in_place(out: &mut [u8], open: &[u8], close: &[u8]) {
        let mut i = 0;
        while let Some(start) = Self::find_ascii_tag_ci(out, i, open) {
            let Some(open_end_rel) = out[start..].iter().position(|&b| b == b'>') else {
                break;
            };
            let open_end = start + open_end_rel + 1;
            let self_closing = open_end >= 2 && out[open_end - 2] == b'/';
            if self_closing {
                i = open_end;
                continue;
            }

            let mut close_at = None;
            let mut search = open_end;
            while search + close.len() <= out.len() {
                if out[search..search + close.len()].eq_ignore_ascii_case(close) {
                    close_at = Some(search);
                    break;
                }
                search += 1;
            }

            let end = close_at.map_or(out.len(), |pos| pos + close.len());
            Self::mask_byte_range_preserve_newlines(out, start, end);
            if close_at.is_none() {
                break;
            }
            i = end;
        }
    }

    fn mask_html_for_link_scan(template: &str) -> String {
        let mut out = template.as_bytes().to_vec();
        Self::mask_html_comments_in_place(&mut out);
        Self::mask_raw_text_element_in_place(&mut out, b"<script", b"</script>");
        Self::mask_raw_text_element_in_place(&mut out, b"<style", b"</style>");
        String::from_utf8(out)
            .unwrap_or_else(|err| String::from_utf8_lossy(err.as_bytes()).into_owned())
    }

    fn decode_basic_html_entities(value: &str) -> String {
        value
            .cow_replace("&quot;", "\"")
            .cow_replace("&#39;", "'")
            .cow_replace("&lt;", "<")
            .cow_replace("&gt;", ">")
            .cow_replace("&amp;", "&")
            .into_owned()
    }

    fn html_attr_value(tag: &str, name: &str) -> Option<String> {
        let bytes = tag.as_bytes();
        let want = name.to_ascii_lowercase();
        let mut i = 0;

        while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
            i += 1;
        }

        while i < bytes.len() {
            while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
                i += 1;
            }
            if i >= bytes.len() || bytes[i] == b'>' {
                break;
            }

            let name_start = i;
            while i < bytes.len()
                && !bytes[i].is_ascii_whitespace()
                && bytes[i] != b'='
                && bytes[i] != b'>'
                && bytes[i] != b'/'
            {
                i += 1;
            }
            let attr_name = tag[name_start..i].to_ascii_lowercase();

            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }

            if i < bytes.len() && bytes[i] == b'=' {
                i += 1;
                while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                    i += 1;
                }

                let value = if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                    let quote = bytes[i];
                    i += 1;
                    let value_start = i;
                    while i < bytes.len() && bytes[i] != quote {
                        i += 1;
                    }
                    let raw = &tag[value_start..i];
                    if i < bytes.len() {
                        i += 1;
                    }
                    Self::decode_basic_html_entities(raw)
                } else {
                    let value_start = i;
                    while i < bytes.len()
                        && !bytes[i].is_ascii_whitespace()
                        && bytes[i] != b'>'
                        && bytes[i] != b'"'
                        && bytes[i] != b'\''
                        && bytes[i] != b'<'
                    {
                        i += 1;
                    }
                    Self::decode_basic_html_entities(&tag[value_start..i])
                };

                if attr_name == want {
                    return Some(value);
                }
            } else if attr_name == want {
                return Some(String::new());
            }
        }

        None
    }

    fn find_html_tag_end(source: &str) -> Option<usize> {
        let bytes = source.as_bytes();
        if bytes.first().copied() != Some(b'<') {
            return None;
        }
        let mut i = 1;
        let mut quote: Option<u8> = None;
        while i < bytes.len() {
            let byte = bytes[i];
            if let Some(q) = quote {
                if byte == q {
                    quote = None;
                }
            } else if byte == b'"' || byte == b'\'' {
                quote = Some(byte);
            } else if byte == b'>' {
                return Some(i + 1);
            }
            i += 1;
        }
        None
    }

    fn for_each_link_tag(template: &str, mut visit: impl FnMut(&str, usize) -> bool) {
        let searchable = Self::mask_html_for_link_scan(template);
        let lower = searchable.to_ascii_lowercase();
        let mut search_from = 0;
        while let Some(rel) = lower[search_from..].find("<link") {
            let start = search_from + rel;
            let after = start + 5;
            let boundary_ok = after >= lower.len()
                || matches!(lower.as_bytes()[after], b'>' | b'/' | b' ' | b'\t' | b'\n' | b'\r');
            if !boundary_ok {
                search_from = after;
                continue;
            }
            let Some(end) = Self::find_html_tag_end(&searchable[start..]).map(|len| start + len)
            else {
                break;
            };
            if visit(&searchable[start..end], start) {
                return;
            }
            search_from = end;
        }
    }

    fn template_has_href(template: &str, href: &str) -> bool {
        let mut found = false;
        Self::for_each_link_tag(template, |tag, _start| {
            if Self::html_attr_value(tag, "href").as_deref() == Some(href) {
                found = true;
                true
            } else {
                false
            }
        });
        found
    }

    fn first_stylesheet_link_offset(template: &str) -> Option<usize> {
        let mut found = None;
        Self::for_each_link_tag(template, |tag, start| {
            let lower = tag.to_ascii_lowercase();
            if lower.contains("stylesheet") || lower.contains("text/css") {
                found = Some(start);
                true
            } else {
                false
            }
        });
        found
    }

    pub(crate) async fn assemble_document(
        &self,
        html_content: String,
        cache_template: bool,
        is_dev_mode: bool,
        vite_host: &str,
        vite_port: u16,
        css_links: &[String],
    ) -> Result<String, RariError> {
        let is_complete_document = html_content.trim_start().starts_with("<!DOCTYPE")
            || starts_with_ignore_ascii_case(&html_content, "<html");

        if !is_complete_document {
            return Err(RariError::internal(
                "Expected a complete HTML document from the root layout (<html>...</html>)"
                    .to_string(),
            ));
        }

        let client_head = if is_dev_mode {
            String::new()
        } else {
            self.load_template(cache_template, is_dev_mode, vite_host, vite_port).await?
        };

        let mut final_html = inject_head_tags_into(html_content, &client_head);
        final_html = inject_css_links_into(final_html, css_links);

        if !starts_with_ignore_ascii_case(&final_html, "<!doctype") {
            final_html.insert_str(0, "<!DOCTYPE html>\n");
        }

        Ok(final_html)
    }

    fn escape_html_attribute(text: &str) -> String {
        text.cow_replace('&', "&amp;")
            .cow_replace('"', "&quot;")
            .cow_replace('<', "&lt;")
            .cow_replace('>', "&gt;")
            .into_owned()
    }
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use rustc_hash::FxHashMap;
    use uuid::Uuid;

    use super::*;
    use crate::server::routing::app_router::{
        AppRouteEntry, AppRouteMatch, LayoutEntry, LoadingEntry, RouteFileEntry,
    };

    fn sample_route_match() -> AppRouteMatch {
        AppRouteMatch {
            route: AppRouteEntry {
                path: "/".to_string(),
                file_path: "page.tsx".to_string(),
                component_id: None,
                css: vec!["/page.css".to_string(), "/shared.css".to_string()],
                segments: vec![],
                params: vec![],
                is_dynamic: false,
                static_params: None,
            },
            params: FxHashMap::default(),
            layouts: vec![LayoutEntry {
                entry: RouteFileEntry {
                    path: "/".to_string(),
                    file_path: "layout.tsx".to_string(),
                    component_id: None,
                    css: vec!["/layout.css".to_string(), "/shared.css".to_string()],
                    additional_paths: None,
                },
                parent_path: None,
                is_root: true,
            }],
            loading: Some(LoadingEntry {
                path: "/loading".to_string(),
                file_path: "loading.tsx".to_string(),
                component_id: None,
                css: vec!["/loading.css".to_string()],
                additional_paths: None,
            }),
            error: None,
            not_found: None,
            not_found_boundary: None,
            templates: vec![],
            pathname: "/".to_string(),
        }
    }

    #[tokio::test]
    async fn test_load_template_is_cached_across_shells() {
        let public_dir = env::temp_dir().join(format!("rari-client-head-{}", Uuid::new_v4()));
        fs::create_dir_all(&public_dir).await.expect("temp public dir");
        let head_file = public_dir.join(CLIENT_HEAD_FILE);

        let load = async |cache_enabled: bool| {
            HtmlShell::new(public_dir.clone())
                .load_template(cache_enabled, false, "localhost", 5173)
                .await
                .expect("load_template")
        };

        assert_eq!(load(true).await, "", "a missing file is an empty head");
        fs::write(&head_file, "first").await.expect("write head");
        assert_eq!(load(true).await, "first", "a missing file must not be cached");
        fs::write(&head_file, "second").await.expect("write head");
        assert_eq!(load(true).await, "first");
        assert_eq!(load(false).await, "second");

        let _ = fs::remove_dir_all(public_dir).await;
    }

    #[test]
    fn test_generate_dev_client_head() {
        let template = HtmlShell::generate_dev_client_head_with_css("localhost", 5173, None);
        assert!(template.contains("http://localhost:5173/@react-refresh"));
        assert!(template.contains("injectIntoGlobalHook"));
        assert!(template.contains("__vite_plugin_react_preamble_installed__"));
        assert!(template.contains("http://localhost:5173/@vite/client"));
        assert!(template.contains("http://localhost:5173/@id/virtual:rari-entry-client"));
        assert!(!template.contains("<!DOCTYPE html>"));
        assert!(!template.contains(r#"id="root""#));
        assert!(!template.contains("rel=\"stylesheet\""));
        assert!(
            template.find("@react-refresh").expect("preamble")
                < template.find("@vite/client").expect("vite client")
        );

        let remote = HtmlShell::generate_dev_client_head_with_css("192.168.1.10", 5173, None);
        assert!(remote.contains("http://192.168.1.10:5173/@react-refresh"));
        assert!(remote.contains("http://192.168.1.10:5173/@vite/client"));
        assert!(remote.contains("http://192.168.1.10:5173/@id/virtual:rari-entry-client"));

        let bind_all = HtmlShell::generate_dev_client_head_with_css("0.0.0.0", 5173, None);
        assert!(bind_all.contains("http://localhost:5173/@react-refresh"));
        assert!(bind_all.contains("http://localhost:5173/@vite/client"));

        let ipv6 = HtmlShell::generate_dev_client_head_with_css("::1", 5173, None);
        assert!(ipv6.contains("http://[::1]:5173/@react-refresh"));
        assert!(ipv6.contains("http://[::1]:5173/@vite/client"));
        assert!(!ipv6.contains("http://::1:5173"));
    }

    #[test]
    fn test_generate_dev_client_head_includes_layout_css_links() {
        let template = HtmlShell::generate_dev_client_head_with_css(
            "localhost",
            5173,
            Some("/src/app/globals.css,/src/app/blog/theme.css"),
        );
        assert!(template.contains(
            r#"<link rel="stylesheet" href="http://localhost:5173/src/app/globals.css" />"#
        ));
        assert!(template.contains(
            r#"<link rel="stylesheet" href="http://localhost:5173/src/app/blog/theme.css" />"#
        ));
        assert!(
            template.find("rel=\"stylesheet\"").expect("css")
                < template.find("@vite/client").expect("vite client")
        );
    }

    #[test]
    fn test_escape_html() {
        assert_eq!(
            escape_html("<script>alert('x')</script>"),
            "&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;"
        );
        assert_eq!(escape_html("Dumb & Dumber"), "Dumb &amp; Dumber");
        assert_eq!(escape_html(r#""quoted""#), "&quot;quoted&quot;");
    }

    #[test]
    fn test_inject_css_links() {
        let template = "<html><head></head><body></body></html>";
        let css_links = vec!["/styles/app.css".to_string()];
        let result = inject_css_links(template, &css_links);
        assert!(result.contains(r#"<link rel="stylesheet" href="/styles/app.css">"#));
    }

    #[test]
    fn test_inject_css_links_uppercase_closing_head() {
        let template = "<html><HEAD></HEAD><body></body></html>";
        let css_links = vec!["/styles/app.css".to_string()];
        let result = inject_css_links(template, &css_links);
        let head_close = result.find("</HEAD>").expect("preserves casing");
        let link_pos = result.find(r#"href="/styles/app.css""#).expect("css link");
        assert!(link_pos < head_close);
    }

    #[test]
    fn test_inject_css_links_font_preloads() {
        let template = "<html><head></head><body></body></html>";
        let css_links = vec![
            "preload:/assets/Geist-abcd1234.woff2".to_string(),
            "/assets/server/comp.css".to_string(),
        ];
        let result = inject_css_links(template, &css_links);
        assert!(result.contains(
            r#"<link rel="preload" href="/assets/Geist-abcd1234.woff2" as="font" type="font/woff2" crossorigin>"#
        ));
        assert!(result.contains(r#"<link rel="stylesheet" href="/assets/server/comp.css">"#));
        let preload_pos = result.find("rel=\"preload\"").expect("preload");
        let style_pos = result.find("rel=\"stylesheet\"").expect("stylesheet");
        assert!(preload_pos < style_pos);
    }

    #[test]
    fn test_inject_css_links_preloads_before_existing_stylesheet() {
        let template = r#"<html><head>
<link rel="stylesheet" href="/existing.css">
</head><body></body></html>"#;
        let css_links = vec![
            "preload:/assets/Geist-abcd1234.woff2".to_string(),
            "/assets/server/comp.css".to_string(),
        ];
        let result = inject_css_links(template, &css_links);
        let preload_pos = result.find("rel=\"preload\"").expect("preload");
        let existing_pos = result.find("/existing.css").expect("existing stylesheet");
        let generated_pos = result.find("/assets/server/comp.css").expect("generated stylesheet");
        assert!(preload_pos < existing_pos);
        assert!(existing_pos < generated_pos);
    }

    #[test]
    fn test_inject_css_links_no_head_preserves_preload_before_stylesheet() {
        let template = "<html><body>hi</body></html>";
        let css_links = vec![
            "preload:/assets/Geist-abcd1234.woff2".to_string(),
            "/assets/server/comp.css".to_string(),
        ];
        let result = inject_css_links(template, &css_links);
        let preload_pos = result.find("rel=\"preload\"").expect("preload");
        let style_pos = result.find("rel=\"stylesheet\"").expect("stylesheet");
        assert!(preload_pos < style_pos);
        assert!(result.starts_with("<link rel=\"preload\""));
    }

    #[test]
    fn test_inject_head_tags_deduplicates_existing_tags() {
        let html = r#"<!DOCTYPE html><html><head>
<link rel="icon" href="/favicon.ico">
</head><body></body></html>"#;
        let tags = r#"<link rel="icon" href="/favicon.ico">
<link rel="manifest" href="/manifest.webmanifest">"#;

        let result = inject_head_tags(html, tags);
        assert_eq!(result.matches("/favicon.ico").count(), 1);
        assert!(result.contains("/manifest.webmanifest"));
    }

    #[test]
    fn test_inject_head_tags_keeps_multiline_script_when_closing_tag_exists() {
        let html = r#"<!DOCTYPE html><html><head>
<script type="module" src="/other.js"></script>
</head><body></body></html>"#;
        let tags = r#"<script type="module">
import '/entry.js';
</script>"#;

        let result = inject_head_tags(html, tags);
        assert!(result.contains("import '/entry.js';"));
        assert!(
            result.contains("</script>\n</head>")
                || result.contains("import '/entry.js';\n</script>"),
            "injected multiline script must keep its closing tag; got:\n{result}"
        );
        assert_eq!(result.matches("</script>").count(), 2);
    }

    #[test]
    fn test_inject_head_tags_dedupes_multiline_script_as_unit() {
        let script = r#"<script type="module">
import '/entry.js';
</script>"#;
        let html = format!("<!DOCTYPE html><html><head>\n{script}\n</head><body></body></html>");

        let result = inject_head_tags(&html, script);
        assert_eq!(result.matches("import '/entry.js';").count(), 1);
        assert_eq!(result.matches("</script>").count(), 1);
    }

    #[test]
    fn test_inject_head_tags_finds_uppercase_closing_head() {
        let html = "<!DOCTYPE html><html><HEAD></HEAD><body></body></html>";
        let tags = r#"<script type="module" src="/entry.js"></script>"#;

        let result = inject_head_tags(html, tags);
        assert!(result.contains("</HEAD>"));
        assert!(result.contains(r#"src="/entry.js""#));
        let head_close = result.find("</HEAD>").expect("preserves original closing tag");
        let script_pos = result.find(r#"src="/entry.js""#).expect("script inserted");
        assert!(script_pos < head_close);
    }

    #[test]
    fn test_inject_head_tags_ignores_false_head_in_script_and_comment() {
        let html = r#"<!DOCTYPE html><html><head>
<!-- fake </head> in comment -->
<script>const s = "</head>";</script>
<style>.x::before { content: "</head>"; }</style>
</head><body></body></html>"#;
        let tags = r#"<script type="module" src="/entry.js"></script>"#;

        let result = inject_head_tags(html, tags);
        let real_close = result.rfind("</head>").expect("real closing head");
        let script_pos = result.find(r#"src="/entry.js""#).expect("injected script");
        assert!(script_pos < real_close);
        assert!(
            result[..script_pos].contains(r#"const s = "</head>";"#),
            "must not inject inside the script string"
        );
        assert_eq!(result.matches(r#"src="/entry.js""#).count(), 1);
    }

    #[test]
    fn test_find_closing_head_tag_ignores_comment_opener_inside_script() {
        let html = r#"<html><head><script>const s = "<!--";</script>
</head><!-- --><body></body></html>"#;
        let idx = find_closing_head_tag(html).expect("real head close");
        assert_eq!(&html[idx..idx + 7], "</head>");
        assert!(idx > html.find("<script>").expect("script"));
        assert!(idx < html.find("<!-- -->").expect("real comment"));
    }

    #[test]
    fn test_find_closing_head_tag_ignores_script_opener_inside_comment() {
        let html = r"<html><head>
<!-- <script> -->
</head><body><script>real()</script></body></html>";
        let idx = find_closing_head_tag(html).expect("real head close");
        assert_eq!(&html[idx..idx + 7], "</head>");
        assert!(idx < html.find("<body>").expect("body"));
        assert!(idx < html.find("<script>real()").expect("real script"));
    }

    #[test]
    fn test_find_closing_head_tag_across_chunk_concatenation() {
        let chunk1 = "<html><head><script>var x = '</he";
        let chunk2 = "ad>';</script></head><body></body></html>";
        let combined = format!("{chunk1}{chunk2}");
        let idx = find_closing_head_tag(&combined).expect("real head close");
        assert_eq!(&combined[idx..idx + 7], "</head>");
        assert!(idx > combined.find("<script>").expect("script"));
    }

    #[test]
    fn test_inject_css_links_skips_existing_href() {
        let template =
            r#"<html><head><link rel="stylesheet" href="/styles/app.css"></head></html>"#;
        let css_links = vec!["/styles/app.css".to_string(), "/styles/new.css".to_string()];

        let result = inject_css_links(template, &css_links);
        assert_eq!(result.matches("/styles/app.css").count(), 1);
        assert!(result.contains("/styles/new.css"));
    }

    #[test]
    fn test_inject_css_links_ignores_href_text_outside_attributes() {
        let template = r"<html><head><!-- Using font: /assets/Geist-abcd1234.woff2 --></head>
<body>See /styles/app.css in the docs</body></html>";
        let css_links =
            vec!["preload:/assets/Geist-abcd1234.woff2".to_string(), "/styles/app.css".to_string()];

        let result = inject_css_links(template, &css_links);
        assert!(result.contains(
            r#"<link rel="preload" href="/assets/Geist-abcd1234.woff2" as="font" type="font/woff2" crossorigin>"#
        ));
        assert!(result.contains(r#"<link rel="stylesheet" href="/styles/app.css">"#));
        assert_eq!(result.matches("/assets/Geist-abcd1234.woff2").count(), 2);
        assert_eq!(result.matches("/styles/app.css").count(), 2);
    }

    #[test]
    fn test_inject_css_links_ignores_anchor_and_commented_link_hrefs() {
        let template = r#"<html><head>
<!-- <link rel="stylesheet" href="/styles/app.css"> -->
<!-- <link rel="preload" href="/assets/Geist-abcd1234.woff2" as="font"> -->
</head>
<body><a href="/styles/app.css">docs</a>
<a href="/assets/Geist-abcd1234.woff2">font</a>
</body></html>"#;
        let css_links =
            vec!["preload:/assets/Geist-abcd1234.woff2".to_string(), "/styles/app.css".to_string()];

        let result = inject_css_links(template, &css_links);
        assert!(result.contains(
            r#"<link rel="preload" href="/assets/Geist-abcd1234.woff2" as="font" type="font/woff2" crossorigin>"#
        ));
        assert!(result.contains(r#"<link rel="stylesheet" href="/styles/app.css">"#));
        assert!(result.contains(r#"<a href="/styles/app.css">docs</a>"#));
        assert!(result.contains(r#"<a href="/assets/Geist-abcd1234.woff2">font</a>"#));
        assert!(result.contains("<!-- <link rel=\"stylesheet\" href=\"/styles/app.css\"> -->"));
    }

    #[test]
    fn test_inject_css_links_ignores_link_text_inside_script_and_style() {
        let template = r#"<html><head>
<script>const hint = '<link rel="stylesheet" href="/styles/app.css">';</script>
<style>/* <link rel="preload" href="/assets/Geist-abcd1234.woff2" as="font"> */</style>
</head><body></body></html>"#;
        let css_links =
            vec!["preload:/assets/Geist-abcd1234.woff2".to_string(), "/styles/app.css".to_string()];

        let result = inject_css_links(template, &css_links);
        assert!(result.contains(
            r#"<link rel="preload" href="/assets/Geist-abcd1234.woff2" as="font" type="font/woff2" crossorigin>"#
        ));
        assert!(result.contains(r#"<link rel="stylesheet" href="/styles/app.css">"#));
        assert!(
            result.contains(r#"const hint = '<link rel="stylesheet" href="/styles/app.css">';"#)
        );
    }

    #[test]
    fn test_inject_css_links_ignores_href_text_inside_other_attributes() {
        let template = r#"<html><head>
<link rel="preload" as="font" data-note="see href='/assets/Geist-abcd1234.woff2'" crossorigin>
<link data-doc="href='/styles/app.css'" rel="icon" href="/favicon.ico">
</head><body></body></html>"#;
        let css_links =
            vec!["preload:/assets/Geist-abcd1234.woff2".to_string(), "/styles/app.css".to_string()];

        let result = inject_css_links(template, &css_links);
        assert!(result.contains(
            r#"<link rel="preload" href="/assets/Geist-abcd1234.woff2" as="font" type="font/woff2" crossorigin>"#
        ));
        assert!(result.contains(r#"<link rel="stylesheet" href="/styles/app.css">"#));
        assert!(result.contains(r#"data-note="see href='/assets/Geist-abcd1234.woff2'""#));
        assert!(result.contains(r#"data-doc="href='/styles/app.css'""#));
    }

    #[test]
    fn test_inject_css_links_handles_quoted_gt_and_unquoted_href_paths() {
        let template = r#"<html><head>
<link rel="stylesheet" data-note=">" href=/existing.css>
</head><body></body></html>"#;
        let css_links = vec![
            "preload:/assets/Geist-abcd1234.woff2".to_string(),
            "/existing.css".to_string(),
            "/styles/app.css".to_string(),
        ];

        let result = inject_css_links(template, &css_links);
        assert!(result.contains(
            r#"<link rel="preload" href="/assets/Geist-abcd1234.woff2" as="font" type="font/woff2" crossorigin>"#
        ));
        assert!(result.contains(r#"<link rel="stylesheet" href="/styles/app.css">"#));
        assert_eq!(result.matches("href=/existing.css").count(), 1);
        assert_eq!(result.matches(r#"href="/existing.css""#).count(), 0);
        let preload_pos = result.find("rel=\"preload\"").expect("preload");
        let existing_pos = result.find("href=/existing.css").expect("existing stylesheet");
        assert!(preload_pos < existing_pos);
    }

    #[test]
    fn test_inject_css_links_dedupes_unquoted_href_with_query_string() {
        let template = r#"<html><head>
<link rel="stylesheet" href=/styles/app.css?v=42>
</head><body></body></html>"#;
        let css_links = vec!["/styles/app.css?v=42".to_string()];

        let result = inject_css_links(template, &css_links);
        assert_eq!(result.matches("href=/styles/app.css?v=42").count(), 1);
        assert_eq!(result.matches(r#"href="/styles/app.css?v=42""#).count(), 0);
        assert!(!result.contains(r#"rel="stylesheet" href="/styles/app.css?v=42""#));
    }

    #[test]
    fn test_inject_css_links_only_looks_for_existing_links_in_the_head() {
        let template = r#"<html><head>
<!-- </head> --><script>const s = "</head>";</script>
<link rel="stylesheet" href="/in-head.css">
</head><body>
<link rel="stylesheet" href="/in-body.css">
</body></html>"#;
        let css_links = vec![
            "preload:/font.woff2".to_string(),
            "/in-head.css".to_string(),
            "/in-body.css".to_string(),
        ];

        let result = inject_css_links(template, &css_links);
        let (head, body) = result.split_once("</head><body>").expect("head and body");
        assert_eq!(head.matches("/in-head.css").count(), 1);
        assert_eq!(head.matches("/in-body.css").count(), 1);
        assert_eq!(body.matches("/in-body.css").count(), 1);
        let preload = head.find("/font.woff2").expect("preload");
        assert!(preload < head.find("/in-head.css").expect("existing stylesheet"));
    }

    #[test]
    fn test_css_links_for_route_deduplicates() {
        let links = HtmlShell::css_links_for_route(&sample_route_match());

        assert_eq!(
            links,
            vec![
                "/layout.css".to_string(),
                "/shared.css".to_string(),
                "/loading.css".to_string(),
                "/page.css".to_string(),
            ]
        );
    }

    #[tokio::test]
    async fn test_assemble_document_rejects_fragment() {
        let shell = HtmlShell::new(PathBuf::from("dist/client"));

        let err = shell
            .assemble_document("<main>Page</main>".to_string(), false, true, "localhost", 5173, &[])
            .await
            .expect_err("fragment HTML should be rejected");

        assert!(err.to_string().contains("complete HTML document"));
    }

    #[tokio::test]
    async fn test_assemble_document_complete_doc_injects_css() {
        let shell = HtmlShell::new(PathBuf::from("dist/client"));
        let css_links = vec!["/extra.css".to_string()];
        let html_content =
            "<!DOCTYPE html><html><head></head><body><main>Page</main></body></html>";

        let html = shell
            .assemble_document(html_content.to_string(), false, true, "localhost", 5173, &css_links)
            .await
            .expect("assemble_document should succeed");

        assert!(html.contains(r#"<link rel="stylesheet" href="/extra.css">"#));
        assert!(html.contains("<main>Page</main>"));
    }
}
