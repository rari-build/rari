use std::{fmt::Write as _, fs, sync::OnceLock};

use axum::http::{HeaderMap, HeaderValue, header};

use crate::server::config::Config;

const CLIENT_HEAD_FILE: &str = "rari-client-head.html";

pub fn font_preload_link_header(head: &str) -> Option<String> {
    let mut entries = Vec::new();
    let mut rest = head;

    while let Some(start) = rest.find("<link") {
        let after = &rest[start + "<link".len()..];
        let Some(end) = after.find('>') else { break };
        let tag = &after[..end];
        rest = &after[end + 1..];

        if attribute(tag, "rel") != Some("preload") || attribute(tag, "as") != Some("font") {
            continue;
        }
        let Some(href) = attribute(tag, "href").and_then(link_target) else {
            continue;
        };

        let mut entry = format!("<{href}>; rel=preload; as=font");
        if let Some(mime) = attribute(tag, "type").filter(|mime| is_safe_token(mime)) {
            let _ = write!(entry, "; type=\"{mime}\"");
        }
        if has_boolean_attribute(tag, "crossorigin") {
            entry.push_str("; crossorigin");
        }
        if !entries.contains(&entry) {
            entries.push(entry);
        }
    }

    (!entries.is_empty()).then(|| entries.join(", "))
}

pub fn apply_font_preload_link(headers: &mut HeaderMap) {
    let is_html = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("text/html"));
    if !is_html {
        return;
    }

    if let Some(value) = cached_font_preload_link() {
        headers.append(header::LINK, value.clone());
    }
}

fn cached_font_preload_link() -> Option<&'static HeaderValue> {
    static LINK: OnceLock<Option<HeaderValue>> = OnceLock::new();
    LINK.get_or_init(|| {
        let config = Config::get()?;
        let head = fs::read_to_string(config.public_dir().join(CLIENT_HEAD_FILE)).ok()?;
        HeaderValue::from_str(&font_preload_link_header(&head)?).ok()
    })
    .as_ref()
}

fn attribute<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let mut search = tag;
    loop {
        let index = search.find(name)?;
        let preceded_by_space =
            index > 0 && search[..index].ends_with(|c: char| c.is_ascii_whitespace());
        let after = search[index + name.len()..].trim_start();
        search = &search[index + name.len()..];
        if !preceded_by_space {
            continue;
        }
        let Some(value) = after.strip_prefix('=') else { continue };
        let value = value.trim_start();
        let quote = value.chars().next()?;
        if quote != '"' && quote != '\'' {
            let end =
                value.find(|c: char| c.is_ascii_whitespace() || c == '/').unwrap_or(value.len());
            return Some(&value[..end]);
        }
        let value = &value[1..];
        return value.find(quote).map(|end| &value[..end]);
    }
}

fn has_boolean_attribute(tag: &str, name: &str) -> bool {
    tag.split(|c: char| c.is_ascii_whitespace() || c == '/')
        .any(|part| part == name || part.starts_with(&format!("{name}=")))
}

fn link_target(href: &str) -> Option<String> {
    let trimmed = href.trim_matches(|c: char| c.is_ascii_control() || c == ' ');
    let mut target = String::with_capacity(trimmed.len());
    for byte in trimmed.bytes().filter(|byte| !matches!(byte, b'\t' | b'\n' | b'\r')) {
        if byte.is_ascii_graphic() && !matches!(byte, b'"' | b'<' | b'>' | b'`' | b'{' | b'}') {
            target.push(char::from(byte));
        } else {
            let _ = write!(target, "%{byte:02X}");
        }
    }
    (!target.is_empty()).then_some(target)
}

fn is_safe_token(value: &str) -> bool {
    !value.is_empty()
        && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '+' | '.'))
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEAD: &str = r#"<link rel="preload" href="/assets/example-7074eeb9.woff2" as="font" type="font/woff2" crossorigin />
<link rel="stylesheet" href="/assets/main-BW0MeOKS.css" />
<script type="module" src="/assets/main-CoyzdcdH.js"></script>
"#;

    #[test]
    fn builds_link_header_from_font_preloads() {
        assert_eq!(
            font_preload_link_header(HEAD).as_deref(),
            Some(
                r#"</assets/example-7074eeb9.woff2>; rel=preload; as=font; type="font/woff2"; crossorigin"#
            ),
        );
    }

    #[test]
    fn joins_several_fonts_and_skips_duplicates() {
        let head = r#"<link rel="preload" href="/assets/a.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/assets/b.woff" as="font" type="font/woff" crossorigin="anonymous">
<link rel="preload" href="/assets/a.woff2" as="font" type="font/woff2" crossorigin>"#;
        assert_eq!(
            font_preload_link_header(head).as_deref(),
            Some(
                r#"</assets/a.woff2>; rel=preload; as=font; type="font/woff2"; crossorigin, </assets/b.woff>; rel=preload; as=font; type="font/woff"; crossorigin"#
            ),
        );
    }

    #[test]
    fn ignores_other_links_and_non_font_preloads() {
        let head = r#"<link rel="stylesheet" href="/assets/main.css" />
<link rel="preload" href="/assets/hero.png" as="image" />
<link rel="modulepreload" href="/assets/chunk.js" />"#;
        assert_eq!(font_preload_link_header(head), None);
        assert_eq!(font_preload_link_header(""), None);
    }

    #[test]
    fn keeps_commas_and_semicolons_in_the_target() {
        let head = r#"<link rel="preload" href="/assets/Brand,Bold;v2-abcd1234.woff2" as="font" crossorigin />"#;
        assert_eq!(
            font_preload_link_header(head).as_deref(),
            Some("</assets/Brand,Bold;v2-abcd1234.woff2>; rel=preload; as=font; crossorigin"),
        );
    }

    #[test]
    fn encodes_the_target_like_a_browser_parsing_the_href() {
        let head =
            "<link rel=\"preload\" href=\"/assets/Inter Variable-ü-abcd1234.woff2\" as=\"font\" />";
        assert_eq!(
            font_preload_link_header(head).as_deref(),
            Some("</assets/Inter%20Variable-%C3%BC-abcd1234.woff2>; rel=preload; as=font"),
        );
    }

    #[test]
    fn cannot_break_out_of_the_target_or_the_header() {
        let head = "<link rel=\"preload\" href=\"/assets/a\r\nX-Evil: 1\" as=\"font\" />";
        assert_eq!(
            font_preload_link_header(head).as_deref(),
            Some("</assets/aX-Evil:%201>; rel=preload; as=font"),
        );

        assert_eq!(
            link_target(r#"/assets/a">b<c`{d}.woff2"#).as_deref(),
            Some("/assets/a%22%3Eb%3Cc%60%7Bd%7D.woff2"),
        );

        let header = font_preload_link_header(head);
        assert!(header.is_some_and(|value| HeaderValue::from_str(&value).is_ok()));
    }

    #[test]
    fn skips_an_empty_href() {
        let head = r#"<link rel="preload" href="  " as="font" />"#;
        assert_eq!(font_preload_link_header(head), None);
    }

    #[test]
    fn omits_type_and_crossorigin_when_absent() {
        let head = r#"<link rel="preload" href="/assets/a.woff2" as="font">"#;
        assert_eq!(
            font_preload_link_header(head).as_deref(),
            Some("</assets/a.woff2>; rel=preload; as=font"),
        );
    }

    #[test]
    fn adds_header_only_to_html_responses() {
        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        apply_font_preload_link(&mut headers);
        assert!(headers.get(header::LINK).is_none());
    }
}
