use axum::http::{HeaderMap, HeaderValue};
use cow_utils::CowUtils;
use rustc_hash::{FxHashMap, FxHashSet};

pub const RARI_NAVIGATION_ID_HEADER: &str = "rari-navigation-id";
pub const CORS_ALLOW_HEADERS: &str = "Content-Type, Authorization, Accept, Origin, X-Requested-With, Cache-Control, Pragma, X-RSC-Streaming, rari-navigation-id, rari-router-state, rsc-action-id";

#[expect(
    clippy::implicit_hasher,
    reason = "FxHashMap is the specific hasher needed for this codebase"
)]
pub fn parse_navigation_id(headers: &FxHashMap<String, String>) -> Option<u32> {
    headers.get(RARI_NAVIGATION_ID_HEADER).and_then(|value| value.parse().ok())
}

#[expect(
    clippy::implicit_hasher,
    reason = "FxHashMap is the specific hasher needed for this codebase"
)]
pub fn extract_search_params(
    query_params: FxHashMap<String, String>,
) -> FxHashMap<String, Vec<String>> {
    query_params.into_iter().map(|(k, v)| (k, vec![v])).collect()
}

pub fn extract_headers(headers: &HeaderMap) -> FxHashMap<String, String> {
    let mut header_map = FxHashMap::default();
    for (name, value) in headers {
        if let Ok(value_str) = value.to_str() {
            header_map.insert(name.as_str().to_owned(), value_str.to_owned());
        }
    }
    header_map
}

/// Reads the value [`extract_headers`] would keep when a header is repeated.
pub fn extracted_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get_all(name).iter().filter_map(|value| value.to_str().ok()).next_back()
}

#[expect(clippy::implicit_hasher)]
pub fn filter_headers_for_components(
    headers: FxHashMap<String, String>,
) -> FxHashMap<String, String> {
    const SENSITIVE_HEADERS: &[&str] =
        &["authorization", "cookie", "proxy-authorization", "x-rari-csp-nonce"];

    headers.into_iter().filter(|(name, _)| !SENSITIVE_HEADERS.contains(&name.as_str())).collect()
}

pub fn merge_vary_with_accept(existing_vary: Option<&HeaderValue>) -> String {
    let mut seen = FxHashSet::default();
    let mut vary_values = Vec::new();

    seen.insert("accept".to_owned());
    vary_values.push("Accept");

    if let Some(vary_header) = existing_vary
        && let Ok(vary_str) = vary_header.to_str()
    {
        for value in vary_str.split(',') {
            let trimmed = value.trim();
            if trimmed == "*" {
                return "*".to_owned();
            }
            if !trimmed.is_empty() {
                let normalized = trimmed.cow_to_ascii_lowercase().into_owned();
                if seen.insert(normalized) {
                    vary_values.push(trimmed);
                }
            }
        }
    }

    vary_values.sort_by_cached_key(|a| a.cow_to_ascii_lowercase().into_owned());

    vary_values.join(", ")
}

pub fn get_content_type(path: &str) -> &'static str {
    if path.ends_with(".js") || path.ends_with(".mjs") {
        "application/javascript"
    } else if path.ends_with(".css") {
        "text/css"
    } else if path.ends_with(".html") {
        "text/html"
    } else if path.ends_with(".json") {
        "application/json"
    } else if path.ends_with(".png") {
        "image/png"
    } else if path.ends_with(".jpg") || path.ends_with(".jpeg") {
        "image/jpeg"
    } else if path.ends_with(".gif") {
        "image/gif"
    } else if path.ends_with(".webp") {
        "image/webp"
    } else if path.ends_with(".avif") {
        "image/avif"
    } else if path.ends_with(".svg") {
        "image/svg+xml"
    } else if path.ends_with(".ico") {
        "image/x-icon"
    } else if path.ends_with(".woff") {
        "font/woff"
    } else if path.ends_with(".woff2") {
        "font/woff2"
    } else if path.ends_with(".ttf") {
        "font/ttf"
    } else if path.ends_with(".otf") {
        "font/otf"
    } else if path.ends_with(".wasm") {
        "application/wasm"
    } else if path.ends_with(".xml") {
        "application/xml"
    } else if path.ends_with(".txt") {
        "text/plain"
    } else if path.ends_with(".map") {
        "application/json"
    } else if path.ends_with(".mp4") {
        "video/mp4"
    } else if path.ends_with(".webm") {
        "video/webm"
    } else if path.ends_with(".pdf") {
        "application/pdf"
    } else {
        "application/octet-stream"
    }
}

pub fn is_origin_allowed(origin: &str, allowed_origins: &[String]) -> bool {
    allowed_origins.iter().any(|allowed| {
        if allowed == origin {
            return true;
        }

        if allowed.contains("*.")
            && let Ok(origin_url) = url::Url::parse(origin)
        {
            let is_schemeless = !allowed.contains("://");

            let normalized_pattern =
                if is_schemeless { format!("https://{allowed}") } else { allowed.clone() };

            let test_pattern =
                cow_utils::CowUtils::cow_replace(normalized_pattern.as_str(), "*.", "test.");
            if let Ok(pattern_url) = url::Url::parse(test_pattern.as_ref()) {
                if !is_schemeless && origin_url.scheme() != pattern_url.scheme() {
                    return false;
                }

                let pattern_has_explicit_port = allowed.contains(':')
                    && allowed
                        .split(':')
                        .next_back()
                        .map(|s| s.chars().all(|c| c.is_ascii_digit()))
                        .unwrap_or(false);

                if pattern_has_explicit_port {
                    if origin_url.port_or_known_default() != pattern_url.port_or_known_default() {
                        return false;
                    }
                } else if !is_schemeless
                    && origin_url.port_or_known_default() != pattern_url.port_or_known_default()
                {
                    return false;
                }

                if let (Some(origin_host), Some(pattern_host)) =
                    (origin_url.host_str(), pattern_url.host_str())
                    && let Some(domain) = pattern_host.strip_prefix("test.")
                {
                    if origin_host == domain {
                        return true;
                    }
                    if let Some(prefix) = origin_host.strip_suffix(domain) {
                        return prefix.ends_with('.');
                    }
                    return false;
                }
            }
        }

        false
    })
}

pub fn add_api_cors_headers(
    headers: &mut HeaderMap,
    request_origin: Option<&str>,
    allowed_origins: &[String],
    allow_credentials: bool,
    max_age: u32,
) {
    if let Some(origin) = request_origin
        && is_origin_allowed(origin, allowed_origins)
    {
        if !headers.contains_key("Access-Control-Allow-Origin")
            && let Ok(value) = HeaderValue::from_str(origin)
        {
            headers.insert("Access-Control-Allow-Origin", value);
        }

        if allow_credentials && !headers.contains_key("Access-Control-Allow-Credentials") {
            headers.insert("Access-Control-Allow-Credentials", HeaderValue::from_static("true"));
        }
    }

    if !headers.contains_key("Access-Control-Allow-Methods") {
        headers.insert(
            "Access-Control-Allow-Methods",
            HeaderValue::from_static("GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS"),
        );
    }

    if !headers.contains_key("Access-Control-Allow-Headers") {
        headers
            .insert("Access-Control-Allow-Headers", HeaderValue::from_static(CORS_ALLOW_HEADERS));
    }

    if !headers.contains_key("Access-Control-Max-Age")
        && let Ok(value) = HeaderValue::from_str(&max_age.to_string())
    {
        headers.insert("Access-Control-Max-Age", value);
    }

    if !headers.contains_key("Vary") {
        headers.insert("Vary", HeaderValue::from_static("Origin"));
    }
}

pub fn add_api_security_headers(headers: &mut HeaderMap) {
    if !headers.contains_key("X-Content-Type-Options") {
        headers.insert("X-Content-Type-Options", HeaderValue::from_static("nosniff"));
    }

    if !headers.contains_key("X-Frame-Options") {
        headers.insert("X-Frame-Options", HeaderValue::from_static("DENY"));
    }

    if !headers.contains_key("X-XSS-Protection") {
        headers.insert("X-XSS-Protection", HeaderValue::from_static("1; mode=block"));
    }

    if !headers.contains_key("Strict-Transport-Security") {
        headers.insert(
            "Strict-Transport-Security",
            HeaderValue::from_static("max-age=31536000; includeSubDomains"),
        );
    }

    if !headers.contains_key("Content-Security-Policy") {
        headers.insert(
            "Content-Security-Policy",
            HeaderValue::from_static("default-src 'none'; frame-ancestors 'none'"),
        );
    }

    if !headers.contains_key("Referrer-Policy") {
        headers.insert("Referrer-Policy", HeaderValue::from_static("no-referrer"));
    }

    if !headers.contains_key("Permissions-Policy") {
        headers.insert(
            "Permissions-Policy",
            HeaderValue::from_static("geolocation=(), microphone=(), camera=()"),
        );
    }
}

#[cfg(test)]
#[expect(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn test_is_origin_allowed_exact_match() {
        let allowed = vec!["https://example.com".to_string()];

        assert!(is_origin_allowed("https://example.com", &allowed));
        assert!(!is_origin_allowed("https://evil.com", &allowed));
        assert!(!is_origin_allowed("https://example.com.evil.com", &allowed));
    }

    #[test]
    fn test_is_origin_allowed_wildcard_subdomain() {
        let allowed = vec!["https://*.example.com".to_string()];

        assert!(is_origin_allowed("https://app.example.com", &allowed));
        assert!(is_origin_allowed("https://api.example.com", &allowed));
        assert!(is_origin_allowed("https://example.com", &allowed));
        assert!(!is_origin_allowed("https://evil.com", &allowed));
        assert!(!is_origin_allowed("https://example.com.evil.com", &allowed));
        assert!(!is_origin_allowed("http://app.example.com", &allowed));

        assert!(!is_origin_allowed("https://badexample.com", &allowed));
        assert!(!is_origin_allowed("https://notexample.com", &allowed));
    }

    #[test]
    fn test_is_origin_allowed_multiple_origins() {
        let allowed = vec![
            "https://example.com".to_string(),
            "https://app.example.com".to_string(),
            "http://localhost:3000".to_string(),
        ];

        assert!(is_origin_allowed("https://example.com", &allowed));
        assert!(is_origin_allowed("https://app.example.com", &allowed));
        assert!(is_origin_allowed("http://localhost:3000", &allowed));
        assert!(!is_origin_allowed("https://evil.com", &allowed));
    }

    #[test]
    fn test_is_origin_allowed_empty_list() {
        let allowed: Vec<String> = vec![];

        assert!(!is_origin_allowed("https://example.com", &allowed));
        assert!(!is_origin_allowed("http://localhost:3000", &allowed));
    }

    #[test]
    fn test_add_api_cors_headers_valid_origin() {
        let mut headers = HeaderMap::new();
        let allowed = vec!["https://example.com".to_string()];

        add_api_cors_headers(&mut headers, Some("https://example.com"), &allowed, true, 86400);

        assert_eq!(headers.get("Access-Control-Allow-Origin").unwrap(), "https://example.com");
        assert_eq!(headers.get("Access-Control-Allow-Credentials").unwrap(), "true");
        assert_eq!(headers.get("Access-Control-Max-Age").unwrap(), "86400");
        assert!(headers.contains_key("Access-Control-Allow-Methods"));
        assert_eq!(headers.get("Access-Control-Allow-Headers").unwrap(), CORS_ALLOW_HEADERS);
        assert!(
            CORS_ALLOW_HEADERS.contains("rari-navigation-id"),
            "HMR refetch from Vite origin sends rari-navigation-id"
        );
        assert_eq!(headers.get("Vary").unwrap(), "Origin");
    }

    #[test]
    fn test_add_api_cors_headers_invalid_origin() {
        let mut headers = HeaderMap::new();
        let allowed = vec!["https://example.com".to_string()];

        add_api_cors_headers(&mut headers, Some("https://evil.com"), &allowed, true, 86400);

        assert!(!headers.contains_key("Access-Control-Allow-Origin"));
        assert!(!headers.contains_key("Access-Control-Allow-Credentials"));

        assert!(headers.contains_key("Access-Control-Allow-Methods"));
        assert!(headers.contains_key("Access-Control-Allow-Headers"));
    }

    #[test]
    fn test_add_api_cors_headers_no_origin() {
        let mut headers = HeaderMap::new();
        let allowed = vec!["https://example.com".to_string()];

        add_api_cors_headers(&mut headers, None, &allowed, true, 86400);

        assert!(!headers.contains_key("Access-Control-Allow-Origin"));
        assert!(!headers.contains_key("Access-Control-Allow-Credentials"));

        assert!(headers.contains_key("Access-Control-Allow-Methods"));
        assert!(headers.contains_key("Access-Control-Allow-Headers"));
    }

    #[test]
    fn test_add_api_cors_headers_without_credentials() {
        let mut headers = HeaderMap::new();
        let allowed = vec!["https://example.com".to_string()];

        add_api_cors_headers(&mut headers, Some("https://example.com"), &allowed, false, 86400);

        assert_eq!(headers.get("Access-Control-Allow-Origin").unwrap(), "https://example.com");

        assert!(!headers.contains_key("Access-Control-Allow-Credentials"));
    }

    #[test]
    fn test_add_api_cors_headers_preserves_existing() {
        let mut headers = HeaderMap::new();
        headers.insert(
            "Access-Control-Allow-Origin",
            HeaderValue::from_static("https://existing.com"),
        );

        let allowed = vec!["https://example.com".to_string()];

        add_api_cors_headers(&mut headers, Some("https://example.com"), &allowed, true, 86400);

        assert_eq!(headers.get("Access-Control-Allow-Origin").unwrap(), "https://existing.com");
    }

    #[test]
    fn test_wildcard_subdomain_with_port() {
        let allowed_https = vec!["https://*.example.com:8080".to_string()];
        let allowed_http = vec!["http://*.example.com:3000".to_string()];

        assert!(is_origin_allowed("https://app.example.com:8080", &allowed_https));
        assert!(is_origin_allowed("http://api.example.com:3000", &allowed_http));

        assert!(!is_origin_allowed("http://app.example.com:8080", &allowed_https));

        assert!(!is_origin_allowed("https://app.example.com:3000", &allowed_https));
    }

    #[test]
    fn test_localhost_variations() {
        let allowed =
            vec!["http://localhost:3000".to_string(), "http://127.0.0.1:3000".to_string()];

        assert!(is_origin_allowed("http://localhost:3000", &allowed));
        assert!(is_origin_allowed("http://127.0.0.1:3000", &allowed));
        assert!(!is_origin_allowed("http://localhost:8080", &allowed));
        assert!(!is_origin_allowed("http://127.0.0.1:8080", &allowed));
    }

    #[test]
    fn test_schemeless_wildcard_pattern() {
        let allowed = vec!["*.example.com".to_string()];

        assert!(is_origin_allowed("https://app.example.com", &allowed));
        assert!(is_origin_allowed("http://app.example.com", &allowed));
        assert!(is_origin_allowed("https://api.example.com", &allowed));
        assert!(is_origin_allowed("http://api.example.com", &allowed));
        assert!(is_origin_allowed("https://example.com", &allowed));
        assert!(is_origin_allowed("http://example.com", &allowed));

        assert!(!is_origin_allowed("https://evil.com", &allowed));
        assert!(!is_origin_allowed("https://example.com.evil.com", &allowed));

        assert!(!is_origin_allowed("https://badexample.com", &allowed));
        assert!(!is_origin_allowed("http://badexample.com", &allowed));
        assert!(!is_origin_allowed("https://notexample.com", &allowed));
        assert!(!is_origin_allowed("https://myexample.com", &allowed));
    }

    #[test]
    fn test_schemeless_vs_scheme_specific_patterns() {
        let schemeless = vec!["*.example.com".to_string()];
        assert!(is_origin_allowed("https://app.example.com", &schemeless));
        assert!(is_origin_allowed("http://app.example.com", &schemeless));

        let https_only = vec!["https://*.example.com".to_string()];
        assert!(is_origin_allowed("https://app.example.com", &https_only));
        assert!(!is_origin_allowed("http://app.example.com", &https_only));

        let http_only = vec!["http://*.example.com".to_string()];
        assert!(is_origin_allowed("http://app.example.com", &http_only));
        assert!(!is_origin_allowed("https://app.example.com", &http_only));
    }

    #[test]
    fn test_schemeless_pattern_with_port() {
        let allowed = vec!["*.example.com:8080".to_string()];

        assert!(is_origin_allowed("https://app.example.com:8080", &allowed));
        assert!(is_origin_allowed("http://app.example.com:8080", &allowed));
        assert!(!is_origin_allowed("https://app.example.com:443", &allowed));
        assert!(!is_origin_allowed("http://app.example.com:80", &allowed));
    }

    #[test]
    fn test_parse_navigation_id() {
        let mut headers = FxHashMap::default();
        assert_eq!(super::parse_navigation_id(&headers), None);

        headers.insert(super::RARI_NAVIGATION_ID_HEADER.to_string(), "42".to_string());
        assert_eq!(super::parse_navigation_id(&headers), Some(42));

        headers.insert(super::RARI_NAVIGATION_ID_HEADER.to_string(), "not-a-number".to_string());
        assert_eq!(super::parse_navigation_id(&headers), None);
    }

    #[test]
    fn test_filter_headers_for_components_redacts_sensitive_headers() {
        let mut headers = FxHashMap::default();
        headers.insert("authorization".to_string(), "secret".to_string());
        headers.insert("cookie".to_string(), "session=abc".to_string());
        headers.insert("user-agent".to_string(), "test-agent".to_string());

        let filtered = filter_headers_for_components(headers);

        assert!(!filtered.contains_key("authorization"));
        assert!(!filtered.contains_key("cookie"));
        assert_eq!(filtered.get("user-agent").map(String::as_str), Some("test-agent"));
    }

    #[test]
    fn test_get_content_type_mappings() {
        assert_eq!(get_content_type("app.js"), "application/javascript");
        assert_eq!(get_content_type("module.mjs"), "application/javascript");
        assert_eq!(get_content_type("style.css"), "text/css");
        assert_eq!(get_content_type("index.html"), "text/html");
        assert_eq!(get_content_type("data.json"), "application/json");
        assert_eq!(get_content_type("bundle.js.map"), "application/json");
        assert_eq!(get_content_type("feed.xml"), "application/xml");
        assert_eq!(get_content_type("readme.txt"), "text/plain");
        assert_eq!(get_content_type("photo.png"), "image/png");
        assert_eq!(get_content_type("photo.jpg"), "image/jpeg");
        assert_eq!(get_content_type("photo.jpeg"), "image/jpeg");
        assert_eq!(get_content_type("anim.gif"), "image/gif");
        assert_eq!(get_content_type("photo.webp"), "image/webp");
        assert_eq!(get_content_type("photo.avif"), "image/avif");
        assert_eq!(get_content_type("logo.svg"), "image/svg+xml");
        assert_eq!(get_content_type("favicon.ico"), "image/x-icon");
        assert_eq!(get_content_type("font.woff"), "font/woff");
        assert_eq!(get_content_type("font.woff2"), "font/woff2");
        assert_eq!(get_content_type("font.ttf"), "font/ttf");
        assert_eq!(get_content_type("font.otf"), "font/otf");
        assert_eq!(get_content_type("app.wasm"), "application/wasm");
        assert_eq!(get_content_type("video.mp4"), "video/mp4");
        assert_eq!(get_content_type("video.webm"), "video/webm");
        assert_eq!(get_content_type("doc.pdf"), "application/pdf");
        assert_eq!(get_content_type("file.xyz"), "application/octet-stream");
        assert_eq!(get_content_type("noextension"), "application/octet-stream");
    }
}
