use std::{env, sync::Arc};

use axum::{
    Extension,
    body::Body,
    http::{HeaderMap, Request, StatusCode},
    middleware::Next,
    response::Response,
};
use sha2::{Digest, Sha256};

pub const DEV_TOKEN_ENV: &str = "RARI_DEV_TOKEN";
pub const DEV_TOKEN_HEADER: &str = "x-rari-dev-token";

/// Shared with the Vite plugin that started this server. Without one, nothing
/// may send code.
#[derive(Clone)]
pub struct DevToken(Option<Arc<str>>);

impl DevToken {
    pub fn new(token: Option<String>) -> Self {
        Self(token.filter(|token| !token.is_empty()).map(Arc::from))
    }

    pub fn from_env() -> Self {
        Self::new(env::var(DEV_TOKEN_ENV).ok())
    }

    pub fn check(&self, headers: &HeaderMap) -> Result<(), StatusCode> {
        let sent = headers.get(DEV_TOKEN_HEADER).map(|value| Sha256::digest(value.as_bytes()));
        let expected = self.0.as_deref().map(Sha256::digest);
        if expected.is_some() && sent == expected { Ok(()) } else { Err(StatusCode::FORBIDDEN) }
    }
}

pub async fn require_dev_token(
    Extension(token): Extension<DevToken>,
    request: Request<Body>,
    next: Next,
) -> Result<Response, StatusCode> {
    token.check(request.headers())?;
    Ok(next.run(request).await)
}
