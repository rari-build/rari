mod cache;
mod generator;
mod layout;
mod rendering;
mod resources;
mod types;

pub(super) const MAX_OG_IMAGE_BYTES: usize = 10 * 1024 * 1024;

use axum::{
    extract::{Path, RawQuery, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
pub use cache::OgImageCache;
pub use generator::{GeneratedOgImage, OgImageGenerator};
pub use types::{OgImageEntry, OgImageParams, OgImageResult};
use url::form_urlencoded;

use crate::{
    error::RariError,
    server::{ServerState, cache::response::ResponseCache, config::Config, error_response},
};

fn requested_version(query: Option<&str>) -> Option<String> {
    form_urlencoded::parse(query?.as_bytes())
        .find(|(key, _)| key == "v")
        .map(|(_, value)| value.into_owned())
}

fn cache_control(
    is_complete: bool,
    current_version: Option<&str>,
    requested_version: Option<&str>,
) -> &'static str {
    if !is_complete {
        "no-store"
    } else if current_version.is_some() && current_version == requested_version {
        "public, max-age=31536000, immutable"
    } else {
        "public, max-age=0, must-revalidate"
    }
}

pub async fn og_image_handler(
    State(state): State<ServerState>,
    Path(route_path): Path<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    if let Some(og_generator) = &state.og_generator {
        let normalized_path = if route_path.is_empty() || route_path == "/" {
            "/".to_string()
        } else {
            format!("/{}", route_path.trim_start_matches('/'))
        };

        match og_generator.generate(&normalized_path).await {
            Ok(GeneratedOgImage { data: image_data, cache_hit, is_complete }) => {
                let cache_header = cache_control(
                    is_complete,
                    og_generator.version(),
                    requested_version(query.as_deref()).as_deref(),
                );
                let etag = ResponseCache::generate_etag(&image_data);

                if is_complete && ResponseCache::matches_etag(&headers, &etag) {
                    return Ok((
                        StatusCode::NOT_MODIFIED,
                        [(header::CACHE_CONTROL, cache_header), (header::ETAG, etag.as_str())],
                    )
                        .into_response());
                }

                let x_cache = if cache_hit { "HIT" } else { "MISS" };

                let mut response = (
                    StatusCode::OK,
                    [
                        (header::CONTENT_TYPE, "image/webp"),
                        (header::CACHE_CONTROL, cache_header),
                        (header::ETAG, etag.as_str()),
                    ],
                    image_data,
                )
                    .into_response();

                response.headers_mut().insert(
                    "x-cache",
                    #[expect(
                        clippy::expect_used,
                        reason = "Infallible operation with valid inputs"
                    )]
                    x_cache.parse().expect("x-cache header value should be valid ASCII"),
                );

                Ok(response)
            }
            Err(err) => {
                tracing::error!("OG image generation error: {}", err);
                Ok(err.into_response())
            }
        }
    } else {
        Err(StatusCode::NOT_FOUND)
    }
}

pub async fn og_image_handler_root(
    State(state): State<ServerState>,
    query: RawQuery,
    headers: HeaderMap,
) -> Result<Response, StatusCode> {
    og_image_handler(State(state), Path("/".to_string()), query, headers).await
}

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum OgImageError {
    #[error("OG image component not found for route: {0}")]
    ComponentNotFound(String),
    #[error("Failed to execute OG component: {0}")]
    ExecutionError(String),
    #[error("Failed to generate image: {0}")]
    GenerationError(String),
    #[error("Invalid parameters: {0}")]
    InvalidParams(String),
    #[error("Internal error: {0}")]
    InternalError(String),
}

impl From<RariError> for OgImageError {
    fn from(err: RariError) -> Self {
        Self::InternalError(err.to_string())
    }
}

impl From<&OgImageError> for RariError {
    fn from(err: &OgImageError) -> Self {
        match err {
            OgImageError::ComponentNotFound(_) => Self::not_found(err.to_string()),
            OgImageError::InvalidParams(_) => Self::validation(err.to_string()),
            OgImageError::ExecutionError(_) => Self::js_execution(err.to_string()),
            OgImageError::GenerationError(_) | OgImageError::InternalError(_) => {
                Self::internal(err.to_string())
            }
        }
    }
}

impl IntoResponse for OgImageError {
    fn into_response(self) -> Response {
        let is_dev = Config::get().is_some_and(Config::is_development);
        error_response::json_response(&RariError::from(&self), is_dev)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_current_version_is_immutable() {
        let immutable = "public, max-age=31536000, immutable";
        let revalidate = "public, max-age=0, must-revalidate";

        assert_eq!(cache_control(true, Some("new"), Some("new")), immutable);
        assert_eq!(cache_control(true, Some("new"), None), revalidate);
        assert_eq!(cache_control(true, Some("new"), Some("old")), revalidate);
        assert_eq!(cache_control(true, None, None), revalidate);
        assert_eq!(cache_control(true, None, Some("new")), revalidate);
    }

    #[test]
    fn incomplete_images_are_never_stored() {
        assert_eq!(cache_control(false, Some("new"), Some("new")), "no-store");
        assert_eq!(cache_control(false, Some("new"), None), "no-store");
    }

    #[test]
    fn reads_the_version_from_the_query() {
        assert_eq!(requested_version(Some("a=1&v=abc")).as_deref(), Some("abc"));
        assert_eq!(requested_version(Some("version=abc")), None);
        assert_eq!(requested_version(None), None);
    }
}
