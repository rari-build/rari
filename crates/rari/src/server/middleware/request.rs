use axum::{
    body::Body,
    http::{HeaderMap, HeaderValue, Request, Response, StatusCode, header::CACHE_CONTROL},
    middleware::Next,
};
use cow_utils::CowUtils;

use crate::server::{
    config::Config, host::utils::http::CORS_ALLOW_HEADERS,
    middleware::preload_link::apply_font_preload_link,
};

#[derive(Clone, Debug)]
#[non_exhaustive]
pub struct CspNonce(pub String);

const ACCESS_CONTROL_ALLOW_ORIGIN: &str = "Access-Control-Allow-Origin";
const ACCESS_CONTROL_ALLOW_METHODS: &str = "Access-Control-Allow-Methods";
const ACCESS_CONTROL_ALLOW_HEADERS: &str = "Access-Control-Allow-Headers";
const ACCESS_CONTROL_MAX_AGE: &str = "Access-Control-Max-Age";
const X_CONTENT_TYPE_OPTIONS: &str = "X-Content-Type-Options";
const X_FRAME_OPTIONS: &str = "X-Frame-Options";
const X_XSS_PROTECTION: &str = "X-XSS-Protection";
const STRICT_TRANSPORT_SECURITY: &str = "Strict-Transport-Security";
const CONTENT_SECURITY_POLICY: &str = "Content-Security-Policy";
const X_PERMITTED_CROSS_DOMAIN_POLICIES: &str = "X-Permitted-Cross-Domain-Policies";
const CROSS_ORIGIN_EMBEDDER_POLICY: &str = "Cross-Origin-Embedder-Policy";
const CROSS_ORIGIN_RESOURCE_POLICY: &str = "Cross-Origin-Resource-Policy";
const REFERRER_POLICY: &str = "Referrer-Policy";
const PERMISSIONS_POLICY: &str = "Permissions-Policy";
const ALLOW_ALL_ORIGINS: &str = "*";
const ALLOWED_METHODS: &str = "GET, POST, PUT, DELETE, OPTIONS";
const ALLOWED_HEADERS: &str = CORS_ALLOW_HEADERS;
const MAX_AGE_SECONDS: &str = "86400";
const NOSNIFF: &str = "nosniff";
const FRAME_DENY: &str = "DENY";
const XSS_PROTECTION: &str = "1; mode=block";
const HSTS_HEADER: &str = "max-age=31536000; includeSubDomains";
const CROSS_DOMAIN_POLICIES_NONE: &str = "none";
const COEP_CREDENTIALLESS: &str = "credentialless";
const CORP_SAME_ORIGIN: &str = "same-origin";
const REFERRER_STRICT_ORIGIN: &str = "strict-origin-when-cross-origin";
const PERMISSIONS_RESTRICTIVE: &str = "geolocation=(), microphone=(), camera=(), payment=()";

fn apply_error_cache_control(headers: &mut HeaderMap, status: StatusCode) {
    if status.is_client_error() || status.is_server_error() {
        headers
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-cache, no-store, must-revalidate"));
    }
}

pub async fn cors_middleware(request: Request<Body>, next: Next) -> Response<Body> {
    let mut response = next.run(request).await;

    let status = response.status();
    let headers = response.headers_mut();

    add_cors_headers(headers);
    apply_error_cache_control(headers, status);

    response
}

fn add_cors_headers(headers: &mut HeaderMap) {
    let cors_headers = [
        (ACCESS_CONTROL_ALLOW_ORIGIN, ALLOW_ALL_ORIGINS),
        (ACCESS_CONTROL_ALLOW_METHODS, ALLOWED_METHODS),
        (ACCESS_CONTROL_ALLOW_HEADERS, ALLOWED_HEADERS),
        (ACCESS_CONTROL_MAX_AGE, MAX_AGE_SECONDS),
    ];

    for (header_name, header_value) in cors_headers {
        if let Ok(value) = HeaderValue::from_str(header_value) {
            headers.insert(header_name, value);
        }
    }
}

pub const X_RARI_CSP_NONCE: &str = "x-rari-csp-nonce";

fn generate_nonce() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

pub async fn security_headers_middleware(mut request: Request<Body>, next: Next) -> Response<Body> {
    request.headers_mut().remove(X_RARI_CSP_NONCE);

    let use_nonces = Config::get().is_some_and(|c| c.csp.use_nonces);
    let nonce = if use_nonces {
        let n = generate_nonce();
        if let Ok(v) = HeaderValue::from_str(&n) {
            request.headers_mut().insert(X_RARI_CSP_NONCE, v);
        }
        Some(n)
    } else {
        None
    };

    let mut response = next.run(request).await;

    let status = response.status();
    let headers = response.headers_mut();

    add_security_headers(headers, nonce.as_deref());
    apply_error_cache_control(headers, status);
    apply_font_preload_link(headers);

    response
}

fn add_security_headers(headers: &mut HeaderMap, nonce: Option<&str>) {
    let config = Config::get();
    let csp_policy = if let Some(config) = config.as_ref() {
        config.build_csp_policy()
    } else {
        "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'self'; base-uri 'self'; form-action 'self'".to_string()
    };
    let coep = match config.as_ref().map(|c| c.csp.embedder_policy.as_str()) {
        Some("unsafe-none") => "unsafe-none",
        _ => COEP_CREDENTIALLESS,
    };

    let csp_policy = match nonce {
        Some(n) => csp_policy.cow_replace("{{NONCE}}", n).into_owned(),
        None => csp_policy,
    };

    let security_headers = [
        (X_CONTENT_TYPE_OPTIONS, NOSNIFF),
        (X_FRAME_OPTIONS, FRAME_DENY),
        (X_XSS_PROTECTION, XSS_PROTECTION),
        (STRICT_TRANSPORT_SECURITY, HSTS_HEADER),
        (X_PERMITTED_CROSS_DOMAIN_POLICIES, CROSS_DOMAIN_POLICIES_NONE),
        (CROSS_ORIGIN_EMBEDDER_POLICY, coep),
        (CROSS_ORIGIN_RESOURCE_POLICY, CORP_SAME_ORIGIN),
        (REFERRER_POLICY, REFERRER_STRICT_ORIGIN),
        (PERMISSIONS_POLICY, PERMISSIONS_RESTRICTIVE),
    ];

    for (header_name, header_value) in security_headers {
        if let Ok(value) = HeaderValue::from_str(header_value) {
            headers.insert(header_name, value);
        }
    }

    if let Ok(value) = HeaderValue::from_str(&csp_policy) {
        headers.insert(CONTENT_SECURITY_POLICY, value);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_security_headers_leave_opener_policy_to_the_app() {
        let mut headers = HeaderMap::new();
        add_security_headers(&mut headers, None);
        assert!(headers.contains_key(X_FRAME_OPTIONS));
        // Sending one makes browsers switch processes on a first visit, which delays first paint.
        assert!(!headers.contains_key("cross-origin-opener-policy"));

        headers.insert("cross-origin-opener-policy", HeaderValue::from_static("same-origin"));
        add_security_headers(&mut headers, None);
        assert!(headers.contains_key("cross-origin-opener-policy"));
    }
}
