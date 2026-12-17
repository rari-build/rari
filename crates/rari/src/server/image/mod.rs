use std::sync::Arc;

pub mod cache;
mod config;
mod optimizer;
mod prewarm;
mod scanner;
mod types;

use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
pub use cache::ImageCache;
pub use config::{ImageConfig, ImageVariant, LocalPattern, RemotePattern};
pub use optimizer::{ImageOptimizer, PreloadImage};
pub use prewarm::{extract_optimize_params_from_html, schedule_image_prewarm};
pub use scanner::{ImageUsageManifest, ScanError, scan_for_image_usage};
pub use types::{
    BLUR_PLACEHOLDER_QUALITY, BLUR_PLACEHOLDER_WIDTH, DEFAULT_IMAGE_QUALITY, ImageFormat,
    OptimizeParams, OptimizedImage,
};

use crate::{
    error::RariError,
    server::{cache::response::ResponseCache, config::Config, error_response},
};

#[derive(Clone)]
#[non_exhaustive]
pub struct ImageState {
    pub optimizer: Arc<ImageOptimizer>,
    pub is_production: bool,
}

fn wants_blur_data_url(blur: Option<&str>) -> bool {
    matches!(blur, Some("1" | "true" | "yes"))
}

fn cache_control(is_production: bool, is_content_addressed: bool, ttl_secs: u64) -> String {
    if !is_production {
        "public, max-age=0, must-revalidate".to_string()
    } else if is_content_addressed {
        "public, max-age=31536000, immutable".to_string()
    } else {
        format!("public, max-age={ttl_secs}, must-revalidate")
    }
}

async fn cache_control_for(state: &ImageState, url: &str) -> String {
    let is_content_addressed =
        state.is_production && state.optimizer.is_content_addressed(url).await;
    cache_control(state.is_production, is_content_addressed, state.optimizer.minimum_cache_ttl())
}

fn cacheable_response(
    headers: &HeaderMap,
    content_type: &'static str,
    cache_header: String,
    body: Vec<u8>,
) -> Response {
    let etag = ResponseCache::generate_etag(&body);
    let validators = [(header::CACHE_CONTROL, cache_header), (header::ETAG, etag.clone())];
    if ResponseCache::matches_etag(headers, &etag) {
        return (StatusCode::NOT_MODIFIED, validators).into_response();
    }
    (StatusCode::OK, [(header::CONTENT_TYPE, content_type)], validators, body).into_response()
}

pub async fn handle_image_request(
    State(state): State<ImageState>,
    Query(params): Query<OptimizeParams>,
    headers: HeaderMap,
) -> Result<Response, ImageError> {
    if wants_blur_data_url(params.blur.as_deref()) {
        let data_url = state.optimizer.ensure_blur_data_url(&params.url).await?;
        let cache_header = cache_control_for(&state, &params.url).await;
        return Ok(cacheable_response(
            &headers,
            "text/plain; charset=utf-8",
            cache_header,
            data_url.into_bytes(),
        ));
    }

    let cache_header = cache_control_for(&state, &params.url).await;
    let (optimized, cache_hit) = state.optimizer.optimize(params).await?;

    let content_type = match optimized.format {
        ImageFormat::Avif => "image/avif",
        ImageFormat::WebP => "image/webp",
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::Png => "image/png",
        ImageFormat::Gif => "image/gif",
    };

    let x_cache = if cache_hit { "HIT" } else { "MISS" };

    let mut response = cacheable_response(&headers, content_type, cache_header, optimized.data);

    response.headers_mut().insert(
        "x-cache",
        #[expect(clippy::expect_used, reason = "Infallible operation with valid inputs")]
        x_cache.parse().expect("x-cache header value should be valid ASCII"),
    );

    Ok(response)
}

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum ImageError {
    #[error("Invalid URL: {0}")]
    InvalidUrl(String),
    #[error("Unauthorized domain: {0}")]
    UnauthorizedDomain(String),
    #[error("Failed to fetch image: {0}")]
    FetchError(String),
    #[error("Failed to process image: {0}")]
    ProcessingError(String),
    #[error("Invalid parameters: {0}")]
    InvalidParams(String),
}

impl From<&ImageError> for RariError {
    fn from(err: &ImageError) -> Self {
        match err {
            ImageError::InvalidUrl(_) | ImageError::InvalidParams(_) => {
                Self::bad_request(err.to_string())
            }
            ImageError::UnauthorizedDomain(_) => Self::forbidden(err.to_string()),
            ImageError::FetchError(_) => Self::network(err.to_string()),
            ImageError::ProcessingError(_) => Self::internal(err.to_string()),
        }
    }
}

impl IntoResponse for ImageError {
    fn into_response(self) -> Response {
        let is_dev = Config::get().is_some_and(Config::is_development);
        error_response::json_response(&RariError::from(&self), is_dev)
    }
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use super::*;

    #[test]
    fn only_content_addressed_urls_are_immutable() {
        assert_eq!(cache_control(true, true, 60), "public, max-age=31536000, immutable");
        assert_eq!(cache_control(true, false, 60), "public, max-age=60, must-revalidate");
        assert_eq!(cache_control(false, true, 60), "public, max-age=0, must-revalidate");
    }

    #[test]
    fn an_unchanged_image_is_not_sent_again() {
        let respond = |headers: &HeaderMap, body: &[u8]| {
            cacheable_response(headers, "image/avif", "public".to_string(), body.to_vec())
        };
        let first = respond(&HeaderMap::new(), b"one");
        assert_eq!(first.status(), StatusCode::OK);

        let etag = first.headers().get(header::ETAG).expect("etag").clone();
        let mut headers = HeaderMap::new();
        headers.insert(header::IF_NONE_MATCH, etag);
        assert_eq!(respond(&headers, b"one").status(), StatusCode::NOT_MODIFIED);
        assert_eq!(respond(&headers, b"two").status(), StatusCode::OK);
    }
}
